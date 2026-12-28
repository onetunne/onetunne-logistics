import {
  initRuntimeWithBackoff,
  openPostgres,
  runtimeErrorLogFields,
  runtimeRetryDelayMs,
  type DatabaseHandle,
  type RuntimeInitState,
  type RuntimeInitStep,
} from "~/db/client.server";
import { seedReferenceData } from "~/db/seed/seed.server";
import { createCarrierRegistry, NovaGlobalAdapter } from "~/integrations/carriers";
import { NovaPostAdapter, NOVA_POST_CODE } from "~/integrations/carriers/nova-post/adapter.server";
import { NovaPostClient, NOVA_POST_ENDPOINTS } from "~/integrations/carriers/nova-post/client.server";
import type { CarrierAdapter, CarrierRegistry } from "~/integrations/carriers/types";
import { businessDate } from "~/lib/periods";
import { loadOfficialRates } from "~/modules/rates/official-fx.server";
import { getSetting, getSettings } from "~/modules/settings/settings.server";
import { getEnv } from "~/lib/env.server";
import { logger } from "~/lib/logger.server";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { createAutoConfigJobHandlers, scheduleAutoConfig, scheduleAutoConfigStart } from "~/modules/autoconfig/jobs.server";
import { startJobWorker, type JobHandlers, type JobWorker } from "~/modules/jobs/worker.server";
import { ORDERS_CHECK_FIRST_DELAY_MS, scheduleOrdersCheck } from "~/modules/shopify-sync/completeness.server";
import { createSyncHandlers, defaultAdmin } from "~/modules/shopify-sync/handlers.server";
import {
  createShipmentJobHandlers,
  scheduleStuckCreatingCheck,
  STUCK_CREATING_FIRST_DELAY_MS,
} from "~/modules/shipments/stuck-creating.server";
import { currentShop } from "~/modules/shopify-sync/sync.server";
import { SCHEDULED_CATALOG_SYNC_FIRST_DELAY_MS, scheduleCatalogSyncCheck } from "~/modules/shopify-sync/store-binding.server";
import { QueueingShopifyGateway } from "~/integrations/shopify/queueing-gateway.server";
import type { ShopifyGateway } from "~/integrations/shopify/types";
import { scheduleTrackingPoll } from "~/modules/tracking/tracking.server";
import type { ServiceContext } from "./types";
import { ensureInventoryPushSweep, scheduleFullReconcileCheck } from "~/modules/inventory-sync/schedule.server";
import { SCHEDULED_RECONCILE_FIRST_DELAY_MS } from "~/modules/inventory-sync/jobs";
import { SCHEDULED_COLLECTIONS_SYNC_FIRST_DELAY_MS, scheduleCollectionsSyncCheck } from "~/modules/shopify-sync/collections.server";
import { enqueueWebhookSubscriptionCheck, webhookConfigKey } from "~/modules/shopify-sync/webhook-subscriptions.server";
import { FULFILLMENT_REFRESH_FIRST_DELAY_MS, scheduleFulfillmentRefreshCheck } from "~/modules/shopify-sync/fulfillment-refresh.server";
import { ensureFinanceSchedules } from "~/modules/finance/jobs.server";
import { MONITORING_DETECT_FIRST_DELAY_MS, scheduleMonitoringDetect } from "~/modules/monitoring/jobs.server";
import { COMMANDS_PURGE_FIRST_DELAY_MS, scheduleCommandsPurge } from "~/modules/bulk-operations/jobs.server";
import {
  MESSENGER_NOTIFY_FIRST_DELAY_MS,
  MESSENGER_PURGE_FIRST_DELAY_MS,
  scheduleMessengerNotify,
  scheduleMessengerPurge,
} from "~/modules/messenger/jobs.server";

/**
 * Робоче середовище: PostgreSQL (DATABASE_URL). Тестовий перевізник тут НЕ реєструється —
 * у робочій версії неможливо створити тестову/фіктивну накладну.
 * Перевізники: Nova Post API v1.0 — за наявності NOVA_POSHTA_API_KEY (перевізник за замовчуванням);
 * реальне створення накладних — лише з NOVA_POST_SHIPMENTS_ENABLED=true (окремий дозвіл власника).
 * Nova Global — заглушка not_configured до отримання облікових даних за договором.
 */
export interface ProductionRuntime {
  handle: DatabaseHandle;
  carriers: CarrierRegistry;
  shopify: ShopifyGateway;
}

const g = globalThis as unknown as { __otProdRuntimeInit?: RuntimeInitState<ProductionRuntime> };

