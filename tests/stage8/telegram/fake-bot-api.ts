/**
 * Строга підробка Telegram Bot API на рівні fetch (справжній api.telegram.org у тестах не викликається). Застосунок
 * говорить із нею через СПРАВЖНІЙ клієнт (createTelegramClient з opts.fetch) і транспорт, тож перевіряється саме той
 * JSON / multipart, який отримав би Telegram.
 *
 * Підробка зберігає стан чатів (повідомлення бота й користувача, їхні кнопки, видалення, натискання) і відповідає так, як
 * описано в документації Bot API 10.5 (правила — bot-api-rules.ts):
 * - sendMessage / sendPhoto / sendDocument / sendMediaGroup / editMessageText / editMessageCaption /
 *   editMessageReplyMarkup / deleteMessage / answerCallbackQuery / sendChatAction — лише задокументовані параметри;
 * - editMessageText на фото / документі → 400 «there is no text in the message to edit» (треба editMessageCaption);
 *   повідомлення з постійною клавіатурою / ForceReply / повідомлення користувача → 400 «message can't be edited»
 *   (документація: редагувати можна лише повідомлення без reply_markup або з inline-клавіатурою); той самий вміст → 400
 *   «message is not modified…»; видалене / невідоме → 400 «message to edit not found»;
 * - sendPhoto за адресою: Telegram сам завантажує файл (photoSource — що віддав би сервер за адресою): не 2xx → 400
 *   «failed to get HTTP URL content»; тип не image/jpeg | image/png → 400 «wrong type of the web page content»
 *   (документація: «The target file must have the correct MIME type»; WebP / AVIF — без гарантій, тож відмова); не адреса
 *   → 400 «wrong file identifier/HTTP URL specified»; «hang» — сервер фото не відповідає (клієнт чекає до свого тайм-ауту);
 *   sendPhoto файлом (multipart): до 10 МБ (документація sendPhoto), JPEG / PNG (інше — 400 «IMAGE_PROCESS_FAILED»);
 * - sendMediaGroup: 2–10 фото за адресами — кожне так само, як sendPhoto; одне не завантажилось → увесь альбом 400 (нічого
 *   не надіслано);
 * - заблокований користувачем чат → 403 «Forbidden: bot was blocked by the user»; inject() — довільна відмова (429 тощо);
 * - answerCallbackQuery: невідомий / уже відповідений / запізнілий запит → 400 «query is too old and response timeout
 *   expired or query ID is invalid» (вікно відповіді в документації не назване — тут callbackAnswerWindowMs, типово 15 с);
 * - deleteMessage: старше 48 год → 400 «message can't be deleted for everyone».
 * Тексти помилок — ті, що повертає справжній Telegram (з публічних звітів); вигадані позначено «fake:».
 */
import { TELEGRAM_API_BASE } from "~/integrations/telegram/client.server";
import {
  BotApiRuleError,
  checkCallbackAnswerText,
  checkCaption,
  checkKnownParams,
  checkMediaGroupSize,
  checkMessageText,
  checkReplyMarkup,
  sameMarkup,
  sameText,
  type ParsedText,
} from "./bot-api-rules";
import { TOKEN } from "./helpers";

export type FakeMessageKind = "text" | "photo" | "document" | "user";
type MarkupKind = "inline" | "keyboard" | "remove" | "force_reply";
type InlineRows = Array<Array<Record<string, unknown>>>;

export interface FakeMessage {
  chatId: number;
  messageId: number;
  kind: FakeMessageKind;
  /** Unix-секунди. */
  date: number;
  text: ParsedText | null;
  caption: ParsedText | null;
  photoUrl: string | null;
  /** Фото, надіслане файлом (multipart): ім'я, тип, розмір. */
  photoUpload: { name: string; type: string; size: number } | null;
  document: { name: string; type: string; size: number } | null;
  /** Inline-кнопки (як надіслано / відредаговано) або null. */
  inline: InlineRows | null;
  /** ForceReply разом з inline-клавіатурою (Bot API 10.3) або окремо. */
  forceReply: boolean;
  /** Вид reply_markup під час надсилання (для правила редагування). */
  markupKind: MarkupKind | null;
  protect: boolean;
  silent: boolean;
  deleted: boolean;
  edits: number;
  replyTo: number | null;
}

