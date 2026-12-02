/**
 * Етап 8 (S8-1B): Update → конверт ядра — docs/stage8-design.md §6 (T9–T13, T35–T46, T104, T112). Вигадані фікстури
 * у форматі Bot API 10.5: зайві поля Telegram не ламають розбір.
 */
import { describe, expect, it } from "vitest";
import { parseTelegramUpdate } from "~/modules/telegram/webhook.server";

const AT = new Date("2026-12-02T10:00:00Z");
const USER = { id: 111222333, is_bot: false, first_name: "Олена", last_name: "Тест", username: "olena_test", language_code: "uk", is_premium: true };
const PRIVATE_CHAT = { id: 111222333, type: "private", first_name: "Олена", username: "olena_test" };

function message(extra: Record<string, unknown>, chat: Record<string, unknown> = PRIVATE_CHAT, from: Record<string, unknown> | null = USER) {
  return {
    update_id: 500100,
    message: { message_id: 42, ...(from ? { from } : {}), chat, date: 1_764_700_000, ...extra },
  };
}

function callback(extra: Record<string, unknown>) {
  return { update_id: 500101, callback_query: { id: "4382bfdwdsb323b2d9", from: USER, chat_instance: "-8231234", ...extra } };
}

const botMessage = { message_id: 77, from: { id: 7000000001, is_bot: true, first_name: "OT" }, chat: PRIVATE_CHAT, date: 1_764_700_100, text: "Картка", reply_markup: { inline_keyboard: [] } };

describe("parseTelegramUpdate: messages", () => {
  it("text → text event; envelope carries update_id, chat address, chat type and sender", () => {
    expect(parseTelegramUpdate(message({ text: "1001", entities: [] }), AT)).toEqual({
      channel: "telegram",
      updateId: 500100,
      address: "111222333",
      chatType: "private",
      sender: { externalId: "111222333", label: "@olena_test", languageCode: "uk" },
      event: { kind: "text", text: "1001" },
      receivedAt: AT,
    });
  });

  it("/start CODE → start with payload (deep link, T112); /Start@OneTunneBot → start without payload", () => {
    const code = "Q2xpZW50Q29kZV8xMjM0NQ";
    expect(parseTelegramUpdate(message({ text: `/start ${code}` }), AT)?.event).toEqual({ kind: "start", payload: code });
    expect(parseTelegramUpdate(message({ text: "/Start@OneTunneBot" }), AT)?.event).toEqual({ kind: "start", payload: null });
    expect(parseTelegramUpdate(message({ text: `/START@OneTunneBot   ${code}  ` }), AT)?.event).toEqual({ kind: "start", payload: code });
    expect(parseTelegramUpdate(message({ text: "/start" }), AT)?.event).toEqual({ kind: "start", payload: null });
  });

  it("commands: lower-cased name without @bot, arguments trimmed", () => {
    expect(parseTelegramUpdate(message({ text: "/find 1001" }), AT)?.event).toEqual({ kind: "command", command: "find", args: "1001" });
    expect(parseTelegramUpdate(message({ text: "/Orders@OneTunneBot" }), AT)?.event).toEqual({ kind: "command", command: "orders", args: "" });
    expect(parseTelegramUpdate(message({ text: "/link   abc_DEF-123 \n" }), AT)?.event).toEqual({ kind: "command", command: "link", args: "abc_DEF-123" });
    expect(parseTelegramUpdate(message({ text: "/help\nщо робити?" }), AT)?.event).toEqual({ kind: "command", command: "help", args: "що робити?" });
  });

  it("text that is not a valid command (T104) stays text", () => {
    for (const text of ["/", "/привіт", `/${"a".repeat(33)}`, "/find@bot@x", " /start", "створи всі накладні"]) {
      expect(parseTelegramUpdate(message({ text }), AT)?.event, text).toEqual({ kind: "text", text });
    }
  });

  it("voice → voice with duration; photo, sticker, document, location → unsupported", () => {
    expect(parseTelegramUpdate(message({ voice: { file_id: "v1", file_unique_id: "u1", duration: 4, mime_type: "audio/ogg" } }), AT)?.event).toEqual({
      kind: "voice",
      durationSec: 4,
    });
    for (const extra of [
      { photo: [{ file_id: "p", file_unique_id: "pu", width: 90, height: 90 }], caption: "#1001" },
      { sticker: { file_id: "s", file_unique_id: "su", type: "regular", width: 1, height: 1, is_animated: false, is_video: false } },
      { document: { file_id: "d", file_unique_id: "du", file_name: "x.pdf" } },
      { location: { latitude: 50.45, longitude: 30.52 } },
    ]) {
      expect(parseTelegramUpdate(message(extra), AT)?.event).toEqual({ kind: "unsupported" });
    }
  });

  it("group, supergroup and channel chats keep their type (the core ignores them); an unknown type → other", () => {
    const group = parseTelegramUpdate(message({ text: "/orders@OneTunneBot" }, { id: -1001234567890, type: "supergroup", title: "Склад" }), AT);
    expect(group?.chatType).toBe("supergroup");
    expect(group?.address).toBe("-1001234567890");
    expect(group?.sender.externalId).toBe("111222333");
    expect(parseTelegramUpdate(message({ text: "x" }, { id: -4001, type: "group", title: "g" }), AT)?.chatType).toBe("group");
    expect(parseTelegramUpdate(message({ text: "x" }, { id: -4002, type: "channel" }), AT)?.chatType).toBe("channel");
    expect(parseTelegramUpdate(message({ text: "x" }, { id: 5, type: "something_new" }), AT)?.chatType).toBe("other");
  });

  it("sender label: @username, else first name; control characters removed; ≤ 64 characters; invalid language → null", () => {
    const noUsername = { ...USER, username: undefined, first_name: "  Іван\u0007\nПетро  " };
    expect(parseTelegramUpdate(message({ text: "x" }, PRIVATE_CHAT, noUsername), AT)?.sender).toEqual({
      externalId: "111222333",
      label: "Іван Петро",
      languageCode: "uk",
    });
    const long = { id: 5, is_bot: false, first_name: "😀".repeat(80), language_code: "not a tag!" };
    const sender = parseTelegramUpdate(message({ text: "x" }, PRIVATE_CHAT, long), AT)!.sender;
    expect(Array.from(sender.label!)).toHaveLength(64);
    expect(sender.languageCode).toBeNull();
    const nameless = { id: 6, is_bot: false, first_name: " " };
    expect(parseTelegramUpdate(message({ text: "x" }, PRIVATE_CHAT, nameless), AT)?.sender.label).toBeNull();
    expect(parseTelegramUpdate(message({ text: "x" }, PRIVATE_CHAT, { ...USER, language_code: "pt-BR" }), AT)?.sender.languageCode).toBe("pt-BR");
  });

  it("52-bit ids are kept exactly; unsafe integers, missing sender and bot senders are ignored", () => {
    const big = 2 ** 52 - 1;
    expect(parseTelegramUpdate(message({ text: "x" }, { id: big, type: "private" }, { ...USER, id: big }), AT)?.address).toBe(String(big));
    expect(parseTelegramUpdate(message({ text: "x" }, { id: 2 ** 53 + 2, type: "private" }), AT)).toBeNull();
    expect(parseTelegramUpdate(message({ text: "x" }, PRIVATE_CHAT, null), AT)).toBeNull();
    expect(parseTelegramUpdate(message({ text: "x" }, PRIVATE_CHAT, { id: 9, is_bot: true, first_name: "Other bot" }), AT)).toBeNull();
  });
});

