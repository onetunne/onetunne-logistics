/**
 * Етап 6, WP4 ↔ WP6 (інтеграційний раунд ядра CI2): ЧИСТЕ правило «комісія оплати відома» (docs/stage6-design.md §8.1,
 * §10.3, I16) — ЄДИНЕ джерело і для складника «Комісії» замовлення (sync.server.ts), і для кандидатів суми періоду
 * шлюзу (expenses/allocation.server.ts). Так кожна пара (замовлення, шлюз, місяць) рахується РІВНО ОДИН раз: або рядки
 * комісій Shopify цієї оплати, або частка суми періоду, що її покриває, або прогноз правила шлюзу (лише доки не покрито).
 *
 * Оплата — SUCCESS, не тестова SALE / CAPTURE з ненульовою сумою (валюта, що не проводиться, — ненульова). Вона
 * «покрита» (комісія відома), коли має хоч один рядок комісії Shopify (не спір / chargeback, у валюті, що проводиться, на
 * SUCCESS не тестовій транзакції) — або її батьківська AUTHORIZATION (order_transactions.parent_transaction_id = gid
 * батьківської, WP3 з `parentTransaction.id`) має такі рядки: на якому виді транзакції Shopify записує комісію —
 * НЕДОКУМЕНТОВАНО (§8.1). Оплати без жодного оплаченого руху (лише авторизація, імпорт без транзакцій) — запасний
 * шлях: комісія відома, якщо є хоч один рядок комісії; інакше невідома для кожного шлюзу з paymentGatewayNames.
 */
import { isSupportedCurrency, toMinorForCurrency } from "~/lib/decimal";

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
  /** Оплати (SUCCESS, не тестові SALE / CAPTURE, сума ≠ 0). */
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

const isPayment = (t: CoverageTransaction) => t.status === "SUCCESS" && !t.test && (t.kind === "SALE" || t.kind === "CAPTURE") && nonZeroAmount(t.amount, t.currency);

/** Покриття комісій по оплатах (§8.1 «Порожній fees = немає даних» — ПО ТРАНЗАКЦІЇ). */
export function paymentFeeCoverage<T extends CoverageTransaction>(transactions: readonly T[], fees: readonly CoverageFee[]): PaymentFeeCoverage<T> {
  const success = new Set(transactions.filter((t) => t.status === "SUCCESS" && !t.test).map((t) => t.id));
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
export function uncoveredFeeGateways(transactions: readonly CoverageTransaction[], fees: readonly CoverageFee[], paymentGatewayNames: readonly string[]): Set<string> {
  const c = paymentFeeCoverage(transactions, fees);
  if (c.paid.length > 0) return new Set(c.uncovered.map((t) => t.gateway).filter((g): g is string => Boolean(g)));
  return c.anyFee ? new Set() : new Set(paymentGatewayNames);
}
