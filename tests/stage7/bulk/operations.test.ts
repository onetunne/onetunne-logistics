/**
 * Етап 7 (S7-3): масові операції — перегляд, прив'язка підтвердження, одна операція виду, обробка частинами від
 * імені збереженого актора, відновлення після збою без дублікатів, відкликання прав, скасування, межа 500, прогрес,
 * очищення (docs/stage7-design.md §7). PGlite (у PostgreSQL — з TEST_DATABASE_URL; паралельність — pg-concurrency).
 * Дані вигадані.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import { auditLog, bulkOperationItems, bulkOperations, jobs, orders, shipments, staffMembers } from "~/db/schema";
import { ForbiddenError, makeActor } from "~/domain/permissions";
import { bulkIdsSha256 } from "~/modules/bulk-operations/digest.server";
import {
  cancelBulkOperation,
  confirmBulkOperation,
  failBulkOperation,
  previewBulkOperation,
  processBulkOperationChunk,
  purgeBulkOperations,
} from "~/modules/bulk-operations/operations.server";
import { getBulkOperationDetail, getBulkOperationStatus } from "~/modules/bulk-operations/status.server";
import { commandToolByName } from "~/modules/commands/catalog";
import { BULK_MAX_ITEMS, PREVIEW_TTL_MS } from "~/modules/commands/limits";
import { createWaybill } from "~/modules/shipments/waybill.server";
import { JOB } from "~/modules/shopify-sync/jobs";
import type { TestEnv } from "../../helpers";
import {
  DEMO_OWNER,
  DEMO_STAFF,
  FAR_DEADLINE,
  OWNER_IDS,
  SHOP_OWNER,
  SHOP_STAFF,
  STAFF_SUB,
  activeShipmentCount,
  addStaffMember,
  hookedCarriers,
  insertPaidOrders,
  itemRows,
  notConfiguredCarriers,
  openBulkEnv,
  operationRow,
  productionCtx,
  validatePaidOrders,
} from "./helpers";

let env: TestEnv;
let readyIds: string[] = [];

beforeAll(async () => {
  env = await openBulkEnv();
  readyIds = await validatePaidOrders(env);
}, 120_000);

afterAll(async () => {
  await env.close();
});

/** Після кожного тесту — жодної queued/running (інші тести не бачать «зайнято»). */
afterEach(async () => {
  await env.handle.db.execute(sql`update bulk_operations set status = 'cancelled', finished_at = now(), version = version + 1 where status in ('queued', 'running')`);
});

const filterAll = {};

async function previewWaybills(actor = DEMO_OWNER, ctxOverrides = {}) {
  return previewBulkOperation({ ...env.ctx(actor), ...ctxOverrides }, { kind: "waybills.create", filter: filterAll });
}

