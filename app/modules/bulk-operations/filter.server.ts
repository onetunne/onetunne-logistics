/**
 * Етап 7 (S7-3): фільтр масових операцій (BulkFilter з modules/commands/catalog.ts) → умови SQL над таблицею orders.
 * Одна семантика для сторінки /bulk/:kind, перегляду й інструмента ot_bulk_candidates (docs/stage7-design.md §6–§7).
 *
 * - status — будь-який з перелічених статусів; orderNumbers — точні номери ("#1850");
 * - country — код країни доставки (без урахування регістру й пробілів, як у перевірці даних);
 * - problemCategory — є ВІДКРИТА проблема цієї категорії (categoryCodeFilter розділу «Проблеми»);
 * - placedFrom / placedTo — дата оформлення за Києвом (включно);
 * - priority — normal / high / urgent (orders.priority 0 / 1 / 2);
 * - delay — затримка певного виду (пороги DELAY_THRESHOLD_HOURS, limits.ts; опис видів — DELAY_KINDS, types.ts).
 * Без фільтра статусу й номерів сторінка обмежує набір типовими статусами виду (candidates.server.ts).
 */
import { and, inArray, sql, type SQL } from "drizzle-orm";
import { issues, orders, shipments } from "~/db/schema";
import type { OrderStatus } from "~/domain/order-status";
import { BUSINESS_TIME_ZONE } from "~/lib/format";
import { normalizeOrderNumber, type BulkFilter } from "~/modules/commands/catalog";
import { DELAY_THRESHOLD_HOURS } from "~/modules/commands/limits";
import type { DelayKind } from "~/modules/commands/types";
import { categoryCodeFilter } from "~/modules/problems/categories";

/** Пріоритет фільтра → orders.priority. */
export const PRIORITY_VALUE = { normal: 0, high: 1, urgent: 2 } as const;

const HOUR_MS = 60 * 60 * 1000;

/** Статуси «чекає накладну» (затримка waiting_waybill) — до створення накладної. */
const WAITING_WAYBILL_STATUSES: readonly OrderStatus[] = ["paid", "awaiting_review", "needs_correction"];
/** Накладна є, посилку ще не передано (waiting_handover). */
const WAITING_HANDOVER_STATUSES: readonly OrderStatus[] = ["waybill_created", "awaiting_picking", "packed"];
/** Передано перевізнику, ще не доставлено/не повернуто (tracking_stale). */
const IN_TRANSIT_STATUSES: readonly OrderStatus[] = ["handed_to_carrier", "in_transit", "customs", "delivery_problem"];

function list(values: readonly string[]): SQL {
  return sql`(${sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  )})`;
}

/** Активна накладна замовлення (той самий набір станів, що ACTIVE_SHIPMENT_STATUSES накладних). */
export const hasActiveShipment = sql`exists (select 1 from ${shipments} s where s.order_id = ${orders.id} and s.status in ('creating', 'created', 'unknown'))`;

/**
 * Shopify ще не виконав замовлення (те саме правило, що isOrderFulfilledInShopify, детектор контролю доставки
 * MONITOR_NO_WAYBILL і щоденний звіт): «fulfilled» або часткове виконання, що зачепило позиції з доставкою.
 * Часткове виконання лише позицій без доставки (shopify_shippable_fulfilled = false: подарункова картка) — ще не виконано.
 * Замовлення, відправлене іншим застосунком (виконане в Shopify), не «чекає накладну»: createWaybill однаково його
 * блокує (fulfilled_in_shopify), а сповіщення «накладної немає» було б хибним.
 */
const notFulfilledInShopify = sql`not (coalesce(${orders.fulfillmentStatus}, '') = 'fulfilled'
  or (coalesce(${orders.fulfillmentStatus}, '') = 'partially_fulfilled' and coalesce(${orders.shopifyShippableFulfilled}, true)))`;

