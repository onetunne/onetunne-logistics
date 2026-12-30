/**
 * Огляд полів товарів у Shopify (shopify-sync/product-fields.server.ts): які метаполя заповнено й на що вони схожі.
 * Лише читання (імітація Admin API з оцінкою вартості кожного запиту); у базі й журналах — назви полів і кількості,
 * ніколи значення. Дані вигадані.
 */
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { settings, stores } from "~/db/schema";
import { DEMO_SETTINGS, seedReferenceData } from "~/db/seed/seed.server";
import { ShopifyApiError, type AdminGraphql } from "~/integrations/shopify/admin-client.server";
import type { GqlFieldDefinition, GqlMetafield } from "~/integrations/shopify/product-fields-graphql";
import { logger } from "~/lib/logger.server";
import {
  dimensionsMappingFrom,
  loadShopifyProductFields,
  readCustomsFieldValues,
  scanShopifyProductFields,
  type ShopifyProductField,
} from "~/modules/shopify-sync/product-fields.server";
import { costCheckedAdmin, operationName } from "../helpers/shopify-query-cost";
import { openTestDatabase } from "../helpers";

const NOW = new Date("2026-12-28T09:00:00Z");
const TEXT = "single_line_text_field";
let h: DatabaseHandle;
beforeAll(async () => {
  h = await openTestDatabase();
  await seedReferenceData(h.db, DEMO_SETTINGS);
});
afterAll(async () => {
  await h.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const mf = (path: string, value: string, type = TEXT): GqlMetafield => {
  const dot = path.lastIndexOf(".");
  return { namespace: path.slice(0, dot), key: path.slice(dot + 1), type, value };
};
const def = (path: string, name: string, type = TEXT, metafieldsCount = 1): GqlFieldDefinition => {
  const { namespace, key } = mf(path, "");
  return { namespace, key, name, type: { name: type }, metafieldsCount };
};
const cm = (value: number) => JSON.stringify({ value, unit: "cm" });

interface FakeShop {
  productDefinitions?: GqlFieldDefinition[];
  variantDefinitions?: GqlFieldDefinition[];
  /** Метаполя активних товарів і варіантів (по одному масиву на товар / варіант). */
  products?: GqlMetafield[][];
  variants?: GqlMetafield[][];
  /** HS-коди за країнами кожного варіанта. */
  countryCodes?: string[][];
  /** Помилка замість відповіді — за назвою операції. */
  fail?: Record<string, ShopifyApiError>;
}

function fakeShop(shop: FakeShop) {
  const calls: string[] = [];
  const page = <T,>(all: readonly T[], first: unknown, after: unknown) => {
    const start = after ? Number(after) : 0;
    const next = start + Number(first);
    return { nodes: all.slice(start, next), pageInfo: { hasNextPage: next < all.length, endCursor: next < all.length ? String(next) : null } };
  };
  const owners = (kind: string, all: GqlMetafield[][] = [], v: Record<string, unknown>) =>
    page(all.map((metafields, i) => ({ id: `gid://shopify/${kind}/${i}`, metafields: page(metafields, v.metafields, null) })), v.first, v.after);
  const admin = costCheckedAdmin((async (query: string, v: Record<string, unknown> = {}) => {
    const op = operationName(query)!;
    calls.push(op);
    if (/^\s*(#graphql\s*)?mutation/.test(query)) throw new Error("the scan must not write");
    if (shop.fail?.[op]) throw shop.fail[op];
    switch (op) {
      case "OtProductFieldDefinitions":
        return { metafieldDefinitions: page((v.ownerType === "PRODUCT" ? shop.productDefinitions : shop.variantDefinitions) ?? [], v.first, v.after) };
      case "OtActiveProductMetafields":
        return { owners: owners("Product", shop.products, v) };
      case "OtActiveVariantMetafields":
        return { owners: owners("ProductVariant", shop.variants, v) };
      case "OtMoreMetafields": {
        const [, kind, i] = /shopify\/(\w+)\/(\d+)$/.exec(String(v.id))!;
        return { node: { metafields: page((kind === "Product" ? shop.products : shop.variants)![Number(i)]!, v.first, v.after) } };
      }
      case "OtVariantCountryHsCodes": {
        const nodes = (shop.countryCodes ?? []).map((codes) => ({
          inventoryItem: { countryHarmonizedSystemCodes: { nodes: codes.map((c) => ({ countryCode: "PL", harmonizedSystemCode: c })) } },
        }));
        return { productVariants: page(nodes, v.first, v.after) };
      }
      default:
        throw new Error(`unexpected operation ${op}`);
    }
  }) as unknown as AdminGraphql);
  return { admin, calls };
}
const scan = (shop: FakeShop, now = NOW) => scanShopifyProductFields(h.db, fakeShop(shop).admin, now);
const brief = (f: ShopifyProductField) => [f.owner, `${f.namespace}.${f.key}`, f.filled, f.looksLike];
const denied = () => new ShopifyApiError("Access denied for metafields field", false, "ACCESS_DENIED");

describe("scanShopifyProductFields", () => {
  it("counts the fields of active products and variants and stores the summary", async () => {
    const r = await scan({
      productDefinitions: [
        def("custom.hs_code", "HS-код"),
        def("custom.care", "Догляд", "multi_line_text_field"),
        // Поле без жодного значення в магазині й поля, які застосунок уже читає щодня, не показуються.
        def("custom.unused", "Unused", TEXT, 0),
        def("logistics.material", "Material"),
        def("custom.old_note", "Стара примітка", TEXT, 3),
      ],
      variantDefinitions: [def("custom.length", "Length", "dimension")],
      products: [
        [mf("custom.hs_code", "8714.10.90"), mf("custom.care", "Протирати сухою тканиною"), mf("logistics.material", "Steel")],
        [mf("custom.hs_code", "87141090"), mf("custom.care", " ")],
        [],
      ],
      variants: [[mf("custom.length", cm(44), "dimension")], [mf("custom.length", cm(40), "dimension")], [mf("feeds.shipping_note", "x"), mf("feeds.empty", "[]")]],
      countryCodes: [["8714109000"], [], ["8714109000", "87141090"]],
    });
    expect(r).toEqual({
      at: NOW.toISOString(),
      products: 3,
      variants: 3,
      errors: [],
      complete: true,
      fields: [
        { owner: "product", namespace: "custom", key: "hs_code", name: "HS-код", type: TEXT, filled: 2, looksLike: "hs" },
        { owner: "variant", namespace: "custom", key: "length", name: "Length", type: "dimension", filled: 2, looksLike: "length" },
        {
          owner: "inventoryItem",
          namespace: "",
          key: "countryHarmonizedSystemCodes",
          name: "Country harmonized system codes",
          type: "CountryHarmonizedSystemCode",
          filled: 2,
          looksLike: "hs",
        },
        { owner: "product", namespace: "custom", key: "care", name: "Догляд", type: "multi_line_text_field", filled: 1, looksLike: "other" },
        // Без визначення: назва — ключ.
        { owner: "variant", namespace: "feeds", key: "shipping_note", name: "shipping_note", type: TEXT, filled: 1, looksLike: "other" },
        { owner: "product", namespace: "custom", key: "old_note", name: "Стара примітка", type: TEXT, filled: 0, looksLike: "other" },
      ],
    });
    expect(await loadShopifyProductFields(h.db)).toEqual(r);
  });

  it("recognises a field by its name AND its values", async () => {
    const cases: Array<[path: string, name: string, type: string, value: string, looksLike: string]> = [
      ["a.hs_code", "hs_code", TEXT, "8714 10 90", "hs"],
      ["a.customs_code", "Митний код", "number_integer", "87141090", "hs"],
      ["a.uktzed", "УКТ ЗЕД", TEXT, "8714109000", "hs"],
      ["a.hs_group", "HS group", TEXT, "Ролери", "other"],
      ["a.shippingWeight", "shippingWeight", "number_decimal", "1.25", "weight"],
      ["a.net_weight", "Вага нетто", "weight", JSON.stringify({ value: 1.2, unit: "kg" }), "weight"],
      ["a.weight_text", "Вага", TEXT, "1,2 кг", "weight"],
      ["a.max_rider_weight", "Max rider weight", "number_integer", "120", "other"],
      ["a.weight_note", "Weight", TEXT, "легка", "other"],
      ["a.package_length", "Package length, cm", "number_integer", "44", "length"],
      ["a.dovzhyna", "Довжина", TEXT, "44", "length"],
      ["a.width", "Ширина, мм", "number_integer", "120", "width"],
      ["a.tube_1", "Довжина", TEXT, "44", "other"],
      ["a.height", "Висота упаковки (см)", TEXT, "12,5", "height"],
      ["a.handlebar_width", "Handlebar width", "dimension", cm(56), "other"],
      ["a.stem_length", "stem_length", TEXT, "31", "other"],
      ["a.depth", "Depth", "dimension", cm(5), "other"],
      ["a.length_width", "Length / width", TEXT, "44", "other"],
      ["a.length_range", "Length", TEXT, "40-44", "other"],
      ["shopify.material", "Material", "list.metaobject_reference", '["gid://shopify/Metaobject/1"]', "material"],
      ["a.material_uk", "Матеріал", TEXT, "сталь", "material"],
      ["a.material_code", "Material", TEXT, "12", "other"],
      ["a.customs_description", "Customs description (EN)", TEXT, "Steel wheelie bar", "customs_description"],
      ["a.custom_description", "Custom description", TEXT, "Steel wheelie bar", "other"],
      ["a.country_of_origin", "Country of origin", TEXT, "UA", "country"],
      ["a.made_in", "Made in", TEXT, "Ukraine", "country"],
      ["a.origin_story", "Origin story", "multi_line_text_field", "Все почалося 2019 року, коли ми зібрали перший самокат у гаражі.", "other"],
    ];
    const r = await scan({
      productDefinitions: cases.map(([path, name, type]) => def(path, name, type)),
      products: [cases.map(([path, , type, value]) => mf(path, value, type))],
    });
    const kinds = new Map(r.fields.map((f) => [`${f.namespace}.${f.key}`, f.looksLike]));
    expect(Object.fromEntries(cases.map(([path]) => [path, kinds.get(path)]))).toEqual(Object.fromEntries(cases.map(([path, , , , kind]) => [path, kind])));
  });

  it("a field with mostly other values is not taken for a customs field", async () => {
    const values = (n: number, value: string) => Array.from({ length: n }, () => [mf("custom.hs", value)]);
    expect((await scan({ products: [...values(3, "87141090"), ...values(3, "n/a")] })).fields.map(brief)).toEqual([["product", "custom.hs", 6, "hs"]]);
    expect((await scan({ products: [...values(2, "87141090"), ...values(3, "n/a")] })).fields.map(brief)).toEqual([["product", "custom.hs", 5, "other"]]);
  });

  it("reads all pages, also of a product with many metafields", async () => {
    const many = Array.from({ length: 320 }, (_, i) => mf(`theme.block_${i}`, "x"));
    const shop = {
      productDefinitions: Array.from({ length: 130 }, (_, i) => def(`theme.block_${i}`, `Block ${i}`)),
      products: [...Array.from({ length: 9 }, () => [mf("custom.weight", "250", "number_integer")]), [...many, mf("custom.weight", "300", "number_integer")]],
      variants: Array.from({ length: 35 }, (_, i) => [mf("custom.barcode_note", `n${i}`)]),
      countryCodes: Array.from({ length: 60 }, () => ["8714109000"]),
    };
    const { admin, calls } = fakeShop(shop);
    const r = await scanShopifyProductFields(h.db, admin, NOW);
    expect(r).toMatchObject({ products: 10, variants: 35, complete: true, errors: [] });
    expect(r.fields.filter((f) => f.namespace !== "theme").map(brief)).toEqual([
      ["inventoryItem", ".countryHarmonizedSystemCodes", 60, "hs"],
      ["product", "custom.weight", 10, "weight"],
      ["variant", "custom.barcode_note", 35, "other"],
    ]);
    expect(r.fields.filter((f) => f.namespace === "theme")).toHaveLength(320);
    const count = (op: string) => calls.filter((c) => c === op).length;
    expect([count("OtProductFieldDefinitions"), count("OtActiveProductMetafields"), count("OtMoreMetafields"), count("OtActiveVariantMetafields"), count("OtVariantCountryHsCodes")]).toEqual([3, 2, 2, 3, 2]);
  });

  it("reads the HS code and material values on request, only of fields that look like them", async () => {
    const shop = { products: [[mf("trm.uktzed", "8714999000"), mf("custom.care", "Dry cloth")], [mf("custom.care", "x")], [mf("custom.material", "Steel")]], productDefinitions: [def("trm.uktzed", "Код УКТ ЗЕД")] };
    const { fields } = await scan(shop);
    expect(await readCustomsFieldValues(fakeShop(shop).admin, fields)).toEqual([
      { productId: "gid://shopify/Product/0", values: { "trm.uktzed": "8714999000" } },
      { productId: "gid://shopify/Product/2", values: { "custom.material": "Steel" } },
    ]);
  });

  it("a list Shopify cuts without a cursor → the summary says it is incomplete, nothing is counted twice", async () => {
    const { admin } = fakeShop({ products: [[mf("custom.material", "Steel")]] });
    const cut: AdminGraphql = async <T,>(query: string, v?: Record<string, unknown>) => {
      const data = await admin<Record<string, { nodes: Array<{ metafields: { pageInfo: unknown } }> }>>(query, v);
      if (operationName(query) === "OtActiveProductMetafields") data.owners!.nodes[0]!.metafields.pageInfo = { hasNextPage: true, endCursor: null };
      return data as T;
    };
    const r = await scanShopifyProductFields(h.db, cut, NOW);
    expect(r).toMatchObject({ complete: false, errors: [] });
    expect(r.fields.map(brief)).toEqual([["product", "custom.material", 1, "material"]]);
  });

  it("no access to one part: the rest of the summary is still there", async () => {
    const shop = { variants: [[mf("custom.length", cm(44), "dimension")]], products: [[mf("custom.material", "Steel")]], countryCodes: [["8714109000"]] };
    const r = await scan({ ...shop, fail: { OtVariantCountryHsCodes: denied(), OtProductFieldDefinitions: denied() } });
    expect(r.errors).toEqual([
      { part: "productDefinitions", code: "ACCESS_DENIED" },
      { part: "variantDefinitions", code: "ACCESS_DENIED" },
      { part: "countryHsCodes", code: "ACCESS_DENIED" },
    ]);
    expect(r.complete).toBe(false);
    expect(r.fields.map(brief)).toEqual([
      ["product", "custom.material", 1, "material"],
      ["variant", "custom.length", 1, "length"],
    ]);
    // Значення метаполів недоступні: видно хоча б, які поля є.
    const names = await scan({ ...shop, variantDefinitions: [def("custom.length", "Length", "dimension", 70)], fail: { OtActiveVariantMetafields: denied() } });
    expect(names.errors).toEqual([{ part: "variantMetafields", code: "ACCESS_DENIED" }]);
    expect(names.fields.map(brief)).toContainEqual(["variant", "custom.length", 0, "length"]);
  });

  it("a temporary failure of Shopify is an error to repeat; the last good summary stays", async () => {
    const good = await scan({ products: [[mf("custom.material", "Steel")]] });
    const busy = new ShopifyApiError("Throttled", true, "THROTTLED");
    await expect(scan({ fail: { OtActiveVariantMetafields: busy } }, new Date(NOW.getTime() + 60_000))).rejects.toBe(busy);
    expect(await loadShopifyProductFields(h.db)).toEqual(good);
  });

  it("values are neither stored nor logged", async () => {
    const secret = "СЕКРЕТНЕ-ЗНАЧЕННЯ-42";
    const logs: unknown[] = [];
    for (const level of ["info", "warn", "error"] as const) vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => void logs.push(args));
    await scan({ products: [[mf("custom.material", secret), mf("custom.note", secret)]], variants: [[mf("custom.hs", secret)]], countryCodes: [["8714109077"]] });
    const [row] = await h.db.select().from(settings).where(eq(settings.key, "state.shopify_product_fields"));
    const written = JSON.stringify([row, logs]);
    expect(written).toContain("material");
    expect(written).not.toContain(secret);
    expect(written).not.toContain("8714109077");
    expect(logs).toEqual([["shopify.product_fields_scanned", { products: 1, variants: 1, fields: 4, errors: 0, complete: true }]]);
  });

  it("the summary of another shop is not shown", async () => {
    await scan({ products: [[mf("custom.material", "Steel")]] });
    const [store] = await h.db.select().from(stores);
    await h.db.update(stores).set({ shopDomain: "ot-another-test.myshopify.com" }).where(eq(stores.id, store!.id));
    expect(await loadShopifyProductFields(h.db)).toBeNull();
    await h.db.update(stores).set({ shopDomain: store!.shopDomain }).where(eq(stores.id, store!.id));
    expect(await loadShopifyProductFields(h.db)).not.toBeNull();
  });
});

describe("dimensionsMappingFrom", () => {
  const field = (key: string, over: Partial<ShopifyProductField> = {}): ShopifyProductField => ({
    owner: "variant",
    namespace: "custom",
    key,
    name: key,
    type: "dimension",
    filled: 10,
    looksLike: (["length", "width", "height"] as const).find((k) => key.includes(k)) ?? "other",
    ...over,
  });
  const set = (over: Partial<ShopifyProductField> = {}, suffix = "") => ["length", "width", "height"].map((k) => field(`${k}${suffix}`, over));

  it("one set of variant fields → the mapping for the warehouse settings", () => {
    expect(dimensionsMappingFrom([...set(), field("color"), ...set({ owner: "product", namespace: "other" })])).toEqual({
      namespace: "custom",
      lengthKey: "length",
      widthKey: "width",
      heightKey: "height",
      unit: "cm",
    });
    // Числа — лише коли одиниця є в назвах усіх трьох полів.
    expect(dimensionsMappingFrom(set({ type: "number_integer" }, "_mm"))).toMatchObject({ lengthKey: "length_mm", unit: "mm" });
    const named = [field("length", { name: "Length in cm" }), field("width", { name: "Width in cm" }), field("height", { name: "Height, см" })];
    expect(dimensionsMappingFrom(named.map((f) => ({ ...f, type: "number_decimal" })))).toMatchObject({ unit: "cm" });
    // Набір іншого простору, у якому немає жодного значення або бракує висоти, не заважає.
    expect(dimensionsMappingFrom([...set(), ...set({ namespace: "old", filled: 0 }), field("length", { namespace: "spec" })])).toMatchObject({ namespace: "custom" });
  });

  it.each<[string, ShopifyProductField[]]>([
    ["no fields", []],
    ["height is missing", set().slice(0, 2)],
    ["nothing is filled", set({ filled: 0 })],
    ["the height has no values", [...set().slice(0, 2), field("height", { filled: 0 })]],
    ["two complete sets", [...set(), ...set({ namespace: "package" })]],
    ["two length fields in one namespace", [...set(), field("package_length")]],
    ["fields of products, not of variants", set({ owner: "product" })],
    ["different types", [field("length"), field("width"), field("height", { type: "number_integer" })]],
    ["numbers without a unit", set({ type: "number_integer" })],
    ["numbers with different units", [field("length_mm"), field("width_mm"), field("height_cm")].map((f) => ({ ...f, type: "number_integer" }))],
    ["two units in the name", set({ type: "number_integer" }).map((f) => ({ ...f, name: `${f.key} (in/cm)` }))],
    ["values of several types", set({ type: "mixed" }, "_mm")],
    ["the product has the same keys of another type", [...set(), field("length", { owner: "product", type: "number_integer" })]],
    ["a key the settings do not accept", set({ namespace: "x".repeat(65) })],
  ])("%s → null", (_name, fields) => {
    expect(dimensionsMappingFrom(fields)).toBeNull();
  });

  it("works with a real scan", async () => {
    const dims = (l: number) => [mf("custom.length", cm(l), "dimension"), mf("custom.width", cm(10), "dimension"), mf("custom.height", cm(5), "dimension")];
    const r = await scan({ variants: [dims(44), dims(40), []] });
    expect(dimensionsMappingFrom(r.fields)).toEqual({ namespace: "custom", lengthKey: "length", widthKey: "width", heightKey: "height", unit: "cm" });
  });
});
