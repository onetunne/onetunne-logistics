/**
 * Етап 7 (S7-1): запити читання командного шару дають ТІ САМІ числа, що й наявні сервіси (без дублювання правил):
 * - ot_orders_find ↔ find_orders асистента (та сама семантика noWaybill=false / hasProblems / статус / країна);
 *   noWaybill=true — лише замовлення, яким ще потрібна накладна (до передачі перевізнику; фінальний огляд №1):
 *   ↔ кількість сторінки /bulk/waybills.create; затримка ↔ delayCondition масових операцій (S7-3);
 * - ot_problems_summary ↔ queryProblems (розділ «Проблеми»): загальна кількість, замовлення, фасети категорій;
 * - ot_bulk_candidates ↔ computeBulkCandidates (перегляд сторінки /bulk/:kind) + бракуючі дозволи виду;
 * - ot_shipments_overview: група carrier_deleted ↔ isDeletedAtCarrier; групи не перетинаються;
 * - ot_packing_queue ↔ listPackingQueue (лічильники вкладок);
 * - ot_stock / ot_production_status / ot_restock_recommendations ↔ команди складу (velocity → salesPerDay);
 * - ot_form_link: дозвіл форми, неоднозначний / не знайдений SKU, точні адреси заповнених форм (S7-4: `?op=…&qty=N`,
 *   productionPrefill) і prefilled лише коли адреса несе кількість; нічого не записується;
 * - посилання — масив `results` у формі build-app-data.md (`{ url: "app://app/…" }` / resource_link з mimeType);
 * - ot_operation_status: свої / чужі / усі (власник), operation_id у журналі;
 * - ot_order_status: коди й поля без значень, доступні дії за дозволами.
 */
import { and, count, desc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bulkOperationItems, bulkOperations, commandJournal, inventoryMovements, orders, productionBatches, productVariants, shipments, stockItems } from "~/db/schema";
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

type Link = { url?: string; type?: string; uri?: string; name?: string; mimeType?: string };

async function run<T = Record<string, unknown>>(name: string, input: unknown, actor: Actor = OWNER): Promise<T> {
  const r = await executeCommand(env.ctx(actor), { channel: "sidekick", name, input });
  if (!r.ok) throw new Error(`${name} ${JSON.stringify(input)} → ${r.code}`);
  return r.output as T;
}

