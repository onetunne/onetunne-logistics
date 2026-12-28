/**
 * Прив'язка застосунку до ОДНОГО магазину Shopify і перехід на інший магазин.
 *
 * База розрахована на один магазин: у замовленнях, товарах, складі й фінансах немає позначки магазину. Магазин, якому
 * належать дані, — `stores.shop_domain` рядка за замовчуванням («прив'язаний магазин», boundShop). Коли його задано:
 * - запити до Admin API (adminClientFor) і реєстрація webhooks — лише для нього (інший магазин → SHOP_NOT_BOUND,
 *   без повторів);
 * - webhooks інших магазинів ігноруються (handleShopifyWebhook), а видалення застосунку в іншому магазині не вимикає бота;
 * - currentShop повертає саме його.
 *
 * Перехід (switchToShop, лише власник, з підтвердженням) — ОДНА транзакція:
 *   1) резервна копія: схема `ot_archive_<магазин>_<час>` з копіями всіх таблиць (крім shopify_sessions — ключі доступу);
 *   2) очищення даних, що належать магазину (STORE_DATA_TABLES); налаштування, правила країн, працівники, юрособи, склади,
 *      пакувальні матеріали, шаблони комплектації, журнал дій, курси, партнери, правила комісій і прив'язки Telegram
 *      лишаються (STORE_KEPT_TABLES);
 *   3) сесії й встановлення інших магазинів закриваються; прив'язаний магазин = новий;
 * після неї — повна первинна синхронізація (startFullSync): товари → габарити, колекції; оплачені замовлення від дати;
 * підписки webhooks. Імпорт НЕ запускає автоматизацію (створення накладних) і не надсилає повідомлень (режим import).
 *
 * Shopify при цьому лише ЧИТАЄТЬСЯ: дані в самому магазині не змінюються.
 */
import { and, count, desc, eq, inArray, isNull, like, lt, ne, notInArray, or, sql } from "drizzle-orm";
import type { Db, DbOrTx } from "~/db/client.server";
import {
  auditLog,
  jobs,
  orders,
  productVariants,
  products,
  settings,
  shopInstallations,
  shopifySessions,
  stores,
  financeState,
  webhookEvents,
} from "~/db/schema";
import { requirePermission, type Actor } from "~/domain/permissions";
import { DomainError } from "~/lib/errors";
import { ShopifyApiError, type AdminGraphql } from "~/integrations/shopify/admin-client.server";
import { SHOP_OVERVIEW_QUERY, type GqlShopOverview } from "~/integrations/shopify/store-graphql";
import { writeAudit } from "~/modules/audit/audit.server";
import { enqueueJob } from "~/modules/jobs/queue.server";
import { RECURRING_CHAINS } from "~/modules/jobs/recurring";
import { hasScope } from "~/modules/rates/carrier-service.server";
import { DEFAULT_STORE_ID } from "~/modules/finance/core/store.server";
import type { AppStateKey } from "~/modules/settings/app-state.server";
import { parseIsoDate } from "~/modules/warehouse/dates";
import type { ImportStart, OrdersCheck, OrdersCheckStatus } from "./completeness.server";
import { JOB } from "./jobs";

// ---------------------------------------------------------------------------
// Класифікація таблиць (тест: кожна таблиця схеми — рівно в одному списку)
// ---------------------------------------------------------------------------

/** Дані, що належать магазину: при переході очищаються (після резервної копії). */
export const STORE_DATA_TABLES = [
  // замовлення, проблеми, накладні
  "orders",
  "order_line_items",
  "order_changes",
  "issues",
  "issue_events",
  "shipments",
  "shipment_events",
  "shipment_tracking_events",
  "sandbox_carrier_shipments",
  // каталог Shopify
  "products",
  "product_variants",
  "collections",
  "product_collections",
  "kit_template_products",
  "kit_template_collections",
  // склад і виробництво
  "stock_items",
  "inventory_balances",
  "inventory_movements",
  "stock_reservations",
  "stock_alerts",
  "inventory_conflicts",
  "production_batches",
  "production_batch_lines",
  "production_receipts",
  "production_receipt_lines",
  "order_packing",
  // фінанси (факти, журнал, оцінка запасів, витрати, повернення, рахунки перевізника)
  "finance_entries",
  "order_finance",
  "order_finance_forecasts",
  "finance_change_log",
  "finance_discrepancies",
  "finance_periods",
  "finance_report_snapshots",
  "fx_conversions",
  "order_shopify_finance",
  "order_sales",
  "order_transactions",
  "order_transaction_fees",
  "order_refunds",
  "order_refund_lines",
  "order_disputes",
  "inventory_cost_state",
  "inventory_cost_layers",
  "inventory_valuations",
  "inventory_valuation_completions",
  "stock_item_costs",
  "shipment_cost_estimates",
  "shipping_forecast_snapshots",
  "order_external_waybills",
  "carrier_invoices",
  "carrier_invoice_lines",
  "partner_attributions",
  "partner_commission_events",
  "partner_payouts",
  "order_returns",
  "order_return_lines",
  "finance_expenses",
  "finance_expense_allocations",
  // журнали й черги, прив'язані до даних магазину
  "command_journal",
  "bulk_operations",
  "bulk_operation_items",
  "messenger_link_codes",
  "messenger_confirmations",
  "messenger_journal",
  "messenger_outbox",
  "messenger_cursors",
  "messenger_sim_messages",
  "webhook_events",
] as const;

