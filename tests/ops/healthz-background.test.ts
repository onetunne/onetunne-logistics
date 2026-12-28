/**
 * Публічний /healthz → `background` (server/health-background.server.ts): за ним перевіряють, що нова версія справді працює у
 * фоні. Правила:
 * - код відповіді від нього не залежить: збій чи повільна база → null і ті самі 200 (Render перезапускає сервер після хвилини
 *   збоїв /healthz);
 * - 30 с — одна відповідь на всі опитування; запити — в одній транзакції лише для читання з межею 1,5 с;
 * - назовні — лише дозволені поля: жодних даних магазину, замовлень, помилок, id обробника, назв завдань і налаштувань.
 * PGlite; мережі немає, дані вигадані.
 */
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseHandle, Db, DbOrTx } from "~/db/client.server";
import { appLeases, financeState, jobs, settings, stores } from "~/db/schema";
import { AUTOCONFIG_STATE_FORMAT, type AutoConfigState } from "~/modules/autoconfig/engine.server";
import type { AutoRuleResult } from "~/modules/autoconfig/types";
import { FINANCE_JOB } from "~/modules/finance/jobs";
import { JOB_WORKER_LEASE } from "~/modules/jobs/lease.server";
import { JOB_SUPERSEDED_ERROR_PREFIX } from "~/modules/jobs/queue.server";
import { RECURRING_CHAINS } from "~/modules/jobs/recurring";
import { MESSENGER_JOB } from "~/modules/messenger/jobs";
import { MONITORING_JOB } from "~/modules/monitoring/jobs";
import { writeAppState } from "~/modules/settings/app-state.server";
import { JOB } from "~/modules/shopify-sync/jobs";
import { openTestDatabase } from "../helpers";

const h = vi.hoisted(() => ({
  env: {} as Record<string, unknown>,
  db: null as unknown,
  /** Налаштування з'єднання, з якими читається стан. */
  session: null as unknown,
  statusError: null as Error | null,
}));
vi.mock("~/lib/env.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/env.server")>()),
  getEnv: () => h.env,
}));
vi.mock("~/server/production-runtime.server", () => ({ getProductionRuntime: async () => ({ handle: { db: h.db } }) }));
vi.mock("~/modules/jobs/status.server", async (importOriginal) => {
  const original = await importOriginal<typeof import("~/modules/jobs/status.server")>();
  return {
    ...original,
    loadWorkerStatus: async (db: DbOrTx, now: Date) => {
      const seen = (await db.execute(
        sql`select current_setting('statement_timeout') as timeout, current_setting('transaction_read_only') as read_only`,
      )) as unknown as { rows: unknown[] };
      h.session = seen.rows[0];
      if (h.statusError) throw h.statusError;
      return original.loadWorkerStatus(db, now);
    },
  };
});

import { logger } from "~/lib/logger.server";
import { loader } from "~/routes/healthz";
import { loadHealthBackground } from "~/server/health-background.server";

