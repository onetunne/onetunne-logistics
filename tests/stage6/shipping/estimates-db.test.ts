/**
 * Етап 6, WP5: «Розрахунок перевізника, не рахунок» при створенні накладної (docs/stage6-design.md §7.1, §17.5) —
 * справжній createWaybill (етап 3) з тестовим перевізником (демо) і керованою заглушкою. Перевіряє: оцінка й
 * service_code пишуться в markCreated у тій самій транзакції; пошкоджена / відсутня оцінка НІКОЛИ не робить
 * створену накладну помилкою чи дублікатом; відновлена за reference — без оцінки. Дані вигадані.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asc, eq } from "drizzle-orm";
import { orders, shipmentCostEstimates, shipments } from "~/db/schema";
import { createCarrierRegistry } from "~/integrations/carriers";
import { testCarrierReportedCost } from "~/integrations/carriers/test-carrier";
import {
  CarrierError,
  type CarrierAdapter,
  type CarrierCapabilities,
  type CarrierReportedCost,
  type CreatedShipment,
  type LookupResult,
} from "~/integrations/carriers/types";
import { validateOrderById } from "~/modules/orders/workflow.server";
import { estimateSourceFor, validReportedCost } from "~/modules/shipping-costs/estimates";
import { createWaybill, reconcileShipment } from "~/modules/shipments/waybill.server";
import type { ServiceContext } from "~/server/types";
import { createTestEnv, OWNER, STAFF, type TestEnv } from "../../helpers";

/** Заглушка «Nova Post»: створює накладну й повертає задану (зокрема пошкоджену) оцінку. */
class CostStub implements CarrierAdapter {
  readonly code = "nova_post";
  readonly displayName = "Stub Nova Post";
  readonly mode = "test" as const;
  capabilities: CarrierCapabilities = {
    rates: false,
    availability: false,
    createShipment: true,
    updateShipment: false,
    cancelShipment: true,
    documents: false,
    tracking: false,
    returns: false,
    findByReference: true,
    referenceLookupAuthoritative: false,
  };
  cost: unknown = undefined;
  mode2: "ok" | "unknown" = "ok";
  lookup: LookupResult = { found: false, authoritative: false };
  calls = 0;
  private n = 0;
  async createShipment(): Promise<CreatedShipment> {
    this.calls++;
    if (this.mode2 === "unknown") throw new CarrierError("unknown_outcome", this.code, "timeout");
    this.n++;
    const base: CreatedShipment = { carrierShipmentId: `np-${this.n}`, waybillNumber: `2045${String(Date.now()).slice(-6)}${String(this.n).padStart(4, "0")}`, trackingNumber: null, createdAt: new Date() };
    return this.cost === undefined ? base : { ...base, reportedCost: this.cost as CarrierReportedCost };
  }
  async findShipmentByReference(): Promise<LookupResult> {
    return this.lookup;
  }
  async cancelShipment() {
    return { cancelled: true };
  }
}

let env: TestEnv;
let stub: CostStub;
let stubCtx: ServiceContext;

beforeAll(async () => {
  env = await createTestEnv();
  stub = new CostStub();
  stubCtx = { ...env.ctx(STAFF), carriers: createCarrierRegistry([stub], stub.code) };
});
afterAll(async () => {
  await env.close();
});

const used = new Set<string>();
/** Наступне демо-замовлення, готове до накладної (після перевірки — «Очікує перевірки» без блокувань). */
async function ready(ctx: ServiceContext): Promise<string> {
  const rows = await env.handle.db.select({ id: orders.id }).from(orders).orderBy(asc(orders.orderNumber));
  for (const { id } of rows) {
    if (used.has(id)) continue;
    used.add(id);
    try {
      await validateOrderById({ ...ctx, actor: OWNER }, id);
    } catch {
      continue;
    }
    const [o] = await env.handle.db.select({ status: orders.status }).from(orders).where(eq(orders.id, id));
    if (o?.status === "awaiting_review") return id;
  }
  throw new Error("no demo order ready for a waybill");
}

async function estimatesOf(shipmentId: string) {
  return env.handle.db.select().from(shipmentCostEstimates).where(eq(shipmentCostEstimates.shipmentId, shipmentId));
}

