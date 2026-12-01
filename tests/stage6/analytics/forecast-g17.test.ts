/**
 * Етап 6, WP8: G17 (docs/stage6-design.md §20.1, §12.3) — прогноз доходів і витрат, ОБИДВІ гілки:
 *  (а) повнота доставки 60 % < 80 % → категорія без прогнозу, «Прогноз прибутку неможливий» (profit = null, totalCosts = null);
 *  (б) повнота ≥ 80 % → доставка 3 000,00, постійні 10 500,00, витрати 25 800,00, прибуток 4 200,00.
 * Чиста функція forecastNextMonth (= модель на входах G17) і СЕРВІС loadFinanceForecast над журналом у базі, що дає ті
 * самі входи (10 визнаних замовлень у вікні, NR 90 000,00, остаточні 60 000,00; постійні за 3 місяці; «немає» —
 * підтвердження чек-листа). Додатково: < 10 замовлень → «Недостатньо даних»; непідтверджена категорія без записів →
 * «немає прогнозу»; внесена на цільовий місяць витрата замінює середню. Усі дані вигадані. PGlite; TEST_DATABASE_URL — PG.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { financeEntries, financeExpenses, financePeriods } from "~/db/schema";
import { fromMinor } from "~/lib/decimal";
import { loadFinanceForecast } from "~/modules/finance-analytics/forecast.server";
import { forecastNextMonth } from "~/modules/finance-analytics/metrics";
import type { ServiceContext } from "~/server/types";
import { OWNER, STAFF, openTestDatabase } from "../../helpers";
import { G17_EXPECTED, G17_INPUT_A, G17_INPUT_B } from "../reference/golden/misc";
import { forecast as refForecast, type RefEntry, type RefJournal, type RefOrderMeta } from "../reference/model";
import { insertJournal } from "./journal-fixture";

const s = (v: bigint | null) => (v === null ? null : fromMinor(v));

describe("G17 — pure forecastNextMonth on the golden inputs (both branches) = model", () => {
  it("(a) shipping completeness 60 % → no shipping forecast, profit impossible", () => {
    const a = forecastNextMonth(G17_INPUT_A);
    const x = G17_EXPECTED.a;
    expect(a.status).toBe("ok");
    expect(s(a.currentMonthRevenue)).toBe(x.currentMonthRevenue);
    expect(s(a.nextMonth.revenue)).toBe(x.revenue);
    expect({ cogs: s(a.nextMonth.variable.cogs), packaging: s(a.nextMonth.variable.packaging), fees: s(a.nextMonth.variable.fees), partners: s(a.nextMonth.variable.partners), shipping: s(a.nextMonth.variable.shipping) }).toEqual({
      cogs: x.cogs,
      packaging: x.packaging,
      fees: x.fees,
      partners: x.partners,
      shipping: x.shipping,
    });
    expect([a.nextMonth.profit, a.nextMonth.totalCosts, a.nextMonth.missing]).toEqual([null, null, ["shipping"]]);
  });
  it("(b) shipping completeness 85 % → shipping 3 000,00, fixed 10 500,00, costs 25 800,00, profit 4 200,00", () => {
    const b = forecastNextMonth(G17_INPUT_B);
    const x = G17_EXPECTED.b;
    expect(s(b.nextMonth.variable.shipping)).toBe(x.shipping);
    expect(fromMinor(Object.values(b.nextMonth.fixed).reduce<bigint>((acc, v) => acc + v!, 0n))).toBe(x.fixed);
    expect([s(b.nextMonth.profit), s(b.nextMonth.totalCosts)]).toEqual([x.profit, x.totalCosts]);
    expect(b.nextMonth.missing).toEqual([]);
  });
  it("the pure function equals the model on both inputs and on the threshold variants", () => {
    const variants = [
      G17_INPUT_A,
      G17_INPUT_B,
      { ...G17_INPUT_B, recognizedOrders: 9 },
      { ...G17_INPUT_B, historyDays: 27 },
      { ...G17_INPUT_B, fixed: { ...G17_INPUT_B.fixed, taxes: { months: [0n, 0n, 0n] } } },
      { ...G17_INPUT_B, fixed: { ...G17_INPUT_B.fixed, advertising: { months: [C(8000), C(8500), C(9000)], enteredForTarget: C(12000) } } },
      // Рівно 80 % — відношення є; 79 % — немає.
      { ...G17_INPUT_B, variable: { ...G17_INPUT_B.variable, shipping: { ...G17_INPUT_B.variable.shipping, settledOrders: 80 } } },
      { ...G17_INPUT_B, variable: { ...G17_INPUT_B.variable, shipping: { ...G17_INPUT_B.variable.shipping, settledOrders: 79 } } },
    ];
    for (const i of variants) {
      const mine = forecastNextMonth(i);
      const ref = refForecast(i);
      expect(mine.status).toBe(ref.status);
      expect([s(mine.currentMonthRevenue), s(mine.nextMonth.revenue), s(mine.nextMonth.totalCosts), s(mine.nextMonth.profit)]).toEqual([
        ref.currentMonthRevenue,
        ref.nextMonth.revenue,
        ref.nextMonth.totalCosts,
        ref.nextMonth.profit,
      ]);
      expect([...mine.nextMonth.missing].sort()).toEqual([...ref.nextMonth.missing].sort());
    }
  });
});

function C(n: number): bigint {
  return BigInt(n) * 100n;
}

// ---------------------------------------------------------------------------------------------------------------
// Сервіс над базою
// ---------------------------------------------------------------------------------------------------------------

let k = 0;
const e = (orderId: string | null, category: RefEntry["category"], amount: string, day: string): RefEntry => ({
  key: `g17-${++k}`,
  orderId,
  category,
  amount,
  currency: "UAH",
  recognizedOn: day,
  fxOn: day,
  originalOn: day,
  isLate: false,
  isLateCompletion: false,
  reversesKey: null,
});

/** Журнал, що дає входи G17 на 15.10.2026 (вікно 17.07–14.10, постійні — липень–вересень). */
function g17Journal(shippingSettledPrelim: number, opts: { recognizedInWindow?: number } = {}): RefJournal {
  const entries: RefEntry[] = [];
  const orders: RefOrderMeta[] = [];
  const settled = { state: "actual" as const };
  // Історія ≥ 90 днів: замовлення поза вікном.
  orders.push({ orderId: "old", state: "final", recognizedOn: "2026-06-01", components: { revenue: settled, cogs: settled, shipping_cost: settled, packaging: settled, fees: settled } });
  entries.push(e("old", "sales_product", "500.00", "2026-06-01"));
  const finalDays = ["2026-07-20", "2026-08-03", "2026-08-21", "2026-09-02", "2026-09-18", "2026-10-05"];
  finalDays.forEach((d, i) => {
    const id = `F${i}`;
    orders.push({ orderId: id, state: "final", recognizedOn: d, components: { revenue: settled, cogs: settled, shipping_cost: settled, packaging: settled, fees: settled, partner: settled } });
    entries.push(e(id, "sales_product", "10000.00", d), e(id, "cogs", "-3500.00", d), e(id, "shipping_cost", "-1000.00", d), e(id, "packaging", "-100.00", d), e(id, "payment_fees", "-300.00", d), e(id, "partner_commission", "-200.00", d));
  });
  const prelim: Array<[string, string]> = [
    ["2026-10-10", "4000.00"],
    ["2026-08-11", "8000.00"],
    ["2026-09-09", "9000.00"],
    ["2026-09-25", "9000.00"],
  ];
  prelim.forEach(([d, nr], i) => {
    const id = `P${i}`;
    const shipSettled = i < shippingSettledPrelim;
    orders.push({
      orderId: id,
      state: "preliminary",
      recognizedOn: d,
      components: { revenue: settled, cogs: settled, shipping_cost: shipSettled ? settled : { state: "forecast" }, packaging: settled, fees: settled, duties_paid: { state: "forecast" } },
    });
    entries.push(e(id, "sales_product", nr, d));
  });
  const fixed: Array<[RefEntry["category"], string[]]> = [
    ["advertising", ["-8000.00", "-8500.00", "-9000.00"]],
    ["platform_fees", ["-1700.00", "-1700.00", "-1700.00"]],
    ["services", ["-300.00", "-300.00", "-300.00"]],
  ];
  for (const [cat, amounts] of fixed) amounts.forEach((a, i) => entries.push(e(null, cat, a, `2026-0${7 + i}-15`)));
  const j: RefJournal = { entries, orders, forecasts: [] };
  if (opts.recognizedInWindow !== undefined) {
    const keep = new Set(orders.filter((m) => m.orderId === "old").map((m) => m.orderId));
    for (const m of orders.filter((x) => x.orderId !== "old").slice(0, opts.recognizedInWindow)) keep.add(m.orderId);
    return { entries: entries.filter((x) => !x.orderId || keep.has(x.orderId)), orders: orders.filter((m) => keep.has(m.orderId)), forecasts: [] };
  }
  return j;
}

