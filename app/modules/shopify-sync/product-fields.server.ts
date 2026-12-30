/**
 * Огляд полів товарів у Shopify: у яких метаполях (і HS-кодах за країнами) магазин уже зберігає дані для митниці й
 * пакування та скільки товарів їх мають. Магазин лише читається. Результат — підказка власнику й автоматичному
 * заповненню; самі дані товарів звідси НЕ записуються.
 *
 * Зберігаються (state.shopify_product_fields) лише назви полів і кількості. Значення потрібні тільки щоб упевнитися, що
 * поле «HS-код» справді містить коди, — ні в базу, ні в журнал вони не потрапляють.
 *
 * Кожна частина читається окремим запитом: немає доступу до однієї — решта огляду є (errors). Тимчасовий збій Shopify —
 * помилка: огляд повторить той, хто його запустив, а попередній результат лишається.
 */
import type { Db } from "~/db/client.server";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { ShopifyApiError, type AdminGraphql } from "~/integrations/shopify/admin-client.server";
import {
  ACTIVE_PRODUCT_METAFIELDS_QUERY,
  ACTIVE_VARIANT_METAFIELDS_QUERY,
  COUNTRY_HS_CODES_FIRST,
  COUNTRY_HS_VARIANTS_PAGE_SIZE,
  FIELD_DEFINITIONS_PAGE_SIZE,
  METAFIELD_PRODUCTS_PAGE_SIZE,
  METAFIELD_VARIANTS_PAGE_SIZE,
  MORE_METAFIELDS_PAGE_SIZE,
  MORE_METAFIELDS_QUERY,
  PRODUCT_FIELD_DEFINITIONS_QUERY,
  PRODUCT_METAFIELDS_FIRST,
  VARIANT_COUNTRY_HS_CODES_QUERY,
  VARIANT_METAFIELDS_FIRST,
  type GqlFieldDefinitionsPage,
  type GqlMetafield,
  type GqlMetafieldOwnersPage,
  type GqlMoreMetafields,
  type GqlPage,
  type GqlVariantCountryHsCodesPage,
} from "~/integrations/shopify/product-fields-graphql";
import { logger } from "~/lib/logger.server";
import { readAppState, writeAppState, type AppStateSlot } from "~/modules/settings/app-state.server";
import { dimensionsMappingConfigured, SHOPIFY_DIMENSION_UNITS, shopifyDimensionsSchema, type ShopifyDimensionsMapping } from "~/modules/settings/schema";
import { metafieldToMm } from "./dimensions";
import { boundShop } from "./store-binding.server";

export type ProductFieldKind = "hs" | "weight" | "length" | "width" | "height" | "material" | "customs_description" | "country" | "other";

export interface ShopifyProductField {
  owner: "product" | "variant" | "inventoryItem";
  namespace: string;
  key: string;
  name: string;
  /** Тип метаполя Shopify; "mixed" — значення різних типів (поле без визначення). */
  type: string;
  /** Активних товарів (owner = product) або варіантів, у яких поле заповнено. */
  filled: number;
  looksLike: ProductFieldKind;
}

export type ProductFieldsPart = "productDefinitions" | "variantDefinitions" | "productMetafields" | "variantMetafields" | "countryHsCodes";

export interface ShopifyProductFields {
  at: string;
  /** Скільки активних товарів і варіантів переглянуто. */
  products: number;
  variants: number;
  /** Спершу схожі на митні дані, далі — за кількістю заповнених. */
  fields: ShopifyProductField[];
  /** Частини, яких Shopify не віддав (код помилки). */
  errors: Array<{ part: ProductFieldsPart; code: string }>;
  /** false — огляд неповний: частина недоступна або каталог більший за межу читання. */
  complete: boolean;
}

/** Межа одного огляду — 800 товарів і 1600 варіантів: далі каталог читався б надто довго. */
const MAX_PAGES = 100;
const MAX_FIELDS = 500;

