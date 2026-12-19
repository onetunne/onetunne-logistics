/**
 * Етап 8 (S8-3A): джерела сповіщень (docs/stage8-design.md §10) — PGlite (і PostgreSQL з TEST_DATABASE_URL), демо-режим
 * із прив'язками симулятора (власник і працівник — справжній потік прив'язки ядра). Події — вигадані рядки таблиць етапів
 * 2–7 з явним моментом. Перевіряється: перший прохід лише ставить курсори (історія не надсилається); кожне джерело дає
 * рівно ОДИН рядок черги на одержувача й подію; повтори й перекриття вікна не дублюють; рядок, закомічений пізніше за
 * свою подію (у межах перекриття), знаходиться; затримки — момент початку затримки; помилки накладних; результат масової
 * операції — лише ініціатору; межа рядків за прохід.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { messengerCursors, orders } from "~/db/schema";
import { NOTIFICATION_SOURCES } from "~/modules/messenger/constants";
import { readCursor, scanSource, SOURCE_OVERLAP_MS } from "~/modules/messenger/notifications/sources.server";
import { kyivClock } from "~/modules/messenger/notifications/time";
import { createTestEnv, type TestEnv } from "../../helpers";
import { DEMO_OWNER, DEMO_STAFF, linkChat, makeDeps } from "../core/helpers";
import {
  DAY_MS,
  MIN_MS,
  RecordingTransport,
  insertAudit,
  insertBotBulk,
  insertDeadJob,
  insertIssue,
  insertOrder,
  insertReceipt,
  insertRefund,
  insertReturnCase,
  insertShipment,
  insertStockAlert,
  nextDay,
  outbox,
  pass,
  plus,
  resetNotify,
  optInNewOrders,
} from "./helpers";

const OWNER_CHAT = "sim-n-owner-1";
const STAFF_CHAT = "sim-n-staff-1";

describe("notification sources (demo mode)", () => {
  let env: TestEnv;
  let ownerLink = "";
  let staffLink = "";

  beforeAll(async () => {
    env = await createTestEnv();
    const deps = makeDeps(env, { mode: "demo", transport: new RecordingTransport() });
    ownerLink = await linkChat(deps, DEMO_OWNER, OWNER_CHAT);
    staffLink = await linkChat(deps, DEMO_STAFF, STAFF_CHAT);
    await optInNewOrders(env, staffLink);
  }, 180_000);
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(async () => {
    await resetNotify(env);
  });

  /** Одна подія кожного джерела в момент at (повертає очікувані ключі). */
  async function eventsOfEverySource(at: Date) {
    const order = await insertOrder(env, { createdAt: at });
    const problem = await insertOrder(env, { createdAt: plus(at, -DAY_MS) });
    const issueId = await insertIssue(env, problem.id, { code: "POSTAL_CODE_INVALID", createdAt: at });
    const failedOrder = await insertOrder(env, { createdAt: plus(at, -DAY_MS) });
    const shipmentId = await insertShipment(env, failedOrder.id, { status: "failed", at, events: ["rejected"] });
    const delayed = await insertOrder(env, { createdAt: plus(at, -3 * DAY_MS), placedAt: plus(at, -48 * 60 * MIN_MS) });
    const returned = await insertOrder(env, { createdAt: plus(at, -DAY_MS), status: "returned" });
    await insertAudit(env, { action: "order.status_changed", entityType: "order", entityId: returned.id, details: { from: "in_transit", to: "returned", source: "tracking" }, at });
    const alertId = await insertStockAlert(env, { at });
    const { receiptId } = await insertReceipt(env, { at });
    const refundOrder = await insertOrder(env, { createdAt: plus(at, -DAY_MS), status: "delivered" });
    const refundId = await insertRefund(env, refundOrder.id, { fetchedAt: at });
    const jobId = await insertDeadJob(env, { at });
    return {
      new_order: `new_order:${order.id}`,
      address_problem: `issue:${issueId}`,
      waybill_error: `waybill:${shipmentId}:failed`,
      delivery_delay: `delay:${delayed.id}:waiting_waybill:${kyivClock(at).date}`,
      parcel_returned: `returned:${returned.id}`,
      low_stock: `stock:${alertId}`,
      production_ready: `receipt:${receiptId}`,
      refund: `refund:${refundId}`,
      system_error: `job:${jobId}`,
    } as const;
  }

  it("the first pass only sets the cursors (now): history — seeded demo data and events before the first pass — is never sent", async () => {
    const t0 = nextDay();
    await eventsOfEverySource(plus(t0, -MIN_MS));
    const first = await pass(env, "demo", t0);
    expect(first.total).toBe(0);
    expect(await outbox(env)).toHaveLength(0);
    const cursors = await env.handle.db.select().from(messengerCursors);
    expect(cursors.map((c) => c.source).sort()).toEqual([...NOTIFICATION_SOURCES].sort());
    for (const c of cursors) expect(c.cursorAt.getTime()).toBe(t0.getTime());
    // Наступні проходи (у межах перекриття) — так само нічого: події старші за курсор.
    expect((await pass(env, "demo", plus(t0, 2 * MIN_MS))).total).toBe(0);
    expect((await pass(env, "demo", plus(t0, 30 * MIN_MS))).total).toBe(0);
    expect(await outbox(env)).toHaveLength(0);
  });

  it("every source: exactly one outbox row per recipient per event; repeated and overlapping passes add nothing", async () => {
    const t0 = nextDay();
    await pass(env, "demo", t0);
    const keys = await eventsOfEverySource(plus(t0, MIN_MS));
    const r = await pass(env, "demo", plus(t0, 2 * MIN_MS));
    const rows = await outbox(env);
    const owner = rows.filter((x) => x.linkId === ownerLink);
    const staff = rows.filter((x) => x.linkId === staffLink);
    // Власник — усі типи джерел, крім затримок (delivery_delay власнику типово вимкнено: ті самі ситуації з його порогами
    // приходять зведенням проблем problem_alert) і картки комплектації (типово вимкнена); працівник — без повернення коштів
    // і критичних помилок, зате з карткою комплектації нового оплаченого замовлення (packing.perform).
    expect(owner.map((x) => [x.kind, x.dedupeKey]).sort()).toEqual(
      Object.entries(keys)
        .filter(([k]) => k !== "delivery_delay")
        .sort(),
    );
    expect(staff.map((x) => [x.kind, x.dedupeKey]).sort()).toEqual(
      [
        ...Object.entries(keys).filter(([k]) => k !== "refund" && k !== "system_error"),
        ["picking_card", keys.new_order.replace(/^new_order:/, "picking:")],
      ].sort(),
    );
    expect(r.total).toBe(rows.length);
    expect(rows.every((x) => x.status === "pending" && x.attempts === 0 && x.channel === "telegram")).toBe(true);
    expect(r.enqueued).toMatchObject({ orders: 2, issues: 2, shipments: 2, delays: 1, returns: 2, stock_alerts: 2, production: 2, refunds: 1, system: 1 });
    // Повтор у межах перекриття й пізніше — без нових рядків.
    for (const at of [plus(t0, 3 * MIN_MS), plus(t0, 9 * MIN_MS), plus(t0, 40 * MIN_MS)]) expect((await pass(env, "demo", at)).total).toBe(0);
    expect(await outbox(env)).toHaveLength(rows.length);
  });

  it("a row committed late — event time inside the 10-min overlap, inserted after a pass — is still found; older than the overlap is not", async () => {
    const t0 = nextDay();
    await pass(env, "demo", t0);
    await pass(env, "demo", plus(t0, 20 * MIN_MS));
    expect((await readCursor(env.handle.db, "orders"))!.getTime()).toBe(plus(t0, 20 * MIN_MS - SOURCE_OVERLAP_MS).getTime());
    // Транзакція почалася о t0+15 хв (момент події), закомічено після проходу о t0+20 хв.
    const late = await insertOrder(env, { createdAt: plus(t0, 15 * MIN_MS) });
    // Подія о t0+5 хв, закомічена після проходу о t0+20 хв, — поза перекриттям (межа задокументована).
    const tooLate = await insertOrder(env, { createdAt: plus(t0, 5 * MIN_MS) });
    await pass(env, "demo", plus(t0, 22 * MIN_MS));
    const keys = (await outbox(env, { linkId: ownerLink })).map((x) => x.dedupeKey);
    expect(keys).toContain(`new_order:${late.id}`);
    expect(keys).not.toContain(`new_order:${tooLate.id}`);
  });

  it("new orders: imports of old orders, orders placed long before they appeared and cancelled orders are not «new»", async () => {
    const t0 = nextDay();
    await pass(env, "demo", t0);
    const at = plus(t0, MIN_MS);
    const fresh = await insertOrder(env, { createdAt: at, placedAt: plus(at, -2 * DAY_MS), items: 3, test: true });
    const imported = await insertOrder(env, { createdAt: at });
    await insertAudit(env, { action: "shopify.order_imported", entityType: "order", entityId: imported.id, details: { status: "paid" }, at });
    const old = await insertOrder(env, { createdAt: at, placedAt: plus(at, -15 * DAY_MS) });
    const cancelled = await insertOrder(env, { createdAt: at, status: "cancelled" });
    // Оплата переказом через 5 діб після оформлення: замовлення з'являється в застосунку лише оплаченим — нове.
    const latePaid = await insertOrder(env, { createdAt: at, placedAt: plus(at, -5 * DAY_MS) });
    await pass(env, "demo", plus(t0, 2 * MIN_MS));
    const rows = await outbox(env, { linkId: ownerLink, kind: "new_order" });
    expect(rows.map((x) => x.dedupeKey).sort()).toEqual([`new_order:${fresh.id}`, `new_order:${latePaid.id}`].sort());
    expect(rows.find((x) => x.dedupeKey === `new_order:${fresh.id}`)!.payload).toEqual({ orderId: fresh.id, orderNumber: fresh.number, country: "DE", items: 3, test: true });
    for (const o of [imported, old, cancelled]) expect(rows.map((x) => x.dedupeKey)).not.toContain(`new_order:${o.id}`);
  });

  it("address problems: only new OPEN error-level issues of the address / phone / contact categories", async () => {
    const t0 = nextDay();
    await pass(env, "demo", t0);
    const at = plus(t0, MIN_MS);
    const order = await insertOrder(env, { createdAt: plus(t0, -DAY_MS), country: "pl" });
    const phone = await insertIssue(env, order.id, { code: "PHONE_INVALID", createdAt: at, params: { phone: "+380671112233" } });
    await insertIssue(env, order.id, { code: "PHONE_NOT_MOBILE", severity: "warning", createdAt: at });
    await insertIssue(env, order.id, { code: "CITY_MISSING", status: "resolved", createdAt: at });
    await insertIssue(env, order.id, { code: "PRODUCT_HS_CODE_MISSING", createdAt: at });
    await pass(env, "demo", plus(t0, 2 * MIN_MS));
    const rows = await outbox(env, { linkId: staffLink, kind: "address_problem" });
    expect(rows.map((x) => x.dedupeKey)).toEqual([`issue:${phone}`]);
    expect(rows[0]!.payload).toEqual({ orderId: order.id, orderNumber: order.number, country: "PL", issueId: phone, code: "PHONE_INVALID" });
  });

  it("waybill errors: failed (rejected / not created) and unknown only once manual review is required; a manual «not created» confirmation is not an error", async () => {
    const t0 = nextDay();
    await pass(env, "demo", t0);
    const at = plus(t0, MIN_MS);
    const mk = () => insertOrder(env, { createdAt: plus(t0, -DAY_MS) });
    const rejected = await insertShipment(env, (await mk()).id, { status: "failed", at, events: ["rejected"] });
    const notCreated = await insertShipment(env, (await mk()).id, { status: "failed", at, events: ["not_created"] });
    const manual = await insertShipment(env, (await mk()).id, { status: "failed", at, lastError: "confirmed_not_created_manually" });
    const unknownReview = await insertShipment(env, (await mk()).id, { status: "unknown", at, events: ["outcome_unknown", "manual_review_required"] });
    const unknownTransient = await insertShipment(env, (await mk()).id, { status: "unknown", at, events: ["outcome_unknown"] });
    await pass(env, "demo", plus(t0, 2 * MIN_MS));
    const rows = await outbox(env, { linkId: ownerLink, kind: "waybill_error" });
    const byKey = new Map(rows.map((x) => [x.dedupeKey, x.payload as Record<string, unknown>]));
    expect([...byKey.keys()].sort()).toEqual([`waybill:${rejected}:failed`, `waybill:${notCreated}:failed`, `waybill:${unknownReview}:unknown`].sort());
    expect(byKey.get(`waybill:${rejected}:failed`)).toMatchObject({ status: "failed", reason: "rejected" });
    expect(byKey.get(`waybill:${notCreated}:failed`)).toMatchObject({ status: "failed", reason: "not_created" });
    expect(byKey.get(`waybill:${unknownReview}:unknown`)).toMatchObject({ status: "unknown", reason: "manual_review" });
    for (const id of [manual, unknownTransient]) expect([...byKey.keys()].some((k) => k.includes(id))).toBe(false);
  });

  it("delays: an order that BECOMES delayed inside the window notifies once (order + kind + Kyiv day); long-delayed orders do not", async () => {
    const t0 = nextDay();
    await pass(env, "demo", t0);
    const crossing = plus(t0, MIN_MS);
    const waybill = await insertOrder(env, { createdAt: plus(crossing, -3 * DAY_MS), placedAt: plus(crossing, -48 * 60 * MIN_MS) });
    const longAgo = await insertOrder(env, { createdAt: plus(t0, -6 * DAY_MS), placedAt: plus(t0, -5 * DAY_MS) });
    const handover = await insertOrder(env, { createdAt: plus(t0, -5 * DAY_MS), status: "waybill_created" });
    await insertShipment(env, handover.id, { status: "created", at: plus(crossing, -72 * 60 * MIN_MS), createdAt: plus(crossing, -72 * 60 * MIN_MS) });
    const stale = await insertOrder(env, { createdAt: plus(t0, -10 * DAY_MS), status: "in_transit" });
    await insertShipment(env, stale.id, { status: "created", at: plus(t0, -8 * DAY_MS), handedOverAt: plus(crossing, -9 * DAY_MS), carrierStatusAt: plus(crossing, -168 * 60 * MIN_MS) });
    const problem = await insertOrder(env, { createdAt: plus(t0, -3 * DAY_MS), status: "delivery_problem" });
    await insertAudit(env, { action: "order.status_changed", entityType: "order", entityId: problem.id, details: { from: "in_transit", to: "delivery_problem", source: "tracking" }, at: crossing });
    // Скасована накладна пізніше за поріг: замовлення знову без накладної — затримка з моменту скасування.
    const reentered = await insertOrder(env, { createdAt: plus(t0, -5 * DAY_MS), placedAt: plus(t0, -4 * DAY_MS) });
    await insertShipment(env, reentered.id, { status: "cancelled", at: crossing, createdAt: plus(t0, -3 * DAY_MS) });
    // Відправлено іншим застосунком (виконано в Shopify, накладної в нас немає) — не «чекає накладну»: сповіщення немає.
    const elsewhere = await insertOrder(env, { createdAt: plus(crossing, -3 * DAY_MS), placedAt: plus(crossing, -48 * 60 * MIN_MS) });
    await env.handle.db.update(orders).set({ fulfillmentStatus: "fulfilled", shopifyShippableFulfilled: true }).where(eq(orders.id, elsewhere.id));

    await pass(env, "demo", plus(t0, 2 * MIN_MS));
    const day = kyivClock(crossing).date;
    // Затримки — працівнику (власнику типово вимкнено: зведення проблем problem_alert).
    expect(await outbox(env, { linkId: ownerLink, kind: "delivery_delay" })).toHaveLength(0);
    const keys = (await outbox(env, { linkId: staffLink, kind: "delivery_delay" })).map((x) => x.dedupeKey).sort();
    expect(keys).toEqual(
      [
        `delay:${waybill.id}:waiting_waybill:${day}`,
        `delay:${handover.id}:waiting_handover:${day}`,
        `delay:${stale.id}:tracking_stale:${day}`,
        `delay:${problem.id}:delivery_problem:${day}`,
        `delay:${reentered.id}:waiting_waybill:${day}`,
      ].sort(),
    );
    expect(keys.some((k) => k.includes(longAgo.id))).toBe(false);
    expect(keys.some((k) => k.includes(elsewhere.id))).toBe(false);
    expect((await pass(env, "demo", plus(t0, 5 * MIN_MS))).total).toBe(0);
    const row = (await outbox(env, { linkId: staffLink, kind: "delivery_delay" })).find((x) => x.dedupeKey.includes(waybill.id))!;
    expect(row.payload).toEqual({ orderId: waybill.id, orderNumber: waybill.number, country: "DE", delay: "waiting_waybill", hours: 48 });
  });

  it("returns: the «returned» status (audit) and new parcel return cases; refund-only / lost cases are not parcel returns", async () => {
    const t0 = nextDay();
    await pass(env, "demo", t0);
    const at = plus(t0, MIN_MS);
    const o = await insertOrder(env, { createdAt: plus(t0, -DAY_MS), status: "delivered" });
    const parcel = await insertReturnCase(env, o.id, { at, kind: "refused", reason: "refused_delivery" });
    await insertReturnCase(env, o.id, { at, kind: "refund_only" });
    await insertReturnCase(env, o.id, { at, kind: "lost" });
    await pass(env, "demo", plus(t0, 2 * MIN_MS));
    const rows = await outbox(env, { linkId: staffLink, kind: "parcel_returned" });
    expect(rows.map((x) => x.dedupeKey)).toEqual([`return_case:${parcel}`]);
    expect(rows[0]!.payload).toEqual({ orderId: o.id, orderNumber: o.number, country: "DE", source: "case", caseId: parcel, kind: "refused", reason: "refused_delivery" });
  });

  it("refunds (owner only): a refund created long ago and fetched again by a re-sync is not new", async () => {
    const t0 = nextDay();
    await pass(env, "demo", t0);
    const at = plus(t0, MIN_MS);
    const o = await insertOrder(env, { createdAt: plus(t0, -20 * DAY_MS), status: "delivered" });
    const fresh = await insertRefund(env, o.id, { fetchedAt: at, createdAtShopify: plus(at, -HOUR) });
    await insertRefund(env, o.id, { fetchedAt: at, createdAtShopify: plus(at, -10 * DAY_MS) });
    await pass(env, "demo", plus(t0, 2 * MIN_MS));
    expect((await outbox(env, { kind: "refund" })).map((x) => [x.linkId, x.dedupeKey])).toEqual([[ownerLink, `refund:${fresh}`]]);
    expect((await outbox(env, { kind: "refund" }))[0]!.payload).toMatchObject({ amount: "25.50", currency: "EUR", orderNumber: o.number });
  });

  it("system errors (owner only): dead jobs and «carrier unavailable» issues", async () => {
    const t0 = nextDay();
    await pass(env, "demo", t0);
    const at = plus(t0, MIN_MS);
    const jobId = await insertDeadJob(env, { at, type: "finance.sync_order" });
    const o = await insertOrder(env, { createdAt: plus(t0, -DAY_MS) });
    const shipmentId = await insertShipment(env, o.id, { status: "failed", at: plus(t0, -DAY_MS) });
    const issueId = await insertIssue(env, o.id, { code: "CARRIER_UNAVAILABLE", createdAt: at, severity: "warning", shipmentId, params: { message: "Олена: no response" } });
    await pass(env, "demo", plus(t0, 2 * MIN_MS));
    const rows = await outbox(env, { kind: "system_error" });
    expect(rows.map((x) => [x.linkId, x.dedupeKey]).sort()).toEqual([[ownerLink, `carrier:${issueId}`], [ownerLink, `job:${jobId}`]].sort());
    const carrier = rows.find((x) => x.dedupeKey.startsWith("carrier:"))!;
    expect(carrier.payload).toEqual({ source: "carrier", issueId, orderId: o.id, orderNumber: o.number, country: "DE", carrier: "test" });
  });

  it("bulk operations confirmed in the bot: an action_result for the initiating link only, once; an unfinished one — nothing", async () => {
    const t0 = nextDay();
    await pass(env, "demo", t0);
    const done = await insertBotBulk(env, { linkId: staffLink, actorId: DEMO_STAFF.id, actorRole: "staff", finishedAt: plus(t0, MIN_MS) });
    await insertBotBulk(env, { linkId: ownerLink, actorId: DEMO_OWNER.id, actorRole: "owner", finishedAt: plus(t0, MIN_MS), status: "running" });
    // Рядок журналу іншого актора (не ініціатора) — не підстава для результату.
    await insertBotBulk(env, { linkId: ownerLink, actorId: DEMO_STAFF.id, actorRole: "staff", finishedAt: plus(t0, MIN_MS), journalActorId: DEMO_OWNER.id });
    await pass(env, "demo", plus(t0, 2 * MIN_MS));
    const rows = await outbox(env, { kind: "action_result" });
    expect(rows.map((x) => [x.linkId, x.dedupeKey])).toEqual([[staffLink, `bulk:${done}`]]);
    expect(rows[0]!.payload).toEqual({ operationId: done, bulkKind: "waybills.create", status: "completed_with_errors", total: 5, done: 3, alreadyExists: 0, skipped: 1, failed: 1 });
    expect((await pass(env, "demo", plus(t0, 5 * MIN_MS))).total).toBe(0);
  });

  it("more events than the per-pass limit: the cursor moves strictly past the last event read (end of its millisecond), the rest come next pass (none lost, none twice)", async () => {
    const t0 = nextDay();
    await pass(env, "demo", t0);
    const made: string[] = [];
    for (let i = 1; i <= 5; i++) made.push((await insertOrder(env, { createdAt: plus(t0, i * 1000) })).id);
    const db = env.handle.db;
    const first = await scanSource(db, "orders", plus(t0, MIN_MS), 3);
    expect(first.initialized).toBe(false);
    expect(first.events.map((e) => (e.payload as { orderId: string }).orderId)).toEqual(made.slice(0, 3));
    expect(first.nextCursor!.getTime()).toBe(plus(t0, 3000).getTime() + 1);
    await db.update(messengerCursors).set({ cursorAt: first.nextCursor! }).where(eq(messengerCursors.source, "orders"));
    const second = await scanSource(db, "orders", plus(t0, MIN_MS), 3);
    expect(second.events.map((e) => (e.payload as { orderId: string }).orderId)).toEqual(made.slice(3, 5));
    expect(new Set([...first.events, ...second.events].map((e) => e.dedupeKey)).size).toBe(5);
  });
});

const HOUR = 60 * MIN_MS;
