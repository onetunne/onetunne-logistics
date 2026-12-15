/**
 * Збій опитування відстеження перевізника на екранах і в сповіщеннях (пакет A стабілізації перед запуском) — PGlite
 * (PostgreSQL з TEST_DATABASE_URL), чиста база, усі дані вигадані. Під час збою (рядки tracking.poll_failed без
 * tracking.poll_recovered) «статус не змінювався N днів», «не передано N год» і «довго на митниці» для накладних ЦЬОГО
 * перевізника рахуються станом на ПОЧАТОК збою — так само, як у детекторі контролю доставки:
 * - вид затримки (картка замовлення бота, ot_orders_find, фільтр масових операцій), огляд відправлень Sidekick, плитки
 *   «Потребує уваги» головної;
 * - сповіщення «затримка» (delivery_delay): під час збою — нічого; затримка, що настала під час збою й лишилася після
 *   відновлення, — один раз після відновлення; посилка, яка після відновлення отримала новий статус, — нічого.
 * Перевізник без збою (тестовий) — як раніше.
 */
import { and, count, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditLog, orders, shipments } from "~/db/schema";
import type { CarrierAdapter, CarrierRegistry } from "~/integrations/carriers/types";
import { bulkFilterConditions, carrierCutoffSql } from "~/modules/bulk-operations/filter.server";
import { executeCommand } from "~/modules/commands/dispatch.server";
import { delayKindSql } from "~/modules/commands/queries/order-sql.server";
import { countShipmentAttention } from "~/modules/dashboard/attention.server";
import { loadOrderCard } from "~/modules/messenger/orders/queries.server";
import { kyivClock } from "~/modules/messenger/notifications/time";
import { dataNowMsFor, loadTrackingOutage, loadTrackingScope, trackingRecoveriesSince } from "~/modules/monitoring/tracking-outage.server";
import { updateSetting } from "~/modules/settings/settings.server";
import { TRACKING_POLL_ENTITY, TRACKING_POLL_FAILED, TRACKING_POLL_RECOVERED } from "~/modules/tracking/poll-health.server";
import type { ServiceContext } from "~/server/types";
import { createTestEnv, OWNER, type TestEnv } from "../../helpers";
import { DEMO_OWNER, DEMO_STAFF, linkChat, makeDeps } from "../../stage8/core/helpers";
import { RecordingTransport, outbox, pass, resetNotify } from "../../stage8/notifications/helpers";
import { DAY, HOUR, addInTransit, addOrder, addShipment, at } from "./helpers";

const MIN = 60 * 1000;

/** Вигаданий перевізник з відстеженням (у демо такого немає): лише код, назва й ознака відстеження. */
const TRACKED = {
  code: "nova_post",
  displayName: "Nova Post (fictional)",
  mode: "live",
  capabilities: { tracking: true, createShipment: false },
  getTracking: async () => [],
} as unknown as CarrierAdapter;
const CARRIERS: CarrierRegistry = {
  get: (code) => (code === TRACKED.code ? TRACKED : undefined),
  list: () => [TRACKED],
  getDefault: () => undefined,
};

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv({ seed: false });
}, 120_000);
afterAll(async () => {
  await env?.close();
});

async function wipe(): Promise<void> {
  const db = env.handle.db;
  await db.delete(shipments);
  await db.delete(orders);
  await db.delete(auditLog).where(eq(auditLog.entityType, TRACKING_POLL_ENTITY));
}

const poll = (action: string, carrier: string, when: Date) =>
  env.handle.db.insert(auditLog).values({
    actorType: "system",
    actorId: "system",
    action,
    entityType: TRACKING_POLL_ENTITY,
    entityId: carrier,
    details: action === TRACKING_POLL_FAILED ? { chunks: 1, failedChunks: 1, shipments: 2, kinds: ["timeout"] } : {},
    createdAt: when,
  });

