/**
 * Захист від другої накладної — рівень 2 (shipments/external-waybills.server.ts): перед створенням СПРАВЖНЬОЇ накладної
 * застосунок читає кабінет Nova Post (лише GET), якщо збережений стан старший за 3 хвилини; не прочитав — накладної немає.
 * Робочий режим, «справжній» перевізник — вигаданий (FakeCarrierBackend: кожен виклик — нова накладна), GET /shipments —
 * імітація через підмінений fetch. Годинник керований. Усі дані вигадані, справжніх запитів немає.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq, inArray, notInArray } from "drizzle-orm";
import { orders, settings, shipmentEvents, shipments } from "~/db/schema";
import { resetEnvCache } from "~/lib/env.server";
import { loadCabinetState } from "~/modules/carrier-review/cabinet-state.server";
import {
  CABINET_CHECKED_TTL_MS,
  CABINET_FRESH_MS,
  CABINET_RETRY_MS,
  CABINET_WAIT_MS,
  acceptExternalWaybills,
  openExternalWaybills,
  savedCabinet,
} from "~/modules/shipments/external-waybills.server";
import { preflightWaybill } from "~/modules/shipments/preflight.server";
import { reissueWaybill } from "~/modules/shipments/reissue.server";
import {
  cancelWaybill,
  confirmNotCreated,
  createWaybill,
  createWaybills,
  linkWaybillManually,
  type CreateWaybillResult,
} from "~/modules/shipments/waybill.server";
import type { ServiceContext } from "~/server/types";
import { OWNER, STAFF, createTestEnv, type TestEnv } from "../helpers";
import { giveRealWaybillData, readCabinet } from "../helpers/real-waybill-data";
import { FakeCarrierBackend, StrictCarrier, cloneOrders, strictRegistry } from "../ops/duplicates/helpers";
import { notConfiguredCarriers, validatePaidOrders } from "../stage7/bulk/helpers";

/** Що встигає статися, поки створення читає замовлення (одна подія — одному тесту). */
const meanwhile = vi.hoisted(() => ({ run: null as (() => Promise<unknown>) | null }));
vi.mock("~/modules/orders/repository.server", async (importOriginal) => {
  const original = await importOriginal<typeof import("~/modules/orders/repository.server")>();
  const loadOrderRow: typeof original.loadOrderRow = async (...args) => {
    const run = meanwhile.run;
    meanwhile.run = null;
    await run?.();
    return original.loadOrderRow(...args);
  };
  return { ...original, loadOrderRow };
});

/** Кабінет Nova Post: рядки списку, те, як він відповідає, і затримка відповіді. */
const cabinet = { items: [] as Record<string, unknown>[], down: false as false | "503" | "network", wait: null as Promise<void> | null };
const requests: { method: string; path: string }[] = [];
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fetchFake = vi.fn(async (url: string, init?: RequestInit) => {
  const path = new URL(url).pathname.replace(/^\/v\.1\.0/, "");
  requests.push({ method: init?.method ?? "GET", path });
  if (cabinet.down === "network") throw new TypeError("fetch failed");
  if (path === "/clients/authorization") return json(200, { jwt: "eyJa.eyJb.sig" });
  if (path !== "/shipments") return json(404, { errors: { "": "unexpected request in test" } });
  if (cabinet.down) return json(503, { errors: { "": "temporarily unavailable" } });
  if (cabinet.wait) await cabinet.wait;
  return json(200, { current_page: 1, last_page: 1, total: cabinet.items.length, items: cabinet.items });
});
/** Скільки разів прочитано список накладних. */
const reads = () => requests.filter((r) => r.path === "/shipments").length;

let env: TestEnv;
let ready: string[] = [];
let ahead = 0;
/** Час іде вперед: так «старіє» збережений стан кабінету. */
const later = (ms: number) => void (ahead += ms);
const now = () => new Date(Date.now() + ahead);
const backend = new FakeCarrierBackend();
const live = strictRegistry(new StrictCarrier(backend, {}, "live"));
const ctx = (over: Partial<ServiceContext> = {}): ServiceContext => ({ ...env.ctx(OWNER), mode: "production", carriers: live, now, ...over });

