/**
 * Щоденний короткий звіт власнику (daily_ops_report) — лише кількості, без сум і персональних даних.
 *
 * Потік за день звіту (межі дня — за Києвом): нові оплачені замовлення (оформлені цього дня), запаковано (packed_at),
 * доставлено / повернено (зміна статусу замовлення в журналі дій). Стан — на момент побудови: оплачені без накладної,
 * накладна без передачі перевізнику, у дорозі (з них на митниці), посилки, що повертаються відправнику (ознака
 * повернення є, ще не повернулись і не доставлені), повернулись і чекають приймання (відкриті PARCEL_RETURNED), доставку
 * не підтверджено (відкриті DELIVERY_UNCONFIRMED), відкриті проблеми за пріоритетом, помилки інтеграцій і поточні збої
 * (відкриті INTEGRATION_ERROR: інтеграція й момент виявлення). Умови стану — ті самі, що в детекторі
 * (detector.server.ts), але без порогів.
 */
import { and, asc, eq, sql } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { auditLog, issues, orderPacking, orders, shipments } from "~/db/schema";
import { DAILY_OPS_MAX_OUTAGES, type DailyOpsReportPayload } from "~/modules/messenger/notifications/payloads";
import { addDaysIso, kyivMoment } from "~/modules/messenger/notifications/time";
import { countOpenByPriority } from "~/modules/problems/problems.server";
import { integrationOfFingerprint } from "./codes";
import { IN_TRANSIT_ORDER_STATUSES, PRE_HANDOVER_ORDER_STATUSES } from "./detector.server";

type Row = Record<string, unknown>;
const rowsOf = (r: unknown): Row[] => (Array.isArray(r) ? (r as Row[]) : ((r as { rows?: Row[] }).rows ?? []));
const ts = (d: Date) => sql`${d.toISOString()}::timestamptz`;
const list = (values: readonly string[]) => sql`(${sql.join(values.map((v) => sql`${v}`), sql`, `)})`;
const num = (v: unknown) => Math.max(0, Math.trunc(Number(v ?? 0)) || 0);

/** Кількості звіту за день `day` (YYYY-MM-DD за Києвом) і стан на `now`. П'ять запитів (агрегати й поточні збої). */
export async function buildDailyOpsReport(db: DbOrTx, day: string, now: Date): Promise<DailyOpsReportPayload> {
  const from = kyivMoment(day, "00:00");
  const to = kyivMoment(addDaysIso(day, 1), "00:00");
  const inDay = (column: unknown) => sql`${column} >= ${ts(from)} and ${column} < ${ts(to)}`;

  const [flow] = rowsOf(
    await db.execute(sql`
      select
        (select count(*) from ${orders} o where ${inDay(sql`o.placed_at`)} and o.status <> 'cancelled') as new_paid,
        (select count(*) from ${orderPacking} p where ${inDay(sql`p.packed_at`)}) as packed,
        (select count(distinct a.entity_id) from ${auditLog} a where a.action = 'order.status_changed' and a.entity_type = 'order'
          and a.details ->> 'to' = 'delivered' and ${inDay(sql`a.created_at`)}) as delivered,
        (select count(distinct a.entity_id) from ${auditLog} a where a.action = 'order.status_changed' and a.entity_type = 'order'
          and a.details ->> 'to' = 'returned' and ${inDay(sql`a.created_at`)}) as returned`),
  );
  const [state] = rowsOf(
    await db.execute(sql`
      select
        (select count(*) from ${orders} o where o.status in ${list(PRE_HANDOVER_ORDER_STATUSES)}
          and lower(o.financial_status) not in ('refunded', 'voided')
          and not (coalesce(o.fulfillment_status, '') in ('fulfilled', 'fulfillment_not_required') or (coalesce(o.fulfillment_status, '') = 'partially_fulfilled' and coalesce(o.shopify_shippable_fulfilled, true)))
          and not exists (select 1 from ${shipments} s where s.order_id = o.id and s.status in ('creating', 'created', 'unknown'))) as no_waybill,
        (select count(*) from ${shipments} s join ${orders} o on o.id = s.order_id where s.status = 'created' and s.handed_over_at is null
          and o.status in ${list(PRE_HANDOVER_ORDER_STATUSES)}) as not_handed_over,
        (select count(*) from ${orders} o where o.status in ${list(IN_TRANSIT_ORDER_STATUSES)}) as in_transit,
        (select count(*) from ${orders} o where o.status = 'customs') as customs,
        (select count(*) from ${shipments} s where s.status = 'created' and s.returned_at is null and s.delivered_at is null
          and s.delivery_unconfirmed_at is null and (s.return_detected_at is not null or s.tracking_status = 'returning')
          and coalesce(s.tracking_status, '') not in ('returned', 'delivered')) as returning,
        (select count(*) from ${issues} i where i.status = 'open' and i.code = 'PARCEL_RETURNED') as returned_awaiting,
        (select count(*) from ${issues} i where i.status = 'open' and i.code = 'DELIVERY_UNCONFIRMED') as delivery_unconfirmed`),
  );
  const open = await countOpenByPriority(db);
  const outageRows = await db
    .select({ fingerprint: issues.fingerprint, createdAt: issues.createdAt })
    .from(issues)
    .where(and(eq(issues.status, "open"), eq(issues.code, "INTEGRATION_ERROR")))
    .orderBy(asc(issues.createdAt), asc(issues.id))
    .limit(DAILY_OPS_MAX_OUTAGES * 2);
  const outages: NonNullable<DailyOpsReportPayload["outages"]> = [];
  for (const r of outageRows) {
    const integration = integrationOfFingerprint(r.fingerprint);
    if (!integration || outages.some((o) => o.integration === integration) || outages.length >= DAILY_OPS_MAX_OUTAGES) continue;
    outages.push({ integration, since: r.createdAt.toISOString() });
  }
  return {
    day,
    builtAt: now.toISOString(),
    newPaid: num(flow?.new_paid),
    noWaybill: num(state?.no_waybill),
    notHandedOver: num(state?.not_handed_over),
    inTransit: num(state?.in_transit),
    customs: num(state?.customs),
    delivered: num(flow?.delivered),
    returned: num(flow?.returned),
    packedToday: num(flow?.packed),
    returning: num(state?.returning),
    returnedAwaiting: num(state?.returned_awaiting),
    deliveryUnconfirmed: num(state?.delivery_unconfirmed),
    problems: { critical: open.priorities[3], high: open.priorities[2], normal: open.priorities[1], low: open.priorities[0] },
    integrationErrors: open.integrationErrors,
    outages,
  };
}
