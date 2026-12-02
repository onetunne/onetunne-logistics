/**
 * Етап 6, WP8: продуктивність агрегатора на PostgreSQL (лише з TEST_DATABASE_URL; на PGlite пропускається):
 * 20 000 замовлень і 200 000+ записів журналу (вигадані, масова вставка generate_series), курси НБУ на кожен день.
 * Міряє панель «Фінанси» (місяць і рік), віджет «Головної», вкладки «Аналітики» й buildReportData; перевіряє, що кількість
 * SQL-запитів не залежить від кількості замовлень (немає N+1 — агрегація GROUP BY у базі). Числа — у звіті (stderr).
 * S5 (R8-29, запит P5b): список «Фінанси → Замовлення» (listOrderFinance) — 30 днів у UAH і рік у EUR (конвертація
 * кожного рядка прогнозу / запису — найважчий шлях) з бюджетом часу із запасом для спільного контейнера на 4 CPU
 * (виміряно з jit=off: ≈ 0,3 с і ≈ 9 с) і сталою кількістю запитів.
 */
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { loadFinanceDashboard, loadHomeFinanceWidget } from "~/modules/finance-analytics/dashboard.server";
import { loadFinanceForecast } from "~/modules/finance-analytics/forecast.server";
import { loadPeriodOrders, loadProductRanking } from "~/modules/finance-analytics/orders.server";
import { analyticsPeriodOf } from "~/modules/finance-analytics/params";
import { loadPnlRange } from "~/modules/finance-analytics/pnl.server";
import { buildReportData } from "~/modules/finance-analytics/report-data.server";
import { loadSalesDynamics } from "~/modules/finance-analytics/sales.server";
import { getMonthOverview, listFinanceMonths } from "~/modules/finance/periods/periods.server";
import { listOrderFinance } from "~/modules/order-finance/list.server";
import type { ServiceContext } from "~/server/types";
import { OWNER, openTestDatabase } from "../../helpers";
import { insertProduct } from "../../stage5/helpers";

const PG = Boolean(process.env.TEST_DATABASE_URL);
const ORDERS = 20_000;
const TODAY = "2026-11-20";
let hd: DatabaseHandle;
let queries = 0;

function ctx(): ServiceContext {
  // Лічильник запитів: обгортка execute / select / insert бази (кількість запитів сервісу, а не рядків).
  const db = new Proxy(hd.db, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver) as unknown;
      if (typeof v === "function" && (prop === "execute" || prop === "select" || prop === "selectDistinct")) {
        return (...args: unknown[]) => {
          queries++;
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return v;
    },
  });
  return { mode: "production", db, actor: OWNER, carriers: undefined as never, shopify: undefined as never, now: () => new Date(`${TODAY}T10:00:00Z`) };
}

async function time<T>(label: string, f: () => Promise<T>): Promise<{ ms: number; queries: number; value: T }> {
  queries = 0;
  const t0 = performance.now();
  const value = await f();
  const ms = Math.round(performance.now() - t0);
  process.stderr.write(`PERF ${label}: ${ms} ms, ${queries} queries\n`);
  return { ms, queries, value };
}

