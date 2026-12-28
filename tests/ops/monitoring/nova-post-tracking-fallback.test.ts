/**
 * Запасні методи відстеження Nova Post у справжньому ланцюжку: відповідь списку накладних (GET /shipments) → NovaPostAdapter →
 * pollTracking → статус накладної й замовлення → журнал опитувань → детектор. fetch підмінено, справжній Nova Post не
 * викликається; номери вигадані, персональних даних немає.
 */
import { and, eq, like } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditLog, inventoryMovements, jobs, orders, settings, shipments, shipmentTrackingEvents } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { createCarrierRegistry } from "~/integrations/carriers";
import { NovaPostAdapter, type NovaPostAdapterSettings } from "~/integrations/carriers/nova-post/adapter.server";
import { NOVA_POST_ENDPOINTS, NovaPostClient } from "~/integrations/carriers/nova-post/client.server";
import { runMonitoringDetector } from "~/modules/monitoring/detector.server";
import { checkTracking, loadTrackingSource } from "~/modules/tracking/source-state.server";
import { pollTracking } from "~/modules/tracking/tracking.server";
import type { ServiceContext } from "~/server/types";
import { createTestEnv, type TestEnv } from "../../helpers";
import { HOUR, addOrder, addShipment, at, clean, integrationIssue, issuesOf, resetMonitoring } from "./helpers";

const SETTINGS: NovaPostAdapterSettings = {
  novaPost: { payerType: "Sender", payerContractNumber: "", deliveryType: "", tariffCurrency: "UAH" },
  customs: { incoterm: "DAP", exportReason: "sale", invoiceType: "commercial" },
  shipper: { companyName: "Test Shop LLC", taxId: "12345678", carrierBranch: "32521/1" },
  checkoutRates: { fxRates: [{ currency: "EUR", rate: "45" }] },
};
interface Row {
  status: string;
  code?: number;
  date?: string | null;
  deletedAt?: string;
}

let env: TestEnv;
let now = new Date("2026-12-28T12:00:00Z");
/** Накладні в списку кабінету й накладні, які знає FullTracking. */
const list = new Map<string, Row>();
const full = new Map<string, { code: string; date: string }>();
const calls: string[] = [];
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const fetchFn = async (url: string) => {
  const u = new URL(url);
  const host = u.host === "api.novapost.com" ? "world" : "ua";
  const path = u.pathname.replace(/^\/v\.1\.0/, "");
  if (path === "/clients/authorization") return json(200, { jwt: "a.b.c" });
  const numbers = u.searchParams.getAll("numbers[]");
  calls.push(`${host} ${path} x${numbers.length}`);
  if (path === "/shipments" && host === "ua") {
    const items = numbers.flatMap((number) => {
      const r = list.get(number);
      if (!r) return [];
      const onlineTracking = r.code === undefined ? [] : { tracking_status_code: r.code, tracking_update_date: r.date ?? null, short_description: "text" };
      return [{ id: "guid", number, status: r.status, deletedAt: r.deletedAt ?? null, onlineTracking }];
    });
    return json(200, { current_page: 1, last_page: 1, per_page: 100, total: items.length, items });
  }
  const known = numbers.filter((n) => full.has(n));
  if (path === "/shipments/tracking" && host === "ua" && known.length > 0 && known.length === numbers.length) {
    return json(200, {
      currentStatus: known.map((number) => ({ number, statusCode: full.get(number)!.code, status: "text", statusDate: full.get(number)!.date })),
      historyOnlineTracking: known.map((number) => ({ number, code: full.get(number)!.code, date: full.get(number)!.date, eventStatus: "Now", eventName: "text" })),
    });
  }
  return json(404, { errors: { errorMessage: "Shipments not found" } });
};

const startAdapter = () =>
  new NovaPostAdapter({
    client: new NovaPostClient({ apiKey: "test-key-1234567890abcdef", baseUrl: NOVA_POST_ENDPOINTS.ua, fetch: fetchFn, now: () => now.getTime() }),
    settings: async () => SETTINGS,
    allowShipmentCreation: false,
    now: () => now,
  });
let adapter = startAdapter();
const ctx = (): ServiceContext => ({ ...env.ctx(SYSTEM_ACTOR), carriers: createCarrierRegistry([adapter], "nova_post"), now: () => now });

async function parcel(createdAt: Date) {
  const order = await addOrder(env, { placedAt: at(createdAt, -HOUR), status: "packed" });
  const shipmentId = await addShipment(env, order.id, { createdAt, carrier: "nova_post" });
  const [row] = await env.handle.db.select({ number: shipments.waybillNumber }).from(shipments).where(eq(shipments.id, shipmentId));
  return { orderId: order.id, shipmentId, number: row!.number! };
}

