/**
 * Етап 6, WP8: показники «ЗАМОВЛЕННЯ ПЕРІОДУ» (docs/stage6-design.md §12.1): замовлення, визнані в періоді, з УСІМА їхніми
 * записами (навіть пізнішими) — середній чек, середній прибуток замовлення, країни, найприбутковіші товари (валовий
 * прибуток точно; з розподіленими витратами замовлення — allocateMinor), моделі / кольори / колекції, партнери за
 * кодами. Завжди наживо (і для закритих місяців — з підписом). СЕРВІСИ ВЛАСНИКА (requireFinance("view") першим рядком).
 *
 * Агрегація — SQL GROUP BY (finance_entries за індексом order_id ← order_finance за recognized_on), кожен запис
 * конвертується окремо (курси rateFor — rate-book.server.ts); без курсу — замовлення / товар позначається «без курсу» й
 * не входить у середні та рейтинг (показується окремо), ніколи не 0.
 */
import { sql, type SQL } from "drizzle-orm";
import { FINANCE_CATEGORY_DEFS, PROFIT_CATEGORIES, type FinanceCategory } from "~/domain/finance";
import { marginPercent } from "~/lib/decimal";
import { requireFinance } from "~/modules/finance/core/access.server";
import { loadFinanceSettings } from "~/modules/finance/core/settings.server";
import { DEFAULT_STORE_ID } from "~/modules/finance/core/store.server";
import { averageCheck, averageOrderProfit, countryRanking, groupMargins, productRanking, quantumOf, type AverageCheck, type CountryRow, type PeriodOrderGroup, type ProductRankRow, type RankOrder } from "./metrics";
import { displayCurrenciesOf, rowsOf, sqlPaymentDate } from "./pnl.server";
import { bookRatesUsed, buildRateBook, sqlConvertedCents, sqlRatesTable, type AnalyticsCtx, type RateBook } from "./rate-book.server";
import type { RateUsed } from "~/modules/finance/core/snapshots.server";

const list = (values: readonly string[]) => sql.join(values.map((v) => sql`${v}`), sql`, `);
const SETTLED = ["actual", "zero_confirmed", "not_applicable"];
const cats = (pred: (c: FinanceCategory) => boolean) => (Object.keys(FINANCE_CATEGORY_DEFS) as FinanceCategory[]).filter(pred);
const NR_CATS = cats((c) => FINANCE_CATEGORY_DEFS[c].kind === "revenue" || FINANCE_CATEGORY_DEFS[c].kind === "contra_revenue");
const REVENUE_CATS = cats((c) => FINANCE_CATEGORY_DEFS[c].kind === "revenue");
const ORDER_COST_CATS = cats((c) => FINANCE_CATEGORY_DEFS[c].kind === "order_cost");
const SHIP_CATS = ["shipping_cost", "return_shipping_cost"];
const PRODUCT_NR_CATS = ["sales_product", "refund_product"];
const PRODUCT_COGS_CATS = ["cogs", "cogs_return"];

const num = (v: unknown): bigint => {
  if (v === null || v === undefined) return 0n;
  const [i, f = ""] = String(v).split(".");
  if (f && /[1-9]/.test(f)) throw new RangeError(`non-integer cents ${String(v)}`);
  return BigInt(i!);
};
const int = (v: unknown) => Number(v ?? 0);

interface Scope {
  from: string;
  to: string;
  currency: string;
}

/** Визнані замовлення періоду (CTE `sel`) з країною призначення (знімок відправлення → адреса замовлення). */
function selCte(scope: Scope): SQL {
  return sql`sel as (
    select f.order_id, f.profit_state, f.components, f.recognized_on, o.placed_at, o.shopify_test,
      upper(coalesce(
        (select s.request_snapshot ->> 'destinationCountry' from shipments s
          where s.order_id = f.order_id and s.request_snapshot ->> 'destinationCountry' is not null order by s.created_at desc limit 1),
        o.ship_country_code)) as country
    from order_finance f join orders o on o.id = f.order_id
    where f.store_id = ${DEFAULT_STORE_ID} and f.state = 'recognized' and f.profit_state in ('final', 'preliminary', 'incomplete')
      and f.recognized_on >= ${scope.from}::date and f.recognized_on <= ${scope.to}::date
  )`;
}