/** Лишаються без змін (налаштування й довідники власника; таблиці з особливою обробкою позначено). */
export const STORE_KEPT_TABLES = [
  "shopify_sessions", // сесії інших магазинів видаляються
  "shop_installations", // інші магазини — «видалено», новий — без позначок синхронізації
  "stores", // shop_domain = новий магазин
  "finance_state", // позначки довантаження фінансів скидаються
  "jobs", // видаляються всі, крім тих, що виконуються саме зараз
  "legal_entities",
  "warehouses",
  "country_rules",
  "country_rules_history",
  "settings",
  "settings_history",
  "staff_members",
  "audit_log",
  "packaging_materials",
  "kit_templates",
  "kit_template_lines",
  "fx_rates",
  "carrier_import_profiles",
  "partners",
  "partner_codes",
  "partner_rates",
  "finance_fee_rules",
  "messenger_links",
  "messenger_channel_state",
  "app_leases", // оренда обробника фонових завдань (без даних магазину)
] as const;

const SHOP_DOMAIN_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

/** Префікс схем резервних копій. */
export const ARCHIVE_SCHEMA_PREFIX = "ot_archive_";

// ---------------------------------------------------------------------------
// Прив'язаний магазин і захист
// ---------------------------------------------------------------------------

/** Магазин, якому належать дані (stores.shop_domain рядка за замовчуванням); null — ще не визначено. */
export async function boundShop(db: DbOrTx): Promise<string | null> {
  const [row] = await db.select({ shop: stores.shopDomain }).from(stores).where(eq(stores.id, DEFAULT_STORE_ID));
  return row?.shop ?? null;
}

/** Чи можна працювати з магазином: прив'язки ще немає або це саме прив'язаний магазин. */
export async function isShopAllowed(db: DbOrTx, shop: string): Promise<boolean> {
  const bound = await boundShop(db);
  return bound === null || bound === shop;
}

/** Помилка без повторів: застосунок прив'язано до іншого магазину. */
export async function assertShopAllowed(db: DbOrTx, shop: string): Promise<void> {
  if (!(await isShopAllowed(db, shop))) {
    throw new ShopifyApiError("Shop is not bound to this app installation", false, "SHOP_NOT_BOUND");
  }
}

/**
 * Після встановлення: якщо прив'язки немає і жодного іншого магазину в записах встановлень — прив'язати цей
 * (перше встановлення на чисту базу). Інакше нічого не змінює (перехід — лише кнопкою власника).
 */
export async function bindShopIfFirst(db: DbOrTx, shop: string): Promise<boolean> {
  if ((await boundShop(db)) !== null) return false;
  const [other] = await db.select({ shop: shopInstallations.shop }).from(shopInstallations).where(ne(shopInstallations.shop, shop)).limit(1);
  if (other) return false;
  const [{ n } = { n: 0 }] = await db.select({ n: count() }).from(orders);
  if (Number(n) > 0) return false;
  await db.execute(sql`
    update ${stores} set shop_domain = ${shop}
    where ${stores.id} = ${DEFAULT_STORE_ID} and ${stores.shopDomain} is null
      and not exists (select 1 from ${stores} s2 where s2.shop_domain = ${shop})`);
  return (await boundShop(db)) === shop;
}

/**
 * Потрібен перехід: користувач відкрив застосунок у магазині `sessionShop`, а дані належать іншому магазину або можуть
 * містити дані іншого магазину. Друге — коли прив'язки ще немає і є запис іншого магазину, або коли цей магазин уже
 * прив'язано (напр. першою фінансовою синхронізацією), але раніше за нього було встановлено інший магазин, і переходу
 * на цей магазин ще не було (журнал `shopify.store_switched`). Пізніше встановлений сторонній магазин банера не викликає.
 */
export async function storeNeedsSwitch(db: DbOrTx, sessionShop: string | null | undefined): Promise<boolean> {
  return SWITCH_NEEDED_REASONS.has(await storeSwitchReason(db, sessionShop));
}