async function init(step: (name: RuntimeInitStep) => void): Promise<ProductionRuntime> {
  step("config");
  const env = getEnv();
  if (!env.DATABASE_URL) throw Object.assign(new Error("DATABASE_URL is not set"), { code: "DATABASE_URL_MISSING" });
  step("open");
  const handle = await openPostgres(env.DATABASE_URL, { migrate: env.AUTO_MIGRATE !== "false" });
  try {
    step("seed");
    await seedReferenceData(handle.db);
    step("setup");
    const db = handle.db;
    const novaGlobal = new NovaGlobalAdapter();
    const adapters: CarrierAdapter[] = [novaGlobal];
    let defaultCode: string = novaGlobal.code;
    if (env.NOVA_POSHTA_API_KEY) {
      const client = new NovaPostClient({ apiKey: env.NOVA_POSHTA_API_KEY, baseUrl: env.NOVA_POSHTA_API_BASE ?? NOVA_POST_ENDPOINTS.ua });
      adapters.push(
        new NovaPostAdapter({
          client,
          settings: () => getSettings(db),
          officialRates: (base) => loadOfficialRates(db, { base, date: businessDate(new Date()) }),
          allowShipmentCreation: env.NOVA_POST_SHIPMENTS_ENABLED,
        }),
      );
      defaultCode = NOVA_POST_CODE;
    }
    logger.info("carriers.registered", {
      carriers: adapters.map((a) => a.code).join(","),
      default: defaultCode,
      novaPostShipmentCreation: env.NOVA_POST_SHIPMENTS_ENABLED ? "enabled" : "disabled",
    });
    const shopify = new QueueingShopifyGateway(db, async () => (await currentShop(db))?.shop ?? null);
    return { handle, carriers: createCarrierRegistry(adapters, defaultCode), shopify };
  } catch (e) {
    // Невдалий запуск повторюється (після затримки) — пул закривається, інакше спроби вичерпали б з'єднання PostgreSQL.
    await handle.close().catch(() => {});
    throw e;
  }
}

export function productionServiceContext(runtime: ProductionRuntime): ServiceContext {
  return {
    mode: "production",
    db: runtime.handle.db,
    actor: SYSTEM_ACTOR,
    carriers: runtime.carriers,
    shopify: runtime.shopify,
    now: () => new Date(),
  };
}

let workerStarted = false;
let workerStartAttempts = 0;
let workerRetryTimer: ReturnType<typeof setTimeout> | undefined;
let worker: JobWorker | undefined;
let shuttingDown = false;
let shutdownPromise: Promise<void> | undefined;

/** Скільки зупинка процесу (SIGTERM) чекає поточне фонове завдання (server.mjs обмежує все 25 с; SIGKILL Render — 30 с). */
export const WORKER_SHUTDOWN_TIMEOUT_MS = 20_000;

/**
 * Усі обробники фонових завдань робочого середовища (типи, яких тут немає, обробник не бере — вони чекають у черзі).
 * Експорт — для тесту назв завдань: новий обробник без назви uk/en у modules/jobs/labels.ts ламає його.
 */
export function productionJobHandlers(runtime: ProductionRuntime): JobHandlers {
  const serviceContext = () => productionServiceContext(runtime);
  return {
    ...createSyncHandlers({
      db: runtime.handle.db,
      serviceContext,
      admin: defaultAdmin,
      webhooks: {
        configKey: webhookConfigKey(getEnv().SHOPIFY_APP_URL ?? ""),
        register: async (shop) => (await import("~/shopify.server")).registerShopWebhooks(shop),
      },
    }),
    // Завислі «Створюється» → звірка лише читанням (без створення накладних; stuck-creating.server.ts).
    ...createShipmentJobHandlers({ db: runtime.handle.db, serviceContext }),
    // Автоматичне заповнення порожніх налаштувань (modules/autoconfig): коміт — щоб після оновлення виконалися всі правила.
    ...createAutoConfigJobHandlers({ db: runtime.handle.db, serviceContext, build: process.env.RENDER_GIT_COMMIT ?? null, admin: defaultAdmin }),
  };
}

/**
 * Зупинка процесу (server.mjs: SIGTERM / SIGINT → globalThis.__otShutdown): запланований повтор запуску скасовується,
 * обробник перестає брати завдання, чекає поточне (≤ timeoutMs) і звільняє оренду — новий екземпляр бере роботу одразу.
 * Повторний виклик повертає ту саму зупинку.
 */
