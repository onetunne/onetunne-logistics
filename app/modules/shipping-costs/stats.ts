/**
 * Етап 6, WP5: статистика доставки — ОДИНИЦЯ НАКЛАДНА (docs/stage6-design.md §7.7) — чиста функція над фактами
 * (записи журналу рядків рахунків з ключем накладної, заморожені прогнози, курси), той самий розрахунок, що незалежна
 * модель WP12a (tests/stage6/reference/model/shipping.ts `shippingStats`; паритет — tests/stage6/shipping/).
 *
 * - «Середня вартість відправлення» = Σ фактичних витрат накладних із ≥ 1 рядком типів delivery /
 *   additional_service / insurance / other / credit ÷ їхня кількість; повернення й переадресація, зберігання, мито —
 *   окремими рядками; прогноз НІКОЛИ не підмішується («на основі N з M накладних»). Накладна лише з кредитами (без
 *   додатного нарахування delivery / additional_service / insurance / other — напр. нарахування в іншому документі)
 *   фактичною НЕ вважається (огляд S5, R4-17): її кредит — окремим лічильником `creditOnly`, не від'ємною вартістю.
 * - За країнами: те саме + «за кг» (Σ / Σ платної ваги — лише накладні застосунку з вагою) + середній заморожений
 *   прогноз (накладні з прогнозом; платник Recipient / позначка «Платить отримувач» — без прогнозу, `forecast = null`
 *   від сервісу) + «різниця» = середнє (факт − прогноз) ЛИШЕ за накладними, що мають І прогноз, І факт (`comparable`),
 *   як «Прогноз vs факт» (огляд S5, R4-10; раніше — середні різних наборів накладних).
 * - «Прогноз vs факт»: лише накладні із замороженим прогнозом І фактом; середнє |Δ %|, частка понад поріг,
 *   розбивка за основою прогнозу, найбільші відхилення.
 * Кожна сума — за курсом своєї дати (fx_on); немає курсу — накладна не входить у суми (лічильник `unconverted`).
 */
import type { ChargeType, ShippingForecastBasis } from "~/domain/finance";
import { assertSupportedCurrency, convertMinor, toMinorForCurrency } from "~/lib/decimal";
import { fromMinor } from "~/lib/money";

export interface StatLine {
  chargeType: ChargeType;
  /** Вартість — ДОДАТНА величина витрати (кредит — від'ємна), у валюті рядка. */
  amount: string;
  currency: string;
  fxOn: string;
}

export interface StatWaybillInput {
  key: string;
  orderId: string;
  orderNumber: string | null;
  source: "app" | "external";
  country: string | null;
  chargeableWeightGrams: number | null;
  recognizedOn: string;
  forecast: { basis: Exclude<ShippingForecastBasis, "none">; amount: string; currency: string; fxOn: string } | null;
  lines: StatLine[];
  /** Цілих днів від передачі до доставки (лише відправлення застосунку з відстеженням). */
  deliveryDays: number | null;
}

export type ScaledRate = (currency: string, date: string) => bigint | null;

export interface Variance {
  percent: number;
  /** Поріг у мінорних одиницях валюти статистики. */
  minMinor: bigint;
}

export interface CountryStats {
  country: string;
  waybills: number;
  withActual: number;
  averageCost: string | null;
  perKg: string | null;
  averageForecast: string | null;
  /** Накладні з І замороженим прогнозом, І фактом (основа «різниці»). */
  comparable: number;
  /** Середнє (факт − прогноз) за `comparable` накладними; null — таких немає. */
  difference: string | null;
  averagePaid: string | null;
  averageDeliveryDays: string | null;
}

export interface Deviation {
  key: string;
  orderNumber: string | null;
  basis: Exclude<ShippingForecastBasis, "none">;
  forecast: string;
  actual: string;
  delta: string;
}

export interface ShippingStatistics {
  currency: string;
  waybills: number;
  withActual: number;
  averageCost: string | null;
  totalCost: string;
  returns: string;
  storage: string;
  customsDuty: string;
  /** Накладні лише з кредитами (без нарахування) — не в середній вартості (R4-17). */
  creditOnly: { waybills: number; amount: string };
  byCountry: CountryStats[];
  forecastVsActual: {
    count: number;
    forecast: string;
    actual: string;
    delta: string;
    meanAbsDeltaPct: string | null;
    overThreshold: number;
    byBasis: Partial<Record<Exclude<ShippingForecastBasis, "none">, { count: number; delta: string }>>;
    largest: Deviation[];
  };
  unconverted: number;
}

