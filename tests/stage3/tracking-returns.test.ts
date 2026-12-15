/**
 * Стабілізація перед запуском (пакет T): фактична передача перевізнику, повернення й непідтверджена доставка.
 *
 * Повний ланцюжок без мережі (fetch підмінено — справжній Nova Post не викликається): відповідь FullTracking у формі
 * документації → NovaPostAdapter (getTracking / getTrackingDetails) → pollTracking → накладна, замовлення, склад
 * (consume_sale), трек-номер у Shopify (шлюз лише записує запити), «Проблеми», детектор контролю доставки.
 * Накладна створюється тестовою обгорткою з кодом nova_post (createWaybill без мережі), відстеження — справжнім адаптером
 * Nova Post.
 *
 * Номери накладних, місця й причини вигадані; персональних даних немає.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq, inArray } from "drizzle-orm";
import { auditLog, inventoryMovements, issues, orderLineItems, orders, shipmentEvents, shipments, shipmentTrackingEvents } from "~/db/schema";
import { ForbiddenError, makeActor } from "~/domain/permissions";
import { createCarrierRegistry } from "~/integrations/carriers";
import { NOVA_POST_CODE, NovaPostAdapter, type NovaPostAdapterSettings } from "~/integrations/carriers/nova-post/adapter.server";
import { NovaPostClient } from "~/integrations/carriers/nova-post/client.server";
import { NOVA_POST_MARKER_CODES } from "~/integrations/carriers/nova-post/tracking-codes";
import {
  isTrackingReturnReason,
  type CarrierAdapter,
  type CarrierCallOptions,
  type CarrierCapabilities,
  type CreatedShipment,
  type LookupResult,
  type TrackingSnapshot,
} from "~/integrations/carriers/types";
import type { ShopifyGateway, ShopifySyncResult } from "~/integrations/shopify/types";
import { CARRIER_REFUSAL_CODES, CARRIER_RETURN_CODES as MONITOR_RETURN_CODES } from "~/modules/monitoring/codes";
import { runMonitoringDetector } from "~/modules/monitoring/detector.server";
import { loadOrderRow } from "~/modules/orders/repository.server";
import { validateOrderById } from "~/modules/orders/workflow.server";
import { CARRIER_RETURN_CODES, carrierReturnSignal } from "~/modules/returns/carrier-codes";
import { updateSetting } from "~/modules/settings/settings.server";
import { createWaybill } from "~/modules/shipments/waybill.server";
import {
  applyTrackingSnapshot,
  confirmDeliveryOutcome,
  confirmedHandoverTime,
  needsTrackingDetails,
  pollTracking,
  refreshShipmentTracking,
} from "~/modules/tracking/tracking.server";
import type { ServiceContext } from "~/server/types";
import { createTestEnv, OWNER, STAFF, type TestEnv } from "../helpers";

const HOUR = 60 * 60 * 1000;

/** Документовані назви кодів (вебхуки, «Tracking status codes»). */
const NAME: Record<string, string> = {
  "1": "Ready to send",
  "4": "Accepted for sending",
  "5": "Sent from the Sender's Division",
  "6": "Arrived in the city of the Recipient",
  "7": "Arrived (at the Division)",
  "9": "Closed",
  "103": "Refusal of shipment",
  "104": "Redirecting",
  "114": "Awaiting customs clearance",
  "119": "Customs clearance in progress",
  "123": "Awaiting information from the recipient",
  "199": "Shipment requires customs clearance",
};

type Rec = [code: string, event: string, eventName: string, date: Date, settlementName: string];
interface Track {
  statusCode: string;
  status: string;
  statusDate: Date;
  history: Rec[];
  related?: Array<{ number: string; type: string; createdDate: Date }>;
  reasons?: Array<{ reasonName: string; subtypeOfReasonName: string; reasonDate: Date }>;
}

const rec = (code: string, event: string, date: Date, settlementName = "Kyiv"): Rec => [code, event, NAME[code] ?? code, date, settlementName];
/** Поточний статус — останній запис історії (eventStatus Now). */
const track = (history: Rec[], extra: Pick<Track, "related" | "reasons"> = {}): Track => {
  const last = history.at(-1)!;
  return { statusCode: last[0], status: NAME[last[0]] ?? last[0], statusDate: last[3], history, ...extra };
};
/** Лише поточний статус, без історії (напр. перша митна обробка декларації). */
const statusOnly = (code: string, date: Date): Track => ({ statusCode: code, status: NAME[code] ?? code, statusDate: date, history: [] });

const tracks = new Map<string, Track>();
interface TrackingCall {
  numbers: string[];
  basis: boolean;
  reasons: boolean;
}
const trackingCalls: TrackingCall[] = [];

/** Відповідь FullTracking (поля й типи — як у документації; невідомі номери пропущено). */
function fullTracking(numbers: string[], opts: { basis: boolean; reasons: boolean }) {
  const known = numbers.filter((n) => tracks.has(n));
  const records = (number: string) =>
    tracks.get(number)!.history.map(([code, event, eventName, date, settlementName], i, all) => ({
      number,
      date: date.toISOString(),
      event,
      eventStatus: i === all.length - 1 ? "Now" : "Passed",
      countryCode: "UA",
      code,
      divisionName: "Test division 1",
      postCode: "",
      settlementName,
      eventName,
      postCode1: "",
      postCode2: "",
    }));
  return {
    currentStatus: known.map((number) => {
      const t = tracks.get(number)!;
      return {
        number,
        createdDate: (t.history[0]?.[3] ?? t.statusDate).toISOString(),
        scheduledDate: "",
        scheduledDateOriginal: "",
        adjustedDate: "",
        closingDate: "",
        statusCode: t.statusCode,
        status: t.status,
        statusDate: t.statusDate.toISOString(),
        deliveryType: "",
        deliveryCountry: "PL",
      };
    }),
    detailsTracking: known.flatMap(records),
    historyOnlineTracking: known.flatMap(records),
    ...(opts.reasons
      ? {
          undeliveryReasons: known.flatMap((n) =>
            (tracks.get(n)!.reasons ?? []).map((r) => ({
              reasonName: r.reasonName,
              reasonDate: r.reasonDate.toISOString(),
              reasonId: "reason-1",
              subtypeOfReasonId: "subtype-1",
              subtypeOfReasonName: r.subtypeOfReasonName,
            })),
          ),
        }
      : {}),
    ...(opts.basis
      ? {
          createdOnTheBasis: known.flatMap((n) =>
            (tracks.get(n)!.related ?? []).map((r) => ({ number: r.number, type: r.type, createdDate: r.createdDate.toISOString() })),
          ),
        }
      : {}),
    parcels: [],
  };
}

