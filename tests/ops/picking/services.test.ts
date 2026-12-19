/**
 * Комплектація (пакет B): сервіси modules/packing/picking.server.ts і picking-lifecycle.server.ts на демо-базі (PGlite;
 * PostgreSQL — TEST_DATABASE_URL). Дані вигадані (демо-замовлення #1001…), мережі немає.
 *
 * Перевіряється: «Взяти» — compare-and-set (двоє працівників одночасно → один виконавець, другий бачить ім'я й час),
 * перехоплення лише власником (журнал); «Зібрано» — ідемпотентно; «Запаковано» до накладної — статус замовлення без змін,
 * посилка скопійована в orders.parcel_*, матеріали списано рівно один раз (повтор, розпакування й повторне «Запаковано»);
 * накладна після комплектації → «Очікує комплектації» / «Запаковано»; зміна позицій Shopify скидає комплектацію;
 * «Немає товару» / «Інша проблема» → проблеми з пріоритетом 2 і подіями з актором; без packing.perform — відмова сервера;
 * черга «До збору»; кнопки за станом (pickingActionsFor).
 */
import { and, eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLog, inventoryMovements, issueEvents, issues, orderChanges, orderPacking, orders, shipments } from "~/db/schema";
import { ForbiddenError, makeActor, type Actor } from "~/domain/permissions";
import { DomainError } from "~/lib/errors";
import { MAX_PICKING_NOTE_LENGTH, PICKING_ISSUE_CODES } from "~/modules/packing/constants";
import { loadActivePacking, savePackingParcel } from "~/modules/packing/packing.server";
import { PICKING_RESET_REASON, advancePackingAfterWaybill, resetPickingOnLinesChange } from "~/modules/packing/picking-lifecycle.server";
import {
  cleanPickingNote,
  confirmPicked,
  countPickingQueue,
  listPickingQueue,
  loadCustomerNote,
  loadPickingCard,
  loadPickingState,
  packPicking,
  pickingActionsFor,
  pickingMaterialsPlan,
  pickingNextStep,
  releasePicking,
  reportPickingMissing,
  reportPickingProblem,
  takePicking,
  unpackPicking,
  type PickingState,
} from "~/modules/packing/picking.server";
import { validateOrderById } from "~/modules/orders/workflow.server";
import { resolveProblem } from "~/modules/problems/actions.server";
import { problemCategory, problemSource } from "~/modules/problems/categories";
import { createWaybill } from "~/modules/shipments/waybill.server";
import { OWNER, STAFF, createTestEnv, type TestEnv } from "../../helpers";

const W1 = makeActor({ id: "picker-1", displayName: "Fictional Picker One", role: "staff" });
const W2 = makeActor({ id: "picker-2", displayName: "Fictional Picker Two", role: "staff" });
const NO_PACKING = makeActor({ id: "picker-np", displayName: "No Packing", role: "staff", overrides: { revoke: ["packing.perform"] } });

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv();
}, 120_000);
afterAll(async () => {
  await env?.close();
});

const ctx = (actor: Actor) => env.ctx(actor);
async function orderRow(id: string) {
  const [row] = await env.handle.db.select().from(orders).where(eq(orders.id, id));
  return row!;
}
async function packingRows(id: string) {
  return env.handle.db.select().from(orderPacking).where(eq(orderPacking.orderId, id));
}
async function materialMovements(packingId: string) {
  return env.handle.db.select().from(inventoryMovements).where(like(inventoryMovements.idempotencyKey, `material:${packingId}:%`));
}
async function audits(id: string, action: string) {
  return env.handle.db.select().from(auditLog).where(and(eq(auditLog.entityId, id), eq(auditLog.action, action)));
}
async function domainCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DomainError) return e.code;
    if (e instanceof ForbiddenError) return "forbidden";
    throw e;
  }
  throw new Error("expected an error");
}
async function waybillFor(id: string) {
  await validateOrderById(ctx(OWNER), id);
  const r = await createWaybill(ctx(OWNER), id, { source: "manual" });
  expect(r.kind).toBe("created");
}