let seq = 0;
const number = () => `2045${String(2_000_000_000 + ++seq)}`;
const orderOf = async (id: string) => (await env.handle.db.select().from(orders).where(eq(orders.id, id)))[0]!;
const rowsOf = (id: string) => env.handle.db.select().from(shipments).where(eq(shipments.orderId, id)).orderBy(asc(shipments.generation));
/** Прочитано давно: перед створенням кабінет треба перечитати. */
const stale = (state: Parameters<typeof readCabinet>[1] = {}) => readCabinet(ctx(), { readAt: new Date(now().getTime() - CABINET_FRESH_MS - 1_000).toISOString(), ...state });

/** Свіжі замовлення з усіма справжніми даними; стан кабінету — давній. */
async function take(n: number): Promise<string[]> {
  const ids = ready.splice(0, n);
  expect(ids).toHaveLength(n);
  for (const id of ids) await giveRealWaybillData(env, id);
  await stale();
  return ids;
}

/** Рядок списку кабінету: накладна, у якій інша програма записала номер замовлення. */
async function listed(orderId: string, over: Record<string, unknown> = {}) {
  const o = await orderOf(orderId);
  return {
    id: `np-${++seq}`,
    number: number(),
    status: "Accepted",
    createdAt: now().toISOString(),
    deletedAt: null,
    clientOrder: o.orderNumber,
    sender: { countryCode: "UA" },
    recipient: { countryCode: o.shipCountryCode },
    parcels: [],
    services: [],
    invoice: { type: "Invoice", incoterm: "DDP", exportReason: "Selling", currency: "EUR", items: [] },
    ...over,
  };
}

/** Давня накладна, що нікого не стосується: повний список свідчить лише від найдавнішої накладної в ньому. */
const oldRow = (orderId: string) => listed(orderId, { clientOrder: null, createdAt: "2020-01-02T00:00:00.000Z" });

function made(r: CreateWaybillResult) {
  if (r.kind !== "created") throw new Error(`expected created, got ${JSON.stringify(r)}`);
  return r.shipment;
}

/** Ручна прив'язка «зараз» за годинником тесту (час події ставить база, а годинник тесту йде вперед). */
async function link(orderId: string, waybillNumber: string) {
  const s = made(await linkWaybillManually(ctx(), orderId, waybillNumber));
  await env.handle.db.update(shipmentEvents).set({ createdAt: now() }).where(eq(shipmentEvents.shipmentId, s.id));
  return s;
}
/** Накладну створено, але відповідь перевізника загубилася, а менеджер помилково підтвердив «не створено». */
async function loseAnswer(id: string) {
  await readCabinet(ctx());
  later(1_000);
  const lossy = strictRegistry(new StrictCarrier(backend, { afterCreate: () => "timeout" }, "live"));
  backend.lookupVisible = false;
  try {
    expect((await createWaybill(ctx({ carriers: lossy }), id)).kind).toBe("unknown");
  } finally {
    backend.lookupVisible = true;
  }
  later(10_000);
  await confirmNotCreated(ctx(), (await rowsOf(id))[0]!.id);
}
const UNAVAILABLE = { kind: "blocked", reason: "duplicate_check_unavailable" };

beforeAll(async () => {
  vi.stubEnv("NOVA_POSHTA_API_KEY", "test-key");
  vi.stubGlobal("fetch", fetchFake);
  resetEnvCache();
  env = await createTestEnv();
  await validatePaidOrders(env);
  const taken = env.handle.db.select({ id: shipments.orderId }).from(shipments).where(inArray(shipments.status, ["creating", "created", "unknown"]));
  const source = await env.handle.db
    .select({ id: orders.id, fulfillment: orders.fulfillmentStatus })
    .from(orders)
    .where(and(eq(orders.status, "awaiting_review"), notInArray(orders.id, taken)));
  const ids = source.filter((o) => o.fulfillment === null || o.fulfillment === "unfulfilled").map((o) => o.id);
  ready = await cloneOrders(env, ids, 46);
}, 120_000);
afterAll(async () => {
  // Кабінет лише читають: за весь файл — жодного запиту, крім GET.
  expect(new Set(requests.map((r) => r.method))).toEqual(new Set(["GET"]));
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetEnvCache();
  await env.close();
});
beforeEach(() => {
  // Давніший збій читання вже забуто, а кабінет знову відповідає.
  later(CABINET_RETRY_MS + CABINET_FRESH_MS);
  cabinet.items = [];
  cabinet.down = false;
  cabinet.wait = null;
  requests.length = 0;
});

