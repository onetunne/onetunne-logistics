/**
 * Контроль доставки за статусами Nova Post — повний ланцюжок без мережі (fetch підмінено, справжній Nova Post не
 * викликається): відповідь FullTracking у формі документації → NovaPostAdapter → pollTracking (tracking.poll) → статус
 * замовлення й накладної, категорія сторінки «Накладні» → детектор (типовий набір перевізників — зареєстровані адаптери з
 * відстеженням) → проблема (код, рівень, пріоритет, серйозність).
 *
 * Також — збій API перевізника кілька днів: INTEGRATION_ERROR (carrier) від 3 невдалих опитувань за 6 год, а умови
 * тривалості посилок (немає передачі, митниця, без змін статусу) оцінюються станом на початок збою — відсутність нових
 * даних не стає «посилкою без змін» / «застряглою на митниці»; після відновлення — звичайна оцінка за свіжими даними.
 * Вимкнене автоматичне відстеження (tracking.enabled = false) — умови відстеження не оцінюються.
 *
 * Номери накладних, місця й відділення вигадані; персональних даних немає.
 */
import { and, eq, like } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { auditLog, orders, shipments } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { createCarrierRegistry } from "~/integrations/carriers";
import { NovaPostAdapter, type NovaPostAdapterSettings } from "~/integrations/carriers/nova-post/adapter.server";
import { NovaPostClient } from "~/integrations/carriers/nova-post/client.server";
import { runMonitoringDetector } from "~/modules/monitoring/detector.server";
import { getSetting, updateSetting } from "~/modules/settings/settings.server";
import { waybillCategory } from "~/modules/shipments/waybill-categories";
import { pollTracking } from "~/modules/tracking/tracking.server";
import type { ServiceContext } from "~/server/types";
import { createTestEnv, OWNER, type TestEnv } from "../../helpers";
import { DAY, HOUR, addOrder, addShipment, at, clean, integrationIssue, issuesOf, openIssue, resetMonitoring } from "./helpers";

type Rec = [code: string, event: string, eventName: string, date: Date, settlementName: string];
interface Track {
  statusCode: string;
  status: string;
  statusDate: Date;
  history: Rec[];
}

/** Документовані назви кодів (FullTracking / вебхуки). */
const NAME: Record<string, string> = {
  "1": "Ready to send",
  "4": "Accepted for sending",
  "5": "Sent from the Sender's Division",
  "9": "Closed",
  "30": "Arrived at customs terminal",
  "70": "Added to manifest",
  "103": "Refusal of shipment",
  "106": "Received and created return shipment of Documents/Document Subtypes",
  "107": "At pickup point",
  "117": "Cargo not found or lost (customs)",
  "119": "Customs clearance in progress",
  "120": "Customs clearance completed",
};
const rec = (code: string, date: Date, settlementName = "Kyiv"): Rec => [code, `Event${code}`, NAME[code] ?? code, date, settlementName];
const track = (history: Rec[]): Track => {
  const last = history.at(-1)!;
  return { statusCode: last[0], status: NAME[last[0]] ?? last[0], statusDate: last[3], history };
};

/** Відповідь FullTracking для запитаних номерів (поля й типи — як у документації; невідомі номери пропущено). */
function fullTracking(numbers: string[], tracks: ReadonlyMap<string, Track>) {
  const known = numbers.filter((n) => tracks.has(n));
  return {
    currentStatus: known.map((number) => {
      const t = tracks.get(number)!;
      return {
        number,
        createdDate: t.history[0]![3].toISOString(),
        scheduledDate: "",
        scheduledDateOriginal: "",
        adjustedDate: "",
        closingDate: "",
        statusCode: t.statusCode,
        status: t.status,
        statusDate: t.statusDate.toISOString(),
        deliveryType: "",
        deliveryCountry: "DE",
      };
    }),
    historyOnlineTracking: known.flatMap((number) =>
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
      })),
    ),
    parcels: [],
  };
}