const fetchFn = vi.fn(async (url: string) => {
  const u = new URL(url);
  const path = u.pathname.replace(/^\/v\.1\.0/, "");
  if (path === "/clients/authorization") return new Response(JSON.stringify({ jwt: "eyJa.eyJb.sig" }), { status: 200 });
  if (path !== "/shipments/tracking") return new Response(JSON.stringify({ errors: {} }), { status: 404 });
  const call: TrackingCall = {
    numbers: u.searchParams.getAll("numbers[]"),
    basis: u.searchParams.get("withCreatedOnTheBasis") === "true",
    reasons: u.searchParams.get("withUndeliveryReason") === "true",
  };
  trackingCalls.push(call);
  if (!call.numbers.some((n) => tracks.has(n))) return new Response(JSON.stringify({ errors: { errorMessage: "not_found" } }), { status: 404 });
  return new Response(JSON.stringify(fullTracking(call.numbers, call)), { status: 200, headers: { "content-type": "application/json" } });
});

const SETTINGS: NovaPostAdapterSettings = {
  novaPost: { payerType: "Sender", payerContractNumber: "", deliveryType: "", tariffCurrency: "UAH" },
  customs: { incoterm: "DAP", exportReason: "sale", invoiceType: "commercial" },
  shipper: { companyName: "Test Shop LLC", taxId: "12345678", carrierBranch: "32521/1" },
  checkoutRates: { fxRates: [{ currency: "EUR", rate: "45" }] },
};
const novaPost = new NovaPostAdapter({
  client: new NovaPostClient({ apiKey: "test-key-1234567890abcdef", baseUrl: "https://api.example.invalid/v.1.0", fetch: fetchFn }),
  settings: async () => SETTINGS,
  allowShipmentCreation: false,
});

/**
 * Обгортка Nova Post для тесту: накладна створюється локально (без мережі й без справжніх накладних), відстеження —
 * справжній NovaPostAdapter з підміненим fetch. Код — nova_post (як у робочому середовищі: коди детектора й «Повернень»).
 */
class NovaPostHarness implements CarrierAdapter {
  readonly code = NOVA_POST_CODE;
  readonly displayName = "Nova Post (test)";
  readonly mode = "test" as const;
  readonly capabilities: CarrierCapabilities = {
    rates: false,
    availability: false,
    createShipment: true,
    updateShipment: false,
    cancelShipment: true,
    documents: false,
    tracking: true,
    returns: false,
    findByReference: false,
    referenceLookupAuthoritative: false,
  };
  private n = 0;
  async createShipment(): Promise<CreatedShipment> {
    this.n++;
    const number = `2045${String(this.n).padStart(10, "0")}`;
    return { carrierShipmentId: `np-${this.n}`, waybillNumber: number, trackingNumber: number, createdAt: new Date() };
  }
  async findShipmentByReference(): Promise<LookupResult> {
    return { found: false, authoritative: false };
  }
  async cancelShipment() {
    return { cancelled: true };
  }
  getTracking(numbers: string[], opts?: CarrierCallOptions) {
    return novaPost.getTracking(numbers, opts);
  }
  getTrackingDetails(number: string, opts?: CarrierCallOptions) {
    return novaPost.getTrackingDetails(number, opts);
  }
}

class RecordingGateway implements ShopifyGateway {
  readonly kind = "admin_api" as const;
  requests: { shopifyOrderId: string | null; shipmentId: string }[] = [];
  async updateOrderShippingAddress(): Promise<ShopifySyncResult> {
    return { status: "queued" };
  }
  async updateOrderContact(): Promise<ShopifySyncResult> {
    return { status: "queued" };
  }
  async requestFulfillment(input: { shopifyOrderId: string | null; shipmentId: string }): Promise<ShopifySyncResult> {
    this.requests.push(input);
    return input.shopifyOrderId ? { status: "queued" } : { status: "skipped", reason: "not_linked" };
  }
}

const carrier = new NovaPostHarness();
const gateway = new RecordingGateway();
/** Менеджер: працівник, якому власник надав право керувати накладними. */
const MANAGER = makeActor({ id: "test-manager", displayName: "Manager", role: "staff", overrides: { grant: ["waybills.manage"] } });

let env: TestEnv;
let now = new Date("2026-12-01T12:00:00Z");
const ctxFor = (actor = OWNER): ServiceContext => ({
  ...env.ctx(actor),
  carriers: createCarrierRegistry([carrier], carrier.code),
  shopify: gateway,
  now: () => now,
});

beforeAll(async () => {
  env = await createTestEnv();
  await updateSetting(env.handle.db, OWNER, "monitoring", {});
}, 120_000);
afterAll(async () => {
  await env?.close();
});
beforeEach(() => {
  gateway.requests = [];
  trackingCalls.length = 0;
});

/** Наступне опитування (через годину — після MIN_POLL_AGE). */
async function poll() {
  now = new Date(now.getTime() + HOUR);
  return pollTracking(ctxFor());
}

