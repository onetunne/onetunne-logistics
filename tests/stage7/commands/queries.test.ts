/**
 * Етап 7 (S7-1): запити читання командного шару дають ТІ САМІ числа, що й наявні сервіси (без дублювання правил):
 * - ot_orders_find ↔ find_orders асистента (та сама семантика noWaybill / hasProblems / статус / країна);
 *   затримка ↔ delayCondition масових операцій (S7-3);
 * - ot_problems_summary ↔ queryProblems (розділ «Проблеми»): загальна кількість, замовлення, фасети категорій;
 * - ot_bulk_candidates ↔ computeBulkCandidates (перегляд сторінки /bulk/:kind) + бракуючі дозволи виду;
 * - ot_shipments_overview: група carrier_deleted ↔ isDeletedAtCarrier; групи не перетинаються;
 * - ot_packing_queue ↔ listPackingQueue (лічильники вкладок);
 * - ot_stock / ot_production_status / ot_restock_recommendations ↔ команди складу (velocity → salesPerDay);
 * - ot_form_link: дозвіл форми, неоднозначний / не знайдений SKU, посилання на форму;
 * - ot_operation_status: свої / чужі / усі (власник), operation_id у журналі;
 * - ot_order_status: коди й поля без значень, доступні дії за дозволами.
 */
import { and, desc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bulkOperationItems, bulkOperations, commandJournal, orders, productionBatches, shipments } from "~/db/schema";
import type { Actor } from "~/domain/permissions";
import { runAssistantTool } from "~/modules/assistant/tools.server";
import { computeBulkCandidates } from "~/modules/bulk-operations/candidates.server";
import { delayCondition } from "~/modules/bulk-operations/filter.server";
import type { BulkFilter } from "~/modules/commands/catalog";
import { executeCommand } from "~/modules/commands/dispatch.server";
import { DELAY_KINDS, BULK_PAGE_KINDS } from "~/modules/commands/types";
import { validateOrderById } from "~/modules/orders/workflow.server";
import { isDeletedAtCarrier } from "~/modules/packing/packing.server";
import { listPackingQueue } from "~/modules/packing/queue.server";
import { queryProblems } from "~/modules/problems/problems.server";
import { runWarehouseCommand, type RecommendationsResult, type StockSummaryResult } from "~/modules/warehouse/commands.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import { insertProduct } from "../../stage5/helpers";
import { OWNER, seedFictionalOrders, STAFF } from "./helpers";

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv();
  await seedFictionalOrders(env.handle.db, 60, new Date());
}, 300_000);
afterAll(async () => {
  await env.close();
});

async function run<T = Record<string, unknown>>(name: string, input: unknown, actor: Actor = OWNER): Promise<T> {
  const r = await executeCommand(env.ctx(actor), { channel: "sidekick", name, input });
  if (!r.ok) throw new Error(`${name} ${JSON.stringify(input)} → ${r.code}`);
  return r.output as T;
}

