/**
 * Захист від ДРУГОЇ накладної, коли першу зроблено поза застосунком (shipments/external-waybills.server.ts) — рівень 1:
 * збережені номери відстеження з Shopify (order_external_waybills) і збережений стан кабінету Nova Post. Справжній код
 * createWaybill / reissueWaybill / linkWaybillManually на демо-базі; перевізник — FakeCarrierBackend, який НЕ маскує
 * повторного створення (кожен виклик — нова накладна). Мережі немає: будь-який fetch — помилка тесту. Дані вигадані.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq, inArray, notInArray } from "drizzle-orm";
import { auditLog, bulkOperationItems, orderChanges, orderExternalWaybills, orders, settings, shipmentEvents, shipments } from "~/db/schema";
import { SYSTEM_ACTOR, makeActor } from "~/domain/permissions";
import { hasKey, makeT } from "~/i18n";
import { CarrierError } from "~/integrations/carriers/types";
import { runAssistantTool } from "~/modules/assistant/tools.server";
import { computeBulkCandidates } from "~/modules/bulk-operations/candidates.server";
import { confirmBulkOperation, previewBulkOperation, processBulkOperationChunk } from "~/modules/bulk-operations/operations.server";
import { recordExternalWaybills } from "~/modules/finance/core/waybills.server";
import { DEFAULT_SETTINGS } from "~/modules/settings/schema";
import { updateSetting } from "~/modules/settings/settings.server";
import { acceptExternalWaybills, maskedNumbers, openExternalWaybills, savedCabinet } from "~/modules/shipments/external-waybills.server";
import { preflightWaybill } from "~/modules/shipments/preflight.server";
import { reissueWaybill } from "~/modules/shipments/reissue.server";
import {
  cancelWaybill,
  createWaybill,
  createWaybills,
  linkWaybillManually,
  processPaidOrder,
  type BlockedReason,
  type CreateWaybillResult,
} from "~/modules/shipments/waybill.server";
import type { ServiceContext } from "~/server/types";
import { OWNER, STAFF, createTestEnv, type TestEnv } from "../helpers";
import { readCabinet } from "../helpers/real-waybill-data";
import { FakeCarrierBackend, StrictCarrier, cloneOrders, strictRegistry, type StrictHooks } from "../ops/duplicates/helpers";
import { DEMO_OWNER, FAR_DEADLINE, validatePaidOrders } from "../stage7/bulk/helpers";

const fetchSpy = vi.fn(() => {
  throw new Error("network request in a test");
});

let env: TestEnv;
let hooks: StrictHooks = {};
const backend = new FakeCarrierBackend();
const carriers = strictRegistry(new StrictCarrier(backend, { beforeCreate: (...a) => hooks.beforeCreate?.(...a) ?? Promise.resolve() }));
const ctx = (actor = OWNER): ServiceContext => ({ ...env.ctx(actor), carriers });
/** Перевірені замовлення без накладної — кожен тест бере свіже. */
let ready: string[] = [];
const take = (n = 1) => ready.splice(0, n);
const one = () => take()[0]!;
let seq = 0;
/** Вигаданий номер накладної (унікальний у межах файлу). */
const number = () => `2045${String(1_000_000_000 + ++seq)}`;
const tail = (n: string) => `••••${n.slice(-4)}`;

const fromShopify = (orderId: string, ...numbers: string[]) =>
  env.handle.db.transaction((tx) => recordExternalWaybills(tx, SYSTEM_ACTOR, { orderId, source: "shopify_fulfillment", numbers: numbers.map((n) => ({ number: n })) }));
const cabinet = (state: Parameters<typeof readCabinet>[1]) => readCabinet(ctx(), state);
const rowsOf = (orderId: string) => env.handle.db.select().from(shipments).where(eq(shipments.orderId, orderId)).orderBy(asc(shipments.generation));
const orderOf = async (orderId: string) => (await env.handle.db.select().from(orders).where(eq(orders.id, orderId)))[0]!;
const decisionsOf = (orderId: string) =>
  env.handle.db.select().from(orderChanges).where(and(eq(orderChanges.orderId, orderId), eq(orderChanges.field, "waybill.external")));

function made(r: CreateWaybillResult) {
  if (r.kind !== "created") throw new Error(`expected created, got ${JSON.stringify(r)}`);
  return r.shipment;
}