export function shutdownJobWorker(timeoutMs = WORKER_SHUTDOWN_TIMEOUT_MS): Promise<void> {
  shutdownPromise ??= (async () => {
    shuttingDown = true;
    if (workerRetryTimer) clearTimeout(workerRetryTimer);
    workerRetryTimer = undefined;
    if (worker) await worker.shutdown(timeoutMs);
  })();
  return shutdownPromise;
}

const shutdownHook = globalThis as unknown as { __otShutdown?: (timeoutMs?: number) => Promise<void> };

/**
 * Запускає фоновий обробник черги (один на процес). Викликається під час старту сервера.
 * Збій (напр. база недоступна під час старту) — повтор із затримкою runtimeRetryDelayMs, інакше черга не працювала б
 * до перезапуску сервера, хоча запити (і /healthz) після відновлення бази вже успішні. Цикл обробника — лише один.
 * Завдання бере й ланцюжки планує лише власник оренди job-worker (modules/jobs/lease.server.ts): під час розгортання
 * Render старий і новий екземпляри працюють одночасно, але черга обробляється одним.
 */
export async function ensureJobWorker(): Promise<void> {
  shutdownHook.__otShutdown = shutdownJobWorker;
  if (workerStarted || shuttingDown) return;
  workerStarted = true;
  // Позачерговий виклик скасовує очікуваний повтор — ланцюжок повторів лише один.
  if (workerRetryTimer) clearTimeout(workerRetryTimer);
  workerRetryTimer = undefined;
  try {
    const runtime = await getProductionRuntime();
    if (shuttingDown) return;
    if (!worker) {
      const db = runtime.handle.db;
      worker = startJobWorker(db, productionJobHandlers(runtime), {
        // Новий лідер (після старту, після іншого екземпляра) планує ланцюжки; збій — повтор із затримкою 5 с … 5 хв.
        onLeadership: () => scheduleRecurringJobs(db),
        // Далі поновлює їх кожні 30 хв: обірваний ланцюжок інакше чекав би наступного розгортання.
        onEnsure: () => ensureRecurringChains(db),
      });
    }
    workerStartAttempts = 0;
  } catch (e) {
    workerStarted = false;
    workerStartAttempts += 1;
    const retryInMs = runtimeRetryDelayMs(workerStartAttempts);
    logger.error("job.worker_start_failed", { ...runtimeErrorLogFields(e), attempt: workerStartAttempts, retryInMs });
    workerRetryTimer = setTimeout(() => void ensureJobWorker(), retryInMs);
    workerRetryTimer.unref();
  }
}

/** Крок планування: назва (для журналу) і постановка завдання в чергу. */
type ScheduleStep = readonly [name: string, run: () => Promise<unknown>];

/**
 * Кроки незалежні: збій одного не лишає без розкладу решту. Після всіх — перша помилка: новий лідер повторить усі кроки
 * із затримкою (уже заплановане не дублюється).
 */
async function runScheduleSteps(steps: readonly ScheduleStep[]): Promise<void> {
  const errors: unknown[] = [];
  for (const [name, run] of steps) {
    try {
      await run();
    } catch (e) {
      errors.push(e);
      logger.error("job.schedule_failed", { schedule: name, ...runtimeErrorLogFields(e) });
    }
  }
  if (errors.length > 0) throw errors[0];
}

