/**
 * Етап 6, WP11: кожен сценарій фінансових демо-даних §19 (docs/stage6-design.md) присутній у свіжому демо з
 * очікуваним станом — через справжні сервіси (seedDemoData → seedDemoFinance). Дати — відносні (від моменту заповнення),
 * тож очікування рахуються від календаря демо (demoCalendar), а не від фіксованих дат.
 */
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "~/db/schema";
import {
  DEMO_FINANCE_OWNER,
  DEMO_FINANCE_SEEDED_ACTION,
  demoCalendar,
  type DemoCalendar,
} from "~/db/seed/demo-finance.server";
import {
  DEMO_DELIVERY_DAYS,
  DEMO_EUR_BATCH,
  DEMO_GATEWAYS,
  DEMO_MANUAL_COSTS,
  DEMO_ORDER_FINANCE,
  DEMO_SHIPPING_TABLE,
  demoOrderMoney,
  demoWaybillNumber,
  discountedUnitPrice,
  shopifyPaymentsFee,
} from "~/db/seed/demo-finance-data";
import { DEMO_ORDERS, DEMO_SALES_HISTORY } from "~/db/seed/demo-data";
import { testCarrierReportedCost } from "~/integrations/carriers/test-carrier";
import { fromMinor, toMinor } from "~/lib/money";
import { addDays, businessDate, monthEnd } from "~/lib/periods";
import { getMonthOverview } from "~/modules/finance/periods/periods.server";
import { listFxConversions } from "~/modules/fx/conversions.server";
import { getPartnerDetail } from "~/modules/partners/partners.server";
import { listCarrierReturnHints, listReturnCases } from "~/modules/returns/cases.server";
import { OWNER, type TestEnv } from "../../helpers";
import { createFinanceDemoEnv } from "./helpers";

let env: TestEnv;
let cal: DemoCalendar;
const ids = new Map<string, string>();

beforeAll(async () => {
  cal = demoCalendar(new Date());
  env = await createFinanceDemoEnv();
  const rows = await env.handle.db.select({ id: schema.orders.id, n: schema.orders.orderNumber }).from(schema.orders);
  for (const r of rows) ids.set(r.n, r.id);
}, 180_000);
afterAll(async () => {
  await env?.close();
});

const db = () => env.handle.db;
const id = (n: string) => ids.get(n)!;
async function finance(n: string) {
  const [row] = await db().select().from(schema.orderFinance).where(eq(schema.orderFinance.orderId, id(n)));
  return row!;
}
const comp = async (n: string, c: string) => ((await finance(n)).components as Record<string, { state: string; reason: string | null; basis: string | null; hasForecast: boolean }>)[c]!;
async function entries(n: string | null, category?: string) {
  const rows = await db()
    .select()
    .from(schema.financeEntries)
    .where(and(n === null ? isNull(schema.financeEntries.orderId) : eq(schema.financeEntries.orderId, id(n)), category ? eq(schema.financeEntries.category, category) : undefined));
  return rows;
}
/** Діючі записи (не сторно й не сторновані). */
async function activeEntries(category: string) {
  const rows = await db().select().from(schema.financeEntries).where(eq(schema.financeEntries.category, category));
  const reversed = new Set(rows.filter((r) => r.reversesEntryId).map((r) => r.reversesEntryId));
  return rows.filter((r) => !r.reversesEntryId && !reversed.has(r.id));
}
const sum = (rows: ReadonlyArray<{ amount: string }>) => fromMinor(rows.reduce((s, r) => s + toMinor(r.amount), 0n));