describe("take (compare-and-set)", () => {
  it("two workers take the same order at once: exactly one holds it, the other sees who and when; the order status does not change", async () => {
    const id = await env.orderId("#1005");
    const results = await Promise.all([takePicking(ctx(W1), id, { via: "telegram" }), takePicking(ctx(W2), id, { via: "app" })]);
    expect(results.map((r) => r.kind).sort()).toEqual(["taken", "taken_by_other"]);
    const winner = results[0]!.kind === "taken" ? W1 : W2;
    const loser = results.find((r) => r.kind === "taken_by_other")!;
    expect(loser).toMatchObject({ name: winner.displayName });
    expect(loser.kind === "taken_by_other" && loser.at).toBeInstanceOf(Date);

    const rows = await packingRows(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "in_progress", startedBy: winner.id, startedByName: winner.displayName, pickedAt: null, packedAt: null });
    expect(rows[0]!.startedAt).toBeInstanceOf(Date);
    expect((await orderRow(id)).status).toBe("paid");
    // Повтор тим самим — «уже у вас»; інший працівник не може перехопити (лише власник).
    expect((await takePicking(ctx(winner), id)).kind).toBe("already_mine");
    const other = winner === W1 ? W2 : W1;
    expect((await takePicking(ctx(other), id, { takeOver: true })).kind).toBe("taken_by_other");
    expect(await audits(id, "packing.started")).toHaveLength(1);
  });

  it("the owner takes over (recorded with the previous holder); release returns the order to the queue", async () => {
    const id = await env.orderId("#1005");
    const before = (await packingRows(id))[0]!;
    expect((await takePicking(ctx(OWNER), id)).kind).toBe("taken_by_other");
    const r = await takePicking(ctx(OWNER), id, { takeOver: true, via: "app" });
    expect(r).toMatchObject({ kind: "taken_over", previousName: before.startedByName, stage: "before_waybill" });
    expect((await packingRows(id))[0]).toMatchObject({ startedBy: OWNER.id, startedByName: OWNER.displayName });
    const [audit] = await audits(id, "packing.picking_taken_over");
    expect(audit!.details).toMatchObject({ previousBy: before.startedBy, via: "app" });
    expect(audit!.actorId).toBe(OWNER.id);

    // Відмовитися може лише той, хто взяв (або власник).
    expect(await domainCode(releasePicking(ctx(W2), id))).toBe("packing.error.takenByOther");
    expect((await releasePicking(ctx(OWNER), id)).kind).toBe("released");
    expect((await packingRows(id))[0]).toMatchObject({ status: "queued", startedBy: null, startedAt: null, pickedAt: null });
    expect((await releasePicking(ctx(OWNER), id)).kind).toBe("not_taken");
    expect((await takePicking(ctx(W2), id)).kind).toBe("taken");
  });
});

describe("picked", () => {
  it("records who and when; a repeat changes nothing; only the holder can confirm", async () => {
    const id = await env.orderId("#1006");
    expect(await domainCode(confirmPicked(ctx(W1), id))).toBe("packing.error.notTaken");
    await takePicking(ctx(W1), id);
    expect(await domainCode(confirmPicked(ctx(W2), id))).toBe("packing.error.takenByOther");
    const first = await confirmPicked(ctx(W1), id, { via: "telegram" });
    expect(first).toMatchObject({ kind: "picked" });
    const row = (await packingRows(id))[0]!;
    expect(row).toMatchObject({ pickedBy: W1.id, pickedByName: W1.displayName });
    expect(row.pickedAt).toBeInstanceOf(Date);
    // Чекліст — повні кількості (те саме, що перевіряє «Запаковано»).
    expect(Object.values(row.checklist as Record<string, number>).reduce((s, n) => s + n, 0)).toBe(first.kind === "picked" ? first.units : -1);

    const again = await confirmPicked(ctx(W1), id);
    expect(again).toMatchObject({ kind: "already_picked", name: W1.displayName });
    expect((await packingRows(id))[0]!.pickedAt!.getTime()).toBe(row.pickedAt!.getTime());
    expect((await packingRows(id))[0]!.version).toBe(row.version);
    expect(await audits(id, "packing.picked")).toHaveLength(1);
    expect((await orderRow(id)).status).toBe("paid");
  });
});