/** Ланцюжки за розкладом. Новий ланцюжок — також рядок у modules/jobs/recurring.ts (стан для власника й /healthz). */
function recurringChainSteps(db: DatabaseHandle["db"]): ScheduleStep[] {
  return [
    // Ланцюжок опитування відстеження: одне очікуване завдання (dedupe), перше — через хвилину після старту.
    ["tracking", () => scheduleTrackingPoll(db, new Date(Date.now() + 60_000))],
    // Страхова передача складських змін у Shopify (етап 5): лише поки передачу ввімкнено, інакше завдання порожнє.
    [
      "stock_push",
      async () => {
        if ((await getSetting(db, "warehouse")).shopifyPush === "deltas") await ensureInventoryPushSweep(db);
      },
    ],
    // Планова повна звірка залишків із Shopify (кожні 6 год; лише читання; звіряє, коли облік відкрито).
    ["stock_reconcile", () => scheduleFullReconcileCheck(db, { delayMs: SCHEDULED_RECONCILE_FIRST_DELAY_MS })],
    // Щоденна повна синхронізація колекцій (шаблони комплектації «на колекцію»; лише читання Shopify).
    ["collections", () => scheduleCollectionsSyncCheck(db, { delayMs: SCHEDULED_COLLECTIONS_SYNC_FIRST_DELAY_MS })],
    // Застарілий статус виконання відправлених замовлень (загублений webhook) → повторне читання; лише читання Shopify.
    ["fulfillment_refresh", () => scheduleFulfillmentRefreshCheck(db, { delayMs: FULFILLMENT_REFRESH_FIRST_DELAY_MS })],
    // Етап 6 (точка підключення): ланцюжки фінансів (FX — лише з fx.nbuEnabled, звірка, початкове заповнення, знімки,
    // очікувані оцінки) — один виклик статичного реєстру modules/finance/jobs.server.ts.
    ["finance", () => ensureFinanceSchedules(db)],
    // Етап 7: щоденне очищення журналу команд і старих масових операцій (180 днів).
    ["commands_purge", () => scheduleCommandsPurge(db, { delayMs: COMMANDS_PURGE_FIRST_DELAY_MS })],
    // Етап 8: щоденне очищення таблиць Telegram-бота (журнал 180 днів, підтвердження, черга, коди прив'язки).
    ["messenger_purge", () => scheduleMessengerPurge(db, { delayMs: MESSENGER_PURGE_FIRST_DELAY_MS })],
    // Етап 8 (S8-3A): сповіщення бота — ланцюжок messenger.notify кожні 2 хв (джерела → черга, щоденні звіти; відправник
    // messenger.outbox ставиться ним, коли в черзі є рядки). Без TELEGRAM_BOT_TOKEN проходи лише переводять курсори.
    ["messenger_notify", () => scheduleMessengerNotify(db, { delayMs: MESSENGER_NOTIFY_FIRST_DELAY_MS })],
    // Щоденна страхова повна синхронізація каталогу (товари, ціни, залишки, вага; далі колекції й габарити).
    ["catalog", () => scheduleCatalogSyncCheck(db, { delayMs: SCHEDULED_CATALOG_SYNC_FIRST_DELAY_MS })],
    // Щоденна звірка повноти замовлень за id Shopify: пропущені (загублений webhook) дозавантажуються; лише читання Shopify.
    ["orders_check", () => scheduleOrdersCheck(db, { delayMs: ORDERS_CHECK_FIRST_DELAY_MS })],
    // Автоматичне заповнення: щогодини перевіряє, чи якомусь правилу час (dueAutoRules).
    ["autoconfig", () => scheduleAutoConfig(db)],
    // Контроль проблем: детектор кожні 10 хв (перший прохід — через 3 хв після старту).
    ["monitoring", () => scheduleMonitoringDetect(db, { delayMs: MONITORING_DETECT_FIRST_DELAY_MS })],
    // Завислі «Створюється» (процес загинув посеред запиту до перевізника): звірка кожні 5 хв, лише читання.
    ["stuck_waybills", () => scheduleStuckCreatingCheck(db, { delayMs: STUCK_CREATING_FIRST_DELAY_MS })],
  ];
}

/**
 * Поновлення ланцюжків (кожен — одне очікуване завдання з dedupe: частковий унікальний індекс jobs_queued_dedupe_uq, тож
 * повторний чи паралельний виклик з іншого екземпляра другого ланцюжка не створює й наявного не переносить). Лідер черги
 * повторює це кожні 30 хв (onEnsure): ланка, що стала «не виконано» або зникла, повертається без перезапуску.
 */
export async function ensureRecurringChains(db: DatabaseHandle["db"]): Promise<void> {
  await runScheduleSteps(recurringChainSteps(db));
}

/**
 * Усе, що планує новий лідер черги (ensureJobWorker → onLeadership): перевірка підписок і ланцюжки. Також — після переходу
 * на інший магазин (store-binding.server.ts очищає чергу) і після відновлення бази з копії.
 */
export async function scheduleRecurringJobs(db: DatabaseHandle["db"]): Promise<void> {
  await runScheduleSteps([
    // Підписки на webhooks наявного встановлення: нові теми після оновлення (етап 5 — collections/*) без повторної
    // авторизації власника (afterAuth для встановленого застосунку не гарантований).
    ["webhook_subscriptions", () => enqueueWebhookSubscriptionCheck(db)],
    // Нова версія → усі правила автоматичного заповнення за ≈ 90 с, а не з наступною щогодинною ланкою.
    ["autoconfig_start", () => scheduleAutoConfigStart(db)],
    ...recurringChainSteps(db),
  ]);
}

/** Після невдалого запуску — повтор не частіше, ніж дозволяє затримка (initRuntimeWithBackoff), журнал production.runtime_failed. */
export function getProductionRuntime(): Promise<ProductionRuntime> {
  g.__otProdRuntimeInit ??= {};
  return initRuntimeWithBackoff(g.__otProdRuntimeInit, init, { event: "production.runtime_failed" });
}