let seq = 0;
/** Копія демо-замовлення #1001 (оплачене, з товарами складу) з накладною тестового перевізника; ще не передане. */
async function parcel(): Promise<{ orderId: string; shipmentId: string; number: string; lineIds: string[]; shopifyOrderId: string }> {
  const db = env.handle.db;
  seq++;
  const shopifyOrderId = `gid://shopify/Order/8800${seq}`;
  const [src] = await db.select().from(orders).where(eq(orders.orderNumber, "#1001"));
  const { id: _id, createdAt: _c, updatedAt: _u, ...rest } = src!;
  // Нове замовлення (після відкриття обліку складу) — резервується й списується звичайним шляхом.
  const [row] = await db
    .insert(orders)
    .values({ ...rest, orderNumber: `RT-${seq}`, status: "paid", version: 1, source: "shopify", shopifyOrderId, placedAt: new Date() })
    .returning({ id: orders.id });
  const items = await db.select().from(orderLineItems).where(eq(orderLineItems.orderId, src!.id));
  for (const { id: _i, orderId: _o, ...item } of items) await db.insert(orderLineItems).values({ ...item, orderId: row!.id, shopifyLineItemId: null });
  const ctx = ctxFor();
  await validateOrderById(ctx, row!.id);
  const r = await createWaybill(ctx, row!.id);
  if (r.kind !== "created") throw new Error(`waybill not created: ${r.kind}`);
  const lines = await db.select({ id: orderLineItems.id }).from(orderLineItems).where(eq(orderLineItems.orderId, row!.id));
  return { orderId: row!.id, shipmentId: r.shipment.id, number: r.shipment.waybillNumber!, lineIds: lines.map((l) => l.id), shopifyOrderId };
}

async function shipmentOf(id: string) {
  const [row] = await env.handle.db.select().from(shipments).where(eq(shipments.id, id));
  return row!;
}
const orderStatus = async (orderId: string) => (await loadOrderRow(env.handle.db, orderId)).status;

/** Рухи складу замовлення: кількість списань продажу, усього рухів і їхні види. */
async function stockOf(orderId: string) {
  const rows = await env.handle.db.select({ type: inventoryMovements.type, key: inventoryMovements.idempotencyKey }).from(inventoryMovements).where(eq(inventoryMovements.orderId, orderId));
  return { consumed: rows.filter((r) => r.type === "consume_sale").length, movements: rows.length, types: [...new Set(rows.map((r) => r.type))].sort() };
}
/** Лише резерв і списання продажу — жодного автоматичного повернення товару на склад. */
const noRestock = (stock: { types: string[] }) => stock.types.every((t) => t === "reserve" || t === "consume_sale");

/** Відкриті проблеми замовлення (коди, за абеткою). */
async function openCodes(orderId: string): Promise<string[]> {
  const rows = await env.handle.db.select({ code: issues.code }).from(issues).where(and(eq(issues.orderId, orderId), eq(issues.status, "open")));
  return rows.map((r) => r.code).sort();
}
async function issueRow(orderId: string, code: string) {
  const [row] = await env.handle.db
    .select()
    .from(issues)
    .where(and(eq(issues.orderId, orderId), eq(issues.code, code)))
    .orderBy(asc(issues.createdAt));
  return row;
}
async function eventsOf(shipmentId: string): Promise<Array<{ type: string; message: string | null }>> {
  return env.handle.db
    .select({ type: shipmentEvents.type, message: shipmentEvents.message })
    .from(shipmentEvents)
    .where(eq(shipmentEvents.shipmentId, shipmentId))
    .orderBy(asc(shipmentEvents.createdAt), asc(shipmentEvents.id));
}
/** Виклики відстеження, що стосуються цих номерів. */
const callsFor = (...numbers: string[]) => trackingCalls.filter((c) => c.numbers.some((n) => numbers.includes(n)));

/** Посилку прийнято й відправлено (4 → 5 → 7): фактична передача, списання, трек-номер у Shopify. */
async function handedOver(p: { number: string }, start: Date): Promise<Rec[]> {
  const history = [
    rec("1", "CreateID", start),
    rec("4", "ArrivalSenderWarehouse", new Date(start.getTime() + 2 * HOUR)),
    rec("5", "DepartureSenderWarehouse", new Date(start.getTime() + 6 * HOUR)),
    rec("7", "ArrivalRecipientWarehouse", new Date(start.getTime() + 30 * HOUR), "Warszawa"),
  ];
  tracks.set(p.number, track(history));
  await poll();
  return history;
}

