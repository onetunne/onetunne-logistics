/**
 * Етап 6, WP10: рядки наборів експорту FINANCE_EXPORT_DATASETS (docs/stage6-design.md §13.2). Кожен набір —
 * finance.view + роль owner (сервіс експорту перевіряє requireFinance першим рядком; сервіси пакетів, які тут
 * викликаються, — ще раз); персональних даних немає (номери замовлень, коди країн, коди партнерів; ім'я партнера — лише
 * в `partners` / `partner_performance`, бо це власний контрагент власника, не покупець). Відсутнє — порожня клітинка +
 * стовпець `state` (НІКОЛИ не 0).
 *
 * Гроші — з журналу (F1) і сервісів WP4–WP9 (ті самі числа, що на сторінках). Конвертація — ЄДИНЕ джерело курсів
 * rateFor (createRateResolver), кожен запис окремо за курсом свого fx_on (одне округлення на запис, convertMinor).
 * Стовпці курсів записів і замовлень: курс X (грн за 1 одиницю валюти запису) і курс валюти звітності (грн за 1), id і
 * версії обох рядків fx_rates, джерело, дата рядка курсу, ознака запасного курсу.
 */
import { and, asc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import {
  carrierInvoiceLines,
  carrierInvoices,
  financeDiscrepancies,
  financeEntries,
  financeExpenses,
  fxRates,
  orderExternalWaybills,
  orderFinance,
  orders,
  packagingMaterials,
  productVariants,
  products,
  shipmentCostEstimates,
  shipments,
  shippingForecastSnapshots,
  stockItems,
} from "~/db/schema";
import { FINANCE_CATEGORY_DEFS, isFinanceCategory, ORDER_COMPONENTS, PROFIT_CATEGORIES, type ComponentState, type FinanceCategory, type OrderComponent } from "~/domain/finance";
import { translate, type Locale } from "~/i18n";
import { assertSupportedCurrency, convertMinor, marginPercent, toMinorForCurrency } from "~/lib/decimal";
import { fromMinor } from "~/lib/money";
import { businessDate, comparisonRange, type DateRange, type Granularity } from "~/lib/periods";
import { requireFinance } from "~/modules/finance/core/access.server";
import { financeLabelKeys } from "~/modules/finance/core/labels";
import { getFinanceSettings } from "~/modules/finance/core/settings.server";
import { parseOrderComponents } from "~/modules/finance/core/states";
import { DEFAULT_STORE_ID } from "~/modules/finance/core/store.server";
import { poolStatesAt } from "~/modules/costing/pool-read.server";
import { inventoryValueAt } from "~/modules/costing/queries.server";
import { loadFinanceForecast } from "~/modules/finance-analytics/forecast.server";
import { loadAutomationStats, loadLogistics } from "~/modules/finance-analytics/operations.server";
import { loadPeriodOrders, loadProductRanking } from "~/modules/finance-analytics/orders.server";
import { isMachineRow, partToRows } from "~/modules/finance-analytics/pnl-part";
import { loadPnlRange, sqlPaymentDate } from "~/modules/finance-analytics/pnl.server";
import { loadSalesDynamics } from "~/modules/finance-analytics/sales.server";
import { deltaOf } from "~/modules/finance-analytics/views";
import { createRateResolver, rateWindowOf, type RateFound, type RateForResult } from "~/modules/fx/rate-for.server";
import { sqlConvertAmount } from "~/modules/fx/sql";
import { parseOrderOverrides, shippingOverrideOf } from "~/modules/order-finance/overrides";
import { isRecipientPayer } from "~/modules/order-finance/waybill-coverage";
import { listPartners } from "~/modules/partners/partners.server";
import { getPartnerPerformance } from "~/modules/partners/performance.server";
import { maskFreeTextNote } from "~/modules/privacy/notes";
import { loadReturnAmounts } from "~/modules/returns/amounts.server";
import { returnExportRows } from "~/modules/returns/export.server";
import { CHARGE_TYPES_OF_COST, COST_TYPES } from "~/modules/shipping-costs/stats";
import type { ServiceContext } from "~/server/types";
import { FINANCE_EXPORT_MAX_ROWS, type CompareBase, type FinanceExportDataset } from "./export-contract";
import type { ExportColumn, ExportTable } from "./export-file.server";

export interface DatasetRequest {
  period: DateRange;
  /** Валюта показу (уже звірена з валютами показу). */
  currency: string;
  granularity: Granularity;
  compare: CompareBase;
  locale: Locale;
  /**
   * Найбільше рядків на таблицю для цього формату (S5 R6-22): CSV — FINANCE_EXPORT_MAX_ROWS, XLSX —
   * FINANCE_EXPORT_XLSX_MAX_ROWS (книга будується в пам'яті). Не задано — FINANCE_EXPORT_MAX_ROWS.
   */
  maxRows?: number;
}

type Ctx = ServiceContext;
const MAX = FINANCE_EXPORT_MAX_ROWS;
const NBU_REFERENCE_URL = "https://bank.gov.ua/ua/markets/exchangerates";

const col = <T>(key: string, kind: ExportColumn<T>["kind"], value: ExportColumn<T>["value"]): ExportColumn<T> => ({ key, kind, value });
const str = (v: bigint | null | undefined): string | null => (v === null || v === undefined ? null : fromMinor(v));
const dateOf = (v: unknown): string | null => (v === null || v === undefined ? null : String(v).slice(0, 10));
const lim = (req: Pick<DatasetRequest, "maxRows">): number => Math.min(req.maxRows ?? MAX, MAX);
const truncate = <T>(rows: T[], max: number): { rows: T[]; truncated: boolean } => ({ rows: rows.slice(0, max), truncated: rows.length > max });
const rowsOf = (result: unknown): Record<string, unknown>[] => {
  const r = result as { rows?: Record<string, unknown>[] } | Record<string, unknown>[];
  return Array.isArray(r) ? r : (r.rows ?? []);
};

// ---------------------------------------------------------------------------------------------------------------
// Курси (rateFor) з деталями рядків для стовпців курсів
// ---------------------------------------------------------------------------------------------------------------

export interface ConvertedAmount {
  /** Сума у валюті звітності; null — немає курсу (запис не входить у суми, НЕ 0). */
  converted: string | null;
  x: RateFound | null;
  y: RateFound | null;
}

interface RateBookTs {
  convert(amount: string, currency: string, date: string): ConvertedAmount;
}

async function rateBookTs(ctx: Ctx, target: string, pairs: ReadonlyArray<{ currency: string; date: string }>): Promise<RateBookTs> {
  const dY = assertSupportedCurrency(target);
  const window = rateWindowOf(
    pairs.map((p) => ({ currency: p.currency, fxOn: p.date })),
    [target],
  );
  const resolver = window ? await createRateResolver(ctx.db, window, { mode: ctx.mode }) : null;
  const found = (r: RateForResult | null): RateFound | null => (r && r.ok ? r : null);
  return {
    convert(amount, currency, date) {
      const c = currency.trim();
      const minor = toMinorForCurrency(amount, c);
      if (!resolver) return { converted: c === target ? fromMinor(minor) : null, x: null, y: null };
      const x = found(resolver.rateFor(c, date));
      const y = found(resolver.rateFor(target, date));
      if (c === target) return { converted: fromMinor(minor), x, y };
      if (!x || !y) return { converted: null, x, y };
      return { converted: fromMinor(convertMinor(minor, x.scaled, y.scaled, dY)), x, y };
    },
  };
}

/** Стовпці курсів (§13.2): курс X і курс валюти звітності (грн за 1), id і версії рядків fx_rates, джерело, дата. */
function rateColumns<T>(pick: (row: T) => ConvertedAmount | null): ExportColumn<T>[] {
  const rx = (r: T) => pick(r)?.x ?? null;
  const ry = (r: T) => pick(r)?.y ?? null;
  return [
    col<T>("rate_x", "rate", (r) => rx(r)?.ratePerUnit ?? null),
    col<T>("rate_x_source", "code", (r) => rx(r)?.source ?? null),
    col<T>("rate_x_date", "date", (r) => rx(r)?.rateDate ?? null),
    col<T>("rate_x_id", "code", (r) => rx(r)?.rateId ?? null),
    col<T>("rate_x_version", "int", (r) => rx(r)?.version ?? null),
    col<T>("rate_reporting", "rate", (r) => ry(r)?.ratePerUnit ?? null),
    col<T>("rate_reporting_source", "code", (r) => ry(r)?.source ?? null),
    col<T>("rate_reporting_date", "date", (r) => ry(r)?.rateDate ?? null),
    col<T>("rate_reporting_id", "code", (r) => ry(r)?.rateId ?? null),
    col<T>("rate_reporting_version", "int", (r) => ry(r)?.version ?? null),
    col<T>("rate_fallback", "bool", (r) => (pick(r) ? Boolean(rx(r)?.fallback || ry(r)?.fallback) : null)),
  ];
}

// ---------------------------------------------------------------------------------------------------------------
// P&L (рядки × відрізки) і порівняння
// ---------------------------------------------------------------------------------------------------------------

interface PnlExportRow {
  line: string;
  name: string;
  state: PnlLineState;
  actual: string | null;
  forecast: string | null;
  final: string | null;
  preliminary: string | null;
  incomplete: string | null;
  period: string | null;
  total: string | null;
  buckets: Record<string, string | null>;
}

function lineName(line: string, profitLabel: "net_profit" | "profit_after_recorded_costs", locale: Locale): string {
  if (line === "PR") return translate(locale, financeLabelKeys.profitLabel(profitLabel));
  return translate(locale, financeLabelKeys.pnl(line as never));
}

/** Значення рядка у відрізку / підсумку: факти — «Разом» стовпців; прибуток — «Факт» (правило «—»). */
function lineValue(r: { line: string; actual: string | null; columns?: { total: string | null } | undefined }): string | null {
  return r.line === "PR" ? r.actual : (r.columns?.total ?? r.actual);
}

export type PnlLineState = "actual" | "partial" | "forecast" | "missing";

const nonZero = (v: string | null | undefined): boolean => v !== null && v !== undefined && /[1-9]/.test(v);

/**
 * Стан рядка P&L у файлі (S5 R9-38): ніколи «actual», якщо в рядку є прогноз або суми незавершених замовлень.
 * PR — «Факт» прибутку: немає → forecast / missing; є попередні або неповні замовлення → partial. Інші рядки: значення
 * немає → forecast / missing; є прогноз рядка (≠ 0) або в періоді є попередні / неповні замовлення й рядок містить суми
 * замовлень (стовпці final / preliminary / incomplete) → partial; лише факти повних замовлень і витрати періоду → actual.
 */
export function pnlLineState(
  r: { line: string; actual: string | null; forecast: string | null; columns?: { final: string | null; preliminary: string | null; incomplete: string | null; total: string | null } | undefined },
  coverage: { preliminary: number; incomplete: number },
): PnlLineState {
  const nonFinal = coverage.preliminary + coverage.incomplete > 0;
  if (r.line === "PR") return r.actual === null ? (r.forecast === null ? "missing" : "forecast") : nonFinal ? "partial" : "actual";
  const value = lineValue(r);
  if (value === null) return r.forecast === null ? "missing" : "forecast";
  const ordersTouched = [r.columns?.final, r.columns?.preliminary, r.columns?.incomplete].some(nonZero);
  return nonZero(r.forecast) || (nonFinal && ordersTouched) ? "partial" : "actual";
}

async function pnlTable(ctx: Ctx, req: DatasetRequest): Promise<{ table: ExportTable<PnlExportRow>; profitLabel: "net_profit" | "profit_after_recorded_costs"; months: string[] }> {
  const pnl = await loadPnlRange(ctx, { ...req.period, currency: req.currency, granularity: req.granularity });
  const rows = partToRows(pnl.total).filter((r) => !isMachineRow(r.line));
  const bucketRows = pnl.buckets.map((b) => ({ key: b.key, rows: new Map(partToRows(b.part).map((r) => [r.line, r])) }));
  const out: PnlExportRow[] = rows.map((r) => ({
    line: r.line,
    name: lineName(r.line, pnl.profitLabel, req.locale),
    state: pnlLineState(r, pnl.total.coverage),
    actual: r.actual,
    forecast: r.forecast,
    final: r.columns?.final ?? null,
    preliminary: r.columns?.preliminary ?? null,
    incomplete: r.columns?.incomplete ?? null,
    period: r.columns?.period ?? null,
    total: r.columns?.total ?? null,
    buckets: Object.fromEntries(bucketRows.map((b) => [b.key, (() => {
      const br = b.rows.get(r.line);
      return br ? lineValue(br) : null;
    })()])),
  }));
  const columns: ExportColumn<PnlExportRow>[] = [
    col("line", "code", (r) => r.line),
    col("line_name", "text", (r) => r.name),
    col("currency", "code", () => pnl.currency),
    col("actual", "money", (r) => r.actual),
    col("forecast", "money", (r) => r.forecast),
    col("final_orders", "money", (r) => r.final),
    col("preliminary_orders", "money", (r) => r.preliminary),
    col("incomplete_orders", "money", (r) => r.incomplete),
    col("period_costs", "money", (r) => r.period),
    col("total", "money", (r) => r.total),
    col("state", "code", (r) => r.state),
    ...bucketRows.map((b) => col<PnlExportRow>(`bucket_${b.key}`, "money", (r) => r.buckets[b.key] ?? null)),
  ];
  return {
    table: { sheet: "pnl", columns, rows: out, truncated: false },
    profitLabel: pnl.profitLabel,
    months: pnl.months.filter((m) => m.source === "snapshot").map((m) => m.month),
  };
}

interface ComparisonRow {
  line: string;
  name: string;
  current: string | null;
  base: string | null;
  delta: string | null;
  deltaPct: string | null;
}

async function comparisonTable(ctx: Ctx, req: DatasetRequest): Promise<ExportTable<ComparisonRow>> {
  const baseRange = comparisonRange(req.period, req.compare);
  const [cur, base] = await Promise.all([
    loadPnlRange(ctx, { ...req.period, currency: req.currency, granularity: "month" }),
    loadPnlRange(ctx, { ...baseRange, currency: req.currency, granularity: "month" }),
  ]);
  const curRows = partToRows(cur.total).filter((r) => !isMachineRow(r.line));
  const baseRows = new Map(partToRows(base.total).map((r) => [r.line, r]));
  const baseComplete = base.total.coverage.incomplete === 0 && base.total.unconverted.length === 0;
  const rows: ComparisonRow[] = curRows.map((r) => {
    const b = baseRows.get(r.line);
    const c = lineValue(r);
    const bv = b ? lineValue(b) : null;
    return { line: r.line, name: lineName(r.line, cur.profitLabel, req.locale), current: c, base: bv, ...deltaOf(c, bv, baseComplete) };
  });
  return {
    sheet: "comparison",
    truncated: false,
    rows,
    columns: [
      col("line", "code", (r) => r.line),
      col("line_name", "text", (r) => r.name),
      col("currency", "code", () => cur.currency),
      col("period_from", "date", () => req.period.from),
      col("period_to", "date", () => req.period.to),
      col("current", "money", (r) => r.current),
      col("base_from", "date", () => baseRange.from),
      col("base_to", "date", () => baseRange.to),
      col("base", "money", (r) => r.base),
      col("delta", "money", (r) => r.delta),
      col("delta_pct", "percent", (r) => r.deltaPct),
      col("state", "code", (r) => (r.current === null || r.base === null ? "missing" : r.deltaPct === null ? "partial" : "actual")),
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Записи журналу
// ---------------------------------------------------------------------------------------------------------------

interface EntryRow {
  id: string;
  recognizedOn: string;
  originalOn: string;
  fxOn: string;
  category: string;
  amount: string;
  currency: string;
  orderNumber: string | null;
  country: string | null;
  sourceType: string;
  sourceId: string;
  key: string;
  isLate: boolean;
  isLateCompletion: boolean;
  reversesEntryId: string | null;
  conv: ConvertedAmount;
}

async function entriesTable(ctx: Ctx, req: DatasetRequest, sheet = "entries"): Promise<ExportTable<EntryRow>> {
  const raw = await ctx.db
    .select({
      id: financeEntries.id,
      recognizedOn: financeEntries.recognizedOn,
      originalOn: financeEntries.originalOn,
      fxOn: financeEntries.fxOn,
      category: financeEntries.category,
      amount: financeEntries.amount,
      currency: financeEntries.currency,
      orderNumber: orders.orderNumber,
      entryCountry: financeEntries.countryCode,
      orderCountry: orders.shipCountryCode,
      sourceType: financeEntries.sourceType,
      sourceId: financeEntries.sourceId,
      key: financeEntries.idempotencyKey,
      isLate: financeEntries.isLate,
      isLateCompletion: financeEntries.isLateCompletion,
      reversesEntryId: financeEntries.reversesEntryId,
    })
    .from(financeEntries)
    .leftJoin(orders, eq(orders.id, financeEntries.orderId))
    .where(and(eq(financeEntries.storeId, DEFAULT_STORE_ID), gte(financeEntries.recognizedOn, req.period.from), lte(financeEntries.recognizedOn, req.period.to)))
    .orderBy(asc(financeEntries.recognizedOn), asc(financeEntries.seq))
    .limit(lim(req) + 1);
  const { rows: page, truncated } = truncate(raw, lim(req));
  const book = await rateBookTs(
    ctx,
    req.currency,
    page.map((r) => ({ currency: r.currency.trim(), date: r.fxOn })),
  );
  const rows: EntryRow[] = page.map((r) => ({
    id: r.id,
    recognizedOn: r.recognizedOn,
    originalOn: r.originalOn,
    fxOn: r.fxOn,
    category: r.category,
    amount: r.amount,
    currency: r.currency.trim(),
    orderNumber: r.orderNumber ?? null,
    country: (r.entryCountry ?? r.orderCountry ?? null)?.trim().toUpperCase() || null,
    sourceType: r.sourceType,
    sourceId: r.sourceId,
    key: r.key,
    isLate: r.isLate,
    isLateCompletion: r.isLateCompletion,
    reversesEntryId: r.reversesEntryId,
    conv: book.convert(r.amount, r.currency.trim(), r.fxOn),
  }));
  const def = (c: string) => (isFinanceCategory(c) ? FINANCE_CATEGORY_DEFS[c as FinanceCategory] : null);
  return {
    sheet,
    truncated,
    rows,
    columns: [
      col("entry_id", "code", (r) => r.id),
      col("recognized_on", "date", (r) => r.recognizedOn),
      col("original_on", "date", (r) => r.originalOn),
      col("fx_on", "date", (r) => r.fxOn),
      col("category", "code", (r) => r.category),
      col("category_name", "text", (r) => (isFinanceCategory(r.category) ? translate(req.locale, financeLabelKeys.category(r.category)) : r.category)),
      col("kind", "code", (r) => def(r.category)?.kind ?? null),
      col("pnl_line", "code", (r) => def(r.category)?.line ?? null),
      col("affects_profit", "bool", (r) => (isFinanceCategory(r.category) ? (PROFIT_CATEGORIES as readonly string[]).includes(r.category) : null)),
      col("amount", "money", (r) => r.amount),
      col("currency", "code", (r) => r.currency),
      col("converted_amount", "money", (r) => r.conv.converted),
      col("reporting_currency", "code", () => req.currency),
      ...rateColumns<EntryRow>((r) => r.conv),
      col("order_number", "code", (r) => r.orderNumber),
      col("country", "code", (r) => r.country),
      col("source_type", "code", (r) => r.sourceType),
      col("source_id", "code", (r) => r.sourceId),
      col("idempotency_key", "code", (r) => r.key),
      col("is_late", "bool", (r) => r.isLate),
      col("is_late_completion", "bool", (r) => r.isLateCompletion),
      col("reverses_entry_id", "code", (r) => r.reversesEntryId),
      col("state", "code", (r) => (r.conv.converted === null ? "no_rate" : "converted")),
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------
// P&L замовлень (як «Фінанси → Замовлення», усі сторінки одним запитом)
// ---------------------------------------------------------------------------------------------------------------

const list = (values: readonly string[]) => sql.join(values.map((v) => sql`${v}`), sql`, `);
const NR_CATEGORIES = ["sales_product", "sales_shipping", "sales_other", "sales_adjustment", "sales_unknown", "refund_product", "refund_shipping", "refund_other", "refund_adjustment", "refund_unknown", "chargeback_loss"];
const REVENUE_CATEGORIES = ["sales_product", "sales_shipping", "sales_other", "sales_adjustment", "sales_unknown"];
const COLUMN_CATEGORIES = {
  cogs: ["cogs", "cogs_return", "cogs_adjustment"],
  shipping: ["shipping_cost", "return_shipping_cost"],
  fees: ["payment_fees", "platform_fees", "chargeback_fees"],
  partner: ["partner_commission"],
  packaging: ["packaging"],
  duties: ["duties_paid"],
} as const;
type OrderColumn = keyof typeof COLUMN_CATEGORIES;
const COLUMN_COMPONENT: Record<OrderColumn, OrderComponent> = { cogs: "cogs", shipping: "shipping_cost", fees: "fees", partner: "partner", packaging: "packaging", duties: "duties_paid" };

function num2(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v);
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  const [i, f = ""] = s.split(".");
  return `${i}.${f.padEnd(2, "0").slice(0, 2)}`;
}

interface OrderExportRow {
  orderNumber: string;
  recognizedOn: string | null;
  placedOn: string;
  country: string | null;
  state: string;
  profitState: string;
  needsReview: boolean;
  netRevenue: string | null;
  values: Record<OrderColumn, string | null>;
  profit: string | null;
  profitKind: "fact" | "forecast" | "no_rate" | "hidden" | "not_applicable";
  margin: string | null;
  unconverted: number;
  components: Partial<Record<OrderComponent, ComponentState>>;
  revenueCurrency: string | null;
  revenueFxOn: string | null;
  conv: ConvertedAmount | null;
}

async function ordersTable(ctx: Ctx, req: DatasetRequest): Promise<ExportTable<OrderExportRow>> {
  const { value: settings } = await getFinanceSettings(ctx);
  const currency = req.currency;
  const rateOpts = { mode: ctx.mode, fallbackDays: settings.fx.fallbackDays };
  const today = businessDate(ctx.now());
  const conv = sqlConvertAmount(sql`fe.amount`, sql`fe.currency`, sql`fe.fx_on`, currency, rateOpts);
  // Дата оплати (D-25) — те саме правило транзакцій, що рахуються, що й картка / WP4 / список (огляд S5 R2-01): тестова
  // транзакція — лише в тестовому замовленні з includeTestOrders (налаштування вже прочитано вище — без запиту).
  const paymentDateSql = sqlPaymentDate(sql`f2.order_id`, sql`o2.placed_at`, { orderTest: sql`o2.shopify_test`, includeTestOrders: settings.includeTestOrders });
  const revenueFxSql = settings.fx.rateDatePolicy === "recognition_date" ? sql`f2.recognized_on` : paymentDateSql;
  const fcDate = sql`(case when f2.recognized_on is null then ${today}::date when fc.component in ('fees', 'revenue') then ${revenueFxSql} else f2.recognized_on end)`;
  const fcConv = sqlConvertAmount(sql`fc.amount`, sql`fc.currency`, fcDate, currency, rateOpts);
  const dateExpr = sql`coalesce(f.recognized_on, (o.placed_at at time zone 'Europe/Kyiv')::date)`;
  const whereSql = sql`f.store_id = ${DEFAULT_STORE_ID} and ${dateExpr} >= ${req.period.from}::date and ${dateExpr} <= ${req.period.to}::date`;
  const colAgg = (name: OrderColumn) => {
    const cats = list(COLUMN_CATEGORIES[name]);
    return sql`sum(v) filter (where category in (${cats})) as ${sql.raw(name)},
      count(*) filter (where category in (${cats})) as ${sql.raw(`${name}_n`)},
      count(*) filter (where v is null and category in (${cats})) as ${sql.raw(`${name}_u`)}`;
  };
  const result = await ctx.db.execute(sql`
    with sel as (
      select f.order_id from order_finance f join orders o on o.id = f.order_id where ${whereSql}
    ),
    e as (
      select fe.order_id, fe.category, ${conv} as v
      from finance_entries fe join sel on sel.order_id = fe.order_id
      where fe.store_id = ${DEFAULT_STORE_ID} and fe.reverses_entry_id is null
        and not exists (select 1 from finance_entries r where r.reverses_entry_id = fe.id)
    ),
    agg as (
      select order_id,
        sum(v) filter (where category in (${list(PROFIT_CATEGORIES)})) as profit,
        count(*) filter (where v is null and category in (${list(PROFIT_CATEGORIES)})) as unconverted,
        sum(v) filter (where category in (${list(NR_CATEGORIES)})) as nr,
        count(*) filter (where category in (${list(NR_CATEGORIES)})) as nr_n,
        count(*) filter (where v is null and category in (${list(NR_CATEGORIES)})) as nr_u,
        ${sql.join((Object.keys(COLUMN_CATEGORIES) as OrderColumn[]).map(colAgg), sql`, `)}
      from e group by order_id
    ),
    fca as (
      select fc.order_id, sum(${fcConv}) as forecast, count(*) filter (where ${fcConv} is null) as forecast_unconverted
      from order_finance_forecasts fc
      join sel on sel.order_id = fc.order_id
      join order_finance f2 on f2.order_id = fc.order_id
      join orders o2 on o2.id = fc.order_id
      where fc.component <> 'revenue'
        and coalesce((f2.components -> fc.component ->> 'hasForecast')::boolean, false)
        and coalesce(f2.components -> fc.component ->> 'state', 'missing') not in ('actual', 'zero_confirmed', 'not_applicable')
      group by fc.order_id
    ),
    rev as (
      select distinct on (fe.order_id) fe.order_id, trim(fe.currency) as currency, fe.fx_on
      from finance_entries fe join sel on sel.order_id = fe.order_id
      where fe.store_id = ${DEFAULT_STORE_ID} and fe.category in (${list(REVENUE_CATEGORIES)}) and fe.reverses_entry_id is null
      order by fe.order_id, fe.seq
    )
    select f.order_id, o.order_number, f.recognized_on, (o.placed_at at time zone 'Europe/Kyiv')::date as placed_on, upper(o.ship_country_code) as country,
      f.state, f.profit_state, f.needs_review, f.components,
      agg.*, coalesce(agg.unconverted, 0) + coalesce(fca.forecast_unconverted, 0) as all_unconverted,
      rev.currency as rev_currency, rev.fx_on as rev_fx_on,
      case
        when f.state <> 'recognized' then null
        when coalesce(agg.unconverted, 0) > 0 then null
        when f.profit_state = 'final' then coalesce(agg.profit, 0)
        when f.profit_state = 'preliminary' and coalesce(fca.forecast_unconverted, 0) = 0 then coalesce(agg.profit, 0) + coalesce(fca.forecast, 0)
        else null
      end as shown_profit
    from order_finance f
    join orders o on o.id = f.order_id
    left join agg on agg.order_id = f.order_id
    left join fca on fca.order_id = f.order_id
    left join rev on rev.order_id = f.order_id
    where ${whereSql}
    order by coalesce(f.recognized_on, (o.placed_at at time zone 'Europe/Kyiv')::date) asc, o.order_number asc
    limit ${lim(req) + 1}`);
  const { rows: page, truncated } = truncate(rowsOf(result), lim(req));
  const book = await rateBookTs(
    ctx,
    currency,
    page.filter((r) => r.rev_currency && r.rev_fx_on).map((r) => ({ currency: String(r.rev_currency), date: dateOf(r.rev_fx_on)! })),
  );
  const rows: OrderExportRow[] = page.map((r) => {
    const state = String(r.state);
    const profitState = String(r.profit_state);
    const unconverted = Number(r.all_unconverted ?? 0);
    const shown = num2(r.shown_profit);
    const components = parseOrderComponents(r.components) ?? {};
    const states: Partial<Record<OrderComponent, ComponentState>> = {};
    for (const [k, v] of Object.entries(components)) if (v) states[k as OrderComponent] = v.state;
    // «0,00» — лише ВІДОМИЙ нуль (як у списку WP4): визнане, складник фактичний / «0 (підтверджено)», записів немає.
    const knownZero = (component: OrderComponent, n: unknown) => {
      const st = components[component]?.state;
      const settled = component === "revenue" ? st === "actual" || st === "partial" : st === "actual" || st === "zero_confirmed";
      return state === "recognized" && settled && Number(n ?? 0) === 0;
    };
    const amountOr = (value: unknown, n: unknown, u: unknown, component: OrderComponent) => (Number(n ?? 0) > 0 && Number(u ?? 0) === 0 ? num2(value) : knownZero(component, n) ? "0.00" : null);
    const nr = amountOr(r.nr, r.nr_n, r.nr_u, "revenue");
    const shownOr = (kind: "fact" | "forecast") => (shown !== null ? kind : unconverted > 0 ? "no_rate" : "hidden");
    const profitKind: OrderExportRow["profitKind"] =
      state !== "recognized" ? "not_applicable" : profitState === "final" ? shownOr("fact") : profitState === "preliminary" ? shownOr("forecast") : "hidden";
    const values = Object.fromEntries(
      (Object.keys(COLUMN_CATEGORIES) as OrderColumn[]).map((c) => [c, amountOr(r[c], r[`${c}_n`], r[`${c}_u`], COLUMN_COMPONENT[c])]),
    ) as Record<OrderColumn, string | null>;
    const profit = profitKind === "fact" || profitKind === "forecast" ? shown : null;
    const revCurrency = r.rev_currency ? String(r.rev_currency) : null;
    const revFx = dateOf(r.rev_fx_on);
    return {
      orderNumber: String(r.order_number),
      recognizedOn: dateOf(r.recognized_on),
      placedOn: dateOf(r.placed_on)!,
      country: r.country ? String(r.country) : null,
      state,
      profitState,
      needsReview: Boolean(r.needs_review),
      netRevenue: nr,
      values,
      profit,
      profitKind,
      margin: profit !== null && nr !== null ? marginPercent(toMinorForCurrency(profit, currency), toMinorForCurrency(nr, currency)) : null,
      unconverted,
      components: states,
      revenueCurrency: revCurrency,
      revenueFxOn: revFx,
      conv: revCurrency && revFx ? book.convert("0.00", revCurrency, revFx) : null,
    };
  });
  return {
    sheet: "orders",
    truncated,
    rows,
    columns: [
      col("order_number", "code", (r) => r.orderNumber),
      col("recognized_on", "date", (r) => r.recognizedOn),
      col("placed_on", "date", (r) => r.placedOn),
      col("country", "code", (r) => r.country),
      col("order_state", "code", (r) => r.state),
      col("profit_state", "code", (r) => r.profitState),
      col("needs_review", "bool", (r) => r.needsReview),
      col("currency", "code", () => currency),
      col("net_revenue", "money", (r) => r.netRevenue),
      col("cogs", "money", (r) => r.values.cogs),
      col("packaging", "money", (r) => r.values.packaging),
      col("shipping", "money", (r) => r.values.shipping),
      col("duties", "money", (r) => r.values.duties),
      col("fees", "money", (r) => r.values.fees),
      col("partner", "money", (r) => r.values.partner),
      col("profit", "money", (r) => r.profit),
      col("profit_kind", "code", (r) => r.profitKind),
      col("margin_pct", "percent", (r) => r.margin),
      ...ORDER_COMPONENTS.map((k) => col<OrderExportRow>(`state_${k}`, "code", (r) => r.components[k] ?? null)),
      col("unconverted_entries", "int", (r) => r.unconverted),
      col("revenue_currency", "code", (r) => r.revenueCurrency),
      col("revenue_fx_on", "date", (r) => r.revenueFxOn),
      ...rateColumns<OrderExportRow>((r) => r.conv),
      col("state", "code", (r) => (r.profitKind === "fact" ? "actual" : r.profitKind === "forecast" ? "forecast" : r.profitKind === "not_applicable" ? "not_applicable" : r.profitKind === "no_rate" ? "no_rate" : "missing")),
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Доставка (накладні) і рядки рахунків
// ---------------------------------------------------------------------------------------------------------------

/**
 * Стан накладної в наборі `shipping` (S5c; ті самі правила, що статистика доставки §7.7, `shipping-costs/stats.ts`):
 * - `no_rate` — є рядок рахунку без курсу (накладна не входить у суми);
 * - `actual` — ≥ 1 додатне нарахування delivery / additional_service / insurance / other (кредити — віднімаються);
 *   лише ці накладні мають `actual_cost` (Σ = «загальна вартість» статистики, R4-17);
 * - `credit_only` — рядки вартості є, але лише кредити: це НЕ вартість відправлення, сума — у `credit_only_amount`
 *   (= лічильник «Накладні лише з кредитом» статистики);
 * - `not_applicable` — магазин не платить за доставку (платник Recipient у розрахунку перевізника або позначка власника
 *   «Платить отримувач» / «Без витрат на доставку» — причина в `forecast_excluded_reason`): прогнозу й різниці немає (R4-10);
 * - `forecast` — є прогноз або розрахунок перевізника; `missing` — нічого.
 */
export const SHIPPING_EXPORT_STATES = ["actual", "credit_only", "not_applicable", "forecast", "missing", "no_rate"] as const;
export type ShippingExportState = (typeof SHIPPING_EXPORT_STATES)[number];

interface WaybillExportRow {
  key: string;
  source: "app" | "external";
  number: string | null;
  carrierCode: string | null;
  orderNumber: string;
  recognizedOn: string;
  country: string | null;
  weight: number | null;
  /** Чому прогнозу магазину немає (NOT_APPLICABLE_REASONS): позначка власника, інакше платник Recipient; null — платить магазин. */
  forecastExcluded: "recipient_pays" | "no_shipping_cost" | null;
  forecastBasis: string | null;
  forecastAmount: string | null;
  forecastCurrency: string | null;
  forecastConverted: string | null;
  estimateAmount: string | null;
  estimateCurrency: string | null;
  estimateConverted: string | null;
  cost: bigint;
  /** Є рядок типів вартості (delivery / additional_service / insurance / other / credit). */
  hasCostLine: boolean;
  /** Є ДОДАТНЕ нарахування delivery / additional_service / insurance / other (як `stats.ts`). */
  hasCharge: boolean;
  returns: bigint;
  storage: bigint;
  customs: bigint;
  lines: number;
  unconverted: number;
  discrepancies: number;
}

async function shippingTable(ctx: Ctx, req: DatasetRequest): Promise<ExportTable<WaybillExportRow>> {
  const db = ctx.db;
  const recognized = await db
    .select({ orderId: orderFinance.orderId, recognizedOn: orderFinance.recognizedOn, orderNumber: orders.orderNumber, country: orders.shipCountryCode, overrides: orderFinance.overrides })
    .from(orderFinance)
    .innerJoin(orders, eq(orders.id, orderFinance.orderId))
    .where(and(eq(orderFinance.storeId, DEFAULT_STORE_ID), eq(orderFinance.state, "recognized"), gte(orderFinance.recognizedOn, req.period.from), lte(orderFinance.recognizedOn, req.period.to)))
    .orderBy(asc(orderFinance.recognizedOn), asc(orderFinance.orderId));
  const byOrder = new Map(recognized.map((r) => [r.orderId, r]));
  /** Позначка власника «Платить отримувач» / «Без витрат на доставку» (як `stats.server.ts`). */
  const ownerMark = new Map(recognized.map((r) => [r.orderId, shippingOverrideOf(parseOrderOverrides(r.overrides))]));
  const ids = recognized.map((r) => r.orderId);
  const chunks = <T>(xs: readonly T[], n = 500) => Array.from({ length: Math.ceil(xs.length / n) }, (_v, i) => xs.slice(i * n, i * n + n));
  const ship: Array<{ id: string; orderId: string; status: string; number: string | null; carrier: string; weight: number | null; country: string | null }> = [];
  const ext: Array<{ id: string; orderId: string; number: string; carrier: string | null }> = [];
  const snaps: Array<{ orderId: string; key: string; basis: string; amount: string | null; currency: string | null }> = [];
  const ests: Array<{ shipmentId: string; kind: string; payer: string | null; amount: string; currency: string; capturedAt: Date }> = [];
  const entries: Array<{ orderId: string | null; category: string; amount: string; currency: string; fxOn: string; waybillKey: string | null; chargeType: string | null }> = [];
  const discs: Array<{ shipmentId: string | null; orderId: string | null }> = [];
  for (const part of chunks(ids)) {
    ship.push(
      ...(await db
        .select({
          id: shipments.id,
          orderId: shipments.orderId,
          status: shipments.status,
          number: shipments.waybillNumber,
          carrier: shipments.carrierCode,
          weight: shipments.chargeableWeightGrams,
          country: sql<string | null>`${shipments.requestSnapshot} ->> 'destinationCountry'`,
        })
        .from(shipments)
        .where(inArray(shipments.orderId, part))),
    );
    ext.push(
      ...(await db
        .select({ id: orderExternalWaybills.id, orderId: orderExternalWaybills.orderId, number: orderExternalWaybills.numberNorm, carrier: orderExternalWaybills.carrierCode })
        .from(orderExternalWaybills)
        .where(inArray(orderExternalWaybills.orderId, part))),
    );
    snaps.push(
      ...(await db
        .select({ orderId: shippingForecastSnapshots.orderId, key: shippingForecastSnapshots.waybillKey, basis: shippingForecastSnapshots.basis, amount: shippingForecastSnapshots.amount, currency: shippingForecastSnapshots.currency })
        .from(shippingForecastSnapshots)
        .where(inArray(shippingForecastSnapshots.orderId, part))),
    );
    entries.push(
      ...(await db
        .select({
          orderId: financeEntries.orderId,
          category: financeEntries.category,
          amount: financeEntries.amount,
          currency: financeEntries.currency,
          fxOn: financeEntries.fxOn,
          waybillKey: sql<string | null>`${financeEntries.details} ->> 'waybillKey'`,
          chargeType: sql<string | null>`${financeEntries.details} ->> 'chargeType'`,
        })
        .from(financeEntries)
        .where(
          and(
            eq(financeEntries.storeId, DEFAULT_STORE_ID),
            inArray(financeEntries.orderId, part),
            inArray(financeEntries.category, ["shipping_cost", "return_shipping_cost", "duties_paid"]),
            isNull(financeEntries.reversesEntryId),
            sql`not exists (select 1 from finance_entries r where r.reverses_entry_id = ${financeEntries.id})`,
          ),
        )),
    );
    discs.push(
      ...(await db
        .select({ shipmentId: financeDiscrepancies.shipmentId, orderId: financeDiscrepancies.orderId })
        .from(financeDiscrepancies)
        .where(and(eq(financeDiscrepancies.storeId, DEFAULT_STORE_ID), eq(financeDiscrepancies.status, "open"), inArray(financeDiscrepancies.orderId, part)))),
    );
  }
  const shipIds = ship.map((s) => s.id);
  for (const part of chunks(shipIds)) {
    ests.push(
      ...(await db
        .select({
          shipmentId: shipmentCostEstimates.shipmentId,
          kind: shipmentCostEstimates.kind,
          payer: shipmentCostEstimates.payer,
          amount: shipmentCostEstimates.amount,
          currency: shipmentCostEstimates.currency,
          capturedAt: shipmentCostEstimates.capturedAt,
        })
        .from(shipmentCostEstimates)
        .where(inArray(shipmentCostEstimates.shipmentId, part))
        .orderBy(asc(shipmentCostEstimates.capturedAt))),
    );
  }
  const pairs: Array<{ currency: string; date: string }> = entries.map((e) => ({ currency: e.currency.trim(), date: e.fxOn }));
  for (const s of snaps) {
    const o = byOrder.get(s.orderId);
    if (s.amount && s.currency && o?.recognizedOn) pairs.push({ currency: s.currency.trim(), date: o.recognizedOn });
  }
  for (const e of ests) {
    const s = ship.find((x) => x.id === e.shipmentId);
    const o = s ? byOrder.get(s.orderId) : undefined;
    if (o?.recognizedOn) pairs.push({ currency: e.currency.trim(), date: o.recognizedOn });
  }
  const book = await rateBookTs(ctx, req.currency, pairs);
  const waybills = new Map<string, WaybillExportRow>();
  const add = (key: string, orderId: string, source: "app" | "external", number: string | null, carrierCode: string | null, weight: number | null, country: string | null) => {
    const o = byOrder.get(orderId)!;
    const shipmentId = key.startsWith("shipment:") ? key.slice("shipment:".length) : null;
    // Платить отримувач (позначка власника або платник Recipient у розрахунку перевізника) — прогнозу магазину немає
    // (рахунку магазину за накладну не буде), як у статистиці доставки (S5 R4-10).
    const payerRecipient = shipmentId ? isRecipientPayer(ests.find((e) => e.shipmentId === shipmentId && e.kind === "carrier_reported")?.payer) : false;
    const forecastExcluded = ownerMark.get(orderId) ?? (payerRecipient ? "recipient_pays" : null);
    const snap = forecastExcluded === null ? snaps.find((s) => s.orderId === orderId && s.key === key) : undefined;
    const fc = snap && snap.basis !== "none" && snap.amount && snap.currency ? book.convert(snap.amount, snap.currency.trim(), o.recognizedOn!) : null;
    const est = shipmentId ? ests.filter((e) => e.shipmentId === shipmentId).at(-1) ?? null : null;
    const ec = est ? book.convert(est.amount, est.currency.trim(), o.recognizedOn!) : null;
    waybills.set(key, {
      key,
      source,
      number,
      carrierCode,
      orderNumber: o.orderNumber,
      recognizedOn: o.recognizedOn!,
      country: (country ?? o.country ?? null)?.trim().toUpperCase() || null,
      weight,
      forecastExcluded,
      forecastBasis: snap?.basis ?? null,
      forecastAmount: snap && snap.basis !== "none" ? snap.amount : null,
      forecastCurrency: snap && snap.basis !== "none" ? (snap.currency?.trim() ?? null) : null,
      forecastConverted: fc?.converted ?? null,
      estimateAmount: est?.amount ?? null,
      estimateCurrency: est?.currency.trim() ?? null,
      estimateConverted: ec?.converted ?? null,
      cost: 0n,
      hasCostLine: false,
      hasCharge: false,
      returns: 0n,
      storage: 0n,
      customs: 0n,
      lines: 0,
      unconverted: 0,
      discrepancies: shipmentId ? discs.filter((d) => d.shipmentId === shipmentId).length : 0,
    });
  };
  for (const s of ship) if (s.status === "created") add(`shipment:${s.id}`, s.orderId, "app", s.number, s.carrier, s.weight, s.country);
  for (const e of ext) add(`external:${e.id}`, e.orderId, "external", e.number, e.carrier, null, null);
  for (const e of entries) {
    if (!e.orderId || !e.waybillKey) continue;
    if (!waybills.has(e.waybillKey)) {
      const s = e.waybillKey.startsWith("shipment:") ? ship.find((x) => `shipment:${x.id}` === e.waybillKey) : null;
      const x = e.waybillKey.startsWith("external:") ? ext.find((y) => `external:${y.id}` === e.waybillKey) : null;
      if (!byOrder.has(e.orderId)) continue;
      add(e.waybillKey, e.orderId, s ? "app" : "external", s?.number ?? x?.number ?? null, s?.carrier ?? x?.carrier ?? null, s?.weight ?? null, s?.country ?? null);
    }
    const w = waybills.get(e.waybillKey)!;
    w.lines += 1;
    // Записи витрат від'ємні → вартість додатна (кредит — від'ємна).
    const c = book.convert(fromMinor(-toMinorForCurrency(e.amount, e.currency.trim())), e.currency.trim(), e.fxOn);
    if (c.converted === null) {
      w.unconverted += 1;
      continue;
    }
    const v = toMinorForCurrency(c.converted, req.currency);
    const type = e.chargeType ?? "other";
    if ((COST_TYPES as ReadonlySet<string>).has(type)) {
      w.cost += v;
      w.hasCostLine = true;
      if ((CHARGE_TYPES_OF_COST as ReadonlySet<string>).has(type) && v > 0n) w.hasCharge = true;
    } else if (type === "return_delivery" || type === "redirect") w.returns += v;
    else if (type === "storage") w.storage += v;
    else if (type === "customs_duty") w.customs += v;
  }
  const settings = (await getFinanceSettings(ctx)).value;
  const variance = settings.shippingVariance;
  const minVar = book.convert(variance.minAmount, variance.currency, req.period.to).converted;
  const all = [...waybills.values()].sort((a, b) => a.recognizedOn.localeCompare(b.recognizedOn) || a.key.localeCompare(b.key));
  const { rows, truncated } = truncate(all, lim(req));
  const stateOf = (r: WaybillExportRow): ShippingExportState =>
    r.unconverted > 0
      ? "no_rate"
      : r.hasCharge
        ? "actual"
        : r.hasCostLine
          ? "credit_only"
          : r.forecastExcluded !== null
            ? "not_applicable"
            : r.forecastConverted !== null || r.estimateConverted !== null
              ? "forecast"
              : "missing";
  // Фактична вартість — лише фактичної накладної; кредит без нарахування — окремим стовпцем, не від'ємною вартістю (R4-17).
  const actualOf = (r: WaybillExportRow) => (stateOf(r) === "actual" ? fromMinor(r.cost) : null);
  const deltaOfRow = (r: WaybillExportRow) => {
    const a = actualOf(r);
    return a !== null && r.forecastConverted !== null ? fromMinor(toMinorForCurrency(a, req.currency) - toMinorForCurrency(r.forecastConverted, req.currency)) : null;
  };
  return {
    sheet: "shipping",
    truncated,
    rows,
    columns: [
      col("waybill_key", "code", (r) => r.key),
      col("source", "code", (r) => r.source),
      col("waybill_number", "code", (r) => r.number),
      col("carrier_code", "code", (r) => r.carrierCode),
      col("order_number", "code", (r) => r.orderNumber),
      col("recognized_on", "date", (r) => r.recognizedOn),
      col("country", "code", (r) => r.country),
      col("chargeable_weight_g", "int", (r) => r.weight),
      col("currency", "code", () => req.currency),
      col("forecast_excluded_reason", "code", (r) => r.forecastExcluded),
      col("forecast_basis", "code", (r) => r.forecastBasis),
      col("forecast_amount", "money", (r) => r.forecastAmount),
      col("forecast_currency", "code", (r) => r.forecastCurrency),
      col("forecast_converted", "money", (r) => r.forecastConverted),
      col("carrier_estimate_amount", "money", (r) => r.estimateAmount),
      col("carrier_estimate_currency", "code", (r) => r.estimateCurrency),
      col("carrier_estimate_converted", "money", (r) => r.estimateConverted),
      col("actual_cost", "money", actualOf),
      col("credit_only_amount", "money", (r) => (stateOf(r) === "credit_only" ? fromMinor(r.cost) : null)),
      col("actual_return_delivery", "money", (r) => (r.unconverted === 0 && r.returns !== 0n ? fromMinor(r.returns) : null)),
      col("actual_storage", "money", (r) => (r.unconverted === 0 && r.storage !== 0n ? fromMinor(r.storage) : null)),
      col("actual_customs_duty", "money", (r) => (r.unconverted === 0 && r.customs !== 0n ? fromMinor(r.customs) : null)),
      col("delta_actual_minus_forecast", "money", deltaOfRow),
      col("over_threshold", "bool", (r) => {
        const d = deltaOfRow(r);
        if (d === null || r.forecastConverted === null || minVar === null) return null;
        const dm = toMinorForCurrency(d, req.currency);
        const fm = toMinorForCurrency(r.forecastConverted, req.currency);
        const abs = (x: bigint) => (x < 0n ? -x : x);
        const pct = (abs(fm) * BigInt(variance.percent) * 2n + 100n) / 200n;
        const min = toMinorForCurrency(minVar, req.currency);
        return abs(dm) > (pct > min ? pct : min);
      }),
      col("invoice_lines", "int", (r) => r.lines),
      col("unconverted_lines", "int", (r) => r.unconverted),
      col("open_discrepancies", "int", (r) => r.discrepancies),
      col("state", "code", stateOf),
    ],
  };
}

interface InvoiceLineRow {
  invoiceNumber: string;
  documentKind: string;
  invoiceStatus: string;
  invoiceDate: string | null;
  carrierCode: string;
  sheet: string;
  rowNumber: number;
  waybill: string | null;
  numberClass: string | null;
  lineKind: string;
  chargeType: string;
  serviceName: string | null;
  chargeDate: string | null;
  amount: string;
  amountExclVat: string | null;
  vatAmount: string | null;
  currency: string;
  billedWeight: number | null;
  orderNumber: string | null;
  matchStatus: string;
  matchVersion: number;
  flags: string[];
}

async function invoiceLinesTable(ctx: Ctx, req: DatasetRequest): Promise<ExportTable<InvoiceLineRow>> {
  const dateExpr = sql`coalesce(${carrierInvoiceLines.chargeDate}, ${carrierInvoices.invoiceDate}, (${carrierInvoices.importedAt} at time zone 'Europe/Kyiv')::date)`;
  const raw = await ctx.db
    .select({
      invoiceNumber: carrierInvoices.invoiceNumber,
      documentKind: carrierInvoices.documentKind,
      invoiceStatus: carrierInvoices.status,
      invoiceDate: carrierInvoices.invoiceDate,
      carrierCode: carrierInvoices.carrierCode,
      sheet: carrierInvoiceLines.sheet,
      rowNumber: carrierInvoiceLines.rowNumber,
      waybill: carrierInvoiceLines.waybillNorm,
      numberClass: carrierInvoiceLines.numberClass,
      lineKind: carrierInvoiceLines.lineKind,
      chargeType: carrierInvoiceLines.chargeType,
      serviceName: carrierInvoiceLines.serviceName,
      chargeDate: carrierInvoiceLines.chargeDate,
      amount: carrierInvoiceLines.amount,
      amountExclVat: carrierInvoiceLines.amountExclVat,
      vatAmount: carrierInvoiceLines.vatAmount,
      currency: carrierInvoiceLines.currency,
      billedWeight: carrierInvoiceLines.billedWeightGrams,
      orderNumber: orders.orderNumber,
      matchStatus: carrierInvoiceLines.matchStatus,
      matchVersion: carrierInvoiceLines.matchVersion,
      flags: carrierInvoiceLines.flags,
    })
    .from(carrierInvoiceLines)
    .innerJoin(carrierInvoices, eq(carrierInvoices.id, carrierInvoiceLines.invoiceId))
    .leftJoin(orders, eq(orders.id, carrierInvoiceLines.orderId))
    .where(and(eq(carrierInvoices.storeId, DEFAULT_STORE_ID), sql`${dateExpr} >= ${req.period.from}::date`, sql`${dateExpr} <= ${req.period.to}::date`))
    .orderBy(asc(carrierInvoices.importedAt), asc(carrierInvoices.invoiceNumber), asc(carrierInvoiceLines.sheet), asc(carrierInvoiceLines.rowNumber))
    .limit(lim(req) + 1);
  const { rows: page, truncated } = truncate(raw, lim(req));
  const rows: InvoiceLineRow[] = page.map((r) => ({ ...r, currency: r.currency.trim(), orderNumber: r.orderNumber ?? null, flags: r.flags ?? [] }));
  return {
    sheet: "invoice_lines",
    truncated,
    rows,
    columns: [
      col("invoice_number", "code", (r) => r.invoiceNumber),
      col("document_kind", "code", (r) => r.documentKind),
      col("invoice_status", "code", (r) => r.invoiceStatus),
      col("invoice_date", "date", (r) => r.invoiceDate),
      col("carrier_code", "code", (r) => r.carrierCode),
      col("sheet", "text", (r) => r.sheet),
      col("row_number", "int", (r) => r.rowNumber),
      col("waybill_number", "code", (r) => r.waybill),
      col("number_class", "code", (r) => r.numberClass),
      col("line_kind", "code", (r) => r.lineKind),
      col("charge_type", "code", (r) => r.chargeType),
      col("service_name", "text", (r) => r.serviceName),
      col("charge_date", "date", (r) => r.chargeDate),
      col("amount", "money", (r) => r.amount),
      col("amount_excl_vat", "money", (r) => r.amountExclVat),
      col("vat_amount", "money", (r) => r.vatAmount),
      col("currency", "code", (r) => r.currency),
      col("billed_weight_g", "int", (r) => r.billedWeight),
      col("order_number", "code", (r) => r.orderNumber),
      col("match_status", "code", (r) => r.matchStatus),
      col("match_version", "int", (r) => r.matchVersion),
      col("flags", "code", (r) => (r.flags.length ? r.flags.join(",") : null)),
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Витрати, партнери, курси, повернення
// ---------------------------------------------------------------------------------------------------------------

interface ExpenseRow {
  id: string;
  status: string;
  version: number;
  category: string;
  channel: string | null;
  gateway: string | null;
  carrierCode: string | null;
  expenseDate: string | null;
  periodFrom: string | null;
  periodTo: string | null;
  amount: string;
  currency: string;
  description: string | null;
  orderNumber: string | null;
  partnerId: string | null;
  coversForecast: boolean;
  separateFromForecast: boolean;
  supersedesId: string | null;
  conv: ConvertedAmount;
}

async function expensesTable(ctx: Ctx, req: DatasetRequest, sheet = "expenses"): Promise<ExportTable<ExpenseRow>> {
  const { from, to } = req.period;
  const raw = await ctx.db
    .select({
      id: financeExpenses.id,
      status: financeExpenses.status,
      version: financeExpenses.version,
      category: financeExpenses.category,
      channel: financeExpenses.channel,
      gateway: financeExpenses.gateway,
      carrierCode: financeExpenses.carrierCode,
      expenseDate: financeExpenses.expenseDate,
      periodFrom: financeExpenses.periodFrom,
      periodTo: financeExpenses.periodTo,
      amount: financeExpenses.amount,
      currency: financeExpenses.currency,
      description: financeExpenses.description,
      orderNumber: orders.orderNumber,
      partnerId: financeExpenses.partnerId,
      coversForecast: financeExpenses.coversForecast,
      separateFromForecast: financeExpenses.separateFromForecast,
      supersedesId: financeExpenses.supersedesId,
    })
    .from(financeExpenses)
    .leftJoin(orders, eq(orders.id, financeExpenses.orderId))
    .where(
      and(
        eq(financeExpenses.storeId, DEFAULT_STORE_ID),
        or(
          and(gte(financeExpenses.expenseDate, from), lte(financeExpenses.expenseDate, to)),
          and(lte(financeExpenses.periodFrom, to), gte(financeExpenses.periodTo, from)),
        ),
      ),
    )
    .orderBy(asc(sql`coalesce(${financeExpenses.expenseDate}, ${financeExpenses.periodFrom})`), asc(financeExpenses.createdAt))
    .limit(lim(req) + 1);
  const { rows: page, truncated } = truncate(raw, lim(req));
  const dateOfExpense = (r: (typeof page)[number]) => r.expenseDate ?? r.periodFrom ?? from;
  const book = await rateBookTs(
    ctx,
    req.currency,
    page.map((r) => ({ currency: r.currency.trim(), date: dateOfExpense(r) })),
  );
  const rows: ExpenseRow[] = page.map((r) => ({
    ...r,
    currency: r.currency.trim(),
    orderNumber: r.orderNumber ?? null,
    // Опис власника — вільний текст: телефони / email маскуються (privacy/notes), як у формі витрат.
    description: r.description ? maskFreeTextNote(r.description, 300) : null,
    conv: book.convert(r.amount, r.currency.trim(), dateOfExpense(r)),
  }));
  return {
    sheet,
    truncated,
    rows,
    columns: [
      col("expense_id", "code", (r) => r.id),
      col("status", "code", (r) => r.status),
      col("version", "int", (r) => r.version),
      col("category", "code", (r) => r.category),
      col("category_name", "text", (r) => (isFinanceCategory(r.category) ? translate(req.locale, financeLabelKeys.category(r.category)) : r.category)),
      col("channel", "code", (r) => r.channel),
      col("gateway", "text", (r) => r.gateway),
      col("carrier_code", "code", (r) => r.carrierCode),
      col("expense_date", "date", (r) => r.expenseDate),
      col("service_from", "date", (r) => r.periodFrom),
      col("service_to", "date", (r) => r.periodTo),
      col("amount", "money", (r) => r.amount),
      col("currency", "code", (r) => r.currency),
      col("converted_amount", "money", (r) => r.conv.converted),
      col("reporting_currency", "code", () => req.currency),
      ...rateColumns<ExpenseRow>((r) => r.conv),
      col("order_number", "code", (r) => r.orderNumber),
      col("partner_id", "code", (r) => r.partnerId),
      col("covers_forecast", "bool", (r) => r.coversForecast),
      col("separate_from_forecast", "bool", (r) => r.separateFromForecast),
      col("supersedes_id", "code", (r) => r.supersedesId),
      col("description", "text", (r) => r.description),
      col("state", "code", (r) => (r.conv.converted === null ? "no_rate" : "converted")),
    ],
  };
}

interface PartnerLedgerRow {
  partnerId: string;
  name: string;
  kind: string;
  status: string;
  codes: string;
  rateBp: number | null;
  holdDays: number;
  ordersInPeriod: number;
  currency: string | null;
  accrued: string | null;
  adjustments: string | null;
  net: string | null;
  paid: string | null;
  balance: string | null;
  payable: string | null;
  inHold: string | null;
  owes: string | null;
  expected: string | null;
}

async function partnersTable(ctx: Ctx, req: DatasetRequest): Promise<ExportTable<PartnerLedgerRow>> {
  const { partners } = await listPartners(ctx, { range: req.period, includeArchived: true });
  const rows: PartnerLedgerRow[] = [];
  for (const p of partners) {
    const base = {
      partnerId: p.id,
      name: p.displayName,
      kind: p.kind,
      status: p.status,
      codes: p.codes.filter((c) => c.active).map((c) => c.code).sort().join(","),
      rateBp: p.rateBp,
      holdDays: p.holdDays,
      ordersInPeriod: p.ordersInPeriod,
    };
    const currencies = [...new Set([...p.ledger.map((l) => l.currency), ...p.expected.map((e) => e.currency)])].sort();
    if (currencies.length === 0) {
      rows.push({ ...base, currency: null, accrued: null, adjustments: null, net: null, paid: null, balance: null, payable: null, inHold: null, owes: null, expected: null });
      continue;
    }
    for (const c of currencies) {
      const l = p.ledger.find((x) => x.currency === c);
      rows.push({
        ...base,
        currency: c,
        accrued: l?.accrued ?? null,
        adjustments: l?.adjustments ?? null,
        net: l?.net ?? null,
        paid: l?.paid ?? null,
        balance: l?.balance ?? null,
        payable: l?.payable ?? null,
        inHold: l?.inHold ?? null,
        owes: l?.owes ?? null,
        expected: p.expected.find((e) => e.currency === c)?.amount ?? null,
      });
    }
  }
  const t = truncate(rows, lim(req));
  return {
    sheet: "partners",
    truncated: t.truncated,
    rows: t.rows,
    columns: [
      col("partner_id", "code", (r) => r.partnerId),
      col("partner_name", "text", (r) => r.name),
      col("kind", "code", (r) => r.kind),
      col("status", "code", (r) => r.status),
      col("codes", "code", (r) => r.codes || null),
      col("rate_bp", "int", (r) => r.rateBp),
      col("hold_days", "int", (r) => r.holdDays),
      col("orders_in_period", "int", (r) => r.ordersInPeriod),
      col("currency", "code", (r) => r.currency),
      col("accrued", "money", (r) => r.accrued),
      col("adjustments", "money", (r) => r.adjustments),
      col("net", "money", (r) => r.net),
      col("paid", "money", (r) => r.paid),
      col("balance", "money", (r) => r.balance),
      col("payable", "money", (r) => r.payable),
      col("in_hold", "money", (r) => r.inHold),
      col("owes", "money", (r) => r.owes),
      col("expected", "money", (r) => r.expected),
      col("state", "code", (r) => (r.currency === null ? "missing" : "actual")),
    ],
  };
}

interface PerformanceRow {
  partnerId: string;
  name: string;
  codes: string;
  orders: number;
  final: number;
  preliminary: number;
  incomplete: number;
  turnover: string | null;
  netProducts: string | null;
  averageCheck: string | null;
  returnShare: string | null;
  chargebackLoss: string | null;
  commission: string | null;
  fixedFees: string | null;
  factProfitBefore: string | null;
  factProfitAfter: string | null;
  factPayback: string | null;
  forecastProfitBefore: string | null;
  forecastProfitAfter: string | null;
  forecastPayback: string | null;
  complete: boolean;
  unconverted: number;
}

async function partnerPerformanceTable(ctx: Ctx, req: DatasetRequest): Promise<ExportTable<PerformanceRow>> {
  const { partners } = await listPartners(ctx, { range: req.period, includeArchived: true });
  const rows: PerformanceRow[] = [];
  for (const p of partners) {
    const perf = await getPartnerPerformance(ctx, { partnerId: p.id, range: req.period, currency: req.currency });
    if (!perf) continue;
    const s = perf.summary;
    rows.push({
      partnerId: p.id,
      name: p.displayName,
      codes: p.codes.filter((c) => c.active).map((c) => c.code).sort().join(","),
      orders: s.orders,
      final: s.final,
      preliminary: s.preliminary,
      incomplete: s.incomplete,
      turnover: s.complete.revenue ? s.turnover : null,
      netProducts: s.complete.revenue ? s.netProducts : null,
      averageCheck: s.averageCheck,
      returnShare: s.returnShare,
      chargebackLoss: s.complete.chargeback ? s.chargebackLoss : null,
      commission: s.complete.commission ? s.commission : null,
      fixedFees: s.complete.fixedFees ? s.fixedFees : null,
      factProfitBefore: s.fact.profitBefore,
      factProfitAfter: s.fact.profitAfter,
      factPayback: s.fact.payback,
      forecastProfitBefore: s.forecast.profitBefore,
      forecastProfitAfter: s.forecast.profitAfter,
      forecastPayback: s.forecast.payback,
      complete: s.complete.revenue && s.complete.commission && s.complete.chargeback && s.complete.fixedFees,
      unconverted: perf.unconverted.reduce((a, u) => a + u.entries, 0),
    });
  }
  return {
    sheet: "partner_performance",
    truncated: false,
    rows,
    columns: [
      col("partner_id", "code", (r) => r.partnerId),
      col("partner_name", "text", (r) => r.name),
      col("codes", "code", (r) => r.codes || null),
      col("currency", "code", () => req.currency),
      col("orders", "int", (r) => r.orders),
      col("final_orders", "int", (r) => r.final),
      col("preliminary_orders", "int", (r) => r.preliminary),
      col("incomplete_orders", "int", (r) => r.incomplete),
      col("turnover", "money", (r) => r.turnover),
      col("net_products", "money", (r) => r.netProducts),
      col("average_check", "money", (r) => r.averageCheck),
      col("return_share_pct", "percent", (r) => r.returnShare),
      col("chargeback_loss", "money", (r) => r.chargebackLoss),
      col("commission", "money", (r) => r.commission),
      col("fixed_fees", "money", (r) => r.fixedFees),
      col("fact_profit_before_partner", "money", (r) => r.factProfitBefore),
      col("fact_profit_after_partner", "money", (r) => r.factProfitAfter),
      col("fact_payback", "percent", (r) => r.factPayback),
      col("forecast_profit_before_partner", "money", (r) => r.forecastProfitBefore),
      col("forecast_profit_after_partner", "money", (r) => r.forecastProfitAfter),
      col("forecast_payback", "percent", (r) => r.forecastPayback),
      col("unconverted_entries", "int", (r) => r.unconverted),
      col("state", "code", (r) => (r.unconverted > 0 ? "no_rate" : r.complete ? "actual" : "partial")),
    ],
  };
}

interface FxRow {
  id: string;
  currency: string;
  quote: string;
  date: string;
  source: string;
  rate: string;
  units: number;
  perUnit: string;
  version: number;
  current: boolean;
  setOn: string | null;
  reason: string | null;
  fetchedAt: string | null;
}

async function fxRatesTable(ctx: Ctx, req: DatasetRequest, sheet = "fx_rates"): Promise<ExportTable<FxRow>> {
  const raw = await ctx.db
    .select()
    .from(fxRates)
    .where(and(gte(fxRates.effectiveDate, req.period.from), lte(fxRates.effectiveDate, req.period.to)))
    .orderBy(asc(fxRates.currency), asc(fxRates.effectiveDate), asc(fxRates.source), asc(fxRates.version))
    .limit(lim(req) + 1);
  const { rows: page, truncated } = truncate(raw, lim(req));
  const trim = (v: string) => (v.includes(".") ? v.replace(/0+$/, "").replace(/\.$/, "") : v);
  const rows: FxRow[] = page.map((r) => ({
    id: r.id,
    currency: r.currency.trim(),
    quote: r.quoteCurrency.trim(),
    date: r.effectiveDate,
    source: r.source,
    rate: trim(r.rate),
    units: r.units,
    perUnit: trim(r.ratePerUnit),
    version: r.version,
    current: r.isCurrent,
    setOn: r.setOn,
    reason: r.reason ? maskFreeTextNote(r.reason, 300) : null,
    fetchedAt: r.fetchedAt ? r.fetchedAt.toISOString() : null,
  }));
  return {
    sheet,
    truncated,
    rows,
    columns: [
      col("rate_id", "code", (r) => r.id),
      col("currency", "code", (r) => r.currency),
      col("quote_currency", "code", (r) => r.quote),
      col("effective_date", "date", (r) => r.date),
      col("source", "code", (r) => r.source),
      col("rate", "rate", (r) => r.rate),
      col("units", "int", (r) => r.units),
      col("rate_per_unit", "rate", (r) => r.perUnit),
      col("version", "int", (r) => r.version),
      col("is_current", "bool", (r) => r.current),
      col("nbu_set_on", "date", (r) => r.setOn),
      col("reason", "text", (r) => r.reason),
      col("fetched_at", "code", (r) => r.fetchedAt),
      col("reference", "text", (r) => (r.source === "nbu" ? NBU_REFERENCE_URL : null)),
    ],
  };
}

/** Найбільше випадків, для яких експорт рахує суми (решта — стан `amounts_omitted`, без вигаданих сум). */
export const RETURNS_AMOUNT_CASES = 2_000;

interface ReturnRow {
  r: Awaited<ReturnType<typeof returnExportRows>>["rows"][number];
  amounts: Awaited<ReturnType<typeof loadReturnAmounts>> | null;
  amountsState: "actual" | "no_rate" | "omitted";
}

async function returnsTable(ctx: Ctx, req: DatasetRequest): Promise<ExportTable<ReturnRow>> {
  const { rows: cases, truncated } = await returnExportRows(ctx, req.period, lim(req));
  const rows: ReturnRow[] = [];
  for (const [i, r] of cases.entries()) {
    if (i >= RETURNS_AMOUNT_CASES) {
      rows.push({ r, amounts: null, amountsState: "omitted" });
      continue;
    }
    const amounts = await loadReturnAmounts(ctx, r.caseId, { currency: req.currency });
    const unconverted = Object.values(amounts.groups).some((g) => g.unconverted.length > 0) || amounts.returnCosts.unconverted.length > 0;
    rows.push({ r, amounts, amountsState: unconverted ? "no_rate" : "actual" });
  }
  const g = (row: ReturnRow, key: "refunds" | "returnShipping" | "returnHandling" | "cogsReturn") => (row.amounts && row.amounts.groups[key].entries > 0 ? row.amounts.groups[key].total : null);
  return {
    sheet: "returns",
    truncated,
    rows,
    columns: [
      col("case_id", "code", (x) => x.r.caseId),
      col("order_number", "code", (x) => x.r.orderNumber),
      col("kind", "code", (x) => x.r.kind),
      col("status", "code", (x) => x.r.status),
      col("reason_code", "code", (x) => x.r.reasonCode),
      col("source", "code", (x) => x.r.source),
      col("first_signal_on", "date", (x) => x.r.firstSignalOn),
      col("received_on", "date", (x) => x.r.receivedOn),
      col("closed_on", "date", (x) => x.r.closedOn),
      col("country", "code", (x) => x.r.countryCode),
      col("units", "int", (x) => x.r.units),
      col("restocked_units", "int", (x) => x.r.restockedUnits),
      col("damaged_units", "int", (x) => x.r.damagedUnits),
      col("uncertain_units", "int", (x) => x.r.uncertainUnits),
      col("awaiting_receipt", "bool", (x) => x.r.awaitingReceipt),
      col("test_order", "bool", (x) => x.r.testOrder),
      col("currency", "code", () => req.currency),
      col("refunded", "money", (x) => g(x, "refunds")),
      col("return_shipping", "money", (x) => g(x, "returnShipping")),
      col("return_handling", "money", (x) => g(x, "returnHandling")),
      col("cogs_return", "money", (x) => g(x, "cogsReturn")),
      col("return_costs", "money", (x) => (x.amounts && x.amounts.returnCosts.entries > 0 ? x.amounts.returnCosts.total : null)),
      col("state", "code", (x) => x.amountsState),
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Вкладки аналітики (лише агрегати) і вартість запасів
// ---------------------------------------------------------------------------------------------------------------

interface ProductRow {
  key: string;
  sku: string | null;
  product: string | null;
  variant: string | null;
  model: string | null;
  color: string | null;
  collections: string | null;
  orders: number;
  netRevenue: string;
  cogs: string;
  gross: string;
  margin: string | null;
  allocated: string;
  grossAfter: string;
  marginAfter: string | null;
  complete: boolean;
}

async function productsTable(ctx: Ctx, req: DatasetRequest): Promise<ExportTable<ProductRow>> {
  const r = await loadProductRanking(ctx, { ...req.period, currency: req.currency, top: lim(req), showIncomplete: true, withAllocation: true });
  // showIncomplete: true — неповні товари вже в rows/others (кожен товар рівно раз); `hidden` — лише перелік неповних
  // для сторінки (показати окремо, коли showIncomplete вимкнено), тож у файл НЕ додається (S5 R6-21: подвійний облік).
  const all = [...r.rows, ...(r.others ? [r.others] : [])];
  const t = truncate(all, lim(req));
  const rows: ProductRow[] = t.rows.map((p) => {
    const l = r.labels[p.key];
    return {
      key: p.key,
      sku: l?.sku ?? null,
      product: l?.productTitle ?? null,
      variant: l?.variantTitle ?? null,
      model: l?.model ?? null,
      color: l?.color ?? null,
      collections: l && l.collections.length ? l.collections.map((c) => c.title).join(", ") : null,
      orders: p.orders,
      netRevenue: fromMinor(p.netRevenue),
      cogs: fromMinor(p.cogs),
      gross: fromMinor(p.gross),
      margin: p.margin,
      allocated: fromMinor(p.allocatedCosts),
      grossAfter: fromMinor(p.grossAfterAllocation),
      marginAfter: p.marginAfterAllocation,
      complete: p.complete,
    };
  });
  return {
    sheet: "products",
    truncated: t.truncated,
    rows,
    columns: [
      col("variant_key", "code", (x) => x.key),
      col("sku", "code", (x) => x.sku),
      col("product", "text", (x) => x.product),
      col("variant", "text", (x) => x.variant),
      col("model", "text", (x) => x.model),
      col("color", "text", (x) => x.color),
      col("collections", "text", (x) => x.collections),
      col("currency", "code", () => r.currency),
      col("orders", "int", (x) => x.orders),
      col("net_revenue", "money", (x) => x.netRevenue),
      col("cogs", "money", (x) => x.cogs),
      col("gross_profit", "money", (x) => x.gross),
      col("margin_pct", "percent", (x) => x.margin),
      col("allocated_order_costs", "money", (x) => x.allocated),
      col("gross_after_allocation", "money", (x) => x.grossAfter),
      col("margin_after_allocation_pct", "percent", (x) => x.marginAfter),
      col("unconverted_orders", "int", () => r.unconvertedOrders),
      col("state", "code", (x) => (x.complete ? "actual" : "partial")),
    ],
  };
}

async function countriesTable(ctx: Ctx, req: DatasetRequest): Promise<ExportTable<Awaited<ReturnType<typeof loadPeriodOrders>>["countries"][number]>> {
  const r = await loadPeriodOrders(ctx, { ...req.period, currency: req.currency });
  type Row = (typeof r.countries)[number];
  return {
    sheet: "countries",
    truncated: false,
    rows: r.countries,
    columns: [
      col<Row>("country", "code", (x) => x.country),
      col<Row>("currency", "code", () => r.currency),
      col<Row>("orders", "int", (x) => x.orders),
      col<Row>("turnover", "money", (x) => (x.turnoverOrders > 0 ? fromMinor(x.turnover) : null)),
      col<Row>("turnover_orders", "int", (x) => x.turnoverOrders),
      col<Row>("average_check", "money", (x) => str(x.averageCheck)),
      col<Row>("profit_fact", "money", (x) => str(x.profitFact)),
      col<Row>("fact_orders", "int", (x) => x.factOrders),
      col<Row>("profit_forecast", "money", (x) => str(x.profitForecast)),
      col<Row>("forecast_orders", "int", (x) => x.forecastOrders),
      col<Row>("margin_pct", "percent", (x) => x.margin),
      col<Row>("average_shipping", "money", (x) => str(x.averageShipping)),
      col<Row>("shipping_orders", "int", (x) => x.shippingOrders),
      col<Row>("unconverted_orders", "int", (x) => x.unconvertedOrders),
      col<Row>("state", "code", (x) => (x.profitFact === null ? (x.profitForecast === null ? "missing" : "forecast") : x.factOrders === x.orders ? "actual" : "partial")),
    ],
  };
}

async function salesDynamicsTable(ctx: Ctx, req: DatasetRequest) {
  const r = await loadSalesDynamics(ctx, { ...req.period, granularity: req.granularity, currency: req.currency });
  type Row = (typeof r.buckets)[number];
  const table: ExportTable<Row> = {
    sheet: "sales_dynamics",
    truncated: false,
    rows: r.buckets,
    columns: [
      col<Row>("bucket", "code", (x) => x.key),
      col<Row>("bucket_from", "date", (x) => x.from),
      col<Row>("bucket_to", "date", (x) => x.to),
      col<Row>("currency", "code", () => r.currency),
      col<Row>("orders", "int", (x) => x.orders),
      col<Row>("units", "int", (x) => x.units),
      col<Row>("net_sales", "money", (x) => fromMinor(x.netSales)),
      col<Row>("unrecognized_net_sales", "money", (x) => fromMinor(x.unrecognizedNetSales)),
      col<Row>("orders_with_sales", "int", (x) => x.ordersWithSales),
      col<Row>("average_check", "money", (x) => str(x.averageCheck)),
      col<Row>("unconverted_sales", "int", () => r.unconverted),
      col<Row>("state", "code", () => (r.unconverted > 0 ? "partial" : "actual")),
    ],
  };
  return table;
}

async function logisticsTable(ctx: Ctx, req: DatasetRequest) {
  const r = await loadLogistics(ctx, { ...req.period, currency: req.currency });
  const stats = new Map(r.stats.stats.byCountry.map((c) => [c.country, c]));
  const countries = [...new Set([...r.byCountry.map((c) => c.country), ...stats.keys()])].sort();
  type Row = { country: string; l: (typeof r.byCountry)[number] | null; s: (typeof r.stats.stats.byCountry)[number] | null };
  const rows: Row[] = countries.map((c) => ({ country: c, l: r.byCountry.find((x) => x.country === c) ?? null, s: stats.get(c) ?? null }));
  const table: ExportTable<Row> = {
    sheet: "logistics",
    truncated: false,
    rows,
    columns: [
      col<Row>("country", "code", (x) => x.country),
      col<Row>("currency", "code", () => r.currency),
      col<Row>("waybills", "int", (x) => x.s?.waybills ?? null),
      col<Row>("waybills_with_actual", "int", (x) => x.s?.withActual ?? null),
      col<Row>("average_cost", "money", (x) => x.s?.averageCost ?? null),
      col<Row>("cost_per_kg", "money", (x) => x.s?.perKg ?? null),
      col<Row>("average_forecast", "money", (x) => x.s?.averageForecast ?? null),
      col<Row>("average_actual_minus_forecast", "money", (x) => x.s?.difference ?? null),
      col<Row>("average_paid_by_customer", "money", (x) => x.s?.averagePaid ?? null),
      col<Row>("tracked_shipments", "int", (x) => x.l?.tracked ?? null),
      col<Row>("delivered", "int", (x) => x.l?.delivered ?? null),
      col<Row>("delivered_pct", "percent", (x) => x.l?.deliveredPct ?? null),
      col<Row>("problem", "int", (x) => x.l?.problem ?? null),
      col<Row>("problem_pct", "percent", (x) => x.l?.problemPct ?? null),
      col<Row>("lost", "int", (x) => x.l?.lost ?? null),
      col<Row>("carrier_returned", "int", (x) => x.l?.carrierReturned ?? null),
      col<Row>("average_days", "percent", (x) => x.l?.averageDays ?? null),
      col<Row>("median_days", "percent", (x) => x.l?.medianDays ?? null),
      col<Row>("customs_delay_days", "percent", (x) => x.l?.customsDelayDays ?? null),
      col<Row>("state", "code", (x) => (x.s?.averageCost ? "actual" : x.s?.averageForecast ? "forecast" : "missing")),
    ],
  };
  return table;
}

async function automationTable(ctx: Ctx, req: DatasetRequest) {
  const a = await loadAutomationStats(ctx, req.period);
  type Row = { metric: string; value: number | string | null; kind: "int" | "percent" };
  const rows: Row[] = [
    { metric: "orders", value: a.orders, kind: "int" },
    { metric: "with_auto_fixes", value: a.withAutoFixes, kind: "int" },
    { metric: "auto_fixes_pct", value: a.autoFixesPct, kind: "percent" },
    { metric: "with_waybill", value: a.withWaybill, kind: "int" },
    { metric: "without_manual_changes", value: a.withoutManualChanges, kind: "int" },
    { metric: "without_manual_pct", value: a.withoutManualPct, kind: "percent" },
    { metric: "issues", value: a.issues, kind: "int" },
    { metric: "issues_per_100_orders", value: a.issuesPer100, kind: "percent" },
  ];
  const table: ExportTable<Row> = {
    sheet: "automation",
    truncated: false,
    rows,
    columns: [
      col<Row>("metric", "code", (x) => x.metric),
      col<Row>("period_from", "date", () => req.period.from),
      col<Row>("period_to", "date", () => req.period.to),
      col<Row>("value", "percent", (x) => (x.value === null ? null : String(x.value))),
      col<Row>("includes_test_orders", "bool", () => a.includesTestOrders),
      col<Row>("state", "code", (x) => (x.value === null ? "missing" : "actual")),
    ],
  };
  return table;
}

async function forecastTable(ctx: Ctx, req: DatasetRequest) {
  const today = businessDate(ctx.now());
  const f = await loadFinanceForecast(ctx, { currency: req.currency, asOf: today });
  type Row = { item: string; value: bigint | null };
  const n = f.result.nextMonth;
  const rows: Row[] = [
    { item: "current_month_revenue", value: f.result.currentMonthRevenue },
    { item: "next_month_revenue", value: n.revenue },
    ...Object.entries(n.variable).map(([k, v]) => ({ item: `variable.${k}`, value: v })),
    ...Object.entries(n.fixed).map(([k, v]) => ({ item: `fixed.${k}`, value: v })),
    { item: "total_costs", value: n.totalCosts },
    { item: "profit", value: n.profit },
  ];
  const table: ExportTable<Row> = {
    sheet: "forecast",
    truncated: false,
    rows,
    columns: [
      col<Row>("item", "code", (x) => x.item),
      col<Row>("currency", "code", () => f.currency),
      col<Row>("as_of", "date", () => f.asOf),
      col<Row>("forecast_month", "date", () => n.month),
      col<Row>("window_from", "date", () => f.window.from),
      col<Row>("window_to", "date", () => f.window.to),
      col<Row>("forecast_amount", "money", (x) => str(x.value)),
      col<Row>("status", "code", () => f.result.status),
      col<Row>("missing_groups", "code", () => (n.missing.length ? n.missing.join(",") : null)),
      // «Прогноз, а не факт» — окремий стан (§12.3), НІКОЛИ не факт.
      col<Row>("state", "code", (x) => (x.value === null ? "missing" : "forecast")),
    ],
  };
  return table;
}

interface StockRow {
  stockItemId: string;
  kind: string;
  sku: string | null;
  name: string | null;
  variant: string | null;
  knownQty: number;
  knownValue: string;
  averageUnit: string | null;
  unknownQty: number;
  deficitQty: number;
}

async function inventoryValuationTable(ctx: Ctx, req: DatasetRequest): Promise<ExportTable<StockRow>> {
  const today = businessDate(ctx.now());
  const date = req.period.to < today ? req.period.to : today;
  const [totals, states] = await Promise.all([inventoryValueAt(ctx, { date }), poolStatesAt(ctx.db, date)]);
  const ids = states.map((s) => s.stockItemId);
  const labels = new Map<string, { sku: string | null; name: string | null; variant: string | null }>();
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500);
    const rows = await ctx.db
      .select({ id: stockItems.id, variantSku: productVariants.sku, variantTitle: productVariants.title, productTitle: products.title, materialCode: packagingMaterials.code, materialName: packagingMaterials.name })
      .from(stockItems)
      .leftJoin(productVariants, eq(productVariants.id, stockItems.variantId))
      .leftJoin(products, eq(products.id, productVariants.productId))
      .leftJoin(packagingMaterials, eq(packagingMaterials.id, stockItems.materialId))
      .where(inArray(stockItems.id, part));
    for (const r of rows) labels.set(r.id, { sku: r.variantSku ?? r.materialCode ?? null, name: r.productTitle ?? r.materialName ?? null, variant: r.variantTitle ?? null });
  }
  const all: StockRow[] = states
    .map((s) => {
      const l = labels.get(s.stockItemId);
      const avg = s.knownQty > 0 ? s.knownValue / BigInt(s.knownQty) : null;
      return {
        stockItemId: s.stockItemId,
        kind: s.kind,
        sku: l?.sku ?? null,
        name: l?.name ?? null,
        variant: l?.variant ?? null,
        knownQty: s.knownQty,
        knownValue: fromMinor(s.knownValue),
        // Середня — довідково, округлення до копійки донизу (точна вартість — known_value).
        averageUnit: avg === null ? null : fromMinor(avg),
        unknownQty: s.unknownQty,
        deficitQty: s.deficitQty,
      };
    })
    .sort((a, b) => a.kind.localeCompare(b.kind) || (a.sku ?? "").localeCompare(b.sku ?? "") || a.stockItemId.localeCompare(b.stockItemId));
  const t = truncate(all, lim(req));
  return {
    sheet: "inventory_valuation",
    truncated: t.truncated,
    rows: t.rows,
    columns: [
      col("as_of", "date", () => date),
      col("stock_item_id", "code", (r) => r.stockItemId),
      col("kind", "code", (r) => r.kind),
      col("sku", "code", (r) => r.sku),
      col("name", "text", (r) => r.name),
      col("variant", "text", (r) => r.variant),
      col("valuation_currency", "code", () => totals.currency),
      col("known_units", "int", (r) => r.knownQty),
      col("known_value", "money", (r) => (r.knownQty > 0 || r.knownValue !== "0.00" ? r.knownValue : null)),
      col("average_unit_cost", "money", (r) => r.averageUnit),
      col("units_without_cost", "int", (r) => r.unknownQty),
      col("deficit_units", "int", (r) => r.deficitQty),
      col("state", "code", (r) => (r.unknownQty > 0 ? (r.knownQty > 0 ? "partial" : "missing") : "actual")),
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Реєстр наборів
// ---------------------------------------------------------------------------------------------------------------

export interface DatasetResult {
  tables: ExportTable<unknown>[];
  /** Назва прибутку періоду (§2.7) — для аркуша пояснень. */
  profitLabel?: "net_profit" | "profit_after_recorded_costs";
  /** Закриті місяці, взяті з остаточних знімків. */
  snapshotMonths?: string[];
}

const one = async <T>(p: Promise<ExportTable<T>>): Promise<DatasetResult> => ({ tables: [(await p) as ExportTable<unknown>] });

type Loader = (ctx: Ctx, req: DatasetRequest) => Promise<DatasetResult>;

/** Реалізації наборів (кожна назва FINANCE_EXPORT_DATASETS має рядок — перевіряє тип і тест). */
const DATASET_LOADERS: Readonly<Record<FinanceExportDataset, Loader>> = {
  pnl: async (ctx, req) => {
    const p = await pnlTable(ctx, req);
    return { tables: [p.table as ExportTable<unknown>], profitLabel: p.profitLabel, snapshotMonths: p.months };
  },
  entries: (ctx, req) => one(entriesTable(ctx, req)),
  orders: (ctx, req) => one(ordersTable(ctx, req)),
  shipping: (ctx, req) => one(shippingTable(ctx, req)),
  invoice_lines: (ctx, req) => one(invoiceLinesTable(ctx, req)),
  expenses: (ctx, req) => one(expensesTable(ctx, req)),
  partners: (ctx, req) => one(partnersTable(ctx, req)),
  partner_performance: (ctx, req) => one(partnerPerformanceTable(ctx, req)),
  fx_rates: (ctx, req) => one(fxRatesTable(ctx, req)),
  returns: (ctx, req) => one(returnsTable(ctx, req)),
  products: (ctx, req) => one(productsTable(ctx, req)),
  countries: (ctx, req) => one(countriesTable(ctx, req)),
  sales_dynamics: (ctx, req) => one(salesDynamicsTable(ctx, req)),
  logistics: (ctx, req) => one(logisticsTable(ctx, req)),
  automation: (ctx, req) => one(automationTable(ctx, req)),
  forecast: (ctx, req) => one(forecastTable(ctx, req)),
  comparison: async (ctx, req) => {
    const t = await comparisonTable(ctx, req);
    return { tables: [t as ExportTable<unknown>] };
  },
  inventory_valuation: (ctx, req) => one(inventoryValuationTable(ctx, req)),
  // Книга для бухгалтерії (XLSX): P&L + записи + витрати + курси.
  accounting: async (ctx, req) => {
    const p = await pnlTable(ctx, req);
    const [entries, expenses, rates] = await Promise.all([entriesTable(ctx, req), expensesTable(ctx, req), fxRatesTable(ctx, req)]);
    return {
      tables: [p.table, entries, expenses, rates] as ExportTable<unknown>[],
      profitLabel: p.profitLabel,
      snapshotMonths: p.months,
    };
  },
};

/** Рядки набору (сервіс власника; finance.view). */
export async function loadFinanceDataset(ctx: Ctx, dataset: FinanceExportDataset, req: DatasetRequest): Promise<DatasetResult> {
  requireFinance(ctx, "view");
  const loader = Object.hasOwn(DATASET_LOADERS, dataset) ? DATASET_LOADERS[dataset] : undefined;
  if (!loader) throw new RangeError(`dataset ${dataset}`);
  return loader(ctx, req);
}

/** Набори з реалізацією (для тесту «кожен набір FINANCE_EXPORT_DATASETS експортується»). */
export const IMPLEMENTED_FINANCE_DATASETS: readonly FinanceExportDataset[] = Object.keys(DATASET_LOADERS) as FinanceExportDataset[];

export { NBU_REFERENCE_URL };
