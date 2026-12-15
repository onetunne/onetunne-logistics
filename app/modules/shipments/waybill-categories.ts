/**
 * Сторінка «Накладні»: категорії списку (вкладки), «без змін» і параметри адреси (?cat, ?q, ?country, ?from, ?to,
 * ?carrier, ?sort, ?stale, ?page). Чисті функції без сервера, бази й React — їх використовують і loader
 * (waybill-list.server.ts будує з цих самих таблиць SQL), і сторінка (посилання вкладок і фільтрів).
 *
 * Визначення узгоджені з плитками «Потребує уваги» на головній (app/modules/dashboard/attention.server.ts:
 * createdNotSent → ?cat=created_not_sent, delayed → ?stale=1, customs → ?cat=customs).
 *
 * Категорія — зі стану запису накладної (shipments.status), статусу замовлення (orders.status) і нормалізованого
 * статусу відстеження (shipments.tracking_status, TrackingStatus адаптера перевізника), перше правило, що підходить:
 *
 *   стан накладної | замовлення / відстеження                         | категорія
 *   ---------------+--------------------------------------------------+-------------------------------------------
 *   cancelled      | будь-що                                          | cancelled        «Скасовані»
 *   failed         | будь-що                                          | problem          «Проблемні» (не створено)
 *   unknown        | будь-що                                          | problem          «Проблемні» (звірка)
 *   creating       | будь-що                                          | created_not_sent (запит до перевізника триває;
 *                  |                                                  |   плитка головної рахує лише created)
 *   created        | замовлення waybill_created/awaiting_picking/packed | created_not_sent «Створені, не відправлені»
 *   created        | відстеження cancelled                            | cancelled
 *   created        | відстеження delivered                            | delivered        «Доставлені»
 *   created        | відстеження returning, returned                  | returned         «Повернення»
 *   created        | відстеження failed_attempt, lost, exception      | problem
 *   created        | відстеження customs                              | customs          «На митниці»
 *   created        | відстеження out_for_delivery                     | awaiting         «Очікують отримання»
 *   created        | відстеження accepted, in_transit                 | in_transit       «У дорозі»
 *   created        | відстеження null/created/unknown/інше → за статусом замовлення (ORDER_FALLBACK_CATEGORY):
 *                  |   handed_to_carrier, in_transit → in_transit; customs → customs; delivered → delivered;
 *                  |   returned → returned; cancelled → cancelled; delivery_problem → problem;
 *                  |   paid, awaiting_review, needs_correction (активна накладна при замовленні до накладної) → problem
 *
 * Окремого статусу «прибула у відділення / очікує отримання» в TrackingStatus немає, тому «Очікують отримання» —
 * це out_for_delivery (останній етап доставки), а in_transit лишається «У дорозі».
 * Новий TrackingStatus, стан накладної чи статус замовлення без рядка тут не компілюється (Record) і не проходить тест
 * tests/pages/waybills-list.test.ts (перебір усіх значень).
 */
import type { shipmentStatusEnum } from "~/db/schema";
import type { OrderStatus } from "~/domain/order-status";
import type { TrackingStatus } from "~/integrations/carriers/types";

/** Стани запису накладної (той самий перелік, що shipment_status у схемі; перевіряється типом і тестом). */
export const SHIPMENT_STATUSES = ["creating", "created", "unknown", "failed", "cancelled"] as const;
export type ShipmentStatus = (typeof SHIPMENT_STATUSES)[number];
type SchemaShipmentStatus = (typeof shipmentStatusEnum.enumValues)[number];
// Компіляція падає, якщо перелік розійдеться зі схемою в будь-який бік.
const _sameStatuses: [ShipmentStatus, SchemaShipmentStatus] extends [SchemaShipmentStatus, ShipmentStatus] ? true : never = true;
void _sameStatuses;

/** Категорії у порядку вкладок (без «Усі»). Значення — параметр ?cat= (посилання з головної). */
export const WAYBILL_CATEGORIES = ["created_not_sent", "in_transit", "customs", "awaiting", "delivered", "problem", "returned", "cancelled"] as const;
export type WaybillCategory = (typeof WAYBILL_CATEGORIES)[number];

/** Замовлення з активною накладною до фактичної передачі перевізнику (як NOT_SENT_ORDER_STATUSES головної). */
export const NOT_SENT_ORDER_STATUSES = ["waybill_created", "awaiting_picking", "packed"] as const satisfies readonly OrderStatus[];
/** Передано перевізнику, ще не доставлено й не повернено (як IN_TRANSIT_ORDER_STATUSES головної). */
export const IN_TRANSIT_ORDER_STATUSES = ["handed_to_carrier", "in_transit", "customs", "delivery_problem"] as const satisfies readonly OrderStatus[];
/** Кінцеві статуси відстеження (як FINAL_TRACKING_STATUSES модуля відстеження). */
export const FINAL_TRACKING = ["delivered", "returned", "cancelled"] as const satisfies readonly TrackingStatus[];