describe("confirmed handover (Nova Post FullTracking)", () => {
  it("customs pre-processing first: no handover, order unchanged, no write-off, no Shopify; acceptance later → one write-off, one request", async () => {
    const p = await parcel();
    const T0 = new Date("2026-12-01T08:00:00Z");
    expect(await orderStatus(p.orderId)).toBe("waybill_created");

    // 1) Лише поточний статус митної обробки декларації — без історії (раніше: «Передано перевізнику» й списання).
    tracks.set(p.number, statusOnly("119", T0));
    await poll();
    let s = await shipmentOf(p.shipmentId);
    expect(s).toMatchObject({ trackingStatus: "customs", carrierStatusCode: "119", handedOverAt: null });
    expect(await orderStatus(p.orderId)).toBe("waybill_created");
    expect((await stockOf(p.orderId)).consumed).toBe(0);
    expect(gateway.requests).toEqual([]);

    // 2) Історія митної попередньої обробки (199 → 114) і запит інформації в одержувача (123, проблема): дані накладної
    //    й DELIVERY_PROBLEM фіксуються, статус замовлення — ні.
    tracks.set(
      p.number,
      track([
        rec("1", "CreateID", T0),
        rec("199", "DeclarationRequireCustomsClearance", new Date(T0.getTime() + HOUR)),
        rec("114", "DeclarationCustomsHold", new Date(T0.getTime() + 2 * HOUR)),
        rec("123", "DeclarationCustomerNoResponse", new Date(T0.getTime() + 3 * HOUR)),
      ]),
    );
    await poll();
    s = await shipmentOf(p.shipmentId);
    expect(s).toMatchObject({ trackingStatus: "exception", carrierStatusCode: "123", handedOverAt: null });
    expect(await orderStatus(p.orderId)).toBe("waybill_created");
    expect(await openCodes(p.orderId)).toEqual(["DELIVERY_PROBLEM"]);
    expect((await stockOf(p.orderId)).consumed).toBe(0);
    expect(gateway.requests).toEqual([]);
    // Проблемний статус → деталі одного номера (пов'язані відправлення, причини недоставки).
    expect(callsFor(p.number).filter((c) => c.basis)).toEqual([{ numbers: [p.number], basis: true, reasons: true }]);

    // 3) Приймання (4) і відправлення (5): передача — час події 4, а не час опитування; одне списання на позицію.
    const accepted = new Date(T0.getTime() + 20 * HOUR);
    tracks.set(
      p.number,
      track([
        ...tracks.get(p.number)!.history,
        rec("4", "ArrivalSenderWarehouse", accepted),
        rec("5", "DepartureSenderWarehouse", new Date(accepted.getTime() + 4 * HOUR)),
      ]),
    );
    trackingCalls.length = 0;
    const summary = await poll();
    expect(summary.handedOver).toBeGreaterThanOrEqual(1);
    s = await shipmentOf(p.shipmentId);
    expect(s).toMatchObject({ trackingStatus: "in_transit", carrierStatusCode: "5", handedOverAt: accepted });
    expect(await orderStatus(p.orderId)).toBe("in_transit");
    expect(await stockOf(p.orderId)).toMatchObject({ consumed: p.lineIds.length });
    expect(gateway.requests).toEqual([{ shopifyOrderId: p.shopifyOrderId, shipmentId: p.shipmentId }]);
    expect(await openCodes(p.orderId)).toEqual([]);
    expect((await issueRow(p.orderId, "DELIVERY_PROBLEM"))!.resolution).toBe("tracking_recovered");
    // Звичайний рух — без деталей одного номера.
    expect(callsFor(p.number).filter((c) => c.basis)).toEqual([]);

    // 4) Те саме ще раз: жодних нових подій, проблем, списань чи запитів у Shopify.
    const before = {
      tracking: (await env.handle.db.select().from(shipmentTrackingEvents).where(eq(shipmentTrackingEvents.shipmentId, p.shipmentId))).length,
      events: (await eventsOf(p.shipmentId)).length,
      issues: (await env.handle.db.select().from(issues).where(eq(issues.orderId, p.orderId))).length,
    };
    gateway.requests = [];
    await poll();
    expect((await env.handle.db.select().from(shipmentTrackingEvents).where(eq(shipmentTrackingEvents.shipmentId, p.shipmentId))).length).toBe(before.tracking);
    expect((await eventsOf(p.shipmentId)).length).toBe(before.events);
    expect((await env.handle.db.select().from(issues).where(eq(issues.orderId, p.orderId))).length).toBe(before.issues);
    expect(await stockOf(p.orderId)).toMatchObject({ consumed: p.lineIds.length });
    expect(gateway.requests).toEqual([]);
    const handoverEvents = (await eventsOf(p.shipmentId)).filter((e) => e.type === "handed_over");
    expect(handoverEvents).toEqual([{ type: "handed_over", message: "tracking" }]);
  });

  it("a pick-up by courier proves the handover even when the current code (1) does not", async () => {
    const p = await parcel();
    const T0 = new Date("2026-12-02T08:00:00Z");
    const pickedUp = new Date(T0.getTime() + 3 * HOUR);
    tracks.set(p.number, track([rec("1", "CreateID", T0), rec("1", "PickUpCreated", new Date(T0.getTime() + HOUR)), rec("1", "PickUpReceivedByCourier", pickedUp)]));
    await poll();
    expect(await shipmentOf(p.shipmentId)).toMatchObject({ trackingStatus: "created", handedOverAt: pickedUp });
    expect(await orderStatus(p.orderId)).toBe("handed_to_carrier");
    expect((await stockOf(p.orderId)).consumed).toBe(p.lineIds.length);
    expect(gateway.requests.map((r) => r.shipmentId)).toEqual([p.shipmentId]);
  });

  it("adapters without the flag (demo / test carriers): customs, exception and lost do not prove a handover; accepted does", async () => {
    const p = await parcel();
    const ctx = ctxFor();
    const snap = (status: TrackingSnapshot["status"], code: string): TrackingSnapshot => ({
      waybillNumber: p.number,
      status,
      carrierStatusCode: code,
      carrierStatusText: null,
      statusAt: new Date("2026-12-03T10:00:00Z"),
      events: [{ status, code, occurredAt: new Date("2026-12-03T10:00:00Z"), location: null, description: null }],
    });
    for (const [status, code] of [["customs", "C1"], ["exception", "X1"], ["lost", "L1"]] as const) {
      const r = await applyTrackingSnapshot(ctx, p.shipmentId, snap(status, code), "Test");
      expect(r?.newlyHandedOver, status).toBe(false);
      expect(await orderStatus(p.orderId)).toBe("waybill_created");
    }
    expect(await openCodes(p.orderId)).toEqual(["DELIVERY_PROBLEM"]);
    expect((await stockOf(p.orderId)).consumed).toBe(0);
    const accepted = await applyTrackingSnapshot(ctx, p.shipmentId, { ...snap("accepted", "A1"), statusAt: new Date("2026-12-03T12:00:00Z"), events: [] }, "Test");
    expect(accepted).toMatchObject({ newlyHandedOver: true, orderStatus: "handed_to_carrier" });
    expect((await shipmentOf(p.shipmentId)).handedOverAt).toEqual(new Date("2026-12-03T12:00:00Z"));
    expect((await stockOf(p.orderId)).consumed).toBe(p.lineIds.length);
  });

  it("pure rules: first confirming event wins; a non-confirming snapshot has no handover time", () => {
    const base: TrackingSnapshot = { waybillNumber: "x", status: "customs", carrierStatusCode: "119", carrierStatusText: null, statusAt: new Date("2026-12-05T10:00:00Z"), events: [], confirmsHandover: false };
    const nowAt = new Date("2026-12-06T00:00:00Z");
    expect(confirmedHandoverTime(base, nowAt)).toBeNull();
    expect(
      confirmedHandoverTime(
        {
          ...base,
          events: [
            { status: "customs", code: "199", occurredAt: new Date("2026-12-01T00:00:00Z"), location: null, description: null, confirmsHandover: false },
            { status: "in_transit", code: "5", occurredAt: new Date("2026-12-03T00:00:00Z"), location: null, description: null, confirmsHandover: true },
            { status: "accepted", code: "4", occurredAt: new Date("2026-12-02T00:00:00Z"), location: null, description: null, confirmsHandover: true },
          ],
        },
        nowAt,
      ),
    ).toEqual(new Date("2026-12-02T00:00:00Z"));
    // Поточний статус доводить, подій немає → час статусу (без нього — зараз).
    expect(confirmedHandoverTime({ ...base, status: "in_transit", confirmsHandover: true }, nowAt)).toEqual(base.statusAt);
    expect(confirmedHandoverTime({ ...base, status: "in_transit", confirmsHandover: true, statusAt: null }, nowAt)).toEqual(nowAt);
    // Детальний запит — лише за ознак / проблемних статусів і поки зворотної накладної немає.
    const fresh = { returnWaybillNumber: null, returnDetectedAt: null, returnReason: null };
    expect(needsTrackingDetails(fresh, { ...base, status: "in_transit" })).toBe(false);
    expect(needsTrackingDetails(fresh, { ...base, status: "exception" })).toBe(true);
    expect(needsTrackingDetails(fresh, { ...base, status: "in_transit", marker: "redirect" })).toBe(true);
    expect(needsTrackingDetails({ ...fresh, returnReason: "refused" }, { ...base, status: "delivered" })).toBe(true);
    expect(needsTrackingDetails({ ...fresh, returnReason: "refused", returnWaybillNumber: "20460000000001" }, { ...base, status: "returning" })).toBe(false);
  });
});

