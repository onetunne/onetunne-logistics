/**
 * Етап 6, WP12b (крок S3): золоті G14, G14b, G16 (§20.1) НАСКРІЗНО — на відміну від
 * tests/stage6/analytics/golden-g14-g16.test.ts (журнал моделі записано в базу напряму), тут жодного рядка
 * order_finance / прогнозів / записів не вставлено вручну: замовлення мають лише факти (продажі й комісії Shopify, оцінки
 * складу, накладні з розрахунком перевізника, рядки рахунку, позначки власника), а журнал, стани складників і прогнози
 * робить СПРАВЖНІЙ syncOrderFinance (WP4); реклама — справжній сервіс витрат (WP6); показники — СПРАВЖНІЙ агрегатор WP8.
 * Очікування — числа §20.1 (G14_EXPECTED, G14B_EXPECTED, G16_EXPECTED = вихід незалежної моделі) і модель pnlReport на
 * тих самих сирих рядках застосунку. Магазин UAH, листопад 2026. PGlite; TEST_DATABASE_URL — PostgreSQL 16.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { orderShopifyFinance, orders } from "~/db/schema";
import { createExpense } from "~/modules/expenses/expenses.server";
import { loadPeriodOrders, loadProductRanking } from "~/modules/finance-analytics/orders.server";
import { loadPnlRange } from "~/modules/finance-analytics/pnl.server";
import { G14_EXPECTED, G14B_EXPECTED, G16_EXPECTED } from "../reference/golden/journals";
import { pnlReport, type RefOrderFacts } from "../reference/model";
import { appJournal, appRates, GoldenOrder, money, openGoldenEnv, pnlNumbers, prodCtx, type GoldenEnv } from "./helpers";

const NOV = { from: "2026-11-01", to: "2026-11-30" };
const AT = "2026-11-20T10:00:00Z";
const PLACED = "2026-11-10T07:00:00Z";
const HANDOVER = "2026-11-10T12:00:00Z";

let env: GoldenEnv | null = null;
afterEach(async () => {
  await env?.close();
  env = null;
});

let n = 0;
/** Замовлення магазину UAH з фактами (не журналом). */
function fact(spec: {
  country: string;
  lines: Array<{ product: string; revenue: string; cogs?: string }>;
  fee?: string;
  gateway?: string;
  packaging?: string;
  shipping?: { estimate: string; invoice?: string };
  noShipping?: boolean;
  noFees?: boolean;
}): RefOrderFacts {
  const id = `g14-${++n}`;
  const total = spec.lines.reduce((a, l) => a + Number(l.revenue), 0).toFixed(2);
  return {
    id,
    currency: "UAH",
    country: spec.country,
    placedAt: PLACED,
    handedOverAt: HANDOVER,
    lines: spec.lines.map((l, i) => ({ id: `${id}-l${i}`, productId: l.product, quantity: 1 })),
    sales: spec.lines.map((l, i) => ({ id: `${id}-s${i}`, agreement: "order" as const, lineType: "PRODUCT" as const, lineId: `${id}-l${i}`, productId: l.product, quantity: 1, totalAmount: l.revenue, taxAmount: "0.00", happenedAt: PLACED })),
    transactions: [{ id: `${id}-t`, kind: "SALE", status: "SUCCESS", amount: total, processedAt: PLACED, gateway: spec.gateway ?? "shopify_payments", fees: spec.fee ? [{ id: `${id}-f`, amount: spec.fee, currency: "UAH" }] : [] }],
    valuations: [
      ...spec.lines.flatMap((l, i) => (l.cogs ? [{ id: `${id}-v${i}`, kind: "consume" as const, lineId: `${id}-l${i}`, productId: l.product, quantity: 1, value: l.cogs, currency: "UAH", occurredAt: HANDOVER }] : [])),
      ...(spec.packaging ? [{ id: `${id}-pk`, kind: "material" as const, quantity: 1, value: spec.packaging, currency: "UAH", occurredAt: HANDOVER }] : []),
    ],
    waybills: spec.shipping ? [{ id: `${id}-wb`, source: "app" as const, number: `2045${String(1e9 + n)}`, country: spec.country, frozenForecast: { basis: "carrier_reported" as const, amount: spec.shipping.estimate, currency: "UAH" } }] : [],
    invoiceLines: spec.shipping?.invoice
      ? [{ id: `${id}-il`, waybillId: `${id}-wb`, documentId: `inv-${id}`, chargeType: "delivery" as const, amount: spec.shipping.invoice, currency: "UAH", serviceDate: "2026-11-10", importedAt: "2026-11-12T09:00:00Z" }]
      : [],
    ...(spec.noShipping ? { shippingOwnerMark: "no_shipping_cost" as const } : {}),
    ...(spec.noFees ? { feeRule: { kind: "no_fees" as const } } : {}),
  } as RefOrderFacts;
}