describe("ot_orders_find", () => {
  it("matches the assistant's find_orders for the shared filters", async () => {
    for (const input of [{}, { noWaybill: true }, { noWaybill: false }, { hasProblems: true }, { hasProblems: false }, { country: "DE" }, { status: "paid" }]) {
      const mine = await run<{ total: number; orders: Array<{ orderNumber: string }> }>("ot_orders_find", "status" in input ? { status: [input.status] } : input);
      const theirs = await runAssistantTool(env.ctx(OWNER), "find_orders", { ...input, limit: 50 });
      expect(theirs.status).toBe("ok");
      const data = (theirs as { data: { total: number; orders: Array<{ orderNumber: string }> } }).data;
      expect(mine.total, JSON.stringify(input)).toBe(data.total);
      expect(mine.orders.map((o) => o.orderNumber), JSON.stringify(input)).toEqual(data.orders.slice(0, 20).map((o) => o.orderNumber));
    }
  });

  it("delay filter = delayCondition of bulk operations; each row reports its delay kind", async () => {
    let nonEmpty = 0;
    for (const kind of DELAY_KINDS) {
      const out = await run<{ total: number; orders: Array<{ delay: string | null }> }>("ot_orders_find", { delay: kind });
      const rows = (await env.handle.db.execute(sql`select count(*)::int as c from "orders" where ${delayCondition(kind, new Date())}`)) as unknown as { rows: Array<{ c: number }> };
      expect(out.total, kind).toBe(Number(rows.rows[0]!.c));
      for (const o of out.orders) expect([kind, "delivery_problem"], kind).toContain(o.delay);
      if (out.total > 0) nonEmpty++;
    }
    expect(nonEmpty).toBeGreaterThanOrEqual(2);
  });

  it("problemCode / problemCategory / priority / dates narrow the list; limit is honoured", async () => {
    const byCode = await run<{ total: number; orders: Array<{ problemCodes: string[] }> }>("ot_orders_find", { problemCode: "POSTAL_CODE_MISSING" });
    expect(byCode.total).toBeGreaterThan(0);
    const all = await run<{ total: number }>("ot_orders_find", {});
    const urgent = await run<{ total: number; orders: Array<{ priority: string }> }>("ot_orders_find", { priority: "urgent", limit: 3 });
    expect(urgent.orders.length).toBeLessThanOrEqual(3);
    expect(urgent.orders.every((o) => o.priority === "urgent")).toBe(true);
    expect(urgent.total).toBeLessThan(all.total);
    const future = await run<{ total: number }>("ot_orders_find", { placedFrom: "2099-01-01" });
    expect(future.total).toBe(0);
  });
});

