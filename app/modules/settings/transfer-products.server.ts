/**
 * Розділ «products» файлу налаштувань: митні дані, вага й габарити товарів (перевизначення застосунку —
 * `product_variants.customs_overrides`, пріоритет над Shopify). Shopify НЕ змінюється.
 *
 * Навіщо: власник надсилає дані товарів (HS-код, країна походження, митний опис, вага…) — їх вносять одним файлом,
 * а не вручну по кожному варіанту на сторінці «Товари».
 *
 * Правила:
 * - рядок файлу знаходить товар ОДНІЄЮ ознакою: `shopifyVariantId` | `sku` | `product` (+ `variant`);
 *   `product` без `variant` — усі живі варіанти товару; назви порівнюються без регістру, зайвих пробілів і різниці
 *   тире/лапок; кілька товарів з однаковою назвою — береться єдиний активний, інакше помилка «уточніть»;
 * - видалені в Shopify варіанти (`removed_at`) не змінюються;
 * - поля — ті самі, що на сторінці «Товари» (`customsOverridesInputSchema`); `null` — прибрати перевизначення
 *   (повернутися до значення з Shopify); поля, яких немає в рядку, лишаються як були;
 * - усе перевіряється ДО запису (жодного товару не знайдено / неоднозначно / два рядки дають різні значення —
 *   нічого не записано); запис — одна транзакція, повторний імпорт того самого файлу нічого не змінює;
 * - після запису — повторна перевірка замовлень із цими товарами (як після зміни на сторінці; накладні не створюються).
 */
import { inArray, isNull, eq } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { products, productVariants } from "~/db/schema";
import { requirePermission } from "~/domain/permissions";
import { revalidateOrdersAfterVariantEdit, writeVariantOverridesInTx } from "~/modules/orders/workflow.server";
import {
  customsOverridesInputSchema,
  OVERRIDE_FIELDS,
  readOverrides,
  type CustomsOverrides,
  type OverrideField,
} from "~/modules/products/customs-overrides";
import type { ServiceContext } from "~/server/types";

/** Найбільша кількість рядків товарів в одному файлі. */
export const SETTINGS_FILE_MAX_PRODUCTS = 2000;

const SELECTOR_FIELDS = ["shopifyVariantId", "sku", "product", "variant"] as const;
/** Довідкові поля (у файлі для людини; під час імпорту не використовуються). */
const INFO_FIELDS = ["label"] as const;
const SHOPIFY_VARIANT_GID = /^gid:\/\/shopify\/ProductVariant\/\d{1,20}$/;
const MAX_NAME_LENGTH = 255;
const MAX_LABEL_LENGTH = 300;

export interface ProductIssue {
  where: string;
  field: string;
  code: string;
}

export type ProductSelector =
  | { kind: "gid"; gid: string }
  | { kind: "sku"; sku: string }
  | { kind: "title"; product: string; variant: string | null };

/** Зміна одного варіанта: значення — встановити, null — прибрати перевизначення. */
export type ProductPatch = Partial<Record<OverrideField, string | number | null>>;

export interface ProductEntry {
  index: number;
  selector: ProductSelector;
  patch: ProductPatch;
}

export interface CatalogVariant {
  id: string;
  productId: string;
  productTitle: string;
  productStatus: string | null;
  title: string;
  sku: string | null;
  gid: string | null;
  overrides: CustomsOverrides;
}

export interface PlannedProductChange {
  variantId: string;
  patch: ProductPatch;
  same: boolean;
}

const where = (index: number) => `products[${index}]`;

/** Назва для порівняння: без регістру, зайвих пробілів, з однаковими тире й лапками. */
export function normalizeCatalogName(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\u2018\u2019\u201A\u201B\u02BC\u0060\u00B4]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u00AB\u00BB]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase("uk");
}

