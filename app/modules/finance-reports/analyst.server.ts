/**
 * Етап 6, WP10: дані для майбутнього ШІ-аналітика (docs/stage6-design.md §13.4) — ЛИШЕ ПІДГОТОВКА: мовної моделі немає
 * (етап 7), набір нікуди не надсилається. СЕРВІС ВЛАСНИКА (requireFinance("view") першим рядком); асистент отримує його
 * інструментом `finance_dataset` (risk read, finance.view, лише owner — isToolAllowedFor).
 *
 * FinanceAnalystDatasetV1 (zod-схема експортується; JSON): агрегати P&L, повнота, відрізки, товари (sku, модель, колір,
 * колекції, одиниці), країни (ISO), партнери (ЛИШЕ коди), доставка, повернення (кількості, причини), топ-20 замовлень
 * (номер, країна, прибуток, маржа, стан), використані курси (`fxRatesUsed`: валюта, дата, джерело, rate_per_unit, id і
 * версія рядка fx_rates), коди обмежень. Десяткові рядки, явні стани; відсутнє — null зі станом (НІКОЛИ не 0).
 * БЕЗ імен, email, телефонів, адрес, приміток, номерів накладних, імен партнерів: схема `.strict()` на кожному рівні
 * (зайвий ключ — помилка), тест обходить JSON і перевіряє ключі й рядки. Суми НІКОЛИ не пропускаються через redactText
 * (він знищує числа ≥ 7 цифр).
 */
import { sql } from "drizzle-orm";
import { z } from "zod";
import { ORDER_COMPONENTS, PROFIT_LABELS } from "~/domain/finance";
import { fromMinor } from "~/lib/money";
import { addDays, businessDate, GRANULARITIES, isAllowedCustomRange, parseIsoDate, type Granularity } from "~/lib/periods";
import { requireFinance } from "~/modules/finance/core/access.server";
import type { RateUsed } from "~/modules/finance/core/snapshots.server";
import { getFinanceSettings } from "~/modules/finance/core/settings.server";
import { DEFAULT_STORE_ID } from "~/modules/finance/core/store.server";
import { loadPartnerSummary, loadPeriodOrders, loadProductRanking } from "~/modules/finance-analytics/orders.server";
import { isMachineRow, partToRows, summarizePart } from "~/modules/finance-analytics/pnl-part";
import { loadPnlRange } from "~/modules/finance-analytics/pnl.server";
import { completenessOf } from "~/modules/finance-analytics/views";
import { listOrderFinance } from "~/modules/order-finance/list.server";
import { returnStats } from "~/modules/returns/stats.server";
import { pnlLineState } from "./export-datasets.server";
import { loadShippingStatistics } from "~/modules/shipping-costs/stats.server";
import type { ServiceContext } from "~/server/types";

export const FINANCE_ANALYST_SCHEMA_VERSION = 1;
/** Найдовший період набору (денні відрізки — ≤ 366 днів, як у звітах). */
export const FINANCE_ANALYST_MAX_DAYS = 366;
export const FINANCE_ANALYST_TOP_ORDERS = 20;

const dec = z.string().regex(/^-?\d+\.\d{2}$/);
const decN = dec.nullable();
const pct = z.string().regex(/^-?\d+(\.\d+)?$/).nullable();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const currency = z.string().regex(/^[A-Z]{3}$/);
const valueState = z.enum(["actual", "partial", "forecast", "missing", "zero_confirmed", "not_applicable", "no_rate"]);

const pnlRowSchema = z.object({ key: z.string().max(40), actual: decN, forecast: decN, state: valueState }).strict();
const bucketSchema = z
  .object({ key: z.string().max(20), from: isoDate, to: isoDate, turnover: dec, netRevenue: dec, profitFact: decN, profitForecast: decN, orders: z.number().int() })
  .strict();
const productSchema = z
  .object({
    sku: z.string().max(64).nullable(),
    model: z.string().max(120).nullable(),
    color: z.string().max(120).nullable(),
    collections: z.array(z.string().max(200)).max(50),
    units: z.number().int().nullable(),
    orders: z.number().int(),
    netRevenue: dec,
    cogs: dec,
    grossProfit: dec,
    margin: pct,
    state: valueState,
  })
  .strict();
const countrySchema = z
  .object({ country: z.string().max(2), orders: z.number().int(), turnover: decN, profitFact: decN, profitForecast: decN, margin: pct, averageShipping: decN, state: valueState })
  .strict();