/** Метаполя товару, які застосунок читає щодня сам (graphql.ts), — не знахідка. */
const ALREADY_READ = new Set(["logistics.customs_description", "logistics.customs_description_uk", "logistics.material"]);

// ---------------------------------------------------------------------------
// На що схоже поле
// ---------------------------------------------------------------------------

type DimensionKind = "length" | "width" | "height";
type DimensionUnit = ShopifyDimensionsMapping["unit"];

const wordsOf = (text: string) =>
  text
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

const DIMENSION_WORDS = new Map<string, DimensionKind>([
  ...["length", "довжина", "длина", "dovzhyna", "dovzhina", "dlina"].map((w) => [w, "length"] as const),
  ...["width", "ширина", "shyryna", "shirina"].map((w) => [w, "width"] as const),
  ...["height", "висота", "высота", "vysota", "visota"].map((w) => [w, "height"] as const),
]);
const UNIT_WORDS = new Map<string, DimensionUnit>([
  ...["mm", "мм"].map((w) => [w, "mm"] as const),
  ...["cm", "см"].map((w) => [w, "cm"] as const),
  ...["m", "м"].map((w) => [w, "m"] as const),
  ...["in", "inch", "inches"].map((w) => [w, "in"] as const),
]);
/** Слова, з якими габарит лишається габаритом самого товару або його упаковки. */
const NEUTRAL_WORDS = new Set(
  (
    "custom field product products item variant package packaging parcel box shipping outer overall total dimension dimensions size the of " +
    "товар товару упаковка упаковки коробка коробки посилка посилки габарит габарити розмір розміри загальна"
  ).split(" "),
);

/** Габарит товару: рівно один вимір і жодного стороннього слова («Handlebar width» — розмір деталі, а не товару). */
function dimensionByName(words: string[]): DimensionKind | null {
  const kinds = new Set<DimensionKind>();
  for (const word of words) {
    const kind = DIMENSION_WORDS.get(word);
    if (kind) kinds.add(kind);
    else if (!UNIT_WORDS.has(word) && !NEUTRAL_WORDS.has(word) && !/^\d+$/.test(word)) return null;
  }
  return kinds.size === 1 ? [...kinds][0]! : null;
}

const HS = / (hs|hts|hscode|htscode|taric|tariff|commodity|harmoni[sz]ed|уктзед|тнвэд|тнвед|укт зед|тн в[эе]д|customs (code|number)|(митний|таможенный) (код|номер)) /;
const CUSTOMS = / (customs|declaration|declared|митн\S*|тамож\S*|деклар\S*) /;
const DESCRIPTION = / (description|desc|name|title|contents?|опис|назва|найменування|описание|наименование) /;
const COUNTRY = / (origin|made in|(country|країна|страна) (of )?(manufactur|виробн|производ)\S*|походження|происхождения) /;
const WEIGHT = / (weight|вага|ваги|вес|веса|маса|масса|mass|vaga|vaha) /;
/** Допустиме навантаження — теж «weight», але це не вага товару. */
const LOAD = / (max|maximum|limit|load|capacity|rider|user|person|макс|максимальн\S*|допустим\S*|навантаження|нагрузка) /;
const MATERIAL = / (materials?|матеріали?|матеріалу|материалы?|материала) /;

function kindByName(key: string, name: string): ProductFieldKind {
  const [k, n] = [wordsOf(key), wordsOf(name)];
  const dimension = dimensionByName([...k, ...n]);
  if (dimension) return dimension;
  const text = ` ${k.join(" ")} | ${n.join(" ")} `;
  if (HS.test(text)) return "hs";
  if (CUSTOMS.test(text) && DESCRIPTION.test(text)) return "customs_description";
  if (COUNTRY.test(text)) return "country";
  if (WEIGHT.test(text) && !LOAD.test(text)) return "weight";
  return MATERIAL.test(text) ? "material" : "other";
}

