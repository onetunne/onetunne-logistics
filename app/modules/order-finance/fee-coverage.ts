/**
 * Етап 6, WP4 ↔ WP6 (інтеграційний раунд ядра CI2): ЧИСТЕ правило «комісія оплати відома» (docs/stage6-design.md §8.1,
 * §10.3, I16) — ЄДИНЕ джерело і для складника «Комісії» замовлення (sync.server.ts), і для кандидатів суми періоду
 * шлюзу (expenses/allocation.server.ts). Так кожна пара (замовлення, шлюз, місяць) рахується РІВНО ОДИН раз: або рядки
 * комісій Shopify цієї оплати, або частка суми періоду, що її покриває, або прогноз правила шлюзу (лише доки не покрито).
 *
 * Оплата — SUCCESS SALE / CAPTURE з ненульовою сумою (валюта, що не проводиться, — ненульова), що рахується
 * (counted-transactions.ts `transactionCounts`: не тестова, або тестова в тестовому замовленні з includeTestOrders —
 * огляд S5 R2-01). Вона «покрита» (комісія відома), коли має хоч один рядок комісії Shopify (не спір / chargeback, у
 * валюті, що проводиться, на транзакції, що рахується) — або її батьківська AUTHORIZATION (order_transactions.parent_transaction_id = gid
 * батьківської, WP3 з `parentTransaction.id`) має такі рядки: на якому виді транзакції Shopify записує комісію —
 * НЕДОКУМЕНТОВАНО (§8.1). Оплати без жодного оплаченого руху (лише авторизація, імпорт без транзакцій) — запасний
 * шлях: комісія відома, якщо є хоч один рядок комісії; інакше невідома для кожного шлюзу з paymentGatewayNames.
 *
 * Частини комісії (огляд CI2): непокриті оплати групуються за шлюзом (`uncoveredFeeGroups`, база — Σ їхніх сум), і
 * КОЖНА пара (шлюз, вид комісії `payment` → категорія payment_fees / `platform` → platform_fees) має рівно одне джерело
 * (`resolveFeeKind`): частка суми періоду цієї (категорії, шлюзу) → ручна витрата замовлення цієї категорії → позначка
 * власника «Шлюз без комісії» → сума періоду ще не перерахована (I16) → правило шлюзу цього виду (прогноз / «без
 * комісії») → немає правила. Вага замовлення в сумі (категорія, шлюз) — лише прогноз правила цього виду на непокриті
 * оплати шлюзу (`feeKindRule`), НЕ рядки order_finance_forecasts (там одна сума на валюту для всього складника).
 */
import { FEE_RULE_KINDS } from "~/domain/finance";
import { fromMinor, isSupportedCurrency, toMinorForCurrency } from "~/lib/decimal";
import { applicableRule, feeForecast, type FeeRuleKind, type FeeRuleLike } from "~/modules/expenses/fee-rules";
import { transactionCounts } from "./counted-transactions";

/** Тип рядка комісії спору / chargeback (не комісія оплати; категорія chargeback_fees). */
export const DISPUTE_FEE_TYPE_RE = /dispute|chargeback/i;

export interface CoverageTransaction {
  id: string;
  kind: string;
  status: string;
  test: boolean;
  gateway: string | null;
  amount: string;
  currency: string;
  /** Shopify gid транзакції (order_transactions.shopify_transaction_id). */
  shopifyId?: string | null;
  /** Shopify gid батьківської транзакції (order_transactions.parent_transaction_id). */
  parentShopifyId?: string | null;
}

export interface CoverageFee {
  transactionId: string;
  type: string | null;
  currency: string;
}

export interface PaymentFeeCoverage<T extends CoverageTransaction> {
  /** Оплати (SUCCESS SALE / CAPTURE, що рахуються, сума ≠ 0). */
  paid: T[];
  /** Оплати без відомої комісії (ні власних рядків, ні рядків батьківської авторизації). */
  uncovered: T[];
  /** Транзакції (id), що мають рядки комісії оплати. */
  feeTransactionIds: Set<string>;
  /** Хоч один рядок комісії оплати (запасний шлях без оплат). */
  anyFee: boolean;
}

export const isDisputeFeeType = (type: string | null | undefined): boolean => Boolean(type && DISPUTE_FEE_TYPE_RE.test(type));

/** Сума ненульова (валюта, що не проводиться, або пошкоджена сума — вважається ненульовою: факт є, але невідомий). */
export function nonZeroAmount(amount: string, currency: string): boolean {
  if (!isSupportedCurrency(currency)) return true;
  try {
    return toMinorForCurrency(amount, currency) !== 0n;
  } catch {
    return true;
  }
}

