/**
 * Стабілізація перед запуском (пакет W): «завислі» накладні «Створюється». Запис creating фіксується до запиту до
 * перевізника; якщо процес загинув посередині (розгортання Render, перезапуск, збій), запис лишався creating, доки хтось
 * не натисне «Перевірити у перевізника». Тепер це робить завдання shipments.reconcile_stuck (лише лідер черги, кожні
 * 5 хв, записи старші за 10 хв) — тією самою звіркою лише читанням (reconcileShipment):
 * - перевізник створив накладну, процес не дочекався відповіді → знайдено за reference → «відновлено», без другого
 *   створення;
 * - запит не дійшов / пошук неавторитетний («не знайдено») / пошук не вдався → unknown → ручний розгляд;
 * - створення вимкнено (Nova Post без NOVA_POST_SHIPMENTS_ENABLED), перевізник не налаштований або не зареєстрований →
 *   БЕЗ жодного запиту до перевізника → unknown → ручний розгляд;
 * - свіжий запис (молодший за 10 хв) — не чіпається; накладна НІКОЛИ не створюється.
 * «Процес загинув» = обіцянка createShipment не завершується ніколи (як tests/ops/duplicates). Перевізник — вигаданий
 * (FakeCarrierBackend) або справжній адаптер Nova Post з підставним fetch, що лише рахує виклики. Мережі немає.
 * PGlite і PostgreSQL (TEST_DATABASE_URL). Дані вигадані (демо-замовлення).
 */
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { auditLog, issues, jobs, orders, shipmentEvents, shipments } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { NovaGlobalAdapter } from "~/integrations/carriers/nova-global";
import { NovaPostAdapter } from "~/integrations/carriers/nova-post/adapter.server";
import { NovaPostClient } from "~/integrations/carriers/nova-post/client.server";
import { NOVA_POST_CODE } from "~/integrations/carriers/nova-post/mapping";
import { createCarrierRegistry } from "~/integrations/carriers/registry";
import { CarrierError, type CarrierAdapter, type CarrierCapabilities, type CarrierRegistry, type CreateShipmentRequest } from "~/integrations/carriers/types";
import { runJobsOnce } from "~/modules/jobs/worker.server";
import {
  createShipmentJobHandlers,
  lookupOnlyCarriers,
  reconcileStuckCreatingShipments,
  scheduleStuckCreatingCheck,
  SHIPMENTS_JOB,
  STUCK_CREATING_INTERVAL_MS,
  STUCK_CREATING_MS,
  stuckLookupMode,
} from "~/modules/shipments/stuck-creating.server";
import { CARRIER_TIMEOUT_MS, createWaybill, STALE_CREATING_MS } from "~/modules/shipments/waybill.server";
import type { ServiceContext } from "~/server/types";
import { createTestEnv, OWNER, type TestEnv } from "../helpers";
import { giveRealWaybillData } from "../helpers/real-waybill-data";
import { validatePaidOrders } from "../stage7/bulk/helpers";
import { cloneOrders, FakeCarrierBackend, StrictCarrier, strictRegistry, waitFor } from "./duplicates/helpers";

const MIN = 60_000;

const CAPS: CarrierCapabilities = {
  rates: false,
  availability: false,
  createShipment: true,
  updateShipment: false,
  cancelShipment: true,
  documents: false,
  tracking: false,
  returns: false,
  findByReference: true,
  referenceLookupAuthoritative: false,
};

/** Адаптер-шпигун: рахує виклики; createShipment «зависає» (процес загинув посеред запиту). */
function spyAdapter(code: string, caps: Partial<CarrierCapabilities> = {}) {
  const createShipment = vi.fn((_req: CreateShipmentRequest) => new Promise<never>(() => {}));
  const findShipmentByReference = vi.fn(async (_reference: string) => ({ found: false as const, authoritative: false }));
  const cancelShipment = vi.fn(async (_waybill: string) => ({ cancelled: true }));
  const adapter: CarrierAdapter = {
    code,
    displayName: `Spy ${code}`,
    mode: "live",
    capabilities: { ...CAPS, ...caps },
    createShipment,
    findShipmentByReference,
    cancelShipment,
  };
  return { adapter, createShipment, findShipmentByReference, cancelShipment };
}

