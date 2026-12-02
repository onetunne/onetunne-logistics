/**
 * Етап 6, WP11: фінансові демо-дані не змінюють поведінку етапу 5 (кінцеві залишки, резерви, черга пакування, відстеження,
 * передача в Shopify — ті самі, що в демо без фінансів), і позаминулий місяць закрито (WP11b) за будь-якого дня
 * заповнення (дати демо — відносні: склад замовлень місяця залежить від дня місяця).
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "~/db/client.server";
import * as schema from "~/db/schema";
import { demoCalendar } from "~/db/seed/demo-finance.server";
import { seedDemoData } from "~/db/seed/seed.server";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { addDays, monthEnd } from "~/lib/periods";
import { getMonthOverview } from "~/modules/finance/periods/periods.server";
import { countPackingQueue } from "~/modules/packing/queue.server";
import { shipmentsDueForTracking } from "~/modules/tracking/tracking.server";
import { createTestEnv, OWNER, type TestEnv } from "../../helpers";
import { disableFinanceDemoSeed, enableFinanceDemoSeed } from "./helpers";

async function stage5State(db: Db) {
  const balances = await db
    .select({ sku: sql<string>`coalesce(${schema.productVariants.sku}, ${schema.packagingMaterials.code})`, onHand: schema.inventoryBalances.onHand, reserved: schema.inventoryBalances.reserved, defective: schema.inventoryBalances.defective, inProduction: schema.inventoryBalances.inProduction })
    .from(schema.inventoryBalances)
    .innerJoin(schema.stockItems, eq(schema.stockItems.id, schema.inventoryBalances.stockItemId))
    .leftJoin(schema.productVariants, eq(schema.productVariants.id, schema.stockItems.variantId))
    .leftJoin(schema.packagingMaterials, eq(schema.packagingMaterials.id, schema.stockItems.materialId));
  const reservations = await db
    .select({ n: schema.orders.orderNumber, sku: schema.orderLineItems.sku, q: schema.stockReservations.reservedQty, s: schema.stockReservations.status })
    .from(schema.stockReservations)
    .innerJoin(schema.orders, eq(schema.orders.id, schema.stockReservations.orderId))
    .innerJoin(schema.orderLineItems, eq(schema.orderLineItems.id, schema.stockReservations.orderLineItemId));
  const statuses = await db.select({ n: schema.orders.orderNumber, s: schema.orders.status }).from(schema.orders);
  const alerts = await db
    .select({ sku: sql<string>`coalesce(${schema.productVariants.sku}, ${schema.packagingMaterials.code})`, kind: schema.stockAlerts.kind })
    .from(schema.stockAlerts)
    .innerJoin(schema.stockItems, eq(schema.stockItems.id, schema.stockAlerts.stockItemId))
    .leftJoin(schema.productVariants, eq(schema.productVariants.id, schema.stockItems.variantId))
    .leftJoin(schema.packagingMaterials, eq(schema.packagingMaterials.id, schema.stockItems.materialId))
    .where(eq(schema.stockAlerts.status, "open"));
  const pending = await db.select({ id: schema.inventoryMovements.id }).from(schema.inventoryMovements).where(eq(schema.inventoryMovements.shopifySyncState, "pending"));
  const due = await shipmentsDueForTracking(db, new Date(Date.now() + 2 * 86_400_000), 500, 0);
  const dueOrders = await db.select({ n: schema.orders.orderNumber }).from(schema.orders).where(inArray(schema.orders.id, due.length ? due.map((s) => s.orderId) : ["00000000-0000-0000-0000-000000000000"]));
  return {
    balances: balances.map((b) => JSON.stringify(b)).sort(),
    reservations: reservations.map((r) => JSON.stringify(r)).sort(),
    statuses: statuses.map((s) => `${s.n}:${s.s}`).sort(),
    alerts: alerts.map((a) => `${a.sku}:${a.kind}`).sort(),
    pendingPushes: pending.length,
    packingQueue: await countPackingQueue(db),
    trackingDue: dueOrders.map((o) => o.n).sort(),
    jobs: (await db.select({ type: schema.jobs.type }).from(schema.jobs)).map((j) => j.type).sort(),
  };
}

describe("stage-5 behaviour with the finance demo data", () => {
  let plain: TestEnv;
  let full: TestEnv;
  beforeAll(async () => {
    disableFinanceDemoSeed();
    plain = await createTestEnv();
    enableFinanceDemoSeed();
    full = await createTestEnv();
  }, 240_000);
  afterAll(async () => {
    await plain?.close();
    await full?.close();
  });

  it("final balances, reservations, order statuses, stock alerts, packing queue, tracking and Shopify pushes are unchanged", async () => {
    const a = await stage5State(plain.handle.db);
    const b = await stage5State(full.handle.db);
    expect(b).toEqual(a);
  });

  it("ledger: balances equal the sum of movements; history movements are dated in the past; one extra (EUR) batch", async () => {
    const db = full.handle.db;
    const mismatch = await db.execute(sql`
      select b.stock_item_id from inventory_balances b
      left join (select warehouse_id, stock_item_id, sum(on_hand_delta) oh, sum(reserved_delta) r, sum(defective_delta) d, sum(in_production_delta) p
                 from inventory_movements group by 1, 2) m on m.warehouse_id = b.warehouse_id and m.stock_item_id = b.stock_item_id
      where coalesce(m.oh, 0) <> b.on_hand or coalesce(m.r, 0) <> b.reserved or coalesce(m.d, 0) <> b.defective or coalesce(m.p, 0) <> b.in_production`);
    expect(((mismatch as { rows?: unknown[] }).rows ?? (mismatch as unknown as unknown[])).length).toBe(0);
    const consumed = await db.select({ at: schema.inventoryMovements.createdAt }).from(schema.inventoryMovements).where(eq(schema.inventoryMovements.type, "consume_sale"));
    expect(consumed.length).toBeGreaterThan(0);
    expect(consumed.every((m) => m.at!.getTime() < Date.now() - 86_400_000)).toBe(true);
    const batches = await db.select({ c: sql<number>`count(*)::int` }).from(schema.productionBatches);
    const plainBatches = await plain.handle.db.select({ c: sql<number>`count(*)::int` }).from(schema.productionBatches);
    expect(batches[0]!.c).toBe(plainBatches[0]!.c + 1);
  });
});

describe("the month before last is closed whatever the day of the seed (more boundaries: month-boundaries.test.ts)", () => {
  let env: TestEnv;
  // Заповнення «на кінець місяця» (за 3–4 дні до 1-го числа поточного місяця за Києвом): інший склад замовлень місяців.
  const real = demoCalendar(new Date());
  const at = new Date(`${addDays(real.m0, -3)}T09:00:00.000Z`);
  beforeAll(async () => {
    enableFinanceDemoSeed();
    env = await createTestEnv({ seed: false });
    await seedDemoData({ ...env.ctx(SYSTEM_ACTOR), now: () => at });
  }, 240_000);
  afterAll(async () => {
    await env?.close();
  });

  it("every order recognised in that month is final; ☐ confirmed; closed with «Чистий прибуток»; last month lists what is missing", async () => {
    const cal = demoCalendar(at);
    const db = env.handle.db;
    const recognized = await db
      .select({ n: schema.orders.orderNumber, p: schema.orderFinance.profitState })
      .from(schema.orderFinance)
      .innerJoin(schema.orders, eq(schema.orders.id, schema.orderFinance.orderId))
      .where(and(eq(schema.orderFinance.state, "recognized"), sql`${schema.orderFinance.recognizedOn} between ${cal.m2} and ${monthEnd(cal.m2)}`))
      .orderBy(asc(schema.orders.orderNumber));
    expect(recognized.length).toBeGreaterThan(2);
    expect(recognized.filter((r) => r.p !== "final")).toEqual([]);
    const ctx = { ...env.ctx(OWNER), now: () => at };
    const o = await getMonthOverview(ctx, cal.m2);
    expect([o.status, o.netProfitEligible, o.checklist.allConfirmed, o.liveCurrencies]).toEqual(["closed", true, true, []]);
    const m1 = await getMonthOverview(ctx, cal.m1);
    expect(m1.checklist.canClose).toBe(false);
  });
});
