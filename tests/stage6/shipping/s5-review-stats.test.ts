/**
 * Етап 6, крок S5 (пакет P2): регресії незалежного фінального огляду статистики доставки (docs/stage6-design.md §7.7).
 * - R4-10: «Різниця» за країною — лише за накладними, що мають І прогноз, І факт (як «Прогноз vs факт»); накладні, за
 *   які платить отримувач (платник Recipient / позначка «Платить отримувач»), — без прогнозу;
 * - R4-17: накладна лише з кредитом — не «фактична накладна з від'ємною вартістю», окремий лічильник.
 * Чиста функція + справжній сервіс loadShippingStatistics (PGlite, справжній імпорт і WP4). Дані вигадані.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { orderFinance, shipmentCostEstimates } from "~/db/schema";
import { computeShippingStatistics, type StatWaybillInput } from "~/modules/shipping-costs/stats";
import { loadShippingStatistics } from "~/modules/shipping-costs/stats.server";
import { shippingStats, type StatWaybill } from "../reference/model";
import type { RefCarrierDocument } from "../reference/model";
import type { TestEnv } from "../../helpers";
import { createShipOrder, ctxAt, importDocument, openImportEnv } from "../import/helpers";

const D = "2026-11-10";
const opts = { currency: "UAH", rate: (c: string) => (c === "UAH" ? 10_000_000_000n : null), variance: { percent: 15, minMinor: 5000n } };
const wb = (key: string, country: string, forecast: string | null, lines: StatWaybillInput["lines"]): StatWaybillInput => ({
  key,
  orderId: `o-${key}`,
  orderNumber: null,
  source: "app",
  country,
  chargeableWeightGrams: null,
  recognizedOn: D,
  forecast: forecast === null ? null : { basis: "carrier_reported", amount: forecast, currency: "UAH", fxOn: D },
  lines,
  deliveryDays: null,
});
const line = (amount: string, chargeType: StatWaybillInput["lines"][number]["chargeType"] = "delivery") => ({ chargeType, amount, currency: "UAH", fxOn: D });
const asRef = (w: StatWaybillInput): StatWaybill => ({ id: w.key, orderId: w.orderId, source: w.source, country: w.country ?? "—", chargeableWeightGrams: w.chargeableWeightGrams, recognizedOn: w.recognizedOn, forecast: w.forecast, lines: w.lines });

describe("R4-10: the per-country difference compares the same waybills (pure function = reference model)", () => {
  it("reviewer case: A forecast 400 / actual 600, B forecast 800 not invoiced → difference +200,00 over 1 waybill (was 0,00)", () => {
    const ws = [wb("A", "DE", "400.00", [line("600.00")]), wb("B", "DE", "800.00", [])];
    const s = computeShippingStatistics(ws, opts);
    const de = s.byCountry.find((c) => c.country === "DE")!;
    expect(de).toMatchObject({ averageCost: "600.00", averageForecast: "600.00", comparable: 1, difference: "200.00" });
    expect(s.forecastVsActual.delta).toBe("200.00");
    const m = shippingStats(ws.map(asRef), { from: D, to: D, currency: "UAH", ctx: { rates: [] } });
    expect(m.byCountry.DE).toMatchObject({ comparable: 1, difference: "200.00", averageForecast: "600.00" });
  });

  it("no waybill with both a forecast and an actual → no difference (null), not 0", () => {
    const s = computeShippingStatistics([wb("A", "DE", null, [line("600.00")]), wb("B", "DE", "800.00", [])], opts);
    expect(s.byCountry[0]).toMatchObject({ comparable: 0, difference: null, averageCost: "600.00", averageForecast: "800.00" });
  });
});

describe("R4-17: a waybill with only a credit line is not an actual waybill", () => {
  it("credit −50,00 only → not in withActual / average; counted in creditOnly (pure = model)", () => {
    const ws = [wb("A", "DE", null, [line("500.00")]), wb("C", "DE", "300.00", [line("-50.00", "credit")])];
    const s = computeShippingStatistics(ws, opts);
    expect(s).toMatchObject({ withActual: 1, averageCost: "500.00", totalCost: "500.00", creditOnly: { waybills: 1, amount: "-50.00" } });
    expect(s.byCountry[0]).toMatchObject({ withActual: 1, averageCost: "500.00", comparable: 0, difference: null });
    expect(s.forecastVsActual.count).toBe(0);
    const m = shippingStats(ws.map(asRef), { from: D, to: D, currency: "UAH", ctx: { rates: [] } });
    expect([m.withActual, m.averageCost, m.creditOnly]).toEqual([1, "500.00", { waybills: 1, amount: "-50.00" }]);
  });

  it("a charge plus its credit is still one actual waybill (net cost)", () => {
    const s = computeShippingStatistics([wb("A", "DE", "400.00", [line("500.00"), line("-50.00", "credit")])], opts);
    expect(s).toMatchObject({ withActual: 1, averageCost: "450.00", creditOnly: { waybills: 0, amount: "0.00" } });
  });
});

describe("loadShippingStatistics: recipient-paid waybills have no forecast; credit-only waybills apart (real flows)", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await openImportEnv();
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });

  it("DE: forecast average over shop-paid waybills only; difference over the invoiced one; PL credit-only waybill not «actual»", async () => {
    const db = env.handle.db;
    const at = `${D}T12:00:00Z`;
    const mk = (n: string, estimate: string, country = "DE") => createShipOrder(db, { currency: "UAH", country, placedAt: `${D}T08:00:00Z`, handedOverAt: at, waybills: [{ number: n, weightGrams: 1000, estimate }] });
    const a = await mk("20450000009601", "400.00");
    const b = await mk("20450000009602", "800.00");
    const c = await mk("20450000009603", "900.00");
    await mk("20450000009604", "800.00");
    const e = await mk("20450000009605", "300.00", "PL");
    // B — платник Recipient у розрахунку перевізника; C — позначка власника «Платить отримувач».
    await db.update(shipmentCostEstimates).set({ payer: "Recipient" }).where(eq(shipmentCostEstimates.shipmentId, b.shipmentIds[0]!));
    await db.update(orderFinance).set({ overrides: { recipient_pays: { at: at, by: "owner" } } }).where(eq(orderFinance.orderId, c.orderId));
    const inv: RefCarrierDocument = {
      id: "S5-ST",
      carrier: "nova_post",
      accountRef: "",
      invoiceNumber: "S5-ST",
      kind: "invoice",
      sha256: "",
      invoiceDate: "2026-11-20",
      total: null,
      importedAt: "2026-11-21T09:00:00Z",
      rows: [
        { rowNumber: 2, number: "20450000009601", service: "Доставка", amount: "600.00", currency: "UAH", chargeDate: D },
        { rowNumber: 3, number: "20450000009605", service: "Коригування", amount: "-50.00", currency: "UAH", chargeDate: D },
      ],
    };
    const r = await importDocument(ctxAt(env, inv.importedAt), { doc: inv });
    expect(r.save.status).toBe("saved");
    const page = await loadShippingStatistics(ctxAt(env, "2026-11-30T12:00:00Z"), { from: "2026-11-01", to: "2026-11-30" });
    const de = page.stats.byCountry.find((x) => x.country === "DE")!;
    // Прогнози A 400 і D 800 (B — Recipient, C — «Платить отримувач» не входять): середній 600, а не 725.
    expect(de).toMatchObject({ waybills: 4, withActual: 1, averageCost: "600.00", averageForecast: "600.00", comparable: 1, difference: "200.00" });
    const pl = page.stats.byCountry.find((x) => x.country === "PL")!;
    expect(pl).toMatchObject({ waybills: 1, withActual: 0, averageCost: null, comparable: 0, difference: null });
    expect(page.stats).toMatchObject({ withActual: 1, averageCost: "600.00", creditOnly: { waybills: 1, amount: "-50.00" } });
    expect(a.orderId).not.toBe(e.orderId);
  });
});