const partnerSchema = z.object({ code: z.string().max(64).nullable(), orders: z.number().int(), finalOrders: z.number().int(), profitFact: decN, margin: pct, state: valueState }).strict();
const orderSchema = z.object({ orderNumber: z.string().max(40), country: z.string().max(2).nullable(), profit: decN, margin: pct, state: valueState }).strict();
const rateSchema = z.object({ currency, date: isoDate, source: z.string().max(10), ratePerUnit: z.string().regex(/^\d+(\.\d+)?$/), rateId: z.string().uuid(), version: z.number().int() }).strict();

export const financeAnalystDatasetV1Schema = z
  .object({
    schemaVersion: z.literal(FINANCE_ANALYST_SCHEMA_VERSION),
    generatedAt: z.string(),
    period: z.object({ from: isoDate, to: isoDate }).strict(),
    granularity: z.enum(GRANULARITIES),
    reportingCurrency: currency,
    fxPolicy: z
      .object({
        source: z.enum(["nbu", "demo"]),
        rateDatePolicy: z.enum(["payment_date", "recognition_date"]),
        fallbackDays: z.number().int(),
        rounding: z.literal("per_entry_half_away_from_zero"),
      })
      .strict(),
    profitLabel: z.enum(PROFIT_LABELS),
    pnl: z.array(pnlRowSchema),
    completeness: z
      .object({
        orders: z.number().int(),
        final: z.number().int(),
        preliminary: z.number().int(),
        incomplete: z.number().int(),
        missingByComponent: z.partialRecord(z.enum(ORDER_COMPONENTS), z.number().int()),
        forecastByComponent: z.partialRecord(z.enum(ORDER_COMPONENTS), z.number().int()),
        needsReview: z.number().int(),
        unconverted: z.array(z.object({ currency, amount: dec, entries: z.number().int() }).strict()),
        staleRates: z.number().int(),
        lateEntries: z.number().int(),
        closedMonths: z.array(isoDate),
        netProfitEligible: z.boolean(),
      })
      .strict(),
    buckets: z.array(bucketSchema),
    products: z.array(productSchema),
    countries: z.array(countrySchema),
    partners: z.array(partnerSchema),
    shipping: z
      .object({
        waybills: z.number().int(),
        withActual: z.number().int(),
        averageCost: decN,
        totalCost: dec,
        forecastVsActualCount: z.number().int(),
        forecastVsActualDelta: dec,
        meanAbsDeltaPct: pct,
        unconverted: z.number().int(),
      })
      .strict(),
    returns: z
      .object({
        cases: z.number().int(),
        units: z.number().int(),
        unitsRestocked: z.number().int(),
        unitsDamaged: z.number().int(),
        returnRatePct: pct,
        reasons: z.array(z.object({ code: z.string().max(40), cases: z.number().int(), units: z.number().int() }).strict()),
      })
      .strict(),
    topOrders: z.array(orderSchema).max(FINANCE_ANALYST_TOP_ORDERS),
    fxRatesUsed: z.array(rateSchema),
    limitations: z.array(z.string().max(80)),
  })
  .strict();

export type FinanceAnalystDatasetV1 = z.infer<typeof financeAnalystDatasetV1Schema>;

/** Верхні поля набору (рядок у docs/finance-readiness.md для кожного — тест документа). */
export const FINANCE_ANALYST_FIELDS = Object.keys(financeAnalystDatasetV1Schema.shape) as Array<keyof FinanceAnalystDatasetV1>;

export interface FinanceAnalystInput {
  from: string;
  to: string;
  granularity?: Granularity;
  /** Валюта показу (з валют показу; інакше — валюта звітності). */
  currency?: string | null;
}

const rowsOf = (result: unknown): Record<string, unknown>[] => {
  const r = result as { rows?: Record<string, unknown>[] } | Record<string, unknown>[];
  return Array.isArray(r) ? r : (r.rows ?? []);
};
const str = (v: bigint | null | undefined) => (v === null || v === undefined ? null : fromMinor(v));