describe("коли читається кабінет", () => {
  it("свіжий стан — без запиту; старший за 3 хвилини — одне читання, і його вистачає наступним замовленням", async () => {
    const [a, b, c] = (await take(3)) as [string, string, string];
    await readCabinet(ctx());
    made(await createWaybill(ctx(), a));
    expect(reads()).toBe(0);
    later(CABINET_FRESH_MS + 1_000);
    made(await createWaybill(ctx(), b));
    expect(reads()).toBe(1);
    made(await createWaybill(ctx(), c));
    expect(reads()).toBe(1);
  });

  it("масове створення й паралельні запити — одне читання на всіх", async () => {
    const ids = await take(6);
    const summary = await createWaybills(ctx(), ids.slice(0, 3));
    expect(summary.results.map((r) => r.result)).toEqual(["created", "created", "created"]);
    expect(reads()).toBe(1);
    later(CABINET_FRESH_MS + 1_000);
    const parallel = await Promise.all(ids.slice(3).map((id) => createWaybill(ctx(), id)));
    expect(parallel.map((r) => r.kind)).toEqual(["created", "created", "created"]);
    expect(reads()).toBe(2);
  });

  it("кабінет прочитав інший запит, поки це створення читало замовлення, — другого читання немає", async () => {
    const [id] = (await take(1)) as [string];
    meanwhile.run = () => readCabinet(ctx());
    made(await createWaybill(ctx(), id));
    expect(meanwhile.run).toBeNull();
    expect(reads()).toBe(0);
  });

  it("замовлення новіше за прочитаний стан — кабінет читається знову", async () => {
    const [id] = (await take(1)) as [string];
    await readCabinet(ctx(), { readAt: new Date(now().getTime() - 60_000).toISOString() });
    await env.handle.db.update(orders).set({ placedAt: new Date(now().getTime() - 30_000) }).where(eq(orders.id, id));
    made(await createWaybill(ctx(), id));
    expect(reads()).toBe(1);
  });

  it("замовлення оформлено, поки кабінет уже читався для іншого, — ще одне читання, а не відмова", async () => {
    const [early, late] = (await take(2)) as [string, string];
    let answer = () => {};
    cabinet.wait = new Promise((resolve) => (answer = resolve));
    const first = createWaybill(ctx(), early);
    await vi.waitFor(() => expect(reads()).toBe(1));
    later(1_000);
    await env.handle.db.update(orders).set({ placedAt: now() }).where(eq(orders.id, late));
    const second = createWaybill(ctx(), late);
    await new Promise((resolve) => setTimeout(resolve, 300));
    answer();
    expect((await Promise.all([first, second])).map((r) => r.kind)).toEqual(["created", "created"]);
    expect(reads()).toBe(2);
  });

  it("без потреби не читається: замовлення й так відхилено, накладна вже є, перевізник не створює, перевірка на сторінці", async () => {
    const [paid, active, off] = (await take(3)) as [string, string, string];
    await env.handle.db.update(orders).set({ status: "needs_correction" }).where(eq(orders.id, paid));
    expect(await createWaybill(ctx(), paid)).toMatchObject({ kind: "blocked", reason: "status" });
    await readCabinet(ctx());
    made(await createWaybill(ctx(), active));
    await stale();
    expect((await createWaybill(ctx(), active)).kind).toBe("already_exists");
    expect(await createWaybill(ctx({ carriers: notConfiguredCarriers(live) }), off)).toMatchObject({ kind: "blocked", reason: "carrier_not_configured" });
    expect((await preflightWaybill(ctx(), off))!.checks.find((c) => c.key === "external")).toMatchObject({ ok: true });
    await openExternalWaybills(env.handle.db, await orderOf(off), await savedCabinet(ctx()), now());
    expect(requests).toEqual([]);
  });

  it("демо зі справжнім перевізником: жодного запиту — і накладної теж", async () => {
    const [id] = (await take(1)) as [string];
    expect(await createWaybill(ctx({ mode: "demo" }), id)).toEqual(UNAVAILABLE);
    expect(requests).toEqual([]);
    expect(await rowsOf(id)).toEqual([]);
  });

  it("годинник бази трохи поспішає: щойно отримане замовлення не відхиляється, вистачає одного читання", async () => {
    const [id] = (await take(1)) as [string];
    await env.handle.db.update(orders).set({ createdAt: new Date(now().getTime() + 60_000) }).where(eq(orders.id, id));
    made(await createWaybill(ctx(), id));
    expect(reads()).toBe(1);
  });
});

