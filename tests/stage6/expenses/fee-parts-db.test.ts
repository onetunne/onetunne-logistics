/**
 * Етап 6, огляд CI2 (§8.1, §10.3, I16, §2.6): комісії замовлення — за ЧАСТИНАМИ (шлюз непокритих оплат × вид комісії:
 * `payment` → payment_fees, `platform` → platform_fees). Кожна частина має рівно одне джерело: частка суми періоду ЦІЄЇ
 * (категорії, шлюзу), ручна витрата категорії, «без комісії», очікує перерахунку або прогноз правила ЦЬОГО виду.
 * Вага замовлення в сумі (категорія, шлюз) — прогноз правила виду на непокриті оплати шлюзу (не рядок
 * order_finance_forecasts, де одна сума на валюту для всього складника).
 * До виправлення: (1) вага відкритого розділеного замовлення включала відому комісію Shopify Payments → сума PayPal
 * ділилася непропорційно, «застарівала» одразу після збереження, а при визнанні проводилися хибні частки; (2) частка
 * будь-якої суми робила фактичним увесь складник — інший шлюз / інший вид не рахувався ніде (замовлення могло стати
 * `final`); (3) ручна комісія однієї категорії робила складник фактичним і забирала вагу в суми іншої категорії.
 * Справжні потоки: стан — WP4 з доказів, прогнози — правила власника (saveFeeRule), розподіл — сервіси витрат.
 */
