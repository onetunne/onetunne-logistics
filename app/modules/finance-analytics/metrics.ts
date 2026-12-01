/**
 * Етап 6, WP8: ЧИСТІ показники аналітики (docs/stage6-design.md §2.6, §12.1–§12.3): порівняння періодів (Δ, Δ %),
 * середні з покриттям, рейтинги товарів (валовий прибуток точно + розподіл витрат замовлення allocateMinor за часткою
 * чистої виручки), країни за станами, моделі/кольори/колекції, прогноз доходів і витрат §12.3. Гроші — цілі соті
 * (bigint) у валюті звітності; відсутнє — null («—»), НІКОЛИ не 0. Тлумачення — ті самі, що в еталонній моделі WP12a
 * (tests/stage6/reference/model: pnl.ts, rankings.ts, forecast.ts).
 */
import { allocateMinor, currencyMinorDigits, marginPercent, mulDivHalfAwayFromZero } from "~/lib/decimal";
import { addMonths, daysBetween, monthEnd, monthStart } from "~/lib/periods";

/** Квант валюти в сотих (валюти з 0 знаками — 100). */
export function quantumOf(currency: string): bigint {
  return currencyMinorDigits(currency) === 0 ? 100n : 1n;
}

/** round(n / d), половина від нуля (d > 0). */
export function divRound(n: bigint, d: bigint): bigint {
  return mulDivHalfAwayFromZero(n, 1n, d);
}

/** Середнє Σ / n з округленням до кванта валюти; n = 0 → null. */
export function averageMinor(total: bigint, n: number, quantum: bigint = 1n): bigint | null {
  if (n <= 0) return null;
  return divRound(total, BigInt(n) * quantum) * quantum;
}

/**
 * Порівняння (§12.1): Δ = поточне − база; Δ % — лише якщо база повна й > 0 (інакше «—»); будь-яке значення невідоме →
 * обидва «—».
 */
export function compareValues(current: bigint | null, base: bigint | null, baseComplete = true): { delta: bigint | null; deltaPct: string | null } {
  if (current === null || base === null) return { delta: null, deltaPct: null };
  return { delta: current - base, deltaPct: baseComplete && base > 0n ? marginPercent(current - base, base) : null };
}

/** Порівняння кількостей (замовлення, одиниці): Δ і Δ % (база 0 → «—»). */
export function compareCounts(current: number | null, base: number | null): { delta: number | null; deltaPct: string | null } {
  if (current === null || base === null) return { delta: null, deltaPct: null };
  return { delta: current - base, deltaPct: base > 0 ? marginPercent(BigInt(current - base), BigInt(base)) : null };
}

