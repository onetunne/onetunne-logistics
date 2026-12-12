/** Габарити з метаполів (чиста логіка), назва резервної схеми, дозволи дій розділу «Магазин Shopify». */
import { describe, expect, it } from "vitest";
import { looksLikeDimensionDefinition, metafieldToMm, resolveDimensions } from "~/modules/shopify-sync/dimensions";
import { archiveSchemaName } from "~/modules/shopify-sync/store-binding.server";
import { runStoreIntent } from "~/modules/shopify-sync/store-actions.server";
import { dimensionsMappingConfigured, shopifyDimensionsSchema } from "~/modules/settings/schema";
import type { RequestContext } from "~/server/types";
import { OWNER, STAFF } from "../helpers";

const mf = (value: string, type = "number_decimal") => ({ value, type });

describe("metafieldToMm", () => {
  it("reads the Shopify dimension type in any unit", () => {
    expect(metafieldToMm(mf('{"value":44,"unit":"cm"}', "dimension"), "mm")).toBe(440);
    expect(metafieldToMm(mf('{"value":"1.5","unit":"in"}', "dimension"), "cm")).toBe(38);
    expect(metafieldToMm(mf('{"value":0.3,"unit":"m"}', "dimension"), "cm")).toBe(300);
    expect(metafieldToMm(mf('{"value":44,"unit":"furlong"}', "dimension"), "cm")).toBeNull();
    expect(metafieldToMm(mf("not json", "dimension"), "cm")).toBeNull();
  });
  it("numbers and single-number text use the default unit unless one is written", () => {
    expect(metafieldToMm(mf("14"), "cm")).toBe(140);
    expect(metafieldToMm(mf("25,5"), "cm")).toBe(255);
    expect(metafieldToMm(mf("7 cm", "single_line_text_field"), "mm")).toBe(70);
    expect(metafieldToMm(mf("120", "number_integer"), "mm")).toBe(120);
  });
  it("ambiguous, non-positive or absurd values are not guessed", () => {
    expect(metafieldToMm(mf("44x14x7", "single_line_text_field"), "cm")).toBeNull();
    expect(metafieldToMm(mf("0"), "cm")).toBeNull();
    expect(metafieldToMm(mf("-5"), "cm")).toBeNull();
    expect(metafieldToMm(mf("500"), "cm")).toBeNull(); // 5 м > MAX_DIMENSION_MM
    expect(metafieldToMm(mf('["1","2"]', "list.number_decimal"), "cm")).toBeNull();
    expect(metafieldToMm(null, "cm")).toBeNull();
  });
});

describe("resolveDimensions", () => {
  const none = { length: null, width: null, height: null };
  it("variant first, then product; a full set only from one source", () => {
    expect(resolveDimensions({ length: mf("1"), width: mf("2"), height: mf("3") }, { length: mf("9"), width: mf("9"), height: mf("9") }, "cm")).toEqual({
      kind: "complete",
      lengthMm: 10,
      widthMm: 20,
      heightMm: 30,
      source: "variant",
    });
    expect(resolveDimensions(none, { length: mf("9"), width: mf("8"), height: mf("7") }, "cm")).toMatchObject({ kind: "complete", source: "product" });
    // Довжина варіанта + решта з товару — не змішуємо: неповний варіант, повний товар → товар.
    expect(resolveDimensions({ length: mf("1"), width: null, height: null }, { length: mf("9"), width: mf("8"), height: mf("7") }, "cm")).toMatchObject({
      kind: "complete",
      source: "product",
      lengthMm: 90,
    });
    expect(resolveDimensions({ length: mf("1"), width: null, height: null }, none, "cm")).toEqual({ kind: "partial" });
    expect(resolveDimensions({ length: mf("1"), width: mf("abc"), height: mf("2") }, none, "cm")).toEqual({ kind: "partial" });
    expect(resolveDimensions(none, none, "cm")).toEqual({ kind: "missing" });
  });
  it("recognises dimension-like definitions", () => {
    expect(looksLikeDimensionDefinition({ key: "x", name: "y", type: { name: "dimension" } })).toBe(true);
    expect(looksLikeDimensionDefinition({ key: "width_cm", name: "Width", type: { name: "number_decimal" } })).toBe(true);
    expect(looksLikeDimensionDefinition({ key: "dovzhyna", name: "Довжина", type: { name: "number_integer" } })).toBe(true);
    expect(looksLikeDimensionDefinition({ key: "material", name: "Material", type: { name: "single_line_text_field" } })).toBe(false);
    expect(looksLikeDimensionDefinition({ key: "length", name: "Length", type: { name: "json" } })).toBe(false);
  });
});

describe("dimension mapping settings", () => {
  it("accepts only safe identifiers; configured only with namespace and three keys", () => {
    const ok = shopifyDimensionsSchema.parse({ namespace: " custom ", lengthKey: "length", widthKey: "width", heightKey: "height" });
    expect(ok).toMatchObject({ namespace: "custom", unit: "cm" });
    expect(dimensionsMappingConfigured(ok)).toBe(true);
    expect(dimensionsMappingConfigured({ ...ok, heightKey: "" })).toBe(false);
    expect(shopifyDimensionsSchema.safeParse({ ...ok, namespace: "a b" }).success).toBe(false);
    expect(shopifyDimensionsSchema.safeParse({ ...ok, lengthKey: "x'; drop" }).success).toBe(false);
    expect(shopifyDimensionsSchema.safeParse({ ...ok, unit: "ft" }).success).toBe(false);
  });
});

describe("archive schema name", () => {
  it("is a safe identifier with the old shop and a timestamp", () => {
    const name = archiveSchemaName("rfgsje-pw.myshopify.com", new Date("2026-12-12T21:05:09Z"));
    expect(name).toMatch(/^ot_archive_[a-z0-9_]+$/);
    expect(name).toContain("rfgsje_pw");
    expect(name.length).toBeLessThanOrEqual(63);
    expect(archiveSchemaName(null, new Date("2026-12-12T21:05:09Z"))).toMatch(/^ot_archive_[a-z0-9_]+$/);
  });
});

describe("store actions: owner only, production only", () => {
  const ctx = (actor: typeof OWNER, mode: "demo" | "production") => ({ actor, mode, db: {} as never, sessionShop: "a.myshopify.com" }) as unknown as RequestContext;
  it("staff is refused before anything else", async () => {
    for (const intent of ["storeSwitch", "storeFullSync", "storeCompare", "storeDimensions", "saveShopifyDimensions"] as const) {
      await expect(runStoreIntent(ctx(STAFF, "production"), intent, new FormData())).rejects.toMatchObject({ status: 403 });
    }
  });
  it("the demo has no Shopify store to switch to", async () => {
    await expect(runStoreIntent(ctx(OWNER, "demo"), "storeSwitch", new FormData())).rejects.toMatchObject({ code: "shopify.demoUnavailable" });
  });
  it("switching only to the shop of the current session", async () => {
    const form = new FormData();
    form.set("shop", "other.myshopify.com");
    await expect(runStoreIntent(ctx(OWNER, "production"), "storeSwitch", form)).rejects.toMatchObject({ code: "shopifyStore.error.badShop" });
  });
});
