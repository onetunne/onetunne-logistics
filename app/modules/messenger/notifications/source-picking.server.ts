/**
 * Джерело «picking»: нові оплачені замовлення, готові до комплектації → картка picking_card працівникам складу
 * (фото товарів Shopify, варіант, кількість, комплектація, коробка, коди приміток). Без персональних даних.
 *
 * Курсор і межі — той самий контракт, що в sources.server.ts (readKeyed): ключ — orders.created_at (поява замовлення в
 * застосунку); перший прохід лише ставить курсор (історія не надсилається); повна сторінка → добір мілісекунди
 * останнього рядка й курсор за нею. Ключ ідемпотентності — picking:<замовлення> (одна картка на замовлення й прив'язку).
 *
 * Які замовлення: не імпорт старих (аудит shopify.order_imported), оформлені не раніше ніж за 3 доби до появи, у статусі
 * до збору (оплачено / перевірка / виправлення — до накладної; накладна створена / очікує пакування — після), не виконані
 * в Shopify, з позиціями до відправлення. Payload — лише каталог (назва, варіант, артикул, фото https), кількості,
 * комплектація, коробка й коди приміток; ім'я, адреса, телефон, email, текст коментаря й ціни сюди НЕ потрапляють.
 *
 * Модуль не імпортує значень із sources.server.ts (той імпортує цей — без циклу): константи вікна продубльовано
 * (тест tests/ops/picking/source.test.ts звіряє їх).
 */
