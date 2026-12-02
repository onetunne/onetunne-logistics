/**
 * Етап 6, крок S5c (K2, §8.2 docs/stage6-minor-findings.md: R4-10, R4-17): набір експорту `shipping` (рядок на накладну)
 * узгоджено зі статистикою доставки §7.7 (`shipping-costs/stats.ts`, `stats.server.ts`) — СПРАВЖНІ потоки:
 * - накладна лише з кредитом — не `actual` з від'ємною `actual_cost`, а стан `credit_only` і сума в `credit_only_amount`;
 * - накладна, за яку платить отримувач (платник Recipient у розрахунку перевізника, позначка власника «Платить отримувач»
 *   чи «Без витрат на доставку»), — без прогнозу магазину й різниці (`forecast_excluded_reason`; без факту — стан
 *   `not_applicable`), навіть коли заморожений прогноз у базі є;
 * - звичайні накладні G15 — як раніше;
 * - підсумки файлу = статистика: Σ `actual_cost` = загальна вартість, лічильник і сума «лише з кредитом», за країнами
 *   середнє `delta_actual_minus_forecast` порівнюваних рядків = `difference` (і `comparable`), середній прогноз, за кг —
 *   і = еталонна модель `shippingStats` над тими самими накладними (прогноз отримувача — null), і = G15_EXPECTED (вручну).
 * Сценарій: G15 (W1–W4, історія жовтня DE для середньої до країни, таблиця власника PL) + X1 (DE, лише кредит −50),
 * X2 (DE, платник Recipient, без рахунку), X3 (DE, платник Recipient, рахунок 200 — R4-13), X4 (DE, «Платить отримувач»),
 * X5 (PL, «Без витрат на доставку»). Позначки — справжнім сервісом власника; платник — як його записав би перевізник.
 * Дані вигадані. PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { shipmentCostEstimates, shippingForecastSnapshots } from "~/db/schema";
import { fromMinor } from "~/lib/money";
import { saveFinanceSettings } from "~/modules/finance/core/settings.server";
import type { FinanceExportParams } from "~/modules/finance-reports/export-contract";
import { SHIPPING_EXPORT_STATES } from "~/modules/finance-reports/export-datasets.server";
import { exportFinanceDataset } from "~/modules/finance-reports/export.server";
import { recalculateOrderFinance, setOrderFinanceFlag } from "~/modules/order-finance/actions.server";
import { divRound } from "~/modules/shipping-costs/stats";
import { loadShippingStatistics } from "~/modules/shipping-costs/stats.server";
import type { RequestContext } from "~/server/types";
import type { TestEnv } from "../../helpers";
import { G15_EXPECTED, G15_WAYBILLS } from "../reference/golden/shipping";
import { shippingStats, type RefCarrierDocument, type StatWaybill } from "../reference/model";
import { createShipOrder, ctxAt, importDocument, openImportEnv, type ShipOrder } from "../import/helpers";
import { csvObjects, decToMinor, readXlsx, sheetObjects } from "../reports/helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

const NOV = "2026-11-10";
const T_NOV = "2026-11-10T10:00:00Z";
const HANDED = `${NOV}T12:00:00Z`;
const AFTER = "2026-11-10T14:00:00Z";
const PERIOD = { from: "2026-11-01", to: "2026-11-30" };
const doc = (id: string, invoiceDate: string, importedAt: string, rows: RefCarrierDocument["rows"]): RefCarrierDocument => ({
  id,
  carrier: "nova_post",
  accountRef: "",
  invoiceNumber: id,
  kind: "invoice",
  sha256: id,
  invoiceDate,
  total: null,
  importedAt,
  rows,
});
const params = (format: FinanceExportParams["format"]): FinanceExportParams => ({
  dataset: "shipping",
  format,
  period: PERIOD,
  currency: "UAH",
  separator: "comma",
  granularity: "month",
  compare: "previous",
});

let env: TestEnv;
const w = new Map<string, ShipOrder>();
/** Номер накладної → назва в сценарії. */
const NUMBERS: Record<string, string> = {
  W1: "20450000000201",
  W2: "20450000000202",
  W3: "20450000000203",
  W4: "20450000000204",
  X1: "20450000000301",
  X2: "20450000000302",
  X3: "20450000000303",
  X4: "20450000000304",
  X5: "20450000000305",
};