/**
 * Чому потрібен (або не потрібен) перехід — для діагностики в «Налаштування» → «Магазин Shopify»:
 * - `bound_other` — дані прив'язані до іншого магазину;
 * - `unbound_other_install` — прив'язки немає, а в записах є інший магазин;
 * - `older_install` — прив'язано цей магазин, але раніше за нього було встановлено інший, і переходу ще не було;
 * - `switched` — перехід на цей магазин уже виконано (журнал `shopify.store_switched`);
 * - `none` — інших магазинів у записах немає (дані інших магазинів за записами не виявлено);
 * - `no_session` — магазин входу невідомий.
 */
export type SwitchReason = "bound_other" | "unbound_other_install" | "older_install" | "switched" | "none" | "no_session";
const SWITCH_NEEDED_REASONS: ReadonlySet<SwitchReason> = new Set(["bound_other", "unbound_other_install", "older_install"]);

export async function storeSwitchReason(db: DbOrTx, sessionShop: string | null | undefined): Promise<SwitchReason> {
  if (!sessionShop) return "no_session";
  const bound = await boundShop(db);
  if (bound !== null && bound !== sessionShop) return "bound_other";
  const [own] = await db.select({ installedAt: shopInstallations.installedAt }).from(shopInstallations).where(eq(shopInstallations.shop, sessionShop));
  const [other] = await db
    .select({ shop: shopInstallations.shop })
    .from(shopInstallations)
    .where(
      and(
        ne(shopInstallations.shop, sessionShop),
        // Прив'язано саме цей магазин → зважають лише магазини, встановлені раніше за нього.
        bound !== null && own ? lt(shopInstallations.installedAt, own.installedAt) : undefined,
      ),
    )
    .limit(1);
  const [switched] = await db
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(and(eq(auditLog.action, "shopify.store_switched"), eq(auditLog.entityType, "shop"), eq(auditLog.entityId, sessionShop)))
    .limit(1);
  if (switched) return "switched";
  if (!other) return "none";
  return bound === null ? "unbound_other_install" : "older_install";
}

/** Магазин, чиї дані (можливо) зараз у базі, для тексту банера: прив'язаний інший або попередній встановлений. */
export async function foreignDataShop(db: DbOrTx, sessionShop: string): Promise<string | null> {
  const bound = await boundShop(db);
  if (bound !== null && bound !== sessionShop) return bound;
  return previousShop(db, sessionShop);
}

// ---------------------------------------------------------------------------
// Стан для сторінки
// ---------------------------------------------------------------------------

export interface InstallationView {
  shop: string;
  installedAt: string;
  uninstalledAt: string | null;
  scopes: string | null;
  productsSyncedAt: string | null;
  collectionsSyncedAt: string | null;
  importState: Record<string, unknown> | null;
  webhooksRegisteredAt: string | null;
  /** Офлайн-сесія (ключ доступу для фонових завдань) є — сам ключ НІКОЛИ не показується. */
  offlineSession: boolean;
  offlineExpires: string | null;
  refreshTokenExpires: string | null;
}