describe("кабінет не прочитано — накладної немає", () => {
  it("збій: відмова без жодного запису; хвилину запит не повторюється, а коли кабінет відповів — накладну створено", async () => {
    const [id, network] = (await take(2)) as [string, string];
    const calls = backend.createCalls.length;
    cabinet.down = "503";
    expect(await createWaybill(ctx(), id)).toEqual(UNAVAILABLE);
    expect(await createWaybill(ctx(), id, { source: "bulk" })).toEqual(UNAVAILABLE);
    expect(reads()).toBe(1);
    expect(await rowsOf(id)).toEqual([]);
    expect((await orderOf(id)).status).toBe("awaiting_review");
    expect(backend.createCalls.length).toBe(calls);

    later(CABINET_RETRY_MS + 1_000);
    cabinet.down = "network";
    expect(await createWaybill(ctx(), network)).toEqual(UNAVAILABLE);
    later(CABINET_RETRY_MS + 1_000);
    cabinet.down = false;
    made(await createWaybill(ctx(), id));
  });

  it("кабінет відповідає довше за 30 секунд — відмова; саме читання триває далі, і наступній спробі його вистачає", async () => {
    const [id] = (await take(1)) as [string];
    let answer = () => {};
    cabinet.wait = new Promise((resolve) => (answer = resolve));
    const before = (await loadCabinetState(ctx()))!.readAt;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const result = createWaybill(ctx(), id);
      while (reads() === 0) await new Promise((resolve) => setImmediate(resolve));
      vi.advanceTimersByTime(CABINET_WAIT_MS);
      expect(await result).toEqual(UNAVAILABLE);
    } finally {
      vi.useRealTimers();
    }
    answer();
    await vi.waitFor(async () => expect((await loadCabinetState(ctx()))!.readAt > before).toBe(true), 10_000);
    made(await createWaybill(ctx(), id));
    expect(reads()).toBe(1);
  });

  it("прочитано не весь список і він не сягає дати замовлення — «накладної немає» стверджувати не можна", async () => {
    const [id] = (await take(1)) as [string];
    const { placedAt } = await orderOf(id);
    const since = (days: number) => new Date(placedAt.getTime() + days * 86_400_000).toISOString();
    for (const coveredSince of [null, since(-0.5), since(3)]) {
      await readCabinet(ctx(), { complete: false, coveredSince });
      expect(await createWaybill(ctx(), id), String(coveredSince)).toEqual(UNAVAILABLE);
    }
    await readCabinet(ctx(), { complete: false, coveredSince: since(-1) });
    made(await createWaybill(ctx(), id));
    expect(requests).toEqual([]);
  });

  it("кабінет раптом показує порожній список — це не доказ; масове створення читає його один раз, а не на кожному замовленні", async () => {
    const ids = await take(4);
    const n = number();
    await stale({ coveredSince: "2020-01-01T00:00:00.000Z", matches: [{ number: n, orderIds: [ids[0]!], certain: true }] });
    const summary = await createWaybills(ctx(), ids);
    // Накладна, відома з попереднього читання, не забувається; решту замовлень перевірити не вдалося.
    expect(summary.results.map((r) => r.reason)).toEqual(["external_waybill_exists", ...Array(3).fill("duplicate_check_unavailable")]);
    expect(reads()).toBe(1);
    for (const id of ids) expect(await rowsOf(id)).toEqual([]);

    later(CABINET_RETRY_MS + 1_000);
    cabinet.items = [await oldRow(ids[0]!)];
    made(await createWaybill(ctx(), ids[1]!));
    expect(reads()).toBe(2);
  });

  it("переоформлення: стару накладну не скасовано", async () => {
    const [id] = (await take(1)) as [string];
    await readCabinet(ctx());
    const own = made(await createWaybill(ctx(), id));
    await stale();
    cabinet.down = "503";
    const calls = [backend.createCalls.length, backend.cancelCalls.length];
    expect(await reissueWaybill(ctx(), own.id)).toEqual({ kind: "not_started", reason: "duplicate_check_unavailable" });
    expect([backend.createCalls.length, backend.cancelCalls.length]).toEqual(calls);
    later(CABINET_RETRY_MS + 1_000);
    cabinet.down = false;
    expect((await reissueWaybill(ctx(), own.id)).kind).toBe("reissued");
  });
});

