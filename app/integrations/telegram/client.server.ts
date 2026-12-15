/**
 * Етап 8 (S8-1B): клієнт Telegram Bot API 10.5 (docs/stage8-design.md §2, §5.1, §6).
 *
 * Документація (docs/stage8-handoffs/research/telegram-render-facts.md):
 * - T1: `https://api.telegram.org/bot<token>/METHOD_NAME`, лише HTTPS; T2: JSON для всього, крім файлів; файли —
 *   multipart/form-data (T61 InputFile, T62 до 50 МБ); T3: UTF-8;
 * - T4 / T5: відповідь `{ok, result | description, error_code, parameters}`; error_code «може змінитися», тож для
 *   автоматичних рішень беремо parameters (T6: retry_after — секунди очікування після flood control).
 *
 * Безпека (§5.1): токен — частина адреси запиту, тому адреса НІКОЛИ не потрапляє в помилки й журнали; текст помилки
 * мережі не копіюється (лише назва/код помилки); description від Telegram зберігається обрізаним і з маскуванням
 * `bot<token>` → `bot***`. Повідомлення Error — лише назва методу й код. Переадресації не виконуються (адреса з токеном
 * не повторюється іншому хосту).
 *
 * Помилки — TelegramApiError.code: `api_<error_code>` (Telegram відповів ok=false), `http_<status>` (не JSON API),
 * `timeout`, `network`, `invalid_response` (2xx без очікуваного result), `invalid_token` (токен не можна підставити в
 * адресу — запит не надсилається). 429 → retryAfter із parameters.retry_after (T6). Повторів клієнт не робить —
 * політика повторів у транспорті (app/modules/telegram/transport.server.ts).
 */
import { z } from "zod";
import { TELEGRAM_LIMITS, TELEGRAM_TRANSPORT_LIMITS } from "./limits";
import type {
  BotCommand,
  BotCommandScope,
  BotFullInfo,
  ChatAction,
  InlineKeyboardMarkup,
  LinkPreviewOptions,
  Message,
  ParseMode,
  ReplyMarkup,
  WebhookInfo,
} from "./types";

/** T1: базова адреса Bot API. */
export const TELEGRAM_API_BASE = "https://api.telegram.org";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type TelegramErrorCode =
  | `api_${number}`
  | `http_${number}`
  | "timeout"
  | "network"
  | "invalid_response"
  | "invalid_token";

/** Помилка виклику Bot API: без токена й адреси в повідомленні, стеку та JSON. */
export class TelegramApiError extends Error {
  readonly code: TelegramErrorCode;
  /** Назва методу Bot API (getMe, sendMessage, …). */
  readonly method: string;
  /** T6: скільки секунд чекати перед повтором (лише якщо Telegram повернув parameters.retry_after). */
  readonly retryAfter?: number;
  /** Текст Telegram (description) або назва/код мережевої помилки — обрізаний, з маскуванням токена. Не для показу. */
  readonly description: string | null;
  readonly httpStatus: number | null;

  constructor(init: { code: TelegramErrorCode; method: string; retryAfter?: number; description?: string | null; httpStatus?: number | null }) {
    super(`Telegram ${init.method}: ${init.code}`);
    this.name = "TelegramApiError";
    this.code = init.code;
    this.method = init.method;
    if (init.retryAfter !== undefined) this.retryAfter = init.retryAfter;
    this.description = init.description ?? null;
    this.httpStatus = init.httpStatus ?? null;
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      method: this.method,
      ...(this.retryAfter !== undefined ? { retryAfter: this.retryAfter } : {}),
      description: this.description,
      httpStatus: this.httpStatus,
    };
  }
}

/** Маскування токена в довільному тексті: точне значення й будь-який фрагмент виду `bot<id>:<секрет>` → `bot***`. */
export function maskBotToken(text: string, token?: string | null): string {
  let out = text;
  if (token) out = out.split(token).join("***");
  return out.replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot***");
}

