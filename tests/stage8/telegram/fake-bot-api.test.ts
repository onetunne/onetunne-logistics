/**
 * Перевірка самої підробки Telegram (fake-bot-api.ts, bot-api-rules.ts): вона має відхиляти те, що відхилив би справжній
 * Bot API (документація 10.5), інакше тести транспорту й комплектації показували б «успіх» там, де в справжньому чаті була
 * б помилка. Справжній api.telegram.org не викликається (глобальний fetch заборонено).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TELEGRAM_API_BASE, TelegramApiError, createTelegramClient } from "~/integrations/telegram/client.server";
import { BotApiRuleError, parseTelegramHtml } from "./bot-api-rules";
import { createFakeBotApi, type FakeBotApi } from "./fake-bot-api";
import { TOKEN, forbidRealFetch } from "./helpers";

const CHAT = 700_500_001;

async function raw(api: FakeBotApi, method: string, params: Record<string, unknown>) {
  const res = await api.fetch(`${TELEGRAM_API_BASE}/bot${TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
    redirect: "error",
  });
  return (await res.json()) as { ok: boolean; result?: unknown; error_code?: number; description?: string; parameters?: { retry_after?: number } };
}

async function failure(p: Promise<unknown>): Promise<TelegramApiError> {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(TelegramApiError);
  return e as TelegramApiError;
}

beforeEach(() => forbidRealFetch());
afterEach(() => vi.unstubAllGlobals());

describe("HTML parse_mode (Formatting options → HTML style)", () => {
  it("supported tags and the four named entities → text with UTF-16 entity offsets", () => {
    const p = parseTelegramHtml("<b>#1001</b> &lt;x&gt; &amp; &quot;q&quot; 😀 <i>й</i>");
    expect(p.text).toBe('#1001 <x> & "q" 😀 й');
    expect(p.entities).toEqual([
      { type: "bold", offset: 0, length: 5 },
      { type: "italic", offset: 19, length: 1 },
    ]);
  });

  it("unescaped <, & or >, unknown tags / entities, unclosed or crossed tags are refused (400 can't parse entities)", () => {
    for (const html of ["a < b", "Tom & Jerry", "a > b", "<div>x</div>", "&nbsp;", "<b>x", "<b><i>x</b></i>", "x</b>", '<span class="x">s</span>', "<code><b>x</b></code>"]) {
      expect(() => parseTelegramHtml(html), html).toThrow(BotApiRuleError);
      expect(() => parseTelegramHtml(html), html).toThrow(/can't parse entities/);
    }
    expect(parseTelegramHtml('<a href="https://x.example/?a=1&amp;b=2">x</a>').entities[0]).toMatchObject({ type: "text_link", url: "https://x.example/?a=1&b=2" });
  });
});

describe("strict fake Bot API through the real client", () => {
  const client = (api: FakeBotApi, timeoutMs = 10_000) => createTelegramClient(TOKEN, { fetch: api.fetch, timeoutMs });

  it("sendMessage: ≤ 4096 characters after entity parsing; empty text refused; wrong token → 401", async () => {
    const api = createFakeBotApi();
    const c = client(api);
    await expect(c.sendMessage({ chat_id: CHAT, text: `<b>${"я".repeat(4096)}</b>`, parse_mode: "HTML" })).resolves.toMatchObject({ message_id: 1 });
    expect((await failure(c.sendMessage({ chat_id: CHAT, text: "я".repeat(4097), parse_mode: "HTML" }))).description).toBe("Bad Request: message is too long");
    expect((await failure(c.sendMessage({ chat_id: CHAT, text: "<b> </b>", parse_mode: "HTML" }))).description).toBe("Bad Request: message text is empty");
    expect((await failure(c.sendMessage({ chat_id: CHAT, text: "Fictional <item> & co", parse_mode: "HTML" }))).description).toMatch(/can't parse entities/);
    const wrong = createTelegramClient("7000000001:AAOtherFakeToken-not_real_0000000000", { fetch: api.fetch });
    expect((await failure(wrong.getMe())).code).toBe("api_401");
  });

  it("inline keyboard: callback_data over 64 bytes → BUTTON_DATA_INVALID; a button needs exactly one action; edits accept only inline keyboards", async () => {
    const api = createFakeBotApi();
    expect(await raw(api, "sendMessage", { chat_id: CHAT, text: "x", reply_markup: { inline_keyboard: [[{ text: "x", callback_data: "ї".repeat(33) }]] } })).toMatchObject({
      ok: false,
      error_code: 400,
      description: "Bad Request: BUTTON_DATA_INVALID",
    });
    expect((await raw(api, "sendMessage", { chat_id: CHAT, text: "x", reply_markup: { inline_keyboard: [[{ text: "x", callback_data: "a".repeat(64) }]] } })).ok).toBe(true);
    expect((await raw(api, "sendMessage", { chat_id: CHAT, text: "x", reply_markup: { inline_keyboard: [[{ text: "x" }]] } })).ok).toBe(false);
    expect((await raw(api, "sendMessage", { chat_id: CHAT, text: "x", reply_markup: { inline_keyboard: [[{ text: "x", callback_data: "a", url: "https://x.example" }]] } })).ok).toBe(false);
    expect((await raw(api, "editMessageText", { chat_id: CHAT, message_id: 1, text: "y", reply_markup: { keyboard: [[{ text: "A" }]] } })).description).toMatch(/only an inline keyboard/);
  });

  it("sendMediaGroup: 2–10 items, no reply_markup parameter (an album has no buttons); captions ≤ 1024", async () => {
    const api = createFakeBotApi();
    const photo = (n: number, caption?: string) => ({ type: "photo", media: `https://cdn.example/${n}.jpg`, ...(caption ? { caption } : {}) });
    expect(await raw(api, "sendMediaGroup", { chat_id: CHAT, media: [photo(1)] })).toMatchObject({ ok: false, error_code: 400 });
    expect(await raw(api, "sendMediaGroup", { chat_id: CHAT, media: Array.from({ length: 11 }, (_, i) => photo(i)) })).toMatchObject({ ok: false });
    expect(await raw(api, "sendMediaGroup", { chat_id: CHAT, media: [photo(1), photo(2)], reply_markup: { inline_keyboard: [[{ text: "x", callback_data: "x" }]] } })).toMatchObject({
      ok: false,
      description: expect.stringContaining('has no parameter "reply_markup"'),
    });
    expect(await raw(api, "sendMediaGroup", { chat_id: CHAT, media: [photo(1, "я".repeat(1025)), photo(2)] })).toMatchObject({ ok: false, description: "Bad Request: message caption is too long" });
    const ok = await raw(api, "sendMediaGroup", { chat_id: CHAT, media: [photo(1, "<b>1</b>"), photo(2)] });
    expect(ok.ok).toBe(true);
    expect(ok.result).toHaveLength(2);
  });

  it("sendPhoto: caption ≤ 1024 after parsing; Telegram fetches the URL — not found / not JPEG-PNG / not a URL → the real 400 texts", async () => {
    const sources: Record<string, { status: number; contentType: string }> = {
      "https://img.example/ok.jpg": { status: 200, contentType: "image/jpeg" },
      "https://img.example/ok.png": { status: 200, contentType: "image/png" },
      "https://img.example/missing.jpg": { status: 404, contentType: "text/html; charset=utf-8" },
      "https://img.example/negotiated.jpg": { status: 200, contentType: "image/webp" },
      "https://img.example/page": { status: 200, contentType: "text/html" },
    };
    const api = createFakeBotApi({ photoSource: (url) => sources[url] ?? { status: 404, contentType: "text/html" } });
    const c = client(api);
    await expect(c.sendPhoto({ chat_id: CHAT, photo: "https://img.example/ok.jpg", caption: `<b>${"я".repeat(1024)}</b>`, parse_mode: "HTML" })).resolves.toMatchObject({ message_id: 1 });
    await expect(c.sendPhoto({ chat_id: CHAT, photo: "https://img.example/ok.png" })).resolves.toMatchObject({ message_id: 2 });
    expect((await failure(c.sendPhoto({ chat_id: CHAT, photo: "https://img.example/ok.jpg", caption: "я".repeat(1025) }))).description).toBe("Bad Request: message caption is too long");
    expect((await failure(c.sendPhoto({ chat_id: CHAT, photo: "https://img.example/missing.jpg" }))).description).toBe("Bad Request: failed to get HTTP URL content");
    expect((await failure(c.sendPhoto({ chat_id: CHAT, photo: "https://img.example/negotiated.jpg" }))).description).toBe("Bad Request: wrong type of the web page content");
    expect((await failure(c.sendPhoto({ chat_id: CHAT, photo: "https://img.example/page" }))).description).toBe("Bad Request: wrong type of the web page content");
    expect(await raw(api, "sendPhoto", { chat_id: CHAT, photo: "AgACAgIAAxkBAAI-not-a-file" })).toMatchObject({ ok: false, description: "Bad Request: wrong file identifier/HTTP URL specified" });
  });

  it("a photo server that never answers → the client's own timeout (code timeout)", async () => {
    const api = createFakeBotApi({ photoSource: () => "hang" });
    expect((await failure(client(api, 30).sendPhoto({ chat_id: CHAT, photo: "https://img.example/slow.jpg" }))).code).toBe("timeout");
  });

  it("editing: editMessageText on a photo → «there is no text in the message to edit»; reply-keyboard / user messages can't be edited; same content → «message is not modified»", async () => {
    const api = createFakeBotApi();
    const c = client(api);
    const photo = await c.sendPhoto({ chat_id: CHAT, photo: "https://img.example/ok.jpg", caption: "фото" });
    expect((await failure(c.editMessageText({ chat_id: CHAT, message_id: photo.message_id, text: "новий" }))).description).toBe("Bad Request: there is no text in the message to edit");
    expect((await raw(api, "editMessageCaption", { chat_id: CHAT, message_id: photo.message_id, caption: "новий підпис" })).ok).toBe(true);

    const menu = await c.sendMessage({ chat_id: CHAT, text: "Меню", reply_markup: { keyboard: [[{ text: "📦" }]], is_persistent: true, resize_keyboard: true } });
    expect((await failure(c.editMessageText({ chat_id: CHAT, message_id: menu.message_id, text: "x" }))).description).toBe("Bad Request: message can't be edited");
    const prompt = await c.sendMessage({ chat_id: CHAT, text: "Коментар?", reply_markup: { force_reply: true } });
    expect((await failure(c.editMessageText({ chat_id: CHAT, message_id: prompt.message_id, text: "x" }))).description).toBe("Bad Request: message can't be edited");
    // Inline-кнопки + force_reply (Bot API 10.3) — inline-клавіатура: редагувати можна.
    const both = await c.sendMessage({ chat_id: CHAT, text: "Коментар?", reply_markup: { inline_keyboard: [[{ text: "Без коментаря", callback_data: "pk:n" }]], force_reply: true } });
    await expect(c.editMessageText({ chat_id: CHAT, message_id: both.message_id, text: "Готово" })).resolves.toBeTruthy();
    const user = api.userText(CHAT, "привіт") as { message: { message_id: number } };
    expect((await failure(c.editMessageText({ chat_id: CHAT, message_id: user.message.message_id, text: "x" }))).description).toBe("Bad Request: message can't be edited");

    const card = await c.sendMessage({ chat_id: CHAT, text: "<b>Картка</b>", parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "OK", callback_data: "a:b" }]] } });
    const same = { chat_id: CHAT, message_id: card.message_id, text: "<b>Картка</b>", parse_mode: "HTML" as const, reply_markup: { inline_keyboard: [[{ text: "OK", callback_data: "a:b" }]] } };
    expect((await failure(c.editMessageText(same))).description).toMatch(/^Bad Request: message is not modified/);
    await expect(c.editMessageText({ ...same, text: "Картка" })).resolves.toBeTruthy(); // інша сутність (без жирного) — змінено
    expect(api.message(CHAT, card.message_id)!.inline).toEqual([[{ text: "OK", callback_data: "a:b" }]]);
    await expect(c.editMessageText({ chat_id: CHAT, message_id: card.message_id, text: "Картка" })).resolves.toBeTruthy(); // без reply_markup — кнопки зникають
    expect(api.message(CHAT, card.message_id)!.inline).toBeNull();
    expect((await failure(c.editMessageText({ chat_id: CHAT, message_id: 999, text: "x" }))).description).toBe("Bad Request: message to edit not found");
  });

  it("buttons can be pressed only where they are; answerCallbackQuery: once, in time (late / repeated → «query is too old…»), text ≤ 200", async () => {
    let now = 1_800_000_000_000;
    const api = createFakeBotApi({ now: () => now });
    const c = client(api);
    const m = await c.sendMessage({ chat_id: CHAT, text: "Картка", reply_markup: { inline_keyboard: [[{ text: "Взяти", callback_data: "pk:take:1" }]] } });
    expect(() => api.press(CHAT, m.message_id, "pk:pick:1")).toThrow(/no button/);
    const u1 = api.press(CHAT, m.message_id, "pk:take:1") as { callback_query: { id: string; message: { message_id: number } } };
    expect(u1.callback_query.message.message_id).toBe(m.message_id);
    expect((await failure(c.answerCallbackQuery({ callback_query_id: u1.callback_query.id, text: "я".repeat(201) }))).description).toBe("Bad Request: MESSAGE_TOO_LONG");
    await expect(c.answerCallbackQuery({ callback_query_id: u1.callback_query.id, text: "Взято" })).resolves.toBe(true);
    expect((await failure(c.answerCallbackQuery({ callback_query_id: u1.callback_query.id }))).description).toMatch(/query is too old/);
    const u2 = api.press(CHAT, m.message_id, "pk:take:1") as { callback_query: { id: string } };
    now += 60_000;
    expect((await failure(c.answerCallbackQuery({ callback_query_id: u2.callback_query.id }))).description).toBe("Bad Request: query is too old and response timeout expired or query ID is invalid");
  });

  it("blocked by the user → 403 on every chat method; inject() → 429 with retry_after; deleteMessage after 48 h → 400", async () => {
    let now = 1_800_000_000_000;
    const api = createFakeBotApi({ now: () => now });
    const c = client(api);
    const m = await c.sendMessage({ chat_id: CHAT, text: "x" });
    api.block(CHAT);
    const blocked = await failure(c.sendMessage({ chat_id: CHAT, text: "y" }));
    expect([blocked.code, blocked.description]).toEqual(["api_403", "Forbidden: bot was blocked by the user"]);
    expect((await failure(c.sendPhoto({ chat_id: CHAT, photo: "https://img.example/ok.jpg" }))).code).toBe("api_403");
    api.unblock(CHAT);
    api.inject("sendMessage", (_p, n) => (n === 1 ? { errorCode: 429, description: "Too Many Requests: retry after 7", parameters: { retry_after: 7 } } : undefined));
    const flood = await failure(c.sendMessage({ chat_id: CHAT, text: "z" }));
    expect([flood.code, flood.retryAfter]).toEqual(["api_429", 7]);
    await expect(c.sendMessage({ chat_id: CHAT, text: "z" })).resolves.toBeTruthy();
    now += 49 * 60 * 60 * 1000;
    expect((await failure(c.deleteMessage({ chat_id: CHAT, message_id: m.message_id }))).description).toBe("Bad Request: message can't be deleted for everyone");
  });

  it("undocumented parameters are refused (real Telegram would silently drop them)", async () => {
    const api = createFakeBotApi();
    expect(await raw(api, "sendPhoto", { chat_id: CHAT, photo: "https://img.example/ok.jpg", buttons: [] })).toMatchObject({ ok: false, description: expect.stringContaining('no parameter "buttons"') });
    expect(await raw(api, "editMessageText", { chat_id: CHAT, message_id: 1, text: "x", protect_content: true })).toMatchObject({ ok: false });
  });
});
