/**
 * Захист від другої накладної (shipments/external-waybills.server.ts) на СПРАВЖНЬОМУ PostgreSQL (лише з TEST_DATABASE_URL),
 * два екземпляри сервера з однією базою (другий пул з'єднань). Накладні рахуються НА БОЦІ ПЕРЕВІЗНИКА (helpers.ts):
 * - паралельні створення одного замовлення → одна накладна (і зі справжнім перевізником та читанням кабінету);
 * - чужа накладна є → жодного виклику перевізника; рішення власника, натиснуте двічі, записано один раз → одна нова накладна;
 * - номер приходить зі СПРАВЖНЬОЇ синхронізації замовлення (finance.sync_order), поки накладна створюється: синхронізація
 *   взяла замовлення першою → створення чекає й відмовляє; рішення вже ухвалено, триває виклик перевізника → завадити не
 *   можна, але лишаються подія, аудит і заборона наступної накладної.
 * Дані вигадані, мережі немає (GET /shipments — підмінений fetch).
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { auditLog, orderChanges, orderExternalWaybills, orders, shipmentEvents, shipments } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { resetEnvCache } from "~/lib/env.server";
import { runFinanceOrderSync } from "~/modules/finance-sync/sync-order.server";
import { lockFinanceOrder } from "~/modules/finance/core/locks.server";
import { recordExternalWaybills } from "~/modules/finance/core/waybills.server";
import { CABINET_FRESH_MS, acceptExternalWaybills } from "~/modules/shipments/external-waybills.server";
import { cancelWaybill, createWaybill, type CreateWaybillResult } from "~/modules/shipments/waybill.server";
import type { ServiceContext } from "~/server/types";
import { OWNER, createTestEnv, type TestEnv } from "../../helpers";
import { giveRealWaybillData, readCabinet } from "../../helpers/real-waybill-data";
import { SHOP, fakeFinanceAdmin, g2Fixture } from "../../stage6/fixtures/shopify-finance";
import { validatePaidOrders } from "../../stage7/bulk/helpers";
import { FakeCarrierBackend, PG, StrictCarrier, cloneOrders, latch, openSecondInstance, rowsOf, sleep, strictRegistry, waitFor } from "./helpers";

describe.skipIf(!PG)("a waybill made outside the app on PostgreSQL (two instances)", () => {
  let env: TestEnv;
  let second: DatabaseHandle;
  let pool: string[] = [];
  const take = () => pool.shift()!;
  /** Екземпляр A (основний пул) / B (другий пул). */
  const ctx = (carrier: StrictCarrier, instance: "A" | "B" = "A", over: Partial<ServiceContext> = {}): ServiceContext => ({
    ...env.ctx(OWNER),
    ...(instance === "B" ? { db: second.db } : {}),
    carriers: strictRegistry(carrier),
    ...over,
  });
  const activeOf = (id: string) =>
    env.handle.db.select().from(shipments).where(and(eq(shipments.orderId, id), inArray(shipments.status, ["creating", "created", "unknown"])));
  /** Скільки запитів цієї бази чекають на блокування. */
  const waiting = async () =>
    Number(rowsOf<{ n: number }>(await env.handle.db.execute(sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`))[0]!.n);
  const onlyOneCreated = (results: CreateWaybillResult[]) => {
    expect(results.filter((r) => r.kind === "created")).toHaveLength(1);
    for (const r of results.filter((x) => x.kind !== "created")) {
      expect(r.kind === "already_exists" || (r.kind === "blocked" && r.reason === "in_progress"), JSON.stringify(r)).toBe(true);
    }
  };
  /** Замовлення Shopify, у виконання якого інший застосунок записав номер відстеження, — і його справжня синхронізація. */
  async function shopifySync(orderId: string, gid: string, number: string) {
    await env.handle.db.update(orders).set({ shopifyOrderId: gid }).where(eq(orders.id, orderId));
    const fixture = g2Fixture(gid);
    fixture.finance.fulfillments = [{ trackingInfo: [{ number }] }] as never;
    const { admin } = fakeFinanceAdmin(new Map([[gid, fixture]]));
    return () => runFinanceOrderSync({ db: second.db, admin }, { shop: SHOP, orderGid: gid });
  }

  beforeAll(async () => {
    env = await createTestEnv();
    second = await openSecondInstance(env);
    pool = await cloneOrders(env, await validatePaidOrders(env), 6);
  }, 180_000);
  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetEnvCache();
    await second?.close();
    await env?.close();
  });

  it("live carrier, an old cabinet snapshot, both instances at once → one waybill, each instance reads the cabinet at most once", async () => {
    const id = take();
    await giveRealWaybillData(env, id);
    vi.stubEnv("NOVA_POSHTA_API_KEY", "test-key");
    resetEnvCache();
    let reads = 0;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      expect(init?.method ?? "GET").toBe("GET");
      const list = new URL(url).pathname.endsWith("/shipments");
      if (list) {
        reads += 1;
        await sleep(100);
      }
      return new Response(JSON.stringify(list ? { current_page: 1, last_page: 1, total: 0, items: [] } : { jwt: "eyJa.eyJb.sig" }), { status: 200 });
    });
    const backend = new FakeCarrierBackend();
    const live = () => new StrictCarrier(backend, { beforeCreate: () => sleep(200) }, "live");
    const production = { mode: "production" as const };
    await readCabinet(ctx(live(), "A", production), { readAt: new Date(Date.now() - CABINET_FRESH_MS - 60_000).toISOString() });
    onlyOneCreated(await Promise.all((["A", "B", "A", "B"] as const).map((i) => createWaybill(ctx(live(), i, production), id))));
    expect(backend.createCalls).toHaveLength(1);
    expect(await activeOf(id)).toHaveLength(1);
    expect(reads).toBeGreaterThanOrEqual(1);
    expect(reads).toBeLessThanOrEqual(2);
  });

  it("parallel creations with a waybill made elsewhere → no carrier call; the owner presses «allow» twice → one decision → one waybill", async () => {
    const id = take();
    const backend = new FakeCarrierBackend();
    const carrier = () => new StrictCarrier(backend, { beforeCreate: () => sleep(200) });
    const number = "20450000005001";
    await env.handle.db.transaction((tx) => recordExternalWaybills(tx, SYSTEM_ACTOR, { orderId: id, source: "shopify_fulfillment", numbers: [{ number }] }));
    const create = () => Promise.all((["A", "B", "A", "B"] as const).map((i) => createWaybill(ctx(carrier(), i), id)));
    for (const r of await create()) expect(r).toMatchObject({ kind: "blocked", reason: "external_waybill_exists" });
    expect(backend.createCalls).toEqual([]);

    const decide = (i: "A" | "B") => acceptExternalWaybills(ctx(carrier(), i), id, { numbers: [number], reason: "Потрібні дві посилки" });
    expect((await Promise.all([decide("A"), decide("B")])).map((r) => r.kind).sort()).toEqual(["accepted", "not_needed"]);
    expect(await env.handle.db.select().from(orderChanges).where(and(eq(orderChanges.orderId, id), eq(orderChanges.field, "waybill.external")))).toHaveLength(1);
    onlyOneCreated(await create());
    expect(backend.createCalls).toHaveLength(1);
  });

  it("the Shopify sync holds the order first → the creation waits, sees the number and refuses", async () => {
    const id = take();
    const backend = new FakeCarrierBackend();
    const sync = await shopifySync(id, "gid://shopify/Order/970001", "20450000005002");
    // Синхронізація бере рядок замовлення й зупиняється на фінансовому блокуванні: номера в базі ще немає.
    const holding = latch();
    const release = latch();
    const blocker = env.handle.db.transaction(async (tx) => {
      await lockFinanceOrder(tx, id);
      holding.open();
      await release.wait();
    });
    await holding.wait();
    const synced = sync();
    await waitFor(async () => (await waiting()) >= 1, 10_000, "the sync owns the order row");
    const created = createWaybill(ctx(new StrictCarrier(backend)), id);
    await waitFor(async () => (await waiting()) >= 2, 10_000, "the creation waits for the order row");
    expect(await env.handle.db.select().from(orderExternalWaybills).where(eq(orderExternalWaybills.orderId, id))).toEqual([]);
    release.open();
    await blocker;
    expect(await synced).toMatchObject({ status: "synced", externalWaybills: { inserted: 1 } });
    expect(await created).toEqual({ kind: "blocked", reason: "external_waybill_exists", params: { numbers: "••••5002" } });
    expect(backend.createCalls).toEqual([]);
    expect(await activeOf(id)).toEqual([]);
  });

  it("the number arrives while the carrier is already creating → one waybill of the app, a trace, and no next one", async () => {
    const id = take();
    const backend = new FakeCarrierBackend();
    const sync = await shopifySync(id, "gid://shopify/Order/970002", "20450000005003");
    const started = latch();
    const answer = latch();
    const slow = new StrictCarrier(backend, {
      beforeCreate: async () => {
        started.open();
        await answer.wait();
      },
    });
    const creating = createWaybill(ctx(slow), id);
    await started.wait();
    // Виклик перевізника не тримає рядка замовлення: синхронізація проходить одразу.
    expect(await sync()).toMatchObject({ status: "synced", externalWaybills: { inserted: 1 } });
    answer.open();
    const result = await creating;
    if (result.kind !== "created") throw new Error(JSON.stringify(result));
    const events = await env.handle.db.select().from(shipmentEvents).where(eq(shipmentEvents.shipmentId, result.shipment.id));
    expect(events.find((e) => e.type === "external_waybill_found")?.data).toEqual({ count: 1 });
    expect(await env.handle.db.select().from(auditLog).where(and(eq(auditLog.action, "waybill.external_found"), eq(auditLog.entityId, result.shipment.id)))).toHaveLength(1);
    await cancelWaybill(ctx(new StrictCarrier(backend)), result.shipment.id);
    expect(await createWaybill(ctx(new StrictCarrier(backend), "B"), id)).toMatchObject({ kind: "blocked", reason: "external_waybill_exists" });
    expect(backend.createCalls).toHaveLength(1);
  });
});
