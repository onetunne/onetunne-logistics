/**
 * Етап 6, S1 (CI2-fix2 §B п. 8): «Ефективність партнера» → «≈ Прогноз» рахує РІВНО те, що картка замовлення WP4.
 * До виправлення forecastTotal підсумовував УСІ рядки order_finance_forecasts атрибутованих замовлень — разом із
 * вагами розподілу: доставку, покриту часткою суми перевізника (складник — «Факт» allocated, рядок прогнозу лишається
 * вагою §10.3), і довідковий рядок комісій, покритих сумою шлюзу, — тож та сама витрата входила в прогноз партнера двічі
 * (частка-запис + рядок-вага); прогноз комісій конвертувався за датою визнання, а картка — за датою курсу виручки.
 * Справжні потоки: факти — як їх пишуть WP3 / WP2 / WP5 (GoldenOrder), стан — справжній WP4, атрибуція й винагорода —
 * WP7 за кодом знижки, суми періоду — сервіси WP6, правила комісій — сервіс власника. Курси EUR різні щодня (дата курсу
 * має значення). Усе вигадане, без персональних даних.
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { financeExpenseAllocations, orderFinanceForecasts, partnerAttributions } from "~/db/schema";
import type { OrderComponent } from "~/domain/finance";
import { fromMinor, toMinor } from "~/lib/decimal";
import { createExpense, type ExpenseInput } from "~/modules/expenses/expenses.server";
import { saveFeeRule } from "~/modules/expenses/fee-rules.server";
import { isForecastCounted } from "~/modules/order-finance/components";
import { loadOrderFinanceCard } from "~/modules/order-finance/card.server";
import { createPartner } from "~/modules/partners/partners.server";
import { getPartnerPerformance } from "~/modules/partners/performance.server";
import { partnerPayback, type RefOrderFacts, type RefRate } from "../reference/model";
import { GoldenOrder, openGoldenEnv, prodCtx, type GoldenEnv } from "../order-finance/golden-helpers";

const NOW = "2026-12-03T10:00:00Z";
const CODE = "PERFS1";

/** Щоденні курси EUR 20.08–05.12, різні для сусідніх днів (дата курсу прогнозу має значення). */
const RATES: RefRate[] = (() => {
  const out: RefRate[] = [];
  for (let t = Date.UTC(2026, 7, 20), i = 0; t <= Date.UTC(2026, 11, 5); t += 86_400_000, i++) {
    out.push({ currency: "EUR", date: new Date(t).toISOString().slice(0, 10), rate: (45 + (i % 7) * 0.37).toFixed(4), source: "nbu" });
  }
  return out;
})();

/**
 * Замовлення 100,00 EUR, оцінене (собівартість і упаковка — «Факт»), код знижки партнера; `fee` — рядок комісії Shopify
 * (інакше комісія — прогноз правила шлюзу); `ship` — накладна з прогнозом перевізника; оплата `placed`, передача —
 * `handed` (визнання).
 */
function facts(id: string, o: { placed: string; handed: string; gateway: string; fee?: string; ship: string; invoice?: { amount: string; importedAt: string } }): RefOrderFacts {
  const placedAt = `${o.placed}T07:00:00Z`;
  const handedOverAt = `${o.handed}T12:00:00Z`;
  return {
    id,
    currency: "EUR",
    country: "DE",
    placedAt,
    handedOverAt,
    lines: [{ id: `li-${id}`, productId: "prod-perf", quantity: 1 }],
    sales: [{ id: `s-${id}`, agreement: "order", lineType: "PRODUCT", lineId: `li-${id}`, productId: "prod-perf", quantity: 1, totalAmount: "100.00", taxAmount: "0.00", happenedAt: placedAt }],
    transactions: [{ id: `t-${id}`, kind: "SALE", status: "SUCCESS", amount: "100.00", processedAt: placedAt, gateway: o.gateway, fees: o.fee ? [{ id: `f-${id}`, amount: o.fee, currency: "EUR" }] : [] }],
    valuations: [
      { id: `v-${id}`, kind: "consume", lineId: `li-${id}`, productId: "prod-perf", quantity: 1, value: "400.00", currency: "UAH", occurredAt: handedOverAt },
      { id: `v-${id}-p`, kind: "material", quantity: 1, value: "10.00", currency: "UAH", occurredAt: placedAt, knownAt: placedAt },
    ],
    waybills: [{ id: `w-${id}`, source: "app", number: `W${id}`, country: "DE", frozenForecast: { basis: "carrier_reported", amount: o.ship, currency: "EUR" } }],
    invoiceLines: o.invoice
      ? [{ id: `il-${id}`, waybillId: `w-${id}`, documentId: `INV-${id}`, chargeType: "delivery", amount: o.invoice.amount, currency: "EUR", serviceDate: o.handed, importedAt: o.invoice.importedAt }]
      : [],
    shippingOwnerMark: null,
  };
}

