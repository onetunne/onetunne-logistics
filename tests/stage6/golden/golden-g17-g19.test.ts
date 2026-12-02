/**
 * Етап 6, WP12b (крок S3): золоті G17 (прогноз §12.3) і G19 (окупність партнера §9.6) НАСКРІЗНО — на відміну від
 * tests/stage6/analytics/forecast-g17.test.ts і tests/stage6/partners/access-performance-db.test.ts (журнал, стани
 * замовлень і прогнози вставлено напряму), тут лише факти: замовлення з продажами й комісіями Shopify, оцінками складу,
 * накладними й рядками рахунку (GoldenOrder → СПРАВЖНІЙ syncOrderFinance WP4, партнер — WP7 через WP4), постійні витрати —
 * СПРАВЖНІЙ сервіс WP6, підтвердження «за місяць немає» — справжній чек-лист WP6; показники — loadFinanceForecast (WP8) і
 * getPartnerPerformance (WP7). Очікування — G17_EXPECTED / G19_EXPECTED (числа §20.1 = вихід незалежної моделі).
 * Магазин UAH. PGlite; TEST_DATABASE_URL — PostgreSQL 16.
 */
import { randomUUID } from "node:crypto";
import { and, eq, isNotNull } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { financeEntries } from "~/db/schema";
import { fromMinor } from "~/lib/decimal";
import { createExpense } from "~/modules/expenses/expenses.server";
import { loadFinanceForecast } from "~/modules/finance-analytics/forecast.server";
import { confirmMonthItems } from "~/modules/finance/periods/periods.server";
import { getPartnerPerformance } from "~/modules/partners/performance.server";
import * as G from "../reference/golden";
import type { RefOrderFacts } from "../reference/model";
import { GoldenOrder, openGoldenEnv, prodCtx, type GoldenEnv } from "./helpers";

let env: GoldenEnv | null = null;
afterEach(async () => {
  await env?.close();
  env = null;
});

const C = (v: string) => BigInt(v.replace(".", ""));
const s = (v: bigint | null) => (v === null ? null : fromMinor(v));
let n = 0;

/** Замовлення магазину UAH з фактами: одна позиція. */
function uahOrder(spec: {
  day: string;
  revenue: string;
  cogs: string;
  packaging: string;
  gateway: "shopify_payments" | "PayPal" | "manual_bank";
  fee?: string;
  shipping: { estimate: string; invoice?: string } | "none";
  feeRule?: RefOrderFacts["feeRule"];
  partner?: number;
}): RefOrderFacts {
  const id = `g17-${++n}`;
  const placed = `${spec.day}T07:00:00Z`;
  const handed = `${spec.day}T12:00:00Z`;
  return {
    id,
    currency: "UAH",
    country: "DE",
    placedAt: placed,
    handedOverAt: handed,
    lines: [{ id: `${id}-l`, productId: "p", quantity: 1 }],
    sales: [{ id: `${id}-s`, agreement: "order", lineType: "PRODUCT", lineId: `${id}-l`, productId: "p", quantity: 1, totalAmount: spec.revenue, taxAmount: "0.00", happenedAt: placed }],
    transactions: [{ id: `${id}-t`, kind: "SALE", status: "SUCCESS", amount: spec.revenue, processedAt: placed, gateway: spec.gateway, fees: spec.fee ? [{ id: `${id}-f`, amount: spec.fee, currency: "UAH" }] : [] }],
    valuations: [
      { id: `${id}-v`, kind: "consume", lineId: `${id}-l`, productId: "p", quantity: 1, value: spec.cogs, currency: "UAH", occurredAt: handed },
      { id: `${id}-pk`, kind: "material", quantity: 1, value: spec.packaging, currency: "UAH", occurredAt: handed },
    ],
    waybills: spec.shipping === "none" ? [] : [{ id: `${id}-wb`, source: "app", number: `2045${String(1e9 + n)}`, country: "DE", frozenForecast: { basis: "carrier_reported", amount: spec.shipping.estimate, currency: "UAH" } }],
    invoiceLines:
      spec.shipping !== "none" && spec.shipping.invoice
        ? [{ id: `${id}-il`, waybillId: `${id}-wb`, documentId: `inv-${id}`, chargeType: "delivery", amount: spec.shipping.invoice, currency: "UAH", serviceDate: spec.day, importedAt: `${spec.day}T18:00:00Z` }]
        : [],
    ...(spec.shipping === "none" ? { shippingOwnerMark: "no_shipping_cost" as const } : {}),
    ...(spec.feeRule ? { feeRule: spec.feeRule } : {}),
    ...(spec.partner ? { partner: { partnerId: "p-g", rateBp: spec.partner, holdDays: 30 } } : {}),
  } as RefOrderFacts;
}

