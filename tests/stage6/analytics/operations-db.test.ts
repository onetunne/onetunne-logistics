/**
 * Етап 6, WP8: вкладки «Доставка» (логістика за країнами поверх статистики WP5) і «Ефективність автоматизації» (§12.2) —
 * сервіси над базою: замовлення, визнані за СПРАВЖНІМ syncOrderFinance (WP4), відправлення застосунку з передачею,
 * доставкою й подіями відстеження (вигадані коди), зміни замовлень (автовиправлення / ручні), проблеми. Обмеження
 * (терміни — лише відправлення застосунку з датами) — у полях результату. Дані вигадані. PGlite; TEST_DATABASE_URL — PG.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { issues, orderChanges, shipmentTrackingEvents, shipments } from "~/db/schema";
import { loadAutomationStats, loadLogistics } from "~/modules/finance-analytics/operations.server";
import { OWNER, STAFF, type TestEnv } from "../../helpers";
import { G9_RATES } from "../reference/golden/rates";
import { createShipOrder, ctxAt, insertRefRates, openImportEnv } from "../import/helpers";

let env: TestEnv;
const NOW = "2026-11-20T09:00:00Z";
const ids: Record<string, string> = {};

beforeAll(async () => {
  env = await openImportEnv();
  const db = env.handle.db;
  await insertRefRates(db, G9_RATES);
  // DE-1: передано 02.11, доставлено 05.11 (3 дні), митниця 1,5 доби.
  const a = await createShipOrder(db, { placedAt: "2026-11-01T08:00:00Z", handedOverAt: "2026-11-02T09:00:00Z", country: "DE", waybills: [{ number: "20450000000901" }] });
  await db.update(shipments).set({ deliveredAt: new Date("2026-11-05T10:00:00Z"), trackingStatus: "delivered" }).where(eq(shipments.id, a.shipmentIds[0]!));
  await db.insert(shipmentTrackingEvents).values([
    { shipmentId: a.shipmentIds[0]!, status: "customs", code: "C1", occurredAt: new Date("2026-11-03T00:00:00Z") },
    { shipmentId: a.shipmentIds[0]!, status: "customs", code: "C2", occurredAt: new Date("2026-11-04T12:00:00Z") },
  ]);
  // DE-2: передано 03.11, доставлено 10.11 (7 днів), невдала спроба.
  const b = await createShipOrder(db, { placedAt: "2026-11-02T08:00:00Z", handedOverAt: "2026-11-03T09:00:00Z", country: "DE", waybills: [{ number: "20450000000902" }] });
  await db.update(shipments).set({ deliveredAt: new Date("2026-11-10T10:00:00Z"), trackingStatus: "delivered" }).where(eq(shipments.id, b.shipmentIds[0]!));
  await db.insert(shipmentTrackingEvents).values({ shipmentId: b.shipmentIds[0]!, status: "failed_attempt", code: "F1", occurredAt: new Date("2026-11-08T00:00:00Z") });
  // PL: втрачено (код Nova Post 117).
  const c = await createShipOrder(db, { placedAt: "2026-11-03T08:00:00Z", handedOverAt: "2026-11-04T09:00:00Z", country: "PL", waybills: [{ number: "20450000000903" }] });
  await db.insert(shipmentTrackingEvents).values({ shipmentId: c.shipmentIds[0]!, status: "in_transit", code: "117", occurredAt: new Date("2026-11-09T00:00:00Z") });
  // Не передано (не визнано) — поза вкладкою.
  const d = await createShipOrder(db, { placedAt: "2026-11-05T08:00:00Z", handedOverAt: null, country: "PL", waybills: [{ number: "20450000000904" }] });
  Object.assign(ids, { a: a.orderId, b: b.orderId, c: c.orderId, d: d.orderId });
  // Автоматизація: A — автовиправлення без ручних змін; B — ручна зміна; D — проблема.
  await db.insert(orderChanges).values([
    { orderId: a.orderId, field: "shipPhone", oldValue: "1", newValue: "2", source: "auto_fix", actorId: "system" },
    { orderId: b.orderId, field: "shipCity", oldValue: "x", newValue: "y", source: "manual", actorId: "test-staff" },
  ] as never);
  await db.insert(issues).values({ orderId: d.orderId, code: "PHONE_INVALID", severity: "error", fingerprint: `fp-${d.orderId}` } as never);
});
afterAll(async () => env.close());

describe("delivery tab: logistics by country (WP5 statistics + tracking)", () => {
  it("counts delivered / problem / lost per country, average and median days, customs delay; only handed-over app shipments", async () => {
    const r = await loadLogistics(ctxAt(env, NOW), { from: "2026-11-01", to: "2026-11-30", currency: "UAH" });
    const de = r.byCountry.find((x) => x.country === "DE")!;
    const pl = r.byCountry.find((x) => x.country === "PL")!;
    expect(de).toMatchObject({ tracked: 2, delivered: 2, deliveredPct: "100.0", problem: 1, problemPct: "50.0", lost: 0, averageDays: "5.0", medianDays: "5.0", deliveredWithDates: 2, customsDelayDays: "1.5", customsShipments: 1 });
    expect(pl).toMatchObject({ tracked: 1, delivered: 0, lost: 1, averageDays: null, medianDays: null, customsDelayDays: null });
    expect(r.totals).toMatchObject({ tracked: 3, delivered: 2, lost: 1, problem: 1 });
    expect(r.stats).toBeDefined();
  });
  it("staff are refused", async () => {
    await expect(loadLogistics(ctxAt(env, NOW, "production", STAFF), { from: "2026-11-01", to: "2026-11-30", currency: "UAH" })).rejects.toMatchObject({ status: 403 });
  });
});

describe("automation efficiency (orders placed in the period)", () => {
  it("share with auto-fixes, share of waybill orders without manual changes, issues per 100 orders", async () => {
    const r = await loadAutomationStats(ctxAt(env, NOW, "production", OWNER), { from: "2026-11-01", to: "2026-11-30" });
    expect(r).toMatchObject({ orders: 4, withAutoFixes: 1, autoFixesPct: "25.0", withWaybill: 4, withoutManualChanges: 3, withoutManualPct: "75.0", issues: 1, issuesPer100: "25.0" });
    const none = await loadAutomationStats(ctxAt(env, NOW), { from: "2026-10-01", to: "2026-10-31" });
    expect(none).toMatchObject({ orders: 0, autoFixesPct: null, withoutManualPct: null, issuesPer100: null });
  });
});
