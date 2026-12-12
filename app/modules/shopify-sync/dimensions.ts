/**
 * Габарити з метаполів Shopify → міліметри (чиста логіка, без бази).
 * - Тип `dimension`: JSON {"value": 44, "unit": "cm"}; одиниці Shopify — in, ft, yd, mm, cm, m.
 * - Числові типи (number_integer, number_decimal) і текст з одним числом — одиниця з налаштування.
 * Неоднозначне (кілька чисел, невідома одиниця, ≤ 0, понад MAX_DIMENSION_MM) → null: краще не мати габариту, ніж
 * підставити хибний (підбір коробки тоді лише підказує за вагою).
 */
import type { ShopifyDimensionsMapping } from "~/modules/settings/schema";

/** Найбільший допустимий габарит товару (як у ручних габаритах, products/customs-overrides.ts). */
export const MAX_DIMENSION_MM = 3_000;

const MM_PER_UNIT: Readonly<Record<string, number>> = {
  mm: 1,
  millimeters: 1,
  cm: 10,
  centimeters: 10,
  m: 1000,
  meters: 1000,
  in: 25.4,
  inches: 25.4,
  ft: 304.8,
  feet: 304.8,
  yd: 914.4,
  yards: 914.4,
};

export interface MetafieldLike {
  value: string;
  type: string;
}

function toMm(value: number, unit: string): number | null {
  const factor = MM_PER_UNIT[unit.trim().toLowerCase()];
  if (factor === undefined || !Number.isFinite(value) || value <= 0) return null;
  const mm = Math.round(value * factor);
  return mm >= 1 && mm <= MAX_DIMENSION_MM ? mm : null;
}

/** Одне число з тексту («44», «44,5», «44.5 cm»); кілька чисел або інший текст → null. */
function parseTextNumber(raw: string): { value: number; unit: string | null } | null {
  const m = /^\s*(\d+(?:[.,]\d+)?)\s*([A-Za-z]+)?\s*$/.exec(raw);
  if (!m) return null;
  return { value: Number(m[1]!.replace(",", ".")), unit: m[2] ?? null };
}

/** Значення метаполя → міліметри або null. */
export function metafieldToMm(field: MetafieldLike | null | undefined, defaultUnit: ShopifyDimensionsMapping["unit"]): number | null {
  if (!field || typeof field.value !== "string") return null;
  if (field.type === "dimension") {
    try {
      const parsed = JSON.parse(field.value) as { value?: unknown; unit?: unknown };
      const value = typeof parsed.value === "number" ? parsed.value : typeof parsed.value === "string" ? Number(parsed.value) : NaN;
      return typeof parsed.unit === "string" ? toMm(value, parsed.unit) : null;
    } catch {
      return null;
    }
  }
  if (field.type.startsWith("list.") || field.type === "json") return null;
  const parsed = parseTextNumber(field.value);
  if (!parsed) return null;
  return toMm(parsed.value, parsed.unit ?? defaultUnit);
}

export interface DimensionSource {
  length: MetafieldLike | null;
  width: MetafieldLike | null;
  height: MetafieldLike | null;
}

export type DimensionsResult =
  | { kind: "complete"; lengthMm: number; widthMm: number; heightMm: number; source: "variant" | "product" }
  | { kind: "partial" }
  | { kind: "missing" };

function read(src: DimensionSource, unit: ShopifyDimensionsMapping["unit"]) {
  return [metafieldToMm(src.length, unit), metafieldToMm(src.width, unit), metafieldToMm(src.height, unit)] as const;
}

/**
 * Габарити варіанта: метаполя варіанта, інакше — товару. Лише повний набір із ОДНОГО джерела (не змішуємо довжину
 * варіанта з висотою товару). Будь-яке задане, але нерозібране значення → partial.
 */
export function resolveDimensions(variant: DimensionSource, product: DimensionSource, unit: ShopifyDimensionsMapping["unit"]): DimensionsResult {
  let partial = false;
  for (const [source, src] of [
    ["variant", variant],
    ["product", product],
  ] as const) {
    const present = [src.length, src.width, src.height].filter((f) => f && f.value !== "").length;
    if (present === 0) continue;
    const [l, w, h] = read(src, unit);
    if (present === 3 && l !== null && w !== null && h !== null) return { kind: "complete", lengthMm: l, widthMm: w, heightMm: h, source };
    partial = true;
  }
  return partial ? { kind: "partial" } : { kind: "missing" };
}

/** Визначення метаполя схоже на габарит (для підказки власнику в діагностиці). */
export function looksLikeDimensionDefinition(def: { key: string; name: string; type: { name: string } }): boolean {
  if (def.type.name === "dimension") return true;
  if (!/^(number_integer|number_decimal|single_line_text_field)$/.test(def.type.name)) return false;
  return /(length|width|height|depth|size|dimension|dlina|dovzh|shyr|vys|довж|шир|вис|глиб|розмір|габарит)/i.test(`${def.key} ${def.name}`);
}