export interface FakeApiCall {
  method: string;
  params: Record<string, unknown>;
  ok: boolean;
  errorCode?: number;
  description?: string;
  /** Мс годинника підробки. */
  at: number;
}

export interface PhotoFetchResult {
  status: number;
  contentType: string;
  bytes?: number;
}
/** Що віддав би сервер фото за адресою (як її бачить Telegram); "hang" — не відповідає. */
export type PhotoSource = (url: string) => PhotoFetchResult | "hang";

export type InjectedFailure = { errorCode: number; description: string; parameters?: Record<string, unknown> } | "hang" | undefined;

export interface FakeBotApiOptions {
  token?: string;
  photoSource?: PhotoSource;
  /** Годинник, мс (типово Date.now). */
  now?: () => number;
  /** fake: скільки мс після натискання Telegram ще приймає answerCallbackQuery (числа в документації немає). */
  callbackAnswerWindowMs?: number;
}

export const FAKE_BOT_ID = 7000000001;
/** URL-фото: до 5 МБ (документація sendPhoto / «Sending files»). */
const PHOTO_URL_MAX_BYTES = 5 * 1024 * 1024;
/** Фото файлом (multipart): до 10 МБ (документація sendPhoto: «The photo must be at most 10 MB in size»). */
const PHOTO_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
/** sendDocument multipart: до 50 МБ. */
const DOCUMENT_MAX_BYTES = 50 * 1024 * 1024;
const DELETE_WINDOW_MS = 48 * 60 * 60 * 1000;
const CHAT_ACTIONS = new Set(["typing", "upload_photo", "record_video", "upload_video", "record_voice", "upload_voice", "upload_document", "choose_sticker", "find_location", "record_video_note", "upload_video_note"]);
/** Типи, які Telegram гарантовано приймає як фото за адресою (JPEG; PNG теж стискається у фото). */
const PHOTO_MIME = new Set(["image/jpeg", "image/png"]);

const bad = (description: string) => new BotApiRuleError(400, `Bad Request: ${description}`);
/** Відповідь «сервер не відповідає» з обробника методу. */
const HANG = Symbol("hang");
const NOT_MODIFIED = "message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message";
const QUERY_TOO_OLD = "query is too old and response timeout expired or query ID is invalid";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** Тіло запиту → параметри (JSON; multipart — рядки, об'єкти JSON-рядком, файли — {name, type, size}). */
async function readParams(init: RequestInit | undefined): Promise<Record<string, unknown>> {
  const body = init?.body;
  if (body === undefined || body === null) return {};
  if (typeof body === "string") return body ? (JSON.parse(body) as Record<string, unknown>) : {};
  if (body instanceof FormData) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of body.entries()) {
      if (typeof value !== "string") {
        out[key] = { name: value.name, type: value.type, size: value.size };
        continue;
      }
      if (key === "reply_markup" || key === "media" || key === "link_preview_options") out[key] = JSON.parse(value);
      else if (value === "true" || value === "false") out[key] = value === "true";
      else out[key] = value;
    }
    return out;
  }
  throw new Error("fake: unsupported request body");
}

function intParam(params: Record<string, unknown>, key: string): number {
  const v = params[key];
  const n = typeof v === "string" && /^-?\d+$/.test(v) ? Number(v) : v;
  if (typeof n !== "number" || !Number.isSafeInteger(n)) throw bad(`fake: ${key} must be an integer`);
  return n;
}

function inlineRowsOf(markup: unknown): InlineRows | null {
  const rows = (markup as { inline_keyboard?: InlineRows } | null | undefined)?.inline_keyboard;
  return rows && rows.length > 0 ? rows : null;
}

export class FakeBotApi {
  readonly calls: FakeApiCall[] = [];
  readonly token: string;
  photoSource: PhotoSource;
  private readonly now: () => number;
  private readonly answerWindowMs: number;
  private readonly chats = new Map<number, FakeMessage[]>();
  private readonly nextIds = new Map<number, number>();
  private readonly blocked = new Set<number>();
  private readonly injected = new Map<string, (params: Record<string, unknown>, n: number) => InjectedFailure>();
  private readonly counters = new Map<string, number>();
  private readonly queries = new Map<string, { at: number; answered: boolean; chatId: number }>();
  private updateSeq = 900_000;
  private querySeq = 0;

