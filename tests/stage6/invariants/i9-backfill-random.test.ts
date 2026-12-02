/**
 * Етап 6, WP12b (крок S3): інваріант I9 (§20.2, §6.4) на ВИПАДКОВИХ послідовностях рухів із зерном (mulberry32, без
 * нової залежності; зерно — у повідомленнях): довантаження оцінки з нуля (ensureValuationBackfill) дає ТОЙ САМИЙ
 * результат, що покрокова оцінка в хуку applyMovements: оцінки (подія, вид, кількості, вартість, стан після), шари
 * собівартості, стан пулу (C0 — кількості й вартість) і проведені записи журналу (категорія, сума, валюта, дата).
 * Рухи — справжній applyMovements етапу 5 (кілька рухів в одній транзакції, як у потоках складу): відкриття без
 * собівартості, закупівлі з ціною й без, виробництво (запуск → надходження з браком), продажі з дефіцитом (від'ємний
 * залишок), брак (позначення / ремонт / утилізація), коригування, повернення покупця. Повторне довантаження нічого не
 * змінює (I3). Тест існуючого фіксованого сценарію — tests/stage6/costing/hook-db.test.ts («backfill (I9)»); тут —
 * випадкові. PGlite; TEST_DATABASE_URL — PostgreSQL 16.
 */
