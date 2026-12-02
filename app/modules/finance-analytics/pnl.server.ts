/**
 * Етап 6, WP8: агрегатор «Прибутки і збитки» — облік періоду (записи за `recognized_on`), docs/stage6-design.md §2.2,
 * §2.6, §3.4, §13.1, I15. СЕРВІС ВЛАСНИКА (requireFinance("view") першим рядком).
 *
 * Діапазон складається з МІСЯЦІВ: закритий місяць зі знімком у валюті показу — рядки й покриття його ОСТАТОЧНОГО знімка
 * (цілий місяць — підсумок знімка, частина місяця — його денні рядки), відкритий (або закритий без знімка у цій валюті —
 * «Живий перерахунок, не знімок») — наживо. Підсумок діапазону = Σ його місяців (I15); показники «замовлення
 * періоду» (рейтинги, середні) — окремий модуль, наживо.
 *
 * Наживо — SQL GROUP BY над finance_entries (індекс finance_entries_recognized_idx) з order_finance: кожен запис
 * конвертується окремо (sqlConvertMinor, курс вибрано rateFor — rate-book.server.ts), потім сума; без курсу — окремо
 * в початковій валюті. Прогнози (лише ті, що рахуються, isForecastCounted) попередніх замовлень і «Оцінка» виручки —
 * окремими запитами, конвертація за датою курсу прогнозу (виручка й комісії — дата курсу виручки D-25, інше — дата
 * визнання). Записи з нулем немає (CHECK), тож «0,00» означає лише відомий нуль.
 */
import { sql, type SQL } from "drizzle-orm";
import {
  FINANCE_CATEGORY_DEFS,
  ORDER_COMPONENTS,
  PROFIT_CATEGORIES,
  isFinanceCategory,
  type FinanceCategory,
  type OrderComponent,
  type PnlLine,
  type ProfitLabel,
} from "~/domain/finance";
import { isSupportedCurrency, toMinor } from "~/lib/decimal";
import { bucketKey, bucketsFor, monthEnd, monthsInRange, type Granularity } from "~/lib/periods";
import { requireFinance } from "~/modules/finance/core/access.server";
import { REPORT_DATA_SCHEMA_VERSION, type ReportData } from "~/modules/finance/core/contracts";
import { profitLabelFor, type MonthStatus } from "~/modules/finance/core/profit-label";
import { loadMonthStatuses } from "~/modules/finance/core/profit-label.server";
import { loadFinanceSettings } from "~/modules/finance/core/settings.server";
import type { RateUsed } from "~/modules/finance/core/snapshots.server";
import { DEFAULT_STORE_ID } from "~/modules/finance/core/store.server";
import { sqlCountedTransaction } from "~/modules/order-finance/counted-transactions";
import { COMPONENT_LINE, addEntry, addParts, addUnconverted, emptyPart, partFromRows, withCounts, type PnlColumn, type PnlPart } from "./pnl-part";
import { bookRatesUsed, buildRateBook, convertWithBook, sqlConvertedCents, sqlRatesTable, type AnalyticsCtx, type RateBook, type RatePair } from "./rate-book.server";

export type { AnalyticsCtx };

export function rowsOf(result: unknown): Record<string, unknown>[] {
  const r = result as { rows?: Record<string, unknown>[] } | Record<string, unknown>[];
  return Array.isArray(r) ? r : (r.rows ?? []);
}

const list = (values: readonly string[]) => sql.join(values.map((v) => sql`${v}`), sql`, `);
const SETTLED = ["actual", "zero_confirmed", "not_applicable"];
const NR_CATEGORIES = (Object.keys(FINANCE_CATEGORY_DEFS) as FinanceCategory[]).filter((c) => {
  const k = FINANCE_CATEGORY_DEFS[c].kind;
  return k === "revenue" || k === "contra_revenue";
});
const GP_CATEGORIES = (Object.keys(FINANCE_CATEGORY_DEFS) as FinanceCategory[]).filter((c) => {
  const k = FINANCE_CATEGORY_DEFS[c].kind;
  return k === "revenue" || k === "contra_revenue" || k === "cogs";
});
const REVENUE_CATEGORIES = (Object.keys(FINANCE_CATEGORY_DEFS) as FinanceCategory[]).filter((c) => FINANCE_CATEGORY_DEFS[c].kind === "revenue");

