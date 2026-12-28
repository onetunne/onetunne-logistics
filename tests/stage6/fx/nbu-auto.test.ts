/**
 * Автоматичні курси НБУ: увімкнення одразу ставить перше отримання (навіть коли ланцюжок уже в черзі), історія
 * заповнюється сама (один раз, лише валюти, які публікує НБУ), а завдання стає «мертвим» (→ повідомлення власнику)
 * лише коли курси справді застаріли, і не частіше разу на добу.
 */
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fxRates, jobs, orders } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { NbuFetchError } from "~/integrations/fx/nbu.server";
import type { OfficialFxRateSource } from "~/integrations/directories/types";
import { addDays, businessDate, eachDay } from "~/lib/periods";
import { FINANCE_JOB } from "~/modules/finance/jobs";
import { ensureSchedules, handlers } from "~/modules/fx/jobs.server";
import { requestNbuBackfill, runFxBackfill, runFxFetch, setNbuEnabled } from "~/modules/fx/nbu-fetch.server";
import { enqueueNbuGaps, findNbuGaps } from "~/modules/fx/nbu-gaps.server";
import { getNbuState } from "~/modules/fx/queries.server";
import { runJobsOnce } from "~/modules/jobs/worker.server";
import { createTestEnv, OWNER, type TestEnv } from "../../helpers";

let env: TestEnv;
const NOW = new Date("2026-12-28T10:00:00Z");
const TODAY = "2026-12-28";
beforeAll(async () => {
  env = await createTestEnv({ seed: false });
});
afterAll(() => env.close());
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  await env.handle.db.delete(jobs);
  await env.handle.db.delete(fxRates);
});
afterEach(() => vi.useRealTimers());

const ctx = (actor = OWNER) => ({ ...env.ctx(actor), mode: "production" as const, now: () => new Date() });
const deps = () => ({ db: env.handle.db, serviceContext: () => ctx(SYSTEM_ACTOR), admin: async () => { throw new Error("no Shopify"); } });
const of = (type: string, status: "queued" | "dead" | "succeeded" = "queued") =>
  env.handle.db.select().from(jobs).where(and(eq(jobs.type, type), eq(jobs.status, status)));
/** Джерело: EUR і USD на кожен день вікна до сьогодні + 1; `fail` — збій замість відповіді; `usdFrom` — раніше курсу USD немає. */
function source(opts: { fail?: () => Error | null; empty?: boolean; usdFrom?: string } = {}): OfficialFxRateSource & { calls: Array<{ from: string; to: string; currency?: string }> } {
  const calls: Array<{ from: string; to: string; currency?: string }> = [];
  return {
    source: "nbu",
    calls,
    async fetchRates(input) {
      calls.push(input);
      const e = opts.fail?.();
      if (e) throw e;
      if (opts.empty) return [];
      const last = addDays(businessDate(new Date()), 1);
      return eachDay({ from: input.from, to: input.to })
        .filter((d) => d <= last)
        .flatMap((d) => ["EUR", "USD"].map((currency) => ({ currency, effectiveDate: d, rate: currency === "EUR" ? "48.0000" : "44.8000", units: 1, setOn: null })))
        .filter((r) => !input.currency || r.currency === input.currency)
        .filter((r) => r.currency !== "USD" || !opts.usdFrom || r.effectiveDate >= opts.usdFrom);
    },
  };
}
const order = (placedAt: string, currency = "EUR", n = placedAt + currency) => ({
  source: "shopify" as const, orderNumber: `#${n}`, currency, subtotal: "50.00", shippingPaid: "10.00", total: "60.00", placedAt: new Date(placedAt),
});

describe("switching NBU on", () => {
  it("queues the first fetch at once even though the 6-hour chain is already waiting (production start)", async () => {
    await ensureSchedules(env.handle.db);
    // Ланка, яка ще не знає про ввімкнення, стоїть на кілька годин уперед.
    await env.handle.db.update(jobs).set({ runAt: new Date(NOW.getTime() + 5 * 3_600_000) });
    expect(await setNbuEnabled(ctx(SYSTEM_ACTOR), { enabled: true, reason: "Доручення власника" })).toMatchObject({ ok: true });
    const fetches = await of(FINANCE_JOB.fxFetch);
    expect(fetches).toHaveLength(1);
    expect(fetches[0]!.runAt.getTime()).toBeLessThanOrEqual(NOW.getTime());
    expect(await of(FINANCE_JOB.fxFetchScheduled)).toHaveLength(1);
    expect(await setNbuEnabled(ctx(), { enabled: false })).toMatchObject({ ok: true });
  });
});

