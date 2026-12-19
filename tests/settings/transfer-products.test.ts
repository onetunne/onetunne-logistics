import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { auditLog, products, productVariants, shipments } from "~/db/schema";
import { ForbiddenError } from "~/domain/permissions";
import { loadSettings } from "~/modules/settings/settings.server";
import { exportSettingsFile, importSettingsFile } from "~/modules/settings/transfer.server";
import {
  applyProductPatch,
  normalizeCatalogName,
  parseProductEntries,
  resolveProductSelector,
  type CatalogVariant,
  type ProductIssue,
} from "~/modules/settings/transfer-products.server";
import { OWNER, STAFF, createTestEnv, type TestEnv } from "../helpers";

/**
 * Розділ «products» файлу налаштувань: митні дані й вага товарів (перевизначення застосунку, Shopify не змінюється),
 * пошук товару однією ознакою, усе або нічого, ідемпотентно, повторна перевірка замовлень без накладних.
 * Товари — вигадані демо-товари (не дані власника).
 */
let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv();
});
afterAll(async () => {
  await env.close();
});

const fileWith = (productsRows: unknown[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({ format: "onetunne-logistics-settings", version: 1, products: productsRows, ...extra });

async function variantBySku(sku: string) {
  const [row] = await env.handle.db.select().from(productVariants).where(eq(productVariants.sku, sku));
  if (!row) throw new Error(`variant ${sku} not found`);
  return row;
}

async function shipmentCount(): Promise<number> {
  const [row] = await env.handle.db.select({ c: sql<number>`count(*)::int` }).from(shipments);
  return Number(row?.c ?? 0);
}

describe("product rows: parsing (no database)", () => {
  it("normalizes names: case, spaces, dashes, quotes", () => {
    expect(normalizeCatalogName("  Крило\u00A0 ЗАДНЄ – «Pro» ")).toBe(normalizeCatalogName('крило заднє - "pro"'));
    expect(normalizeCatalogName("Model\tS")).toBe("model s");
  });

  it("requires exactly one way to identify the product and known fields only", () => {
    const issues: ProductIssue[] = [];
    const entries = parseProductEntries(
      [
        { hsCode: "8714100000" }, // без ознаки
        { sku: "A", product: "B", hsCode: "8714100000" }, // дві ознаки
        { variant: "Black", hsCode: "8714100000" }, // variant без product
        { sku: "A", hscode: "8714100000" }, // невідоме поле
        { shopifyVariantId: "abc", hsCode: "8714100000" }, // неправильний номер
        { sku: "A" }, // немає полів
        { sku: "A", hsCode: "" }, // порожнє значення
        { sku: "A", hsCode: "87", weightGrams: "1.5", countryOfOrigin: "Ukraine" }, // неправильні значення
        { sku: "A", label: "x".repeat(301), material: "steel" }, // задовгий label
      ],
      issues,
    );
    expect(entries).toEqual([]);
    const codes = issues.map((i) => `${i.where}:${i.field}:${i.code.replace("settings.transfer.issue.", "")}`);
    expect(codes).toEqual(
      expect.arrayContaining([
        "products[0]::productSelector",
        "products[1]::productSelector",
        "products[2]::productSelector",
        "products[3]:hscode:unknownField",
        "products[3]::noProductFields",
        "products[4]:shopifyVariantId:invalid",
        "products[5]::noProductFields",
        "products[6]:hsCode:emptyValue",
        "products[7]:hsCode:invalid",
        "products[7]:weightGrams:invalid",
        "products[7]:countryOfOrigin:invalid",
        "products[8]:label:invalid",
      ]),
    );
  });

  it("accepts numeric Shopify ids, normalizes values and keeps null as «clear»", () => {
    const issues: ProductIssue[] = [];
    const [a, b] = parseProductEntries(
      [
        { shopifyVariantId: 4455, hsCode: "8714.10.00.00", countryOfOrigin: "ua", weightGrams: "350" },
        { product: "Крило заднє", variant: "Model S", customsDescription: null, label: "info only" },
      ],
      issues,
    );
    expect(issues).toEqual([]);
    expect(a).toMatchObject({ selector: { kind: "gid", gid: "gid://shopify/ProductVariant/4455" }, patch: { hsCode: "8714100000", countryOfOrigin: "UA", weightGrams: 350 } });
    expect(b).toMatchObject({ selector: { kind: "title", product: "Крило заднє", variant: "Model S" }, patch: { customsDescription: null } });
    expect(applyProductPatch({ hsCode: "1111111111", material: "steel" }, { hsCode: "2222222222", material: null })).toEqual({ hsCode: "2222222222" });
  });

  it("picks the single active product among equal names, otherwise asks to be more specific", () => {
    const v = (id: string, productId: string, status: string | null, title = "Black"): CatalogVariant => ({
      id,
      productId,
      productTitle: "Bag",
      productStatus: status,
      title,
      sku: null,
      gid: null,
      overrides: {},
    });
    const catalog = [v("1", "p1", "ARCHIVED"), v("2", "p2", "ACTIVE"), v("3", "p2", "ACTIVE", "White")];
    expect(resolveProductSelector(catalog, { kind: "title", product: "bag", variant: null })).toMatchObject({ ok: true, variants: [{ id: "2" }, { id: "3" }] });
    expect(resolveProductSelector(catalog, { kind: "title", product: "Bag", variant: "white" })).toMatchObject({ ok: true, variants: [{ id: "3" }] });
    expect(resolveProductSelector(catalog, { kind: "title", product: "Bag", variant: "Red" })).toMatchObject({ ok: false, field: "variant" });
    const twoActive = [v("1", "p1", "ACTIVE"), v("2", "p2", "ACTIVE")];
    expect(resolveProductSelector(twoActive, { kind: "title", product: "Bag", variant: null })).toMatchObject({
      ok: false,
      field: "product",
      code: "settings.transfer.issue.productAmbiguous",
    });
  });
});

describe("product rows: import into the app", () => {
  it("refuses staff", async () => {
    await expect(importSettingsFile(env.ctx(STAFF), fileWith([{ sku: "OT-FK-S", weightGrams: 1 }]))).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("one unknown product → nothing written, not even the settings from the same file", async () => {
    const before = await loadSettings(env.handle.db);
    const variantBefore = await variantBySku("OT-PH-WHT");
    const r = await importSettingsFile(
      env.ctx(OWNER),
      fileWith([{ sku: "OT-PH-WHT", hsCode: "8714100000" }, { product: "No such product", hsCode: "8714100000" }], {
        settings: { shipper: { companyName: "Changed Co" } },
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues).toEqual([{ where: "products[1]", field: "product", code: "settings.transfer.issue.productNotFound" }]);
    expect((await loadSettings(env.handle.db)).versions).toEqual(before.versions);
    expect((await variantBySku("OT-PH-WHT")).customsOverrides).toEqual(variantBefore.customsOverrides);
  });

  it("two rows giving the same variant different values → conflict, nothing written", async () => {
    const r = await importSettingsFile(
      env.ctx(OWNER),
      fileWith([
        { product: "Грипси силіконові", hsCode: "8714100000" },
        { sku: "OT-GR-GRY", hsCode: "8714109000" },
      ]),
    );
    expect(r).toMatchObject({ ok: false, issues: [{ where: "products[1]", field: "hsCode", code: "settings.transfer.issue.productConflict" }] });
    expect((await variantBySku("OT-GR-GRY")).customsOverrides).toBeNull();
  });

  it("writes app overrides only (Shopify columns untouched), re-checks orders, creates no waybills; the same file again changes nothing", async () => {
    const shipmentsBefore = await shipmentCount();
    const shopifyBefore = await variantBySku("OT-FK-S");
    const rows = [
      { product: "Крило заднє", hsCode: "8714.10.00.00", countryOfOrigin: "UA", customsDescription: "Bicycle rear mudguard, plastic" },
      { product: "крило  ЗАДНЄ", variant: "model s", weightGrams: 345 },
      { sku: "OT-TR-1025", hsCode: "4011500000", customsDescription: "Bicycle tyre 10x2.5", label: "Покришка 10x2.5 · Стандарт" },
    ];
    const r = await importSettingsFile(env.ctx(OWNER), fileWith(rows));
    expect(r).toMatchObject({ ok: true, productsUpdated: 3, productsUnchanged: 0, changed: [] });

    const s = await variantBySku("OT-FK-S");
    expect(s.customsOverrides).toEqual({ hsCode: "8714100000", countryOfOrigin: "UA", customsDescription: "Bicycle rear mudguard, plastic", weightGrams: 345 });
    expect((await variantBySku("OT-FK-X")).customsOverrides).toEqual({ hsCode: "8714100000", countryOfOrigin: "UA", customsDescription: "Bicycle rear mudguard, plastic" });
    expect((await variantBySku("OT-TR-1025")).customsOverrides).toEqual({ hsCode: "4011500000", customsDescription: "Bicycle tyre 10x2.5" });
    // Дані Shopify (колонки синхронізації) не змінено.
    expect({ hs: s.hsCode, w: s.weightGrams }).toEqual({ hs: shopifyBefore.hsCode, w: shopifyBefore.weightGrams });

    const audits = await env.handle.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "product.customs_updated"), eq(auditLog.entityId, s.id)));
    expect(audits.at(-1)?.details).toMatchObject({ via: "settings_import", fields: expect.arrayContaining(["hsCode", "weightGrams"]) });
    expect(await shipmentCount()).toBe(shipmentsBefore);

    // Перевірка збереження: той самий файл ще раз — нічого не змінено.
    const again = await importSettingsFile(env.ctx(OWNER), fileWith(rows));
    expect(again).toMatchObject({ ok: true, productsUpdated: 0, productsUnchanged: 3, ordersRevalidated: 0 });
  });

  it("is partial: absent fields stay, null clears one override", async () => {
    const r = await importSettingsFile(env.ctx(OWNER), fileWith([{ sku: "OT-FK-S", customsDescription: null, weightGrams: 350 }]));
    expect(r).toMatchObject({ ok: true, productsUpdated: 1 });
    expect((await variantBySku("OT-FK-S")).customsOverrides).toEqual({ hsCode: "8714100000", countryOfOrigin: "UA", weightGrams: 350 });
  });

  it("does not touch variants removed in Shopify", async () => {
    const x = await variantBySku("OT-FK-X");
    await env.handle.db.update(productVariants).set({ removedAt: new Date() }).where(eq(productVariants.id, x.id));
    try {
      const bySku = await importSettingsFile(env.ctx(OWNER), fileWith([{ sku: "OT-FK-X", weightGrams: 999 }]));
      expect(bySku).toMatchObject({ ok: false, issues: [{ field: "sku", code: "settings.transfer.issue.productNotFound" }] });
      const byProduct = await importSettingsFile(env.ctx(OWNER), fileWith([{ product: "Крило заднє", material: "plastic" }]));
      expect(byProduct).toMatchObject({ ok: true, productsUpdated: 1 });
      expect((await variantBySku("OT-FK-X")).customsOverrides).toEqual(x.customsOverrides);
    } finally {
      await env.handle.db.update(productVariants).set({ removedAt: null }).where(eq(productVariants.id, x.id));
    }
  });

  it("prefers the active product when an archived one has the same name", async () => {
    const [original] = await env.handle.db.select().from(products).where(eq(products.title, "Сумка на кермо Mini"));
    if (!original) throw new Error("demo product missing");
    await env.handle.db.update(products).set({ status: "ACTIVE" }).where(eq(products.id, original.id));
    const [archived] = await env.handle.db.insert(products).values({ title: "Сумка на кермо Mini", status: "ARCHIVED" }).returning();
    await env.handle.db.insert(productVariants).values({ productId: archived!.id, title: "Чорна", sku: "OLD-BG", price: "1.00", currency: "UAH" });
    const r = await importSettingsFile(env.ctx(OWNER), fileWith([{ product: "Сумка на кермо Mini", variant: "Чорна", weightGrams: 260 }]));
    expect(r).toMatchObject({ ok: true, productsUpdated: 1 });
    expect((await variantBySku("OT-BG-BLK")).customsOverrides).toEqual({ weightGrams: 260 });
    expect((await variantBySku("OLD-BG")).customsOverrides).toBeNull();

    await env.handle.db.update(products).set({ status: "ARCHIVED" }).where(eq(products.id, original.id));
    const ambiguous = await importSettingsFile(env.ctx(OWNER), fileWith([{ product: "Сумка на кермо Mini", weightGrams: 270 }]));
    expect(ambiguous).toMatchObject({ ok: false, issues: [{ field: "product", code: "settings.transfer.issue.productAmbiguous" }] });
  });

  it("owner confirmations are not taken from a file", async () => {
    const before = (await loadSettings(env.handle.db)).values.customs.manufacturerConfirmed;
    const r = await importSettingsFile(
      env.ctx(OWNER),
      JSON.stringify({ format: "onetunne-logistics-settings", version: 1, settings: { customs: { manufacturerConfirmed: !before } } }),
    );
    expect(r).toMatchObject({ ok: true, ignoredFields: ["customs.manufacturerConfirmed"] });
    expect((await loadSettings(env.handle.db)).values.customs.manufacturerConfirmed).toBe(before);
  });

  it("export includes product data and round-trips without changes", async () => {
    const text = await exportSettingsFile(env.ctx(OWNER));
    const parsed = JSON.parse(text) as { products: Array<Record<string, unknown>> };
    expect(parsed.products).toEqual(expect.arrayContaining([expect.objectContaining({ sku: "OT-FK-S", weightGrams: 350, label: "Крило заднє · Model S" })]));
    const r = await importSettingsFile(env.ctx(OWNER), text);
    expect(r).toMatchObject({ ok: true, changed: [], materialsCreated: [], materialsUpdated: [], productsUpdated: 0 });
  });
});
