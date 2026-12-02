/**
 * Етап 7 (S7-3): «Підготуй усі накладні та інвойси для друку» — documents.print (D4, docs/stage7-design.md §7.1).
 * Синхронно, без рядка bulk_operations: кандидати за фільтром (замовлення черги пакування зі створеною накладною) у
 * порядку черги (пріоритет ↓, дата ↑) ділиться на частини з НАЯВНИМИ межами сторінок друку — пакувальні листи й
 * інвойси ≤ 50 (MAX_PRINT_ORDERS, /picking/print), етикетки ≤ 25 (MAX_LABEL_ORDERS, /picking/labels). Документи
 * формують наявні сторінки друку — тут лише посилання на них. Друк нічого не змінює.
 */
import { requirePermission } from "~/domain/permissions";
import type { BulkFilter } from "~/modules/commands/catalog";
import { BULK_MAX_ITEMS, DOCUMENT_PART_SIZE } from "~/modules/commands/limits";
import { BULK_DOCUMENTS, type BulkDocument } from "~/modules/commands/types";
import { MAX_LABEL_ORDERS, MAX_PRINT_ORDERS, type PrintDocument } from "~/modules/packing/constants";
import type { ServiceContext } from "~/server/types";
import { computeBulkCandidates, groupBlocked, type BulkBlockedCandidate } from "./candidates.server";

/** Документ сторінки documents.print → документ наявної сторінки друку (/picking/print?docs=…). */
const PRINT_DOC: Readonly<Record<Exclude<BulkDocument, "labels">, PrintDocument>> = { packing: "slip", invoice: "invoice" };

export interface DocumentPart {
  /** 1, 2, … */
  index: number;
  /** Перший і останній номер замовлення частини (для підпису «#1001 – #1050»). */
  firstOrderNumber: string;
  lastOrderNumber: string;
  count: number;
  /** Шлях наявної сторінки (без basePath): picking/print?ids=…&docs=… або picking/labels?ids=…. */
  path: string;
}

export interface DocumentPlan {
  docs: BulkDocument[];
  matched: number;
  ready: number;
  /** Готові понад BULK_MAX_ITEMS (у частини не увійшли). */
  overflow: number;
  blocked: number;
  blockedByReason: Array<{ code: string; count: number; sampleOrderNumbers: string[] }>;
  blockedOrders: Array<Pick<BulkBlockedCandidate, "orderId" | "orderNumber" | "status" | "code">>;
  /** Пакувальні листи та/або інвойси (≤ 50 у частині). */
  printParts: DocumentPart[];
  /** Етикетки перевізника (≤ 25 у частині; об'єднаний PDF). */
  labelParts: DocumentPart[];
}

/** Документи з рядка запиту (?docs=packing,invoice,labels); порожньо або недійсне → усі три. */
export function parseDocs(value: string | null): BulkDocument[] {
  const requested = (value ?? "")
    .split(",")
    .map((d) => d.trim())
    .filter((d): d is BulkDocument => (BULK_DOCUMENTS as readonly string[]).includes(d));
  return requested.length > 0 ? BULK_DOCUMENTS.filter((d) => requested.includes(d)) : [...BULK_DOCUMENTS];
}

function split<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

export async function planDocumentParts(
  ctx: ServiceContext,
  filter: BulkFilter,
  docs: readonly BulkDocument[],
  opts: { excludeOrderNumbers?: readonly string[] } = {},
): Promise<DocumentPlan> {
  requirePermission(ctx.actor, "packing.perform");
  requirePermission(ctx.actor, "orders.view");
  const candidates = await computeBulkCandidates(ctx, "documents.print", filter, opts);
  const ready = candidates.ready.slice(0, BULK_MAX_ITEMS);
  const printDocs = docs.filter((d): d is Exclude<BulkDocument, "labels"> => d !== "labels").map((d) => PRINT_DOC[d]);
  const part = (chunk: typeof ready, index: number, path: string): DocumentPart => ({
    index,
    firstOrderNumber: chunk[0]!.orderNumber,
    lastOrderNumber: chunk[chunk.length - 1]!.orderNumber,
    count: chunk.length,
    path,
  });
  const ids = (chunk: typeof ready) => chunk.map((c) => c.orderId).join(",");
  // Межі частин — ті самі, що сторінок друку (константи збігаються; перевіряє тест).
  const printSize = Math.min(DOCUMENT_PART_SIZE.packing, DOCUMENT_PART_SIZE.invoice, MAX_PRINT_ORDERS);
  const labelSize = Math.min(DOCUMENT_PART_SIZE.labels, MAX_LABEL_ORDERS);
  return {
    docs: [...docs],
    matched: candidates.matched,
    ready: ready.length,
    overflow: candidates.ready.length - ready.length,
    blocked: candidates.blocked.length,
    blockedByReason: groupBlocked(candidates.blocked, 3),
    blockedOrders: candidates.blocked.slice(0, 200).map(({ orderId, orderNumber, status, code }) => ({ orderId, orderNumber, status, code })),
    printParts:
      printDocs.length === 0
        ? []
        : split(ready, printSize).map((chunk, i) => part(chunk, i + 1, `picking/print?ids=${ids(chunk)}&docs=${printDocs.join(",")}`)),
    labelParts: docs.includes("labels") ? split(ready, labelSize).map((chunk, i) => part(chunk, i + 1, `picking/labels?ids=${ids(chunk)}`)) : [],
  };
}
