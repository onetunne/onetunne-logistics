/**
 * Комплектація (пакет B): джерело сповіщень «picking» (source-picking.server.ts) і надсилання картки picking_card
 * (sender.server.ts — фото альбомом ДО тексту). Робочий режим із вигаданими користувачами Shopify (власник — OWNER_IDS,
 * працівники — рядки staff_members), прив'язки — справжній потік ядра; транспорт — запис у пам'ять (Telegram не
 * викликається). Дані вигадані.
 *
 * Перевіряється: константи вікна збігаються з sources.server.ts; перший прохід — без історії; нове оплачене замовлення →
 * одна картка на кожну прив'язку працівника з packing.perform (власник — типово ні; без packing.perform — ні); повторний
 * прохід / прохід із перемотаним курсором не дублює; які замовлення отримують картку; payload — лише каталог (фото https,
 * width=800 для cdn.shopify.com), без персональних даних і цін; фото надсилаються альбомом (2–10, тихо) перед текстом;
 * альбом не прийнято → фото по одному, невдале фото не зупиняє текст (у журналі — без адреси); 429 на альбомі / тексті /
 * окремому фото — рядок відкладено з ходом («photos.<n>[.single]»), наступний прохід уже надіслане не повторює.
 */
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { auditLog, messengerCursors, orderLineItems, orders, productVariants } from "~/db/schema";
import { TelegramApiError } from "~/integrations/telegram/client.server";
import { logger } from "~/lib/logger.server";
import type { CoreDeps } from "~/modules/messenger/core.server";
import { PICKING_CARD_LIMITS, PICKING_CARD_PAYLOAD, type PickingCardPayload } from "~/modules/messenger/notifications/payloads";
import {
  PICKING_BOUNDARY_LIMIT,
  PICKING_NEW_ORDER_MAX_AGE_MS,
  clipCatalogText,
  pickingCardPayload,
  pickingNoteCodes,
} from "~/modules/messenger/notifications/source-picking.server";
import { NEW_ORDER_MAX_AGE_MS, SOURCE_BOUNDARY_LIMIT, readCursor } from "~/modules/messenger/notifications/sources.server";
import { SIMULATOR_CAPS } from "~/modules/messenger/simulator/transport.server";
import type { MessengerTransport, OutAction } from "~/modules/messenger/types";
import { loadPickingCard } from "~/modules/packing/picking.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import { OWNER_IDS, SHOP_OWNER, SHOP_STAFF, STAFF_SUB, addStaff, linkChat, makeDeps, setPolicy } from "../../stage8/core/helpers";
import { FICTIONAL_PII, MIN_MS, RecordingTransport, insertOrder, nextDay, outbox, pass, plus, resetNotify, send } from "../../stage8/notifications/helpers";

const STAFF2_SUB = "9100000202";
const STAFF3_SUB = "9100000203";
const OWNER_CHAT = "700400001";
const STAFF_CHAT = "700400002";
const STAFF2_CHAT = "700400003";
const STAFF3_CHAT = "700400004";
const CDN = "https://cdn.shopify.com/s/files/1/0000/0001/files/fictional-holder.jpg?v=1";

