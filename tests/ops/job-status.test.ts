/**
 * Стан фонової роботи (modules/jobs/status.server.ts) — одне джерело для картки власника, «Готовності до запуску» й
 * /healthz: чи працює обробник (рядок оренди), останній успіх / збій і наступний запуск кожного ланцюжка, загублені й
 * запізнілі ланцюжки. Вимкнене в налаштуваннях чи порожнє — не збій. PGlite, дані вигадані.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DatabaseHandle, Db } from "~/db/client.server";
import { appLeases, financeState, jobs, orders, settings, shipments } from "~/db/schema";
import { FINANCE_JOB } from "~/modules/finance/jobs";
import { INVENTORY_SYNC_JOB } from "~/modules/inventory-sync/jobs";
import { JOB_WORKER_LEASE } from "~/modules/jobs/lease.server";
import { JOB_SUPERSEDED_ERROR_PREFIX } from "~/modules/jobs/queue.server";
import { isRecurringJob, RECURRING_CHAINS } from "~/modules/jobs/recurring";
import { isChainTroubled, JOB_OVERDUE_MS, loadWorkerStatus, type ChainStatus } from "~/modules/jobs/status.server";
import { MONITORING_JOB } from "~/modules/monitoring/jobs";
import { DEFAULT_SETTINGS } from "~/modules/settings/schema";
import { JOB } from "~/modules/shopify-sync/jobs";
import { ensureRecurringChains } from "~/server/production-runtime.server";
import { openTestDatabase } from "../helpers";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = new Date("2026-12-28T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const later = (ms: number) => new Date(NOW.getTime() + ms);

let handle: DatabaseHandle;
let db: Db;
beforeAll(async () => {
  handle = await openTestDatabase();
  db = handle.db;
});
afterAll(async () => {
  await handle.close();
});
beforeEach(async () => {
  await db.delete(jobs);
  await db.delete(appLeases);
  await db.delete(settings);
  await db.delete(shipments);
  await db.delete(orders);
  await db.update(financeState).set({ backfilledAt: null, fxFetchedAt: null, fxFetchStatus: null });
});

async function setSetting(key: string, value: Record<string, unknown>) {
  await db.insert(settings).values({ key, value, updatedBy: "test" }).onConflictDoUpdate({ target: settings.key, set: { value } });
}
const status = () => loadWorkerStatus(db, NOW);
const chainOf = (chains: ChainStatus[], type: string) => chains.find((c) => c.type === type);
const add = (rows: Array<typeof jobs.$inferInsert>) => db.insert(jobs).values(rows);
const failedChain = (type: string, updatedAt: Date) => ({ type, status: "failed" as const, lastError: `${JOB_SUPERSEDED_ERROR_PREFIX}timeout`, updatedAt });

describe("the list of expected chains", () => {
  it("equals what the leader really schedules (everything switched on)", async () => {
    await setSetting("warehouse", { shopifyPush: "deltas" });
    await ensureRecurringChains(db);
    const queued = await db.selectDistinct({ type: jobs.type }).from(jobs);
    // Новий ланцюжок у production-runtime без рядка в RECURRING_CHAINS (або навпаки) — тут.
    expect(queued.map((r) => r.type).sort()).toEqual(RECURRING_CHAINS.map((c) => c.type).sort());
    expect(isRecurringJob(MONITORING_JOB.detect)).toBe(true);
    expect(isRecurringJob(JOB.syncOrder)).toBe(false);
  });

  it("right after scheduling nothing is missing or late", async () => {
    await setSetting("warehouse", { shopifyPush: "deltas" });
    await ensureRecurringChains(db);
    const { chains, totals } = await loadWorkerStatus(db, new Date());
    expect(chains.filter((c) => c.missing || c.late || isChainTroubled(c))).toEqual([]);
    expect(totals).toMatchObject({ overdue: 0, retrying: 0, dead24h: 0, failed24h: 0 });
  });
});

describe("the worker itself", () => {
  const lease = (holder: string, renewedAt: Date, expiresAt: Date) => db.insert(appLeases).values({ name: JOB_WORKER_LEASE, holder, renewedAt, expiresAt });

  it("never started: no lease row", async () => {
    expect(await status()).toMatchObject({ worker: "never", renewedAt: null, renewedSecondsAgo: null });
  });

  it("running: a live lease; the last sign of life is its renewal", async () => {
    await lease("wl-1", ago(4_000), later(26_000));
    expect(await status()).toMatchObject({ worker: "running", renewedAt: ago(4_000).toISOString(), renewedSecondsAgo: 4 });
  });

  it("stopped: the lease has expired (crash) or was released (deploy, shutdown)", async () => {
    await lease("wl-1", ago(2 * HOUR), ago(2 * HOUR - 30_000));
    expect(await status()).toMatchObject({ worker: "stopped", renewedSecondsAgo: 7_200 });
    await db.delete(appLeases);
    // Звільнено чисто: строк ще не минув би, але власника вже немає.
    await lease("released:wl-1", ago(1_000), later(20_000));
    expect(await status()).toMatchObject({ worker: "stopped", renewedSecondsAgo: 1 });
  });
});

describe("chains", () => {
  it("ok / waiting / running / failing / late / missing with the times of the last success, failure and the next run", async () => {
    await add([
      // Працює: останній успіх новіший за збій.
      { type: JOB.scheduledCatalogSync, status: "succeeded", updatedAt: ago(HOUR) },
      failedChain(JOB.scheduledCatalogSync, ago(30 * HOUR)),
      { type: JOB.scheduledCatalogSync, status: "queued", runAt: later(23 * HOUR) },
      // Ще не виконувався.
      { type: MONITORING_JOB.detect, status: "queued", runAt: later(3 * MIN) },
      // Виконується просто зараз (наступний уже в черзі).
      { type: FINANCE_JOB.snapshotScheduled, status: "running", runAt: ago(MIN) },
      { type: FINANCE_JOB.snapshotScheduled, status: "queued", runAt: later(HOUR) },
      // Останній запуск не вдався.
      { type: FINANCE_JOB.reconcileScheduled, status: "succeeded", updatedAt: ago(6 * HOUR) },
      failedChain(FINANCE_JOB.reconcileScheduled, ago(MIN)),
      { type: FINANCE_JOB.reconcileScheduled, status: "queued", runAt: later(30_000) },
      // Час минув понад 10 хв тому, а завдання досі чекає.
      { type: JOB.commandsPurge, status: "succeeded", updatedAt: ago(25 * HOUR) },
      { type: JOB.commandsPurge, status: "queued", runAt: ago(JOB_OVERDUE_MS + 1_000) },
      // Щойно настав час — ще не запізнення.
      { type: JOB.fulfillmentRefresh, status: "succeeded", updatedAt: ago(24 * HOUR) },
      { type: JOB.fulfillmentRefresh, status: "queued", runAt: ago(JOB_OVERDUE_MS - 1_000) },
      // Обірваний: остання ланка «не виконано», наступної немає.
      { type: INVENTORY_SYNC_JOB.scheduledReconcile, status: "succeeded", updatedAt: ago(12 * HOUR) },
      { type: INVENTORY_SYNC_JOB.scheduledReconcile, status: "dead", lastError: "boom", updatedAt: ago(6 * HOUR) },
    ]);
    const { chains } = await status();
    const at = (type: string) => {
      const { state, lastOkAt, lastFailAt, nextRunAt, missing, late } = chainOf(chains, type)!;
      return { state, lastOkAt, lastFailAt, nextRunAt, missing, late };
    };
    const calm = { missing: false, late: false };
    expect(at(JOB.scheduledCatalogSync)).toEqual({
      state: "ok",
      lastOkAt: ago(HOUR).toISOString(),
      lastFailAt: ago(30 * HOUR).toISOString(),
      nextRunAt: later(23 * HOUR).toISOString(),
      ...calm,
    });
    expect(at(MONITORING_JOB.detect)).toEqual({ state: "waiting", lastOkAt: null, lastFailAt: null, nextRunAt: later(3 * MIN).toISOString(), ...calm });
    expect(at(FINANCE_JOB.snapshotScheduled)).toMatchObject({ state: "running", ...calm });
    expect(at(FINANCE_JOB.reconcileScheduled)).toEqual({
      state: "failing",
      lastOkAt: ago(6 * HOUR).toISOString(),
      lastFailAt: ago(MIN).toISOString(),
      nextRunAt: later(30_000).toISOString(),
      ...calm,
    });
    expect(at(JOB.commandsPurge)).toMatchObject({ state: "late", missing: false, late: true });
    expect(at(JOB.fulfillmentRefresh)).toMatchObject({ state: "ok", ...calm });
    expect(at(INVENTORY_SYNC_JOB.scheduledReconcile)).toMatchObject({ state: "missing", nextRunAt: null, missing: true, late: false });
    expect(at(JOB.scheduledCollectionsSync)).toMatchObject({ state: "missing", lastOkAt: null, missing: true });
    // Уваги потребують лише збій, запізнення й загублений ланцюжок.
    const troubled = chains.filter(isChainTroubled).map((c) => c.state);
    expect(new Set(troubled)).toEqual(new Set(["failing", "late", "missing"]));
  });

  it("a chain that repeats the same job after a failure (stock push) is «failing» until it succeeds", async () => {
    await setSetting("warehouse", { shopifyPush: "deltas" });
    await add([
      { type: INVENTORY_SYNC_JOB.push, status: "succeeded", updatedAt: ago(2 * HOUR) },
      { type: INVENTORY_SYNC_JOB.push, status: "queued", attempts: 2, lastError: "timeout", updatedAt: ago(MIN), runAt: later(MIN) },
    ]);
    const { chains, totals } = await status();
    expect(chainOf(chains, INVENTORY_SYNC_JOB.push)).toMatchObject({ state: "failing", lastFailAt: ago(MIN).toISOString() });
    expect(totals.retrying).toBe(1);
  });

  it("switched off in the settings or nothing to do is not a failure — also without any queued job", async () => {
    // Типово: передачу залишків і курси НБУ вимкнено, накладних застосунку ще немає.
    const first = (await status()).chains;
    expect(chainOf(first, INVENTORY_SYNC_JOB.push)).toMatchObject({ state: "off", missing: false, late: false });
    expect(chainOf(first, FINANCE_JOB.fxFetchScheduled)).toMatchObject({ state: "off", missing: false });
    expect(chainOf(first, JOB.trackingPoll)).toMatchObject({ state: "idle", missing: false });
    expect(first.filter((c) => c.state === "off" || c.state === "idle").some(isChainTroubled)).toBe(false);

    await setSetting("tracking", { ...DEFAULT_SETTINGS.tracking, enabled: false });
    await setSetting("finance", { reports: { scheduledSnapshots: false } });
    const off = (await status()).chains;
    expect(chainOf(off, JOB.trackingPoll)).toMatchObject({ state: "off" });
    expect(chainOf(off, FINANCE_JOB.snapshotScheduled)).toMatchObject({ state: "off" });

    await setSetting("tracking", DEFAULT_SETTINGS.tracking);
    await setSetting("warehouse", { shopifyPush: "deltas" });
    await setSetting("finance", { fx: { nbuEnabled: true } });
    const [order] = await db
      .insert(orders)
      .values({ source: "shopify", orderNumber: "#1001", currency: "EUR", subtotal: "10.00", total: "10.00" })
      .returning({ id: orders.id });
    const waybill = { orderId: order!.id, carrierCode: "nova_post", mode: "live" as const, carrierReference: "OT-1001", createdBy: "test" };
    // Невдала спроба створення — ще не накладна.
    await db.insert(shipments).values({ ...waybill, status: "failed" });
    expect(chainOf((await status()).chains, JOB.trackingPoll)).toMatchObject({ state: "idle" });
    await db.insert(shipments).values({ ...waybill, status: "created", generation: 2, carrierReference: "OT-1001-2", waybillNumber: "20450000000001" });
    const on = (await status()).chains;
    for (const type of [JOB.trackingPoll, INVENTORY_SYNC_JOB.push, FINANCE_JOB.fxFetchScheduled]) {
      expect(chainOf(on, type), type).toMatchObject({ state: "missing", missing: true });
    }
  });

  it("the one-time finance backfill leaves the list when it is done", async () => {
    expect(chainOf((await status()).chains, FINANCE_JOB.backfillOrders)).toMatchObject({ state: "missing" });
    await db.update(financeState).set({ backfilledAt: NOW });
    const { chains } = await status();
    expect(chainOf(chains, FINANCE_JOB.backfillOrders)).toBeUndefined();
    expect(chains).toHaveLength(RECURRING_CHAINS.length - 1);
  });
});

describe("counters and rates", () => {
  it("counts jobs of every type; «not completed» and chain failures — only of the last 24 hours", async () => {
    await add([
      { type: JOB.syncOrder, status: "queued", dedupeKey: "a", runAt: later(MIN) },
      { type: JOB.syncOrder, status: "queued", dedupeKey: "b", attempts: 1, lastError: "timeout", runAt: ago(HOUR) },
      { type: JOB.syncOrder, status: "running" },
      { type: JOB.syncOrder, status: "dead", lastError: "boom", updatedAt: ago(23 * HOUR) },
      { type: JOB.syncOrder, status: "dead", lastError: "boom", updatedAt: ago(25 * HOUR) },
      failedChain(MONITORING_JOB.detect, ago(23 * HOUR)),
      failedChain(MONITORING_JOB.detect, ago(25 * HOUR)),
      // Замінене новішим без помилки ланцюжка — не збій.
      { type: MONITORING_JOB.detect, status: "failed", lastError: "retried by owner", updatedAt: ago(HOUR) },
    ]);
    const { totals, types } = await status();
    expect(totals).toEqual({ queued: 2, running: 1, retrying: 1, overdue: 1, dead24h: 1, failed24h: 1 });
    expect(types.map((t) => t.type)).toEqual([MONITORING_JOB.detect, JOB.syncOrder].sort());
    // Текстів помилок у стані немає: його читає й публічний /healthz.
    expect(JSON.stringify(await status())).not.toMatch(/boom|timeout|retried by owner/);
  });

  it("exchange rates: switched on or off, the result and the time of the last attempt", async () => {
    expect((await status()).fxRates).toEqual({ enabled: false, status: null, at: null });
    await setSetting("finance", { fx: { nbuEnabled: true } });
    await db.update(financeState).set({ fxFetchedAt: ago(HOUR), fxFetchStatus: "error:NBU_TIMEOUT" });
    expect((await status()).fxRates).toEqual({ enabled: true, status: "error:NBU_TIMEOUT", at: ago(HOUR).toISOString() });
    await setSetting("finance", { fx: { nbuEnabled: true, autoFetch: false } });
    expect((await status()).fxRates.enabled).toBe(false);
  });
});
