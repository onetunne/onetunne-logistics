/**
 * Етап 6, WP8: ЧИСТА модель звіту «Прибутки і збитки» (docs/stage6-design.md §2.2, §2.3, §2.6, §2.7, §3.4, I15).
 *
 * `PnlPart` — АДИТИВНИЙ агрегат журналу за відрізок (день, місяць, відрізок графіка) у валюті звітності, ЦІЛІ СОТІ
 * (bigint; для валют з 0 знаками — кратні 100): факти за стовпцями повноти (§2.6: «Остаточні», «Попередні», «Без
 * повних даних», «Витрати періоду») і рядками P&L / довідковими / підрядками, прогнози (≈) попередніх замовлень за
 * рядками, «Оцінка» виручки, база валового прибутку, покриття («за N з M») і причини неповноти, записи без курсу (у
 * початковій валюті, окремо — НІКОЛИ не в сумах і не 0). Частини складаються (`addParts`): закриті місяці — з денних
 * рядків свого остаточного знімка, відкриті — наживо (I15: підсумок діапазону = Σ його місяців).
 *
 * `summarizePart` виводить показники за правилами §2.6 (повтор тлумачень еталонної моделі WP12a, tests/stage6/reference):
 *  - стовпець запису — стан ЙОГО замовлення (final / preliminary / incomplete), записи без замовлення й записи
 *    замовлень closed_unrecognized / excluded / open — «Витрати періоду»;
 *  - «Факт» прибутку = Σ остаточних + Σ періоду; «—» (null), якщо в періоді є замовлення, але жодне не остаточне;
 *  - «≈ Прогноз» = Факт + Σ (записи + прогнози, що рахуються) попередніх; «—», якщо немає ні остаточних, ні попередніх;
 *  - рентабельність замовлень — прибуток / NR тих самих замовлень; рентабельність періоду — лише якщо NR набору ≥ 90 %
 *    NR усіх визнаних (PERIOD_MARGIN_MIN_COVERAGE), інакше «—» з покриттям у %;
 *  - валовий прибуток — замовлення з фактичними виручкою й собівартістю + коригування партій періоду (без order_id).
 *
 * Серіалізація в рядки ReportData (`partToRows` / `partFromRows`) — формат знімків (buildReportData → знімки закриття
 * місяця WP6, WP10): рядки P&L (A…Q, довідкові, підрядки, T/NR/GP/PR) і машинні рядки з префіксом `x:` (покриття,
 * валова база, «Оцінка», причини, без курсу). Машинні рядки НЕ показуються як рядки звіту (isMachineRow).
 */
import {
  FINANCE_CATEGORY_DEFS,
  ORDER_COMPONENTS,
  PERIOD_MARGIN_MIN_COVERAGE,
  PNL_LINES,
  PNL_MEMO_LINES,
  type FinanceCategory,
  type OrderComponent,
  type PnlLine,
  type PnlMemoLine,
} from "~/domain/finance";
import { fromMinor, marginPercent, toMinor } from "~/lib/decimal";
import type { ReportPnlRow } from "~/modules/finance/core/contracts";

export const PNL_COLUMNS = ["final", "preliminary", "incomplete", "period"] as const;
export type PnlColumn = (typeof PNL_COLUMNS)[number];

/** Адитивні підрядки (сумуються з записів): знижки за типом рядка, коригування партій періоду, обробка повернень. */
export const ADDITIVE_SUBLINES = ["discounts_product", "discounts_shipping", "batch_cost_adjustments", "return_handling"] as const;
export type AdditiveSubline = (typeof ADDITIVE_SUBLINES)[number];

/** Ключ рядка фактів частини. */
export type FactRow = PnlLine | PnlMemoLine | AdditiveSubline;
export const FACT_ROWS: readonly FactRow[] = [...PNL_LINES, ...PNL_MEMO_LINES, ...ADDITIVE_SUBLINES];

/** Рядки звіту, що виводяться з фактів (не адитивні окремо, але обчислюються з адитивних). */
export const DERIVED_ROWS = ["T", "NR", "GP", "PR", "gross_product_sales", "gross_shipping", "profit_from_orders", "period_items"] as const;
export type DerivedRow = (typeof DERIVED_ROWS)[number];

