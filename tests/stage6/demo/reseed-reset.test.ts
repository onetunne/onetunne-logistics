/**
 * Етап 6, WP11: фінансові демо-дані ідемпотентні (повторне заповнення нічого не додає; повтор кожного кроку після збою
 * дає ті самі числа), скидання демо видаляє все (зокрема місяці й знімки), а повторне заповнення після скидання дає той
 * самий повний відбиток фінансових таблиць (зокрема хеші знімків закритого місяця); повторне заповнення не додає версій
 * знімків; демо-база, заповнена до етапу 6, отримує фінансові дані один раз (закриття — closed-month.test.ts).
 */
import { and, count, eq, isNull, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "~/db/client.server";
import * as schema from "~/db/schema";
import { DEMO_FINANCE_SEEDED_ACTION, seedDemoFinanceDetailed } from "~/db/seed/demo-finance.server";
import { resetDemoData, seedDemoData } from "~/db/seed/seed.server";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { postEntries } from "~/modules/finance/core/entries.server";
import { makeEntryInput } from "~/modules/finance/core/fakes";
import { syncOrderFinanceMany } from "~/modules/order-finance/sync.server";
import { createTestEnv, OWNER, type TestEnv } from "../../helpers";
import { createFinanceDemoEnv, disableFinanceDemoSeed, enableFinanceDemoSeed, financeFingerprint } from "./helpers";

const rev = alias(schema.financeEntries, "fe_rev");

/** Відбиток «чисел»: діючі записи журналу за (категорія, валюта, дата визнання, дата курсу) — суми й кількості. */
async function numbersFingerprint(db: Db): Promise<string[]> {
  const rows = await db
    .select({
      category: schema.financeEntries.category,
      currency: schema.financeEntries.currency,
      on: schema.financeEntries.recognizedOn,
      fx: schema.financeEntries.fxOn,
      order: schema.orders.orderNumber,
      amount: sql<string>`sum(${schema.financeEntries.amount})::text`,
      n: sql<number>`count(*)::int`,
    })
    .from(schema.financeEntries)
    .leftJoin(schema.orders, eq(schema.orders.id, schema.financeEntries.orderId))
    .where(and(isNull(schema.financeEntries.reversesEntryId), notExists(db.select({ one: sql`1` }).from(rev).where(eq(rev.reversesEntryId, schema.financeEntries.id)))))
    .groupBy(schema.financeEntries.category, schema.financeEntries.currency, schema.financeEntries.recognizedOn, schema.financeEntries.fxOn, schema.orders.orderNumber);
  const states = await db
    .select({ n: schema.orders.orderNumber, s: schema.orderFinance.state, p: schema.orderFinance.profitState, r: schema.orderFinance.recognizedOn, c: schema.orderFinance.components })
    .from(schema.orderFinance)
    .innerJoin(schema.orders, eq(schema.orders.id, schema.orderFinance.orderId));
  return [...rows.map((r) => JSON.stringify(r)), ...states.map((s) => JSON.stringify(s))].sort();
}

/** Знімки звітів: (вид, місяць, валюта, джерело, остаточний, версія, хеш даних) — повторне заповнення нових версій не додає. */
async function snapshotState(db: Db): Promise<string[]> {
  const rows = await db.select().from(schema.financeReportSnapshots);
  return rows.map((r) => [r.kind, r.periodFrom, r.reportingCurrency.trim(), r.source, r.isFinal, r.version, r.dataSha256].join("|")).sort();
}

describe("demo finance: reseed and reset", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await createFinanceDemoEnv();
  }, 180_000);
  afterAll(async () => {
    await env?.close();
  });

  it("seeding again (every start of the demo) adds nothing — no new snapshot versions, the closed month stays as it is", async () => {
    const db = env.handle.db;
    const before = await financeFingerprint(db);
    const snaps = await snapshotState(db);
    expect(snaps.length).toBe(6);
    await seedDemoData(env.ctx(SYSTEM_ACTOR));
    expect(await financeFingerprint(db)).toEqual(before);
    expect(await snapshotState(db)).toEqual(snaps);
    expect(await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, DEMO_FINANCE_SEEDED_ACTION))).toHaveLength(1);
  }, 120_000);

  it("the seeded order finance is up to date: re-syncing every order (WP4) changes no numbers", async () => {
    const db = env.handle.db;
    const before = await numbersFingerprint(db);
    const ids = (await db.select({ id: schema.orders.id }).from(schema.orders)).map((o) => o.id);
    await db.transaction((tx) => syncOrderFinanceMany(tx, SYSTEM_ACTOR, ids, { now: new Date() }));
    expect(await numbersFingerprint(db)).toEqual(before);
  }, 180_000);

  it("re-running every step (e.g. after a failure before the final mark) changes no numbers", async () => {
    const db = env.handle.db;
    const before = await numbersFingerprint(db);
    const counts = async () =>
      Promise.all([schema.orderSales, schema.orderTransactions, schema.shipments, schema.financeExpenses, schema.partners, schema.partnerPayouts, schema.carrierInvoices, schema.fxConversions, schema.stockItemCosts, schema.financeFeeRules, schema.productionBatches].map(async (t) => Number((await db.select({ c: count() }).from(t))[0]!.c)));
    const c0 = await counts();
    const snaps = await snapshotState(db);
    const periods = await db.select().from(schema.financePeriods);
    await db.delete(schema.auditLog).where(eq(schema.auditLog.action, DEMO_FINANCE_SEEDED_ACTION));
    // Повтор після збою між закриттям місяця й позначкою заповнення: закритий місяць підтверджень не приймає — крок
    // підтверджень пропускається, закриття й ручний знімок — теж (жодної нової версії знімка).
    const res = await seedDemoFinanceDetailed(env.ctx(SYSTEM_ACTOR));
    expect(res.seeded).toBe(true);
    expect(res.close).toMatchObject({ status: "closed", closedNow: false, manualSnapshotNow: false, netProfitEligible: true, finalSnapshots: 5, refusal: null });
    expect(await counts()).toEqual(c0);
    expect(await numbersFingerprint(db)).toEqual(before);
    expect(await snapshotState(db)).toEqual(snaps);
    expect(await db.select().from(schema.financePeriods)).toEqual(periods);
  }, 180_000);

  it("reset deletes every finance demo row (sentinels) and the reseed gives the same full fingerprint", async () => {
    const db = env.handle.db;
    // Повторне заповнення в тому самому стані бази (журнал дій скидання очищає) — відбиток свіжого демо.
    await resetDemoData(env.ctx(OWNER));
    const fresh = await financeFingerprint(db);
    expect(fresh.finance_entries!.length).toBeGreaterThan(100);
    const [order] = await db.select({ id: schema.orders.id }).from(schema.orders).where(eq(schema.orders.orderNumber, "#1001"));
    await db.transaction((tx) => postEntries(tx, SYSTEM_ACTOR, [makeEntryInput({ idempotencyKey: "wp11:sentinel", orderId: order!.id })]));
    await db.insert(schema.partners).values({ displayName: "WP11 sentinel partner", createdBy: "test" });
    await db.insert(schema.financeExpenses).values({ category: "services", amount: "1.00", currency: "UAH", expenseDate: "2026-11-01", operationId: "00000000-0000-4000-8000-000000000011", createdBy: "test", description: "sentinel" });
    expect(await financeFingerprint(db)).not.toEqual(fresh);

    await resetDemoData(env.ctx(OWNER));

    expect(await db.select().from(schema.financeEntries).where(eq(schema.financeEntries.idempotencyKey, "wp11:sentinel"))).toEqual([]);
    expect(await db.select().from(schema.partners).where(eq(schema.partners.displayName, "WP11 sentinel partner"))).toEqual([]);
    expect(await db.select().from(schema.financeExpenses).where(eq(schema.financeExpenses.description, "sentinel"))).toEqual([]);
    expect(await financeFingerprint(db)).toEqual(fresh);
    expect(await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, DEMO_FINANCE_SEEDED_ACTION))).toHaveLength(1);
    // Скидання видаляє й місяці, і знімки; повторне заповнення закриває той самий місяць з тими самими знімками (хеші).
    expect(fresh.finance_periods!.some((r) => r.includes('"status":"closed"'))).toBe(true);
    expect(fresh.finance_report_snapshots!.length).toBe(6);
  }, 240_000);
});

describe("demo finance: a demo database seeded before stage 6", () => {
  let env: TestEnv;
  beforeAll(async () => {
    disableFinanceDemoSeed();
    env = await createTestEnv();
  }, 180_000);
  afterAll(async () => {
    enableFinanceDemoSeed();
    await env?.close();
  });

  it("gets the finance demo data once on the next start; later starts add nothing", async () => {
    const db = env.handle.db;
    const salesBefore = Number((await db.select({ c: count() }).from(schema.orderSales))[0]!.c);
    expect(salesBefore).toBe(0);
    expect(await db.select().from(schema.fxRates)).toEqual([]);
    enableFinanceDemoSeed();
    await seedDemoData(env.ctx(SYSTEM_ACTOR));
    const after = await financeFingerprint(db);
    expect(after.order_sales!.length).toBeGreaterThan(0);
    expect(after.carrier_invoices!.length).toBe(3);
    expect(after.finance_report_snapshots!.length).toBe(6);
    await seedDemoData(env.ctx(SYSTEM_ACTOR));
    expect(await financeFingerprint(db)).toEqual(after);
  }, 180_000);
});