describe("накладна, яку щойно зробили в кабінеті", () => {
  it("з номером замовлення — нову не створено, доки її не перевірять; видалена — не заважає", async () => {
    const [taken, unclear, removed] = (await take(3)) as [string, string, string];
    const found = await listed(taken);
    const deletedAt = now().toISOString();
    // Дата видалення при чинному статусі нічого не доводить: таку накладну перевіряє людина.
    cabinet.items = [found, await listed(unclear, { deletedAt }), await listed(removed, { status: "Deleted", deletedAt }), await oldRow(taken)];
    const calls = backend.createCalls.length;
    expect(await createWaybill(ctx(), taken)).toEqual({
      kind: "blocked",
      reason: "possible_external_waybill",
      params: { numbers: `••••${found.number.slice(-4)}` },
    });
    expect(await createWaybill(ctx(), unclear)).toMatchObject({ kind: "blocked", reason: "possible_external_waybill" });
    expect(backend.createCalls.length).toBe(calls);
    // Після відмови номер видно на сторінці замовлення: стан кабінету вже оновлено.
    expect(await openExternalWaybills(env.handle.db, await orderOf(taken), await savedCabinet(ctx()), now())).toMatchObject({ possible: [found.number] });
    made(await createWaybill(ctx(), removed));
    expect(reads()).toBe(1);
  });

  it("прив'язана вручну й знята: кабінет, прочитаний ДО прив'язки, не рахується — стара накладна знайдеться", async () => {
    const [relinked, unlinked] = (await take(2)) as [string, string];
    // Накладні без номера замовлення: з ним їх пов'язує лише ручна прив'язка.
    cabinet.items = [await listed(relinked, { clientOrder: null }), await listed(unlinked, { clientOrder: null })];
    const [first, second] = cabinet.items.map((s) => String(s.number)) as [string, string];
    await readCabinet(ctx());
    const a = await link(relinked, first);
    const b = await link(unlinked, second);
    await cancelWaybill(ctx(), b.id);
    later(1_000);
    const calls = backend.createCalls.length;
    expect(await reissueWaybill(ctx(), a.id)).toMatchObject({ kind: "not_started", reason: "external_waybill_exists" });
    expect(await createWaybill(ctx(), unlinked)).toMatchObject({ kind: "blocked", reason: "external_waybill_exists" });
    expect(reads()).toBe(1);
    expect(backend.createCalls.length).toBe(calls);
    // Власник видалив стару накладну в кабінеті — тепер нова можлива.
    cabinet.items = cabinet.items.map((s) => ({ ...s, status: "Deleted", deletedAt: now().toISOString() }));
    later(CABINET_FRESH_MS + 1_000);
    expect((await reissueWaybill(ctx(), a.id)).kind).toBe("reissued");
    made(await createWaybill(ctx(), unlinked));
  });

  it("відповідь перевізника загубилася, а «накладну не створено» підтвердили помилково — кабінет показує її, і повтор другої не робить", async () => {
    const [id] = (await take(1)) as [string];
    await loseAnswer(id);
    // Повтор ішов би з тим самим референсом — у кабінеті накладна з ним уже є, хоча застосунок свою спробу вважає невдалою.
    const lost = await listed(id, { clientOrder: backend.shipments.at(-1)!.reference });
    cabinet.items = [lost, await oldRow(id)];
    later(CABINET_FRESH_MS + 1_000);
    expect(await createWaybill(ctx(), id)).toMatchObject({ kind: "blocked", reason: "external_waybill_exists" });
    expect(backend.activeOf((await orderOf(id)).orderNumber)).toHaveLength(1);
    made(await linkWaybillManually(ctx(), id, lost.number));
  });

  it("те саме за хвилину: стан кабінету прочитано ДО загубленої спроби — він про неї не каже, кабінет читається знову", async () => {
    const [id] = (await take(1)) as [string];
    await loseAnswer(id);
    cabinet.items = [await listed(id, { clientOrder: backend.shipments.at(-1)!.reference }), await oldRow(id)];
    later(20_000);
    expect(await createWaybill(ctx(), id)).toMatchObject({ kind: "blocked", reason: "external_waybill_exists" });
    expect(reads()).toBe(1);
    expect(backend.activeOf((await orderOf(id)).orderNumber)).toHaveLength(1);
  });

  it("замовлення надійшло в застосунок уже після читання кабінету (webhook запізнився) — кабінет читається знову", async () => {
    const [id] = (await take(1)) as [string];
    await readCabinet(ctx());
    later(20_000);
    await env.handle.db.update(orders).set({ createdAt: now(), placedAt: new Date(now().getTime() - 10 * 60_000) }).where(eq(orders.id, id));
    cabinet.items = [await listed(id), await oldRow(id)];
    later(10_000);
    const calls = backend.createCalls.length;
    expect(await createWaybill(ctx(), id)).toMatchObject({ kind: "blocked", reason: "possible_external_waybill" });
    expect(reads()).toBe(1);
    expect(backend.createCalls.length).toBe(calls);
  });
});

