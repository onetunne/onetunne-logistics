import type { Db } from "~/db/client.server";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { adminClientFor, type AdminGraphql } from "~/integrations/shopify/admin-client.server";
import { SHOP_CURRENCY_QUERY } from "~/integrations/shopify/graphql";
import type { JobHandlers } from "~/modules/jobs/worker.server";
import type { ServiceContext } from "~/server/types";
import { applyWheelieBarDescriptions } from "~/modules/products/wheelie-bar-description.server";
import { applyWheelieBarMaterial } from "~/modules/products/wheelie-bar-material.server";
import { runTrackingPollJob } from "~/modules/tracking/tracking.server";
import { createInventorySyncHandlers } from "~/modules/inventory-sync/handlers.server";
import { createFinanceJobHandlers } from "~/modules/finance/jobs.server";
import { createBulkJobHandlers } from "~/modules/bulk-operations/jobs.server";
import { createMessengerJobHandlers } from "~/modules/messenger/jobs.server";
import { createMonitoringJobHandlers } from "~/modules/monitoring/jobs.server";
import type { MessengerTransport } from "~/modules/messenger/types";
import { createTelegramClient } from "~/integrations/telegram/client.server";
import { telegramBotToken } from "~/modules/telegram/setup.server";
import { TelegramTransport } from "~/modules/telegram/transport.server";
import { logger } from "~/lib/logger.server";
import {
  markCollectionDeleted,
  runScheduledCollectionsSync,
  syncCollection,
  syncCollectionMembershipsPage,
  syncCollectionsPage,
  syncProductCollections,
} from "./collections.server";
import { ORDERS_CHECK_AFTER_FAILURE_MS, requestOrdersCheck, runOrdersCheck, settleBrokenImport } from "./completeness.server";
import { fulfillShipment, reportFulfillmentFailure, requeueDeferredFulfillment } from "./fulfillment.server";
import { runFulfillmentRefresh } from "./fulfillment-refresh.server";
import { syncDimensionsPage } from "./dimensions.server";
import { revalidateProductOrders } from "./product-revalidation.server";
import { runScheduledCatalogSync } from "./store-binding.server";
import { openNewVariantsFromShopify } from "./inventory-opening.server";
import { enqueueWebhookSubscriptionCheck, ensureWebhookSubscriptions, type WebhookRegistrar } from "./webhook-subscriptions.server";
import {
  JOB,
  importOrdersPage,
  markProductDeleted,
  pushOrderChanges,
  reportPushFailure,
  syncInventoryItem,
  syncOrder,
  syncProduct,
  syncProductsPage,
} from "./sync.server";

export interface SyncDeps {
  db: Db;
  /** Контекст сервісів (перевізники, шлюз Shopify) для обробки нових оплачених замовлень. */
  serviceContext: () => ServiceContext;
  admin: (shop: string) => Promise<AdminGraphql>;
  /** Реєстрація підписок на webhooks з офлайн-сесією (робоче середовище); без неї завдання перевірки нічого не робить. */
  webhooks?: WebhookRegistrar;
}

const currencyCache = new Map<string, string>();

async function shopCurrency(admin: AdminGraphql, shop: string): Promise<string> {
  const cached = currencyCache.get(shop);
  if (cached) return cached;
  const data = await admin<{ shop: { currencyCode: string } }>(SHOP_CURRENCY_QUERY);
  currencyCache.set(shop, data.shop.currencyCode);
  return data.shop.currencyCode;
}

const str = (v: unknown) => (typeof v === "string" ? v : null);
/** Час із корисного навантаження завдання (ISO) або null. */
const time = (v: unknown) => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? new Date(v) : null);

/**
 * Етап 5 (gap-14): варіанти, що з'явилися після ініціалізації складу, відкриваються тією самою формулою (знімок локації
 * складу). Збій відкриття не зриває синхронізацію товару: варіант лишається «невідкритим» (видно на сторінці «Склад»),
 * наступна синхронізація товару спробує знову.
 */
async function autoOpenNewVariants(db: Db, admin: AdminGraphql, productGid: string | null) {
  try {
    const r = await openNewVariantsFromShopify(db, admin, productGid);
    if (r && r.opened > 0) logger.info("inventory.auto_opened", { opened: r.opened, notStocked: r.skippedNotStocked });
  } catch (e) {
    logger.warn("inventory.auto_open_failed", { error: e });
  }
}

/**
 * Матеріал «Steel» і митний опис нових WHEELIE BAR (правило власника — products/wheelie-bar-material.server.ts). Збій не зриває
 * синхронізацію: наступна синхронізація товару або щоденне автоматичне заповнення спробує знову.
 */
async function fillWheelieBarMaterial(ctx: ServiceContext) {
  try {
    const { filled } = await applyWheelieBarMaterial(ctx);
    if (filled > 0) logger.info("products.material_filled", { filled });
    const described = await applyWheelieBarDescriptions(ctx);
    if (described.filled > 0) logger.info("products.description_filled", described);
  } catch (e) {
    logger.warn("products.material_fill_failed", { error: e });
  }
}