describe("demo finance: seeded once, marked demo", () => {
  it("the seed ran once (journal) and wrote finance data through the services", async () => {
    const marks = await db().select().from(schema.auditLog).where(eq(schema.auditLog.action, DEMO_FINANCE_SEEDED_ACTION));
    expect(marks).toHaveLength(1);
    expect((await db().select().from(schema.financeEntries)).length).toBeGreaterThan(100);
    // Закрито лише позаминулий місяць (WP11b): остаточні знімки в кожній валюті показу + один ручний — і лише його.
    expect((await db().select().from(schema.financePeriods).where(eq(schema.financePeriods.status, "closed"))).map((p) => p.month)).toEqual([cal.m2]);
    const snaps = await db().select().from(schema.financeReportSnapshots);
    expect(snaps.map((s) => [s.kind, s.periodFrom, s.source, s.isFinal, s.reportingCurrency.trim()]).sort()).toEqual(
      [
        ...["EUR", "GBP", "PLN", "UAH", "USD"].map((c) => ["month", cal.m2, "close", true, c]),
        ["month", cal.m2, "manual", false, "UAH"],
      ].sort(),
    );
  });

  it("store and settings (§19 п. 1): shop currency EUR, reporting/valuation UAH, display currencies, owner shipping table", async () => {
    const [store] = await db().select().from(schema.stores).where(eq(schema.stores.id, "default"));
    expect(store!.shopCurrency?.trim()).toBe("EUR");
    const [s] = await db().select().from(schema.settings).where(eq(schema.settings.key, "finance"));
    const v = s!.value as { reportingCurrency: string; valuationCurrency: string; displayCurrencies: string[]; shippingForecast: { byCountry: Array<{ country: string; amount: string; currency: string }> } };
    expect([v.reportingCurrency, v.valuationCurrency]).toEqual(["UAH", "UAH"]);
    expect(v.displayCurrencies).toEqual(["UAH", "EUR", "USD", "GBP", "PLN"]);
    expect(v.shippingForecast.byCountry.map((r) => [r.country, r.amount, r.currency]).sort()).toEqual(DEMO_SHIPPING_TABLE.map((r) => [r.country, r.amount, r.currency]).sort());
  });

  it("everything is fictional and marked: demo sources, (демо) names, TEST… waybills, example.* buyers only", async () => {
    const sales = await db().select({ source: schema.orderSales.source }).from(schema.orderSales);
    expect(new Set(sales.map((r) => r.source))).toEqual(new Set(["demo"]));
    const disputes = await db().select({ source: schema.orderDisputes.source }).from(schema.orderDisputes);
    expect(new Set(disputes.map((r) => r.source))).toEqual(new Set(["demo"]));
    const rates = await db().select({ source: schema.fxRates.source, enteredBy: schema.fxRates.enteredBy }).from(schema.fxRates);
    expect(rates.every((r) => r.source === "demo" || (r.source === "manual" && r.enteredBy === "demo"))).toBe(true);
    const costs = await db().select({ source: schema.stockItemCosts.source, note: schema.stockItemCosts.note }).from(schema.stockItemCosts);
    expect(costs.length).toBeGreaterThan(0);
    expect(costs.every((c) => c.source === "demo" && (c.note ?? "").includes("(демо)"))).toBe(true);
    const exps = await db().select({ d: schema.financeExpenses.description }).from(schema.financeExpenses);
    expect(exps.every((e) => /демо/i.test(e.d ?? ""))).toBe(true);
    const ps = await db().select({ n: schema.partners.displayName }).from(schema.partners);
    expect(ps.every((p) => /демо/i.test(p.n))).toBe(true);
    const sh = await db().select({ n: schema.shipments.waybillNumber, by: schema.shipments.createdBy, mode: schema.shipments.mode }).from(schema.shipments);
    expect(sh.every((s) => /^TEST\d{10}$/.test(s.n ?? "") && s.mode === "test")).toBe(true);
    const est = await db().select({ source: schema.shipmentCostEstimates.source }).from(schema.shipmentCostEstimates);
    expect(new Set(est.map((e) => e.source))).toEqual(new Set(["demo"]));
  });
});

describe("demo finance: rates, fee rules, manual costs (§19 п. 2–4)", () => {
  it("demo rates for EUR/USD/GBP/PLN cover today−420 … today+7, two manual EUR versions", async () => {
    const rows = await db()
      .select({ c: schema.fxRates.currency, n: sql<number>`count(*)::int`, min: sql<string>`min(${schema.fxRates.effectiveDate})::text`, max: sql<string>`max(${schema.fxRates.effectiveDate})::text` })
      .from(schema.fxRates)
      .where(eq(schema.fxRates.source, "demo"))
      .groupBy(schema.fxRates.currency);
    expect(rows.map((r) => r.c.trim()).sort()).toEqual(["EUR", "GBP", "PLN", "USD"]);
    for (const r of rows) expect([r.n, r.min, r.max]).toEqual([428, addDays(cal.today, -420), addDays(cal.today, 7)]);
    const manual = await db().select().from(schema.fxRates).where(eq(schema.fxRates.source, "manual")).orderBy(asc(schema.fxRates.version));
    expect(manual.map((m) => [m.currency.trim(), m.version, m.isCurrent])).toEqual([
      ["EUR", 1, false],
      ["EUR", 2, true],
    ]);
  });

  it("fee rules: PayPal 3,4 % + 0,35 EUR (forecast), bank transfer «без комісії», Shopify third-party platform fee 2,00 %", async () => {
    const rules = await db().select().from(schema.financeFeeRules).orderBy(asc(schema.financeFeeRules.gateway), asc(schema.financeFeeRules.kind));
    expect(rules.map((r) => [r.gateway, r.kind, r.percentBp, r.fixedAmount, r.fixedCurrency?.trim() ?? null, r.noFees, r.appliesFrom])).toEqual([
      [DEMO_GATEWAYS.paypal, "payment", 340, "0.35", "EUR", false, addDays(cal.today, -120)],
      [DEMO_GATEWAYS.paypal, "platform", 200, null, null, false, addDays(cal.today, -120)],
      [DEMO_GATEWAYS.bank, "payment", 0, null, null, true, addDays(cal.today, -120)],
    ].sort((a, b) => (String(a[0]) + a[1] < String(b[0]) + b[1] ? -1 : 1)));
  });

  it("Shopify Payments fees are facts (TransactionFee 2,9 % + 0,30 EUR of each payment), posted as payment_fees", async () => {
    const fees = await db()
      .select({ fee: schema.orderTransactionFees.amount, paid: schema.orderTransactions.amount, gw: schema.orderTransactions.gateway, orderId: schema.orderTransactions.orderId })
      .from(schema.orderTransactionFees)
      .innerJoin(schema.orderTransactions, eq(schema.orderTransactions.id, schema.orderTransactionFees.transactionId));
    expect(fees.length).toBeGreaterThan(10);
    for (const f of fees) {
      expect(f.gw).toBe(DEMO_GATEWAYS.shopify_payments);
      expect(f.fee).toBe(shopifyPaymentsFee(f.paid));
    }
    // Визнане замовлення Shopify Payments: комісії — факт (записи payment_fees = −Σ рядків).
    expect((await comp("#0982", "fees")).state).toBe("actual");
    const posted = await entries("#0982", "payment_fees");
    const factFee = fees.find((f) => f.orderId === id("#0982"))!.fee;
    expect(sum(posted)).toBe(fromMinor(-toMinor(factFee)));
  });

  it("manual costs (UAH, source demo): from 120 days ago; tire and lantern only from the month that will be closed", async () => {
    const rows = await db()
      .select({ sku: schema.productVariants.sku, cost: schema.stockItemCosts.unitCost, from: schema.stockItemCosts.effectiveFrom, cur: schema.stockItemCosts.currency })
      .from(schema.stockItemCosts)
      .innerJoin(schema.stockItems, eq(schema.stockItems.id, schema.stockItemCosts.stockItemId))
      .innerJoin(schema.productVariants, eq(schema.productVariants.id, schema.stockItems.variantId));
    const expected = DEMO_MANUAL_COSTS.flatMap((m) => m.skus.map((sku) => [sku, m.unitCost, m.from === "month2" ? cal.m2 : addDays(cal.today, -m.from.days), "UAH"]));
    expect(rows.map((r) => [r.sku, r.cost, r.from, r.cur.trim()]).sort()).toEqual(expected.sort());
  });
});

