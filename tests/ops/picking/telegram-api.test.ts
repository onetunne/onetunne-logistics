/**
 * Комплектація у форматі справжнього Telegram: картка picking_card (відправник сповіщень) і кнопки працівника (ядро бота)
 * проходять через СПРАВЖНІЙ клієнт Bot API (createTelegramClient) і транспорт до суворої підробки Telegram
 * (tests/stage8/telegram/fake-bot-api.ts — правила документації Bot API 10.5, стан повідомлень, натискання кнопок, тексти
 * відмов справжнього Telegram). Робочий режим, вигаданий працівник і вигадані замовлення; справжні api.telegram.org і
 * cdn.shopify.com не викликаються (фото «завантажує» модель CDN Shopify з перевірених запитів — shopifyCdnPhoto; запасне
 * завантаження сервером — та сама модель, FakeShopifyCdn).
 *
 * Перевіряється:
 * - кожна позиція окремо (дублікати теж), фото на позицію (≤ 10) одним альбомом (sendMediaGroup), підпис ≤ 1024 і текст
 *   ≤ 4096 після розбору HTML, назви з «<», «&», «"» і емодзі, дуже довгі назви, позиція без фото, 1 / 12 / 30 позицій;
 * - фото JPEG з CDN Shopify — JPEG навіть тоді, коли завантажувач Telegram оголошує WebP / AVIF (format=pjpg); PNG, який
 *   CDN віддав завантажувачу як AVIF, — альбом не прийнято → фото по одному, цей PNG сервер завантажує з CDN (JPEG) і
 *   надсилає файлом;
 * - відмови Telegram на фото (400 «wrong file identifier/HTTP URL specified», «failed to get HTTP URL content», «wrong type
 *   of the web page content», тайм-аут) не гублять картку: текст і кнопки доходять; 429 — відкладено без повтору вже
 *   надісланого; 403 (бота заблоковано) — рядок завершено одразу, чат позначено недоступним (решта — без запитів), будь-яке
 *   повідомлення з чату знімає позначку;
 * - кнопки: на кожне натискання — answerCallbackQuery першим; «Взяти в роботу», «Зібрано», «Запаковано» (підтвердження),
 *   «Немає товару» (позиція → коментар ForceReply → «Без коментаря»), «Інша проблема» (причина → коментар-відповідь),
 *   «Коментар покупця» (protect_content + «Приховати»), «📷 Фото товарів» (фото, що не завантажилось, не губить копію картки);
 *   редагується лише текстове повідомлення (editMessageText на фото Telegram відхиляє); подвійне натискання → «message is
 *   not modified» — без нового повідомлення; запізніла відповідь на кнопку («query is too old») не зупиняє редагування.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { issueEvents, issues, messengerLinks, orderLineItems, orderPacking } from "~/db/schema";
import { createTelegramClient } from "~/integrations/telegram/client.server";
import { PHOTO_DOWNLOAD_ACCEPT } from "~/integrations/telegram/photo-download.server";
import { logger } from "~/lib/logger.server";
import { processInbound, type CoreDeps } from "~/modules/messenger/core.server";
import type { InboundResult } from "~/modules/messenger/types";
import { TelegramTransport } from "~/modules/telegram/transport.server";
import { parseTelegramUpdate } from "~/modules/telegram/webhook.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import { OWNER_IDS, SHOP_STAFF, STAFF_SUB, addStaff, linkChat, makeDeps, setPolicy } from "../../stage8/core/helpers";
import { MIN_MS, insertOrder, nextDay, outbox, pass, plus, resetNotify, send } from "../../stage8/notifications/helpers";
import { createFakeBotApi, createFakeShopifyCdn, shopifyCdnPhoto, type FakeApiCall, type FakeBotApi, type FakeMessage, type FakeShopifyCdn } from "../../stage8/telegram/fake-bot-api";
import { TOKEN, forbidRealFetch } from "../../stage8/telegram/helpers";

const CHAT = 700_600_002;
const ADDRESS = String(CHAT);
/** Найгірший випадок: завантажувач Telegram оголошує AVIF / WebP (його Accept не задокументовано). */
const FETCHER_ACCEPT = "image/avif,image/webp,*/*";
const CDN = "https://cdn.shopify.com/s/files/1/0000/0001/files";
const jpg = (name: string) => `${CDN}/${name}.jpg?v=1700000000`;
/** Ім'я працівника в картці (рядок staff_members, створений addStaff). */
const WORKER = `Fictional staff ${STAFF_SUB}`;

