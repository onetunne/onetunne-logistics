/**
 * Етап 6, WP5: золотий випадок G15 — статистика доставки за накладними (docs/stage6-design.md §7.7, §20.1) — ЧЕРЕЗ
 * СПРАВЖНІ потоки: замовлення з відправленнями й «розрахунком перевізника» (W1, W4), середня до країни з історії
 * жовтня (W2: 500 / 560 / 620 → country_average 560), таблиця власника PL 400 (W3, зовнішній номер Shopify), рахунок
 * листопада через СПРАВЖНІЙ імпорт (CSV у Worker-і, WP4 проводить рядки), сервіс loadShippingStatistics — порівняно з
 * еталонною моделлю WP12a (`shippingStats` над G15_WAYBILLS). Плюс паритет чистої функції з моделлю на випадкових
 * наборах (I5 для статистики доставки). Дані вигадані.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { shippingForecastSnapshots } from "~/db/schema";
import { saveFinanceSettings } from "~/modules/finance/core/settings.server";
import { loadShippingStatistics } from "~/modules/shipping-costs/stats.server";
import { computeShippingStatistics, type StatWaybillInput } from "~/modules/shipping-costs/stats";
import { shippingStats, type StatWaybill } from "../reference/model";
import { G15_EXPECTED, G15_WAYBILLS } from "../reference/golden/shipping";
import type { RefCarrierDocument } from "../reference/model";
import type { TestEnv } from "../../helpers";
import { STAFF } from "../../helpers";
import { createShipOrder, ctxAt, importDocument, openImportEnv, type ShipOrder } from "../import/helpers";

const NOV = "2026-11-10";
const T_NOV = "2026-11-10T10:00:00Z";
const doc = (id: string, number: string, invoiceDate: string, importedAt: string, rows: RefCarrierDocument["rows"]): RefCarrierDocument => ({
  id,
  carrier: "nova_post",
  accountRef: "",
  invoiceNumber: number,
  kind: "invoice",
  sha256: id,
  invoiceDate,
  total: null,
  importedAt,
  rows,
});

let env: TestEnv;
const w = new Map<string, ShipOrder>();

beforeAll(async () => {
  env = await openImportEnv();
  const db = env.handle.db;
  // Таблиця власника (прогноз №3) для PL — основа W3.
  await saveFinanceSettings(ctxAt(env, "2026-10-01T09:00:00Z"), { shippingForecast: { historyDays: 90, minSamples: 3, byCountry: [{ country: "PL", amount: "400.00", currency: "UAH" }] } });
  // Історія жовтня DE (3 накладні з фактом 500 / 560 / 620 → середня 560).
  const hist: ShipOrder[] = [];
  for (const [i, n] of ["20450000000101", "20450000000102", "20450000000103"].entries()) {
    hist.push(await createShipOrder(db, { currency: "UAH", placedAt: `2026-10-0${i + 1}T08:00:00Z`, handedOverAt: `2026-10-0${i + 1}T12:00:00Z`, waybills: [{ number: n, weightGrams: 1000 }] }));
  }
  const oct = doc("oct", "OCT-1", "2026-10-05", "2026-10-06T09:00:00Z", [
    { rowNumber: 2, number: "20450000000101", service: "Доставка", amount: "500.00", currency: "UAH" },
    { rowNumber: 3, number: "20450000000102", service: "Доставка", amount: "560.00", currency: "UAH" },
    { rowNumber: 4, number: "20450000000103", service: "Доставка", amount: "620.00", currency: "UAH" },
  ]);
  const r = await importDocument(ctxAt(env, oct.importedAt), { doc: oct });
  expect(r.save.status).toBe("saved");
  // Листопад: W1 (DE, 1 200 г, оцінка 520), W2 (DE, 1 800 г, без оцінки → середня), W3 (PL, зовнішній номер), W4 (DE, оцінка 480).
  w.set("W1", await createShipOrder(db, { currency: "UAH", placedAt: T_NOV, handedOverAt: `${NOV}T12:00:00Z`, waybills: [{ number: "20450000000201", weightGrams: 1200, estimate: "520.00" }] }));
  w.set("W2", await createShipOrder(db, { currency: "UAH", placedAt: T_NOV, handedOverAt: `${NOV}T12:00:00Z`, waybills: [{ number: "20450000000202", weightGrams: 1800 }] }));
  // W3 — відправлено поза застосунком (зовнішній номер з Shopify, статус «Доставлено» без відправлення застосунку).
  w.set("W3", await createShipOrder(db, { currency: "UAH", country: "PL", placedAt: T_NOV, handedOverAt: null, status: "delivered", external: [{ number: "20450000000203" }] }));
  w.set("W4", await createShipOrder(db, { currency: "UAH", placedAt: T_NOV, handedOverAt: `${NOV}T12:00:00Z`, waybills: [{ number: "20450000000204", weightGrams: 900, estimate: "480.00" }] }));
  // Рахунок листопада: W1 delivery 500 + additional_service 40; W2 620 + кредит −20; W3 450 + return_delivery 300.
  const nov = doc("nov", "NOV-1", NOV, "2026-11-12T09:00:00Z", [
    { rowNumber: 2, number: "20450000000201", service: "Доставка", amount: "500.00", currency: "UAH" },
    { rowNumber: 3, number: "20450000000201", service: "Додаткова послуга", amount: "40.00", currency: "UAH" },
    { rowNumber: 4, number: "20450000000202", service: "Доставка", amount: "620.00", currency: "UAH" },
    { rowNumber: 5, number: "20450000000202", service: "Коригування", amount: "-20.00", currency: "UAH" },
    { rowNumber: 6, number: "20450000000203", service: "Доставка", amount: "450.00", currency: "UAH" },
    { rowNumber: 7, number: "20450000000203", service: "Повернення відправлення", amount: "300.00", currency: "UAH" },
  ]);
  const r2 = await importDocument(ctxAt(env, nov.importedAt), { doc: nov });
  expect(r2.save.status).toBe("saved");
}, 180_000);
afterAll(async () => {
  await env?.close();
});

describe("G15 — shipping statistics per waybill through real flows", () => {
  it("frozen forecasts are carrier_reported / country_average / owner_table as in the model", async () => {
    const snap = async (name: string) => {
      const rows = await env.handle.db.select().from(shippingForecastSnapshots).where(eq(shippingForecastSnapshots.orderId, w.get(name)!.orderId));
      return rows.map((r) => `${r.basis}|${r.amount}`);
    };
    expect(await snap("W1")).toEqual(["carrier_reported|520.00"]);
    expect(await snap("W2")).toEqual(["country_average|560.00"]);
    expect(await snap("W4")).toEqual(["carrier_reported|480.00"]);
  });

  it("loadShippingStatistics (November) = model shippingStats(G15_WAYBILLS) = §20.1", async () => {
    const page = await loadShippingStatistics(ctxAt(env, "2026-11-30T12:00:00Z"), { from: "2026-11-01", to: "2026-11-30" });
    const s = page.stats;
    const m = shippingStats(G15_WAYBILLS, { from: "2026-11-01", to: "2026-11-30", currency: "UAH", ctx: { rates: [] } });
    const e = G15_EXPECTED;
    expect(s.waybills).toBe(e.waybills);
    expect(s.withActual).toBe(e.withActual);
    expect(s.averageCost).toBe(e.averageCost);
    const de = s.byCountry.find((c) => c.country === "DE")!;
    expect({ averageCost: de.averageCost, withActual: de.withActual, waybills: de.waybills, perKg: de.perKg }).toEqual(e.DE);
    expect(s.byCountry.find((c) => c.country === "PL")!.averageCost).toBe(e.PL.averageCost);
    expect(s.forecastVsActual).toMatchObject({ forecast: e.forecast, actual: e.actual, delta: e.delta, meanAbsDeltaPct: e.meanAbsDeltaPct, overThreshold: e.overThreshold });
    expect(Object.fromEntries(Object.entries(s.forecastVsActual.byBasis).map(([k, v]) => [k, v.delta]))).toEqual(e.byBasis);
    expect(s.returns).toBe(e.returns);
    // S5d (запит K2 4): пораховані вручну порівнювані накладні й різниця за країною та «лише кредит» — справжні потоки.
    expect(Object.fromEntries(s.byCountry.map((c) => [c.country, { comparable: c.comparable, difference: c.difference, averageForecast: c.averageForecast }]))).toEqual(e.comparison);
    expect(s.creditOnly).toEqual(e.creditOnly);
    // Паритет з моделлю — кожне поле, що є в обох.
    expect({ waybills: s.waybills, withActual: s.withActual, averageCost: s.averageCost, totalCost: s.totalCost, returns: s.returns, storage: s.storage, customsDuty: s.customsDuty }).toEqual({
      waybills: m.waybills,
      withActual: m.withActual,
      averageCost: m.averageCost,
      totalCost: m.totalCost,
      returns: m.returns,
      storage: m.storage,
      customsDuty: m.customsDuty,
    });
    for (const c of s.byCountry) expect({ waybills: c.waybills, withActual: c.withActual, averageCost: c.averageCost, perKg: c.perKg, averageForecast: c.averageForecast, comparable: c.comparable, difference: c.difference }).toEqual(m.byCountry[c.country]);
    expect(s.creditOnly).toEqual(m.creditOnly);
    const { largest: _l, ...fva } = s.forecastVsActual;
    expect(fva).toEqual(m.forecastVsActual);
    // «Без накладної: 0»; сума незіставлених рядків періоду — видно (тут 0,00).
    expect(page.perOrder.withoutWaybill).toBe(0);
    expect(page.unallocated).toEqual({ amount: "0.00", entries: 0 });
    // Найбільше відхилення — W3 (+50,00, owner_table).
    expect(s.forecastVsActual.largest[0]).toMatchObject({ basis: "owner_table", delta: "50.00", forecast: "400.00", actual: "450.00" });
    // Жовтнева історія у листопад не входить.
    const oct = await loadShippingStatistics(ctxAt(env, "2026-11-30T12:00:00Z"), { from: "2026-10-01", to: "2026-10-31" });
    expect(oct.stats.withActual).toBe(3);
    expect(oct.stats.averageCost).toBe("560.00");
  });

  it("staff gets 403 (requireFinance) — no shipping money for a forged or real staff actor", async () => {
    await expect(loadShippingStatistics({ ...ctxAt(env, "2026-11-30T12:00:00Z"), actor: STAFF }, { from: "2026-11-01", to: "2026-11-30" })).rejects.toMatchObject({ name: "ForbiddenError" });
  });
});

describe("I5 (shipping statistics): the pure function equals the reference model on random sets", () => {
  it("1 000 random waybill sets (currencies with rates, missing rates, credits, returns, storage, duties)", () => {
    let seed = 20261201;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)]!;
    const types = ["delivery", "additional_service", "insurance", "other", "credit", "return_delivery", "redirect", "storage", "customs_duty"] as const;
    const bases = ["carrier_reported", "country_average", "owner_table"] as const;
    const rates = [
      { currency: "EUR", date: "2026-11-10", rate: "48.5000", source: "nbu" as const },
      { currency: "PLN", date: "2026-11-10", rate: "11.2300", source: "nbu" as const },
    ];
    const scaled: Record<string, bigint> = { EUR: 485_000_000_000n, PLN: 112_300_000_000n, UAH: 10_000_000_000n };
    for (let run = 0; run < 1000; run++) {
      const n = 1 + Math.floor(rnd() * 8);
      const ref: StatWaybill[] = [];
      const app: StatWaybillInput[] = [];
      for (let i = 0; i < n; i++) {
        const fxOn = rnd() < 0.1 ? "2026-11-11" : "2026-11-10";
        const lines = Array.from({ length: Math.floor(rnd() * 4) }, () => {
          const ct = pick(types);
          const cents = BigInt(Math.floor(rnd() * 90000) + 100) * (ct === "credit" ? -1n : 1n);
          const amount = `${cents < 0n ? "-" : ""}${(cents < 0n ? -cents : cents) / 100n}.${((cents < 0n ? -cents : cents) % 100n).toString().padStart(2, "0")}`;
          // GBP — без курсу (накладна не входить у суми, лічильник unconverted).
          return { chargeType: ct, amount, currency: pick(["UAH", "UAH", "EUR", "PLN", "GBP"]), fxOn };
        });
        const hasFc = rnd() < 0.7;
        const fc = hasFc ? { basis: pick(bases), amount: `${100 + Math.floor(rnd() * 900)}.00`, currency: pick(["UAH", "EUR"]), fxOn: "2026-11-10" } : null;
        const country = pick(["DE", "PL", "FR"]);
        const source = pick(["app", "external"] as const);
        const weight = source === "app" && rnd() < 0.8 ? 100 + Math.floor(rnd() * 3000) : null;
        ref.push({ id: `w${i}`, orderId: `o${i}`, source, country, chargeableWeightGrams: weight, recognizedOn: "2026-11-10", forecast: fc, lines });
        app.push({ key: `w${i}`, orderId: `o${i}`, orderNumber: null, source, country, chargeableWeightGrams: weight, recognizedOn: "2026-11-10", forecast: fc, lines, deliveryDays: null });
      }
      const m = shippingStats(ref, { from: "2026-11-01", to: "2026-11-30", currency: "UAH", ctx: { rates } });
      const a = computeShippingStatistics(app, {
        currency: "UAH",
        // Запасний курс (до 7 днів назад), як rateFor ядра й модель: 11.11 → курс 10.11.
        rate: (c, d) => (c === "UAH" ? scaled.UAH! : d >= "2026-11-10" && d <= "2026-11-17" ? (scaled[c] ?? null) : null),
        variance: { percent: 15, minMinor: 5000n },
      });
      const { largest: _x, ...fva } = a.forecastVsActual;
      expect({ ...fva, totals: [a.waybills, a.withActual, a.averageCost, a.totalCost, a.returns, a.storage, a.customsDuty, a.unconverted], creditOnly: a.creditOnly }, `run ${run}`).toEqual({
        ...m.forecastVsActual,
        totals: [m.waybills, m.withActual, m.averageCost, m.totalCost, m.returns, m.storage, m.customsDuty, m.unconverted],
        creditOnly: m.creditOnly,
      });
      for (const c of a.byCountry)
        expect({ waybills: c.waybills, withActual: c.withActual, averageCost: c.averageCost, perKg: c.perKg, averageForecast: c.averageForecast, comparable: c.comparable, difference: c.difference }, `run ${run} ${c.country}`).toEqual(m.byCountry[c.country]);
    }
  });
});
