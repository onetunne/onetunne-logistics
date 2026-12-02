/**
 * Етап 6, WP8: дані панелі «Фінанси · Огляд» (docs/stage6-design.md §18.3, §2.3) і віджета «Головної» — СЕРВІСИ
 * ВЛАСНИКА (requireFinance("view") першим рядком). Повертають лише десяткові рядки й кількості (серіалізуються в
 * loader); кожне число — зі станом (факт / ≈ прогноз / «—» з причиною). Працівник ці сервіси не викликає: сторінки
 * перевіряють доступ (403), «Головна» — financeFieldOrNull (працівнику `finance: null`).
 */
import type { CompletenessMarker, ProfitLabel } from "~/domain/finance";
import { fromMinor } from "~/lib/decimal";
import { addDays, monthStart, resolvePreset, todayKyiv, type DateRange, type Granularity } from "~/lib/periods";
import { requireFinance } from "~/modules/finance/core/access.server";
import type { CompletenessSummary } from "~/modules/finance/core/states";
import { countOpenDiscrepancies } from "~/modules/finance/core/discrepancies.server";
import { evaluateChecklist } from "~/modules/finance/periods/checklist";
import { computeChecklistFacts, displayCurrenciesOf, listFinanceMonths, loadPeriodRow, storedChecklist, type MonthListItem } from "~/modules/finance/periods/periods.server";
import { loadFinanceSettings } from "~/modules/finance/core/settings.server";
import { listPartners } from "~/modules/partners/partners.server";
import { inventoryValueAt } from "~/modules/costing/queries.server";
import { loadPeriodOrders, loadProductRanking } from "./orders.server";
import { periodMarginGapOf, summarizePart, type FactRow, type PeriodMarginGap, type PnlPart } from "./pnl-part";
import { loadPnlRange, type PnlMonthSource, type PnlRange } from "./pnl.server";
import { loadPaidNotShipped } from "./sales.server";
import type { AnalyticsCtx } from "./rate-book.server";
import type { AnalyticsPeriod } from "./params";
import { completenessOf, deltaOf, markerOf, pnlFigures, str, type Delta, type PnlFigures } from "./views";

export interface ChartPoint {
  key: string;
  from: string;
  to: string;
  actual: string | null;
  forecast: string | null;
  compare: string | null;
  netRevenue: string;
  turnover: string;
  grossProfit: string;
  orders: number;
}

/** Рядок розбивки витрат (додатна сума витрати; null — «—»). */
export interface BreakdownItem {
  key: "cogs" | "shipping" | "duties" | "packaging" | "fees" | "refunds" | "chargebacks" | "advertising" | "partners" | "defects" | "other" | "fx" | "taxes";
  lines: FactRow[];
  actual: string;
  /** ≈ прогноз попередніх замовлень (додатна витрата) або null. */
  forecast: string | null;
  /** Частка чистої виручки (%, 1 знак) або null. */
  pctOfNetRevenue: string | null;
  /** Замовлення, де цей складник «Немає даних» (без прогнозу). */
  missingOrders: number;
  /** Замовлення, де цей складник лише ≈ прогноз (без факту; доставка — «без рахунку»), — для «немає факту (N …)», R9-37. */
  forecastOrders: number;
}

export const BREAKDOWN: ReadonlyArray<{ key: BreakdownItem["key"]; lines: FactRow[]; component?: string }> = [
  { key: "cogs", lines: ["F"], component: "cogs" },
  { key: "shipping", lines: ["G"], component: "shipping_cost" },
  { key: "duties", lines: ["H"], component: "duties_paid" },
  { key: "packaging", lines: ["I"], component: "packaging" },
  { key: "fees", lines: ["J"], component: "fees" },
  { key: "refunds", lines: ["D"] },
  { key: "chargebacks", lines: ["E", "K"] },
  { key: "advertising", lines: ["M"] },
  { key: "partners", lines: ["L"], component: "partner" },
  { key: "defects", lines: ["N"] },
  { key: "other", lines: ["O"] },
  { key: "fx", lines: ["P"] },
  { key: "taxes", lines: ["Q"] },
];