export interface StoreStatus {
  sessionShop: string | null;
  boundShop: string | null;
  needsSwitch: boolean;
  /** Чому потрібен / не потрібен перехід (діагностика; storeSwitchReason). */
  switchReason: SwitchReason;
  /** Чиї дані треба прибрати під час переходу (для тексту); null — невідомо. */
  foreignShop: string | null;
  installations: InstallationView[];
  local: { orders: number; products: number; variants: number; variantsWithDimensions: number };
  scopes: { readAllOrders: boolean; readProducts: boolean; readOrders: boolean; readInventory: boolean };
  jobs: { queued: number; running: number; dead: number };
  lastWebhookAt: string | null;
  lastFullSyncAt: string | null;
  lastSwitch: { at: string; from: string | null; to: string; archive: string } | null;
  lastDimensions: { at: string; scanned: number; updated: number; partial: number; missing: number } | null;
  archives: string[];
  /** Остання автоматична перевірка «усі оплачені замовлення є в застосунку» і що завантажено після неї. */
  ordersCheck: OrdersCheckStatus;
  /** Від якої дати застосунок веде замовлення; null — застосунок не встановлено. */
  importStart: ImportStart | null;
  /** Замовлення, які не завантажив імпорт і яких досі немає (доки їх не взяла на себе перевірка вище). */
  importFailed: string[];
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export async function storeStatus(db: DbOrTx, sessionShop: string | null | undefined): Promise<StoreStatus> {
  const bound = await boundShop(db);
  const switchReason = await storeSwitchReason(db, sessionShop);
  const installs = await db.select().from(shopInstallations).orderBy(desc(shopInstallations.installedAt));
  const sessions = await db
    .select({ shop: shopifySessions.shop, expires: shopifySessions.expires, refreshTokenExpires: shopifySessions.refreshTokenExpires })
    .from(shopifySessions)
    .where(eq(shopifySessions.isOnline, false));
  const sessionOf = new Map(sessions.map((s) => [s.shop, s]));
  const [ordersN] = await db.select({ n: count() }).from(orders);
  const [productsN] = await db.select({ n: count() }).from(products).where(ne(products.status, "DELETED"));
  const [variants] = await db
    .select({
      n: count(),
      dims: sql<number>`count(*) filter (where ${productVariants.lengthMm} is not null and ${productVariants.widthMm} is not null and ${productVariants.heightMm} is not null)`.mapWith(Number),
    })
    .from(productVariants)
    .innerJoin(products, eq(products.id, productVariants.productId))
    .where(and(ne(products.status, "DELETED"), isNull(productVariants.removedAt)));
  const jobRows = await db
    .select({ status: jobs.status, n: count() })
    .from(jobs)
    // «У черзі» — лише те, що чекає саме зараз: регулярні ланцюжки й відкладені повтори завжди стоять у черзі, і бейдж
    // «Синхронізація…» з ними не гас би ніколи.
    .where(
      and(
        like(jobs.type, "shopify.%"),
        or(ne(jobs.status, "queued"), and(sql`${jobs.runAt} <= now()`, notInArray(jobs.type, RECURRING_CHAINS.map((c) => c.type)))),
      ),
    )
    .groupBy(jobs.status);
  const jobCount = (s: string) => Number(jobRows.find((r) => r.status === s)?.n ?? 0);
  const target = sessionShop ?? bound;
  const [lastWebhook] = target
    ? await db
        .select({ at: sql<Date | null>`max(${webhookEvents.receivedAt})` })
        .from(webhookEvents)
        .where(eq(webhookEvents.shop, target))
    : [];
  const lastAudit = async (action: string) => {
    const [row] = await db
      .select({ at: auditLog.createdAt, details: auditLog.details })
      .from(auditLog)
      .where(eq(auditLog.action, action))
      .orderBy(desc(auditLog.createdAt))
      .limit(1);
    return row ?? null;
  };
  const fullSync = await lastAudit("shopify.full_sync_requested");
  const switched = await lastAudit("shopify.store_switched");
  const dims = await lastAudit("shopify.dimensions_synced");
  const archives = await listArchives(db);
  const installation = installs.find((i) => i.shop === target) ?? null;
  const scopes = installation?.scopes ?? null;
  // Динамічно: completeness.server → sync.server → цей модуль (без циклу під час завантаження).
  const { loadOrdersCheckStatus, ordersImportStart } = await import("./completeness.server");
  const ordersCheck = await loadOrdersCheckStatus(db);
  const num = (v: unknown) => (typeof v === "number" ? v : 0);
  const sw = (switched?.details ?? null) as Record<string, unknown> | null;
  const dd = (dims?.details ?? null) as Record<string, unknown> | null;
  return {
    sessionShop: sessionShop ?? null,
    boundShop: bound,
    needsSwitch: SWITCH_NEEDED_REASONS.has(switchReason),
    switchReason,
    foreignShop: sessionShop ? await foreignDataShop(db, sessionShop) : bound,
    installations: installs.map((i) => {
      const s = sessionOf.get(i.shop);
      return {
        shop: i.shop,
        installedAt: i.installedAt.toISOString(),
        uninstalledAt: iso(i.uninstalledAt),
        scopes: i.scopes,
        productsSyncedAt: iso(i.productsSyncedAt),
        collectionsSyncedAt: iso(i.collectionsSyncedAt),
        importState: i.importState ?? null,
        webhooksRegisteredAt: iso(i.webhooksRegisteredAt),
        offlineSession: Boolean(s),
        offlineExpires: iso(s?.expires),
        refreshTokenExpires: iso(s?.refreshTokenExpires),
      };
    }),
    local: {
      orders: Number(ordersN?.n ?? 0),
      products: Number(productsN?.n ?? 0),
      variants: Number(variants?.n ?? 0),
      variantsWithDimensions: Number(variants?.dims ?? 0),
    },
    scopes: {
      readAllOrders: hasScope(scopes, "read_all_orders"),
      readOrders: hasScope(scopes, "read_orders") || hasScope(scopes, "write_orders"),
      readProducts: hasScope(scopes, "read_products") || hasScope(scopes, "write_products"),
      readInventory: hasScope(scopes, "read_inventory") || hasScope(scopes, "write_inventory"),
    },
    jobs: { queued: jobCount("queued"), running: jobCount("running"), dead: jobCount("dead") },
    lastWebhookAt: lastWebhook?.at ? new Date(lastWebhook.at).toISOString() : null,
    lastFullSyncAt: iso(fullSync?.at),
    lastSwitch:
      switched && sw
        ? { at: switched.at.toISOString(), from: typeof sw.from === "string" ? sw.from : null, to: String(sw.to ?? ""), archive: String(sw.archive ?? "") }
        : null,
    lastDimensions:
      dims && dd ? { at: dims.at.toISOString(), scanned: num(dd.scanned), updated: num(dd.updated), partial: num(dd.partial), missing: num(dd.missing) } : null,
    archives,
    ordersCheck,
    importStart: await ordersImportStart(db),
    importFailed: await importFailures(db, installation?.importState ?? null, ordersCheck.check),
  };
}

/**
 * Номери, які імпорт записав як незавантажені: кожне потім пробувало ще раз окреме завдання, тож показуються лише ті, яких
 * справді досі немає. Після новішої перевірки — нічого: вона знає всі пропущені разом із причинами.
 */
async function importFailures(db: DbOrTx, state: Record<string, unknown> | null, check: OrdersCheck | null): Promise<string[]> {
  const names = Array.isArray(state?.failed) ? state.failed.filter((n): n is string => typeof n === "string") : [];
  if (names.length === 0 || (check && check.at > String(state?.updatedAt ?? ""))) return [];
  const stored = await db.select({ name: orders.orderNumber }).from(orders).where(inArray(orders.orderNumber, names));
  const found = new Set(stored.map((r) => r.name));
  return names.filter((n) => !found.has(n));
}

/** Схеми резервних копій (новіші — першими). */
export async function listArchives(db: DbOrTx): Promise<string[]> {
  const rows = (await db.execute(
    sql`select nspname as name from pg_namespace where nspname like ${ARCHIVE_SCHEMA_PREFIX + "%"} order by nspname desc`,
  )) as unknown as { rows?: Array<{ name: string }> } | Array<{ name: string }>;
  const list = Array.isArray(rows) ? rows : (rows.rows ?? []);
  return list.map((r) => r.name);
}

// ---------------------------------------------------------------------------
// Перехід на магазин
// ---------------------------------------------------------------------------

/** Назва схеми резервної копії: лише [a-z0-9_], ≤ 63 символи. */
export function archiveSchemaName(oldShop: string | null, now: Date): string {
  const slug = (oldShop ?? "unknown").replace(/\.myshopify\.com$/, "").replace(/[^a-z0-9]+/gi, "_").toLowerCase().slice(0, 30);
  const stamp = now.toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return `${ARCHIVE_SCHEMA_PREFIX}${slug}_${stamp}`;
}

export interface SwitchResult {
  from: string | null;
  to: string;
  archive: string;
  archivedTables: number;
  purged: { orders: number; products: number };
}

/**
 * Перехід на магазин `shop` (лише власник). Умови: застосунок установлено в цьому магазині (запис встановлення без
 * позначки видалення) і є офлайн-сесія (ключ доступу для фонових завдань). Після успіху виклич scheduleRecurring і
 * startFullSync (поза транзакцією).
 */
export async function switchToShop(
  db: Db,
  actor: Actor,
  shop: string,
  now: Date = new Date(),
  opts: { force?: boolean } = {},
): Promise<SwitchResult> {
  requirePermission(actor, "settings.manage");
  if (actor.role !== "owner") throw new DomainError("error.forbidden", 403);
  if (!SHOP_DOMAIN_RE.test(shop)) throw new DomainError("shopifyStore.error.badShop", 400);
  return db.transaction(async (tx) => {
    // Один перехід одночасно (повторне натискання чекає й бачить уже прив'язаний магазин).
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('ot:store-switch'))`);
    const [install] = await tx
      .select()
      .from(shopInstallations)
      .where(and(eq(shopInstallations.shop, shop), isNull(shopInstallations.uninstalledAt)));
    if (!install) throw new DomainError("shopifyStore.error.notInstalled", 409);
    const [session] = await tx
      .select({ id: shopifySessions.id })
      .from(shopifySessions)
      .where(and(eq(shopifySessions.shop, shop), eq(shopifySessions.isOnline, false)))
      .limit(1);
    if (!session) throw new DomainError("shopifyStore.error.noOfflineSession", 409);
    const from = await boundShop(tx);
    // force — власник явно підтвердив «Очистити й завантажити заново» (напр. у базі лишилися дані іншого магазину, а записів
    // про його встановлення немає): та сама резервна копія, очищення й повна синхронізація.
    if (from === shop && !opts.force && !(await storeNeedsSwitch(tx, shop))) throw new DomainError("shopifyStore.error.alreadyBound", 409);

    const [ordersN] = await tx.select({ n: count() }).from(orders);
    const [productsN] = await tx.select({ n: count() }).from(products);

    // 1) Резервна копія: усі таблиці схеми public, крім сесій (ключі доступу не копіюються).
    const oldShop = (from !== null && from !== shop ? from : null) ?? (await previousShop(tx, shop)) ?? from;
    const archive = archiveSchemaName(oldShop, now);
    await tx.execute(sql.raw(`create schema "${archive}"`));
    const tablesResult = (await tx.execute(
      sql`select tablename from pg_tables where schemaname = 'public' and tablename <> 'shopify_sessions' order by tablename`,
    )) as unknown as { rows?: Array<{ tablename: string }> } | Array<{ tablename: string }>;
    const tables = (Array.isArray(tablesResult) ? tablesResult : (tablesResult.rows ?? [])).map((r) => r.tablename);
    for (const t of tables) {
      if (!/^[a-z0-9_]+$/.test(t)) continue;
      await tx.execute(sql.raw(`create table "${archive}"."${t}" as table public."${t}"`));
    }

    // 2) Очищення даних магазину (одним TRUNCATE — порядок зовнішніх ключів не важливий; таблиці, що лишаються, не
    //    посилаються на очищені — інакше PostgreSQL відмовить, і транзакція відкотиться повністю).
    await tx.execute(sql.raw(`truncate table ${STORE_DATA_TABLES.map((t) => `public."${t}"`).join(", ")}`));
    await tx.delete(jobs).where(ne(jobs.status, "running"));

    // 3) Сесії й встановлення інших магазинів; прив'язка до нового.
    await tx.delete(shopifySessions).where(ne(shopifySessions.shop, shop));
    await tx
      .update(shopInstallations)
      .set({ uninstalledAt: now, webhooksConfigKey: null, updatedAt: now })
      .where(and(ne(shopInstallations.shop, shop), isNull(shopInstallations.uninstalledAt)));
    await tx
      .update(shopInstallations)
      .set({ productsSyncedAt: null, collectionsSyncedAt: null, ordersSyncedAt: null, importState: null, updatedAt: now })
      .where(eq(shopInstallations.shop, shop));
    await tx.update(stores).set({ shopDomain: null }).where(and(eq(stores.shopDomain, shop), ne(stores.id, DEFAULT_STORE_ID)));
    await tx.insert(stores).values({ id: DEFAULT_STORE_ID, name: DEFAULT_STORE_ID, isDefault: true }).onConflictDoNothing();
    await tx.update(stores).set({ shopDomain: shop, shopCurrency: null }).where(eq(stores.id, DEFAULT_STORE_ID));
    await tx
      .update(financeState)
      .set({ reconcileWatermark: null, valuationBackfilledAt: null, backfilledAt: null, backfillCursor: null, updatedAt: now });
    // «Усі замовлення є» і дата початку імпорту стосувалися очищених даних.
    await tx.delete(settings).where(eq(settings.key, "state.orders_check" satisfies AppStateKey));

    const result: SwitchResult = {
      from: oldShop,
      to: shop,
      archive,
      archivedTables: tables.length,
      purged: { orders: Number(ordersN?.n ?? 0), products: Number(productsN?.n ?? 0) },
    };
    await writeAudit(tx, actor, "shopify.store_switched", { type: "shop", id: shop }, {
      from: oldShop,
      to: shop,
      archive,
      archivedTables: tables.length,
      purgedOrders: result.purged.orders,
      purgedProducts: result.purged.products,
    });
    return result;
  });
}

/** Магазин попередніх даних, коли прив'язки ще не було: останній інший запис встановлення. */
async function previousShop(db: DbOrTx, current: string): Promise<string | null> {
  const [row] = await db
    .select({ shop: shopInstallations.shop })
    .from(shopInstallations)
    .where(ne(shopInstallations.shop, current))
    .orderBy(desc(shopInstallations.installedAt))
    .limit(1);
  return row?.shop ?? null;
}

// ---------------------------------------------------------------------------
// Повна синхронізація і порівняння з Shopify
// ---------------------------------------------------------------------------

/** Від якої дати імпортувати замовлення, поки власник її не вибрав: усі (з read_all_orders) або останні 60 днів. */
export function defaultImportSince(scopes: string | null | undefined, now: Date = new Date()): string {
  if (hasScope(scopes, "read_all_orders")) return "2000-01-01";
  return new Date(now.getTime() - 60 * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Повна (повторна) синхронізація прив'язаного магазину: товари з варіантами, фото, цінами, залишками й вагою (далі —
 * колекції й габарити з метаполів), оплачені замовлення від `since` зі статусами виконання, підписки webhooks.
 * Лише читання Shopify; імпорт замовлень не запускає автоматизацію накладних.
 */
export async function startFullSync(db: Db, actor: Actor, shop: string, opts: { since?: string; now?: Date } = {}): Promise<{ since: string }> {
  requirePermission(actor, "settings.manage");
  const bound = await boundShop(db);
  if (bound !== shop) throw new DomainError("shopifyStore.error.notBound", 409);
  const [install] = await db
    .select()
    .from(shopInstallations)
    .where(and(eq(shopInstallations.shop, shop), isNull(shopInstallations.uninstalledAt)));
  if (!install) throw new DomainError("shopifyStore.error.notInstalled", 409);
  // Порожня дата — від початку імпорту, який власник уже вибрав: інакше з read_all_orders завантажилась би вся історія
  // магазину. Динамічно: completeness.server → sync.server → цей модуль (без циклу під час завантаження).
  const start = await (await import("./completeness.server")).ordersImportStart(db);
  const since = opts.since || (start?.chosen ? start.since : defaultImportSince(install.scopes, opts.now));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since) || Number.isNaN(Date.parse(since))) throw new DomainError("shopify.invalidDate", 400);
  const stamp = (opts.now ?? new Date()).getTime();
  // Окремі ключі: повторне натискання не «зливається» з уже завершеною чергою, а сторінки ланцюжків мають свої ключі.
  await enqueueJob(db, JOB.productsPage, { shop, after: null }, { dedupeKey: "products:start" });
  await db
    .update(shopInstallations)
    .set({ importState: { status: "queued", since, imported: 0, skipped: 0, updatedAt: new Date(stamp).toISOString() }, updatedAt: new Date() })
    .where(eq(shopInstallations.shop, shop));
  await enqueueJob(db, JOB.importOrdersPage, { shop, since, after: null, imported: 0, skipped: 0 }, { dedupeKey: `import:start:${since}` });
  // Динамічно: webhook-subscriptions → webhooks.server → цей модуль (без циклу під час завантаження).
  const { enqueueWebhookSubscriptionCheck } = await import("./webhook-subscriptions.server");
  await enqueueWebhookSubscriptionCheck(db, { force: true });
  await writeAudit(db, actor, "shopify.full_sync_requested", { type: "shop", id: shop }, { since });
  return { since };
}

export interface CountComparison {
  shop: { name: string; domain: string; primaryDomain: string | null; currency: string };
  since: string;
  shopify: { orders: number; paidOrders: number; products: number | null; variants: number | null; precise: boolean };
  local: { orders: number; products: number; variants: number };
  /** Поіменна перевірка замовлень: яких саме бракує й чому (completeness.server.ts). */
  check: OrdersCheck;
  /** Початок імпорту: раніші замовлення в застосунку й не очікуються; null — застосунок не встановлено. */
  importStart: ImportStart | null;
  /** Дозволи, надані встановленню (з Shopify); null — Shopify не повернув. */
  grantedScopes: string[] | null;
}

/** Фінансові статуси, які порівнюються (як в імпорті): paid, partially_refunded, refunded. */
export const COMPARED_FINANCIAL_STATUSES = ["paid", "partially_refunded", "refunded"] as const;

/** Часовий пояс магазину для межі дня (IANA, напр. Europe/Kyiv); невідомий / дивний → UTC. */
export function comparisonTimeZone(tz: string | null | undefined): string {
  if (typeof tz !== "string" || !/^[A-Za-z]+(?:[/_+-][A-Za-z0-9]+)*$/.test(tz) || tz.length > 64) return "UTC";
  try {
    // Назва правильної форми, якої ця версія Node не знає, зривала б перевірку замовлень.
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return "UTC";
  }
}

/** Чи віддає Shopify замовлення, старші за 60 днів: дозволи з відповіді Shopify, а без них — збережені. */
export function readsAllOrders(overview: GqlShopOverview, storedScopes: string | null | undefined): boolean {
  const granted = overview.currentAppInstallation?.accessScopes.map((s) => s.handle);
  return granted ? granted.includes("read_all_orders") : hasScope(storedScopes, "read_all_orders");
}

/**
 * Shopify (лише читання) проти бази застосунку. Замовлення звіряються поіменно (completeness.server.ts): обидва числа — з
 * одного переліку Shopify, тож різниця — це саме перелічені замовлення, а не інше правило дат чи часовий пояс. Пропущені
 * завантажує фонова перевірка — вона запускається одразу, але кнопка її не чекає.
 */
export async function compareWithShopify(db: DbOrTx, admin: AdminGraphql, since: string, now: Date = new Date()): Promise<CountComparison> {
  if (!parseIsoDate(since)) throw new DomainError("shopify.invalidDate", 400);
  // Динамічно: completeness.server → sync.server → цей модуль (без циклу під час завантаження).
  const { checkOrders, ordersImportStart, requestOrdersCheck, zonedDayStart } = await import("./completeness.server");
  const data = await admin<GqlShopOverview>(SHOP_OVERVIEW_QUERY);
  const shop = data.shop.myshopifyDomain;
  const [install] = await db.select({ scopes: shopInstallations.scopes }).from(shopInstallations).where(eq(shopInstallations.shop, shop));
  const timeZone = comparisonTimeZone(data.shop.ianaTimezone);
  const importStart = await ordersImportStart(db);
  const check = await checkOrders(db, admin, {
    shop,
    since,
    timeZone,
    now,
    importFrom: importStart ? zonedDayStart(importStart.since, timeZone) : null,
    reportOnly: true,
    readAllOrders: readsAllOrders(data, install?.scopes),
  });
  if (importStart && check.missing.some((m) => m.reason !== "queued")) await requestOrdersCheck(db, { now });
  const [productsN] = await db.select({ n: count() }).from(products).where(ne(products.status, "DELETED"));
  const [variantsN] = await db
    .select({ n: count() })
    .from(productVariants)
    .innerJoin(products, eq(products.id, productVariants.productId))
    .where(and(ne(products.status, "DELETED"), isNull(productVariants.removedAt)));
  const granted = data.currentAppInstallation?.accessScopes.map((s) => s.handle).sort() ?? null;
  // Збережені дозволи могли застаріти (новий дозвіл після схвалення): оновлюємо з відповіді Shopify.
  if (granted) {
    await db
      .update(shopInstallations)
      .set({ scopes: granted.join(","), updatedAt: new Date() })
      .where(and(eq(shopInstallations.shop, data.shop.myshopifyDomain), sql`${shopInstallations.scopes} is distinct from ${granted.join(",")}`));
  }
  return {
    shop: {
      name: data.shop.name,
      domain: data.shop.myshopifyDomain,
      primaryDomain: data.shop.primaryDomain?.host ?? null,
      currency: data.shop.currencyCode,
    },
    since,
    shopify: {
      orders: check.shopify.total,
      paidOrders: check.shopify.paid,
      products: data.products?.count ?? null,
      variants: data.variants?.count ?? null,
      precise: [data.products, data.variants].every((c) => !c || c.precision === "EXACT"),
    },
    local: { orders: check.inApp, products: Number(productsN?.n ?? 0), variants: Number(variantsN?.n ?? 0) },
    check,
    importStart,
    grantedScopes: granted,
  };
}

// ---------------------------------------------------------------------------
// Щоденна повна синхронізація каталогу (ланцюжок)
// ---------------------------------------------------------------------------

export const SCHEDULED_CATALOG_SYNC_DEDUPE_KEY = "catalog:scheduled";
export const SCHEDULED_CATALOG_SYNC_INTERVAL_MS = 24 * 60 * 60_000;
export const SCHEDULED_CATALOG_SYNC_FIRST_DELAY_MS = 3 * 60 * 60_000;

export async function scheduleCatalogSyncCheck(db: DbOrTx, opts: { now?: Date; delayMs?: number } = {}): Promise<boolean> {
  const now = opts.now ?? new Date();
  return enqueueJob(db, JOB.scheduledCatalogSync, {}, {
    dedupeKey: SCHEDULED_CATALOG_SYNC_DEDUPE_KEY,
    maxAttempts: 3,
    runAt: new Date(now.getTime() + (opts.delayMs ?? SCHEDULED_CATALOG_SYNC_INTERVAL_MS)),
  });
}

/**
 * Щоденна страхова повна синхронізація товарів (ціни, залишки, вага, фото; далі — колекції й габарити) на випадок
 * загублених webhooks. Спершу планує наступну перевірку; запускає лише для прив'язаного магазину після першої
 * повної синхронізації і коли синхронізація товарів ще не йде.
 */
export async function runScheduledCatalogSync(db: DbOrTx, now: Date = new Date()): Promise<"queued" | "not_bound" | "not_ready" | "already_running"> {
  await scheduleCatalogSyncCheck(db, { now });
  const shop = await boundShop(db);
  if (!shop) return "not_bound";
  const [install] = await db
    .select({ productsSyncedAt: shopInstallations.productsSyncedAt })
    .from(shopInstallations)
    .where(and(eq(shopInstallations.shop, shop), isNull(shopInstallations.uninstalledAt)));
  if (!install?.productsSyncedAt) return "not_ready";
  const [active] = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.type, JOB.productsPage), inArray(jobs.status, ["queued", "running"])))
    .limit(1);
  if (active) return "already_running";
  await enqueueJob(db, JOB.productsPage, { shop, after: null }, { dedupeKey: "products:start" });
  return "queued";
}