/** Чи має значення вигляд, якого чекаємо від такого поля. */
function valueFits(kind: ProductFieldKind, field: GqlMetafield): boolean {
  const value = field.value.trim();
  switch (kind) {
    case "hs":
      return /^\d{6,14}$/.test(value.replace(/[\s.-]/g, ""));
    case "length":
    case "width":
    case "height":
      return SHOPIFY_DIMENSION_UNITS.some((unit) => metafieldToMm(field, unit) !== null);
    case "weight":
      return field.type === "weight" || (/^\d+([.,]\d+)?\s*(g|gr|kg|lbs?|oz|гр?|кг)?$/i.test(value) && /[1-9]/.test(value));
    case "country":
      return /^[\p{L} .,'’()-]{2,60}$/u.test(value);
    case "material":
      return field.type.endsWith("reference") || /\p{L}{2}/u.test(value);
    case "customs_description":
      return /\p{L}{3}/u.test(value);
    case "other":
      return false;
  }
}

// ---------------------------------------------------------------------------
// Читання
// ---------------------------------------------------------------------------

/** Усі сторінки переліку; false — межу сторінок досягнуто або Shopify не дав курсора. */
async function eachNode<T>(page: (after: string | null) => Promise<GqlPage<T>>, visit: (node: T) => Promise<void> | void): Promise<boolean> {
  let after: string | null = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const { nodes, pageInfo }: GqlPage<T> = await page(after);
    for (const node of nodes) await visit(node);
    if (!pageInfo.hasNextPage) return true;
    if (!pageInfo.endCursor) return false;
    after = pageInfo.endCursor;
  }
  return false;
}

interface FieldStat extends ShopifyProductField {
  /** Тип указало визначення поля (важливіший за типи окремих значень). */
  defined: boolean;
  /** Значень, схожих на очікувані для такої назви. */
  fitting: number;
}