describe("ot_orders_find", () => {
  it("matches the assistant's find_orders for the shared filters", async () => {
    // noWaybill=true звужено (лише до передачі перевізнику) — окремий блок нижче; find_orders етапу 4 не змінено.
    for (const input of [{}, { noWaybill: false }, { hasProblems: true }, { hasProblems: false }, { country: "DE" }, { status: "paid" }]) {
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
    const out = await run<{ problems: Array<{ code: string; field: string | null }>; available: Record<string, boolean>; results: Link[]; status: string }>("ot_order_status", { orderNumber: "1004" });
    expect(out.problems.some((p) => p.code === "POSTAL_CODE_MISSING" && p.field === "shipping.postalCode")).toBe(true);
    // Сторінка застосунку — форма «embedded app link»: лише url.
    expect(out.results[0]).toEqual({ url: `app://app/orders/${await env.orderId("#1004")}` });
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
    const out = await run<{ shipment: { shipmentId: string; state: string } | null; results: Link[] }>("ot_order_status", { orderNumber: row!.n });
    expect(out.shipment?.state).toBe("created");
    // resource_link: type, uri (gid), name, mimeType — усі обов'язкові (build-app-data.md); gid → {id} наміру shipment_edit.
    expect(out.results).toContainEqual({
      type: "resource_link",
      uri: `gid://onetunne/Shipment/${out.shipment!.shipmentId}`,
      name: `Waybill of order ${row!.n}`,
      mimeType: "application/shipment",
    });
    // Інших посилань-ресурсів немає; решта — сторінки ({url}).
    expect(out.results.filter((l) => l.type === "resource_link")).toHaveLength(1);
    for (const l of out.results.filter((x) => x.type !== "resource_link")) expect(Object.keys(l)).toEqual(["url"]);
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
        const out = await run<{ ready: number; blocked: number; matched: number; scanTruncated: boolean; results: Link[]; blockedByReason: Array<{ code: string; count: number }> }>("ot_bulk_candidates", { kind, filter });
        const set = await computeBulkCandidates(env.ctx(OWNER), kind, filter);
        expect([out.matched, out.ready, out.blocked], `${kind} ${JSON.stringify(filter)}`).toEqual([set.matched, set.ready.length, set.blocked.length]);
        expect(out.scanTruncated, `${kind} ${JSON.stringify(filter)}`).toBe(set.scanTruncated);
        expect(out.blockedByReason.reduce((s, g) => s + g.count, 0)).toBe(out.blocked);
        expect(out.results[0]!.url!.startsWith(`app://app/bulk/${kind}`)).toBe(true);
        expect(Object.keys(out.results[0]!)).toEqual(["url"]);
      }
    }
  });

  it("paid orders blocked for waybills point to the bulk data check; missing kind permissions are listed", async () => {
    const out = await run<{ blockedByReason: Array<{ code: string }>; results: Link[]; allowed: boolean }>("ot_bulk_candidates", { kind: "waybills.create" });
    expect(out.blockedByReason.some((g) => g.code === "blocked.status")).toBe(true);
    expect(out.results).toContainEqual({ url: "app://app/bulk/orders.revalidate" });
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
    const ready = await run<{ outcome: string; item: { sku: string } | null; results: Link[]; prefilled: boolean }>("ot_form_link", { form: "receive_stock", sku: "OT-PH-BLK", quantity: 5 });
    expect(ready).toMatchObject({ outcome: "ready", item: { sku: "OT-PH-BLK" }, prefilled: true });
    expect(ready.results[0]!.url).toMatch(/^app:\/\/app\/warehouse\/items\/[0-9a-f-]{36}\?op=receive_stock&qty=5$/);
    const forbidden = await run<{ outcome: string; missingPermission: string | null }>("ot_form_link", { form: "production_batch", sku: "OT-PH-BLK" }, STAFF);
    expect(forbidden).toMatchObject({ outcome: "forbidden", missingPermission: "production.manage" });
    const missing = await run<{ outcome: string }>("ot_form_link", { form: "mark_defective", sku: "NO-SUCH-SKU" });
    expect(missing.outcome).toBe("not_found");
    await insertProduct(env.handle.db, "Twin product", [{ sku: "TWIN-SKU" }]);
    await insertProduct(env.handle.db, "Twin product 2", [{ sku: "twin-sku" }]);
    const ambiguous = await run<{ outcome: string }>("ot_form_link", { form: "stock_count", sku: "TWIN-SKU" });
    expect(ambiguous.outcome).toBe("ambiguous");
    const [b] = await env.handle.db.select({ id: productionBatches.id, number: productionBatches.number }).from(productionBatches).limit(1);
    const receipt = await run<{ outcome: string; batchNumber: string | null; results: Link[]; prefilled: boolean }>("ot_form_link", { form: "production_receipt", batchNumber: b!.number, quantity: 3 });
    expect(receipt).toMatchObject({ outcome: "ready", batchNumber: b!.number, prefilled: false });
    expect(receipt.results).toEqual([{ url: `app://app/production/${b!.id}` }]);
    const needsRef = await run<{ outcome: string }>("ot_form_link", { form: "production_receipt" });
    expect(needsRef.outcome).toBe("needs_reference");
  });
});