const SETTINGS: NovaPostAdapterSettings = {
  novaPost: { payerType: "Sender", payerContractNumber: "", deliveryType: "", tariffCurrency: "UAH" },
  customs: { incoterm: "DAP", exportReason: "sale", invoiceType: "commercial" },
  shipper: { companyName: "Test Shop LLC", taxId: "12345678", carrierBranch: "32521/1" },
  checkoutRates: { fxRates: [{ currency: "EUR", rate: "45" }] },
};

let env: TestEnv;
let now = new Date("2026-11-25T12:00:00Z");
const tracks = new Map<string, Track>();
let apiDown = false;
const fetchFn = vi.fn(async (url: string) => {
  const u = new URL(url);
  const path = u.pathname.replace(/^\/v\.1\.0/, "");
  if (apiDown) return new Response("Service Unavailable", { status: 503 });
  if (path === "/clients/authorization") return new Response(JSON.stringify({ jwt: "eyJa.eyJb.sig" }), { status: 200 });
  if (path !== "/shipments/tracking") return new Response(JSON.stringify({ errors: {} }), { status: 404 });
  return new Response(JSON.stringify(fullTracking(u.searchParams.getAll("numbers[]"), tracks)), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
});
const adapter = new NovaPostAdapter({
  client: new NovaPostClient({ apiKey: "test-key-1234567890abcdef", baseUrl: "https://api.example.invalid/v.1.0", fetch: fetchFn }),
  settings: async () => SETTINGS,
  allowShipmentCreation: false,
});
/** Контекст робочого середовища в мініатюрі: зареєстровано лише Nova Post (з відстеженням), годинник — тесту. */
const ctx = (): ServiceContext => ({ ...env.ctx(SYSTEM_ACTOR), carriers: createCarrierRegistry([adapter], "nova_post"), now: () => now });

/** Замовлення «Запаковано» з накладною Nova Post (створена в createdAt, ще не передана). */
async function parcel(createdAt: Date): Promise<{ orderId: string; shipmentId: string; number: string }> {
  const order = await addOrder(env, { placedAt: at(createdAt, -HOUR), status: "packed" });
  const shipmentId = await addShipment(env, order.id, { createdAt, carrier: "nova_post" });
  const [row] = await env.handle.db.select({ number: shipments.waybillNumber }).from(shipments).where(eq(shipments.id, shipmentId));
  return { orderId: order.id, shipmentId, number: row!.number! };
}

async function state(p: { orderId: string; shipmentId: string }) {
  const [s] = await env.handle.db.select().from(shipments).where(eq(shipments.id, p.shipmentId));
  const [o] = await env.handle.db.select({ status: orders.status }).from(orders).where(eq(orders.id, p.orderId));
  return {
    trackingStatus: s!.trackingStatus,
    code: s!.carrierStatusCode,
    handedOverAt: s!.handedOverAt,
    carrierStatusAt: s!.carrierStatusAt,
    deliveredAt: s!.deliveredAt,
    orderStatus: o!.status,
    category: waybillCategory({ status: s!.status, orderStatus: o!.status, trackingStatus: s!.trackingStatus }),
  };
}

const detect = () => runMonitoringDetector(ctx());
/** Відкриті проблеми замовлення (за кодом). */
const monitorIssues = async (orderId: string) =>
  (await issuesOf(env, orderId))
    .filter((i) => i.status === "open")
    .map((i) => ({ code: i.code, level: i.level, priority: i.priority, severity: i.severity }))
    .sort((a, b) => a.code.localeCompare(b.code));

beforeAll(async () => {
  env = await createTestEnv({ seed: false });
}, 120_000);
afterAll(async () => {
  await env?.close();
});
beforeEach(async () => {
  await clean(env);
  await env.handle.db.delete(auditLog).where(and(eq(auditLog.entityType, "carrier"), like(auditLog.action, "tracking.poll_%")));
  await resetMonitoring(env);
  tracks.clear();
  apiDown = false;
});

describe("Nova Post statuses → order, waybills page, problems", () => {
  it("maps documented codes end to end; durations from the carrier's own event times", async () => {
    now = new Date("2026-11-25T12:00:00Z");
    const created = new Date("2026-11-20T07:00:00Z");
    const accepted = (extra: Rec[]) => [rec("1", created), rec("4", new Date("2026-11-20T15:00:00Z")), rec("5", new Date("2026-11-21T06:00:00Z")), ...extra];

    // A: оформлення завершене (120) — не митниця; B: оформлення триває (119) з 21.11 — понад 3 дні на митниці.
    const A = await parcel(created);
    tracks.set(A.number, track(accepted([rec("30", new Date("2026-11-22T09:00:00Z"), "Leipzig"), rec("119", new Date("2026-11-23T10:00:00Z"), "Leipzig"), rec("120", new Date("2026-11-24T15:30:00Z"), "Leipzig")])));
    const B = await parcel(created);
    tracks.set(B.number, track(accepted([rec("30", new Date("2026-11-21T09:00:00Z"), "Leipzig"), rec("119", new Date("2026-11-23T10:00:00Z"), "Leipzig")])));
    // C: видано (106 — Light Return: «Issued»); D: у пункті видачі (107); E: маніфест (70) до прийняття.
    const C = await parcel(created);
    tracks.set(C.number, track(accepted([rec("106", new Date("2026-11-24T12:00:00Z"), "Berlin")])));
    const D = await parcel(created);
    tracks.set(D.number, track(accepted([rec("107", new Date("2026-11-24T09:00:00Z"), "Berlin")])));
    const E = await parcel(created);
    tracks.set(E.number, track([rec("1", created), rec("70", new Date("2026-11-20T10:00:00Z"))]));
    // F: відмова отримувача (103); G: втрату підтвердив перевізник (117).
    const F = await parcel(created);
    tracks.set(F.number, track(accepted([rec("103", new Date("2026-11-24T10:00:00Z"), "Berlin")])));
    const G = await parcel(created);
    tracks.set(G.number, track(accepted([rec("117", new Date("2026-11-24T10:00:00Z"), "Leipzig")])));

    const summary = await pollTracking(ctx());
    expect(summary).toMatchObject({ checked: 7, failed: 0, failedCarriers: [] });

    const handover = new Date("2026-11-20T15:00:00Z"); // час події 4 «Accepted for sending», а не час опитування
    expect(await state(A)).toMatchObject({ trackingStatus: "in_transit", code: "120", handedOverAt: handover, carrierStatusAt: new Date("2026-11-24T15:30:00Z"), orderStatus: "in_transit", category: "in_transit" });
    expect(await state(B)).toMatchObject({ trackingStatus: "customs", code: "119", handedOverAt: handover, orderStatus: "customs", category: "customs" });
    expect(await state(C)).toMatchObject({ trackingStatus: "delivered", code: "106", deliveredAt: new Date("2026-11-24T12:00:00Z"), orderStatus: "delivered", category: "delivered" });
    expect(await state(D)).toMatchObject({ trackingStatus: "out_for_delivery", code: "107", orderStatus: "in_transit", category: "awaiting" });
    expect(await state(E)).toMatchObject({ trackingStatus: "unknown", code: "70", handedOverAt: null, orderStatus: "packed", category: "created_not_sent" });
    // Відмова (103) — ознака повернення (стабілізація): «returning» (категорія «Повернення») до видачі зворотного відправлення.
    expect(await state(F)).toMatchObject({ trackingStatus: "returning", code: "103", orderStatus: "delivery_problem", category: "returned" });
    expect(await state(G)).toMatchObject({ trackingStatus: "lost", code: "117", orderStatus: "delivery_problem", category: "problem" });

    await detect();
    expect(await monitorIssues(A.orderId)).toEqual([]);
    // Митниця — від ПЕРШОЇ митної події епізоду (30, 21.11 09:00 за часом перевізника): 4 повні дні ≥ 3 → рівень 1.
    expect(await monitorIssues(B.orderId)).toEqual([{ code: "MONITOR_CUSTOMS_STUCK", level: 1, priority: 1, severity: "warning" }]);
    expect((await openIssue(env, B.orderId, "MONITOR_CUSTOMS_STUCK"))!.params).toMatchObject({ days: 4, threshold: 3 });
    expect(await monitorIssues(C.orderId)).toEqual([]);
    expect(await monitorIssues(D.orderId)).toEqual([]);
    // Немає передачі — від створення накладної (наш час): 125 год ≥ 2 × 48 → рівень 2, пріоритет «Високий».
    expect(await monitorIssues(E.orderId)).toEqual([{ code: "MONITOR_NOT_HANDED_OVER", level: 2, priority: 2, severity: "warning" }]);
    // Відмова: DELIVERY_PROBLEM (відстеження, одразу) + DELIVERY_REFUSED (детектор, «Високий»); втрата — «Критично».
    expect(await monitorIssues(F.orderId)).toEqual([
      { code: "DELIVERY_PROBLEM", level: 0, priority: 1, severity: "warning" },
      { code: "DELIVERY_REFUSED", level: 1, priority: 2, severity: "error" },
    ]);
    expect(await monitorIssues(G.orderId)).toEqual([
      { code: "DELIVERY_PROBLEM", level: 0, priority: 1, severity: "warning" },
      { code: "PARCEL_LOST", level: 1, priority: 3, severity: "error" },
    ]);

    // Доставлене (106) більше не опитується.
    fetchFn.mockClear();
    now = at(now, HOUR);
    await pollTracking(ctx());
    const polled = fetchFn.mock.calls.map(([url]) => new URL(url).searchParams.getAll("numbers[]")).flat();
    expect(polled).not.toContain(C.number);
    expect(polled).toContain(A.number);
  });
});

describe("tracking API down for days → integration error, not stale parcels", () => {
  it("opens INTEGRATION_ERROR (carrier), freezes duration conditions at the outage start, resumes after recovery", async () => {
    const T0 = new Date("2026-12-01T12:00:00Z");
    now = T0;
    // P1 — у дорозі, статус учора; P2 — митниця з учора; P3 — уже без змін 4 дні (справжня проблема до збою);
    // P4 — накладна щойно створена, ще не передана.
    const P1 = await parcel(at(T0, -3 * DAY));
    tracks.set(P1.number, track([rec("1", at(T0, -3 * DAY)), rec("4", at(T0, -2 * DAY)), rec("5", at(T0, -DAY))]));
    const P2 = await parcel(at(T0, -3 * DAY));
    tracks.set(P2.number, track([rec("1", at(T0, -3 * DAY)), rec("4", at(T0, -2 * DAY)), rec("30", at(T0, -DAY), "Leipzig")]));
    const P3 = await parcel(at(T0, -6 * DAY));
    tracks.set(P3.number, track([rec("1", at(T0, -6 * DAY)), rec("4", at(T0, -5 * DAY)), rec("5", at(T0, -4 * DAY))]));
    const P4 = await parcel(at(T0, -HOUR));
    tracks.set(P4.number, track([rec("1", at(T0, -HOUR))]));

    await pollTracking(ctx());
    await detect();
    expect(await monitorIssues(P3.orderId)).toEqual([{ code: "MONITOR_TRACKING_STALE", level: 1, priority: 1, severity: "warning" }]);
    for (const p of [P1, P2, P4]) expect(await monitorIssues(p.orderId)).toEqual([]);

    // API недоступне 4 доби; опитування щогодини (типовий інтервал), детектор — як завдання (тут — у ключові моменти).
    apiDown = true;
    for (let h = 1; h <= 96; h++) {
      now = at(T0, h * HOUR);
      const s = await pollTracking(ctx());
      expect(s.failedCarriers).toEqual(["nova_post"]);
      if (h === 2) {
        await detect();
        expect(await integrationIssue(env, "carrier")).toBeNull(); // 2 невдалі опитування < 3
      }
      if (h === 3) {
        await detect();
        expect(await integrationIssue(env, "carrier")).toMatchObject({ code: "INTEGRATION_ERROR", priority: 3, severity: "error", level: 1 });
      }
    }
    await detect();
    const integration = (await integrationIssue(env, "carrier"))!;
    // Вікно 6 год включно з межею: опитування 90…96 год — 7 збоїв → рівень 2 (×2 порогу).
    expect(integration).toMatchObject({ level: 2, priority: 3, params: { count: 7, hours: 6, threshold: 3 } });
    // Без виправлення тут були б: P1 «без змін» 5 днів, P2 «митниця» 5 днів, P4 «не передано» 97 год (рівень 2),
    // P3 — погіршення до рівня 2 (8 днів). Насправді даних просто немає.
    expect(await monitorIssues(P1.orderId)).toEqual([]);
    expect(await monitorIssues(P2.orderId)).toEqual([]);
    expect(await monitorIssues(P4.orderId)).toEqual([]);
    expect(await monitorIssues(P3.orderId)).toEqual([{ code: "MONITOR_TRACKING_STALE", level: 1, priority: 1, severity: "warning" }]);
    expect((await openIssue(env, P3.orderId, "MONITOR_TRACKING_STALE"))!.params).toMatchObject({ days: 4 });

    // Відновлення: свіжі дані — звичайна оцінка (P3 справді без змін 8 днів → рівень 2).
    apiDown = false;
    tracks.set(P1.number, track([...tracks.get(P1.number)!.history, rec("9", at(T0, 3 * DAY), "Berlin")]));
    tracks.set(P2.number, track([...tracks.get(P2.number)!.history, rec("119", at(T0, 0), "Leipzig"), rec("120", at(T0, 2 * DAY), "Leipzig")]));
    tracks.set(P4.number, track([...tracks.get(P4.number)!.history, rec("4", at(T0, 2 * HOUR)), rec("5", at(T0, 3 * DAY))]));
    now = at(T0, 97 * HOUR);
    expect((await pollTracking(ctx())).failedCarriers).toEqual([]);
    await detect();
    expect((await state(P1)).orderStatus).toBe("delivered");
    expect(await state(P4)).toMatchObject({ handedOverAt: at(T0, 2 * HOUR), orderStatus: "in_transit" });
    for (const p of [P1, P2, P4]) expect(await monitorIssues(p.orderId)).toEqual([]);
    expect(await monitorIssues(P3.orderId)).toEqual([{ code: "MONITOR_TRACKING_STALE", level: 2, priority: 2, severity: "warning" }]);
    // Помилка інтеграції закривається, коли у вікні (6 год) немає збоїв.
    expect(await integrationIssue(env, "carrier")).not.toBeNull();
    now = at(T0, 103 * HOUR);
    await pollTracking(ctx());
    await detect();
    expect(await integrationIssue(env, "carrier")).toBeNull();
  }, 120_000);
});

describe("automatic tracking disabled by the owner", () => {
  it("tracking conditions are not evaluated while carrier statuses are not polled", async () => {
    now = new Date("2026-12-10T12:00:00Z");
    const P = await parcel(at(now, -8 * DAY));
    tracks.set(P.number, track([rec("1", at(now, -8 * DAY)), rec("4", at(now, -7 * DAY)), rec("5", at(now, -6 * DAY))]));
    await pollTracking(ctx());
    const tracking = await getSetting(env.handle.db, "tracking");
    try {
      await updateSetting(env.handle.db, OWNER, "tracking", { ...tracking, enabled: false });
      await detect();
      expect(await monitorIssues(P.orderId)).toEqual([]);
      await updateSetting(env.handle.db, OWNER, "tracking", { ...tracking, enabled: true });
      await detect();
      expect(await monitorIssues(P.orderId)).toEqual([{ code: "MONITOR_TRACKING_STALE", level: 2, priority: 2, severity: "warning" }]);
    } finally {
      await updateSetting(env.handle.db, OWNER, "tracking", tracking);
    }
  });
});