/** Огляд полів активних товарів і варіантів; підсумок зберігається й повертається. */
export async function scanShopifyProductFields(db: Db, admin: AdminGraphql, now: Date): Promise<ShopifyProductFields> {
  const stats = new Map<string, FieldStat>();
  const seen = { product: 0, variant: 0 };
  const errors: ShopifyProductFields["errors"] = [];
  let complete = true;

  const stat = (owner: "product" | "variant", namespace: string, key: string, type: string, name?: string): FieldStat | null => {
    if (owner === "product" && ALREADY_READ.has(`${namespace}.${key}`)) return null;
    const id = JSON.stringify([owner, namespace, key]);
    const known = stats.get(id);
    if (known) {
      if (!known.defined && known.type !== type) known.type = "mixed";
      return known;
    }
    const added = { owner, namespace, key, name: name || key, type, filled: 0, looksLike: kindByName(key, name ?? ""), defined: name !== undefined, fitting: 0 };
    stats.set(id, added);
    return added;
  };
  const part = async (id: ProductFieldsPart, read: () => Promise<boolean>) => {
    try {
      if (!(await read())) complete = false;
    } catch (e) {
      if (!(e instanceof ShopifyApiError) || e.retryable) throw e;
      errors.push({ part: id, code: e.code ?? "UNKNOWN" });
      complete = false;
    }
  };

  const definitions = (owner: "product" | "variant", ownerType: "PRODUCT" | "PRODUCTVARIANT") => () =>
    eachNode(
      async (after) => (await admin<GqlFieldDefinitionsPage>(PRODUCT_FIELD_DEFINITIONS_QUERY, { ownerType, first: FIELD_DEFINITIONS_PAGE_SIZE, after })).metafieldDefinitions,
      (d) => {
        // Поле, якого не заповнено в жодного товару магазину, даних не має.
        if (d.metafieldsCount > 0) stat(owner, d.namespace, d.key, d.type.name, d.name);
      },
    );
  const metafields = (owner: "product" | "variant", query: string, size: { first: number; metafields: number }) => async () => {
    let whole = true;
    const count = (m: GqlMetafield) => {
      if (/^(\[\]|\{\})?$/.test(m.value.trim())) return;
      const s = stat(owner, m.namespace, m.key, m.type);
      if (!s) return;
      s.filled++;
      if (valueFits(s.looksLike, m)) s.fitting++;
    };
    const pages = await eachNode(
      async (after) => (await admin<GqlMetafieldOwnersPage>(query, { ...size, after })).owners,
      async (node) => {
        seen[owner]++;
        node.metafields.nodes.forEach(count);
        const { hasNextPage, endCursor } = node.metafields.pageInfo;
        if (!hasNextPage) return;
        const rest =
          endCursor !== null &&
          (await eachNode(async (after) => {
            const more = await admin<GqlMoreMetafields>(MORE_METAFIELDS_QUERY, { id: node.id, first: MORE_METAFIELDS_PAGE_SIZE, after: after ?? endCursor });
            return more.node?.metafields ?? { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
          }, count));
        whole = whole && rest;
      },
    );
    return pages && whole;
  };

  await part("productDefinitions", definitions("product", "PRODUCT"));
  await part("variantDefinitions", definitions("variant", "PRODUCTVARIANT"));
  await part(
    "productMetafields",
    metafields("product", ACTIVE_PRODUCT_METAFIELDS_QUERY, { first: METAFIELD_PRODUCTS_PAGE_SIZE, metafields: PRODUCT_METAFIELDS_FIRST }),
  );
  await part(
    "variantMetafields",
    metafields("variant", ACTIVE_VARIANT_METAFIELDS_QUERY, { first: METAFIELD_VARIANTS_PAGE_SIZE, metafields: VARIANT_METAFIELDS_FIRST }),
  );
  let withCountryCodes = 0;
  await part("countryHsCodes", () =>
    eachNode(
      async (after) =>
        (await admin<GqlVariantCountryHsCodesPage>(VARIANT_COUNTRY_HS_CODES_QUERY, { first: COUNTRY_HS_VARIANTS_PAGE_SIZE, after, codes: COUNTRY_HS_CODES_FIRST }))
          .productVariants,
      (v) => {
        if (v.inventoryItem?.countryHarmonizedSystemCodes.nodes.some((c) => c.harmonizedSystemCode)) withCountryCodes++;
      },
    ),
  );

  const fields: ShopifyProductField[] = [...stats.values()].map(({ defined: _defined, fitting, ...f }) => ({
    ...f,
    // Назви замало: щонайменше половина значень має відповідати їй.
    looksLike: fitting * 2 >= f.filled ? f.looksLike : "other",
  }));
  if (withCountryCodes > 0) {
    fields.push({
      owner: "inventoryItem",
      namespace: "",
      key: "countryHarmonizedSystemCodes",
      name: "Country harmonized system codes",
      type: "CountryHarmonizedSystemCode",
      filled: withCountryCodes,
      looksLike: "hs",
    });
  }
  fields.sort((a, b) => Number(b.looksLike !== "other") - Number(a.looksLike !== "other") || b.filled - a.filled);
  if (fields.length > MAX_FIELDS) complete = false;
  const result: ShopifyProductFields = {
    at: now.toISOString(),
    products: seen.product,
    variants: seen.variant,
    fields: fields.slice(0, MAX_FIELDS),
    errors,
    complete,
  };
  await writeAppState(db, await slot(db), result, { now, actorId: SYSTEM_ACTOR.id });
  logger.info("shopify.product_fields_scanned", {
    products: result.products,
    variants: result.variants,
    fields: result.fields.length,
    errors: errors.length,
    complete,
  });
  return result;
}

/** Значення полів, схожих на HS-код чи матеріал, активних товарів (id товару Shopify → поле → значення). Лише читання; не зберігається. */
export async function readCustomsFieldValues(admin: AdminGraphql, fields: readonly ShopifyProductField[]): Promise<Array<{ productId: string; values: Record<string, string> }>> {
  const wanted = new Set(fields.filter((f) => f.owner === "product" && (f.looksLike === "hs" || f.looksLike === "material")).map((f) => `${f.namespace}.${f.key}`));
  const found: Array<{ productId: string; values: Record<string, string> }> = [];
  if (wanted.size === 0) return found;
  await eachNode(
    async (after) =>
      (await admin<GqlMetafieldOwnersPage>(ACTIVE_PRODUCT_METAFIELDS_QUERY, { first: METAFIELD_PRODUCTS_PAGE_SIZE, metafields: PRODUCT_METAFIELDS_FIRST, after })).owners,
    (node) => {
      const own = node.metafields.nodes.filter((m) => wanted.has(`${m.namespace}.${m.key}`) && m.value.trim());
      if (own.length) found.push({ productId: node.id, values: Object.fromEntries(own.map((m) => [`${m.namespace}.${m.key}`, m.value.trim()])) });
    },
  );
  return found;
}

const slot = async (db: Db): Promise<AppStateSlot> => ({ key: "state.shopify_product_fields", format: 1, shop: await boundShop(db) });

/** Останній збережений огляд прив'язаного магазину або null. */
export async function loadShopifyProductFields(db: Db): Promise<ShopifyProductFields | null> {
  return (await readAppState<ShopifyProductFields>(db, await slot(db)))?.data ?? null;
}

// ---------------------------------------------------------------------------
// Габарити: де вони в Shopify
// ---------------------------------------------------------------------------

/** Одиниця з назви поля («length_mm», «Довжина, см»); жодної або кілька → null. */
function unitByName(field: ShopifyProductField): DimensionUnit | null {
  // «Length in cm» — прийменник, а не дюйми.
  const text = `${field.key} ${field.name}`.replace(/([\s_-])in[\s_-]+(?=[mc]?m\b)/gi, "$1");
  const units = new Set(wordsOf(text).flatMap((w) => UNIT_WORDS.get(w) ?? []));
  return units.size === 1 ? [...units][0]! : null;
}

/**
 * Відповідність для warehouse.shopifyDimensions — лише коли вибирати нема з чого: заповнені поля варіантів утворюють рівно
 * один повний набір (простір імен з однією довжиною, однією шириною й однією висотою одного типу). Тип `dimension` несе
 * одиницю в кожному значенні; для чисел одиниця має бути в назвах усіх полів. Інакше null — поля вибирає власник.
 */
export function dimensionsMappingFrom(fields: readonly ShopifyProductField[]): ShopifyDimensionsMapping | null {
  const filled = fields.filter((f) => f.owner === "variant" && f.filled > 0);
  const sets = [...new Set(filled.map((f) => f.namespace))]
    .map((namespace) => (["length", "width", "height"] as const).map((kind) => filled.filter((f) => f.namespace === namespace && f.looksLike === kind)))
    .filter((set) => set.every((candidates) => candidates.length > 0));
  if (sets.length !== 1 || sets[0]!.some((candidates) => candidates.length > 1)) return null;
  const [length, width, height] = sets[0]!.map((candidates) => candidates[0]!) as [ShopifyProductField, ShopifyProductField, ShopifyProductField];

  // Синхронізація габаритів читає ті самі ключі й у товару (коли у варіанта порожньо) — вони мають означати те саме.
  const ofProduct = fields.filter(
    (f) => f.owner === "product" && f.filled > 0 && f.namespace === length.namespace && [length.key, width.key, height.key].includes(f.key),
  );
  const used = [length, width, height, ...ofProduct];
  if (used.some((f) => f.type !== length.type)) return null;
  let unit: DimensionUnit | null = null;
  if (length.type === "dimension") unit = "cm";
  else if (/^(number_integer|number_decimal|single_line_text_field)$/.test(length.type)) {
    unit = unitByName(length);
    if (used.some((f) => unitByName(f) !== unit)) return null;
  }
  if (!unit) return null;
  const parsed = shopifyDimensionsSchema.safeParse({ namespace: length.namespace, lengthKey: length.key, widthKey: width.key, heightKey: height.key, unit });
  return parsed.success && dimensionsMappingConfigured(parsed.data) ? parsed.data : null;
}
