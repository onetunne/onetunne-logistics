/**
 * Етап 6, WP5: зіставлення рядків рахунку з накладними й правила розбіжностей (docs/stage6-design.md §7.4–§7.6) —
 * чисті функції (ті самі правила, що незалежна модель WP12a tests/stage6/reference/model/invoice-import.ts).
 *
 * Коди рядка: `matched`, `shipment_not_handed_over`, `order_not_recognized` — проводяться на замовлення (два останні —
 * разом із розбіжністю); `shipment_cancelled`, `unmatched_waybill`, `invalid_number`, `ambiguous_match`,
 * `carrier_mismatch`, `no_number` — нерозподілені (`shipping_unallocated`; мито без замовлення — `duties_paid`), доки
 * власник не зіставить вручну / «Прийняти як витрату замовлення».
 */
import type { ChargeType, WaybillNumberClass } from "~/domain/finance";
import { abs } from "./money-utils";
import type { ImportRowLine } from "./rows";

export type LineCode =
  | "matched"
  | "invalid_number"
  | "unmatched_waybill"
  | "ambiguous_match"
  | "carrier_mismatch"
  | "shipment_cancelled"
  | "shipment_not_handed_over"
  | "order_not_recognized"
  | "no_number";

/** Коди, що проводяться на замовлення. */
export const ORDER_LINE_CODES: ReadonlySet<LineCode> = new Set(["matched", "shipment_not_handed_over", "order_not_recognized"]);

/** Накладна-кандидат (відправлення застосунку — усі генерації; зовнішній номер замовлення). */
export interface WaybillCandidate {
  kind: "shipment" | "external";
  id: string;
  orderId: string;
  /** null — зовнішній номер без перевізника (Shopify trackingInfo): збіг для будь-якого перевізника. */
  carrierCode: string | null;
  numberNorm: string;
  /** Відправлення скасоване / невдале. */
  cancelled: boolean;
  /** Передано перевізнику (зовнішній номер — так). */
  handedOver: boolean;
  /** order_finance.state (null — ще не синхронізовано, як open). */
  orderState: string | null;
  /** Платна вага відправлення застосунку (у зовнішніх ваги немає). */
  weightGrams: number | null;
}

export interface LineMatch {
  code: LineCode;
  /** Замовлення, на яке проводиться рядок (лише ORDER_LINE_CODES). */
  orderId: string | null;
  /** Знайдене замовлення (зокрема для скасованого відправлення) — для розбіжності й «Прийняти як витрату замовлення». */
  foundOrderId: string | null;
  candidate: WaybillCandidate | null;
}

const preference = (c: WaybillCandidate) => (c.kind === "shipment" && !c.cancelled ? 0 : c.kind === "external" ? 1 : 2);

/** Зіставлення номера (точне після нормалізації, §7.4). */
export function matchLine(line: Pick<ImportRowLine, "waybillNorm" | "invalidNumber">, carrierCode: string, candidates: readonly WaybillCandidate[]): LineMatch {
  if (!line.waybillNorm) return { code: line.invalidNumber ? "invalid_number" : "no_number", orderId: null, foundOrderId: null, candidate: null };
  const same = candidates.filter((c) => c.numberNorm === line.waybillNorm);
  const mine = same.filter((c) => c.carrierCode === null || c.carrierCode === carrierCode);
  if (mine.length === 0) return { code: same.length > 0 ? "carrier_mismatch" : "unmatched_waybill", orderId: null, foundOrderId: null, candidate: null };
  const orders = [...new Set(mine.map((c) => c.orderId))];
  if (orders.length > 1) return { code: "ambiguous_match", orderId: null, foundOrderId: null, candidate: null };
  const c = [...mine].sort((a, b) => preference(a) - preference(b) || (a.id < b.id ? -1 : 1))[0]!;
  if (c.cancelled) return { code: "shipment_cancelled", orderId: null, foundOrderId: c.orderId, candidate: c };
  if (c.orderState === "closed_unrecognized") return { code: "order_not_recognized", orderId: c.orderId, foundOrderId: c.orderId, candidate: c };
  if (!c.handedOver) return { code: "shipment_not_handed_over", orderId: c.orderId, foundOrderId: c.orderId, candidate: c };
  return { code: "matched", orderId: c.orderId, foundOrderId: c.orderId, candidate: c };
}

