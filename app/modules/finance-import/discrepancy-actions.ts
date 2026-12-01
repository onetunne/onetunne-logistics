/**
 * Етап 6, WP5: дії власника над розбіжностями доставки (docs/stage6-design.md §7.5) — чиста таблиця «код → дії».
 * Сервер (actOnInvoiceDiscrepancy) приймає лише дію з цієї таблиці для типу й стану розбіжності; сторінка рахунку
 * показує ті самі кнопки. «Зіставити із замовленням…» / «Позначити як не нашу витрату» — форми рядка (matchInvoiceLine /
 * ignoreInvoiceLine), а не дії розбіжності.
 */
import type { DiscrepancyCode } from "~/domain/finance";

export const DISCREPANCY_ACTIONS = ["accept", "expense_without_order", "credit_expected", "confirmed", "kept_both", "marked_duplicate", "not_ours", "replace_manual", "accept_as_order_expense", "ignore", "reopen"] as const;
export type DiscrepancyAction = (typeof DISCREPANCY_ACTIONS)[number];

/** Коди розбіжностей доставки (§7.5) — блоки «Розбіжності доставки» і «Розбіжності документа». */
export const SHIPPING_DISCREPANCY_CODES = [
  "unmatched_waybill",
  "unrecognized_number",
  "invalid_number",
  "ambiguous_match",
  "carrier_mismatch",
  "shipment_cancelled",
  "shipment_not_handed_over",
  "order_not_recognized",
  "currency_mismatch",
  "amount_vs_forecast",
  "weight_mismatch",
  "shipping_loss",
  "duplicate_in_file",
  "possible_double_billing",
  "similar_document",
  "credit_without_charge",
  "invoice_total_mismatch",
  "manual_cost_exists",
  "test_waybill_in_production",
] as const satisfies readonly DiscrepancyCode[];
export type ShippingDiscrepancyCode = (typeof SHIPPING_DISCREPANCY_CODES)[number];

const OPEN_ACTIONS: Readonly<Record<ShippingDiscrepancyCode, readonly DiscrepancyAction[]>> = {
  unmatched_waybill: ["expense_without_order", "not_ours"],
  unrecognized_number: ["not_ours", "ignore"],
  invalid_number: ["not_ours", "ignore"],
  ambiguous_match: ["expense_without_order"],
  carrier_mismatch: ["accept", "not_ours"],
  shipment_cancelled: ["accept_as_order_expense", "not_ours"],
  shipment_not_handed_over: ["accept"],
  order_not_recognized: ["accept"],
  currency_mismatch: ["accept"],
  amount_vs_forecast: ["accept"],
  weight_mismatch: ["accept", "credit_expected"],
  shipping_loss: ["accept"],
  duplicate_in_file: ["kept_both", "marked_duplicate"],
  possible_double_billing: ["confirmed", "credit_expected"],
  similar_document: ["confirmed"],
  credit_without_charge: ["accept"],
  invoice_total_mismatch: ["confirmed"],
  manual_cost_exists: ["replace_manual", "kept_both"],
  test_waybill_in_production: ["ignore"],
};

/** Дії, що прибирають рядок з обліку, потребують рядка документа. */
const NEEDS_LINE: ReadonlySet<DiscrepancyAction> = new Set(["not_ours", "marked_duplicate", "accept_as_order_expense"]);

export function isShippingDiscrepancy(type: string): type is ShippingDiscrepancyCode {
  return (SHIPPING_DISCREPANCY_CODES as readonly string[]).includes(type);
}

/** Дії для розбіжності (тип, стан, чи є рядок документа). Розв'язані / проігноровані — лише «Відкрити знову». */
export function discrepancyActionsFor(type: string, status: string, hasLine: boolean): DiscrepancyAction[] {
  if (!isShippingDiscrepancy(type)) return [];
  if (status !== "open") return ["reopen"];
  return OPEN_ACTIONS[type].filter((a) => hasLine || !NEEDS_LINE.has(a));
}
