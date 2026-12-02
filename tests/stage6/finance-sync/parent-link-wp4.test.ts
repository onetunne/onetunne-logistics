/**
 * Етап 6, CI2 (WP3 ↔ WP4, §8.1): зв'язок CAPTURE → AUTHORIZATION наскрізно — від розібраної відповіді Shopify (фікстура
 * OtOrderFinance) через запис фактів WP3 (writeOrderFinanceFacts у finance.sync_order) до складника «Комісії» WP4
 * (справжній syncOrderFinance у тій самій транзакції, без імітації).
 * WP3 пише `order_transactions.parent_transaction_id` = `parentTransaction.id` (gid), а `shopify_transaction_id` = `id`
 * (gid) — той самий формат; WP4 (facts.server: shopifyId / parentShopifyId) і спільне правило fee-coverage.ts
 * зіставляють їх: рядки комісії, записані на авторизації, покривають її списання (комісія відома, не «немає даних»).
 * Без зв'язку (parentTransaction = null) та сама оплата — без відомої комісії.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { orderFinance, orderTransactionFees, orderTransactions } from "~/db/schema";
import { parseOrderComponents } from "~/modules/finance/core/states";
import { paymentFeeCoverage, uncoveredFeeGateways } from "~/modules/order-finance/fee-coverage";
import { loadOrderFinanceFacts } from "~/modules/order-finance/facts.server";
import { fee, g2Fixture, transaction } from "../fixtures/shopify-finance";
import { openFinanceSyncEnv, type FinanceSyncEnv } from "./helpers";

let env: FinanceSyncEnv;
beforeAll(async () => {
  env = await openFinanceSyncEnv();
});
afterAll(async () => {
  await env.close();
});

const gid = (n: number) => `gid://shopify/Order/${n}`;

/** G2 (69,50 EUR), але оплата — авторизація з комісією + списання без рядків комісії (зв'язок — за бажанням). */
function authCaptureFixture(n: number, linked: boolean) {
  const fx = g2Fixture(gid(n), `gid://shopify/LineItem/${n}1`);
  const auth = transaction({ kind: "AUTHORIZATION", amount: "69.50", processedAt: "2026-10-05T09:00:00Z", fees: [fee("2.32")] });
  const capture = transaction({ kind: "CAPTURE", amount: "69.50", processedAt: "2026-10-05T09:05:00Z" });
  capture.parentTransaction = linked ? { id: auth.id } : null;
  fx.finance.transactions = [auth, capture];
  return { fx, auth, capture };
}

async function feesOf(orderId: string) {
  const [f] = await env.db.select().from(orderFinance).where(eq(orderFinance.orderId, orderId));
  return parseOrderComponents(f?.components)?.fees ?? null;
}

describe("CAPTURE → AUTHORIZATION fee coverage from a parsed Shopify answer (WP3 writeFacts → WP4)", () => {
  it("WP3 stores the parent as the same gid format as shopify_transaction_id; WP4 matches it → the capture's fee is known", async () => {
    const orderId = await env.createOrder(9301);
    const { fx, auth, capture } = authCaptureFixture(9301, true);
    env.store.set(gid(9301), fx);
    expect(await env.sync(gid(9301))).toMatchObject({ status: "synced" });

    const rows = await env.db.select().from(orderTransactions).where(eq(orderTransactions.orderId, orderId));
    const a = rows.find((r) => r.kind === "AUTHORIZATION")!;
    const c = rows.find((r) => r.kind === "CAPTURE")!;
    // Той самий ідентифікатор: gid батьківської = shopify_transaction_id авторизації (не числовий id, не внутрішній uuid).
    expect(a.shopifyTransactionId).toBe(auth.id);
    expect(c.shopifyTransactionId).toBe(capture.id);
    expect(c.parentTransactionId).toBe(a.shopifyTransactionId);
    expect(c.parentTransactionId).toMatch(/^gid:\/\/shopify\/OrderTransaction\/\d+$/);
    const fees = await env.db.select().from(orderTransactionFees).where(eq(orderTransactionFees.orderId, orderId));
    expect(fees.map((f) => [f.transactionId, f.amount])).toEqual([[a.id, "2.32"]]);

    // WP4 читає ті самі значення (facts.server) і спільне правило бачить оплату покритою.
    const facts = (await loadOrderFinanceFacts(env.db, orderId))!;
    const ft = facts.transactions.find((t) => t.kind === "CAPTURE")!;
    expect(ft).toMatchObject({ shopifyId: capture.id, parentShopifyId: auth.id });
    const cov = paymentFeeCoverage(facts.transactions, facts.fees);
    expect(cov.paid.map((t) => t.kind)).toEqual(["CAPTURE"]);
    expect(cov.uncovered).toEqual([]);
    expect([...uncoveredFeeGateways(facts.transactions, facts.fees, ["shopify_payments"])]).toEqual([]);

    // Справжній WP4 у транзакції WP3: комісія відома (Shopify), не «немає даних» і не прогноз правила.
    const f = await feesOf(orderId);
    expect(f).toMatchObject({ basis: "shopify" });
    expect(["forecast", "actual"]).toContain(f!.state);
    expect(f!.reason ?? null).not.toBe("no_fee_data");
  });

  it("without the parent link the same capture has no known fee (empty fees = no data, §8.1) — never 0", async () => {
    const orderId = await env.createOrder(9302);
    const { fx } = authCaptureFixture(9302, false);
    env.store.set(gid(9302), fx);
    expect(await env.sync(gid(9302))).toMatchObject({ status: "synced" });
    const [c] = (await env.db.select().from(orderTransactions).where(eq(orderTransactions.orderId, orderId))).filter((r) => r.kind === "CAPTURE");
    expect(c!.parentTransactionId).toBeNull();
    const facts = (await loadOrderFinanceFacts(env.db, orderId))!;
    expect(paymentFeeCoverage(facts.transactions, facts.fees).uncovered.map((t) => t.kind)).toEqual(["CAPTURE"]);
    const f = await feesOf(orderId);
    expect(f!.state).toBe("missing");
    expect(f!.actual).toEqual([]);
  });
});