/** Складник замовлення → рядок P&L його прогнозу (виручка в «≈ Прогноз» не входить — isForecastCounted). */
export const COMPONENT_LINE: Readonly<Record<Exclude<OrderComponent, "revenue">, PnlLine>> = {
  cogs: "F",
  packaging: "I",
  shipping_cost: "G",
  fees: "J",
  partner: "L",
  duties_paid: "H",
};

export interface UnconvertedSum {
  currency: string;
  /** Σ у початковій валюті, соті. */
  amount: bigint;
  entries: number;
}

export interface PnlPart {
  facts: Record<PnlColumn, Partial<Record<FactRow, bigint>>>;
  /** Прогнози (≈), що рахуються, попередніх замовлень — за рядком P&L. */
  forecast: Partial<Record<PnlLine, bigint>>;
  forecastRows: number;
  /** «Оцінка» виручки (order_snapshot) визнаних замовлень — окремо, ніколи не у факті. */
  estimate: { orders: number; amount: bigint };
  /** База валового прибутку: замовлення з фактичними виручкою й собівартістю (NR + собівартість, NR, кількість). */
  gp: { value: bigint; nr: bigint; orders: number };
  /** Покриття: замовлення з записами, що впливають на прибуток (без стовпця періоду). */
  coverage: { orders: number; final: number; preliminary: number; incomplete: number };
  missingByComponent: Partial<Record<OrderComponent, number>>;
  forecastByComponent: Partial<Record<OrderComponent, number>>;
  needsReview: number;
  lateEntries: number;
  /** Сконвертовані записи (кількість). */
  entries: number;
  unconverted: UnconvertedSum[];
}

export function emptyPart(): PnlPart {
  return {
    facts: { final: {}, preliminary: {}, incomplete: {}, period: {} },
    forecast: {},
    forecastRows: 0,
    estimate: { orders: 0, amount: 0n },
    gp: { value: 0n, nr: 0n, orders: 0 },
    coverage: { orders: 0, final: 0, preliminary: 0, incomplete: 0 },
    missingByComponent: {},
    forecastByComponent: {},
    needsReview: 0,
    lateEntries: 0,
    entries: 0,
    unconverted: [],
  };
}

const add = <K extends string>(rec: Partial<Record<K, bigint>>, k: K, v: bigint) => {
  if (v === 0n && rec[k] === undefined) return;
  rec[k] = (rec[k] ?? 0n) + v;
};
const addN = <K extends string>(rec: Partial<Record<K, number>>, k: K, v: number) => {
  if (v === 0) return;
  rec[k] = (rec[k] ?? 0) + v;
};

/** Рядки фактів, у які входить запис категорії (рядок P&L / довідковий + адитивні підрядки). */
export function factRowsOf(category: FinanceCategory, sub: { lineType?: string | null; withoutOrder?: boolean }): FactRow[] {
  const rows: FactRow[] = [FINANCE_CATEGORY_DEFS[category].line];
  if (category === "discount_memo") {
    if (sub.lineType === "PRODUCT") rows.push("discounts_product");
    else if (sub.lineType === "SHIPPING") rows.push("discounts_shipping");
  }
  if (category === "cogs_adjustment" && sub.withoutOrder) rows.push("batch_cost_adjustments");
  if (category === "return_handling") rows.push("return_handling");
  return rows;
}

/** Додає сконвертовану суму запису (соті) до частини. */
export function addEntry(part: PnlPart, column: PnlColumn, category: FinanceCategory, value: bigint, sub: { lineType?: string | null; withoutOrder?: boolean } = {}): void {
  for (const r of factRowsOf(category, sub)) add(part.facts[column], r, value);
}

export function addUnconverted(list: UnconvertedSum[], currency: string, amount: bigint, entries: number): void {
  const found = list.find((u) => u.currency === currency);
  if (found) {
    found.amount += amount;
    found.entries += entries;
  } else list.push({ currency, amount, entries });
  list.sort((a, b) => (a.currency < b.currency ? -1 : a.currency > b.currency ? 1 : 0));
}