describe("packed before the waybill", () => {
  it("keeps the order status, copies the parcel to the order and consumes materials exactly once", async () => {
    const id = await env.orderId("#1012");
    await takePicking(ctx(W1), id);
    // У демо-товарів немає габаритів: коробку підібрано лише за вагою — це лише підказка в картці (📏), у пакування
    // й замовлення вона не записується (у накладній — лише справжні дані). Коробку вибирає працівник у застосунку.
    expect((await packingRows(id))[0]!.boxMaterialId).toBeNull();
    const card = await loadPickingCard(env.handle.db, id);
    expect(card.box).toMatchObject({ source: "selection" });
    expect(card.boxReason).not.toBe("fits");
    await savePackingParcel(ctx(W1), id, { expectedVersion: (await packingRows(id))[0]!.version, boxMaterialId: card.box!.id });
    expect((await orderRow(id)).parcelBoxMaterialId).toBe(card.box!.id);
    const plan = await pickingMaterialsPlan(env.handle.db, id);
    expect(plan.boxMaterialId).toBe(card.box!.id);
    expect(plan.lines.length).toBeGreaterThan(1);
    // Відбиток переліку, який бачив працівник, інший → нічого не змінено.
    expect(await domainCode(packPicking(ctx(W1), id, { expectedMaterials: "stale" }))).toBe("packing.error.materialsChanged");
    expect(await domainCode(packPicking(ctx(W2), id))).toBe("packing.error.takenByOther");
    const orderBefore = await orderRow(id);

    const r = await packPicking(ctx(W1), id, { expectedMaterials: plan.key, via: "telegram" });
    expect(r.kind).toBe("packed");
    if (r.kind !== "packed") return;
    expect(r.stage).toBe("before_waybill");
    // Коробку вже перенесено в замовлення під час вибору (savePackingParcel) — «Запаковано» її не змінює.
    expect(r.parcelChanged).not.toContain("parcel.box");
    expect(r.materials.alreadyConsumed).toBe(false);

    const after = await orderRow(id);
    expect(after.status).toBe(orderBefore.status);
    expect(after.parcelBoxMaterialId).toBe(plan.boxMaterialId);
    const packing = (await packingRows(id))[0]!;
    // «Зібрано» поставлено тим самим кроком (раніше не підтверджували).
    expect(packing).toMatchObject({ status: "packed", packedBy: W1.id, packedByName: W1.displayName, pickedBy: W1.id });
    expect(packing.packedAt).toBeInstanceOf(Date);
    expect(packing.pickedAt).toBeInstanceOf(Date);
    const history = await env.handle.db.select().from(orderChanges).where(and(eq(orderChanges.orderId, id), eq(orderChanges.field, "parcel.box")));
    expect(history.map((h) => [h.actorId, h.source])).toEqual([[W1.id, "manual"]]);

    const moved = await materialMovements(packing.id);
    expect(moved).toHaveLength(plan.lines.length);
    // Повтор — «уже запаковано», нічого не списано вдруге.
    expect(await packPicking(ctx(W1), id, { expectedMaterials: plan.key })).toMatchObject({ kind: "already_packed", name: W1.displayName });
    expect(await materialMovements(packing.id)).toHaveLength(plan.lines.length);
    expect(await takePicking(ctx(W2), id)).toMatchObject({ kind: "already_packed", name: W1.displayName });

    // Розпакувати може той, хто запакував, або власник; повторне «Запаковано» вдруге не списує.
    expect(await domainCode(unpackPicking(ctx(W2), id))).toBe("packing.error.takenByOther");
    expect((await unpackPicking(ctx(OWNER), id)).kind).toBe("unpacked");
    expect((await packingRows(id))[0]).toMatchObject({ status: "in_progress", startedBy: W1.id, packedAt: null, pickedBy: W1.id });
    const again = await packPicking(ctx(W1), id, { expectedMaterials: (await pickingMaterialsPlan(env.handle.db, id)).key });
    expect(again.kind === "packed" && again.materials.alreadyConsumed).toBe(true);
    expect(await materialMovements(packing.id)).toHaveLength(plan.lines.length);
    expect((await orderRow(id)).status).toBe(orderBefore.status);
    expect((await unpackPicking(ctx(W1), await env.orderId("#1013"))).kind).toBe("not_packed");
  });

  it("a box picked by weight only stays a hint: «Packed» without a chosen box writes no box to the order and consumes none", async () => {
    // #1010: товари без габаритів — підбір лише за вагою (тест «Інша проблема» пакування не потребує).
    const id = await env.orderId("#1010");
    await takePicking(ctx(W1), id);
    const card = await loadPickingCard(env.handle.db, id);
    expect(card.box?.source).toBe("selection");
    expect(card.boxReason).not.toBe("fits");
    const plan = await pickingMaterialsPlan(env.handle.db, id);
    expect(plan.boxMaterialId).toBeNull();
    const r = await packPicking(ctx(W1), id, { expectedMaterials: plan.key });
    expect(r).toMatchObject({ kind: "packed", stage: "before_waybill" });
    expect((await orderRow(id)).parcelBoxMaterialId).toBeNull();
    const packing = (await packingRows(id))[0]!;
    expect(packing).toMatchObject({ status: "packed", boxMaterialId: null });
    const boxes = (await materialMovements(packing.id)).filter((m) => m.idempotencyKey === `material:${packing.id}:${card.box!.id}`);
    expect(boxes).toHaveLength(0);
    expect((await unpackPicking(ctx(W1), id)).kind).toBe("unpacked");
    expect((await releasePicking(ctx(W1), id)).kind).toBe("released");
  });

  it("after the waybill: packed before → order «Запаковано» (no second consumption); taken before → «Очікує комплектації»; untouched → unchanged", async () => {
    const packedId = await env.orderId("#1012");
    const packing = (await loadActivePacking(env.handle.db, packedId))!;
    const consumed = (await materialMovements(packing.id)).length;
    await waybillFor(packedId);
    expect((await orderRow(packedId)).status).toBe("packed");
    expect(await loadActivePacking(env.handle.db, packedId)).toMatchObject({ id: packing.id, status: "packed", packedBy: W1.id });
    expect(await materialMovements(packing.id)).toHaveLength(consumed);
    expect(await audits(packedId, "packing.advanced_after_waybill")).toHaveLength(1);

    const takenId = await env.orderId("#1009");
    await takePicking(ctx(W2), takenId);
    await confirmPicked(ctx(W2), takenId);
    await waybillFor(takenId);
    expect((await orderRow(takenId)).status).toBe("awaiting_picking");
    expect(await loadActivePacking(env.handle.db, takenId)).toMatchObject({ status: "in_progress", startedBy: W2.id, pickedBy: W2.id });
    const state = await loadPickingState(env.handle.db, takenId);
    expect(state).toMatchObject({ stage: "after_waybill", taken: { by: W2.id }, picked: { name: W2.displayName } });
    // Далі — той самий виконавець пакує вже з накладною (перевірки етапу 5).
    const plan = await pickingMaterialsPlan(env.handle.db, takenId);
    const packed = await packPicking(ctx(W2), takenId, { expectedMaterials: plan.key });
    expect(packed).toMatchObject({ kind: "packed", stage: "after_waybill" });
    expect((await orderRow(takenId)).status).toBe("packed");

    const untouched = await env.orderId("#1007");
    await waybillFor(untouched);
    expect((await orderRow(untouched)).status).toBe("waybill_created");
    expect(await packingRows(untouched)).toHaveLength(0);
    // Повторний виклик (інша накладна / звірка) нічого не змінює.
    expect(await env.handle.db.transaction((tx) => advancePackingAfterWaybill(tx, packedId, new Date()))).toBe("none");
  });

  it("a waybill being created (creating) blocks «Packed» before the waybill: the parcel must not change under it", async () => {
    const id = await env.orderId("#1003");
    await takePicking(ctx(W1), id);
    const [s] = await env.handle.db
      .insert(shipments)
      .values({ orderId: id, carrierCode: "test", mode: "test", status: "creating", carrierReference: `OT-FICT-${id.slice(0, 8)}`, createdBy: OWNER.id })
      .returning({ id: shipments.id });
    try {
      expect(await domainCode(packPicking(ctx(W1), id))).toBe("packing.error.waybillInProgress");
      expect((await packingRows(id))[0]!.status).toBe("in_progress");
    } finally {
      await env.handle.db.delete(shipments).where(eq(shipments.id, s!.id));
    }
  });
});