let env: TestEnv;
let api: FakeBotApi;
let cdn: FakeShopifyCdn;
let deps: CoreDeps;
let transport: TelegramTransport;
let staffLink = "";
let nowMs = Date.now();

const defaultPhotos = (url: string) => shopifyCdnPhoto(url, FETCHER_ACCEPT);

beforeAll(async () => {
  env = await createTestEnv();
  await setPolicy(env, { personalData: "on_request", allowStaff: true });
  await addStaff(env, STAFF_SUB);
  api = createFakeBotApi({ now: () => nowMs, photoSource: defaultPhotos });
  cdn = createFakeShopifyCdn();
  transport = new TelegramTransport(createTelegramClient(TOKEN, { fetch: api.fetch, timeoutMs: 100 }), { sleep: async () => {}, photoFetch: cdn.fetch });
  deps = makeDeps(env, { mode: "production", transport, now: () => new Date(nowMs), ownerIds: OWNER_IDS });
  staffLink = await linkChat(deps, SHOP_STAFF, ADDRESS);
}, 180_000);
afterAll(async () => {
  await env?.close();
});
beforeEach(async () => {
  forbidRealFetch();
  await resetNotify(env);
  api.photoSource = defaultPhotos;
  api.inject("sendPhoto", null);
  api.inject("sendMediaGroup", null);
  api.inject("sendMessage", null);
  api.unblock(CHAT);
  cdn.behaviour = null;
  cdn.requests.length = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------------------------------------------
// Помічники
// ---------------------------------------------------------------------------------------------------------------

interface Line {
  title: string;
  variant?: string | null;
  sku?: string | null;
  quantity?: number;
  image?: string | null;
}

/** Нове оплачене замовлення з позиціями поза каталогом (назва / варіант / SKU / фото — як у знімку позиції). */
async function newOrder(lines: readonly Line[]) {
  const t0 = nextDay();
  nowMs = t0.getTime();
  await pass(env, "production", t0);
  const o = await insertOrder(env, { createdAt: plus(t0, MIN_MS), items: 0 });
  await env.handle.db.insert(orderLineItems).values(
    lines.map((l, i) => ({
      orderId: o.id,
      title: l.title,
      variantTitle: l.variant ?? null,
      sku: l.sku ?? null,
      quantity: l.quantity ?? 1,
      unitPrice: "1.00",
      currency: "EUR",
      position: i,
      imageUrl: l.image ?? null,
    })),
  );
  const r = await pass(env, "production", plus(t0, 2 * MIN_MS));
  expect(r.enqueued.picking).toBe(1);
  return { ...o, t0 };
}

/** Прохід відправника: що побачив працівник і які виклики Bot API були. */
async function deliver(o: { t0: Date }, minute = 3) {
  const at = plus(o.t0, minute * MIN_MS);
  nowMs = at.getTime();
  const before = api.messages(CHAT).length;
  const mark = api.calls.length;
  await send(env, "production", at, transport);
  return { sent: api.messages(CHAT).slice(before), calls: api.calls.slice(mark) };
}

async function cardRow(orderId: string) {
  return (await outbox(env, { kind: "picking_card" })).find((r) => r.dedupeKey === `picking:${orderId}`)!;
}

const shown = (m: FakeMessage) => m.text?.text ?? m.caption?.text ?? "";
const failed = (calls: readonly FakeApiCall[]) => calls.filter((c) => !c.ok).map((c) => `${c.method}: ${c.description}`);

/** Натискання кнопки на повідомленні (як у Telegram) → вебхук-розбір → ядро. Повертає виклики Bot API цієї обробки. */
async function tap(message: FakeMessage, data: string, opts: { lateMs?: number } = {}) {
  const update = api.press(CHAT, message.messageId, data);
  if (opts.lateMs) nowMs += opts.lateMs;
  else nowMs += 2_000;
  const mark = api.calls.length;
  const before = api.messages(CHAT).length;
  const envelope = parseTelegramUpdate(update, new Date(nowMs));
  expect(envelope?.event.kind).toBe("callback");
  const r: InboundResult = await processInbound(deps, envelope!);
  return { r, calls: api.calls.slice(mark), sent: api.messages(CHAT).slice(before), queryId: (update.callback_query as { id: string }).id };
}

/** Натискання кнопки з таким текстом (і id замовлення в даних) на найновішому видимому повідомленні, де вона є. */
async function press(text: string, orderId: string) {
  const message = api
    .visible(CHAT)
    .reverse()
    .find((m) => api.buttons(m).some(([t, d]) => t === text && d.includes(orderId)));
  if (!message) throw new Error(`no visible button «${text}» for this order`);
  const data = api.buttons(message).find(([t, d]) => t === text && d.includes(orderId))![1];
  return { message, data, ...(await tap(message, data)) };
}

/** Кнопка без id замовлення (підтвердження, «Приховати») — на конкретному повідомленні. */
function buttonOn(message: FakeMessage, text: string): string {
  const found = api.buttons(message).find(([t]) => t === text);
  if (!found) throw new Error(`message ${message.messageId} has no button «${text}»`);
  return found[1];
}

async function replyText(text: string, replyTo: number) {
  nowMs += 2_000;
  const mark = api.calls.length;
  const before = api.messages(CHAT).length;
  const update = api.userText(CHAT, text, { replyTo });
  const r = await processInbound(deps, parseTelegramUpdate(update, new Date(nowMs))!);
  return { r, calls: api.calls.slice(mark), sent: api.messages(CHAT).slice(before).filter((m) => m.kind !== "user") };
}

const methods = (calls: readonly FakeApiCall[]) => calls.map((c) => c.method);
const editedId = (calls: readonly FakeApiCall[]) => calls.filter((c) => c.method === "editMessageText").map((c) => c.params.message_id);

// ---------------------------------------------------------------------------------------------------------------
// Доставка картки
// ---------------------------------------------------------------------------------------------------------------

describe("picking card delivery through the Bot API", () => {
  it("1 item with a hostile title: a JPEG photo (format=pjpg, even when Telegram's fetcher advertises WebP/AVIF) with title / variant / SKU / quantity, then the card with «Взяти в роботу» / «Відкрити»; every request accepted", async () => {
    const title = 'Футболка <Premium> & "Co" 😀';
    const o = await newOrder([{ title, variant: "XL / <чорний>", sku: "OT-<1>&2", quantity: 2, image: jpg("fictional-tee") }]);
    const { sent, calls } = await deliver(o);
    expect(failed(calls)).toEqual([]);
    expect(methods(calls)).toEqual(["sendPhoto", "sendMessage"]);
    expect(sent.map((m) => m.kind)).toEqual(["photo", "text"]);
    const [photo, card] = sent as [FakeMessage, FakeMessage];

    const url = new URL(photo.photoUrl!);
    expect([url.searchParams.get("v"), url.searchParams.get("width"), url.searchParams.get("format")]).toEqual(["1700000000", "800", "pjpg"]);
    expect(shown(photo)).toBe(`${title}\nXL / <чорний>\nАртикул: OT-<1>&2\nКількість: 2 шт.`);
    expect(photo.caption!.entities.map((e) => e.type)).toEqual(["bold", "bold"]);
    expect([photo.silent, photo.protect, photo.inline]).toEqual([true, false, null]);

    expect(shown(card)).toContain(`📦 Зібрати замовлення ${o.number}`);
    expect(shown(card)).toContain(`1. ${title} — XL / <чорний> · OT-<1>&2 — × 2`);
    expect(api.buttons(card)).toEqual([
      ["✋ Взяти в роботу", `pk:take:${o.id}`],
      ["📋 Відкрити", `pk:c:${o.id}`],
    ]);
    expect(card.protect).toBe(false);
    expect((await cardRow(o.id)).status).toBe("sent");
  });

  it("12 items: each item on its own line (duplicates too), ≤ 10 photos in one album attempt, a 500-character title clipped, no-photo item listed; a PNG served to Telegram as AVIF makes it refuse the album → photos one by one, and that PNG is downloaded from the CDN as JPEG and uploaded — no photo lost", async () => {
    const long = `Дуже довга назва товару ${"<&> ".repeat(120)}`.slice(0, 500);
    const lines: Line[] = [
      { title: long, variant: "Варіант ".repeat(30), sku: "OT-LONG", image: jpg("long") },
      { title: "Грипси <Soft>", variant: "Чорні", sku: "OT-GR-BLK", image: jpg("grips") },
      { title: "Грипси <Soft>", variant: "Чорні", sku: "OT-GR-BLK", quantity: 3, image: jpg("grips") },
      { title: "Без фото & без варіанта" },
      { title: "PNG-фото", sku: "OT-PNG", image: `${CDN}/fictional.png?v=1` },
      ...Array.from({ length: 7 }, (_, i): Line => ({ title: `Товар ${i + 6}`, sku: `OT-${i + 6}`, image: jpg(`item-${i + 6}`) })),
    ];
    const o = await newOrder(lines);
    const warn = vi.spyOn(logger, "warn");
    const { sent, calls } = await deliver(o);

    const album = calls.filter((c) => c.method === "sendMediaGroup");
    expect(album).toHaveLength(1);
    expect((album[0]!.params.media as unknown[]).length).toBe(10); // 11 позицій із фото — не більше 10
    expect(album[0]!.params.disable_notification).toBe(true);
    expect(failed(calls)).toEqual(["sendMediaGroup: Bad Request: wrong type of the web page content", "sendPhoto: Bad Request: wrong type of the web page content"]);
    const photoCalls = calls.filter((c) => c.method === "sendPhoto");
    expect(photoCalls).toHaveLength(11); // 10 адрес + 1 файл (PNG)
    expect(String(photoCalls[3]!.params.photo)).toContain("fictional.png");
    expect(photoCalls[4]!.params.photo).toMatchObject({ name: "photo.jpg", type: "image/jpeg" });
    const shownPhotos = sent.filter((m) => m.kind === "photo");
    expect(shownPhotos).toHaveLength(10);
    expect(shownPhotos[3]!.photoUpload).toMatchObject({ type: "image/jpeg" });
    expect(shown(shownPhotos[3]!)).toContain("PNG-фото");
    expect(cdn.requests.map((r) => [r.host, new URL(r.url).pathname, r.accept])).toEqual([["cdn.shopify.com", "/s/files/1/0000/0001/files/fictional.png", PHOTO_DOWNLOAD_ACCEPT]]);
    const card = sent.at(-1)!;
    expect(card.kind).toBe("text");
    const text = shown(card);
    for (let n = 1; n <= 12; n++) expect(text).toContain(`\n${n}. `);
    expect(text).toContain("2. Грипси <Soft> — Чорні · OT-GR-BLK — × 1");
    expect(text).toContain("3. Грипси <Soft> — Чорні · OT-GR-BLK — × 3");
    expect(text).toContain("4. Без фото & без варіанта — × 1");
    expect(text.split("\n").find((l) => l.startsWith("1. "))!.length).toBeLessThan(250);
    expect(api.buttons(card).map(([, d]) => d)).toEqual([`pk:take:${o.id}`, `pk:c:${o.id}`]);
    for (const m of shownPhotos) expect(m.caption!.text.length).toBeLessThanOrEqual(1024);
    expect((await cardRow(o.id)).status).toBe("sent");
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/cdn\.shopify\.com|fictional/);
  });

  it("30 items with long titles: the card is split into parts ≤ 4096 (buttons under the last part only); «Взяти в роботу» there edits that text message", async () => {
    const o = await newOrder(Array.from({ length: 30 }, (_, i): Line => ({ title: `${i + 1}-й товар з дуже довгою назвою ${"Назва ".repeat(30)}`, variant: "Колір / розмір ".repeat(6), sku: `OT-${"X".repeat(70)}-${i}` })));
    const { sent, calls } = await deliver(o);
    expect(failed(calls)).toEqual([]);
    expect(sent.length).toBeGreaterThanOrEqual(2);
    expect(sent.every((m) => m.kind === "text" && m.text!.text.length <= 4096)).toBe(true);
    expect(sent.slice(0, -1).every((m) => m.inline === null)).toBe(true);
    const last = sent.at(-1)!;
    for (let n = 1; n <= 30; n++) expect(sent.map(shown).join("\n")).toContain(`${n}. ${n}-й товар`);
    const r = await tap(last, `pk:take:${o.id}`);
    expect(failed(r.calls)).toEqual([]);
    expect(r.calls[0]!.method).toBe("answerCallbackQuery");
    expect(editedId(r.calls)).toEqual([last.messageId]);
    expect(api.unansweredQueries()).toEqual([]);
  });

  it("photo failures on real Telegram (wrong file identifier, failed to get HTTP URL content, wrong type of the web page content, timeout) never lose the card: the album falls back to single photos, the CDN copy is uploaded where it exists, text and buttons still arrive", async () => {
    const o = await newOrder([
      { title: "A", sku: "OT-A", image: jpg("a-file-id-refused") },
      { title: "B", sku: "OT-B", image: jpg("b-not-found") },
      { title: "C", sku: "OT-C", image: jpg("c-html-page") },
      { title: "D", sku: "OT-D", image: jpg("d-slow") },
      { title: "E", sku: "OT-E", image: jpg("e-ok") },
    ]);
    api.photoSource = (url) => {
      if (url.includes("b-not-found")) return { status: 404, contentType: "text/html; charset=utf-8" };
      if (url.includes("c-html-page")) return { status: 200, contentType: "text/html" };
      if (url.includes("d-slow")) return "hang";
      return defaultPhotos(url);
    };
    // Те саме бачить і сервер, коли завантажує фото сам (B — 404, C — сторінка HTML; A — справжній JPEG).
    cdn.behaviour = (url) => {
      if (url.pathname.includes("b-not-found")) return { status: 404, contentType: "text/html", content: "html" };
      if (url.pathname.includes("c-html-page")) return { contentType: "text/html", content: "html" };
      return undefined;
    };
    api.inject("sendPhoto", (p) => (String(p.photo).includes("a-file-id-refused") ? { errorCode: 400, description: "Bad Request: wrong file identifier/HTTP URL specified" } : undefined));
    const warn = vi.spyOn(logger, "warn");
    const { sent, calls } = await deliver(o);
    expect(failed(calls)).toEqual([
      "sendMediaGroup: Bad Request: failed to get HTTP URL content",
      "sendPhoto: Bad Request: wrong file identifier/HTTP URL specified",
      "sendPhoto: Bad Request: failed to get HTTP URL content",
      "sendPhoto: Bad Request: wrong type of the web page content",
      "sendPhoto: fake: no response (client timeout)",
    ]);
    expect(sent.map((m) => m.kind)).toEqual(["photo", "photo", "text"]);
    expect(shown(sent[0]!)).toContain("A");
    expect(sent[0]!.photoUpload).toMatchObject({ type: "image/jpeg" });
    expect(shown(sent[1]!)).toContain("E");
    // Сервер ходив лише на CDN Shopify і лише по фото, які Telegram відхилив (не по фото з тайм-аутом).
    expect(cdn.hosts()).toEqual(["cdn.shopify.com"]);
    expect(cdn.requests.map((r) => new URL(r.url).pathname.split("/").at(-1))).toEqual(["a-file-id-refused.jpg", "b-not-found.jpg", "c-html-page.jpg"]);
    expect(api.buttons(sent[2]!).map(([t]) => t)).toEqual(["✋ Взяти в роботу", "📋 Відкрити"]);
    expect((await cardRow(o.id)).status).toBe("sent");
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/cdn\.shopify\.com|a-file-id|wrong file|HTTP URL/);
  });

  it("429 (retry_after 30 s) on the album, then on the text: each time the row waits with its progress; the album is shown once, then the card once", async () => {
    const o = await newOrder(["p1", "p2", "p3"].map((n): Line => ({ title: n, image: jpg(n) })));
    api.inject("sendMediaGroup", (_p, n) => (n === 1 ? { errorCode: 429, description: "Too Many Requests: retry after 30", parameters: { retry_after: 30 } } : undefined));
    api.inject("sendMessage", (_p, n) => (n === 1 ? { errorCode: 429, description: "Too Many Requests: retry after 30", parameters: { retry_after: 30 } } : undefined));
    const first = await deliver(o);
    expect(methods(first.calls)).toEqual(["sendMediaGroup"]);
    expect(await cardRow(o.id)).toMatchObject({ status: "pending", errorCode: "rate_limited", attempts: 0 });
    const second = await deliver(o, 10);
    expect(methods(second.calls)).toEqual(["sendMediaGroup", "sendMessage"]);
    expect(await cardRow(o.id)).toMatchObject({ status: "pending", errorCode: "photos.3.rate_limited", attempts: 0 });
    const third = await deliver(o, 20);
    expect(methods(third.calls)).toEqual(["sendMessage"]);
    const all = [...first.sent, ...second.sent, ...third.sent];
    expect(all.filter((m) => m.kind === "photo").map((m) => new URL(m.photoUrl!).pathname)).toEqual(["p1", "p2", "p3"].map((n) => `/s/files/1/0000/0001/files/${n}.jpg`));
    expect(all.filter((m) => m.kind === "text")).toHaveLength(1);
    expect(await cardRow(o.id)).toMatchObject({ status: "sent", attempts: 1, inflightAt: null });
  });

  it("403 (the worker blocked the bot): the row fails at once (no further photos, no text), the chat is marked unavailable and later cards are not even queued; any message from the chat lifts it", async () => {
    const o = await newOrder(["b1", "b2", "b3"].map((n): Line => ({ title: n, image: jpg(n) })));
    api.block(CHAT);
    const { calls } = await deliver(o);
    expect(failed(calls)).toEqual(["sendMediaGroup: Forbidden: bot was blocked by the user"]);
    expect(await cardRow(o.id)).toMatchObject({ status: "failed", errorCode: "bot_blocked" });
    const [link] = await env.handle.db.select().from(messengerLinks).where(eq(messengerLinks.id, staffLink));
    expect(link).toMatchObject({ blockedCode: "bot_blocked", status: "active" });
    expect(link!.blockedAt).not.toBeNull();

    // Нове замовлення, поки чат недоступний: картки в черзі немає (жодного запиту до Telegram).
    const t1 = nextDay();
    nowMs = t1.getTime();
    await pass(env, "production", t1);
    const o2 = await insertOrder(env, { createdAt: plus(t1, MIN_MS), items: 1 });
    await pass(env, "production", plus(t1, 2 * MIN_MS));
    expect((await outbox(env, { kind: "picking_card" })).some((r) => r.dedupeKey === `picking:${o2.id}`)).toBe(false);

    // Працівник розблокував бота й написав — позначку знято; наступна картка доходить.
    api.unblock(CHAT);
    nowMs += 2_000;
    const hello = await processInbound(deps, parseTelegramUpdate(api.userText(CHAT, "/help"), new Date(nowMs))!);
    expect(hello.outcome).not.toBe("duplicate");
    const [after] = await env.handle.db.select().from(messengerLinks).where(eq(messengerLinks.id, staffLink));
    expect([after!.blockedAt, after!.blockedCode]).toEqual([null, null]);
    const o3 = await newOrder([{ title: "Після розблокування", sku: "OT-UB", image: jpg("ub") }]);
    const { sent } = await deliver(o3);
    // (Інші сповіщення того самого проходу — напр. «⏰ Затримка доставки» попередніх замовлень — поза перевіркою.)
    expect(sent.filter((m) => m.kind === "photo" || shown(m).includes(o3.number)).map((m) => m.kind)).toEqual(["photo", "text"]);
    expect((await cardRow(o3.id)).status).toBe("sent");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Кнопки працівника
// ---------------------------------------------------------------------------------------------------------------

describe("worker buttons on the picking card (Telegram semantics)", () => {
  it("take (double tap → «message is not modified», no new message) → picked → «📷 Фото товарів» with a refused photo still re-sends the card → customer comment (protected, hide) → packed after confirmation", async () => {
    const o = await newOrder([
      { title: "Тримач <Pro>", variant: "Чорний", sku: "OT-PH-BLK", image: jpg("holder") },
      { title: "Грипси & Co", sku: "OT-GR", quantity: 2, image: jpg("grips-2") },
    ]);
    const { sent } = await deliver(o);
    const card = sent.find((m) => m.kind === "text")!;

    // Подвійне натискання: обидва запити — з тієї самої картки (до її оновлення).
    const u1 = api.press(CHAT, card.messageId, `pk:take:${o.id}`);
    const u2 = api.press(CHAT, card.messageId, `pk:take:${o.id}`);
    const mark = api.calls.length;
    await processInbound(deps, parseTelegramUpdate(u1, new Date(nowMs))!);
    const afterFirst = api.calls.slice(mark);
    expect(methods(afterFirst)).toEqual(["answerCallbackQuery", "editMessageText"]);
    expect(failed(afterFirst)).toEqual([]);
    expect(editedId(afterFirst)).toEqual([card.messageId]);
    const mark2 = api.calls.length;
    const before = api.messages(CHAT).length;
    await processInbound(deps, parseTelegramUpdate(u2, new Date(nowMs))!);
    const afterSecond = api.calls.slice(mark2);
    expect(methods(afterSecond)).toEqual(["answerCallbackQuery", "editMessageText"]);
    expect(failed(afterSecond)).toEqual([expect.stringMatching(/^editMessageText: Bad Request: message is not modified/)]);
    expect(api.messages(CHAT).length).toBe(before); // «не змінено» — успіх, без нового повідомлення
    expect(api.unansweredQueries()).toEqual([]);
    const taken = api.message(CHAT, card.messageId)!;
    expect(shown(taken)).toContain(`🙋 Узято в роботу: ${WORKER}, `);
    expect(api.buttons(taken).map(([t]) => t)).toEqual(
      expect.arrayContaining(["✔️ Зібрано", "📦 Запаковано", "❗ Немає товару", "⚠️ Інша проблема", "↩️ Відмовитися", "📷 Фото товарів", "💬 Коментар покупця"]),
    );

    const picked = await press("✔️ Зібрано", o.id);
    expect(methods(picked.calls)).toEqual(["answerCallbackQuery", "editMessageText"]);
    expect(failed(picked.calls)).toEqual([]);
    expect(shown(api.message(CHAT, card.messageId)!)).toContain(`✔️ Зібрано: ${WORKER}, `);

    // «📷 Фото товарів» — той самий шлях, що й картка: альбом (тихо). Telegram не прийняв альбом через перше фото →
    // фото по одному: перше — файлом з CDN Shopify, друге — за адресою; копія картки з кнопками доходить.
    api.inject("sendMediaGroup", (_p, n) => (n === 1 ? { errorCode: 400, description: "Bad Request: wrong file identifier/HTTP URL specified" } : undefined));
    api.inject("sendPhoto", (_p, n) => (n === 1 ? { errorCode: 400, description: "Bad Request: wrong file identifier/HTTP URL specified" } : undefined));
    const photos = await press("📷 Фото товарів", o.id);
    expect(methods(photos.calls)).toEqual(["answerCallbackQuery", "sendMediaGroup", "sendPhoto", "sendPhoto", "sendPhoto", "sendMessage"]);
    expect(failed(photos.calls)).toEqual(["sendMediaGroup: Bad Request: wrong file identifier/HTTP URL specified", "sendPhoto: Bad Request: wrong file identifier/HTTP URL specified"]);
    expect(photos.sent.map((m) => m.kind)).toEqual(["photo", "photo", "text"]);
    expect(photos.sent.slice(0, 2).every((m) => m.silent)).toBe(true);
    expect(photos.sent[0]!.photoUpload).toMatchObject({ type: "image/jpeg" });
    const copy = photos.sent[2]!;
    expect(api.buttons(copy).map(([t]) => t)).toEqual(expect.arrayContaining(["📦 Запаковано", "📷 Фото товарів"]));
    api.inject("sendPhoto", null);
    api.inject("sendMediaGroup", null);

    // Без відмов — один альбом і копія картки.
    const again = await press("📷 Фото товарів", o.id);
    expect(methods(again.calls)).toEqual(["answerCallbackQuery", "sendMediaGroup", "sendMessage"]);
    expect(again.sent.map((m) => m.kind)).toEqual(["photo", "photo", "text"]);

    // Коментар покупця: окреме захищене повідомлення з «🙈 Приховати» → видалення.
    const note = await press("💬 Коментар покупця", o.id);
    expect(note.sent).toHaveLength(1);
    expect(note.sent[0]!.protect).toBe(true);
    expect(shown(note.sent[0]!)).toContain("Подзвоніть Олені перед доставкою");
    const hide = await tap(note.sent[0]!, buttonOn(note.sent[0]!, "🙈 Приховати"));
    expect(methods(hide.calls)).toEqual(["answerCallbackQuery", "deleteMessage"]);
    expect(api.message(CHAT, note.sent[0]!.messageId)!.deleted).toBe(true);

    // «Запаковано» → підтвердження (нове повідомлення) → «✅ Підтвердити» → результат редагує повідомлення підтвердження.
    const pack = await press("📦 Запаковано", o.id);
    expect(pack.message.messageId).toBe(again.sent[2]!.messageId); // найновіша картка — копія під фото
    expect(methods(pack.calls)).toEqual(["answerCallbackQuery", "sendMessage"]);
    const confirm = pack.sent[0]!;
    expect(shown(confirm)).toContain(`📦 Запакувати замовлення ${o.number}?`);
    const yes = await tap(confirm, buttonOn(confirm, "✅ Підтвердити"));
    expect(methods(yes.calls)).toEqual(["answerCallbackQuery", "editMessageText"]);
    expect(failed(yes.calls)).toEqual([]);
    expect(editedId(yes.calls)).toEqual([confirm.messageId]);
    expect(shown(api.message(CHAT, confirm.messageId)!)).toContain(`✅ Замовлення ${o.number} запаковано`);
    const [packing] = await env.handle.db.select().from(orderPacking).where(eq(orderPacking.orderId, o.id));
    expect(packing).toMatchObject({ status: "packed" });

    // Жодне натискання не лишилось без відповіді; editMessageText ніколи не йшов на фото.
    expect(api.unansweredQueries()).toEqual([]);
    for (const c of api.callsOf("editMessageText")) expect(api.message(CHAT, Number(c.params.message_id))!.kind).toBe("text");
  });

  it("«❗ Немає товару» → item (duplicates are separate buttons) → ForceReply prompt with inline buttons → «Без коментаря»; «⚠️ Інша проблема» → reason → the comment as a reply", async () => {
    const o = await newOrder([
      { title: "Чохол <Slim>", variant: "Синій", sku: "OT-C1", image: jpg("case") },
      { title: "Чохол <Slim>", variant: "Синій", sku: "OT-C1", image: jpg("case") },
      { title: "Плівка", sku: "OT-F" },
    ]);
    const { sent } = await deliver(o);
    const card = sent.find((m) => m.kind === "text")!;
    await tap(card, `pk:take:${o.id}`);

    const miss = await press("❗ Немає товару", o.id);
    expect(methods(miss.calls)).toEqual(["answerCallbackQuery", "editMessageText"]);
    expect(editedId(miss.calls)).toEqual([card.messageId]);
    const choose = api.message(CHAT, card.messageId)!;
    expect(api.buttons(choose).map(([t]) => t)).toEqual(["1. Чохол <Slim> — Синій", "2. Чохол <Slim> — Синій", "3. Плівка", "Кілька товарів / інше", "📋 До замовлення"]);

    const item = await press("2. Чохол <Slim> — Синій", o.id);
    expect(methods(item.calls)).toEqual(["answerCallbackQuery", "sendMessage"]);
    const promptCall = item.calls[1]!;
    expect(promptCall.params.reply_markup).toMatchObject({ force_reply: true, inline_keyboard: [[{ text: "Без коментаря" }, { text: "Скасувати" }]] });
    const prompt = item.sent[0]!;
    expect(shown(prompt)).toContain("Немає: «Чохол <Slim> — Синій».");

    const skip = await press("Без коментаря", o.id);
    expect(methods(skip.calls)).toEqual(["answerCallbackQuery", "editMessageText"]);
    expect(failed(skip.calls)).toEqual([]);
    expect(editedId(skip.calls)).toEqual([prompt.messageId]);
    expect(shown(api.message(CHAT, prompt.messageId)!)).toContain("Повідомлено: немає товару «Чохол <Slim> — Синій»");
    const missing = await env.handle.db.select().from(issues).where(and(eq(issues.orderId, o.id), eq(issues.code, "PICKING_ITEM_MISSING")));
    expect(missing).toHaveLength(1);

    // Результат «Без коментаря» має кнопку «📋 До замовлення» → картка (редагування) → «⚠️ Інша проблема».
    const back = await press("📋 До замовлення", o.id);
    expect(editedId(back.calls)).toEqual([prompt.messageId]);
    const prob = await press("⚠️ Інша проблема", o.id);
    expect(methods(prob.calls)).toEqual(["answerCallbackQuery", "editMessageText"]);
    expect(editedId(prob.calls)).toEqual([prob.message.messageId]);
    const reason = await press("Товар пошкоджено", o.id);
    expect(methods(reason.calls)).toEqual(["answerCallbackQuery", "sendMessage"]);
    const reply = await replyText("Тріснула <упаковка> & кут", reason.sent[0]!.messageId);
    expect(failed(reply.calls)).toEqual([]);
    expect(reply.sent.map((m) => m.kind)).toEqual(["text"]);
    expect(shown(reply.sent[0]!)).toContain("Повідомлено: Товар пошкоджено.");
    const [problem] = await env.handle.db.select().from(issues).where(and(eq(issues.orderId, o.id), eq(issues.code, "PICKING_PROBLEM")));
    const [event] = await env.handle.db.select().from(issueEvents).where(eq(issueEvents.issueId, problem!.id));
    expect(event!.note).toBe("Тріснула <упаковка> & кут");
    expect(api.unansweredQueries()).toEqual([]);
  });

  it("a late press («query is too old» on answerCallbackQuery) still updates the card", async () => {
    const o = await newOrder([{ title: "Пізно", sku: "OT-LATE", image: jpg("late") }]);
    const { sent } = await deliver(o);
    const card = sent.find((m) => m.kind === "text")!;
    const warn = vi.spyOn(logger, "warn");
    const r = await tap(card, `pk:take:${o.id}`, { lateMs: 60_000 });
    expect(failed(r.calls)).toEqual(["answerCallbackQuery: Bad Request: query is too old and response timeout expired or query ID is invalid"]);
    expect(methods(r.calls)).toEqual(["answerCallbackQuery", "editMessageText"]);
    expect(shown(api.message(CHAT, card.messageId)!)).toContain(`🙋 Узято в роботу: ${WORKER}, `);
    expect(warn).toHaveBeenCalledWith("telegram.transport_ignored", { kind: "answer", code: "api_400" });
  });
});