describe("ot_order_status", () => {
  it("codes and field names without values; actions follow permissions", async () => {
    // Демо-замовлення в тестах не перевірені — перевірка даних відкриває POSTAL_CODE_MISSING для #1004 (сценарій демо).
    await validateOrderById(env.ctx(OWNER), await env.orderId("#1004"), "manual");
    const out = await run<{ problems: Array<{ code: string; field: string | null }>; available: Record<string, boolean>; links: Array<{ uri: string }>; status: string }>("ot_order_status", { orderNumber: "1004" });
    expect(out.problems.some((p) => p.code === "POSTAL_CODE_MISSING" && p.field === "shipping.postalCode")).toBe(true);
    expect(out.links[0]!.uri).toMatch(/^app:\/app\/orders\/[0-9a-f-]{36}$/);
    const staff = await run<{ available: Record<string, boolean> }>("ot_order_status", { orderNumber: "1004" }, STAFF);
    // Працівник без waybills.manage не може скасувати / переоформити.
    expect(staff.available.cancelWaybill).toBe(false);
    expect(staff.available.reissue).toBe(false);
  });

  it("a waybill order links to the shipment gid with the intent mime type", async () => {
    const [row] = await env.handle.db
      .select({ n: orders.orderNumber })
      .from(orders)
      .innerJoin(shipments, eq(shipments.orderId, orders.id))
      .where(and(eq(shipments.status, "created"), sql`${shipments.handedOverAt} is null`))
      .limit(1);
    const out = await run<{ shipment: { state: string } | null; links: Array<{ uri: string; mimeType?: string }> }>("ot_order_status", { orderNumber: row!.n });
    expect(out.shipment?.state).toBe("created");
    expect(out.links.some((l) => /^gid:\/\/onetunne\/Shipment\//.test(l.uri) && l.mimeType === "application/shipment")).toBe(true);
  });
});

describe("ot_problems_summary ↔ queryProblems", () => {
  it("totals, orders and category facets are the same", async () => {
    for (const f of [{}, { category: "address" as const }, { severity: "error" as const }, { country: "DE" }, { source: "carrier" as const }]) {
      const mine = await run<{ totalOpen: number; orders: number; byCategory: Array<{ category: string; count: number }> }>("ot_problems_summary", f);
      const theirs = await queryProblems(env.handle.db, { tab: "open", ...f });
      expect(mine.totalOpen, JSON.stringify(f)).toBe(theirs.totalIssues);
      expect(mine.orders, JSON.stringify(f)).toBe(theirs.totalGroups);
      if (!("category" in f)) {
        const facets = Object.entries(theirs.facets.categories).filter(([, n]) => n > 0).map(([category, count]) => ({ category, count }));
        expect([...mine.byCategory].sort((a, b) => a.category.localeCompare(b.category)), JSON.stringify(f)).toEqual(facets.sort((a, b) => a.category.localeCompare(b.category)));
      }
    }
  });
});

describe("ot_bulk_candidates ↔ computeBulkCandidates (the bulk page preview)", () => {
  it("same ready / blocked / matched for every kind; link to the bulk page with the filter", async () => {
    for (const kind of BULK_PAGE_KINDS) {
      const filters: BulkFilter[] = [{}, { country: "DE" }, { status: ["paid", "awaiting_review"] }];
      for (const filter of filters) {
        const out = await run<{ ready: number; blocked: number; matched: number; links: Array<{ uri: string }>; blockedByReason: Array<{ code: string; count: number }> }>("ot_bulk_candidates", { kind, filter });
        const set = await computeBulkCandidates(env.ctx(OWNER), kind, filter);
        expect([out.matched, out.ready, out.blocked], `${kind} ${JSON.stringify(filter)}`).toEqual([set.matched, set.ready.length, set.blocked.length]);
        expect(out.blockedByReason.reduce((s, g) => s + g.count, 0)).toBe(out.blocked);
        expect(out.links[0]!.uri.startsWith(`app:/app/bulk/${kind}`)).toBe(true);
      }
    }
  });

  it("paid orders blocked for waybills point to the bulk data check; missing kind permissions are listed", async () => {
    const out = await run<{ blockedByReason: Array<{ code: string }>; links: Array<{ uri: string }>; allowed: boolean }>("ot_bulk_candidates", { kind: "waybills.create" });
    expect(out.blockedByReason.some((g) => g.code === "blocked.status")).toBe(true);
    expect(out.links.some((l) => l.uri.startsWith("app:/app/bulk/orders.revalidate"))).toBe(true);
    expect(out.allowed).toBe(true);
    const noBulk: Actor = { ...STAFF, id: "staff-no-bulk", permissions: new Set([...STAFF.permissions].filter((p) => p !== "orders.bulk")) };
    const r = await run<{ allowed: boolean; missingPermissions: string[] }>("ot_bulk_candidates", { kind: "waybills.create" }, noBulk);
    expect(r).toMatchObject({ allowed: false, missingPermissions: ["orders.bulk"] });
  });

  it("documents.print counts parts like the print page (50 slips/invoices, 25 labels)", async () => {
    const out = await run<{ ready: number; parts: number | null }>("ot_bulk_candidates", { kind: "documents.print", docs: ["packing", "labels"] });
    expect(out.parts).toBe(Math.ceil(Math.min(out.ready, 500) / 50) + Math.ceil(Math.min(out.ready, 500) / 25));
    const labels = await run<{ parts: number | null }>("ot_bulk_candidates", { kind: "documents.print", docs: ["labels"] });
    expect(labels.parts).toBe(Math.ceil(Math.min(out.ready, 500) / 25));
  });
});

describe("ot_shipments_overview", () => {
  it("groups are disjoint, carrier_deleted = isDeletedAtCarrier", async () => {
    const out = await run<{ groups: Array<{ group: string; count: number; sampleOrderNumbers: string[] }>; trackingEnabled: boolean }>("ot_shipments_overview", {});
    const active = await env.handle.db.select().from(shipments).where(sql`${shipments.status} in ('creating', 'created', 'unknown')`);
    const total = out.groups.reduce((s, g) => s + g.count, 0);
    expect(total).toBeLessThanOrEqual(active.length);
    const deleted = active.filter((s) => isDeletedAtCarrier(s)).length;
    expect(deleted).toBeGreaterThan(0);
    expect(out.groups.find((g) => g.group === "carrier_deleted")?.count).toBe(deleted);
    const samples = out.groups.flatMap((g) => g.sampleOrderNumbers);
    expect(new Set(samples).size).toBe(samples.length);
    expect(out.groups.map((g) => g.group)).toEqual(expect.arrayContaining(["in_transit", "awaiting_handover"]));
  });
});

describe("ot_packing_queue ↔ listPackingQueue", () => {
  it("tab counts equal the packing page; urgent + high + normal = queue", async () => {
    for (const country of [undefined, "DE"]) {
      const out = await run<{ tabs: Array<{ tab: string; count: number }>; urgent: number; high: number }>("ot_packing_queue", country ? { country } : {});
      const q = await listPackingQueue(env.ctx(OWNER), { tab: "queue", priority: null, country: country ?? null, model: null, color: null, worker: null, q: "", page: 1 }, { pageSize: 1 });
      expect(Object.fromEntries(out.tabs.map((t) => [t.tab, t.count]))).toEqual(q.counts);
      const normal = await listPackingQueue(env.ctx(OWNER), { tab: "queue", priority: 0, country: country ?? null, model: null, color: null, worker: null, q: "", page: 1 }, { pageSize: 1 });
      expect(out.urgent + out.high + normal.counts.queue).toBe(q.counts.queue);
    }
  });
});

describe("warehouse tools ↔ warehouse commands", () => {
  it("ot_stock summary equals stock_summary; item / low / materials modes", async () => {
    const out = await run<{ onHand: number; available: number; levels: Array<{ status: string; count: number }> }>("ot_stock", { mode: "summary" });
    const cmd = await runWarehouseCommand(env.ctx(OWNER), "stock_summary", {});
    const data = (cmd as { data: StockSummaryResult }).data;
    expect(out.onHand).toBe(data.onHand);
    expect(out.available).toBe(data.available);
    expect(Object.fromEntries(out.levels.map((l) => [l.status, l.count]))).toEqual(data.status);
    const item = await run<{ matches: Array<{ sku: string }> }>("ot_stock", { mode: "item", sku: "ot-ph-blk" });
    expect(item.matches[0]!.sku).toBe("OT-PH-BLK");
    const both = await executeCommand(env.ctx(OWNER), { channel: "sidekick", name: "ot_stock", input: { mode: "item", sku: "OT-PH-BLK", barcode: "4820000000017" } });
    expect(both.ok ? "ok" : both.code).toBe("invalid_input");
    const materials = await run<{ items: Array<{ sku: string | null; kind: string }> }>("ot_stock", { mode: "materials" });
    expect(materials.items.some((m) => m.sku === "box_s" && m.kind === "box")).toBe(true);
    expect(JSON.stringify(materials)).not.toMatch(/unitCost|cost/i);
  });

  it("ot_production_status: one batch by number, list, unknown → not_found", async () => {
    const [b] = await env.handle.db.select({ number: productionBatches.number }).from(productionBatches).limit(1);
    const one = await run<{ batch: { batchNumber: string } | null; total: number }>("ot_production_status", { batchNumber: b!.number.toLowerCase() });
    expect(one.batch?.batchNumber).toBe(b!.number);
    const list = await run<{ batch: null; batches: unknown[]; total: number }>("ot_production_status", {});
    expect(list.batch).toBeNull();
    expect(list.total).toBeGreaterThan(0);
    const none = await executeCommand(env.ctx(OWNER), { channel: "sidekick", name: "ot_production_status", input: { batchNumber: "PB-1999-0001" } });
    expect(none.ok ? "ok" : none.code).toBe("not_found");
  });

  it("ot_restock_recommendations renames velocity → salesPerDay without changing values", async () => {
    const out = await run<{ items: Array<{ sku: string | null; salesPerDay30: number; salesPerDay: number; quantity: number }> }>("ot_restock_recommendations", { limit: 10 });
    const cmd = await runWarehouseCommand(env.ctx(OWNER), "recommendations", { limit: 10 });
    const data = (cmd as { data: RecommendationsResult }).data;
    expect(out.items.map((i) => [i.sku, i.salesPerDay30, i.salesPerDay, i.quantity])).toEqual(data.items.map((i) => [i.sku, i.velocity30, i.velocity, i.quantity]));
    expect(JSON.stringify(out)).not.toContain("velocity");
  });
});

describe("ot_form_link", () => {
  it("permission of the form, exact SKU, ambiguity, batch link; never changes anything", async () => {
    const ready = await run<{ outcome: string; item: { sku: string } | null; links: Array<{ uri: string }>; prefilled: boolean }>("ot_form_link", { form: "receive_stock", sku: "OT-PH-BLK", quantity: 5 });
    expect(ready).toMatchObject({ outcome: "ready", item: { sku: "OT-PH-BLK" }, prefilled: false });
    expect(ready.links[0]!.uri).toMatch(/^app:\/app\/warehouse\/items\/[0-9a-f-]{36}$/);
    const forbidden = await run<{ outcome: string; missingPermission: string | null }>("ot_form_link", { form: "production_batch", sku: "OT-PH-BLK" }, STAFF);
    expect(forbidden).toMatchObject({ outcome: "forbidden", missingPermission: "production.manage" });
    const missing = await run<{ outcome: string }>("ot_form_link", { form: "mark_defective", sku: "NO-SUCH-SKU" });
    expect(missing.outcome).toBe("not_found");
    await insertProduct(env.handle.db, "Twin product", [{ sku: "TWIN-SKU" }]);
    await insertProduct(env.handle.db, "Twin product 2", [{ sku: "twin-sku" }]);
    const ambiguous = await run<{ outcome: string }>("ot_form_link", { form: "stock_count", sku: "TWIN-SKU" });
    expect(ambiguous.outcome).toBe("ambiguous");
    const [b] = await env.handle.db.select({ id: productionBatches.id, number: productionBatches.number }).from(productionBatches).limit(1);
    const receipt = await run<{ outcome: string; batchNumber: string | null; links: Array<{ uri: string }> }>("ot_form_link", { form: "production_receipt", batchNumber: b!.number });
    expect(receipt).toMatchObject({ outcome: "ready", batchNumber: b!.number });
    expect(receipt.links[0]!.uri).toBe(`app:/app/production/${b!.id}`);
    const needsRef = await run<{ outcome: string }>("ot_form_link", { form: "production_receipt" });
    expect(needsRef.outcome).toBe("needs_reference");
  });
});

describe("ot_operation_status (own / foreign / owner)", () => {
  it("staff see their own operations, not someone else's; the owner sees all; journal stores the operation id", async () => {
    const [order] = await env.handle.db.select({ id: orders.id }).from(orders).limit(1);
    const now = new Date();
    const [op] = await env.handle.db
      .insert(bulkOperations)
      .values({ kind: "waybills.create", actorId: STAFF.id, actorRole: "staff", idsSha256: "a".repeat(64), itemCount: 1, counts: {}, expiresAt: new Date(now.getTime() + 600_000) })
      .returning({ id: bulkOperations.id });
    await env.handle.db.insert(bulkOperationItems).values({ operationId: op!.id, orderId: order!.id, seq: 1 });
    const own = await run<{ operation: { operationId: string; startedBy: string } | null; links: Array<{ uri: string }> }>("ot_operation_status", { operationId: op!.id }, STAFF);
    expect(own.operation).toMatchObject({ operationId: op!.id, startedBy: "staff" });
    expect(own.links[0]!.uri).toBe(`app:/app/bulk/waybills.create?operation=${op!.id}`);
    const other: Actor = { ...STAFF, id: "another-staff" };
    const foreign = await run<{ operation: unknown }>("ot_operation_status", { operationId: op!.id }, other);
    expect(foreign.operation).toBeNull();
    const owner = await run<{ operation: { operationId: string } | null }>("ot_operation_status", { operationId: op!.id }, OWNER);
    expect(owner.operation?.operationId).toBe(op!.id);
    const [row] = await env.handle.db.select().from(commandJournal).where(eq(commandJournal.tool, "ot_operation_status")).orderBy(desc(commandJournal.id)).limit(1);
    expect(row!.operationId).toBe(op!.id);
  });
});