async function run(refs: RefOrderFacts[], shared?: Map<string, GoldenOrder>) {
  const out: GoldenOrder[] = [];
  for (const r of refs) {
    const o = new GoldenOrder(env!, r);
    // Той самий товар у кількох замовленнях — той самий варіант (рейтинг рахує варіант).
    for (const prev of [...out, ...(shared?.values() ?? [])]) {
      for (const [k, v] of prev.variantIds) if (!o.variantIds.has(k)) o.variantIds.set(k, v);
      for (const [k, v] of prev.stockItemIds) if (!o.stockItemIds.has(k)) o.stockItemIds.set(k, v);
    }
    await o.create();
    for (const t of [HANDOVER, "2026-11-12T10:00:00Z", AT]) await o.advance(t);
    out.push(o);
  }
  return out;
}

const ads = (at = "2026-11-15T09:00:00Z") =>
  createExpense(prodCtx(env!, at), { operationId: randomUUID(), category: "advertising", amount: "40.00", currency: "UAH", dateMode: "single", expenseDate: "2026-11-15", channel: "meta" });

describe("G14 — completeness on the dashboard, end to end (§20.1)", () => {
  it("F final 100, P preliminary ≈ 90, I incomplete; ads −40: turnover 650, gross 300 (60,0 %), «Факт» 60 (1 of 3), «≈ Прогноз» 150 (2 of 3), margins, «Не враховано» 1 / 150", async () => {
    env = await openGoldenEnv([]);
    const [F, P, I] = await run([
      fact({ country: "DE", lines: [{ product: "pF", revenue: "300.00", cogs: "120.00" }], fee: "10.00", packaging: "20.00", shipping: { estimate: "50.00", invoice: "50.00" } }),
      fact({ country: "DE", lines: [{ product: "pP", revenue: "200.00", cogs: "80.00" }], fee: "5.00", packaging: "10.00", shipping: { estimate: "15.00" } }),
      fact({ country: "PL", lines: [{ product: "pI", revenue: "150.00" }], fee: "3.00", packaging: "7.00", shipping: { estimate: "40.00", invoice: "40.00" } }),
    ]);
    await ads();
    expect([(await F!.finance()).profitState, (await P!.finance()).profitState, (await I!.finance()).profitState]).toEqual(["final", "preliminary", "incomplete"]);
    expect((await I!.finance()).componentsParsed.cogs?.state).toBe("missing");
    expect((await P!.forecasts()).map((f) => [f.component, f.amount])).toEqual([["shipping_cost", "-15.00"]]);
    const x = G14_EXPECTED;
    const app = pnlNumbers(await loadPnlRange(prodCtx(env, AT), { ...NOV, currency: "UAH" }));
    expect({
      turnover: app.turnover,
      gross: app.grossProfit,
      grossMargin: app.grossMargin,
      fact: app.profitFact,
      final: app.final,
      orders: app.orders,
      forecast: app.profitForecast,
      fcOrders: app.final + app.preliminary,
      orderMarginFact: app.orderMarginFact,
      orderMarginForecast: app.orderMarginForecast,
      periodMarginFact: app.periodMarginFact,
      periodMarginForecast: app.periodMarginForecast,
      notCounted: [app.notCountedOrders, app.notCountedRevenue],
    }).toEqual({
      turnover: x.turnover,
      gross: x.grossProfit,
      grossMargin: x.grossMargin,
      fact: x.profitFact,
      final: x.profitFactOrders,
      orders: x.orders,
      forecast: x.profitForecast,
      fcOrders: x.profitForecastOrders,
      orderMarginFact: x.orderMarginFact,
      orderMarginForecast: x.orderMarginForecast,
      periodMarginFact: x.periodMarginFact,
      periodMarginForecast: x.periodMarginForecast,
      notCounted: [x.notCountedOrders, x.notCountedRevenue],
    });
    expect([app.summary.periodMargin.factCoveragePct, app.summary.periodMargin.forecastCoveragePct]).toEqual([x.periodMarginFactCoveragePct, x.periodMarginForecastCoveragePct]);
    const po = await loadPeriodOrders(prodCtx(env, AT), { ...NOV, currency: "UAH" });
    expect([money(po.averageCheck.fact), money(po.averageOrderProfit.fact), money(po.averageOrderProfit.forecast)]).toEqual([x.averageCheck, x.averageOrderProfitFact, x.averageOrderProfitForecast]);
    // Модель на тих самих сирих рядках застосунку.
    const ref = pnlReport(await appJournal(env.db), { ...NOV, currency: "UAH", ctx: { rates: await appRates(env.db) } });
    expect([ref.profit.fact, ref.profit.forecast, ref.turnover, ref.grossProfit.value]).toEqual([app.profitFact, app.profitForecast, app.turnover, app.grossProfit]);
  });
});