describe("returns", () => {
  it("refusal → returning (return EN found) → original closed (ambiguous) → return EN issued → returned + PARCEL_RETURNED; detector from stored markers", async () => {
    const p = await parcel();
    const T0 = new Date("2026-12-04T08:00:00Z");
    const history = await handedOver(p, T0);
    expect(await orderStatus(p.orderId)).toBe("in_transit");
    const stockAtHandover = await stockOf(p.orderId);
    expect(stockAtHandover.consumed).toBe(p.lineIds.length);

    // Відмова одержувача (103, UndeliveryReasonsClient); перевізник створив зворотне відправлення (createdOnTheBasis Return).
    const R = "20460000000042";
    const refusedAt = new Date(T0.getTime() + 50 * HOUR);
    const refused = [...history, rec("103", "UndeliveryReasonsClient", refusedAt, "Warszawa")];
    tracks.set(
      p.number,
      track(refused, {
        related: [{ number: R, type: "Return", createdDate: new Date(refusedAt.getTime() + HOUR) }],
        reasons: [{ reasonName: "Refusal", subtypeOfReasonName: "Did not order", reasonDate: refusedAt }],
      }),
    );
    trackingCalls.length = 0;
    let summary = await poll();
    expect(summary.details).toBeGreaterThanOrEqual(1);
    const detectedAt = now;
    let s = await shipmentOf(p.shipmentId);
    expect(s).toMatchObject({
      trackingStatus: "returning",
      carrierStatusCode: "103",
      returnReason: "refused",
      returnDetectedAt: detectedAt,
      returnWaybillNumber: R,
      deliveryUnconfirmedAt: null,
      returnedAt: null,
    });
    expect(await orderStatus(p.orderId)).toBe("delivery_problem");
    expect(await openCodes(p.orderId)).toEqual(["DELIVERY_PROBLEM"]);
    // Деталі — окремий виклик на ОДИН номер з обома прапорцями.
    expect(callsFor(p.number).filter((c) => c.basis || c.reasons)).toEqual([{ numbers: [p.number], basis: true, reasons: true }]);
    expect(trackingCalls.every((c) => !(c.basis || c.reasons) || c.numbers.length === 1)).toBe(true);
    const returnEvents = (await eventsOf(p.shipmentId)).filter((e) => ["return_detected", "return_waybill", "undelivery_reason"].includes(e.type));
    expect(returnEvents.sort((a, b) => a.type.localeCompare(b.type))).toEqual([
      { type: "return_detected", message: "refused" },
      { type: "return_waybill", message: R },
      { type: "undelivery_reason", message: "Refusal — Did not order" },
    ]);
    const [journal] = await env.handle.db.select().from(auditLog).where(and(eq(auditLog.action, "shipment.return_detected"), eq(auditLog.entityId, p.shipmentId)));
    expect(journal!.details).toMatchObject({ reason: "refused" });

    // Детектор: відмова — зі збережених ознак.
    await runMonitoringDetector(ctxFor());
    expect(await openCodes(p.orderId)).toEqual(["DELIVERY_PROBLEM", "DELIVERY_REFUSED"]);
    expect((await issueRow(p.orderId, "DELIVERY_REFUSED"))!.params).toMatchObject({ code: "103" });

    // Посилка їде назад: поточний код основної накладної вже інший (5), зворотна накладна — у дорозі.
    tracks.set(p.number, track([...refused, rec("5", "DepartureSenderWarehouse", new Date(refusedAt.getTime() + 20 * HOUR), "Warszawa")]));
    tracks.set(R, track([rec("1", "CreateID", new Date(refusedAt.getTime() + HOUR), "Warszawa"), rec("4", "ArrivalSenderWarehouse", new Date(refusedAt.getTime() + 2 * HOUR), "Warszawa")]));
    trackingCalls.length = 0;
    await poll();
    s = await shipmentOf(p.shipmentId);
    // Статус «returning» лишається: поточний код (5) у дорозі назад — не доставка одержувачу.
    expect(s).toMatchObject({ trackingStatus: "returning", carrierStatusCode: "5", returnTrackingStatus: "accepted", returnCarrierStatusCode: "4" });
    // Зворотна накладна — у тому самому пакетному запиті, що й основна; деталей уже не треба (зворотну знайдено).
    expect(trackingCalls.some((c) => c.numbers.includes(p.number) && c.numbers.includes(R))).toBe(true);
    expect(callsFor(p.number, R).filter((c) => c.basis)).toEqual([]);
    await runMonitoringDetector(ctxFor());
    // Раніше (за поточним кодом) відмова закрилася б; тепер — ні.
    expect(await openCodes(p.orderId)).toEqual(["DELIVERY_PROBLEM", "DELIVERY_REFUSED"]);

    // Основну накладну «закрито» (9) дорогою назад — неоднозначно: не доставка, потрібне рішення людини.
    const closedAt = new Date(refusedAt.getTime() + 40 * HOUR);
    tracks.set(p.number, track([...refused, rec("9", "ReceivedWarehouse", closedAt, "Warszawa")]));
    await poll();
    s = await shipmentOf(p.shipmentId);
    expect(s).toMatchObject({ trackingStatus: "returning", carrierStatusCode: "9", deliveredAt: null, deliveryUnconfirmedAt: now });
    expect(await orderStatus(p.orderId)).toBe("delivery_problem");
    expect(await openCodes(p.orderId)).toEqual(["DELIVERY_PROBLEM", "DELIVERY_REFUSED", "DELIVERY_UNCONFIRMED"]);
    expect((await issueRow(p.orderId, "DELIVERY_UNCONFIRMED"))!).toMatchObject({ severity: "error", params: { carrier: carrier.displayName, code: "9" } });

    // Зворотну накладну видано відправнику (9) → повернено.
    const issuedAt = new Date(closedAt.getTime() + 30 * HOUR);
    tracks.set(R, track([...tracks.get(R)!.history, rec("7", "ArrivalRecipientWarehouse", new Date(issuedAt.getTime() - 5 * HOUR)), rec("9", "ReceivedWarehouse", issuedAt)]));
    summary = await poll();
    expect(summary.returned).toBe(1);
    s = await shipmentOf(p.shipmentId);
    expect(s).toMatchObject({ trackingStatus: "returned", returnedAt: issuedAt, returnTrackingStatus: "delivered", returnCarrierStatusCode: "9", deliveryUnconfirmedAt: null, deliveredAt: null });
    expect(await orderStatus(p.orderId)).toBe("returned");
    expect(await openCodes(p.orderId)).toEqual(["DELIVERY_REFUSED", "PARCEL_RETURNED"]);
    expect((await issueRow(p.orderId, "PARCEL_RETURNED"))!).toMatchObject({ severity: "warning", params: { carrier: carrier.displayName, waybill: R } });
    expect((await issueRow(p.orderId, "DELIVERY_UNCONFIRMED"))!).toMatchObject({ status: "resolved", resolution: "parcel_returned" });
    expect((await issueRow(p.orderId, "DELIVERY_PROBLEM"))!).toMatchObject({ status: "resolved", resolution: "parcel_returned" });
    // Склад: списання не повторюється, автоматичного повернення товару немає (приймає людина — «Повернення»).
    expect(await stockOf(p.orderId)).toEqual(stockAtHandover);
    expect(noRestock(stockAtHandover)).toBe(true);
    expect((await eventsOf(p.shipmentId)).filter((e) => e.type === "returned")).toEqual([{ type: "returned", message: "tracking" }]);

    // Детектор: відмова закривається сама (PARCEL_RETURNED її замінює).
    await runMonitoringDetector(ctxFor());
    expect(await openCodes(p.orderId)).toEqual(["PARCEL_RETURNED"]);
    expect((await issueRow(p.orderId, "DELIVERY_REFUSED"))!.resolution).toBe("auto_resolved");

    // Більше не опитується.
    trackingCalls.length = 0;
    await poll();
    expect(callsFor(p.number, R)).toEqual([]);
  });

  it("return ordered by the sender (102): PARCEL_RETURNING from stored markers, auto-resolved once the return EN is issued", async () => {
    const p = await parcel();
    const T0 = new Date("2026-12-05T08:00:00Z");
    const history = await handedOver(p, T0);
    const R = "20460000000043";
    const orderedAt = new Date(T0.getTime() + 40 * HOUR);
    tracks.set(p.number, track([...history, rec("102", "OrderCargoReturn", orderedAt, "Warszawa")], { related: [{ number: R, type: "Return", createdDate: orderedAt }] }));
    await poll();
    expect(await shipmentOf(p.shipmentId)).toMatchObject({ trackingStatus: "returning", returnReason: "return_ordered", returnWaybillNumber: R });
    await runMonitoringDetector(ctxFor());
    expect(await openCodes(p.orderId)).toEqual(["DELIVERY_PROBLEM", "PARCEL_RETURNING"]);
    expect((await issueRow(p.orderId, "PARCEL_RETURNING"))!.params).toMatchObject({ code: "102" });

    // Поточний код основної накладної змінився (6) — повернення не «зникає».
    tracks.set(p.number, track([...history, rec("102", "OrderCargoReturn", orderedAt, "Warszawa"), rec("6", "ArrivalRecipientCity", new Date(orderedAt.getTime() + 20 * HOUR))]));
    tracks.set(R, track([rec("1", "CreateID", orderedAt, "Warszawa"), rec("5", "DepartureSenderWarehouse", new Date(orderedAt.getTime() + 3 * HOUR), "Warszawa")]));
    await poll();
    await runMonitoringDetector(ctxFor());
    expect(await openCodes(p.orderId)).toEqual(["DELIVERY_PROBLEM", "PARCEL_RETURNING"]);

    tracks.set(R, track([...tracks.get(R)!.history, rec("10", "ReceivedWarehouse", new Date(orderedAt.getTime() + 60 * HOUR))]));
    await poll();
    expect(await orderStatus(p.orderId)).toBe("returned");
    await runMonitoringDetector(ctxFor());
    expect(await openCodes(p.orderId)).toEqual(["PARCEL_RETURNED"]);
    expect((await issueRow(p.orderId, "PARCEL_RETURNING"))!.resolution).toBe("auto_resolved");
  });

  it("closure after a redirect (104) is not delivered: exception + DELIVERY_UNCONFIRMED, no refusal / return alerts", async () => {
    const p = await parcel();
    const T0 = new Date("2026-12-06T08:00:00Z");
    const history = await handedOver(p, T0);
    const redirected = [...history, rec("104", "OrderRedirecting", new Date(T0.getTime() + 40 * HOUR), "Warszawa")];
    tracks.set(p.number, track(redirected));
    await poll();
    expect(await shipmentOf(p.shipmentId)).toMatchObject({ trackingStatus: "exception", returnReason: "redirect", returnWaybillNumber: null });
    tracks.set(p.number, track([...redirected, rec("9", "ReceivedWarehouse", new Date(T0.getTime() + 70 * HOUR), "Krakow")]));
    await poll();
    const s = await shipmentOf(p.shipmentId);
    expect(s).toMatchObject({ trackingStatus: "exception", deliveredAt: null, returnReason: "redirect" });
    expect(s.deliveryUnconfirmedAt).not.toBeNull();
    expect(await orderStatus(p.orderId)).toBe("delivery_problem");
    await runMonitoringDetector(ctxFor());
    const open = await openCodes(p.orderId);
    expect(open).toContain("DELIVERY_UNCONFIRMED");
    expect(open).not.toContain("DELIVERY_REFUSED");
    expect(open).not.toContain("PARCEL_RETURNING");
  });
});