/** Нічого не змінено: у перевізника не створювали, рядка накладної немає, статус той самий. */
async function untouched(orderId: string, calls: number): Promise<void> {
  expect(backend.createCalls.length).toBe(calls);
  expect(await rowsOf(orderId)).toEqual([]);
  expect((await orderOf(orderId)).status).toBe("awaiting_review");
}

beforeAll(async () => {
  vi.stubGlobal("fetch", fetchSpy);
  env = await createTestEnv();
  await validatePaidOrders(env);
  const taken = env.handle.db.select({ id: shipments.orderId }).from(shipments).where(inArray(shipments.status, ["creating", "created", "unknown"]));
  const source = await env.handle.db
    .select({ id: orders.id, fulfillment: orders.fulfillmentStatus })
    .from(orders)
    .where(and(eq(orders.status, "awaiting_review"), notInArray(orders.id, taken)));
  const ids = source.filter((o) => o.fulfillment === null || o.fulfillment === "unfulfilled").map((o) => o.id);
  ready = await cloneOrders(env, ids, 60);
}, 120_000);
afterAll(async () => {
  // Рівень 1 — лише база: жодного мережевого запиту за весь файл (тестовий перевізник, демо).
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  await env.close();
});
beforeEach(async () => {
  hooks = {};
  await env.handle.db.delete(settings).where(eq(settings.key, "state.nova_post_cabinet"));
});

describe("номер чужої накладної записано за замовленням, а Shopify ще не показує виконання", () => {
  it("друга накладна не створюється з жодного джерела; номер у результаті замасковано", async () => {
    for (const source of ["manual", "bulk", "automation", "reissue"] as const) {
      const id = one();
      const n = number();
      await fromShopify(id, n);
      const calls = backend.createCalls.length;
      expect(await createWaybill(ctx(), id, { source }), source).toEqual({ kind: "blocked", reason: "external_waybill_exists", params: { numbers: tail(n) } });
      await untouched(id, calls);
    }
  });

  it("масово: перегляд показує причину, а створення (зі списку й фонове) не робить другої накладної", async () => {
    const [plain, taken] = take(2) as [string, string];
    const n = number();
    await fromShopify(taken, n);
    const codes = async () => {
      const c = await computeBulkCandidates(ctx(), "waybills.create", { status: ["awaiting_review"] });
      return { ready: c.ready.map((o) => o.orderId), blocked: new Map(c.blocked.map((o) => [o.orderId, o.code])) };
    };
    const before = await codes();
    expect(before.ready).toContain(plain);
    expect(before.ready).not.toContain(taken);
    expect(before.blocked.get(taken)).toBe("blocked.external_waybill_exists");

    const calls = backend.createCalls.length;
    const summary = await createWaybills(ctx(), [plain, taken]);
    expect(summary.results.find((r) => r.orderId === plain)).toMatchObject({ result: "created" });
    expect(summary.results.find((r) => r.orderId === taken)).toMatchObject({ result: "blocked", reason: "external_waybill_exists" });
    expect(backend.createCalls.length).toBe(calls + 1);
    expect(await rowsOf(taken)).toEqual([]);
  });

  it("масово: номер надійшов між переглядом і виконанням — замовлення пропущено з причиною", async () => {
    const late = one();
    const { orderNumber } = await orderOf(late);
    const preview = await previewBulkOperation(ctx(DEMO_OWNER), { kind: "waybills.create", filter: { orderNumbers: [orderNumber] } });
    expect(preview.readyOrders.map((o) => o.orderId)).toEqual([late]);
    await fromShopify(late, number());
    const operationId = preview.operationId!;
    expect(await confirmBulkOperation(ctx(DEMO_OWNER), { operationId, idsSha256: preview.idsSha256!, version: preview.version! })).toMatchObject({ ok: true });
    const calls = backend.createCalls.length;
    expect(await processBulkOperationChunk(ctx(DEMO_OWNER), operationId, { maxItems: 10, deadlineAt: FAR_DEADLINE() })).toMatchObject({ processed: 1 });
    const [item] = await env.handle.db.select().from(bulkOperationItems).where(eq(bulkOperationItems.operationId, operationId));
    expect(item).toMatchObject({ orderId: late, resultCode: "blocked.external_waybill_exists" });
    await untouched(late, calls);
  });

  it("автоматика: оплачене замовлення перевірено, але накладної не створено", async () => {
    const id = one();
    await env.handle.db.update(orders).set({ status: "paid" }).where(eq(orders.id, id));
    await fromShopify(id, number());
    const auto = await updateSetting(env.handle.db, OWNER, "automation", { ...DEFAULT_SETTINGS.automation, mode: "auto" });
    expect(auto.ok).toBe(true);
    const calls = backend.createCalls.length;
    try {
      expect((await processPaidOrder(ctx(SYSTEM_ACTOR), id)).waybill).toMatchObject({ kind: "blocked", reason: "external_waybill_exists" });
    } finally {
      await updateSetting(env.handle.db, OWNER, "automation", DEFAULT_SETTINGS.automation);
    }
    await untouched(id, calls);
  });

  it("інструмент асистента: відмова з причиною, без повного номера", async () => {
    const id = one();
    const n = number();
    await fromShopify(id, n);
    const calls = backend.createCalls.length;
    const { orderNumber } = await orderOf(id);
    const r = await runAssistantTool(ctx(), "create_waybill", { orderNumber }, { confirmed: true });
    expect(r).toMatchObject({ data: { result: "blocked", reason: "external_waybill_exists", params: { numbers: tail(n) } } });
    expect(JSON.stringify(r)).not.toContain(n);
    await untouched(id, calls);
  });

  it("перевірка перед створенням показує рядок із замаскованим номером; без чужої накладної рядок зелений", async () => {
    const [clean, taken] = take(2) as [string, string];
    const n = number();
    await fromShopify(taken, n);
    const row = async (id: string) => (await preflightWaybill(ctx(), id))!.checks.find((c) => c.key === "external");
    expect(await row(clean)).toEqual({ key: "external", ok: true, params: {} });
    expect(await row(taken)).toEqual({ key: "external", ok: false, params: { numbers: tail(n) } });
    expect((await preflightWaybill(ctx(), taken))!.ready).toBe(false);
  });
});

