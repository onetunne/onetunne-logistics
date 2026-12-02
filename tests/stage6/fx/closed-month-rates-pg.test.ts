/**
 * Етап 6, S5 (R1-00): блокування додавання ручного курсу на дату закритого місяця — на справжньому PostgreSQL (§20.3;
 * лише з TEST_DATABASE_URL). Порядок: курс дати (FIOP `fx-rate:<CUR>:<дата>`) → валюта минулих місяців (FIOP
 * `fx-rate-closed:<CUR>`) → місяць (FIPE спільно) → рядки.
 * 1. Два додавання однієї валюти в закритому місяці на близькі дати: друге чекає на блокування валюти й після фіксації
 *    першого бачить його курс як запасний → відмова (інакше обидва перевірили б «курсу немає» паралельно, і друге змінило б
 *    запасний курс, який щойно дало перше).
 * 2. Місяць закривають паралельно (FIPE ексклюзивно): збереження курсу чекає на FIPE і читає стан місяця ПІСЛЯ закриття →
 *    у закритому місяці наявний (запасний) курс не замінюється.
 */
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "~/db/client.server";
import { financePeriods, fxRates } from "~/db/schema";
import { lockFinancePeriodExclusive } from "~/modules/finance/core/locks.server";
import { DEFAULT_STORE_ID } from "~/modules/finance/core/store.server";
import { saveManualRate } from "~/modules/fx/manual-rates.server";
import { lockClosedMonthRates } from "~/modules/fx/rate-lock.server";
import { createTestEnv, OWNER, type TestEnv } from "../../helpers";
import { closeMonth, prodCtx } from "./helpers";

async function lockWaiters(db: Db): Promise<number> {
  const r = (await db.execute(sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)) as unknown as { rows: Array<{ n: number }> };
  return Number(r.rows[0]?.n ?? 0);
}

async function waitUntil(cond: () => Promise<boolean> | boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Окремий сеанс: виконує `body` у транзакції й тримає її відкритою до виклику повернутої функції (фіксація). */
async function holdTx(db: Db, body: (tx: Parameters<Parameters<Db["transaction"]>[0]>[0]) => Promise<void>): Promise<() => Promise<void>> {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let taken!: () => void;
  const ready = new Promise<void>((r) => (taken = r));
  const tx = db.transaction(async (t) => {
    await body(t);
    taken();
    await gate;
  });
  await ready;
  return async () => {
    release();
    await tx;
  };
}

function track<T>(p: Promise<T>): { promise: Promise<T>; settled: () => boolean } {
  let done = false;
  p.then(
    () => (done = true),
    () => (done = true),
  );
  return { promise: p, settled: () => done };
}

describe.skipIf(!process.env.TEST_DATABASE_URL)("manual rates in closed months on PostgreSQL (R1-00)", () => {
  let env: TestEnv;
  const at = () => prodCtx(env, OWNER, new Date("2027-01-05T10:00:00Z"));
  const manual = (currency: string, date: string) =>
    env.handle.db
      .select()
      .from(fxRates)
      .where(and(eq(fxRates.source, "manual"), eq(fxRates.currency, currency), eq(fxRates.effectiveDate, date)));

  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
  });
  afterAll(async () => {
    await env.close();
  });

  it("two additions of the same currency in a closed month are serialised: the second sees the first as its fallback and is refused", async () => {
    await closeMonth(env.handle.db, "2026-11-01");
    // Перше додавання (25.11) ще не зафіксовано: сеанс тримає блокування валюти й уже вставив рядок.
    const commitFirst = await holdTx(env.handle.db, async (tx) => {
      await lockClosedMonthRates(tx, "EUR");
      await tx.insert(fxRates).values({ source: "manual", currency: "EUR", effectiveDate: "2026-11-25", rate: "49.4", units: 1, ratePerUnit: "49.4", version: 1, isCurrent: true, enteredBy: "test", reason: "перше" });
    });
    const waitersBefore = await lockWaiters(env.handle.db);
    const second = track(saveManualRate(at(), { currency: "EUR", effectiveDate: "2026-11-28", rate: "49.5", reason: "друге" }));
    await waitUntil(async () => (await lockWaiters(env.handle.db)) > waitersBefore, "the second addition waits for the currency lock");
    await new Promise((r) => setTimeout(r, 200));
    expect(second.settled()).toBe(false);
    await commitFirst();
    await expect(second.promise).rejects.toMatchObject({ code: "financeFx.error.closedMonthRateExists", params: { month: "2026-11-01", rateDate: "2026-11-25" } });
    expect(await manual("EUR", "2026-11-28")).toHaveLength(0);
  });

  it("a month closed concurrently (FIPE exclusive): the save waits and then reads the month as closed — an existing fallback is not replaced", async () => {
    expect(await saveManualRate(at(), { currency: "USD", effectiveDate: "2026-10-12", rate: "41.2" })).toMatchObject({ duplicate: false, version: 1 });
    const commitClose = await holdTx(env.handle.db, async (tx) => {
      await lockFinancePeriodExclusive(tx, DEFAULT_STORE_ID, "2026-10-01");
      await tx.insert(financePeriods).values({ month: "2026-10-01", status: "closed", closedAt: new Date(), closedBy: "test" });
    });
    const waitersBefore = await lockWaiters(env.handle.db);
    const save = track(saveManualRate(at(), { currency: "USD", effectiveDate: "2026-10-14", rate: "41.3", reason: "x" }));
    await waitUntil(async () => (await lockWaiters(env.handle.db)) > waitersBefore, "the save waits for the month lock");
    await new Promise((r) => setTimeout(r, 200));
    expect(save.settled()).toBe(false);
    await commitClose();
    await expect(save.promise).rejects.toMatchObject({ code: "financeFx.error.closedMonthRateExists", params: { month: "2026-10-01", rateDate: "2026-10-12" } });
    expect(await manual("USD", "2026-10-14")).toHaveLength(0);
    // На дату без жодного курсу того самого закритого місяця додавання дозволене (і не чекає).
    expect(await saveManualRate(at(), { currency: "USD", effectiveDate: "2026-10-03", rate: "41", reason: "курс для пізнього запису" })).toMatchObject({ duplicate: false, version: 1 });
  });
});