beforeAll(async () => {
  if (!PG) return;
  hd = await openTestDatabase();
  const db = hd.db;
  const variants: string[] = [];
  for (let i = 0; i < 60; i++) {
    const { variantIds } = await insertProduct(db, `Perf product ${i}`, [{ sku: `PERF-${i}`, model: `M${i % 7}`, color: ["black", "white", "red"][i % 3] }]);
    variants.push(variantIds[0]!);
  }
  const t0 = performance.now();
  // Курси НБУ EUR / USD на кожен день 2025-12-01 … 2026-11-30.
  await db.execute(sql`insert into fx_rates (source, currency, quote_currency, effective_date, rate, units, rate_per_unit, version, is_current)
    select 'nbu', c, 'UAH', d::date, r, 1, r, 1, true
    from generate_series('2025-12-01'::date, '2026-11-30'::date, interval '1 day') d,
      lateral (values ('EUR', (45 + (extract(doy from d)::int % 300) / 100.0)::numeric(14,4)), ('USD', (41 + (extract(doy from d)::int % 200) / 100.0)::numeric(14,4))) v(c, r)`);
  // Замовлення: дата визнання — рівномірно 01.01–19.11; стани 70/15/10/5 %; валюта 80 % UAH / 15 % EUR / 5 % USD.
  await db.execute(sql`create temporary table perf_o as
    select i, gen_random_uuid() as id,
      ('2026-01-01'::date + (i % 323))::date as d,
      case when i % 20 < 14 then 'final' when i % 20 < 17 then 'preliminary' when i % 20 < 19 then 'incomplete' else 'closed_unrecognized' end as st,
      case when i % 20 = 3 or i % 20 = 9 or i % 20 = 15 then 'EUR' when i % 20 = 7 then 'USD' else 'UAH' end as cur,
      (array['DE','PL','GB','UA','FR','IT'])[1 + i % 6] as country
    from generate_series(1, ${ORDERS}) i`);
  await db.execute(sql`insert into orders (id, source, order_number, status, financial_status, currency, subtotal, total, placed_at, ship_country_code)
    select id, 'demo', 'PERF-' || i, 'delivered', 'paid', cur, '0.00', '0.00', (d::timestamp + interval '8 hours') at time zone 'Europe/Kyiv', country from perf_o`);
  await db.execute(sql`insert into order_finance (order_id, state, recognized_on, recognized_at, recognition_basis, profit_state, components)
    select id, case when st = 'closed_unrecognized' then 'closed_unrecognized' else 'recognized' end,
      case when st = 'closed_unrecognized' then null else d end,
      case when st = 'closed_unrecognized' then null else (d::timestamp + interval '12 hours') at time zone 'Europe/Kyiv' end,
      case when st = 'closed_unrecognized' then null else 'handover' end,
      case when st = 'closed_unrecognized' then 'n/a' else st end,
      case st
        when 'final' then '{"revenue":{"state":"actual"},"cogs":{"state":"actual"},"shipping_cost":{"state":"actual"},"fees":{"state":"actual"},"packaging":{"state":"actual"}}'::jsonb
        when 'preliminary' then '{"revenue":{"state":"actual"},"cogs":{"state":"actual"},"shipping_cost":{"state":"forecast","hasForecast":true},"fees":{"state":"actual"},"packaging":{"state":"actual"}}'::jsonb
        when 'incomplete' then '{"revenue":{"state":"actual"},"cogs":{"state":"missing","reason":"no_cost"},"shipping_cost":{"state":"actual"},"fees":{"state":"actual"},"packaging":{"state":"actual"}}'::jsonb
        else '{}'::jsonb end
    from perf_o`);
  await db.execute(sql`insert into order_line_items (order_id, variant_id, title, quantity, unit_price, currency, position)
    select id, (${`{${variants.join(",")}}`}::uuid[])[1 + i % ${variants.length}], 'Perf', 1, '1.00', cur, 0 from perf_o`);
  // 10 записів на замовлення: продаж товару, доставка, знижка (довідкова), собівартість, доставка-витрата, упаковка,
  // комісія, партнер, повернення (кожне 10-те), податок (довідковий), друга упаковка й друга комісія (≈ 11 на замовлення).
  await db.execute(sql`insert into finance_entries (idempotency_key, category, recognized_on, original_on, fx_on, amount, currency, order_id, order_line_item_id, variant_id, source_type, source_id, details, posted_by)
    select 'perf:' || o.i || ':' || c.n, c.cat, o.d, o.d, o.d,
      case c.cat
        when 'sales_product' then (800 + (o.i % 900))::numeric(14,2)
        when 'sales_shipping' then 60.00
        when 'discount_memo' then 25.00
        when 'tax_collected_memo' then 12.00
        when 'cogs' then -(300 + (o.i % 200))::numeric(14,2)
        when 'shipping_cost' then -(90 + (o.i % 40))::numeric(14,2)
        when 'packaging' then -15.00
        when 'payment_fees' then -(20 + (o.i % 10))::numeric(14,2)
        when 'partner_commission' then -30.00
        else -(50 + (o.i % 30))::numeric(14,2) end,
      o.cur, o.id,
      case when c.cat in ('sales_product', 'cogs', 'refund_product') then li.id end,
      case when c.cat in ('sales_product', 'cogs', 'refund_product') then li.variant_id end,
      'demo', 'perf-' || o.i,
      case when c.cat = 'discount_memo' then '{"lineType":"PRODUCT"}'::jsonb else '{}'::jsonb end, 'perf'
    from perf_o o join order_line_items li on li.order_id = o.id
    cross join lateral (values (1, 'sales_product'), (2, 'sales_shipping'), (3, 'discount_memo'), (4, 'cogs'), (5, 'shipping_cost'), (6, 'packaging'), (7, 'payment_fees'), (8, 'partner_commission'), (9, 'refund_product'), (10, 'tax_collected_memo'), (11, 'packaging'), (12, 'payment_fees')) c(n, cat)
    where not (o.st = 'incomplete' and c.cat = 'cogs') and not (o.st = 'preliminary' and c.cat = 'shipping_cost') and not (c.cat = 'refund_product' and o.i % 10 <> 0)`);
  // Записи періоду: реклама, зарплата, послуги — щодня.
  await db.execute(sql`insert into finance_entries (idempotency_key, category, recognized_on, original_on, fx_on, amount, currency, source_type, source_id, posted_by)
    select 'perf:p:' || d::date || ':' || c, c, d::date, d::date, d::date, -(100 + extract(day from d)::int)::numeric(14,2), 'UAH', 'demo', 'perf-period', 'perf'
    from generate_series('2026-01-01'::date, '2026-11-19'::date, interval '1 day') d, unnest(array['advertising', 'salaries', 'services']) c`);
  await db.execute(sql`insert into order_finance_forecasts (order_id, component, currency, amount, basis)
    select id, 'shipping_cost', cur, -110.00, 'country_average' from perf_o where st = 'preliminary'`);
  await db.execute(sql`analyze`);
  const counts = (await db.execute(sql`select (select count(*) from orders)::int as o, (select count(*) from finance_entries)::int as e`)) as unknown as { rows: Array<{ o: number; e: number }> };
  process.stderr.write(`PERF seed: ${Math.round(performance.now() - t0)} ms, orders=${counts.rows[0]!.o}, entries=${counts.rows[0]!.e}\n`);
}, 600_000);
afterAll(async () => {
  if (PG) await hd.close();
});