beforeAll(async () => {
  env = await openImportEnv();
  const db = env.handle.db;
  // G15 (як tests/stage6/shipping/golden-g15.test.ts): таблиця власника PL 400; історія жовтня DE 500 / 560 / 620.
  await saveFinanceSettings(ctxAt(env, "2026-10-01T09:00:00Z"), { shippingForecast: { historyDays: 90, minSamples: 3, byCountry: [{ country: "PL", amount: "400.00", currency: "UAH" }] } });
  for (const [i, n] of ["20450000000101", "20450000000102", "20450000000103"].entries()) {
    await createShipOrder(db, { currency: "UAH", placedAt: `2026-10-0${i + 1}T08:00:00Z`, handedOverAt: `2026-10-0${i + 1}T12:00:00Z`, waybills: [{ number: n, weightGrams: 1000 }] });
  }
  const oct = doc("K2-OCT", "2026-10-05", "2026-10-06T09:00:00Z", [
    { rowNumber: 2, number: "20450000000101", service: "Доставка", amount: "500.00", currency: "UAH" },
    { rowNumber: 3, number: "20450000000102", service: "Доставка", amount: "560.00", currency: "UAH" },
    { rowNumber: 4, number: "20450000000103", service: "Доставка", amount: "620.00", currency: "UAH" },
  ]);
  expect((await importDocument(ctxAt(env, oct.importedAt), { doc: oct })).save.status).toBe("saved");
  // Листопад G15.
  w.set("W1", await createShipOrder(db, { currency: "UAH", placedAt: T_NOV, handedOverAt: HANDED, waybills: [{ number: NUMBERS.W1!, weightGrams: 1200, estimate: "520.00" }] }));
  w.set("W2", await createShipOrder(db, { currency: "UAH", placedAt: T_NOV, handedOverAt: HANDED, waybills: [{ number: NUMBERS.W2!, weightGrams: 1800 }] }));
  w.set("W3", await createShipOrder(db, { currency: "UAH", country: "PL", placedAt: T_NOV, handedOverAt: null, status: "delivered", external: [{ number: NUMBERS.W3! }] }));
  w.set("W4", await createShipOrder(db, { currency: "UAH", placedAt: T_NOV, handedOverAt: HANDED, waybills: [{ number: NUMBERS.W4!, weightGrams: 900, estimate: "480.00" }] }));
  // Додаткові накладні S5c.
  const mk = (name: string, estimate: string | null, country = "DE") =>
    createShipOrder(db, { currency: "UAH", country, placedAt: T_NOV, handedOverAt: HANDED, waybills: [{ number: NUMBERS[name]!, weightGrams: 1000, estimate }] });
  w.set("X1", await mk("X1", "300.00"));
  w.set("X2", await mk("X2", "450.00"));
  w.set("X3", await mk("X3", "350.00"));
  w.set("X4", await mk("X4", "500.00"));
  w.set("X5", await mk("X5", null, "PL"));
  // X2, X3 — перевізник повернув платника Recipient; фінанси замовлення перераховано сервісом власника.
  for (const name of ["X2", "X3"]) {
    await db.update(shipmentCostEstimates).set({ payer: "Recipient" }).where(eq(shipmentCostEstimates.shipmentId, w.get(name)!.shipmentIds[0]!));
    await recalculateOrderFinance(ctxAt(env, AFTER), w.get(name)!.orderId);
  }
  // X4 — «Платить отримувач», X5 — «Без витрат на доставку» (позначки власника з причиною).
  await setOrderFinanceFlag(ctxAt(env, AFTER), { orderId: w.get("X4")!.orderId, flag: "recipient_pays", active: true, reason: "оплата при отриманні" });
  await setOrderFinanceFlag(ctxAt(env, AFTER), { orderId: w.get("X5")!.orderId, flag: "no_shipping_cost", active: true, reason: "самовивіз" });
  // Рахунок листопада: G15 + X1 лише кредит −50 + X3 доставка 200.
  const nov = doc("K2-NOV", NOV, "2026-11-12T09:00:00Z", [
    { rowNumber: 2, number: NUMBERS.W1!, service: "Доставка", amount: "500.00", currency: "UAH" },
    { rowNumber: 3, number: NUMBERS.W1!, service: "Додаткова послуга", amount: "40.00", currency: "UAH" },
    { rowNumber: 4, number: NUMBERS.W2!, service: "Доставка", amount: "620.00", currency: "UAH" },
    { rowNumber: 5, number: NUMBERS.W2!, service: "Коригування", amount: "-20.00", currency: "UAH" },
    { rowNumber: 6, number: NUMBERS.W3!, service: "Доставка", amount: "450.00", currency: "UAH" },
    { rowNumber: 7, number: NUMBERS.W3!, service: "Повернення відправлення", amount: "300.00", currency: "UAH" },
    { rowNumber: 8, number: NUMBERS.X1!, service: "Коригування", amount: "-50.00", currency: "UAH" },
    { rowNumber: 9, number: NUMBERS.X3!, service: "Доставка", amount: "200.00", currency: "UAH" },
  ]);
  expect((await importDocument(ctxAt(env, nov.importedAt), { doc: nov })).save.status).toBe("saved");
}, 240_000);
afterAll(async () => {
  await env?.close();
});