function breakdownOf(p: PnlPart): BreakdownItem[] {
  const sum = summarizePart(p);
  const nr = sum.netRevenue;
  return BREAKDOWN.map((b) => {
    const actual = -b.lines.reduce((a, l) => a + sum.row(l).total, 0n);
    const fc = b.lines.reduce((a, l) => a + ((p.forecast as Record<string, bigint | undefined>)[l] ?? 0n), 0n);
    const tenths = nr > 0n ? (2n * (actual < 0n ? -actual : actual) * 1000n + nr) / (2n * nr) : null;
    return {
      key: b.key,
      lines: b.lines,
      actual: fromMinor(actual),
      forecast: fc !== 0n ? fromMinor(-fc) : null,
      pctOfNetRevenue: tenths === null ? null : `${actual < 0n ? "-" : ""}${tenths / 10n}.${tenths % 10n}`,
      missingOrders: b.component ? ((p.missingByComponent as Record<string, number | undefined>)[b.component] ?? 0) : 0,
      forecastOrders: b.component ? ((p.forecastByComponent as Record<string, number | undefined>)[b.component] ?? 0) : 0,
    };
  });
}

function chartOf(range: PnlRange, compare: PnlRange | null): ChartPoint[] {
  return range.buckets.map((b, i) => {
    const s = summarizePart(b.part);
    const c = compare?.buckets[i];
    return {
      key: b.key,
      from: b.from,
      to: b.to,
      actual: str(s.profitFact),
      forecast: str(s.profitForecast),
      compare: c ? str(summarizePart(c.part).profitFact) : null,
      netRevenue: fromMinor(s.netRevenue),
      turnover: fromMinor(s.turnover),
      grossProfit: fromMinor(s.grossProfit.value),
      orders: s.coverage.orders,
    };
  });
}

export interface FinanceDashboardData {
  currency: string;
  displayCurrencies: string[];
  reportingCurrency: string;
  period: { from: string; to: string; granularity: Granularity };
  compareRange: DateRange | null;
  profitLabel: ProfitLabel;
  includesTestOrders: boolean;
  months: PnlMonthSource[];
  completeness: CompletenessSummary;
  marker: CompletenessMarker;
  figures: PnlFigures;
  /** Чому «Рентабельність періоду» — «—» (частка 0–89 % або причина без відсотка); null — показується значення. */
  periodMarginGap: PeriodMarginGap | null;
  compare: PnlFigures | null;
  compareComplete: boolean;
  deltas: { turnover: Delta; refunds: Delta; grossProfit: Delta; profitFact: Delta; profitForecast: Delta } | null;
  averages: {
    checkFact: string | null;
    checkFactOrders: number;
    checkOrders: number;
    checkWithEstimates: string | null;
    profitFact: string | null;
    profitFactOrders: number;
    profitForecast: string | null;
    profitForecastOrders: number;
    unconvertedOrders: number;
  };
  paidNotShipped: { orders: number; amount: string | null; unconverted: number };
  chart: ChartPoint[];
  breakdown: BreakdownItem[];
  topProducts: Array<{ key: string; label: string; sku: string | null; gross: string; margin: string | null; netRevenue: string }>;
  hiddenProducts: number;
  topCountries: Array<{ country: string; profitFact: string | null; profitForecast: string | null; orders: number; factOrders: number; margin: string | null }>;
  /** «Не розподілено» — витрати й доходи періоду (рядок рейтингу країн). */
  periodItems: string;
  attention: {
    discrepancies: number;
    criticalDiscrepancies: number;
    payoutsPending: number;
    /** Відкриті повністю минулі місяці з даними, які МОЖНА закрити: перевірено чек-листом (те саме правило, що «Місяці»). */
    closableMonths: string[];
    /**
     * Інші відкриті повністю минулі місяці з даними — «не закрито — перевірте чек-лист»: чек-лист блокує закриття (■) або
     * місяць не перевірявся на панелі (перевіряється лише CLOSABILITY_CHECKS найновіших). «Можна закрити» тут не кажемо.
     */
    unclosedMonths: string[];
    needsReview: number;
    unconverted: Array<{ currency: string; amount: string; entries: number }>;
    unknownCostUnits: number;
    lateEntries: number;
  };
}

/**
 * Скільки найновіших відкритих повністю минулих місяців панель перевіряє повним чек-листом (12 запитів на місяць —
 * loadPeriodRow + computeChecklistFacts, пункти ☐ двома згрупованими запитами з S4b; + 1 раз — налаштування). perf-pg:
 * панель «Цей місяць» — 46 без перевірок, 59 з однією, 71 з двома; «Цей рік» — 64 з двома (бюджет < 80, запас ≥ 5;
 * третя перевірка дала б 83). Решта — «не закрито — перевірте чек-лист» без перевірки: кількість запитів панелі не
 * росте з кількістю незакритих місяців (tests/stage6/analytics/perf-pg.test.ts).
 */