/**
 * Покриття комісій по оплатах (§8.1 «Порожній fees = немає даних» — ПО ТРАНЗАКЦІЇ). `includeTest` — тестові транзакції
 * цього замовлення рахуються (counted-transactions.ts `testTransactionsCounted`; типово ні).
 */
export function paymentFeeCoverage<T extends CoverageTransaction>(transactions: readonly T[], fees: readonly CoverageFee[], includeTest = false): PaymentFeeCoverage<T> {
  const isPayment = (t: CoverageTransaction) => transactionCounts(t, includeTest) && (t.kind === "SALE" || t.kind === "CAPTURE") && nonZeroAmount(t.amount, t.currency);
  const success = new Set(transactions.filter((t) => transactionCounts(t, includeTest)).map((t) => t.id));
  const feeTransactionIds = new Set(fees.filter((f) => !isDisputeFeeType(f.type) && isSupportedCurrency(f.currency) && success.has(f.transactionId)).map((f) => f.transactionId));
  const byShopifyId = new Map(transactions.filter((t) => t.shopifyId).map((t) => [t.shopifyId!, t.id]));
  const covered = (t: T) => feeTransactionIds.has(t.id) || Boolean(t.parentShopifyId && feeTransactionIds.has(byShopifyId.get(t.parentShopifyId) ?? ""));
  const paid = transactions.filter(isPayment);
  return { paid, uncovered: paid.filter((t) => !covered(t)), feeTransactionIds, anyFee: feeTransactionIds.size > 0 };
}

/**
 * Шлюзи, комісія яких у замовленні НЕ відома з рядків Shopify (кандидати суми періоду цього шлюзу, §10.3): шлюзи
 * непокритих оплат; без жодної оплати — усі шлюзи paymentGatewayNames, якщо рядків комісії немає зовсім.
 */
export function uncoveredFeeGateways(transactions: readonly CoverageTransaction[], fees: readonly CoverageFee[], paymentGatewayNames: readonly string[], includeTest = false): Set<string> {
  return new Set(uncoveredFeeGroups(transactions, fees, { paymentGatewayNames, orderTotal: null, includeTest }).groups.map((g) => g.gateway).filter((g): g is string => g !== null));
}

// ---------------------------------------------------------------------------------------------------------------
// Частини комісії: (шлюз непокритих оплат) × (вид комісії)
// ---------------------------------------------------------------------------------------------------------------

export interface FeeMoney {
  amount: string;
  currency: string;
}

/** Шлюз непокритих оплат (null — оплата без назви шлюзу / замовлення без оплат і без paymentGatewayNames). */
export interface UncoveredFeeGroup {
  gateway: string | null;
  /** База відсотка правила: Σ непокритих оплат шлюзу (одна валюта, що проводиться), інакше null. */
  base: FeeMoney | null;
}

export interface UncoveredFeeGroups {
  /** Частина комісій відома з рядків Shopify (хоч одна оплата покрита; без оплат — є рядок комісії). */
  shopifyKnown: boolean;
  /** Групи непокритих оплат за шлюзом (у порядку назви; null — останньою). */
  groups: UncoveredFeeGroup[];
}

/**
 * Непокриті частини комісій замовлення (§8.1 по оплаті). Без жодної оплати й без рядків комісії — запасний шлях:
 * кожен шлюз paymentGatewayNames (база — сума замовлення, лише коли шлюз один); без назв — група без шлюзу (невідомо).
 */
export function uncoveredFeeGroups(
  transactions: readonly CoverageTransaction[],
  fees: readonly CoverageFee[],
  fallback: { paymentGatewayNames: readonly string[]; orderTotal: FeeMoney | null; /** Тестові транзакції замовлення рахуються (R2-01). */ includeTest?: boolean },
): UncoveredFeeGroups {
  const c = paymentFeeCoverage(transactions, fees, fallback.includeTest ?? false);
  if (c.paid.length === 0) {
    if (c.anyFee) return { shopifyKnown: true, groups: [] };
    const names = [...new Set(fallback.paymentGatewayNames.filter((g) => g.length > 0))].sort();
    if (names.length === 0) return { shopifyKnown: false, groups: [{ gateway: null, base: null }] };
    const total = fallback.orderTotal && isSupportedCurrency(fallback.orderTotal.currency) ? fallback.orderTotal : null;
    return { shopifyKnown: false, groups: names.map((gateway) => ({ gateway, base: names.length === 1 ? total : null })) };
  }
  const by = new Map<string | null, { minor: bigint; currency: string | null; ok: boolean }>();
  for (const t of c.uncovered) {
    const key = t.gateway && t.gateway.length > 0 ? t.gateway : null;
    const g = by.get(key) ?? { minor: 0n, currency: null, ok: true };
    if (!isSupportedCurrency(t.currency) || (g.currency !== null && g.currency !== t.currency)) g.ok = false;
    else {
      g.currency = t.currency;
      g.minor += toMinorForCurrency(t.amount, t.currency);
    }
    by.set(key, g);
  }
  const groups = [...by.entries()]
    .sort(([a], [b]) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a < b ? -1 : 1))
    .map(([gateway, g]) => ({ gateway, base: g.ok && g.currency ? { amount: fromMinor(g.minor), currency: g.currency } : null }));
  return { shopifyKnown: c.uncovered.length < c.paid.length, groups };
}

