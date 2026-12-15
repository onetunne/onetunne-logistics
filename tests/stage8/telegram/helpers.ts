/**
 * Етап 8 (S8-1B): спільне для тестів транспорту Telegram. Справжній api.telegram.org НІКОЛИ не викликається:
 * клієнт отримує підроблений fetch / підроблений TelegramBotClient, а глобальний fetch замінено заглушкою, що падає.
 * Токен — вигаданий (формат T7), реальних даних немає.
 */
import { vi } from "vitest";
import { TelegramApiError, type TelegramBotClient } from "~/integrations/telegram/client.server";
import type { Message } from "~/integrations/telegram/types";
import {
  BotApiRuleError,
  checkCallbackAnswerText,
  checkCaption,
  checkKnownParams,
  checkMediaGroupSize,
  checkMessageText,
  checkReplyMarkup,
} from "./bot-api-rules";

/** Вигаданий токен у форматі T7 (`123456:ABC-DEF…`). */
export const TOKEN = "7000000001:AAFakeTestTokenOnly-not_real_0123456789";
/** Секретна частина токена (після «:») — теж не має з'являтися в помилках і журналах. */
export const TOKEN_SECRET_PART = TOKEN.split(":")[1]!;

/** Будь-який виклик глобального fetch у тестах — помилка (захист від справжньої мережі). */
export function forbidRealFetch(): void {
  vi.stubGlobal("fetch", async () => {
    throw new Error("real network is forbidden in tests");
  });
}

export function apiOk(result: unknown, status = 200): Response {
  return new Response(JSON.stringify({ ok: true, result }), { status, headers: { "Content-Type": "application/json" } });
}

export function apiError(errorCode: number, description: string, parameters?: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ ok: false, error_code: errorCode, description, ...(parameters ? { parameters } : {}) }), {
    status: errorCode,
    headers: { "Content-Type": "application/json" },
  });
}

export function sentMessage(id: number, chatId = 111): Message {
  return { message_id: id, chat: { id: chatId, type: "private" }, date: 1_764_700_000 };
}

export interface ClientCall {
  method: keyof TelegramBotClient;
  params: unknown;
}

type Handler = (params: unknown, call: number) => unknown;

type SentKind = "text" | "photo" | "document";

/**
 * Суворі правила Bot API (bot-api-rules.ts) для параметрів, які транспорт передає клієнту: те, що справжній Telegram
 * відхилив би (400) або мовчки відкинув (параметр, якого метод не має), — помилка TelegramApiError, як від справжнього
 * клієнта. editMessageText на фото / документі, надісланому цим клієнтом, → 400 «there is no text in the message to edit».
 */
function strictCheck(method: keyof TelegramBotClient, params: unknown, kinds: ReadonlyMap<number, SentKind>): void {
  const p = (params ?? {}) as Record<string, unknown>;
  switch (method) {
    case "sendMessage":
      checkKnownParams(method, p);
      checkMessageText(p.text, p.parse_mode);
      checkReplyMarkup(p.reply_markup, "send");
      return;
    case "sendPhoto":
    case "sendDocument":
      checkKnownParams(method, p);
      checkCaption(p.caption, p.parse_mode);
      checkReplyMarkup(p.reply_markup, "send");
      return;
    case "editMessageText": {
      checkKnownParams(method, p);
      const kind = typeof p.message_id === "number" ? kinds.get(p.message_id) : undefined;
      if (kind !== undefined && kind !== "text") throw new BotApiRuleError(400, "Bad Request: there is no text in the message to edit");
      checkMessageText(p.text, p.parse_mode);
      checkReplyMarkup(p.reply_markup, "edit");
      return;
    }
    case "editMessageReplyMarkup":
      checkKnownParams(method, p);
      checkReplyMarkup(p.reply_markup, "edit");
      return;
    case "sendMediaGroup":
      checkKnownParams(method, p);
      for (const item of checkMediaGroupSize(p.media)) {
        const m = (item ?? {}) as Record<string, unknown>;
        checkCaption(m.caption, m.parse_mode);
      }
      return;
    case "answerCallbackQuery":
      checkKnownParams(method, p);
      checkCallbackAnswerText(p.text);
      return;
    case "deleteMessage":
    case "sendChatAction":
      checkKnownParams(method, p);
      return;
    default:
      return;
  }
}

const SENT_KIND: Partial<Record<keyof TelegramBotClient, SentKind>> = { sendMessage: "text", sendPhoto: "photo", sendDocument: "document", sendMediaGroup: "photo" };

/**
 * Підроблений клієнт: записує виклики; спершу — суворі правила Bot API (strictCheck: порушення → TelegramApiError
 * api_400, як від справжнього Telegram); відповідь методу — з handlers (функція може кинути TelegramApiError), інакше
 * типова (повідомлення з наступним id / true / BotFullInfo / WebhookInfo).
 */
export function fakeClient(handlers: Partial<Record<keyof TelegramBotClient, Handler>> = {}) {
  const calls: ClientCall[] = [];
  let nextId = 100;
  const kinds = new Map<number, SentKind>();
  const counters = new Map<string, number>();
  const defaults: Record<keyof TelegramBotClient, (params?: unknown) => unknown> = {
    getMe: () => ({ id: 7000000001, is_bot: true, first_name: "OT Test", username: "OneTunneTestBot", can_join_groups: false }),
    setWebhook: () => true,
    deleteWebhook: () => true,
    getWebhookInfo: () => ({ url: "", has_custom_certificate: false, pending_update_count: 0 }),
    setMyCommands: () => true,
    setMyDescription: () => true,
    setMyShortDescription: () => true,
    sendMessage: () => sentMessage(++nextId),
    editMessageText: () => true,
    editMessageReplyMarkup: () => true,
    deleteMessage: () => true,
    answerCallbackQuery: () => true,
    sendDocument: () => sentMessage(++nextId),
    sendPhoto: () => sentMessage(++nextId),
    sendMediaGroup: (params?: unknown) => {
      const media = Array.isArray((params as { media?: unknown } | undefined)?.media) ? (params as { media: unknown[] }).media : [];
      return media.map(() => sentMessage(++nextId));
    },
    sendChatAction: () => true,
  };
  const client = {} as Record<string, (params?: unknown) => Promise<unknown>>;
  for (const method of Object.keys(defaults) as Array<keyof TelegramBotClient>) {
    client[method] = async (params?: unknown) => {
      calls.push({ method, params });
      const n = (counters.get(method) ?? 0) + 1;
      counters.set(method, n);
      try {
        strictCheck(method, params, kinds);
      } catch (e) {
        if (!(e instanceof BotApiRuleError)) throw e;
        throw new TelegramApiError({ code: `api_${e.errorCode}`, method, description: e.description, httpStatus: e.errorCode });
      }
      const handler = handlers[method];
      const result = handler ? handler(params, n) : defaults[method](params);
      const kind = SENT_KIND[method];
      for (const m of Array.isArray(result) ? result : [result]) {
        const id = (m as Partial<Message> | null)?.message_id;
        if (kind && typeof id === "number") kinds.set(id, kind);
      }
      return result;
    };
  }
  return { client: client as unknown as TelegramBotClient, calls };
}

export function apiFailure(code: `api_${number}` | "timeout" | "network", description: string | null = null, retryAfter?: number): TelegramApiError {
  return new TelegramApiError({ code, method: "test", description, ...(retryAfter !== undefined ? { retryAfter } : {}) });
}
