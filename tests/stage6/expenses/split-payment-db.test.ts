/**
 * Етап 6, CI2 (WP6 ↔ WP4, §8.1, §10.3, I16): розділена оплата — Shopify Payments з рядком комісії + PayPal без рядків.
 * Комісія відома ПО ОПЛАТІ (order-finance/fee-coverage.ts — спільне правило складника «Комісії» WP4 і кандидатів суми
 * періоду WP6): частина PayPal не фактична — замовлення кандидат виписки PayPal за місяць (частка), її прогноз за
 * правилом PayPal більше не рахується в «≈ Прогноз»; запис комісії Shopify Payments (fee:) не чіпається; виписка Shopify
 * Payments за той самий місяць замовлення НЕ покриває (його частина Shopify Payments уже має рядки). До виправлення
 * (будь-який запис / рядок комісії замовлення → «уже фактичне») PayPal-сума йшла іншим замовленням, а прогноз PayPal
 * цього замовлення рахувався поряд із нею.
 * Справжні потоки: стан — WP4 з доказів, прогнози — правила шлюзів (saveFeeRule), розподіл — сервіси витрат.
 */
import { and, eq, isNull, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { financeEntries, financeExpenseAllocations, orderFinance, orderFinanceForecasts } from "~/db/schema";
import { coveringStatusForOrder } from "~/modules/expenses/allocation.server";
import { createExpense, type ExpenseInput } from "~/modules/expenses/expenses.server";
import { parseOrderComponents } from "~/modules/finance/core/states";
import { isForecastCounted } from "~/modules/order-finance/components";
import { paymentFeeCoverage, uncoveredFeeGateways } from "~/modules/order-finance/fee-coverage";
import type { TestEnv } from "../../helpers";
import { periodSumGateways, type RefTransactionFact } from "../reference/model";
import { activeEntriesOf, ctxAt, ensureFeeRule, op, openEnv, realOrder, recognizeReal } from "./helpers";

let env: TestEnv;
const NOW = "2026-12-03T10:00:00Z";
const rev = alias(financeEntries, "split_rev");

beforeAll(async () => {
  env = await openEnv();
  await ensureFeeRule(env, "paypal", { percent: "3" });
});
afterAll(async () => {
  await env.close();
});

const fees = (over: Partial<ExpenseInput>): ExpenseInput => ({
  operationId: op(),
  category: "payment_fees",
  amount: "7,00",
  currency: "EUR",
  dateMode: "single",
  expenseDate: "2026-10-31",
  gateway: "paypal",
  ...over,
});

const feesOf = async (orderId: string) => {
  const [f] = await env.handle.db.select().from(orderFinance).where(eq(orderFinance.orderId, orderId));
  return parseOrderComponents(f!.components)?.fees ?? null;
};
const activeOrderEntries = (orderId: string) =>
  env.handle.db
    .select()
    .from(financeEntries)
    .where(and(eq(financeEntries.orderId, orderId), isNull(financeEntries.reversesEntryId), notExists(env.handle.db.select({ one: sql`1` }).from(rev).where(eq(rev.reversesEntryId, financeEntries.id)))));

describe("pure rule (fee-coverage.ts) — the one source of WP4 and WP6", () => {
  const tx = (id: string, gateway: string, extra: Partial<Parameters<typeof paymentFeeCoverage>[0][number]> = {}) => ({ id, kind: "SALE", status: "SUCCESS", test: false, gateway, amount: "10.00", currency: "EUR", ...extra });
  it("per payment: Shopify Payments with fee rows + PayPal without → only PayPal uncovered; AUTHORIZATION fee rows cover its CAPTURE", () => {
    expect([...uncoveredFeeGateways([tx("s", "shopify_payments"), tx("p", "paypal")], [{ transactionId: "s", type: "payment", currency: "EUR" }], ["shopify_payments", "paypal"])]).toEqual(["paypal"]);
    const auth = tx("a", "shopify_payments", { kind: "AUTHORIZATION", shopifyId: "gid://shopify/OrderTransaction/1" });
    const cap = tx("c", "shopify_payments", { kind: "CAPTURE", shopifyId: "gid://shopify/OrderTransaction/2", parentShopifyId: "gid://shopify/OrderTransaction/1" });
    expect([...uncoveredFeeGateways([auth, cap], [{ transactionId: "a", type: "payment", currency: "EUR" }], ["shopify_payments"])]).toEqual([]);
    // Комісія спору, тестова / неуспішна транзакція, нульова оплата — не роблять комісію оплати відомою.
    expect([...uncoveredFeeGateways([tx("p", "paypal")], [{ transactionId: "p", type: "chargeback_fee", currency: "EUR" }], ["paypal"])]).toEqual(["paypal"]);
    expect(paymentFeeCoverage([tx("z", "paypal", { amount: "0.00" }), tx("t", "paypal", { test: true })], []).paid).toEqual([]);
    // Без жодної оплати — шлюзи paymentGatewayNames, якщо рядків комісії немає зовсім.
    expect([...uncoveredFeeGateways([], [], ["paypal"])]).toEqual(["paypal"]);
  });
});

describe("parity with the reference model (WP12a periodSumGateways, independent implementation)", () => {
  it("random payment sets (kinds, statuses, test, zero amounts, fees, AUTHORIZATION → CAPTURE links): app = model", () => {
    let seed = 20261128;
    const r = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
    const GW = ["shopify_payments", "paypal", "stripe"] as const;
    for (let n = 0; n < 400; n++) {
      const count = Math.floor(r() * 4);
      const model: RefTransactionFact[] = [];
      for (let i = 0; i < count; i++) {
        const kind = pick(["SALE", "CAPTURE", "AUTHORIZATION", "REFUND"] as const);
        const parent = kind === "CAPTURE" && model.length > 0 && r() < 0.6 ? model[Math.floor(r() * model.length)]!.id : null;
        model.push({
          id: `t${i}`,
          kind,
          status: r() < 0.85 ? "SUCCESS" : pick(["FAILURE", "PENDING"] as const),
          test: r() < 0.1,
          amount: r() < 0.1 ? "0.00" : `${1 + Math.floor(r() * 200)}.00`,
          processedAt: "2026-10-05T07:00:00Z",
          gateway: pick(GW),
          fees: r() < 0.4 ? [{ id: `f${i}`, amount: "1.00", currency: "EUR" }] : [],
          parentId: parent,
        });
      }
      const names = [...new Set([pick(GW), ...(r() < 0.5 ? [pick(GW)] : [])])];
      const appTx = model.map((t) => ({ id: t.id, kind: t.kind, status: t.status, test: t.test ?? false, gateway: t.gateway, amount: t.amount, currency: "EUR", shopifyId: `gid://shopify/OrderTransaction/${t.id}`, parentShopifyId: t.parentId ? `gid://shopify/OrderTransaction/${t.parentId}` : null }));
      const appFees = model.flatMap((t) => (t.fees ?? []).map(() => ({ transactionId: t.id, type: "payment", currency: "EUR" })));
      expect([...uncoveredFeeGateways(appTx, appFees, names)].sort(), JSON.stringify({ model, names })).toEqual(periodSumGateways(model, names));
    }
  });
});

describe("split payment + a PayPal period sum (end to end, real WP4)", () => {
  it("recognized: the PayPal part is allocated to the order, no PayPal forecast counted, the Shopify Payments fee entry untouched; a Shopify Payments sum does not cover it", async () => {
    const db = env.handle.db;
    // Shopify Payments 79,00 (комісія 2,50) + PayPal 50,00 без рядків; правило PayPal 3 % → прогноз −1,50 лише для PayPal.
    const split = await realOrder(db, {
      placedOn: "2026-10-05",
      gateway: "shopify_payments",
      state: "recognized",
      recognizedOn: "2026-10-06",
      total: "129.00",
      // WP3 прочитав комісії повністю: частина Shopify Payments — «Факт» (не «очікуємо Shopify»).
      feesRead: true,
      payments: [
        { gateway: "shopify_payments", amount: "79.00", fee: "2.50" },
        { gateway: "paypal", amount: "50.00" },
      ],
    });
    // Звичайне замовлення PayPal того самого місяця (прогноз −3,00).
    const plain = await realOrder(db, { placedOn: "2026-10-07", gateway: "paypal", state: "recognized", recognizedOn: "2026-10-08", payments: [{ gateway: "paypal", amount: "100.00" }] });
    expect(await feesOf(split)).toMatchObject({ state: "partial", basis: "fee_rule", hasForecast: true });
    expect(isForecastCounted("fees", await feesOf(split))).toBe(true);
    const forecastRows = await db.select().from(orderFinanceForecasts).where(and(eq(orderFinanceForecasts.orderId, split), eq(orderFinanceForecasts.component, "fees")));
    expect(forecastRows.map((r) => [r.amount, r.basis])).toEqual([["-1.50", "fee_rule"]]);
    const shopifyFeeEntry = (await activeOrderEntries(split)).filter((e) => e.sourceType === "shopify_fee");
    expect(shopifyFeeEntry.map((e) => [e.amount, (e.details as { gateway?: string }).gateway])).toEqual([["-2.50", "shopify_payments"]]);

    const r = await createExpense(ctxAt(env, NOW), fees({ amount: "4,50" }));
    expect(r).toMatchObject({ allocatedOrders: 2, weightBasis: "forecast" });
    const shares = await db.select().from(financeExpenseAllocations).where(eq(financeExpenseAllocations.expenseId, r.id));
    // Ваги |прогноз|: 1,50 і 3,00 → 1,50 / 3,00 (Σ = 4,50).
    expect(Object.fromEntries(shares.map((s) => [s.orderId, s.amount]))).toEqual({ [split]: "1.50", [plain]: "3.00" });
    // Частку PayPal проведено записом замовлення; прогноз PayPal більше не рахується; запис Shopify Payments — той самий.
    expect((await activeEntriesOf(db, r.id)).map((e) => [e.orderId, e.amount]).sort()).toEqual([[plain, "-3.00"], [split, "-1.50"]].sort());
    expect(await feesOf(split)).toMatchObject({ state: "actual", basis: "allocated" });
    expect(isForecastCounted("fees", await feesOf(split))).toBe(false);
    expect((await activeOrderEntries(split)).filter((e) => e.sourceType === "shopify_fee").map((e) => e.id)).toEqual(shopifyFeeEntry.map((e) => e.id));
    expect(await coveringStatusForOrder(db, split, { mode: "demo" })).toEqual([{ component: "fees", category: "payment_fees", expenseId: r.id, expenseVersion: 1, gateway: "paypal", carrierCode: null, state: "allocated" }]);

    // Виписка Shopify Payments за жовтень: частина Shopify Payments замовлення вже має рядки — не кандидат (запис періоду).
    const sp = await createExpense(ctxAt(env, NOW), fees({ gateway: "shopify_payments", amount: "1,00" }));
    expect(sp).toMatchObject({ allocatedOrders: 0 });
    expect(await db.select().from(financeExpenseAllocations).where(eq(financeExpenseAllocations.expenseId, sp.id))).toHaveLength(0);
  });

  it("open split order: a candidate of the PayPal sum, its forecast stops counting (awaiting → allocated); recognition posts both the Shopify fee and the PayPal share", async () => {
    const db = env.handle.db;
    const r = await createExpense(ctxAt(env, NOW), fees({ amount: "2,00", expenseDate: "2026-09-30" }));
    expect(r).toMatchObject({ allocatedOrders: 0 });
    // Замовлення, оформлене (імпортоване) після збереження суми вересня.
    const late = await realOrder(db, {
      placedOn: "2026-09-12",
      gateway: "shopify_payments",
      state: "open",
      total: "129.00",
      feesRead: true,
      payments: [
        { gateway: "shopify_payments", amount: "79.00", fee: "2.50" },
        { gateway: "paypal", amount: "50.00" },
      ],
    });
    // WP4 бачить: частина PayPal входить у суму, що вже збережена → «чекає перерахунку», прогноз не рахується (I16).
    expect(await feesOf(late)).toMatchObject({ state: "missing", reason: "awaiting_reallocation" });
    expect(isForecastCounted("fees", await feesOf(late))).toBe(false);
    const { recalculateAllocation } = await import("~/modules/expenses/expenses.server");
    await recalculateAllocation(ctxAt(env, NOW), { expenseId: r.id });
    expect((await db.select().from(financeExpenseAllocations).where(eq(financeExpenseAllocations.expenseId, r.id))).map((s) => [s.orderId, s.amount, s.expenseVersion])).toEqual([[late, "2.00", 2]]);
    // Частку PayPal до визнання не проведено й у «≈ Прогноз» вона не входить; рахується лише відома комісія Shopify
    // Payments (прогноз до визнання), прогнозу PayPal за правилом більше немає (огляд CI2: частини (шлюз, вид)).
    expect(await feesOf(late)).toMatchObject({ state: "forecast", basis: "shopify", hasForecast: true });
    const openRows = await db.select().from(orderFinanceForecasts).where(and(eq(orderFinanceForecasts.orderId, late), eq(orderFinanceForecasts.component, "fees")));
    expect(openRows.map((x) => [x.amount, x.basis])).toEqual([["-2.50", "shopify"]]);
    await recognizeReal(db, late, "2026-10-02");
    const own = await activeOrderEntries(late);
    expect(own.filter((e) => e.category === "payment_fees").map((e) => [e.sourceType, e.amount]).sort()).toEqual([["allocation", "-2.00"], ["shopify_fee", "-2.50"]].sort());
    expect(await feesOf(late)).toMatchObject({ state: "actual", basis: "allocated" });
  });
});
