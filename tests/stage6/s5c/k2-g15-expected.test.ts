/**
 * Етап 6, крок S5c (K2, запит P2 4): G15_EXPECTED має «різницю» за країною (S5 R4-10) і «лише з кредитом» (R4-17),
 * пораховані вручну з даних G15 (tests/stage6/reference/golden/shipping.ts). Тут: еталонна модель `shippingStats` і чиста
 * функція застосунку `computeShippingStatistics` над G15_WAYBILLS = ці очікування. (Справжні потоки G15 — у
 * tests/stage6/shipping/golden-g15.test.ts і tests/stage6/s5c/k2-shipping-export.test.ts.) Дані вигадані.
 */
import { describe, expect, it } from "vitest";
import { computeShippingStatistics, type StatWaybillInput } from "~/modules/shipping-costs/stats";
import { G15_EXPECTED, G15_WAYBILLS } from "../reference/golden/shipping";
import { shippingStats } from "../reference/model";

const PERIOD = { from: "2026-11-01", to: "2026-11-30" };

describe("G15_EXPECTED: per-country comparable / difference / ≈ forecast and creditOnly (hand-computed)", () => {
  it("reference model = G15_EXPECTED", () => {
    const m = shippingStats(G15_WAYBILLS, { ...PERIOD, currency: "UAH", ctx: { rates: [] } });
    for (const country of ["DE", "PL"] as const) {
      const c = m.byCountry[country]!;
      expect({ comparable: c.comparable, difference: c.difference, averageForecast: c.averageForecast }, country).toEqual(G15_EXPECTED.comparison[country]);
    }
    expect(m.creditOnly).toEqual(G15_EXPECTED.creditOnly);
    // Узгодженість із загальними числами G15: Σ різниць порівнюваних накладних = «Прогноз vs факт» (+110,00).
    expect(2 * 30 + 1 * 50).toBe(Number(G15_EXPECTED.delta));
  });

  it("app pure function (stats.ts) = G15_EXPECTED", () => {
    const app: StatWaybillInput[] = G15_WAYBILLS.map((w) => ({
      key: w.id,
      orderId: w.orderId,
      orderNumber: null,
      source: w.source,
      country: w.country,
      chargeableWeightGrams: w.chargeableWeightGrams ?? null,
      recognizedOn: w.recognizedOn,
      forecast: w.forecast && w.forecast.basis !== "none" && w.forecast.amount !== null ? { basis: w.forecast.basis, amount: w.forecast.amount, currency: w.forecast.currency, fxOn: w.forecast.fxOn } : null,
      lines: w.lines,
      deliveryDays: null,
    }));
    const s = computeShippingStatistics(app, { currency: "UAH", rate: (c) => (c === "UAH" ? 10_000_000_000n : null), variance: { percent: 15, minMinor: 5000n } });
    for (const country of ["DE", "PL"] as const) {
      const c = s.byCountry.find((x) => x.country === country)!;
      expect({ comparable: c.comparable, difference: c.difference, averageForecast: c.averageForecast }, country).toEqual(G15_EXPECTED.comparison[country]);
    }
    expect(s.creditOnly).toEqual(G15_EXPECTED.creditOnly);
  });
});