const COMMIT = "abc1234def5678900000000000000000000000aa";
const SHOP = "very-private-shop.myshopify.com";
const HOLDER = "wl-0f0e0d0c-0b0a-4908-8706-050403020100";
const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = new Date("2026-12-28T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const later = (ms: number) => new Date(NOW.getTime() + ms);

let handle: DatabaseHandle;
beforeAll(async () => {
  handle = await openTestDatabase();
});
afterAll(async () => {
  await handle.close();
});
beforeEach(async () => {
  h.env = { DATABASE_URL: "postgres://ot:not-a-secret@db.example.invalid/ot", RENDER_GIT_COMMIT: COMMIT };
  h.statusError = null;
  h.db = instance();
  await handle.db.delete(jobs);
  await handle.db.delete(appLeases);
  await handle.db.delete(settings);
  await handle.db.update(stores).set({ shopDomain: SHOP });
  await handle.db.update(financeState).set({ backfilledAt: null, fxFetchedAt: null, fxFetchStatus: null });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Та сама база для «нового процесу»: відповідь кешується на екземпляр бази. */
const instance = (over: Partial<Record<"execute" | "transaction", unknown>> = {}): Db => Object.assign(Object.create(handle.db) as object, over) as Db;

async function poll() {
  const res = await loader();
  const text = await res.text();
  const body = JSON.parse(text) as { status: string; checks: Record<string, string>; background: Record<string, unknown> | null };
  return { status: res.status, headers: res.headers, text, body };
}

const autoConfigState = (build: string | null, states: Array<AutoRuleResult["state"]>): AutoConfigState => ({
  finishedAt: ago(HOUR).toISOString(),
  build,
  results: states.map((state, i) => ({
    id: (["trackingLink", "currencyRates", "customsPayer", "countryRules", "wheelieBarMaterial"] as const)[i]!,
    at: ago(HOUR).toISOString(),
    build,
    state,
  })),
  changes: [],
  memory: {},
});
const saveAutoConfig = (state: AutoConfigState) =>
  writeAppState(handle.db, { key: "state.autoconfig", format: AUTOCONFIG_STATE_FORMAT, shop: SHOP }, state, { now: NOW, actorId: "system" });

/** Робочий стан: лідер живий, ланцюжки в черзі, є невиконані завдання замовлень, один ланцюжок загублено. */
async function workingDay() {
  await handle.db.insert(appLeases).values({ name: JOB_WORKER_LEASE, holder: HOLDER, renewedAt: ago(4_000), expiresAt: later(26_000) });
  await handle.db.insert(jobs).values([
    ...RECURRING_CHAINS.filter((c) => c.type !== MONITORING_JOB.detect).map((c) => ({ type: c.type, status: "queued" as const, runAt: later(HOUR) })),
    { type: JOB.trackingPoll, status: "succeeded", updatedAt: ago(30 * MIN) },
    { type: FINANCE_JOB.reconcile, status: "succeeded", updatedAt: ago(2 * HOUR) },
    { type: JOB.productsPage, status: "succeeded", updatedAt: ago(5 * HOUR) },
    { type: MESSENGER_JOB.notify, status: "succeeded", updatedAt: ago(MIN) },
    // Три замовлення: по завданню на кожне — назовні лише «один вид завдань».
    ...[1001, 1002, 1003].map((n) => ({
      type: JOB.syncOrder,
      status: "dead" as const,
      payload: { orderGid: `gid://shopify/Order/${n}` },
      dedupeKey: `order:${n}`,
      lastError: `ACCESS_DENIED for order #${n}`,
      updatedAt: ago(HOUR),
    })),
    { type: JOB.syncOrder, status: "succeeded", updatedAt: ago(7 * MIN) },
    { type: JOB.syncOrder, status: "queued", dedupeKey: "order:1004", attempts: 1, lastError: "timeout", runAt: ago(HOUR) },
    { type: FINANCE_JOB.syncOrder, status: "queued", dedupeKey: "order:1005", attempts: 1, lastError: "timeout", runAt: later(MIN) },
    { type: MONITORING_JOB.detect, status: "failed", lastError: `${JOB_SUPERSEDED_ERROR_PREFIX}secret text`, updatedAt: ago(HOUR) },
  ]);
  await handle.db.insert(settings).values({ key: "finance", value: { fx: { nbuEnabled: true } }, updatedBy: "test" });
  await handle.db.update(financeState).set({ fxFetchedAt: ago(3 * HOUR), fxFetchStatus: "error:NBU_HTTP_503" });
  await saveAutoConfig(autoConfigState(COMMIT, ["applied", "done", "waiting", "failed", "applied"]));
}

describe("/healthz: background work", () => {
  it("worker, lost and failing jobs, last successes, rates and automatic settings of this very version", async () => {
    await workingDay();
    const r = await poll();
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(r.body).toEqual({
      status: "ok",
      checks: { demoDb: "disabled", db: "ok" },
      instance: { commit: "abc1234", startedAt: expect.any(String), telegramToken: false },
      background: {
        worker: "running",
        renewedSecondsAgo: 4,
        overdue: 1,
        retrying: 2,
        dead24h: 1,
        failed24h: 1,
        missingChains: 1,
        lastOk: {
          tracking: ago(30 * MIN).toISOString(),
          financeReconcile: ago(2 * HOUR).toISOString(),
          catalog: ago(5 * HOUR).toISOString(),
          notifications: ago(MIN).toISOString(),
        },
        fxRates: { enabled: true, status: "error", at: ago(3 * HOUR).toISOString() },
        autoConfig: { currentBuild: true, applied: 2, done: 1, owner: 0, waiting: 1, failed: 1 },
      },
    });
    // Запити — у транзакції лише для читання з межею 1,5 с; з'єднання повертається в пул без неї.
    expect(h.session).toEqual({ timeout: "1500ms", read_only: "on" });
    const after = (await handle.db.execute(sql`select current_setting('statement_timeout') as timeout`)) as unknown as { rows: unknown[] };
    expect(after.rows).toEqual([{ timeout: "0" }]);
  });

  it("nothing private leaves the server: shop, orders, error texts, worker id, names of jobs, settings and rules", async () => {
    await workingDay();
    const { text, body } = await poll();
    for (const secret of [SHOP, "very-private", HOLDER, "wl-", "ACCESS_DENIED", "secret text", "timeout", "NBU_HTTP_503", "gid://", "#100", "1003", COMMIT]) {
      expect(text, secret).not.toContain(secret);
    }
    // Коли востаннє синхронізовано замовлення (тобто коли є продажі), — не видно.
    expect(text).not.toContain(ago(7 * MIN).toISOString());
    for (const type of [...Object.values(JOB), ...Object.values(FINANCE_JOB), ...RECURRING_CHAINS.map((c) => c.type)]) expect(text, type).not.toContain(type);
    for (const name of ["trackingLink", "currencyRates", "wheelieBarMaterial", "nbuEnabled", "shopifyPush"]) expect(text, name).not.toContain(name);
    // Лише дозволені поля: нове поле — свідоме рішення, а не наслідок зміни модуля стану.
    const keys: string[] = [];
    const walk = (value: unknown, path: string) => {
      if (!value || typeof value !== "object") return void keys.push(path);
      for (const [k, v] of Object.entries(value)) walk(v, path ? `${path}.${k}` : k);
    };
    walk(body.background, "");
    expect(keys.sort()).toEqual(
      [
        ...["worker", "renewedSecondsAgo", "overdue", "retrying", "dead24h", "failed24h", "missingChains"],
        ...["tracking", "financeReconcile", "catalog", "notifications"].map((k) => `lastOk.${k}`),
        ...["enabled", "status", "at"].map((k) => `fxRates.${k}`),
        ...["currentBuild", "applied", "done", "owner", "waiting", "failed"].map((k) => `autoConfig.${k}`),
      ].sort(),
    );
  });

  it("automatic settings: «current» only when every rule was run by the version that answers; none yet → null", async () => {
    const read = async () => (await loadHealthBackground(instance(), "abc1234"))!.autoConfig;
    expect(await read()).toBeNull();
    // Попередня версія або прохід нової ще не завершено (build = null).
    await saveAutoConfig(autoConfigState("0000000def5678900000000000000000000000aa", ["done"]));
    expect(await read()).toEqual({ currentBuild: false, applied: 0, done: 1, owner: 0, waiting: 0, failed: 0 });
    await saveAutoConfig(autoConfigState(null, ["owner", "failed"]));
    expect(await read()).toEqual({ currentBuild: false, applied: 0, done: 0, owner: 1, waiting: 0, failed: 1 });
    await saveAutoConfig(autoConfigState(COMMIT.toUpperCase(), ["done"]));
    expect(await read()).toMatchObject({ currentBuild: true });
    // Коміт процесу невідомий — «ця версія» не стверджується.
    await saveAutoConfig(autoConfigState(null, ["done"]));
    expect((await loadHealthBackground(instance(), null))!.autoConfig).toMatchObject({ currentBuild: false });
  });

  it("an empty database: never started, everything missing — still 200", async () => {
    const { status, body } = await poll();
    expect(status).toBe(200);
    expect(body.background).toMatchObject({
      worker: "never",
      renewedSecondsAgo: null,
      lastOk: { tracking: null, financeReconcile: null, catalog: null, notifications: null },
      fxRates: { enabled: false, status: null, at: null },
      autoConfig: null,
    });
    expect(body.background!.missingChains).toBeGreaterThan(5);
  });
});

describe("/healthz: the background block never makes the server unhealthy", () => {
  it("a failed query → background null, 200, the reason only in the log and without its text", async () => {
    const warn = vi.spyOn(logger, "warn");
    h.statusError = Object.assign(new Error("Failed query: select secret-ish from jobs"), { code: "57014" });
    const r = await poll();
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: "ok", checks: { db: "ok" }, background: null });
    expect(warn.mock.calls).toEqual([["health.background_failed", { errorType: "Error", errorCode: "57014" }]]);
  });

  it("a hanging database (no free connection): null after 2.5 s, 200; the next polls answer at once without new queries", async () => {
    const transaction = vi.fn(() => new Promise<never>(() => {}));
    h.db = instance({ transaction });
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(NOW);
    let answered = false;
    const answer = poll().finally(() => (answered = true));
    // Крок 0 мс лише дає виконатися справжньому вводу-виводу: годинник стоїть.
    while (transaction.mock.calls.length === 0 && !answered) await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2_499);
    expect(answered).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const r = await answer;
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: "ok", background: null });
    expect((await poll()).body.background).toBeNull();
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it("the database check itself fails: 503 as before, no background queries", async () => {
    const transaction = vi.fn();
    h.db = instance({ execute: vi.fn(async () => Promise.reject(new Error("connect ECONNREFUSED (test)"))), transaction });
    const r = await poll();
    expect(r.status).toBe(503);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(r.body).toMatchObject({ status: "degraded", checks: { db: "error" }, background: null });
    expect(transaction).not.toHaveBeenCalled();
  });

  it("one answer for 30 s: also for polls at the same moment; then it is read again", async () => {
    const transaction = vi.fn(handle.db.transaction.bind(handle.db));
    const db = instance({ transaction });
    h.db = db;
    const both = await Promise.all([loadHealthBackground(db, "abc1234"), loadHealthBackground(db, "abc1234")]);
    expect(both.map((b) => b?.worker)).toEqual(["never", "never"]);
    expect(transaction).toHaveBeenCalledTimes(1);
    await handle.db.insert(appLeases).values({ name: JOB_WORKER_LEASE, holder: HOLDER, renewedAt: NOW, expiresAt: later(HOUR) });
    vi.setSystemTime(later(29_999));
    expect((await poll()).body.background?.worker).toBe("never");
    expect(transaction).toHaveBeenCalledTimes(1);
    vi.setSystemTime(later(30_000));
    expect((await poll()).body.background).toMatchObject({ worker: "running", renewedSecondsAgo: 30 });
    expect(transaction).toHaveBeenCalledTimes(2);
  });
});
