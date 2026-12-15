/**
 * Надійність доставки черги сповіщень у Telegram (стабілізація перед запуском): збої процесу й мережі ніколи не дають
 * дубля без позначки, заблокований чат не повторюється, картка комплектації замінює «🆕 Нове замовлення», рядки попередньої
 * версії (818500a) під час розгортання не губляться.
 *
 * Шлях — справжній: відправник (sender.server.ts) → TelegramTransport → клієнт Bot API → сувора підробка Telegram
 * (tests/stage8/telegram/fake-bot-api.ts) через керований fetch:
 * - «процес загинув після того, як Telegram прийняв запит»: fetch отримує відповідь Telegram, після чого будь-який запис у
 *   базу кидає (Proxy над db) — прохід обривається, рядок лишається pending з inflight_at і орендою, як після падіння;
 * - «відповідь загубилась» (Telegram прийняв, відповіді немає — тайм-аут клієнта) і «з'єднання не встановлено»
 *   (ECONNREFUSED — запит не надіслано);
 * - 403 «bot was blocked by the user», 403 «user is deactivated», 400 «chat not found».
 * PGlite (і PostgreSQL з TEST_DATABASE_URL). Робочий режим, вигадані користувачі й замовлення; справжні api.telegram.org і
 * cdn.shopify.com не викликаються.
 */
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { messengerLinks, messengerOutbox } from "~/db/schema";
import { createTelegramClient, type FetchLike } from "~/integrations/telegram/client.server";
import { logger } from "~/lib/logger.server";
import type { OutboxKind } from "~/modules/messenger/constants";
import type { CoreDeps } from "~/modules/messenger/core.server";
import { processInbound } from "~/modules/messenger/core.server";
import { newOrderDedupeKey } from "~/modules/messenger/notifications/enqueue.server";
import { OUTBOX_CRITICAL_KINDS, OUTBOX_PACING, classifySendError, outboxBackoffMs, parseProgress, progressCode } from "~/modules/messenger/notifications/sender.server";
import { TelegramTransport } from "~/modules/telegram/transport.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import { OWNER_IDS, SHOP_OWNER, SHOP_STAFF, STAFF_SUB, addStaff, envelope, ev, linkChat, makeDeps, setPolicy } from "../core/helpers";
import { createFakeBotApi, createFakeShopifyCdn, shopifyCdnPhoto, type FakeBotApi } from "../telegram/fake-bot-api";
import { TOKEN, forbidRealFetch } from "../telegram/helpers";
import { MIN_MS, RecordingTransport, insertOrder, nextDay, optInNewOrders, outbox, pass, plus, resetNotify, send } from "./helpers";

type Db = TestEnv["handle"]["db"];

const OWNER_CHAT = 700_800_001;
const STAFF_CHAT = 700_800_002;
const STAFF_SENDER = { externalId: "700800002", label: "@fictional_picker", languageCode: "uk" };
const CDN = "https://cdn.shopify.com/s/files/1/0000/0001/files";
const RESENT = "🔁 Повторно: це повідомлення могло вже надійти.";
const LOST = Symbol("lost");

/** Мережа між застосунком і Telegram: метод → що станеться з наступними запитами. */
const net: { refuse: string | null; lose: string | null; crashAfter: string | null } = { refuse: null, lose: null, crashAfter: null };

