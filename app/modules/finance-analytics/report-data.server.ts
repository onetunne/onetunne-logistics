/**
 * Етап 6, WP8: дані звіту (docs/stage6-design.md §13.1) — для знімків (закриття місяця WP6: по знімку на кожну валюту
 * показу; ручні / за розкладом WP10), експорту, бота й набору для ШІ. СЕРВІС ЧИТАННЯ: requireFinance("view") першим
 * рядком; працює в транзакції викликача (`ctx.db` — tx закриття місяця під FIPE), власних транзакцій і блокувань не
 * відкриває. Сигнатура — contracts.ts BuildReportData.
 *
 * Дані — лише агрегати (без персональних даних і імен партнерів; партнери — за кодами): рядки P&L з
 * обома стовпцями повноти й машинними рядками `x:` (pnl-part.ts partToRows — формат, який читає агрегатор для закритих
 * місяців), ті самі рядки ПО ДНЯХ (≤ 366 днів; щоб закриті місяці входили в будь-який діапазон, I15), повнота §2.6,
 * показники, топ-10 товарів / країн / партнерів, доставка (WP5), повернення (WP9), блок прогнозу §12.3 (станом на день
 * після кінця періоду або сьогодні — для минулого періоду детерміновано), коди обмежень. `generatedAt` у хеш не входить;
 * решта — детермінована функція бази й періоду (порядок рядків фіксований). `ratesUsed` — кожен використаний рядок
 * fx_rates (живі частини + знімки закритих місяців діапазону).
 */
import { sql } from "drizzle-orm";
import { fromMinor } from "~/lib/decimal";
import { addDays, eachDay, rangeLength, todayKyiv, type Granularity } from "~/lib/periods";
import { requireFinance } from "~/modules/finance/core/access.server";
import { REPORT_DATA_SCHEMA_VERSION, type BuildReportData, type BuildReportInput, type ReportData, type ReportTopRow } from "~/modules/finance/core/contracts";
import type { RateUsed } from "~/modules/finance/core/snapshots.server";
import { DEFAULT_STORE_ID } from "~/modules/finance/core/store.server";
import { returnMoneyStats, returnStats } from "~/modules/returns/stats.server";
import { loadShippingStatistics } from "~/modules/shipping-costs/stats.server";
import { inventoryValueAt } from "~/modules/costing/queries.server";
import type { ServiceContext } from "~/server/types";
import { loadFinanceForecast } from "./forecast.server";
import { VARIABLE_GROUPS, FIXED_GROUPS } from "./metrics";
import { loadPartnerSummary, loadPeriodOrders, loadProductRanking } from "./orders.server";
import { partToRows, summarizePart } from "./pnl-part";
import { loadPnlRange, rowsOf } from "./pnl.server";
import { completenessOf, pnlFigures, str } from "./views";
import { sequential } from "~/lib/sequential";

/** Найбільший період з денними рядками (довший — лише підсумок, обмеження `daily_rows_omitted`). */
export const REPORT_DAILY_MAX_DAYS = 366;

const sortedRates = (rates: Iterable<RateUsed>) =>
  [...new Map([...rates].map((r) => [r.id, r])).values()].sort(
    (a, b) => a.currency.localeCompare(b.currency) || a.effectiveDate.localeCompare(b.effectiveDate) || a.id.localeCompare(b.id),
  );

