/**
 * Накладні кабінету Nova Post ↔ замовлення — увесь ланцюжок на базі (PGlite): замовлення збережено синхронізацією етапу 2,
 * номери відстеження іншого застосунку записала СПРАВЖНЯ фінансова синхронізація (імітація Admin API), кабінет — імітація
 * GET /shipments. Усі номери, назви й адреси вигадані; справжніх API немає.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import { auditLog, jobs, orderExternalWaybills, orders, settings, shipments, stores } from "~/db/schema";
import { logger } from "~/lib/logger.server";
import { CABINET_FALLBACK_PAGE_SIZE, CABINET_PAGE_SIZE, refreshCabinet } from "~/modules/carrier-review/cabinet.server";
import { loadCabinetState, type CabinetState } from "~/modules/carrier-review/cabinet-state.server";
import { REVIEW_FACTS_QUEUE_LIMIT } from "~/modules/carrier-review/nova-post-review.server";
import { runAndSaveReview } from "~/modules/carrier-review/review-state.server";
import { loadMatchContext, MATCH_ORDER_LIMIT } from "~/modules/carrier-review/waybill-match.server";
import { matchWaybillsToOrders, type MatchWaybill } from "~/modules/carrier-review/waybill-order-match";
import { FINANCE_JOB } from "~/modules/finance/jobs";
import { gqlOrder } from "../stage2/fixtures";
import { openFinanceSyncEnv, type FinanceSyncEnv } from "../stage6/finance-sync/helpers";
import { agreement, bag, financeNode, sale, transaction } from "../stage6/fixtures/shopify-finance";

const BASE = "https://api.example.invalid/v.1.0";
const COUNTRIES = ["GB", "US", "DE", "AT", "SE", "CA", "CZ", "FR", "NL", "PL"];
/** 40 замовлень «#4001»…: 30 виконав інший застосунок (номер накладної — у Shopify), 10 ще не відправлено. */
const N = 40;
const FULFILLED = 30;
const NUMBER = (i: number) => `2045${String(9_000_000 + i * 37).padStart(10, "0")}`;
const placed = (i: number) => new Date(Date.UTC(2026, 10, 10) + i * 12 * 3_600_000).toISOString();
const gid = (n: number) => `gid://shopify/Order/${n}`;

let env: FinanceSyncEnv;
const orderIds: string[] = [];

/** Замовлення, оплачене й (якщо треба) виконане в Shopify іншим застосунком. */
async function createOrder(i: number, o: { fulfilled: boolean; tracking?: string | null; read?: boolean }) {
  const n = 4001 + i;
  const base = gqlOrder(n);
  const id = await env.createOrder(n, {
    createdAt: placed(i),
    processedAt: placed(i),
    updatedAt: placed(i),
    displayFulfillmentStatus: o.fulfilled ? "FULFILLED" : "UNFULFILLED",
    shippingAddress: { ...base.shippingAddress!, countryCodeV2: COUNTRIES[i % COUNTRIES.length]! },
  });
  if (o.read === false) return id;
  env.store.set(gid(n), {
    finance: financeNode(gid(n), {
      updatedAt: placed(i),
      transactions: [transaction({ amount: "41.90" })],
      totals: { currentTotalPriceSet: bag("41.90"), netPaymentSet: bag("41.90") },
      fulfillments: o.fulfilled ? [{ trackingInfo: o.tracking ? [{ number: o.tracking, company: "Other" }] : [] }] : [],
    }),
    agreements: [agreement("OrderAgreement", placed(i), [sale({ total: "41.90", lineItem: `gid://shopify/LineItem/${n}1` })])],
    refunds: [],
  });
  await env.sync(gid(n));
  return id;
}

