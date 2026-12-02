/**
 * Етап 6, S5 — огляд R2-01: тестові ТРАНЗАКЦІЇ (OrderTransaction.test) і «Враховувати тестові замовлення» (§2.5).
 * На тестовому магазині (Bogus Gateway) усі транзакції тестові: до виправлення includeTestOrders вмикав лише замовлення,
 * а кожне правило грошей відкидало транзакції з `test = true` — «Оплачено покупцем» показувало повний 0,00, комісії
 * лишалися «немає даних», дата оплати (D-25) падала на дату оформлення, а сума періоду шлюзу «bogus» вважала відому
 * комісію Shopify невідомою.
 *
 * Правило (counted-transactions.ts, одне для картки, комісій WP4 і WP6, feeEntries / fxAdjustmentEntries, дати оплати і
 * sync): транзакція рахується, коли SUCCESS і (не тестова, або замовлення тестове І includeTestOrders). Тестова
 * транзакція звичайного замовлення не рахується ніколи; платежі є, а не рахується жоден — «—» з поясненням, не 0,00 (F4).
 * Застосунок порівнюється з НЕЗАЛЕЖНОЮ еталонною моделлю (postOrder / paidByCustomer з тим самим правилом).
 * Усі суми, ідентифікатори й шлюзи вигадані.
 */
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { PERMISSIONS } from "~/domain/permissions";
import type { ShellData } from "~/components/shell-types";
import { OrderFinanceCard, type OrderFinancePanelData } from "~/components/order-finance/finance-card";
import { loadOrderFinancePanel } from "~/modules/order-finance/card.server";
import { and, eq, sql } from "drizzle-orm";
import { orderFinance, orderTransactions, orders } from "~/db/schema";
import { saveFinanceSettings } from "~/modules/finance/core/settings.server";
import { parseOrderComponents } from "~/modules/finance/core/states";
import { allocationCandidates } from "~/modules/expenses/allocation.server";
import { createExpense } from "~/modules/expenses/expenses.server";
import { loadOrderFinanceCard } from "~/modules/order-finance/card.server";
import { sqlCountedTransaction, testTransactionsCounted, transactionCounts } from "~/modules/order-finance/counted-transactions";
import { paymentFeeCoverage, uncoveredFeeGroups } from "~/modules/order-finance/fee-coverage";
import { paymentDateOf } from "~/modules/order-finance/recognition";
import * as G from "../reference/golden";
import { activeEntries, paidByCustomer, paymentCoverage, periodSumGateways, postOrder, refIncludesTestTransactions, type RefOrderFacts } from "../reference/model";
import { OWNER, type TestEnv } from "../../helpers";
import { ctxAt, ensureFeeRule, op, openEnv, realOrder, syncReal } from "../expenses/helpers";
import { GoldenOrder, openGoldenEnv, prodCtx, tuples, type GoldenEnv } from "./golden-helpers";

let env: GoldenEnv | null = null;
let tenv: TestEnv | null = null;
afterEach(async () => {
  await env?.close();
  await tenv?.close();
  env = null;
  tenv = null;
});

const PAID = "2026-10-05T07:00:00Z"; // 05.10 10:00 Київ — оплата (Bogus SALE)
const AT = "2026-10-10T00:00:00Z";
const STEPS = ["2026-10-05T12:00:00Z", AT] as const;

/** G2 (69,50 EUR, DE) на тестовому магазині: замовлення тестове, оплата — тестова SALE шлюзу «bogus» з рядком комісії. */
function bogusOrder(over: Partial<RefOrderFacts> = {}): RefOrderFacts {
  const { partner: _partner, ...g2 } = G.G2_ORDER;
  return {
    ...g2,
    id: "ord-s5-bogus",
    test: true,
    // Оформлено раніше за оплату — дата оплати (D-25) відрізняється від дати оформлення.
    placedAt: "2026-10-03T07:00:00Z",
    transactions: [{ id: "t-s5-bogus", kind: "SALE", status: "SUCCESS", test: true, amount: "69.50", processedAt: PAID, gateway: "bogus", fees: [{ id: "fee-s5-bogus", amount: "2.10", currency: "EUR" }] }],
    ...over,
  };
}