/** Вид комісії ↔ категорія журналу / суми періоду. */
export const FEE_KIND_CATEGORY: Readonly<Record<FeeRuleKind, "payment_fees" | "platform_fees">> = { payment: "payment_fees", platform: "platform_fees" };
export const FEE_KINDS: readonly FeeRuleKind[] = FEE_RULE_KINDS;
export function feeKindOfCategory(category: string): FeeRuleKind | null {
  return category === "payment_fees" ? "payment" : category === "platform_fees" ? "platform" : null;
}

/**
 * Правило шлюзу одного виду для групи (§8.1): `absent` — правила цього виду немає (вид не застосовний, поки немає й
 * суми періоду); `zero` — «Без комісії»; `unknown` — правило з відсотком, а бази немає (кілька валют, кілька шлюзів без
 * оплат); `forecast` — рядки (додатні — витрата) у валюті бази / фіксованої частини.
 */
export type FeeKindRule = { state: "absent" } | { state: "zero" } | { state: "unknown" } | { state: "forecast"; lines: FeeMoney[] };

export function feeKindRule(rules: readonly FeeRuleLike[], group: UncoveredFeeGroup, kind: FeeRuleKind, date: string): FeeKindRule {
  if (group.gateway === null || !applicableRule(rules, group.gateway, kind, date)) return { state: "absent" };
  const f = feeForecast(
    rules.filter((r) => r.kind === kind),
    { gateway: group.gateway, date, base: group.base },
  );
  if (f.state === "none") return { state: "unknown" };
  if (f.state === "zero_confirmed") return { state: "zero" };
  return { state: "forecast", lines: f.lines.map((l) => ({ amount: l.amount, currency: l.currency })) };
}

/** Джерело однієї частини (шлюз, вид) — рівно одне (див. шапку файла). */
export type FeeKindSource =
  | { state: "allocated" }
  | { state: "manual" }
  | { state: "zero"; owner: boolean }
  | { state: "awaiting" }
  | { state: "forecast"; lines: FeeMoney[] }
  | { state: "unknown" }
  | { state: "absent" };

/**
 * Порядок джерел частини (§8.1, §10.3): частка поточної версії суми періоду (категорія, шлюз) → ручна витрата
 * замовлення цієї категорії → «Шлюз без комісії» власника → сума періоду покриває, розподіл не перераховано (I16:
 * прогноз не рахується) → правило виду.
 */
export function resolveFeeKind(i: { covering: "allocated" | "awaiting_reallocation" | null; manual: boolean; ownerZero: boolean; rule: FeeKindRule }): FeeKindSource {
  if (i.covering === "allocated") return { state: "allocated" };
  if (i.manual) return { state: "manual" };
  if (i.ownerZero) return { state: "zero", owner: true };
  if (i.covering === "awaiting_reallocation") return { state: "awaiting" };
  if (i.rule.state === "zero") return { state: "zero", owner: false };
  return i.rule;
}

/** Частини групи (шлюз непокритих оплат) з джерелом кожного виду. */
export interface FeeGroupParts {
  gateway: string | null;
  kinds: Readonly<Record<FeeRuleKind, FeeKindSource>>;
  /** Рядки правила видів, покритих сумою періоду (частка / очікує перерахунку) — довідково, не «≈ Прогноз». */
  coveredRuleLines: FeeMoney[];
}

/** Вага замовлення в сумі періоду (категорія, шлюз): прогноз правила виду на непокриті оплати шлюзу (додатний). */
export function feeAllocationWeightLines(groups: UncoveredFeeGroups, rules: readonly FeeRuleLike[], gateway: string, kind: FeeRuleKind, date: string): FeeMoney[] {
  const g = groups.groups.find((x) => x.gateway === gateway);
  if (!g) return [];
  const r = feeKindRule(rules, g, kind, date);
  return r.state === "forecast" ? r.lines : [];
}