describe("history heals itself", () => {
  beforeAll(async () => {
    vi.useRealTimers();
    await env.handle.db.insert(orders).values([order("2026-10-20T09:00:00Z"), order("2026-11-05T09:00:00Z", "USD"), order("2026-12-20T09:00:00Z", "ISK")]);
  });
  beforeEach(async () => {
    expect((await setNbuEnabled(ctx(), { enabled: true })).ok).toBe(true);
    await env.handle.db.delete(jobs);
  });

  it("nothing is requested before the first successful fetch, and never for a currency NBU does not publish", async () => {
    expect(await findNbuGaps(env.handle.db, TODAY)).toEqual([]);
    await runFxFetch(env.handle.db, { source: source(), now: NOW });
    const gaps = await findNbuGaps(env.handle.db, TODAY);
    expect(gaps).toEqual([
      { currency: "EUR", from: "2026-10-20", to: "2026-12-24" },
      { currency: "USD", from: "2026-10-20", to: "2026-12-24" },
    ]);
  });

  it("the regular job fills every missing day once: fetch → one-currency backfills → no gaps, nothing queued again", async () => {
    const src = source();
    const h = handlers(deps(), { source: src });
    await env.handle.db.insert(jobs).values({ type: FINANCE_JOB.fxFetch, payload: {}, runAt: NOW });
    await runJobsOnce(env.handle.db, h, { now: () => new Date(NOW.getTime() + 5 * 60_000), limit: 20 });
    expect(src.calls.slice(1)).toEqual([
      { currency: "EUR", from: "2026-10-20", to: "2026-12-24" },
      { currency: "USD", from: "2026-10-20", to: "2026-12-24" },
    ]);
    expect(await findNbuGaps(env.handle.db, TODAY)).toEqual([]);
    expect(await enqueueNbuGaps(env.handle.db, NOW)).toBe(0);
    const [n] = await env.handle.db.select({ n: sql<number>`count(*)::int` }).from(fxRates).where(eq(fxRates.currency, "EUR"));
    expect(n!.n).toBe(71);
  });

  it("an outage longer than the 3-day window leaves a hole that the next successful fetch queues exactly once", async () => {
    await runFxFetch(env.handle.db, { source: source(), now: NOW });
    await runFxBackfill(env.handle.db, { source: source(), currency: "EUR", from: "2026-10-20", to: "2026-12-24" });
    await runFxBackfill(env.handle.db, { source: source(), currency: "USD", from: "2026-10-20", to: "2026-12-24" });
    await env.handle.db.delete(fxRates).where(sql`${fxRates.effectiveDate} between '2026-12-10' and '2026-12-17'`);
    await env.handle.db.delete(jobs);
    expect(await enqueueNbuGaps(env.handle.db, NOW)).toBe(2);
    expect(await enqueueNbuGaps(env.handle.db, NOW)).toBe(0);
    expect((await of(FINANCE_JOB.fxBackfill)).map((j) => j.payload)).toEqual(
      expect.arrayContaining([
        { currency: "EUR", from: "2026-12-10", to: "2026-12-17" },
        { currency: "USD", from: "2026-12-10", to: "2026-12-17" },
      ]),
    );
  });

  it("dates the NBU does not have are asked again once a week, not every day", async () => {
    const h = handlers(deps(), { source: source({ usdFrom: "2026-12-01" }) });
    await env.handle.db.insert(jobs).values({ type: FINANCE_JOB.fxFetch, payload: {}, runAt: NOW });
    await runJobsOnce(env.handle.db, h, { now: () => new Date(NOW.getTime() + 5 * 60_000), limit: 20 });
    // USD: перше вікно 20.10–24.12 дало курси лише з 01.12 — лишилася «дірка», якої НБУ не має.
    expect(await findNbuGaps(env.handle.db, TODAY)).toEqual([{ currency: "USD", from: "2026-10-20", to: "2026-11-30" }]);
    expect(await enqueueNbuGaps(env.handle.db, NOW)).toBe(1);
    await runJobsOnce(env.handle.db, h, { now: () => new Date(NOW.getTime() + 5 * 60_000), limit: 20 });
    expect(await enqueueNbuGaps(env.handle.db, new Date(NOW.getTime() + 60 * 60_000))).toBe(0);
    expect(await enqueueNbuGaps(env.handle.db, new Date(NOW.getTime() + 8 * 24 * 60 * 60_000))).toBeGreaterThanOrEqual(1);
  });

  it("a manual one-currency backfill does not overwrite the shown state of the regular update", async () => {
    await runFxFetch(env.handle.db, { source: source(), now: NOW });
    expect(await getNbuState(ctx())).toMatchObject({ lastStatus: "ok", latestNbuDate: "2026-12-29" });
    await requestNbuBackfill(ctx(), { currency: "EUR", from: "2020-01-01", to: "2020-01-31" });
    await expect(runFxBackfill(env.handle.db, { source: source({ fail: () => new NbuFetchError("timeout", true) }), currency: "EUR", from: "2020-01-01", to: "2020-01-31", now: NOW })).rejects.toThrow();
    expect(await getNbuState(ctx())).toMatchObject({ lastStatus: "ok" });
  });
});