async function runOrders(refs: Array<{ ref: RefOrderFacts; code?: string }>, at: string) {
  const out: GoldenOrder[] = [];
  for (const { ref, code } of refs) {
    const o = new GoldenOrder(env!, ref, code ? { partnerCode: code } : {});
    for (const prev of out) {
      for (const [k, v] of prev.variantIds) o.variantIds.set(k, v);
      for (const [k, v] of prev.stockItemIds) o.stockItemIds.set(k, v);
    }
    await o.create();
    await o.advance(`${ref.placedAt.slice(0, 10)}T20:00:00Z`);
    await o.advance(at);
    out.push(o);
  }
  return out;
}

describe("G17 — forecast §12.3 end to end (real WP4 orders, real WP6 expenses and checklist)", () => {
  const AS_OF = "2026-10-15";
  const AT = "2026-10-15T09:00:00Z";
  const FINAL_DAYS = ["2026-07-20", "2026-08-03", "2026-08-21", "2026-09-02", "2026-09-18", "2026-10-05"];
  const PRELIM: Array<[string, string]> = [
    ["2026-10-10", "4000.00"],
    ["2026-08-11", "8000.00"],
    ["2026-09-09", "9000.00"],
    ["2026-09-25", "9000.00"],
  ];

  async function scenario(settledPrelimShipping: number) {
    env = await openGoldenEnv([]);
    const refs: Array<{ ref: RefOrderFacts; code?: string }> = [];
    // Історія ≥ 90 днів: остаточне замовлення поза вікном.
    refs.push({ ref: uahOrder({ day: "2026-06-01", revenue: "500.00", cogs: "100.00", packaging: "10.00", gateway: "manual_bank", feeRule: { kind: "no_fees" }, shipping: "none" }) });
    // 6 остаточних: NR 10 000; собівартість 35 %, упаковка 1 %, комісії 3 %, партнер 2 %, доставка 10 % (рахунок).
    FINAL_DAYS.forEach((day, i) =>
      refs.push({ ref: uahOrder({ day, revenue: "10000.00", cogs: "3500.00", packaging: "100.00", gateway: "shopify_payments", fee: "300.00", shipping: { estimate: "950.00", invoice: "1000.00" }, ...(i === 0 ? { partner: 200 } : {}) }), code: "G17PART" }),
    );
    // 4 попередніх. Доставка остаточна (рахунок) у перших settledPrelimShipping — тоді попереднім замовлення робить інший
    // складник: комісії PayPal за правилом (P0, P1) або упаковка за довідником (матеріал без оцінки, P2); решта — прогноз
    // доставки перевізника. Повнота: (а) доставка 6/10 = 60 %; (б) доставка 9/10, комісії 8/10 (поріг 80 %), упаковка 9/10.
    PRELIM.forEach(([day, nr], i) => {
      const settled = i < settledPrelimShipping;
      const paypal = settled && i < 2;
      const ref = uahOrder({
        day,
        revenue: nr,
        cogs: "3000.00",
        packaging: settled && i === 2 ? "0.00" : "50.00",
        gateway: paypal ? "PayPal" : "shopify_payments",
        ...(paypal ? {} : { fee: "100.00" }),
        ...(paypal && i === 0 ? { feeRule: { kind: "percent" as const, percentBp: 349 } } : {}),
        shipping: settled ? { estimate: "800.00", invoice: "800.00" } : { estimate: "800.00" },
      });
      const valuations = settled && i === 2 ? ref.valuations.map((v) => (v.kind === "material" ? { ...v, unknownQty: 1 } : v)) : ref.valuations;
      refs.push({ ref: { ...ref, valuations } });
    });
    const os = await runOrders(refs, AT);
    expect(os.slice(1, 7).map((o) => o.ref.id).length).toBe(6);
    for (const o of os.slice(1, 7)) expect((await o.finance()).profitState, o.ref.id).toBe("final");
    for (const o of os.slice(7)) expect((await o.finance()).profitState, o.ref.id).toBe("preliminary");
    // Постійні витрати за 3 місяці — справжній сервіс витрат; підтвердження «за місяць немає» — чек-лист.
    const fixed: Array<[string, string[]]> = [
      ["advertising", ["8000", "8500", "9000"]],
      ["platform_fees", ["1700", "1700", "1700"]],
      ["services", ["300", "300", "300"]],
    ];
    for (const [category, amounts] of fixed) {
      for (const [i, amount] of amounts.entries()) {
        const date = `2026-0${7 + i}-15`;
        await createExpense(prodCtx(env!, `${date}T10:00:00Z`), { operationId: randomUUID(), category, amount, currency: "UAH", dateMode: "single", expenseDate: date, ...(category === "advertising" ? { channel: "meta" } : {}), description: "Вигадано (G17)" });
      }
    }
    for (const month of ["2026-07-01", "2026-08-01", "2026-09-01"]) {
      await confirmMonthItems(prodCtx(env!, AT), { month, values: { taxes_company: "none_this_month", salaries: "none_this_month", other_expenses: "none_this_month", rent_services: "entered" }, reason: "G17" });
    }
    return loadFinanceForecast(prodCtx(env!, AT), { currency: "UAH", asOf: AS_OF });
  }

  it("(a) shipping completeness 60 % → revenue 30 000,00; COGS 10 500,00 / packaging 300,00 / fees 900,00 / partners 600,00; shipping «no forecast» → profit impossible", async () => {
    const f = await scenario(0);
    const x = G.G17_EXPECTED.a;
    expect(f.inputs).toMatchObject({ historyDays: 90, recognizedOrders: 10, windowNR: C("90000.00"), monthNRToYesterday: C("14000.00") });
    expect(f.inputs.variable.shipping).toMatchObject({ settledOrders: 6, recognizedOrders: 10 });
    expect(f.result.status).toBe("ok");
    const v = f.result.nextMonth.variable;
    expect([s(f.result.nextMonth.revenue), s(v.cogs), s(v.packaging), s(v.fees), s(v.partners), v.shipping]).toEqual([x.revenue, x.cogs, x.packaging, x.fees, x.partners, x.shipping]);
    expect([f.result.nextMonth.profit, f.result.nextMonth.missing]).toEqual([x.profit, x.missing]);
    expect(s(f.result.currentMonthRevenue)).toBe(x.currentMonthRevenue);
  });

  it("(b) shipping completeness 90 % and ratio 10 % → shipping 3 000,00, fixed 10 500,00, costs 25 800,00, profit 4 200,00", async () => {
    const f = await scenario(3);
    const x = G.G17_EXPECTED.b;
    const nm = f.result.nextMonth;
    expect(s(nm.variable.shipping)).toBe(x.shipping);
    expect(fromMinor(Object.values(nm.fixed).reduce<bigint>((a, v) => a + (v ?? 0n), 0n))).toBe(x.fixed);
    expect(nm.fixed).toMatchObject({ advertising: C("8500.00"), platform: C("1700.00"), services: C("300.00"), taxes: 0n, salaries: 0n, other: 0n });
    expect([s(nm.totalCosts), s(nm.profit)]).toEqual([x.totalCosts, x.profit]);
  });
});

