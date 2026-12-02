/**
 * Етап 6, WP8: вкладки «Доставка» (логістика, REQUIREMENTS §9, docs/stage6-design.md §12.2, §7.7) і «Ефективність
 * автоматизації» (§12.2) — СЕРВІСИ ВЛАСНИКА (requireFinance("view") першим рядком).
 *
 * Логістика за країною призначення: накладні (застосунку + зовнішні) і вартість — зі статистики доставки WP5
 * (loadShippingStatistics; одиниця — накладна; прогноз лише заморожений), а доставлено %, проблемні %, втрачено (117
 * Нової пошти), повернуто перевізником (CARRIER_RETURN_CODES за перевізником), середній / медіанний термін
 * передача → доставка, затримки на митниці (перша → остання подія `customs`, наближено) — ЛИШЕ відправлення застосунку
 * з відстеженням (обмеження §7.7 написано на вкладці). Автоматизація — замовлення, оформлені в періоді (наявні таблиці
 * order_changes, shipments, issues; без грошей).
 */
import { sql } from "drizzle-orm";
import { requireFinance } from "~/modules/finance/core/access.server";
import { loadFinanceSettings } from "~/modules/finance/core/settings.server";
import { DEFAULT_STORE_ID } from "~/modules/finance/core/store.server";
import { carrierReturnCodeList } from "~/modules/returns/carrier-codes";
import { loadShippingStatistics, type ShippingStatsPage } from "~/modules/shipping-costs/stats.server";
import { displayCurrenciesOf, rowsOf } from "./pnl.server";
import type { AnalyticsCtx } from "./rate-book.server";

const int = (v: unknown) => Number(v ?? 0);
const dec1 = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  const n = String(v);
  if (!/^-?\d+(\.\d+)?$/.test(n)) return null;
  // Округлення половина від нуля до 1 знака без float: через рядок.
  const neg = n.startsWith("-");
  const [i, f = ""] = n.replace("-", "").split(".");
  let tenths = BigInt(i!) * 10n + BigInt((f + "0")[0]!);
  if (Number((f + "00")[1]) >= 5) tenths += 1n;
  return `${neg && tenths !== 0n ? "-" : ""}${tenths / 10n}.${tenths % 10n}`;
};

export interface LogisticsCountryRow {
  country: string;
  /** Відправлення застосунку, передані перевізнику (база відсотків і термінів). */
  tracked: number;
  delivered: number;
  deliveredPct: string | null;
  problem: number;
  problemPct: string | null;
  lost: number;
  carrierReturned: number;
  averageDays: string | null;
  medianDays: string | null;
  deliveredWithDates: number;
  customsDelayDays: string | null;
  customsShipments: number;
}

export interface LogisticsTab {
  currency: string;
  stats: ShippingStatsPage;
  byCountry: LogisticsCountryRow[];
  totals: Omit<LogisticsCountryRow, "country">;
}

const pct = (n: number, d: number): string | null => {
  if (d <= 0) return null;
  const tenths = (2n * BigInt(n) * 1000n + BigInt(d)) / (2n * BigInt(d));
  return `${tenths / 10n}.${tenths % 10n}`;
};