/** Стовпець запису: стан його замовлення (визнане), інакше «Витрати періоду» (§2.6). */
export const SQL_COLUMN = sql`(case when f.state = 'recognized' and f.profit_state in ('final', 'preliminary', 'incomplete') then f.profit_state else 'period' end)`;

/** Предикат «складник обов'язковий і відсутній без прогнозу» (states.ts isMissingWithoutForecast) для order_finance f. */
function sqlMissing(c: OrderComponent): SQL {
  const v = sql.raw(`f.components -> '${c}'`);
  return sql`((f.components ? ${c}) and coalesce((${v} ->> 'required')::boolean, true) and (
    ((${v} ->> 'state') = 'missing' and not coalesce((${v} ->> 'hasForecast')::boolean, false))
    or ((${v} ->> 'state') = 'partial' and coalesce(${v} ->> 'reason', '') <> 'reconciliation_mismatch' and not coalesce((${v} ->> 'hasForecast')::boolean, false))))`;
}

/** Предикат «складник з прогнозом» (states.ts forecastComponents). */
function sqlForecastComponent(c: OrderComponent): SQL {
  const v = sql.raw(`f.components -> '${c}'`);
  return sql`((f.components ? ${c}) and coalesce((${v} ->> 'required')::boolean, true) and coalesce(${v} ->> 'state', '') not in (${list(SETTLED)}) and not ${sqlMissing(c)})`;
}

/** Замовлення з фактичними виручкою й собівартістю — база валового прибутку (§2.3). */
const SQL_GP_ELIGIBLE = sql`(f.state = 'recognized' and f.profit_state in ('final', 'preliminary', 'incomplete')
  and coalesce(f.components -> 'revenue' ->> 'state', '') in (${list(SETTLED)})
  and coalesce(f.components -> 'cogs' ->> 'state', 'not_applicable') in (${list(SETTLED)}))`;

/**
 * Які тестові транзакції рахуються в даті оплати (огляд S5 R2-01): те саме правило, що картка, WP4 і список фінансів
 * замовлень (order-finance/counted-transactions.ts `sqlCountedTransaction`).
 */
export interface PaymentDateTestRule {
  /** Вираз orders.shopify_test ТОГО САМОГО замовлення (напр. sql`o.shopify_test`). */
  orderTest: SQL;
  /** Налаштування finance.includeTestOrders — уже прочитане сервісом (жодного додаткового запиту до бази). */
  includeTestOrders: boolean;
}

/**
 * Дата оплати (D-25) у SQL: Київ-дата першої SUCCESS SALE / CAPTURE, що РАХУЄТЬСЯ (не тестова; тестова — лише в
 * тестовому замовленні з includeTestOrders, counted-transactions.ts), інакше дата оформлення (Київ) — як `paymentDateOf`
 * (recognition.ts), за яким WP4 ставить fx_on виручки й комісій. Без `tests` рахуються лише не тестові транзакції
 * (поведінка до S5); кожен виклик фінансів передає правило з налаштуваннями свого запиту.
 */
export function sqlPaymentDate(orderIdExpr: SQL, placedAtExpr: SQL, tests?: PaymentDateTestRule): SQL {
  const counted = sqlCountedTransaction("t", tests?.orderTest ?? sql`false`, tests?.includeTestOrders ?? false);
  return sql`coalesce((select (min(t.processed_at) at time zone 'Europe/Kyiv')::date from order_transactions t
      where t.order_id = ${orderIdExpr} and ${counted} and t.kind in ('SALE', 'CAPTURE') and t.processed_at is not null),
    (${placedAtExpr} at time zone 'Europe/Kyiv')::date)`;
}

/** Політика дати курсу й правило тестових транзакцій живого P&L (з налаштувань, прочитаних сервісом один раз). */
interface LiveFx {
  policy: string;
  includeTestOrders: boolean;
}