describe("G19 — partner payback end to end (real WP4 → WP7, real WP6 fixed fee)", () => {
  it("profit of attributed final orders before the commission 4 200,00, commission 800,00, fixed fee 200,00 → after 3 400,00, payback 3,40", async () => {
    env = await openGoldenEnv([]);
    const x = G.G19_EXPECTED;
    // Остаточне замовлення з кодом партнера (10 %): 8 000 − 3 000 − 50 − 600 − 150 = 4 200 до винагороди; винагорода 800.
    const [o] = await runOrders(
      [{ ref: uahOrder({ day: "2026-11-05", revenue: "8000.00", cogs: "3000.00", packaging: "50.00", gateway: "shopify_payments", fee: "150.00", shipping: { estimate: "600.00", invoice: "600.00" }, partner: 1000 }), code: "G19PART" }],
      "2026-11-20T10:00:00Z",
    );
    expect((await o!.finance()).profitState).toBe("final");
    const [pe] = await env.db.select({ id: financeEntries.partnerId }).from(financeEntries).where(and(eq(financeEntries.orderId, o!.orderId), isNotNull(financeEntries.partnerId)));
    const partnerId = pe!.id!;
    await createExpense(prodCtx(env, "2026-11-20T10:00:00Z"), { operationId: randomUUID(), category: "partner_fixed_fee", amount: G.G19_INPUT.fixedFees, currency: "UAH", dateMode: "single", expenseDate: "2026-11-15", partnerId, description: "Фіксована оплата (вигадано)" });
    const v = (await getPartnerPerformance(prodCtx(env, "2026-11-30T10:00:00Z"), { partnerId, range: { from: "2026-11-01", to: "2026-11-30" }, currency: "UAH" }))!;
    expect(v.summary.fact).toMatchObject({ profitBefore: G.G19_INPUT.profitBeforeCommission, commission: G.G19_INPUT.commission, profitAfter: x.profitAfter, payback: x.payback });
    expect(v.summary).toMatchObject({ orders: 1, final: 1, fixedFees: G.G19_INPUT.fixedFees });
  });
});