function sanitizeDescription(text: unknown, token: string): string | null {
  if (typeof text !== "string" || text.length === 0) return null;
  // Спершу маскування ПОВНОГО тексту, потім обрізання (обрізаний токен уже не впізнати).
  const masked = maskBotToken(text, token).replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return masked.slice(0, TELEGRAM_TRANSPORT_LIMITS.errorDescriptionMax);
}

/** Назва й код мережевої помилки без її тексту (текст undici може містити адресу з токеном). */
function networkLabel(e: unknown): string {
  const name = e instanceof Error ? e.name : "error";
  const own = e && typeof e === "object" ? (e as { code?: unknown }).code : undefined;
  const cause = e && typeof e === "object" ? (e as { cause?: { code?: unknown } }).cause?.code : undefined;
  const code = typeof own === "string" ? own : typeof cause === "string" ? cause : null;
  const safe = (v: string) => v.replace(/[^A-Za-z0-9_]/g, "").slice(0, 40);
  return code ? `${safe(name)}/${safe(code)}` : safe(name);
}

/** Символи, які можна підставити в шлях адреси без кодування (формат токена — T7: `123456:ABC-DEF…`). */
const TOKEN_PATH_SAFE = /^[A-Za-z0-9:_-]{1,256}$/;

// ---------------------------------------------------------------------------------------------------------------
// Параметри методів (лише задокументовані поля, які використовує застосунок)
// ---------------------------------------------------------------------------------------------------------------

/** T18–T24. */
export interface SetWebhookParams {
  url: string;
  max_connections?: number;
  allowed_updates?: string[];
  drop_pending_updates?: boolean;
  secret_token?: string;
}

/** T23 / T29. */
export interface DeleteWebhookParams {
  drop_pending_updates?: boolean;
}

/** T87. */
export interface SetMyCommandsParams {
  commands: BotCommand[];
  scope?: BotCommandScope;
  language_code?: string;
}

/** T89. */
export interface SetMyDescriptionParams {
  description?: string;
  language_code?: string;
}

/** T89. */
export interface SetMyShortDescriptionParams {
  short_description?: string;
  language_code?: string;
}

/** T67–T71. chat_id — ціле (T37). */
export interface SendMessageParams {
  chat_id: number;
  text: string;
  parse_mode?: ParseMode;
  link_preview_options?: LinkPreviewOptions;
  disable_notification?: boolean;
  protect_content?: boolean;
  reply_markup?: ReplyMarkup;
}

/** T72 / T73: редагувати можна лише повідомлення без клавіатури або з inline-клавіатурою. */
export interface EditMessageTextParams {
  chat_id: number;
  message_id: number;
  text: string;
  parse_mode?: ParseMode;
  link_preview_options?: LinkPreviewOptions;
  reply_markup?: InlineKeyboardMarkup;
}

/** T75. */
export interface EditMessageReplyMarkupParams {
  chat_id: number;
  message_id: number;
  reply_markup?: InlineKeyboardMarkup;
}

/** T76. */
export interface DeleteMessageParams {
  chat_id: number;
  message_id: number;
}

/** T78 / T79. */
export interface AnswerCallbackQueryParams {
  callback_query_id: string;
  text?: string;
  show_alert?: boolean;
  cache_time?: number;
}

/** Файл для завантаження multipart/form-data (T61, T81). */
export interface InputFileUpload {
  name: string;
  contentType: string;
  bytes: Uint8Array;
}

/** T80–T82. */
export interface SendDocumentParams {
  chat_id: number;
  document: InputFileUpload;
  caption?: string;
  parse_mode?: ParseMode;
  disable_notification?: boolean;
  protect_content?: boolean;
  reply_markup?: ReplyMarkup;
}

/**
 * sendPhoto (Bot API, https://core.telegram.org/bots/api#sendphoto): photo — адреса HTTP(S), за якою Telegram сам
 * завантажує фото (T62: за адресою — до 5 МБ; лише https:// — інше клієнт не надсилає), або файл multipart/form-data
 * (T62: до 10 МБ; «Pass … a new photo using multipart/form-data»); підпис 0–1024 символи після розбору сутностей.
 */