export const buildReportData: BuildReportData = async (ctx: ServiceContext, input: BuildReportInput) => {
  requireFinance(ctx, "view");
  const { from, to } = input.period;
  if (!from || !to || from > to) throw new RangeError("period");
  const days = rangeLength(input.period);
  const daily = days <= REPORT_DAILY_MAX_DAYS;
  const granularity: Granularity = daily ? "day" : "month";
  const pnl = await loadPnlRange(ctx, { from, to, currency: input.reportingCurrency, granularity });
  const currency = pnl.currency;
  const today = todayKyiv(ctx.now());
  // Стан «на кінець періоду»: минулий період — детерміновано (день після кінця), поточний — сьогодні.
  const asOf = to < today ? addDays(to, 1) : today;
  const [orders, products, forecast, shipping, returns, returnMoney, stock, disc] = await sequential([
    () => loadPeriodOrders(ctx, { from, to, currency }),
    () => loadProductRanking(ctx, { from, to, currency, top: 10 }),
    () => loadFinanceForecast(ctx, { currency, asOf }),
    () => loadShippingStatistics(ctx, { from, to, currency }),
    () => returnStats(ctx, { range: { from, to } }),
    () => returnMoneyStats(ctx, { range: { from, to }, currency }),
    () => inventoryValueAt(ctx, { date: to < today ? to : today }),
    () => openDiscrepanciesOfPeriod(ctx, from, to),
  ]);
  const sum = summarizePart(pnl.total);
  const fig = pnlFigures(pnl.total, sum);
  const closedMonths = pnl.months.filter((m) => m.status === "closed").map((m) => m.month);
  const completeness = completenessOf(pnl.total, {
    staleRates: pnl.staleRates,
    openDiscrepancies: disc,
    unknownCostUnitsOnHand: stock.unitsWithoutCost,
    closedMonths,
    profitLabel: pnl.profitLabel,
  });
  const partners = (await loadPartnerSummary(ctx, { from, to, currency })).slice(0, 10).map<ReportTopRow>((p) => ({
    key: p.code ?? `partner:${p.partnerId.slice(0, 8)}`,
    label: p.code ?? `partner:${p.partnerId.slice(0, 8)}`,
    orders: p.orders,
    netRevenue: p.finalOrders > 0 ? fromMinor(p.netRevenueFact) : null,
    profit: str(p.profitFact),
    margin: p.margin,
    state: p.profitFact === null ? "missing" : p.finalOrders === p.orders ? "actual" : "partial",
  }));
  const limitations: string[] = [];
  if (!daily) limitations.push("daily_rows_omitted");
  if (pnl.includesTestOrders) limitations.push("test_orders_included");
  if (pnl.staleRates > 0) limitations.push("fallback_rates");
  if (pnl.total.unconverted.length > 0) limitations.push("unconverted_entries");
  for (const m of pnl.months) if (m.liveNotSnapshot) limitations.push(`live_not_snapshot:${m.month}`);
  if (pnl.months.some((m) => m.source === "snapshot")) limitations.push("orders_of_period_live");
  if (shipping.limitations.noAppShipments) limitations.push("no_app_shipments");
  limitations.push("delivery_terms_app_shipments_only");
  const quantum = (v: bigint | null) => str(v);
  const data: ReportData = {
    schemaVersion: REPORT_DATA_SCHEMA_VERSION,
    generatedAt: ctx.now().toISOString(),
    kind: input.kind,
    period: { from, to },
    reportingCurrency: currency,
    profitLabel: pnl.profitLabel,
    includesTestOrders: pnl.includesTestOrders,
    pnl: partToRows(pnl.total),
    daily: daily
      ? eachDay({ from, to }).map((date) => {
          const b = pnl.buckets.find((x) => x.key === date);
          return { date, rows: b ? partToRows(b.part, { compact: true }) : [] };
        })
      : [],
    completeness,
    metrics: {
      turnover: fig.turnover,
      netRevenue: fig.netRevenue,
      refunds: fig.refunds,
      chargebacks: fig.chargebacks,
      cogs: fig.cogs,
      grossProfit: fig.grossProfit.value,
      grossProfitOrders: fig.grossProfit.ordersValue,
      batchCostAdjustments: fig.grossProfit.periodAdjustment,
      grossMargin: fig.grossProfit.margin,
      grossOrders: fig.grossProfit.orders,
      profitFact: fig.profitFact,
      profitForecast: fig.profitForecast,
      profitFromOrders: fromMinor(sum.profitFromOrders),
      periodItems: fromMinor(sum.periodItems),
      orderMarginFact: fig.orderMargin.fact,
      orderMarginForecast: fig.orderMargin.forecast,
      periodMarginFact: fig.periodMargin.fact,
      periodMarginFactCoveragePct: fig.periodMargin.factCoveragePct,
      periodMarginForecast: fig.periodMargin.forecast,
      periodMarginForecastCoveragePct: fig.periodMargin.forecastCoveragePct,
      notCountedOrders: fig.notCounted.orders,
      notCountedTurnover: fig.notCounted.turnover,
      notCountedNetRevenue: fig.notCounted.netRevenue,
      estimateOrders: fig.estimate.orders,
      estimateAmount: fig.estimate.amount,
      producedValue: fig.produced,
      materialsPurchased: fig.materials,
      averageCheckFact: quantum(orders.averageCheck.fact),
      averageCheckFactOrders: orders.averageCheck.factOrders,
      averageCheckWithEstimates: quantum(orders.averageCheck.withEstimates),
      averageCheckOrders: orders.averageCheck.orders,
      averageOrderProfitFact: quantum(orders.averageOrderProfit.fact),
      averageOrderProfitFactOrders: orders.averageOrderProfit.factOrders,
      averageOrderProfitForecast: quantum(orders.averageOrderProfit.forecast),
      averageOrderProfitForecastOrders: orders.averageOrderProfit.forecastOrders,
      ordersOfPeriod: orders.orders,
      ordersOfPeriodUnconverted: orders.averageCheck.unconvertedOrders,
      inventoryValue: stock.products.value,
      inventoryValueMaterials: stock.materials.value,
      inventoryValueCurrency: stock.currency,
      inventoryUnitsWithoutCost: stock.unitsWithoutCost,
    },
    top: {
      products: products.rows.map<ReportTopRow>((r) => {
        const l = products.labels[r.key];
        return {
          key: l?.sku ?? r.key,
          label: [l?.productTitle, l?.variantTitle].filter(Boolean).join(" · ") || (l?.sku ?? r.key),
          orders: r.orders,
          netRevenue: fromMinor(r.netRevenue),
          profit: fromMinor(r.gross),
          margin: r.margin,
          state: r.complete ? "actual" : "partial",
        };
      }),
      countries: orders.countries.slice(0, 10).map<ReportTopRow>((c) => ({
        key: c.country,
        label: c.country,
        orders: c.orders,
        netRevenue: null,
        profit: str(c.profitFact),
        margin: c.margin,
        state: c.profitFact === null ? (c.profitForecast === null ? "missing" : "forecast") : c.factOrders === c.orders ? "actual" : "partial",
      })),
      partners,
    },
    shipping: {
      waybills: shipping.stats.waybills,
      withActual: shipping.stats.withActual,
      averageCost: shipping.stats.averageCost,
      totalCost: shipping.stats.totalCost,
      returns: shipping.stats.returns,
      storage: shipping.stats.storage,
      customsDuty: shipping.stats.customsDuty,
      forecastVsActualCount: shipping.stats.forecastVsActual.count,
      forecastVsActualForecast: shipping.stats.forecastVsActual.forecast,
      forecastVsActualActual: shipping.stats.forecastVsActual.actual,
      forecastVsActualDelta: shipping.stats.forecastVsActual.delta,
      meanAbsDeltaPct: shipping.stats.forecastVsActual.meanAbsDeltaPct,
      overThreshold: shipping.stats.forecastVsActual.overThreshold,
      perOrderAverage: shipping.perOrder.average,
      ordersWithActual: shipping.perOrder.ordersWithActual,
      withoutWaybill: shipping.perOrder.withoutWaybill,
      unallocated: shipping.unallocated.amount,
      unconverted: shipping.unconverted,
    },
    returns: {
      cases: returns.cases,
      returnedOrders: returns.rate.returned,
      knownOrders: returns.rate.known,
      recognizedOrders: returns.rate.recognized,
      returnRatePct: returns.rate.percent,
      units: returns.units.total,
      unitsRestocked: returns.units.restocked,
      unitsDamaged: returns.units.damaged,
      unitsUncertain: returns.units.uncertain,
      awaitingReceipt: returns.awaitingReceipt,
      refunds: returnMoney.refunds.total,
      returnCosts: returnMoney.returnCosts.total,
      cogsReturn: returnMoney.cogsReturn.total,
    },
    forecast:
      forecast.result.status === "ok"
        ? {
            asOf: forecast.asOf,
            windowFrom: forecast.window.from,
            windowTo: forecast.window.to,
            month: forecast.result.nextMonth.month,
            currentMonthRevenue: str(forecast.result.currentMonthRevenue),
            revenue: str(forecast.result.nextMonth.revenue),
            totalCosts: str(forecast.result.nextMonth.totalCosts),
            profit: str(forecast.result.nextMonth.profit),
            missing: forecast.result.nextMonth.missing.join(","),
            ...Object.fromEntries(VARIABLE_GROUPS.map((g) => [`variable.${g}`, str(forecast.result.nextMonth.variable[g])])),
            ...Object.fromEntries(FIXED_GROUPS.map((g) => [`fixed.${g}`, str(forecast.result.nextMonth.fixed[g])])),
          }
        : null,
    limitations,
  };
  const ratesUsed = sortedRates([...pnl.ratesUsed, ...orders.ratesUsed, ...products.ratesUsed]);
  return { data, ratesUsed };
};

/** Відкриті розбіжності, що стосуються періоду (замовлення, визнані в ньому, або створені в ньому без замовлення). */
async function openDiscrepanciesOfPeriod(ctx: Pick<ServiceContext, "db" | "actor">, from: string, to: string): Promise<number> {
  requireFinance(ctx, "view");
  const [r] = rowsOf(
    await ctx.db.execute(sql`select count(*)::int as n from finance_discrepancies d
      left join order_finance f on f.order_id = d.order_id
      where d.store_id = ${DEFAULT_STORE_ID} and d.status = 'open'
        and ((f.recognized_on >= ${from}::date and f.recognized_on <= ${to}::date)
          or (d.order_id is null and (d.created_at at time zone 'Europe/Kyiv')::date between ${from}::date and ${to}::date))`),
  );
  return Number(r?.n ?? 0);
}