describe("pure rules", () => {
  it("test carrier: 150,00 + 0,12 × chargeable grams UAH (fictional, deterministic)", () => {
    expect(testCarrierReportedCost(1200)).toEqual({ amount: "294.00", currency: "UAH", currencyAssumed: false, serviceCode: null, payer: "Sender" });
    expect(testCarrierReportedCost(1)?.amount).toBe("150.12");
    expect(testCarrierReportedCost(0)).toBeNull();
    expect(testCarrierReportedCost(Number.NaN)).toBeNull();
  });

  it("validReportedCost rejects garbage; source per carrier and mode", () => {
    expect(validReportedCost({ amount: "410", currency: "uah", currencyAssumed: true })).toEqual({ amount: "410.00", currency: "UAH", currencyAssumed: true, serviceCode: null, payer: null });
    for (const bad of [null, undefined, { amount: "-1", currency: "UAH", currencyAssumed: true }, { amount: "1,5", currency: "UAH", currencyAssumed: true }, { amount: "5", currency: "XXX1", currencyAssumed: true }, { amount: "5", currency: "", currencyAssumed: true }, { amount: "1".repeat(20), currency: "UAH", currencyAssumed: true }]) {
      expect(validReportedCost(bad as CarrierReportedCost)).toBeNull();
    }
    expect(estimateSourceFor("nova_post", "production")).toBe("nova_post_create");
    expect(estimateSourceFor("test", "demo")).toBe("demo");
    expect(estimateSourceFor("test", "production")).toBe("test_carrier");
    expect(estimateSourceFor("nova_global", "production")).toBeNull();
  });
});

describe("markCreated writes the carrier estimate (§7.1)", () => {
  it("demo test carrier: estimate (source demo, UAH, payer Sender, chargeable weight) is written in the creation transaction", async () => {
    const ctx = env.ctx(STAFF);
    const id = await ready(ctx);
    const r = await createWaybill(ctx, id);
    expect(r.kind).toBe("created");
    if (r.kind !== "created") return;
    const [row] = await estimatesOf(r.shipment.id);
    expect(row).toBeDefined();
    expect(row!.kind).toBe("carrier_reported");
    expect(row!.source).toBe("demo");
    expect(row!.currency.trim()).toBe("UAH");
    expect(row!.currencyAssumed).toBe(false);
    expect(row!.payer).toBe("Sender");
    expect(row!.chargeableWeightGrams).toBe(r.shipment.chargeableWeightGrams);
    expect(row!.amount).toBe(testCarrierReportedCost(r.shipment.chargeableWeightGrams!)!.amount);
    // Повтор — та сама накладна, другої оцінки немає.
    const again = await createWaybill(ctx, id);
    expect(again.kind).toBe("already_exists");
    expect(await estimatesOf(r.shipment.id)).toHaveLength(1);
  });

  it("Nova Post-like stub: estimate with currency_assumed and service_code is written; shipments.service_code set", async () => {
    stub.cost = { amount: "410.00", currency: "UAH", currencyAssumed: true, serviceCode: "economy", payer: "Recipient" };
    const id = await ready(stubCtx);
    const r = await createWaybill(stubCtx, id);
    expect(r.kind).toBe("created");
    if (r.kind !== "created") return;
    const [row] = await estimatesOf(r.shipment.id);
    expect(row).toMatchObject({ amount: "410.00", currencyAssumed: true, source: "nova_post_create", serviceCode: "economy", payer: "Recipient" });
    const [s] = await env.handle.db.select().from(shipments).where(eq(shipments.id, r.shipment.id));
    expect(s!.serviceCode).toBe("economy");
    expect(s!.status).toBe("created");
  });

  it("garbage estimate (bad values or a throwing getter) never fails or duplicates the waybill", async () => {
    const garbage: unknown[] = [
      // Інші пошкоджені значення (від'ємні, кома, валюта) — у чистому тесті validReportedCost вище.
      { amount: "abc", currency: "UAH", currencyAssumed: true },
      "not an object",
      {
        get amount(): string {
          throw new Error("hostile");
        },
        currency: "UAH",
        currencyAssumed: true,
      },
    ];
    for (let i = 0; i < garbage.length; i++) {
      stub.cost = garbage[i];
      const before = stub.calls;
      const id = await ready(stubCtx);
      const r = await createWaybill(stubCtx, id);
      expect(r.kind, `case ${i}`).toBe("created");
      if (r.kind !== "created") continue;
      expect(stub.calls - before, "exactly one carrier call").toBe(1);
      const rows = await env.handle.db.select().from(shipments).where(eq(shipments.orderId, id));
      expect(rows.filter((x) => x.status === "created")).toHaveLength(1);
      expect(await estimatesOf(r.shipment.id)).toHaveLength(0);
    }
  });

  it("a recovered (reconciled by reference) waybill gets NO carrier_reported estimate", async () => {
    stub.cost = { amount: "300.00", currency: "UAH", currencyAssumed: true };
    stub.mode2 = "unknown";
    const id = await ready(stubCtx);
    const r = await createWaybill(stubCtx, id);
    expect(r.kind).not.toBe("created");
    const [pending] = await env.handle.db.select().from(shipments).where(eq(shipments.orderId, id));
    stub.lookup = {
      found: true,
      cancelled: false,
      shipment: { carrierShipmentId: "np-rec", waybillNumber: "20459999000001", trackingNumber: null, createdAt: new Date(), reportedCost: { amount: "300.00", currency: "UAH", currencyAssumed: true } },
    };
    stub.mode2 = "ok";
    const rec = await reconcileShipment(stubCtx, pending!.id);
    expect(rec.kind).toBe("recovered");
    expect(await estimatesOf(pending!.id)).toHaveLength(0);
  });
});