let hd: DatabaseHandle;
const ctx = (actor = OWNER): ServiceContext => ({ mode: "production", db: hd.db, actor, carriers: undefined as never, shopify: undefined as never, now: () => new Date("2026-10-15T09:00:00Z") });

async function reset(j: RefJournal, opts: { confirmNone?: boolean } = {}) {
  for (const t of ["finance_entries", "order_finance_forecasts", "order_finance", "order_line_items", "orders", "finance_periods", "finance_expenses"]) await hd.db.execute(sql.raw(`delete from ${t}`));
  await insertJournal(hd.db, j);
  if (opts.confirmNone !== false) {
    for (const month of ["2026-07-01", "2026-08-01", "2026-09-01"]) {
      await hd.db.insert(financePeriods).values({
        month,
        checklist: { confirm: { taxes_company: "none_this_month", salaries: "none_this_month", rent_services: "none_this_month", other_expenses: "none_this_month" } },
      });
    }
  }
}

beforeAll(async () => {
  hd = await openTestDatabase();
});
afterAll(async () => hd.close());

describe("G17 — loadFinanceForecast over the journal (service, both branches)", () => {
  it("(a) 6 of 10 window orders with settled shipping (60 %) → shipping missing, «profit forecast impossible»", async () => {
    await reset(g17Journal(0));
    const f = await loadFinanceForecast(ctx(), { currency: "UAH", asOf: "2026-10-15" });
    expect(f.inputs).toMatchObject({ historyDays: 90, recognizedOrders: 10, windowNR: C(90000), monthNRToYesterday: C(14000) });
    expect(f.inputs.variable.shipping).toEqual({ cost: C(6000), finalNR: C(60000), settledOrders: 6, recognizedOrders: 10 });
    const x = G17_EXPECTED.a;
    expect(f.result.status).toBe("ok");
    expect([s(f.result.currentMonthRevenue), s(f.result.nextMonth.revenue)]).toEqual([x.currentMonthRevenue, x.revenue]);
    expect(s(f.result.nextMonth.variable.cogs)).toBe(x.cogs);
    expect(s(f.result.nextMonth.variable.packaging)).toBe(x.packaging);
    expect(s(f.result.nextMonth.variable.fees)).toBe(x.fees);
    expect(s(f.result.nextMonth.variable.partners)).toBe(x.partners);
    expect(f.result.nextMonth.variable.shipping).toBeNull();
    expect([f.result.nextMonth.profit, f.result.nextMonth.totalCosts, f.result.nextMonth.missing]).toEqual([null, null, ["shipping"]]);
    expect(f.result.nextMonth.month).toBe("2026-11-01");
  });

  it("(b) 9 of 10 (90 % ≥ 80 %) → shipping 3 000,00, fixed 10 500,00, costs 25 800,00, profit 4 200,00", async () => {
    await reset(g17Journal(3));
    const f = await loadFinanceForecast(ctx(), { currency: "UAH", asOf: "2026-10-15" });
    const x = G17_EXPECTED.b;
    expect(s(f.result.nextMonth.variable.shipping)).toBe(x.shipping);
    expect(fromMinor(Object.values(f.result.nextMonth.fixed).reduce<bigint>((acc, v) => acc + v!, 0n))).toBe(x.fixed);
    expect([s(f.result.nextMonth.profit), s(f.result.nextMonth.totalCosts)]).toEqual([x.profit, x.totalCosts]);
    expect(f.result.nextMonth.fixed).toMatchObject({ advertising: C(8500), platform: C(1700), services: C(300), taxes: 0n, salaries: 0n, other: 0n });
  });

  it("without the owner's «none this month» a fixed category with no entries has no forecast → no profit", async () => {
    await reset(g17Journal(3), { confirmNone: false });
    const f = await loadFinanceForecast(ctx(), { currency: "UAH", asOf: "2026-10-15" });
    expect(f.result.nextMonth.profit).toBeNull();
    expect([...f.result.nextMonth.missing].sort()).toEqual(["other", "salaries", "taxes"]);
  });

  it("fewer than 10 recognised orders in the window → «insufficient data» (nothing forecast)", async () => {
    await reset(g17Journal(3, { recognizedInWindow: 9 }));
    const f = await loadFinanceForecast(ctx(), { currency: "UAH", asOf: "2026-10-15" });
    expect(f.inputs.recognizedOrders).toBe(9);
    expect(f.result.status).toBe("insufficient");
    expect([f.result.nextMonth.revenue, f.result.nextMonth.profit]).toEqual([null, null]);
  });

  it("an expense entered for the whole target month replaces the 3-month average (12 000,00 instead of 8 500,00)", async () => {
    await reset(g17Journal(3));
    const id = randomUUID();
    await hd.db.insert(financeExpenses).values({ id, category: "advertising", amount: "12000.00", currency: "UAH", periodFrom: "2026-11-01", periodTo: "2026-11-30", operationId: randomUUID(), createdBy: "test" });
    await hd.db.insert(financeEntries).values({
      idempotencyKey: `g17:exp:${id}`,
      category: "advertising",
      recognizedOn: "2026-11-15",
      originalOn: "2026-11-15",
      fxOn: "2026-11-15",
      amount: "-12000.00",
      currency: "UAH",
      sourceType: "expense",
      sourceId: id,
      details: {},
      postedBy: "test",
    });
    const f = await loadFinanceForecast(ctx(), { currency: "UAH", asOf: "2026-10-15" });
    expect(f.inputs.fixed.advertising.enteredForTarget).toBe(C(12000));
    expect(f.result.nextMonth.fixed.advertising).toBe(C(12000));
    expect([s(f.result.nextMonth.totalCosts), s(f.result.nextMonth.profit)]).toEqual(["29300.00", "700.00"]);
  });

  it("staff never get the forecast (403 before any query)", async () => {
    await expect(loadFinanceForecast(ctx(STAFF), { currency: "UAH", asOf: "2026-10-15" })).rejects.toMatchObject({ status: 403 });
  });
});