describe("preview (dry run from current state, bound row)", () => {
  it("demo seed before re-check: paid orders are blocked by status — no row, the reason is shown", async () => {
    const fresh = await openBulkEnv();
    try {
      const p = await previewBulkOperation(fresh.ctx(DEMO_OWNER), { kind: "waybills.create", filter: {} });
      expect(p.operationId).toBeNull();
      expect(p.itemCount).toBe(0);
      expect(p.counts.blockedByReason).toEqual([{ code: "blocked.status", count: 13 }]);
      expect(p.blocked.every((b) => b.status === "paid" && b.code === "blocked.status")).toBe(true);
      expect(await fresh.handle.db.select().from(bulkOperations)).toHaveLength(0);
    } finally {
      await fresh.close();
    }
  }, 120_000);

  it("stores a previewed row bound to actor, kind, filter, sorted-id SHA-256 and a 15-minute expiry; items in placed order", async () => {
    expect(readyIds.length).toBeGreaterThan(2);
    const now = new Date();
    // Фільтр країни (код у даних замовлення може бути в нижньому регістрі — порівняння без регістру).
    const de = await previewBulkOperation({ ...env.ctx(DEMO_OWNER), now: () => now }, { kind: "waybills.create", filter: { country: "DE" } });
    const deCountries = await env.handle.db.select({ c: orders.shipCountryCode }).from(orders).where(inArray(orders.id, (await itemRows(env, de.operationId!)).map((i) => i.orderId)));
    expect(deCountries.length).toBeGreaterThan(0);
    expect(deCountries.every((r) => r.c?.trim().toUpperCase() === "DE")).toBe(true);
    expect(de.itemCount).toBeLessThan(readyIds.length);
    const preview = await previewBulkOperation({ ...env.ctx(DEMO_OWNER), now: () => now }, { kind: "waybills.create", filter: {} });
    expect(preview.operationId).not.toBeNull();
    const op = await operationRow(env, preview.operationId!);
    const items = await itemRows(env, op.id);
    expect(op).toMatchObject({ status: "previewed", actorId: "demo-owner", actorRole: "owner", kind: "waybills.create", version: 1, itemCount: items.length });
    expect(op.expiresAt.getTime() - op.createdAt.getTime()).toBe(PREVIEW_TTL_MS);
    expect(op.idsSha256).toBe(bulkIdsSha256(items.map((i) => i.orderId)));
    expect(preview.idsSha256).toBe(op.idsSha256);
    expect(new Set(items.map((i) => i.orderId))).toEqual(new Set(readyIds));
    expect(items.map((i) => i.seq)).toEqual(items.map((_, i) => i + 1));
    const placed = await env.handle.db.select({ id: orders.id, placedAt: orders.placedAt }).from(orders).where(inArray(orders.id, items.map((i) => i.orderId)));
    const byId = new Map(placed.map((p) => [p.id, p.placedAt.getTime()]));
    const times = items.map((i) => byId.get(i.orderId)!);
    expect([...times].sort((a, b) => a - b)).toEqual(times);
    expect(items.every((i) => i.status === "pending" && i.resultCode === null)).toBe(true);
    // Без персональних даних у рядку операції: фільтр — коди, лічильники — числа.
    expect(JSON.stringify(op)).not.toMatch(/@|street|Demo Owner/i);
  });

  it("production carrier that cannot create waybills → every candidate blocked carrier_not_configured, no row", async () => {
    const ctx = { ...env.ctx(DEMO_OWNER), carriers: notConfiguredCarriers(env.ctx().carriers) };
    const p = await previewBulkOperation(ctx, { kind: "waybills.create", filter: { status: ["awaiting_review"] } });
    expect(p.operationId).toBeNull();
    expect(p.counts.blockedByReason).toEqual([{ code: "blocked.carrier_not_configured", count: readyIds.length }]);
  });

  it("requires the kind permissions (orders.bulk + waybills.create)", async () => {
    const noBulk = makeActor({ id: "demo-staff", displayName: "x", role: "staff", overrides: { revoke: ["orders.bulk"] } });
    await expect(previewWaybills(noBulk)).rejects.toBeInstanceOf(ForbiddenError);
    const noWaybills = makeActor({ id: "demo-staff", displayName: "x", role: "staff", overrides: { revoke: ["waybills.create"] } });
    await expect(previewWaybills(noWaybills)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("excluded order numbers and an explicit order list (bare numbers normalised)", async () => {
    const [first] = await env.handle.db.select({ n: orders.orderNumber }).from(orders).where(eq(orders.id, readyIds[0]!));
    const p = await previewBulkOperation(env.ctx(DEMO_OWNER), { kind: "waybills.create", filter: {}, excludeOrderNumbers: [first!.n.replace("#", "")] });
    expect(p.excluded).toBe(1);
    expect(p.itemCount).toBe(readyIds.length - 1);
    const only = await previewBulkOperation(env.ctx(DEMO_OWNER), { kind: "waybills.create", filter: { orderNumbers: [first!.n.replace("#", ""), "#0978"] } });
    expect(only.itemCount).toBe(1);
    // Доставлене замовлення з явного списку — заблоковане з причиною (статус), а не мовчки пропущене.
    expect(only.blocked).toEqual([expect.objectContaining({ orderNumber: "#0978", status: "delivered", code: "blocked.status" })]);
  });
});

describe("confirm binding (actor + digest + expiry + version + permissions + carrier; CAS previewed → queued)", () => {
  it("another actor cannot confirm someone else's preview", async () => {
    const p = await previewWaybills(DEMO_OWNER);
    const r = await confirmBulkOperation(env.ctx(DEMO_STAFF), { operationId: p.operationId!, idsSha256: p.idsSha256!, version: 1 });
    expect(r).toEqual({ ok: false, reason: "other_actor" });
    expect((await operationRow(env, p.operationId!)).status).toBe("previewed");
  });

  it("a tampered digest (sent or stored) is refused", async () => {
    const p = await previewWaybills();
    const flipped = (p.idsSha256!.startsWith("0") ? "1" : "0") + p.idsSha256!.slice(1);
    expect(await confirmBulkOperation(env.ctx(DEMO_OWNER), { operationId: p.operationId!, idsSha256: flipped, version: 1 })).toEqual({ ok: false, reason: "digest_mismatch" });
    expect(await confirmBulkOperation(env.ctx(DEMO_OWNER), { operationId: p.operationId!, idsSha256: "not-a-digest", version: 1 })).toEqual({ ok: false, reason: "digest_mismatch" });
    // Підмінений список елементів у базі (відбиток рядка вже не відповідає елементам).
    const items = await itemRows(env, p.operationId!);
    await env.handle.db.delete(bulkOperationItems).where(and(eq(bulkOperationItems.operationId, p.operationId!), eq(bulkOperationItems.orderId, items[0]!.orderId)));
    expect(await confirmBulkOperation(env.ctx(DEMO_OWNER), { operationId: p.operationId!, idsSha256: p.idsSha256!, version: 1 })).toEqual({ ok: false, reason: "digest_mismatch" });
    expect((await operationRow(env, p.operationId!)).status).toBe("previewed");
  });

  it("an expired preview is refused and marked expired (items skipped 'expired'); a stale version is refused", async () => {
    const p = await previewWaybills();
    expect(await confirmBulkOperation(env.ctx(DEMO_OWNER), { operationId: p.operationId!, idsSha256: p.idsSha256!, version: 2 })).toEqual({ ok: false, reason: "stale" });
    const later = new Date(Date.now() + PREVIEW_TTL_MS + 1000);
    const r = await confirmBulkOperation({ ...env.ctx(DEMO_OWNER), now: () => later }, { operationId: p.operationId!, idsSha256: p.idsSha256!, version: 1 });
    expect(r).toEqual({ ok: false, reason: "expired" });
    expect((await operationRow(env, p.operationId!)).status).toBe("expired");
    expect((await itemRows(env, p.operationId!)).every((i) => i.status === "skipped" && i.resultCode === "expired")).toBe(true);
    expect(await confirmBulkOperation(env.ctx(DEMO_OWNER), { operationId: p.operationId!, idsSha256: p.idsSha256!, version: 2 })).toEqual({ ok: false, reason: "expired" });
  });

  it("permissions are re-checked at confirmation", async () => {
    const p = await previewWaybills(DEMO_STAFF);
    const revoked = makeActor({ id: "demo-staff", displayName: "x", role: "staff", overrides: { revoke: ["waybills.create"] } });
    expect(await confirmBulkOperation(env.ctx(revoked), { operationId: p.operationId!, idsSha256: p.idsSha256!, version: 1 })).toEqual({ ok: false, reason: "forbidden" });
  });

  it("carrier_not_configured → refused, the preview stays previewed, nothing is queued", async () => {
    const p = await previewWaybills();
    const before = await env.handle.db.select().from(jobs);
    const ctx = productionCtx(env, DEMO_OWNER, { carriers: notConfiguredCarriers(env.ctx().carriers) });
    expect(await confirmBulkOperation(ctx, { operationId: p.operationId!, idsSha256: p.idsSha256!, version: 1 })).toEqual({ ok: false, reason: "carrier_not_configured" });
    expect((await operationRow(env, p.operationId!)).status).toBe("previewed");
    expect(await env.handle.db.select().from(jobs)).toHaveLength(before.length);
    const queued = await env.handle.db.select().from(bulkOperations).where(inArray(bulkOperations.status, ["queued", "running"]));
    expect(queued).toHaveLength(0);
  });

  it("a valid confirmation queues once (job in production mode, dedupe bulk:<id>; audit without PII); a second confirm is refused", async () => {
    const p = await previewBulkOperation(env.ctx(DEMO_OWNER), { kind: "waybills.create", filter: {} });
    const ctx = productionCtx(env, DEMO_OWNER);
    const r = await confirmBulkOperation(ctx, { operationId: p.operationId!, idsSha256: p.idsSha256!, version: 1 });
    expect(r).toEqual({ ok: true, status: "queued", operationId: p.operationId, kind: "waybills.create" });
    const op = await operationRow(env, p.operationId!);
    expect(op).toMatchObject({ status: "queued", version: 2 });
    expect(op.confirmedAt).toBeInstanceOf(Date);
    expect(await confirmBulkOperation(ctx, { operationId: p.operationId!, idsSha256: p.idsSha256!, version: 1 })).toEqual({ ok: false, reason: "not_previewed" });
    const queued = await env.handle.db.select().from(jobs).where(eq(jobs.dedupeKey, `bulk:${p.operationId}`));
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ type: JOB.bulkOperation, status: "queued", payload: { operationId: p.operationId } });
    const [audit] = await env.handle.db.select().from(auditLog).where(and(eq(auditLog.action, "bulk.confirmed"), eq(auditLog.entityId, p.operationId!)));
    expect(audit!.details).toEqual({ kind: "waybills.create", itemCount: p.itemCount });
  });

  it("demo mode does not enqueue a job (no worker in the demo; the progress page pumps)", async () => {
    const p = await previewBulkOperation(env.ctx(DEMO_OWNER), { kind: "orders.revalidate", filter: {} });
    expect(p.operationId).not.toBeNull();
    expect(await confirmBulkOperation(env.ctx(DEMO_OWNER), { operationId: p.operationId!, idsSha256: p.idsSha256!, version: 1 })).toMatchObject({ ok: true });
    expect(await env.handle.db.select().from(jobs).where(eq(jobs.dedupeKey, `bulk:${p.operationId}`))).toHaveLength(0);
  });
});

describe("one queued/running operation per kind", () => {
  it("a second confirmation of the same kind is busy; another kind is not affected", async () => {
    const a = await previewWaybills();
    const b = await previewWaybills();
    expect(await confirmBulkOperation(env.ctx(DEMO_OWNER), { operationId: a.operationId!, idsSha256: a.idsSha256!, version: 1 })).toMatchObject({ ok: true });
    expect(await confirmBulkOperation(env.ctx(DEMO_OWNER), { operationId: b.operationId!, idsSha256: b.idsSha256!, version: 1 })).toEqual({ ok: false, reason: "busy" });
    expect((await operationRow(env, b.operationId!)).status).toBe("previewed");
    const other = await previewBulkOperation(env.ctx(DEMO_OWNER), { kind: "orders.revalidate", filter: {} });
    expect(await confirmBulkOperation(env.ctx(DEMO_OWNER), { operationId: other.operationId!, idsSha256: other.idsSha256!, version: 1 })).toMatchObject({ ok: true });
    // Після завершення першої — друга підтверджується.
    await processBulkOperationChunk(env.ctx(DEMO_OWNER), a.operationId!, { maxItems: 500, deadlineAt: FAR_DEADLINE() });
    expect((await operationRow(env, a.operationId!)).status).toMatch(/^completed/);
  });
});

describe("processing (stored actor, chunks, idempotent service per item)", () => {
  let fresh: TestEnv;
  let ready: string[];
  beforeAll(async () => {
    fresh = await openBulkEnv();
    ready = await validatePaidOrders(fresh);
  }, 120_000);
  afterAll(async () => {
    await fresh.close();
  });

  it("waybills: chunks of 2 → every order gets exactly one waybill (createWaybill source bulk), counts and status view", async () => {
    const p = await previewBulkOperation(fresh.ctx(DEMO_OWNER), { kind: "waybills.create", filter: {} });
    expect(await confirmBulkOperation(fresh.ctx(DEMO_OWNER), { operationId: p.operationId!, idsSha256: p.idsSha256!, version: 1 })).toMatchObject({ ok: true });
    let guard = 0;
    for (;;) {
      const r = await processBulkOperationChunk(fresh.ctx(DEMO_STAFF), p.operationId!, { maxItems: 2, deadlineAt: FAR_DEADLINE() });
      expect(r.processed).toBeLessThanOrEqual(2);
      if (r.remaining === 0) break;
      expect(r.status).toBe("running");
      if (++guard > 50) throw new Error("no progress");
    }
    const op = await operationRow(fresh, p.operationId!);
    expect(op.status).toBe("completed");
    expect(op.startedAt).toBeInstanceOf(Date);
    expect(op.finishedAt).toBeInstanceOf(Date);
    const items = await itemRows(fresh, p.operationId!);
    expect(items.every((i) => i.status === "done" && i.resultCode === "created" && i.shipmentId)).toBe(true);
    const counts = await activeShipmentCount(fresh, ready);
    expect(ready.every((id) => counts.get(id) === 1)).toBe(true);
    const events = await fresh.handle.db.execute(sql`select count(*)::int as n from audit_log where action = 'waybill.create_requested' and details->>'source' = 'bulk'`);
    expect(Number(((events as unknown as { rows?: Array<{ n: number }> }).rows ?? (events as unknown as Array<{ n: number }>))[0]!.n)).toBe(ready.length);
    // Обробник ще раз (дубль завдання) — нічого не робить.
    expect(await processBulkOperationChunk(fresh.ctx(DEMO_OWNER), p.operationId!, { maxItems: 20, deadlineAt: FAR_DEADLINE() })).toMatchObject({ processed: 0, remaining: 0, status: "completed" });
    const view = await getBulkOperationStatus(fresh.ctx(DEMO_OWNER), { operationId: p.operationId! });
    expect(view).toMatchObject({ status: "completed", startedBy: "owner", itemCount: ready.length, counts: { done: ready.length, pending: 0, skipped: 0, failed: 0, alreadyExists: 0 } });
    // Відповідь інструмента ot_operation_status (S7-1) — сувора схема каталогу для поля operation (назва поля посилань
    // відповіді — справа командного шару, тут не перевіряється).
    const outputShape = (commandToolByName("ot_operation_status")!.output as unknown as { shape: Record<string, { parse(v: unknown): unknown }> }).shape;
    expect(() => outputShape.operation!.parse(view)).not.toThrow();
  });

  it("a new preview after completion: those orders now have an active waybill (blocked), nothing to confirm", async () => {
    const p = await previewBulkOperation(fresh.ctx(DEMO_OWNER), { kind: "waybills.create", filter: { status: ["waybill_created"] } });
    expect(p.operationId).toBeNull();
    expect(p.counts.blockedByReason[0]).toMatchObject({ code: "blocked.waybill_active" });
  });
});

describe("crash mid-run then resume → no duplicate active shipment", () => {
  it("an item whose service ran but whose result was not recorded is resumed as already_exists", async () => {
    const e2 = await openBulkEnv();
    try {
      const ready = await validatePaidOrders(e2);
      const p = await previewBulkOperation(e2.ctx(DEMO_OWNER), { kind: "waybills.create", filter: {} });
      await confirmBulkOperation(e2.ctx(DEMO_OWNER), { operationId: p.operationId!, idsSha256: p.idsSha256!, version: 1 });
      // Перша частина: 1 елемент.
      await processBulkOperationChunk(e2.ctx(DEMO_OWNER), p.operationId!, { maxItems: 1, deadlineAt: FAR_DEADLINE() });
      // «Збій»: обробник встиг викликати сервіс для наступного елемента, але не записав результат (процес упав).
      const pending = (await itemRows(e2, p.operationId!)).filter((i) => i.status === "pending");
      const crashed = pending[0]!;
      expect((await createWaybill(e2.ctx(DEMO_OWNER), crashed.orderId, { source: "bulk" })).kind).toBe("created");
      expect((await operationRow(e2, p.operationId!)).status).toBe("running");
      // Відновлення (повтор завдання) — до кінця.
      const r = await processBulkOperationChunk(e2.ctx(DEMO_OWNER), p.operationId!, { maxItems: 500, deadlineAt: FAR_DEADLINE() });
      expect(r).toMatchObject({ remaining: 0, status: "completed" });
      const items = await itemRows(e2, p.operationId!);
      expect(items.find((i) => i.orderId === crashed.orderId)).toMatchObject({ status: "already_exists", resultCode: "already_exists" });
      const counts = await activeShipmentCount(e2, ready);
      expect(ready.every((id) => counts.get(id) === 1)).toBe(true);
      const all = await e2.handle.db.select({ id: shipments.id }).from(shipments).where(inArray(shipments.orderId, ready));
      expect(all).toHaveLength(ready.length);
      // completed, а не completed_with_errors: already_exists — не помилка.
      expect((await getBulkOperationStatus(e2.ctx(DEMO_OWNER), { operationId: p.operationId! }))!.counts).toMatchObject({ alreadyExists: 1, done: ready.length - 1 });
    } finally {
      await e2.close();
    }
  }, 120_000);
});

describe("permission revoked after confirmation → remaining items refused", () => {
  it("the stored actor (not SYSTEM) is re-resolved before each chunk; without orders.bulk → failed actor_forbidden, rest skipped forbidden", async () => {
    const e3 = await openBulkEnv();
    try {
      await addStaffMember(e3);
      await validatePaidOrders(e3);
      const ctx = productionCtx(e3, SHOP_STAFF);
      const p = await previewBulkOperation(ctx, { kind: "waybills.create", filter: {} });
      expect(p.itemCount).toBeGreaterThan(2);
      expect(await confirmBulkOperation(ctx, { operationId: p.operationId!, idsSha256: p.idsSha256!, version: 1 })).toMatchObject({ ok: true });
      // Обробник отримує системний контекст — актор береться з рядка операції.
      const worker = productionCtx(e3, SHOP_OWNER);
      expect(await processBulkOperationChunk(worker, p.operationId!, { maxItems: 1, deadlineAt: FAR_DEADLINE(), ownerIds: OWNER_IDS })).toMatchObject({ processed: 1, status: "running" });
      const shipmentsBefore = (await e3.handle.db.select().from(shipments)).length;
      await e3.handle.db.update(staffMembers).set({ permissionOverrides: { revoke: ["orders.bulk"] } }).where(eq(staffMembers.shopifyUserId, STAFF_SUB));
      const r = await processBulkOperationChunk(worker, p.operationId!, { maxItems: 20, deadlineAt: FAR_DEADLINE(), ownerIds: OWNER_IDS });
      expect(r).toMatchObject({ processed: 0, remaining: 0, status: "failed" });
      const op = await operationRow(e3, p.operationId!);
      expect(op).toMatchObject({ status: "failed", errorCode: "actor_forbidden" });
      const items = await itemRows(e3, p.operationId!);
      expect(items.filter((i) => i.status === "done")).toHaveLength(1);
      expect(items.filter((i) => i.status === "skipped" && i.resultCode === "forbidden")).toHaveLength(items.length - 1);
      expect((await e3.handle.db.select().from(shipments)).length).toBe(shipmentsBefore);
      // Вимкнений працівник — так само (окрема операція).
      await e3.handle.db.update(staffMembers).set({ permissionOverrides: {}, active: false }).where(eq(staffMembers.shopifyUserId, STAFF_SUB));
      const p2 = await previewBulkOperation(productionCtx(e3, SHOP_OWNER), { kind: "orders.revalidate", filter: {} });
      // Власник за OWNER_IDS — обробляється; працівник-автор вимкнений — ні.
      await e3.handle.db.update(bulkOperations).set({ actorId: SHOP_STAFF.id, actorRole: "staff" }).where(eq(bulkOperations.id, p2.operationId!));
      expect(await confirmBulkOperation(productionCtx(e3, SHOP_STAFF), { operationId: p2.operationId!, idsSha256: p2.idsSha256!, version: 1 })).toMatchObject({ ok: true });
      expect(await processBulkOperationChunk(worker, p2.operationId!, { maxItems: 20, deadlineAt: FAR_DEADLINE(), ownerIds: OWNER_IDS })).toMatchObject({ status: "failed" });
    } finally {
      await e3.close();
    }
  }, 120_000);
});

describe("cancel stops queued (not yet processed) items only", () => {
  it("queued → cancelled: every item skipped 'cancelled'; the worker then does nothing", async () => {
    const p = await previewBulkOperation(env.ctx(DEMO_OWNER), { kind: "orders.revalidate", filter: {} });
    await confirmBulkOperation(env.ctx(DEMO_OWNER), { operationId: p.operationId!, idsSha256: p.idsSha256!, version: 1 });
    expect(await cancelBulkOperation(env.ctx(DEMO_OWNER), p.operationId!)).toEqual({ ok: true, status: "cancelled", from: "queued" });
    expect((await itemRows(env, p.operationId!)).every((i) => i.status === "skipped" && i.resultCode === "cancelled")).toBe(true);
    expect(await processBulkOperationChunk(env.ctx(DEMO_OWNER), p.operationId!, { maxItems: 20, deadlineAt: FAR_DEADLINE() })).toMatchObject({ processed: 0, status: "cancelled" });
    expect(await cancelBulkOperation(env.ctx(DEMO_OWNER), p.operationId!)).toEqual({ ok: false, reason: "not_cancellable", status: "cancelled" });
  });

  it("running → cancelled mid-item: the item being processed records its real result; the rest are skipped; no more waybills", async () => {
    const e4 = await openBulkEnv();
    try {
      const ready = await validatePaidOrders(e4);
      expect(ready.length).toBeGreaterThan(2);
      const p = await previewBulkOperation(e4.ctx(DEMO_OWNER), { kind: "waybills.create", filter: {} });
      await confirmBulkOperation(e4.ctx(DEMO_OWNER), { operationId: p.operationId!, idsSha256: p.idsSha256!, version: 1 });
      // Скасування надходить, поки перевізник створює накладну для ДРУГОГО елемента.
      const carriers = hookedCarriers(e4.ctx().carriers, async (call) => {
        if (call === 1) expect(await cancelBulkOperation(e4.ctx(DEMO_OWNER), p.operationId!)).toMatchObject({ ok: true, from: "running" });
      });
      const r = await processBulkOperationChunk({ ...e4.ctx(DEMO_OWNER), carriers }, p.operationId!, { maxItems: 500, deadlineAt: FAR_DEADLINE() });
      expect(r).toMatchObject({ processed: 2, remaining: 0, status: "cancelled" });
      const items = await itemRows(e4, p.operationId!);
      expect(items.slice(0, 2).map((i) => [i.status, i.resultCode])).toEqual([
        ["done", "created"],
        ["done", "created"],
      ]);
      expect(items.slice(2).every((i) => i.status === "skipped" && i.resultCode === "cancelled")).toBe(true);
      expect(await e4.handle.db.select().from(shipments).where(inArray(shipments.orderId, ready))).toHaveLength(2);
    } finally {
      await e4.close();
    }
  }, 120_000);

  it("staff cannot cancel (or see) the owner's operation; the owner can cancel staff operations", async () => {
    const p = await previewBulkOperation(env.ctx(DEMO_OWNER), { kind: "orders.revalidate", filter: {} });
    expect(await cancelBulkOperation(env.ctx(DEMO_STAFF), p.operationId!)).toEqual({ ok: false, reason: "not_found" });
    expect(await getBulkOperationStatus(env.ctx(DEMO_STAFF), { operationId: p.operationId! })).toBeNull();
    expect(await getBulkOperationDetail(env.ctx(DEMO_STAFF), p.operationId!)).toBeNull();
    const s = await previewBulkOperation(env.ctx(DEMO_STAFF), { kind: "orders.revalidate", filter: {} });
    expect(await getBulkOperationStatus(env.ctx(DEMO_OWNER), { operationId: s.operationId! })).toMatchObject({ startedBy: "staff", status: "previewed" });
    expect(await cancelBulkOperation(env.ctx(DEMO_OWNER), s.operationId!)).toEqual({ ok: true, status: "cancelled", from: "previewed" });
  });
});

describe("cap of 500 orders per operation", () => {
  it("ready orders above BULK_MAX_ITEMS are counted as overflow, never become items", async () => {
    const e5 = await openBulkEnv();
    try {
      await insertPaidOrders(e5, 520);
      const p = await previewBulkOperation(e5.ctx(DEMO_OWNER), { kind: "orders.revalidate", filter: {} });
      expect(BULK_MAX_ITEMS).toBe(500);
      expect(p.itemCount).toBe(500);
      expect(p.counts.overflow).toBe(520 + 13 - 500);
      const items = await itemRows(e5, p.operationId!);
      expect(items).toHaveLength(500);
      expect(items.at(-1)!.seq).toBe(500);
      // Розмір операції обмежує й база (CHECK item_count 1…500).
      await expect(e5.handle.db.update(bulkOperations).set({ itemCount: 501 }).where(eq(bulkOperations.id, p.operationId!))).rejects.toThrow();
    } finally {
      await e5.close();
    }
  }, 180_000);
});

describe("revalidate / resync / tracking kinds use their existing services", () => {
  it("orders.revalidate: forecast and results (validated / needs_manual) match validateOrderById", async () => {
    const e6 = await openBulkEnv();
    try {
      const p = await previewBulkOperation(e6.ctx(DEMO_OWNER), { kind: "orders.revalidate", filter: {} });
      expect(p.itemCount).toBe(13);
      expect(p.forecast).not.toBeNull();
      await confirmBulkOperation(e6.ctx(DEMO_OWNER), { operationId: p.operationId!, idsSha256: p.idsSha256!, version: 1 });
      await processBulkOperationChunk(e6.ctx(DEMO_OWNER), p.operationId!, { maxItems: 500, deadlineAt: FAR_DEADLINE() });
      const items = await itemRows(e6, p.operationId!);
      const statuses = await e6.handle.db.select({ id: orders.id, status: orders.status }).from(orders).where(inArray(orders.id, items.map((i) => i.orderId)));
      const byId = new Map(statuses.map((s) => [s.id, s.status]));
      for (const i of items) {
        expect(i.resultCode).toBe(byId.get(i.orderId) === "awaiting_review" ? "validated" : "needs_manual");
      }
      expect(items.filter((i) => i.resultCode === "needs_manual").length).toBe(p.forecast!.stillBlocking);
      // Демо: повторне читання Shopify недоступне (усі — blocked.demo) і відстеження тестовий перевізник не має.
      const resync = await previewBulkOperation(e6.ctx(DEMO_OWNER), { kind: "orders.resync", filter: {} });
      expect(resync.operationId).toBeNull();
      expect(resync.counts.blockedByReason.map((b) => b.code)).toEqual(["blocked.demo"]);
      const tracking = await previewBulkOperation(e6.ctx(DEMO_OWNER), { kind: "shipments.refresh_tracking", filter: {} });
      expect(tracking.operationId).toBeNull();
      expect(tracking.counts.blockedByReason.map((b) => b.code)).toEqual(["blocked.tracking_not_supported"]);
    } finally {
      await e6.close();
    }
  }, 120_000);
});

describe("job dead and retention", () => {
  it("failBulkOperation (job dead) → failed job_dead, pending skipped 'error'", async () => {
    const p = await previewBulkOperation(env.ctx(DEMO_OWNER), { kind: "orders.revalidate", filter: {} });
    await confirmBulkOperation(env.ctx(DEMO_OWNER), { operationId: p.operationId!, idsSha256: p.idsSha256!, version: 1 });
    expect(await failBulkOperation(env.ctx(DEMO_OWNER), p.operationId!, "job_dead")).toBe(true);
    expect(await operationRow(env, p.operationId!)).toMatchObject({ status: "failed", errorCode: "job_dead" });
    expect((await itemRows(env, p.operationId!)).every((i) => i.status === "skipped" && i.resultCode === "error")).toBe(true);
  });

  it("purge: expired previews → expired; terminal operations older than 180 days are deleted (items cascade)", async () => {
    const e7 = await openBulkEnv();
    try {
      const old = new Date(Date.now() - 200 * 24 * 3600 * 1000);
      const stale = await previewBulkOperation({ ...e7.ctx(DEMO_OWNER), now: () => old }, { kind: "orders.revalidate", filter: {} });
      const done = await previewBulkOperation({ ...e7.ctx(DEMO_OWNER), now: () => old }, { kind: "orders.revalidate", filter: {} });
      await e7.handle.db.update(bulkOperations).set({ status: "cancelled", finishedAt: old, version: 2 }).where(eq(bulkOperations.id, done.operationId!));
      const recent = await previewBulkOperation(e7.ctx(DEMO_OWNER), { kind: "orders.revalidate", filter: {} });
      const r = await purgeBulkOperations(e7.handle.db, new Date());
      expect(r).toEqual({ deleted: 1, expired: 1 });
      expect((await operationRow(e7, stale.operationId!)).status).toBe("expired");
      expect((await operationRow(e7, recent.operationId!)).status).toBe("previewed");
      expect(await e7.handle.db.select().from(bulkOperations).where(eq(bulkOperations.id, done.operationId!))).toHaveLength(0);
      expect(await e7.handle.db.select().from(bulkOperationItems).where(eq(bulkOperationItems.operationId, done.operationId!))).toHaveLength(0);
    } finally {
      await e7.close();
    }
  }, 120_000);
});