beforeAll(async () => {
  env = await openFinanceSyncEnv();
  for (let i = 0; i < N; i++) {
    // Половину номерів інший застосунок записав у Shopify з пробілом.
    const number = i % 2 ? NUMBER(i) : `${NUMBER(i).slice(0, 4)} ${NUMBER(i).slice(4)}`;
    orderIds.push(await createOrder(i, { fulfilled: i < FULFILLED, tracking: number }));
  }
}, 120_000);
afterAll(() => env.close());
beforeEach(async () => {
  await env.db.delete(settings).where(inArray(settings.key, ["state.nova_post_cabinet", "state.nova_post_review"]));
});

type Raw = Record<string, unknown> & { number: string };
/** Рядок списку кабінету для i-го замовлення. */
const row = (i: number, over: Record<string, unknown> = {}): Raw => ({
  id: `np-${i}`,
  number: NUMBER(i),
  status: "Accepted",
  createdAt: new Date(Date.parse(placed(i)) + 2 * 86_400_000).toISOString(),
  deletedAt: null,
  clientOrder: null,
  payerType: "Sender",
  sender: { countryCode: "UA" },
  recipient: { countryCode: COUNTRIES[i % COUNTRIES.length], name: "Zxqvan Testerson", phone: "+48555000111" },
  parcels: [],
  services: [],
  invoice: { type: "Invoice", incoterm: "DDP", exportReason: "Selling", currency: "EUR", items: [] },
  ...over,
});
const all = (over: (i: number) => Record<string, unknown> = () => ({})) => Array.from({ length: N }, (_, i) => row(i, over(i)));

function cabinet(items: Raw[], opts: { maxLimit?: number; failFrom?: number; status?: number; body?: unknown } = {}) {
  const calls: { method: string; path: string; limit: number; page: number }[] = [];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/v\.1\.0/, "");
    const limit = Number(u.searchParams.get("limit"));
    const page = Number(u.searchParams.get("page") ?? "1");
    calls.push({ method: init?.method ?? "GET", path, limit, page });
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (path === "/clients/authorization") return json(200, { jwt: "eyJa.eyJb.sig" });
    if (path !== "/shipments" || u.searchParams.has("numbers[]")) return json(404, { errors: { "": "Shipments not found" } });
    if (opts.status) return json(opts.status, { errors: { "": "temporarily unavailable" } });
    if (opts.body !== undefined) return json(200, opts.body);
    if (opts.maxLimit && limit > opts.maxLimit) return json(422, { errors: { limit: [`The limit field must not be greater than ${opts.maxLimit}.`] } });
    if (opts.failFrom && page >= opts.failFrom) return json(503, { errors: { "": "temporarily unavailable" } });
    return json(200, { current_page: page, last_page: Math.max(1, Math.ceil(items.length / limit)), per_page: limit, total: items.length, items: items.slice((page - 1) * limit, page * limit) });
  });
  return { calls, deps: { apiKey: "k", baseUrl: BASE, fetch } };
}
async function refresh(items: Raw[], opts?: Parameters<typeof cabinet>[1]) {
  const api = cabinet(items, opts);
  const r = await refreshCabinet(env.ctx, api.deps);
  return { r, calls: api.calls, state: await loadCabinetState(env.ctx) };
}
const certain = (s: CabinetState | null) => new Map((s?.matches ?? []).filter((m) => m.certain).map((m) => [m.number, m.orderIds]));