/** Сума частин (адитивно; лічильники покриття — сумою частин, як у моделі для діапазонів). */
export function addParts(parts: readonly PnlPart[]): PnlPart {
  const out = emptyPart();
  for (const p of parts) {
    for (const c of PNL_COLUMNS) for (const [k, v] of Object.entries(p.facts[c]) as Array<[FactRow, bigint]>) add(out.facts[c], k, v);
    for (const [k, v] of Object.entries(p.forecast) as Array<[PnlLine, bigint]>) add(out.forecast, k, v);
    out.forecastRows += p.forecastRows;
    out.estimate.orders += p.estimate.orders;
    out.estimate.amount += p.estimate.amount;
    out.gp.value += p.gp.value;
    out.gp.nr += p.gp.nr;
    out.gp.orders += p.gp.orders;
    out.coverage.orders += p.coverage.orders;
    out.coverage.final += p.coverage.final;
    out.coverage.preliminary += p.coverage.preliminary;
    out.coverage.incomplete += p.coverage.incomplete;
    for (const [k, v] of Object.entries(p.missingByComponent) as Array<[OrderComponent, number]>) addN(out.missingByComponent, k, v);
    for (const [k, v] of Object.entries(p.forecastByComponent) as Array<[OrderComponent, number]>) addN(out.forecastByComponent, k, v);
    out.needsReview += p.needsReview;
    out.lateEntries += p.lateEntries;
    out.entries += p.entries;
    for (const u of p.unconverted) addUnconverted(out.unconverted, u.currency, u.amount, u.entries);
  }
  return out;
}

/**
 * Лічильники замовлень (покриття, база валового прибутку, причини, «Оцінка», розгляд) з `counts` поверх сум `money`:
 * для живого діапазону з кількох місяців — точні (distinct) лічильники всього діапазону замість суми місяців.
 */
export function withCounts(money: PnlPart, counts: PnlPart): PnlPart {
  return {
    ...money,
    estimate: { orders: counts.estimate.orders, amount: money.estimate.amount },
    gp: { ...money.gp, orders: counts.gp.orders },
    coverage: { ...counts.coverage },
    missingByComponent: { ...counts.missingByComponent },
    forecastByComponent: { ...counts.forecastByComponent },
    needsReview: counts.needsReview,
  };
}

