/**
 * Етап 6, огляд S5 (R8-28, §17.8 / F10): масове підтвердження підказок собівартості Shopify (confirmCostSuggestions) —
 * одна транзакція на кілька позицій. До виправлення кожна підказка робила власний flushValuationResults: FINO замовлень
 * підказки 2 бралося ПІСЛЯ синхронізації замовлень підказки 1 (нове FINO після синхронізації іншого замовлення), і з
 * упорядкованою транзакцією (syncOrderFinanceMany, перерахунок розподілу витрат), що тримає FINO(менше) і чекає
 * FINO(більше), PostgreSQL давав взаємоблокування 40P01. Тепер: FIOP усіх підказок → баланси всіх позицій одним
 * викликом → наслідки збираються (saveManualCostTx(..., { collect })) → ОДИН flush (FINO об'єднання до першої
 * синхронізації).
 * Сценарій: дві позиції продані без собівартості в замовленнях HIGH і LOW (LOW < HIGH); підказка позиції HIGH —
 * новіша (обробляється першою); власник підтверджує обидві «до вже проданих».
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { stockItemCosts } from "~/db/schema";
import { businessDate } from "~/lib/periods";

const log: string[] = [];
let recording = false;
vi.mock("~/modules/finance/core/locks.server", async (importOriginal) => {
  const orig = await importOriginal<typeof import("~/modules/finance/core/locks.server")>();
  const lockFinanceOrder = async (tx: Parameters<typeof orig.lockFinanceOrder>[0], id: string) => {
    if (recording) log.push(`fino:${id}`);
    return orig.lockFinanceOrder(tx, id);
  };
  return {
    ...orig,
    lockFinanceOrder,
    lockFinanceOrders: async (tx: Parameters<typeof orig.lockFinanceOrder>[0], ids: readonly string[]) => {
      for (const id of [...new Set(ids)].sort()) await lockFinanceOrder(tx, id);
    },
  };
});
vi.mock("~/modules/order-finance/sync.server", async (importOriginal) => {
  const orig = await importOriginal<typeof import("~/modules/order-finance/sync.server")>();
  return {
    ...orig,
    syncOrderFinance: async (...args: Parameters<typeof orig.syncOrderFinance>) => {
      if (recording) log.push(`sync:${args[2]}`);
      return orig.syncOrderFinance(...args);
    },
  };
});

import { confirmCostSuggestions } from "~/modules/costing/shopify-costs.server";
import { lockFinanceOrder } from "~/modules/finance/core/locks.server";
import { OWNER } from "../../helpers";
import { costState, move, openCostEnv, order, product, type CostEnv } from "./db-helpers";

let env: CostEnv;
beforeAll(async () => {
  env = await openCostEnv();
});
afterAll(async () => {
  await env.close();
});

/** Позиція, продана без собівартості в замовленні `orderId`, і непідтверджена підказка Shopify 90.00 UAH. */
async function soldWithoutCost(orderId: string) {
  const p = await product(env.db);
  await move(env.db, { stockItemId: p.stockItemId, type: "opening", onHandDelta: 5, idempotencyKey: `opening:r828:${p.stockItemId}` });
  const o = await order(env.db, p.variantId, 3, { id: orderId });
  await move(env.db, { stockItemId: p.stockItemId, type: "consume_sale", onHandDelta: -3, orderId: o.orderId, orderLineItemId: o.lineId });
  const [s] = await env.db
    .insert(stockItemCosts)
    .values({
      stockItemId: p.stockItemId,
      unitCost: "90.00",
      currency: "UAH",
      effectiveFrom: businessDate(new Date()),
      source: "shopify_unit_cost",
      confirmed: false,
      createdBy: OWNER.id,
    })
    .returning({ id: stockItemCosts.id });
  return { stockItemId: p.stockItemId, suggestionId: s!.id };
}

async function scenario(low: string, high: string) {
  // Позицію замовлення HIGH створено першою («Costing test N» < «Costing test N+1»): loadSuggestions (за назвою товару)
  // обробляє її підказку першою — до виправлення FINO(HIGH) бралося й синхронізувалося раніше за FINO(LOW).
  const a = await soldWithoutCost(high);
  const b = await soldWithoutCost(low);
  return { a, b };
}