import { asc, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { financeEntries, inventoryCostLayers, inventoryCostState, inventoryValuationCompletions, inventoryValuations } from "~/db/schema";
import { ensureValuationBackfill } from "~/modules/costing/backfill.server";
import { costState, layersOf, moves, openCostEnv, order, product, valuationsOf, type CostEnv, type MoveInput } from "../costing/db-helpers";

const SEEDS = (process.env.I9_SEEDS ?? "9,90210,31337").split(",").map(Number);

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let env: CostEnv;
beforeAll(async () => {
  env = await openCostEnv();
});
afterAll(async () => {
  await env.close();
});

async function snapshot(stockItemIds: readonly string[]) {
  const out: Record<string, unknown> = {};
  for (const id of stockItemIds) {
    const vals = await valuationsOf(env.db, id);
    const entries = vals.length
      ? await env.db
          .select()
          .from(financeEntries)
          .where(inArray(financeEntries.sourceId, vals.map((v) => v.id)))
          .orderBy(asc(financeEntries.seq))
      : [];
    const byVal = new Map(vals.map((v) => [v.id, v.eventKey]));
    out[id] = {
      vals: vals.map((v) => ({ eventKey: v.eventKey, kind: v.kind, qty: v.qty, knownQty: v.knownQty, unknownQty: v.unknownQty, deficitQty: v.deficitQty, value: v.value, after: [v.knownQtyAfter, v.knownValueAfter, v.unknownQtyAfter, v.deficitQtyAfter] })),
      layers: (await layersOf(env.db, id)).map((l) => [l.kind, l.reason, l.qtyIn, l.qtyOpen, l.valueOpen]),
      state: await costState(env.db, id).then((s) => (s ? [s.knownQty, s.knownValue, s.unknownQty, s.deficitQty, s.lastSeq] : null)),
      entries: entries.map((e) => `${byVal.get(e.sourceId) ?? "?"}|${e.idempotencyKey.replace(/^[^:]+:[0-9a-f-]{36}/, "<val>")}|${e.category}|${e.amount}|${e.currency.trim()}|${e.recognizedOn}`).sort(),
    };
  }
  return out;
}

for (const seed of SEEDS) {
  describe(`I9 backfill from zero = step-by-step valuation, seed ${seed}`, () => {
    it("random movement histories of two products (opening, purchases, production with defects, deficits, defects, adjustments, returns)", async () => {
      const r = mulberry32(seed);
      const int = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
      const items = [await product(env.db), await product(env.db)];
      const bal = items.map(() => ({ onHand: 0, defective: 0, inProduction: 0 }));
      const sales: Array<{ item: number; orderId: string; qty: number }> = [];
      // Відкриття (невідома собівартість) — у половини позицій.
      const first: MoveInput[] = [];
      items.forEach((p, i) => {
        if (r() < 0.5) {
          const q = int(1, 6);
          first.push({ stockItemId: p.stockItemId, type: "opening", onHandDelta: q, idempotencyKey: `opening:i9:${seed}:${p.stockItemId}` });
          bal[i]!.onHand += q;
        }
      });
      if (first.length) await moves(env.db, first);
      for (let step = 0; step < 24; step++) {
        const batch: MoveInput[] = [];
        const n = int(1, 3);
        for (let k = 0; k < n; k++) {
          const i = int(0, items.length - 1);
          const p = items[i]!;
          const b = bal[i]!;
          const kind = int(0, 9);
          if (kind <= 1) {
            const q = int(1, 8);
            const priced = r() < 0.8;
            batch.push({ stockItemId: p.stockItemId, type: "receipt_manual", onHandDelta: q, ...(priced ? { unitCost: `${int(50, 300)}.${String(int(0, 99)).padStart(2, "0")}`, costCurrency: "UAH" } : {}), reason: "purchase" });
            b.onHand += q;
          } else if (kind === 2) {
            const q = int(2, 10);
            batch.push({ stockItemId: p.stockItemId, type: "production_start", inProductionDelta: q, reason: "batch_started" });
            b.inProduction += q;
          } else if (kind === 3 && b.inProduction > 0) {
            const good = int(0, b.inProduction);
            const bad = int(0, b.inProduction - good);
            if (good + bad === 0) continue;
            batch.push({ stockItemId: p.stockItemId, type: "receipt_production", onHandDelta: good, defectiveDelta: bad, inProductionDelta: -(good + bad), unitCost: `${int(80, 200)}.00`, costCurrency: "UAH", reason: "production_receipt" });
            b.onHand += good;
            b.defective += bad;
            b.inProduction -= good + bad;
          } else if (kind <= 5) {
            // Продаж (може піти в мінус — дефіцит без даних, закривається пізнішим надходженням).
            const q = int(1, 4);
            const o = await order(env.db, p.variantId, q);
            batch.push({ stockItemId: p.stockItemId, type: "consume_sale", onHandDelta: -q, orderId: o.orderId, orderLineItemId: o.lineId });
            b.onHand -= q;
            sales.push({ item: i, orderId: o.orderId, qty: q });
          } else if (kind === 6 && b.onHand > 0) {
            batch.push({ stockItemId: p.stockItemId, type: "defect_mark", onHandDelta: -1, defectiveDelta: 1, reason: "damaged_in_warehouse" });
            b.onHand -= 1;
            b.defective += 1;
          } else if (kind === 7 && b.defective > 0) {
            if (r() < 0.5) {
              batch.push({ stockItemId: p.stockItemId, type: "defect_repair", onHandDelta: 1, defectiveDelta: -1, reason: "repaired" });
              b.onHand += 1;
            } else batch.push({ stockItemId: p.stockItemId, type: "defect_writeoff", defectiveDelta: -1, reason: "disposed" });
            b.defective -= 1;
          } else if (kind === 8) {
            const d = r() < 0.5 || b.onHand <= 0 ? 1 : -1;
            batch.push({ stockItemId: p.stockItemId, type: "adjustment", onHandDelta: d, reason: "stocktake" });
            b.onHand += d;
          } else {
            const s = sales.filter((x) => x.item === i && x.qty > 0).at(-1);
            if (!s) continue;
            s.qty -= 1;
            batch.push({ stockItemId: p.stockItemId, type: "receipt_manual", onHandDelta: 1, orderId: s.orderId, reason: "customer_return" });
            b.onHand += 1;
          }
        }
        if (batch.length) await moves(env.db, batch);
      }
      const ids = items.map((p) => p.stockItemId);
      const stepwise = await snapshot(ids);
      // Не порожньо: є оцінки, шари й записи журналу.
      expect(Object.values(stepwise).some((x) => (x as { vals: unknown[] }).vals.length > 3), `seed ${seed}: valuations`).toBe(true);
      expect(Object.values(stepwise).reduce<number>((a, x) => a + (x as { entries: unknown[] }).entries.length, 0), `seed ${seed}: journal entries of valuations`).toBeGreaterThan(0);
      // Довантаження з нуля: стан, шари, оцінки й їхні записи цих позицій видаляються; ensureValuationBackfill оцінює всю
      // історію за seq.
      const vals = await env.db.select({ id: inventoryValuations.id }).from(inventoryValuations).where(inArray(inventoryValuations.stockItemId, ids));
      const valIds = vals.map((v) => v.id);
      if (valIds.length) {
        await env.db.delete(financeEntries).where(inArray(financeEntries.sourceId, valIds));
        await env.db.delete(inventoryValuationCompletions).where(inArray(inventoryValuationCompletions.valuationId, valIds));
      }
      await env.db.delete(inventoryCostLayers).where(inArray(inventoryCostLayers.stockItemId, ids));
      await env.db.delete(inventoryValuations).where(inArray(inventoryValuations.stockItemId, ids));
      for (const id of ids) await env.db.delete(inventoryCostState).where(eq(inventoryCostState.stockItemId, id));
      await ensureValuationBackfill(env.db);
      const backfilled = await snapshot(ids);
      expect(backfilled, `seed ${seed}: backfill from zero = step-by-step`).toEqual(stepwise);
      // I3: повторне довантаження нічого не змінює.
      await ensureValuationBackfill(env.db);
      expect(await snapshot(ids), `seed ${seed}: second backfill`).toEqual(stepwise);
    });
  });
}