describe("G14b — average check with «Оцінка», end to end (§20.1)", () => {
  it("8 orders with actual revenue 8 000,00 + 2 with sales not read yet (estimate = order subtotal 500,00): «Факт» 1 000,00 (8 of 10), «≈ з оцінками» 900,00; the estimate never in turnover", async () => {
    env = await openGoldenEnv([]);
    const actual = Array.from({ length: 8 }, () => fact({ country: "DE", lines: [{ product: "pA", revenue: "1000.00", cogs: "400.00" }], gateway: "manual_bank", noFees: true, packaging: "10.00", noShipping: true }));
    const estimated = Array.from({ length: 2 }, () => ({ ...fact({ country: "DE", lines: [{ product: "pE", revenue: "500.00", cogs: "400.00" }], gateway: "manual_bank", noFees: true, packaging: "10.00", noShipping: true }), sales: [], transactions: [] }) as RefOrderFacts);
    const os = await run(actual);
    const es: GoldenOrder[] = [];
    for (const r of estimated) {
      const o = new GoldenOrder(env, r);
      for (const [k, v] of os[0]!.variantIds) o.variantIds.set(k, v);
      for (const [k, v] of os[0]!.stockItemIds) o.stockItemIds.set(k, v);
      await o.create();
      // Як WP3 до першого повного читання: продажі ще не прочитано, у замовленні є лише сума оформлення (subtotal).
      await env.db.update(orders).set({ subtotal: "500.00", total: "500.00" }).where(eq(orders.id, o.orderId));
      const [sf] = await env.db.select().from(orderShopifyFinance).where(eq(orderShopifyFinance.orderId, o.orderId));
      const snap = sf!.snapshot as { status: Record<string, string> };
      await env.db.update(orderShopifyFinance).set({ snapshot: { ...snap, status: { ...snap.status, sales: "not_read", transactions: "not_read", fees: "not_read" } } }).where(eq(orderShopifyFinance.orderId, o.orderId));
      for (const t of [HANDOVER, AT]) await o.advance(t);
      es.push(o);
    }
    for (const o of es) {
      const f = await o.finance();
      expect(f.componentsParsed.revenue).toMatchObject({ state: "missing", basis: "order_snapshot" });
      expect(f.profitState).toBe("incomplete");
    }
    const x = G14B_EXPECTED;
    const po = await loadPeriodOrders(prodCtx(env, AT), { ...NOV, currency: "UAH" });
    expect({
      fact: money(po.averageCheck.fact),
      factOrders: po.averageCheck.factOrders,
      orders: po.averageCheck.orders,
      withEstimates: money(po.averageCheck.withEstimates),
      turnoverFact: money(po.averageCheck.turnoverFact),
      estimate: money(po.averageCheck.estimate),
      estimateOrders: po.averageCheck.estimateOrders,
    }).toEqual({ fact: x.averageCheckFact, factOrders: x.factOrders, orders: x.orders, withEstimates: x.averageCheckWithEstimates, turnoverFact: x.turnoverFact, estimate: x.estimate, estimateOrders: x.estimateOrders });
    const p = pnlNumbers(await loadPnlRange(prodCtx(env, AT), { ...NOV, currency: "UAH" }));
    expect(p.turnover).toBe(x.turnoverFact);
    expect([money(p.summary.estimate.amount), p.summary.estimate.orders]).toEqual([x.estimate, x.estimateOrders]);
    const ref = pnlReport(await appJournal(env.db), { ...NOV, currency: "UAH", ctx: { rates: [] } });
    expect([ref.turnover, ref.estimate.amount, ref.estimate.orders]).toEqual([x.turnoverFact, x.estimate, x.estimateOrders]);
  });
});