import { and, eq, isNull, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { financeEntries, financeExpenseAllocations, orderFinance, orderFinanceForecasts } from "~/db/schema";
import { coverageWarnings, createExpense, type ExpenseInput } from "~/modules/expenses/expenses.server";
import { parseOrderComponents } from "~/modules/finance/core/states";
import { isForecastCounted } from "~/modules/order-finance/components";
import type { TestEnv } from "../../helpers";
import { ctxAt, ensureFeeRule, op, openEnv, realOrder, recognizeReal } from "./helpers";

let env: TestEnv;
const NOW = "2026-12-03T10:00:00Z";
const rev = alias(financeEntries, "parts_rev");

beforeAll(async () => {
  env = await openEnv();
  await ensureFeeRule(env, "paypal", { percent: "3" });
  await ensureFeeRule(env, "paypal", { percent: "2", kind: "platform" });
  await ensureFeeRule(env, "stripe", { percent: "2" });
});
afterAll(async () => {
  await env.close();
});

const sum = (over: Partial<ExpenseInput>): ExpenseInput => ({
  operationId: op(),
  category: "payment_fees",
  amount: "1,00",
  currency: "EUR",
  dateMode: "single",
  expenseDate: "2026-10-31",
  gateway: "paypal",
  ...over,
});

const finOf = async (orderId: string) => {
  const [f] = await env.handle.db.select().from(orderFinance).where(eq(orderFinance.orderId, orderId));
  return { fees: parseOrderComponents(f!.components)?.fees ?? null, profitState: f!.profitState };
};
const feeRows = async (orderId: string) =>
  (await env.handle.db.select().from(orderFinanceForecasts).where(and(eq(orderFinanceForecasts.orderId, orderId), eq(orderFinanceForecasts.component, "fees")))).map((r) => [r.amount, r.basis]);
const sharesOf = async (expenseId: string) =>
  Object.fromEntries((await env.handle.db.select().from(financeExpenseAllocations).where(eq(financeExpenseAllocations.expenseId, expenseId))).map((s) => [s.orderId, s.amount]));
const feeEntries = async (orderId: string) =>
  (
    await env.handle.db
      .select()
      .from(financeEntries)
      .where(
        and(
          eq(financeEntries.orderId, orderId),
          isNull(financeEntries.reversesEntryId),
          notExists(env.handle.db.select({ one: sql`1` }).from(rev).where(eq(rev.reversesEntryId, financeEntries.id))),
        ),
      )
  )
    .filter((e) => e.category === "payment_fees" || e.category === "platform_fees")
    .map((e) => [e.sourceType, e.category, e.amount])
    .sort();

describe("weights of a gateway sum = the rule forecast of that (category, gateway) part only (findings 1 / 6)", () => {
  it("open split order (Shopify Payments 79 with fee 2,50 + PayPal 50) and an open PayPal 100 order: a PayPal payment sum 4,50 → 1,50 / 3,00; not stale after saving or after recognition", async () => {
    const db = env.handle.db;
    const split = await realOrder(db, {
      placedOn: "2026-10-05",
      gateway: "shopify_payments",
      state: "open",
      total: "129.00",
      feesRead: true,
      payments: [
        { gateway: "shopify_payments", amount: "79.00", fee: "2.50" },
        { gateway: "paypal", amount: "50.00" },
      ],
    });
    const plain = await realOrder(db, { placedOn: "2026-10-07", gateway: "paypal", state: "open", feesRead: true, payments: [{ gateway: "paypal", amount: "100.00" }] });
    const r = await createExpense(ctxAt(env, NOW), sum({ amount: "4,50" }));
    expect(r).toMatchObject({ allocatedOrders: 2, weightBasis: "forecast" });
    // Платіжна комісія PayPal: 3 % × 50 = 1,50 і 3 % × 100 = 3,00 (не 2,50 Shopify + 1,50 + 1,00 платформної).
    expect(await sharesOf(r.id)).toEqual({ [split]: "1.50", [plain]: "3.00" });
    expect((await coverageWarnings(ctxAt(env, NOW), "2026-10-01")).stale.filter((s) => s.expenseId === r.id)).toEqual([]);
    await recognizeReal(db, split, "2026-10-08");
    await recognizeReal(db, plain, "2026-10-09");
    expect((await coverageWarnings(ctxAt(env, NOW), "2026-10-01")).stale.filter((s) => s.expenseId === r.id)).toEqual([]);
    expect(await sharesOf(r.id)).toEqual({ [split]: "1.50", [plain]: "3.00" });
    // Проведено: Shopify Payments — рядок Shopify, PayPal платіжна — частка; платформна PayPal — прогноз 2 % (не «Факт»).
    expect(await feeEntries(split)).toEqual([
      ["allocation", "payment_fees", "-1.50"],
      ["shopify_fee", "payment_fees", "-2.50"],
    ]);
    expect(await feeRows(split)).toEqual([["-1.00", "fee_rule"]]);
    const fin = await finOf(split);
    expect(fin.fees).toMatchObject({ state: "partial", basis: "fee_rule", hasForecast: true });
    expect(isForecastCounted("fees", fin.fees)).toBe(true);
    expect(fin.profitState).not.toBe("final");
  });
});

describe("one source per (order, category, gateway) — finding 4", () => {
  it("PayPal 100 + Stripe 100 without fee rows: a PayPal payment sum covers only (payment_fees, PayPal); PayPal platform and Stripe stay counted forecasts; a Stripe sum then covers Stripe", async () => {
    const db = env.handle.db;
    const o = await realOrder(db, {
      placedOn: "2026-09-05",
      gateway: "paypal",
      state: "recognized",
      recognizedOn: "2026-09-06",
      total: "200.00",
      feesRead: true,
      payments: [
        { gateway: "paypal", amount: "100.00" },
        { gateway: "stripe", amount: "100.00" },
      ],
    });
    // 3,00 (PayPal платіжна) + 2,00 (PayPal платформна) + 2,00 (Stripe).
    expect(await feeRows(o)).toEqual([["-7.00", "fee_rule"]]);
    expect((await finOf(o)).fees).toMatchObject({ state: "forecast", basis: "fee_rule", hasForecast: true });
    const pp = await createExpense(ctxAt(env, NOW), sum({ amount: "3,00", expenseDate: "2026-09-30" }));
    expect(await sharesOf(pp.id)).toEqual({ [o]: "3.00" });
    // Частку проведено, решта (2,00 + 2,00) — прогноз, що рахується: складник partial з прогнозом, не «Факт».
    expect(await feeEntries(o)).toEqual([["allocation", "payment_fees", "-3.00"]]);
    expect(await feeRows(o)).toEqual([["-4.00", "fee_rule"]]);
    let fin = await finOf(o);
    expect(fin.fees).toMatchObject({ state: "partial", basis: "fee_rule", hasForecast: true });
    expect(isForecastCounted("fees", fin.fees)).toBe(true);
    expect(fin.profitState).not.toBe("final");
    // Сума Stripe того самого місяця: частка PayPal не виключає замовлення з кандидатів Stripe.
    const st = await createExpense(ctxAt(env, NOW), sum({ gateway: "stripe", amount: "2,40", expenseDate: "2026-09-30" }));
    expect(await sharesOf(st.id)).toEqual({ [o]: "2.40" });
    expect(await feeRows(o)).toEqual([["-2.00", "fee_rule"]]);
    // Платформна PayPal — сумою platform_fees PayPal; тоді всі частини мають фактичне джерело.
    const pl = await createExpense(ctxAt(env, NOW), sum({ category: "platform_fees", amount: "1,90", expenseDate: "2026-09-30" }));
    expect(await sharesOf(pl.id)).toEqual({ [o]: "1.90" });
    fin = await finOf(o);
    expect(fin.fees).toMatchObject({ state: "actual", basis: "allocated", hasForecast: false });
    expect(await feeEntries(o)).toEqual([
      ["allocation", "payment_fees", "-2.40"],
      ["allocation", "payment_fees", "-3.00"],
      ["allocation", "platform_fees", "-1.90"],
    ]);
  });

  it("a platform_fees PayPal sum does not wipe the PayPal payment part (3 % stays a counted forecast)", async () => {
    const db = env.handle.db;
    const o = await realOrder(db, { placedOn: "2026-08-05", gateway: "paypal", state: "recognized", recognizedOn: "2026-08-06", feesRead: true, payments: [{ gateway: "paypal", amount: "100.00" }] });
    const pl = await createExpense(ctxAt(env, NOW), sum({ category: "platform_fees", amount: "2,00", expenseDate: "2026-08-31" }));
    expect(await sharesOf(pl.id)).toEqual({ [o]: "2.00" });
    expect(await feeRows(o)).toEqual([["-3.00", "fee_rule"]]);
    expect((await finOf(o)).fees).toMatchObject({ state: "partial", hasForecast: true });
  });

  it("an order-linked manual platform fee covers only the platform part: the order keeps its payment weight and gets its share of the PayPal payment sum", async () => {
    const db = env.handle.db;
    const withManual = await realOrder(db, { placedOn: "2026-07-05", gateway: "paypal", state: "recognized", recognizedOn: "2026-07-06", feesRead: true, payments: [{ gateway: "paypal", amount: "100.00" }] });
    const other = await realOrder(db, { placedOn: "2026-07-07", gateway: "paypal", state: "recognized", recognizedOn: "2026-07-08", feesRead: true, payments: [{ gateway: "paypal", amount: "100.00" }] });
    await createExpense(ctxAt(env, NOW), sum({ category: "platform_fees", gateway: "", amount: "2,00", expenseDate: "2026-07-20", order: withManual }));
    // Платформна — ручна, платіжна (3,00) — прогноз, що рахується.
    expect(await feeRows(withManual)).toEqual([["-3.00", "fee_rule"]]);
    expect((await finOf(withManual)).fees).toMatchObject({ state: "partial", hasForecast: true });
    const pp = await createExpense(ctxAt(env, NOW), sum({ amount: "6,00", expenseDate: "2026-07-31" }));
    expect(await sharesOf(pp.id)).toEqual({ [withManual]: "3.00", [other]: "3.00" });
    // Ручна платформна + частка платіжної → усі частини мають джерело; «Факт» = −2,00 − 3,00.
    expect((await finOf(withManual)).fees).toMatchObject({ state: "actual", hasForecast: false });
    expect(await feeEntries(withManual)).toEqual([
      ["allocation", "payment_fees", "-3.00"],
      ["expense", "platform_fees", "-2.00"],
    ]);
    // Сума платформної PayPal того самого місяця вже не бере замовлення з ручною платформною.
    const pl = await createExpense(ctxAt(env, NOW), sum({ category: "platform_fees", amount: "1,00", expenseDate: "2026-07-31" }));
    expect(await sharesOf(pl.id)).toEqual({ [other]: "1.00" });
  });

  it("a gateway without any rule or sum stays «no data» next to a covered one (never 0, the order is not final)", async () => {
    const db = env.handle.db;
    const o = await realOrder(db, {
      placedOn: "2026-06-05",
      gateway: "paypal",
      state: "recognized",
      recognizedOn: "2026-06-06",
      feesRead: true,
      payments: [
        { gateway: "paypal", amount: "100.00" },
        { gateway: "no-rule-gw", amount: "50.00" },
      ],
    });
    await createExpense(ctxAt(env, NOW), sum({ amount: "3,00", expenseDate: "2026-06-30" }));
    await createExpense(ctxAt(env, NOW), sum({ category: "platform_fees", amount: "2,00", expenseDate: "2026-06-30" }));
    const fin = await finOf(o);
    expect(fin.fees).toMatchObject({ state: "partial", reason: "no_fee_data", hasForecast: false });
    expect(fin.profitState).toBe("incomplete");
  });
});