/** Кортеж (номер, послуга, сума, валюта) — дублікати у файлі й схожі документи (§7.5). */
export function tupleKey(l: { waybillNorm: string | null; waybillRaw: string | null; serviceName: string | null; amount: string; currency: string }): string {
  return `${l.waybillNorm ?? l.waybillRaw ?? ""}\u0000${(l.serviceName ?? "").toLowerCase()}\u0000${l.amount}\u0000${l.currency}`;
}

/** Індекси рядків, що повторюють попередній кортеж (`duplicate_in_file`; обидва рядки проводяться, доки власник не вирішить). */
export function duplicatesInFile(lines: ReadonlyArray<Parameters<typeof tupleKey>[0]>): number[] {
  const seen = new Set<string>();
  const out: number[] = [];
  lines.forEach((l, i) => {
    const k = tupleKey(l);
    if (seen.has(k)) out.push(i);
    seen.add(k);
  });
  return out;
}

/** ≥ 50 % рядків нового документа мають той самий кортеж в іншому документі (§7.5 `similar_document`). */
export function isSimilarDocument(newKeys: readonly string[], otherKeys: ReadonlySet<string>): boolean {
  if (newKeys.length === 0) return false;
  const same = newKeys.filter((k) => otherKeys.has(k)).length;
  return same * 2 >= newKeys.length;
}

export interface VarianceThresholds {
  percent: number;
  /** Мінімальна сума в мінорних одиницях валюти порівняння. */
  minMinor: bigint;
  weightPercent: number;
  weightMinGrams: number;
  lossMinMinor: bigint;
}

/** amount_vs_forecast: |факт − прогноз| > max(percent % прогнозу, мінімум). */
export function amountVsForecast(actualMinor: bigint, forecastMinor: bigint, t: VarianceThresholds): boolean {
  // Як модель WP12a: відсоток прогнозу з округленням половина від нуля.
  const n = abs(forecastMinor) * BigInt(t.percent);
  const pct = (2n * n + 100n) / 200n;
  const threshold = pct > t.minMinor ? pct : t.minMinor;
  return abs(actualMinor - forecastMinor) > threshold;
}

/** weight_mismatch: платна вага − вага відправлення > max(weightPercent %, weightMinGrams). */
export function weightMismatch(billedGrams: number, shipmentGrams: number, t: VarianceThresholds): boolean {
  return billedGrams - shipmentGrams > Math.max((shipmentGrams * t.weightPercent) / 100, t.weightMinGrams);
}

/** shipping_loss: фактична доставка − сплачено покупцем > lossMin. */
export function shippingLoss(actualMinor: bigint, paidMinor: bigint, t: VarianceThresholds): { lossMinor: bigint; flagged: boolean } {
  const lossMinor = actualMinor - paidMinor;
  return { lossMinor, flagged: lossMinor > t.lossMinMinor };
}

/** manual_cost_exists: ручна вартість доставки + рядок delivery; ручне мито + рядок customs_duty. */
export function manualCostConflict(manual: { shipping: boolean; duties: boolean }, chargeType: ChargeType): "shipping_cost" | "duties_paid" | null {
  if (chargeType === "delivery" && manual.shipping) return "shipping_cost";
  if (chargeType === "customs_duty" && manual.duties) return "duties_paid";
  return null;
}

/** Типи вартості відправлення для «прогноз vs факт» (§7.7). */
export const SHIPMENT_COST_TYPES: ReadonlySet<ChargeType> = new Set(["delivery", "additional_service", "insurance", "other", "credit"]);
/** Фактична доставка замовлення (shipping_cost, §7.2) для shipping_loss. */
export const SHIPPING_COST_TYPES: ReadonlySet<ChargeType> = new Set(["delivery", "additional_service", "storage", "insurance", "other", "credit"]);

/** Клас номера — `test` у робочому режимі → test_waybill_in_production. */
export function isTestNumberInProduction(cls: WaybillNumberClass | null, mode: "demo" | "production"): boolean {
  return mode === "production" && cls === "test";
}
