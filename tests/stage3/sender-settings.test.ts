/**
 * Налаштування відправника й митних даних «як у застосунку Nova Poshta Shipping»: тип відправника (організація /
 * приватна особа), опис і матеріал за замовчуванням, заповнення коробки. Старі збережені налаштування без нових полів
 * читаються зі значеннями за замовчуванням (поведінка не змінюється).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { orderLineItems, productVariants } from "~/db/schema";
import { buildCommercialInvoice, toCustomsItems } from "~/modules/customs/invoice";
import { selectBoxForOrder } from "~/modules/packaging/parcel.server";
import {
  customsSchema,
  DEFAULT_SETTINGS,
  isOrganizationSender,
  missingRequiredShipperFields,
  requiredShipperFields,
  shipperSchema,
  warehouseSchema,
} from "~/modules/settings/schema";
import { loadSettings, updateSetting } from "~/modules/settings/settings.server";
import { validateProducts } from "~/modules/validation/products";
import { validationOptions } from "~/modules/orders/workflow.server";
import { OWNER, createTestEnv, type TestEnv } from "../helpers";

const order = {
  orderNumber: "#2001",
  currency: "EUR",
  shippingPaid: "0",
  email: "buyer@example.com",
  shipFirstName: "Anna",
  shipLastName: "Test",
  shipCompany: null,
  shipAddress1: "Hauptstr. 1",
  shipAddress2: null,
  shipCity: "Berlin",
  shipProvince: null,
  shipPostalCode: "10115",
  shipCountryCode: "DE",
  shipPhone: "+4915112345678",
  subtotal: "40.00",
};

const shipper = { ...DEFAULT_SETTINGS.shipper, companyName: "Example LLC", contactName: "Owner", taxId: "12345678" };
const customs = {
  ...DEFAULT_SETTINGS.customs,
  defaultDescription: "Tuning parts",
  defaultDescriptionLocal: "Тюнінг",
  defaultMaterial: "steel",
  defaultMaterialLocal: "сталь",
};

const item = (variant: Record<string, unknown>) => ({
  title: "Mirror",
  sku: "M-1",
  quantity: 1,
  unitPrice: "20.00",
  currency: "EUR",
  variant: { sku: "M-1", weightGrams: 100, hsCode: "87141000", countryOfOrigin: "UA", customsDescription: null, ...variant },
});

describe("settings schema compatibility", () => {
  it("reads stored values saved before the new fields with defaults", () => {
    const { senderType: _s, ...oldShipper } = DEFAULT_SETTINGS.shipper;
    expect(shipperSchema.parse(oldShipper).senderType).toBe("organization");
    const oldCustoms = { incoterm: "DDP", exportReason: "sale", invoiceType: "commercial", recipientRegistrationAddress: "none", recipientRegistrationAddressConfirmed: false };
    expect(customsSchema.parse(oldCustoms)).toMatchObject({ defaultDescription: "", defaultMaterial: "", defaultMaterialLocal: "", manufacturerConfirmed: false });
    const { boxFillPercent: _b, ...oldWarehouse } = DEFAULT_SETTINGS.warehouse;
    expect(warehouseSchema.parse(oldWarehouse).boxFillPercent).toBe(85);
    expect(warehouseSchema.safeParse({ ...oldWarehouse, boxFillPercent: 40 }).success).toBe(false);
    expect(customsSchema.safeParse({ ...oldCustoms, defaultMaterialLocal: "x".repeat(51) }).success).toBe(false);
  });

  it("required sender fields depend on sender type and branch", () => {
    expect(requiredShipperFields({ senderType: "organization", carrierBranch: "" })).toContain("companyName");
    expect(requiredShipperFields({ senderType: "private", carrierBranch: "" })).not.toContain("companyName");
    expect(requiredShipperFields({ senderType: "organization", carrierBranch: "17" })).not.toContain("address1");
    expect(missingRequiredShipperFields({ ...DEFAULT_SETTINGS.shipper, senderType: "private" })).not.toContain("companyName");
    expect(isOrganizationSender(undefined)).toBe(true);
    expect(isOrganizationSender({ senderType: "private" })).toBe(false);
  });
});

describe("customs data comes from the product only (owner decision 2026-12-19)", () => {
  it("ignores the deprecated default description and material kept in old settings", () => {
    const inv = buildCommercialInvoice({
      order,
      settings: { shipper, customs },
      issuedAt: new Date("2026-12-01T10:00:00Z"),
      items: [item({}), item({ sku: "M-2", customsDescription: "Scooter mirror", material: "plastic" })],
    });
    expect(inv.missing).toContainEqual({ position: 1, field: "customsDescription" });
    expect(inv.missing).not.toContainEqual({ position: 2, field: "customsDescription" });
    // Назва товару — лише для показу; перевізнику — порожній опис (відмова до запиту), не «Tuning parts».
    expect(inv.lines[0]).toMatchObject({ description: "Mirror", customsDescription: null, descriptionLocal: null, material: null, materialLocal: null });
    expect(inv.lines[1]).toMatchObject({ description: "Scooter mirror", customsDescription: "Scooter mirror", material: "plastic", materialLocal: null });
    const items = toCustomsItems(inv);
    expect(items[0]).toMatchObject({ description: "", descriptionLocal: null, material: null, materialLocal: null });
    expect(items[1]).toMatchObject({ description: "Scooter mirror", material: "plastic" });
    expect(inv.seller.company).toBe("Example LLC");
  });

  it("the manufacturer number (EU customs) is the shop's item number only with the owner's confirmation", () => {
    const build = (manufacturerConfirmed: boolean) =>
      toCustomsItems(
        buildCommercialInvoice({
          order,
          settings: { shipper, customs: { ...DEFAULT_SETTINGS.customs, manufacturerConfirmed } },
          issuedAt: new Date("2026-12-01T10:00:00Z"),
          items: [item({ customsDescription: "Mirror" })],
        }),
      );
    expect(build(false)[0]).toMatchObject({ merchantProductId: "M-1", manufacturerProductId: null });
    expect(build(true)[0]).toMatchObject({ merchantProductId: "M-1", manufacturerProductId: "M-1" });
  });

  it("a private sender has no company in the invoice", () => {
    const inv = buildCommercialInvoice({
      order,
      settings: { shipper: { ...shipper, senderType: "private" }, customs },
      issuedAt: new Date("2026-12-01T10:00:00Z"),
      items: [item({})],
    });
    expect(inv.seller.company).toBeNull();
  });
});

describe("validation: a product without its own customs description", () => {
  const line = {
    lineItemId: "l1",
    title: "Mirror",
    quantity: 1,
    unitPrice: "20.00",
    variant: { variantId: "v1", sku: "M-1", weightGrams: 100, hsCode: "87141000", countryOfOrigin: "UA", customsDescription: null },
  };
  it("is always PRODUCT_CUSTOMS_DESCRIPTION_MISSING (no default description hides it)", () => {
    expect(validateProducts([line]).map((i) => i.code)).toContain("PRODUCT_CUSTOMS_DESCRIPTION_MISSING");
    expect(validateProducts([{ ...line, variant: { ...line.variant, customsDescription: "Mirror" } }]).map((i) => i.code)).not.toContain(
      "PRODUCT_CUSTOMS_DESCRIPTION_MISSING",
    );
  });
});

describe("settings in the database", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await createTestEnv();
  });
  afterAll(async () => {
    await env.close();
  });

  it("a default description left in old settings does not change validation options", async () => {
    const before = await validationOptions(env.handle.db);
    const { versions, values } = await loadSettings(env.handle.db);
    const r = await updateSetting(env.handle.db, OWNER, "customs", { ...values.customs, defaultDescription: "Tuning parts" }, versions.customs);
    expect(r.ok).toBe(true);
    expect(await validationOptions(env.handle.db)).toEqual(before);
    expect(Object.keys(before)).toEqual(["originCountry"]);
  });

  it("automatic box selection uses the owner's box filling percent", async () => {
    const id = await env.orderId("#1001");
    const lines = await env.handle.db.select().from(orderLineItems).where(eq(orderLineItems.orderId, id));
    const dims: Record<string, { lengthMm: number; widthMm: number; heightMm: number }> = {
      "OT-PH-BLK": { lengthMm: 150, widthMm: 80, heightMm: 100 },
      "OT-GR-BLK": { lengthMm: 120, widthMm: 60, heightMm: 40 },
    };
    for (const l of lines) {
      const [v] = await env.handle.db.select().from(productVariants).where(eq(productVariants.id, l.variantId!));
      const o = dims[v!.sku!];
      if (o) await env.handle.db.update(productVariants).set({ customsOverrides: o }).where(eq(productVariants.id, v!.id));
    }
    // Об'єм товарів ≈ 62 % коробки S: при 85 % (за замовчуванням) — S, при 50 % — більша коробка.
    expect((await selectBoxForOrder(env.handle.db, id)).box?.code).toBe("box_s");
    const { versions, values } = await loadSettings(env.handle.db);
    const r = await updateSetting(env.handle.db, OWNER, "warehouse", { ...values.warehouse, boxFillPercent: 50 }, versions.warehouse);
    expect(r.ok).toBe(true);
    expect((await selectBoxForOrder(env.handle.db, id)).box?.code).toBe("box_m");
    // Явний параметр має пріоритет над налаштуванням.
    expect((await selectBoxForOrder(env.handle.db, id, { fillFactor: 0.85 })).box?.code).toBe("box_s");
  });
});