describe("ambiguous closure → human decision (confirmDeliveryOutcome)", () => {
  /** Передано → відмова (без зворотної накладної) → «закрито» (9): DELIVERY_UNCONFIRMED. */
  async function ambiguous(start: Date) {
    const p = await parcel();
    const history = await handedOver(p, start);
    const refused = [...history, rec("103", "UndeliveryReasonsClient", new Date(start.getTime() + 40 * HOUR), "Warszawa")];
    tracks.set(p.number, track(refused));
    await poll();
    const closedAt = new Date(start.getTime() + 60 * HOUR);
    tracks.set(p.number, track([...refused, rec("9", "ReceivedWarehouse", closedAt, "Warszawa")]));
    await poll();
    expect(await openCodes(p.orderId)).toEqual(["DELIVERY_PROBLEM", "DELIVERY_UNCONFIRMED"]);
    expect(await orderStatus(p.orderId)).toBe("delivery_problem");
    return { ...p, closedAt };
  }

  it("staff without waybills.manage is refused; a manager confirms «delivered» once", async () => {
    const p = await ambiguous(new Date("2026-12-07T08:00:00Z"));
    const stockBefore = await stockOf(p.orderId);
    expect(stockBefore.consumed).toBe(p.lineIds.length);
    await expect(confirmDeliveryOutcome(ctxFor(STAFF), p.shipmentId, "delivered")).rejects.toBeInstanceOf(ForbiddenError);
    expect((await shipmentOf(p.shipmentId)).deliveryUnconfirmedAt).not.toBeNull();
    await expect(confirmDeliveryOutcome(ctxFor(MANAGER), p.shipmentId, "lost" as never)).rejects.toMatchObject({ code: "tracking.confirm.invalid" });

    await expect(confirmDeliveryOutcome(ctxFor(MANAGER), p.shipmentId, "delivered")).resolves.toEqual({ orderStatus: "delivered" });
    expect(await shipmentOf(p.shipmentId)).toMatchObject({ trackingStatus: "delivered", deliveredAt: p.closedAt, deliveryUnconfirmedAt: null, returnedAt: null });
    expect(await orderStatus(p.orderId)).toBe("delivered");
    expect(await openCodes(p.orderId)).toEqual([]);
    expect((await issueRow(p.orderId, "DELIVERY_UNCONFIRMED"))!).toMatchObject({ status: "resolved", resolution: "delivery_confirmed", resolvedBy: MANAGER.id });
    expect((await eventsOf(p.shipmentId)).filter((e) => e.type === "delivery_confirmed")).toEqual([{ type: "delivery_confirmed", message: "manual" }]);
    const journal = await env.handle.db.select().from(auditLog).where(and(eq(auditLog.action, "shipment.delivery_outcome_confirmed"), eq(auditLog.entityId, p.shipmentId)));
    expect(journal.map((j) => [j.actorId, j.details])).toEqual([[MANAGER.id, { orderId: p.orderId, outcome: "delivered" }]]);
    expect(await stockOf(p.orderId)).toEqual(stockBefore);

    // Повторне рішення (подвійне натискання / друга вкладка) — відмова без змін.
    await expect(confirmDeliveryOutcome(ctxFor(OWNER), p.shipmentId, "returned")).rejects.toMatchObject({ code: "tracking.confirm.notNeeded", status: 409 });
    expect(await orderStatus(p.orderId)).toBe("delivered");
    // Доставлене більше не опитується, і відстеження вже не змінює рішення людини.
    trackingCalls.length = 0;
    await poll();
    expect(callsFor(p.number)).toEqual([]);
    await expect(refreshShipmentTracking(ctxFor(), p.shipmentId)).resolves.toMatchObject({ checked: 1 });
    expect(await shipmentOf(p.shipmentId)).toMatchObject({ trackingStatus: "delivered", deliveredAt: p.closedAt });
  });

  it("the owner confirms «returned»: returned_at, order returned, PARCEL_RETURNED on the original waybill, no restock", async () => {
    const p = await ambiguous(new Date("2026-12-08T08:00:00Z"));
    const stockBefore = await stockOf(p.orderId);
    expect(stockBefore.consumed).toBe(p.lineIds.length);
    const at = now;
    await expect(confirmDeliveryOutcome(ctxFor(OWNER), p.shipmentId, "returned")).resolves.toEqual({ orderStatus: "returned" });
    expect(await shipmentOf(p.shipmentId)).toMatchObject({ trackingStatus: "returned", returnedAt: at, deliveredAt: null, deliveryUnconfirmedAt: null });
    expect(await orderStatus(p.orderId)).toBe("returned");
    expect(await openCodes(p.orderId)).toEqual(["PARCEL_RETURNED"]);
    expect((await issueRow(p.orderId, "PARCEL_RETURNED"))!.params).toMatchObject({ waybill: p.number });
    expect((await issueRow(p.orderId, "DELIVERY_UNCONFIRMED"))!).toMatchObject({ status: "resolved", resolution: "return_confirmed" });
    expect(await stockOf(p.orderId)).toEqual(stockBefore);
    expect(noRestock(stockBefore)).toBe(true);
    expect((await eventsOf(p.shipmentId)).filter((e) => e.type === "returned")).toEqual([{ type: "returned", message: "manual" }]);
  });

  it("no pending doubt → nothing to confirm", async () => {
    const p = await parcel();
    await handedOver(p, new Date("2026-12-09T08:00:00Z"));
    await expect(confirmDeliveryOutcome(ctxFor(OWNER), p.shipmentId, "delivered")).rejects.toMatchObject({ code: "tracking.confirm.notNeeded" });
    expect(await orderStatus(p.orderId)).toBe("in_transit");
  });
});