/** Умова затримки виду (now — ctx.now()). */
export function delayCondition(kind: DelayKind, now: Date): SQL {
  const before = (hours: number) => new Date(now.getTime() - hours * HOUR_MS).toISOString();
  switch (kind) {
    case "waiting_waybill":
      return sql`(${orders.status} in ${list(WAITING_WAYBILL_STATUSES)} and not ${hasActiveShipment} and ${notFulfilledInShopify}
        and ${orders.placedAt} < ${before(DELAY_THRESHOLD_HOURS.waiting_waybill)}::timestamptz)`;
    case "waiting_handover":
      return sql`(${orders.status} in ${list(WAITING_HANDOVER_STATUSES)} and exists (
        select 1 from ${shipments} s where s.order_id = ${orders.id} and s.status = 'created' and s.handed_over_at is null
          and s.created_at < ${before(DELAY_THRESHOLD_HOURS.waiting_handover)}::timestamptz))`;
    case "tracking_stale":
      return sql`(${orders.status} in ${list(IN_TRANSIT_STATUSES)} and exists (
        select 1 from ${shipments} s where s.order_id = ${orders.id} and s.status = 'created' and s.handed_over_at is not null
          and coalesce(s.carrier_status_at, s.handed_over_at) < ${before(DELAY_THRESHOLD_HOURS.tracking_stale)}::timestamptz))`;
    case "delivery_problem":
      return sql`${orders.status} = 'delivery_problem'`;
    default: {
      const unexpected: never = kind;
      throw new RangeError(`unknown delay kind ${String(unexpected)}`);
    }
  }
}

/** Відкрита проблема категорії (коди — categoryCodeFilter; "other" — усі коди, крім кодів інших категорій). */
export function problemCategoryCondition(category: NonNullable<BulkFilter["problemCategory"]>): SQL {
  const f = categoryCodeFilter(category);
  if ("include" in f) {
    if (f.include.length === 0) return sql`false`;
    return sql`exists (select 1 from ${issues} i where i.order_id = ${orders.id} and i.status = 'open' and i.code in ${list(f.include)})`;
  }
  if (f.exclude.length === 0) return sql`exists (select 1 from ${issues} i where i.order_id = ${orders.id} and i.status = 'open')`;
  return sql`exists (select 1 from ${issues} i where i.order_id = ${orders.id} and i.status = 'open' and i.code not in ${list(f.exclude)})`;
}

/**
 * Умови фільтра (без типового набору статусів виду). Порожній фільтр → []. Номери нормалізуються
 * (normalizeOrderNumber: "1850" → "#1850").
 */
export function bulkFilterConditions(filter: BulkFilter, now: Date): SQL[] {
  const out: SQL[] = [];
  if (filter.status?.length) out.push(inArray(orders.status, [...filter.status]));
  if (filter.orderNumbers?.length) out.push(inArray(orders.orderNumber, [...new Set(filter.orderNumbers.map(normalizeOrderNumber))]));
  if (filter.country) out.push(sql`upper(trim(${orders.shipCountryCode})) = ${filter.country.toUpperCase()}`);
  if (filter.problemCategory) out.push(problemCategoryCondition(filter.problemCategory));
  if (filter.placedFrom) out.push(sql`(${orders.placedAt} at time zone ${BUSINESS_TIME_ZONE})::date >= ${filter.placedFrom}::date`);
  if (filter.placedTo) out.push(sql`(${orders.placedAt} at time zone ${BUSINESS_TIME_ZONE})::date <= ${filter.placedTo}::date`);
  if (filter.priority) out.push(sql`${orders.priority} = ${PRIORITY_VALUE[filter.priority]}`);
  if (filter.delay) out.push(delayCondition(filter.delay, now));
  return out;
}

/** Чи задав фільтр явний набір (статуси або номери) — тоді типовий набір статусів виду не застосовується. */
export function filterHasExplicitScope(filter: BulkFilter): boolean {
  return Boolean(filter.status?.length || filter.orderNumbers?.length);
}

/** Об'єднання умов (undefined — без умов). */
export function allOf(conditions: readonly SQL[]): SQL | undefined {
  return conditions.length === 0 ? undefined : and(...conditions);
}
