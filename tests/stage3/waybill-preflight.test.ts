/**
 * «Перевірка перед створенням накладної» (preflightWaybill): ті самі умови, що й createWaybill, але без запису в базу
 * й без звернення до перевізника. Демо (тестовий перевізник), вигадані дані.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { orders, shipments } from "~/db/schema";
import { ForbiddenError, makeActor } from "~/domain/permissions";
import { validateOrderById } from "~/modules/orders/workflow.server";
import { loadSettings, updateSetting } from "~/modules/settings/settings.server";
import { preflightWaybill, PREFLIGHT_CHECKS } from "~/modules/shipments/preflight.server";
import { ACTIVE_SHIPMENT_STATUSES } from "~/modules/shipments/waybill.server";
import { OWNER, createTestEnv, type TestEnv } from "../helpers";

let env: TestEnv;
let readyOrderId: string;
let withShipmentId: string;

beforeAll(async () => {
  env = await createTestEnv();
  const db = env.handle.db;
  const active = await db.select({ orderId: shipments.orderId }).from(shipments).where(inArray(shipments.status, [...ACTIVE_SHIPMENT_STATUSES]));
  const busy = new Set(active.map((r) => r.orderId));
  // Демо-замовлення приходять як «Оплачено» — спершу звичайна перевірка даних (як кнопкою «Перевірити»).
  for (const r of await db.select({ id: orders.id }).from(orders).where(eq(orders.status, "paid"))) {
    await validateOrderById(env.ctx(), r.id);
  }
  const rows = await db.select({ id: orders.id, status: orders.status }).from(orders);
  const candidates = rows.filter((r) => r.status === "awaiting_review" && !busy.has(r.id));
  // Перше замовлення «Очікує перевірки», яке проходить усі перевірки (у демо є й навмисно проблемні).
  for (const c of candidates) {
    const p = await preflightWaybill(env.ctx(), c.id);
    if (p?.ready) {
      readyOrderId = c.id;
      break;
    }
  }
  withShipmentId = [...busy][0]!;
});
afterAll(async () => {
  await env.close();
});

describe("preflightWaybill", () => {
  it("demo order ready for a waybill: all checks pass, summary without recipient personal data", async () => {
    expect(readyOrderId, "demo data must contain an order ready for a waybill").toBeTruthy();
    const p = (await preflightWaybill(env.ctx(), readyOrderId))!;
    expect(p.ready).toBe(true);
    // Тестовий перевізник: без перевірки відділення Nova Post і «лише справжніх даних» (демо), з правилами перевізника.
    expect(p.checks.map((c) => c.key)).toEqual(PREFLIGHT_CHECKS.filter((k) => k !== "division" && k !== "realData"));
    expect(p.carrier).toMatchObject({ mode: "test", canCreate: true, canValidate: true });
    expect(p.carrierProblems).toEqual([]);
    // Довідник мита й договір — правила Nova Post: тестового перевізника вони не стосуються.
    expect(p.notices).toEqual([]);
    expect(p.summary).not.toBeNull();
    expect(p.summary!.customs).toMatchObject({ payer: null });
    expect(p.summary!.chargeableWeightGrams).toBeGreaterThan(0);
    // Лише країна, місто й номер будинку одержувача — без імені, телефону, вулиці.
    const json = JSON.stringify(p);
    const [order] = await env.handle.db.select().from(orders).where(eq(orders.id, readyOrderId));
    for (const pii of [order!.shipPhone, order!.email, order!.shipAddress1, order!.shipLastName].filter((v): v is string => Boolean(v && v.length > 3))) {
      expect(json).not.toContain(pii);
    }
  });

  it("the house number and the flat of address line 1 are listed separately, without the street", async () => {
    const [order] = await env.handle.db.select().from(orders).where(eq(orders.id, readyOrderId));
    const lineOf = async (shipAddress1: string, shipCountryCode: string) => {
      await env.handle.db.update(orders).set({ shipAddress1, shipCountryCode }).where(eq(orders.id, readyOrderId));
      const { summary } = (await preflightWaybill(env.ctx(), readyOrderId))!;
      return [summary!.recipientBuilding, summary!.recipientUnit];
    };
    try {
      expect(await lineOf("Flat 3, 12 High Street", "GB")).toEqual(["12", "Flat 3"]);
      expect(await lineOf("Hauptstr. 12", "DE")).toEqual(["12", null]);
      expect(await lineOf("3 Oak House, 12 High Street", "GB")).toEqual([null, null]);
    } finally {
      await env.handle.db.update(orders).set({ shipAddress1: order!.shipAddress1, shipCountryCode: order!.shipCountryCode }).where(eq(orders.id, readyOrderId));
    }
  });

  it("nothing is written and nothing is sent: shipments unchanged", async () => {
    const before = await env.handle.db.select({ id: shipments.id }).from(shipments);
    await preflightWaybill(env.ctx(), readyOrderId);
    await preflightWaybill(env.ctx(), readyOrderId);
    const after = await env.handle.db.select({ id: shipments.id }).from(shipments);
    expect(after.length).toBe(before.length);
  });

  it("missing sender data fails the sender check (and the carrier rule check) without throwing", async () => {
    const { values, versions } = await loadSettings(env.handle.db);
    const original = values.shipper;
    await updateSetting(env.handle.db, OWNER, "shipper", { ...original, phone: "" }, versions.shipper);
    try {
      const p = (await preflightWaybill(env.ctx(), readyOrderId))!;
      expect(p.ready).toBe(false);
      expect(p.checks.find((c) => c.key === "shipper")).toEqual({ key: "shipper", ok: false, params: { fields: "phone" } });
      expect(p.carrierProblems.some((x) => x.field === "shipper.phone")).toBe(true);
    } finally {
      const now = await loadSettings(env.handle.db);
      await updateSetting(env.handle.db, OWNER, "shipper", original, now.versions.shipper);
    }
  });

  it("an order that needs correction fails the status and validation checks", async () => {
    const [bad] = await env.handle.db.select({ id: orders.id }).from(orders).where(eq(orders.status, "needs_correction")).limit(1);
    expect(bad, "demo data must contain an order that needs correction").toBeTruthy();
    const p = (await preflightWaybill(env.ctx(), bad!.id))!;
    expect(p.ready).toBe(false);
    expect(p.checks.find((c) => c.key === "status")).toMatchObject({ ok: false, params: { status: "needs_correction" } });
    expect(p.checks.find((c) => c.key === "validation")?.ok).toBe(false);
  });

  it("an order with an active waybill has nothing to check; permission waybills.create is required", async () => {
    expect(await preflightWaybill(env.ctx(), withShipmentId)).toBeNull();
    const viewer = makeActor({ id: "viewer", displayName: "Viewer", role: "staff", overrides: { revoke: ["waybills.create"] } });
    await expect(preflightWaybill(env.ctx(viewer), readyOrderId)).rejects.toBeInstanceOf(ForbiddenError);
  });
});