describe("idempotency", () => {
  it("the same detailed snapshot applied twice: no duplicate events, issues, movements or Shopify requests", async () => {
    const p = await parcel();
    const ctx = ctxFor();
    const at = (h: number) => new Date(Date.UTC(2026, 11, 10, h));
    const snapshot: TrackingSnapshot = {
      waybillNumber: p.number,
      status: "delivered",
      carrierStatusCode: "9",
      carrierStatusText: "Closed",
      statusAt: at(20),
      confirmsHandover: true,
      marker: null,
      events: [
        { status: "created", code: "1", occurredAt: at(1), location: null, description: null, eventType: "CreateID", confirmsHandover: false, marker: null },
        { status: "accepted", code: "4", occurredAt: at(3), location: "Kyiv", description: null, eventType: "ArrivalSenderWarehouse", confirmsHandover: true, marker: null },
        { status: "exception", code: "103", occurredAt: at(10), location: "Warszawa", description: null, eventType: "UndeliveryReasonsClient", confirmsHandover: true, marker: "refused" },
        { status: "delivered", code: "9", occurredAt: at(20), location: "Warszawa", description: null, eventType: "ReceivedWarehouse", confirmsHandover: true, marker: null },
      ],
      related: [{ number: "20460000000044", type: "Return", createdAt: at(11) }],
      undeliveryReasons: [{ reason: "Refusal", at: at(10) }],
    };
    const counts = async () => ({
      tracking: (await env.handle.db.select().from(shipmentTrackingEvents).where(eq(shipmentTrackingEvents.shipmentId, p.shipmentId))).length,
      events: await eventsOf(p.shipmentId),
      issues: (await env.handle.db.select({ code: issues.code, status: issues.status }).from(issues).where(eq(issues.orderId, p.orderId))).map((i) => `${i.code}:${i.status}`).sort(),
      stock: await stockOf(p.orderId),
      audit: (await env.handle.db.select({ action: auditLog.action }).from(auditLog).where(inArray(auditLog.entityId, [p.shipmentId, p.orderId]))).length,
    });
    const first = await applyTrackingSnapshot(ctx, p.shipmentId, snapshot, "Test");
    expect(first).toMatchObject({ newlyHandedOver: true, orderStatus: "delivery_problem" });
    const once = await counts();
    expect(once.issues).toEqual(["DELIVERY_UNCONFIRMED:open"]);
    expect(once.stock.consumed).toBe(p.lineIds.length);
    expect(await shipmentOf(p.shipmentId)).toMatchObject({ trackingStatus: "returning", handedOverAt: at(3), returnReason: "refused", returnWaybillNumber: "20460000000044" });

    const second = await applyTrackingSnapshot(ctx, p.shipmentId, snapshot, "Test");
    expect(second).toMatchObject({ changed: false, newlyHandedOver: false, orderStatus: "delivery_problem" });
    expect(await counts()).toEqual(once);
    expect(gateway.requests).toEqual([]); // прямий виклик сервісу; запит у Shopify робить опитування після передачі
  });
});

describe("consistency of return codes across modules", () => {
  it("returns hints, monitoring codes and tracking markers name the same Nova Post codes", () => {
    const returnMarkers = Object.entries(NOVA_POST_MARKER_CODES).filter(([, m]) => isTrackingReturnReason(m));
    expect(Object.keys(CARRIER_RETURN_CODES.nova_post).sort()).toEqual(returnMarkers.map(([c]) => c).sort());
    const expectedSignal = { refused: "refused", return_ordered: "return_ordered", uncleared: "return_uncleared", preparing: "return_preparing" } as const;
    for (const [code, marker] of returnMarkers) {
      expect(carrierReturnSignal("nova_post", code), code).toBe(expectedSignal[marker as keyof typeof expectedSignal]);
    }
    expect(CARRIER_REFUSAL_CODES.nova_post).toEqual(["103"]);
    expect([...MONITOR_RETURN_CODES.nova_post!].sort()).toEqual(["102", "131", "132"]);
    // Зміна маршруту / утилізація — не повернення відправнику.
    for (const code of ["104", "105", "155"]) expect(carrierReturnSignal("nova_post", code), code).toBeNull();
  });
});