/** Набір для ШІ-аналітика за період (≤ 366 днів). Валідується власною zod-схемою перед поверненням. */
export async function buildFinanceAnalystDataset(ctx: ServiceContext, input: FinanceAnalystInput): Promise<FinanceAnalystDatasetV1> {
  requireFinance(ctx, "view");
  const from = parseIsoDate(input.from);
  const to = parseIsoDate(input.to);
  if (!from || !to || from > to || !isAllowedCustomRange({ from, to }, "day")) throw new RangeError("period");
  const { value: settings } = await getFinanceSettings(ctx);
  const display = [...new Set([settings.reportingCurrency, ...settings.displayCurrencies])];
  const cur = input.currency && display.includes(input.currency) ? input.currency : settings.reportingCurrency;
  const granularity: Granularity = input.granularity && isAllowedCustomRange({ from, to }, input.granularity) ? input.granularity : "day";
  const scope = { from, to, currency: cur };
  const pnl = await loadPnlRange(ctx, { ...scope, granularity });
  const [ranking, periodOrders, partners, shipping, returns, orders] = await Promise.all([
    loadProductRanking(ctx, { ...scope, top: 50_000, showIncomplete: true, withAllocation: false }),
    loadPeriodOrders(ctx, scope),
    loadPartnerSummary(ctx, scope),
    loadShippingStatistics(ctx, scope),
    returnStats(ctx, { range: { from, to } }),
    listOrderFinance(ctx, { from, to, currency: cur, sort: "profit_desc" }),
  ]);
  const units = await unitsByVariant(ctx, from, to);
  const sum = summarizePart(pnl.total);
  const closedMonths = pnl.months.filter((m) => m.status === "closed").map((m) => m.month);
  const c = completenessOf(pnl.total, { staleRates: pnl.staleRates, closedMonths, profitLabel: pnl.profitLabel });
  const rows = partToRows(pnl.total).filter((r) => !isMachineRow(r.line));
  const limitations: string[] = [];
  if (pnl.includesTestOrders) limitations.push("test_orders_included");
  if (pnl.staleRates > 0) limitations.push("fallback_rates");
  if (pnl.total.unconverted.length > 0) limitations.push("unconverted_entries");
  for (const m of pnl.months) if (m.liveNotSnapshot) limitations.push(`live_not_snapshot:${m.month}`);
  if (pnl.months.some((m) => m.source === "snapshot")) limitations.push("orders_of_period_live");
  if (shipping.limitations.noAppShipments) limitations.push("no_app_shipments");
  limitations.push("delivery_terms_app_shipments_only");
  if (ranking.unconvertedOrders > 0) limitations.push("products_without_rate_excluded");
  if (orders.total > FINANCE_ANALYST_TOP_ORDERS) limitations.push(`top_orders_of:${orders.total}`);
  const rateMap = new Map<string, RateUsed>();
  for (const r of [...pnl.ratesUsed, ...ranking.ratesUsed, ...periodOrders.ratesUsed]) if (r && typeof r.id === "string") rateMap.set(r.id, r);
  const dataset: FinanceAnalystDatasetV1 = {
    schemaVersion: FINANCE_ANALYST_SCHEMA_VERSION,
    generatedAt: ctx.now().toISOString(),
    period: { from, to },
    granularity,
    reportingCurrency: pnl.currency,
    fxPolicy: {
      source: ctx.mode === "demo" ? "demo" : "nbu",
      rateDatePolicy: settings.fx.rateDatePolicy,
      fallbackDays: settings.fx.fallbackDays,
      rounding: "per_entry_half_away_from_zero",
    },
    profitLabel: pnl.profitLabel,
    pnl: rows.map((r) => ({
      key: r.line,
      actual: r.line === "PR" ? r.actual : (r.columns?.total ?? r.actual),
      forecast: r.forecast,
      // R9-38: стан рядка — з повноти (як у файлі експорту), ніколи «actual» для рядків з прогнозом / незавершеними замовленнями.
      state: pnlLineState(r, { preliminary: c.preliminary, incomplete: c.incomplete }),
    })),
    completeness: {
      orders: c.orders,
      final: c.final,
      preliminary: c.preliminary,
      incomplete: c.incomplete,
      missingByComponent: c.missingByComponent,
      forecastByComponent: c.forecastByComponent,
      needsReview: c.needsReview,
      unconverted: c.unconverted,
      staleRates: c.staleRates,
      lateEntries: c.lateEntries,
      closedMonths: c.closedMonths,
      netProfitEligible: c.netProfitEligible,
    },
    buckets: pnl.buckets.map((b) => {
      const s = summarizePart(b.part);
      return { key: b.key, from: b.from, to: b.to, turnover: fromMinor(s.turnover), netRevenue: fromMinor(s.netRevenue), profitFact: str(s.profitFact), profitForecast: str(s.profitForecast), orders: s.coverage.orders };
    }),
    // showIncomplete: true — неповні товари вже в rows; `hidden` їх лише перелічує (S5 R6-21: без подвійного обліку).
    products: ranking.rows.map((p) => {
      const l = ranking.labels[p.key];
      return {
        sku: l?.sku ?? null,
        model: l?.model ?? null,
        color: l?.color ?? null,
        collections: l ? l.collections.map((x) => x.title) : [],
        units: units.get(p.key) ?? null,
        orders: p.orders,
        netRevenue: fromMinor(p.netRevenue),
        cogs: fromMinor(p.cogs),
        grossProfit: fromMinor(p.gross),
        margin: p.margin,
        state: p.complete ? "actual" : "partial",
      };
    }),
    countries: periodOrders.countries.map((x) => ({
      country: x.country,
      orders: x.orders,
      turnover: x.turnoverOrders > 0 ? fromMinor(x.turnover) : null,
      profitFact: str(x.profitFact),
      profitForecast: str(x.profitForecast),
      margin: x.margin,
      averageShipping: str(x.averageShipping),
      state: x.profitFact === null ? (x.profitForecast === null ? "missing" : "forecast") : x.factOrders === x.orders ? "actual" : "partial",
    })),
    // Партнери — ЛИШЕ коди (F9): імен у наборі немає.
    partners: partners.map((p) => ({ code: p.code, orders: p.orders, finalOrders: p.finalOrders, profitFact: str(p.profitFact), margin: p.margin, state: p.profitFact === null ? "missing" : p.finalOrders === p.orders ? "actual" : "partial" })),
    shipping: {
      waybills: shipping.stats.waybills,
      withActual: shipping.stats.withActual,
      averageCost: shipping.stats.averageCost,
      totalCost: shipping.stats.totalCost,
      forecastVsActualCount: shipping.stats.forecastVsActual.count,
      forecastVsActualDelta: shipping.stats.forecastVsActual.delta,
      meanAbsDeltaPct: shipping.stats.forecastVsActual.meanAbsDeltaPct,
      unconverted: shipping.unconverted,
    },
    returns: {
      cases: returns.cases,
      units: returns.units.total,
      unitsRestocked: returns.units.restocked,
      unitsDamaged: returns.units.damaged,
      returnRatePct: returns.rate.percent,
      reasons: returns.byReason.map((r) => ({ code: String(r.key), cases: r.cases, units: r.units })),
    },
    topOrders: orders.rows
      .filter((o) => o.profitKind === "fact" || o.profitKind === "forecast")
      .slice(0, FINANCE_ANALYST_TOP_ORDERS)
      .map((o) => ({ orderNumber: o.orderNumber, country: o.country, profit: o.profit, margin: o.margin, state: o.profitKind === "fact" ? "actual" : "forecast" })),
    fxRatesUsed: [...rateMap.values()]
      .sort((a, b) => a.currency.localeCompare(b.currency) || a.effectiveDate.localeCompare(b.effectiveDate) || a.id.localeCompare(b.id))
      .map((r) => ({ currency: r.currency, date: r.effectiveDate, source: r.source, ratePerUnit: r.ratePerUnit, rateId: r.id, version: r.version })),
    limitations,
  };
  return financeAnalystDatasetV1Schema.parse(dataset);
}

/** Одиниці товару (поточна кількість позицій) замовлень, визнаних у періоді, за варіантом. */
async function unitsByVariant(ctx: Pick<ServiceContext, "db">, from: string, to: string): Promise<Map<string, number>> {
  const rows = rowsOf(
    await ctx.db.execute(sql`
      select li.variant_id::text as v, sum(coalesce(li.current_quantity, li.quantity))::int as units
      from order_line_items li join order_finance f on f.order_id = li.order_id
      where f.store_id = ${DEFAULT_STORE_ID} and f.state = 'recognized' and f.recognized_on >= ${from}::date and f.recognized_on <= ${to}::date
        and li.variant_id is not null
      group by li.variant_id`),
  );
  return new Map(rows.map((r) => [String(r.v), Number(r.units ?? 0)]));
}

/** Типовий період набору: останні 30 днів до сьогодні (Київ). */
export function defaultAnalystPeriod(now: Date): { from: string; to: string } {
  const today = businessDate(now);
  return { from: addDays(today, -29), to: today };
}