/** Чи має частина хоч якісь дані (факти, прогнози, «Оцінку», без курсу). */
export function isEmptyPart(p: PnlPart): boolean {
  return (
    p.entries === 0 &&
    p.forecastRows === 0 &&
    p.estimate.orders === 0 &&
    p.unconverted.length === 0 &&
    PNL_COLUMNS.every((c) => Object.values(p.facts[c]).every((v) => v === 0n))
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Показники
// ---------------------------------------------------------------------------------------------------------------

export interface ColumnTotals {
  T: bigint;
  NR: bigint;
  GP: bigint;
  PR: bigint;
}

export interface PnlSummary {
  /** Факти рядка за стовпцями й разом. */
  row: (key: FactRow) => Record<PnlColumn | "total", bigint>;
  /** Підсумки за стовпцями (лише факти). */
  totals: Record<PnlColumn | "total", ColumnTotals>;
  /** Прогноз (≈) попередніх замовлень за рядком і разом. */
  forecastOf: (line: PnlLine) => bigint;
  forecastTotal: bigint;
  turnover: bigint;
  netRevenue: bigint;
  /** «Факт» прибутку (null — «—»: є замовлення, жодне не остаточне). */
  profitFact: bigint | null;
  /** «≈ Прогноз» (null — «—»). */
  profitForecast: bigint | null;
  /** Адитивні суми до правила «—» (діапазони, денні рядки). */
  factValue: bigint;
  forecastValue: bigint;
  grossProfit: { value: bigint; ordersValue: bigint; periodAdjustment: bigint; orders: number; margin: string | null };
  orderMargin: { fact: string | null; forecast: string | null };
  periodMargin: { fact: string | null; factCoveragePct: number | null; forecast: string | null; forecastCoveragePct: number | null };
  notCounted: { orders: number; turnover: bigint; netRevenue: bigint };
  estimate: { orders: number; amount: bigint };
  coverage: PnlPart["coverage"];
  /** У т.ч. прибуток із замовлень (визнані) і витрати й доходи періоду. */
  profitFromOrders: bigint;
  periodItems: bigint;
}

const T_ROWS: readonly PnlLine[] = ["A", "B", "C"];
const NR_ROWS: readonly PnlLine[] = ["A", "B", "C", "D", "E"];

function columnTotals(facts: Partial<Record<FactRow, bigint>>): ColumnTotals {
  const v = (k: FactRow) => facts[k] ?? 0n;
  const T = T_ROWS.reduce((a, k) => a + v(k), 0n);
  const NR = NR_ROWS.reduce((a, k) => a + v(k), 0n);
  const GP = NR + v("F");
  const PR = PNL_LINES.reduce((a, k) => a + v(k), 0n);
  return { T, NR, GP, PR };
}

/** Відсоток покриття, ціле (половина від нуля); база ≤ 0 → null. */
export function coveragePercent(part: bigint, all: bigint): number | null {
  if (all <= 0n) return null;
  const n = part * 100n;
  const q = (2n * (n < 0n ? -n : n) + all) / (2n * all);
  return Number(n < 0n ? -q : q);
}

/** Чи покриває частина NR ≥ 90 % усього NR (поріг §2.6). */
export function coversPeriodMargin(part: bigint, all: bigint): boolean {
  return all > 0n && part * 100n >= all * BigInt(PERIOD_MARGIN_MIN_COVERAGE);
}

/**
 * Чому «Рентабельність періоду» — «—» (§2.6) — для тексту власнику. `share` — частка NR остаточних замовлень у NR усіх
 * визнаних, ціле 0–89 (не «90 %» поряд із «потрібно ≥ 90 %»: округлення 89,5–89,99 % показується як 89). Частку не
 * виразити — без відсотка: NR остаточних < 0 або > NR усіх (`partial`: «прибуток відомий не для всієї виручки»), NR усіх
 * ≤ 0 (`no_revenue`). Ніколи не від'ємний і не > 100 % відсоток. null — поріг досягнуто. Правило ≥ 90 % і суми не змінює
 * (factCoveragePct знімків і експорту — як було).
 */
export type PeriodMarginGap = { kind: "share"; pct: number } | { kind: "partial" } | { kind: "no_revenue" };

export function periodMarginGap(part: bigint, all: bigint): PeriodMarginGap | null {
  if (all <= 0n) return { kind: "no_revenue" };
  if (part < 0n || part > all) return { kind: "partial" };
  if (coversPeriodMargin(part, all)) return null;
  return { kind: "share", pct: Math.min(coveragePercent(part, all) ?? 0, PERIOD_MARGIN_MIN_COVERAGE - 1) };
}

/** Причина «—» рентабельності періоду підсумку (null — показується значення); «—» без причини стає `partial`. */
export function periodMarginGapOf(sum: Pick<PnlSummary, "periodMargin" | "totals">): PeriodMarginGap | null {
  if (sum.periodMargin.fact !== null) return null;
  const t = sum.totals;
  return periodMarginGap(t.final.NR, t.final.NR + t.preliminary.NR + t.incomplete.NR) ?? { kind: "partial" };
}

export function summarizePart(p: PnlPart): PnlSummary {
  const totals = {
    final: columnTotals(p.facts.final),
    preliminary: columnTotals(p.facts.preliminary),
    incomplete: columnTotals(p.facts.incomplete),
    period: columnTotals(p.facts.period),
  } as Record<PnlColumn | "total", ColumnTotals>;
  totals.total = PNL_COLUMNS.reduce<ColumnTotals>(
    (a, c) => ({ T: a.T + totals[c].T, NR: a.NR + totals[c].NR, GP: a.GP + totals[c].GP, PR: a.PR + totals[c].PR }),
    { T: 0n, NR: 0n, GP: 0n, PR: 0n },
  );
  const row = (key: FactRow) => {
    const r = { final: p.facts.final[key] ?? 0n, preliminary: p.facts.preliminary[key] ?? 0n, incomplete: p.facts.incomplete[key] ?? 0n, period: p.facts.period[key] ?? 0n, total: 0n };
    r.total = r.final + r.preliminary + r.incomplete + r.period;
    return r;
  };
  const forecastTotal = PNL_LINES.reduce((a, k) => a + (p.forecast[k] ?? 0n), 0n);
  const { orders, final, preliminary, incomplete } = p.coverage;
  const factValue = totals.final.PR + totals.period.PR;
  const forecastValue = factValue + totals.preliminary.PR + forecastTotal;
  const profitFact = orders > 0 && final === 0 ? null : factValue;
  const profitForecast = orders > 0 && final + preliminary === 0 ? null : forecastValue;
  const allNr = totals.final.NR + totals.preliminary.NR + totals.incomplete.NR;
  const factNr = totals.final.NR;
  const fcNr = totals.final.NR + totals.preliminary.NR;
  const periodAdjustment = row("batch_cost_adjustments").total;
  return {
    row,
    totals,
    forecastOf: (line) => p.forecast[line] ?? 0n,
    forecastTotal,
    turnover: totals.total.T,
    netRevenue: totals.total.NR,
    profitFact,
    profitForecast,
    factValue,
    forecastValue,
    grossProfit: {
      value: p.gp.value + periodAdjustment,
      ordersValue: p.gp.value,
      periodAdjustment,
      orders: p.gp.orders,
      margin: marginPercent(p.gp.value, p.gp.nr),
    },
    orderMargin: {
      fact: final > 0 ? marginPercent(totals.final.PR, totals.final.NR) : null,
      forecast: final + preliminary > 0 ? marginPercent(totals.final.PR + totals.preliminary.PR + forecastTotal, fcNr) : null,
    },
    periodMargin: {
      fact: profitFact !== null && coversPeriodMargin(factNr, allNr) ? marginPercent(profitFact, factNr) : null,
      factCoveragePct: coveragePercent(factNr, allNr),
      forecast: profitForecast !== null && coversPeriodMargin(fcNr, allNr) ? marginPercent(profitForecast, fcNr) : null,
      forecastCoveragePct: coveragePercent(fcNr, allNr),
    },
    notCounted: { orders: incomplete, turnover: totals.incomplete.T, netRevenue: totals.incomplete.NR },
    estimate: { ...p.estimate },
    coverage: { ...p.coverage },
    profitFromOrders: totals.final.PR + totals.preliminary.PR + totals.incomplete.PR,
    periodItems: totals.period.PR,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Рядки звіту (знімки, експорт, сторінка P&L)
// ---------------------------------------------------------------------------------------------------------------

/** Порядок рядків звіту P&L (§2.2) для показу й знімків. */
export const REPORT_ROW_ORDER: readonly (FactRow | DerivedRow)[] = [
  "A",
  "discounts_product",
  "gross_product_sales",
  "B",
  "discounts_shipping",
  "gross_shipping",
  "C",
  "T",
  "D",
  "E",
  "NR",
  "F",
  "batch_cost_adjustments",
  "GP",
  "G",
  "H",
  "I",
  "J",
  "K",
  "L",
  "M",
  "N",
  "O",
  "return_handling",
  "P",
  "Q",
  "PR",
  "profit_from_orders",
  "period_items",
  ...PNL_MEMO_LINES,
];

const MACHINE_PREFIX = "x:";
export function isMachineRow(line: string): boolean {
  return line.startsWith(MACHINE_PREFIX);
}

const s = (v: bigint) => fromMinor(v);
const sOrNull = (v: bigint | null) => (v === null ? null : fromMinor(v));

function columnsOf(r: Record<PnlColumn | "total", bigint>): NonNullable<ReportPnlRow["columns"]> {
  return { final: s(r.final), preliminary: s(r.preliminary), incomplete: s(r.incomplete), period: s(r.period), total: s(r.total) };
}

/**
 * Рядки звіту частини. Рядок факту: `actual` = Σ фактів (усі стовпці, «Разом»), `forecast` = прогноз попередніх
 * замовлень цього рядка (null — немає), `columns` — факти за стовпцями. Рядок PR: `actual` — «Факт» прибутку (з правилом
 * «—»), `forecast` — «≈ Прогноз»; стовпці «Без повних даних» і «Разом» — «—» (§2.6). Машинні рядки — для складання
 * частин (діапазони з закритими місяцями) і не показуються. `compact` — без нульових рядків (денні рядки знімка).
 */
export function partToRows(p: PnlPart, opts: { compact?: boolean } = {}): ReportPnlRow[] {
  const sum = summarizePart(p);
  const out: ReportPnlRow[] = [];
  const zero = (r: Record<PnlColumn | "total", bigint>) => PNL_COLUMNS.every((c) => r[c] === 0n);
  const derivedRow = (key: DerivedRow): Record<PnlColumn | "total", bigint> => {
    const pick = (f: (t: ColumnTotals) => bigint) => {
      const r = { final: f(sum.totals.final), preliminary: f(sum.totals.preliminary), incomplete: f(sum.totals.incomplete), period: f(sum.totals.period), total: 0n };
      r.total = r.final + r.preliminary + r.incomplete + r.period;
      return r;
    };
    const plus = (a: Record<PnlColumn | "total", bigint>, b: Record<PnlColumn | "total", bigint>) => ({
      final: a.final + b.final,
      preliminary: a.preliminary + b.preliminary,
      incomplete: a.incomplete + b.incomplete,
      period: a.period + b.period,
      total: a.total + b.total,
    });
    switch (key) {
      case "T":
        return pick((t) => t.T);
      case "NR":
        return pick((t) => t.NR);
      case "GP":
        return pick((t) => t.GP);
      case "PR":
        return pick((t) => t.PR);
      case "gross_product_sales":
        return plus(sum.row("A"), sum.row("discounts_product"));
      case "gross_shipping":
        return plus(sum.row("B"), sum.row("discounts_shipping"));
      case "profit_from_orders": {
        const r = pick((t) => t.PR);
        return { ...r, period: 0n, total: r.final + r.preliminary + r.incomplete };
      }
      case "period_items": {
        const r = pick((t) => t.PR);
        return { final: 0n, preliminary: 0n, incomplete: 0n, period: r.period, total: r.period };
      }
    }
  };
  const forecastOfRow = (key: FactRow | DerivedRow): bigint | null => {
    if ((PNL_LINES as readonly string[]).includes(key)) {
      const f = p.forecast[key as PnlLine];
      return f === undefined ? null : f;
    }
    return null;
  };
  for (const key of REPORT_ROW_ORDER) {
    if (key === "PR") {
      const r = derivedRow("PR");
      out.push({
        line: "PR",
        actual: sOrNull(sum.profitFact),
        forecast: sOrNull(sum.profitForecast),
        columns: { final: s(r.final), preliminary: s(r.preliminary + sum.forecastTotal), incomplete: null, period: s(r.period), total: null },
      });
      continue;
    }
    const isDerived = (DERIVED_ROWS as readonly string[]).includes(key);
    const r = isDerived ? derivedRow(key as DerivedRow) : sum.row(key as FactRow);
    const f = forecastOfRow(key);
    if (opts.compact && zero(r) && (f === null || f === 0n)) continue;
    out.push({ line: key, actual: s(r.total), forecast: f === null ? null : s(f), columns: columnsOf(r) });
  }
  // Машинні рядки (лічильники — цілі рядком у `actual`).
  const m = (line: string, actual: string | null, forecast: string | null = null) => out.push({ line: `${MACHINE_PREFIX}${line}`, actual, forecast });
  const n = (v: number) => String(v);
  const pushCount = (line: string, v: number) => {
    if (!opts.compact || v !== 0) m(line, n(v));
  };
  pushCount("forecastRows", p.forecastRows);
  if (!opts.compact || p.estimate.orders !== 0 || p.estimate.amount !== 0n) {
    m("estimate.amount", s(p.estimate.amount));
    m("estimate.orders", n(p.estimate.orders));
  }
  if (!opts.compact || p.gp.orders !== 0 || p.gp.value !== 0n || p.gp.nr !== 0n) {
    m("gp.value", s(p.gp.value));
    m("gp.nr", s(p.gp.nr));
    m("gp.orders", n(p.gp.orders));
  }
  pushCount("cov.orders", p.coverage.orders);
  pushCount("cov.final", p.coverage.final);
  pushCount("cov.preliminary", p.coverage.preliminary);
  pushCount("cov.incomplete", p.coverage.incomplete);
  for (const c of ORDER_COMPONENTS) {
    if (p.missingByComponent[c]) m(`missing.${c}`, n(p.missingByComponent[c]!));
    if (p.forecastByComponent[c]) m(`fcComponent.${c}`, n(p.forecastByComponent[c]!));
  }
  pushCount("review", p.needsReview);
  pushCount("late", p.lateEntries);
  pushCount("entries", p.entries);
  for (const u of p.unconverted) {
    m(`unconv.${u.currency}.amount`, s(u.amount));
    m(`unconv.${u.currency}.entries`, n(u.entries));
  }
  return out;
}

const DEC = /^-?\d+\.\d{2}$/;
const INT = /^\d+$/;

/** Розбір рядків звіту назад у частину (знімки). Пошкоджене значення → null (викликач рахує наживо). */
export function partFromRows(rows: readonly ReportPnlRow[]): PnlPart | null {
  const p = emptyPart();
  const money = (v: string | null | undefined): bigint | null => (typeof v === "string" && DEC.test(v) ? toMinor(v) : null);
  const count = (v: string | null | undefined): number | null => (typeof v === "string" && INT.test(v) ? Number(v) : null);
  const factKeys = new Set<string>(FACT_ROWS);
  const lines = new Set<string>(PNL_LINES);
  const components = new Set<string>(ORDER_COMPONENTS);
  for (const r of rows) {
    if (factKeys.has(r.line)) {
      const c = r.columns;
      if (!c) return null;
      for (const col of PNL_COLUMNS) {
        const v = money(c[col]);
        if (v === null) return null;
        if (v !== 0n) p.facts[col][r.line as FactRow] = v;
      }
      if (lines.has(r.line) && r.forecast !== null && r.forecast !== undefined) {
        const f = money(r.forecast);
        if (f === null) return null;
        p.forecast[r.line as PnlLine] = f;
      }
      continue;
    }
    if (!isMachineRow(r.line)) continue;
    const key = r.line.slice(MACHINE_PREFIX.length);
    const parts = key.split(".");
    const asCount = () => {
      const v = count(r.actual);
      if (v === null) throw new RangeError(key);
      return v;
    };
    const asMoney = () => {
      const v = money(r.actual);
      if (v === null) throw new RangeError(key);
      return v;
    };
    try {
      if (key === "forecastRows") p.forecastRows = asCount();
      else if (key === "estimate.amount") p.estimate.amount = asMoney();
      else if (key === "estimate.orders") p.estimate.orders = asCount();
      else if (key === "gp.value") p.gp.value = asMoney();
      else if (key === "gp.nr") p.gp.nr = asMoney();
      else if (key === "gp.orders") p.gp.orders = asCount();
      else if (key === "cov.orders") p.coverage.orders = asCount();
      else if (key === "cov.final") p.coverage.final = asCount();
      else if (key === "cov.preliminary") p.coverage.preliminary = asCount();
      else if (key === "cov.incomplete") p.coverage.incomplete = asCount();
      else if (key === "review") p.needsReview = asCount();
      else if (key === "late") p.lateEntries = asCount();
      else if (key === "entries") p.entries = asCount();
      else if (parts[0] === "missing" && parts.length === 2 && components.has(parts[1]!)) p.missingByComponent[parts[1] as OrderComponent] = asCount();
      else if (parts[0] === "fcComponent" && parts.length === 2 && components.has(parts[1]!)) p.forecastByComponent[parts[1] as OrderComponent] = asCount();
      else if (parts[0] === "unconv" && parts.length === 3 && /^[A-Z]{3}$/.test(parts[1]!)) {
        const cur = parts[1]!;
        if (parts[2] === "amount") addUnconverted(p.unconverted, cur, asMoney(), 0);
        else if (parts[2] === "entries") addUnconverted(p.unconverted, cur, 0n, asCount());
        else return null;
      } else return null;
    } catch {
      return null;
    }
  }
  return p;
}

/** Рядок у валюті: соті → десятковий рядок. */
export const minorToDecimal = fromMinor;