describe("screens and commands: «no status change» as of the carrier's outage start", () => {
  const T0 = new Date("2026-12-10T12:00:00Z");
  const OUTAGE = at(T0, -2 * DAY);
  /** Контекст з перевізником, що вміє відстеження (як Nova Post у робочому режимі). */
  const tracked = (): ServiceContext => ({ ...env.ctx(OWNER), carriers: CARRIERS, now: () => T0 });
  /** Демо-контекст: перевізник без відстеження — збій не застосовується (як раніше). */
  const plain = (): ServiceContext => ({ ...env.ctx(OWNER), now: () => T0 });
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    await wipe();
    // A1: статус 8 дн. без змін (станом на початок збою — 6 дн.: ще не «7 днів без змін», але вже > 5 дн. плитки).
    ids.A1 = (await addInTransit(env, { handedOverAt: at(T0, -12 * DAY), carrier: "nova_post", carrierStatusAt: at(T0, -8 * DAY) })).orderId;
    // A2: 6 дн. без змін (станом на початок збою — 4 дн.).
    ids.A2 = (await addInTransit(env, { handedOverAt: at(T0, -12 * DAY), carrier: "nova_post", carrierStatusAt: at(T0, -6 * DAY) })).orderId;
    // A3: тестовий перевізник без збою — 8 дн. без змін за будь-яких умов.
    ids.A3 = (await addInTransit(env, { handedOverAt: at(T0, -12 * DAY), carrier: "test", carrierStatusAt: at(T0, -8 * DAY) })).orderId;
    // B: накладна 3,5 дн. без передачі (станом на початок збою — 1,5 дн.).
    const b = await addOrder(env, { placedAt: at(T0, -4 * DAY), status: "waybill_created" });
    await addShipment(env, b.id, { createdAt: at(T0, -3.5 * DAY), carrier: "nova_post" });
    ids.B = b.id;
    // C: на митниці 4 дн. (станом на початок збою — 2 дн.).
    ids.C = (
      await addInTransit(env, { handedOverAt: at(T0, -10 * DAY), status: "customs", carrier: "nova_post", trackingStatus: "customs", carrierStatusAt: at(T0, -4 * DAY) })
    ).orderId;
    for (const when of [OUTAGE, at(T0, -DAY), at(T0, -HOUR)]) await poll(TRACKING_POLL_FAILED, "nova_post", when);
  });

  const delayKinds = async (ctx: ServiceContext) => {
    const outage = await loadTrackingOutage(ctx);
    const rows = await env.handle.db.select({ id: orders.id, delay: delayKindSql(T0, outage) }).from(orders);
    const byId = new Map(rows.map((r) => [r.id, r.delay]));
    return Object.fromEntries(Object.entries(ids).map(([k, id]) => [k, byId.get(id) ?? null]));
  };

  it("the outage map: carrier → first failed poll after the last recovery; no tracking carriers (demo) → none", async () => {
    const outage = await loadTrackingOutage(tracked());
    expect([...outage.entries()]).toEqual([["nova_post", OUTAGE.getTime()]]);
    expect(dataNowMsFor(outage, "nova_post", T0.getTime())).toBe(OUTAGE.getTime());
    expect(dataNowMsFor(outage, "test", T0.getTime())).toBe(T0.getTime());
    expect((await loadTrackingOutage(plain())).size).toBe(0);
    expect(await loadTrackingScope(tracked())).toEqual({ carriers: ["nova_post"], outage });
    // Автоматичне відстеження вимкнене (як у детекторі) — збою не застосовуємо.
    expect((await loadTrackingOutage(tracked(), { trackingEnabled: false })).size).toBe(0);
  });

  it("delay kind (bot order card, ot_orders_find, bulk filter): the outage carrier's parcels are not «7 days unchanged» / «not handed over»", async () => {
    expect(await delayKinds(tracked())).toEqual({ A1: null, A2: null, A3: "tracking_stale", B: null, C: null });
    expect(await delayKinds(plain())).toEqual({ A1: "tracking_stale", A2: null, A3: "tracking_stale", B: "waiting_handover", C: null });

    expect((await loadOrderCard(tracked(), ids.A1!)).delayKind).toBeNull();
    expect((await loadOrderCard(plain(), ids.A1!)).delayKind).toBe("tracking_stale");
    expect((await loadOrderCard(tracked(), ids.A3!)).delayKind).toBe("tracking_stale");

    const find = async (ctx: ServiceContext, delay: string) => {
      const r = await executeCommand(ctx, { channel: "sidekick", name: "ot_orders_find", input: { delay } });
      if (!r.ok) throw new Error(r.code);
      return (r.output as { total: number }).total;
    };
    expect(await find(tracked(), "tracking_stale")).toBe(1);
    expect(await find(plain(), "tracking_stale")).toBe(2);
    expect(await find(tracked(), "waiting_handover")).toBe(0);
    expect(await find(plain(), "waiting_handover")).toBe(1);

    const bulkCount = async (outage: Awaited<ReturnType<typeof loadTrackingOutage>> | undefined) => {
      const [row] = await env.handle.db
        .select({ n: count() })
        .from(orders)
        .where(and(...bulkFilterConditions({ delay: "tracking_stale" }, T0, outage)));
      return Number(row!.n);
    };
    expect(await bulkCount(await loadTrackingOutage(tracked()))).toBe(1);
    expect(await bulkCount(undefined)).toBe(2);
  });

  it("Sidekick shipments overview and the home tiles count as of the outage start", async () => {
    const overview = async (ctx: ServiceContext) => {
      const r = await executeCommand(ctx, { channel: "sidekick", name: "ot_shipments_overview", input: {} });
      if (!r.ok) throw new Error(r.code);
      return Object.fromEntries((r.output as { groups: Array<{ group: string; count: number }> }).groups.map((g) => [g.group, g.count]));
    };
    expect(await overview(tracked())).toMatchObject({ tracking_stale: 1, awaiting_handover: 1 });
    expect(await overview(tracked())).not.toHaveProperty("handover_delayed");
    expect(await overview(plain())).toMatchObject({ tracking_stale: 2, handover_delayed: 1 });

    const outage = await loadTrackingOutage(tracked());
    // A1 стояв > 5 дн. ще ДО збою — «затримана» і під час збою; A2, B, митниця C — ні.
    expect(await countShipmentAttention(env.handle.db, T0, outage)).toMatchObject({ delayed: 2, customsStuck: 0 });
    expect(await countShipmentAttention(env.handle.db, T0)).toMatchObject({ delayed: 4, customsStuck: 1 });
  });

  it("the cutoff expression: one CASE branch per carrier in outage, a constant without one", () => {
    const outage = new Map([["nova_post", OUTAGE.getTime()]]);
    const render = (q: ReturnType<typeof carrierCutoffSql>) => env.handle.db.select({ x: sql`1` }).from(orders).where(sql`now() < ${q}`).toSQL().sql;
    expect(render(carrierCutoffSql(sql`s.carrier_code`, T0, 168, outage))).toMatch(/case s\.carrier_code when \$\d+ then \$\d+::timestamptz else \$\d+::timestamptz end/);
    expect(render(carrierCutoffSql(sql`s.carrier_code`, T0, 168))).not.toContain("case");
    // Збій, що «почався» пізніше за now (годинник), не зсуває межу.
    expect(render(carrierCutoffSql(sql`s.carrier_code`, T0, 168, new Map([["nova_post", at(T0, HOUR).getTime()]])))).not.toContain("case");
  });

  it("after the poll recovers, everything is evaluated against now again", async () => {
    await poll(TRACKING_POLL_RECOVERED, "nova_post", at(T0, -30 * MIN));
    expect((await loadTrackingOutage(tracked())).size).toBe(0);
    expect(await delayKinds(tracked())).toEqual(await delayKinds(plain()));
    expect(await trackingRecoveriesSince(env.handle.db, ["nova_post"], at(T0, -DAY))).toEqual([
      { carrier: "nova_post", outageStartMs: OUTAGE.getTime(), recoveredMs: at(T0, -30 * MIN).getTime() },
    ]);
    // Часткове опитування (збій і відновлення в ту саму мить) — не збій.
    await poll(TRACKING_POLL_FAILED, "nova_post", at(T0, -10 * MIN));
    await poll(TRACKING_POLL_RECOVERED, "nova_post", at(T0, -10 * MIN));
    expect(await trackingRecoveriesSince(env.handle.db, ["nova_post"], at(T0, -20 * MIN))).toEqual([]);
  });
});

