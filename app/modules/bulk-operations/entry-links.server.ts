/**
 * Етап 7 (інтеграція I-A): кнопки «Масові дії» на сторінках «Замовлення», «Проблеми», «Накладні» й «Комплектація» —
 * посилання на /bulk/<вид> (відносно поточної основи /app або /demo; шлях будує сторінка через useHref).
 *
 * - Видно лише види, на які актор має ВСІ дозволи (BULK_KIND_PERMISSIONS — ті самі, що перевіряє сторінка /bulk/:kind
 *   на сервері; тут лише приховування кнопок, рішення однаково ухвалює сервер масової сторінки).
 * - Фільтр сторінки переноситься (bulkFilterToQuery) ЛИШЕ коли кожен активний фільтр сторінки має точний відповідник у
 *   BulkFilter; якщо хоч один не має (пошук, «з проблемами», серйозність, модель…) — посилання без фільтра (масова
 *   сторінка показує типовий набір виду й власний підсумок фільтра; людина бачить список перед підтвердженням).
 */
import type { OrderPriority } from "~/db/schema";
import type { OrderStatus } from "~/domain/order-status";
import { can, type Actor } from "~/domain/permissions";
import { bulkFilterSchema, bulkFilterToQuery, type BulkFilter } from "~/modules/commands/catalog";
import { BULK_KIND_PERMISSIONS, type BulkPageKind } from "~/modules/commands/types";
import type { PackingQueueStatus } from "~/modules/packing/constants";
import type { ProblemCategory } from "~/modules/problems/categories";
import { PRIORITY_VALUE } from "./filter.server";

/** Види масових дій, які пропонує кожна сторінка. */
export const BULK_ENTRY_KINDS = {
  orders: ["waybills.create", "orders.revalidate", "orders.resync"],
  problems: ["orders.revalidate"],
  waybills: ["waybills.create", "shipments.refresh_tracking"],
  picking: ["documents.print"],
} as const satisfies Record<string, readonly BulkPageKind[]>;

export interface BulkEntryLink {
  kind: BulkPageKind;
  /** Рядок запиту фільтра («?status=paid») або "" — без фільтра. */
  search: string;
}

/** Посилання на види, дозволені актору (порядок — як у `kinds`), з фільтром або без. */
export function bulkEntryLinks(actor: Actor, kinds: readonly BulkPageKind[], filter: BulkFilter | null): BulkEntryLink[] {
  const parsed = filter ? bulkFilterSchema.safeParse(filter) : null;
  const query = parsed?.success ? bulkFilterToQuery(parsed.data) : "";
  return kinds.filter((kind) => BULK_KIND_PERMISSIONS[kind].every((p) => can(actor, p))).map((kind) => ({ kind, search: query ? `?${query}` : "" }));
}

/** «Замовлення»: статус і країна — точні відповідники; пошук і «з проблемами» — немає (→ без фільтра). */
export function ordersPageBulkFilter(f: { status: OrderStatus | null; q: string; country: string | null; problems: boolean }): BulkFilter | null {
  if (f.q || f.problems) return null;
  return { ...(f.status ? { status: [f.status] } : {}), ...(f.country ? { country: f.country } : {}) };
}

/**
 * «Проблеми» (вкладка відкритих): категорія — «є ВІДКРИТА проблема категорії» (той самий categoryCodeFilter), країна.
 * Вирішені, серйозність, джерело, «з пропозицією», пошук — немає відповідника (→ без фільтра).
 */
export function problemsPageBulkFilter(f: {
  tab: "open" | "resolved";
  category: ProblemCategory | null;
  severity: string | null;
  country: string | null;
  source: string | null;
  suggestion: boolean;
  q: string;
}): BulkFilter | null {
  if (f.tab !== "open" || f.severity || f.source || f.suggestion || f.q) return null;
  return { ...(f.category ? { problemCategory: f.category } : {}), ...(f.country ? { country: f.country } : {}) };
}

const PRIORITY_CODE = Object.fromEntries(Object.entries(PRIORITY_VALUE).map(([code, value]) => [value, code])) as Record<
  OrderPriority,
  keyof typeof PRIORITY_VALUE
>;

/**
 * «Комплектація» → друк документів: уся черга (типовий набір documents.print) або вкладка статусу черги, пріоритет,
 * країна. «Потрібна накладна» (друкувати нічого), модель, колір, працівник, номер — немає відповідника (→ без фільтра).
 */
export function pickingPageBulkFilter(f: {
  tab: "queue" | PackingQueueStatus | "needs_waybill";
  priority: OrderPriority | null;
  country: string | null;
  model: string | null;
  color: string | null;
  worker: string | null;
  q: string;
}): BulkFilter | null {
  if (f.tab === "needs_waybill" || f.model || f.color || f.worker || f.q) return null;
  return {
    ...(f.tab !== "queue" ? { status: [f.tab] } : {}),
    ...(f.priority !== null ? { priority: PRIORITY_CODE[f.priority] } : {}),
    ...(f.country ? { country: f.country } : {}),
  };
}