export const CLOSABILITY_CHECKS = 2;

/**
 * «Потребує уваги» про закриття: відкриті повністю минулі місяці з даними (найновіші першими). «Можна закрити» — ЛИШЕ
 * для місяця, перевіреного ТИМ САМИМ правилом, що сторінка «Фінанси → Місяці» й closeMonth: факти чек-листа
 * (computeChecklistFacts зі збереженими підтвердженнями місяця) → evaluateChecklist(...).canClose. Власнику ніколи не
 * кажемо «можна закрити», коли чек-лист блокує закриття (■); заблоковані й неперевірені місяці — «не закрито — перевірте
 * чек-лист» (посилання на сторінку місяця, де видно пункти ■).
 */
async function monthsToClose(ctx: AnalyticsCtx, months: readonly MonthListItem[], today: string): Promise<{ closable: string[]; unclosed: string[] }> {
  const candidates = months
    .filter((m) => m.status === "open" && m.fullyPast && (m.entries > 0 || m.orders > 0))
    .map((m) => m.month)
    .sort()
    .reverse();
  const out = { closable: [] as string[], unclosed: [] as string[] };
  if (candidates.length === 0) return out;
  const displayCurrencies = displayCurrenciesOf(await loadFinanceSettings(ctx.db));
  for (const [i, month] of candidates.entries()) {
    if (i >= CLOSABILITY_CHECKS) {
      out.unclosed.push(month);
      continue;
    }
    const row = await loadPeriodRow(ctx.db, month);
    const facts = await computeChecklistFacts(ctx.db, month, { mode: ctx.mode, today, displayCurrencies, confirmations: storedChecklist(row?.checklist).confirm });
    (evaluateChecklist(facts).canClose ? out.closable : out.unclosed).push(month);
  }
  return out;
}