describe("pure rule (counted-transactions.ts) and its callers", () => {
  const tx = (id: string, test: boolean, extra: Record<string, unknown> = {}) => ({ id, kind: "SALE", status: "SUCCESS", test, gateway: "bogus", amount: "69.50", currency: "EUR", ...extra });

  it("a test transaction counts only in a test order with includeTestOrders; never in a regular order; never when not SUCCESS", () => {
    expect(testTransactionsCounted(true, true)).toBe(true);
    expect(testTransactionsCounted(true, false)).toBe(false);
    expect(testTransactionsCounted(false, true)).toBe(false);
    expect(transactionCounts({ status: "SUCCESS", test: true }, true)).toBe(true);
    expect(transactionCounts({ status: "SUCCESS", test: true }, false)).toBe(false);
    expect(transactionCounts({ status: "SUCCESS", test: false }, false)).toBe(true);
    expect(transactionCounts({ status: "FAILURE", test: false }, true)).toBe(false);
  });

  it("fee coverage (WP4 = WP6): a Bogus payment with a Shopify fee row is covered when test transactions count; otherwise it falls back to the gateway names", () => {
    const fees = [{ transactionId: "a", type: "payment", currency: "EUR" }];
    expect(paymentFeeCoverage([tx("a", true)], fees, true)).toMatchObject({ uncovered: [], anyFee: true });
    expect(paymentFeeCoverage([tx("a", true)], fees, true).paid.map((t) => t.id)).toEqual(["a"]);
    expect(uncoveredFeeGroups([tx("a", true)], fees, { paymentGatewayNames: ["bogus"], orderTotal: null, includeTest: true })).toEqual({ shopifyKnown: true, groups: [] });
    // Без includeTestOrders (або звичайне замовлення) — як раніше: тестова оплата не рахується.
    expect(uncoveredFeeGroups([tx("a", true)], fees, { paymentGatewayNames: ["bogus"], orderTotal: null })).toEqual({ shopifyKnown: false, groups: [{ gateway: "bogus", base: null }] });
    // Модель (незалежна реалізація) — те саме.
    const ref = [{ id: "a", kind: "SALE" as const, status: "SUCCESS" as const, test: true, amount: "69.50", processedAt: PAID, gateway: "bogus", fees: [{ id: "f", amount: "2.10", currency: "EUR" }] }];
    expect(paymentCoverage(ref, true)).toMatchObject({ uncoveredTx: [] });
    expect(periodSumGateways(ref, ["bogus"], true)).toEqual([]);
    expect(periodSumGateways(ref, ["bogus"], false)).toEqual(["bogus"]);
  });

  it("payment date (D-25): the first counted SALE/CAPTURE; placed_at only when none counts", () => {
    const placed = new Date("2026-10-03T07:00:00Z");
    const t = [{ kind: "SALE", status: "SUCCESS", test: true, processedAt: new Date(PAID) }];
    expect(paymentDateOf(t, placed, true)).toBe("2026-10-05");
    expect(paymentDateOf(t, placed, false)).toBe("2026-10-03");
  });

  it("model «Оплачено покупцем»: counted sums; all payments excluded as test → null («—»), not 0,00", () => {
    const t = [{ id: "a", kind: "SALE" as const, status: "SUCCESS" as const, test: true, amount: "69.50", processedAt: PAID, gateway: "bogus" }];
    expect(paidByCustomer(t, true)).toEqual({ received: "69.50", refunded: "0.00", net: "69.50" });
    expect(paidByCustomer(t, false)).toEqual({ received: null, refunded: null, net: null });
    expect(paidByCustomer([], false)).toEqual({ received: "0.00", refunded: "0.00", net: "0.00" });
    expect(refIncludesTestTransactions({ test: true }, { includeTestOrders: true })).toBe(true);
    expect(refIncludesTestTransactions({ test: false }, { includeTestOrders: true })).toBe(false);
  });
});