import { and, asc, gte, inArray, lt, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { runtimeErrorLogFields, type DbOrTx } from "~/db/client.server";
import { auditLog, orders } from "~/db/schema";
import type { OrderStatus } from "~/domain/order-status";
import { logger } from "~/lib/logger.server";
import type { SelectBoxReason } from "~/modules/packaging/box-selection";
import { PRE_WAYBILL_PICKING_STATUSES } from "~/modules/packing/constants";
import { pickingPhotoUrl } from "~/modules/packing/picking-photo";
import { loadPickingCard, sqlHasPickableLines, sqlNotFulfilledInShopify, type PickingCard } from "~/modules/packing/picking.server";
import { PICKING_CARD_LIMITS, PICKING_CARD_PAYLOAD, type PICKING_NOTE_CODES, type PickingCardPayload } from "./payloads";
import type { NotificationEvent, ScanResult, ScanWindow } from "./sources.server";

/** Те саме, що NEW_ORDER_MAX_AGE_MS / SOURCE_BOUNDARY_LIMIT у sources.server.ts (без імпорту значень — без циклу). */
export const PICKING_NEW_ORDER_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export const PICKING_BOUNDARY_LIMIT = 10_000;

/** Статуси замовлення, для яких нове замовлення отримує картку (до накладної й черга пакування з накладною). */
export const PICKING_SCAN_STATUSES = [...PRE_WAYBILL_PICKING_STATUSES, "waybill_created", "awaiting_picking"] as const satisfies readonly OrderStatus[];

/** Підбір без перевірки габаритів (лише за вагою / частина товарів без габаритів) — коробка лише підказка. */
const WEIGHT_ONLY_REASONS: ReadonlySet<SelectBoxReason> = new Set<SelectBoxReason>(["weight_only", "partial_dimensions"]);
/** Жодна коробка не підходить (товари є, коробки задано). */
const NO_FIT_REASONS: ReadonlySet<SelectBoxReason> = new Set<SelectBoxReason>(["too_heavy", "too_large", "no_single_box"]);

type PickingNoteCode = (typeof PICKING_NOTE_CODES)[number];

const CONTROL_RE = /[\u0000-\u001f\u007f]/g;

/**
 * Текст каталогу для payload: без керівних символів і зайвих пробілів, ≤ max одиниць UTF-16 (межа zod) — з «…» і без
 * розрізаної сурогатної пари; порожній → null.
 */
export function clipCatalogText(value: string | null | undefined, max: number): string | null {
  const s = (value ?? "").replace(CONTROL_RE, " ").replace(/\s+/g, " ").trim();
  if (!s) return null;
  if (s.length <= max) return s;
  let cut = s.slice(0, Math.max(0, max - 1));
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut.trimEnd()}…`;
}

const clampQty = (n: number) => Math.min(10_000, Math.max(1, Math.trunc(Number.isFinite(n) ? n : 1)));

/** Коди приміток картки (лише коди: текст коментаря покупця — тільки на явний запит у боті). */
export function pickingNoteCodes(card: Pick<PickingCard, "priority" | "hasCustomerNote" | "box" | "boxReason" | "shopifyLinesPending">): PickingNoteCode[] {
  const notes: PickingNoteCode[] = [];
  if (card.priority === 2) notes.push("urgent");
  else if (card.priority === 1) notes.push("high_priority");
  if (card.hasCustomerNote) notes.push("customer_note");
  if (card.box?.source === "selection" && card.boxReason && WEIGHT_ONLY_REASONS.has(card.boxReason)) notes.push("box_by_weight_only");
  if (!card.box && card.boxReason && NO_FIT_REASONS.has(card.boxReason)) notes.push("no_box_fits");
  if (card.shopifyLinesPending) notes.push("shopify_lines_pending");
  return notes;
}

/**
 * Картка комплектації → payload picking_card (сувора схема). null — немає позицій до збору або дані не проходять схему
 * (у журнал — лише вид, без даних).
 */
/** Позиції, що не вмістились у картку: кількість позицій і штук (поля лише коли щось відкинуто). */
function omittedOf(rest: PickingCard["items"]): { omittedLines?: number; omittedUnits?: number } {
  if (rest.length === 0) return {};
  return { omittedLines: Math.min(rest.length, 10_000), omittedUnits: Math.min(rest.reduce((s, i) => s + clampQty(i.quantity), 0), 1_000_000) };
}

export function pickingCardPayload(card: PickingCard): PickingCardPayload | null {
  if (card.items.length === 0) return null;
  const country = card.country && /^[A-Z]{2}$/.test(card.country) ? card.country : null;
  const priority = card.priority === 2 ? 2 : card.priority === 1 ? 1 : 0;
  const draft = {
    orderId: card.orderId,
    orderNumber: card.orderNumber,
    country,
    priority,
    items: card.items.slice(0, PICKING_CARD_LIMITS.items).map((i) => ({
      lineId: i.lineId,
      title: clipCatalogText(i.title, PICKING_CARD_LIMITS.text) ?? "—",
      variant: clipCatalogText(i.variant, PICKING_CARD_LIMITS.text),
      sku: clipCatalogText(i.sku, 80),
      quantity: clampQty(i.quantity),
      imageUrl: pickingPhotoUrl(i.imageUrl),
    })),
    kit: card.kit.slice(0, PICKING_CARD_LIMITS.kit).map((k) => ({ name: clipCatalogText(k.name, PICKING_CARD_LIMITS.text) ?? "—", quantity: clampQty(k.quantity) })),
    box: card.box ? { name: clipCatalogText(card.box.name, PICKING_CARD_LIMITS.text) ?? clipCatalogText(card.box.code, 40) ?? "—", code: clipCatalogText(card.box.code, 40) } : null,
    notes: pickingNoteCodes(card),
    test: card.test,
    ...omittedOf(card.items.slice(PICKING_CARD_LIMITS.items)),
  };
  const parsed = PICKING_CARD_PAYLOAD.safeParse(draft);
  if (!parsed.success) {
    logger.warn("messenger.notify_payload_invalid", { kind: "picking_card" });
    return null;
  }
  return parsed.data;
}

// ---------------------------------------------------------------------------------------------------------------
// Читання з курсором (той самий контракт, що readKeyed у sources.server.ts)
// ---------------------------------------------------------------------------------------------------------------

interface KeyRange {
  from: Date;
  before: Date | null;
  limit: number;
}

const keyMsOf = (expr: PgColumn): SQL<number> => sql<number>`round(extract(epoch from date_trunc('milliseconds', ${expr})) * 1000)::float8`.mapWith(Number);

async function readKeyed<T extends { keyMs: number }>(w: ScanWindow, read: (r: KeyRange) => Promise<T[]>): Promise<{ rows: T[]; next: Date | null }> {
  const page = await read({ from: w.from, before: null, limit: w.limit });
  if (page.length === 0 || page.length < w.limit) return { rows: page, next: null };
  const boundaryMs = page[page.length - 1]!.keyMs;
  const cap = Math.max(1, w.boundaryLimit ?? PICKING_BOUNDARY_LIMIT);
  const tied = await read({ from: new Date(boundaryMs), before: new Date(boundaryMs + 1), limit: cap + 1 });
  if (tied.length > cap) {
    logger.warn("messenger.notify_boundary_capped", { query: "picking", pageRows: page.length, kept: cap, cap });
    tied.length = cap;
  }
  return { rows: [...page.filter((r) => r.keyMs < boundaryMs), ...tied], next: new Date(boundaryMs + 1) };
}

// Виконане в Shopify (повністю або всі позиції з доставкою) — не до збору; позиції до відправлення — ті самі умови, що черга
// «До збору» (sqlNotFulfilledInShopify / sqlHasPickableLines з picking.server.ts).

/** Нові замовлення до збору: orders.created_at у вікні → одна подія picking_card на замовлення. */
export async function scanPicking(db: DbOrTx, w: ScanWindow): Promise<ScanResult> {
  const { rows, next } = await readKeyed(w, (r) =>
    db
      .select({ orderId: orders.id, at: orders.createdAt, keyMs: keyMsOf(orders.createdAt) })
      .from(orders)
      .where(
        and(
          gte(orders.createdAt, r.from),
          r.before ? lt(orders.createdAt, r.before) : undefined,
          gte(orders.placedAt, new Date(w.from.getTime() - PICKING_NEW_ORDER_MAX_AGE_MS)),
          inArray(orders.status, [...PICKING_SCAN_STATUSES]),
          sql`${orders.placedAt} >= ${orders.createdAt} - make_interval(secs => ${PICKING_NEW_ORDER_MAX_AGE_MS / 1000}::int)`,
          sql`not exists (select 1 from ${auditLog} a where a.entity_type = 'order' and a.entity_id = ${orders.id}::text and a.action = 'shopify.order_imported')`,
          sqlNotFulfilledInShopify,
          sqlHasPickableLines,
        ),
      )
      .orderBy(asc(orders.createdAt), asc(orders.id))
      .limit(r.limit),
  );
  const events: NotificationEvent[] = [];
  for (const row of rows) {
    let payload: PickingCardPayload | null = null;
    try {
      payload = pickingCardPayload(await loadPickingCard(db, row.orderId));
    } catch (e) {
      // Лише тип / код помилки (без даних замовлення); подія пропускається, решта джерела — далі.
      logger.warn("messenger.notify_picking_card_failed", runtimeErrorLogFields(e));
    }
    if (!payload) continue;
    events.push({ kind: "picking_card", dedupeKey: `picking:${row.orderId}`, payload, at: row.at });
  }
  return { events, truncatedAt: next };
}