async function state(p: { orderId: string; shipmentId: string }) {
  const [s] = await env.handle.db.select().from(shipments).where(eq(shipments.id, p.shipmentId));
  const [o] = await env.handle.db.select({ status: orders.status }).from(orders).where(eq(orders.id, p.orderId));
  return {
    tracking: s!.trackingStatus,
    code: s!.carrierStatusCode,
    statusAt: s!.carrierStatusAt?.toISOString() ?? null,
    handedOver: s!.handedOverAt !== null,
    delivered: s!.deliveredAt !== null,
    order: o!.status,
    issues: (await issuesOf(env, p.orderId)).filter((i) => i.status === "open").map((i) => i.code).sort(),
  };
}

const pollAudit = () =>
  env.handle.db
    .select({ action: auditLog.action, details: auditLog.details })
    .from(auditLog)
    .where(and(eq(auditLog.entityType, "carrier"), like(auditLog.action, "tracking.poll_%")))
    .orderBy(auditLog.createdAt);

beforeAll(async () => {
  env = await createTestEnv({ seed: false });
}, 120_000);
afterAll(async () => {
  await env?.close();
});
beforeEach(async () => {
  await clean(env);
  await env.handle.db.delete(auditLog).where(and(eq(auditLog.entityType, "carrier"), like(auditLog.action, "tracking.poll_%")));
  await env.handle.db.delete(jobs);
  await env.handle.db.delete(settings).where(eq(settings.key, "state.nova_post_tracking"));
  await resetMonitoring(env);
  list.clear();
  full.clear();
  calls.length = 0;
  now = new Date("2026-12-28T12:00:00Z");
  adapter = startAdapter();
});

describe("the cabinet list as a tracking source", () => {
  it("a document status never hands the order over; a movement code with a date does", async () => {
    const created = new Date("2026-12-23T08:00:00Z");
    const ready = await parcel(created);
    const accepted = await parcel(created);
    const noDate = await parcel(created);
    const moving = await parcel(created);
    const closed = await parcel(created);
    const closedNotIssued = await parcel(created);
    const returned = await parcel(created);
    const deleted = await parcel(created);
    list.set(ready.number, { status: "ReadyToShip" });
    list.set(accepted.number, { status: "Accepted" });
    list.set(noDate.number, { status: "Accepted", code: 5, date: null });
    list.set(moving.number, { status: "Accepted", code: 5, date: "2026-12-24 10:00:00" });
    list.set(closed.number, { status: "Issued", code: 9, date: "2026-12-27 10:00:00" });
    list.set(closedNotIssued.number, { status: "Accepted", code: 9, date: "2026-12-27 10:00:00" });
    list.set(returned.number, { status: "Returned" });
    list.set(deleted.number, { status: "Deleted", deletedAt: "2026-12-24 10:00:00" });

    expect(await pollTracking(ctx())).toMatchObject({ checked: 8, handedOver: 3, failedCarriers: [], failed: 0, notFound: 0 });
    const first = now.toISOString();
    expect(await state(ready)).toMatchObject({ tracking: "created", code: "doc:ReadyToShip", handedOver: false, order: "packed", issues: [] });
    expect(await state(accepted)).toMatchObject({ tracking: "created", code: "doc:Accepted", statusAt: null, handedOver: false, order: "packed", issues: [] });
    expect(await state(noDate)).toMatchObject({ tracking: "in_transit", code: "5", statusAt: first, handedOver: false, order: "packed" });
    expect(await state(moving)).toMatchObject({ tracking: "in_transit", handedOver: true, order: "in_transit" });
    expect(await state(closed)).toMatchObject({ tracking: "delivered", delivered: true, order: "delivered" });
    // Код видачі без стану Issued: передачу доведено, доставку — ні, опитування триває.
    expect(await state(closedNotIssued)).toMatchObject({ tracking: "unknown", handedOver: true, delivered: false, order: "handed_to_carrier" });
    expect(await state(returned)).toMatchObject({ tracking: "returning", handedOver: false, order: "packed", issues: ["DELIVERY_PROBLEM"] });
    expect(await state(deleted)).toMatchObject({ tracking: "cancelled", handedOver: false, order: "packed", issues: ["CARRIER_SHIPMENT_DELETED"] });
    // Жодного списання товару: облік цих замовлень не відкрито, а стан документа нічого не запускає.
    expect(await env.handle.db.select().from(inventoryMovements)).toHaveLength(0);
    expect(await env.handle.db.select().from(shipmentTrackingEvents)).toHaveLength(3);

    // Наступне опитування: один запит; час першого спостереження статусу без дати не зсувається.
    calls.length = 0;
    now = at(now, HOUR);
    expect(await pollTracking(ctx())).toMatchObject({ checked: 6, updated: 0 });
    expect(calls).toEqual(["ua /shipments x6"]);
    expect((await state(noDate)).statusAt).toBe(first);
    // Дата з'явилася пізніше й старіша за перше спостереження: це новіші дані, а не «застарілий знімок».
    list.set(noDate.number, { status: "Accepted", code: 7, date: "2026-12-26 10:00:00" });
    await pollTracking({ ...ctx(), now: () => at(now, HOUR) });
    expect(await state(noDate)).toMatchObject({ code: "7", handedOver: true, order: "in_transit" });
  });

  it("a poorer method never rolls a moving parcel back; newer data is applied", async () => {
    const p = await parcel(new Date("2026-12-20T08:00:00Z"));
    full.set(p.number, { code: "120", date: "2026-12-26T10:00:00Z" });
    await pollTracking(ctx());
    const before = await state(p);
    expect(before).toMatchObject({ tracking: "in_transit", code: "120" });

    full.clear();
    list.set(p.number, { status: "Accepted" });
    now = at(now, HOUR);
    await pollTracking(ctx());
    expect(await state(p)).toEqual(before);

    list.set(p.number, { status: "Accepted", code: 5, date: "2026-12-21 10:00:00" });
    now = at(now, HOUR);
    await pollTracking(ctx());
    expect(await state(p)).toEqual(before);

    list.set(p.number, { status: "Accepted", code: 7, date: "2026-12-27 10:00:00" });
    now = at(now, HOUR);
    await pollTracking(ctx());
    expect(await state(p)).toMatchObject({ code: "7", handedOver: true, order: "in_transit" });
  });
});

