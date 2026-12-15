/**
 * Етап 7 (S7-1): `ot_shipments_overview` — стан усіх відправлень одним запитом (docs/stage7-design.md §5.1 №5).
 *
 * Групи SHIPMENT_GROUPS (кожне активне відправлення — рівно в одній групі, у порядку пріоритету нижче):
 * - carrier_deleted — накладна created, не передана, перевізник повідомив «скасовано» (isDeletedAtCarrier,
 *   packing/packing.server.ts; проблема CARRIER_SHIPMENT_DELETED);
 * - delivery_problem — замовлення «проблема доставки»;
 * - delivered_7d — доставлено за останні 7 днів (давніші доставлені не показуються);
 * - creating — створюється; needs_review — невідомий результат (звірка / ручний розгляд);
 * - handover_delayed / awaiting_handover — створено, не передано, довше / менше порогу waiting_handover;
 * - tracking_stale / in_transit — передано, не доставлено; статус перевізника не змінювався довше / менше порогу
 *   tracking_stale (DELAY_THRESHOLD_HOURS, ті самі пороги, що й «затримки» ot_orders_find).
 * Під час збою опитування перевізника (loadTrackingOutage) пороги handover_delayed і tracking_stale його накладних
 * рахуються від початку збою — відсутність нових статусів через збій API не робить посилку «без руху».
 * Скасовані замовлення, повернуті й давно доставлені — поза групами. Плюс: чи ввімкнено відстеження (налаштування
 * tracking, те саме, що runTrackingPollJob) і коли востаннє перевіряли (max last_tracked_at).
 *
 * Вихід — групи, лічильники, до 10 номерів замовлень на групу. Номерів накладних і трек-номерів немає (§8).
 */
import { sql, type SQL } from "drizzle-orm";
import { carrierCutoffSql } from "~/modules/bulk-operations/filter.server";
import { loadTrackingOutage, type TrackingOutage } from "~/modules/monitoring/tracking-outage.server";
import { getSetting } from "~/modules/settings/settings.server";
import type { ServiceContext } from "~/server/types";
import { SHIPMENT_GROUPS, type ToolOutput, type ToolParsedInput } from "../catalog";
import { DELAY_THRESHOLD_HOURS, RESPONSE_LIST_LIMITS as L } from "../limits";
import { appLink, pathWithQuery } from "../projections/links";
import { andAll, sqlList, ts } from "./order-sql.server";

type Output = ToolOutput<"ot_shipments_overview">;
type Group = (typeof SHIPMENT_GROUPS)[number];

const rowsOf = <T>(r: unknown): T[] => ((r as { rows?: T[] }).rows ?? (r as T[]));
const DAY_MS = 24 * 60 * 60 * 1000;

/** Група відправлення (SQL CASE; null — поза оглядом). Порядок гілок — пріоритет груп; outage — збої опитування. */
export function shipmentGroupSql(now: Date, outage?: TrackingOutage): SQL<Group | null> {
  const cutoff = (hours: number) => carrierCutoffSql(sql`s."carrier_code"`, now, hours, outage);
  const week = new Date(now.getTime() - 7 * DAY_MS);
  return sql<Group | null>`case
    when o."status" = 'cancelled' then null
    when s."status" = 'created' and s."handed_over_at" is null and s."tracking_status" = 'cancelled' then 'carrier_deleted'
    when o."status" = 'delivery_problem' then 'delivery_problem'
    when s."delivered_at" is not null or o."status" = 'delivered' then case when coalesce(s."delivered_at", s."carrier_status_at", s."updated_at") >= ${ts(week)} then 'delivered_7d' else null end
    when o."status" = 'returned' then null
    when s."status" = 'creating' then 'creating'
    when s."status" = 'unknown' then 'needs_review'
    when s."handed_over_at" is null then case when s."created_at" < ${cutoff(DELAY_THRESHOLD_HOURS.waiting_handover)} then 'handover_delayed' else 'awaiting_handover' end
    when coalesce(s."tracking_status", '') in ('returned', 'cancelled') then null
    when coalesce(s."carrier_status_at", s."handed_over_at") < ${cutoff(DELAY_THRESHOLD_HOURS.tracking_stale)} then 'tracking_stale'
    else 'in_transit' end`;
}

interface GroupRow extends Record<string, unknown> {
  grp: Group;
  n: number;
  samples: string[] | null;
}

export async function loadShipmentsOverview(ctx: ServiceContext, input: ToolParsedInput<"ot_shipments_overview">): Promise<Output> {
  const now = ctx.now();
  const tracking = await getSetting(ctx.db, "tracking");
  const outage = await loadTrackingOutage(ctx, { trackingEnabled: tracking.enabled });
  const conds: SQL[] = [sql`s."status" in ${sqlList(["creating", "created", "unknown"])}`];
  if (input.country) conds.push(sql`o."ship_country_code" = ${input.country}`);
  if (input.carrierCode) conds.push(sql`s."carrier_code" = ${input.carrierCode}`);
  const rows = rowsOf<GroupRow>(
    await ctx.db.execute(sql`select g.grp as grp, count(*)::int as n,
        (array_agg(g.order_number order by g.placed_at asc, g.order_number asc))[1:${sql.raw(String(L.sampleOrderNumbers))}] as samples
      from (select ${shipmentGroupSql(now, outage)} as grp, o."order_number" as order_number, o."placed_at" as placed_at
        from "shipments" s join "orders" o on o."id" = s."order_id" where ${andAll(conds)}) g
      where g.grp is not null group by g.grp`),
  );
  const [last] = rowsOf<{ at: Date | string | null }>(
    await ctx.db.execute(sql`select max(s."last_tracked_at") as at from "shipments" s where s."status" = 'created'`),
  );
  const byGroup = new Map(rows.map((r) => [r.grp, r]));
  const groups = SHIPMENT_GROUPS.filter((g) => byGroup.has(g)).map((g) => {
    const r = byGroup.get(g)!;
    return { group: g, count: Number(r.n), sampleOrderNumbers: (r.samples ?? []).filter((n): n is string => typeof n === "string").slice(0, L.sampleOrderNumbers) };
  });
  const lastAt = last?.at ? new Date(last.at) : null;
  return {
    groups,
    trackingEnabled: tracking.enabled,
    lastTrackingCheckAt: lastAt && !Number.isNaN(lastAt.getTime()) ? lastAt.toISOString() : null,
    results: [
      appLink("/waybills"),
      appLink(pathWithQuery("/bulk/shipments.refresh_tracking", { country: input.country })),
    ],
  };
}
