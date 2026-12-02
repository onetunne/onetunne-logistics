/**
 * Етап 7 (S7-1): `ot_bulk_candidates` — сухий прогін масової дії (docs/stage7-design.md §5.1 №4, §7.1). Нічого не
 * змінює.
 *
 * Кандидати — ТА САМА функція, що й перегляд сторінки /bulk/:kind: computeBulkCandidates (bulk-operations/
 * candidates.server.ts, S7-3) — передумови сервісів елементів (createWaybill, validateOrderById, requestShopifyResync,
 * refreshShipmentTracking, черга друку) у їхньому порядку, типовий набір статусів виду, фільтр bulkFilterConditions.
 * Тож «готові N / заблоковані M» у відповіді Sidekick і на сторінці перегляду — одне й те саме число на той самий
 * момент. Тут лише проєкція: лічильники, приклади номерів (≤ 10 готових, ≤ 3 на причину), бракуючі дозволи виду
 * (BULK_KIND_PERMISSIONS), частини друку (DOCUMENT_PART_SIZE), посилання на сторінку з тим самим фільтром (mimeType
 * наміру для ланцюжка дані → намір); для накладних із заблокованими за статусом («оплачені», ще не перевірені) —
 * посилання на масову перевірку даних (orders.revalidate), §5.1.
 */
import { computeBulkCandidates, groupBlocked } from "~/modules/bulk-operations/candidates.server";
import { can, type Permission } from "~/domain/permissions";
import type { ServiceContext } from "~/server/types";
import { bulkFilterToQuery, type BulkFilter, type ToolOutput, type ToolParsedInput } from "../catalog";
import { BULK_MAX_ITEMS, DOCUMENT_PART_SIZE, RESPONSE_LIST_LIMITS as L } from "../limits";
import { appLink } from "../projections/links";
import { BULK_DOCUMENTS, BULK_KIND_PERMISSIONS, type BulkDocument, type BulkPageKind, type IntentType } from "../types";

type Output = ToolOutput<"ot_bulk_candidates">;

/** Типові документи друку — як сторінка /bulk/documents.print без `docs` (parseDocs S7-3: усі три). */
export const DEFAULT_PRINT_DOCS: readonly BulkDocument[] = BULK_DOCUMENTS;

/**
 * Кількість частин друку — як planDocumentParts (bulk-operations/documents.server.ts): готові (≤ BULK_MAX_ITEMS) у
 * частинах листів/інвойсів (спільні, ≤ 50) і окремо етикеток (≤ 25).
 */
export function documentParts(ready: number, docs: readonly BulkDocument[]): number {
  const n = Math.min(ready, BULK_MAX_ITEMS);
  const printSize = Math.min(DOCUMENT_PART_SIZE.packing, DOCUMENT_PART_SIZE.invoice);
  const print = docs.some((d) => d !== "labels") ? Math.ceil(n / printSize) : 0;
  const labels = docs.includes("labels") ? Math.ceil(n / DOCUMENT_PART_SIZE.labels) : 0;
  return print + labels;
}

const KIND_LINK_NAMES: Record<BulkPageKind, string> = {
  "waybills.create": "Create waybills (bulk)",
  "orders.revalidate": "Check order data (bulk)",
  "orders.resync": "Re-read orders from Shopify (bulk)",
  "shipments.refresh_tracking": "Refresh tracking (bulk)",
  "documents.print": "Print documents (bulk)",
};

/** Тип наміру для посилання (ланцюжок «дані → намір», §6). */
function intentTypeFor(kind: BulkPageKind, docs: readonly BulkDocument[] | null): IntentType | undefined {
  if (kind === "waybills.create") return "application/shipment";
  if (kind !== "documents.print" || !docs) return undefined;
  return docs.every((d) => d === "invoice") ? "application/invoice" : "application/packing-slip";
}

/** Сторінка /bulk/:kind з тим самим фільтром (bulkFilterToQuery; найбільший фільтр ≤ 500 символів — тест S7-0). */
export function bulkPagePath(kind: BulkPageKind, filter: BulkFilter, docs: readonly BulkDocument[] | null): string {
  const q = [bulkFilterToQuery(filter), docs ? `docs=${docs.join(",")}` : ""].filter(Boolean).join("&");
  return q ? `/bulk/${kind}?${q}` : `/bulk/${kind}`;
}

/** Дозволи виду, яких бракує актору (інформативно: інструмент лише читає; сторінка відмовить сама). */
export function missingKindPermissions(actor: ServiceContext["actor"], kind: BulkPageKind): Permission[] {
  return BULK_KIND_PERMISSIONS[kind].filter((p) => !can(actor, p));
}

export async function loadBulkCandidates(ctx: ServiceContext, input: ToolParsedInput<"ot_bulk_candidates">): Promise<Output> {
  const filter: BulkFilter = input.filter ?? {};
  const set = await computeBulkCandidates(ctx, input.kind, filter);
  const docs = input.kind === "documents.print" ? BULK_DOCUMENTS.filter((d) => (input.docs?.length ? input.docs : DEFAULT_PRINT_DOCS).includes(d)) : null;
  const missing = missingKindPermissions(ctx.actor, input.kind);
  const groups = groupBlocked(set.blocked, L.groupSamples);
  const links: Output["links"] = [appLink(bulkPagePath(input.kind, filter, docs), KIND_LINK_NAMES[input.kind], intentTypeFor(input.kind, docs))];
  // «Оплачені» (paid) ще не перевірені: накладну створює лише awaiting_review — спершу масова перевірка даних (§5.1).
  if (input.kind === "waybills.create" && set.blocked.some((b) => b.code === "blocked.status" && b.status === "paid")) {
    links.push(appLink(bulkPagePath("orders.revalidate", filter, null), KIND_LINK_NAMES["orders.revalidate"]));
  }
  return {
    kind: input.kind,
    matched: set.matched,
    ready: set.ready.length,
    blocked: set.blocked.length,
    overLimit: Math.max(0, set.ready.length - BULK_MAX_ITEMS),
    sampleReadyOrderNumbers: set.ready.slice(0, L.sampleOrderNumbers).map((r) => r.orderNumber),
    blockedByReason: groups.slice(0, L.reasonGroups).map((g) => ({ code: g.code, count: g.count, sampleOrderNumbers: g.sampleOrderNumbers.slice(0, L.groupSamples) })),
    allowed: missing.length === 0,
    missingPermissions: missing,
    parts: docs ? documentParts(set.ready.length, docs) : null,
    links,
  };
}