const BUCKET_SQL: Record<Granularity, SQL> = {
  day: sql`fe.recognized_on`,
  week: sql`date_trunc('week', fe.recognized_on::timestamp)::date`,
  month: sql`date_trunc('month', fe.recognized_on::timestamp)::date`,
  year: sql`date_trunc('year', fe.recognized_on::timestamp)::date`,
};
const bucketOfDate = (g: Granularity, column: string): SQL =>
  g === "day" ? sql.raw(column) : sql.raw(`date_trunc('${g}', ${column}::timestamp)::date`);

const num = (v: unknown): bigint => {
  if (v === null || v === undefined) return 0n;
  const s = String(v);
  const [i, f = ""] = s.split(".");
  // Соті вже цілі (numeric без дробу); дробова частина (якщо є) — нулі.
  if (f && /[1-9]/.test(f)) throw new RangeError(`non-integer cents ${s}`);
  return BigInt(i!);
};
const int = (v: unknown): number => Number(v ?? 0);
const dateStr = (v: unknown): string => String(v).slice(0, 10);

interface LiveInput {
  from: string;
  to: string;
  currency: string;
  granularity: Granularity;
  /** Місяці (YYYY-MM-01), що НЕ рахуються наживо (закриті зі знімком). */
  exclude: readonly string[];
}

interface LiveResult {
  months: Map<string, PnlPart>;
  buckets: Map<string, PnlPart>;
  /** Лічильники замовлень усього живого діапазону (distinct; суми — у months/buckets). */
  counts: PnlPart;
  book: RateBook | null;
}

/** Прогнози попередніх замовлень і «Оцінки» виручки діапазону (сирі рядки, дата курсу прогнозу). */
async function loadForecastRows(ctx: AnalyticsCtx, input: LiveInput, fx: LiveFx) {
  const excl = input.exclude.length ? sql`and date_trunc('month', f.recognized_on::timestamp)::date not in (${sql.join(input.exclude.map((m) => sql`${m}::date`), sql`, `)})` : sql``;
  const revenueFx =
    fx.policy === "recognition_date" ? sql`f.recognized_on` : sqlPaymentDate(sql`f.order_id`, sql`o.placed_at`, { orderTest: sql`o.shopify_test`, includeTestOrders: fx.includeTestOrders });
  const result = await ctx.db.execute(sql`
    select f.order_id::text as order_id, f.profit_state, f.recognized_on::text as d, fc.component, trim(fc.currency) as currency, fc.amount::text as amount, fc.basis,
      (case when fc.component in ('fees', 'revenue') then ${revenueFx} else f.recognized_on end)::text as fx
    from order_finance_forecasts fc
    join order_finance f on f.order_id = fc.order_id
    join orders o on o.id = f.order_id
    where f.store_id = ${DEFAULT_STORE_ID} and f.state = 'recognized' and f.profit_state in ('final', 'preliminary', 'incomplete')
      and f.recognized_on >= ${input.from}::date and f.recognized_on <= ${input.to}::date ${excl}
      and (
        (f.profit_state = 'preliminary' and fc.component <> 'revenue'
          and coalesce((f.components -> fc.component ->> 'hasForecast')::boolean, false)
          and coalesce(f.components -> fc.component ->> 'state', 'missing') not in (${list(SETTLED)}))
        or (fc.component = 'revenue' and fc.basis = 'order_snapshot')
      )
    order by f.recognized_on, f.order_id, fc.component, fc.currency`);
  return rowsOf(result).map((r) => ({
    orderId: String(r.order_id),
    profitState: String(r.profit_state),
    day: dateStr(r.d),
    component: String(r.component) as OrderComponent,
    currency: String(r.currency),
    amount: String(r.amount),
    basis: String(r.basis),
    fx: dateStr(r.fx),
  }));
}

