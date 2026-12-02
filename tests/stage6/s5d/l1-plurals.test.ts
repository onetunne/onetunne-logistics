/**
 * Етап 6, крок S5d (L1, запит K3 5; §8.9 «— / K3 (давнє)»): українська множина «замовлення» на панелі «Фінанси», у
 * віджеті «Головної» й у маркері «немає факту» звіту P&L — за відмінком речення:
 * - називний (підпис кількості, підмет): 1 / 21 замовлення, 2–4 / 22 замовлення, 5 / 25 замовлень;
 * - родовий («прогноз для N …»): 1 / 21 замовлення, 2 / 22 замовлень, 5 / 25 замовлень.
 * Кожен змінений ключ перевірено для n = 1, 2, 5, 21, 22, 25 (+ 11, 12, 14 — «many» в українській), en — 1 order / N orders.
 * Компонент PnlTable (рядок «немає факту» з N = 2) — та сама форма, що в ключі.
 */
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PnlTable } from "~/components/finance-analytics/pnl-table";
import { DICTIONARIES, makeT, translate } from "~/i18n";
import { addEntry, emptyPart } from "~/modules/finance-analytics/pnl-part";
import { pnlRows } from "~/modules/finance-analytics/views";

const NS = [1, 2, 5, 21, 22, 25, 11, 12, 14] as const;
/** Називний: 1, 21 → «замовлення»; 2–4, 22–24 → «замовлення»; решта цілих → «замовлень». */
const NOM: Record<number, string> = { 1: "замовлення", 2: "замовлення", 5: "замовлень", 21: "замовлення", 22: "замовлення", 25: "замовлень", 11: "замовлень", 12: "замовлень", 14: "замовлень" };
/** Родовий: 1, 21 → «замовлення»; решта → «замовлень». */
const GEN: Record<number, string> = { 1: "замовлення", 2: "замовлень", 5: "замовлень", 21: "замовлення", 22: "замовлень", 25: "замовлень", 11: "замовлень", 12: "замовлень", 14: "замовлень" };
const EN = (n: number) => (n === 1 ? "order" : "orders");
const LABEL = { label: "Доставка" };
const LABEL_EN = { label: "Shipping" };

/** Ключ → [uk-речення для n і форми, en-речення для n і форми]. */
const NOMINATIVE_KEYS: Array<[string, (n: number, w: string) => string, (n: number, w: string) => string, Record<string, string>?, Record<string, string>?]> = [
  ["financeDashboard.kpi.turnoverNote", (n, w) => `${n} ${w} з записами в періоді`, (n, w) => `${n} ${w} with entries in the period`],
  ["financeDashboard.kpi.ordersCount", (n, w) => `${n} ${w}`, (n, w) => `${n} ${w}`],
  ["financeDashboard.breakdown.noFact", (n, w) => `Доставка — немає факту (${n} ${w} лише з прогнозом або без даних)`, (n, w) => `Shipping — no actual amount (${n} ${w} with a forecast only or no data)`, LABEL, LABEL_EN],
  ["financeDashboard.breakdown.noFactShipping", (n, w) => `Доставка — немає факту (${n} ${w} без рахунку перевізника)`, (n, w) => `Shipping — no actual amount (${n} ${w} without a carrier invoice)`, LABEL, LABEL_EN],
  ["financeDashboard.pnl.noFactCount", (n, w) => `немає факту (${n} ${w} лише з прогнозом або без даних)`, (n, w) => `no actual amount (${n} ${w} with a forecast only or no data)`],
  ["financeDashboard.pnl.noFactShippingCount", (n, w) => `немає факту (${n} ${w} без рахунку перевізника)`, (n, w) => `no actual amount (${n} ${w} without a carrier invoice)`],
  ["financeDashboard.widget.turnoverNote", (n, w) => `${n} ${w} з записами`, (n, w) => `${n} ${w} with entries`],
];

describe("Ukrainian order plurals: nominative where the count is the subject, genitive after «для»", () => {
  for (const [key, uk, en, ukParams, enParams] of NOMINATIVE_KEYS) {
    it(`${key}: nominative — 2/22 «замовлення», 5/25 «замовлень», 1/21 «замовлення»; en 1 order / N orders`, () => {
      for (const n of NS) {
        expect(translate("uk", key, { ...ukParams, n }), `${key} uk n=${n}`).toBe(uk(n, NOM[n]!));
        expect(translate("en", key, { ...enParams, n }), `${key} en n=${n}`).toBe(en(n, EN(n)));
      }
    });
  }

  it("financeDashboard.breakdown.forecastRowCount stays genitive: «прогноз для 2 замовлень», «для 21 замовлення»", () => {
    for (const n of NS) {
      expect(translate("uk", "financeDashboard.breakdown.forecastRowCount", { ...LABEL, n }), `uk n=${n}`).toBe(`≈ Доставка (прогноз для ${n} ${GEN[n]}, не у факті)`);
      expect(translate("en", "financeDashboard.breakdown.forecastRowCount", { ...LABEL_EN, n }), `en n=${n}`).toBe(`≈ Shipping (forecast for ${n} ${EN(n)}, not actual)`);
    }
  });

  it("no financeDashboard uk text says «2–4 замовлень» in a nominative phrase; en texts have no Cyrillic", () => {
    for (const [key] of NOMINATIVE_KEYS) {
      expect(translate("uk", key, { ...LABEL, n: 3 })).not.toMatch(/\b3 замовлень/);
      expect(DICTIONARIES.en[key]).not.toMatch(/[А-Яа-яІіЇїЄєҐґ]/);
    }
  });

  it("PnlTable marker with N = 2 (uk): «немає факту (2 замовлення без рахунку перевізника)»", () => {
    const p = emptyPart();
    addEntry(p, "preliminary", "sales_product", 20000n);
    p.forecast.G = -1500n;
    p.forecastRows = 1;
    p.coverage = { orders: 2, final: 0, preliminary: 2, incomplete: 0 };
    const html = renderToString(
      h(PnlTable, { rows: pnlRows(p), currency: "UAH", profitLabel: "profit_after_recorded_costs", t: makeT("uk"), locale: "uk", completeness: { forecastByComponent: { shipping_cost: 2 }, missingByComponent: {} } }),
    );
    expect(html.replace(/<!-- -->/g, "")).toContain("немає факту (2 замовлення без рахунку перевізника)");
    expect(html).not.toContain("2 замовлень");
  });
});