export interface SendPhotoParams {
  chat_id: number;
  photo: string | InputFileUpload;
  caption?: string;
  parse_mode?: ParseMode;
  disable_notification?: boolean;
  protect_content?: boolean;
  reply_markup?: ReplyMarkup;
}

/** Адреса фото для sendPhoto / sendMediaGroup: лише https:// без пробілів і керівних символів. */
export const TELEGRAM_PHOTO_URL_RE = /^https:\/\/[^\s"<>\u0000-\u001f]+$/i;

/** InputMediaPhoto (https://core.telegram.org/bots/api#inputmediaphoto): фото альбому за адресою https://. */
export interface InputMediaPhoto {
  type: "photo";
  media: string;
  caption?: string;
  parse_mode?: ParseMode;
}

/**
 * sendMediaGroup (https://core.telegram.org/bots/api#sendmediagroup, T84): 2–10 фото одним альбомом; повертає масив
 * надісланих повідомлень. reply_markup альбом не має (кнопки — окремим повідомленням).
 */
export interface SendMediaGroupParams {
  chat_id: number;
  media: InputMediaPhoto[];
  disable_notification?: boolean;
  protect_content?: boolean;
}

/** T85 / T86. */
export interface SendChatActionParams {
  chat_id: number;
  action: ChatAction;
}

export interface TelegramBotClient {
  /** T65: перевірка токена; BotFullInfo (Bot API 10.5). */
  getMe(): Promise<BotFullInfo>;
  setWebhook(params: SetWebhookParams): Promise<true>;
  deleteWebhook(params?: DeleteWebhookParams): Promise<true>;
  getWebhookInfo(): Promise<WebhookInfo>;
  setMyCommands(params: SetMyCommandsParams): Promise<true>;
  setMyDescription(params: SetMyDescriptionParams): Promise<true>;
  setMyShortDescription(params: SetMyShortDescriptionParams): Promise<true>;
  sendMessage(params: SendMessageParams): Promise<Message>;
  /** T73: Message (для inline-повідомлень — true). */
  editMessageText(params: EditMessageTextParams): Promise<Message | true>;
  editMessageReplyMarkup(params: EditMessageReplyMarkupParams): Promise<Message | true>;
  deleteMessage(params: DeleteMessageParams): Promise<true>;
  answerCallbackQuery(params: AnswerCallbackQueryParams): Promise<true>;
  /** Завантаження multipart/form-data (тайм-аут завантаження — 30 с). */
  sendDocument(params: SendDocumentParams): Promise<Message>;
  /**
   * Фото за адресою https:// (Telegram завантажує сам; JSON-запит, тайм-аут — як у інших методів) або файлом
   * (multipart/form-data, тайм-аут завантаження — 30 с).
   */
  sendPhoto(params: SendPhotoParams): Promise<Message>;
  /** Альбом 2–10 фото за адресами https:// (JSON-запит; Telegram завантажує всі фото — тайм-аут завантаження, 30 с). */
  sendMediaGroup(params: SendMediaGroupParams): Promise<Message[]>;
  sendChatAction(params: SendChatActionParams): Promise<true>;
}

export interface TelegramClientOptions {
  fetch?: FetchLike;
  /** Тайм-аут JSON-запиту, мс (типово 10 с). */
  timeoutMs?: number;
  /** Тайм-аут завантаження файлу, мс (типово 30 с). */
  uploadTimeoutMs?: number;
}

// ---------------------------------------------------------------------------------------------------------------
// Перевірка відповідей (лише поля, які використовуємо; решта відкидається)
// ---------------------------------------------------------------------------------------------------------------

const envelopeSchema = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  description: z.unknown().optional(),
  error_code: z.unknown().optional(),
  parameters: z.unknown().optional(),
});

