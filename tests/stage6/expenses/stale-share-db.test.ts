/**
 * Етап 6, огляд CI2 (§4 «факт замінює прогноз, ніколи не додається», §8.1 одне джерело, §10.3, I16): частка суми періоду
 * ЗАСТАРІЛА, коли замовлення вже не кандидат суми — комісія стала відомою з іншого джерела (рядки комісій Shopify
 * прочитано пізніше; ручна комісія замовлення), замовлення скасовано до відвантаження. До виправлення
 * coveringStatusForOrder звітував `allocated`, складник ставав «Фактом» з частиною + новим фактом (подвійний облік),
 * перерахунок не ставився, а закриття місяця могло зафіксувати подвійний облік. Тепер: `stale_share` → складник
 * «очікує перерахунку» (missing, замовлення не `final` → пункт чек-листа «замовлення не остаточні» блокує закриття),
 * WP4 ставить завдання перерахунку (робочий режим), обробник знімає частку; у демо — попередження й кнопка.
 * Справжні потоки: стан — WP4 з доказів, прогнози — правило шлюзу (saveFeeRule), розподіл — сервіси витрат.
 */
import { and, eq, isNull, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { financeEntries, financeExpenseAllocations, jobs, orderFinance, orders, orderTransactionFees, orderTransactions } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { coveringStatusForOrder } from "~/modules/expenses/allocation.server";
import { coverageWarnings, createExpense, recalculateAllocation, replaceExpense, voidExpense, type ExpenseInput } from "~/modules/expenses/expenses.server";
import { computeChecklistFacts } from "~/modules/finance/periods/periods.server";
import { parseOrderComponents } from "~/modules/finance/core/states";
import { createFinanceJobHandlers } from "~/modules/finance/jobs.server";
import { FINANCE_JOB, financeJobDedupe } from "~/modules/finance/jobs";
import { runJobsOnce } from "~/modules/jobs/worker.server";
import type { TestEnv } from "../../helpers";
import { ctxAt, ensureFeeRule, op, openEnv, rate, realOrder, syncReal } from "./helpers";

const NOW = "2026-12-03T10:00:00Z";
const rev = alias(financeEntries, "stale_rev");

const sum = (over: Partial<ExpenseInput>): ExpenseInput => ({
  operationId: op(),
  category: "payment_fees",
  amount: "4,00",
  currency: "EUR",
  dateMode: "single",
  expenseDate: "2026-10-31",
  gateway: "sp-gw",
  ...over,
});

function helpers(env: () => TestEnv) {
  const db = () => env().handle.db;
  return {
    feesOf: async (orderId: string) => {
      const [f] = await db().select().from(orderFinance).where(eq(orderFinance.orderId, orderId));
      return { fees: parseOrderComponents(f!.components)?.fees ?? null, profitState: f!.profitState };
    },
    shares: async (expenseId: string) =>
      (await db().select().from(financeExpenseAllocations).where(eq(financeExpenseAllocations.expenseId, expenseId))).map((s) => [s.orderId, s.amount, s.expenseVersion]).sort(),
    feeEntries: async (orderId: string) =>
      (
        await db()
          .select()
          .from(financeEntries)
          .where(and(eq(financeEntries.orderId, orderId), isNull(financeEntries.reversesEntryId), notExists(db().select({ one: sql`1` }).from(rev).where(eq(rev.reversesEntryId, financeEntries.id)))))
      )
        .filter((e) => e.category === "payment_fees" || e.category === "platform_fees")
        .map((e) => [e.sourceType, e.amount])
        .sort(),
    jobsOf: (expenseId: string) => db().select().from(jobs).where(and(eq(jobs.type, FINANCE_JOB.expenseReallocate), eq(jobs.dedupeKey, financeJobDedupe.expenseReallocate(expenseId)))),
    runDue: async () => {
      await db().update(jobs).set({ runAt: new Date(Date.now() - 1000) }).where(eq(jobs.type, FINANCE_JOB.expenseReallocate));
      await runJobsOnce(db(), createFinanceJobHandlers({ db: db(), serviceContext: () => ctxAt(env(), NOW, SYSTEM_ACTOR, "production"), admin: async () => (async () => ({})) as never }));
    },
    /** Рядок комісії Shopify, як його пише WP3 після пізнішого читання (і синхронізація WP4 замовлення). */
    lateShopifyFee: async (orderId: string, amount: string) => {
      const [t] = await db().select().from(orderTransactions).where(eq(orderTransactions.orderId, orderId)).limit(1);
      await db().insert(orderTransactionFees).values({ transactionId: t!.id, orderId, shopifyFeeId: `gid://shopify/TransactionFee/late-${orderId}`, amount, currency: "EUR", type: "payment" });
      await syncReal(db(), orderId);
    },
  };
}

describe("production mode: a stale share is never «Факт» together with the new fact; the sync queues the reallocation", () => {
  let env: TestEnv;
  const h = helpers(() => env);
  beforeAll(async () => {
    env = await openEnv();
    await ensureFeeRule(env, "sp-gw");
    await ensureFeeRule(env, "mf-gw");
    await ensureFeeRule(env, "cx-gw");
  });
  afterAll(async () => {
    await env.close();
  });

  it("Shopify fee rows read after the allocation: stale_share → awaiting reallocation (not final, month blocked) → the job drops the share; only the Shopify fee stays", async () => {
    const db = env.handle.db;
    const a = await realOrder(db, { placedOn: "2026-10-05", gateway: "sp-gw", state: "recognized", recognizedOn: "2026-10-06", feesRead: true, payments: [{ gateway: "sp-gw", amount: "100.00" }] });
    const b = await realOrder(db, { placedOn: "2026-10-07", gateway: "sp-gw", state: "recognized", recognizedOn: "2026-10-08", feesRead: true, payments: [{ gateway: "sp-gw", amount: "100.00" }] });
    const r = await createExpense(ctxAt(env, NOW), sum({}));
    expect(await h.shares(r.id)).toEqual([[a, "2.00", 1], [b, "2.00", 1]].sort());
    expect(await h.jobsOf(r.id)).toEqual([]);

    await h.lateShopifyFee(a, "2.10");
    expect(await coveringStatusForOrder(db, a, { mode: "production" })).toMatchObject([{ expenseId: r.id, expenseVersion: 1, state: "stale_share" }]);
    const before = await h.feesOf(a);
    expect(before.fees).toMatchObject({ state: "missing", reason: "awaiting_reallocation", hasForecast: false });
    expect(before.profitState).toBe("incomplete");
    // Закриття місяця заблоковане (замовлення не остаточне), попередження «Розподіл застарів» є.
    const facts = await computeChecklistFacts(db, "2026-10-01", { mode: "production", today: "2026-12-03", displayCurrencies: ["UAH"], confirmations: {} });
    expect(facts.ordersNotFinal).toBeGreaterThan(0);
    expect((await coverageWarnings(ctxAt(env, NOW), "2026-10-01")).stale.map((s) => s.expenseId)).toContain(r.id);
    // Синхронізація WP4 поставила перерахунок.
    expect((await h.jobsOf(r.id)).map((j) => j.status)).toEqual(["queued"]);

    await h.runDue();
    expect(await h.shares(r.id)).toEqual([[a, "2.00", 1], [b, "2.00", 1], [b, "4.00", 2]].sort());
    expect(await h.feeEntries(a)).toEqual([["shopify_fee", "-2.10"]]);
    expect(await h.feeEntries(b)).toEqual([["allocation", "-4.00"]]);
    expect((await h.feesOf(a)).fees).toMatchObject({ state: "actual", basis: "shopify" });
    expect((await h.feesOf(b)).fees).toMatchObject({ state: "actual", basis: "allocated" });
    expect(await coveringStatusForOrder(db, a, { mode: "production" })).toEqual([]);
  });

  it("an order-linked manual fee added after the allocation: stale_share → the job reallocates; the order keeps only its manual fee", async () => {
    const db = env.handle.db;
    const a = await realOrder(db, { placedOn: "2026-09-05", gateway: "mf-gw", state: "recognized", recognizedOn: "2026-09-06", feesRead: true, payments: [{ gateway: "mf-gw", amount: "300.00" }] });
    const b = await realOrder(db, { placedOn: "2026-09-07", gateway: "mf-gw", state: "recognized", recognizedOn: "2026-09-08", feesRead: true, payments: [{ gateway: "mf-gw", amount: "300.00" }] });
    const r = await createExpense(ctxAt(env, NOW), sum({ gateway: "mf-gw", amount: "6,00", expenseDate: "2026-09-30" }));
    expect(await h.shares(r.id)).toEqual([[a, "3.00", 1], [b, "3.00", 1]].sort());
    await createExpense(ctxAt(env, NOW), sum({ gateway: "", amount: "3,00", expenseDate: "2026-09-20", order: a }));
    expect(await coveringStatusForOrder(db, a, { mode: "production" })).toMatchObject([{ expenseId: r.id, state: "stale_share" }]);
    expect((await h.feesOf(a)).fees).toMatchObject({ state: "missing", reason: "awaiting_reallocation" });
    expect((await h.jobsOf(r.id)).map((j) => j.status)).toEqual(["queued"]);
    await h.runDue();
    expect(await h.feeEntries(a)).toEqual([["expense", "-3.00"]]);
    expect(await h.feeEntries(b)).toEqual([["allocation", "-6.00"]]);
    expect((await h.feesOf(a)).fees).toMatchObject({ state: "actual", basis: "manual" });
  });

  it("an order cancelled before shipping after the allocation: its share is stale → the job gives the whole sum to the remaining order", async () => {
    const db = env.handle.db;
    const a = await realOrder(db, { placedOn: "2026-08-05", gateway: "cx-gw", state: "open", feesRead: true, payments: [{ gateway: "cx-gw", amount: "100.00" }] });
    const b = await realOrder(db, { placedOn: "2026-08-07", gateway: "cx-gw", state: "recognized", recognizedOn: "2026-08-08", feesRead: true, payments: [{ gateway: "cx-gw", amount: "100.00" }] });
    const r = await createExpense(ctxAt(env, NOW), sum({ gateway: "cx-gw", amount: "2,00", expenseDate: "2026-08-31" }));
    expect(await h.shares(r.id)).toEqual([[a, "1.00", 1], [b, "1.00", 1]].sort());
    await db.update(orders).set({ status: "cancelled" }).where(eq(orders.id, a));
    await syncReal(db, a);
    expect(await coveringStatusForOrder(db, a, { mode: "production", state: "closed_unrecognized" })).toMatchObject([{ expenseId: r.id, state: "stale_share" }]);
    expect((await h.jobsOf(r.id)).map((j) => j.status)).toEqual(["queued"]);
    await h.runDue();
    expect(await h.shares(r.id)).toContainEqual([b, "2.00", 2]);
    expect(await h.feeEntries(a)).toEqual([]);
    expect(await h.feeEntries(b)).toEqual([["allocation", "-2.00"]]);
  });
});

describe("demo mode: no job — the stale share is shown (warning, not final) until «Перерахувати розподіл»", () => {
  let env: TestEnv;
  const h = helpers(() => env);
  beforeAll(async () => {
    env = await openEnv();
    await rate(env.handle.db, "EUR", "2026-01-01", "45.0000");
    await ensureFeeRule(env, "sp-gw");
  });
  afterAll(async () => {
    await env.close();
  });

  it("late Shopify fee → awaiting reallocation, no job; the owner's recalculation drops the share", async () => {
    const db = env.handle.db;
    const a = await realOrder(db, { placedOn: "2026-10-05", gateway: "sp-gw", state: "recognized", recognizedOn: "2026-10-06", feesRead: true, payments: [{ gateway: "sp-gw", amount: "100.00" }] });
    const b = await realOrder(db, { placedOn: "2026-10-07", gateway: "sp-gw", state: "recognized", recognizedOn: "2026-10-08", feesRead: true, payments: [{ gateway: "sp-gw", amount: "100.00" }] });
    const r = await createExpense(ctxAt(env, NOW), sum({}));
    await h.lateShopifyFee(a, "2.10");
    expect((await h.feesOf(a)).fees).toMatchObject({ state: "missing", reason: "awaiting_reallocation" });
    expect(await h.jobsOf(r.id)).toEqual([]);
    expect((await coverageWarnings(ctxAt(env, NOW), "2026-10-01")).stale).toEqual([{ expenseId: r.id, category: "payment_fees", current: 2, next: 1 }]);
    await recalculateAllocation(ctxAt(env, NOW), { expenseId: r.id });
    expect(await h.feeEntries(a)).toEqual([["shopify_fee", "-2.10"]]);
    expect(await h.feeEntries(b)).toEqual([["allocation", "-4.00"]]);
    expect((await h.feesOf(a)).fees).toMatchObject({ state: "actual", basis: "shopify" });
  });
});

describe("an OPEN order that loses its (unposted) share is resynced in the same transaction (third CI2 reviewer)", () => {
  let env: TestEnv;
  const h = helpers(() => env);
  beforeAll(async () => {
    env = await openEnv();
    await ensureFeeRule(env, "vo-gw", { percent: "3" });
  });
  afterAll(async () => {
    await env.close();
  });

  it("voidExpense: the open order's fees return to the counted rule forecast at once", async () => {
    const db = env.handle.db;
    const o = await realOrder(db, { placedOn: "2026-10-05", gateway: "vo-gw", state: "open", payments: [{ gateway: "vo-gw", amount: "100.00" }] });
    expect((await h.feesOf(o)).fees).toMatchObject({ state: "forecast", basis: "fee_rule", hasForecast: true });
    const r = await createExpense(ctxAt(env, NOW), sum({ gateway: "vo-gw" }));
    expect((await h.feesOf(o)).fees).toMatchObject({ state: "forecast", basis: "allocated", hasForecast: false });
    await voidExpense(ctxAt(env, NOW), { expenseId: r.id, reason: "wrong" });
    expect((await h.feesOf(o)).fees).toMatchObject({ state: "forecast", basis: "fee_rule", hasForecast: true });
  });

  it("replaceExpense moving the sum to another month: the old share's open order is resynced", async () => {
    const db = env.handle.db;
    const o = await realOrder(db, { placedOn: "2026-08-05", gateway: "vo-gw", state: "open", payments: [{ gateway: "vo-gw", amount: "100.00" }] });
    const r = await createExpense(ctxAt(env, NOW), sum({ gateway: "vo-gw", expenseDate: "2026-08-31" }));
    expect((await h.feesOf(o)).fees).toMatchObject({ basis: "allocated" });
    await replaceExpense(ctxAt(env, NOW), { ...sum({ gateway: "vo-gw", expenseDate: "2026-07-31" }), expenseId: r.id, reason: "wrong month" });
    expect((await h.feesOf(o)).fees).toMatchObject({ state: "forecast", basis: "fee_rule", hasForecast: true });
  });
});