describe("one calm alert instead of a stream", () => {
  /** Години без НБУ: розклад кожні 6 год, усі спроби кожного завдання. Повертає, коли завдання ставало «мертвим». */
  async function silent(hours: number, fail: () => Error | null, opts: { empty?: boolean } = {}): Promise<number[]> {
    const h = handlers(deps(), { source: source({ fail, empty: opts.empty }) });
    const dead: number[] = [];
    let seen = 0;
    for (let m = 0; m <= hours * 60; m += 360) {
      vi.setSystemTime(NOW.getTime() + m * 60_000);
      await env.handle.db.insert(jobs).values({ type: FINANCE_JOB.fxFetch, payload: {}, runAt: new Date(), maxAttempts: 4 });
      for (let k = 0; k < 5; k++) {
        vi.setSystemTime(NOW.getTime() + m * 60_000 + k * 130_000);
        await runJobsOnce(env.handle.db, h, { now: () => new Date() });
      }
      const n = (await of(FINANCE_JOB.fxFetch, "dead")).length;
      if (n > seen) dead.push(m / 60);
      seen = n;
    }
    return dead;
  }
  beforeEach(async () => {
    expect((await setNbuEnabled(ctx(), { enabled: true })).ok).toBe(true);
    await env.handle.db.delete(jobs);
  });
  const timeout = () => new NbuFetchError("timeout", true);

  it("fresh rates + 24 h of silence → no alert; the failure is visible in the state", async () => {
    await runFxFetch(env.handle.db, { source: source(), now: NOW });
    expect(await silent(24, timeout)).toEqual([]);
    expect(await getNbuState(ctx())).toMatchObject({ lastStatus: "error:timeout", latestNbuDate: "2026-12-29" });
  });

  it("five days of silence → alerts only when the newest rate is older than 2 days, once a day", async () => {
    await runFxFetch(env.handle.db, { source: source(), now: NOW });
    const dead = await silent(5 * 24, timeout);
    // Найновіший курс — 29.12; застарілим (старший за 2 дні) він стає 01.01 00:00 Києва = 31.12 22:00 UTC, тобто рівно
    // через 84 год після початку; далі — раз на добу (пауза 20 год + 6-годинний розклад).
    expect(dead).toEqual([84, 108]);
  });

  it("never reachable (403 from a protected site) or always empty → one alert at once, then once a day", async () => {
    expect(await silent(24, () => new NbuFetchError("http_403", false))).toEqual([0, 24]);
    vi.setSystemTime(NOW);
    await env.handle.db.delete(jobs);
    expect(await silent(12, () => null, { empty: true })).toEqual([0]);
  });
});