  constructor(opts: FakeBotApiOptions = {}) {
    this.token = opts.token ?? TOKEN;
    this.photoSource = opts.photoSource ?? (() => ({ status: 200, contentType: "image/jpeg", bytes: 80_000 }));
    this.now = opts.now ?? (() => Date.now());
    this.answerWindowMs = opts.callbackAnswerWindowMs ?? 15_000;
  }

  /** fetch для createTelegramClient(TOKEN, { fetch: api.fetch }). */
  readonly fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const prefix = `${TELEGRAM_API_BASE}/bot`;
    if (!url.startsWith(prefix)) throw new Error("fake: request to an unexpected host");
    const rest = url.slice(prefix.length);
    const slash = rest.indexOf("/");
    const token = slash >= 0 ? rest.slice(0, slash) : rest;
    const method = slash >= 0 ? rest.slice(slash + 1) : "";
    if (init?.method !== "POST") throw new Error("fake: the client must POST");
    if (init.redirect !== "error") throw new Error("fake: the client must refuse redirects (token in the URL)");
    const params = await readParams(init);
    const at = this.now();
    if (token !== this.token) return this.fail({ method, params, at }, new BotApiRuleError(401, "Unauthorized"));
    const key = method.toLowerCase();
    const n = (this.counters.get(key) ?? 0) + 1;
    this.counters.set(key, n);
    const injected = this.injected.get(key)?.(params, n);
    if (injected === "hang") return this.hang({ method, params, at }, init);
    if (injected) return this.fail({ method, params, at }, new BotApiRuleError(injected.errorCode, injected.description, injected.parameters));
    try {
      const result = this.dispatch(key, params);
      if (result === HANG) return this.hang({ method, params, at }, init);
      this.calls.push({ method, params, ok: true, at });
      return json(200, { ok: true, result });
    } catch (e) {
      if (e instanceof BotApiRuleError) return this.fail({ method, params, at }, e);
      throw e;
    }
  };

  private fail(call: Omit<FakeApiCall, "ok">, e: BotApiRuleError): Response {
    this.calls.push({ ...call, ok: false, errorCode: e.errorCode, description: e.description });
    return json(e.errorCode, { ok: false, error_code: e.errorCode, description: e.description, ...(e.parameters ? { parameters: e.parameters } : {}) });
  }

  /** Сервер не відповідає: fetch завершується лише скасуванням клієнта (його тайм-аут). */
  private hang(call: Omit<FakeApiCall, "ok">, init: RequestInit): Promise<Response> {
    this.calls.push({ ...call, ok: false, description: "fake: no response (client timeout)" });
    const signal = init.signal;
    if (!signal) return Promise.reject(new Error("fake: hanging request without an abort signal"));
    return new Promise((_resolve, reject) => {
      const abort = () => reject(new DOMException("The operation was aborted.", "AbortError"));
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
  }

  // -------------------------------------------------------------------------------------------------------------
  // Керування з тестів
  // -------------------------------------------------------------------------------------------------------------

  /** Наступні виклики методу (без урахування регістру) отримують відмову, яку поверне fn (undefined — звичайна обробка). */
  inject(method: string, fn: ((params: Record<string, unknown>, n: number) => InjectedFailure) | null): void {
    const key = method.toLowerCase();
    if (fn) this.injected.set(key, fn);
    else this.injected.delete(key);
    this.counters.delete(key);
  }

  /** Користувач заблокував бота: будь-який метод із цим chat_id → 403. */
  block(chatId: number): void {
    this.blocked.add(chatId);
  }

  unblock(chatId: number): void {
    this.blocked.delete(chatId);
  }

  /** Усі повідомлення чату (і видалені). */
  messages(chatId: number): FakeMessage[] {
    return [...(this.chats.get(chatId) ?? [])];
  }

  /** Те, що бачить користувач: невидалені повідомлення в порядку надсилання. */
  visible(chatId: number): FakeMessage[] {
    return this.messages(chatId).filter((m) => !m.deleted);
  }

  message(chatId: number, messageId: number): FakeMessage | undefined {
    return this.chats.get(chatId)?.find((m) => m.messageId === messageId);
  }

  /** Успішні й відхилені виклики методу. */
  callsOf(method: string): FakeApiCall[] {
    return this.calls.filter((c) => c.method.toLowerCase() === method.toLowerCase());
  }

  failures(): FakeApiCall[] {
    return this.calls.filter((c) => !c.ok);
  }

  /** Кнопки повідомлення: [текст, callback_data | url]. */
  buttons(m: FakeMessage): Array<[string, string]> {
    return (m.inline ?? []).flat().map((b) => [String(b.text), String(b.callback_data ?? b.url ?? "")]);
  }

  /** Останнє видиме повідомлення чату з кнопкою з таким текстом. */
  findButton(chatId: number, text: string): { message: FakeMessage; data: string } {
    const list = this.visible(chatId).reverse();
    for (const m of list) {
      const b = (m.inline ?? []).flat().find((x) => x.text === text && typeof x.callback_data === "string");
      if (b) return { message: m, data: b.callback_data as string };
    }
    throw new Error(`fake: no visible button «${text}» in chat ${chatId}`);
  }

  /**
   * Натискання inline-кнопки: така кнопка МАЄ бути на видимому повідомленні (інакше справжній користувач її не натисне).
   * Повертає Update (callback_query) у форматі Telegram.
   */
  press(chatId: number, messageId: number, data: string): Record<string, unknown> {
    const m = this.message(chatId, messageId);
    if (!m || m.deleted) throw new Error(`fake: message ${messageId} is not visible in chat ${chatId}`);
    const has = (m.inline ?? []).flat().some((b) => b.callback_data === data);
    if (!has) throw new Error(`fake: message ${messageId} has no button with callback_data «${data}»`);
    const id = `cq-${++this.querySeq}`;
    this.queries.set(id, { at: this.now(), answered: false, chatId });
    return {
      update_id: ++this.updateSeq,
      callback_query: {
        id,
        from: { id: chatId, is_bot: false, first_name: "Fictional", language_code: "uk" },
        message: this.messageJson(m),
        chat_instance: `ci-${chatId}`,
        data,
      },
    };
  }

  /** Текст від користувача (replyTo — відповідь на повідомлення, як після ForceReply). */
  userText(chatId: number, text: string, opts: { replyTo?: number } = {}): Record<string, unknown> {
    const m = this.store(chatId, { kind: "user", text: { text, entities: [] }, replyTo: opts.replyTo ?? null });
    return {
      update_id: ++this.updateSeq,
      message: {
        message_id: m.messageId,
        from: { id: chatId, is_bot: false, first_name: "Fictional", language_code: "uk" },
        chat: { id: chatId, type: "private", first_name: "Fictional" },
        date: m.date,
        text,
        ...(opts.replyTo ? { reply_to_message: this.messageJson(this.message(chatId, opts.replyTo)!) } : {}),
      },
    };
  }

  /** Стан запиту кнопки (для перевірки, що на кожне натискання відповіли). */
  query(id: string): { at: number; answered: boolean; chatId: number } | undefined {
    return this.queries.get(id);
  }

  /** Запити кнопок без відповіді (у справжньому Telegram — «годинник» на кнопці до тайм-ауту). */
  unansweredQueries(): string[] {
    return [...this.queries.entries()].filter(([, q]) => !q.answered).map(([id]) => id);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Методи
  // -------------------------------------------------------------------------------------------------------------

  private dispatch(method: string, params: Record<string, unknown>): unknown {
    checkKnownParams(method, params);
    if ("chat_id" in params) {
      const chatId = intParam(params, "chat_id");
      if (this.blocked.has(chatId)) throw new BotApiRuleError(403, "Forbidden: bot was blocked by the user");
    }
    switch (method) {
      case "getme":
        return { id: FAKE_BOT_ID, is_bot: true, first_name: "OT Test", username: "OneTunneTestBot", can_join_groups: false };
      case "setwebhook":
      case "deletewebhook":
      case "setmycommands":
      case "setmydescription":
      case "setmyshortdescription":
        return true;
      case "getwebhookinfo":
        return { url: "", has_custom_certificate: false, pending_update_count: 0 };
      case "sendmessage":
        return this.sendMessage(params);
      case "sendphoto":
        return this.sendPhoto(params);
      case "senddocument":
        return this.sendDocument(params);
      case "sendmediagroup":
        return this.sendMediaGroup(params);
      case "editmessagetext":
        return this.editMessageText(params);
      case "editmessagecaption":
        return this.editMessageCaption(params);
      case "editmessagereplymarkup":
        return this.editMessageReplyMarkup(params);
      case "deletemessage":
        return this.deleteMessage(params);
      case "answercallbackquery":
        return this.answerCallbackQuery(params);
      case "sendchataction":
        if (!CHAT_ACTIONS.has(String(params.action))) throw bad("wrong parameter action in request");
        return true;
      default:
        throw new BotApiRuleError(404, "Not Found");
    }
  }

  private store(chatId: number, init: Partial<FakeMessage> & { kind: FakeMessageKind }): FakeMessage {
    const id = (this.nextIds.get(chatId) ?? 0) + 1;
    this.nextIds.set(chatId, id);
    const m: FakeMessage = {
      chatId,
      messageId: id,
      date: Math.floor(this.now() / 1000),
      text: null,
      caption: null,
      photoUrl: null,
      photoUpload: null,
      document: null,
      inline: null,
      forceReply: false,
      markupKind: null,
      protect: false,
      silent: false,
      deleted: false,
      edits: 0,
      replyTo: null,
      ...init,
    };
    const list = this.chats.get(chatId) ?? [];
    list.push(m);
    this.chats.set(chatId, list);
    return m;
  }

  private messageJson(m: FakeMessage): Record<string, unknown> {
    const fromBot = m.kind !== "user";
    return {
      message_id: m.messageId,
      from: fromBot ? { id: FAKE_BOT_ID, is_bot: true, first_name: "OT Test", username: "OneTunneTestBot" } : { id: m.chatId, is_bot: false, first_name: "Fictional" },
      chat: { id: m.chatId, type: "private", first_name: "Fictional" },
      date: m.date,
      ...(m.edits > 0 ? { edit_date: Math.floor(this.now() / 1000) } : {}),
      ...(m.text ? { text: m.text.text, ...(m.text.entities.length > 0 ? { entities: m.text.entities } : {}) } : {}),
      ...(m.kind === "photo" ? { photo: [{ file_id: `fake-photo-${m.chatId}-${m.messageId}`, file_unique_id: `fp${m.messageId}`, width: 800, height: 800 }] } : {}),
      ...(m.document ? { document: { file_id: `fake-doc-${m.chatId}-${m.messageId}`, file_unique_id: `fd${m.messageId}`, file_name: m.document.name, mime_type: m.document.type, file_size: m.document.size } } : {}),
      ...(m.caption && m.caption.text ? { caption: m.caption.text, ...(m.caption.entities.length > 0 ? { caption_entities: m.caption.entities } : {}) } : {}),
      ...(m.inline ? { reply_markup: { inline_keyboard: m.inline } } : {}),
      ...(m.protect ? { has_protected_content: true } : {}),
    };
  }

  private markupFields(markup: unknown): Pick<FakeMessage, "inline" | "forceReply" | "markupKind"> {
    const kind = checkReplyMarkup(markup, "send");
    const m = (markup ?? {}) as { force_reply?: unknown };
    return { inline: kind === "inline" ? inlineRowsOf(markup) : null, forceReply: m.force_reply === true, markupKind: kind };
  }

  private sendMessage(p: Record<string, unknown>): unknown {
    const chatId = intParam(p, "chat_id");
    const text = checkMessageText(p.text, p.parse_mode);
    const m = this.store(chatId, { kind: "text", text, ...this.markupFields(p.reply_markup), protect: p.protect_content === true, silent: p.disable_notification === true });
    return this.messageJson(m);
  }

  /** Telegram завантажує фото сам: адреса → відповідь сервера фото. */
  private fetchPhoto(photo: unknown): string | typeof HANG {
    if (typeof photo !== "string" || photo.length === 0) throw bad("fake: photo must be a URL or a file_id string");
    if (!/^https?:\/\/\S+$/i.test(photo)) throw bad("wrong file identifier/HTTP URL specified");
    const got = this.photoSource(photo);
    if (got === "hang") return HANG;
    if (got.status < 200 || got.status > 299) throw bad("failed to get HTTP URL content");
    const type = got.contentType.split(";")[0]!.trim().toLowerCase();
    if (!PHOTO_MIME.has(type)) throw bad("wrong type of the web page content");
    if ((got.bytes ?? 0) > PHOTO_URL_MAX_BYTES) throw bad("fake: photo at the URL is larger than 5 MB");
    return photo;
  }

  /** Фото файлом (multipart): ім'я, тип і розмір (вміст підробка не розбирає). */
  private uploadedPhoto(photo: unknown): { name: string; type: string; size: number } | null {
    if (!photo || typeof photo !== "object") return null;
    const f = photo as { name?: unknown; type?: unknown; size?: unknown };
    if (typeof f.size !== "number") throw bad("fake: photo must be a URL, a file_id string or an uploaded file");
    if (f.size > PHOTO_UPLOAD_MAX_BYTES) throw bad("fake: uploaded photo is larger than 10 MB");
    const type = String(f.type ?? "").toLowerCase();
    if (!PHOTO_MIME.has(type) || f.size === 0) throw bad("IMAGE_PROCESS_FAILED");
    return { name: String(f.name ?? "photo"), type, size: f.size };
  }

  private sendPhoto(p: Record<string, unknown>): unknown {
    const chatId = intParam(p, "chat_id");
    const caption = checkCaption(p.caption, p.parse_mode);
    const markup = this.markupFields(p.reply_markup);
    const upload = this.uploadedPhoto(p.photo);
    if (upload) {
      const m = this.store(chatId, { kind: "photo", photoUpload: upload, caption, ...markup, protect: p.protect_content === true, silent: p.disable_notification === true });
      return this.messageJson(m);
    }
    const url = this.fetchPhoto(p.photo);
    if (url === HANG) return HANG;
    const m = this.store(chatId, { kind: "photo", photoUrl: url, caption, ...markup, protect: p.protect_content === true, silent: p.disable_notification === true });
    return this.messageJson(m);
  }

  private sendDocument(p: Record<string, unknown>): unknown {
    const chatId = intParam(p, "chat_id");
    const doc = p.document as { name?: unknown; type?: unknown; size?: unknown } | undefined;
    if (!doc || typeof doc !== "object" || typeof doc.size !== "number") throw bad("fake: document must be an uploaded file in these tests");
    if (doc.size > DOCUMENT_MAX_BYTES) throw new BotApiRuleError(413, "Request Entity Too Large");
    const caption = checkCaption(p.caption, p.parse_mode);
    const m = this.store(chatId, {
      kind: "document",
      document: { name: String(doc.name ?? "file"), type: String(doc.type ?? ""), size: doc.size },
      caption,
      ...this.markupFields(p.reply_markup),
      protect: p.protect_content === true,
      silent: p.disable_notification === true,
    });
    return this.messageJson(m);
  }

  private sendMediaGroup(p: Record<string, unknown>): unknown {
    const chatId = intParam(p, "chat_id");
    const media = checkMediaGroupSize(p.media) as Array<Record<string, unknown>>;
    const items = media.map((item) => {
      if (item.type !== "photo") throw bad("fake: only photo albums are modelled");
      const caption = checkCaption(item.caption, item.parse_mode);
      const url = this.fetchPhoto(item.media);
      if (url === HANG) throw bad("failed to get HTTP URL content");
      return { url, caption };
    });
    return items.map(({ url, caption }) =>
      this.messageJson(this.store(chatId, { kind: "photo", photoUrl: url, caption, protect: p.protect_content === true, silent: p.disable_notification === true })),
    );
  }

  /** Повідомлення бота, яке можна редагувати (правила документації «Updating messages»). */
  private editable(p: Record<string, unknown>): FakeMessage {
    if (p.inline_message_id !== undefined) throw bad("fake: inline messages are not used by the app");
    const chatId = intParam(p, "chat_id");
    const m = this.message(chatId, intParam(p, "message_id"));
    if (!m || m.deleted) throw bad("message to edit not found");
    if (m.kind === "user") throw bad("message can't be edited");
    if (m.markupKind !== null && m.markupKind !== "inline") throw bad("message can't be edited");
    return m;
  }

  private editMessageText(p: Record<string, unknown>): unknown {
    const m = this.editable(p);
    if (m.kind !== "text") throw bad("there is no text in the message to edit");
    const text = checkMessageText(p.text, p.parse_mode);
    checkReplyMarkup(p.reply_markup, "edit");
    const inline = inlineRowsOf(p.reply_markup);
    if (m.text && sameText(m.text, text) && sameMarkup(m.inline, inline)) throw bad(NOT_MODIFIED);
    m.text = text;
    m.inline = inline;
    m.markupKind = inline ? "inline" : null;
    m.edits += 1;
    return this.messageJson(m);
  }

  private editMessageCaption(p: Record<string, unknown>): unknown {
    const m = this.editable(p);
    if (m.kind !== "photo" && m.kind !== "document") throw bad("there is no caption in the message to edit");
    const caption = checkCaption(p.caption, p.parse_mode) ?? { text: "", entities: [] };
    checkReplyMarkup(p.reply_markup, "edit");
    const inline = inlineRowsOf(p.reply_markup);
    if (sameText(m.caption ?? { text: "", entities: [] }, caption) && sameMarkup(m.inline, inline)) throw bad(NOT_MODIFIED);
    m.caption = caption;
    m.inline = inline;
    m.markupKind = inline ? "inline" : null;
    m.edits += 1;
    return this.messageJson(m);
  }

  private editMessageReplyMarkup(p: Record<string, unknown>): unknown {
    const m = this.editable(p);
    checkReplyMarkup(p.reply_markup, "edit");
    const inline = inlineRowsOf(p.reply_markup);
    if (sameMarkup(m.inline, inline)) throw bad(NOT_MODIFIED);
    m.inline = inline;
    m.markupKind = inline ? "inline" : null;
    m.edits += 1;
    return this.messageJson(m);
  }

  private deleteMessage(p: Record<string, unknown>): unknown {
    const m = this.message(intParam(p, "chat_id"), intParam(p, "message_id"));
    if (!m || m.deleted) throw bad("message to delete not found");
    if (this.now() - m.date * 1000 > DELETE_WINDOW_MS) throw bad("message can't be deleted for everyone");
    m.deleted = true;
    return true;
  }

  private answerCallbackQuery(p: Record<string, unknown>): unknown {
    checkCallbackAnswerText(p.text);
    const id = p.callback_query_id;
    const q = typeof id === "string" ? this.queries.get(id) : undefined;
    if (!q || q.answered || this.now() - q.at > this.answerWindowMs) throw bad(QUERY_TOO_OLD);
    q.answered = true;
    return true;
  }
}

export function createFakeBotApi(opts: FakeBotApiOptions = {}): FakeBotApi {
  return new FakeBotApi(opts);
}

/**
 * Модель CDN Shopify для адрес фото (перевірено справжніми запитами curl до cdn.shopify.com 2026-12-14 на публічних
 * зразках Shopify — JPEG GreenMenscrew01.jpg, PNG placeholder-images-image_large.png): `?width=800` віддає формат за
 * заголовком Accept клієнта (Vary: Accept) — image/avif або image/webp, якщо клієнт їх оголошує, інакше image/jpeg (і для
 * PNG-оригіналу); `format=pjpg` для JPEG-оригіналу — завжди image/jpeg за будь-якого Accept; для PNG-оригіналу
 * `format=pjpg` / `format=jpg` формат НЕ фіксують. Який Accept надсилає завантажувач Telegram — не задокументовано.
 */
export function shopifyCdnPhoto(url: string, accept: string): PhotoFetchResult {
  const u = new URL(url);
  if (u.hostname !== "cdn.shopify.com") return { status: 200, contentType: "image/jpeg" };
  if (/\.jpe?g$/i.test(u.pathname) && u.searchParams.get("format") === "pjpg") return { status: 200, contentType: "image/jpeg" };
  if (/image\/avif/i.test(accept)) return { status: 200, contentType: "image/avif" };
  if (/image\/webp/i.test(accept)) return { status: 200, contentType: "image/webp" };
  return { status: 200, contentType: "image/jpeg" };
}

// ---------------------------------------------------------------------------------------------------------------
// CDN Shopify для запасного шляху фото (сервер завантажує фото сам — photo-download.server.ts)
// ---------------------------------------------------------------------------------------------------------------

/** Відповідь CDN на запит сервера (усе — необов'язково; типово 200, тип за shopifyCdnPhoto і Accept запиту, 2 000 байт). */
export interface CdnReply {
  status?: number;
  contentType?: string;
  /** Розмір тіла, байти. */
  size?: number;
  /** Вміст: сигнатура заявленого типу (типово) або HTML-сторінка. */
  content?: "image" | "html";
  /** Чи надсилати Content-Length (типово так). */
  contentLength?: boolean;
  /** Заголовок Location (для 3xx). */
  location?: string;
  /** Заголовки приходять, тіло — ні (читання зупиняє лише тайм-аут клієнта). */
  stallBody?: boolean;
}
/** Поведінка CDN для адреси: undefined — типова; "hang" — не відповідає; "network" — збій з'єднання. */
export type CdnBehaviour = (url: URL, accept: string) => CdnReply | "hang" | "network" | undefined;

export interface CdnRequest {
  url: string;
  host: string;
  accept: string;
  method: string;
  redirect: string;
}

const CDN_CHUNK = 64 * 1024;
const abortError = () => new DOMException("The operation was aborted.", "AbortError");

function signatureOf(contentType: string): Uint8Array {
  const type = contentType.split(";")[0]!.trim().toLowerCase();
  if (type === "image/jpeg") return new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
  if (type === "image/png") return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (type === "image/webp") return new TextEncoder().encode("RIFF\u0000\u0000\u0000\u0000WEBP");
  if (type === "image/avif") return new TextEncoder().encode("\u0000\u0000\u0000\u001cftypavif");
  return new Uint8Array(0);
}

/** Тіло частинами по 64 КБ (генерується під час читання); скасування запиту зупиняє читання помилкою AbortError. */
function cdnBody(head: Uint8Array, size: number, signal: AbortSignal | null, stall: boolean): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      signal?.addEventListener(
        "abort",
        () => {
          try {
            controller.error(abortError());
          } catch {
            // потік уже закрито
          }
        },
        { once: true },
      );
    },
    pull(controller) {
      if (stall) return new Promise<void>(() => {});
      if (sent >= size) {
        controller.close();
        return;
      }
      const n = Math.min(CDN_CHUNK, size - sent);
      const chunk = new Uint8Array(n);
      if (sent === 0) chunk.set(head.subarray(0, Math.min(head.length, n)));
      sent += n;
      controller.enqueue(chunk);
    },
  });
}