/** Стан накладної → категорія; "by_order" — вирішують статус замовлення й відстеження (лише created). */
export const SHIPMENT_STATUS_CATEGORY: Readonly<Record<ShipmentStatus, WaybillCategory | "by_order">> = {
  cancelled: "cancelled",
  failed: "problem",
  unknown: "problem",
  creating: "created_not_sent",
  created: "by_order",
};

/** Статус відстеження (created, замовлення вже не «до передачі») → категорія; null — вирішує статус замовлення. */
export const TRACKING_STATUS_CATEGORY: Readonly<Record<TrackingStatus, WaybillCategory | null>> = {
  created: null,
  unknown: null,
  accepted: "in_transit",
  in_transit: "in_transit",
  customs: "customs",
  out_for_delivery: "awaiting",
  delivered: "delivered",
  failed_attempt: "problem",
  lost: "problem",
  exception: "problem",
  returning: "returned",
  returned: "returned",
  cancelled: "cancelled",
};

/** Статус замовлення → категорія для created без статусу передачі у відстеженні. */
export const ORDER_FALLBACK_CATEGORY: Readonly<Record<OrderStatus, WaybillCategory>> = {
  paid: "problem",
  awaiting_review: "problem",
  needs_correction: "problem",
  waybill_created: "created_not_sent",
  awaiting_picking: "created_not_sent",
  packed: "created_not_sent",
  handed_to_carrier: "in_transit",
  in_transit: "in_transit",
  customs: "customs",
  delivered: "delivered",
  delivery_problem: "problem",
  returned: "returned",
  cancelled: "cancelled",
};

/** Усі значення TrackingStatus (ключі таблиці вище). */
export const KNOWN_TRACKING_STATUSES = Object.keys(TRACKING_STATUS_CATEGORY) as TrackingStatus[];

export function isKnownTrackingStatus(value: unknown): value is TrackingStatus {
  return typeof value === "string" && Object.hasOwn(TRACKING_STATUS_CATEGORY, value);
}

const includes = (list: readonly string[], value: string | null): boolean => value !== null && list.includes(value);

export interface CategoryInput {
  status: ShipmentStatus;
  orderStatus: OrderStatus;
  /** Текст із бази (невідоме значення — як «unknown»). */
  trackingStatus: string | null;
}

export function waybillCategory(input: CategoryInput): WaybillCategory {
  const byStatus = SHIPMENT_STATUS_CATEGORY[input.status];
  if (byStatus !== "by_order") return byStatus;
  if (includes(NOT_SENT_ORDER_STATUSES, input.orderStatus)) return "created_not_sent";
  const byTracking = isKnownTrackingStatus(input.trackingStatus) ? TRACKING_STATUS_CATEGORY[input.trackingStatus] : null;
  return byTracking ?? ORDER_FALLBACK_CATEGORY[input.orderStatus];
}

// --- «Без змін» (як плитка «Затримані» на головній) ---

/** Створено накладну, але посилку не передано довше за N днів (від створення накладної). */
export const STALE_NOT_SHIPPED_DAYS = 2;
/** В дорозі без зміни статусу перевізника довше за N днів. */
export const STALE_DAYS = 5;
export const DAY_MS = 24 * 60 * 60 * 1000;

export interface StaleInput {
  status: ShipmentStatus;
  orderStatus: OrderStatus;
  trackingStatus: string | null;
  createdAt: Date;
  /** Остання зміна: статус перевізника → передача → створення (coalesce). */
  lastUpdateAt: Date;
}

/**
 * Повних днів «без змін», якщо накладна затримана, інакше null:
 *  - не відправлена: created, замовлення в NOT_SENT_ORDER_STATUSES, створена понад STALE_NOT_SHIPPED_DAYS тому (дні — від
 *    створення);
 *  - в дорозі: created, замовлення в IN_TRANSIT_ORDER_STATUSES, відстеження не кінцеве (або ще немає), остання зміна
 *    понад STALE_DAYS тому (дні — від останньої зміни).
 */
