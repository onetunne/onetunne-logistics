/**
 * Дублікати накладних на СПРАВЖНЬОМУ PostgreSQL (лише з TEST_DATABASE_URL; PGlite — одне з'єднання, гонок немає) в умовах
 * Render: два екземпляри сервера з однією базою (другий пул з'єднань), процес може загинути посеред виклику перевізника.
 * Перевізник — суворий вигаданий (helpers.ts): НЕ ідемпотентний за reference, пошук за reference неавторитетний (як Nova
 * Post); тестовий перевізник демо маскував би повторне створення. Кожна перевірка рахує накладні НА БОЦІ ПЕРЕВІЗНИКА.
 *
 * - подвійний клік / дві вкладки / два екземпляри → один виклик створення на замовлення;
 * - тайм-аут після того, як перевізник створив накладну → звірка за reference («відновлено»); пошук не бачить → ручний
 *   розгляд, і жоден наступний клік (з будь-якого екземпляра) не створює другу;
 * - «Підтвердити» в Telegram двічі (два пристрої) і власником та працівником одночасно → один виклик;
 * - «Переоформити» паралельно зі «Скасувати накладну» → щонайбільше одна нова накладна, перевізник і застосунок узгоджені;
 * - «Переоформити» / «Створити накладну» паралельно зі «Скасувати замовлення» (менеджер або скасування в Shopify) → ніколи
 *   скасоване замовлення з живою накладною (регресія: повторна перевірка активної накладної під блокуванням замовлення);
 * - дві масові операції (сторінка + бот, різні екземпляри) → одна в черзі; процес загинув посеред виклику перевізника в
 *   завданні масової операції → новий екземпляр перехоплює завдання (STALE_LOCK_MS) → «відновлено» звіркою, без другої
 *   накладної; клік у перші 2 хв — «створюється»; «зомбі» старого процесу, що прокинувся, нічого не дублює.
 * Дані вигадані (демо-замовлення).
 */
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { bulkOperationItems, bulkOperations, issues, jobs, orders, shipments } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { DomainError } from "~/lib/errors";
import { confirmBulkOperation, previewBulkOperation } from "~/modules/bulk-operations/operations.server";
import { createBulkJobHandlers } from "~/modules/bulk-operations/jobs.server";
import { claimJob } from "~/modules/jobs/queue.server";
import { runJobsOnce } from "~/modules/jobs/worker.server";
import { reissueWaybill } from "~/modules/shipments/reissue.server";
import { cancelOrder, cancelWaybillDetailed, createWaybill, type CreateWaybillResult } from "~/modules/shipments/waybill.server";
import type { ServiceContext } from "~/server/types";
import { OWNER, createTestEnv, type TestEnv } from "../../helpers";
import { DEMO_OWNER, DEMO_STAFF, validatePaidOrders } from "../../stage7/bulk/helpers";
import { harness, type BotChat, type OrdersHarness } from "../../stage8/orders/helpers";
import { FakeCarrierBackend, PG, StrictCarrier, cloneOrders, latch, openSecondInstance, rowsOf, sleep, strictRegistry, waitFor, type StrictHooks } from "./helpers";

const ACTIVE = ["creating", "created", "unknown"] as const;