describe("«я переглянув кабінет сам»", () => {
  const reason = "Переглянув список у кабінеті";

  it("лише власник і лише коли кабінет не читається; діє 30 хвилин і не закриває очі на знайдену накладну", async () => {
    const [id, slow] = (await take(2)) as [string, string];
    cabinet.down = "503";
    expect(await createWaybill(ctx(), id)).toEqual(UNAVAILABLE);
    await expect(acceptExternalWaybills({ ...ctx(), actor: STAFF }, id, { numbers: [], reason })).rejects.toMatchObject({ status: 403 });
    expect(await acceptExternalWaybills(ctx(), id, { numbers: [], reason })).toEqual({ kind: "accepted", count: 0 });
    expect(await acceptExternalWaybills(ctx(), slow, { numbers: [], reason })).toEqual({ kind: "accepted", count: 0 });
    made(await createWaybill(ctx(), id));

    // Друга накладна після скасування — нове рішення (дозвіл — на одну накладну).
    const [own] = await rowsOf(id);
    await cancelWaybill(ctx(), own!.id);
    expect(await createWaybill(ctx(), id)).toEqual(UNAVAILABLE);

    later(CABINET_CHECKED_TTL_MS + 1_000);
    expect(await createWaybill(ctx(), slow)).toEqual(UNAVAILABLE);
    expect(await acceptExternalWaybills(ctx(), slow, { numbers: [], reason })).toEqual({ kind: "accepted", count: 0 });
    // Поки дозвіл діє, номер надійшов зі збереженим станом кабінету — його власник ще не бачив.
    const n = number();
    await stale({ matches: [{ number: n, orderIds: [slow], certain: true }] });
    expect(await createWaybill(ctx(), slow)).toMatchObject({ kind: "blocked", reason: "external_waybill_exists" });
  });

  it("після спроби, відповідь на яку загубилася, попередній перегляд кабінету вже не рахується", async () => {
    const [id] = (await take(1)) as [string];
    cabinet.down = "503";
    expect(await acceptExternalWaybills(ctx(), id, { numbers: [], reason })).toEqual({ kind: "accepted", count: 0 });
    await loseAnswer(id);
    await stale();
    expect(await createWaybill(ctx(), id)).toEqual(UNAVAILABLE);
    expect(backend.activeOf((await orderOf(id)).orderNumber)).toHaveLength(1);
    // Переглянув кабінет знову — вирішує власник.
    later(1_000);
    expect(await acceptExternalWaybills(ctx(), id, { numbers: [], reason })).toEqual({ kind: "accepted", count: 0 });
    made(await createWaybill(ctx(), id));
  });

  it("кабінет знову читається — підтверджувати нічого", async () => {
    const [id] = (await take(1)) as [string];
    expect(await acceptExternalWaybills(ctx(), id, { numbers: [], reason })).toEqual({ kind: "not_needed" });
    expect(reads()).toBe(1);
    await env.handle.db.delete(settings).where(eq(settings.key, "state.nova_post_cabinet"));
  });
});