/**
 * Підробка cdn.shopify.com для fetch сервера (TelegramTransport opts.photoFetch / downloadShopifyPhoto opts.fetch). Кожен
 * запит записується (requests); запит до будь-якого іншого хоста — помилка підробки (і запис), тож тест бачить спробу SSRF.
 */
export class FakeShopifyCdn {
  readonly requests: CdnRequest[] = [];
  behaviour: CdnBehaviour | null;

  constructor(behaviour: CdnBehaviour | null = null) {
    this.behaviour = behaviour;
  }

  readonly fetch = async (raw: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(raw);
    const accept = new Headers(init?.headers).get("accept") ?? "";
    this.requests.push({ url: raw, host: url.host, accept, method: String(init?.method ?? "GET"), redirect: String(init?.redirect ?? "follow") });
    if (url.hostname !== "cdn.shopify.com") throw new Error("fake CDN: the server must never download from another host");
    const signal = init?.signal ?? null;
    const reply = this.behaviour?.(url, accept) ?? {};
    if (reply === "network") throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) });
    if (reply === "hang") {
      if (!signal) throw new Error("fake CDN: hanging request without an abort signal");
      return new Promise<Response>((_resolve, reject) => {
        if (signal.aborted) reject(abortError());
        else signal.addEventListener("abort", () => reject(abortError()), { once: true });
      });
    }
    const contentType = reply.contentType ?? shopifyCdnPhoto(url.href, accept).contentType;
    const size = reply.size ?? 2_000;
    const headers = new Headers({ "Content-Type": contentType });
    if (reply.location) headers.set("Location", reply.location);
    if (reply.contentLength !== false) headers.set("Content-Length", String(size));
    const head = reply.content === "html" ? new TextEncoder().encode("<!doctype html><title>x</title>") : signatureOf(contentType);
    return new Response(cdnBody(head, size, signal, reply.stallBody === true), { status: reply.status ?? 200, headers });
  };

  /** Хости, до яких сервер ходив. */
  hosts(): string[] {
    return [...new Set(this.requests.map((r) => r.host))];
  }
}

export function createFakeShopifyCdn(behaviour: CdnBehaviour | null = null): FakeShopifyCdn {
  return new FakeShopifyCdn(behaviour);
}
