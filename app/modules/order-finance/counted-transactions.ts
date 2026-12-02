/**
 * Етап 6, S5 (огляд R2-01): ЄДИНЕ правило «транзакція Shopify рахується у фінансах замовлення» (docs/stage6-design.md
 * §2.4, §2.5, §8.1, D-25). Транзакція рахується, коли вона SUCCESS і або не тестова (`OrderTransaction.test = false`),
 * або тестові транзакції цього замовлення рахуються: замовлення тестове (`orders.shopify_test`) І в налаштуваннях
 * увімкнено «Враховувати тестові замовлення» (§2.5 — «враховує їх як звичайні»; на тестовому магазині Bogus Gateway
 * усі транзакції тестові). Тестова транзакція у звичайному замовленні не рахується ніколи.
 *
 * Одне правило для: «Оплачено покупцем» (card.server.ts), покриття комісій (fee-coverage.ts — складник «Комісії» WP4 і
 * кандидати суми періоду шлюзу WP6, expenses/allocation.server.ts), записів комісій і коригувань курсу (plan.ts), дати
 * оплати (recognition.ts `paymentDateOf`, SQL `sqlCountedTransaction` — list.server.ts) і sync.server.ts.
 */
import { sql, type SQL } from "drizzle-orm";

export interface CountableTransaction {
  status: string;
  test: boolean;
}

/** Тестові транзакції замовлення рахуються (замовлення тестове І увімкнено includeTestOrders). */
export function testTransactionsCounted(orderTest: boolean, includeTestOrders: boolean): boolean {
  return orderTest && includeTestOrders;
}

/** Транзакція рахується: SUCCESS і (не тестова або тестові транзакції цього замовлення рахуються). */
export function transactionCounts(t: CountableTransaction, includeTest: boolean): boolean {
  return t.status === "SUCCESS" && (!t.test || includeTest);
}

/** SUCCESS-транзакція, яку НЕ враховано лише тому, що вона тестова (для пояснення «—» замість «0,00», F4). */
export function transactionExcludedAsTest(t: CountableTransaction, includeTest: boolean): boolean {
  return t.status === "SUCCESS" && t.test && !includeTest;
}

/**
 * Те саме правило в SQL: `alias` — псевдонім order_transactions, `orderTest` — вираз orders.shopify_test того самого
 * замовлення, `includeTestOrders` — налаштування фінансів.
 */
export function sqlCountedTransaction(alias: string, orderTest: SQL, includeTestOrders: boolean): SQL {
  const t = sql.raw(alias);
  return includeTestOrders ? sql`${t}.status = 'SUCCESS' and (not ${t}.test or ${orderTest})` : sql`${t}.status = 'SUCCESS' and not ${t}.test`;
}
