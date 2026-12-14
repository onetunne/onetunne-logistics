/**
 * Етап 8 (S8-1B): спільне для тестів транспорту Telegram. Справжній api.telegram.org НІКОЛИ не викликається:
 * клієнт отримує підроблений fetch / підроблений TelegramBotClient, а глобальний fetch замінено заглушкою, що падає.
 * Токен — вигаданий (формат T7), реальних даних немає.
 */
import { vi } from "vitest";
import { TelegramApiError, type TelegramBotClient } from "~/integrations/telegram/client.server";
import type { Message } from "~/integrations/telegram/types";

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

/**
 * Підроблений клієнт: записує виклики; відповідь методу — з handlers (функція може кинути TelegramApiError), інакше
 * типова (повідомлення з наступним id / true / BotFullInfo / WebhookInfo).
 */
export function fakeClient(handlers: Partial<Record<keyof TelegramBotClient, Handler>> = {}) {
  const calls: ClientCall[] = [];
  let nextId = 100;
  const counters = new Map<string, number>();
  const defaults: Record<keyof TelegramBotClient, () => unknown> = {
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
    sendChatAction: () => true,
  };
  const client = {} as Record<string, (params?: unknown) => Promise<unknown>>;
  for (const method of Object.keys(defaults) as Array<keyof TelegramBotClient>) {
    client[method] = async (params?: unknown) => {
      calls.push({ method, params });
      const n = (counters.get(method) ?? 0) + 1;
      counters.set(method, n);
      const handler = handlers[method];
      return handler ? handler(params, n) : defaults[method]();
    };
  }
  return { client: client as unknown as TelegramBotClient, calls };
}

export function apiFailure(code: `api_${number}` | "timeout" | "network", description: string | null = null, retryAfter?: number): TelegramApiError {
  return new TelegramApiError({ code, method: "test", description, ...(retryAfter !== undefined ? { retryAfter } : {}) });
}
