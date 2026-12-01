/**
 * Етап 6, WP8: золоті випадки §20.1 через СПРАВЖНІЙ агрегатор застосунку (SQL над finance_entries / order_finance /
 * order_finance_forecasts) — G14 (повнота на панелі), G14b (середній чек з «Оцінкою»), G16 (рейтинг товарів і країн з
 * розподілом allocateMinor). Дані — з еталонної моделі WP12a (tests/stage6/reference/golden/journals.ts), записані в
 * базу застосунку (journal-fixture.ts); очікування — числа §20.1, а також результат самої моделі на тих самих даних.
 * PGlite за замовчуванням; TEST_DATABASE_URL — справжній PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { fromMinor } from "~/lib/decimal";
import { loadPeriodOrders, loadProductRanking } from "~/modules/finance-analytics/orders.server";
import { summarizePart } from "~/modules/finance-analytics/pnl-part";
import { loadPnlRange } from "~/modules/finance-analytics/pnl.server";
import type { ServiceContext } from "~/server/types";
import { OWNER, openTestDatabase } from "../../helpers";
import { G14_EXPECTED, G14_JOURNAL, G14B_EXPECTED, G14B_JOURNAL, G16_EXPECTED, G16_JOURNAL, G16_LINES } from "../reference/golden/journals";
import { averageCheck as refAverageCheck, averageOrderProfit as refAverageOrderProfit, countryRanking as refCountryRanking, pnlReport, productRanking as refProductRanking } from "../reference/model";
import { insertJournal, type JournalIds } from "./journal-fixture";

const NOV = { from: "2026-11-01", to: "2026-11-30" };
const s = (v: bigint | null) => (v === null ? null : fromMinor(v));

async function openDb(): Promise<{ hd: DatabaseHandle; ctx: ServiceContext }> {
  const hd = await openTestDatabase();
  return { hd, ctx: { mode: "production", db: hd.db, actor: OWNER, carriers: undefined as never, shopify: undefined as never, now: () => new Date("2026-12-01T10:00:00Z") } };
}

describe("G14 — completeness on the dashboard (§20.1)", () => {
  let hd: DatabaseHandle;
  let ctx: ServiceContext;
  beforeAll(async () => {
    ({ hd, ctx } = await openDb());
    await insertJournal(hd.db, G14_JOURNAL);
  });
  afterAll(async () => hd.close());

  it("P&L: turnover 650, gross 300 (60.0 %), «Факт» 60 (1 of 3), «≈ Прогноз» 150 (2 of 3), margins and «not counted»", async () => {
    const r = await loadPnlRange(ctx, { ...NOV, currency: "UAH" });
    const sum = summarizePart(r.total);
    const x = G14_EXPECTED;
    expect(s(sum.turnover)).toBe(x.turnover);
    expect(s(sum.grossProfit.value)).toBe(x.grossProfit);
    expect(sum.grossProfit.margin).toBe(x.grossMargin);
    expect(s(sum.profitFact)).toBe(x.profitFact);
    expect(sum.coverage.final).toBe(x.profitFactOrders);
    expect(sum.coverage.orders).toBe(x.orders);
    expect(s(sum.profitForecast)).toBe(x.profitForecast);
    expect(sum.coverage.final + sum.coverage.preliminary).toBe(x.profitForecastOrders);
    expect(sum.orderMargin.fact).toBe(x.orderMarginFact);
    expect(sum.orderMargin.forecast).toBe(x.orderMarginForecast);
    expect(sum.periodMargin.fact).toBe(x.periodMarginFact);
    expect(sum.periodMargin.factCoveragePct).toBe(x.periodMarginFactCoveragePct);
    expect(sum.periodMargin.forecast).toBe(x.periodMarginForecast);
    expect(sum.periodMargin.forecastCoveragePct).toBe(x.periodMarginForecastCoveragePct);
    expect(sum.notCounted.orders).toBe(x.notCountedOrders);
    expect(s(sum.notCounted.netRevenue)).toBe(x.notCountedRevenue);
    expect(r.total.missingByComponent).toEqual({ cogs: 1 });
    // Та сама модель на тих самих даних.
    const ref = pnlReport(G14_JOURNAL, { ...NOV, currency: "UAH", ctx: { rates: [] } });
    expect(s(sum.profitFact)).toBe(ref.profit.fact);
    expect(s(sum.profitForecast)).toBe(ref.profit.forecast);
  });

  it("orders of the period: average check 216.67, average order profit 100.00 / ≈ 95.00", async () => {
    const r = await loadPeriodOrders(ctx, { ...NOV, currency: "UAH" });
    expect(s(r.averageCheck.fact)).toBe(G14_EXPECTED.averageCheck);
    expect(s(r.averageOrderProfit.fact)).toBe(G14_EXPECTED.averageOrderProfitFact);
    expect(s(r.averageOrderProfit.forecast)).toBe(G14_EXPECTED.averageOrderProfitForecast);
    const o = { ...NOV, currency: "UAH", ctx: { rates: [] } };
    expect(s(r.averageCheck.fact)).toBe(refAverageCheck(G14_JOURNAL, o).fact);
    expect(r.averageOrderProfit.factOrders).toBe(refAverageOrderProfit(G14_JOURNAL, o).factOrders);
  });
});

describe("G14b — average check with «Оцінка» (§20.1)", () => {
  let hd: DatabaseHandle;
  let ctx: ServiceContext;
  beforeAll(async () => {
    ({ hd, ctx } = await openDb());
    await insertJournal(hd.db, G14B_JOURNAL);
  });
  afterAll(async () => hd.close());

  it("«Факт» 1 000,00 (8 of 10), «≈ з оцінками» 900,00; the estimate is a separate row", async () => {
    const r = await loadPeriodOrders(ctx, { ...NOV, currency: "UAH" });
    const x = G14B_EXPECTED;
    expect(s(r.averageCheck.fact)).toBe(x.averageCheckFact);
    expect(r.averageCheck.factOrders).toBe(x.factOrders);
    expect(r.averageCheck.orders).toBe(x.orders);
    expect(s(r.averageCheck.withEstimates)).toBe(x.averageCheckWithEstimates);
    expect(s(r.averageCheck.turnoverFact)).toBe(x.turnoverFact);
    expect(s(r.averageCheck.estimate)).toBe(x.estimate);
    expect(r.averageCheck.estimateOrders).toBe(x.estimateOrders);
    const p = summarizePart((await loadPnlRange(ctx, { ...NOV, currency: "UAH" })).total);
    // «Оцінка» — окремим рядком, НІКОЛИ не в обороті факту.
    expect(s(p.turnover)).toBe("8000.00");
    expect(s(p.estimate.amount)).toBe("1000.00");
    expect(p.estimate.orders).toBe(2);
  });
});

describe("G16 — product and country rankings with allocation (§20.1)", () => {
  let hd: DatabaseHandle;
  let ctx: ServiceContext;
  let ids: JournalIds;
  beforeAll(async () => {
    ({ hd, ctx } = await openDb());
    ids = await insertJournal(hd.db, G16_JOURNAL, { lines: G16_LINES });
  });
  afterAll(async () => hd.close());

  it("products: P1 900 / −300 / 600 (66.7 %), P3 without COGS out of the ranking; allocation −92.41 / −61.60 is exact", async () => {
    const r = await loadProductRanking(ctx, { ...NOV, currency: "UAH" });
    const p1 = r.rows.find((x) => x.key === ids.variants.get("P1"))!;
    const p2 = r.rows.find((x) => x.key === ids.variants.get("P2"))!;
    expect([s(p1.netRevenue), s(p1.cogs), s(p1.gross), p1.margin]).toEqual([G16_EXPECTED.all.P1.netRevenue, G16_EXPECTED.all.P1.cogs, G16_EXPECTED.all.P1.gross, G16_EXPECTED.all.P1.margin]);
    expect([s(p1.allocatedCosts), s(p2.allocatedCosts)]).toEqual([G16_EXPECTED.orderX.P1.allocatedCosts, G16_EXPECTED.orderX.P2.allocatedCosts]);
    expect(s(p2.grossAfterAllocation)).toBe(G16_EXPECTED.orderX.P2.grossAfterAllocation);
    expect(r.hidden.map((h) => h.key)).toEqual([ids.variants.get("P3")]);
    // Σ розподілених = Σ витрат замовлень точно.
    const allocated = [...r.rows, ...r.hidden].reduce((a, x) => a + x.allocatedCosts, 0n) + r.unallocatedCosts;
    expect(s(allocated)).toBe("-154.01");
    const ref = refProductRanking(G16_JOURNAL, G16_LINES, { ...NOV, currency: "UAH", ctx: { rates: [] } });
    expect(ref.rows.map((x) => x.gross)).toEqual(r.rows.map((x) => s(x.gross)));
  });

  it("countries: DE 495.99 (49.6 %), PL — «—» (incomplete), period costs as «Не розподілено»", async () => {
    const r = await loadPeriodOrders(ctx, { ...NOV, currency: "UAH" });
    const de = r.countries.find((c) => c.country === "DE")!;
    const pl = r.countries.find((c) => c.country === "PL")!;
    expect([s(de.profitFact), s(de.profitForecast), de.margin, de.orders]).toEqual([G16_EXPECTED.countries.DE.profitFact, G16_EXPECTED.countries.DE.profitForecast, G16_EXPECTED.countries.DE.margin, 1]);
    expect([pl.profitFact, pl.profitForecast, pl.orders]).toEqual([null, null, 1]);
    const ref = refCountryRanking(G16_JOURNAL, { ...NOV, currency: "UAH", ctx: { rates: [] } });
    expect(ref.unallocated).toBe(G16_EXPECTED.countries.unallocated);
  });
});