describe("накладна в кабінеті Nova Post (збережений стан)", () => {
  it("зіставлена — блокує, лише схожа — просить перевірити, видалена в кабінеті — не заважає", async () => {
    const [certain, similar, removed, both, stored] = take(5) as [string, string, string, string, string];
    const n = Array.from({ length: 6 }, number) as [string, string, string, string, string, string];
    await fromShopify(stored, n[5]);
    await cabinet({
      matches: [
        { number: n[0], orderIds: [certain], certain: true },
        { number: n[1], orderIds: [similar, both], certain: false },
        { number: n[2], orderIds: [removed], certain: true },
        { number: n[3], orderIds: [both], certain: true },
      ],
      deleted: [n[2], n[5]],
    });
    const check = async (id: string) => openExternalWaybills(env.handle.db, await orderOf(id), await savedCabinet(ctx()), new Date());
    expect(await check(both)).toEqual({ kind: "exists", certain: [n[3]], possible: [n[1]] });
    const calls = backend.createCalls.length;
    expect(await createWaybill(ctx(), certain)).toEqual({ kind: "blocked", reason: "external_waybill_exists", params: { numbers: tail(n[0]) } });
    expect(await createWaybill(ctx(), similar)).toEqual({ kind: "blocked", reason: "possible_external_waybill", params: { numbers: tail(n[1]) } });
    await untouched(certain, calls);
    await untouched(similar, calls);
    // Накладну видалено в кабінеті — і зіставлену, і записану з Shopify: посилка з нею вже не поїде.
    expect((await createWaybill(ctx(), removed)).kind).toBe("created");
    expect((await createWaybill(ctx(), stored)).kind).toBe("created");
  });
});

