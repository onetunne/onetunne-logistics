import type { IssueCode, LineItemInput, ValidationIssue, VariantCustomsField } from "./types";

/**
 * Перевірка товарів і митних даних. Дані товарів НІКОЛИ не виправляються автоматично —
 * лише повідомляються проблеми (виправлення — у картці товару).
 */

/** HS-код: лише цифри, якщо після видалення крапок і пробілів залишилось 6–10 цифр; інакше null. */
export function normalizeHsCode(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const digits = raw.replace(/[.\s]/g, "");
  return /^\d{6,10}$/.test(digits) ? digits : null;
}

/** Десятковий рядок > 0 (напр. "24.90"). */
export function isPositiveDecimal(value: string): boolean {
  const v = value.trim();
  return /^\d+(?:\.\d+)?$/.test(v) && /[1-9]/.test(v);
}

function blank(value: string | null): boolean {
  return value === null || value.trim() === "";
}

/** Вага відома: скінченне число більше за нуль. */
export function isKnownWeight(grams: number | null | undefined): grams is number {
  return typeof grams === "number" && Number.isFinite(grams) && grams > 0;
}

/**
 * Вагу єдиної позиції дає зважена посилка: перевізник і митниця отримують для неї вагу посилки (документація Nova Post:
 * сума ваг товарів дорівнює вазі посилок), тож вага в картці товару не потрібна. Дві й більше позиції — ні: як вага
 * ділиться між ними, невідомо, а вигадувати не можна. items — лише ті, що відправляються (toValidationInput).
 */
export function lineWeighedAsParcel(items: readonly unknown[], parcelWeightGrams: number | null | undefined): boolean {
  return items.length === 1 && isKnownWeight(parcelWeightGrams);
}

/**
 * Митний опис англійською — лише власний опис товару (опис «за замовчуванням» із налаштувань не підставляється:
 * рішення власника 2026-12-19, у накладну йдуть лише справжні дані товару). Вага — з картки товару або, для єдиної
 * позиції, зі зваженої посилки (lineWeighedAsParcel).
 */
export function validateProducts(items: readonly LineItemInput[], parcelWeightGrams: number | null = null): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (items.length === 0) {
    issues.push({ code: "ORDER_NO_ITEMS", severity: "error", field: "order", params: {}, suggestion: null });
    return issues;
  }

  const seenVariants = new Set<string>();
  for (const item of items) {
    const lineField = `lineItem.${item.lineItemId}`;
    const title = item.title;

    if (!isPositiveDecimal(item.unitPrice)) {
      issues.push({ code: "PRODUCT_PRICE_INVALID", severity: "error", field: lineField, params: { title }, suggestion: null });
    }

    const variant = item.variant;
    if (variant === null) {
      issues.push({ code: "PRODUCT_NOT_LINKED", severity: "error", field: lineField, params: { title }, suggestion: null });
      continue;
    }

    // Проблеми варіанта — один раз, навіть якщо варіант повторюється в кількох позиціях.
    if (seenVariants.has(variant.variantId)) continue;
    seenVariants.add(variant.variantId);

    const params = { title, sku: variant.sku?.trim() || "—" };
    const add = (code: IssueCode, field: VariantCustomsField) =>
      issues.push({ code, severity: "error", field: `variant.${variant.variantId}.${field}`, params: { ...params }, suggestion: null });

    if (!isKnownWeight(variant.weightGrams) && !lineWeighedAsParcel(items, parcelWeightGrams)) add("PRODUCT_WEIGHT_MISSING", "weightGrams");

    if (blank(variant.hsCode)) add("PRODUCT_HS_CODE_MISSING", "hsCode");
    else if (normalizeHsCode(variant.hsCode) === null) add("PRODUCT_HS_CODE_INVALID", "hsCode");

    const origin = (variant.countryOfOrigin ?? "").trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(origin)) add("PRODUCT_ORIGIN_MISSING", "countryOfOrigin");

    if (blank(variant.customsDescription)) add("PRODUCT_CUSTOMS_DESCRIPTION_MISSING", "customsDescription");
  }

  return issues;
}
