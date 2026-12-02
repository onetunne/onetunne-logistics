/**
 * Етап 6, огляд S5 (R3-07, R10-44): собівартість у статистиці виробництва вирішує САМ сервіс за актором
 * (canFinance(actor, "view") — finance.view І роль власника), а не прапорець викликача. До виправлення
 * loadProductionStats(db, { includeCosts }) повертав суми будь-кому, кому викликач передав true; майбутній виклик
 * (команда Telegram / ШІ), що слідував коментарю «викликач передає can(actor, "finance.view")», віддав би суми
 * підробленому працівнику з дозволом finance.view.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { productionBatchLines, productionBatches } from "~/db/schema";
import type { Actor } from "~/domain/permissions";
import { businessDate } from "~/lib/periods";
import { createBatch, receiveProduction, startProduction } from "~/modules/production/batches.server";
import { loadProductionStats } from "~/modules/production/stats.server";
import { OWNER, STAFF } from "../../helpers";
import { insertProduct } from "../../stage5/helpers";
import { openCostEnv, type CostEnv } from "./db-helpers";

/** Підроблений актор: finance.view у наборі дозволів, але роль staff (обхід resolvePermissions). */
const FORGED: Actor = { ...STAFF, id: "forged-stats", permissions: new Set([...STAFF.permissions, "finance.view", "finance.manage"]) };

let env: CostEnv;
beforeAll(async () => {
  env = await openCostEnv();
});
afterAll(async () => {
  await env.close();
});

describe("production statistics: costs decided inside the service (R3-07)", () => {
  it("owner → costs; staff and a forged staff with finance.view → costs = null (no amounts at all)", async () => {
    const tag = randomUUID().slice(0, 8);
    const { variantIds } = await insertProduct(env.db, `Stats access ${tag}`, [{ sku: `SA-${tag}`, model: "SA", color: "C" }]);
    const { batchId } = await createBatch(env.ctx(OWNER), { title: "Доступ до собівартості", costCurrency: "UAH", lines: [{ variantId: variantIds[0]!, quantity: 4, unitCost: "25.00" }] });
    const version = (await env.db.select().from(productionBatches).where(eq(productionBatches.id, batchId)))[0]!.version;
    await startProduction(env.ctx(OWNER), batchId, version);
    const [line] = await env.db.select().from(productionBatchLines).where(eq(productionBatchLines.batchId, batchId));
    await receiveProduction(env.ctx(STAFF), batchId, { idempotencyKey: randomUUID(), lines: [{ batchLineId: line!.id, good: 4, defective: 0 }] });
    const today = businessDate(new Date());

    const owner = await loadProductionStats(env.db, { today, period: "30", actor: OWNER });
    expect(owner.costs).toEqual({ totals: [{ currency: "UAH", amount: "100.00", goodUnits: 4, perGoodUnit: "25.00" }], unitsWithoutCost: 0 });
    for (const actor of [STAFF, FORGED]) {
      const s = await loadProductionStats(env.db, { today, period: "30", actor });
      expect(s.costs, actor.id).toBeNull();
      expect(s.totals).toMatchObject({ good: 4, defective: 0 });
      expect(JSON.stringify(s)).not.toContain("100.00");
    }
  });

  it("the options have no caller flag: includeCosts is a type error", () => {
    // @ts-expect-error — прапорця викликача більше немає (R3-07).
    const call = () => loadProductionStats(env.db, { today: "2026-01-01", period: "30", includeCosts: true });
    expect(typeof call).toBe("function");
  });

  it("R10-44: service contracts name canFinance(actor, \"view\"), not can(actor, \"finance.view\"), as the caller's gate", () => {
    const root = path.resolve(__dirname, "../../..");
    for (const file of ["app/modules/inventory/ledger.server.ts", "app/modules/production/queries.server.ts", "app/modules/production/stats.server.ts"]) {
      const src = fs.readFileSync(path.join(root, file), "utf8");
      expect(src, file).not.toMatch(/викликач передає\s*\*?\s*can\(actor, "finance\.view"\)/);
    }
  });
});