describe("test store order (Bogus Gateway), «Враховувати тестові замовлення» on — app = model", () => {
  it("card «Оплачено покупцем» 69,50 / нетто 69,50; Shopify fee posted (fees actual), revenue fx_on = payment date; entries = model", async () => {
    env = await openGoldenEnv(G.G1_RATES);
    await saveFinanceSettings(env.ctx(OWNER), { includeTestOrders: true }, { reason: "test" });
    const ref = bogusOrder();
    const o = await new GoldenOrder(env, ref).create();
    for (const s of STEPS) await o.advance(s);
    const fin = await o.finance();
    expect(fin.state).toBe("recognized");
    const model = postOrder(ref, AT, { includeTestOrders: true });
    expect(tuples(await o.entries())).toEqual(tuples(activeEntries(model.entries)));
    const app = await o.entries();
    expect(app.filter((e) => e.category === "payment_fees").map((e) => [e.amount, e.fxOn])).toEqual([["-2.10", "2026-10-05"]]);
    expect(app.filter((e) => e.category === "sales_product").map((e) => e.fxOn)).toEqual(["2026-10-05"]);
    expect(fin.componentsParsed.fees).toMatchObject({ state: "actual", basis: "shopify" });
    expect(fin.componentsParsed.fees?.state).toBe(model.order.components.fees?.state);
    const card = (await loadOrderFinanceCard(prodCtx(env, AT), o.orderId, { currency: "EUR" }))!;
    expect(card.paid).toMatchObject({ currency: "EUR", received: "69.50", refunded: "0.00", net: "69.50", complete: true, excludedTest: null });
    expect({ received: card.paid!.received, refunded: card.paid!.refunded, net: card.paid!.net }).toEqual(paidByCustomer(ref.transactions, true));
  });

  it("no Shopify fee row on the Bogus payment: fees take the «bogus» gateway rule (forecast), not «no data»", async () => {
    env = await openGoldenEnv(G.G1_RATES);
    await saveFinanceSettings(env.ctx(OWNER), { includeTestOrders: true }, { reason: "test" });
    const ref = bogusOrder({ id: "ord-s5-bogus-rule", feeRule: { kind: "percent", percentBp: 200 }, transactions: [{ ...bogusOrder().transactions[0]!, fees: [] }] });
    const o = await new GoldenOrder(env, ref).create();
    for (const s of STEPS) await o.advance(s);
    const model = postOrder(ref, AT, { includeTestOrders: true });
    const fees = (await o.finance()).componentsParsed.fees;
    expect(fees).toMatchObject({ state: "forecast", basis: "fee_rule", hasForecast: true });
    expect(fees?.state).toBe(model.order.components.fees?.state);
    // Прогноз = 2 % від бази — Σ тестової оплати 69,50 (модель рахує ту саму базу).
    expect((await o.forecasts()).filter((f) => f.component === "fees").map((f) => f.amount)).toEqual(model.forecasts.filter((f) => f.component === "fees").map((f) => f.amount));
    expect(model.forecasts.filter((f) => f.component === "fees").map((f) => f.amount)).toEqual(["-1.39"]);
  });

  it("setting off: the test order is excluded and «Оплачено покупцем» is «—» with the reason (never a complete 0,00); model agrees", async () => {
    env = await openGoldenEnv(G.G1_RATES);
    const ref = bogusOrder({ id: "ord-s5-bogus-off" });
    const o = await new GoldenOrder(env, ref).create();
    for (const s of STEPS) await o.advance(s);
    expect((await o.finance()).state).toBe("excluded");
    const card = (await loadOrderFinanceCard(prodCtx(env, AT), o.orderId, { currency: "EUR" }))!;
    expect(card.paid).toMatchObject({ received: null, refunded: null, net: null, excludedTest: "order", presentment: null });
    expect(paidByCustomer(ref.transactions, refIncludesTestTransactions(ref, {}))).toEqual({ received: null, refunded: null, net: null });
  });

  it("regular order with a stray test transaction: only the real payment counts (setting on or off), the test one is explained", async () => {
    env = await openGoldenEnv(G.G1_RATES);
    await saveFinanceSettings(env.ctx(OWNER), { includeTestOrders: true }, { reason: "test" });
    const { partner: _p, ...g2 } = G.G2_ORDER;
    const ref: RefOrderFacts = {
      ...g2,
      id: "ord-s5-stray",
      transactions: [
        { ...G.G2_ORDER.transactions[0]! },
        { id: "t-s5-stray", kind: "SALE", status: "SUCCESS", test: true, amount: "10.00", processedAt: "2026-10-04T07:00:00Z", gateway: "bogus", fees: [{ id: "fee-s5-stray", amount: "0.50", currency: "EUR" }] },
      ],
    };
    const o = await new GoldenOrder(env, ref).create();
    for (const s of STEPS) await o.advance(s);
    const model = postOrder(ref, AT, { includeTestOrders: true });
    expect(tuples(await o.entries())).toEqual(tuples(activeEntries(model.entries)));
    expect((await o.entries()).filter((e) => e.category === "payment_fees").map((e) => e.amount)).toEqual(["-2.10"]);
    const card = (await loadOrderFinanceCard(prodCtx(env, AT), o.orderId, { currency: "EUR" }))!;
    expect(card.paid).toMatchObject({ received: "69.50", net: "69.50", excludedTest: "transaction" });
    expect(paidByCustomer(ref.transactions, refIncludesTestTransactions(ref, { includeTestOrders: true }))).toMatchObject({ received: "69.50" });
  });
});

