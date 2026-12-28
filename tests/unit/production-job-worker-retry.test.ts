/**
 * Етап 6, крок S4b (F1): фоновий обробник черги, якщо база недоступна під час старту сервера.
 * Раніше ensureJobWorker викликався один раз (entry.server): збій → обробник не запускався до перезапуску сервера,
 * хоча після відновлення бази запити й /healthz уже успішні (webhooks накопичувалися в jobs без обробки).
 * Тепер — повтор із затримкою (5 с, удвічі більша, до 5 хв); цикл обробника запускається рівно один раз.
 * Мережевих запитів немає: база, Shopify і всі планувальники підмінено (етап 7 — також щоденне очищення журналу команд
 * `scheduleCommandsPurge`: без підміни справжній enqueueJob на фіктивній базі кидав TypeError і старт повторювався;
 * етап 8 — так само щоденне очищення таблиць бота `scheduleMessengerPurge` і ланцюжок сповіщень `scheduleMessengerNotify`;
 * контроль проблем — ланцюжок детектора `scheduleMonitoringDetect`; завислі «Створюється» — `scheduleStuckCreatingCheck`).
 * Стабілізація (оренда лідера, modules/jobs/lease.server.ts): ланцюжки планує не ensureJobWorker, а обробник, коли стає
 * лідером (`onLeadership`), і далі поновлює (`onEnsure`); кроки планування незалежні; зупинка процесу —
 * globalThis.__otShutdown (server.mjs, SIGTERM).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ openFailures: 0, enqueueFailures: 0, shopifyPush: "deltas" }));
const close = vi.fn(async () => {});
const openPostgres = vi.fn(async () => {
  if (h.openFailures > 0) {
    h.openFailures -= 1;
    throw Object.assign(new Error("connect ECONNREFUSED 10.0.0.9:5432 (test)"), { code: "ECONNREFUSED" });
  }
  return { db: {} as never, driver: "pg" as const, close };
});
const workerShutdown = vi.fn(async (_timeoutMs?: number) => ({ finished: true, released: true }));
const startJobWorker = vi.fn((_db: unknown, _handlers: Record<string, unknown>, _opts?: { onLeadership?: () => Promise<void>; onEnsure?: () => Promise<void> }) => ({
  workerId: "wl-test",
  step: async () => 0,
  start() {},
  stop() {},
  isLeader: () => false,
  shutdown: workerShutdown,
}));
/** Обов'язки лідера, передані обробнику: onLeadership — планування після вступу, onEnsure — поновлення ланцюжків. */
const leaderDuty = (name: "onLeadership" | "onEnsure") => {
  const fn = startJobWorker.mock.calls[0]?.[2]?.[name];
  if (!fn) throw new Error(`worker not started with ${name}`);
  return fn();
};
const onLeadership = () => leaderDuty("onLeadership");
const enqueueWebhookSubscriptionCheck = vi.fn(async () => {
  if (h.enqueueFailures > 0) {
    h.enqueueFailures -= 1;
    throw new Error("Failed query: insert into jobs ... params: secret-ish (test)");
  }
});
const schedules = {
  scheduleTrackingPoll: vi.fn(async () => {}),
  ensureInventoryPushSweep: vi.fn(async () => {}),
  scheduleFullReconcileCheck: vi.fn(async () => {}),
  scheduleCollectionsSyncCheck: vi.fn(async () => {}),
  scheduleFulfillmentRefreshCheck: vi.fn(async () => {}),
  ensureFinanceSchedules: vi.fn(async () => {}),
  scheduleCommandsPurge: vi.fn(async () => true),
  // Етап 8: щоденне очищення таблиць Telegram-бота.
  scheduleMessengerPurge: vi.fn(async () => true),
  // Етап 8 (S8-3A): ланцюжок сповіщень бота (messenger.notify).
  scheduleMessengerNotify: vi.fn(async () => true),
  // Перехід на основний магазин: щоденна повна синхронізація товарів (shopify.catalog_scheduled).
  scheduleCatalogSyncCheck: vi.fn(async () => {}),
  // Контроль проблем: ланцюжок детектора (monitoring.detect).
  scheduleMonitoringDetect: vi.fn(async () => true),
  // Завислі «Створюється»: звірка лише читанням (shipments.reconcile_stuck).
  scheduleStuckCreatingCheck: vi.fn(async () => true),
  // Щоденна звірка повноти замовлень (shopify.orders_check).
  scheduleOrdersCheck: vi.fn(async () => true),
  // Автоматичне заповнення налаштувань: щогодинна перевірка (settings.autoconfig).
  scheduleAutoConfig: vi.fn(async () => true),
};
/** Перше автоматичне заповнення після старту: лише обов'язок нового лідера, не періодичне поновлення. */
const scheduleAutoConfigStart = vi.fn(async () => true);