describe("delay notifications (delivery_delay) around a tracking outage", () => {
  const OWNER_CHAT = "sim-outage-owner";
  const STAFF_CHAT = "sim-outage-staff";
  const TRACKING = { sources: ["delays"] as const, trackingCarrierCodes: ["test", "nova_post"] };
  let staffLink = "";
  const T0 = new Date(Date.now() + 2 * HOUR);

  beforeAll(async () => {
    await wipe();
    await resetNotify(env);
    // Відстеження ввімкнене (типово) — явний перелік перевізників у проході, як у тестах детектора.
    await updateSetting(env.handle.db, OWNER, "tracking", { enabled: true, intervalMinutes: 60, pushToShopify: false, notifyCustomer: false, trackingUrlTemplate: "" });
    const deps = makeDeps(env, { mode: "demo", transport: new RecordingTransport() });
    await linkChat(deps, DEMO_OWNER, OWNER_CHAT);
    staffLink = await linkChat(deps, DEMO_STAFF, STAFF_CHAT);
  });
  beforeEach(async () => {
    await resetNotify(env);
  });

  const delays = async () => (await outbox(env, { linkId: staffLink, kind: "delivery_delay" })).map((r) => r.dedupeKey);

  it("nothing during the outage; once after the recovery for a parcel still without a status change; nothing for one that got a new status", async () => {
    expect((await pass(env, "demo", T0, TRACKING)).total).toBe(0);
    await poll(TRACKING_POLL_FAILED, "nova_post", at(T0, -2 * DAY));
    // Затримка настає через 20 хв (7 діб без змін) — під час збою Nova Post.
    const stuck = await addInTransit(env, { handedOverAt: at(T0, -10 * DAY), carrier: "nova_post", carrierStatusAt: at(T0, -7 * DAY + 20 * MIN) });
    // Ця теж, але після відновлення опитування отримала новий статус.
    const moved = await addInTransit(env, { handedOverAt: at(T0, -10 * DAY), carrier: "nova_post", carrierStatusAt: at(T0, -7 * DAY + 30 * MIN) });
    // Тестовий перевізник без збою — як раніше, у момент настання затримки.
    const other = await addInTransit(env, { handedOverAt: at(T0, -10 * DAY), carrier: "test", carrierStatusAt: at(T0, -7 * DAY + 20 * MIN) });
    const key = (orderId: string, startMs: number) => `delay:${orderId}:tracking_stale:${kyivClock(new Date(startMs)).date}`;

    await poll(TRACKING_POLL_FAILED, "nova_post", at(T0, 25 * MIN));
    expect((await pass(env, "demo", at(T0, 30 * MIN), TRACKING)).enqueued.delays).toBe(1);
    expect(await delays()).toEqual([key(other.orderId, at(T0, 20 * MIN).getTime())]);
    expect((await pass(env, "demo", at(T0, HOUR), TRACKING)).enqueued.delays).toBe(0);
    expect((await pass(env, "demo", at(T0, 2 * HOUR), TRACKING)).enqueued.delays).toBe(0);

    // Опитування знову отримує дані: свіжий статус «moved» (зафіксований перевізником під час збою) і відновлення.
    await env.handle.db.update(shipments).set({ carrierStatusAt: at(T0, 2 * HOUR + 50 * MIN) }).where(eq(shipments.id, moved.shipmentId));
    await poll(TRACKING_POLL_RECOVERED, "nova_post", at(T0, 3 * HOUR));
    expect((await pass(env, "demo", at(T0, 3 * HOUR + 5 * MIN), TRACKING)).enqueued.delays).toBe(1);
    expect(await delays()).toEqual([key(other.orderId, at(T0, 20 * MIN).getTime()), key(stuck.orderId, at(T0, 20 * MIN).getTime())]);
    // Повтор у межах перекриття вікна й пізніше — без нових рядків.
    expect((await pass(env, "demo", at(T0, 3 * HOUR + 10 * MIN), TRACKING)).enqueued.delays).toBe(0);
    expect((await pass(env, "demo", at(T0, 4 * HOUR), TRACKING)).enqueued.delays).toBe(0);
    expect(await delays()).toHaveLength(2);
  });
});
