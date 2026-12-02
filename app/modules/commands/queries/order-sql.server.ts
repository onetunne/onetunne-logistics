/**
 * Етап 7 (S7-1): спільні фрагменти SQL запитів читання командного шару (замовлення, накладні, проблеми, затримки).
 * Ті самі правила, що в наявних сервісах (посилання поруч): активна накладна — ACTIVE_SHIPMENT_STATUSES
 * (shipments/waybill.server.ts), відкрита проблема — issues.status = 'open'; фільтр (статуси, країна, категорія
 * проблеми, дати, пріоритет, затримка) — bulkFilterConditions / delayCondition масових операцій
 * (bulk-operations/filter.server.ts), щоб «затримані» в ot_orders_find і на сторінці /bulk/:kind були тими самими.
 * Без вибору персональних полів замовлення: лише id, номер, статус, країна, дати, пріоритет.
 */
import { sql, type SQL } from "drizzle-orm";
import type { OrderStatus } from "~/domain/order-status";
import { delayCondition } from "~/modules/bulk-operations/filter.server";
import { ACTIVE_SHIPMENT_STATUSES } from "~/modules/shipments/waybill.server";
import { DELAY_THRESHOLD_HOURS } from "../limits";
import { PRIORITY_CODES } from "../catalog";
import type { DelayKind } from "../types";

const HOUR_MS = 60 * 60 * 1000;

/** Список рядків для SQL `in (...)` (лише константи коду, не вхід користувача). */
export function sqlList(values: readonly string[]): SQL {
  if (values.length === 0) return sql`(null)`;
  return sql`(${sql.join(values.map((v) => sql`${v}`), sql`, `)})`;
}

/** Момент як параметр timestamptz (однаково для pg і PGlite). */
export const ts = (d: Date): SQL => sql`${d.toISOString()}::timestamptz`;

/** Активна накладна замовлення (creating/created/unknown). */
export const ACTIVE_WAYBILL_EXISTS = sql`exists (select 1 from "shipments" s where s."order_id" = "orders"."id" and s."status" in ${sqlList(ACTIVE_SHIPMENT_STATUSES)})`;

/** Стан активної накладної для рядка списку: none | in_progress (creating) | active (created) | needs_review (unknown). */
export const WAYBILL_STATE = sql<"none" | "in_progress" | "active" | "needs_review">`coalesce((select case s."status" when 'creating' then 'in_progress' when 'created' then 'active' else 'needs_review' end
  from "shipments" s where s."order_id" = "orders"."id" and s."status" in ${sqlList(ACTIVE_SHIPMENT_STATUSES)} limit 1), 'none')`;

export const OPEN_ISSUES_COUNT = sql<number>`(select count(*)::int from "issues" i where i."order_id" = "orders"."id" and i."status" = 'open')`;

/** До 3 кодів відкритих проблем (спершу помилки, далі найстаріші). */
export const OPEN_ISSUE_CODES = sql<string[]>`array(select i."code" from "issues" i where i."order_id" = "orders"."id" and i."status" = 'open'
  group by i."code" order by bool_or(i."severity" = 'error') desc, min(i."created_at") asc, i."code" asc limit 3)`;

export function hasOpenIssueCode(code: string): SQL {
  return sql`exists (select 1 from "issues" i where i."order_id" = "orders"."id" and i."status" = 'open' and i."code" = ${code})`;
}

/** Пороги затримок (DELAY_THRESHOLD_HOURS) відносно now (огляд відправлень — ті самі пороги, що delayCondition). */
export function delayCutoffs(now: Date): Record<keyof typeof DELAY_THRESHOLD_HOURS, Date> {
  return {
    waiting_waybill: new Date(now.getTime() - DELAY_THRESHOLD_HOURS.waiting_waybill * HOUR_MS),
    waiting_handover: new Date(now.getTime() - DELAY_THRESHOLD_HOURS.waiting_handover * HOUR_MS),
    tracking_stale: new Date(now.getTime() - DELAY_THRESHOLD_HOURS.tracking_stale * HOUR_MS),
  };
}

/**
 * Вид затримки рядка замовлення — CASE з ТИХ САМИХ умов, що фільтр `delay` масових операцій (delayCondition,
 * bulk-operations/filter.server.ts; одна семантика для ot_orders_find, ot_bulk_candidates і сторінки /bulk/:kind).
 * Порядок гілок: delivery_problem → waiting_waybill → waiting_handover → tracking_stale (статуси видів не
 * перетинаються, крім delivery_problem, яка має пріоритет).
 */
export function delayKindSql(now: Date): SQL<DelayKind | null> {
  const branches = (["delivery_problem", "waiting_waybill", "waiting_handover", "tracking_stale"] as const).map(
    (k) => sql`when ${delayCondition(k, now)} then ${sql.raw(`'${k}'`)}`,
  );
  return sql<DelayKind | null>`case ${sql.join(branches, sql` `)} else null end`;
}

/** Пріоритет (код каталогу) ↔ orders.priority 0/1/2 (ORDER_PRIORITIES). */
export function priorityValue(code: (typeof PRIORITY_CODES)[number]): number {
  return PRIORITY_CODES.indexOf(code);
}
export function priorityCode(value: number): (typeof PRIORITY_CODES)[number] {
  return PRIORITY_CODES[value] ?? "normal";
}

export function statusIn(statuses: readonly OrderStatus[]): SQL {
  return sql`"orders"."status" in ${sqlList(statuses)}`;
}

/** Умови через AND (порожньо → true). */
export function andAll(conds: readonly SQL[]): SQL {
  return conds.length ? sql.join(conds.map((c) => sql`(${c})`), sql` and `) : sql`true`;
}