describe("Shopify changed the order lines", () => {
  it("resets picking to the queue with a history entry; the card reports it until someone takes the order again", async () => {
    const id = await env.orderId("#1002");
    await takePicking(ctx(W1), id);
    await confirmPicked(ctx(W1), id);
    const at = new Date();
    const out = await env.handle.db.transaction((tx) => resetPickingOnLinesChange(tx, id, at));
    expect(out).toMatchObject({ previousStatus: "in_progress" });
    expect((await packingRows(id))[0]).toMatchObject({ status: "queued", startedBy: null, pickedBy: null, pickedAt: null, packedAt: null, checklist: {} });
    const [change] = await env.handle.db.select().from(orderChanges).where(and(eq(orderChanges.orderId, id), eq(orderChanges.field, "picking")));
    expect(change).toMatchObject({ reason: PICKING_RESET_REASON, source: "shopify_sync", oldValue: W1.displayName, newValue: null });
    expect(await audits(id, "packing.picking_reset")).toHaveLength(1);
    expect((await loadPickingState(env.handle.db, id)).resetByShopifyAt?.getTime()).toBe(change!.createdAt.getTime());
    expect((await orderRow(id)).status).toBe("paid");

    // Нічого скидати — null (у черзі без виконавця; з накладною — не тут).
    expect(await env.handle.db.transaction((tx) => resetPickingOnLinesChange(tx, id, new Date()))).toBeNull();
    await takePicking(ctx(W2), id);
    expect((await loadPickingState(env.handle.db, id)).resetByShopifyAt).toBeNull();
  });
});