const confirm = (ids: string[]) =>
  confirmCostSuggestions(env.ctx(OWNER), { operationId: randomUUID(), suggestionIds: ids, effectiveFrom: businessDate(new Date()), applyToStock: true, applyToSold: true });

describe("confirmCostSuggestions: one flush, FINO of every order before the first sync (§17.8, R8-28)", () => {
  it("FINO(LOW) and FINO(HIGH) are both taken (ascending) before the first syncOrderFinance; each order synced once", async () => {
    const LOW = "00000000-0000-4000-8000-000000000c01";
    const HIGH = "f0000000-0000-4000-8000-000000000c01";
    const { a, b } = await scenario(LOW, HIGH);
    log.length = 0;
    recording = true;
    const r = await confirm([a.suggestionId, b.suggestionId]);
    recording = false;
    expect(r).toMatchObject({ confirmed: 2, duplicates: 0, completedSoldUnits: 6, completedStockUnits: 4 });
    const firstSync = log.findIndex((x) => x.startsWith("sync:"));
    expect(firstSync).toBeGreaterThan(0);
    // Жодного нового FINO після першої синхронізації (до виправлення: fino:HIGH, sync:HIGH, fino:LOW, sync:LOW).
    expect(log.slice(firstSync).filter((x) => x.startsWith("fino:") && !log.slice(0, firstSync).includes(x))).toEqual([]);
    const taken: string[] = [];
    for (const x of log) if (x.startsWith("fino:") && !taken.includes(x)) taken.push(x);
    expect(taken).toEqual([`fino:${LOW}`, `fino:${HIGH}`]);
    expect(log.filter((x) => x.startsWith("sync:"))).toEqual([`sync:${LOW}`, `sync:${HIGH}`]);
    for (const s of [a, b]) {
      const st = await costState(env.db, s.stockItemId);
      expect([st!.knownQty, st!.knownValue, st!.unknownQty]).toEqual([2, "180.00", 0]);
    }
  });

  it.skipIf(!process.env.TEST_DATABASE_URL)(
    "PostgreSQL: an ascending multi-order transaction (FINO LOW → HIGH) and confirmCostSuggestions both commit (no 40P01)",
    async () => {
      const LOW = "00000000-0000-4000-8000-000000000c02";
      const HIGH = "f0000000-0000-4000-8000-000000000c02";
      const { a, b } = await scenario(LOW, HIGH);
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      let t2HasLow!: () => void;
      const t2Ready = new Promise<void>((r) => (t2HasLow = r));
      const code = (e: unknown) => String((e as { cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code ?? (e as Error).message);
      // T2: як syncOrderFinanceMany / перерахунок розподілу — FINO у порядку зростання: LOW, потім HIGH.
      const t2 = env.db
        .transaction(async (tx) => {
          await lockFinanceOrder(tx, LOW);
          t2HasLow();
          await held;
          await lockFinanceOrder(tx, HIGH);
          return "t2 ok";
        })
        .catch((e: unknown) => `t2 failed: ${code(e)}`);
      await t2Ready;
      const t1 = confirm([a.suggestionId, b.suggestionId])
        .then(() => "t1 ok")
        .catch((e: unknown) => `t1 failed: ${code(e)}`);
      // T1 чекає FINO(LOW) (до виправлення — уже тримаючи FINO(HIGH) після синхронізації HIGH).
      let waited = false;
      for (let i = 0; i < 200; i++) {
        const r = (await env.db.execute(sql`select count(*)::int as c from pg_locks where locktype = 'advisory' and not granted`)) as unknown as { rows: Array<{ c: number }> };
        if ((r.rows?.[0]?.c ?? 0) > 0) {
          waited = true;
          break;
        }
        await new Promise((res) => setTimeout(res, 50));
      }
      expect(waited).toBe(true);
      release();
      expect(await Promise.all([t1, t2])).toEqual(["t1 ok", "t2 ok"]);
      for (const s of [a, b]) {
        const st = await costState(env.db, s.stockItemId);
        expect([st!.knownQty, st!.knownValue, st!.unknownQty]).toEqual([2, "180.00", 0]);
      }
    },
    60_000,
  );
});