export async function loadLogistics(ctx: AnalyticsCtx, input: { from: string; to: string; currency: string }): Promise<LogisticsTab> {
  requireFinance(ctx, "view");
  const settings = await loadFinanceSettings(ctx.db);
  const currency = displayCurrenciesOf(settings).includes(input.currency) ? input.currency : settings.reportingCurrency;
  const stats = await loadShippingStatistics(ctx, { from: input.from, to: input.to, currency });
  const codes = carrierReturnCodeList();
  const returnCond = codes.length
    ? sql.join(
        codes.map((c) => sql`(sh.carrier_code = ${c.carrierCode} and ev.code in (${sql.join(c.codes.map((x) => sql`${x}`), sql`, `)}))`),
        sql` or `,
      )
    : sql`false`;
  const base = sql`
    with sel as (
      select f.order_id, upper(coalesce((select s.request_snapshot ->> 'destinationCountry' from shipments s where s.order_id = f.order_id
        and s.request_snapshot ->> 'destinationCountry' is not null order by s.created_at desc limit 1), o.ship_country_code)) as country
      from order_finance f join orders o on o.id = f.order_id
      where f.store_id = ${DEFAULT_STORE_ID} and f.state = 'recognized' and f.recognized_on >= ${input.from}::date and f.recognized_on <= ${input.to}::date
    ),
    sh as (
      select s.id, s.carrier_code, s.tracking_status, s.handed_over_at, s.delivered_at,
        coalesce(upper(s.request_snapshot ->> 'destinationCountry'), sel.country) as country
      from shipments s join sel on sel.order_id = s.order_id
      where s.handed_over_at is not null and s.status <> 'cancelled'
    ),
    per as (
      select sh.id, coalesce(sh.country, '??') as country,
        (sh.delivered_at is not null or sh.tracking_status = 'delivered') as delivered,
        (sh.tracking_status in ('failed_attempt', 'lost', 'exception')
          or exists (select 1 from shipment_tracking_events ev where ev.shipment_id = sh.id and ev.status in ('failed_attempt', 'lost', 'exception'))) as problem,
        (sh.tracking_status = 'lost'
          or exists (select 1 from shipment_tracking_events ev where ev.shipment_id = sh.id and (ev.status = 'lost' or (sh.carrier_code = 'nova_post' and ev.code = '117')))) as lost,
        (sh.tracking_status = 'returned'
          or exists (select 1 from shipment_tracking_events ev where ev.shipment_id = sh.id and (ev.status = 'returned' or ${returnCond}))) as returned,
        case when sh.delivered_at is not null then
          ((sh.delivered_at at time zone 'Europe/Kyiv')::date - (sh.handed_over_at at time zone 'Europe/Kyiv')::date) end as days,
        (select extract(epoch from max(ev.occurred_at) - min(ev.occurred_at)) / 86400.0
          from shipment_tracking_events ev where ev.shipment_id = sh.id and ev.status = 'customs' having count(*) > 0) as customs
      from sh
    )`;
  const agg = (group: string) => sql`
      count(*)::int as tracked,
      (count(*) filter (where delivered))::int as delivered,
      (count(*) filter (where problem))::int as problem,
      (count(*) filter (where lost))::int as lost,
      (count(*) filter (where returned))::int as returned,
      avg(days)::text as avg_days,
      (percentile_cont(0.5) within group (order by days))::text as median_days,
      count(days)::int as with_dates,
      avg(customs)::text as customs_days,
      count(customs)::int as customs_n ${sql.raw(group)}`;
  const rows = rowsOf(await ctx.db.execute(sql`${base} select country, ${agg("")} from per group by country order by country`));
  const [tot] = rowsOf(await ctx.db.execute(sql`${base} select ${agg("")} from per`));
  const map = (r: Record<string, unknown> | undefined): Omit<LogisticsCountryRow, "country"> => {
    const tracked = int(r?.tracked);
    return {
      tracked,
      delivered: int(r?.delivered),
      deliveredPct: pct(int(r?.delivered), tracked),
      problem: int(r?.problem),
      problemPct: pct(int(r?.problem), tracked),
      lost: int(r?.lost),
      carrierReturned: int(r?.returned),
      averageDays: dec1(r?.avg_days),
      medianDays: dec1(r?.median_days),
      deliveredWithDates: int(r?.with_dates),
      customsDelayDays: dec1(r?.customs_days),
      customsShipments: int(r?.customs_n),
    };
  };
  return {
    currency,
    stats,
    byCountry: rows.map((r) => ({ country: String(r.country), ...map(r) })),
    totals: map(tot),
  };
}

export interface AutomationStats {
  orders: number;
  withAutoFixes: number;
  autoFixesPct: string | null;
  withWaybill: number;
  withoutManualChanges: number;
  withoutManualPct: string | null;
  issues: number;
  /** Проблеми на 100 замовлень (1 знак). */
  issuesPer100: string | null;
  includesTestOrders: boolean;
}

/** Ефективність автоматизації за замовленнями, оформленими в періоді (§12.2). */
export async function loadAutomationStats(ctx: AnalyticsCtx, input: { from: string; to: string }): Promise<AutomationStats> {
  requireFinance(ctx, "view");
  const settings = await loadFinanceSettings(ctx.db);
  const placed = sql`(o.placed_at at time zone 'Europe/Kyiv')::date`;
  const [r] = rowsOf(
    await ctx.db.execute(sql`
      with o as (select o.id from orders o where ${placed} >= ${input.from}::date and ${placed} <= ${input.to}::date ${settings.includeTestOrders ? sql`` : sql`and not o.shopify_test`})
      select count(*)::int as orders,
        (count(*) filter (where exists (select 1 from order_changes c where c.order_id = o.id and c.source = 'auto_fix')))::int as auto,
        (count(*) filter (where exists (select 1 from shipments s where s.order_id = o.id)))::int as waybill,
        (count(*) filter (where exists (select 1 from shipments s where s.order_id = o.id)
          and not exists (select 1 from order_changes c where c.order_id = o.id and c.source in ('manual', 'suggestion_accepted'))))::int as no_manual,
        (select count(*) from issues i join o o2 on o2.id = i.order_id)::int as issues
      from o`),
  );
  const orders = int(r?.orders);
  const issues = int(r?.issues);
  const waybill = int(r?.waybill);
  const per100 = orders > 0 ? (() => {
    const tenths = (2n * BigInt(issues) * 1000n + BigInt(orders)) / (2n * BigInt(orders));
    return `${tenths / 10n}.${tenths % 10n}`;
  })() : null;
  return {
    orders,
    withAutoFixes: int(r?.auto),
    autoFixesPct: pct(int(r?.auto), orders),
    withWaybill: waybill,
    withoutManualChanges: int(r?.no_manual),
    withoutManualPct: pct(int(r?.no_manual), waybill),
    issues,
    issuesPer100: per100,
    includesTestOrders: settings.includeTestOrders,
  };
}