describe("ot_form_link: prefilled links (S7-4 contract) — exact URLs, nothing submitted", () => {
  type FormOut = { outcome: string; prefilled: boolean; quantity: number | null; results: Link[] };
  const counts = async () => {
    const [m] = await env.handle.db.select({ n: count() }).from(inventoryMovements);
    const [b] = await env.handle.db.select({ n: count() }).from(productionBatches);
    return [Number(m?.n ?? 0), Number(b?.n ?? 0)];
  };

  it("receive_stock / mark_defective → /warehouse/items/<id>?op=…&qty=N; prefilled only when the URL carries the quantity", async () => {
    const before = await counts();
    const [v] = await env.handle.db.select({ id: productVariants.id }).from(productVariants).where(eq(productVariants.sku, "OT-PH-BLK"));
    const [si] = await env.handle.db.select({ id: stockItems.id }).from(stockItems).where(eq(stockItems.variantId, v!.id));
    const item = `app://app/warehouse/items/${si?.id ?? v!.id}`;
    const cases: Array<[Record<string, unknown>, string, boolean]> = [
      [{ form: "receive_stock", quantity: 5 }, `${item}?op=receive_stock&qty=5`, true],
      [{ form: "mark_defective", quantity: 2 }, `${item}?op=mark_defective&qty=2`, true],
      [{ form: "receive_stock", quantity: 100_000 }, `${item}?op=receive_stock&qty=100000`, true],
      // Без кількості — форма відкривається порожньою (op), але prefilled = false.
      [{ form: "receive_stock" }, `${item}?op=receive_stock`, false],
      [{ form: "mark_defective" }, `${item}?op=mark_defective`, false],
      // Інвентаризація не має ключа заповнення на сторінці — лише картка позиції.
      [{ form: "stock_count", quantity: 3 }, item, false],
    ];
    for (const [extra, url, prefilled] of cases) {
      const out = await run<FormOut>("ot_form_link", { sku: "OT-PH-BLK", ...extra });
      expect(out.outcome, JSON.stringify(extra)).toBe("ready");
      expect(out.results, JSON.stringify(extra)).toEqual([{ url }]);
      expect(out.prefilled, JSON.stringify(extra)).toBe(prefilled);
    }
    // Кількість понад межу форми — помилка входу каталогу, а не мовчазне обрізання.
    const tooMany = await executeCommand(env.ctx(OWNER), { channel: "sidekick", name: "ot_form_link", input: { form: "receive_stock", sku: "OT-PH-BLK", quantity: 100_001 } });
    expect(tooMany.ok ? "ok" : tooMany.code).toBe("invalid_input");
    expect(await counts()).toEqual(before);
  });

  it("production_batch → /production/new?product=<id>&qty.<variantId>=N (productionPrefill); without quantity only the product", async () => {
    const before = await counts();
    const [v] = await env.handle.db.select({ id: productVariants.id, productId: productVariants.productId }).from(productVariants).where(eq(productVariants.sku, "OT-PH-BLK"));
    const withQty = await run<FormOut>("ot_form_link", { form: "production_batch", sku: "OT-PH-BLK", quantity: 7 });
    expect(withQty).toMatchObject({ outcome: "ready", prefilled: true, quantity: 7 });
    expect(withQty.results).toEqual([{ url: `app://app/production/new?product=${v!.productId}&qty.${v!.id}=7` }]);
    const noQty = await run<FormOut>("ot_form_link", { form: "production_batch", sku: "OT-PH-BLK" });
    expect(noQty).toMatchObject({ outcome: "ready", prefilled: false, quantity: null });
    expect(noQty.results).toEqual([{ url: `app://app/production/new?product=${v!.productId}` }]);
    const noRef = await run<FormOut>("ot_form_link", { form: "production_batch", quantity: 7 });
    expect(noRef).toMatchObject({ outcome: "ready", prefilled: false });
    expect(noRef.results).toEqual([{ url: "app://app/production/new" }]);
    const material = await run<FormOut>("ot_form_link", { form: "material_receive", quantity: 4 });
    expect(material.prefilled).toBe(false);
    expect(material.results).toEqual([{ url: "app://app/warehouse/materials" }]);
    expect(await counts()).toEqual(before);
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
    const own = await run<{ operation: { operationId: string; startedBy: string } | null; results: Link[] }>("ot_operation_status", { operationId: op!.id }, STAFF);
    expect(own.operation).toMatchObject({ operationId: op!.id, startedBy: "staff" });
    // Лише сторінка прогресу: у операції немає наміру, тож посилання-ресурсу (mimeType) немає.
    expect(own.results).toEqual([{ url: `app://app/bulk/waybills.create?operation=${op!.id}` }]);
    const other: Actor = { ...STAFF, id: "another-staff" };
    const foreign = await run<{ operation: unknown }>("ot_operation_status", { operationId: op!.id }, other);
    expect(foreign.operation).toBeNull();
    const owner = await run<{ operation: { operationId: string } | null }>("ot_operation_status", { operationId: op!.id }, OWNER);
    expect(owner.operation?.operationId).toBe(op!.id);
    const [row] = await env.handle.db.select().from(commandJournal).where(eq(commandJournal.tool, "ot_operation_status")).orderBy(desc(commandJournal.id)).limit(1);
    expect(row!.operationId).toBe(op!.id);
  });
});