describe.skipIf(!PG)("waybills on PostgreSQL: one carrier waybill per order (two instances, restarts)", () => {
  let env: TestEnv;
  let second: DatabaseHandle;
  /** Перевірені (awaiting_review) демо-замовлення без накладної; кожен тест бере свої. */
  let pool: string[] = [];
  const take = (n: number) => {
    expect(pool.length, "ready demo orders left").toBeGreaterThanOrEqual(n);
    return pool.splice(0, n);
  };

  beforeAll(async () => {
    env = await createTestEnv();
    second = await openSecondInstance(env);
    pool = await validatePaidOrders(env);
    // Демо-набір невеликий — копії перевірених замовлень (ті самі вигадані дані) до 16 готових.
    if (pool.length < 16) pool.push(...(await cloneOrders(env, pool, 16 - pool.length)));
  }, 180_000);
  afterAll(async () => {
    await second?.close();
    await env?.close();
  });

  /** Екземпляр A (основний пул) / B (другий пул) з адаптером до спільного «сервера перевізника». */
  const ctxA = (carrier: StrictCarrier, actor = OWNER): ServiceContext => ({ ...env.ctx(actor), carriers: strictRegistry(carrier) });
  const ctxB = (carrier: StrictCarrier, actor = OWNER): ServiceContext => ({ ...env.ctx(actor), db: second.db, carriers: strictRegistry(carrier) });
  const carrier = (backend: FakeCarrierBackend, hooks: StrictHooks = {}) => new StrictCarrier(backend, hooks);

  const numberOf = async (id: string) => (await env.handle.db.select({ n: orders.orderNumber }).from(orders).where(eq(orders.id, id)))[0]!.n;
  const orderRow = async (id: string) => (await env.handle.db.select().from(orders).where(eq(orders.id, id)))[0]!;
  const activeOf = (id: string) => env.handle.db.select().from(shipments).where(and(eq(shipments.orderId, id), inArray(shipments.status, [...ACTIVE])));
  const settle = <T>(p: Promise<T>) => p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));

  it("double click / two tabs / two instances: 6 simultaneous «Create waybill» per order → exactly one carrier call per order", async () => {
    const backend = new FakeCarrierBackend();
    const slow = () => carrier(backend, { beforeCreate: () => sleep(250) });
    const ids = take(2);
    const results = await Promise.all(
      ids.flatMap((id) => Array.from({ length: 6 }, (_, i) => createWaybill((i % 2 ? ctxB : ctxA)(slow()), id, { source: "manual" }).then((r) => ({ id, r })))),
    );
    for (const id of ids) {
      const mine = results.filter((x) => x.id === id).map((x) => x.r);
      expect(mine.filter((r) => r.kind === "created")).toHaveLength(1);
      for (const r of mine.filter((x) => x.kind !== "created")) {
        expect(r.kind === "already_exists" || (r.kind === "blocked" && r.reason === "in_progress"), JSON.stringify(r)).toBe(true);
      }
      expect(backend.createdFor(await numberOf(id))).toBe(1);
      expect(await activeOf(id)).toHaveLength(1);
    }
    expect(backend.createCalls).toHaveLength(2);
  });

  it("carrier timeout AFTER the carrier created the waybill → reconciled by reference («recovered»); later clicks → «already exists»", async () => {
    const backend = new FakeCarrierBackend();
    const [id] = take(1);
    const first = await createWaybill(ctxA(carrier(backend, { afterCreate: () => "timeout" })), id!, { source: "manual" });
    expect(first.kind).toBe("recovered");
    const again = await Promise.all([0, 1, 2, 3].map((i) => createWaybill((i % 2 ? ctxB : ctxA)(carrier(backend)), id!, { source: "manual" })));
    expect(again.map((r) => r.kind)).toEqual(["already_exists", "already_exists", "already_exists", "already_exists"]);
    expect(backend.createCalls).toHaveLength(1);
    expect(backend.lookupCalls).toHaveLength(1);
    const [active] = await activeOf(id!);
    expect(active).toMatchObject({ status: "created", waybillNumber: backend.shipments[0]!.waybillNumber });
  });

  it("timeout and the (non-authoritative) lookup cannot see it → manual review; clicks from both instances never create a second one", async () => {
    const backend = new FakeCarrierBackend();
    backend.lookupVisible = false;
    const [id] = take(1);
    const first = await createWaybill(ctxA(carrier(backend, { afterCreate: () => "timeout" })), id!, { source: "manual" });
    expect(first.kind).toBe("unknown");
    expect(await activeOf(id!)).toEqual([expect.objectContaining({ status: "unknown" })]);
    expect((await orderRow(id!)).automationPaused).toBe(true);
    const open = await env.handle.db.select().from(issues).where(and(eq(issues.orderId, id!), eq(issues.code, "CARRIER_RESULT_UNKNOWN"), eq(issues.status, "open")));
    expect(open).toHaveLength(1);

    // Менеджер у двох вкладках, автоматизація й масова дія — лише повторна звірка, НІКОЛИ нове створення наосліп.
    const retries = await Promise.all(
      (["manual", "manual", "bulk", "automation"] as const).map((source, i) => createWaybill((i % 2 ? ctxB : ctxA)(carrier(backend)), id!, { source })),
    );
    for (const r of retries) expect(r.kind).toBe("unknown");
    expect(backend.createCalls).toHaveLength(1);

    // Перевізник нарешті «бачить» накладну → наступна звірка прив'язує ту саму (без другої).
    backend.lookupVisible = true;
    expect((await createWaybill(ctxB(carrier(backend)), id!, { source: "manual" })).kind).toBe("recovered");
    expect(backend.createCalls).toHaveLength(1);
    expect(await activeOf(id!)).toEqual([expect.objectContaining({ status: "created", waybillNumber: backend.shipments[0]!.waybillNumber })]);
  });

  it("Telegram: «Confirm» pressed twice (two devices, two instances) and the staff's own confirmation at the same moment → one carrier call", async () => {
    const backend = new FakeCarrierBackend();
    const carriers = (c: StrictCarrier) => strictRegistry(c);
    const hA: OrdersHarness = harness(env, { carriers: carriers(carrier(backend, { beforeCreate: () => sleep(200) })) });
    const envB: TestEnv = { ...env, handle: { ...env.handle, db: second.db }, ctx: (a) => ({ ...env.ctx(a), db: second.db }) };
    const hB: OrdersHarness = harness(envB, { carriers: carriers(carrier(backend, { beforeCreate: () => sleep(200) })), time: hA.time });
    const ownerA: BotChat = await hA.link(DEMO_OWNER, "sim-dup-owner");
    const staffA: BotChat = await hA.link(DEMO_STAFF, "sim-dup-staff");
    const ownerB = hB.chat("sim-dup-owner");
    const staffB = hB.chat("sim-dup-staff");
    const [id] = take(1);
    const yesOf = async (chat: BotChat) => {
      await chat.tap(`w:new:${id}`, null);
      const m = await chat.last();
      const data = m.buttons.flat().find((b) => b.callback?.startsWith("cf:y:"))?.callback;
      expect(data).toBeDefined();
      return { data: data!, messageId: m.messageId };
    };
    const owner = await yesOf(ownerA);
    const staff = await yesOf(staffA);
    const results = await Promise.all([ownerA.tap(owner.data, owner.messageId), ownerB.tap(owner.data, owner.messageId), staffB.tap(staff.data, staff.messageId)]);
    expect(results.map((r) => r.outcome).filter((o) => o === "confirmed")).toHaveLength(2); // власник — один раз, працівник — один раз
    expect(backend.createCalls).toHaveLength(1);
    expect(backend.createdFor(await numberOf(id!))).toBe(1);
    expect(await activeOf(id!)).toEqual([expect.objectContaining({ status: "created" })]);
  });

  it("«Reissue» racing «Cancel waybill» (two managers, two instances) → at most one new waybill; the carrier and the app agree", async () => {
    for (const id of take(2)) {
      const backend = new FakeCarrierBackend();
      const created = await createWaybill(ctxA(carrier(backend)), id, { source: "manual" });
      expect(created.kind).toBe("created");
      const shipmentId = (created as Extract<CreateWaybillResult, { kind: "created" }>).shipment.id;
      const slowCancel = () => carrier(backend, { beforeCancel: () => sleep(150) });
      const [reissue, cancel] = await Promise.all([
        settle(reissueWaybill(ctxA(slowCancel()), shipmentId, { trigger: "telegram" })),
        settle(cancelWaybillDetailed(ctxB(slowCancel()), shipmentId, { purpose: "correction" })),
      ]);
      expect(reissue.ok || cancel.ok).toBe(true);
      const number = await numberOf(id);
      const active = await activeOf(id);
      expect(active.length).toBeLessThanOrEqual(1);
      expect(backend.createdFor(number)).toBeLessThanOrEqual(2); // стара + щонайбільше одна нова
      // Жодної «загубленої» накладної у перевізника: активні там = активні в застосунку.
      expect(backend.activeOf(number).map((s) => s.waybillNumber)).toEqual(active.map((s) => s.waybillNumber));
      const status = (await orderRow(id)).status;
      expect(status).toBe(active.length === 1 ? "waybill_created" : "awaiting_review");
    }
  });

  it("«Reissue» racing «Cancel order» → never a cancelled order with a live waybill (regression: re-check under the order lock)", async () => {
    const backend = new FakeCarrierBackend();
    const [id] = take(1);
    const created = await createWaybill(ctxA(carrier(backend)), id!, { source: "manual" });
    expect(created.kind).toBe("created");
    const oldId = (created as Extract<CreateWaybillResult, { kind: "created" }>).shipment.id;

    // Переплетення: «Переоформити» (екземпляр A) скасовує стару накладну у перевізника; тим часом «Скасувати замовлення»
    // (екземпляр B — менеджер або скасування в Shopify) читає стару як активну й теж скасовує її у перевізника; A встигає
    // перевести стару в «скасовано» й почати НОВУ накладну, поки B ще чекає відповіді перевізника.
    const reissueCancelStarted = latch();
    const orderCancelStarted = latch();
    const createStarted = latch();
    const orderCancelSettled = latch();
    const reissueCarrier = carrier(backend, {
      beforeCancel: async () => {
        reissueCancelStarted.open();
        await orderCancelStarted.wait();
      },
      beforeCreate: async () => {
        createStarted.open();
        await orderCancelSettled.wait();
      },
    });
    const orderCarrier = carrier(backend, {
      beforeCancel: async () => {
        orderCancelStarted.open();
        await createStarted.wait();
      },
    });
    const reissue = settle(reissueWaybill(ctxA(reissueCarrier), oldId, { trigger: "order_page" }));
    await reissueCancelStarted.wait();
    const cancel = settle(cancelOrder(ctxB(orderCarrier), id!)).finally(() => orderCancelSettled.open());
    const [r, c] = await Promise.all([reissue, cancel]);

    const number = await numberOf(id!);
    const order = await orderRow(id!);
    const active = await activeOf(id!);
    const live = backend.activeOf(number);
    expect(order.status === "cancelled" && (active.length > 0 || live.length > 0), `order ${order.status}, active ${active.length}, live at carrier ${live.length}`).toBe(false);
    // Нова накладна вже створюється — скасування замовлення відмовляє з поясненням (рішення менеджера), нічого не губиться.
    expect(c.ok).toBe(false);
    expect(!c.ok && c.error instanceof DomainError && c.error.code).toBe("waybill.resolveFirst");
    expect(r).toMatchObject({ ok: true, value: { kind: "reissued" } });
    expect(order.status).toBe("waybill_created");
    expect(active.map((s) => s.waybillNumber)).toEqual(live.map((s) => s.waybillNumber));
    expect(backend.createdFor(number)).toBe(2);
  });

  it("«Create waybill» racing «Cancel order» (a Shopify cancellation during automation / bulk) → never a cancelled order with a live waybill (regression)", async () => {
    const backend = new FakeCarrierBackend();
    const [id] = take(1);
    const cancelSettled = latch();
    const createCarrier = carrier(backend, { beforeCreate: () => cancelSettled.wait() });
    const dbName = rowsOf<{ name: string }>(await env.handle.db.execute(sql`select current_database() as name`))[0]!.name;
    const waitingOnLocks = async () =>
      Number(rowsOf<{ n: number }>(await env.handle.db.execute(sql`select count(*)::int as n from pg_stat_activity where datname = ${dbName} and wait_event_type = 'Lock'`))[0]!.n);

    // Рядок замовлення тимчасово заблоковано (інша транзакція): «Створити накладну» стає в чергу першою, «Скасувати
    // замовлення» — другою, ПІСЛЯ своєї попередньої перевірки (накладної ще немає). Черга блокувань PostgreSQL — FIFO.
    const holding = latch();
    const release = latch();
    const blocker = env.handle.db.transaction(async (tx) => {
      await tx.execute(sql`select id from ${orders} where id = ${id!} for update`);
      holding.open();
      await release.wait();
    });
    await holding.wait();
    const create = settle(createWaybill(ctxA(createCarrier), id!, { source: "manual" }));
    await waitFor(async () => (await waitingOnLocks()) >= 1, 10_000, "create waits on the order row");
    const cancel = settle(cancelOrder({ ...ctxB(carrier(backend)), actor: SYSTEM_ACTOR }, id!)).finally(() => cancelSettled.open());
    await waitFor(async () => (await waitingOnLocks()) >= 2, 10_000, "cancel waits on the order row");
    release.open();
    await blocker;
    const [w, c] = await Promise.all([create, cancel]);

    const number = await numberOf(id!);
    const order = await orderRow(id!);
    const active = await activeOf(id!);
    const live = backend.activeOf(number);
    expect(order.status === "cancelled" && (active.length > 0 || live.length > 0), `order ${order.status}, active ${active.length}, live at carrier ${live.length}`).toBe(false);
    expect(c.ok).toBe(false);
    expect(!c.ok && c.error instanceof DomainError && c.error.code).toBe("waybill.resolveFirst");
    expect(w).toMatchObject({ ok: true, value: { kind: "created" } });
    expect(order.status).toBe("waybill_created");
    expect(backend.createdFor(number)).toBe(1);
  });

  it("two bulk operations (page + bot, two instances) → one queued; the instance dies mid carrier call → the new instance re-claims the job and recovers, no second waybill", async () => {
    const backend = new FakeCarrierBackend();
    const prodCtx = (db: DatabaseHandle["db"]) => ({ ...env.ctx(DEMO_OWNER), db, mode: "production" as const, carriers: strictRegistry(carrier(backend)) });
    const a = await previewBulkOperation(prodCtx(env.handle.db), { kind: "waybills.create", filter: {} });
    const b = await previewBulkOperation(prodCtx(second.db), { kind: "waybills.create", filter: {} });
    expect(a.operationId && b.operationId).toBeTruthy();
    const [ra, rb] = await Promise.all([
      confirmBulkOperation(prodCtx(env.handle.db), { operationId: a.operationId!, idsSha256: a.idsSha256!, version: 1 }),
      confirmBulkOperation(prodCtx(second.db), { operationId: b.operationId!, idsSha256: b.idsSha256!, version: 1 }),
    ]);
    expect([ra, rb].filter((r) => r.ok)).toHaveLength(1);
    expect([ra, rb].find((r) => !r.ok)).toEqual({ ok: false, reason: "busy" });
    const opId = ra.ok ? a.operationId! : b.operationId!;
    const items = await env.handle.db.select().from(bulkOperationItems).where(eq(bulkOperationItems.operationId, opId)).orderBy(bulkOperationItems.seq);
    expect(items.length).toBeGreaterThanOrEqual(2);
    const itemIds = items.map((i) => i.orderId);
    pool = pool.filter((id) => !itemIds.includes(id));

    // Старий екземпляр захопив завдання й загинув посеред виклику перевізника для першого елемента: запис «creating»
    // збережено, перевізник накладну СТВОРИВ, відповідь не оброблено (процес зупинено під час розгортання).
    await env.handle.db.delete(jobs).where(ne(jobs.type, "bulk.operation"));
    const job = await claimJob(env.handle.db, "w-old-instance");
    expect(job).toMatchObject({ type: "bulk.operation", status: "running", attempts: 1 });
    const wake = latch();
    const hungCarrier = carrier(backend, {
      afterCreate: async (): Promise<"ok"> => {
        await wake.wait();
        return "ok";
      },
    });
    const zombie = createWaybill({ ...env.ctx(DEMO_OWNER), carriers: strictRegistry(hungCarrier) }, items[0]!.orderId, { source: "bulk" });
    await waitFor(() => backend.createCalls.length === 1, 10_000, "the old instance reached the carrier");

    // Перші 2 хв: клік менеджера з нового екземпляра — «накладна створюється», без виклику перевізника.
    const early = await createWaybill(ctxB(carrier(backend)), items[0]!.orderId, { source: "manual" });
    expect(early).toEqual({ kind: "blocked", reason: "in_progress" });
    expect(backend.createCalls).toHaveLength(1);

    // Минуло > 10 хв (STALE_LOCK_MS) — завдання «зависле»; запис «creating» старший за 2 хв (STALE_CREATING_MS).
    await env.handle.db.execute(sql`update ${jobs} set locked_at = now() - interval '11 minutes' where id = ${job!.id}`);
    await env.handle.db.execute(sql`update ${shipments} set updated_at = now() - interval '3 minutes' where order_id = ${items[0]!.orderId} and status = 'creating'`);

    // Новий екземпляр (другий пул) перехоплює завдання й обробляє операцію; тим часом менеджер на сторінці (екземпляр A)
    // клікає «Створити накладну» для тих самих замовлень.
    const demoB: ServiceContext = { ...env.ctx(DEMO_OWNER), db: second.db, carriers: strictRegistry(carrier(backend, { beforeCreate: () => sleep(20) })) };
    const handlersB = createBulkJobHandlers({ db: second.db, serviceContext: () => demoB });
    const clicks = Promise.all(itemIds.map((id) => createWaybill(ctxA(carrier(backend, { beforeCreate: () => sleep(20) })), id, { source: "manual" })));
    const processed = await runJobsOnce(second.db, handlersB, { workerId: "w-new-instance" });
    await clicks;
    expect(processed).toBeGreaterThanOrEqual(1);
    // Залишок (за наявності) — наступними завданнями того самого ланцюжка.
    while ((await env.handle.db.select().from(jobs).where(and(eq(jobs.type, "bulk.operation"), eq(jobs.status, "queued")))).length > 0) {
      await env.handle.db.execute(sql`update ${jobs} set run_at = now() where type = 'bulk.operation' and status = 'queued'`);
      await runJobsOnce(second.db, handlersB, { workerId: "w-new-instance" });
    }
    const [op] = await env.handle.db.select().from(bulkOperations).where(eq(bulkOperations.id, opId));
    // Елемент, який саме створював клік менеджера, — «створюється» (пропущено), не дублікат.
    expect(["completed", "completed_with_errors"]).toContain(op?.status);
    const [reclaimed] = await env.handle.db.select().from(jobs).where(eq(jobs.id, job!.id));
    expect(reclaimed).toMatchObject({ status: "succeeded", attempts: 2 });

    for (const id of itemIds) {
      expect(backend.createdFor(await numberOf(id)), `carrier waybills for ${await numberOf(id)}`).toBe(1);
      expect(await activeOf(id)).toEqual([expect.objectContaining({ status: "created" })]);
    }
    const [firstShipment] = await activeOf(items[0]!.orderId);
    expect(firstShipment!.waybillNumber).toBe(backend.shipments[0]!.waybillNumber);
    expect(backend.createCalls).toHaveLength(itemIds.length);

    // «Зомбі» старого процесу прокидається з відповіддю перевізника — накладна вже прив'язана, нічого не змінюється.
    wake.open();
    expect((await zombie).kind).toBe("already_exists");
    expect(backend.createCalls).toHaveLength(itemIds.length);
    expect(await activeOf(items[0]!.orderId)).toHaveLength(1);
  }, 120_000);
});