/** Типи рядків, що входять у вартість відправлення (експорт `shipping` бере ті самі — S5c). */
export const COST_TYPES: ReadonlySet<ChargeType> = new Set(["delivery", "additional_service", "insurance", "other", "credit"]);
/** Нарахування, що робить накладну фактичною (додатна сума одного з цих типів). */
export const CHARGE_TYPES_OF_COST: ReadonlySet<ChargeType> = new Set(["delivery", "additional_service", "insurance", "other"]);

const abs = (v: bigint) => (v < 0n ? -v : v);

/** Ділення з округленням половина від нуля. */
export function divRound(n: bigint, d: bigint): bigint {
  if (d === 0n) throw new RangeError("division by zero");
  const neg = n < 0n !== d < 0n && n !== 0n;
  const q = (2n * abs(n) + abs(d)) / (2n * abs(d));
  return neg ? -q : q;
}

/** Відсоток з одним знаком (half-up) для дробу num/den: «7.8». */
export function percent1(num: bigint, den: bigint): string | null {
  if (den === 0n) return null;
  const tenths = divRound(num * 1000n, den);
  const sign = tenths < 0n ? "-" : "";
  const a = abs(tenths);
  return `${sign}${a / 10n}.${a % 10n}`;
}

const tenths = (v: bigint) => `${v < 0n ? "-" : ""}${abs(v) / 10n}.${abs(v) % 10n}`;

/** Сума раціональних (num/den) без втрати точності. */
interface Rational {
  num: bigint;
  den: bigint;
}
const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? abs(a) : gcd(b, a % b));
function rAdd(a: Rational, b: Rational): Rational {
  const num = a.num * b.den + b.num * a.den;
  const den = a.den * b.den;
  const g = gcd(num, den) || 1n;
  return { num: num / g, den: den / g };
}