async function livePnl(ctx: AnalyticsCtx, input: LiveInput, fx: LiveFx): Promise<LiveResult> {
  const months = new Map<string, PnlPart>();
  const buckets = new Map<string, PnlPart>();
  const monthPart = (m: string) => {
    let p = months.get(m);
    if (!p) months.set(m, (p = emptyPart()));
    return p;
  };
  const bucketPart = (b: string) => {
    let p = buckets.get(b);
    if (!p) buckets.set(b, (p = emptyPart()));
    return p;
  };
  const excl = input.exclude.length
    ? sql`and date_trunc('month', fe.recognized_on::timestamp)::date not in (${sql.join(input.exclude.map((m) => sql`${m}::date`), sql`, `)})`
    : sql``;
  const where = sql`fe.store_id = ${DEFAULT_STORE_ID} and fe.recognized_on >= ${input.from}::date and fe.recognized_on <= ${input.to}::date ${excl}`;
  const pairRows = rowsOf(await ctx.db.execute(sql`select distinct trim(fe.currency) as c, fe.fx_on::text as d from finance_entries fe where ${where}`));
  const forecasts = await loadForecastRows(ctx, input, fx);
  const pairs: RatePair[] = [...pairRows.map((r) => ({ currency: String(r.c), date: dateStr(r.d) })), ...forecasts.map((f) => ({ currency: f.currency, date: f.fx }))];
  const overall = emptyPart();
  if (pairs.length === 0) return { months, buckets, counts: overall, book: null };
  const book = await buildRateBook(ctx, input.currency, pairs);
  const v = sqlConvertedCents(book, sql`fe.amount`, sql`fe.currency`, "rt");
  const g = input.granularity;
  const base = sql`
    with e as (
      select fe.order_id, fe.category, fe.is_late, trim(fe.currency) as currency,
        date_trunc('month', fe.recognized_on::timestamp)::date as m,
        ${BUCKET_SQL[g]} as b,
        (case when fe.category = 'discount_memo' then fe.details ->> 'lineType' end) as lt,
        (fe.order_id is null) as no_order,
        ${SQL_COLUMN} as col,
        coalesce(${SQL_GP_ELIGIBLE}, false) as gp,
        coalesce(f.needs_review, false) as review,
        ${sql.join(
          ORDER_COMPONENTS.map((c) => sql`coalesce(${sqlMissing(c)}, false) as ${sql.raw(`miss_${c}`)}, coalesce(${sqlForecastComponent(c)}, false) as ${sql.raw(`fcc_${c}`)}`),
          sql`, `,
        )},
        round(fe.amount * 100) as orig,
        ${v} as v
      from finance_entries fe
      left join order_finance f on f.order_id = fe.order_id
      left join ${sqlRatesTable(book, "rt")} on rt.c = trim(fe.currency) and rt.d = fe.fx_on
      where ${where}
    )`;
  const amounts = rowsOf(
    await ctx.db.execute(sql`${base}
      select m::text as m, b::text as b, col, category, lt, no_order, gp,
        (case when v is null then currency end) as uc,
        sum(v)::text as v, sum(orig)::text as orig, count(*)::int as n,
        (count(*) filter (where is_late and v is not null))::int as late
      from e group by m, b, col, category, lt, no_order, gp, uc`),
  );
  for (const r of amounts) {
    const category = String(r.category);
    if (!isFinanceCategory(category)) continue;
    const m = dateStr(r.m);
    const b = bucketKey(dateStr(r.b), g);
    const col = String(r.col) as PnlColumn;
    const targets = [monthPart(m), bucketPart(b)];
    const uc = r.uc === null || r.uc === undefined ? null : String(r.uc);
    for (const p of targets) {
      if (uc !== null) {
        addUnconverted(p.unconverted, uc, num(r.orig), int(r.n));
        continue;
      }
      const value = num(r.v);
      addEntry(p, col, category, value, { lineType: r.lt === null || r.lt === undefined ? null : String(r.lt), withoutOrder: Boolean(r.no_order) });
      p.entries += int(r.n);
      p.lateEntries += int(r.late);
      if (r.gp === true && col !== "period") {
        if (GP_CATEGORIES.includes(category)) p.gp.value += value;
        if (NR_CATEGORIES.includes(category)) p.gp.nr += value;
      }
    }
  }
  const counts = rowsOf(
    await ctx.db.execute(sql`${base}
      select grouping(m) as gm, grouping(b) as gb, m::text as m, b::text as b,
        (count(distinct order_id) filter (where pc))::int as orders,
        (count(distinct order_id) filter (where pc and col = 'final'))::int as final,
        (count(distinct order_id) filter (where pc and col = 'preliminary'))::int as preliminary,
        (count(distinct order_id) filter (where pc and col = 'incomplete'))::int as incomplete,
        (count(distinct order_id) filter (where gp))::int as gp_orders,
        (count(distinct order_id) filter (where pc and review))::int as review,
        ${sql.join(
          ORDER_COMPONENTS.map(
            (c) =>
              sql`(count(distinct order_id) filter (where pc and ${sql.raw(`miss_${c}`)}))::int as ${sql.raw(`miss_${c}`)}, (count(distinct order_id) filter (where pc and col = 'preliminary' and ${sql.raw(`fcc_${c}`)}))::int as ${sql.raw(`fcc_${c}`)}`,
          ),
          sql`, `,
        )}
      from (select *, category in (${list(PROFIT_CATEGORIES)}) as pc from e where v is not null and col <> 'period') x
      group by grouping sets ((m), (b), ())`),
  );
  for (const r of counts) {
    const p = int(r.gm) === 0 ? monthPart(dateStr(r.m)) : int(r.gb) === 0 ? bucketPart(bucketKey(dateStr(r.b), g)) : overall;
    p.coverage.orders += int(r.orders);
    p.coverage.final += int(r.final);
    p.coverage.preliminary += int(r.preliminary);
    p.coverage.incomplete += int(r.incomplete);
    p.gp.orders += int(r.gp_orders);
    p.needsReview += int(r.review);
    for (const c of ORDER_COMPONENTS) {
      const miss = int(r[`miss_${c}`]);
      const fcc = int(r[`fcc_${c}`]);
      if (miss) p.missingByComponent[c] = (p.missingByComponent[c] ?? 0) + miss;
      if (fcc) p.forecastByComponent[c] = (p.forecastByComponent[c] ?? 0) + fcc;
    }
  }
  // Прогнози попередніх замовлень (лише ті, що рахуються) і «Оцінка» виручки — конвертація кожного рядка за датою курсу.
  const estimateOrders = new Map<string, Set<string>>();
  for (const f of forecasts) {
    const m = `${f.day.slice(0, 7)}-01`;
    const b = bucketKey(f.day, g);
    const minor = toMinor(f.amount);
    const value = convertWithBook(book, minor, f.currency, f.fx);
    const isEstimate = f.component === "revenue";
    for (const [scope, p] of [
      [`m:${m}`, monthPart(m)],
      [`b:${b}`, bucketPart(b)],
      ["all", overall],
    ] as const) {
      if (value === null) {
        addUnconverted(p.unconverted, f.currency, minor, 1);
        continue;
      }
      if (isEstimate) {
        p.estimate.amount += value;
        const set = estimateOrders.get(scope) ?? new Set<string>();
        if (!set.has(f.orderId)) {
          set.add(f.orderId);
          p.estimate.orders += 1;
        }
        estimateOrders.set(scope, set);
      } else {
        const line: PnlLine = COMPONENT_LINE[f.component as Exclude<OrderComponent, "revenue">];
        p.forecast[line] = (p.forecast[line] ?? 0n) + value;
        p.forecastRows += 1;
      }
    }
  }
  // Суми «усього діапазону» не потрібні (адитивні — сума місяців): лишаються лише лічильники.
  overall.forecast = {};
  overall.forecastRows = 0;
  overall.estimate.amount = 0n;
  overall.unconverted = [];
  return { months, buckets, counts: overall, book };
}

