/**
 * Етап 6, WP8: «Динаміка продажів» за ДАТОЮ ЗАМОВЛЕННЯ (docs/stage6-design.md §12.2) і «Оплачено, ще не відвантажено»
 * (§3.6) — СЕРВІСИ ВЛАСНИКА (requireFinance("view") першим рядком).
 *
 * Динаміка: замовлення, оформлені в періоді (`placed_at`, Київ), — кількість, одиниці (рядки PRODUCT), чисті продажі з
 * угод Shopify (без податку й подарункових карток; угоди замовлення / редагування і повернення ДО визнання — нетто), у
 * валюті звітності за курсом дати оплати (D-25, як дата курсу виручки); частина ще не визнаних замовлень — окремо з
 * підписом; середній чек — за правилом повноти (Σ / замовлення з угодами). Тестові замовлення — лише з
 * `finance.includeTestOrders`. Це НЕ P&L (облік періоду — за датою визнання).
 * «Оплачено, ще не відвантажено»: оплачені, не скасовані, не визнані замовлення — кількість + Σ чистих продажів (стан
 * «Прогноз», довідково, ніколи не в P&L).
 * «Оплачено» і дата оплати — за ОДНИМ правилом транзакцій, що рахуються (order-finance/counted-transactions.ts, огляд
 * S5 R2-01): тестова транзакція — лише в тестовому замовленні з includeTestOrders (тестовий магазин, Bogus Gateway).
 */
import { sql } from "drizzle-orm";
import { bucketKey, bucketsFor, type Granularity } from "~/lib/periods";
import { requireFinance } from "~/modules/finance/core/access.server";
import { loadFinanceSettings } from "~/modules/finance/core/settings.server";
import { sqlCountedTransaction } from "~/modules/order-finance/counted-transactions";
import { averageMinor, bestWorst, quantumOf } from "./metrics";
import { displayCurrenciesOf, rowsOf, sqlPaymentDate } from "./pnl.server";
import { buildRateBook, sqlConvertedCents, sqlRatesTable, type AnalyticsCtx } from "./rate-book.server";

const num = (v: unknown): bigint => {
  if (v === null || v === undefined) return 0n;
  const [i, f = ""] = String(v).split(".");
  if (f && /[1-9]/.test(f)) throw new RangeError(`non-integer cents ${String(v)}`);
  return BigInt(i!);
};
const int = (v: unknown) => Number(v ?? 0);

export interface SalesBucket {
  key: string;
  from: string;
  to: string;
  orders: number;
  units: number;
  netSales: bigint;
  /** Частина netSales замовлень, ще не визнаних (не відвантажених). */
  unrecognizedNetSales: bigint;
  /** Замовлення з угодами (знаменник середнього). */
  ordersWithSales: number;
  averageCheck: bigint | null;
}

export interface SalesDynamics {
  currency: string;
  granularity: Granularity;
  buckets: SalesBucket[];
  totals: { orders: number; units: number; netSales: bigint; unrecognizedNetSales: bigint; ordersWithSales: number; averageCheck: bigint | null };
  best: string | null;
  worst: string | null;
  /** Продажі без курсу (не в сумах). */
  unconverted: number;
  includesTestOrders: boolean;
}