describe("прочитати, зіставити, зберегти", () => {
  it("номери відстеження з Shopify дають збіг без жодного clientOrder; у базі нічого, крім стану, не змінюється", async () => {
    const before = await env.db.select().from(orderExternalWaybills);
    expect(before).toHaveLength(FULFILLED);
    const ordersBefore = await env.db.select().from(orders).orderBy(orders.id);
    const { r, calls, state } = await refresh(all());
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.shipments).toHaveLength(N);
    expect(r.window).toEqual({ total: N, pages: [1], complete: true, coveredSince: null });
    expect(calls.filter((c) => c.path === "/shipments")).toEqual([{ method: "GET", path: "/shipments", limit: CABINET_PAGE_SIZE, page: 1 }]);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    for (let i = 0; i < N; i++) {
      expect(r.matches.get(`np-${i}`)).toEqual(
        i < FULFILLED ? { kind: "matched", by: "tracking_number", orderIds: [orderIds[i]], warnings: [], possible: [] } : { kind: "unmatched", reason: "no_identifier", possible: [] },
      );
    }
    expect(state).toMatchObject({ complete: true, coveredSince: row(0).createdAt, deleted: [] });
    expect(certain(state)).toEqual(new Map(orderIds.slice(0, FULFILLED).map((id, i) => [NUMBER(i), [id]])));
    expect(await env.db.select().from(orderExternalWaybills)).toEqual(before);
    expect(await env.db.select().from(orders).orderBy(orders.id)).toEqual(ordersBefore);
    expect(await env.db.select().from(shipments)).toEqual([]);
  });

  it("номер замовлення в тексті: накладні з номером відстеження доводять формат, і знаходяться ще не виконані замовлення", async () => {
    const { r, state } = await refresh(all((i) => ({ clientOrder: `${4001 + i}-1` })));
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.matches.get("np-35")).toEqual({ kind: "matched", by: "order_digits", orderIds: [orderIds[35]], warnings: [], possible: [] });
    expect(certain(state).size).toBe(N);
    // Чужий лічильник того самого діапазону — не збіг: накладні з номером відстеження його спростовують.
    const foreign = await refresh(all((i) => ({ clientOrder: String(4001 + ((i * 7) % N)) })));
    if (!foreign.r.ok) throw new Error("failed");
    const wrong = [...foreign.r.matches].filter(([ref, m]) => m.kind === "matched" && !m.orderIds.includes(orderIds[Number(ref.slice(3))]!));
    expect(wrong).toEqual([]);
    expect(certain(foreign.state).size).toBe(FULFILLED);
  });

  it("одна накладна лише з номером замовлення — «можливо» (certain: false), а не «так»", async () => {
    const { state } = await refresh([row(35, { clientOrder: "#4036" })]);
    expect(state?.matches).toEqual([{ number: NUMBER(35), orderIds: [orderIds[35]], certain: false, seenAt: expect.any(String) }]);
  });

  it("номер місця посилки (parcels[].number) та invoice.customerNumber теж знаходять замовлення", async () => {
    // Shopify знає номер МІСЦЯ, а накладна має інший; номер замовлення інший застосунок записав у customerNumber.
    const items = all((i) => (i < FULFILLED ? { number: `2045${String(7_000_000 + i).padStart(10, "0")}`, parcels: [{ number: NUMBER(i) }] } : {}));
    const places = await refresh(items);
    if (!places.r.ok) throw new Error("failed");
    expect(certain(places.state)).toEqual(new Map(orderIds.slice(0, FULFILLED).map((id, i) => [`2045${String(7_000_000 + i).padStart(10, "0")}`, [id]])));
    const texts = await refresh(all((i) => ({ invoice: { customerNumber: `${4001 + i}-1`, items: [] } })));
    if (!texts.r.ok) throw new Error("failed");
    expect(texts.r.matches.get("np-35")).toEqual({ kind: "matched", by: "order_digits", orderIds: [orderIds[35]], warnings: [], possible: [] });
  });

  it("накладні по Україні на доказ формату не впливають, але за номером відстеження теж зіставляються", async () => {
    // 10 накладних ще не виконаних замовлень доводять формат «9999-9» самі: номерів відстеження в цих замовлень немає.
    const international = Array.from({ length: N - FULFILLED }, (_, k) => row(FULFILLED + k, { clientOrder: `${4001 + FULFILLED + k}-1` }));
    const expected = new Map(international.map((w, k) => [w.number, [orderIds[FULFILLED + k]]]));
    expect(certain((await refresh(international)).state)).toEqual(expected);
    // 30 «українських» накладних з іншим лічильником того самого вигляду цього доказу не псують і самі замовленням не належать.
    const domestic = Array.from({ length: 30 }, (_, i) => row(100 + i, { recipient: { countryCode: "UA" }, clientOrder: `${4001 + i}-1` }));
    expect(certain((await refresh([...international, ...domestic])).state)).toEqual(expected);
    // Без пам'яті попередніх читань: лише те, що дає це читання.
    await env.db.delete(settings).where(eq(settings.key, "state.nova_post_cabinet"));
    const known = await refresh([row(3, { recipient: { countryCode: "UA" } })]);
    expect(certain(known.state)).toEqual(new Map([[NUMBER(3), [orderIds[3]]]]));
  });

  it("видалені накладні — окремо; зворотні (надіслані не з України) захисту від дублів не стосуються", async () => {
    const { r, state } = await refresh([row(0), row(1, { status: "Deleted", deletedAt: "2026-12-01T00:00:00Z" }), row(2, { status: "Deleted" }), row(3, { sender: { countryCode: "DE" }, recipient: { countryCode: "UA" } })]);
    if (!r.ok) throw new Error("failed");
    expect(state?.deleted).toEqual([NUMBER(1), NUMBER(2)]);
    expect([...certain(state).keys()]).toEqual([NUMBER(0)]);
    expect(r.matches.has("np-1")).toBe(false);
  });

  it("накладні, які створив сам застосунок, у стані не з'являються; прив'язана вручну — з'являється", async () => {
    const made = async (i: number, over: Partial<typeof shipments.$inferInsert>) => {
      const own = { carrierReference: `OT-${4001 + i}-1-AB12CD34`, carrierShipmentId: `np-${i}`, waybillNumber: NUMBER(i), trackingNumber: NUMBER(i) };
      await env.db.insert(shipments).values({ orderId: orderIds[i]!, carrierCode: "nova_post", mode: "live", status: "created", createdBy: "test-owner", ...own, ...over });
    };
    try {
      await made(30, {});
      await made(31, { carrierShipmentId: `manual:${NUMBER(31)}`, carrierReference: `MANUAL-${NUMBER(31)}` });
      // Відповідь перевізника загубилася: номера в застосунку немає, але накладна має його reference.
      await made(32, { status: "unknown", carrierShipmentId: null, waybillNumber: null, trackingNumber: null });
      const { r, state } = await refresh([row(30), row(31), row(32, { clientOrder: "OT-4033-1-AB12CD34" })]);
      if (!r.ok) throw new Error("failed");
      for (const i of [30, 31, 32]) expect(r.matches.get(`np-${i}`)).toMatchObject({ kind: "matched", by: "app_shipment", orderIds: [orderIds[i]] });
      expect(certain(state)).toEqual(new Map([[NUMBER(31), [orderIds[31]]]]));
    } finally {
      await env.db.delete(shipments);
    }
  });
});