function stableJson(value: unknown): string {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Застосувати зміну до наявних перевизначень (чиста функція). */
export function applyProductPatch(current: CustomsOverrides, patch: ProductPatch): CustomsOverrides {
  const next: Record<string, unknown> = { ...current };
  for (const [field, value] of Object.entries(patch)) {
    if (value === null) delete next[field];
    else if (value !== undefined) next[field] = value;
  }
  return readOverrides(next);
}

function parseSelector(raw: Record<string, unknown>, index: number, issues: ProductIssue[]): ProductSelector | null {
  const has = (k: string) => raw[k] !== undefined;
  const kinds = [has("shopifyVariantId"), has("sku"), has("product") || has("variant")].filter(Boolean).length;
  if (kinds !== 1 || (has("variant") && !has("product"))) {
    issues.push({ where: where(index), field: "", code: "settings.transfer.issue.productSelector" });
    return null;
  }
  if (has("shopifyVariantId")) {
    const rawId = raw.shopifyVariantId;
    const text = typeof rawId === "string" ? rawId.trim() : typeof rawId === "number" && Number.isSafeInteger(rawId) ? String(rawId) : "";
    const gid = /^\d{1,20}$/.test(text) ? `gid://shopify/ProductVariant/${text}` : SHOPIFY_VARIANT_GID.test(text) ? text : null;
    if (!gid) {
      issues.push({ where: where(index), field: "shopifyVariantId", code: "settings.transfer.issue.invalid" });
      return null;
    }
    return { kind: "gid", gid };
  }
  if (has("sku")) {
    const sku = typeof raw.sku === "string" ? raw.sku.trim() : "";
    if (sku === "" || sku.length > MAX_NAME_LENGTH) {
      issues.push({ where: where(index), field: "sku", code: "settings.transfer.issue.invalid" });
      return null;
    }
    return { kind: "sku", sku };
  }
  const product = typeof raw.product === "string" ? raw.product.trim() : "";
  if (product === "" || product.length > MAX_NAME_LENGTH) {
    issues.push({ where: where(index), field: "product", code: "settings.transfer.issue.invalid" });
    return null;
  }
  if (!has("variant")) return { kind: "title", product, variant: null };
  const variant = typeof raw.variant === "string" ? raw.variant.trim() : "";
  if (variant === "" || variant.length > MAX_NAME_LENGTH) {
    issues.push({ where: where(index), field: "variant", code: "settings.transfer.issue.invalid" });
    return null;
  }
  return { kind: "title", product, variant };
}

/**
 * Розбір рядків «products» (без бази): невідомі поля, ознака товару, значення полів (ті самі правила, що на сторінці
 * «Товари»). Помилки — у `issues`; повертає лише коректні рядки.
 */
export function parseProductEntries(rawEntries: readonly Record<string, unknown>[], issues: ProductIssue[]): ProductEntry[] {
  const out: ProductEntry[] = [];
  for (const [index, raw] of rawEntries.entries()) {
    const before = issues.length;
    for (const key of Object.keys(raw)) {
      const known =
        (SELECTOR_FIELDS as readonly string[]).includes(key) ||
        (INFO_FIELDS as readonly string[]).includes(key) ||
        (OVERRIDE_FIELDS as readonly string[]).includes(key);
      if (!known) issues.push({ where: where(index), field: key, code: "settings.transfer.issue.unknownField" });
    }
    const selector = parseSelector(raw, index, issues);
    if (raw.label !== undefined && (typeof raw.label !== "string" || raw.label.length > MAX_LABEL_LENGTH)) {
      issues.push({ where: where(index), field: "label", code: "settings.transfer.issue.invalid" });
    }

    const patch: ProductPatch = {};
    const toValidate: Record<string, string> = {};
    let fieldsGiven = 0;
    for (const field of OVERRIDE_FIELDS) {
      if (!(field in raw) || raw[field] === undefined) continue;
      fieldsGiven++;
      const value = raw[field];
      if (value === null) {
        patch[field] = null;
        continue;
      }
      if (typeof value !== "string" && !(typeof value === "number" && Number.isFinite(value))) {
        issues.push({ where: where(index), field, code: "settings.transfer.issue.invalid" });
        continue;
      }
      const text = String(value).trim();
      if (text === "") {
        issues.push({ where: where(index), field, code: "settings.transfer.issue.emptyValue" });
        continue;
      }
      toValidate[field] = text;
    }
    if (Object.keys(toValidate).length > 0) {
      const parsed = customsOverridesInputSchema.safeParse(toValidate);
      if (!parsed.success) {
        const fields = new Set(parsed.error.issues.map((i) => String(i.path[0] ?? "")));
        for (const field of fields) issues.push({ where: where(index), field, code: "settings.transfer.issue.invalid" });
      } else {
        for (const field of Object.keys(toValidate) as OverrideField[]) {
          const value = parsed.data[field];
          if (value === undefined) issues.push({ where: where(index), field, code: "settings.transfer.issue.invalid" });
          else patch[field] = value;
        }
      }
    }
    if (fieldsGiven === 0) issues.push({ where: where(index), field: "", code: "settings.transfer.issue.noProductFields" });
    if (issues.length === before && selector) out.push({ index, selector, patch });
  }
  return out;
}

/** Живі варіанти (не видалені в Shopify) з назвами товарів і поточними перевизначеннями. */
export async function loadLiveCatalog(db: DbOrTx): Promise<CatalogVariant[]> {
  const rows = await db
    .select({
      id: productVariants.id,
      productId: products.id,
      productTitle: products.title,
      productStatus: products.status,
      title: productVariants.title,
      sku: productVariants.sku,
      gid: productVariants.shopifyVariantId,
      overrides: productVariants.customsOverrides,
    })
    .from(productVariants)
    .innerJoin(products, eq(products.id, productVariants.productId))
    .where(isNull(productVariants.removedAt))
    .orderBy(products.title, productVariants.title, productVariants.id);
  return rows.map((r) => ({ ...r, overrides: readOverrides(r.overrides) }));
}

type Resolution = { ok: true; variants: CatalogVariant[] } | { ok: false; field: string; code: string };

/** Знайти варіанти за ознакою рядка (чиста функція над каталогом). */
export function resolveProductSelector(catalog: readonly CatalogVariant[], selector: ProductSelector): Resolution {
  const notFound = (field: string): Resolution => ({ ok: false, field, code: "settings.transfer.issue.productNotFound" });
  const ambiguous = (field: string): Resolution => ({ ok: false, field, code: "settings.transfer.issue.productAmbiguous" });
  if (selector.kind === "gid") {
    const found = catalog.filter((v) => v.gid === selector.gid);
    return found.length === 1 ? { ok: true, variants: found } : found.length === 0 ? notFound("shopifyVariantId") : ambiguous("shopifyVariantId");
  }
  if (selector.kind === "sku") {
    const key = normalizeCatalogName(selector.sku);
    const found = catalog.filter((v) => v.sku !== null && normalizeCatalogName(v.sku) === key);
    return found.length === 1 ? { ok: true, variants: found } : found.length === 0 ? notFound("sku") : ambiguous("sku");
  }
  const productKey = normalizeCatalogName(selector.product);
  const byProduct = new Map<string, CatalogVariant[]>();
  for (const v of catalog) {
    if (normalizeCatalogName(v.productTitle) !== productKey) continue;
    byProduct.set(v.productId, [...(byProduct.get(v.productId) ?? []), v]);
  }
  let candidates = [...byProduct.values()];
  if (candidates.length === 0) return notFound("product");
  if (candidates.length > 1) {
    // Кілька товарів з однаковою назвою (напр., старий в архіві) — береться єдиний активний.
    const active = candidates.filter((vs) => (vs[0]?.productStatus ?? "").toUpperCase() === "ACTIVE");
    if (active.length !== 1) return ambiguous("product");
    candidates = active;
  }
  const variants = candidates[0] ?? [];
  if (selector.variant === null) return { ok: true, variants };
  const variantKey = normalizeCatalogName(selector.variant);
  const found = variants.filter((v) => normalizeCatalogName(v.title) === variantKey);
  return found.length === 1 ? { ok: true, variants: found } : found.length === 0 ? notFound("variant") : ambiguous("variant");
}

/**
 * План зміни товарів: знаходить варіанти, об'єднує рядки (той самий варіант у кількох рядках — лише без
 * суперечностей), порівнює з поточними перевизначеннями. Без запису.
 */
export function planProductChanges(
  catalog: readonly CatalogVariant[],
  entries: readonly ProductEntry[],
  issues: ProductIssue[],
): PlannedProductChange[] {
  const byVariant = new Map<string, { patch: ProductPatch; variant: CatalogVariant }>();
  for (const entry of entries) {
    const resolved = resolveProductSelector(catalog, entry.selector);
    if (!resolved.ok) {
      issues.push({ where: where(entry.index), field: resolved.field, code: resolved.code });
      continue;
    }
    for (const variant of resolved.variants) {
      const planned = byVariant.get(variant.id) ?? { patch: {}, variant };
      for (const [field, value] of Object.entries(entry.patch) as [OverrideField, string | number | null][]) {
        if (field in planned.patch && stableJson(planned.patch[field]) !== stableJson(value)) {
          issues.push({ where: where(entry.index), field, code: "settings.transfer.issue.productConflict" });
          continue;
        }
        planned.patch[field] = value;
      }
      byVariant.set(variant.id, planned);
    }
  }
  return [...byVariant.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([variantId, { patch, variant }]) => ({
      variantId,
      patch,
      same: stableJson(applyProductPatch(variant.overrides, patch)) === stableJson(variant.overrides),
    }));
}

export interface ProductImportResult {
  updated: number;
  unchanged: number;
  ordersRevalidated: number;
}

/**
 * Запис плану однією транзакцією (рядки варіантів — FOR UPDATE за зростанням id; зміна накладається на ПОТОЧНІ
 * перевизначення, тож паралельна правка інших полів не губиться), потім повторна перевірка замовлень.
 */
export async function applyProductChanges(ctx: ServiceContext, planned: readonly PlannedProductChange[]): Promise<ProductImportResult> {
  const toWrite = planned.filter((p) => !p.same);
  let unchanged = planned.length - toWrite.length;
  if (toWrite.length === 0) return { updated: 0, unchanged, ordersRevalidated: 0 };
  requirePermission(ctx.actor, "orders.edit");
  const written = await ctx.db.transaction(async (tx) => {
    const ids = toWrite.map((p) => p.variantId);
    const rows = await tx
      .select({ id: productVariants.id, overrides: productVariants.customsOverrides })
      .from(productVariants)
      .where(inArray(productVariants.id, ids))
      .orderBy(productVariants.id)
      .for("update");
    const current = new Map(rows.map((r) => [r.id, readOverrides(r.overrides)]));
    const orderIds: string[] = [];
    let updated = 0;
    let same = 0;
    for (const p of toWrite) {
      const before = current.get(p.variantId);
      if (!before) continue; // товар видалили між перевіркою й записом — нічого змінювати
      const next = applyProductPatch(before, p.patch);
      if (stableJson(next) === stableJson(before)) {
        same++;
        continue;
      }
      const fields = OVERRIDE_FIELDS.filter((f) => stableJson(next[f]) !== stableJson(before[f]));
      orderIds.push(...(await writeVariantOverridesInTx(tx, ctx, p.variantId, next, { fields, via: "settings_import" })));
      updated++;
    }
    return { orderIds, updated, same };
  });
  unchanged += written.same;
  const ordersRevalidated = await revalidateOrdersAfterVariantEdit(ctx, written.orderIds);
  return { updated: written.updated, unchanged, ordersRevalidated };
}

/**
 * Експорт перевизначень (для резервної копії й повторного імпорту): ознака — номер варіанта Shopify, інакше
 * унікальний SKU, інакше назва товару й варіанта; `label` — лише для людини.
 */
export async function exportProductOverrides(db: DbOrTx): Promise<Record<string, unknown>[]> {
  const catalog = await loadLiveCatalog(db);
  const skuCount = new Map<string, number>();
  for (const v of catalog) {
    if (v.sku) skuCount.set(normalizeCatalogName(v.sku), (skuCount.get(normalizeCatalogName(v.sku)) ?? 0) + 1);
  }
  return catalog
    .filter((v) => Object.keys(v.overrides).length > 0)
    .map((v) => {
      const label = `${v.productTitle} · ${v.title}`.slice(0, MAX_LABEL_LENGTH);
      if (v.gid) return { shopifyVariantId: v.gid, label, ...v.overrides };
      if (v.sku && skuCount.get(normalizeCatalogName(v.sku)) === 1) return { sku: v.sku, label, ...v.overrides };
      return { product: v.productTitle, variant: v.title, ...v.overrides };
    });
}
