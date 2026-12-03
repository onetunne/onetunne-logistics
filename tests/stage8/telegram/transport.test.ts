/**
 * Етап 8 (S8-1B): транспорт Telegram — кожна OutAction → правильний метод і параметри (docs/stage8-design.md §5.6, §6):
 * HTML без попереднього перегляду, protect_content, поділ довгого тексту (кнопки — під останньою частиною), клавіатури,
 * редагування («не змінено» — успіх; недоступне повідомлення → нове), документи multipart, відповіді на кнопки,
 * видалення (відмова 48 год — ігнор), «друкує…», 429 (retry_after ≤ 5 с — один повтор).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TelegramApiError } from "~/integrations/telegram/client.server";
import { htmlVisibleLength } from "~/integrations/telegram/html";
import { TELEGRAM_CAPABILITIES, TELEGRAM_LIMITS } from "~/integrations/telegram/limits";
import type { SendMessageParams } from "~/integrations/telegram/client.server";
import type { OutAction } from "~/modules/messenger/types";
import { TelegramTransport, isNotModifiedError, telegramChatId } from "~/modules/telegram/transport.server";
import { apiFailure, fakeClient, forbidRealFetch, sentMessage } from "./helpers";

const CHAT = "111222333";
const CHAT_ID = 111222333;
const NO_PREVIEW = { is_disabled: true };
const sleep = vi.fn(async (_ms: number) => {});

function transport(handlers: Parameters<typeof fakeClient>[0] = {}) {
  const fake = fakeClient(handlers);
  return { ...fake, t: new TelegramTransport(fake.client, { sleep }) };
}

beforeEach(() => {
  forbidRealFetch();
  sleep.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

describe("TelegramTransport: basics", () => {
  it("is the telegram channel with Telegram capabilities (3 buttons × 8 rows — our phone limits)", () => {
    const { t } = transport();
    expect(t.channel).toBe("telegram");
    expect(t.caps).toBe(TELEGRAM_CAPABILITIES);
    expect(t.caps).toMatchObject({ maxTextLength: 4096, maxCaptionLength: 1024, maxCallbackBytes: 64, maxAnswerLength: 200, maxButtonsPerRow: 3, maxButtonRows: 8 });
  });

  it("only numeric chat ids are Telegram addresses (simulator 'sim-…' never reaches the API)", async () => {
    expect(telegramChatId("-1001234567890")).toBe(-1001234567890);
    const { t, calls } = transport();
    await expect(t.deliver("sim-owner-1", [{ kind: "message", html: "x" }])).rejects.toThrow(/not a Telegram chat id/);
    await expect(t.deliver("99999999999999999999", [{ kind: "message", html: "x" }])).rejects.toThrow(/safe integer/);
    expect(calls).toHaveLength(0);
  });

  it("returns ids in action order (null for answer / delete / typing)", async () => {
    const { t, calls } = transport();
    const ids = await t.deliver(CHAT, [
      { kind: "answer", callbackId: "cb-1" },
      { kind: "typing", action: "upload_document" },
      { kind: "message", html: "Готово" },
      { kind: "document", file: { name: "a.pdf", contentType: "application/pdf", bytes: new Uint8Array([1]) } },
      { kind: "delete", messageId: 5 },
    ]);
    expect(ids).toEqual([null, null, 101, 102, null]);
    expect(calls.map((c) => c.method)).toEqual(["answerCallbackQuery", "sendChatAction", "sendMessage", "sendDocument", "deleteMessage"]);
  });
});

describe("TelegramTransport: message", () => {
  it("sendMessage with HTML, no link preview; protect_content / disable_notification only when asked", async () => {
    const { t, calls } = transport();
    await t.deliver(CHAT, [
      { kind: "message", html: "<b>#1001</b>" },
      { kind: "message", html: "<b>Дані доставки</b>", protect: true, silent: true },
    ]);
    expect(calls[0]!.params).toEqual({ chat_id: CHAT_ID, text: "<b>#1001</b>", parse_mode: "HTML", link_preview_options: NO_PREVIEW });
    expect(calls[1]!.params).toEqual({
      chat_id: CHAT_ID,
      text: "<b>Дані доставки</b>",
      parse_mode: "HTML",
      link_preview_options: NO_PREVIEW,
      protect_content: true,
      disable_notification: true,
    });
  });

  it("inline buttons → InlineKeyboardMarkup with callback_data / url; empty rows dropped", async () => {
    const { t, calls } = transport();
    await t.deliver(CHAT, [
      {
        kind: "message",
        html: "Картка",
        buttons: [[{ text: "Створити", callback: "w:new:1" }, { text: "Відкрити", url: "https://admin.example.com/orders/1" }], []],
      },
    ]);
    expect((calls[0]!.params as SendMessageParams).reply_markup).toEqual({
      inline_keyboard: [[{ text: "Створити", callback_data: "w:new:1" }, { text: "Відкрити", url: "https://admin.example.com/orders/1" }]],
    });
  });

  it("refuses callback data over 64 bytes (T49) and non-http(s)/tg URLs before calling Telegram", async () => {
    const { t, calls } = transport();
    await expect(t.deliver(CHAT, [{ kind: "message", html: "x", buttons: [[{ text: "x", callback: "ї".repeat(33) }]] }])).rejects.toThrow(/1-64 bytes/);
    await expect(t.deliver(CHAT, [{ kind: "message", html: "x", buttons: [[{ text: "x", url: "app://app/orders" }]] }])).rejects.toThrow(/URL/);
    expect(calls).toHaveLength(0);
  });

  it("reply keyboard (persistent, resized, placeholder ≤ 64), its removal and ForceReply", async () => {
    const { t, calls } = transport();
    await t.deliver(CHAT, [
      { kind: "message", html: "Меню", replyKeyboard: { rows: [["📦 Замовлення", "🚚 Накладні"], ["❓ Допомога"]], placeholder: "Номер замовлення або команда…".repeat(4) } },
      { kind: "message", html: "Бувайте", replyKeyboard: "remove" },
      { kind: "message", html: "Надішліть новий індекс", forceReply: { placeholder: "Напр. 10115" } },
    ]);
    const kb = (calls[0]!.params as SendMessageParams).reply_markup as { keyboard: unknown; input_field_placeholder: string };
    expect(kb).toMatchObject({ keyboard: [[{ text: "📦 Замовлення" }, { text: "🚚 Накладні" }], [{ text: "❓ Допомога" }]], is_persistent: true, resize_keyboard: true });
    expect(kb.input_field_placeholder.length).toBeLessThanOrEqual(TELEGRAM_LIMITS.placeholderMax);
    expect((calls[1]!.params as SendMessageParams).reply_markup).toEqual({ remove_keyboard: true });
    expect((calls[2]!.params as SendMessageParams).reply_markup).toEqual({ force_reply: true, input_field_placeholder: "Напр. 10115" });
  });

  it("inline buttons + ForceReply → InlineKeyboardMarkup.force_reply (Bot API 10.3)", async () => {
    const { t, calls } = transport();
    await t.deliver(CHAT, [{ kind: "message", html: "Новий індекс?", buttons: [[{ text: "Скасувати", callback: "h:x" }]], forceReply: { placeholder: "10115" } }]);
    expect((calls[0]!.params as SendMessageParams).reply_markup).toEqual({ inline_keyboard: [[{ text: "Скасувати", callback_data: "h:x" }]], force_reply: true });
  });

  it("inline buttons + reply keyboard: keyboard with the first part, buttons with the last (one line → keyboard dropped)", async () => {
    const { t, calls } = transport();
    const ids = await t.deliver(CHAT, [
      { kind: "message", html: "Прив'язано.\n<b>Оберіть розділ:</b>", buttons: [[{ text: "Замовлення", callback: "o:m" }]], replyKeyboard: { rows: [["📦 Замовлення"]] } },
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.params).toMatchObject({ text: "Прив'язано.", reply_markup: { keyboard: [[{ text: "📦 Замовлення" }]] } });
    expect(calls[1]!.params).toMatchObject({ text: "<b>Оберіть розділ:</b>", reply_markup: { inline_keyboard: [[{ text: "Замовлення", callback_data: "o:m" }]] } });
    expect(ids).toEqual([102]);

    const single = transport();
    await single.t.deliver(CHAT, [{ kind: "message", html: "Меню", buttons: [[{ text: "A", callback: "o:m" }]], replyKeyboard: { rows: [["A"]] } }]);
    expect(single.calls).toHaveLength(1);
    expect((single.calls[0]!.params as SendMessageParams).reply_markup).toEqual({ inline_keyboard: [[{ text: "A", callback_data: "o:m" }]] });
  });

  it("splits long text into parts ≤ 4096: buttons only on the last, protect on every part, id of the last", async () => {
    const { t, calls } = transport();
    const html = Array.from({ length: 450 }, (_, i) => `<b>#${2000 + i}</b> · DE · очікує накладної`).join("\n");
    const ids = await t.deliver(CHAT, [{ kind: "message", html, protect: true, buttons: [[{ text: "›", callback: "o:wait:1" }]] }]);
    expect(calls.length).toBeGreaterThanOrEqual(3);
    calls.forEach((c, i) => {
      const p = c.params as SendMessageParams;
      expect(htmlVisibleLength(p.text)).toBeLessThanOrEqual(4096);
      expect(p.protect_content).toBe(true);
      expect(p.reply_markup !== undefined).toBe(i === calls.length - 1);
    });
    expect(calls.map((c) => (c.params as SendMessageParams).text).join("\n")).toBe(html);
    expect(ids).toEqual([100 + calls.length]);
  });

  it("message_id 0 (unusable, T38) → null", async () => {
    const { t } = transport({ sendMessage: () => sentMessage(0) });
    expect(await t.deliver(CHAT, [{ kind: "message", html: "x" }])).toEqual([null]);
  });
});

describe("TelegramTransport: edit", () => {
  it("editMessageText with HTML and the new buttons; without buttons — no reply_markup (keyboard removed)", async () => {
    const { t, calls } = transport();
    const ids = await t.deliver(CHAT, [
      { kind: "edit", messageId: 55, html: "Накладну створено", buttons: [[{ text: "Документи", callback: "w:doc:1" }]] },
      { kind: "edit", messageId: 56, html: "Скасовано" },
    ]);
    expect(ids).toEqual([null, null]); // лише відредаговано — нових повідомлень немає (як симулятор)
    expect(calls[0]).toEqual({
      method: "editMessageText",
      params: {
        chat_id: CHAT_ID,
        message_id: 55,
        text: "Накладну створено",
        parse_mode: "HTML",
        link_preview_options: NO_PREVIEW,
        reply_markup: { inline_keyboard: [[{ text: "Документи", callback_data: "w:doc:1" }]] },
      },
    });
    expect(calls[1]!.params).toEqual({ chat_id: CHAT_ID, message_id: 56, text: "Скасовано", parse_mode: "HTML", link_preview_options: NO_PREVIEW });
  });

  it("'message is not modified' is success (no new message)", async () => {
    const { t, calls } = transport({
      editMessageText: () => {
        throw apiFailure("api_400", "Bad Request: message is not modified: specified new message content and reply markup are exactly the same");
      },
    });
    expect(await t.deliver(CHAT, [{ kind: "edit", messageId: 55, html: "Те саме" }])).toEqual([null]);
    expect(calls.map((c) => c.method)).toEqual(["editMessageText"]);
    expect(isNotModifiedError(apiFailure("api_400", "Bad Request: message is not modified"))).toBe(true);
    expect(isNotModifiedError(apiFailure("api_400", "Bad Request: message to edit not found"))).toBe(false);
  });

  it("another 400 (deleted / inaccessible message, reply keyboard T72) → the result is sent as a new protected message", async () => {
    const { t, calls } = transport({
      editMessageText: () => {
        throw apiFailure("api_400", "Bad Request: message can't be edited");
      },
    });
    const ids = await t.deliver(CHAT, [{ kind: "edit", messageId: 55, html: "Результат", buttons: [[{ text: "OK", callback: "m:m" }]] }]);
    expect(ids).toEqual([101]);
    expect(calls.map((c) => c.method)).toEqual(["editMessageText", "sendMessage"]);
    expect(calls[1]!.params).toEqual({
      chat_id: CHAT_ID,
      text: "Результат",
      parse_mode: "HTML",
      link_preview_options: NO_PREVIEW,
      protect_content: true,
      reply_markup: { inline_keyboard: [[{ text: "OK", callback_data: "m:m" }]] },
    });
  });

  it("other failures (403, network) are thrown to the core", async () => {
    const blocked = transport({ editMessageText: () => { throw apiFailure("api_403", "Forbidden: bot was blocked by the user"); } });
    await expect(blocked.t.deliver(CHAT, [{ kind: "edit", messageId: 1, html: "x" }])).rejects.toMatchObject({ code: "api_403" });
    const offline = transport({ editMessageText: () => { throw apiFailure("network"); } });
    await expect(offline.t.deliver(CHAT, [{ kind: "edit", messageId: 1, html: "x" }])).rejects.toMatchObject({ code: "network" });
    expect(offline.calls.map((c) => c.method)).toEqual(["editMessageText"]);
  });

  it("long edit text: first part edits the message, the rest goes as new messages with buttons on the last", async () => {
    const { t, calls } = transport();
    const html = Array.from({ length: 300 }, (_, i) => `рядок ${i} — ${"x".repeat(20)}`).join("\n");
    const ids = await t.deliver(CHAT, [{ kind: "edit", messageId: 55, html, buttons: [[{ text: "OK", callback: "m:m" }]] }]);
    expect(calls[0]!.method).toBe("editMessageText");
    expect(calls[0]!.params).not.toHaveProperty("reply_markup");
    const sends = calls.slice(1);
    expect(sends.length).toBeGreaterThanOrEqual(1);
    expect(sends.every((c) => c.method === "sendMessage")).toBe(true);
    expect((sends[sends.length - 1]!.params as SendMessageParams).reply_markup).toEqual({ inline_keyboard: [[{ text: "OK", callback_data: "m:m" }]] });
    expect(ids).toEqual([100 + sends.length]);
  });
});

describe("TelegramTransport: document, answer, delete, typing", () => {
  it("document → sendDocument with the file, an HTML caption ≤ 1024 and protect_content", async () => {
    const { t, calls } = transport();
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    const caption = `Етикетка <b>#1001</b> ${"x".repeat(2000)}`;
    await t.deliver(CHAT, [{ kind: "document", file: { name: "label-1001.pdf", contentType: "application/pdf", bytes }, caption, protect: true }]);
    const p = calls[0]!.params as { chat_id: number; document: unknown; caption: string; parse_mode: string; protect_content: boolean };
    expect(calls[0]!.method).toBe("sendDocument");
    expect(p.chat_id).toBe(CHAT_ID);
    expect(p.document).toEqual({ name: "label-1001.pdf", contentType: "application/pdf", bytes });
    expect(htmlVisibleLength(p.caption)).toBeLessThanOrEqual(1024);
    expect(p.caption.startsWith("Етикетка <b>#1001</b>")).toBe(true);
    expect(p.parse_mode).toBe("HTML");
    expect(p.protect_content).toBe(true);
  });

  // Інтеграція ведучого: кнопка «🙈 Приховати» під документом з персональними даними — reply_markup у sendDocument (T61).
  it("document with buttons → sendDocument with an inline keyboard (hide button); without buttons — no reply_markup", async () => {
    const { t, calls } = transport();
    const file = { name: "invoice-1001.pdf", contentType: "application/pdf", bytes: new Uint8Array([1]) };
    await t.deliver(CHAT, [{ kind: "document", file, protect: true, buttons: [[{ text: "🙈 Приховати", callback: "m:hide" }]] }]);
    const p = calls[0]!.params as { reply_markup?: unknown; protect_content?: boolean };
    expect(p.protect_content).toBe(true);
    expect(p.reply_markup).toEqual({ inline_keyboard: [[{ text: "🙈 Приховати", callback_data: "m:hide" }]] });
    await t.deliver(CHAT, [{ kind: "document", file, buttons: [] }]);
    expect(calls[1]!.params).not.toHaveProperty("reply_markup");
  });

  it("document without caption / protect → no such params; > 50 MB → refused before upload", async () => {
    const { t, calls } = transport();
    await t.deliver(CHAT, [{ kind: "document", file: { name: "a.csv", contentType: "text/csv", bytes: new Uint8Array([65]) } }]);
    expect(Object.keys(calls[0]!.params as object).sort()).toEqual(["chat_id", "document"]);
    const huge = { byteLength: TELEGRAM_LIMITS.documentMaxBytes + 1 } as Uint8Array;
    await expect(t.deliver(CHAT, [{ kind: "document", file: { name: "big.pdf", contentType: "application/pdf", bytes: huge } }])).rejects.toThrow(/50 MB/);
    expect(calls).toHaveLength(1);
  });

  it("answer → answerCallbackQuery (text ≤ 200, show_alert); failures are ignored", async () => {
    const { t, calls } = transport({ answerCallbackQuery: (_p, n) => { if (n === 2) throw apiFailure("api_400", "Bad Request: query is too old"); return true; } });
    const ids = await t.deliver(CHAT, [
      { kind: "answer", callbackId: "cb-1", text: "Ж".repeat(300), alert: true },
      { kind: "answer", callbackId: "cb-2" },
      { kind: "message", html: "далі" },
    ]);
    expect(ids).toEqual([null, null, 101]);
    const first = calls[0]!.params as { callback_query_id: string; text: string; show_alert: boolean };
    expect(first.callback_query_id).toBe("cb-1");
    expect(first.text.length).toBeLessThanOrEqual(TELEGRAM_LIMITS.callbackAnswerMax);
    expect(first.show_alert).toBe(true);
    expect(calls[1]!.params).toEqual({ callback_query_id: "cb-2" });
  });

  it("delete → deleteMessage; 'message can't be deleted' (48 h, T76) is ignored", async () => {
    const { t, calls } = transport({ deleteMessage: () => { throw apiFailure("api_400", "Bad Request: message can't be deleted for everyone"); } });
    expect(await t.deliver(CHAT, [{ kind: "delete", messageId: 9 }])).toEqual([null]);
    expect(calls).toEqual([{ method: "deleteMessage", params: { chat_id: CHAT_ID, message_id: 9 } }]);
  });

  it("«Hide» older than 48 h: delete refused (400) + fallbackHtml → the text is replaced WITHOUT buttons (D5); a document's refusal is swallowed", async () => {
    const tooOld = () => {
      throw apiFailure("api_400", "Bad Request: message can't be deleted for everyone");
    };
    const { t, calls } = transport({ deleteMessage: tooOld });
    expect(await t.deliver(CHAT, [{ kind: "delete", messageId: 42, fallbackHtml: "🙈 Приховано." }])).toEqual([null]);
    expect(calls).toEqual([
      { method: "deleteMessage", params: { chat_id: CHAT_ID, message_id: 42 } },
      // Без reply_markup — кнопки (зокрема «🙈 Приховати») зникають разом із даними.
      { method: "editMessageText", params: { chat_id: CHAT_ID, message_id: 42, text: "🙈 Приховано.", parse_mode: "HTML", link_preview_options: NO_PREVIEW } },
    ]);

    // Документ: редагувати текст не можна (теж 400) — відмову проковтнуто, лише код у журналі; решта дій доставляється.
    const { logger } = await import("~/lib/logger.server");
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const doc = transport({ deleteMessage: tooOld, editMessageText: () => { throw apiFailure("api_400", "Bad Request: there is no text in the message to edit"); } });
      expect(await doc.t.deliver(CHAT, [{ kind: "delete", messageId: 43, fallbackHtml: "🙈 Приховано." }, { kind: "message", html: "далі" }])).toEqual([null, 101]);
      expect(doc.calls.map((c) => c.method)).toEqual(["deleteMessage", "editMessageText", "sendMessage"]);
      expect(warn).toHaveBeenCalledWith("telegram.transport_ignored", { kind: "hide", code: "api_400" });
      for (const [, data] of warn.mock.calls) expect(JSON.stringify(data)).not.toMatch(/no text|deleted for everyone/);
    } finally {
      warn.mockRestore();
    }

    // Без fallbackHtml або інша відмова (403 — бота заблоковано) — лише спроба видалення.
    const plain = transport({ deleteMessage: tooOld });
    await plain.t.deliver(CHAT, [{ kind: "delete", messageId: 44 }]);
    expect(plain.calls.map((c) => c.method)).toEqual(["deleteMessage"]);
    const blocked = transport({ deleteMessage: () => { throw apiFailure("api_403", "Forbidden: bot was blocked by the user"); } });
    await blocked.t.deliver(CHAT, [{ kind: "delete", messageId: 45, fallbackHtml: "🙈 Приховано." }]);
    expect(blocked.calls.map((c) => c.method)).toEqual(["deleteMessage"]);
    // Успішне видалення — без редагування.
    const ok = transport();
    await ok.t.deliver(CHAT, [{ kind: "delete", messageId: 46, fallbackHtml: "🙈 Приховано." }]);
    expect(ok.calls.map((c) => c.method)).toEqual(["deleteMessage"]);
  });

  it("text without any visible character is never sent (Telegram would refuse it): message and edit are skipped, the rest is delivered (D14)", async () => {
    const { t, calls } = transport();
    expect(await t.deliver(CHAT, [{ kind: "message", html: "  \n " }, { kind: "edit", messageId: 5, html: "<b> </b>" }, { kind: "message", html: "ok" }])).toEqual([null, null, 101]);
    expect(calls.map((c) => c.method)).toEqual(["sendMessage"]);
  });

  it("typing → sendChatAction (T86)", async () => {
    const { t, calls } = transport();
    await t.deliver(CHAT, [{ kind: "typing", action: "typing" }, { kind: "typing", action: "upload_document" }]);
    expect(calls.map((c) => c.params)).toEqual([{ chat_id: CHAT_ID, action: "typing" }, { chat_id: CHAT_ID, action: "upload_document" }]);
  });
});

describe("TelegramTransport: 429 (T6)", () => {
  it("retry_after ≤ 5 s → wait and retry once", async () => {
    const { t, calls } = transport({ sendMessage: (_p, n) => { if (n === 1) throw apiFailure("api_429", "Too Many Requests: retry after 2", 2); return sentMessage(7); } });
    expect(await t.deliver(CHAT, [{ kind: "message", html: "x" }])).toEqual([7]);
    expect(sleep).toHaveBeenCalledWith(2000);
    expect(calls).toHaveLength(2);
  });

  it("retry_after > 5 s → thrown with retryAfter for the queue (no wait); a second 429 after the retry → thrown", async () => {
    const long = transport({ sendMessage: () => { throw apiFailure("api_429", "Too Many Requests: retry after 30", 30); } });
    const err = await long.t.deliver(CHAT, [{ kind: "message", html: "x" }]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TelegramApiError);
    expect((err as TelegramApiError).retryAfter).toBe(30);
    expect(sleep).not.toHaveBeenCalled();
    expect(long.calls).toHaveLength(1);

    const twice = transport({ sendMessage: () => { throw apiFailure("api_429", "Too Many Requests: retry after 1", 1); } });
    await expect(twice.t.deliver(CHAT, [{ kind: "message", html: "x" }])).rejects.toMatchObject({ code: "api_429" });
    expect(twice.calls).toHaveLength(2);
  });

  it("best-effort actions also get the single retry, then give up silently", async () => {
    const { t, calls } = transport({ answerCallbackQuery: () => { throw apiFailure("api_429", "Too Many Requests: retry after 1", 1); } });
    expect(await t.deliver(CHAT, [{ kind: "answer", callbackId: "cb" } satisfies OutAction])).toEqual([null]);
    expect(calls).toHaveLength(2);
  });
});