// ---------------------------------------------------------------------------------------------------------------
// Знімки закритих місяців
// ---------------------------------------------------------------------------------------------------------------

interface SnapshotMonth {
  month: string;
  id: string;
  version: number;
  monthPart: PnlPart;
  days: Map<string, PnlPart>;
  ratesUsed: RateUsed[];
}

/** Остаточні знімки (найновіша версія) закритих місяців у валюті; непрочитаний знімок → наживо з позначкою. */
async function loadSnapshotMonths(ctx: AnalyticsCtx, months: readonly string[], currency: string): Promise<{ ok: Map<string, SnapshotMonth>; unreadable: Set<string> }> {
  const ok = new Map<string, SnapshotMonth>();
  const unreadable = new Set<string>();
  if (months.length === 0) return { ok, unreadable };
  const rows = rowsOf(
    await ctx.db.execute(sql`
      select distinct on (period_from) id::text as id, period_from::text as month, version, schema_version, data, rates_used
      from finance_report_snapshots
      where store_id = ${DEFAULT_STORE_ID} and kind = 'month' and is_final and reporting_currency = ${currency}
        and period_from in (${sql.join(months.map((m) => sql`${m}::date`), sql`, `)})
      order by period_from, version desc`),
  );
  for (const r of rows) {
    const month = dateStr(r.month);
    const data = (typeof r.data === "string" ? JSON.parse(r.data) : r.data) as ReportData;
    const parsed = Number(r.schema_version) === REPORT_DATA_SCHEMA_VERSION ? parseSnapshotData(data) : null;
    if (!parsed) {
      unreadable.add(month);
      continue;
    }
    const ratesRaw = (typeof r.rates_used === "string" ? JSON.parse(r.rates_used) : r.rates_used) as RateUsed[] | null;
    ok.set(month, { month, id: String(r.id), version: Number(r.version), monthPart: parsed.month, days: parsed.days, ratesUsed: Array.isArray(ratesRaw) ? ratesRaw : [] });
  }
  return { ok, unreadable };
}