describe("demo finance: order properties by number (§19 п. 5–6)", () => {
  it("every demo order with finance properties has Shopify-shaped facts that reconcile (RC1–RC5 ok / n/a)", async () => {
    const rows = await db().select().from(schema.orderShopifyFinance);
    expect(rows.length).toBe(Object.keys(DEMO_ORDER_FINANCE).length);
    for (const r of rows) {
      const checks = (r.reconciliation as { checks: Record<string, { status: string }> }).checks;
      for (const [k, c] of Object.entries(checks)) expect([k, c.status], `order ${r.orderId}`).toEqual([k, expect.stringMatching(/^(ok|not_applicable)$/)]);
      expect(r.flags).toEqual([]);
    }
    expect((await db().select().from(schema.financeDiscrepancies).where(eq(schema.financeDiscrepancies.type, "reconciliation_mismatch"))).length).toBe(0);
  });

  it("discounts (PART10 10 %, MAX15 15 %): discounted prices written into the stored lines, totals and discount memo", async () => {
    const discounted = Object.entries(DEMO_ORDER_FINANCE).filter(([, f]) => f.discount);
    expect(discounted.map(([n, f]) => [n, f.discount!.code]).sort()).toEqual([
      ["#0980", "PART10"],
      ["#0987", "MAX15"],
      ["#0992", "MAX15"],
      ["#0994", "PART10"],
    ]);
    for (const [n, f] of discounted) {
      const lines = await db().select().from(schema.orderLineItems).where(eq(schema.orderLineItems.orderId, id(n))).orderBy(asc(schema.orderLineItems.position));
      for (const l of lines) expect(l.discountedUnitPrice).toBe(discountedUnitPrice(l.unitPrice, f.discount!.percent));
      const [o] = await db().select().from(schema.orders).where(eq(schema.orders.id, id(n)));
      const subtotal = lines.reduce((s, l) => s + toMinor(l.discountedUnitPrice!) * BigInt(l.quantity), 0n);
      expect([o!.subtotal, o!.total]).toEqual([fromMinor(subtotal), fromMinor(subtotal + toMinor(o!.shippingPaid))]);
      const [sf] = await db().select().from(schema.orderShopifyFinance).where(eq(schema.orderShopifyFinance.orderId, id(n)));
      expect(sf!.discountCodes).toEqual([f.discount!.code]);
      const full = lines.reduce((s, l) => s + toMinor(l.unitPrice) * BigInt(l.quantity), 0n);
      expect(sum(await entries(n, "discount_memo"))).toBe(fromMinor(full - subtotal));
    }
    // Порівняння з чистим розрахунком (DEMO_SALES_HISTORY): ціни без знижки в інших замовленнях не змінено.
    const [plain] = await db().select().from(schema.orderLineItems).where(eq(schema.orderLineItems.orderId, id("#0981"))).limit(1);
    expect(plain!.discountedUnitPrice).toBeNull();
  });

  it("referral code maxride (2 orders, journey ready) and the buyer currency GBP (2 orders, presentment in entries)", async () => {
    const refs = await db().select({ orderId: schema.orderShopifyFinance.orderId, ref: schema.orderShopifyFinance.referralCode, ready: schema.orderShopifyFinance.journeyReady }).from(schema.orderShopifyFinance).where(eq(schema.orderShopifyFinance.referralCode, "maxride"));
    expect(refs.map((r) => r.orderId).sort()).toEqual([id("#0986"), id("#0990")].sort());
    expect(refs.every((r) => r.ready)).toBe(true);
    for (const n of ["#0978", "#0982"]) {
      const sales = await db().select({ p: schema.orderSales.pCurrency }).from(schema.orderSales).where(eq(schema.orderSales.orderId, id(n)));
      expect(new Set(sales.map((s) => s.p.trim()))).toEqual(new Set(["GBP"]));
      const posted = await entries(n, "sales_product");
      expect(posted.length).toBeGreaterThan(0);
      expect(posted.every((e) => e.currency.trim() === "EUR" && e.presentmentCurrency?.trim() === "GBP")).toBe(true);
      // Сума покупця — за вигаданим курсом 0,8600 GBP за 1 EUR (половина від нуля), окремо від суми магазину.
      for (const e of posted) expect(e.presentmentAmount).toBe(fromMinor((toMinor(e.amount) * 8600n * 2n + 10_000n) / 20_000n));
    }
  });

  it("prices with tax (DE 19 %): revenue is net of the tax, the tax is a memo", async () => {
    const h = DEMO_SALES_HISTORY.find((x) => x.number === "#0985")!;
    const money = demoOrderMoney(h.items, h.shippingPaid, DEMO_ORDER_FINANCE["#0985"]);
    expect(toMinor(money.tax)).toBeGreaterThan(0n);
    expect(sum(await entries("#0985", "tax_collected_memo"))).toBe(money.tax);
    expect(sum(await entries("#0985", "sales_product"))).toBe(fromMinor(toMinor(money.subtotal) - toMinor(money.tax)));
    const [sf] = await db().select().from(schema.orderShopifyFinance).where(eq(schema.orderShopifyFinance.orderId, id("#0985")));
    expect(sf!.taxesIncluded).toBe(true);
  });

  it("test order: «Не враховується» (excluded), the stock exit is inventory_loss test_order", async () => {
    const f = await finance("#0989");
    expect(f.state).toBe("excluded");
    const [o] = await db().select({ test: schema.orders.shopifyTest }).from(schema.orders).where(eq(schema.orders.id, id("#0989")));
    expect(o!.test).toBe(true);
    const losses = await entries("#0989", "inventory_loss");
    expect(losses.length).toBeGreaterThan(0);
    expect(losses.every((e) => (e.details as { kind?: string }).kind === "test_order")).toBe(true);
    expect(await entries("#0989", "sales_product")).toEqual([]);
  });

  it("shipped outside the app without tracking: no waybill, shipping «Немає даних» with the owner-table forecast → «Попередньо», in an open month", async () => {
    const f = await finance("#0991");
    expect(await db().select().from(schema.shipments).where(eq(schema.shipments.orderId, id("#0991")))).toEqual([]);
    expect([f.state, f.recognitionBasis, f.profitState]).toEqual(["recognized", "placed_fallback", "preliminary"]);
    expect(f.reviewReasons).toContain("recognition_date_unknown");
    expect(f.recognizedOn! >= cal.m1).toBe(true);
    const s = await comp("#0991", "shipping_cost");
    expect([s.state, s.reason, s.hasForecast, s.basis]).toEqual(["missing", "no_waybill", true, "owner_table"]);
    const [snap] = await db().select().from(schema.shippingForecastSnapshots).where(eq(schema.shippingForecastSnapshots.orderId, id("#0991")));
    expect([snap!.waybillKey, snap!.basis, snap!.amount, snap!.currency?.trim()]).toEqual(["order", "owner_table", "400.00", "UAH"]);
  });

  it("full refund before shipment: not recognised (closed_unrecognized), refund = order total, Shopify status REFUNDED", async () => {
    const f = await finance("#0996");
    expect(f.state).toBe("closed_unrecognized");
    const [sf] = await db().select().from(schema.orderShopifyFinance).where(eq(schema.orderShopifyFinance.orderId, id("#0996")));
    expect(sf!.displayFinancialStatus).toBe("REFUNDED");
    const [o] = await db().select().from(schema.orders).where(eq(schema.orders.id, id("#0996")));
    const refunds = await db().select().from(schema.orderRefunds).where(eq(schema.orderRefunds.orderId, id("#0996")));
    expect(sum(refunds.map((r) => ({ amount: r.total })))).toBe(o!.total);
    expect(await entries("#0996", "sales_product")).toEqual([]);
  });

  it("partial return of 1 unit (restockable): refund, customer-return case with the warehouse receipt, cogs_return at the owner cost", async () => {
    const lines = await db().select().from(schema.orderRefundLines).innerJoin(schema.orderRefunds, eq(schema.orderRefunds.id, schema.orderRefundLines.refundId)).where(eq(schema.orderRefunds.orderId, id("#0988")));
    expect(lines.map((l) => [l.order_refund_lines.quantity, l.order_refund_lines.restockType, l.order_refund_lines.restocked])).toEqual([[1, "RETURN", true]]);
    const receipt = await db()
      .select()
      .from(schema.inventoryMovements)
      .where(and(eq(schema.inventoryMovements.orderId, id("#0988")), eq(schema.inventoryMovements.reason, "customer_return")));
    expect(receipt.map((m) => m.onHandDelta)).toEqual([1]);
    const cases = (await listReturnCases(env.ctx(OWNER), {})).rows.filter((c) => c.orderId === id("#0988"));
    expect(cases.map((c) => [c.kind, c.status])).toEqual([["customer_return", "received"]]);
    expect(sum(await entries("#0988", "cogs_return"))).toBe("300.00");
    expect((await entries("#0988", "refund_product")).length).toBe(1);
  });

  it("lost dispute 39,00 EUR, recovered 0, fee 15,00 EUR — entered by the owner (chargeback_loss, chargeback_fees)", async () => {
    const [d] = await db().select().from(schema.orderDisputes).where(eq(schema.orderDisputes.orderId, id("#0984")));
    expect([d!.outcome, d!.amount, d!.recoveredAmount, d!.fee, d!.currency?.trim(), d!.feeCurrency?.trim(), d!.updatedBy]).toEqual(["lost", "39.00", "0.00", "15.00", "EUR", "EUR", DEMO_FINANCE_OWNER.id]);
    expect(sum(await entries("#0984", "chargeback_loss"))).toBe("-39.00");
    expect(sum(await entries("#0984", "chargeback_fees"))).toBe("-15.00");
    expect((await finance("#0984")).reviewReasons).not.toContain("dispute_open");
  });
});