export async function loadFinanceDashboard(ctx: AnalyticsCtx, input: { period: AnalyticsPeriod; currency?: string | null }): Promise<FinanceDashboardData> {
  requireFinance(ctx, "view");
  const { range, granularity, compareRange } = input.period;
  const pnl = await loadPnlRange(ctx, { ...range, currency: input.currency, granularity });
  const currency = pnl.currency;
  const cmp = compareRange ? await loadPnlRange(ctx, { ...compareRange, currency, granularity }) : null;
  const today = todayKyiv(ctx.now());
  const [orders, products, paid, disc, months, partners, stock] = await Promise.all([
    loadPeriodOrders(ctx, { ...range, currency }),
    loadProductRanking(ctx, { ...range, currency, top: 5, withAllocation: false }),
    loadPaidNotShipped(ctx, { currency }),
    countOpenDiscrepancies(ctx),
    listFinanceMonths(ctx, { count: 6 }),
    listPartners(ctx, { range }),
    inventoryValueAt(ctx, { date: today }),
  ]);
  const figures = pnlFigures(pnl.total);
  const compare = cmp ? pnlFigures(cmp.total) : null;
  const compareComplete = cmp ? cmp.total.coverage.incomplete === 0 && cmp.total.unconverted.length === 0 : false;
  const completeness = completenessOf(pnl.total, {
    staleRates: pnl.staleRates,
    openDiscrepancies: disc.total,
    unknownCostUnitsOnHand: stock.unitsWithoutCost,
    closedMonths: pnl.months.filter((m) => m.status === "closed").map((m) => m.month),
    profitLabel: pnl.profitLabel,
  });
  const sumP = summarizePart(pnl.total);
  const toClose = await monthsToClose(ctx, months, today);
  return {
    currency,
    displayCurrencies: pnl.displayCurrencies,
    reportingCurrency: pnl.reportingCurrency,
    period: { from: range.from, to: range.to, granularity },
    compareRange,
    profitLabel: pnl.profitLabel,
    includesTestOrders: pnl.includesTestOrders,
    months: pnl.months,
    completeness,
    marker: markerOf(completeness),
    figures,
    periodMarginGap: periodMarginGapOf(sumP),
    compare,
    compareComplete,
    deltas: compare
      ? {
          turnover: deltaOf(figures.turnover, compare.turnover, compareComplete),
          refunds: deltaOf(figures.refunds, compare.refunds, compareComplete),
          grossProfit: deltaOf(figures.grossProfit.value, compare.grossProfit.value, compareComplete),
          profitFact: deltaOf(figures.profitFact, compare.profitFact, compareComplete),
          profitForecast: deltaOf(figures.profitForecast, compare.profitForecast, compareComplete),
        }
      : null,
    averages: {
      checkFact: str(orders.averageCheck.fact),
      checkFactOrders: orders.averageCheck.factOrders,
      checkOrders: orders.averageCheck.orders,
      checkWithEstimates: str(orders.averageCheck.withEstimates),
      profitFact: str(orders.averageOrderProfit.fact),
      profitFactOrders: orders.averageOrderProfit.factOrders,
      profitForecast: str(orders.averageOrderProfit.forecast),
      profitForecastOrders: orders.averageOrderProfit.forecastOrders,
      unconvertedOrders: orders.averageCheck.unconvertedOrders,
    },
    paidNotShipped: { orders: paid.orders, amount: str(paid.amount), unconverted: paid.unconverted },
    chart: chartOf(pnl, cmp),
    breakdown: breakdownOf(pnl.total),
    topProducts: products.rows.map((r) => {
      const l = products.labels[r.key];
      return {
        key: r.key,
        label: [l?.productTitle, l?.variantTitle].filter(Boolean).join(" · ") || r.key.slice(0, 8),
        sku: l?.sku ?? null,
        gross: fromMinor(r.gross),
        margin: r.margin,
        netRevenue: fromMinor(r.netRevenue),
      };
    }),
    hiddenProducts: products.hidden.length,
    topCountries: orders.countries.slice(0, 5).map((c) => ({
      country: c.country,
      profitFact: str(c.profitFact),
      profitForecast: str(c.profitForecast),
      orders: c.orders,
      factOrders: c.factOrders,
      margin: c.margin,
    })),
    periodItems: fromMinor(sumP.periodItems),
    attention: {
      discrepancies: disc.total,
      criticalDiscrepancies: disc.critical,
      payoutsPending: partners.partners.filter((p) => p.ledger.some((l) => l.payable !== "0.00" && !l.payable.startsWith("-"))).length,
      closableMonths: toClose.closable,
      unclosedMonths: toClose.unclosed,
      needsReview: pnl.total.needsReview,
      unconverted: completeness.unconverted,
      unknownCostUnits: stock.unitsWithoutCost,
      lateEntries: pnl.total.lateEntries,
    },
  };
}

export interface HomeFinanceWidget {
  currency: string;
  month: DateRange;
  profitLabel: ProfitLabel;
  marker: CompletenessMarker;
  turnover: string;
  profitFact: string | null;
  profitForecast: string | null;
  coverage: { orders: number; final: number; preliminary: number };
  attention: number;
  unconverted: number;
}

/** Віджет «Головної» (§18.3): «Оборот» і «Прибуток після врахованих витрат» (Факт / ≈ Прогноз) за «Цей місяць». */
export async function loadHomeFinanceWidget(ctx: AnalyticsCtx): Promise<HomeFinanceWidget> {
  requireFinance(ctx, "view");
  const today = todayKyiv(ctx.now());
  const month = resolvePreset("thisMonth", today);
  const [pnl, disc] = await Promise.all([loadPnlRange(ctx, { ...month, granularity: "month" }), countOpenDiscrepancies(ctx)]);
  const s = summarizePart(pnl.total);
  const completeness = completenessOf(pnl.total, { profitLabel: pnl.profitLabel });
  return {
    currency: pnl.currency,
    month,
    profitLabel: pnl.profitLabel,
    marker: markerOf(completeness),
    turnover: fromMinor(s.turnover),
    profitFact: str(s.profitFact),
    profitForecast: str(s.profitForecast),
    coverage: { orders: s.coverage.orders, final: s.coverage.final, preliminary: s.coverage.preliminary },
    attention: disc.total + pnl.total.needsReview,
    unconverted: pnl.total.unconverted.reduce((a, u) => a + u.entries, 0),
  };
}

/** Перший день місяця дати (для посилань «Закрити місяць»). */
export const monthOf = (d: string) => monthStart(d);
export const dayBefore = (d: string) => addDays(d, -1);