/** Частини знімка: підсумок періоду й денні рядки (null — пошкоджено). */
export function parseSnapshotData(data: ReportData | null | undefined): { month: PnlPart; days: Map<string, PnlPart> } | null {
  if (!data || !Array.isArray(data.pnl) || !Array.isArray(data.daily)) return null;
  const month = partFromRows(data.pnl);
  if (!month) return null;
  const days = new Map<string, PnlPart>();
  for (const d of data.daily) {
    if (!d || typeof d.date !== "string" || !Array.isArray(d.rows)) return null;
    const p = partFromRows(d.rows);
    if (!p) return null;
    days.set(d.date, p);
  }
  return { month, days };
}

// ---------------------------------------------------------------------------------------------------------------
// Діапазон
// ---------------------------------------------------------------------------------------------------------------

export interface PnlMonthSource {
  /** YYYY-MM-01 */
  month: string;
  from: string;
  to: string;
  status: "open" | "closed";
  netProfitEligible: boolean;
  source: "snapshot" | "live";
  /** Місяць закрито, але знімка в цій валюті немає (або пошкоджено) — «Живий перерахунок, не знімок». */
  liveNotSnapshot: boolean;
  snapshotVersion: number | null;
}

export interface PnlBucket {
  key: string;
  from: string;
  to: string;
  part: PnlPart;
}

export interface PnlRange {
  from: string;
  to: string;
  currency: string;
  reportingCurrency: string;
  displayCurrencies: string[];
  granularity: Granularity;
  total: PnlPart;
  months: PnlMonthSource[];
  buckets: PnlBucket[];
  profitLabel: ProfitLabel;
  monthStatuses: MonthStatus[];
  includesTestOrders: boolean;
  ratesUsed: RateUsed[];
  staleRates: number;
}

export interface PnlRangeInput {
  from: string;
  to: string;
  currency?: string | null;
  granularity?: Granularity;
}

const liveFxOf = (settings: { fx: { rateDatePolicy: string }; includeTestOrders: boolean }): LiveFx => ({ policy: settings.fx.rateDatePolicy, includeTestOrders: settings.includeTestOrders });

/** Валюти показу фінансів (валюта звітності першою). */
export function displayCurrenciesOf(settings: { reportingCurrency: string; displayCurrencies: readonly string[] }): string[] {
  return [...new Set([settings.reportingCurrency, ...settings.displayCurrencies])].filter(isSupportedCurrency);
}