describe("збої й межі", () => {
  it("немає ключа — без запитів і без запису; перевізник не відповів — попередній стан лишається", async () => {
    const api = cabinet(all());
    expect(await refreshCabinet(env.ctx, { fetch: api.deps.fetch, baseUrl: BASE })).toEqual({ ok: false, reason: "not_configured", status: null, error: "" });
    expect(api.calls).toEqual([]);
    expect(await loadCabinetState(env.ctx)).toBeNull();

    await refresh(all());
    const saved = await loadCabinetState(env.ctx);
    const { r, state } = await refresh(all(), { status: 503 });
    expect(r).toMatchObject({ ok: false, reason: "fetch_failed", status: 503 });
    expect(state).toEqual(saved);
  });

  it("сервер не приймає limit 100 (422) — по 50 на сторінку", async () => {
    const { r, calls } = await refresh(all(), { maxLimit: CABINET_FALLBACK_PAGE_SIZE });
    expect(r).toMatchObject({ ok: true, window: { complete: true, total: N } });
    expect(calls.filter((c) => c.path === "/shipments").map((c) => c.limit)).toEqual([100, 50]);
    // Інша помилка меншим розміром не «лікується».
    expect((await refresh(all(), { status: 500 })).calls.filter((c) => c.path === "/shipments")).toHaveLength(1);
  });

  it("readAt — момент ДО читання: про накладну, створену, поки кабінет відповідав, стан нічого не стверджує", async () => {
    let clock = Date.parse("2026-12-28T10:00:00Z");
    const { deps } = cabinet(all());
    const slow = async (url: string, init?: RequestInit) => {
      clock += 20_000;
      return deps.fetch(url, init);
    };
    expect((await refreshCabinet({ ...env.ctx, now: () => new Date(clock) }, { ...deps, fetch: slow })).ok).toBe(true);
    expect((await loadCabinetState(env.ctx))?.readAt).toBe("2026-12-28T10:00:00.000Z");
  });

  it("друга сторінка не відповіла: прочитане зберігається, але «прочитано все» не стверджується", async () => {
    // Рік накладних (новіші перші), по 50 на сторінку: 1-ша й остання сторінки є, друга — ні.
    const many = Array.from({ length: 160 }, (_, i) => row(i, { createdAt: new Date(Date.UTC(2026, 11, 20) - i * 86_400_000).toISOString() }));
    const { r, state } = await refresh(many, { failFrom: 2 });
    if (!r.ok) throw new Error("failed");
    expect(r.window).toEqual({ total: 160, pages: [1], complete: false, coveredSince: null });
    expect(state).toMatchObject({ complete: false, coveredSince: null });
    expect(state!.matches.length).toBeGreaterThan(0);
  });

  it("інший магазин стану не бачить", async () => {
    const [store] = await env.db.select({ domain: stores.shopDomain }).from(stores).where(eq(stores.id, "default"));
    expect((await refresh(all())).state).not.toBeNull();
    try {
      await env.db.update(stores).set({ shopDomain: "other.myshopify.com" }).where(eq(stores.id, "default"));
      expect(await loadCabinetState(env.ctx)).toBeNull();
    } finally {
      await env.db.update(stores).set({ shopDomain: store!.domain }).where(eq(stores.id, "default"));
    }
  });

  it("відповідь 200 без списку накладних — збій, а не «накладних немає»: попередній стан лишається", async () => {
    const before = (await refresh([row(0)])).state!;
    for (const body of [{ errors: ["x"] }, { data: [] }, [], "oops"]) {
      const { r, state } = await refresh([], { body });
      expect(r).toMatchObject({ ok: false, reason: "fetch_failed" });
      expect(state).toEqual(before);
    }
  });

  it("пам'ять: накладна, що випала зі списку чи зникла з порожньої відповіді, лишається; видалену кабінет забуває", async () => {
    await refresh([row(0), row(1)]);
    const dropped = (await refresh([row(1)])).state!;
    expect([...certain(dropped).keys()].sort()).toEqual([NUMBER(0), NUMBER(1)].sort());
    const empty = (await refresh([])).state!;
    expect([...certain(empty).keys()].sort()).toEqual([NUMBER(0), NUMBER(1)].sort());
    // «Усього 98», а рядків нуль — не «накладних немає»: стан не змінюється.
    const before = (await loadCabinetState(env.ctx))!;
    const broken = (await refresh([], { body: { current_page: 1, last_page: 1, total: 98, items: [] } })).state!;
    expect(broken).toMatchObject({ readAt: before.readAt, coveredSince: before.coveredSince, matches: before.matches });
    const deleted = (await refresh([row(1), row(0, { status: "Deleted" })])).state!;
    expect([...certain(deleted).keys()]).toEqual([NUMBER(1)]);
  });

  it("deletedAt при чинному статусі — накладна не видалена, а «схожа»: вирішує людина", async () => {
    const { state } = await refresh([row(0, { deletedAt: "2026-12-01T00:00:00Z" })]);
    expect(state!.deleted).toEqual([]);
    expect(state!.matches).toEqual([expect.objectContaining({ number: NUMBER(0), certain: false })]);
  });

  it("повний список свідчить лише від найдавнішої накладної в ньому", async () => {
    const { state } = await refresh([row(0), row(5)]);
    expect(state).toMatchObject({ complete: true, coveredSince: row(0).createdAt });
  });
});