/** Порівняння відсотків (рентабельність): різниця у в. п. з 1 знаком; будь-яке невідоме → null. */
export function comparePercentPoints(current: string | null, base: string | null): string | null {
  if (current === null || base === null) return null;
  const tenths = (v: string) => {
    const neg = v.startsWith("-");
    const [i, f = "0"] = v.replace("-", "").split(".");
    const t = BigInt(i!) * 10n + BigInt((f + "0").slice(0, 1));
    return neg ? -t : t;
  };
  const d = tenths(current) - tenths(base);
  const a = d < 0n ? -d : d;
  return `${d < 0n ? "-" : ""}${a / 10n}.${a % 10n}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Рейтинг товарів (§12.2; G16)
// ---------------------------------------------------------------------------------------------------------------

/** Позиції одного замовлення для рейтингу: чиста виручка й собівартість за товаром (ключ — варіант). */
export interface RankOrder {
  orderId: string;
  /** Σ (sales_product + refund_product) і Σ (cogs + cogs_return) за ключем товару (соті, валюта звітності). */
  products: ReadonlyArray<{ key: string; nr: bigint; cogs: bigint }>;
  /** Σ витрат замовлення видів order_cost (доставка, упаковка, комісії, партнер, мито…), зі знаком впливу (−). */
  orderCosts: bigint;
}

export interface ProductRankRow {
  key: string;
  netRevenue: bigint;
  cogs: bigint;
  /** Валовий прибуток товару — точно, без розподілу. */
  gross: bigint;
  margin: string | null;
  /** Розподілені витрати замовлення (зі знаком). */
  allocatedCosts: bigint;
  grossAfterAllocation: bigint;
  marginAfterAllocation: string | null;
  /** Усі позиції товару мають відому собівартість. */
  complete: boolean;
  orders: number;
}

/**
 * Рейтинг: валовий прибуток точно; витрати КОЖНОГО замовлення розподіляються між його товарами пропорційно додатній
 * чистій виручці (allocateMinor — найбільші остачі, нічия — менший ключ; у квантах валюти). Σ розподілених = Σ витрат
 * замовлень, де є вага, точно. Неповні (є позиція без собівартості) — поза рейтингом, якщо не `showIncomplete`.
 */
export function productRanking(
  orders: readonly RankOrder[],
  incompleteKeys: ReadonlySet<string>,
  opts: { top?: number; showIncomplete?: boolean; quantum?: bigint } = {},
): { rows: ProductRankRow[]; others: ProductRankRow | null; hidden: ProductRankRow[]; unallocatedCosts: bigint } {
  const q = opts.quantum ?? 1n;
  const acc = new Map<string, { nr: bigint; cogs: bigint; alloc: bigint; orders: Set<string> }>();
  const row = (k: string) => {
    let r = acc.get(k);
    if (!r) acc.set(k, (r = { nr: 0n, cogs: 0n, alloc: 0n, orders: new Set() }));
    return r;
  };
  let unallocated = 0n;
  for (const o of orders) {
    const nrBy = new Map<string, bigint>();
    for (const p of o.products) {
      const r = row(p.key);
      r.nr += p.nr;
      r.cogs += p.cogs;
      r.orders.add(o.orderId);
      nrBy.set(p.key, (nrBy.get(p.key) ?? 0n) + p.nr);
    }
    // Нульові ваги остач не отримують (їхня остача 0, а остач, що «добирають», не більше за ненульові), тож порядок —
    // лише за ключем, як у моделі.
    const keys = [...nrBy.keys()].sort();
    const weights = keys.map((k) => (nrBy.get(k)! > 0n ? nrBy.get(k)! : 0n));
    if (o.orderCosts === 0n) continue;
    if (!weights.some((w) => w > 0n)) {
      unallocated += o.orderCosts;
      continue;
    }
    const parts = allocateMinor(o.orderCosts / q, weights);
    keys.forEach((k, i) => (row(k).alloc += parts[i]! * q));
  }
  const all: ProductRankRow[] = [...acc.entries()].map(([key, r]) => ({
    key,
    netRevenue: r.nr,
    cogs: r.cogs,
    gross: r.nr + r.cogs,
    margin: marginPercent(r.nr + r.cogs, r.nr),
    allocatedCosts: r.alloc,
    grossAfterAllocation: r.nr + r.cogs + r.alloc,
    marginAfterAllocation: marginPercent(r.nr + r.cogs + r.alloc, r.nr),
    complete: !incompleteKeys.has(key),
    orders: r.orders.size,
  }));
  const byGross = (a: ProductRankRow, b: ProductRankRow) => (a.gross === b.gross ? (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) : a.gross > b.gross ? -1 : 1);
  const hidden = all.filter((r) => !r.complete).sort(byGross);
  const visible = all.filter((r) => r.complete || opts.showIncomplete).sort(byGross);
  const top = opts.top ?? 10;
  const rows = visible.slice(0, top);
  const rest = visible.slice(top);
  return { rows, others: rest.length ? sumRankRows("__others__", rest) : null, hidden, unallocatedCosts: unallocated };
}

/** Рядок «Інші» / підсумок групи рядків рейтингу. */
export function sumRankRows(key: string, rows: readonly ProductRankRow[]): ProductRankRow {
  const s = (f: (r: ProductRankRow) => bigint) => rows.reduce((a, r) => a + f(r), 0n);
  const nr = s((r) => r.netRevenue);
  const gross = s((r) => r.gross);
  const after = s((r) => r.grossAfterAllocation);
  return {
    key,
    netRevenue: nr,
    cogs: s((r) => r.cogs),
    gross,
    margin: marginPercent(gross, nr),
    allocatedCosts: s((r) => r.allocatedCosts),
    grossAfterAllocation: after,
    marginAfterAllocation: marginPercent(after, nr),
    complete: rows.every((r) => r.complete),
    orders: rows.reduce((a, r) => a + r.orders, 0),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// «Замовлення періоду»: середній чек, середній прибуток, країни (§12.2; G14, G14b, G16)
// ---------------------------------------------------------------------------------------------------------------

/**
 * Група визнаних замовлень періоду з однаковими ознаками (країна, стан, виручка / доставка фактичні, без курсу) і
 * адитивними сумами (усі записи замовлень, сконвертовані) — вхід середніх і рейтингу країн. Одне замовлення — група з
 * `orders = 1` (SQL агрегатора групує одразу, без завантаження замовлень поштучно).
 */
export interface PeriodOrderGroup {
  state: "final" | "preliminary" | "incomplete";
  country: string | null;
  /** Стан складника «Виручка» — «Факт» лише actual. */
  revenueActual: boolean;
  shippingActual: boolean;
  /** Записи / прогнози без курсу у валюті звітності: група не входить у середні (показується окремо). */
  unconverted: boolean;
  orders: number;
  /** Σ записів, що впливають на прибуток. */
  profit: bigint;
  netRevenue: bigint;
  turnover: bigint;
  /** Σ прогнозів, що рахуються (isForecastCounted). */
  forecast: bigint;
  /** «Оцінка» виручки (order_snapshot) і кількість замовлень з нею. */
  estimate: bigint;
  estimateOrders: number;
  /** Σ фактичної доставки (shipping_cost + return_shipping_cost), додатна. */
  shippingCost: bigint;
}

export interface AverageCheck {
  fact: bigint | null;
  factOrders: number;
  withEstimates: bigint | null;
  orders: number;
  turnoverFact: bigint;
  estimate: bigint;
  estimateOrders: number;
  unconvertedOrders: number;
}

const sumOf = <T>(xs: readonly T[], f: (x: T) => bigint) => xs.reduce((a, x) => a + f(x), 0n);
const countOf = <T>(xs: readonly T[], f: (x: T) => number) => xs.reduce((a, x) => a + f(x), 0);

/** Середній чек (§2.6): «Факт» = оборот замовлень з фактичною виручкою / їх кількість; «≈ з оцінками» — / усі визнані. */
export function averageCheck(groups: readonly PeriodOrderGroup[], quantum: bigint = 1n): AverageCheck {
  const ok = groups.filter((g) => !g.unconverted);
  const actual = ok.filter((g) => g.revenueActual);
  const other = ok.filter((g) => !g.revenueActual);
  const t = sumOf(actual, (g) => g.turnover);
  const n = countOf(actual, (g) => g.orders);
  const est = sumOf(other, (g) => g.estimate);
  const all = countOf(ok, (g) => g.orders);
  return {
    fact: averageMinor(t, n, quantum),
    factOrders: n,
    withEstimates: averageMinor(t + est, all, quantum),
    orders: all,
    turnoverFact: t,
    estimate: est,
    estimateOrders: countOf(other, (g) => g.estimateOrders),
    unconvertedOrders: countOf(groups, (g) => (g.unconverted ? g.orders : 0)),
  };
}

/** Середній прибуток із замовлення (§12.2): факт — остаточні; «≈ Прогноз» — остаточні + попередні; без витрат періоду. */
export function averageOrderProfit(groups: readonly PeriodOrderGroup[], quantum: bigint = 1n): { fact: bigint | null; factOrders: number; forecast: bigint | null; forecastOrders: number } {
  const ok = groups.filter((g) => !g.unconverted);
  const fin = ok.filter((g) => g.state === "final");
  const pre = ok.filter((g) => g.state === "preliminary");
  const f = sumOf(fin, (g) => g.profit);
  const nf = countOf(fin, (g) => g.orders);
  const p = sumOf(pre, (g) => g.profit + g.forecast);
  const np = countOf(pre, (g) => g.orders);
  return { fact: averageMinor(f, nf, quantum), factOrders: nf, forecast: averageMinor(f + p, nf + np, quantum), forecastOrders: nf + np };
}

export interface CountryRow {
  country: string;
  orders: number;
  turnover: bigint;
  turnoverOrders: number;
  averageCheck: bigint | null;
  profitFact: bigint | null;
  factOrders: number;
  profitForecast: bigint | null;
  forecastOrders: number;
  margin: string | null;
  averageShipping: bigint | null;
  shippingOrders: number;
  unconvertedOrders: number;
}

export const UNKNOWN_COUNTRY = "??";

/** Країни (§12.2): прибуток замовлень за станами; витрати періоду — окремим рядком «Не розподілено» (викликач). */
export function countryRanking(groups: readonly PeriodOrderGroup[], quantum: bigint = 1n): CountryRow[] {
  const by = new Map<string, PeriodOrderGroup[]>();
  for (const g of groups) {
    const k = g.country && /^[A-Z]{2}$/.test(g.country) ? g.country : UNKNOWN_COUNTRY;
    by.set(k, [...(by.get(k) ?? []), g]);
  }
  const rows: CountryRow[] = [];
  for (const [country, list] of by) {
    const ok = list.filter((g) => !g.unconverted);
    const actual = ok.filter((g) => g.revenueActual);
    const fin = ok.filter((g) => g.state === "final");
    const fcs = ok.filter((g) => g.state === "final" || g.state === "preliminary");
    const ship = ok.filter((g) => g.shippingActual);
    const t = sumOf(actual, (g) => g.turnover);
    const nT = countOf(actual, (g) => g.orders);
    const fact = sumOf(fin, (g) => g.profit);
    const nF = countOf(fin, (g) => g.orders);
    const fc = sumOf(fcs, (g) => g.profit + (g.state === "preliminary" ? g.forecast : 0n));
    const nFc = countOf(fcs, (g) => g.orders);
    const nShip = countOf(ship, (g) => g.orders);
    rows.push({
      country,
      orders: countOf(list, (g) => g.orders),
      turnover: t,
      turnoverOrders: nT,
      averageCheck: averageMinor(t, nT, quantum),
      profitFact: nF > 0 ? fact : null,
      factOrders: nF,
      profitForecast: nFc > 0 ? fc : null,
      forecastOrders: nFc,
      margin: nF > 0 ? marginPercent(fact, sumOf(fin, (g) => g.netRevenue)) : null,
      averageShipping: averageMinor(sumOf(ship, (g) => g.shippingCost), nShip, quantum),
      shippingOrders: nShip,
      unconvertedOrders: countOf(list, (g) => (g.unconverted ? g.orders : 0)),
    });
  }
  // Найприбутковіші — першими (факт, далі прогноз); невідомі — у кінці; нічия — за кодом.
  const keyOf = (r: CountryRow) => r.profitFact ?? r.profitForecast;
  return rows.sort((a, b) => {
    const ka = keyOf(a);
    const kb = keyOf(b);
    if (ka !== null && kb !== null && ka !== kb) return ka > kb ? -1 : 1;
    if (ka === null && kb !== null) return 1;
    if (ka !== null && kb === null) return -1;
    return a.country < b.country ? -1 : a.country > b.country ? 1 : 0;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Моделі, кольори, колекції (§12.2)
// ---------------------------------------------------------------------------------------------------------------

export interface GroupMarginInput {
  /** Ключі груп позиції (модель, колір, колекції). */
  groups: readonly string[];
  nr: bigint;
  cogs: bigint;
}

export interface GroupMarginRow {
  key: string;
  netRevenue: bigint;
  gross: bigint;
  margin: string | null;
  lines: number;
}

/** Валовий прибуток / чиста виручка за групою (лише позиції з відомою собівартістю — викликач фільтрує). */
export function groupMargins(lines: readonly GroupMarginInput[]): GroupMarginRow[] {
  const acc = new Map<string, { nr: bigint; g: bigint; n: number }>();
  for (const l of lines) {
    for (const k of new Set(l.groups)) {
      const r = acc.get(k) ?? { nr: 0n, g: 0n, n: 0 };
      r.nr += l.nr;
      r.g += l.nr + l.cogs;
      r.n += 1;
      acc.set(k, r);
    }
  }
  return [...acc.entries()]
    .map(([key, r]) => ({ key, netRevenue: r.nr, gross: r.g, margin: marginPercent(r.g, r.nr), lines: r.n }))
    .sort((a, b) => (a.gross === b.gross ? (a.key < b.key ? -1 : 1) : a.gross > b.gross ? -1 : 1));
}

// ---------------------------------------------------------------------------------------------------------------
// Прогноз доходів і витрат (§12.3; G17)
// ---------------------------------------------------------------------------------------------------------------

export const VARIABLE_GROUPS = ["cogs", "shipping", "packaging", "fees", "partners"] as const;
export type VariableGroup = (typeof VARIABLE_GROUPS)[number];
export const FIXED_GROUPS = ["advertising", "platform", "taxes", "salaries", "services", "other"] as const;
export type FixedGroup = (typeof FIXED_GROUPS)[number];

/** Категорії змінних груп (витрати замовлень) і складник повноти. */
export const VARIABLE_CATEGORIES: Readonly<Record<VariableGroup, readonly string[]>> = {
  cogs: ["cogs", "cogs_return", "cogs_adjustment"],
  shipping: ["shipping_cost", "return_shipping_cost"],
  packaging: ["packaging"],
  fees: ["payment_fees", "platform_fees", "chargeback_fees"],
  partners: ["partner_commission"],
};
export const VARIABLE_COMPONENT = { cogs: "cogs", shipping: "shipping_cost", packaging: "packaging", fees: "fees", partners: "partner" } as const;
/** Категорії постійних груп (записи без замовлення). */
export const FIXED_CATEGORIES: Readonly<Record<FixedGroup, readonly string[]>> = {
  advertising: ["advertising"],
  platform: ["platform_fees"],
  taxes: ["taxes_company"],
  salaries: ["salaries"],
  services: ["services"],
  other: ["rent", "bank_fees", "other_expense", "partner_fixed_fee"],
};
/** Пункти чек-листа місяця (☐ «немає за місяць»), що підтверджують «немає таких витрат» для постійної групи. */
export const FIXED_CONFIRM_ITEMS: Readonly<Record<FixedGroup, readonly string[]>> = {
  advertising: ["advertising"],
  platform: ["platform_fees"],
  taxes: ["taxes_company"],
  salaries: ["salaries"],
  services: ["rent_services"],
  other: ["rent_services", "other_expenses"],
};

export const FORECAST_WINDOW_DAYS = 90;
export const FORECAST_MIN_HISTORY_DAYS = 28;
export const FORECAST_MIN_ORDERS = 10;
/** Мінімальна фактична повнота змінної категорії у вікні (§12.3): ≥ 80 %. */
export const FORECAST_MIN_COMPLETENESS_PCT = 80;

export interface ForecastInputs {
  today: string;
  historyDays: number;
  recognizedOrders: number;
  windowDays: number;
  windowNR: bigint;
  monthNRToYesterday: bigint;
  /** Змінні: витрата (додатна) остаточних замовлень вікна, їхня NR, повнота (settled / визнані у вікні). */
  variable: Record<VariableGroup, { cost: bigint; finalNR: bigint; settledOrders: number; recognizedOrders: number }>;
  /** Постійні: суми (додатні) за 3 повні місяці, підтверджене «немає», внесене на цільовий місяць. */
  fixed: Record<FixedGroup, { months: readonly bigint[]; confirmedNone?: boolean; enteredForTarget?: bigint | null }>;
}

export interface ForecastResult {
  status: "ok" | "insufficient";
  currentMonthRevenue: bigint | null;
  nextMonth: {
    month: string;
    revenue: bigint | null;
    variable: Record<VariableGroup, bigint | null>;
    fixed: Record<FixedGroup, bigint | null>;
    totalCosts: bigint | null;
    profit: bigint | null;
    missing: Array<VariableGroup | FixedGroup>;
  };
}

/** Чи має змінна група відношення (повнота ≥ 80 % і NR остаточних > 0). */
export function hasVariableRatio(v: ForecastInputs["variable"][VariableGroup]): boolean {
  return v.recognizedOrders > 0 && v.settledOrders * 100 >= v.recognizedOrders * FORECAST_MIN_COMPLETENESS_PCT && v.finalNR > 0n;
}

/**
 * Прогноз (§12.3): дохід = NR вікна / днів вікна × днів місяця; змінні = дохід × витрата / NR остаточних (лише
 * категорії з повнотою ≥ 80 %); постійні — внесене на цільовий місяць, інакше середня за 3 місяці, інакше 0 лише з
 * підтвердженням «немає». Прибуток і загальні витрати — ЛИШЕ коли кожна категорія має прогноз або підтверджений нуль.
 * Кожна категорія округлюється один раз; прибуток = дохід − Σ категорій. Квант валюти — для валют з 0 знаками.
 */
export function forecastNextMonth(i: ForecastInputs, quantum: bigint = 1n): ForecastResult {
  const next = addMonths(monthStart(i.today), 1);
  const nulls = <K extends string>(keys: readonly K[]) => Object.fromEntries(keys.map((k) => [k, null])) as Record<K, null>;
  if (i.historyDays < FORECAST_MIN_HISTORY_DAYS || i.recognizedOrders < FORECAST_MIN_ORDERS || i.windowDays <= 0) {
    return { status: "insufficient", currentMonthRevenue: null, nextMonth: { month: next, revenue: null, variable: nulls(VARIABLE_GROUPS), fixed: nulls(FIXED_GROUPS), totalCosts: null, profit: null, missing: [] } };
  }
  const q = (v: bigint) => (quantum === 1n ? v : divRound(v, quantum) * quantum);
  const restDays = daysBetween(i.today, monthEnd(i.today)) + 1;
  const current = i.monthNRToYesterday + q(mulDivHalfAwayFromZero(i.windowNR, BigInt(restDays), BigInt(i.windowDays)));
  const nextDays = daysBetween(next, monthEnd(next)) + 1;
  const revenue = q(mulDivHalfAwayFromZero(i.windowNR, BigInt(nextDays), BigInt(i.windowDays)));
  const variable = {} as Record<VariableGroup, bigint | null>;
  const fixed = {} as Record<FixedGroup, bigint | null>;
  const missing: Array<VariableGroup | FixedGroup> = [];
  let costs = 0n;
  for (const g of VARIABLE_GROUPS) {
    const v = i.variable[g];
    if (!hasVariableRatio(v)) {
      variable[g] = null;
      missing.push(g);
      continue;
    }
    const c = q(mulDivHalfAwayFromZero(revenue, v.cost, v.finalNR));
    variable[g] = c;
    costs += c;
  }
  for (const g of FIXED_GROUPS) {
    const f = i.fixed[g];
    let v: bigint | null;
    if (f.enteredForTarget !== undefined && f.enteredForTarget !== null) v = f.enteredForTarget;
    else if (f.months.some((m) => m !== 0n)) v = q(divRound(f.months.reduce((a, m) => a + m, 0n), 3n));
    else v = f.confirmedNone ? 0n : null;
    if (v === null) {
      fixed[g] = null;
      missing.push(g);
      continue;
    }
    fixed[g] = v;
    costs += v;
  }
  const can = missing.length === 0;
  return {
    status: "ok",
    currentMonthRevenue: current,
    nextMonth: { month: next, revenue, variable, fixed, totalCosts: can ? costs : null, profit: can ? revenue - costs : null, missing },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Відрізки: найкращий / найгірший (динаміка продажів)
// ---------------------------------------------------------------------------------------------------------------

/** Найкращий і найгірший відрізок за сумою (нічия — раніший ключ). */
export function bestWorst<T extends { key: string; value: bigint | null }>(rows: readonly T[]): { best: string | null; worst: string | null } {
  const known = rows.filter((r): r is T & { value: bigint } => r.value !== null);
  if (known.length === 0) return { best: null, worst: null };
  const sorted = [...known].sort((a, b) => (a.value === b.value ? (a.key < b.key ? -1 : 1) : a.value > b.value ? -1 : 1));
  return { best: sorted[0]!.key, worst: sorted.at(-1)!.key };
}