/** P&L діапазону: закриті місяці — зі знімків, відкриті — наживо; відрізки для графіка (I15: Σ місяців). */
export async function loadPnlRange(ctx: AnalyticsCtx, input: PnlRangeInput): Promise<PnlRange> {
  requireFinance(ctx, "view");
  if (input.from > input.to) throw new RangeError("range");
  const settings = await loadFinanceSettings(ctx.db);
  const display = displayCurrenciesOf(settings);
  const currency = input.currency && display.includes(input.currency) ? input.currency : settings.reportingCurrency;
  const granularity = input.granularity ?? "month";
  const range = { from: input.from, to: input.to };
  const monthList = monthsInRange(range);
  const statuses = await loadMonthStatuses(ctx.db, range);
  const statusOf = new Map(statuses.map((s) => [s.month, s]));
  const closed = monthList.filter((m) => statusOf.get(m)?.status === "closed");
  const snaps = await loadSnapshotMonths(ctx, closed, currency);
  const live = await livePnl(ctx, { from: range.from, to: range.to, currency, granularity, exclude: [...snaps.ok.keys()] }, liveFxOf(settings));
  const parts: PnlPart[] = [];
  const snapParts: PnlPart[] = [];
  const months: PnlMonthSource[] = [];
  for (const m of monthList) {
    const from = range.from > m ? range.from : m;
    const end = monthEnd(m);
    const to = range.to < end ? range.to : end;
    const st = statusOf.get(m);
    const snap = snaps.ok.get(m);
    if (snap) {
      if (from === m && to === end) snapParts.push(snap.monthPart);
      else for (const [d, p] of snap.days) if (d >= from && d <= to) snapParts.push(p);
    } else {
      const p = live.months.get(m);
      if (p) parts.push(p);
    }
    months.push({
      month: m,
      from,
      to,
      status: st?.status === "closed" ? "closed" : "open",
      netProfitEligible: Boolean(st?.netProfitEligible),
      source: snap ? "snapshot" : "live",
      liveNotSnapshot: st?.status === "closed" && !snap,
      snapshotVersion: snap?.version ?? null,
    });
  }
  const buckets: PnlBucket[] = bucketsFor(range, granularity).map((b) => {
    const ps: PnlPart[] = [];
    const lp = live.buckets.get(b.key);
    if (lp) ps.push(lp);
    for (const snap of snaps.ok.values()) for (const [d, p] of snap.days) if (d >= b.from && d <= b.to) ps.push(p);
    return { key: b.key, from: b.from, to: b.to, part: addParts(ps) };
  });
  const rates = new Map<string, RateUsed>();
  for (const r of live.book ? bookRatesUsed(live.book) : []) rates.set(r.id, r);
  for (const s of snaps.ok.values()) for (const r of s.ratesUsed) if (r && typeof r.id === "string") rates.set(r.id, r);
  return {
    from: range.from,
    to: range.to,
    currency,
    reportingCurrency: settings.reportingCurrency,
    displayCurrencies: display,
    granularity,
    // Суми — місяці (знімки + наживо); лічильники замовлень живої частини — distinct за весь живий діапазон (замовлення
    // з записами у двох місяцях рахується раз), знімків — як збережено (сума місяців / днів, як rangeReport моделі).
    total: withCounts(addParts([...snapParts, ...parts]), addParts([...snapParts, live.counts])),
    months,
    buckets,
    profitLabel: profitLabelFor(range, statuses),
    monthStatuses: statuses,
    includesTestOrders: settings.includeTestOrders,
    ratesUsed: [...rates.values()].sort((a, b) => a.currency.localeCompare(b.currency) || a.effectiveDate.localeCompare(b.effectiveDate) || a.id.localeCompare(b.id)),
    staleRates: live.book?.fallbackPairs ?? 0,
  };
}

/** Сума рядків P&L діапазону лише живим перерахунком (без знімків) — для порівняння зі знімком і тестів I15. */
export async function loadLivePnlTotal(ctx: AnalyticsCtx, input: { from: string; to: string; currency: string }): Promise<PnlPart> {
  requireFinance(ctx, "view");
  const settings = await loadFinanceSettings(ctx.db);
  const live = await livePnl(ctx, { from: input.from, to: input.to, currency: input.currency, granularity: "month", exclude: [] }, liveFxOf(settings));
  return withCounts(addParts([...live.months.values()]), live.counts);
}

export { bucketOfDate };

