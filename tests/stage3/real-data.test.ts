/**
 * «У накладній — лише справжні дані» (рішення власника 2026-12-19, app/modules/shipments/real-data.ts): справжній
 * перевізник (mode "live") не отримує шаблонної упаковки, невідомої ваги тари, порожнього митного опису чи
 * непідтвердженого номера виробника для ЄС. Перевірка — до запису «creating» і до скасування старої накладної
 * (переоформлення); демо-перевізник («test») не обмежується. Усі дані вигадані, перевізник — заглушка без мережі.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { packagingMaterials, productVariants, orderLineItems, shipments } from "~/db/schema";
import { makeT } from "~/i18n";
import { localizeParams } from "~/i18n/localize";
import { createCarrierRegistry } from "~/integrations/carriers";
import type { CarrierAdapter, CarrierCapabilities, CreateShipmentRequest, CreatedShipment, LookupResult } from "~/integrations/carriers/types";
import { blockedReasonText } from "~/modules/messenger/orders/present";
import { validateOrderById } from "~/modules/orders/workflow.server";
import { preflightWaybill } from "~/modules/shipments/preflight.server";
import {
  parseSubstituteDataParam,
  requiresRealData,
  substituteDataParams,
  substituteDataProblems,
  SUBSTITUTE_DATA_CODES,
  type RealDataInput,
} from "~/modules/shipments/real-data";
import { reissueWaybill } from "~/modules/shipments/reissue.server";
import { createWaybill, findActiveShipment } from "~/modules/shipments/waybill.server";
import { loadSettings, updateSetting } from "~/modules/settings/settings.server";
import type { ServiceContext } from "~/server/types";
import { createTestEnv, OWNER, type TestEnv } from "../helpers";
import { confirmManufacturer, giveRealWaybillData, readCabinet } from "../helpers/real-waybill-data";

class LiveCarrier implements CarrierAdapter {
  readonly code = "live_rd";
  readonly displayName = "Live carrier";
  readonly mode = "live" as const;
  capabilities: CarrierCapabilities = {
    rates: false,
    availability: false,
    createShipment: true,
    updateShipment: false,
    cancelShipment: true,
    documents: false,
    tracking: false,
    returns: false,
    findByReference: false,
    referenceLookupAuthoritative: false,
  };
  requests: CreateShipmentRequest[] = [];
  cancelCalls: string[] = [];
  private n = 0;
  async createShipment(req: CreateShipmentRequest): Promise<CreatedShipment> {
    this.requests.push(req);
    this.n++;
    return { carrierShipmentId: `rd-${this.n}`, waybillNumber: `RD${String(this.n).padStart(10, "0")}`, trackingNumber: null, createdAt: new Date() };
  }
  async findShipmentByReference(): Promise<LookupResult> {
    return { found: false, authoritative: false };
  }
  async cancelShipment(number: string) {
    this.cancelCalls.push(number);
    return { cancelled: true };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Чиста перевірка
// ---------------------------------------------------------------------------------------------------------------

const party = (countryCode: string, company: string | null = null) => ({
  name: "Test",
  company,
  phone: "+380501234567",
  email: null,
  address: { countryCode, city: "City", postalCode: null, province: null, address1: "Street 1", address2: null },
});

const real: RealDataInput = {
  sender: party("UA", "Test Shop LLC"),
  recipient: party("DE"),
  customs: null,
  customsItems: [
    { sku: "A-1", description: "Mirror", material: "Steel", hsCode: "8714100000", countryOfOrigin: "UA", quantity: 1, weightGrams: 100, unitValue: { amount: "10.00", currency: "EUR" }, merchantProductId: "A-1", manufacturerProductId: "A-1" },
  ],
  parcelSource: "manual_box",
  parcelWeightSource: "computed",
  parcelTareSource: "box",
};

describe("substituteDataProblems (pure)", () => {
  it("real data: no problems; only the live carrier is checked", () => {
    expect(substituteDataProblems(real)).toEqual([]);
    expect(requiresRealData({ mode: "live" })).toBe(true);
    expect(requiresRealData({ mode: "test" })).toBe(false);
  });

  it("names every substitute, in a fixed order", () => {
    expect(substituteDataProblems({ ...real, parcelSource: "default_package", parcelTareSource: "template" })).toEqual(["parcel_template", "parcel_tare_unknown"]);
    // Зважена посилка вже містить справжню вагу упаковки — шаблонні лише габарити.
    expect(substituteDataProblems({ ...real, parcelSource: "default_package", parcelTareSource: "template", parcelWeightSource: "manual" })).toEqual(["parcel_template"]);
    expect(substituteDataProblems({ ...real, parcelSource: "manual_box_default_dims" })).toEqual(["parcel_box_without_dimensions"]);
    // Вага товару в Shopify — вага запакованого товару: незаповнена вага коробки накладну не блокує.
    expect(substituteDataProblems({ ...real, parcelTareSource: "box_unknown" })).toEqual([]);
    expect(substituteDataProblems({ ...real, parcelSource: "manual", parcelTareSource: "template", parcelWeightSource: "manual" })).toEqual([]);
    const item = real.customsItems[0]!;
    expect(substituteDataProblems({ ...real, customsItems: [{ ...item, description: "  " }] })).toEqual(["customs_description_missing"]);
    // Без матеріалу Nova Post підставила б власне значення (не дані власника) — так само заборонено.
    expect(substituteDataProblems({ ...real, customsItems: [{ ...item, material: null }] })).toEqual(["customs_material_missing"]);
    expect(substituteDataProblems({ ...real, customsItems: [{ ...item, material: " " }] })).toEqual(["customs_material_missing"]);
    // Лише місцева назва матеріалу без англійської — англійське поле перевізник заповнив би сам.
    expect(substituteDataProblems({ ...real, customsItems: [{ ...item, material: null, materialLocal: "сталь" }] })).toEqual(["customs_material_missing"]);
    expect(substituteDataProblems({ ...real, customsItems: [{ ...item, manufacturerProductId: null }] })).toEqual(["manufacturer_unconfirmed"]);
    const all = substituteDataProblems({
      ...real,
      parcelSource: "default_package",
      parcelTareSource: "template",
      customsItems: [{ ...item, description: "", material: "", manufacturerProductId: null }],
    });
    expect(all).toEqual(SUBSTITUTE_DATA_CODES.filter((c) => c !== "parcel_box_without_dimensions"));
  });

  it("the manufacturer number is required only where EU customs require it (same rule as the Nova Post request)", () => {
    const noNsPid = [{ ...real.customsItems[0]!, manufacturerProductId: null }];
    // Поза ЄС — не потрібен.
    expect(substituteDataProblems({ ...real, recipient: party("GB"), customsItems: noNsPid })).toEqual([]);
    expect(substituteDataProblems({ ...real, recipient: party("US"), customsItems: noNsPid })).toEqual([]);
    // Відправник-приватна особа без продажу — не потрібен; з причиною «продаж» — потрібен.
    expect(substituteDataProblems({ ...real, sender: party("UA"), customsItems: noNsPid })).toEqual([]);
    expect(
      substituteDataProblems({
        ...real,
        sender: party("UA"),
        customs: { incoterm: "DAP", exportReason: "sale", invoiceType: "commercial", invoiceNumber: "X", invoiceDate: "2026-12-19", totalValue: { amount: "10.00", currency: "EUR" } } as never,
        customsItems: noNsPid,
      }),
    ).toEqual(["manufacturer_unconfirmed"]);
  });

  it("params round-trip and are localized for the owner (uk/en), unknown codes are dropped", () => {
    const params = substituteDataParams(["parcel_template", "manufacturer_unconfirmed"]);
    expect(params).toEqual({ substitutes: "parcel_template,manufacturer_unconfirmed" });
    expect(parseSubstituteDataParam(`${params.substitutes},bogus`)).toEqual(["parcel_template", "manufacturer_unconfirmed"]);
    expect(parseSubstituteDataParam(42)).toEqual([]);
    const uk = localizeParams(params, makeT("uk"), "uk")!.substitutes as string;
    expect(uk).toMatch(/коробку не вибрано/);
    expect(uk).toMatch(/Митні документи/);
    expect(uk).not.toMatch(/parcel_template/);
    const en = localizeParams(params, makeT("en"), "en")!.substitutes as string;
    expect(en).toMatch(/no box is selected/);
    const bot = blockedReasonText(makeT("uk"), "uk", { role: "staff" }, "substitute_data", params);
    expect(bot).toMatch(/^Накладну не створено/);
    expect(bot).toMatch(/коробку не вибрано/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Створення, перевірка перед створенням і переоформлення
// ---------------------------------------------------------------------------------------------------------------

describe("createWaybill / preflight / reissue with a live carrier", () => {
  let env: TestEnv;
  let carrier: LiveCarrier;
  let ctx: ServiceContext;

  beforeAll(async () => {
    env = await createTestEnv();
    carrier = new LiveCarrier();
    ctx = { ...env.ctx(OWNER), carriers: createCarrierRegistry([carrier], carrier.code) };
    // Справжній перевізник: без щойно прочитаного кабінету відмова була б раніше (duplicate_check_unavailable).
    await readCabinet(ctx);
  });
  afterAll(async () => {
    await env?.close();
  });

  it("a template package is never sent: blocked before any record or carrier call; the preflight names it", async () => {
    const id = await env.orderId("#1001"); // DE, товари без габаритів → типова (шаблонна) упаковка
    await validateOrderById(ctx, id);
    const p = await preflightWaybill(ctx, id);
    expect(p?.checks.find((c) => c.key === "realData")).toEqual({
      key: "realData",
      ok: false,
      params: { substitutes: "parcel_template,parcel_tare_unknown,manufacturer_unconfirmed" },
    });
    expect(p?.ready).toBe(false);
    const r = await createWaybill(ctx, id);
    expect(r).toEqual({ kind: "blocked", reason: "substitute_data", params: { substitutes: "parcel_template,parcel_tare_unknown,manufacturer_unconfirmed" } });
    expect(carrier.requests).toHaveLength(0);
    expect(await env.handle.db.select().from(shipments).where(eq(shipments.orderId, id))).toEqual([]);
  });

  it("with a chosen box (dimensions and tare) and the manufacturer confirmation the same order gets a waybill", async () => {
    const id = await env.orderId("#1001");
    await giveRealWaybillData(env, id);
    const p = await preflightWaybill(ctx, id);
    expect(p?.checks.find((c) => c.key === "realData")).toMatchObject({ ok: true });
    const r = await createWaybill(ctx, id);
    expect(r.kind).toBe("created");
    const sent = carrier.requests.at(-1)!;
    const [box] = await env.handle.db.select().from(packagingMaterials).where(eq(packagingMaterials.code, "box_m"));
    // Габарити — внутрішні габарити коробки (см угору), тара — її вага; номер виробника = номер товару.
    expect(sent.parcels[0]!.lengthCm).toBe(Math.ceil(box!.innerLengthMm! / 10));
    expect(sent.customsItems.every((i) => i.description.trim() !== "" && i.manufacturerProductId === i.merchantProductId)).toBe(true);
  });

  it("re-issue checks real data BEFORE cancelling: nothing is cancelled when the new waybill would need substitutes", async () => {
    const id = await env.orderId("#1001");
    const active = (await findActiveShipment(env.handle.db, id))!;
    const { values, versions } = await loadSettings(env.handle.db);
    expect((await updateSetting(env.handle.db, OWNER, "customs", { ...values.customs, manufacturerConfirmed: false }, versions.customs)).ok).toBe(true);
    try {
      const r = await reissueWaybill(ctx, active.id);
      expect(r).toEqual({ kind: "not_started", reason: "substitute_data", params: { substitutes: "manufacturer_unconfirmed" } });
      expect(carrier.cancelCalls).toEqual([]);
      expect((await findActiveShipment(env.handle.db, id))?.id).toBe(active.id);
    } finally {
      await confirmManufacturer(env);
    }
    const again = await reissueWaybill(ctx, active.id);
    expect(again.kind).toBe("reissued");
  });

  it("a product without its own English customs description: validation stops it (no default description any more)", async () => {
    const id = await env.orderId("#1002"); // PL
    await validateOrderById(ctx, id);
    await giveRealWaybillData(env, id);
    const [line] = await env.handle.db.select({ variantId: orderLineItems.variantId }).from(orderLineItems).where(eq(orderLineItems.orderId, id)).limit(1);
    await env.handle.db.update(productVariants).set({ customsDescription: null }).where(eq(productVariants.id, line!.variantId!));
    const r = await createWaybill(ctx, id);
    expect(r).toMatchObject({ kind: "blocked", reason: "validation" });
    expect(carrier.requests.filter((q) => q.orderNumber === "#1002")).toHaveLength(0);
    expect(await env.handle.db.select().from(shipments).where(and(eq(shipments.orderId, id), eq(shipments.carrierCode, carrier.code)))).toEqual([]);
  });

  it("a product without material: blocked before any record or carrier call (Nova Post would substitute its own value)", async () => {
    const id = await env.orderId("#1009"); // чисте замовлення, країна без індексів
    await validateOrderById(ctx, id);
    await giveRealWaybillData(env, id);
    const db = env.handle.db;
    const [line] = await db.select({ variantId: orderLineItems.variantId }).from(orderLineItems).where(eq(orderLineItems.orderId, id)).limit(1);
    const variantId = line!.variantId!;
    const [before] = await db.select({ material: productVariants.material }).from(productVariants).where(eq(productVariants.id, variantId));
    expect(before?.material).toBeTruthy();
    const ready = await preflightWaybill(ctx, id);
    expect(ready?.checks.find((c) => c.key === "realData")).toMatchObject({ ok: true });
    await db.update(productVariants).set({ material: null }).where(eq(productVariants.id, variantId));
    try {
      const p = await preflightWaybill(ctx, id);
      expect(p?.checks.find((c) => c.key === "realData")).toEqual({ key: "realData", ok: false, params: { substitutes: "customs_material_missing" } });
      const r = await createWaybill(ctx, id);
      expect(r).toEqual({ kind: "blocked", reason: "substitute_data", params: { substitutes: "customs_material_missing" } });
      expect(carrier.requests.filter((q) => q.orderNumber === "#1009")).toHaveLength(0);
      expect(await db.select().from(shipments).where(eq(shipments.orderId, id))).toEqual([]);
    } finally {
      await db.update(productVariants).set({ material: before!.material }).where(eq(productVariants.id, variantId));
    }
    // Матеріал знову є — та сама перевірка пропускає.
    expect((await preflightWaybill(ctx, id))?.checks.find((c) => c.key === "realData")).toMatchObject({ ok: true });
  });

  it("the demo test carrier is not restricted (demo data is made up by definition)", async () => {
    const id = await env.orderId("#1003"); // GB, шаблонна упаковка
    const demo = env.ctx(OWNER);
    await validateOrderById(demo, id);
    const r = await createWaybill(demo, id);
    expect(r.kind).toBe("created");
  });
});