vi.mock("~/db/client.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/db/client.server")>()),
  openPostgres,
}));
vi.mock("~/db/seed/seed.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/db/seed/seed.server")>()),
  seedReferenceData: vi.fn(async () => {}),
}));
vi.mock("~/lib/env.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/env.server")>()),
  getEnv: () => ({ DATABASE_URL: "postgres://ot:not-a-secret@db.example.invalid/ot", AUTO_MIGRATE: "false", SHOPIFY_APP_URL: "https://logistics.example.com" }),
}));
vi.mock("~/modules/settings/settings.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/modules/settings/settings.server")>()),
  getSetting: vi.fn(async () => ({ shopifyPush: h.shopifyPush })),
}));
vi.mock("~/modules/jobs/worker.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/modules/jobs/worker.server")>()),
  startJobWorker,
}));
vi.mock("~/modules/shopify-sync/handlers.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/modules/shopify-sync/handlers.server")>()),
  createSyncHandlers: vi.fn(() => ({})),
}));
vi.mock("~/modules/shopify-sync/webhook-subscriptions.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/modules/shopify-sync/webhook-subscriptions.server")>()),
  enqueueWebhookSubscriptionCheck,
}));
vi.mock("~/modules/shopify-sync/completeness.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/modules/shopify-sync/completeness.server")>()),
  scheduleOrdersCheck: schedules.scheduleOrdersCheck,
}));
vi.mock("~/modules/autoconfig/jobs.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/modules/autoconfig/jobs.server")>()),
  scheduleAutoConfig: schedules.scheduleAutoConfig,
  scheduleAutoConfigStart,
}));
vi.mock("~/modules/tracking/tracking.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/modules/tracking/tracking.server")>()),
  scheduleTrackingPoll: schedules.scheduleTrackingPoll,
}));
vi.mock("~/modules/inventory-sync/schedule.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/modules/inventory-sync/schedule.server")>()),
  ensureInventoryPushSweep: schedules.ensureInventoryPushSweep,
  scheduleFullReconcileCheck: schedules.scheduleFullReconcileCheck,
}));
vi.mock("~/modules/shopify-sync/collections.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/modules/shopify-sync/collections.server")>()),
  scheduleCollectionsSyncCheck: schedules.scheduleCollectionsSyncCheck,
}));
vi.mock("~/modules/shopify-sync/fulfillment-refresh.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/modules/shopify-sync/fulfillment-refresh.server")>()),
  scheduleFulfillmentRefreshCheck: schedules.scheduleFulfillmentRefreshCheck,
}));
vi.mock("~/modules/finance/jobs.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/modules/finance/jobs.server")>()),
  ensureFinanceSchedules: schedules.ensureFinanceSchedules,
}));
vi.mock("~/modules/bulk-operations/jobs.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/modules/bulk-operations/jobs.server")>()),
  scheduleCommandsPurge: schedules.scheduleCommandsPurge,
}));
vi.mock("~/modules/messenger/jobs.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/modules/messenger/jobs.server")>()),
  scheduleMessengerPurge: schedules.scheduleMessengerPurge,
  scheduleMessengerNotify: schedules.scheduleMessengerNotify,
}));

vi.mock("~/modules/shopify-sync/store-binding.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/modules/shopify-sync/store-binding.server")>()),
  scheduleCatalogSyncCheck: schedules.scheduleCatalogSyncCheck,
}));
vi.mock("~/modules/monitoring/jobs.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/modules/monitoring/jobs.server")>()),
  scheduleMonitoringDetect: schedules.scheduleMonitoringDetect,
}));
vi.mock("~/modules/shipments/stuck-creating.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/modules/shipments/stuck-creating.server")>()),
  scheduleStuckCreatingCheck: schedules.scheduleStuckCreatingCheck,
}));

const g = globalThis as unknown as { __otProdRuntimeInit?: unknown; __otShutdown?: (timeoutMs?: number) => Promise<void> };
const T0 = new Date("2026-12-02T10:00:00Z").getTime();

/** Дочекатися ланцюжків промісів після спрацювання таймера (setImmediate не підмінено). */
async function settle() {
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
}