describe("ot_orders_find noWaybill=true — orders that still need a waybill (final review №1)", () => {
  /** Статуси після передачі перевізнику і скасовані: накладна вже не потрібна. */
  const DONE = ["handed_to_carrier", "in_transit", "customs", "delivered", "delivery_problem", "returned", "cancelled"] as const;
  type Found = { total: number; orders: Array<{ orderNumber: string; status: string; waybill: string }>; results: Link[] };
  const withoutActiveWaybill = async (status: string): Promise<number> => {
    const r = (await env.handle.db.execute(sql`select count(*)::int as c from "orders" o where o."status" = ${status}
      and not exists (select 1 from "shipments" s where s."order_id" = o."id" and s."status" in ('creating', 'created', 'unknown'))`)) as unknown as { rows: Array<{ c: number }> };
    return Number(r.rows[0]!.c);
  };

  it("shipped, delivered and imported-as-fulfilled orders without an app waybill are not listed; total = /bulk/waybills.create matched (also by country)", async () => {
    // Імпорт історії Shopify: виконане в Shopify замовлення → handed_to_carrier без накладної (initialStatus(…, "import")).
    await env.handle.db.execute(sql`insert into "orders" ("source", "order_number", "status", "currency", "subtotal", "total", "ship_country_code", "placed_at")
      values ('shopify', '#7701', 'handed_to_carrier', 'EUR', '10.00', '12.00', 'DE', now() - interval '5 minutes')`);
    // Не порожня перевірка: у базі є доставлені (демо-історія продажів) і передані замовлення без накладної застосунку.
    expect(await withoutActiveWaybill("delivered")).toBeGreaterThan(0);
    expect(await withoutActiveWaybill("handed_to_carrier")).toBeGreaterThan(0);
    for (const status of DONE) {
      const found = await run<Found>("ot_orders_find", { noWaybill: true, status: [status] });
      expect(found.total, status).toBe(0);
    }
    for (const filter of [{}, { country: "DE" }] as const) {
      const found = await run<Found>("ot_orders_find", { noWaybill: true, ...filter });
      expect(found.orders.filter((o) => (DONE as readonly string[]).includes(o.status)), JSON.stringify(filter)).toEqual([]);
      expect(found.orders.every((o) => o.waybill === "none"), JSON.stringify(filter)).toBe(true);
      // Посилання відповіді — сторінка масового створення з тим самим фільтром; її кількість — та сама.
      const bulk = await computeBulkCandidates(env.ctx(OWNER), "waybills.create", filter);
      expect(found.total, JSON.stringify(filter)).toBe(bulk.matched);
      expect(found.results).toContainEqual({ url: "country" in filter ? "app://app/bulk/waybills.create?country=DE" : "app://app/bulk/waybills.create" });
    }
  });

  it("a packed order whose waybill was cancelled still needs one (listed); with an active waybill — only noWaybill=false", async () => {
    const res = (await env.handle.db.execute(sql`insert into "orders" ("source", "order_number", "status", "currency", "subtotal", "total", "ship_country_code", "placed_at")
      values ('demo', '#7702', 'packed', 'EUR', '10.00', '12.00', 'PL', now() - interval '5 minutes') returning "id"`)) as unknown as { rows: Array<{ id: string }> };
    await env.handle.db.execute(sql`insert into "shipments" ("order_id", "carrier_code", "mode", "status", "carrier_reference", "created_by")
      values (${res.rows[0]!.id}, 'test', 'test', 'cancelled', 'OT-REVIEW-7702', 'test')`);
    const found = await run<Found>("ot_orders_find", { noWaybill: true, status: ["packed"] });
    expect(found.orders.map((o) => o.orderNumber)).toContain("#7702");
    expect(found.orders.find((o) => o.orderNumber === "#7702")).toMatchObject({ status: "packed", waybill: "none" });
    const active = await run<Found>("ot_orders_find", { noWaybill: false, status: ["packed"] });
    expect(active.total).toBeGreaterThan(0);
    expect(active.orders.map((o) => o.orderNumber)).not.toContain("#7702");
  });
});
