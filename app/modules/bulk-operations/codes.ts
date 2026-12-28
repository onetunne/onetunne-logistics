/**
 * Етап 7 (S7-3): коди масових операцій — причини блокування на перегляді й результати елементів (docs/stage7-design.md
 * §7.1). Чисті функції без бази й сервера: їх імпортують сервіси, сторінки (переклади `bulkOp.code.<код>`) і тести.
 *
 * Закритий перелік: у bulk_operation_items.result_code (CHECK `^[a-z][A-Za-z0-9_.]{0,79}$`) потрапляють ЛИШЕ ці коди —
 * ніколи текст перевізника, помилки SQL чи дані покупця. Невідомий код помилки сервісу → "error".
 */
import type { BlockedReason, CreateWaybillResult } from "~/modules/shipments/waybill.server";
import type { BulkItemStatus } from "~/modules/commands/types";

/** Причини, через які замовлення не стало елементом операції (перегляд) або елемент пропущено (обробка). */
export const BULK_BLOCK_CODES = [
  // waybills.create — ті самі причини й той самий порядок перевірок, що в createWaybill (BlockedReason).
  "blocked.waybill_active",
  "blocked.no_carrier",
  "blocked.carrier_not_configured",
  "blocked.status",
  "blocked.shopify_lines_pending",
  "blocked.fulfilled_in_shopify",
  "blocked.external_waybill_exists",
  "blocked.possible_external_waybill",
  "blocked.duplicate_check_unavailable",
  "blocked.automation_paused",
  "blocked.shipper_incomplete",
  "blocked.validation",
  "blocked.substitute_data",
  "blocked.in_progress",
  // orders.resync — результати requestShopifyResync, крім queued.
  "blocked.demo",
  "blocked.not_shopify",
  "blocked.no_shop",
  // shipments.refresh_tracking
  "blocked.waybill_not_active",
  "blocked.tracking_not_supported",
  // documents.print
  "blocked.no_waybill",
] as const;
export type BulkBlockCode = (typeof BULK_BLOCK_CODES)[number];

/** Коди результату елемента (кінцеві стани done / already_exists / skipped / failed). */
export const BULK_RESULT_CODES = [
  // done
  "created",
  "recovered",
  "validated",
  "queued",
  "refreshed",
  // already_exists
  "already_exists",
  // skipped
  ...BULK_BLOCK_CODES,
  "needs_manual",
  "cancelled",
  "expired",
  "forbidden",
  // failed
  "carrier_rejected",
  "carrier_not_created",
  "carrier_unknown_outcome",
  "carrier_unavailable",
  "conflict",
  "not_found",
  "error",
] as const;
export type BulkResultCode = (typeof BULK_RESULT_CODES)[number];

const RESULT_SET: ReadonlySet<string> = new Set(BULK_RESULT_CODES);

export function isBulkResultCode(value: unknown): value is BulkResultCode {
  return typeof value === "string" && RESULT_SET.has(value);
}

/** Результат одного елемента для запису (status + result_code; shipmentId — лише накладні/відстеження). */
export interface BulkItemOutcome {
  status: Exclude<BulkItemStatus, "pending">;
  code: BulkResultCode;
  shipmentId?: string | null;
}

/** Причина блокування createWaybill → код (усі BlockedReason мають код; новий — помилка компіляції). */
const WAYBILL_BLOCK_CODES: Readonly<Record<BlockedReason, BulkBlockCode>> = {
  validation: "blocked.validation",
  status: "blocked.status",
  automation_paused: "blocked.automation_paused",
  shipper_incomplete: "blocked.shipper_incomplete",
  no_carrier: "blocked.no_carrier",
  carrier_not_configured: "blocked.carrier_not_configured",
  in_progress: "blocked.in_progress",
  shopify_lines_pending: "blocked.shopify_lines_pending",
  fulfilled_in_shopify: "blocked.fulfilled_in_shopify",
  substitute_data: "blocked.substitute_data",
  external_waybill_exists: "blocked.external_waybill_exists",
  possible_external_waybill: "blocked.possible_external_waybill",
  duplicate_check_unavailable: "blocked.duplicate_check_unavailable",
};

export function waybillBlockCode(reason: BlockedReason): BulkBlockCode {
  return WAYBILL_BLOCK_CODES[reason];
}

/**
 * Результат createWaybill → результат елемента (docs/stage7-design.md §7.1): created/recovered → done;
 * already_exists → already_exists (повтор після збою — не дублікат); blocked → skipped з причиною;
 * rejected / not_created / unknown → failed (unknown — звірка або ручний розгляд на картці замовлення).
 */
export function waybillOutcome(result: CreateWaybillResult): BulkItemOutcome {
  switch (result.kind) {
    case "created":
      return { status: "done", code: "created", shipmentId: result.shipment.id };
    case "recovered":
      return { status: "done", code: "recovered", shipmentId: result.shipment.id };
    case "already_exists":
      return { status: "already_exists", code: "already_exists", shipmentId: result.shipment.id };
    case "blocked":
      return { status: "skipped", code: waybillBlockCode(result.reason) };
    case "rejected":
      return { status: "failed", code: "carrier_rejected", shipmentId: result.shipment.id };
    case "not_created":
      return { status: "failed", code: "carrier_not_created", shipmentId: result.shipment?.id ?? null };
    case "unknown":
      return { status: "failed", code: "carrier_unknown_outcome", shipmentId: result.shipment.id };
    default: {
      const unexpected: never = result;
      throw new Error(`unexpected waybill result ${String((unexpected as { kind?: unknown }).kind)}`);
    }
  }
}

/**
 * Код DomainError сервісу → результат елемента. Лише відомі коди (стан замовлення/накладної змінився після перегляду);
 * будь-який інший — failed "error" (текст помилки не зберігається).
 */
export function domainErrorOutcome(code: string): BulkItemOutcome {
  switch (code) {
    case "order.notValidatable":
      return { status: "skipped", code: "blocked.status" };
    case "waybill.inProgress":
      return { status: "skipped", code: "blocked.in_progress" };
    case "waybill.resolveFirst":
    case "order.notEditable":
      return { status: "skipped", code: "blocked.waybill_active" };
    case "waybill.notActive":
      return { status: "skipped", code: "blocked.waybill_not_active" };
    case "tracking.notSupported":
      return { status: "skipped", code: "blocked.tracking_not_supported" };
    case "tracking.carrierUnavailable":
      return { status: "failed", code: "carrier_unavailable" };
    case "error.conflict":
      return { status: "failed", code: "conflict" };
    case "error.notFound":
      return { status: "failed", code: "not_found" };
    default:
      return { status: "failed", code: "error" };
  }
}

/** Порядок кінцевого стану операції: є failed або skipped → completed_with_errors, інакше completed. */
export function finalStatusFor(counts: { skipped: number; failed: number }): "completed" | "completed_with_errors" {
  return counts.skipped > 0 || counts.failed > 0 ? "completed_with_errors" : "completed";
}