describe("demo finance: history shipments (§19 п. 7)", () => {
  it("test carrier, TEST00000009NN, handed over placed + 1 day, delivered + 5–9 days by country, destination in the snapshot", async () => {
    const rows = await db().select().from(schema.shipments).where(eq(schema.shipments.createdBy, "demo"));
    const history = DEMO_SALES_HISTORY.filter((h) => !DEMO_ORDER_FINANCE[h.number]?.shippedOutside);
    expect(rows.filter((r) => r.status === "created").length).toBe(history.length);
    for (const h of history) {
      const s = rows.find((r) => r.orderId === id(h.number) && r.status === "created")!;
      expect(s.waybillNumber).toBe(demoWaybillNumber(h.number));
      const [o] = await db().select({ placedAt: schema.orders.placedAt }).from(schema.orders).where(eq(schema.orders.id, id(h.number)));
      expect(s.handedOverAt!.getTime() - o!.placedAt.getTime()).toBe(86_400_000);
      expect((s.requestSnapshot as { destinationCountry: string }).destinationCountry).toBe(h.shipping.countryCode);
      if (s.deliveredAt) {
        const days = (s.deliveredAt.getTime() - s.handedOverAt!.getTime()) / 86_400_000;
        expect(days).toBeLessThanOrEqual(DEMO_DELIVERY_DAYS[h.shipping.countryCode!]!);
        expect(days).toBeGreaterThan(0);
      }
      // Оцінка тестового перевізника за платною вагою; прогноз заморожено при визнанні.
      const [e] = await db().select().from(schema.shipmentCostEstimates).where(eq(schema.shipmentCostEstimates.shipmentId, s.id));
      expect(e!.amount).toBe(testCarrierReportedCost(s.chargeableWeightGrams!)!.amount);
      if (DEMO_ORDER_FINANCE[h.number]?.test) continue; // тестове (виключене) — не визнається, прогноз не заморожується
      const [snap] = await db().select().from(schema.shippingForecastSnapshots).where(eq(schema.shippingForecastSnapshots.waybillKey, `shipment:${s.id}`));
      expect([snap!.basis, snap!.amount]).toEqual(["carrier_reported", e!.amount]);
    }
  });

  it("delivered history orders stay out of the packing queue and tracking; two delivery problems; DDP; one cancelled waybill", async () => {
    const { shipmentsDueForTracking } = await import("~/modules/tracking/tracking.server");
    const due = await shipmentsDueForTracking(db(), new Date(Date.now() + 86_400_000 * 2), 500, 0);
    const demoIds = new Set((await db().select({ id: schema.shipments.id }).from(schema.shipments).where(eq(schema.shipments.createdBy, "demo"))).map((r) => r.id));
    expect(due.filter((s) => demoIds.has(s.id))).toEqual([]);
    const packing = await db().select().from(schema.orderPacking).where(inArray(schema.orderPacking.orderId, DEMO_SALES_HISTORY.map((h) => id(h.number))));
    expect(packing).toEqual([]);
    const problems = await db().select({ shipmentId: schema.shipmentTrackingEvents.shipmentId }).from(schema.shipmentTrackingEvents).where(eq(schema.shipmentTrackingEvents.status, "failed_attempt"));
    expect(problems).toHaveLength(2);
    const ddp = await db().select().from(schema.shipments).where(eq(schema.shipments.orderId, id("#0985")));
    expect((ddp[0]!.requestSnapshot as { customs: { incoterm: string } }).customs.incoterm).toBe("DDP");
    expect((await comp("#0985", "duties_paid")).state).toBe("actual");
    const cancelled = await db().select().from(schema.shipments).where(and(eq(schema.shipments.orderId, id("#0982")), eq(schema.shipments.status, "cancelled")));
    expect(cancelled.map((c) => [c.generation, c.handedOverAt])).toEqual([[1, null]]);
  });

  it("TEST-RETURN code: a carrier-return hint on the Returns page, no case opened for it", async () => {
    const hints = await listCarrierReturnHints(env.ctx(OWNER), {});
    expect(hints.map((h) => [h.orderNumber, h.carrierCode])).toEqual([["#0993", "test"]]);
    expect(await db().select().from(schema.orderReturns).where(eq(schema.orderReturns.orderId, id("#0993")))).toEqual([]);
  });
});

