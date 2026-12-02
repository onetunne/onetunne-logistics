/**
 * Етап 6, S5 (R8-31): write-команди складу виконують перевірку operationId і запис в ОДНІЙ транзакції
 * (withOperationLock, один клієнт pg). Паралельні запити на одному клієнті pg@8 ставить у чергу з попередженням, pg@9
 * їх відхилятиме (правило app/lib/sequential.ts). До виправлення operationIdOwners запускав два запити через
 * Promise.all на транзакції. Тест фіксує кожен виклик client.query, зроблений, поки цей самий клієнт ще виконує
 * попередній запит. Лише справжній PostgreSQL (TEST_DATABASE_URL); на PGlite пропускається. Дані вигадані.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBatch, startProduction } from "~/modules/production/batches.server";
import { runWarehouseCommand, type WarehouseCommandOutcome } from "~/modules/warehouse/commands.server";
import { OWNER, STAFF, createTestEnv, type TestEnv } from "../helpers";
import { insertMaterial, insertProduct } from "./helpers";

const PG = Boolean(process.env.TEST_DATABASE_URL);
let env: TestEnv;
let batchNumber = "";

type ClientInternals = { _activeQuery?: unknown; _queryQueue?: unknown[] };
const overlaps: string[] = [];
let watching = false;
const originalQuery = pg.Client.prototype.query;

beforeAll(async () => {
  if (!PG) return;
  env = await createTestEnv({ seed: false });
  const db = env.handle.db;
  const p = await insertProduct(db, "Tx Sequential Test", [{ sku: "TXS-A", color: "Ash" }]);
  await insertMaterial(db, "txs_box");
  const ctx = env.ctx(OWNER);
  const b = await createBatch(ctx, { title: "Tx sequential batch", lines: [{ variantId: p.variantIds[0]!, quantity: 10, unitCost: "50.00" }], costCurrency: "UAH" });
  await startProduction(ctx, b.batchId, 1);
  batchNumber = b.number;
  // Виклик query, коли клієнт уже виконує запит (або має чергу) — паралельний запит на одному з'єднанні.
  (pg.Client.prototype as { query: unknown }).query = function (this: ClientInternals, ...args: unknown[]) {
    if (watching && (this._activeQuery || (this._queryQueue?.length ?? 0) > 0)) {
      const first = args[0];
      const text = typeof first === "string" ? first : ((first as { text?: string } | undefined)?.text ?? "");
      overlaps.push(text.slice(0, 60));
    }
    return (originalQuery as (...a: unknown[]) => unknown).apply(this, args);
  };
}, 120_000);
afterAll(async () => {
  pg.Client.prototype.query = originalQuery;
  if (PG) await env.close();
});

const outcomeOf = (o: WarehouseCommandOutcome): string =>
  o.status === "ok" ? String((o.data as { result: string }).result) : o.status === "error" ? o.code : o.status;

describe.skipIf(!PG)("R8-31: warehouse write commands never run concurrent queries on the transaction client", () => {
  it("receive_stock, mark_defective, material_receive and receive_production (confirmed) issue their queries one at a time", async () => {
    const run = (name: string, input: unknown) => runWarehouseCommand(env.ctx(STAFF), name, input, { via: "telegram", confirmed: true });
    overlaps.length = 0;
    watching = true;
    try {
      const results = [
        await run("receive_stock", { sku: "TXS-A", quantity: 3, reason: "found", operationId: randomUUID() }),
        await run("mark_defective", { sku: "TXS-A", quantity: 1, reason: "other", operationId: randomUUID() }),
        await run("material_receive", { code: "txs_box", quantity: 5, operationId: randomUUID() }),
        await run("receive_production", { batchNumber, lines: [{ sku: "TXS-A", good: 2, defective: 0 }], operationId: randomUUID() }),
      ];
      expect(results.map(outcomeOf)).toEqual(["received", expect.any(String), "received", "received"]);
      expect(results.every((r) => r.status === "ok")).toBe(true);
    } finally {
      watching = false;
    }
    expect(overlaps).toEqual([]);
  });
});