export interface PnlLineEntry {
  id: string;
  recognizedOn: string;
  fxOn: string;
  category: string;
  amount: string;
  currency: string;
  /** Сума у валюті показу (null — без курсу). */
  converted: string | null;
  orderId: string | null;
  orderNumber: string | null;
  isLate: boolean;
  reversal: boolean;
}

export const PNL_LINE_ENTRIES_LIMIT = 200;

/**
 * Розгортання рядка P&L до записів журналу (§18.2): записи категорій рядка за `recognized_on` діапазону (найбільші за
 * модулем — першими, ≤ 200), у початковій валюті й у валюті показу. Записи — журнал наживо (і для закритих місяців:
 * знімок містить лише агрегати).
 */
export async function loadPnlLineEntries(ctx: AnalyticsCtx, input: { from: string; to: string; currency: string; line: string }): Promise<{ entries: PnlLineEntry[]; total: number; categories: string[] }> {
  requireFinance(ctx, "view");
  const categories = (Object.keys(FINANCE_CATEGORY_DEFS) as FinanceCategory[]).filter((c) => {
    const line = FINANCE_CATEGORY_DEFS[c].line as string;
    if (line === input.line) return true;
    if (input.line === "batch_cost_adjustments") return c === "cogs_adjustment";
    if (input.line === "return_handling") return c === "return_handling";
    if (input.line === "discounts_product" || input.line === "discounts_shipping") return c === "discount_memo";
    return false;
  });
  if (categories.length === 0) return { entries: [], total: 0, categories: [] };
  const extra =
    input.line === "batch_cost_adjustments"
      ? sql`and fe.order_id is null`
      : input.line === "discounts_product"
        ? sql`and fe.details ->> 'lineType' = 'PRODUCT'`
        : input.line === "discounts_shipping"
          ? sql`and fe.details ->> 'lineType' = 'SHIPPING'`
          : sql``;
  const where = sql`fe.store_id = ${DEFAULT_STORE_ID} and fe.recognized_on >= ${input.from}::date and fe.recognized_on <= ${input.to}::date and fe.category in (${list(categories)}) ${extra}`;
  const [count] = rowsOf(await ctx.db.execute(sql`select count(*)::int as n from finance_entries fe where ${where}`));
  const rows = rowsOf(
    await ctx.db.execute(sql`
      select fe.id::text as id, fe.recognized_on::text as d, fe.fx_on::text as fx, fe.category, fe.amount::text as amount, trim(fe.currency) as currency,
        fe.order_id::text as order_id, o.order_number, fe.is_late, (fe.reverses_entry_id is not null) as reversal
      from finance_entries fe left join orders o on o.id = fe.order_id
      where ${where}
      order by abs(fe.amount) desc, fe.recognized_on, fe.seq
      limit ${PNL_LINE_ENTRIES_LIMIT}`),
  );
  const settings = await loadFinanceSettings(ctx.db);
  const currency = displayCurrenciesOf(settings).includes(input.currency) ? input.currency : settings.reportingCurrency;
  const book = rows.length ? await buildRateBook(ctx, currency, rows.map((r) => ({ currency: String(r.currency), date: dateStr(r.fx) }))) : null;
  return {
    total: int(count?.n),
    categories,
    entries: rows.map((r) => {
      const converted = book ? convertWithBook(book, toMinor(String(r.amount)), String(r.currency), dateStr(r.fx)) : null;
      return {
        id: String(r.id),
        recognizedOn: dateStr(r.d),
        fxOn: dateStr(r.fx),
        category: String(r.category),
        amount: String(r.amount),
        currency: String(r.currency),
        converted: converted === null ? null : fromMinorStr(converted),
        orderId: r.order_id ? String(r.order_id) : null,
        orderNumber: r.order_number ? String(r.order_number) : null,
        isLate: r.is_late === true,
        reversal: r.reversal === true,
      };
    }),
  };
}

const fromMinorStr = (v: bigint) => {
  const neg = v < 0n;
  const a = neg ? -v : v;
  return `${neg ? "-" : ""}${a / 100n}.${(a % 100n).toString().padStart(2, "0")}`;
};