export async function loadSalesDynamics(ctx: AnalyticsCtx, input: { from: string; to: string; granularity: Granularity; currency: string }): Promise<SalesDynamics> {
  requireFinance(ctx, "view");
  const settings = await loadFinanceSettings(ctx.db);
  const currency = displayCurrenciesOf(settings).includes(input.currency) ? input.currency : settings.reportingCurrency;
  const q = quantumOf(currency);
  const includeTest = settings.includeTestOrders;
  const placed = sql`(o.placed_at at time zone 'Europe/Kyiv')::date`;
  const sel = sql`sel as (
    select o.id as order_id, ${placed} as placed, f.recognized_at, ${sqlPaymentDate(sql`o.id`, sql`o.placed_at`, { orderTest: sql`o.shopify_test`, includeTestOrders: includeTest })} as pay
    from orders o left join order_finance f on f.order_id = o.id
    where ${placed} >= ${input.from}::date and ${placed} <= ${input.to}::date ${includeTest ? sql`` : sql`and not o.shopify_test`}
  ),
  s as (
    select os.order_id, os.line_type, os.quantity, os.total_amount - os.total_tax as net, trim(os.currency) as currency, sel.pay
    from order_sales os join sel on sel.order_id = os.order_id
    where os.store_id = 'default' and os.line_type <> 'GIFT_CARD'
      and (os.agreement_kind in ('order', 'order_edit') or sel.recognized_at is null or os.happened_at <= sel.recognized_at)
  )`;
  const pairs = rowsOf(await ctx.db.execute(sql`with ${sel} select distinct currency as c, pay::text as d from s`));
  const book = pairs.length ? await buildRateBook(ctx, currency, pairs.map((r) => ({ currency: String(r.c), date: String(r.d).slice(0, 10) }))) : null;
  const g = input.granularity;
  const bucketExpr = g === "day" ? sql`sel.placed` : sql.raw(`date_trunc('${g}', sel.placed::timestamp)::date`);
  const v = book ? sqlConvertedCents(book, sql`s.net`, sql`s.currency`, "rt") : sql`(round(s.net * 100))`;
  const join = book ? sql`left join ${sqlRatesTable(book, "rt")} on rt.c = s.currency and rt.d = s.pay` : sql``;
  const rows = rowsOf(
    await ctx.db.execute(sql`with ${sel},
      sv as (select s.order_id, s.line_type, s.quantity, ${book ? v : sql`case when s.currency = ${currency} then round(s.net * 100) end`} as v from s ${join}),
      per as (
        select sel.order_id, ${bucketExpr} as b, (sel.recognized_at is null) as unrec,
          sum(sv.v) as net, count(sv.v)::int as converted, (count(*) filter (where sv.order_id is not null and sv.v is null))::int as unconv,
          coalesce(sum(sv.quantity) filter (where sv.line_type = 'PRODUCT' and sv.v is not null), 0)::int as units
        from sel left join sv on sv.order_id = sel.order_id
        group by sel.order_id, b, unrec
      )
      select b::text as b, count(*)::int as orders, coalesce(sum(units), 0)::int as units,
        coalesce(sum(net), 0)::text as net, coalesce(sum(net) filter (where unrec), 0)::text as unrec,
        (count(*) filter (where converted > 0))::int as with_sales, coalesce(sum(unconv), 0)::int as unconv
      from per group by b order by b`),
  );
  const byKey = new Map(rows.map((r) => [bucketKey(String(r.b).slice(0, 10), g), r]));
  let unconverted = 0;
  const buckets: SalesBucket[] = bucketsFor({ from: input.from, to: input.to }, g).map((b) => {
    const r = byKey.get(b.key);
    const net = num(r?.net);
    const withSales = int(r?.with_sales);
    unconverted += int(r?.unconv);
    return {
      key: b.key,
      from: b.from,
      to: b.to,
      orders: int(r?.orders),
      units: int(r?.units),
      netSales: net,
      unrecognizedNetSales: num(r?.unrec),
      ordersWithSales: withSales,
      averageCheck: averageMinor(net, withSales, q),
    };
  });
  const sum = (f: (b: SalesBucket) => bigint) => buckets.reduce((a, b) => a + f(b), 0n);
  const cnt = (f: (b: SalesBucket) => number) => buckets.reduce((a, b) => a + f(b), 0);
  const withSales = cnt((b) => b.ordersWithSales);
  const { best, worst } = bestWorst(buckets.filter((b) => b.orders > 0).map((b) => ({ key: b.key, value: b.netSales })));
  return {
    currency,
    granularity: g,
    buckets,
    totals: {
      orders: cnt((b) => b.orders),
      units: cnt((b) => b.units),
      netSales: sum((b) => b.netSales),
      unrecognizedNetSales: sum((b) => b.unrecognizedNetSales),
      ordersWithSales: withSales,
      averageCheck: averageMinor(sum((b) => b.netSales), withSales, q),
    },
    best,
    worst,
    unconverted,
    includesTestOrders: includeTest,
  };
}

export interface PaidNotShipped {
  orders: number;
  /** Σ чистих продажів (≈ Прогноз); null — немає жодної сконвертованої суми, хоча замовлення є. */
  amount: bigint | null;
  ordersWithoutSales: number;
  unconverted: number;
}

/** «Оплачено, ще не відвантажено» (§3.6) — поточний стан (не за періодом). */
export async function loadPaidNotShipped(ctx: AnalyticsCtx, input: { currency: string }): Promise<PaidNotShipped> {
  requireFinance(ctx, "view");
  const settings = await loadFinanceSettings(ctx.db);
  const currency = displayCurrenciesOf(settings).includes(input.currency) ? input.currency : settings.reportingCurrency;
  const includeTest = settings.includeTestOrders;
  const sel = sql`sel as (
    select o.id as order_id, ${sqlPaymentDate(sql`o.id`, sql`o.placed_at`, { orderTest: sql`o.shopify_test`, includeTestOrders: includeTest })} as pay
    from order_finance f join orders o on o.id = f.order_id
    where f.store_id = 'default' and f.state = 'open' and o.status <> 'cancelled' and o.cancelled_at is null ${includeTest ? sql`` : sql`and not o.shopify_test`}
      and exists (select 1 from order_transactions t where t.order_id = o.id and ${sqlCountedTransaction("t", sql`o.shopify_test`, includeTest)} and t.kind in ('SALE', 'CAPTURE'))
  ),
  s as (
    select os.order_id, os.total_amount - os.total_tax as net, trim(os.currency) as currency, sel.pay
    from order_sales os join sel on sel.order_id = os.order_id where os.line_type <> 'GIFT_CARD'
  )`;
  const pairs = rowsOf(await ctx.db.execute(sql`with ${sel} select distinct currency as c, pay::text as d from s`));
  const book = pairs.length ? await buildRateBook(ctx, currency, pairs.map((r) => ({ currency: String(r.c), date: String(r.d).slice(0, 10) }))) : null;
  const v = book ? sqlConvertedCents(book, sql`s.net`, sql`s.currency`, "rt") : sql`null::numeric`;
  const join = book ? sql`left join ${sqlRatesTable(book, "rt")} on rt.c = s.currency and rt.d = s.pay` : sql``;
  const [r] = rowsOf(
    await ctx.db.execute(sql`with ${sel},
      sv as (select s.order_id, ${v} as v from s ${join})
      select (select count(*) from sel)::int as orders,
        (select count(*) from sel where not exists (select 1 from s where s.order_id = sel.order_id))::int as without_sales,
        sum(v)::text as amount, (count(*) filter (where v is null))::int as unconv, count(v)::int as converted
      from sv`),
  );
  const orders = int(r?.orders);
  const converted = int(r?.converted);
  return {
    orders,
    amount: converted > 0 ? num(r?.amount) : orders > 0 ? null : 0n,
    ordersWithoutSales: int(r?.without_sales),
    unconverted: int(r?.unconv),
  };
}