/** Транспорт-запис із керованою відмовою на альбомі / фото / тексті (адреса фото — лише для перевірки журналу). */
class PhotoTransport implements MessengerTransport {
  readonly channel = "telegram" as const;
  readonly caps = SIMULATOR_CAPS;
  deliveries: Array<{ address: string; action: OutAction }> = [];
  /** n — номер спроби цього виду в цьому чаті (з 1). */
  failPhoto: ((url: string, n: number) => Error | null) | null = null;
  failAlbum: ((n: number) => Error | null) | null = null;
  failMessage: ((n: number) => Error | null) | null = null;
  private counters = new Map<string, number>();
  private next = 500;
  private nth(address: string, kind: string): number {
    const n = (this.counters.get(`${address}|${kind}`) ?? 0) + 1;
    this.counters.set(`${address}|${kind}`, n);
    return n;
  }
  async deliver(address: string, actions: readonly OutAction[]): Promise<Array<number | null>> {
    const ids: Array<number | null> = [];
    for (const action of actions) {
      const err =
        action.kind === "photo"
          ? (this.failPhoto?.(action.url, this.nth(address, "photo")) ?? null)
          : action.kind === "album"
            ? (this.failAlbum?.(this.nth(address, "album")) ?? null)
            : action.kind === "message"
              ? (this.failMessage?.(this.nth(address, "message")) ?? null)
              : null;
      if (err) throw err;
      this.deliveries.push({ address, action });
      ids.push(action.kind === "message" || action.kind === "photo" || action.kind === "album" ? ++this.next : null);
    }
    return ids;
  }
  sent(address: string): OutAction[] {
    return this.deliveries.filter((d) => d.address === address).map((d) => d.action);
  }
}

/** Повідомлення картки комплектації (кнопка «Взяти в роботу»), а не сповіщення «нове замовлення» з тим самим номером. */
const isPickingMessage = (a: OutAction, orderId: string) => a.kind === "message" && (a.buttons ?? []).flat().some((b) => b.callback === `pk:take:${orderId}`);