describe("demo finance: costing (§19 п. 4, п. 8)", () => {
  it("the demo valuation is rebuilt (no open cost_state_out_of_sync)", async () => {
    const open = await db()
      .select()
      .from(schema.financeDiscrepancies)
      .where(and(eq(schema.financeDiscrepancies.type, "cost_state_out_of_sync"), eq(schema.financeDiscrepancies.status, "open")));
    expect(open).toEqual([]);
  });

  it("history orders without a stock exit get level-2 cost (stdcogs from the manual cost); lantern before the closed month → «Немає даних»", async () => {
    const f = await finance("#0982");
    const cogs = await comp("#0982", "cogs");
    expect(cogs.state).toBe("actual");
    const std = (await entries("#0982", "cogs")).filter((e) => e.sourceType === "owner_standard");
    expect(std.length).toBeGreaterThan(0);
    expect(f.recognizedOn).not.toBeNull();
    // Замовлення з ліхтарем, визнане до позаминулого місяця (якщо є для цієї дати заповнення).
    for (const h of DEMO_SALES_HISTORY.filter((x) => x.items.some((i) => i.variant === "light-std"))) {
      const fh = await finance(h.number);
      if (fh.state !== "recognized" || !fh.recognizedOn || fh.recognizedOn >= cal.m2) continue;
      const c = await comp(h.number, "cogs");
      expect([h.number, c.state, c.reason]).toEqual([h.number, "partial", "no_cost"]);
    }
  });

  it("variant without a manual cost on an open order → «≈ Прогноз» from the last batch (pool average); lantern has no stock value", async () => {
    const c = await comp("#1008", "cogs");
    expect([c.state, c.basis]).toEqual(["forecast", "pool_average"]);
    const [light] = await db()
      .select({ known: schema.inventoryCostState.knownQty, unknown: schema.inventoryCostState.unknownQty })
      .from(schema.inventoryCostState)
      .innerJoin(schema.stockItems, eq(schema.stockItems.id, schema.inventoryCostState.stockItemId))
      .innerJoin(schema.productVariants, eq(schema.productVariants.id, schema.stockItems.variantId))
      .where(eq(schema.productVariants.sku, "OT-LT-STD"));
    expect(light!.known).toBe(0);
    expect(light!.unknown).toBeGreaterThan(0);
  });

  it("EUR batch: converted at the receipt-date rate; price changed after 40 % sold → 60 % to stock, 40 % cogs_adjustment", async () => {
    const [batch] = await db().select().from(schema.productionBatches).where(eq(schema.productionBatches.notes, DEMO_EUR_BATCH.note));
    expect([batch!.costCurrency?.trim(), batch!.status]).toEqual(["EUR", "closed"]);
    const [line] = await db().select().from(schema.productionBatchLines).where(eq(schema.productionBatchLines.batchId, batch!.id));
    expect(line!.unitCost).toBe(DEMO_EUR_BATCH.revisedUnitCost);
    const changes = await db().select().from(schema.financeChangeLog).where(and(eq(schema.financeChangeLog.entityType, "batch_cost"), eq(schema.financeChangeLog.entityId, batch!.id)));
    const split = changes.map((c) => c.after as { deltaSales?: string; deltaStock?: string }).find((a) => a.deltaSales !== undefined)!;
    const sales = toMinor(split.deltaSales!);
    const stock = toMinor(split.deltaStock!);
    expect(sales > 0n && stock > 0n).toBe(true);
    // 2 з 5 одиниць продано (40 %): частка продажів = 40 % дельти (половина від нуля, до копійки), решта — до залишку.
    const total = sales + stock;
    expect(sales).toBe((total * 4n + 5n) / 10n);
    expect(stock).toBe(total - (total * 4n + 5n) / 10n);
    const adj = (await entries(null, "cogs_adjustment")).filter((e) => (e.details as { productionBatchId?: string }).productionBatchId === batch!.id);
    expect(sum(adj)).toBe(fromMinor(-sales));
    // Надходження в EUR оцінено в UAH за курсом дати надходження.
    const [receiptMv] = await db()
      .select({ id: schema.inventoryMovements.id, at: schema.inventoryMovements.createdAt })
      .from(schema.inventoryMovements)
      .where(and(eq(schema.inventoryMovements.productionBatchId, batch!.id), eq(schema.inventoryMovements.type, "receipt_production")));
    const [val] = await db().select().from(schema.inventoryValuations).where(eq(schema.inventoryValuations.movementId, receiptMv!.id));
    expect(val!.currency.trim()).toBe("UAH");
    expect(val!.occurredOn).toBe(businessDate(receiptMv!.at!));
  });

  it("a unit damaged in the warehouse and repaired: inventory_loss then inventory_gain of the same value", async () => {
    const gain = await activeEntries("inventory_gain");
    expect(gain).toHaveLength(1);
    const loss = (await activeEntries("inventory_loss")).filter((e) => (e.details as { kind?: string }).kind === "defect");
    expect(loss.map((e) => e.amount)).toEqual([fromMinor(-toMinor(gain[0]!.amount))]);
  });
});