/** db, у якій «процес гине»: після arm() будь-який запис кидає (читання — як завжди). */
function crashableDb(db: Db) {
  let armed = false;
  const WRITES = new Set<PropertyKey>(["update", "insert", "delete", "execute", "transaction"]);
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (armed && WRITES.has(prop)) {
        return () => {
          throw new Error("simulated crash: the process died after Telegram accepted the request");
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  return {
    db: proxy,
    arm: () => {
      armed = true;
    },
    disarm: () => {
      armed = false;
    },
  };
}

describe("outbox delivery reliability through the Bot API (crash, lost response, refused connection, blocked chats, superseded new_order)", () => {
  let env: TestEnv;
  let api: FakeBotApi;
  let transport: TelegramTransport;
  let crash: ReturnType<typeof crashableDb>;
  let linkDeps: CoreDeps;
  let ownerLink = "";
  let staffLink = "";

  const fetchFn: FetchLike = async (url, init) => {
    const method = url.slice(url.lastIndexOf("/") + 1);
    if (net.refuse === method) {
      // Запит не вийшов: з'єднання відхилено (undici: TypeError «fetch failed», cause.code).
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
    }
    const res = await api.fetch(url, init);
    if (net.lose === method) {
      // Telegram прийняв і виконав запит, але відповідь не дійшла: клієнт чекає до свого тайм-ауту.
      const signal = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        if (!signal) return reject(LOST);
        signal.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")), { once: true });
      });
    }
    if (net.crashAfter === method && res.ok) crash.arm();
    return res;
  };

  beforeAll(async () => {
    env = await createTestEnv();
    await setPolicy(env, { allowStaff: true });
    await addStaff(env, STAFF_SUB);
    linkDeps = makeDeps(env, { mode: "production", transport: new RecordingTransport(), ownerIds: OWNER_IDS });
    ownerLink = await linkChat(linkDeps, SHOP_OWNER, String(OWNER_CHAT));
    staffLink = await linkChat(linkDeps, SHOP_STAFF, String(STAFF_CHAT), STAFF_SENDER);
    transport = new TelegramTransport(createTelegramClient(TOKEN, { fetch: fetchFn, timeoutMs: 100, uploadTimeoutMs: 100 }), {
      sleep: async () => {},
      photoFetch: createFakeShopifyCdn().fetch,
    });
    crash = crashableDb(env.handle.db);
  }, 180_000);
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(async () => {
    forbidRealFetch();
    await resetNotify(env);
    net.refuse = null;
    net.lose = null;
    net.crashAfter = null;
    crash.disarm();
    // Кожен тест — «чисті» чати Telegram (fetchFn звертається до поточної підробки).
    api = createFakeBotApi({ photoSource: (url) => shopifyCdnPhoto(url, "image/avif,image/webp,*/*") });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function queue(linkId: string, kind: OutboxKind, payload: Record<string, unknown>, at: Date, dedupeKey = `${kind}:${randomUUID()}`) {
    const [row] = await env.handle.db
      .insert(messengerOutbox)
      .values({ channel: "telegram", linkId, kind, dedupeKey, payload, status: "pending", nextAttemptAt: at, createdAt: at })
      .returning();
    return row!;
  }
  const rowById = async (id: string) => (await env.handle.db.select().from(messengerOutbox).where(eq(messengerOutbox.id, id)))[0]!;
  const card = (n: number, images: readonly string[] = []) => {
    const orderId = randomUUID();
    const items = (images.length > 0 ? images : [null]).map((imageUrl, i) => ({ lineId: randomUUID(), title: `Fictional item ${i + 1}`, variant: null, sku: `OT-${n}-${i}`, quantity: 1, imageUrl }));
    return { orderId, payload: { orderId, orderNumber: `#P${n}`, country: "DE", priority: 0, items, kit: [], box: null, notes: [], test: false } };
  };
  const newOrderPayload = (n: number) => ({ orderId: randomUUID(), orderNumber: `#N${n}`, country: "DE", items: 1, test: false });
  const texts = (chat: number) => api.visible(chat).filter((m) => m.kind === "text").map((m) => m.text!.text);
  const photos = (chat: number) => api.visible(chat).filter((m) => m.kind === "photo");
  const requestsTo = (chat: number) => api.calls.filter((c) => Number(c.params.chat_id) === chat);

  // ---------------------------------------------------------------------------------------------------------------
  // Невідомий результат: падіння процесу, загублена відповідь, з'єднання не встановлено
  // ---------------------------------------------------------------------------------------------------------------

  it("critical kinds: picking_card, problem_alert, action_result (a lost picking card / alert / bulk result is worse than a marked repeat)", () => {
    expect([...OUTBOX_CRITICAL_KINDS].sort()).toEqual(["action_result", "picking_card", "problem_alert"]);
  });

  it("the process dies right after Telegram accepted a picking card: nobody resends during the lease; after it ONE resend marked «🔁 Повторно»; never a third copy", async () => {
    const t0 = nextDay();
    const { payload } = card(1);
    const row = await queue(staffLink, "picking_card", payload, t0);
    net.crashAfter = "sendMessage";
    await expect(send(env, "production", t0, transport, { db: crash.db })).rejects.toThrow(/simulated crash/);
    crash.disarm();
    net.crashAfter = null;
    expect(texts(STAFF_CHAT)).toHaveLength(1);
    const crashed = await rowById(row.id);
    expect(crashed).toMatchObject({ status: "pending", attempts: 0 });
    expect(crashed.inflightAt).not.toBeNull();
    expect(crashed.nextAttemptAt.getTime()).toBe(t0.getTime() + OUTBOX_PACING.leaseMs);

    expect(await send(env, "production", plus(t0, OUTBOX_PACING.leaseMs - 1_000), transport)).toMatchObject({ claimed: 0 });
    const warn = vi.spyOn(logger, "warn");
    expect(await send(env, "production", plus(t0, OUTBOX_PACING.leaseMs + 1_000), transport)).toMatchObject({ claimed: 1, sent: 1 });
    const shown = texts(STAFF_CHAT);
    expect(shown).toHaveLength(2);
    expect(shown[1]).toBe(`${RESENT}\n\n${shown[0]}`);
    expect(await rowById(row.id)).toMatchObject({ status: "sent", attempts: 1, inflightAt: null, errorCode: null });
    expect(warn.mock.calls.find(([e]) => e === "messenger.notify_inflight_recovered")?.[1]).toEqual({ kind: "picking_card", stage: "text", action: "resend" });

    expect(await send(env, "production", plus(t0, 60 * MIN_MS), transport)).toMatchObject({ claimed: 0 });
    expect(texts(STAFF_CHAT)).toHaveLength(2);
  });

  it("the process dies right after Telegram accepted an informational message (new orders): it is NOT resent — skipped «uncertain» after the lease", async () => {
    const t0 = nextDay();
    const row = await queue(ownerLink, "new_order", newOrderPayload(1), t0);
    net.crashAfter = "sendMessage";
    await expect(send(env, "production", t0, transport, { db: crash.db })).rejects.toThrow(/simulated crash/);
    crash.disarm();
    net.crashAfter = null;
    expect(texts(OWNER_CHAT)).toHaveLength(1);
    expect(await send(env, "production", plus(t0, OUTBOX_PACING.leaseMs + 1_000), transport)).toMatchObject({ claimed: 1, sent: 0, skipped: 1, messages: 0 });
    expect(texts(OWNER_CHAT)).toHaveLength(1);
    expect(await rowById(row.id)).toMatchObject({ status: "skipped", errorCode: "uncertain", inflightAt: null });
  });

  it("the process dies right after the album was accepted: the photos are never sent again — only the card text follows (no marker: the text was never sent)", async () => {
    const t0 = nextDay();
    const { payload } = card(2, [`${CDN}/a.jpg?v=1&width=800&format=pjpg`, `${CDN}/b.jpg?v=1&width=800&format=pjpg`]);
    const row = await queue(staffLink, "picking_card", payload, t0);
    net.crashAfter = "sendMediaGroup";
    await expect(send(env, "production", t0, transport, { db: crash.db })).rejects.toThrow(/simulated crash/);
    crash.disarm();
    net.crashAfter = null;
    expect(photos(STAFF_CHAT)).toHaveLength(2);
    expect(texts(STAFF_CHAT)).toHaveLength(0);
    expect(await send(env, "production", plus(t0, OUTBOX_PACING.leaseMs + 1_000), transport)).toMatchObject({ claimed: 1, sent: 1 });
    expect(api.callsOf("sendMediaGroup")).toHaveLength(1);
    expect(photos(STAFF_CHAT)).toHaveLength(2);
    expect(texts(STAFF_CHAT)).toHaveLength(1);
    expect(texts(STAFF_CHAT)[0]).not.toContain(RESENT);
    expect(await rowById(row.id)).toMatchObject({ status: "sent", errorCode: null });
  });

  it("Telegram accepted but the response was lost (timeout): a critical message is resent once with the marker; a second lost response is not retried; informational — skipped at once", async () => {
    const t0 = nextDay();
    const a = await queue(staffLink, "picking_card", card(3).payload, t0);
    net.lose = "sendMessage";
    expect(await send(env, "production", t0, transport)).toMatchObject({ claimed: 1, sent: 0, deferred: 1 });
    expect(await rowById(a.id)).toMatchObject({ status: "pending", attempts: 1, errorCode: "resend.timeout", inflightAt: null });
    expect(texts(STAFF_CHAT)).toHaveLength(1); // Telegram показав його
    net.lose = null;
    expect(await send(env, "production", plus(t0, outboxBackoffMs(1) - 1_000), transport)).toMatchObject({ claimed: 0 });
    expect(await send(env, "production", plus(t0, outboxBackoffMs(1) + 1_000), transport)).toMatchObject({ claimed: 1, sent: 1 });
    expect(texts(STAFF_CHAT)).toEqual([texts(STAFF_CHAT)[0], `${RESENT}\n\n${texts(STAFF_CHAT)[0]}`]);
    expect(await rowById(a.id)).toMatchObject({ status: "sent", attempts: 2, errorCode: null });

    // Повтор теж загубився — третьої копії немає.
    const t1 = plus(t0, 10 * MIN_MS);
    const b = await queue(staffLink, "picking_card", card(4).payload, t1);
    net.lose = "sendMessage";
    await send(env, "production", t1, transport);
    await send(env, "production", plus(t1, outboxBackoffMs(1) + 1_000), transport);
    expect(await rowById(b.id)).toMatchObject({ status: "skipped", errorCode: "uncertain" });
    expect(api.callsOf("sendMessage").filter((c) => String(c.params.text).includes("#P4"))).toHaveLength(2);
    net.lose = null;

    const t2 = plus(t0, 20 * MIN_MS);
    const c = await queue(ownerLink, "new_order", newOrderPayload(2), t2);
    net.lose = "sendMessage";
    expect(await send(env, "production", t2, transport)).toMatchObject({ claimed: 1, skipped: 1 });
    expect(await rowById(c.id)).toMatchObject({ status: "skipped", errorCode: "uncertain", attempts: 0 });
    expect(texts(OWNER_CHAT)).toHaveLength(1);
  });

  it("connection refused BEFORE the request was sent: safe to retry — the attempt is spent, the next pass sends it once, without the marker (both kinds)", async () => {
    const t0 = nextDay();
    const a = await queue(staffLink, "picking_card", card(5).payload, t0);
    const b = await queue(ownerLink, "new_order", newOrderPayload(3), t0);
    net.refuse = "sendMessage";
    expect(await send(env, "production", t0, transport)).toMatchObject({ claimed: 2, sent: 0, deferred: 2 });
    for (const id of [a.id, b.id]) expect(await rowById(id)).toMatchObject({ status: "pending", attempts: 1, errorCode: "network", inflightAt: null });
    expect(api.callsOf("sendMessage")).toHaveLength(0);
    net.refuse = null;
    expect(await send(env, "production", plus(t0, outboxBackoffMs(1) + 1_000), transport)).toMatchObject({ claimed: 2, sent: 2 });
    expect(texts(STAFF_CHAT)).toHaveLength(1);
    expect(texts(OWNER_CHAT)).toHaveLength(1);
    expect([...texts(STAFF_CHAT), ...texts(OWNER_CHAT)].some((t) => t.includes(RESENT))).toBe(false);
  });

  it("error classification: connect-phase network errors → not sent (retry); reset / timeout / 5xx / bad response → uncertain; blocked / deactivated / chat not found → blocked", () => {
    const net = (code: string) => classifySendError({ code: "network", description: `TypeError/${code}` });
    for (const code of ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT", "CERT_HAS_EXPIRED"]) expect(net(code).fate, code).toBe("not_sent");
    for (const code of ["ECONNRESET", "UND_ERR_SOCKET", "EPIPE"]) expect(net(code).fate, code).toBe("uncertain");
    expect(classifySendError({ code: "network", description: "TypeError" }).fate).toBe("uncertain");
    expect(classifySendError({ code: "timeout", description: "AbortError" }).fate).toBe("uncertain");
    expect(classifySendError({ code: "api_502", description: "Bad Gateway" }).fate).toBe("uncertain");
    expect(classifySendError({ code: "invalid_response" }).fate).toBe("uncertain");
    expect(classifySendError({ code: "api_403", description: "Forbidden: bot was blocked by the user" })).toMatchObject({ fate: "blocked", blockCode: "bot_blocked", code: "bot_blocked" });
    expect(classifySendError({ code: "api_403", description: "Forbidden: user is deactivated" })).toMatchObject({ fate: "blocked", blockCode: "user_deactivated" });
    expect(classifySendError({ code: "api_400", description: "Bad Request: chat not found" })).toMatchObject({ fate: "blocked", blockCode: "chat_not_found" });
    expect(classifySendError({ code: "api_403", description: "Forbidden: bot can't initiate conversation with a user" })).toMatchObject({ fate: "blocked", blockCode: "chat_forbidden" });
    expect(classifySendError({ code: "api_400", description: "Bad Request: message text is empty" })).toMatchObject({ fate: "rejected", permanent: true });
    // Хід рядка: альбом / окремі фото / повтор; і коди попередньої версії («photos.<n>», «rate_limited»).
    expect(parseProgress("photos.2")).toEqual({ photos: 2, single: false, resend: false, code: null });
    expect(parseProgress("photos.1.single.rate_limited")).toEqual({ photos: 1, single: true, resend: false, code: "rate_limited" });
    expect(parseProgress("photos.3.resend.timeout")).toEqual({ photos: 3, single: false, resend: true, code: "timeout" });
    expect(parseProgress("resend.timeout")).toEqual({ photos: 0, single: false, resend: true, code: "timeout" });
    expect(parseProgress("rate_limited")).toEqual({ photos: 0, single: false, resend: false, code: "rate_limited" });
    for (const code of ["photos.3.single.resend.api_500", "resend", "photos.0.single", "network"]) expect(progressCode(parseProgress(code)), code).toBe(code);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Заблокований / недоступний чат
  // ---------------------------------------------------------------------------------------------------------------

  it("403 «bot was blocked by the user»: the link is marked unavailable, the row fails at once, the chat's other rows are skipped without requests; other chats unaffected", async () => {
    const t0 = nextDay();
    const a = await queue(staffLink, "picking_card", card(6).payload, plus(t0, -1));
    const b = await queue(staffLink, "picking_card", card(7).payload, t0);
    const c = await queue(ownerLink, "new_order", newOrderPayload(4), t0);
    api.block(STAFF_CHAT);
    const warn = vi.spyOn(logger, "warn");
    expect(await send(env, "production", t0, transport)).toMatchObject({ claimed: 3, sent: 1, failed: 1, skipped: 1 });
    expect(await rowById(a.id)).toMatchObject({ status: "failed", errorCode: "bot_blocked", attempts: 1, inflightAt: null });
    expect(await rowById(b.id)).toMatchObject({ status: "skipped", errorCode: "chat_blocked" });
    expect(await rowById(c.id)).toMatchObject({ status: "sent" });
    expect(requestsTo(STAFF_CHAT)).toHaveLength(1);
    const [link] = await env.handle.db.select().from(messengerLinks).where(eq(messengerLinks.id, staffLink));
    expect(link).toMatchObject({ status: "active", blockedCode: "bot_blocked" });
    expect(link!.blockedAt).not.toBeNull();
    expect(warn).toHaveBeenCalledWith("messenger.notify_chat_blocked", { kind: "picking_card", code: "bot_blocked" });

    // Нові рядки, поки чат недоступний: skipped без жодного запиту.
    const d = await queue(staffLink, "picking_card", card(8).payload, plus(t0, MIN_MS));
    const before = api.calls.length;
    expect(await send(env, "production", plus(t0, 2 * MIN_MS), transport)).toMatchObject({ claimed: 1, skipped: 1 });
    expect(await rowById(d.id)).toMatchObject({ status: "skipped", errorCode: "chat_blocked" });
    expect(api.calls.length).toBe(before);
  });

  it("a blocked link gets nothing queued (sources skip it); ANY update from that chat lifts the block and the next order's card arrives", async () => {
    const t0 = nextDay();
    await pass(env, "production", t0);
    await env.handle.db.update(messengerLinks).set({ blockedAt: t0, blockedCode: "bot_blocked" }).where(eq(messengerLinks.id, staffLink));
    const o1 = await insertOrder(env, { createdAt: plus(t0, MIN_MS) });
    await pass(env, "production", plus(t0, 2 * MIN_MS));
    expect((await outbox(env, { linkId: staffLink })).filter((r) => r.status === "pending")).toEqual([]);
    expect((await outbox(env, { linkId: ownerLink, kind: "new_order" })).map((r) => r.dedupeKey)).toEqual([newOrderDedupeKey(o1.id)]);

    // Будь-яке оновлення з цього чату (тут — довільний текст) знімає позначку.
    const r = await processInbound(linkDeps, envelope(String(STAFF_CHAT), ev.text("привіт"), { sender: STAFF_SENDER, at: plus(t0, 3 * MIN_MS) }));
    expect(r.outcome).not.toBe("duplicate");
    const [link] = await env.handle.db.select().from(messengerLinks).where(eq(messengerLinks.id, staffLink));
    expect([link!.blockedAt, link!.blockedCode]).toEqual([null, null]);

    const o2 = await insertOrder(env, { createdAt: plus(t0, 4 * MIN_MS) });
    await pass(env, "production", plus(t0, 5 * MIN_MS));
    expect((await outbox(env, { linkId: staffLink, kind: "picking_card" })).map((x) => x.dedupeKey)).toEqual([`picking:${o2.id}`]);
    await send(env, "production", plus(t0, 6 * MIN_MS), transport);
    expect(texts(STAFF_CHAT).some((t) => t.includes(o2.number))).toBe(true);
  });

  it("«user is deactivated» (403) and «chat not found» (400) block the link too (with their own code); other 400s only fail the row", async () => {
    for (const [errorCode, description, code] of [
      [403, "Forbidden: user is deactivated", "user_deactivated"],
      [400, "Bad Request: chat not found", "chat_not_found"],
    ] as const) {
      await resetNotify(env);
      const t0 = nextDay();
      const a = await queue(staffLink, "picking_card", card(9).payload, t0);
      api.inject("sendMessage", () => ({ errorCode, description }));
      await send(env, "production", t0, transport);
      expect(await rowById(a.id), code).toMatchObject({ status: "failed", errorCode: code });
      const [link] = await env.handle.db.select().from(messengerLinks).where(eq(messengerLinks.id, staffLink));
      expect(link!.blockedCode, code).toBe(code);
    }
    await resetNotify(env);
    const t1 = nextDay();
    const b = await queue(staffLink, "picking_card", card(10).payload, t1);
    api.inject("sendMessage", () => ({ errorCode: 400, description: "Bad Request: can't parse entities: unexpected end tag" }));
    await send(env, "production", t1, transport);
    expect(await rowById(b.id)).toMatchObject({ status: "failed", errorCode: "api_400" });
    const [link] = await env.handle.db.select().from(messengerLinks).where(eq(messengerLinks.id, staffLink));
    expect(link!.blockedAt).toBeNull();
  });

  // ---------------------------------------------------------------------------------------------------------------
  // «🆕 Нове замовлення» замінено карткою комплектації; рядки попередньої версії під час розгортання
  // ---------------------------------------------------------------------------------------------------------------

  it("a pending new_order for a worker who gets picking cards (queued by the previous version) is superseded when the card is queued; the tombstone stops a late insert by the previous version; the owner's new_order stays", async () => {
    const t0 = nextDay();
    await pass(env, "production", t0);
    const o = await insertOrder(env, { createdAt: plus(t0, MIN_MS) });
    // Попередня версія (818500a) не знає карток і поставила працівнику «Нове замовлення» (той самий ключ дедуплікації).
    const old = await queue(staffLink, "new_order", { orderId: o.id, orderNumber: o.number, country: "DE", items: 1, test: false }, plus(t0, MIN_MS), newOrderDedupeKey(o.id));
    await pass(env, "production", plus(t0, 2 * MIN_MS));
    expect(await rowById(old.id)).toMatchObject({ status: "skipped", errorCode: "superseded" });
    expect((await outbox(env, { linkId: staffLink, kind: "picking_card" })).map((r) => r.status)).toEqual(["pending"]);
    expect((await outbox(env, { linkId: ownerLink, kind: "new_order" })).map((r) => r.status)).toEqual(["pending"]);

    // Друге замовлення: спершу картка (нова версія), потім попередня версія пробує поставити «Нове замовлення» — надгробок.
    const o2 = await insertOrder(env, { createdAt: plus(t0, 3 * MIN_MS) });
    await pass(env, "production", plus(t0, 4 * MIN_MS));
    const late = await env.handle.db
      .insert(messengerOutbox)
      .values({ channel: "telegram", linkId: staffLink, kind: "new_order", dedupeKey: newOrderDedupeKey(o2.id), payload: { orderId: o2.id, orderNumber: o2.number, country: "DE", items: 1, test: false }, status: "pending", nextAttemptAt: plus(t0, 4 * MIN_MS), createdAt: plus(t0, 4 * MIN_MS) })
      .onConflictDoNothing({ target: [messengerOutbox.linkId, messengerOutbox.dedupeKey] })
      .returning();
    expect(late).toEqual([]);
    const tomb = (await outbox(env, { linkId: staffLink, kind: "new_order" })).find((r) => r.dedupeKey === newOrderDedupeKey(o2.id))!;
    expect(tomb).toMatchObject({ status: "skipped", errorCode: "superseded", attempts: 0 });

    // Відправник: працівник отримує лише картки; надгробки не надсилаються.
    await send(env, "production", plus(t0, 5 * MIN_MS), transport);
    const staffTexts = texts(STAFF_CHAT);
    expect(staffTexts.filter((t) => t.includes("Зібрати замовлення"))).toHaveLength(2);
    expect(staffTexts.some((t) => t.includes("Нов"))).toBe(false);
  });

  it("the sender itself supersedes a claimed pending new_order of a worker with picking cards; a worker who opted in to «Нове замовлення» keeps both", async () => {
    const t0 = nextDay();
    const row = await queue(staffLink, "new_order", newOrderPayload(5), t0);
    await send(env, "production", t0, transport);
    expect(await rowById(row.id)).toMatchObject({ status: "skipped", errorCode: "superseded" });
    expect(requestsTo(STAFF_CHAT)).toHaveLength(0);

    await resetNotify(env);
    await optInNewOrders(env, staffLink);
    try {
      const t1 = nextDay();
      await pass(env, "production", t1);
      const o = await insertOrder(env, { createdAt: plus(t1, MIN_MS) });
      await pass(env, "production", plus(t1, 2 * MIN_MS));
      const mine = await outbox(env, { linkId: staffLink });
      expect(mine.map((r) => [r.kind, r.status]).sort()).toEqual([
        ["new_order", "pending"],
        ["picking_card", "pending"],
      ]);
      expect(mine.find((r) => r.kind === "new_order")!.dedupeKey).toBe(newOrderDedupeKey(o.id));
    } finally {
      await env.handle.db
        .update(messengerLinks)
        .set({ notificationPrefs: sql`${messengerLinks.notificationPrefs} - 'new_order'` })
        .where(eq(messengerLinks.id, staffLink));
    }
  });

  it("deploy overlap: a row leased by the previous version (no inflight mark) is taken after its lease and sent once without the marker; its legacy photo progress «photos.1» continues photo by photo", async () => {
    const t0 = nextDay();
    const leased = await queue(ownerLink, "new_order", newOrderPayload(6), t0);
    await env.handle.db.update(messengerOutbox).set({ nextAttemptAt: plus(t0, OUTBOX_PACING.leaseMs) }).where(eq(messengerOutbox.id, leased.id));
    const images = [`${CDN}/l1.jpg?v=1&width=800&format=pjpg`, `${CDN}/l2.jpg?v=1&width=800&format=pjpg`, `${CDN}/l3.jpg?v=1&width=800&format=pjpg`];
    const legacy = await queue(staffLink, "picking_card", card(11, images).payload, t0);
    await env.handle.db.update(messengerOutbox).set({ errorCode: "photos.1" }).where(eq(messengerOutbox.id, legacy.id));

    expect(await send(env, "production", t0, transport)).toMatchObject({ claimed: 1, sent: 1 });
    expect(api.callsOf("sendMediaGroup")).toHaveLength(0);
    expect(api.callsOf("sendPhoto").map((c) => new URL(String(c.params.photo)).pathname.split("/").at(-1))).toEqual(["l2.jpg", "l3.jpg"]);
    expect(await rowById(legacy.id)).toMatchObject({ status: "sent", errorCode: null });

    expect(await send(env, "production", plus(t0, OUTBOX_PACING.leaseMs + 1_000), transport)).toMatchObject({ claimed: 1, sent: 1 });
    expect(texts(OWNER_CHAT)).toHaveLength(1);
    expect(texts(OWNER_CHAT)[0]).not.toContain(RESENT);
  });
});