describe("накладні самого застосунку", () => {
  it("замовлення без чужих накладних: створення, повтор, скасування, нова й переоформлення — як раніше", async () => {
    const id = one();
    const first = made(await createWaybill(ctx(), id));
    expect(await createWaybill(ctx(), id)).toMatchObject({ kind: "already_exists", shipment: { id: first.id } });
    // Свій номер повернувся з Shopify і видимий у кабінеті — це та сама накладна, а не чужа.
    await env.handle.db
      .insert(orderExternalWaybills)
      .values({ orderId: id, numberNorm: first.waybillNumber!, numberClass: "unrecognized", source: "shopify_fulfillment", createdBy: "test" });
    await cabinet({ matches: [{ number: first.waybillNumber!, orderIds: [id], certain: true }] });
    const again = await reissueWaybill(ctx(), first.id);
    expect(again.kind).toBe("reissued");
    const second = (await rowsOf(id)).find((s) => s.status === "created")!;
    await cancelWaybill(ctx(), second.id);
    // Дві власні накладні скасовано: обидва номери лишилися в базі й не заважають третій.
    const third = made(await createWaybill(ctx(), id));
    expect((await rowsOf(id)).map((s) => s.status)).toEqual(["cancelled", "cancelled", "created"]);
    expect(third.generation).toBe(3);
    expect(await openExternalWaybills(env.handle.db, await orderOf(id), await savedCabinet(ctx()), new Date())).toEqual({ kind: "clear", certain: [], possible: [] });
  });

  it("невдала спроба: повтор іде з тим самим референсом, а чужа накладна, що з'явилася між спробами, його зупиняє", async () => {
    const [a, b] = take(2) as [string, string];
    let refuse = true;
    hooks.beforeCreate = async () => {
      if (refuse) throw new CarrierError("unavailable", "strict", "temporarily unavailable (test)");
    };
    for (const id of [a, b]) expect((await createWaybill(ctx(), id)).kind).toBe("not_created");
    refuse = false;
    const [failed] = await rowsOf(a);
    const n = number();
    await fromShopify(b, n);
    expect(made(await createWaybill(ctx(), a))).toMatchObject({ id: failed!.id, carrierReference: failed!.carrierReference });
    const calls = backend.createCalls.length;
    expect(await createWaybill(ctx(), b)).toMatchObject({ kind: "blocked", reason: "external_waybill_exists" });
    expect(backend.createCalls.length).toBe(calls);
    expect((await rowsOf(b)).map((s) => s.status)).toEqual(["failed"]);
    // Рішення власника діє й на повтор: референс той самий.
    const [kept] = await rowsOf(b);
    expect(await acceptExternalWaybills(ctx(), b, { numbers: [n], reason: "Друга посилка до цього замовлення" })).toEqual({ kind: "accepted", count: 1 });
    expect(made(await createWaybill(ctx(), b))).toMatchObject({ id: kept!.id, carrierReference: kept!.carrierReference });
  });

  it("номер надійшов із Shopify, поки перевізник створював накладну: завадити вже не можна, лишається слід", async () => {
    const id = one();
    const n = number();
    hooks.beforeCreate = async () => void (await fromShopify(id, n));
    const s = made(await createWaybill(ctx(), id));
    const events = await env.handle.db.select().from(shipmentEvents).where(eq(shipmentEvents.shipmentId, s.id));
    expect(events.find((e) => e.type === "external_waybill_found")?.data).toEqual({ count: 1 });
    const [audit] = await env.handle.db.select().from(auditLog).where(and(eq(auditLog.action, "waybill.external_found"), eq(auditLog.entityId, s.id)));
    expect(audit!.details).toMatchObject({ orderId: id, count: 1 });
    expect(JSON.stringify([events, audit])).not.toContain(n);
    // Сторінка замовлення покаже її поруч із власною.
    expect(await openExternalWaybills(env.handle.db, await orderOf(id), await savedCabinet(ctx()), new Date())).toMatchObject({ kind: "exists", certain: [n] });
  });
});

describe("ручна прив'язка", () => {
  it("номер, записаний за іншим замовленням, відхиляється; свій — прив'язується, і зняття прив'язки не відкриває шлях другій накладній", async () => {
    const [a, b] = take(2) as [string, string];
    const n = number();
    await fromShopify(a, n);
    await expect(linkWaybillManually(ctx(), b, n)).rejects.toMatchObject({ code: "waybill.linkedToOtherOrder", status: 409 });
    expect(await rowsOf(b)).toEqual([]);

    const linked = made(await linkWaybillManually(ctx(), a, n));
    expect((await orderOf(a)).status).toBe("waybill_created");
    // Прив'язана накладна — це накладна замовлення: сторінка її «чужою» не показує.
    expect((await openExternalWaybills(env.handle.db, await orderOf(a), await savedCabinet(ctx()), new Date())).kind).toBe("clear");
    await cancelWaybill(ctx(), linked.id);
    const calls = backend.createCalls.length;
    expect(await createWaybill(ctx(), a)).toMatchObject({ kind: "blocked", reason: "external_waybill_exists" });
    expect(backend.createCalls.length).toBe(calls);
  });

  it("одна посилка на два замовлення (номер записано за обома) — прив'язати можна до будь-якого з них", async () => {
    const [a, b] = take(2) as [string, string];
    const n = number();
    await fromShopify(a, n);
    await fromShopify(b, n);
    expect(made(await linkWaybillManually(ctx(), b, n)).waybillNumber).toBe(n);
  });
});

