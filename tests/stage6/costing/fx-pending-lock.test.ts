/**
 * Етап 6, огляд CI2 (§17.8, F10): завершення шарів fx_pending (completeFxPendingLayers — завдання НБУ / «зберегти курс»)
 * бере FINO УСІХ замовлень наслідків одним упорядкованим набором ДО першої синхронізації. До виправлення переоцінка
 * партії робила власний flushValuationResults (FINO + синхронізація замовлення A), а фінальний flush брав FINO(B) уже
 * після синхронізації A (B < A) — з упорядкованою транзакцією (resyncOrders, syncOrderFinanceMany), що тримає FINO(B) і
 * чекає FINO(A), PostgreSQL давав взаємоблокування (40P01). Те саме — rebuildValuationForDemo (демо й тести).
 * Сценарій: партія EUR з двома рядками; рядок 1 отримано без собівартості (receipt_without_cost) — замовлення A продає 1;
 * собівартість EUR без курсу (переоцінка рядка 1 чекає); рядок 2 отримано з EUR без курсу (fx_pending) — замовлення B
 * продає 1; власник додає курс → одне завершення fx_pending + переоцінка партії (наслідки для A і для B).
 */
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { productionBatchLines, productionBatches } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { businessDate } from "~/lib/periods";

const log: string[] = [];
let recording = false;
vi.mock("~/modules/finance/core/locks.server", async (importOriginal) => {
  const orig = await importOriginal<typeof import("~/modules/finance/core/locks.server")>();
  const lockFinanceOrder = async (tx: Parameters<typeof orig.lockFinanceOrder>[0], id: string) => {
    if (recording) log.push(id);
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

import { completeFxPendingLayers } from "~/modules/costing/fx-pending.server";
import { rebuildValuationForDemo } from "~/modules/costing/backfill.server";
import { lockFinanceOrder } from "~/modules/finance/core/locks.server";
import { createBatch, receiveProduction, startProduction, updateBatchCosts } from "~/modules/production/batches.server";
import { OWNER, STAFF } from "../../helpers";
import { insertProduct, stockItemFor } from "../../stage5/helpers";
import { manualRate, move, openCostEnv, order, type CostEnv } from "./db-helpers";

let env: CostEnv;
beforeAll(async () => {
  env = await openCostEnv();
});
afterAll(async () => {
  await env.close();
});

async function scenario(suffix: string, idA: string, idB: string) {
  const { variantIds } = await insertProduct(env.db, `FXL ${suffix}`, [{ sku: `FXL1-${suffix}` }, { sku: `FXL2-${suffix}` }]);
  const [v1, v2] = [variantIds[0]!, variantIds[1]!];
  const s1 = await stockItemFor(env.db, v1);
  const s2 = await stockItemFor(env.db, v2);
  const ctx = env.ctx(OWNER);
  const { batchId } = await createBatch(ctx, { title: `FXL ${suffix}`, costCurrency: "EUR", lines: [{ variantId: v1, quantity: 2, unitCost: null }, { variantId: v2, quantity: 2, unitCost: null }] });
  const version = async () => (await env.db.select().from(productionBatches).where(eq(productionBatches.id, batchId)))[0]!.version;
  await startProduction(ctx, batchId, await version());
  const lines = await env.db.select().from(productionBatchLines).where(eq(productionBatchLines.batchId, batchId));
  const l1 = lines.find((l) => l.variantId === v1)!;
  const l2 = lines.find((l) => l.variantId === v2)!;
  await receiveProduction(env.ctx(STAFF), batchId, { idempotencyKey: randomUUID(), lines: [{ batchLineId: l1.id, good: 2, defective: 0 }] });
  const oA = await order(env.db, v1, 1, { id: idA });
  await move(env.db, { stockItemId: s1, type: "consume_sale", onHandDelta: -1, orderId: oA.orderId, orderLineItemId: oA.lineId });
  await updateBatchCosts(ctx, batchId, await version(), { extraCost: null, costCurrency: "EUR", lines: [{ batchLineId: l1.id, unitCost: "10.00" }, { batchLineId: l2.id, unitCost: "10.00" }] });
  await receiveProduction(env.ctx(STAFF), batchId, { idempotencyKey: randomUUID(), lines: [{ batchLineId: l2.id, good: 2, defective: 0 }] });
  const oB = await order(env.db, v2, 1, { id: idB });
  await move(env.db, { stockItemId: s2, type: "consume_sale", onHandDelta: -1, orderId: oB.orderId, orderLineItemId: oB.lineId });
  return { oA: oA.orderId, oB: oB.orderId };
}

/** Порядок ПЕРШОГО взяття FINO кожного замовлення в транзакції. */
const firstTaken = () => {
  const seen: string[] = [];
  for (const x of log) if (!seen.includes(x)) seen.push(x);
  return seen;
};

describe("fx_pending completion: FINO of every consequence order in ascending order before the first sync (§17.8)", () => {
  it("one completeFxPendingLayers transaction takes FINO(B) before FINO(A) when B < A (no new FINO after a sync)", async () => {
    const A = "f0000000-0000-4000-8000-00000000000a";
    const B = "00000000-0000-4000-8000-00000000000b";
    const { oA, oB } = await scenario("seq", A, B);
    await manualRate(env.db, "EUR", businessDate(new Date()), "48.5000");
    log.length = 0;
    recording = true;
    const r = await env.db.transaction((tx) => completeFxPendingLayers(tx, SYSTEM_ACTOR, { currency: "EUR" }));
    recording = false;
    expect(r).toEqual({ completed: 1 });
    const order = firstTaken().filter((x) => x === oA || x === oB);
    expect(order).toEqual([oB, oA]);
  });

  it("rebuildValuationForDemo: FINO of every order first, in ascending order", async () => {
    log.length = 0;
    recording = true;
    await env.db.transaction((tx) => rebuildValuationForDemo(tx, { mode: "demo" }));
    recording = false;
    const order = firstTaken();
    expect(order.length).toBeGreaterThan(1);
    expect(order).toEqual([...order].sort());
  });

  it.skipIf(!process.env.TEST_DATABASE_URL)("PostgreSQL: a sorted multi-order transaction and completeFxPendingLayers both commit (no 40P01)", async () => {
    const A2 = "f0000000-0000-4000-8000-0000000000aa";
    const B2 = "00000000-0000-4000-8000-0000000000bb";
    await env.db.execute(sql`delete from fx_rates where currency = 'EUR'`);
    const { oA, oB } = await scenario("pg", A2, B2);
    await manualRate(env.db, "EUR", businessDate(new Date()), "48.5000");
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let t2HasB!: () => void;
    const t2Ready = new Promise<void>((r) => (t2HasB = r));
    // T2: як resyncOrders / syncOrderFinanceMany — FINO у порядку зростання: B (менший), потім A.
    const t2 = env.db
      .transaction(async (tx) => {
        await lockFinanceOrder(tx, oB);
        t2HasB();
        await held;
        await lockFinanceOrder(tx, oA);
        return "t2 ok";
      })
      .catch((e: unknown) => `t2 failed: ${String((e as { cause?: { code?: string } }).cause?.code ?? (e as Error).message)}`);
    await t2Ready;
    const t1 = env.db
      .transaction((tx) => completeFxPendingLayers(tx, SYSTEM_ACTOR, { currency: "EUR" }))
      .then(() => "t1 ok")
      .catch((e: unknown) => `t1 failed: ${String((e as { cause?: { code?: string } }).cause?.code ?? (e as Error).message)}`);
    // T1 чекає FINO(B) (до виправлення — уже тримаючи FINO(A) після синхронізації A).
    for (let i = 0; i < 100; i++) {
      const r = (await env.db.execute(sql`select count(*)::int as c from pg_locks where locktype = 'advisory' and not granted`)) as unknown as { rows: Array<{ c: number }> };
      if ((r.rows?.[0]?.c ?? 0) > 0) break;
      await new Promise((res) => setTimeout(res, 50));
    }
    release();
    expect(await Promise.all([t1, t2])).toEqual(["t1 ok", "t2 ok"]);
  }, 30_000);
});