export function computeShippingStatistics(
  waybills: readonly StatWaybillInput[],
  opts: { currency: string; rate: ScaledRate; variance: Variance; paidByOrder?: ReadonlyMap<string, bigint | null>; countryOfOrder?: ReadonlyMap<string, string | null> },
): ShippingStatistics {
  const target = opts.currency;
  const dY = assertSupportedCurrency(target);
  let unconverted = 0;
  const cv = (amount: string, currency: string, fxOn: string): bigint | null => {
    const minor = toMinorForCurrency(amount, currency);
    if (currency === target) return minor;
    const px = opts.rate(currency, fxOn);
    const py = opts.rate(target, fxOn);
    if (px === null || py === null) {
      unconverted += 1;
      return null;
    }
    return convertMinor(minor, px, py, dY);
  };
  let total = 0n;
  let withActual = 0;
  let returns = 0n;
  let storage = 0n;
  let duty = 0n;
  let creditOnlyN = 0;
  let creditOnlySum = 0n;
  const countries = new Map<string, { n: number; a: number; cost: bigint; grams: number; costKg: bigint; fc: bigint; fcn: number; cmp: number; cmpDelta: bigint; days: number; dayN: number }>();
  let fcSum = 0n;
  let acSum = 0n;
  let fvCount = 0;
  let over = 0;
  let absPct: Rational = { num: 0n, den: 1n };
  const byBasis = new Map<Exclude<ShippingForecastBasis, "none">, { count: number; delta: bigint }>();
  const deviations: Array<Deviation & { abs: bigint }> = [];
  for (const w of waybills) {
    const country = w.country ?? "—";
    const c = countries.get(country) ?? { n: 0, a: 0, cost: 0n, grams: 0, costKg: 0n, fc: 0n, fcn: 0, cmp: 0, cmpDelta: 0n, days: 0, dayN: 0 };
    c.n += 1;
    if (w.deliveryDays !== null && w.source === "app") {
      c.days += w.deliveryDays;
      c.dayN += 1;
    }
    let cost = 0n;
    let hasCost = false;
    let hasCostLine = false;
    let ok = true;
    for (const l of w.lines) {
      const val = cv(l.amount, l.currency, l.fxOn);
      if (val === null) {
        ok = false;
        continue;
      }
      if (COST_TYPES.has(l.chargeType)) {
        cost += val;
        hasCostLine = true;
        if (CHARGE_TYPES_OF_COST.has(l.chargeType) && val > 0n) hasCost = true;
      } else if (l.chargeType === "return_delivery" || l.chargeType === "redirect") returns += val;
      else if (l.chargeType === "storage") storage += val;
      else if (l.chargeType === "customs_duty") duty += val;
    }
    const fc = w.forecast ? cv(w.forecast.amount, w.forecast.currency, w.forecast.fxOn) : null;
    if (fc !== null) {
      c.fc += fc;
      c.fcn += 1;
    }
    if (hasCostLine && !hasCost && ok) {
      creditOnlyN += 1;
      creditOnlySum += cost;
    }
    if (hasCost && ok) {
      withActual += 1;
      total += cost;
      c.a += 1;
      c.cost += cost;
      if (w.source === "app" && w.chargeableWeightGrams) {
        c.grams += w.chargeableWeightGrams;
        c.costKg += cost;
      }
      if (fc !== null && w.forecast) {
        fvCount += 1;
        fcSum += fc;
        acSum += cost;
        const d = cost - fc;
        c.cmp += 1;
        c.cmpDelta += d;
        if (fc > 0n) absPct = rAdd(absPct, { num: abs(d), den: fc });
        const pct = divRound(abs(fc) * BigInt(opts.variance.percent), 100n);
        if (abs(d) > (pct > opts.variance.minMinor ? pct : opts.variance.minMinor)) over += 1;
        const b = byBasis.get(w.forecast.basis) ?? { count: 0, delta: 0n };
        b.count += 1;
        b.delta += d;
        byBasis.set(w.forecast.basis, b);
        deviations.push({ key: w.key, orderNumber: w.orderNumber, basis: w.forecast.basis, forecast: fromMinor(fc), actual: fromMinor(cost), delta: fromMinor(d), abs: abs(d) });
      }
    }
    countries.set(country, c);
  }
  // Середня сума, яку сплатили покупці, — на замовлення країни (замовлення з відомою сумою доставки).
  const paidByCountry = new Map<string, { sum: bigint; n: number }>();
  for (const [orderId, paid] of opts.paidByOrder ?? []) {
    if (paid === null) continue;
    const country = opts.countryOfOrder?.get(orderId) ?? "—";
    const p = paidByCountry.get(country) ?? { sum: 0n, n: 0 };
    p.sum += paid;
    p.n += 1;
    paidByCountry.set(country, p);
  }
  const byCountry: CountryStats[] = [...countries.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([country, c]) => {
      const averageCost = c.a > 0 ? divRound(c.cost, BigInt(c.a)) : null;
      const averageForecast = c.fcn > 0 ? divRound(c.fc, BigInt(c.fcn)) : null;
      const paid = paidByCountry.get(country);
      return {
        country,
        waybills: c.n,
        withActual: c.a,
        averageCost: averageCost === null ? null : fromMinor(averageCost),
        perKg: c.grams > 0 ? fromMinor(divRound(c.costKg * 1000n, BigInt(c.grams))) : null,
        averageForecast: averageForecast === null ? null : fromMinor(averageForecast),
        comparable: c.cmp,
        difference: c.cmp > 0 ? fromMinor(divRound(c.cmpDelta, BigInt(c.cmp))) : null,
        averagePaid: paid && paid.n > 0 ? fromMinor(divRound(paid.sum, BigInt(paid.n))) : null,
        averageDeliveryDays: c.dayN > 0 ? tenths(divRound(BigInt(c.days) * 10n, BigInt(c.dayN))) : null,
      };
    });
  return {
    currency: target,
    waybills: waybills.length,
    withActual,
    averageCost: withActual > 0 ? fromMinor(divRound(total, BigInt(withActual))) : null,
    totalCost: fromMinor(total),
    returns: fromMinor(returns),
    storage: fromMinor(storage),
    customsDuty: fromMinor(duty),
    creditOnly: { waybills: creditOnlyN, amount: fromMinor(creditOnlySum) },
    byCountry,
    forecastVsActual: {
      count: fvCount,
      forecast: fromMinor(fcSum),
      actual: fromMinor(acSum),
      delta: fromMinor(acSum - fcSum),
      meanAbsDeltaPct: fvCount > 0 ? percent1(absPct.num, absPct.den * BigInt(fvCount)) : null,
      overThreshold: fvCount > 0 ? over : 0,
      byBasis: Object.fromEntries([...byBasis.entries()].map(([k, b]) => [k, { count: b.count, delta: fromMinor(b.delta) }])),
      largest: deviations
        .sort((a, b) => (a.abs === b.abs ? (a.key < b.key ? -1 : 1) : a.abs > b.abs ? -1 : 1))
        .slice(0, 5)
        .map(({ abs: _a, ...d }) => d),
    },
    unconverted,
  };
}