describe("unknown numbers and outage alerts", () => {
  it("no method knows the old waybills → an integration problem, then «works again»", async () => {
    const p = [await parcel(new Date("2026-12-20T08:00:00Z")), await parcel(new Date("2026-12-21T08:00:00Z"))];
    for (let i = 0; i < 3; i++) {
      expect(await pollTracking(ctx())).toMatchObject({ checked: 2, notFound: 2, failedCarriers: [] });
      now = at(now, HOUR);
    }
    expect((await pollAudit()).map((a) => [a.action, a.details])).toEqual(
      Array(3).fill(["tracking.poll_failed", { chunks: 1, failedChunks: 1, shipments: 2, kinds: ["not_found"] }]),
    );
    await runMonitoringDetector(ctx());
    expect((await integrationIssue(env, "carrier"))?.status).toBe("open");

    for (const x of p) list.set(x.number, { status: "Accepted", code: 5, date: "2026-12-28 10:00:00" });
    expect(await pollTracking(ctx())).toMatchObject({ updated: 2, handedOver: 2, notFound: 0 });
    expect((await pollAudit()).at(-1)?.action).toBe("tracking.poll_recovered");
  });

  it("one unknown waybill next to a known one, or only fresh waybills, are not an outage", async () => {
    const known = await parcel(new Date("2026-12-20T08:00:00Z"));
    await parcel(new Date("2026-12-20T09:00:00Z"));
    list.set(known.number, { status: "Accepted" });
    expect(await pollTracking(ctx())).toMatchObject({ checked: 2, notFound: 1, failedCarriers: [] });
    await clean(env);
    await parcel(at(now, -2 * HOUR));
    await parcel(at(now, -HOUR));
    expect(await pollTracking(ctx())).toMatchObject({ checked: 2, notFound: 2, failedCarriers: [] });
    expect(await pollAudit()).toEqual([]);
  });
});

describe("the working method survives a restart", () => {
  it("a check on cabinet numbers primes the poll and is saved without numbers", async () => {
    const cabinet = Array.from({ length: 20 }, (_, i) => `2045000000${String(i + 1).padStart(4, "0")}`);
    for (const n of cabinet) list.set(n, { status: "Accepted", code: 5, date: "2026-12-27 10:00:00" });
    const r = await checkTracking(ctx(), adapter, cabinet);
    expect(r.snapshots).toHaveLength(20);
    expect(r.methods?.working).toMatchObject([{ format: "ua", source: "list", movement: true }]);
    const saved = await loadTrackingSource(ctx());
    expect(saved).toMatchObject({ working: [{ source: "list" }], last: { requested: 20, found: 20, origin: "check" } });
    expect(JSON.stringify(saved)).not.toMatch(/2045/);

    // Перезапуск сервера: новий адаптер одразу питає робочий метод.
    adapter = startAdapter();
    calls.length = 0;
    expect((await checkTracking(ctx(), adapter, cabinet)).snapshots).toHaveLength(20);
    expect(calls).toEqual(["ua /shipments x20"]);
  });
});