describe("переоформлення", () => {
  it("прив'язану вручну накладну застосунок у перевізника не скасовує — нову не створено, прив'язка лишилася", async () => {
    const id = one();
    const n = number();
    await fromShopify(id, n);
    const linked = made(await linkWaybillManually(ctx(), id, n));
    const calls = [backend.createCalls.length, backend.cancelCalls.length];
    expect(await reissueWaybill(ctx(), linked.id)).toEqual({ kind: "not_started", reason: "external_waybill_exists", params: { numbers: tail(n) } });
    expect([backend.createCalls.length, backend.cancelCalls.length]).toEqual(calls);
    expect((await rowsOf(id)).map((s) => [s.id, s.status])).toEqual([[linked.id, "created"]]);
  });

  it("дозвіл власника вже використано: прив'язану накладну нова не замінює, доки він не вирішить знову", async () => {
    const id = one();
    const n = number();
    await fromShopify(id, n);
    await acceptExternalWaybills(ctx(), id, { numbers: [n], reason: "Перша накладна без товару" });
    await cancelWaybill(ctx(), made(await createWaybill(ctx(), id)).id);
    // Дозволену накладну скасовано, прив'язано чужу: заміна лишила б у кабінеті і чужу, і нову — дві посилки.
    const linked = made(await linkWaybillManually(ctx(), id, n));
    const calls = [backend.createCalls.length, backend.cancelCalls.length];
    expect(await reissueWaybill(ctx(), linked.id)).toEqual({ kind: "not_started", reason: "external_waybill_exists", params: { numbers: tail(n) } });
    expect([backend.createCalls.length, backend.cancelCalls.length]).toEqual(calls);
    expect((await rowsOf(id)).filter((s) => s.status === "created").map((s) => s.id)).toEqual([linked.id]);
  });

  it("поруч із власною з'явилася чужа: стару не скасовано; після рішення власника — переоформлено", async () => {
    const id = one();
    const own = made(await createWaybill(ctx(), id));
    const n = number();
    await fromShopify(id, n);
    const calls = [backend.createCalls.length, backend.cancelCalls.length];
    expect(await reissueWaybill(ctx(), own.id)).toMatchObject({ kind: "not_started", reason: "external_waybill_exists" });
    expect([backend.createCalls.length, backend.cancelCalls.length]).toEqual(calls);
    expect(await acceptExternalWaybills(ctx(), id, { numbers: [n], reason: "Замовлення їде двома посилками" })).toMatchObject({ kind: "accepted" });
    expect((await reissueWaybill(ctx(), own.id)).kind).toBe("reissued");
    // Заміна накладної рішення не «витрачає»: наступне переоформлення теж можливе.
    const next = (await rowsOf(id)).find((s) => s.status === "created")!;
    expect((await reissueWaybill(ctx(), next.id)).kind).toBe("reissued");
  });
});