async function exportRows(): Promise<Array<Record<string, string>>> {
  const f = await exportFinanceDataset(ctxAt(env, "2026-11-30T12:00:00Z"), params("csv"), { locale: "uk" });
  return csvObjects(f.body as string, ",");
}
const byName = (rows: ReadonlyArray<Record<string, string>>) => new Map(Object.entries(NUMBERS).map(([name, n]) => [name, rows.find((r) => r.waybill_number === n)!]));
const FORECAST_COLUMNS = ["forecast_basis", "forecast_amount", "forecast_currency", "forecast_converted", "delta_actual_minus_forecast", "over_threshold"] as const;

describe("shipping export: credit-only and recipient-paid waybills (S5c, R4-10 / R4-17)", () => {
  it("each waybill gets the stats state; credit-only is not a negative actual cost; recipient-paid rows carry no shop forecast or delta", async () => {
    const rows = await exportRows();
    expect(rows).toHaveLength(9);
    for (const r of rows) expect(SHIPPING_EXPORT_STATES as readonly string[]).toContain(r.state);
    const x = byName(rows);
    // Звичайні G15.
    expect(x.get("W1")).toMatchObject({ state: "actual", actual_cost: "540.00", credit_only_amount: "", forecast_excluded_reason: "", forecast_basis: "carrier_reported", forecast_converted: "520.00", delta_actual_minus_forecast: "20.00" });
    expect(x.get("W2")).toMatchObject({ state: "actual", actual_cost: "600.00", credit_only_amount: "", forecast_basis: "country_average", forecast_converted: "560.00", delta_actual_minus_forecast: "40.00" });
    expect(x.get("W3")).toMatchObject({ state: "actual", source: "external", country: "PL", actual_cost: "450.00", actual_return_delivery: "300.00", forecast_basis: "owner_table", delta_actual_minus_forecast: "50.00" });
    expect(x.get("W4")).toMatchObject({ state: "forecast", actual_cost: "", forecast_converted: "480.00", delta_actual_minus_forecast: "" });
    // X1 — лише кредит: не фактична, сума кредиту окремо; прогноз магазину лишається (платить магазин).
    expect(x.get("X1")).toMatchObject({ state: "credit_only", actual_cost: "", credit_only_amount: "-50.00", invoice_lines: "1", forecast_excluded_reason: "", forecast_converted: "300.00", delta_actual_minus_forecast: "" });
    // X2 / X4 / X5 — без факту, платить отримувач / без витрат: стан not_applicable, жодного стовпця прогнозу магазину.
    expect(x.get("X2")).toMatchObject({ state: "not_applicable", forecast_excluded_reason: "recipient_pays", actual_cost: "", carrier_estimate_amount: "450.00" });
    expect(x.get("X4")).toMatchObject({ state: "not_applicable", forecast_excluded_reason: "recipient_pays", actual_cost: "" });
    expect(x.get("X5")).toMatchObject({ state: "not_applicable", forecast_excluded_reason: "no_shipping_cost", country: "PL", actual_cost: "" });
    // X3 — платник Recipient, але рахунок магазину є (R4-13): факт є, прогнозу й різниці немає.
    expect(x.get("X3")).toMatchObject({ state: "actual", actual_cost: "200.00", forecast_excluded_reason: "recipient_pays" });
    for (const name of ["X2", "X3", "X4", "X5"]) for (const c of FORECAST_COLUMNS) expect(x.get(name)![c], `${name} ${c}`).toBe("");
    // Перевірка має сенс: заморожені прогнози X4 і X5 у базі Є (знято до позначки) — експорт їх не показує.
    for (const name of ["X4", "X5"]) {
      const snaps = await env.handle.db.select().from(shippingForecastSnapshots).where(eq(shippingForecastSnapshots.orderId, w.get(name)!.orderId));
      expect(snaps.some((s) => s.basis !== "none" && s.amount !== null), name).toBe(true);
    }
  });

  it("file totals = shipping statistics; per country the average delta of comparable rows = `difference` = model = G15_EXPECTED", async () => {
    const rows = await exportRows();
    const page = await loadShippingStatistics(ctxAt(env, "2026-11-30T12:00:00Z"), { ...PERIOD, currency: "UAH" });
    const s = page.stats;
    const minor = (v: string | undefined) => decToMinor(v === "" ? null : v) ?? 0n;
    const sum = (rs: ReadonlyArray<Record<string, string>>, k: string) => rs.reduce((a, r) => a + minor(r[k]), 0n);
    const avg = (rs: ReadonlyArray<Record<string, string>>, k: string) => {
      const with_ = rs.filter((r) => r[k] !== "");
      return with_.length ? fromMinor(divRound(sum(with_, k), BigInt(with_.length))) : null;
    };
    const actual = rows.filter((r) => r.state === "actual");
    const credit = rows.filter((r) => r.state === "credit_only");
    expect(rows).toHaveLength(s.waybills);
    expect(actual).toHaveLength(s.withActual);
    expect(rows.filter((r) => r.actual_cost !== "")).toHaveLength(s.withActual);
    expect(fromMinor(sum(rows, "actual_cost"))).toBe(s.totalCost);
    expect({ waybills: credit.length, amount: fromMinor(sum(rows, "credit_only_amount")) }).toEqual(s.creditOnly);
    expect(s.creditOnly).toEqual({ waybills: 1, amount: "-50.00" });
    expect(fromMinor(sum(rows, "actual_return_delivery"))).toBe(s.returns);
    // Прогноз vs факт: порівнювані рядки (є різниця) — ті самі накладні.
    const cmp = rows.filter((r) => r.delta_actual_minus_forecast !== "");
    expect(cmp).toHaveLength(s.forecastVsActual.count);
    expect(fromMinor(sum(cmp, "delta_actual_minus_forecast"))).toBe(s.forecastVsActual.delta);
    expect(fromMinor(sum(cmp, "forecast_converted"))).toBe(s.forecastVsActual.forecast);

    // Модель над тими самими накладними (прогноз отримувача / позначки — null, як подає сервіс).
    const ref: StatWaybill[] = [
      ...G15_WAYBILLS,
      { id: "X1", orderId: "x1", source: "app", country: "DE", chargeableWeightGrams: 1000, recognizedOn: NOV, forecast: { basis: "carrier_reported", amount: "300.00", currency: "UAH", fxOn: NOV }, lines: [{ chargeType: "credit", amount: "-50.00", currency: "UAH", fxOn: NOV }] },
      { id: "X2", orderId: "x2", source: "app", country: "DE", chargeableWeightGrams: 1000, recognizedOn: NOV, forecast: null, lines: [] },
      { id: "X3", orderId: "x3", source: "app", country: "DE", chargeableWeightGrams: 1000, recognizedOn: NOV, forecast: null, lines: [{ chargeType: "delivery", amount: "200.00", currency: "UAH", fxOn: NOV }] },
      { id: "X4", orderId: "x4", source: "app", country: "DE", chargeableWeightGrams: 1000, recognizedOn: NOV, forecast: null, lines: [] },
      { id: "X5", orderId: "x5", source: "app", country: "PL", chargeableWeightGrams: 1000, recognizedOn: NOV, forecast: null, lines: [] },
    ];
    const model = shippingStats(ref, { ...PERIOD, currency: "UAH", ctx: { rates: [] } });
    expect(model.creditOnly).toEqual(s.creditOnly);
    expect([model.withActual, model.totalCost]).toEqual([s.withActual, s.totalCost]);

    const countries = [...new Set(rows.map((r) => r.country || "—"))].sort();
    expect(countries).toEqual(s.byCountry.map((c) => c.country));
    for (const country of countries) {
      const rs = rows.filter((r) => (r.country || "—") === country);
      const app = rs.filter((r) => r.source === "app" && r.chargeable_weight_g !== "" && r.actual_cost !== "");
      const grams = app.reduce((a, r) => a + Number(r.chargeable_weight_g), 0);
      const fromFile = {
        waybills: rs.length,
        withActual: rs.filter((r) => r.state === "actual").length,
        averageCost: avg(rs, "actual_cost"),
        perKg: grams > 0 ? fromMinor(divRound(sum(app, "actual_cost") * 1000n, BigInt(grams))) : null,
        averageForecast: avg(rs, "forecast_converted"),
        comparable: rs.filter((r) => r.delta_actual_minus_forecast !== "").length,
        difference: avg(rs, "delta_actual_minus_forecast"),
      };
      const st = s.byCountry.find((c) => c.country === country)!;
      expect(fromFile, `stats ${country}`).toEqual({ waybills: st.waybills, withActual: st.withActual, averageCost: st.averageCost, perKg: st.perKg, averageForecast: st.averageForecast, comparable: st.comparable, difference: st.difference });
      expect(fromFile, `model ${country}`).toEqual(model.byCountry[country]);
    }
    // Порівнювані накладні — лише G15 (X1 без нарахування, X2–X5 без прогнозу магазину): різниця = G15 (вручну).
    for (const country of ["DE", "PL"] as const) {
      const st = s.byCountry.find((c) => c.country === country)!;
      expect({ comparable: st.comparable, difference: st.difference }).toEqual({ comparable: G15_EXPECTED.comparison[country].comparable, difference: G15_EXPECTED.comparison[country].difference });
    }
    // ≈ прогноз DE тепер (520 + 560 + 480 + 300) / 4 = 465,00 (X2–X4 — без прогнозу); PL — лише W3 400,00 (X5 — без).
    expect(s.byCountry.find((c) => c.country === "DE")).toMatchObject({ waybills: 7, withActual: 3, averageCost: "446.67", averageForecast: "465.00", perKg: "335.00" });
    expect(s.byCountry.find((c) => c.country === "PL")).toMatchObject({ waybills: 2, withActual: 1, averageCost: "450.00", averageForecast: "400.00" });
  });

  it("XLSX has the same columns: forecast_excluded_reason (text) and credit_only_amount (a negative number), state credit_only", async () => {
    const f = await exportFinanceDataset(ctxAt(env, "2026-11-30T12:00:00Z"), params("xlsx"), { locale: "en" });
    const book = readXlsx(f.body as Uint8Array);
    const header = book.rows.shipping![0]!.map((c) => c.value);
    for (const k of ["forecast_excluded_reason", "credit_only_amount", "actual_cost", "delta_actual_minus_forecast", "state"]) expect(header).toContain(k);
    expect(header.indexOf("forecast_excluded_reason")).toBe(header.indexOf("forecast_basis") - 1);
    expect(header.indexOf("credit_only_amount")).toBe(header.indexOf("actual_cost") + 1);
    const objs = sheetObjects(book, "shipping");
    const x1 = objs.find((o) => o.waybill_number?.value === NUMBERS.X1)!;
    expect(x1.state?.value).toBe("credit_only");
    expect(x1.credit_only_amount).toMatchObject({ type: "n", value: "-50" });
    expect(x1.actual_cost).toBeUndefined();
    const x5 = objs.find((o) => o.waybill_number?.value === NUMBERS.X5)!;
    expect([x5.state?.value, x5.forecast_excluded_reason?.value, x5.forecast_converted]).toEqual(["not_applicable", "no_shipping_cost", undefined]);
  });
});

describe("docs/finance-readiness.md — the `shipping` row names the states and the new columns", () => {
  it("every SHIPPING_EXPORT_STATES value, credit_only_amount and forecast_excluded_reason", async () => {
    const fs = await import("node:fs");
    const row = fs.readFileSync("docs/finance-readiness.md", "utf8").split("\n").find((l) => l.startsWith("| `shipping` |"))!;
    expect(row).toBeTruthy();
    for (const s of SHIPPING_EXPORT_STATES) expect(row, s).toContain(`\`${s}\``);
    for (const c of ["credit_only_amount", "forecast_excluded_reason", "actual_cost", "delta_actual_minus_forecast"]) expect(row, c).toContain(`\`${c}\``);
    expect(row).toMatch(/k2-shipping-export\.test\.ts/);
    expect(row).toMatch(/export-datasets\.test\.ts/);
  });
});