describe("demo finance: expenses, partners, exchange (§19 п. 10–12)", () => {
  it("ads Meta 6 000 / Google 2 500 per month for 3 months, Shopify plan 39 USD/month, bank fee, services, single tax, packaging total", async () => {
    const rows = await db().select().from(schema.financeExpenses).where(eq(schema.financeExpenses.status, "active"));
    const by = (cat: string) => rows.filter((r) => r.category === cat);
    expect(by("advertising").map((r) => [r.channel, r.amount]).sort()).toEqual([
      ["google", "2500.00"],
      ["google", "2500.00"],
      ["google", "2500.00"],
      ["meta", "6000.00"],
      ["meta", "6000.00"],
      ["meta", "6000.00"],
    ]);
    expect(by("platform_fees").filter((r) => !r.gateway).map((r) => [r.amount, r.currency.trim()])).toEqual([
      ["39.00", "USD"],
      ["39.00", "USD"],
      ["39.00", "USD"],
    ]);
    expect(by("taxes_company").map((r) => [r.amount, r.expenseDate])).toEqual([["1760.00", monthEnd(cal.m2)]]);
    expect(by("services").map((r) => r.amount)).toEqual(["300.00", "300.00"]);
    expect(by("bank_fees").length).toBe(2);
    expect(by("packaging").map((r) => [r.periodFrom, r.periodTo, r.coversForecast])).toEqual([[cal.m2, monthEnd(cal.m2), false]]);
  });

  it("PayPal sums for past months replace forecasts (allocated); open PayPal orders keep the rule forecast; bank transfer zero_confirmed", async () => {
    const sums = await db().select().from(schema.financeExpenses).where(and(eq(schema.financeExpenses.gateway, DEMO_GATEWAYS.paypal), eq(schema.financeExpenses.status, "active")));
    expect(sums.map((s) => [s.category, s.coversForecast]).sort()).toEqual([
      ["payment_fees", true],
      ["platform_fees", true],
    ]);
    const allocated = await db().select().from(schema.financeExpenseAllocations).where(inArray(schema.financeExpenseAllocations.expenseId, sums.map((s) => s.id)));
    const allocatedOrders = new Set(allocated.map((a) => a.orderId));
    for (const s of sums) {
      const own = allocated.filter((a) => a.expenseId === s.id && a.expenseVersion === s.version);
      expect(sum(own)).toBe(s.amount);
    }
    for (const n of Object.keys(DEMO_ORDER_FINANCE).filter((k) => DEMO_ORDER_FINANCE[k]!.gateway === "paypal")) {
      const f = await finance(n);
      const fees = await comp(n, "fees");
      if (allocatedOrders.has(id(n))) expect([n, fees.state, fees.basis]).toEqual([n, "actual", "allocated"]);
      else if (f.state === "recognized" || f.state === "open") expect([n, fees.state, fees.basis]).toEqual([n, "forecast", "fee_rule"]);
    }
    expect(allocatedOrders.size).toBeGreaterThan(0);
    for (const n of ["#0981", "#0993", "#1008"]) expect((await comp(n, "fees")).state).toBe("zero_confirmed");
  });

  it("partner A (PART10, 10 %, hold 30): a payout last month, then a full refund of its paid order → negative balance", async () => {
    const [a] = await db().select().from(schema.partners).where(eq(schema.partners.displayName, "Демо-партнер А"));
    const detail = (await getPartnerDetail(env.ctx(OWNER), a!.id))!;
    expect(detail.payouts).toHaveLength(1);
    expect(detail.payouts[0]!.paidOn >= cal.m1 && detail.payouts[0]!.paidOn <= monthEnd(cal.m1)).toBe(true);
    const eur = detail.ledger.find((l) => l.currency === "EUR")!;
    expect(toMinor(eur.balance)).toBeLessThan(0n);
    expect(toMinor(eur.owes)).toBeGreaterThan(0n);
    const attributed = await db().select().from(schema.partnerAttributions).where(eq(schema.partnerAttributions.partnerId, a!.id));
    expect(attributed.map((x) => x.orderId).sort()).toEqual([id("#0980"), id("#0994")].sort());
    const [sf] = await db().select().from(schema.orderShopifyFinance).where(eq(schema.orderShopifyFinance.orderId, id("#0980")));
    expect(sf!.displayFinancialStatus).toBe("REFUNDED");
  });

  it("blogger B (maxride referral + MAX15, 8 %): 4 attributed orders and a fixed fee of 1 500,00 UAH", async () => {
    const [b] = await db().select().from(schema.partners).where(eq(schema.partners.displayName, "Блогер-демо Б"));
    const attributed = await db().select().from(schema.partnerAttributions).where(eq(schema.partnerAttributions.partnerId, b!.id));
    expect(attributed.map((x) => x.orderId).sort()).toEqual(["#0986", "#0987", "#0990", "#0992"].map(id).sort());
    expect(new Set(attributed.map((x) => x.rateBp))).toEqual(new Set([800]));
    const fees = await db().select().from(schema.financeExpenses).where(eq(schema.financeExpenses.partnerId, b!.id));
    expect(fees.map((f) => [f.category, f.amount, f.currency.trim()])).toEqual([["partner_fixed_fee", "1500.00", "UAH"]]);
  });

  it("currency exchange 20 days ago: 1 000,00 EUR sold, 1,5 % below the demo rate → fx_difference", async () => {
    const [c] = await listFxConversions(env.ctx(OWNER), {});
    expect([c!.occurredOn, c!.soldAmount, c!.soldCurrency, c!.boughtCurrency]).toEqual([addDays(cal.today, -20), "1000.00", "EUR", "UAH"]);
    const expected = toMinor(c!.expected!);
    expect(toMinor(c!.boughtAmount)).toBe(expected - (expected * 15n) / 1000n);
    expect(c!.difference).not.toBeNull();
    expect(toMinor(c!.difference!)).toBe(toMinor(c!.boughtAmount) - expected);
    expect(sum(await activeEntries("fx_difference"))).toBe(c!.difference);
  });
});