describe.skipIf(!PG)("WP8 performance on PostgreSQL (20 000 orders, 200 000+ entries)", () => {
  it("has the advertised volume", async () => {
    const r = (await hd.db.execute(sql`select (select count(*) from orders)::int as o, (select count(*) from finance_entries)::int as e`)) as unknown as { rows: Array<{ o: number; e: number }> };
    expect(r.rows[0]!.o).toBeGreaterThanOrEqual(ORDERS);
    expect(r.rows[0]!.e).toBeGreaterThanOrEqual(200_000);
  });

  it("dashboard, widget, analytics tabs and report data stay within budget with a constant number of queries", async () => {
    const month = analyticsPeriodOf(new URLSearchParams("period=thisMonth"), TODAY, { preset: "thisMonth", compare: "previous" });
    const year = analyticsPeriodOf(new URLSearchParams("period=thisYear"), TODAY, { preset: "thisMonth", compare: "previous" });
    const results = [
      await time("dashboard thisMonth (+ previous)", () => loadFinanceDashboard(ctx(), { period: month, currency: "UAH" })),
      await time("dashboard thisYear (+ previous)", () => loadFinanceDashboard(ctx(), { period: year, currency: "UAH" })),
      await time("dashboard thisYear in EUR", () => loadFinanceDashboard(ctx(), { period: year, currency: "EUR" })),
      await time("home widget", () => loadHomeFinanceWidget(ctx())),
      await time("P&L year by week", () => loadPnlRange(ctx(), { from: "2026-01-01", to: TODAY, currency: "UAH", granularity: "week" })),
      await time("orders of period (year)", () => loadPeriodOrders(ctx(), { from: "2026-01-01", to: TODAY, currency: "UAH" })),
      await time("product ranking with allocation (year)", () => loadProductRanking(ctx(), { from: "2026-01-01", to: TODAY, currency: "UAH" })),
      await time("sales dynamics (year, by day)", () => loadSalesDynamics(ctx(), { from: "2026-01-01", to: TODAY, granularity: "day", currency: "UAH" })),
      await time("forecast", () => loadFinanceForecast(ctx(), { currency: "UAH", asOf: TODAY })),
      await time("buildReportData (October)", () => buildReportData(ctx(), { kind: "month", period: { from: "2026-10-01", to: "2026-10-31" }, reportingCurrency: "UAH" })),
      // Сторінка «Місяці» (loader: список місяців + огляд жовтня з чек-листом; S4b — пункти ☐ двома згрупованими запитами).
      await time("periods page (months + October checklist)", () => Promise.all([listFinanceMonths(ctx(), { count: 12 }), getMonthOverview(ctx(), "2026-10-01")])),
    ];
    const dash = results[1]!.value as Awaited<ReturnType<typeof loadFinanceDashboard>>;
    expect(dash.figures.turnover).not.toBeNull();
    for (const r of results) {
      expect(r.ms).toBeLessThan(30_000);
      expect(r.queries).toBeLessThan(80);
    }
    expect(results[0]!.ms).toBeLessThan(10_000);
  }, 600_000);

  it("«Фінанси → Замовлення» (listOrderFinance): 30 days in UAH ≤ 3 s, a year in EUR ≤ 30 s, a constant number of queries", async () => {
    const days30 = await time("orders list 30 days UAH", () => listOrderFinance(ctx(), { currency: "UAH", from: "2026-10-22", to: TODAY }));
    const yearEur = await time("orders list year EUR", () => listOrderFinance(ctx(), { currency: "EUR", from: "2026-01-01", to: TODAY }));
    // Не порожньо: ≈ 1 800 замовлень за 30 днів, ≈ 20 000 за рік; сторінка заповнена, суми у валюті показу.
    expect(days30.value.total).toBeGreaterThan(1_500);
    expect(yearEur.value.total).toBeGreaterThan(18_000);
    expect(days30.value.rows.length).toBe(days30.value.pageSize);
    expect(yearEur.value.currency).toBe("EUR");
    expect(yearEur.value.rows.some((r) => r.profit !== null)).toBe(true);
    expect(days30.ms).toBeLessThan(3_000);
    expect(yearEur.ms).toBeLessThan(30_000);
    // Кількість запитів не залежить від обсягу (немає N+1): 30 днів і рік — те саме число, і воно мале.
    expect(yearEur.queries).toBe(days30.queries);
    expect(days30.queries).toBeLessThanOrEqual(5);
  }, 120_000);
});