describe("missing item / other problem", () => {
  it("«Item missing» opens PICKING_ITEM_MISSING (priority 2, category «Склад») with an «opened» event carrying the worker; a repeat adds a comment", async () => {
    const id = await env.orderId("#1008");
    const card = await loadPickingCard(env.handle.db, id);
    const line = card.items[0]!;
    const longNote = `  Немає на полиці A3,\n\tзателефонуйте +380671112233 ${"x".repeat(800)}`;
    const r = await reportPickingMissing(ctx(W1), id, { lineId: line.lineId, note: longNote, via: "telegram" });
    expect(r.kind).toBe("opened");
    const [issue] = await env.handle.db.select().from(issues).where(eq(issues.id, r.issueId));
    expect(issue).toMatchObject({
      code: "PICKING_ITEM_MISSING",
      status: "open",
      priority: 2,
      orderId: id,
      fingerprint: `picking:missing:${id}:${line.lineId}`,
      field: `lineItem.${line.lineId}`,
    });
    expect(issue!.params).toMatchObject({ worker: W1.displayName, needed: line.quantity });
    expect(PICKING_ISSUE_CODES).toContain(issue!.code);
    expect(problemCategory(issue!.code)).toBe("warehouse");
    expect(problemSource(issue!.code)).toBe("warehouse");
    const [opened] = await env.handle.db.select().from(issueEvents).where(eq(issueEvents.issueId, r.issueId));
    expect(opened).toMatchObject({ type: "opened", actorId: W1.id, actorName: W1.displayName, orderId: id, params: { reason: "item_missing", lineId: line.lineId } });
    expect(Array.from(opened!.note!).length).toBe(MAX_PICKING_NOTE_LENGTH);
    expect(opened!.note!.startsWith("Немає на полиці A3, зателефонуйте")).toBe(true);
    expect(opened!.note).not.toContain("380671112233");

    const again = await reportPickingMissing(ctx(W2), id, { lineId: line.lineId, note: "Досі немає" });
    expect(again).toEqual({ kind: "repeated", issueId: r.issueId });
    const events = await env.handle.db.select().from(issueEvents).where(eq(issueEvents.issueId, r.issueId));
    expect(events.map((e) => [e.type, e.actorId, e.note])).toEqual([
      ["opened", W1.id, opened!.note],
      ["comment", W2.id, "Досі немає"],
    ]);
    // «Кілька товарів / інше» — окрема проблема (позиція не вказана).
    const any = await reportPickingMissing(ctx(W1), id, { lineId: null });
    expect(any.issueId).not.toBe(r.issueId);
    const [anyIssue] = await env.handle.db.select().from(issues).where(eq(issues.id, any.issueId));
    expect(anyIssue).toMatchObject({ fingerprint: `picking:missing:${id}:any`, field: null, priority: 2 });
    const [anyEvent] = await env.handle.db.select().from(issueEvents).where(eq(issueEvents.issueId, any.issueId));
    expect(anyEvent).toMatchObject({ type: "opened", note: null, params: { reason: "item_missing", lineId: null } });
    // Позиція іншого замовлення — не знайдено.
    const foreign = (await loadPickingCard(env.handle.db, await env.orderId("#1001"))).items[0]!.lineId;
    expect(await domainCode(reportPickingMissing(ctx(W1), id, { lineId: foreign }))).toBe("error.notFound");
  });

  it("an open «Item missing» blocks «Picked» and «Packed» (they record a full set); after «Resolved» (item found) both work", async () => {
    const id = await env.orderId("#1007");
    expect(await takePicking(ctx(W1), id)).toMatchObject({ kind: "taken" });
    const line = (await loadPickingCard(env.handle.db, id)).items[0]!;
    const r = await reportPickingMissing(ctx(W1), id, { lineId: line.lineId });
    expect(await domainCode(confirmPicked(ctx(W1), id))).toBe("packing.error.itemMissingOpen");
    expect(await domainCode(packPicking(ctx(W1), id))).toBe("packing.error.itemMissingOpen");
    // Нічого не записано: не «Зібрано», не «Запаковано».
    expect(await loadActivePacking(env.handle.db, id)).toMatchObject({ status: "in_progress", pickedAt: null, packedAt: null });
    // Товар знайшовся — працівник закриває проблему («Вирішено»), далі — звичайно.
    expect(await resolveProblem(ctx(W1), r.issueId, "Знайшовся на полиці B2")).toMatchObject({ status: "done" });
    expect(await confirmPicked(ctx(W1), id)).toMatchObject({ kind: "picked" });
    // «Немає товару» після «Зібрано» (напр. брак) — «Запаковано» знову заблоковано.
    const again = await reportPickingMissing(ctx(W1), id, { lineId: null });
    expect(await domainCode(packPicking(ctx(W1), id))).toBe("packing.error.itemMissingOpen");
    await resolveProblem(ctx(OWNER), again.issueId);
    const plan = await pickingMaterialsPlan(env.handle.db, id);
    // #1007 уже з накладною (тест вище) — «Запаковано» з накладною: статус замовлення «Запаковано».
    expect(await packPicking(ctx(W1), id, { expectedMaterials: plan.key })).toMatchObject({ kind: "packed", stage: "after_waybill" });
    expect((await orderRow(id)).status).toBe("packed");
  });

  it("«Other problem» opens PICKING_PROBLEM per reason (priority 2) with the reason in the event; invalid reason / cancelled order → refused", async () => {
    const id = await env.orderId("#1010");
    const r = await reportPickingProblem(ctx(W2), id, { reason: "damaged", note: "Тріснув корпус" });
    const [issue] = await env.handle.db.select().from(issues).where(eq(issues.id, r.issueId));
    expect(issue).toMatchObject({ code: "PICKING_PROBLEM", priority: 2, status: "open", fingerprint: `picking:problem:${id}:damaged` });
    expect(issue!.params).toMatchObject({ worker: W2.displayName, reason: "damaged", reasonNo: 0 });
    expect(problemCategory("PICKING_PROBLEM")).toBe("warehouse");
    const [event] = await env.handle.db.select().from(issueEvents).where(eq(issueEvents.issueId, r.issueId));
    expect(event).toMatchObject({ type: "opened", actorId: W2.id, actorName: W2.displayName, params: { reason: "damaged" }, note: "Тріснув корпус" });
    const other = await reportPickingProblem(ctx(W2), id, { reason: "wrong_item" });
    expect(other.issueId).not.toBe(r.issueId);
    expect((await reportPickingProblem(ctx(W1), id, { reason: "damaged" })).kind).toBe("repeated");
    expect(await domainCode(reportPickingProblem(ctx(W1), id, { reason: "nope" as never }))).toBe("error.validation");
    expect(await domainCode(reportPickingProblem(ctx(W1), await env.orderId("#0996"), { reason: "other" }))).toBe("packing.error.status");
    // Журнал — без тексту коментаря й імен.
    const [audit] = await audits(id, "packing.picking_issue");
    expect(JSON.stringify(audit!.details)).not.toContain("Тріснув");
    expect(audit!.details).toMatchObject({ code: "PICKING_PROBLEM", repeated: false, withNote: true });
  });

  it("cleanPickingNote: control characters collapsed, empty → null, ≤ the limit in characters", () => {
    expect(cleanPickingNote("  a\u0000\nb  ")).toBe("a b");
    expect(cleanPickingNote("   ")).toBeNull();
    expect(cleanPickingNote(null)).toBeNull();
    expect(Array.from(cleanPickingNote("😀".repeat(MAX_PICKING_NOTE_LENGTH + 5))!).length).toBe(MAX_PICKING_NOTE_LENGTH);
  });
});