describe("demo finance: months (§19 п. 13–14)", () => {
  it("the month before last: every recognised order final, rates for every display currency, all ☐ confirmed → closed with «Чистий прибуток»", async () => {
    const o = await getMonthOverview(env.ctx(OWNER), cal.m2);
    const items = Object.fromEntries(o.checklist.items.map((i) => [i.item, i.status]));
    expect(items.orders_final).toBe("ok");
    expect(items.rates_for_display_currencies).toBe("ok");
    expect(o.checklist.allConfirmed).toBe(true);
    expect(items.taxes_company).toBe("confirmed");
    expect(items.packaging_total_accounted).toBe("confirmed");
    expect([o.status, o.netProfitEligible, o.closedBy, o.liveCurrencies]).toEqual(["closed", true, DEMO_FINANCE_OWNER.id, []]);
    expect(o.snapshots.filter((s) => s.isFinal).map((s) => s.reportingCurrency).sort()).toEqual([...o.displayCurrencies].sort());
    const recognized = await db()
      .select({ state: schema.orderFinance.profitState })
      .from(schema.orderFinance)
      .where(and(eq(schema.orderFinance.state, "recognized"), sql`${schema.orderFinance.recognizedOn} between ${cal.m2} and ${monthEnd(cal.m2)}`));
    expect(recognized.length).toBeGreaterThan(0);
    expect(recognized.every((r) => r.state === "final")).toBe(true);
  });

  it("last month: open, cannot be closed yet — lists what is missing (orders not final, pending confirmations)", async () => {
    const o = await getMonthOverview(env.ctx(OWNER), cal.m1);
    const items = Object.fromEntries(o.checklist.items.map((i) => [i.item, i.status]));
    expect(o.checklist.canClose).toBe(false);
    expect(items.orders_final).toBe("blocked");
    expect(o.checklist.pendingConfirmations).toBeGreaterThan(0);
  });
});

describe("demo finance: scenario orders keep their stage-5 roles", () => {
  it("scenario orders are not shipped by the finance seed; open orders stay open with forecasts", async () => {
    for (const s of DEMO_ORDERS) {
      const [o] = await db().select({ status: schema.orders.status }).from(schema.orders).where(eq(schema.orders.id, id(s.number)));
      const expected = s.history === "delivered" ? "delivered" : s.history === "cancelled" ? "cancelled" : s.history === "waybill" ? "waybill_created" : "paid";
      expect([s.number, o!.status]).toEqual([s.number, expected]);
    }
    const f = await finance("#1001");
    expect(f.state).toBe("open");
    expect((await comp("#1001", "revenue")).state).toBe("forecast");
  });
});