/** Обробники фонових завдань синхронізації Shopify. */
export function createSyncHandlers(deps: SyncDeps): JobHandlers {
  const ctx = () => ({ ...deps.serviceContext(), actor: SYSTEM_ACTOR });
  return {
    [JOB.syncOrder]: {
      run: async (job) => {
        const p = job.payload as Record<string, unknown>;
        const admin = await deps.admin(String(p.shop));
        const mode = p.mode === "import" || p.mode === "refresh" ? p.mode : "live";
        await syncOrder(ctx(), admin, String(p.orderGid), mode);
      },
      // Замовлення остаточно не завантажилось: перевірка за хвилину назве його власнику й спробує ще раз. Не для завдань
      // самої перевірки (check) — їх повторить розклад, інакше замовлення з постійною помилкою крутилося б безперервно, — і
      // не для refresh: таке замовлення вже є в застосунку.
      onDead: async (job) => {
        const p = job.payload as Record<string, unknown>;
        if (p.check || p.mode === "refresh") return;
        await requestOrdersCheck(deps.db, { now: ctx().now(), delayMs: ORDERS_CHECK_AFTER_FAILURE_MS });
      },
    },
    // Щодня: чи всі оплачені замовлення Shopify є в застосунку (лише читання Shopify; пропущені — завданнями syncOrder).
    [JOB.ordersCheck]: {
      run: async () => {
        await runOrdersCheck(ctx(), deps.admin);
      },
    },
    [JOB.syncProduct]: {
      run: async (job) => {
        const p = job.payload as Record<string, unknown>;
        const shop = String(p.shop);
        const productGid = String(p.productGid);
        // Дані товару вже збережено — лише повторна перевірка замовлень із ним (Shopify не запитується).
        if (p.revalidateOrders === true) return revalidateProductOrders(ctx(), productGid, str(p.after));
        const admin = await deps.admin(shop);
        const result = await syncProduct(deps.db, admin, productGid, await shopCurrency(admin, shop));
        if (result === "saved") {
          await fillWheelieBarMaterial(ctx());
          await autoOpenNewVariants(deps.db, admin, productGid);
        }
        // Етап 5: колекції товару (автоматичні колекції змінюються зі зміною товару — collections/update тоді не приходить).
        if (result !== "deleted") await syncProductCollections(deps.db, admin, productGid);
      },
    },
    [JOB.syncProductCollections]: {
      run: async (job) => {
        const p = job.payload as Record<string, unknown>;
        await syncProductCollections(deps.db, await deps.admin(String(p.shop)), String(p.productGid));
      },
    },
    [JOB.syncCollection]: {
      run: async (job) => {
        const p = job.payload as Record<string, unknown>;
        const shop = String(p.shop);
        await syncCollection(deps.db, await deps.admin(shop), shop, String(p.collectionGid));
      },
    },
    [JOB.deleteCollection]: {
      run: async (job) => {
        await markCollectionDeleted(deps.db, String((job.payload as Record<string, unknown>).collectionGid));
      },
    },
    [JOB.collectionsPage]: {
      run: async (job) => {
        const p = job.payload as Record<string, unknown>;
        const shop = String(p.shop);
        const startedAt = typeof p.startedAt === "string" && !Number.isNaN(Date.parse(p.startedAt)) ? new Date(p.startedAt) : job.createdAt;
        await syncCollectionsPage(deps.db, await deps.admin(shop), shop, str(p.after), startedAt);
      },
    },
    [JOB.collectionMembershipsPage]: {
      run: async (job) => {
        const p = job.payload as Record<string, unknown>;
        const shop = String(p.shop);
        await syncCollectionMembershipsPage(deps.db, await deps.admin(shop), shop, str(p.after));
      },
    },
    [JOB.ensureWebhooks]: {
      run: async (job) => {
        if (!deps.webhooks) return;
        const force = (job.payload as Record<string, unknown>).force === true;
        const outcome = await ensureWebhookSubscriptions(deps.db, deps.webhooks, { force });
        logger.info("shopify.ensure_webhooks", { outcome, force });
      },
    },
    [JOB.scheduledCollectionsSync]: {
      run: async () => {
        const outcome = await runScheduledCollectionsSync(deps.db);
        logger.info("shopify.collections_scheduled", { outcome });
      },
    },
    // Етап 5: застарілий статус виконання відправлених замовлень → повторне читання (лише читання Shopify).
    [JOB.fulfillmentRefresh]: {
      run: async () => {
        const outcome = await runFulfillmentRefresh(deps.db);
        logger.info("shopify.fulfillment_refresh", { ...outcome });
      },
    },
    [JOB.syncInventoryItem]: {
      run: async (job) => {
        const p = job.payload as Record<string, unknown>;
        const shop = String(p.shop);
        await syncInventoryItem(deps.db, await deps.admin(shop), shop, String(p.inventoryItemGid));
      },
    },
    [JOB.deleteProduct]: {
      run: async (job) => markProductDeleted(deps.db, String((job.payload as Record<string, unknown>).productGid)),
    },
    [JOB.productsPage]: {
      run: async (job) => {
        const p = job.payload as Record<string, unknown>;
        const shop = String(p.shop);
        const admin = await deps.admin(shop);
        await syncProductsPage(deps.db, admin, shop, str(p.after), await shopCurrency(admin, shop), time(p.startedAt));
        await fillWheelieBarMaterial(ctx());
        await autoOpenNewVariants(deps.db, admin, null);
      },
    },
    [JOB.dimensionsPage]: {
      run: async (job) => {
        const p = job.payload as Record<string, unknown>;
        const shop = String(p.shop);
        const outcome = await syncDimensionsPage(deps.db, await deps.admin(shop), shop, str(p.after), p.progress);
        if (outcome.done) logger.info("shopify.dimensions_synced", { ...outcome });
      },
    },
    [JOB.scheduledCatalogSync]: {
      run: async () => {
        const outcome = await runScheduledCatalogSync(deps.db);
        // Раз на добу — чи підписки на webhooks досі є в самому Shopify (після невдалих доставок він видаляє їх без сліду).
        await enqueueWebhookSubscriptionCheck(deps.db, { force: true });
        logger.info("shopify.catalog_scheduled", { outcome });
      },
    },
    [JOB.importOrdersPage]: {
      run: async (job) => {
        const p = job.payload as Record<string, unknown>;
        const admin = await deps.admin(String(p.shop));
        await importOrdersPage(ctx(), admin, {
          shop: String(p.shop),
          since: String(p.since),
          after: str(p.after),
          imported: Number(p.imported ?? 0),
          skipped: Number(p.skipped ?? 0),
          updated: Number(p.updated ?? 0),
          failed: Array.isArray(p.failed) ? p.failed.map(String) : [],
        });
      },
      // Ланцюжок сторінок обірвано: стан — «не завершено», а решту замовлень знайде й завантажить перевірка.
      onDead: async () => {
        const now = ctx().now();
        await settleBrokenImport(deps.db, now);
        await requestOrdersCheck(deps.db, { now, delayMs: ORDERS_CHECK_AFTER_FAILURE_MS });
      },
    },
    [JOB.pushOrder]: {
      run: async (job) => {
        const p = job.payload as Record<string, unknown>;
        await pushOrderChanges(deps.db, await deps.admin(String(p.shop)), String(p.shopifyOrderId));
      },
      onDead: async (job, error) => reportPushFailure(deps.db, String((job.payload as Record<string, unknown>).shopifyOrderId), error),
    },
    [JOB.fulfillShipment]: {
      run: async (job) => {
        const p = job.payload as Record<string, unknown>;
        const { carriers, now } = deps.serviceContext();
        const at = now();
        const deferredSince = time(p.deferredSince);
        const outcome = await fulfillShipment(deps.db, await deps.admin(String(p.shop)), carriers, {
          shopifyOrderId: String(p.shopifyOrderId),
          shipmentId: String(p.shipmentId),
          deferredSince,
          now: at,
        });
        if (outcome === "deferred") await requeueDeferredFulfillment(deps.db, job, deferredSince ?? at, at);
      },
      onDead: async (job, error) => reportFulfillmentFailure(deps.db, String((job.payload as Record<string, unknown>).shipmentId), error),
    },
    [JOB.trackingPoll]: {
      run: async () => {
        await runTrackingPollJob(ctx());
      },
    },
    // Етап 5: передача внутрішніх рухів у Shopify (inventory.push) і звірка залишків (inventory.reconcile).
    ...createInventorySyncHandlers({ db: deps.db, admin: deps.admin }),
    // Етап 6 (точка підключення): фінансові завдання пакетів (FX, собівартість, синхронізація фінансів, знімки) —
    // статичний реєстр modules/finance/jobs.server.ts.
    ...createFinanceJobHandlers({ db: deps.db, serviceContext: deps.serviceContext, admin: deps.admin }),
    // Етап 7: масові операції (bulk.operation — від імені збереженого актора) і щоденне очищення (commands.purge).
    ...createBulkJobHandlers({ db: deps.db, serviceContext: deps.serviceContext }),
    // Етап 8: дії Telegram-бота після підтвердження (messenger.action — від імені прив'язаного користувача) і щоденне
    // очищення таблиць бота (messenger.purge).
    ...createMessengerJobHandlers({ db: deps.db, baseCtx: deps.serviceContext, transport: telegramJobTransport }),
    // Контроль проблем: детектор monitoring.detect (ланцюжок кожні 10 хв, від імені системи).
    ...createMonitoringJobHandlers({ db: deps.db, serviceContext: deps.serviceContext }),
  };
}

/**
 * Етап 8: транспорт Telegram для фонових дій бота — лише з токеном (telegramBotToken: TELEGRAM_BOT_TOKEN без пробілів,
 * порожній → null; тоді дія завершується «transport_unavailable»). Токен читається під час виконання завдання.
 */
function telegramJobTransport(): MessengerTransport | null {
  const token = telegramBotToken();
  return token ? new TelegramTransport(createTelegramClient(token)) : null;
}

export const defaultAdmin = adminClientFor;
