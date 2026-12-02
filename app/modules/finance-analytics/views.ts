/**
 * Етап 6, WP8: ЧИСТЕ перетворення агрегатів (bigint соті) у дані для сторінок, знімків і експорту — десяткові рядки,
 * відсутнє — null («—»), ніколи не 0 (F4). Повнота (§2.6, CompletenessSummary), маркер плитки, рядки P&L, порівняння.
 */
import { ORDER_COMPONENTS, type CompletenessMarker, type OrderComponent, type ProfitLabel } from "~/domain/finance";
import { fromMinor, marginPercent } from "~/lib/decimal";
import type { ReportPnlRow } from "~/modules/finance/core/contracts";
import { completenessMarker, emptyCompleteness, type CompletenessSummary } from "~/modules/finance/core/states";
import { compareValues, comparePercentPoints } from "./metrics";
import { isMachineRow, partToRows, summarizePart, type PnlPart, type PnlSummary } from "./pnl-part";

export const str = (v: bigint | null | undefined): string | null => (v === null || v === undefined ? null : fromMinor(v));

export interface PnlFigures {
  turnover: string;
  netRevenue: string;
  refunds: string;
  chargebacks: string;
  cogs: string;
  /**
   * Показник плитки «Валовий прибуток» (§2.3): лише замовлення з фактичними виручкою й собівартістю («за N з M») +
   * коригування партій періоду. НЕ рядок звіту P&L — поруч із підсумками T/NR/F не показується (R9-34).
   */
  grossProfit: { value: string; ordersValue: string; periodAdjustment: string; orders: number; margin: string | null };
  /** Рядок звіту P&L «Валовий прибуток» GP = NR + F (§2.2, «Разом» усіх стовпців) і маржа GP / NR — для стислого P&L і порівняння. */
  grossProfitLine: { value: string; margin: string | null };
  profitFact: string | null;
  profitForecast: string | null;
  factValue: string;
  forecastValue: string;
  orderMargin: { fact: string | null; forecast: string | null };
  periodMargin: { fact: string | null; factCoveragePct: number | null; forecast: string | null; forecastCoveragePct: number | null };
  notCounted: { orders: number; turnover: string; netRevenue: string };
  estimate: { orders: number; amount: string };
  coverage: { orders: number; final: number; preliminary: number; incomplete: number };
  produced: string;
  materials: string;
}

export function pnlFigures(p: PnlPart, sum: PnlSummary = summarizePart(p)): PnlFigures {
  const tot = (k: Parameters<PnlSummary["row"]>[0]) => sum.row(k).total;
  return {
    turnover: fromMinor(sum.turnover),
    netRevenue: fromMinor(sum.netRevenue),
    refunds: fromMinor(tot("D")),
    chargebacks: fromMinor(tot("E")),
    cogs: fromMinor(tot("F")),
    grossProfit: {
      value: fromMinor(sum.grossProfit.value),
      ordersValue: fromMinor(sum.grossProfit.ordersValue),
      periodAdjustment: fromMinor(sum.grossProfit.periodAdjustment),
      orders: sum.grossProfit.orders,
      margin: sum.grossProfit.margin,
    },
    grossProfitLine: { value: fromMinor(sum.totals.total.GP), margin: marginPercent(sum.totals.total.GP, sum.totals.total.NR) },
    profitFact: str(sum.profitFact),
    profitForecast: str(sum.profitForecast),
    factValue: fromMinor(sum.factValue),
    forecastValue: fromMinor(sum.forecastValue),
    orderMargin: sum.orderMargin,
    periodMargin: sum.periodMargin,
    notCounted: { orders: sum.notCounted.orders, turnover: fromMinor(sum.notCounted.turnover), netRevenue: fromMinor(sum.notCounted.netRevenue) },
    estimate: { orders: sum.estimate.orders, amount: fromMinor(sum.estimate.amount) },
    coverage: sum.coverage,
    produced: fromMinor(tot("memo_produced")),
    materials: fromMinor(tot("memo_materials")),
  };
}

/** Рядки звіту P&L для показу (без машинних рядків). */
export function pnlRows(p: PnlPart): ReportPnlRow[] {
  return partToRows(p).filter((r) => !isMachineRow(r.line));
}

export interface CompletenessExtras {
  open?: number;
  excluded?: number;
  staleRates?: number;
  openDiscrepancies?: number;
  unknownCostUnitsOnHand?: number;
  closedMonths?: readonly string[];
  profitLabel?: ProfitLabel;
}

/** Об'єкт повноти §2.6 з частини (+ лічильники поточного стану). */
export function completenessOf(p: PnlPart, extras: CompletenessExtras = {}): CompletenessSummary {
  const c = emptyCompleteness();
  c.orders = p.coverage.orders;
  c.final = p.coverage.final;
  c.preliminary = p.coverage.preliminary;
  c.incomplete = p.coverage.incomplete;
  c.open = extras.open ?? 0;
  c.excluded = extras.excluded ?? 0;
  for (const k of ORDER_COMPONENTS) {
    if (p.missingByComponent[k]) c.missingByComponent[k] = p.missingByComponent[k];
    if (p.forecastByComponent[k]) c.forecastByComponent[k] = p.forecastByComponent[k];
  }
  c.needsReview = p.needsReview;
  c.unconverted = p.unconverted.map((u) => ({ currency: u.currency, amount: fromMinor(u.amount), entries: u.entries }));
  c.staleRates = extras.staleRates ?? 0;
  c.openDiscrepancies = extras.openDiscrepancies ?? 0;
  c.unknownCostUnitsOnHand = extras.unknownCostUnitsOnHand ?? 0;
  c.lateEntries = p.lateEntries;
  c.closedMonths = [...(extras.closedMonths ?? [])].sort();
  c.netProfitEligible = extras.profitLabel === "net_profit";
  return c;
}

export function markerOf(c: CompletenessSummary): CompletenessMarker {
  return completenessMarker(c);
}

export interface Delta {
  delta: string | null;
  deltaPct: string | null;
}

/** Δ і Δ % двох сум (рядки); база неповна (є неповні замовлення) — Δ % «—» (§12.1). */
export function deltaOf(current: string | null, base: string | null, baseComplete = true): Delta {
  const toB = (v: string | null) => (v === null ? null : BigInt(v.replace(".", "")));
  const d = compareValues(toB(current), toB(base), baseComplete);
  return { delta: str(d.delta), deltaPct: d.deltaPct };
}

export function deltaPointsOf(current: string | null, base: string | null): string | null {
  return comparePercentPoints(current, base);
}

/** Складники з причинами «Чого бракує» (кількість замовлень). */
export function missingList(c: CompletenessSummary): Array<{ component: OrderComponent; count: number }> {
  return ORDER_COMPONENTS.flatMap((k) => (c.missingByComponent[k] ? [{ component: k, count: c.missingByComponent[k]! }] : []));
}