describe("WP6: period sum of the «bogus» gateway uses the same rule (no double count with the Shopify fee rows)", () => {
  it("test order with a Bogus fee row is NOT a candidate; a Bogus order without fee rows is; the SQL payment-date predicate agrees", async () => {
    tenv = await openEnv();
    const db = tenv.handle.db;
    await saveFinanceSettings(ctxAt(tenv, "2026-10-01T10:00:00Z"), { includeTestOrders: true }, { reason: "test" });
    await ensureFeeRule(tenv, "bogus", { percent: "2" });
    const makeTest = async (id: string) => {
      await db.update(orderTransactions).set({ test: true }).where(eq(orderTransactions.orderId, id));
      await syncReal(db, id);
    };
    const covered = await realOrder(db, { placedOn: "2026-10-05", gateway: "bogus", state: "recognized", recognizedOn: "2026-10-06", shopifyTest: true, feesRead: true, payments: [{ gateway: "bogus", amount: "69.50", fee: "2.10" }] });
    await makeTest(covered);
    const uncovered = await realOrder(db, { placedOn: "2026-10-07", gateway: "bogus", state: "recognized", recognizedOn: "2026-10-08", shopifyTest: true, feesRead: true, payments: [{ gateway: "bogus", amount: "50.00" }] });
    await makeTest(uncovered);
    const feesOf = async (id: string) => parseOrderComponents((await db.select().from(orderFinance).where(eq(orderFinance.orderId, id)))[0]!.components)?.fees;
    expect(await feesOf(covered)).toMatchObject({ state: "actual", basis: "shopify" });
    expect(await feesOf(uncovered)).toMatchObject({ state: "forecast", basis: "fee_rule" });

    const r = await createExpense(ctxAt(tenv, "2026-11-03T10:00:00Z"), { operationId: op(), category: "payment_fees", amount: "1,00", currency: "EUR", dateMode: "single", expenseDate: "2026-10-31", gateway: "bogus" });
    expect(r).toMatchObject({ allocatedOrders: 1 });
    const { financeExpenses } = await import("~/db/schema");
    const [row] = await db.select().from(financeExpenses).where(eq(financeExpenses.id, r.id));
    expect((await allocationCandidates(db, row!, { includeTestOrders: true })).map((c) => c.id)).toEqual([uncovered]);
    expect(await feesOf(covered)).toMatchObject({ state: "actual", basis: "shopify" });

    // SQL-версія правила (дата оплати списку фінансів замовлень): тестова оплата тестового замовлення рахується лише з
    // includeTestOrders; тестова оплата звичайного замовлення — ніколи.
    const count = async (include: boolean, testOrder: boolean) => {
      const rows = await db.execute(
        sql`select count(*)::int as n from order_transactions t join orders o2 on o2.id = t.order_id
          where t.order_id = ${covered} and ${sqlCountedTransaction("t", testOrder ? sql`o2.shopify_test` : sql`false`, include)}`,
      );
      return Number(((rows as unknown as { rows?: Array<{ n: number }> }).rows ?? (rows as unknown as Array<{ n: number }>))[0]!.n);
    };
    expect(await count(true, true)).toBe(1);
    expect(await count(false, true)).toBe(0);
    expect(await count(true, false)).toBe(0);
    expect((await db.select({ t: orders.shopifyTest }).from(orders).where(and(eq(orders.id, covered))))[0]!.t).toBe(true);
  });
});