describe("partner «≈ Прогноз» = Σ of the orders' WP4 card forecasts (no allocation weights, card fx dates)", () => {
  let env: GoldenEnv;
  let partnerId = "";
  const o: Record<"A" | "B" | "C" | "D", GoldenOrder> = {} as never;
  const ctx = () => prodCtx(env, NOW);
  const sum = (over: Partial<ExpenseInput>): ExpenseInput => ({ operationId: randomUUID(), category: "shipping_cost", amount: "20,00", currency: "EUR", dateMode: "single", expenseDate: "2026-10-31", ...over });
  const rowsOf = async (g: GoldenOrder, component: OrderComponent) =>
    (await env.db.select().from(orderFinanceForecasts).where(and(eq(orderFinanceForecasts.orderId, g.orderId), eq(orderFinanceForecasts.component, component)))).map((r) => `${r.amount} ${r.currency.trim()}`);
  const cardValue = async (g: GoldenOrder) => (await loadOrderFinanceCard(ctx(), g.orderId, { currency: "UAH" }))!.profit;
  const perf = async (from: string, to: string) => (await getPartnerPerformance(ctx(), { partnerId, range: { from, to }, currency: "UAH" }))!.summary;

  beforeAll(async () => {
    env = await openGoldenEnv(RATES);
    partnerId = (await createPartner(prodCtx(env, "2026-09-01T10:00:00Z"), { displayName: "Прогноз партнера S1", kind: "blogger", rateBp: 1000, holdDays: 30, codes: [{ source: "discount_code", code: CODE }] })).id;
    for (const [gateway, percent] of [
      ["paypal", "3"],
      ["stripe", "2"],
    ] as const) {
      await saveFeeRule(prodCtx(env, "2026-01-15T10:00:00Z"), { gateway, kind: "payment", percent, noFees: false, appliesFrom: "2026-01-01" });
    }
    const make = async (ref: RefOrderFacts, asOf: string) => {
      const g = await new GoldenOrder(env, ref, { partnerCode: CODE }).create();
      await g.advance(asOf);
      return g;
    };
    // A: комісія — прогноз правила PayPal (оплата 05.10 ≠ визнання 08.10); доставку покриє частка суми перевізника жовтня.
    o.A = await make(facts("perf-a", { placed: "2026-10-05", handed: "2026-10-08", gateway: "paypal", ship: "10.00" }), "2026-10-08T13:00:00Z");
    // D: те саме покриття доставки, а потім рядок рахунку перевізника → частка застаріла (неповне, ніде не рахується).
    o.D = await make(facts("perf-d", { placed: "2026-10-06", handed: "2026-10-07", gateway: "shopify_payments", fee: "2.00", ship: "10.00", invoice: { amount: "8.00", importedAt: "2026-11-20T09:00:00Z" } }), "2026-10-07T13:00:00Z");
    // B: комісії Stripe покриє сума періоду листопада; доставка — прогноз перевізника, що рахується.
    o.B = await make(facts("perf-b", { placed: "2026-11-05", handed: "2026-11-09", gateway: "stripe", ship: "12.00" }), "2026-11-09T13:00:00Z");
    // C: простий прогноз доставки (вересень — сум періоду немає), комісія — рядок Shopify.
    o.C = await make(facts("perf-c", { placed: "2026-09-10", handed: "2026-09-12", gateway: "shopify_payments", fee: "2.00", ship: "8.00" }), "2026-09-12T13:00:00Z");

    const ship = await createExpense(ctx(), sum({ carrierCode: "test" }));
    const shares = (await env.db.select().from(financeExpenseAllocations).where(eq(financeExpenseAllocations.expenseId, ship.id))).map((s) => [s.orderId, s.amount]).sort();
    expect(shares).toEqual([[o.A.orderId, "10.00"], [o.D.orderId, "10.00"]].sort());
    await createExpense(ctx(), sum({ category: "payment_fees", gateway: "stripe", amount: "2,40", expenseDate: "2026-11-30" }));
    await o.D.advance("2026-11-20T10:00:00Z");
  });
  afterAll(async () => {
    await env?.close();
  });

  it("fixture: WP7 attributed all four; A and B keep NON-counted weight rows beside a settled share; D is stale (incomplete)", async () => {
    const attributed = await env.db.select({ orderId: partnerAttributions.orderId }).from(partnerAttributions).where(and(eq(partnerAttributions.partnerId, partnerId), eq(partnerAttributions.status, "attributed")));
    expect(attributed.map((a) => a.orderId).sort()).toEqual([o.A, o.B, o.C, o.D].map((g) => g.orderId).sort());
    const a = await o.A.finance();
    expect(a.profitState).toBe("preliminary");
    expect(a.componentsParsed.shipping_cost).toMatchObject({ state: "actual", basis: "allocated" });
    expect(await rowsOf(o.A, "shipping_cost")).toEqual(["-10.00 EUR"]);
    expect(isForecastCounted("shipping_cost", a.componentsParsed.shipping_cost)).toBe(false);
    expect(a.componentsParsed.fees).toMatchObject({ state: "forecast", basis: "fee_rule", hasForecast: true });
    expect(await rowsOf(o.A, "fees")).toEqual(["-3.00 EUR"]);
    const b = await o.B.finance();
    expect(b.profitState).toBe("preliminary");
    expect(b.componentsParsed.fees).toMatchObject({ state: "actual", basis: "allocated" });
    expect(await rowsOf(o.B, "fees")).toEqual(["-2.00 EUR"]);
    expect(isForecastCounted("fees", b.componentsParsed.fees)).toBe(false);
    expect(b.componentsParsed.shipping_cost).toMatchObject({ state: "forecast", hasForecast: true });
    const c = await o.C.finance();
    expect(c.profitState).toBe("preliminary");
    expect(c.componentsParsed.shipping_cost).toMatchObject({ state: "forecast", hasForecast: true });
    const d = await o.D.finance();
    expect(d.componentsParsed.shipping_cost).toMatchObject({ state: "missing", reason: "awaiting_reallocation", hasForecast: false });
    expect(d.profitState).toBe("incomplete");
    for (const g of [o.A, o.B, o.C, o.D]) expect((await g.finance()).componentsParsed.partner?.state, g.ref.id).toBe("actual");
  });

  it("per order (one order per month): the partner «≈ Прогноз» profit equals the WP4 card «≈ Прогноз» exactly", async () => {
    const cards = { A: await cardValue(o.A), B: await cardValue(o.B), C: await cardValue(o.C), D: await cardValue(o.D) };
    for (const k of ["A", "B", "C"] as const) expect(cards[k], k).toMatchObject({ kind: "forecast", value: expect.stringMatching(/^-?\d+\.\d{2}$/) });
    expect(cards.D).toMatchObject({ kind: "hidden", value: null });
    // Вересень — лише C; жовтень — A (+ D неповне); листопад — B.
    const sep = await perf("2026-09-01", "2026-09-30");
    expect(sep).toMatchObject({ orders: 1, preliminary: 1, incomplete: 0 });
    expect(sep.forecast.profitAfter).toBe(cards.C.value);
    const oct = await perf("2026-10-01", "2026-10-31");
    expect(oct).toMatchObject({ orders: 2, preliminary: 1, incomplete: 1, final: 0 });
    expect(oct.forecast.profitAfter).toBe(cards.A.value);
    const nov = await perf("2026-11-01", "2026-11-30");
    expect(nov).toMatchObject({ orders: 1, preliminary: 1 });
    expect(nov.forecast.profitAfter).toBe(cards.B.value);
  });

  it("the whole period: Σ of the card forecasts; commission = Σ card partner rows; payback matches the reference model", async () => {
    const values = await Promise.all([o.A, o.B, o.C].map(async (g) => (await loadOrderFinanceCard(ctx(), g.orderId, { currency: "UAH" }))!));
    const s = await perf("2026-09-01", "2026-11-30");
    expect(s).toMatchObject({ orders: 4, final: 0, preliminary: 3, incomplete: 1 });
    expect(s.forecast.profitAfter).toBe(fromMinor(values.reduce((acc, v) => acc + toMinor(v.profit.value!), 0n)));
    // Винагорода — «Факт» (складник partner actual): прогнозу винагороди немає, «до винагороди» = після + винагорода.
    const commission = values.reduce((acc, v) => acc - toMinor(v.rows.partner.net.converted!), 0n);
    expect(s.forecast.commission).toBe(fromMinor(commission));
    expect(s.forecast.profitBefore).toBe(fromMinor(toMinor(s.forecast.profitAfter!) + commission));
    // Еталонна модель (WP12a, G19): окупність = прибуток після винагороди / (винагорода + фіксовані оплати).
    const ref = partnerPayback({ profitBeforeCommission: s.forecast.profitBefore!, commission: s.forecast.commission, fixedFees: "0.00" });
    expect(ref.profitAfter).toBe(s.forecast.profitAfter);
    expect(s.forecast.payback).toBe(ref.payback);
    // «Факт» — лише остаточні замовлення: їх немає.
    expect(s.fact).toMatchObject({ profitAfter: null, payback: null });
  });
});