describe("G16 — product and country rankings with allocation, end to end (§20.1)", () => {
  it("X (DE, final): order costs −154,01 → −92,41 / −61,60 (I7: Σ of the allocation = the costs exactly); P1 900 / −300 / 600 (66,7 %); P3 without COGS hidden; DE 495,99 (49,6 %), PL «—», ads «Не розподілено»", async () => {
    env = await openGoldenEnv([]);
    const [X, Y] = await run([
      fact({ country: "DE", lines: [{ product: "P1", revenue: "600.00", cogs: "200.00" }, { product: "P2", revenue: "400.00", cogs: "150.00" }], fee: "30.00", packaging: "24.01", shipping: { estimate: "100.00", invoice: "100.00" } }),
      fact({ country: "PL", lines: [{ product: "P1", revenue: "300.00", cogs: "100.00" }, { product: "P3", revenue: "200.00" }], gateway: "manual_bank", noFees: true, noShipping: true }),
    ]);
    await ads();
    expect((await X!.finance()).profitState).toBe("final");
    expect((await Y!.finance()).profitState).toBe("incomplete");
    const ctx = prodCtx(env, AT);
    const r = await loadProductRanking(ctx, { ...NOV, currency: "UAH" });
    const key = (p: string) => X!.variantIds.get(p) ?? Y!.variantIds.get(p);
    const p1 = r.rows.find((x) => x.key === key("P1"))!;
    const p2 = r.rows.find((x) => x.key === key("P2"))!;
    const e = G16_EXPECTED;
    expect([money(p1.netRevenue), money(p1.cogs), money(p1.gross), p1.margin]).toEqual([e.all.P1.netRevenue, e.all.P1.cogs, e.all.P1.gross, e.all.P1.margin]);
    expect([money(p1.allocatedCosts), money(p2.allocatedCosts)]).toEqual([e.orderX.P1.allocatedCosts, e.orderX.P2.allocatedCosts]);
    expect([money(p2.gross), p2.margin, money(p2.grossAfterAllocation)]).toEqual([e.orderX.P2.gross, e.orderX.P2.margin, e.orderX.P2.grossAfterAllocation]);
    expect(r.hidden.map((h) => h.key)).toEqual([key("P3")]);
    const allocated = [...r.rows, ...r.hidden].reduce((a, x) => a + x.allocatedCosts, 0n) + r.unallocatedCosts;
    expect(money(allocated)).toBe("-154.01");
    const po = await loadPeriodOrders(ctx, { ...NOV, currency: "UAH" });
    const de = po.countries.find((c) => c.country === "DE")!;
    const pl = po.countries.find((c) => c.country === "PL")!;
    expect([money(de.profitFact), money(de.profitForecast), de.margin, de.orders]).toEqual([e.countries.DE.profitFact, e.countries.DE.profitForecast, e.countries.DE.margin, e.countries.DE.orders]);
    expect([pl.profitFact, pl.profitForecast, pl.orders]).toEqual([e.countries.PL.profitFact, e.countries.PL.profitForecast, e.countries.PL.orders]);
    const pnl = pnlNumbers(await loadPnlRange(ctx, { ...NOV, currency: "UAH" }));
    expect(money(pnl.summary.periodItems)).toBe(e.countries.unallocated);
    const ref = pnlReport(await appJournal(env.db), { ...NOV, currency: "UAH", ctx: { rates: [] } });
    expect([ref.profit.fact, ref.profit.forecast, ref.turnover]).toEqual([pnl.profitFact, pnl.profitForecast, pnl.turnover]);
  });
});