describe("stuck «creating» waybills: read-only reconcile job", () => {
  let env: TestEnv;
  let pool: string[] = [];
  const take = () => {
    const id = pool.shift();
    if (!id) throw new Error("no ready demo orders left");
    return id;
  };

  beforeAll(async () => {
    env = await createTestEnv();
    pool = await validatePaidOrders(env);
    if (pool.length < 10) pool.push(...(await cloneOrders(env, pool, 10 - pool.length)));
  }, 180_000);
  afterAll(async () => {
    await env?.close();
  });

  const db = () => env.handle.db;
  const ctxWith = (carriers: CarrierRegistry): ServiceContext => ({ ...env.ctx(SYSTEM_ACTOR), carriers });

  /** Натискання «Створити накладну», після якого процес «загинув» посеред запиту: запис creating лишається. */
  async function startStuck(orderId: string, adapter: CarrierAdapter) {
    // Справжній перевізник (mode "live") — лише справжні дані: коробка з габаритами й тарою, номер виробника.
    await giveRealWaybillData(env, orderId);
    void createWaybill({ ...env.ctx(OWNER), carriers: createCarrierRegistry([adapter], adapter.code) }, orderId, { source: "manual" }).catch(
      () => undefined,
    );
    let row: typeof shipments.$inferSelect | undefined;
    await waitFor(
      async () => {
        [row] = await db().select().from(shipments).where(and(eq(shipments.orderId, orderId), eq(shipments.status, "creating")));
        return Boolean(row);
      },
      10_000,
      "creating row",
    );
    return row!;
  }

  /** Минуло стільки хвилин після запису creating. */
  async function age(shipmentId: string, minutes: number) {
    await db().update(shipments).set({ updatedAt: new Date(Date.now() - minutes * MIN) }).where(eq(shipments.id, shipmentId));
  }

  const shipmentById = async (id: string) => (await db().select().from(shipments).where(eq(shipments.id, id)))[0]!;
  const orderById = async (id: string) => (await db().select().from(orders).where(eq(orders.id, id)))[0]!;
  const openIssues = async (orderId: string) =>
    (await db().select({ code: issues.code }).from(issues).where(and(eq(issues.orderId, orderId), eq(issues.status, "open")))).map((i) => i.code);
  const eventsOf = async (shipmentId: string) =>
    (await db().select({ type: shipmentEvents.type }).from(shipmentEvents).where(eq(shipmentEvents.shipmentId, shipmentId))).map((e) => e.type);
  const checkAudit = async (shipmentId: string) =>
    db()
      .select({ actorType: auditLog.actorType, details: auditLog.details })
      .from(auditLog)
      .where(and(eq(auditLog.action, "waybill.stuck_creating_checked"), eq(auditLog.entityId, shipmentId)));

  const summaryOf = (over: Partial<Awaited<ReturnType<typeof reconcileStuckCreatingShipments>>>) => ({
    checked: 1,
    recovered: 0,
    manualReview: 0,
    notCreated: 0,
    settled: 0,
    failed: 0,
    ...over,
  });

  it("safe age: far beyond any live carrier request (15 s) and the manual-button threshold", () => {
    expect(STUCK_CREATING_MS).toBeGreaterThanOrEqual(10 * MIN);
    expect(STUCK_CREATING_MS).toBeGreaterThanOrEqual(20 * CARRIER_TIMEOUT_MS);
    expect(STUCK_CREATING_MS).toBeGreaterThan(STALE_CREATING_MS);
    expect(STUCK_CREATING_INTERVAL_MS).toBe(5 * MIN);
  });

  it("the carrier created it, the process died before the answer: found by reference → created («recovered»), no second create", async () => {
    const backend = new FakeCarrierBackend();
    const orderId = take();
    const stuck = await startStuck(orderId, new StrictCarrier(backend, { afterCreate: () => "hang" }));
    await waitFor(() => backend.createCalls.length === 1, 10_000, "carrier create");
    await age(stuck.id, 11);

    const lookup = new StrictCarrier(backend);
    const create = vi.spyOn(lookup, "createShipment");
    const summary = await reconcileStuckCreatingShipments(ctxWith(strictRegistry(lookup)));
    expect(summary).toEqual(summaryOf({ recovered: 1 }));
    expect(create).not.toHaveBeenCalled();
    expect(backend.createCalls).toEqual([stuck.carrierReference]);
    expect(backend.lookupCalls).toEqual([stuck.carrierReference]);
    const row = await shipmentById(stuck.id);
    expect(row).toMatchObject({ status: "created", waybillNumber: backend.shipments[0]!.waybillNumber });
    expect((await orderById(orderId)).status).toBe("waybill_created");
    expect(await eventsOf(stuck.id)).toContain("recovered");
    expect(await checkAudit(stuck.id)).toEqual([
      { actorType: "system", details: { orderId, outcome: "recovered", lookup: "carrier", ageMinutes: 11 } },
    ]);
    // Повторний прохід: записів creating немає — нічого.
    expect(await reconcileStuckCreatingShipments(ctxWith(strictRegistry(lookup)))).toEqual(summaryOf({ checked: 0 }));
  });

  it("the request never reached the carrier: not found (non-authoritative) → unknown → manual review, no create", async () => {
    const backend = new FakeCarrierBackend();
    const orderId = take();
    const stuck = await startStuck(orderId, new StrictCarrier(backend, { beforeCreate: () => new Promise<void>(() => {}) }));
    await age(stuck.id, 11);

    const lookup = new StrictCarrier(backend);
    const create = vi.spyOn(lookup, "createShipment");
    const summary = await reconcileStuckCreatingShipments(ctxWith(strictRegistry(lookup)));
    expect(summary).toEqual(summaryOf({ manualReview: 1 }));
    expect(create).not.toHaveBeenCalled();
    expect(backend.createCalls).toHaveLength(0);
    expect(backend.lookupCalls).toEqual([stuck.carrierReference]);
    expect((await shipmentById(stuck.id)).status).toBe("unknown");
    expect(await openIssues(orderId)).toContain("CARRIER_RESULT_UNKNOWN");
    expect((await orderById(orderId)).automationPaused).toBe(true);
    expect(await eventsOf(stuck.id)).toContain("manual_review_required");
    expect(await checkAudit(stuck.id)).toEqual([
      { actorType: "system", details: { orderId, outcome: "unknown", lookup: "carrier", ageMinutes: 11 } },
    ]);
  });

  it("creation disabled (capabilities.createShipment = false): no carrier call at all → unknown → manual review", async () => {
    const orderId = take();
    const stuck = await startStuck(orderId, spyAdapter("spy").adapter);
    await age(stuck.id, 11);
    // Той самий перевізник, але створення вимкнено: пошук «знайшов» би, проте не викликається взагалі.
    const disabled = spyAdapter("spy", { createShipment: false });
    disabled.findShipmentByReference.mockImplementation(async () => {
      throw new Error("lookup must not be called while creation is disabled");
    });
    expect(stuckLookupMode(disabled.adapter)).toBe("creation_disabled");
    const summary = await reconcileStuckCreatingShipments(ctxWith(createCarrierRegistry([disabled.adapter], "spy")));
    expect(summary).toEqual(summaryOf({ manualReview: 1 }));
    expect(disabled.createShipment).not.toHaveBeenCalled();
    expect(disabled.findShipmentByReference).not.toHaveBeenCalled();
    expect(disabled.cancelShipment).not.toHaveBeenCalled();
    expect((await shipmentById(stuck.id)).status).toBe("unknown");
    expect(await openIssues(orderId)).toContain("CARRIER_RESULT_UNKNOWN");
    expect((await checkAudit(stuck.id))[0]?.details).toMatchObject({ outcome: "unknown", lookup: "creation_disabled" });
  });

  it("Nova Post without NOVA_POST_SHIPMENTS_ENABLED (real adapter): no network request → unknown → manual review", async () => {
    const orderId = take();
    const stuck = await startStuck(orderId, spyAdapter(NOVA_POST_CODE).adapter);
    await age(stuck.id, 11);
    const fetchSpy = vi.fn(async () => {
      throw new Error("network must not be used");
    });
    const settings = vi.fn(async () => {
      throw new Error("settings must not be loaded");
    });
    const novaPost = new NovaPostAdapter({
      client: new NovaPostClient({ apiKey: "not-a-real-key", baseUrl: "https://nova-post.invalid", fetch: fetchSpy }),
      settings,
      allowShipmentCreation: false,
    });
    const summary = await reconcileStuckCreatingShipments(ctxWith(createCarrierRegistry([novaPost, new NovaGlobalAdapter()], NOVA_POST_CODE)));
    expect(summary).toEqual(summaryOf({ manualReview: 1 }));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(settings).not.toHaveBeenCalled();
    expect((await shipmentById(stuck.id)).status).toBe("unknown");
    expect(await openIssues(orderId)).toContain("CARRIER_RESULT_UNKNOWN");
    expect((await checkAudit(stuck.id))[0]?.details).toMatchObject({ lookup: "creation_disabled" });
  });

  it("carrier not configured (Nova Global) or no longer registered: no carrier call → unknown", async () => {
    const [a, b] = [take(), take()];
    const stuckA = await startStuck(a, spyAdapter("nova_global").adapter);
    const stuckB = await startStuck(b, spyAdapter("retired_carrier").adapter);
    await age(stuckA.id, 12);
    await age(stuckB.id, 11);
    const novaGlobal = new NovaGlobalAdapter();
    const calls = [vi.spyOn(novaGlobal, "createShipment"), vi.spyOn(novaGlobal, "findShipmentByReference"), vi.spyOn(novaGlobal, "cancelShipment")];
    const summary = await reconcileStuckCreatingShipments(ctxWith(createCarrierRegistry([novaGlobal], "nova_global")));
    expect(summary).toEqual(summaryOf({ checked: 2, manualReview: 2 }));
    for (const spy of calls) expect(spy).not.toHaveBeenCalled();
    expect((await shipmentById(stuckA.id)).status).toBe("unknown");
    expect((await shipmentById(stuckB.id)).status).toBe("unknown");
    expect((await checkAudit(stuckA.id))[0]?.details).toMatchObject({ lookup: "creation_disabled" });
    expect((await checkAudit(stuckB.id))[0]?.details).toMatchObject({ lookup: "no_carrier" });
  });

  it("the lookup fails (carrier unavailable): unknown → manual review, never a create", async () => {
    const orderId = take();
    const stuck = await startStuck(orderId, spyAdapter("flaky").adapter);
    await age(stuck.id, 11);
    const flaky = spyAdapter("flaky");
    flaky.findShipmentByReference.mockImplementation(async () => {
      throw new CarrierError("unavailable", "flaky", "carrier down (test)");
    });
    const summary = await reconcileStuckCreatingShipments(ctxWith(createCarrierRegistry([flaky.adapter], "flaky")));
    expect(summary).toEqual(summaryOf({ manualReview: 1 }));
    expect(flaky.findShipmentByReference).toHaveBeenCalledTimes(1);
    expect(flaky.createShipment).not.toHaveBeenCalled();
    expect((await shipmentById(stuck.id)).status).toBe("unknown");
  });

  it("the read-only carrier wrapper refuses create and cancel without reaching the adapter", async () => {
    const live = spyAdapter("live");
    const off = spyAdapter("off", { createShipment: false });
    const wrapped = lookupOnlyCarriers(createCarrierRegistry([live.adapter, off.adapter], "live"));
    const w = wrapped.get("live")!;
    expect(wrapped.getDefault()?.code).toBe("live");
    expect(w.capabilities).toMatchObject({ createShipment: false, cancelShipment: false, updateShipment: false, findByReference: true });
    await expect(w.createShipment({} as CreateShipmentRequest)).rejects.toMatchObject({ kind: "not_supported" });
    await expect(w.cancelShipment("WB1")).rejects.toMatchObject({ kind: "not_supported" });
    expect(await w.findShipmentByReference("REF-1")).toEqual({ found: false, authoritative: false });
    expect(live.createShipment).not.toHaveBeenCalled();
    expect(live.cancelShipment).not.toHaveBeenCalled();
    expect(live.findShipmentByReference).toHaveBeenCalledTimes(1);
    const o = wrapped.get("off")!;
    expect(o.capabilities.findByReference).toBe(false);
    await expect(o.findShipmentByReference("REF-2")).rejects.toBeInstanceOf(CarrierError);
    expect(off.findShipmentByReference).not.toHaveBeenCalled();
  });

  it("the job: runs as the system through the queue, re-schedules itself once, leaves fresh «creating» records alone", async () => {
    const backend = new FakeCarrierBackend();
    const [oldId, freshId] = [take(), take()];
    const old = await startStuck(oldId, new StrictCarrier(backend, { afterCreate: () => "hang" }));
    const fresh = await startStuck(freshId, new StrictCarrier(backend, { afterCreate: () => "hang" }));
    await waitFor(() => backend.createCalls.length === 2, 10_000, "carrier creates");
    await age(old.id, 11);
    await age(fresh.id, 5); // старше за 2 хв (кнопка вже звірила б), але молодше за 10 хв — завдання не чіпає

    expect(await scheduleStuckCreatingCheck(db(), { delayMs: 0 })).toBe(true);
    expect(await scheduleStuckCreatingCheck(db(), { delayMs: 0 })).toBe(false); // одне очікуване завдання
    const lookup = new StrictCarrier(backend);
    const handlers = createShipmentJobHandlers({ db: db(), serviceContext: () => ({ ...env.ctx(OWNER), carriers: strictRegistry(lookup) }) });
    const before = Date.now();
    expect(await runJobsOnce(db(), handlers, { workerId: "w-test" })).toBe(1);

    expect((await shipmentById(old.id)).status).toBe("created");
    expect((await shipmentById(fresh.id)).status).toBe("creating");
    expect(backend.createCalls).toHaveLength(2);
    expect(backend.lookupCalls).toEqual([old.carrierReference]);
    expect((await checkAudit(old.id))[0]).toMatchObject({ actorType: "system", details: { outcome: "recovered" } });
    expect(await checkAudit(fresh.id)).toEqual([]);

    const chain = await db()
      .select({ status: jobs.status, runAt: jobs.runAt })
      .from(jobs)
      .where(eq(jobs.type, SHIPMENTS_JOB.reconcileStuck));
    expect(chain.map((j) => j.status).sort()).toEqual(["queued", "succeeded"]);
    const next = chain.find((j) => j.status === "queued")!;
    expect(next.runAt.getTime()).toBeGreaterThanOrEqual(before + STUCK_CREATING_INTERVAL_MS - 1_000);
    expect(next.runAt.getTime()).toBeLessThanOrEqual(Date.now() + STUCK_CREATING_INTERVAL_MS + 1_000);
    const stillActive = await db()
      .select({ id: shipments.id })
      .from(shipments)
      .where(and(inArray(shipments.id, [old.id, fresh.id]), inArray(shipments.status, ["creating", "created"])));
    expect(stillActive).toHaveLength(2);
  });
});