describe("звірка власника на цих самих даних", () => {
  const TYPED = "Qwerty Clientovych";
  it("виконані — не ризик, невиконані з накладною — ризик; текст клієнта не зберігається, не журналюється й не потрапляє в аудит", async () => {
    const logged = [vi.spyOn(logger, "info"), vi.spyOn(logger, "warn"), vi.spyOn(logger, "error")];
    try {
      const items = all((i) => ({ clientOrder: `${TYPED} ${4001 + i}`, invoice: { customerNumber: `Asdfgh ${i}`, items: [] } }));
      const outcome = await runAndSaveReview(env.ctx, cabinet(items).deps);
      if (!outcome.ok) throw new Error(JSON.stringify(outcome));
      expect(outcome.fetch).toEqual({ total: N, pages: [1], complete: true, coveredSince: null });
      expect(outcome.review.orders).toMatchObject({
        waybills: N,
        matched: N,
        by: { tracking_number: FULFILLED, order_name: N - FULFILLED },
        orders: N,
        // Лише 10 не виконаних у Shopify: для них застосунок запропонував би другу накладну.
        risk: { total: N - FULFILLED, orders: Array.from({ length: N - FULFILLED }, (_, k) => `#${4001 + FULFILLED + k}`) },
        shopify: { orders: N, fulfilled: FULFILLED, withNumber: FULFILLED, withoutNumber: 0, notRead: 0, queued: 0, capped: false },
        shapes: { shopifyTracking: [{ value: "99999999999999", n: FULFILLED }], order: [{ value: "#9999", n: N }] },
      });
      const [saved] = await env.db.select({ value: settings.value }).from(settings).where(eq(settings.key, "state.nova_post_review"));
      const [state] = await env.db.select({ value: settings.value }).from(settings).where(eq(settings.key, "state.nova_post_cabinet"));
      const audit = await env.db.select().from(auditLog).where(eq(auditLog.action, "nova_post.waybill_review"));
      expect(audit.at(-1)?.details).toEqual({ read: N, considered: N, pages: 1, planRows: 0, matched: N, by: `tracking_number:${FULFILLED},order_name:${N - FULFILLED}`, risk: N - FULFILLED, tracked: 0 });
      const texts = [saved?.value, state?.value, audit, ...logged.flatMap((s) => s.mock.calls)].map((v) => JSON.stringify(v));
      for (const text of texts) expect(text).not.toMatch(/Qwerty|Clientovych|Asdfgh|Zxqvan|48555000111/);
      // У журналі й аудиті немає навіть номерів накладних і замовлень.
      for (const text of [JSON.stringify(audit), ...logged.flatMap((s) => s.mock.calls).map((c) => JSON.stringify(c))]) expect(text).not.toMatch(/2045\d{10}|#40\d\d/);
    } finally {
      for (const s of logged) s.mockRestore();
    }
  });

  it("замовлення чекало накладну в застосунку, а виконав його в Shopify інший застосунок — уже не ризик, хоч статус у застосунку той самий", async () => {
    const i = FULFILLED + 1;
    const risk = async () => {
      const outcome = await runAndSaveReview(env.ctx, cabinet(all((k) => ({ clientOrder: `${4001 + k}` }))).deps);
      if (!outcome.ok) throw new Error("failed");
      expect(outcome.review.orders.matched).toBe(N);
      return outcome.review.orders.risk;
    };
    const stored = async () => (await env.db.select({ status: orders.status, fulfillment: orders.fulfillmentStatus }).from(orders).where(eq(orders.id, orderIds[i]!)))[0];
    expect((await risk()).orders).toContain(`#${4001 + i}`);
    const before = await stored();
    try {
      await createOrder(i, { fulfilled: true, read: false });
      expect(await stored()).toEqual({ status: before!.status, fulfillment: "fulfilled" });
      const after = await risk();
      expect(after.total).toBe(N - FULFILLED - 1);
      expect(after.orders).not.toContain(`#${4001 + i}`);
    } finally {
      await createOrder(i, { fulfilled: false, read: false });
    }
    expect(await stored()).toEqual(before);
  });

  it("виконані замовлення, які ще не читали, стають у чергу читання один раз; недоступні Shopify не просяться знову", async () => {
    const extra: string[] = [];
    try {
      extra.push(await createOrder(50, { fulfilled: true, read: false }), await createOrder(51, { fulfilled: true, read: false }));
      extra.push(await createOrder(52, { fulfilled: true, tracking: null })); // прочитано: номера в Shopify немає
      extra.push(await createOrder(53, { fulfilled: true, read: false }));
      await env.db.execute(sql`insert into order_shopify_finance (order_id, flags) values (${extra[3]}, array['order_unreadable'])`);
      const queued = () => env.db.select({ payload: jobs.payload }).from(jobs).where(and(eq(jobs.type, FINANCE_JOB.syncOrder), eq(jobs.status, "queued")));
      await env.db.delete(jobs);
      const first = await runAndSaveReview(env.ctx, cabinet(all()).deps);
      if (!first.ok) throw new Error("failed");
      expect(first.review.orders.shopify).toMatchObject({ fulfilled: FULFILLED + 4, withNumber: FULFILLED, withoutNumber: 1, notRead: 3, queued: 2 });
      expect((await queued()).map((j) => (j.payload as { orderGid: string }).orderGid).sort()).toEqual([gid(4051), gid(4052)]);
      // Повторна звірка нових завдань не додає: ті самі вже чекають.
      const second = await runAndSaveReview(env.ctx, cabinet(all()).deps);
      expect(second.ok && second.review.orders.shopify.queued).toBe(0);
      expect(await queued()).toHaveLength(2);
      expect(REVIEW_FACTS_QUEUE_LIMIT).toBe(50);
    } finally {
      await env.db.delete(jobs);
      if (extra.length > 0) await env.db.delete(orders).where(inArray(orders.id, extra));
    }
  });
});

describe("великі обсяги", () => {
  it("більше замовлень, ніж читається за раз: найновіші + ті, що їх знайшов номер відстеження; межа видна", async () => {
    const ref = (i: number, over: Partial<MatchWaybill> = {}): MatchWaybill => ({ ref: String(i), numbers: [NUMBER(i)], clientOrder: null, customerNumber: null, country: COUNTRIES[i % 10]!, createdAt: "2026-12-20T10:00:00Z", ...over });
    const now = new Date("2026-12-28T10:00:00Z");
    const small = await loadMatchContext(env.db, [ref(0)], now);
    expect(small.meta).toMatchObject({ orders: N, capped: false });
    try {
      // Копії одного замовлення, новіші за всі справжні: разом із ними — на одне більше за межу.
      await env.db.execute(sql`insert into orders select (jsonb_populate_record(o, jsonb_build_object('id', gen_random_uuid(), 'order_number', '#' || (50000 + g),
        'shopify_order_id', 'gid://shopify/Order/' || (9000000 + g), 'placed_at', '2026-12-10T00:00:00Z'::timestamptz + (g || ' seconds')::interval))).*
        from orders o, generate_series(1, ${sql.raw(String(MATCH_ORDER_LIMIT - N + 1))}) g where o.id = ${orderIds[0]}`);
      const many = await loadMatchContext(env.db, [ref(0)], now);
      expect(many.meta).toMatchObject({ capped: true });
      // Найстаріше замовлення (#4001) не вмістилося, але номер відстеження вказує на нього — воно завантажене окремо.
      expect(many.meta.orders).toBe(MATCH_ORDER_LIMIT + 1);
      expect(matchWaybillsToOrders(many.input).get("0")).toMatchObject({ kind: "matched", by: "tracking_number", orderIds: [orderIds[0]], warnings: [] });
    } finally {
      await env.db.delete(orders).where(sql`${orders.orderNumber} like '#5____'`);
    }
  }, 60_000);
});