const shell: ShellData = {
  mode: "demo",
  basePath: "/demo",
  actor: { id: "demo-owner", displayName: "Demo Owner", role: "owner", permissions: [...PERMISSIONS] },
  nav: [],
  automation: { mode: "semi", globalPause: false },
  openProblems: 0,
  demo: null,
};

/** Серверний рендер блоку «Фінанси замовлення» (як review2-ui.test.ts). */
async function renderCard(orderId: string, at: string, locale: "uk" | "en"): Promise<string> {
  const panel = await loadOrderFinancePanel(prodCtx(env!, at), orderId, { currency: "EUR" });
  const data: OrderFinancePanelData = { card: panel.card, canManage: panel.canManage, operationIds: panel.operationIds, partnerOptions: panel.partnerOptions, today: panel.today };
  const routes = [
    {
      id: "root",
      path: "/",
      loader: () => ({ locale }),
      Component: Outlet,
      children: [{ id: "routes/demo-layout", path: "demo", loader: () => shell, Component: Outlet, children: [{ id: "page", path: "x", loader: () => null, Component: (() => h(OrderFinanceCard, { data })) as never }] }],
    },
  ];
  const handler = createStaticHandler(routes);
  const context = await handler.query(new Request("http://localhost/demo/x"));
  if (context instanceof Response) throw new Error(`unexpected response ${context.status}`);
  return renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context }));
}

describe("card UI: «Оплачено покупцем» of excluded test payments", () => {
  it("regular order paid only by a test transaction: «Сплачено: —» with the reason (uk and en), never «0,00»", async () => {
    env = await openGoldenEnv(G.G1_RATES);
    // Звичайне (не тестове) замовлення, єдина оплата — тестова транзакція: не рахується ніколи → «—», не відомий 0,00.
    const o = await new GoldenOrder(env, bogusOrder({ id: "ord-s5-ui-regular", test: false })).create();
    for (const s of STEPS) await o.advance(s);
    const card = (await loadOrderFinanceCard(prodCtx(env, AT), o.orderId, { currency: "EUR" }))!;
    expect(card.paid).toMatchObject({ received: null, refunded: null, net: null, excludedTest: "transaction" });
    const uk = await renderCard(o.orderId, AT, "uk");
    expect(uk).toMatch(/Сплачено(<!-- -->)?: (<!-- -->)?—/);
    expect(uk).toContain("Тестові платежі у звичайному замовленні не враховуються.");
    expect(uk).not.toMatch(/Сплачено(<!-- -->)?: (<!-- -->)?0,00/);
    const en = await renderCard(o.orderId, AT, "en");
    expect(en).toContain("Test payments in a regular order are not counted.");
  });

  it("test order: setting off — only the «test order» banner (no paid line); on — «Сплачено: 69,50» without the reason", async () => {
    env = await openGoldenEnv(G.G1_RATES);
    const o = await new GoldenOrder(env, bogusOrder({ id: "ord-s5-ui" })).create();
    for (const s of STEPS) await o.advance(s);
    const off = await renderCard(o.orderId, AT, "uk");
    expect(off).not.toMatch(/Сплачено(<!-- -->)?: /);
    await saveFinanceSettings(env.ctx(OWNER), { includeTestOrders: true }, { reason: "test" });
    await o.advance(AT);
    const on = await renderCard(o.orderId, AT, "uk");
    expect(on).toMatch(/Сплачено(<!-- -->)?: (<!-- -->)?69,50/);
    expect(on).not.toContain("Тестові платежі");
  });
});
