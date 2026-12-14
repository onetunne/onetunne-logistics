/**
 * Детектор контролю доставки (app/modules/monitoring/detector.server.ts) — PGlite (PostgreSQL з TEST_DATABASE_URL), чиста
 * база без демо-даних, явний момент кожного проходу:
 * - кожна умова: без накладної, не передано, митниця, без оновлень, прострочена доставка, відмова, повернення, втрата
 *   (лише статус перевізника); винятки порогів за країною й перевізником;
 * - життєвий цикл: одна відкрита проблема на умову (fingerprint), рівень і пріоритет, історія opened / worsened / improved /
 *   auto_resolved; закрита системою умова, що почалася знову, — нова проблема;
 * - приховану / вирішену людиною проблему не відкрито для тієї самої умови без погіршення (погіршення — reopened того
 *   самого рядка); умова, що почалася після закриття, — нова проблема;
 * - обрізаний прохід не закриває проблеми свого коду; вимкнений контроль нічого не змінює; проблеми відстеження
 *   перевізника без відстеження не закриваються.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { issues, shipments } from "~/db/schema";
import { dismissProblem, resolveProblem } from "~/modules/problems/actions.server";
import { createTestEnv, OWNER, type TestEnv } from "../../helpers";
import {
  DAY,
  HOUR,
  addInTransit,
  addOrder,
  addShipment,
  addTrackingEvent,
  at,
  clean,
  detect,
  eventsOf,
  issueById,
  issuesOf,
  openIssue,
  resetMonitoring,
  setMonitoring,
} from "./helpers";

const NOW = new Date("2026-11-20T09:00:00Z");
const nulls = { noWaybillHours: null, notHandedOverHours: null, customsDays: null, staleDays: null, deliveryDays: null };

describe("monitoring detector", () => {
  let env: TestEnv;

  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(async () => {
    await clean(env);
    await resetMonitoring(env);
  });

  const owner = (now: Date) => ({ ...env.ctx(OWNER), now: () => now });

  describe("conditions", () => {
    it("MONITOR_NO_WAYBILL: a paid order without an active waybill longer than 24 h; level 2 from 48 h, 3 from 72 h raise the priority", async () => {
      const fresh = await addOrder(env, { placedAt: at(NOW, -23 * HOUR) });
      const l1 = await addOrder(env, { placedAt: at(NOW, -25 * HOUR) });
      const l2 = await addOrder(env, { placedAt: at(NOW, -49 * HOUR) });
      const l3 = await addOrder(env, { placedAt: at(NOW, -73 * HOUR) });
      const review = await addOrder(env, { placedAt: at(NOW, -30 * HOUR), status: "awaiting_review" });
      const queueNoWaybill = await addOrder(env, { placedAt: at(NOW, -30 * HOUR), status: "waybill_created" });

      const s = await detect(env, NOW);
      expect(s).toMatchObject({ skipped: null, opened: 5, resolved: 0, capped: [] });
      expect(await openIssue(env, fresh.id, "MONITOR_NO_WAYBILL")).toBeNull();
      const one = (await openIssue(env, l1.id, "MONITOR_NO_WAYBILL"))!;
      expect(one).toMatchObject({
        level: 1,
        priority: 1,
        severity: "warning",
        fingerprint: `monitor:MONITOR_NO_WAYBILL:${l1.id}`,
        shipmentId: null,
        params: { hours: 25, threshold: 24 },
        notifiedAt: null,
      });
      expect(one.lastSeenAt?.toISOString()).toBe(NOW.toISOString());
      expect(await openIssue(env, l2.id, "MONITOR_NO_WAYBILL")).toMatchObject({ level: 2, priority: 2, params: { hours: 49, threshold: 24 } });
      expect(await openIssue(env, l3.id, "MONITOR_NO_WAYBILL")).toMatchObject({ level: 3, priority: 3 });
      expect(await openIssue(env, review.id, "MONITOR_NO_WAYBILL")).toMatchObject({ level: 1 });
      expect(await openIssue(env, queueNoWaybill.id, "MONITOR_NO_WAYBILL")).toMatchObject({ level: 1 });
      // Історія: «виявлено» зі значенням, порогом і одиницею.
      const [opened] = await eventsOf(env, one.id);
      expect(opened).toMatchObject({ type: "opened", actorId: "system", actorName: null, orderId: l1.id, params: { level: 1, value: 25, threshold: 24, unit: "h" } });
    });

    it("MONITOR_NO_WAYBILL exclusions: cancelled, refunded / voided, fulfilled in Shopify, an active (or unknown) waybill; a failed waybill does not count", async () => {
      const placedAt = at(NOW, -30 * HOUR);
      const cancelled = await addOrder(env, { placedAt, status: "cancelled" });
      const refunded = await addOrder(env, { placedAt, financialStatus: "refunded" });
      const voided = await addOrder(env, { placedAt, financialStatus: "VOIDED" });
      const fulfilled = await addOrder(env, { placedAt, fulfillmentStatus: "fulfilled" });
      const active = await addOrder(env, { placedAt });
      await addShipment(env, active.id, { createdAt: at(NOW, -2 * HOUR) });
      const unknown = await addOrder(env, { placedAt });
      await addShipment(env, unknown.id, { createdAt: at(NOW, -2 * HOUR), status: "unknown" });
      const failed = await addOrder(env, { placedAt });
      await addShipment(env, failed.id, { createdAt: at(NOW, -2 * HOUR), status: "failed" });

      await detect(env, NOW);
      for (const o of [cancelled, refunded, voided, fulfilled, active, unknown]) expect(await openIssue(env, o.id, "MONITOR_NO_WAYBILL"), o.number).toBeNull();
      expect(await openIssue(env, failed.id, "MONITOR_NO_WAYBILL")).toMatchObject({ level: 1 });
    });

    it("thresholds by country and carrier: country override beats carrier override; the default carrier applies before a waybill exists", async () => {
      await setMonitoring(env, {
        overrides: [
          { countryCode: "", carrierCode: "test", ...nulls, noWaybillHours: 12 },
          { countryCode: "DE", carrierCode: "", ...nulls, noWaybillHours: 48 },
        ],
      });
      const de = await addOrder(env, { placedAt: at(NOW, -30 * HOUR), country: "DE" });
      const fr = await addOrder(env, { placedAt: at(NOW, -13 * HOUR), country: "FR" });
      const noCountry = await addOrder(env, { placedAt: at(NOW, -13 * HOUR), country: null });
      await detect(env, NOW);
      expect(await openIssue(env, de.id, "MONITOR_NO_WAYBILL")).toBeNull();
      // FR: виняток лише перевізника (типовий перевізник демо — test) → 12 год.
      expect(await openIssue(env, fr.id, "MONITOR_NO_WAYBILL")).toMatchObject({ level: 1, params: { hours: 13, threshold: 12 } });
      expect(await openIssue(env, noCountry.id, "MONITOR_NO_WAYBILL")).toMatchObject({ params: { threshold: 12 } });
      // DE 49 год: поріг країни 48.
      await detect(env, at(NOW, 19 * HOUR));
      expect(await openIssue(env, de.id, "MONITOR_NO_WAYBILL")).toMatchObject({ level: 1, params: { hours: 49, threshold: 48 } });
    });

    it("MONITOR_NOT_HANDED_OVER: an active waybill not handed over longer than 48 h since its creation; carrier override", async () => {
      const late = await addOrder(env, { placedAt: at(NOW, -5 * DAY), status: "waybill_created" });
      const lateShipment = await addShipment(env, late.id, { createdAt: at(NOW, -49 * HOUR) });
      const onTime = await addOrder(env, { placedAt: at(NOW, -5 * DAY), status: "packed" });
      await addShipment(env, onTime.id, { createdAt: at(NOW, -47 * HOUR) });
      const veryLate = await addOrder(env, { placedAt: at(NOW, -9 * DAY), status: "awaiting_picking" });
      await addShipment(env, veryLate.id, { createdAt: at(NOW, -100 * HOUR) });
      const handed = await addOrder(env, { placedAt: at(NOW, -9 * DAY), status: "handed_to_carrier" });
      await addShipment(env, handed.id, { createdAt: at(NOW, -100 * HOUR), handedOverAt: at(NOW, -90 * HOUR) });
      const handedPending = await addOrder(env, { placedAt: at(NOW, -9 * DAY), status: "packed" });
      await addShipment(env, handedPending.id, { createdAt: at(NOW, -100 * HOUR), handedOverAt: at(NOW, -1 * HOUR) });

      await setMonitoring(env, { overrides: [{ countryCode: "", carrierCode: "nova_post", ...nulls, notHandedOverHours: 24 }] });
      const np = await addOrder(env, { placedAt: at(NOW, -3 * DAY), status: "waybill_created" });
      await addShipment(env, np.id, { createdAt: at(NOW, -30 * HOUR), carrier: "nova_post" });

      await detect(env, NOW);
      expect(await openIssue(env, late.id, "MONITOR_NOT_HANDED_OVER")).toMatchObject({ level: 1, priority: 1, shipmentId: lateShipment, params: { hours: 49, threshold: 48 } });
      expect(await openIssue(env, onTime.id, "MONITOR_NOT_HANDED_OVER")).toBeNull();
      expect(await openIssue(env, veryLate.id, "MONITOR_NOT_HANDED_OVER")).toMatchObject({ level: 2, priority: 2 });
      expect(await openIssue(env, handed.id, "MONITOR_NOT_HANDED_OVER")).toBeNull();
      expect(await openIssue(env, handedPending.id, "MONITOR_NOT_HANDED_OVER")).toBeNull();
      expect(await openIssue(env, np.id, "MONITOR_NOT_HANDED_OVER")).toMatchObject({ level: 1, params: { hours: 30, threshold: 24 } });
      // Замовлення з накладною — не «без накладної».
      for (const o of [late, onTime, veryLate, np]) expect(await openIssue(env, o.id, "MONITOR_NO_WAYBILL")).toBeNull();
    });

    it("customs: from the first customs event after the last non-customs one; a new customs episode restarts; without events — carrier status time", async () => {
      const a = await addInTransit(env, { handedOverAt: at(NOW, -10 * DAY), status: "customs", trackingStatus: "customs", carrierStatusAt: at(NOW, -1 * DAY) });
      await addTrackingEvent(env, a.shipmentId, { status: "in_transit", at: at(NOW, -6 * DAY) });
      await addTrackingEvent(env, a.shipmentId, { status: "customs", at: at(NOW, -5 * DAY), code: "C1" });
      await addTrackingEvent(env, a.shipmentId, { status: "customs", at: at(NOW, -1 * DAY), code: "C2" });
      const b = await addInTransit(env, { handedOverAt: at(NOW, -12 * DAY), status: "customs", trackingStatus: "customs", carrierStatusAt: at(NOW, -2 * DAY) });
      await addTrackingEvent(env, b.shipmentId, { status: "customs", at: at(NOW, -9 * DAY) });
      await addTrackingEvent(env, b.shipmentId, { status: "in_transit", at: at(NOW, -6 * DAY) });
      await addTrackingEvent(env, b.shipmentId, { status: "customs", at: at(NOW, -2 * DAY) });
      const c = await addInTransit(env, { handedOverAt: at(NOW, -8 * DAY), status: "customs", trackingStatus: "customs", carrierStatusAt: at(NOW, -4 * DAY) });
      const d = await addInTransit(env, { handedOverAt: at(NOW, -15 * DAY), status: "customs", trackingStatus: "customs", carrierStatusAt: at(NOW, -1 * DAY) });
      await addTrackingEvent(env, d.shipmentId, { status: "customs", at: at(NOW, -10 * DAY) });

      await detect(env, NOW);
      expect(await openIssue(env, a.orderId, "MONITOR_CUSTOMS_STUCK")).toMatchObject({ level: 1, priority: 1, shipmentId: a.shipmentId, params: { days: 5, threshold: 3 } });
      expect(await openIssue(env, b.orderId, "MONITOR_CUSTOMS_STUCK")).toBeNull();
      expect(await openIssue(env, c.orderId, "MONITOR_CUSTOMS_STUCK")).toMatchObject({ level: 1, params: { days: 4, threshold: 3 } });
      expect(await openIssue(env, d.orderId, "MONITOR_CUSTOMS_STUCK")).toMatchObject({ level: 3, priority: 3 });
      // Митниця — не «без оновлень».
      for (const x of [a, b, c, d]) expect(await openIssue(env, x.orderId, "MONITOR_TRACKING_STALE")).toBeNull();
      const [opened] = await eventsOf(env, (await openIssue(env, a.orderId, "MONITOR_CUSTOMS_STUCK"))!.id);
      expect(opened!.params).toEqual({ level: 1, value: 5, threshold: 3, unit: "d" });
    });

    it("tracking stale: status unchanged longer than 3 days (carrier status time, else handover); delivered / other carriers — no", async () => {
      const e = await addInTransit(env, { handedOverAt: at(NOW, -6 * DAY), carrierStatusAt: at(NOW, -4 * DAY) });
      const f = await addInTransit(env, { handedOverAt: at(NOW, -6 * DAY), carrierStatusAt: at(NOW, -1 * DAY) });
      const g = await addInTransit(env, { handedOverAt: at(NOW, -7 * DAY), carrierStatusAt: null, trackingStatus: null, status: "handed_to_carrier" });
      const delivered = await addInTransit(env, { handedOverAt: at(NOW, -9 * DAY), carrierStatusAt: at(NOW, -8 * DAY) });
      await env.handle.db.update(shipments).set({ deliveredAt: at(NOW, -8 * DAY) }).where(eq(shipments.id, delivered.shipmentId));
      const deliveredStatus = await addInTransit(env, { handedOverAt: at(NOW, -9 * DAY), carrierStatusAt: at(NOW, -8 * DAY), trackingStatus: "delivered" });
      const orderDelivered = await addInTransit(env, { handedOverAt: at(NOW, -9 * DAY), carrierStatusAt: at(NOW, -8 * DAY), status: "delivered" });
      const otherCarrier = await addInTransit(env, { handedOverAt: at(NOW, -9 * DAY), carrierStatusAt: at(NOW, -8 * DAY), carrier: "nova_global" });

      await detect(env, NOW);
      expect(await openIssue(env, e.orderId, "MONITOR_TRACKING_STALE")).toMatchObject({ level: 1, params: { days: 4, threshold: 3 } });
      expect(await openIssue(env, f.orderId, "MONITOR_TRACKING_STALE")).toBeNull();
      expect(await openIssue(env, g.orderId, "MONITOR_TRACKING_STALE")).toMatchObject({ level: 2, priority: 2, params: { days: 7, threshold: 3 } });
      for (const x of [delivered, deliveredStatus, orderDelivered, otherCarrier]) expect(await issuesOf(env, x.orderId)).toEqual([]);
    });

    it("delivery overdue: expected delivery days after the handover when set; not set — no check (the open issue auto-resolves)", async () => {
      const j = await addInTransit(env, { handedOverAt: at(NOW, -11 * DAY), carrierStatusAt: at(NOW, -1 * DAY) });
      const k = await addInTransit(env, { handedOverAt: at(NOW, -5 * DAY), carrierStatusAt: at(NOW, -1 * DAY) });
      await detect(env, NOW);
      expect(await openIssue(env, j.orderId, "MONITOR_DELIVERY_OVERDUE")).toBeNull();

      await setMonitoring(env, { deliveryDays: 10 });
      await detect(env, NOW);
      const overdue = (await openIssue(env, j.orderId, "MONITOR_DELIVERY_OVERDUE"))!;
      expect(overdue).toMatchObject({ level: 1, params: { days: 11, threshold: 10 } });
      expect(await openIssue(env, j.orderId, "MONITOR_TRACKING_STALE")).toBeNull();
      expect(await openIssue(env, k.orderId, "MONITOR_DELIVERY_OVERDUE")).toBeNull();
      // Country × carrier: для FR — 4 дні.
      await setMonitoring(env, { overrides: [{ countryCode: "FR", carrierCode: "test", ...nulls, deliveryDays: 4 }] });
      const fr = await addInTransit(env, { handedOverAt: at(NOW, -5 * DAY), carrierStatusAt: at(NOW, -1 * DAY), country: "FR" });
      await detect(env, NOW);
      expect(await openIssue(env, fr.orderId, "MONITOR_DELIVERY_OVERDUE")).toMatchObject({ params: { days: 5, threshold: 4 } });

      await resetMonitoring(env);
      const s = await detect(env, NOW);
      expect(s.resolved).toBe(2);
      expect(await issueById(env, overdue.id)).toMatchObject({ status: "resolved", resolvedBy: "system", resolution: "auto_resolved" });
    });

    it("refused / returning / lost only from the carrier status (lost — carrier-confirmed); long silence is never «lost»", async () => {
      const refused = await addInTransit(env, { handedOverAt: at(NOW, -6 * DAY), carrier: "nova_post", carrierStatusCode: "103", trackingStatus: "delivery_problem", status: "delivery_problem", carrierStatusAt: at(NOW, -1 * HOUR) });
      const returning = await addInTransit(env, { handedOverAt: at(NOW, -6 * DAY), carrier: "nova_post", carrierStatusCode: "102", carrierStatusAt: at(NOW, -1 * HOUR) });
      const lost = await addInTransit(env, { handedOverAt: at(NOW, -20 * DAY), carrier: "nova_post", carrierStatusCode: "117", trackingStatus: "lost", carrierStatusAt: at(NOW, -2 * DAY) });
      const testCode = await addInTransit(env, { handedOverAt: at(NOW, -2 * DAY), carrier: "test", carrierStatusCode: "103", carrierStatusAt: at(NOW, -1 * HOUR) });
      const silent = await addInTransit(env, { handedOverAt: at(NOW, -30 * DAY), carrierStatusAt: at(NOW, -30 * DAY) });

      await detect(env, NOW);
      expect(await openIssue(env, refused.orderId, "DELIVERY_REFUSED")).toMatchObject({ level: 1, priority: 2, severity: "error", params: { carrier: "nova_post", code: "103" } });
      expect(await openIssue(env, returning.orderId, "PARCEL_RETURNING")).toMatchObject({ priority: 2, params: { code: "102" } });
      expect(await openIssue(env, lost.orderId, "PARCEL_LOST")).toMatchObject({ priority: 3, severity: "error", params: { carrier: "nova_post", code: "117" } });
      // Втрата — лише один код (без «без оновлень»).
      expect((await issuesOf(env, lost.orderId)).map((i) => i.code)).toEqual(["PARCEL_LOST"]);
      expect(await issuesOf(env, testCode.orderId)).toEqual([]);
      expect((await issuesOf(env, silent.orderId)).map((i) => i.code)).toEqual(["MONITOR_TRACKING_STALE"]);
      const [opened] = await eventsOf(env, (await openIssue(env, lost.orderId, "PARCEL_LOST"))!.id);
      expect(opened!.params).toEqual({ level: 1, value: null, threshold: null, unit: null });
    });
  });

  describe("lifecycle and history", () => {
    it("one open issue per condition: opened → unchanged (no event) → worsened → improved (threshold raised) → auto_resolved; a later episode after a system close is a new issue", async () => {
      const placed = at(NOW, -25 * HOUR);
      const o = await addOrder(env, { placedAt: placed });
      expect((await detect(env, NOW)).opened).toBe(1);
      const issue = (await openIssue(env, o.id, "MONITOR_NO_WAYBILL"))!;
      const createdUpdatedAt = issue.updatedAt.toISOString();

      const s2 = await detect(env, at(NOW, HOUR));
      expect(s2).toMatchObject({ opened: 0, unchanged: 1, worsened: 0 });
      const same = await issueById(env, issue.id);
      expect(same).toMatchObject({ level: 1, params: { hours: 26, threshold: 24 } });
      expect(same.updatedAt.toISOString()).toBe(createdUpdatedAt);
      expect(same.lastSeenAt?.toISOString()).toBe(at(NOW, HOUR).toISOString());
      expect((await issuesOf(env, o.id)).length).toBe(1);

      const t3 = at(placed, 49 * HOUR);
      expect((await detect(env, t3)).worsened).toBe(1);
      const worse = await issueById(env, issue.id);
      expect(worse).toMatchObject({ level: 2, priority: 2, status: "open" });
      expect(worse.updatedAt.toISOString()).toBe(t3.toISOString());

      await setMonitoring(env, { noWaybillHours: 30 });
      const t4 = at(placed, 50 * HOUR);
      expect((await detect(env, t4)).improved).toBe(1);
      expect(await issueById(env, issue.id)).toMatchObject({ level: 1, priority: 1, params: { hours: 50, threshold: 30 } });

      await addShipment(env, o.id, { createdAt: at(placed, 51 * HOUR) });
      const t5 = at(placed, 52 * HOUR);
      expect((await detect(env, t5)).resolved).toBe(1);
      expect(await issueById(env, issue.id)).toMatchObject({ status: "resolved", resolvedBy: "system", resolution: "auto_resolved" });

      const types = (await eventsOf(env, issue.id)).map((e) => e.type);
      expect(types).toEqual(["opened", "worsened", "improved", "auto_resolved"]);
      const worsened = (await eventsOf(env, issue.id))[1]!;
      expect(worsened.params).toEqual({ level: 2, value: 49, threshold: 24, unit: "h", previousLevel: 1 });

      // Накладну скасовано → умова знову виконується: закрито системою → нова проблема (не «пригнічено»).
      await env.handle.db.update(shipments).set({ status: "cancelled" }).where(eq(shipments.orderId, o.id));
      const t6 = at(placed, 53 * HOUR);
      expect((await detect(env, t6)).opened).toBe(1);
      const rows = await issuesOf(env, o.id, "MONITOR_NO_WAYBILL");
      expect(rows.map((r) => r.status)).toEqual(["resolved", "open"]);
      expect(rows[1]!.id).not.toBe(issue.id);
    });

    it("dismissed by a person: the same condition is not reopened without worsening; worsening reopens the same row (reopened, notification reset)", async () => {
      const placed = at(NOW, -25 * HOUR);
      const o = await addOrder(env, { placedAt: placed });
      await detect(env, NOW);
      const issue = (await openIssue(env, o.id, "MONITOR_NO_WAYBILL"))!;
      await env.handle.db.update(issues).set({ notifiedAt: NOW, notifiedLevel: 1 }).where(eq(issues.id, issue.id));

      await dismissProblem(owner(at(NOW, HOUR)), issue.id, "чекаємо на оплату доставки");
      expect(await issueById(env, issue.id)).toMatchObject({ status: "dismissed", resolvedBy: OWNER.id, resolution: "dismissed" });

      const s = await detect(env, at(NOW, 2 * HOUR));
      expect(s).toMatchObject({ opened: 0, reopened: 0, suppressed: 1 });
      expect(await openIssue(env, o.id, "MONITOR_NO_WAYBILL")).toBeNull();

      const t = at(placed, 49 * HOUR);
      expect((await detect(env, t)).reopened).toBe(1);
      expect(await issueById(env, issue.id)).toMatchObject({ status: "open", level: 2, priority: 2, resolvedBy: null, resolution: null, notifiedAt: null });
      expect((await issuesOf(env, o.id)).length).toBe(1);
      const events = await eventsOf(env, issue.id);
      expect(events.map((e) => e.type)).toEqual(["opened", "dismissed", "reopened"]);
      expect(events[1]).toMatchObject({ actorId: OWNER.id, actorName: OWNER.displayName, note: "чекаємо на оплату доставки" });
      expect(events[2]!.params).toMatchObject({ level: 2, previousLevel: 1 });
    });

    it("resolved by a person: the same rule; a condition that started after the close (a new waybill) is a new problem", async () => {
      const o = await addOrder(env, { placedAt: at(NOW, -5 * DAY), status: "waybill_created" });
      const first = await addShipment(env, o.id, { createdAt: at(NOW, -49 * HOUR) });
      await detect(env, NOW);
      const issue = (await openIssue(env, o.id, "MONITOR_NOT_HANDED_OVER"))!;
      expect((await resolveProblem(owner(at(NOW, HOUR)), issue.id, null)).status).toBe("done");
      expect((await detect(env, at(NOW, 2 * HOUR))).suppressed).toBe(1);

      // Накладну переоформлено: стара скасована, нова створена після закриття → нова умова.
      await env.handle.db.update(shipments).set({ status: "cancelled" }).where(eq(shipments.id, first));
      const second = await addShipment(env, o.id, { createdAt: at(NOW, 3 * HOUR) });
      const later = at(NOW, 3 * HOUR + 49 * HOUR);
      expect((await detect(env, later)).opened).toBe(1);
      const fresh = (await openIssue(env, o.id, "MONITOR_NOT_HANDED_OVER"))!;
      expect(fresh.id).not.toBe(issue.id);
      expect(fresh.shipmentId).toBe(second);
      expect((await issueById(env, issue.id)).status).toBe("resolved");
    });

    it("a capped pass does not auto-resolve its code; the next full pass does", async () => {
      const cleared = await addOrder(env, { placedAt: at(NOW, -30 * HOUR) });
      await detect(env, NOW);
      const issue = (await openIssue(env, cleared.id, "MONITOR_NO_WAYBILL"))!;
      await addShipment(env, cleared.id, { createdAt: at(NOW, HOUR) });
      for (let i = 0; i < 3; i++) await addOrder(env, { placedAt: at(NOW, -(30 + i) * HOUR) });

      const capped = await detect(env, at(NOW, 2 * HOUR), { candidateLimit: 2 });
      expect(capped.capped).toContain("MONITOR_NO_WAYBILL");
      expect(capped.opened).toBe(2);
      expect((await issueById(env, issue.id)).status).toBe("open");

      const full = await detect(env, at(NOW, 3 * HOUR));
      expect(full.capped).toEqual([]);
      expect(full.opened).toBe(1);
      expect((await issueById(env, issue.id)).status).toBe("resolved");
    });

    it("monitoring disabled: the pass is skipped and open issues stay open", async () => {
      const o = await addOrder(env, { placedAt: at(NOW, -30 * HOUR) });
      await detect(env, NOW);
      await addShipment(env, o.id, { createdAt: at(NOW, HOUR) });
      await setMonitoring(env, { enabled: false });
      expect(await detect(env, at(NOW, 2 * HOUR))).toMatchObject({ skipped: "disabled", opened: 0, resolved: 0 });
      expect(await openIssue(env, o.id, "MONITOR_NO_WAYBILL")).not.toBeNull();
    });

    it("tracking issues of a carrier that cannot track right now are not auto-resolved (their condition was not checked)", async () => {
      const x = await addInTransit(env, { handedOverAt: at(NOW, -6 * DAY), carrier: "nova_post", carrierStatusAt: at(NOW, -4 * DAY) });
      await detect(env, NOW);
      const issue = (await openIssue(env, x.orderId, "MONITOR_TRACKING_STALE"))!;
      expect((await detect(env, at(NOW, HOUR), { trackingCarrierCodes: [] })).resolved).toBe(0);
      expect((await detect(env, at(NOW, 2 * HOUR), { trackingCarrierCodes: ["test"] })).resolved).toBe(0);
      expect((await issueById(env, issue.id)).status).toBe("open");
      await env.handle.db.update(shipments).set({ deliveredAt: at(NOW, 3 * HOUR), trackingStatus: "delivered" }).where(eq(shipments.id, x.shipmentId));
      expect((await detect(env, at(NOW, 4 * HOUR))).resolved).toBe(1);
      expect((await issueById(env, issue.id)).status).toBe("resolved");
    });

    it("an open issue follows the condition's current waybill (reissued waybill still over the threshold): shipment updated, no new issue", async () => {
      const o = await addOrder(env, { placedAt: at(NOW, -9 * DAY), status: "waybill_created" });
      const first = await addShipment(env, o.id, { createdAt: at(NOW, -60 * HOUR) });
      await detect(env, NOW);
      const issue = (await openIssue(env, o.id, "MONITOR_NOT_HANDED_OVER"))!;
      expect(issue.shipmentId).toBe(first);
      // Накладну переоформлено: стара скасована, нова теж давно без передачі (умова триває, рівень той самий).
      await env.handle.db.update(shipments).set({ status: "cancelled" }).where(eq(shipments.id, first));
      const second = await addShipment(env, o.id, { createdAt: at(NOW, -50 * HOUR) });
      expect(await detect(env, at(NOW, HOUR))).toMatchObject({ opened: 0, resolved: 0, unchanged: 1 });
      expect(await issueById(env, issue.id)).toMatchObject({ status: "open", shipmentId: second, params: { hours: 51, threshold: 48 } });
    });
  });
});