describe("permissions (checked by the server)", () => {
  it("staff without packing.perform are refused by every service; nothing is written", async () => {
    const id = await env.orderId("#1011");
    const line = (await loadPickingCard(env.handle.db, id)).items[0]!.lineId;
    const c = ctx(NO_PACKING);
    const calls: Array<Promise<unknown>> = [
      takePicking(c, id),
      releasePicking(c, id),
      confirmPicked(c, id),
      packPicking(c, id),
      unpackPicking(c, id),
      reportPickingMissing(c, id, { lineId: line }),
      reportPickingProblem(c, id, { reason: "other" }),
      loadCustomerNote(c, id),
      listPickingQueue(c),
      countPickingQueue(c),
    ];
    for (const p of calls) expect(await domainCode(p)).toBe("forbidden");
    expect(await packingRows(id)).toHaveLength(0);
    expect(await env.handle.db.select().from(issues).where(and(eq(issues.orderId, id), like(issues.code, "PICKING_%")))).toHaveLength(0);
    // Ordinary staff (packing.perform) — дозволено.
    expect((await loadCustomerNote(ctx(STAFF), id)).orderNumber).toBe("#1011");
  });
});

describe("queue «До збору»", () => {
  it("paid orders without a waybill, urgent first; who took it; no customer data; packed and fulfilled-in-Shopify orders are not listed", async () => {
    const db = env.handle.db;
    const urgent = await env.orderId("#1004");
    await db.update(orders).set({ priority: 2 }).where(eq(orders.id, urgent));
    const fulfilled = await env.orderId("#1013");
    await db.update(orders).set({ fulfillmentStatus: "fulfilled" }).where(eq(orders.id, fulfilled));
    try {
      const q = await listPickingQueue(ctx(W1), { scope: "before_waybill" });
      expect(q.total).toBe(await countPickingQueue(ctx(W1)));
      const numbers = q.rows.map((r) => r.orderNumber);
      expect(numbers[0]).toBe("#1004");
      expect(numbers).not.toContain("#1013"); // виконано в Shopify
      expect(numbers).not.toContain("#1012"); // запаковано / з накладною
      expect(numbers).not.toContain("#0998"); // з накладною — лише scope all
      expect(numbers).toContain("#1001"); // fulfillment_status NULL — до збору
      const taken = q.rows.find((r) => r.orderNumber === "#1005")!;
      expect(taken).toMatchObject({ takenByName: W2.displayName, takenByMe: false, stage: "before_waybill" });
      expect((await listPickingQueue(ctx(W2))).rows.find((r) => r.orderNumber === "#1005")!.takenByMe).toBe(true);
      const row1001 = q.rows.find((r) => r.orderNumber === "#1001")!;
      expect(row1001).toMatchObject({ units: 2, lines: 2, countryCode: "DE", box: "Коробка S" });
      const json = JSON.stringify(q.rows);
      for (const pii of ["Hoffmann", "Musterstraße", "Berlin", "example.com", "1512"]) expect(json).not.toContain(pii);

      const all = await listPickingQueue(ctx(W1), { scope: "all" });
      expect(all.rows.map((r) => r.orderNumber)).toEqual(expect.arrayContaining(["#0998"]));
      expect(all.rows.find((r) => r.orderNumber === "#0998")!.stage).toBe("after_waybill");
      const page2 = await listPickingQueue(ctx(W1), { scope: "all", page: 2, pageSize: 5 });
      expect(page2).toMatchObject({ page: 2, pageSize: 5, total: all.total });
      expect(page2.rows).toHaveLength(5);
    } finally {
      await db.update(orders).set({ priority: 0 }).where(eq(orders.id, urgent));
      await db.update(orders).set({ fulfillmentStatus: null }).where(eq(orders.id, fulfilled));
    }
  });
});