describe("picking source and picking_card delivery (production mode)", () => {
  let env: TestEnv;
  let deps: CoreDeps;
  const links = { owner: "", staff: "", staff2: "", staff3: "" };

  beforeAll(async () => {
    env = await createTestEnv();
    await setPolicy(env, {});
    await addStaff(env, STAFF_SUB);
    await addStaff(env, STAFF2_SUB);
    await addStaff(env, STAFF3_SUB, { revoke: ["packing.perform"] });
    deps = makeDeps(env, { mode: "production", transport: new RecordingTransport(), ownerIds: OWNER_IDS });
    links.owner = await linkChat(deps, SHOP_OWNER, OWNER_CHAT);
    links.staff = await linkChat(deps, SHOP_STAFF, STAFF_CHAT);
    links.staff2 = await linkChat(deps, { ...SHOP_STAFF, id: `shopify:${STAFF2_SUB}` }, STAFF2_CHAT);
    links.staff3 = await linkChat(deps, { ...SHOP_STAFF, id: `shopify:${STAFF3_SUB}` }, STAFF3_CHAT);
  }, 180_000);
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(async () => {
    await resetNotify(env);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const cards = async () => outbox(env, { kind: "picking_card" });

  it("window constants match sources.server.ts (duplicated there to avoid an import cycle)", () => {
    expect(PICKING_NEW_ORDER_MAX_AGE_MS).toBe(NEW_ORDER_MAX_AGE_MS);
    expect(PICKING_BOUNDARY_LIMIT).toBe(SOURCE_BOUNDARY_LIMIT);
  });

  it("the first pass only sets the cursor: orders that existed before are history (no cards)", async () => {
    const t0 = nextDay();
    await insertOrder(env, { createdAt: plus(t0, -MIN_MS) });
    const first = await pass(env, "production", t0);
    expect(first.enqueued.picking ?? 0).toBe(0);
    expect((await readCursor(env.handle.db, "picking"))!.getTime()).toBe(t0.getTime());
    await pass(env, "production", plus(t0, MIN_MS));
    expect(await cards()).toHaveLength(0);
  });

  it("a new paid order → exactly one card per linked worker with packing.perform (not the owner by default, not staff without the permission); re-scans add nothing", async () => {
    const t0 = nextDay();
    await pass(env, "production", t0);
    const o = await insertOrder(env, { createdAt: plus(t0, MIN_MS), items: 2 });
    const r = await pass(env, "production", plus(t0, 2 * MIN_MS));
    expect(r.enqueued.picking).toBe(2);
    const rows = await cards();
    expect(rows.map((x) => x.linkId).sort()).toEqual([links.staff, links.staff2].sort());
    expect(new Set(rows.map((x) => x.dedupeKey))).toEqual(new Set([`picking:${o.id}`]));
    const payload = PICKING_CARD_PAYLOAD.parse(rows[0]!.payload);
    expect(payload).toMatchObject({ orderId: o.id, orderNumber: o.number, country: "DE", priority: 0, test: false });
    expect(payload.items.map((i) => [i.title, i.quantity])).toEqual([
      ["Fictional item 1", 1],
      ["Fictional item 2", 1],
    ]);
    // Коментар покупця — лише ознака (текст — на явний запит у боті).
    expect(payload.notes).toContain("customer_note");
    const json = JSON.stringify(rows.map((x) => x.payload));
    for (const value of Object.values(FICTIONAL_PII)) expect(json).not.toContain(value);
    expect(json).not.toMatch(/10\.00|EUR|unitPrice|total/);

    // Одне повідомлення на замовлення (знахідка E2E): хто отримує картку, той типово не отримує ще й «🆕 Нове замовлення»;
    // власник (без карток) і працівник без права пакування — отримують «Нове замовлення», як раніше. Для прив'язок із
    // карткою — рядок-«надгробок» skipped «superseded» (старіша версія застосунку під час розгортання вже не вставить
    // «Нове замовлення» з тим самим ключем дедуплікації).
    const newOrderRows = (await outbox(env, { kind: "new_order" })).filter((x) => x.dedupeKey === `new_order:${o.id}`);
    expect(newOrderRows.filter((x) => x.status === "pending").map((x) => x.linkId).sort()).toEqual([links.owner, links.staff3].sort());
    expect(newOrderRows.filter((x) => x.status !== "pending").map((x) => [x.linkId, x.status, x.errorCode]).sort()).toEqual(
      [
        [links.staff, "skipped", "superseded"],
        [links.staff2, "skipped", "superseded"],
      ].sort(),
    );

    // Повторний прохід і прохід із перемотаним курсором (перевідкриття вікна) не дублюють карток.
    expect((await pass(env, "production", plus(t0, 3 * MIN_MS))).enqueued.picking ?? 0).toBe(0);
    await env.handle.db.update(messengerCursors).set({ cursorAt: t0 }).where(eq(messengerCursors.source, "picking"));
    await pass(env, "production", plus(t0, 4 * MIN_MS));
    expect(await cards()).toHaveLength(2);
  });

  it("which orders get a card: paid / review / correction and the packing queue with a waybill, also paid days after checkout; not imported, not old, not cancelled or shipped, not fulfilled in Shopify, not without shippable lines", async () => {
    const t0 = nextDay();
    await pass(env, "production", t0);
    const at = plus(t0, MIN_MS);
    const yes = await Promise.all([
      insertOrder(env, { createdAt: at }),
      insertOrder(env, { createdAt: at, status: "awaiting_review" }),
      insertOrder(env, { createdAt: at, status: "needs_correction" }),
      insertOrder(env, { createdAt: at, status: "waybill_created" }),
      insertOrder(env, { createdAt: at, status: "awaiting_picking" }),
    ]);
    const imported = await insertOrder(env, { createdAt: at });
    await env.handle.db.insert(auditLog).values({ actorId: "system", actorType: "system", action: "shopify.order_imported", entityType: "order", entityId: imported.id, details: {}, createdAt: at });
    const old = await insertOrder(env, { createdAt: at, placedAt: plus(at, -15 * 24 * 60 * MIN_MS) });
    // Оплата переказом через 5 діб після оформлення (у застосунку — з моменту оплати): картка є.
    const latePaid = await insertOrder(env, { createdAt: at, placedAt: plus(at, -5 * 24 * 60 * MIN_MS) });
    const cancelled = await insertOrder(env, { createdAt: at, status: "cancelled" });
    const shipped = await insertOrder(env, { createdAt: at, status: "handed_to_carrier" });
    const fulfilled = await insertOrder(env, { createdAt: at });
    await env.handle.db.update(orders).set({ fulfillmentStatus: "fulfilled" }).where(eq(orders.id, fulfilled.id));
    const partial = await insertOrder(env, { createdAt: at });
    // Частково виконано, але позиції з доставкою ще ні (shippable = false) — картка є.
    await env.handle.db.update(orders).set({ fulfillmentStatus: "partially_fulfilled", shopifyShippableFulfilled: false }).where(eq(orders.id, partial.id));
    const noLines = await insertOrder(env, { createdAt: at, items: 0 });
    const digital = await insertOrder(env, { createdAt: at });
    await env.handle.db.update(orderLineItems).set({ requiresShipping: false }).where(eq(orderLineItems.orderId, digital.id));
    const refunded = await insertOrder(env, { createdAt: at });
    await env.handle.db.update(orderLineItems).set({ currentQuantity: 0 }).where(eq(orderLineItems.orderId, refunded.id));

    await pass(env, "production", plus(t0, 2 * MIN_MS));
    const got = new Set((await outbox(env, { linkId: links.staff, kind: "picking_card" })).map((x) => x.dedupeKey));
    for (const o of [...yes, partial, latePaid]) expect(got.has(`picking:${o.id}`), o.number).toBe(true);
    for (const o of [imported, old, cancelled, shipped, fulfilled, noLines, digital, refunded]) expect(got.has(`picking:${o.id}`), o.number).toBe(false);
    expect(got.size).toBe(yes.length + 2);
  });

  it("payload: catalog title / variant / SKU, effective quantity, real https photo (cdn.shopify.com → width=800), kit, box and note codes", async () => {
    const t0 = nextDay();
    await pass(env, "production", t0);
    const o = await insertOrder(env, { createdAt: plus(t0, MIN_MS), items: 0 });
    const [variant] = await env.handle.db.select().from(productVariants).where(eq(productVariants.sku, "OT-PH-BLK"));
    const [grips] = await env.handle.db.select().from(productVariants).where(eq(productVariants.sku, "OT-GR-BLK"));
    await env.handle.db.update(productVariants).set({ imageUrl: CDN }).where(eq(productVariants.id, variant!.id));
    try {
      await env.handle.db.insert(orderLineItems).values([
        { orderId: o.id, variantId: variant!.id, title: "Snapshot title", variantTitle: "Old", sku: "OLD", quantity: 3, currentQuantity: 2, unitPrice: "19.99", currency: "EUR", position: 0 },
        { orderId: o.id, variantId: grips!.id, title: "Grips", quantity: 1, unitPrice: "5.00", currency: "EUR", position: 1 },
      ]);
      await env.handle.db.update(orders).set({ priority: 2, shopifyLinesPendingAt: plus(t0, MIN_MS) }).where(eq(orders.id, o.id));
      await pass(env, "production", plus(t0, 2 * MIN_MS));
      const [row] = await outbox(env, { linkId: links.staff, kind: "picking_card" });
      const p = PICKING_CARD_PAYLOAD.parse(row!.payload);
      expect(p.priority).toBe(2);
      expect(p.items[0]).toMatchObject({ title: "Тримач телефону Pro", variant: "Чорний", sku: "OT-PH-BLK", quantity: 2 });
      const url = new URL(p.items[0]!.imageUrl!);
      expect([url.hostname, url.searchParams.get("width"), url.searchParams.get("v")]).toEqual(["cdn.shopify.com", "800", "1"]);
      // Демо-фото — відносна адреса: у Telegram його немає (лише підпис).
      expect(p.items[1]).toMatchObject({ sku: "OT-GR-BLK", imageUrl: null });
      expect(p.kit.map((k) => k.name)).toEqual(expect.arrayContaining(["Наклейка з логотипом", "Візитка «Дякуємо»"]));
      expect(p.box).not.toBeNull();
      expect(p.notes).toEqual(expect.arrayContaining(["urgent", "customer_note", "shopify_lines_pending"]));
      expect(JSON.stringify(p)).not.toMatch(/19\.99|5\.00/);
    } finally {
      await env.handle.db.update(productVariants).set({ imageUrl: variant!.imageUrl }).where(eq(productVariants.id, variant!.id));
    }
  });

  /** Замовлення з фото на кожній позиції (варіанти каталогу з адресами CDN) і картки для обох працівників. */
  async function photoOrder(t0: Date, skus: readonly string[], tag: string) {
    await pass(env, "production", t0);
    const o = await insertOrder(env, { createdAt: plus(t0, MIN_MS), items: 0 });
    const vars = await env.handle.db.select().from(productVariants).where(inArray(productVariants.sku, [...skus]));
    const saved = vars.map((v) => [v.id, v.imageUrl] as const);
    for (const [i, v] of vars.entries()) await env.handle.db.update(productVariants).set({ imageUrl: `${CDN}&${tag}=${i}` }).where(eq(productVariants.id, v.id));
    await env.handle.db.insert(orderLineItems).values(vars.map((v, i) => ({ orderId: o.id, variantId: v.id, title: `Line ${i}`, quantity: i + 1, unitPrice: "1.00", currency: "EUR", position: i })));
    await pass(env, "production", plus(t0, 2 * MIN_MS));
    const restore = async () => {
      for (const [id, url] of saved) await env.handle.db.update(productVariants).set({ imageUrl: url }).where(eq(productVariants.id, id));
    };
    return { o, restore };
  }
  const rowFor = async (linkId: string, orderId: string) => (await outbox(env, { linkId, kind: "picking_card" })).find((r) => r.dedupeKey === `picking:${orderId}`)!;
  const albums = (t: PhotoTransport, chat: string) => t.sent(chat).filter((a) => a.kind === "album");
  const photos = (t: PhotoTransport, chat: string) => t.sent(chat).filter((a) => a.kind === "photo");

  it("sending: item photos first as ONE silent album with captions, then one control message with «Take» / «Open»", async () => {
    const t0 = nextDay();
    const { o, restore } = await photoOrder(t0, ["OT-PH-BLK", "OT-GR-BLK"], "a");
    try {
      const transport = new PhotoTransport();
      await send(env, "production", plus(t0, 3 * MIN_MS), transport);
      const sent = transport.sent(STAFF_CHAT).filter((a) => a.kind === "album" || a.kind === "photo" || isPickingMessage(a, o.id));
      expect(sent.map((a) => a.kind)).toEqual(["album", "message"]);
      const album = sent[0]!;
      if (album.kind !== "album") throw new Error("expected an album");
      expect(album.silent).toBe(true);
      expect(album.fallback).toBe("none"); // відправник веде хід сам (фото по одному — його кроки)
      expect(album.photos).toHaveLength(2);
      for (const p of album.photos) expect(p.caption).toContain("OT-");
      const msg = sent[1]!;
      if (msg.kind !== "message") throw new Error("expected a message");
      expect(msg.html).toContain(o.number);
      expect((msg.buttons ?? []).flat().map((b) => b.callback)).toEqual([`pk:take:${o.id}`, `pk:c:${o.id}`]);
      for (const linkId of [links.staff, links.staff2]) expect(await rowFor(linkId, o.id)).toMatchObject({ status: "sent", errorCode: null, inflightAt: null });
      // Власнику картки комплектації типово не надходять.
      expect(transport.sent(OWNER_CHAT).some((a) => a.kind === "album" || a.kind === "photo" || isPickingMessage(a, o.id))).toBe(false);
    } finally {
      await restore();
    }
  });

  it("album refused (400) → photos one by one; a refused photo is logged without its URL and the rest still go, then the text", async () => {
    const t0 = nextDay();
    const { o, restore } = await photoOrder(t0, ["OT-PH-BLK", "OT-GR-BLK"], "b");
    try {
      const transport = new PhotoTransport();
      transport.failAlbum = () => new TelegramApiError({ code: "api_400", method: "sendMediaGroup", description: "Bad Request: wrong type of the web page content" });
      transport.failPhoto = (_url, n) => (n === 1 ? new TelegramApiError({ code: "api_400", method: "sendPhoto", description: "Bad Request: wrong file identifier" }) : null);
      const warn = vi.spyOn(logger, "warn");
      await send(env, "production", plus(t0, 3 * MIN_MS), transport);

      const sent = transport.sent(STAFF_CHAT).filter((a) => a.kind === "album" || a.kind === "photo" || isPickingMessage(a, o.id));
      // Альбом не прийнято; перше окреме фото канал теж не прийняв — друге фото, потім повідомлення.
      expect(sent.map((a) => a.kind)).toEqual(["photo", "message"]);
      expect(sent[0]!.kind === "photo" && sent[0]!.silent).toBe(true);
      const photoWarn = warn.mock.calls.filter((c) => c[0] === "messenger.notify_photo_failed");
      expect(photoWarn).toHaveLength(2); // по одному на кожну прив'язку працівника
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/cdn\.shopify\.com|fictional-holder|wrong file|web page/);
      for (const linkId of [links.staff, links.staff2]) expect((await rowFor(linkId, o.id)).status).toBe("sent");
    } finally {
      await restore();
    }
  });

  it("429 on the album: nothing was shown — the row waits (no attempt spent) and the next pass sends the album once, then the text", async () => {
    const t0 = nextDay();
    const { o, restore } = await photoOrder(t0, ["OT-PH-BLK", "OT-GR-BLK", "OT-PH-WHT"], "c");
    try {
      const transport = new PhotoTransport();
      transport.failAlbum = (n) => (n === 1 ? new TelegramApiError({ code: "api_429", method: "sendMediaGroup", retryAfter: 30 }) : null);
      await send(env, "production", plus(t0, 3 * MIN_MS), transport);
      for (const [linkId, chat] of [
        [links.staff, STAFF_CHAT],
        [links.staff2, STAFF2_CHAT],
      ] as const) {
        expect(await rowFor(linkId, o.id)).toMatchObject({ status: "pending", errorCode: "rate_limited", attempts: 0, inflightAt: null });
        expect(transport.sent(chat)).toEqual([]);
      }
      // До retry_after — нічого; після — альбом один раз і текст.
      await send(env, "production", plus(t0, 3 * MIN_MS + 10_000), transport);
      expect(transport.sent(STAFF_CHAT)).toEqual([]);
      await send(env, "production", plus(t0, 10 * MIN_MS), transport);
      for (const [linkId, chat] of [
        [links.staff, STAFF_CHAT],
        [links.staff2, STAFF2_CHAT],
      ] as const) {
        expect((await rowFor(linkId, o.id)).status).toBe("sent");
        expect(albums(transport, chat)).toHaveLength(1);
        expect(albums(transport, chat)[0]!.kind === "album" && albums(transport, chat)[0]!.photos).toHaveLength(3);
        expect(transport.sent(chat).filter((a) => isPickingMessage(a, o.id))).toHaveLength(1);
      }
    } finally {
      await restore();
    }
  });

  it("album delivered, 429 on the text: progress «photos.3» is kept — the next pass sends only the text (the album never twice)", async () => {
    const t0 = nextDay();
    const { o, restore } = await photoOrder(t0, ["OT-PH-BLK", "OT-GR-BLK", "OT-PH-WHT"], "d");
    try {
      const transport = new PhotoTransport();
      transport.failMessage = (n) => (n === 1 ? new TelegramApiError({ code: "api_429", method: "sendMessage", retryAfter: 30 }) : null);
      await send(env, "production", plus(t0, 3 * MIN_MS), transport);
      expect(await rowFor(links.staff, o.id)).toMatchObject({ status: "pending", errorCode: "photos.3.rate_limited", attempts: 0 });
      expect(albums(transport, STAFF_CHAT)).toHaveLength(1);
      expect(transport.sent(STAFF_CHAT).some((a) => isPickingMessage(a, o.id))).toBe(false);
      await send(env, "production", plus(t0, 10 * MIN_MS), transport);
      expect((await rowFor(links.staff, o.id)).status).toBe("sent");
      expect(albums(transport, STAFF_CHAT)).toHaveLength(1);
      expect(photos(transport, STAFF_CHAT)).toHaveLength(0);
      expect(transport.sent(STAFF_CHAT).filter((a) => isPickingMessage(a, o.id))).toHaveLength(1);
    } finally {
      await restore();
    }
  });

  it("album refused, 429 on the second single photo: progress «photos.1.single» — the next pass continues one by one from photo 2 (no photo twice, no album retry)", async () => {
    const t0 = nextDay();
    const { o, restore } = await photoOrder(t0, ["OT-PH-BLK", "OT-GR-BLK", "OT-PH-WHT"], "e");
    try {
      const transport = new PhotoTransport();
      transport.failAlbum = () => new TelegramApiError({ code: "api_400", method: "sendMediaGroup", description: "Bad Request: failed to get HTTP URL content" });
      transport.failPhoto = (_url, n) => (n === 2 ? new TelegramApiError({ code: "api_429", method: "sendPhoto", retryAfter: 30 }) : null);
      await send(env, "production", plus(t0, 3 * MIN_MS), transport);
      for (const [linkId, chat] of [
        [links.staff, STAFF_CHAT],
        [links.staff2, STAFF2_CHAT],
      ] as const) {
        expect(await rowFor(linkId, o.id)).toMatchObject({ status: "pending", errorCode: "photos.1.single.rate_limited", attempts: 0 });
        expect(photos(transport, chat)).toHaveLength(1);
        expect(transport.sent(chat).some((a) => isPickingMessage(a, o.id))).toBe(false);
      }
      transport.failPhoto = null;
      await send(env, "production", plus(t0, 10 * MIN_MS), transport);
      for (const [linkId, chat] of [
        [links.staff, STAFF_CHAT],
        [links.staff2, STAFF2_CHAT],
      ] as const) {
        expect((await rowFor(linkId, o.id)).status).toBe("sent");
        const shown = photos(transport, chat);
        expect(shown).toHaveLength(3);
        expect(new Set(shown.map((p) => (p.kind === "photo" ? p.url : ""))).size).toBe(3);
        expect(albums(transport, chat)).toHaveLength(0);
        expect(transport.sent(chat).filter((a) => isPickingMessage(a, o.id))).toHaveLength(1);
      }
    } finally {
      await restore();
    }
  });
});

describe("picking card payload helpers (pure)", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await createTestEnv();
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });

  it("clipCatalogText: control characters and spaces collapsed, ≤ max with «…», no broken surrogate pair, empty → null", () => {
    expect(clipCatalogText("  a\u0000\n b ", 10)).toBe("a b");
    expect(clipCatalogText("   ", 10)).toBeNull();
    expect(clipCatalogText(null, 10)).toBeNull();
    expect(clipCatalogText("abcdefghij", 5)).toBe("abcd…");
    const emoji = clipCatalogText(`abc${"😀".repeat(5)}`, 5)!;
    expect(emoji.length).toBeLessThanOrEqual(5);
    expect(/[\ud800-\udbff]…?$/.test(emoji.replace(/…$/, ""))).toBe(false);
  });

  it("note codes: priority, customer note flag, box by weight only / nothing fits, Shopify lines pending", () => {
    const base = { priority: 0 as const, hasCustomerNote: false, box: null, boxReason: null, shopifyLinesPending: false };
    expect(pickingNoteCodes(base)).toEqual([]);
    expect(pickingNoteCodes({ ...base, priority: 2 })).toEqual(["urgent"]);
    expect(pickingNoteCodes({ ...base, priority: 1, hasCustomerNote: true })).toEqual(["high_priority", "customer_note"]);
    expect(pickingNoteCodes({ ...base, box: { id: "b", name: "Box", code: "b", source: "selection" }, boxReason: "weight_only" })).toEqual(["box_by_weight_only"]);
    expect(pickingNoteCodes({ ...base, box: { id: "b", name: "Box", code: "b", source: "manual" }, boxReason: "weight_only" })).toEqual([]);
    expect(pickingNoteCodes({ ...base, boxReason: "too_large" })).toEqual(["no_box_fits"]);
    expect(pickingNoteCodes({ ...base, shopifyLinesPending: true })).toEqual(["shopify_lines_pending"]);
  });

  it("pickingCardPayload from a demo order: strict schema, items capped, no photo for relative demo images; no items → null", async () => {
    const card = await loadPickingCard(env.handle.db, await env.orderId("#1012"));
    const p = pickingCardPayload(card)!;
    expect(PICKING_CARD_PAYLOAD.safeParse(p).success).toBe(true);
    expect(p.items.map((i) => [i.sku, i.quantity, i.imageUrl])).toEqual([
      ["OT-FK-X", 1, null],
      ["OT-PH-WHT", 1, null],
    ]);
    expect(p.notes).toEqual(expect.arrayContaining(["customer_note", "box_by_weight_only"]));
    const many: typeof card = { ...card, items: Array.from({ length: PICKING_CARD_LIMITS.items + 5 }, (_, i) => ({ ...card.items[0]!, lineId: card.items[0]!.lineId.replace(/.{4}$/, String(1000 + i)) })) };
    const cappedPayload = pickingCardPayload(many)!;
    expect(cappedPayload.items).toHaveLength(PICKING_CARD_LIMITS.items);
    // Відкинуті позиції — кількість позицій і штук (картка показує «… та ще 5 поз.» і правильне «усього»).
    expect(cappedPayload).toMatchObject({ omittedLines: 5, omittedUnits: 5 * card.items[0]!.quantity });
    expect("omittedLines" in p).toBe(false);
    expect(pickingCardPayload({ ...card, items: [] })).toBeNull();
    // Строга схема: жодних полів покупця / цін.
    const withExtra = { ...p, customerName: "Fictional" } as unknown as PickingCardPayload;
    expect(PICKING_CARD_PAYLOAD.safeParse(withExtra).success).toBe(false);
    const withPrice = { ...p, items: [{ ...p.items[0]!, price: "10.00" }] };
    expect(PICKING_CARD_PAYLOAD.safeParse(withPrice).success).toBe(false);
    expect(PICKING_CARD_PAYLOAD.safeParse({ ...p, items: [{ ...p.items[0]!, imageUrl: "http://cdn.shopify.com/x.jpg" }] }).success).toBe(false);
  });

  it("the card is built only from catalog data even when the line snapshot differs (no customer fields read)", async () => {
    const id = await env.orderId("#1001");
    const [line] = await env.handle.db.select().from(orderLineItems).where(and(eq(orderLineItems.orderId, id), eq(orderLineItems.sku, "OT-PH-BLK")));
    expect(line).toBeTruthy();
    const card = await loadPickingCard(env.handle.db, id);
    expect(Object.keys(card).sort()).toEqual(
      ["orderId", "orderNumber", "country", "status", "priority", "test", "placedAt", "items", "kit", "box", "boxReason", "hasCustomerNote", "shopifyLinesPending"].sort(),
    );
  });
});