describe("ensureJobWorker: start-up failure", () => {
  let lines: string[];
  const logged = (event: string) =>
    lines.map((l) => JSON.parse(l) as { message: string; data?: Record<string, unknown> }).filter((l) => l.message === event);

  // Перше завантаження всього робочого середовища на зайнятій машині триває десятки секунд: не за рахунок часу тесту.
  beforeAll(async () => {
    await import("~/server/production-runtime.server");
  }, 180_000);
  beforeEach(() => {
    vi.resetModules(); // стан ensureJobWorker (модуль) — новий для кожного тесту
    g.__otProdRuntimeInit = undefined;
    h.openFailures = 0;
    h.enqueueFailures = 0;
    h.shopifyPush = "deltas";
    g.__otShutdown = undefined;
    for (const fn of [openPostgres, close, startJobWorker, workerShutdown, enqueueWebhookSubscriptionCheck, scheduleAutoConfigStart, ...Object.values(schedules)]) fn.mockClear();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(T0);
    lines = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    g.__otProdRuntimeInit = undefined;
    g.__otShutdown = undefined;
  });

  it("database down at boot: retries with backoff and starts the worker once the database is back", async () => {
    h.openFailures = 2;
    const { ensureJobWorker } = await import("~/server/production-runtime.server");
    await ensureJobWorker();
    expect(startJobWorker).not.toHaveBeenCalled();
    expect(openPostgres).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(4_999);
    await settle();
    expect(openPostgres).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(openPostgres).toHaveBeenCalledTimes(2); // друга спроба — через 5 с
    expect(startJobWorker).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    expect(openPostgres).toHaveBeenCalledTimes(3); // третя — ще через 10 с, база відновилася
    expect(startJobWorker).toHaveBeenCalledTimes(1);
    // Ланцюжки планує лідер черги (оренда), а не кожен екземпляр під час старту.
    for (const fn of Object.values(schedules)) expect(fn).not.toHaveBeenCalled();
    await onLeadership();
    for (const fn of Object.values(schedules)) expect(fn).toHaveBeenCalledTimes(1);

    // Після успіху повторів немає.
    await vi.advanceTimersByTimeAsync(600_000);
    await settle();
    expect(openPostgres).toHaveBeenCalledTimes(3);
    expect(startJobWorker).toHaveBeenCalledTimes(1);

    expect(logged("job.worker_start_failed").map((l) => l.data)).toEqual([
      { errorType: "Error", errorCode: "ECONNREFUSED", attempt: 1, retryInMs: 5_000 },
      { errorType: "Error", errorCode: "ECONNREFUSED", attempt: 2, retryInMs: 10_000 },
    ]);
    expect(lines.join("\n")).not.toContain("10.0.0.9");
  });

  it("the new leader's scheduling fails: onLeadership rejects (the worker repeats it), the worker is started exactly once", async () => {
    h.enqueueFailures = 1;
    const { ensureJobWorker } = await import("~/server/production-runtime.server");
    await ensureJobWorker();
    expect(startJobWorker).toHaveBeenCalledTimes(1);
    // Збій планування — помилка повертається обробнику (журнал job.leader_setup_failed без SQL, повтор із затримкою
    // 5 с … 5 хв — tests/ops/worker-lease.test.ts), а не повторний запуск обробника.
    await expect(onLeadership()).rejects.toThrow();
    // Кроки незалежні: без перевірки підписок ланцюжки все одно заплановано.
    for (const fn of [...Object.values(schedules), scheduleAutoConfigStart]) expect(fn).toHaveBeenCalledTimes(1);
    expect(logged("job.schedule_failed").map((l) => l.data)).toEqual([{ schedule: "webhook_subscriptions", errorType: "Error" }]);
    await onLeadership();
    expect(enqueueWebhookSubscriptionCheck).toHaveBeenCalledTimes(2);
    expect(schedules.ensureFinanceSchedules).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(600_000);
    await settle();
    expect(startJobWorker).toHaveBeenCalledTimes(1);
    expect(openPostgres).toHaveBeenCalledTimes(1);
    expect(logged("job.worker_start_failed")).toHaveLength(0);
    expect(lines.join("\n")).not.toContain("secret-ish");
  });

  it("the periodic renewal repeats the chains only; any failing step leaves all the others scheduled", async () => {
    const { ensureJobWorker } = await import("~/server/production-runtime.server");
    await ensureJobWorker();
    await leaderDuty("onEnsure");
    for (const fn of Object.values(schedules)) expect(fn).toHaveBeenCalledTimes(1);
    expect(enqueueWebhookSubscriptionCheck).not.toHaveBeenCalled();
    expect(scheduleAutoConfigStart).not.toHaveBeenCalled();
    expect(logged("job.schedule_failed")).toHaveLength(0);

    const failing = Object.entries(schedules);
    for (const [name, broken] of failing) {
      for (const [, fn] of failing) fn.mockClear();
      broken.mockImplementationOnce(async () => {
        throw new Error("Failed query: insert into jobs ... params: secret-ish (test)");
      });
      await expect(leaderDuty("onEnsure"), name).rejects.toThrow();
      for (const [other, fn] of failing) expect(fn, `${name} fails, ${other} still runs`).toHaveBeenCalledTimes(1);
    }
    // Один рядок журналу на збій: який розклад, без тексту помилки (SQL, параметри).
    const steps = logged("job.schedule_failed").map((l) => l.data?.schedule);
    expect(steps).toHaveLength(failing.length);
    expect(new Set(steps).size).toBe(failing.length);
    expect(lines.join("\n")).not.toMatch(/secret-ish|insert into/);
  });

  it("the stock push sweep is scheduled only while the push to Shopify is switched on", async () => {
    h.shopifyPush = "off";
    const { ensureJobWorker } = await import("~/server/production-runtime.server");
    await ensureJobWorker();
    await onLeadership();
    await leaderDuty("onEnsure");
    expect(schedules.ensureInventoryPushSweep).not.toHaveBeenCalled();
    expect(schedules.scheduleFullReconcileCheck).toHaveBeenCalledTimes(2);
    h.shopifyPush = "deltas";
    await leaderDuty("onEnsure");
    expect(schedules.ensureInventoryPushSweep).toHaveBeenCalledTimes(1);
  });

  it("an extra call while a retry is pending replaces it: one retry chain, not two", async () => {
    h.openFailures = 10;
    const { ensureJobWorker } = await import("~/server/production-runtime.server");
    await ensureJobWorker(); // спроба 1 (t0) → повтор через 5 с
    await vi.advanceTimersByTimeAsync(1_000);
    await ensureJobWorker(); // позачергово (t0+1 с): база у вікні затримки → спроба 2, повтор через 10 с (t0+11 с)
    expect(openPostgres).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(9_999); // t0+10,999 с: скасований повтор (t0+5 с) не спрацював
    await settle();
    expect(openPostgres).toHaveBeenCalledTimes(1);
    expect(logged("job.worker_start_failed")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(openPostgres).toHaveBeenCalledTimes(2);
    expect(logged("job.worker_start_failed").map((l) => l.data?.attempt)).toEqual([1, 2, 3]);
  });

  it("concurrent calls while starting do not start a second worker", async () => {
    const { ensureJobWorker } = await import("~/server/production-runtime.server");
    await Promise.all([ensureJobWorker(), ensureJobWorker(), ensureJobWorker()]);
    await ensureJobWorker();
    expect(startJobWorker).toHaveBeenCalledTimes(1);
    expect(logged("job.worker_start_failed")).toHaveLength(0);
  });

  it("the worker gets every production handler, including the stuck «creating» check", async () => {
    const { ensureJobWorker } = await import("~/server/production-runtime.server");
    await ensureJobWorker();
    const handlers = startJobWorker.mock.calls[0]?.[1] ?? {};
    expect(Object.keys(handlers)).toContain("shipments.reconcile_stuck");
  });

  it("SIGTERM hook: __otShutdown stops the worker once (≤ 20 s for the running job), repeated calls share it", async () => {
    const { ensureJobWorker, WORKER_SHUTDOWN_TIMEOUT_MS } = await import("~/server/production-runtime.server");
    expect(WORKER_SHUTDOWN_TIMEOUT_MS).toBe(20_000);
    await ensureJobWorker();
    expect(typeof g.__otShutdown).toBe("function");
    await Promise.all([g.__otShutdown?.(20_000), g.__otShutdown?.(20_000)]);
    expect(workerShutdown).toHaveBeenCalledTimes(1);
    expect(workerShutdown).toHaveBeenCalledWith(20_000);
    // Після зупинки новий обробник не запускається.
    await ensureJobWorker();
    expect(startJobWorker).toHaveBeenCalledTimes(1);
  });

  it("SIGTERM while a start-up retry is pending: the retry is cancelled, no worker is started", async () => {
    h.openFailures = 1;
    const { ensureJobWorker } = await import("~/server/production-runtime.server");
    await ensureJobWorker();
    expect(openPostgres).toHaveBeenCalledTimes(1);
    await g.__otShutdown?.(20_000);
    await vi.advanceTimersByTimeAsync(600_000);
    await settle();
    expect(openPostgres).toHaveBeenCalledTimes(1);
    expect(startJobWorker).not.toHaveBeenCalled();
    expect(workerShutdown).not.toHaveBeenCalled();
  });

  it("SIGTERM while the runtime is still opening: the worker is not started afterwards", async () => {
    let openDb!: () => void;
    openPostgres.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          openDb = () => resolve({ db: {} as never, driver: "pg" as const, close });
        }),
    );
    const { ensureJobWorker } = await import("~/server/production-runtime.server");
    const starting = ensureJobWorker();
    await settle();
    await g.__otShutdown?.(20_000);
    openDb();
    await starting;
    await settle();
    expect(startJobWorker).not.toHaveBeenCalled();
  });
});