/**
 * Політика дати курсу й правило тестових транзакцій (налаштування фінансів, уже прочитані сервісом — без нового запиту).
 * S5c (K1, огляд R2-01 — повнота): дата оплати рахується за спільним правилом (order-finance/counted-transactions.ts),
 * як у P&L / WP4 / списку фінансів замовлень: тестова транзакція — лише в тестовому замовленні з includeTestOrders.
 */
interface ForecastFx {
  policy: string;
  includeTestOrders: boolean;
}

const forecastFxOf = (settings: { fx: { rateDatePolicy: string }; includeTestOrders: boolean }): ForecastFx => ({
  policy: settings.fx.rateDatePolicy,
  includeTestOrders: settings.includeTestOrders,
});

/** Дата курсу прогнозу (виручка й комісії — дата курсу виручки за D-25; інше — дата визнання). */
function forecastFx(fx: ForecastFx): SQL {
  const revenueFx =
    fx.policy === "recognition_date"
      ? sql`sel.recognized_on`
      : sqlPaymentDate(sql`sel.order_id`, sql`sel.placed_at`, { orderTest: sql`sel.shopify_test`, includeTestOrders: fx.includeTestOrders });
  return sql`(case when fc.component in ('fees', 'revenue') then ${revenueFx} else sel.recognized_on end)`;
}

/** Прогноз, що рахується (components.ts isForecastCounted), або «Оцінка» виручки. */
const COUNTED_FORECAST = sql`(fc.component <> 'revenue'
  and coalesce((sel.components -> fc.component ->> 'hasForecast')::boolean, false)
  and coalesce(sel.components -> fc.component ->> 'state', 'missing') not in (${list(SETTLED)}))`;
const ESTIMATE_FORECAST = sql`(fc.component = 'revenue' and fc.basis = 'order_snapshot')`;

async function rateBookFor(ctx: AnalyticsCtx, scope: Scope, fx: ForecastFx): Promise<RateBook | null> {
  const rows = rowsOf(
    await ctx.db.execute(sql`with ${selCte(scope)}
      select distinct trim(fe.currency) as c, fe.fx_on::text as d from finance_entries fe join sel on sel.order_id = fe.order_id
      union
      select distinct trim(fc.currency) as c, ${forecastFx(fx)}::text as d from order_finance_forecasts fc join sel on sel.order_id = fc.order_id
        where ${COUNTED_FORECAST} or ${ESTIMATE_FORECAST}`),
  );
  if (rows.length === 0) return null;
  return buildRateBook(
    ctx,
    scope.currency,
    rows.map((r) => ({ currency: String(r.c), date: String(r.d).slice(0, 10) })),
  );
}

export type OrderGroup = PeriodOrderGroup;

export interface PeriodOrdersSummary {
  currency: string;
  orders: number;
  groups: OrderGroup[];
  averageCheck: AverageCheck;
  averageOrderProfit: ReturnType<typeof averageOrderProfit>;
  countries: CountryRow[];
  ratesUsed: RateUsed[];
}

/**
 * Групи замовлень періоду (країна × стан × виручка/доставка фактичні × без курсу) — SQL GROUP BY; середні й країни —
 * чисті функції metrics.ts над групами (група = кілька однакових за ознаками замовлень, суми адитивні).
 */