describe("рішення власника", () => {
  const reason = "Перша накладна без товару";
  const manager = makeActor({ id: "test-manager", displayName: "Manager", role: "staff", overrides: { grant: ["waybills.manage"] } });

  it("лише власник, із причиною й рівно для тих номерів, які він бачив", async () => {
    const id = one();
    const [n, later] = [number(), number()];
    await fromShopify(id, n);
    await expect(acceptExternalWaybills(ctx(STAFF), id, { numbers: [n], reason })).rejects.toMatchObject({ status: 403 });
    await expect(acceptExternalWaybills(ctx(manager), id, { numbers: [n], reason })).rejects.toMatchObject({ code: "waybill.externalOwnerOnly", status: 403 });
    await expect(acceptExternalWaybills(ctx(), id, { numbers: [n], reason: " ок  " })).rejects.toMatchObject({ code: "waybill.externalReasonRequired", params: { min: 5 } });
    for (const numbers of [[], [later], [n, later]]) {
      await expect(acceptExternalWaybills(ctx(), id, { numbers, reason })).rejects.toMatchObject({ code: "error.conflict" });
    }
    // Поки власник читав сторінку, з'явився ще один номер: дозвіл на старий перелік не діє.
    await fromShopify(id, later);
    await expect(acceptExternalWaybills(ctx(), id, { numbers: [n], reason })).rejects.toMatchObject({ code: "error.conflict" });
    expect(await decisionsOf(id)).toEqual([]);
    expect((await createWaybill(ctx(), id)).kind).toBe("blocked");
  });

  it("діє один раз: на одну нову накладну; повторне натискання нічого не дописує", async () => {
    const id = one();
    const n = number();
    await fromShopify(id, n);
    expect(await acceptExternalWaybills(ctx(), id, { numbers: [n], reason: `  ${reason}\n ` })).toEqual({ kind: "accepted", count: 1 });
    expect(await acceptExternalWaybills(ctx(), id, { numbers: [n], reason })).toEqual({ kind: "not_needed" });
    const [row, ...rest] = await decisionsOf(id);
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ oldValue: null, newValue: n, source: "manual", reason, actorId: OWNER.id });
    const [audit] = await env.handle.db.select().from(auditLog).where(and(eq(auditLog.action, "waybill.external_accepted"), eq(auditLog.entityId, id)));
    expect(audit!.details).toEqual({ kind: "exists", count: 1 });

    const s = made(await createWaybill(ctx(), id));
    await cancelWaybill(ctx(), s.id);
    const calls = backend.createCalls.length;
    expect(await createWaybill(ctx(), id)).toMatchObject({ kind: "blocked", reason: "external_waybill_exists" });
    expect(backend.createCalls.length).toBe(calls);
  });

  it("номер, що з'явився після рішення, блокує знову — і показано лише його", async () => {
    const id = one();
    const [n, later] = [number(), number()];
    await fromShopify(id, n);
    await acceptExternalWaybills(ctx(), id, { numbers: [n], reason });
    await fromShopify(id, later);
    expect(await createWaybill(ctx(), id)).toEqual({ kind: "blocked", reason: "external_waybill_exists", params: { numbers: tail(later) } });
  });

  it("немає що дозволяти — нічого не записано; відправлене чи скасоване замовлення не приймає рішення", async () => {
    const [clean, cancelled] = take(2) as [string, string];
    expect(await acceptExternalWaybills(ctx(), clean, { numbers: [], reason })).toEqual({ kind: "not_needed" });
    expect(await acceptExternalWaybills(ctx(), clean, { numbers: [number()], reason })).toEqual({ kind: "not_needed" });
    expect(await decisionsOf(clean)).toEqual([]);
    const n = number();
    await fromShopify(cancelled, n);
    await env.handle.db.update(orders).set({ status: "cancelled" }).where(eq(orders.id, cancelled));
    await expect(acceptExternalWaybills(ctx(), cancelled, { numbers: [n], reason })).rejects.toMatchObject({ code: "order.notEditable", status: 409 });
  });

  it("телефон чи пошту, вписані в причину, історія не зберігає", async () => {
    const id = one();
    const n = number();
    await fromShopify(id, n);
    await acceptExternalWaybills(ctx(), id, { numbers: [n], reason: "Клієнт просив +380501234567, buyer@example.test" });
    const [row] = await decisionsOf(id);
    expect(row!.reason).not.toMatch(/380501234567|buyer@example\.test/);
  });
});

describe("тексти", () => {
  /** Повний перелік причин: нова причина не скомпілюється, доки її не додано сюди (і до текстів нижче). */
  const REASONS: Record<BlockedReason, true> = {
    no_carrier: true,
    carrier_not_configured: true,
    status: true,
    automation_paused: true,
    shipper_incomplete: true,
    validation: true,
    in_progress: true,
    shopify_lines_pending: true,
    fulfilled_in_shopify: true,
    substitute_data: true,
    external_waybill_exists: true,
    possible_external_waybill: true,
    duplicate_check_unavailable: true,
  };

  it("кожна причина відмови має текст на сторінці, у масовій операції й у боті", () => {
    for (const reason of Object.keys(REASONS)) {
      expect(hasKey(`result.waybill.blocked.${reason}`), reason).toBe(true);
      expect(hasKey(`bulkOp.code.blocked.${reason}`), reason).toBe(true);
      // Активну накладну бот показує самою накладною, а не причиною.
      if (reason !== "in_progress") expect(hasKey(`bot.waybills.blocked.${reason}`), reason).toBe(true);
    }
  });

  it("номери: не більше трьох, лише останні чотири цифри", () => {
    expect(maskedNumbers(["20450000001234"])).toBe("••••1234");
    expect(maskedNumbers(["20450000000001", "20450000000002", "20450000000003", "20450000000004", "20450000000005"])).toBe("••••0001, ••••0002, ••••0003 +2");
    expect(maskedNumbers(["1234"])).toBe("••••");
    for (const locale of ["uk", "en"] as const) {
      const text = makeT(locale)("result.waybill.blocked.external_waybill_exists", { numbers: "••••1234" });
      expect(text).toContain("••••1234");
      expect(text).not.toContain("{");
    }
  });
});