describe("buttons by state (pickingActionsFor — the server checks every action anyway)", () => {
  const base: PickingState = {
    orderId: "00000000-0000-4000-8000-000000000001",
    orderNumber: "#T1",
    status: "paid",
    stage: "before_waybill",
    packingId: null,
    packingStatus: null,
    version: null,
    taken: null,
    picked: null,
    packed: null,
    resetByShopifyAt: null,
  };
  const at = new Date("2026-12-01T10:00:00Z");
  const taken = (by: Actor): PickingState => ({ ...base, packingId: "p", packingStatus: "in_progress", version: 2, taken: { by: by.id, name: by.displayName, at } });

  it("not taken → take; taken by me → picked / packed / release / report; picked → packed is next", () => {
    expect(pickingActionsFor(W1, base)).toMatchObject({ take: true, takeOver: false, pick: false, pack: false, release: false, unpack: false, report: true, takenByMe: false });
    expect(pickingNextStep(pickingActionsFor(W1, base))).toBe("take");
    const mine = pickingActionsFor(W1, taken(W1));
    expect(mine).toMatchObject({ take: false, pick: true, pack: true, release: true, report: true, takenByMe: true });
    expect(pickingNextStep(mine)).toBe("pick");
    const picked = pickingActionsFor(W1, { ...taken(W1), picked: { name: W1.displayName, at } });
    expect(picked.pick).toBe(false);
    expect(pickingNextStep(picked)).toBe("pack");
  });

  it("taken by someone else: staff get nothing but «report»; the owner may take over or release", () => {
    expect(pickingActionsFor(W2, taken(W1))).toMatchObject({ take: false, takeOver: false, pick: false, pack: false, release: false, report: true });
    expect(pickingActionsFor(OWNER, taken(W1))).toMatchObject({ take: false, takeOver: true, release: true, pick: false });
    // Масив дозволів (оболонка сторінки) — те саме, що Set.
    expect(pickingActionsFor({ id: OWNER.id, role: "owner", permissions: [...OWNER.permissions] }, taken(W1)).takeOver).toBe(true);
  });

  it("packed before the waybill: no steps; unpack only for the packer or the owner; nothing without packing.perform or outside picking", () => {
    const packed: PickingState = { ...taken(W1), packingStatus: "packed", picked: { name: W1.displayName, at }, packed: { by: W1.id, name: W1.displayName, at } };
    expect(pickingNextStep(pickingActionsFor(W1, packed))).toBeNull();
    expect(pickingActionsFor(W1, packed)).toMatchObject({ unpack: true, release: false, take: false });
    expect(pickingActionsFor(W2, packed).unpack).toBe(false);
    expect(pickingActionsFor(OWNER, packed).unpack).toBe(true);
    expect(pickingActionsFor(W1, { ...packed, status: "packed", stage: "after_waybill" }).unpack).toBe(false);
    const none = pickingActionsFor(NO_PACKING, base);
    expect(Object.values(none).every((v) => v === false)).toBe(true);
    expect(pickingActionsFor(W1, { ...base, status: "handed_to_carrier", stage: null })).toMatchObject({ take: false, report: false });
    expect(pickingActionsFor(W1, { ...base, status: "cancelled", stage: null }).report).toBe(false);
  });
});