export function staleDays(i: StaleInput, now: Date): number | null {
  if (i.status !== "created") return null;
  if (includes(NOT_SENT_ORDER_STATUSES, i.orderStatus)) {
    const age = now.getTime() - i.createdAt.getTime();
    return age > STALE_NOT_SHIPPED_DAYS * DAY_MS ? Math.floor(age / DAY_MS) : null;
  }
  if (includes(IN_TRANSIT_ORDER_STATUSES, i.orderStatus) && !includes(FINAL_TRACKING, i.trackingStatus)) {
    const age = now.getTime() - i.lastUpdateAt.getTime();
    return age > STALE_DAYS * DAY_MS ? Math.floor(age / DAY_MS) : null;
  }
  return null;
}

// --- Параметри адреси ---

export const WAYBILL_SORTS = ["created_desc", "updated_desc", "duration_desc"] as const;
export type WaybillSort = (typeof WAYBILL_SORTS)[number];
export const DEFAULT_WAYBILL_SORT: WaybillSort = "created_desc";
export const WAYBILL_PAGE_SIZE = 50;
export const WAYBILL_QUERY_MAX = 80;

export interface WaybillFilters {
  /** null — «Усі». */
  cat: WaybillCategory | null;
  q: string;
  country: string | null;
  /** Дата створення за Києвом, YYYY-MM-DD (включно). */
  from: string | null;
  to: string | null;
  carrier: string | null;
  sort: WaybillSort;
  stale: boolean;
  page: number;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isoDate(value: string | null): string | null {
  if (!value || !ISO_DATE.test(value)) return null;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value ? value : null;
}

export function parseWaybillFilters(params: URLSearchParams): WaybillFilters {
  const cat = params.get("cat");
  const country = (params.get("country") ?? "").trim().toUpperCase();
  const carrier = (params.get("carrier") ?? "").trim();
  const sort = params.get("sort");
  let from = isoDate(params.get("from"));
  let to = isoDate(params.get("to"));
  if (from && to && from > to) [from, to] = [to, from];
  const page = Number.parseInt(params.get("page") ?? "1", 10);
  return {
    cat: (WAYBILL_CATEGORIES as readonly string[]).includes(cat ?? "") ? (cat as WaybillCategory) : null,
    q: (params.get("q") ?? "").trim().slice(0, WAYBILL_QUERY_MAX),
    country: /^[A-Z]{2}$/.test(country) ? country : null,
    from,
    to,
    carrier: /^[A-Za-z0-9_-]{1,40}$/.test(carrier) ? carrier : null,
    sort: (WAYBILL_SORTS as readonly string[]).includes(sort ?? "") ? (sort as WaybillSort) : DEFAULT_WAYBILL_SORT,
    stale: params.get("stale") === "1",
    page: Number.isFinite(page) && page > 1 ? Math.min(page, 10_000) : 1,
  };
}

/** Рядок запиту («?cat=…») або "" — типові значення пропускаються, порядок ключів фіксований. */
export function waybillSearch(f: Partial<WaybillFilters>): string {
  const p = new URLSearchParams();
  if (f.cat) p.set("cat", f.cat);
  if (f.q) p.set("q", f.q);
  if (f.country) p.set("country", f.country);
  if (f.from) p.set("from", f.from);
  if (f.to) p.set("to", f.to);
  if (f.carrier) p.set("carrier", f.carrier);
  if (f.sort && f.sort !== DEFAULT_WAYBILL_SORT) p.set("sort", f.sort);
  if (f.stale) p.set("stale", "1");
  if (f.page && f.page > 1) p.set("page", String(f.page));
  const s = p.toString();
  return s ? `?${s}` : "";
}

/** Кількість активних фільтрів панелі (пошук, країна, період, перевізник) — для «Фільтри (N)». */
export function activeWaybillFilterCount(f: WaybillFilters): number {
  return [f.q, f.country, f.from || f.to, f.carrier].filter(Boolean).length;
}

/** Прапор країни (емодзі з двох регіональних символів) для ISO-коду; інакше "". */
export function countryFlag(code: string | null | undefined): string {
  if (!code || !/^[A-Z]{2}$/.test(code)) return "";
  return String.fromCodePoint(...[...code].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}

/**
 * Посилання на замовлення в адмінці Shopify: https://admin.shopify.com/store/<handle>/orders/<числовий id>.
 * handle — з прив'язаного домену <handle>.myshopify.com; id — з gid://shopify/Order/<id> або числа. Інакше null.
 */
export function shopifyAdminOrderUrl(shopDomain: string | null | undefined, shopifyOrderId: string | null | undefined): string | null {
  const handle = /^([a-z0-9][a-z0-9-]*)\.myshopify\.com$/i.exec(shopDomain ?? "")?.[1];
  const id = /^(?:gid:\/\/shopify\/Order\/)?(\d+)$/.exec(shopifyOrderId ?? "")?.[1];
  return handle && id ? `https://admin.shopify.com/store/${handle.toLowerCase()}/orders/${id}` : null;
}