/** T6: parameters.retry_after — ціле число секунд ≥ 0; інше значення ігнорується. */
function retryAfterOf(parameters: unknown): number | undefined {
  if (!parameters || typeof parameters !== "object") return undefined;
  const v = (parameters as { retry_after?: unknown }).retry_after;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

const trueSchema = z.literal(true);
const messageSchema = z.object({
  message_id: z.number().int(),
  chat: z.object({ id: z.number().int(), type: z.string() }),
  date: z.number().int(),
});
const botInfoSchema = z.object({
  id: z.number().int(),
  first_name: z.string(),
  username: z.string().optional(),
  can_join_groups: z.boolean().optional(),
});
const webhookInfoSchema = z.object({
  url: z.string(),
  has_custom_certificate: z.boolean().optional(),
  pending_update_count: z.number().int().nonnegative(),
  ip_address: z.string().optional(),
  last_error_date: z.number().int().optional(),
  last_error_message: z.string().optional(),
  last_synchronization_error_date: z.number().int().optional(),
  max_connections: z.number().int().optional(),
  allowed_updates: z.array(z.string()).optional(),
});

type Parser<T> = (result: unknown) => T | undefined;
const parseTrue: Parser<true> = (r) => (trueSchema.safeParse(r).success ? true : undefined);
const parseMessage: Parser<Message> = (r) => {
  const p = messageSchema.safeParse(r);
  return p.success ? (p.data as unknown as Message) : undefined;
};
const parseMessageOrTrue: Parser<Message | true> = (r) => (r === true ? true : parseMessage(r));
const parseMessages: Parser<Message[]> = (r) => {
  if (!Array.isArray(r) || r.length === 0) return undefined;
  const out: Message[] = [];
  for (const item of r) {
    const m = parseMessage(item);
    if (!m) return undefined;
    out.push(m);
  }
  return out;
};
const parseBotInfo: Parser<BotFullInfo> = (r) => {
  const p = botInfoSchema.safeParse(r);
  if (!p.success) return undefined;
  return {
    id: p.data.id,
    is_bot: true,
    first_name: p.data.first_name,
    ...(p.data.username !== undefined ? { username: p.data.username } : {}),
    ...(p.data.can_join_groups !== undefined ? { can_join_groups: p.data.can_join_groups } : {}),
  };
};
const parseWebhookInfo: Parser<WebhookInfo> = (r) => {
  const p = webhookInfoSchema.safeParse(r);
  if (!p.success) return undefined;
  const { has_custom_certificate, ...rest } = p.data;
  return { ...rest, has_custom_certificate: has_custom_certificate ?? false };
};

// ---------------------------------------------------------------------------------------------------------------
// Клієнт
// ---------------------------------------------------------------------------------------------------------------

class HttpTelegramBotClient implements TelegramBotClient {
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private readonly uploadTimeoutMs: number;

  constructor(
    private readonly token: string,
    opts: TelegramClientOptions,
  ) {
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = opts.timeoutMs ?? TELEGRAM_TRANSPORT_LIMITS.requestTimeoutMs;
    this.uploadTimeoutMs = opts.uploadTimeoutMs ?? TELEGRAM_TRANSPORT_LIMITS.uploadTimeoutMs;
  }

  private async request<T>(method: string, body: BodyInit, headers: Record<string, string> | undefined, timeoutMs: number, parse: Parser<T>): Promise<T> {
    if (!TOKEN_PATH_SAFE.test(this.token)) throw new TelegramApiError({ code: "invalid_token", method });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let status: number;
    let text: string;
    try {
      const res = await this.fetchFn(`${TELEGRAM_API_BASE}/bot${this.token}/${method}`, {
        method: "POST",
        headers,
        body,
        signal: controller.signal,
        redirect: "error",
      });
      status = res.status;
      text = await res.text();
    } catch (e) {
      throw new TelegramApiError({ code: controller.signal.aborted ? "timeout" : "network", method, description: networkLabel(e) });
    } finally {
      clearTimeout(timer);
    }

    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    const envelope = envelopeSchema.safeParse(json);
    if (envelope.success) {
      const data = envelope.data;
      if (data.ok) {
        const result = parse(data.result);
        if (result !== undefined) return result;
        throw new TelegramApiError({ code: "invalid_response", method, httpStatus: status });
      }
      const errorCode = data.error_code;
      const code: TelegramErrorCode =
        typeof errorCode === "number" && Number.isSafeInteger(errorCode) && errorCode >= 0 ? `api_${errorCode}` : `http_${status}`;
      throw new TelegramApiError({
        code,
        method,
        retryAfter: retryAfterOf(data.parameters),
        description: sanitizeDescription(data.description, this.token),
        httpStatus: status,
      });
    }
    if (status < 200 || status > 299) throw new TelegramApiError({ code: `http_${status}`, method, httpStatus: status });
    throw new TelegramApiError({ code: "invalid_response", method, httpStatus: status });
  }

  private json<T>(method: string, params: object | undefined, parse: Parser<T>): Promise<T> {
    return this.request(method, JSON.stringify(params ?? {}), { "Content-Type": "application/json; charset=utf-8" }, this.timeoutMs, parse);
  }

  getMe(): Promise<BotFullInfo> {
    return this.json("getMe", undefined, parseBotInfo);
  }

  setWebhook(params: SetWebhookParams): Promise<true> {
    return this.json("setWebhook", params, parseTrue);
  }

  deleteWebhook(params: DeleteWebhookParams = {}): Promise<true> {
    return this.json("deleteWebhook", params, parseTrue);
  }

  getWebhookInfo(): Promise<WebhookInfo> {
    return this.json("getWebhookInfo", undefined, parseWebhookInfo);
  }

  setMyCommands(params: SetMyCommandsParams): Promise<true> {
    return this.json("setMyCommands", params, parseTrue);
  }

  setMyDescription(params: SetMyDescriptionParams): Promise<true> {
    return this.json("setMyDescription", params, parseTrue);
  }

  setMyShortDescription(params: SetMyShortDescriptionParams): Promise<true> {
    return this.json("setMyShortDescription", params, parseTrue);
  }

  sendMessage(params: SendMessageParams): Promise<Message> {
    return this.json("sendMessage", params, parseMessage);
  }

  editMessageText(params: EditMessageTextParams): Promise<Message | true> {
    return this.json("editMessageText", params, parseMessageOrTrue);
  }

  editMessageReplyMarkup(params: EditMessageReplyMarkupParams): Promise<Message | true> {
    return this.json("editMessageReplyMarkup", params, parseMessageOrTrue);
  }

  deleteMessage(params: DeleteMessageParams): Promise<true> {
    return this.json("deleteMessage", params, parseTrue);
  }

  answerCallbackQuery(params: AnswerCallbackQueryParams): Promise<true> {
    return this.json("answerCallbackQuery", params, parseTrue);
  }

  sendDocument(params: SendDocumentParams): Promise<Message> {
    // T2 / T61: файл — multipart/form-data; об'єкти (reply_markup) — JSON-рядком; межа заголовка — від fetch.
    const form = new FormData();
    form.append("chat_id", String(params.chat_id));
    form.append("document", new Blob([new Uint8Array(params.document.bytes)], { type: params.document.contentType }), params.document.name);
    if (params.caption !== undefined) form.append("caption", params.caption);
    if (params.parse_mode !== undefined) form.append("parse_mode", params.parse_mode);
    if (params.disable_notification !== undefined) form.append("disable_notification", String(params.disable_notification));
    if (params.protect_content !== undefined) form.append("protect_content", String(params.protect_content));
    if (params.reply_markup !== undefined) form.append("reply_markup", JSON.stringify(params.reply_markup));
    return this.request("sendDocument", form, undefined, this.uploadTimeoutMs, parseMessage);
  }

  sendPhoto(params: SendPhotoParams): Promise<Message> {
    if (typeof params.photo !== "string") {
      // Файл (запасний шлях фото — photo-download.server.ts): multipart/form-data, як sendDocument (T2 / T61).
      if (params.photo.bytes.byteLength > TELEGRAM_LIMITS.photoUploadMaxBytes) throw new Error("telegram: sendPhoto upload exceeds the 10 MB limit");
      const form = new FormData();
      form.append("chat_id", String(params.chat_id));
      form.append("photo", new Blob([new Uint8Array(params.photo.bytes)], { type: params.photo.contentType }), params.photo.name);
      if (params.caption !== undefined) form.append("caption", params.caption);
      if (params.parse_mode !== undefined) form.append("parse_mode", params.parse_mode);
      if (params.disable_notification !== undefined) form.append("disable_notification", String(params.disable_notification));
      if (params.protect_content !== undefined) form.append("protect_content", String(params.protect_content));
      if (params.reply_markup !== undefined) form.append("reply_markup", JSON.stringify(params.reply_markup));
      return this.request("sendPhoto", form, undefined, this.uploadTimeoutMs, parseMessage);
    }
    // Адреса фото — не секрет, але й не для журналів: у помилці лише назва методу й код (як в інших методах).
    if (!TELEGRAM_PHOTO_URL_RE.test(params.photo)) throw new Error("telegram: sendPhoto accepts https:// photo URLs only");
    return this.json("sendPhoto", params, parseMessage);
  }

  sendMediaGroup(params: SendMediaGroupParams): Promise<Message[]> {
    const n = params.media.length;
    if (n < TELEGRAM_LIMITS.mediaGroupMin || n > TELEGRAM_LIMITS.mediaGroupMax) throw new Error("telegram: sendMediaGroup needs 2-10 items");
    if (params.media.some((m) => m.type !== "photo" || !TELEGRAM_PHOTO_URL_RE.test(m.media))) throw new Error("telegram: sendMediaGroup accepts https:// photo URLs only");
    // Telegram завантажує всі фото альбому, поки ми чекаємо, — тайм-аут як для завантаження файлу.
    return this.request("sendMediaGroup", JSON.stringify(params), { "Content-Type": "application/json; charset=utf-8" }, this.uploadTimeoutMs, parseMessages);
  }

  sendChatAction(params: SendChatActionParams): Promise<true> {
    return this.json("sendChatAction", params, parseTrue);
  }
}

export interface FloodRetryOptions {
  /** Очікування (тести підставляють миттєве). */
  sleep?: (ms: number) => Promise<void>;
  /** Найдовше очікування перед єдиним повтором, мс (типово 5 с — docs/stage8-design.md §6). */
  maxWaitMs?: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Політика flood control (T6, T128): помилка з retry_after ≤ maxWaitMs → одне очікування й ОДИН повтор; більший
 * retry_after або повторна помилка → помилка викликачу (черга вирішує, коли повторити, за error.retryAfter).
 * Рішення — за parameters.retry_after, а не за error_code (T5: «subject to change»).
 */
export async function withFloodRetry<T>(fn: () => Promise<T>, opts: FloodRetryOptions = {}): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const maxWaitMs = opts.maxWaitMs ?? TELEGRAM_TRANSPORT_LIMITS.retryAfterMaxWaitMs;
    if (e instanceof TelegramApiError && e.retryAfter !== undefined && e.retryAfter * 1000 <= maxWaitMs) {
      await (opts.sleep ?? defaultSleep)(e.retryAfter * 1000);
      return fn();
    }
    throw e;
  }
}

/**
 * Клієнт Bot API для токена (пробіли / перенос рядка на краях значення змінної середовища відкидаються — так само, як у
 * webhookSecretFor). Мережа — лише через opts.fetch (тести підставляють підроблений fetch; справжній api.telegram.org у
 * тестах не викликається).
 */
export function createTelegramClient(token: string, opts: TelegramClientOptions = {}): TelegramBotClient {
  return new HttpTelegramBotClient(token.trim(), opts);
}