describe("parseTelegramUpdate: callback queries", () => {
  it("callback with data → callback event with the query id and the editable message id", () => {
    const env = parseTelegramUpdate(callback({ message: botMessage, data: "o:c:0b5f1c9e-3d7a-4e21-9c4b-7f2a6d8e1a01" }), AT);
    expect(env).toEqual({
      channel: "telegram",
      updateId: 500101,
      address: "111222333",
      chatType: "private",
      sender: { externalId: "111222333", label: "@olena_test", languageCode: "uk" },
      event: { kind: "callback", data: "o:c:0b5f1c9e-3d7a-4e21-9c4b-7f2a6d8e1a01", callbackId: "4382bfdwdsb323b2d9", messageId: 77 },
      receivedAt: AT,
    });
  });

  it("callback without data (game_short_name, T44) → unsupported", () => {
    expect(parseTelegramUpdate(callback({ message: botMessage, game_short_name: "g" }), AT)?.event).toEqual({ kind: "unsupported" });
    expect(parseTelegramUpdate(callback({ message: botMessage, data: "" }), AT)?.event).toEqual({ kind: "unsupported" });
  });

  it("InaccessibleMessage (date 0, T46) or message_id 0 → messageId null (do not edit)", () => {
    const inaccessible = { chat: PRIVATE_CHAT, message_id: 77, date: 0 };
    expect(parseTelegramUpdate(callback({ message: inaccessible, data: "m:m" }), AT)?.event).toEqual({
      kind: "callback",
      data: "m:m",
      callbackId: "4382bfdwdsb323b2d9",
      messageId: null,
    });
    expect(parseTelegramUpdate(callback({ message: { ...botMessage, message_id: 0 }, data: "m:m" }), AT)?.event).toMatchObject({ messageId: null });
  });

  it("callback without a message (inline_message_id, T45) → the user's private chat, messageId null", () => {
    const env = parseTelegramUpdate(callback({ inline_message_id: "AAAA", data: "m:m" }), AT);
    expect(env?.address).toBe("111222333");
    expect(env?.chatType).toBe("private");
    expect(env?.event).toMatchObject({ kind: "callback", messageId: null });
  });
});

describe("parseTelegramUpdate: ignored and invalid updates", () => {
  it("edited_message, my_chat_member and other update types → null", () => {
    expect(parseTelegramUpdate({ update_id: 1, edited_message: { message_id: 1, from: USER, chat: PRIVATE_CHAT, date: 1, edit_date: 2, text: "x" } }, AT)).toBeNull();
    expect(parseTelegramUpdate({ update_id: 2, my_chat_member: { chat: PRIVATE_CHAT, from: USER, date: 1 } }, AT)).toBeNull();
    expect(parseTelegramUpdate({ update_id: 3 }, AT)).toBeNull();
  });

  it("malformed input → null", () => {
    for (const bad of [null, "x", 5, [], {}, { update_id: "1", message: {} }, { update_id: 1, message: { message_id: 1, chat: { id: "1", type: "private" }, from: USER, text: "x" } }]) {
      expect(parseTelegramUpdate(bad, AT)).toBeNull();
    }
  });
});