export async function loadPeriodOrders(ctx: AnalyticsCtx, input: Scope): Promise<PeriodOrdersSummary> {
  requireFinance(ctx, "view");
  const settings = await loadFinanceSettings(ctx.db);
  const currency = displayCurrenciesOf(settings).includes(input.currency) ? input.currency : settings.reportingCurrency;
  const scope = { ...input, currency };
  const fx = forecastFxOf(settings);
  const book = await rateBookFor(ctx, scope, fx);
  const q = quantumOf(currency);
  if (!book) {
    return { currency, orders: 0, groups: [], averageCheck: averageCheck([], q), averageOrderProfit: averageOrderProfit([], q), countries: [], ratesUsed: [] };
  }
  const v = sqlConvertedCents(book, sql`fe.amount`, sql`fe.currency`, "rt");
  const fv = sqlConvertedCents(book, sql`fc.amount`, sql`fc.currency`, "rf");
  const rows = rowsOf(
    await ctx.db.execute(sql`with ${selCte(scope)},
      e as (
        select fe.order_id, fe.category, ${v} as v
        from finance_entries fe join sel on sel.order_id = fe.order_id
        left join ${sqlRatesTable(book, "rt")} on rt.c = trim(fe.currency) and rt.d = fe.fx_on
        where fe.store_id = ${DEFAULT_STORE_ID}
      ),
      agg as (
        select order_id,
          sum(v) filter (where category in (${list(PROFIT_CATEGORIES)})) as profit,
          sum(v) filter (where category in (${list(NR_CATS)})) as nr,
          sum(v) filter (where category in (${list(REVENUE_CATS)})) as turnover,
          sum(v) filter (where category in (${list(SHIP_CATS)})) as ship,
          count(*) filter (where v is null and category in (${list(PROFIT_CATEGORIES)})) as unconv
        from e group by order_id
      ),
      f as (
        select fc.order_id,
          sum(${fv}) filter (where ${COUNTED_FORECAST}) as fc,
          sum(${fv}) filter (where ${ESTIMATE_FORECAST}) as est,
          count(*) filter (where ${fv} is null) as fu
        from order_finance_forecasts fc join sel on sel.order_id = fc.order_id
        left join ${sqlRatesTable(book, "rf")} on rf.c = trim(fc.currency) and rf.d = ${forecastFx(fx)}
        where ${COUNTED_FORECAST} or ${ESTIMATE_FORECAST}
        group by fc.order_id
      )
      select sel.country, sel.profit_state as state,
        coalesce(sel.components -> 'revenue' ->> 'state', '') = 'actual' as rev,
        coalesce(sel.components -> 'shipping_cost' ->> 'state', '') = 'actual' as ship_actual,
        (coalesce(agg.unconv, 0) + coalesce(f.fu, 0)) > 0 as unconverted,
        count(*)::int as orders,
        coalesce(sum(agg.profit), 0)::text as profit, coalesce(sum(agg.nr), 0)::text as nr, coalesce(sum(agg.turnover), 0)::text as turnover,
        coalesce(sum(f.fc), 0)::text as fc, coalesce(sum(f.est), 0)::text as est,
        (count(*) filter (where coalesce(f.est, 0) <> 0))::int as est_orders,
        coalesce(-sum(agg.ship), 0)::text as ship
      from sel left join agg on agg.order_id = sel.order_id left join f on f.order_id = sel.order_id
      group by 1, 2, 3, 4, 5
      order by 1, 2, 3, 4, 5`),
  );
  const groups: OrderGroup[] = rows.map((r) => ({
    country: r.country ? String(r.country) : null,
    state: String(r.state) as OrderGroup["state"],
    revenueActual: r.rev === true,
    shippingActual: r.ship_actual === true,
    unconverted: r.unconverted === true,
    orders: int(r.orders),
    profit: num(r.profit),
    netRevenue: num(r.nr),
    turnover: num(r.turnover),
    forecast: num(r.fc),
    estimate: num(r.est),
    estimateOrders: int(r.est_orders),
    shippingCost: num(r.ship),
  }));
  return {
    currency,
    orders: groups.reduce((a, g) => a + g.orders, 0),
    groups,
    averageCheck: averageCheck(groups, q),
    averageOrderProfit: averageOrderProfit(groups, q),
    countries: countryRanking(groups, q),
    ratesUsed: bookRatesUsed(book),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Товари, моделі, кольори, колекції
// ---------------------------------------------------------------------------------------------------------------

export interface ProductLabel {
  variantId: string;
  productId: string | null;
  sku: string | null;
  variantTitle: string | null;
  productTitle: string | null;
  model: string | null;
  color: string | null;
  collections: Array<{ id: string; title: string }>;
}

export interface ProductRankingResult {
  currency: string;
  by: "variant" | "product";
  rows: ProductRankRow[];
  others: ProductRankRow | null;
  hidden: ProductRankRow[];
  /** Витрати замовлень без товарів із додатною виручкою (не розподілено). */
  unallocatedCosts: bigint;
  /** Замовлення з записами без курсу — поза розподілом і рейтингом. */
  unconvertedOrders: number;
  labels: Record<string, ProductLabel>;
  models: Array<{ key: string; netRevenue: bigint; gross: bigint; margin: string | null; lines: number }>;
  colors: Array<{ key: string; netRevenue: bigint; gross: bigint; margin: string | null; lines: number }>;
  collections: Array<{ key: string; netRevenue: bigint; gross: bigint; margin: string | null; lines: number }>;
  ratesUsed: RateUsed[];
}

/**
 * Позиція з відомою собівартістю (§12.2): собівартість замовлення остаточна, позиція без доставки, або її продажі оцінено.
 * Пошук записів / оцінок позиції — через order_id (індекси finance_entries_order_idx, inventory_valuations_order_idx):
 * індексу за order_line_item_id немає, і без order_id кожна позиція читала б увесь журнал (вимір на 20 000 замовлень).
 */
const LINE_OK = sql`coalesce((
  coalesce(sel.components -> 'cogs' ->> 'state', 'not_applicable') in (${list(SETTLED)})
  or coalesce(li.requires_shipping, true) = false
  or (exists (select 1 from finance_entries c where c.order_id = li.order_id and c.order_line_item_id = li.id and c.category = 'cogs')
      and not exists (select 1 from inventory_valuations iv
        where iv.order_id = li.order_id and iv.order_line_item_id = li.id and iv.kind = 'outflow' and iv.details ->> 'movementType' = 'consume_sale'
          and iv.unknown_qty + iv.deficit_qty > coalesce((select sum(c2.qty) from inventory_valuation_completions c2 where c2.valuation_id = iv.id), 0)))), false)`;

/**
 * Рейтинг товарів періоду: на варіант (типово) або товар; топ-N + «Інші»; неповні — окремо (`showIncomplete` — у
 * рейтингу). Розподіл витрат замовлення — за часткою чистої виручки, найбільші остачі (metrics.productRanking).
 */
export async function loadProductRanking(
  ctx: AnalyticsCtx,
  input: Scope & { by?: "variant" | "product"; top?: number; showIncomplete?: boolean; withAllocation?: boolean },
): Promise<ProductRankingResult> {
  requireFinance(ctx, "view");
  const settings = await loadFinanceSettings(ctx.db);
  const currency = displayCurrenciesOf(settings).includes(input.currency) ? input.currency : settings.reportingCurrency;
  const scope = { from: input.from, to: input.to, currency };
  const by = input.by ?? "variant";
  const empty: ProductRankingResult = { currency, by, rows: [], others: null, hidden: [], unallocatedCosts: 0n, unconvertedOrders: 0, labels: {}, models: [], colors: [], collections: [], ratesUsed: [] };
  const book = await rateBookFor(ctx, scope, forecastFxOf(settings));
  if (!book) return empty;
  const v = sqlConvertedCents(book, sql`fe.amount`, sql`fe.currency`, "rt");
  const base = sql`with ${selCte(scope)},
    li as (
      select li.id, li.order_id, li.variant_id, ${LINE_OK} as ok
      from order_line_items li join sel on sel.order_id = li.order_id
      where li.variant_id is not null
    ),
    e as (
      select fe.order_id, fe.category, fe.variant_id, fe.order_line_item_id, ${v} as v
      from finance_entries fe join sel on sel.order_id = fe.order_id
      left join ${sqlRatesTable(book, "rt")} on rt.c = trim(fe.currency) and rt.d = fe.fx_on
      where fe.store_id = ${DEFAULT_STORE_ID}
    ),
    bad as (select distinct order_id from e where v is null and category in (${list(PROFIT_CATEGORIES)}))`;
  // Позиції товарів за (замовлення, варіант): виручка, собівартість, ознака «усі позиції з відомою собівартістю».
  // Без розподілу (панель: лише валовий прибуток) — одразу за варіантом: замовлення одним рядком на варіант не потрібні.
  const withAllocation = input.withAllocation !== false;
  const allLines = rowsOf(
    await ctx.db.execute(sql`${base}
      select ${withAllocation ? sql`e.order_id::text` : sql`''`} as order_id, e.variant_id::text as k,
        coalesce(sum(e.v) filter (where e.category in (${list(PRODUCT_NR_CATS)})), 0)::text as nr,
        coalesce(sum(e.v) filter (where e.category in (${list(PRODUCT_COGS_CATS)})), 0)::text as cogs,
        coalesce(li.ok, true) as ok, grouping(coalesce(li.ok, true)) as gok,
        count(distinct e.order_id)::int as orders
      from e left join li on li.id = e.order_line_item_id
      where e.variant_id is not null and e.category in (${list([...PRODUCT_NR_CATS, ...PRODUCT_COGS_CATS])})
        and e.order_id not in (select order_id from bad)
      group by ${
        withAllocation
          ? sql`e.order_id, e.variant_id, coalesce(li.ok, true)`
          : sql`grouping sets ((e.variant_id, coalesce(li.ok, true)), (e.variant_id))`
      }
      order by 1, 2, 5`),
  );
  const lines = allLines.filter((r) => int(r.gok) === 0);
  const costs = withAllocation
    ? rowsOf(
        await ctx.db.execute(sql`${base}
      select order_id::text as order_id, sum(v)::text as costs from e
      where category in (${list(ORDER_COST_CATS)}) and order_id not in (select order_id from bad)
      group by order_id`),
      )
    : [];
  const unsettled = rowsOf(
    await ctx.db.execute(sql`${base}
      select variant_id::text as k, count(*)::int as n from li where not ok group by variant_id`),
  );
  const badCount = rowsOf(await ctx.db.execute(sql`${base} select count(*)::int as n from bad`));
  const variantIds = [...new Set([...lines.map((r) => String(r.k)), ...unsettled.map((r) => String(r.k))])];
  const labels = await loadProductLabels(ctx, variantIds);
  const keyOf = (variantId: string) => (by === "product" ? (labels[variantId]?.productId ?? `variant:${variantId}`) : variantId);
  // Без розподілу: рядок (варіант) без ознаки — лише кількість замовлень варіанта (distinct); суми — з рядків з ознакою.
  const ordersByKey = new Map<string, number>();
  if (!withAllocation) for (const r of allLines) if (int(r.gok) === 1) ordersByKey.set(keyOf(String(r.k)), (ordersByKey.get(keyOf(String(r.k))) ?? 0) + int(r.orders));
  const costsBy = new Map(costs.map((r) => [String(r.order_id), num(r.costs)]));
  const orderMap = new Map<string, Array<{ key: string; nr: bigint; cogs: bigint }>>();
  const groupLines: Array<{ variantId: string; nr: bigint; cogs: bigint; ok: boolean }> = [];
  for (const r of lines) {
    const id = String(r.order_id);
    const k = keyOf(String(r.k));
    const arr = orderMap.get(id) ?? [];
    const existing = arr.find((x) => x.key === k);
    if (existing) {
      existing.nr += num(r.nr);
      existing.cogs += num(r.cogs);
    } else arr.push({ key: k, nr: num(r.nr), cogs: num(r.cogs) });
    orderMap.set(id, arr);
    groupLines.push({ variantId: String(r.k), nr: num(r.nr), cogs: num(r.cogs), ok: r.ok !== false });
  }
  const orders: RankOrder[] = [...new Set([...orderMap.keys(), ...costsBy.keys()])].sort().map((orderId) => ({
    orderId,
    products: orderMap.get(orderId) ?? [],
    orderCosts: costsBy.get(orderId) ?? 0n,
  }));
  const incomplete = new Set(unsettled.map((r) => keyOf(String(r.k))));
  const rankedRaw = productRanking(orders, incomplete, { top: input.top ?? 10, showIncomplete: input.showIncomplete, quantum: quantumOf(currency) });
  // Без розподілу рядки згруповано одразу за варіантом — кількість замовлень товару береться з SQL (ordersByKey).
  const fix = (r: ProductRankRow): ProductRankRow => (withAllocation ? r : { ...r, orders: ordersByKey.get(r.key) ?? r.orders });
  const ranked = { ...rankedRaw, rows: rankedRaw.rows.map(fix), hidden: rankedRaw.hidden.map(fix), others: rankedRaw.others ? fix(rankedRaw.others) : null };
  // Моделі, кольори, колекції — лише позиції з відомою собівартістю (§12.2; колекції не додаються).
  const okLines = groupLines.filter((l) => l.ok);
  const group = (f: (l: ProductLabel | undefined) => string[]) => groupMargins(okLines.map((l) => ({ groups: f(labels[l.variantId]), nr: l.nr, cogs: l.cogs })));
  return {
    currency,
    by,
    rows: ranked.rows,
    others: ranked.others,
    hidden: ranked.hidden,
    unallocatedCosts: ranked.unallocatedCosts,
    unconvertedOrders: int(badCount[0]?.n),
    labels: Object.fromEntries(Object.entries(labels)),
    models: group((l) => [l?.model?.trim() ? l.model.trim() : "__none__"]),
    colors: group((l) => [l?.color?.trim() ? l.color.trim() : "__none__"]),
    collections: group((l) => (l && l.collections.length ? l.collections.map((c) => c.id) : ["__none__"])),
    ratesUsed: bookRatesUsed(book),
  };
}

/** Підписи товарів (артикул, назви, модель, колір, колекції) — довідкові дані каталогу, без грошей. */
async function loadProductLabels(ctx: AnalyticsCtx, variantIds: readonly string[]): Promise<Record<string, ProductLabel>> {
  const out: Record<string, ProductLabel> = {};
  if (variantIds.length === 0) return out;
  const rows = rowsOf(
    await ctx.db.execute(sql`
      select v.id::text as variant_id, v.product_id::text as product_id, v.sku, v.title as variant_title, p.title as product_title, v.model, v.color,
        coalesce((select json_agg(json_build_object('id', c.id::text, 'title', c.title) order by c.title, c.id)
          from product_collections pc join collections c on c.id = pc.collection_id where pc.product_id = v.product_id), '[]'::json) as collections
      from product_variants v left join products p on p.id = v.product_id
      where v.id in (${sql.join(variantIds.map((id) => sql`${id}::uuid`), sql`, `)})`),
  );
  for (const r of rows) {
    const cols = (typeof r.collections === "string" ? JSON.parse(r.collections) : r.collections) as Array<{ id: string; title: string }>;
    out[String(r.variant_id)] = {
      variantId: String(r.variant_id),
      productId: r.product_id ? String(r.product_id) : null,
      sku: r.sku ? String(r.sku) : null,
      variantTitle: r.variant_title ? String(r.variant_title) : null,
      productTitle: r.product_title ? String(r.product_title) : null,
      model: r.model ? String(r.model) : null,
      color: r.color ? String(r.color) : null,
      collections: Array.isArray(cols) ? cols : [],
    };
  }
  return out;
}

export interface PartnerSummaryRow {
  partnerId: string;
  /** Код партнера (найменший активний) — без імен (F9). */
  code: string | null;
  orders: number;
  finalOrders: number;
  /** Σ прибутку остаточних замовлень (усі записи, з винагородою) — «Факт»; null — немає остаточних. */
  profitFact: bigint | null;
  netRevenueFact: bigint;
  margin: string | null;
  unconvertedOrders: number;
}

/** Партнери за кодами (§13.1 top.partners): атрибутовані замовлення, визнані в періоді; факт — лише остаточні. */
export async function loadPartnerSummary(ctx: AnalyticsCtx, input: Scope): Promise<PartnerSummaryRow[]> {
  requireFinance(ctx, "view");
  const settings = await loadFinanceSettings(ctx.db);
  const currency = displayCurrenciesOf(settings).includes(input.currency) ? input.currency : settings.reportingCurrency;
  const scope = { ...input, currency };
  const book = await rateBookFor(ctx, scope, forecastFxOf(settings));
  const v = book ? sqlConvertedCents(book, sql`fe.amount`, sql`fe.currency`, "rt") : sql`(case when trim(fe.currency) = ${currency} then round(fe.amount * 100) end)`;
  const join = book ? sql`left join ${sqlRatesTable(book, "rt")} on rt.c = trim(fe.currency) and rt.d = fe.fx_on` : sql``;
  const rows = rowsOf(
    await ctx.db.execute(sql`with ${selCte(scope)},
      pa as (select pa.order_id, pa.partner_id from partner_attributions pa join sel on sel.order_id = pa.order_id
        where pa.status = 'attributed' and pa.partner_id is not null),
      per as (
        select pa.partner_id, pa.order_id, sel.profit_state,
          sum(${v}) filter (where fe.category in (${list(PROFIT_CATEGORIES)})) as profit,
          sum(${v}) filter (where fe.category in (${list(NR_CATS)})) as nr,
          count(*) filter (where ${v} is null and fe.category in (${list(PROFIT_CATEGORIES)})) as unconv
        from pa join sel on sel.order_id = pa.order_id
        left join finance_entries fe on fe.order_id = pa.order_id and fe.store_id = ${DEFAULT_STORE_ID}
        ${join}
        group by pa.partner_id, pa.order_id, sel.profit_state
      )
      select partner_id::text as partner_id,
        (select min(pc.code) from partner_codes pc where pc.partner_id = per.partner_id and pc.active) as code,
        count(*)::int as orders,
        (count(*) filter (where profit_state = 'final' and unconv = 0))::int as final,
        coalesce(sum(profit) filter (where profit_state = 'final' and unconv = 0), 0)::text as profit,
        coalesce(sum(nr) filter (where profit_state = 'final' and unconv = 0), 0)::text as nr,
        (count(*) filter (where unconv > 0))::int as unconv
      from per group by partner_id order by count(*) desc, partner_id`),
  );
  return rows.map((r) => {
    const finalOrders = int(r.final);
    const profit = num(r.profit);
    const nr = num(r.nr);
    return {
      partnerId: String(r.partner_id),
      code: r.code ? String(r.code) : null,
      orders: int(r.orders),
      finalOrders,
      profitFact: finalOrders > 0 ? profit : null,
      netRevenueFact: nr,
      margin: finalOrders > 0 ? marginPercent(profit, nr) : null,
      unconvertedOrders: int(r.unconv),
    };
  });
}
