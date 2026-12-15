/**
 * Етап 8 (S8-1B): транспорт Telegram — дії ядра (OutAction) → методи Bot API (docs/stage8-design.md §6).
 *
 * - message → sendMessage: parse_mode HTML (T96), без попереднього перегляду посилань (T60), protect_content для
 *   персональних даних (T70, §5.6), disable_notification для «тихих»; довгий текст → кілька повідомлень ≤ 4096 (T67),
 *   поділ лише на переносі рядка поза тегами (html.ts); кнопки — лише під ОСТАННЬОЮ частиною; повертається id останньої.
 *   reply_markup одного повідомлення — щось одне (T71): inline-кнопки (+ force_reply, Bot API 10.3) | постійна клавіатура
 *   (is_persistent, resize_keyboard, input_field_placeholder — T51 / T52) | її прибирання (T54) | ForceReply (T55). Якщо
 *   ядро просить і inline-кнопки, і постійну клавіатуру — клавіатура йде з ПЕРШОЮ частиною, кнопки — з останньою (текст в
 *   одну частину ділиться на останньому переносі рядка; без переносу клавіатура не надсилається — попередня лишається, T54).
 * - edit → editMessageText (T73; редагувати можна лише повідомлення без клавіатури або з inline-клавіатурою — T72).
 *   «Не змінено» (той самий вміст) — успіх. Інша відмова 400 (повідомлення видалене / недоступне — T46, з постійною
 *   клавіатурою — T72) → результат надсилається НОВИМ повідомленням (захищеним: невідомо, чи був захищений оригінал).
 * - document → sendDocument multipart (T61, T80 ≤ 50 МБ), підпис — HTML, обрізаний до 1024 (T82), protect_content.
 * - photo → sendPhoto за адресою https:// (Telegram завантажує фото сам, T62 — до 5 МБ): підпис — HTML, обрізаний до
 *   1024, protect_content / disable_notification, inline-кнопки. Комплектація: для cdn.shopify.com — менше фото JPEG
 *   (width=800, format=pjpg для JPEG і PNG — pickingPhotoUrl). Адресу, яку Telegram не прийняв (400 — «wrong file
 *   identifier/HTTP URL specified», «failed to get HTTP URL content», «wrong type of the web page content» тощо), для
 *   https://cdn.shopify.com сервер завантажує сам (photo-download.server.ts: лише цей хост, ≤ 5 МБ, ≤ 10 с, JPEG / PNG
 *   за типом і сигнатурою) і надсилає файлом (multipart). Фото лише ілюструє: якщо й так не вийшло (інший хост, файл не
 *   завантажився, Telegram відмовив і файлу) або результат невідомий (тайм-аут: Telegram завантажує файл, поки ми чекаємо;
 *   повтор міг би дати дубль), фото ПРОПУСКАЄТЬСЯ (null, у журналі — лише код), і решта дій — зокрема картка з кнопками
 *   після фото — доставляється. 429 (після політики повторів), 403 та інші збої — викликачу, як для інших дій. Адреса фото
 *   не журналюється.
 * - album → sendMediaGroup (T84: 2–10 фото за адресами, підписи — HTML ≤ 1024, без кнопок; одне фото — як photo).
 *   Тайм-аут — результат невідомий: альбом не повторюється (null). Відмова 400 (якесь фото не завантажилось) →
 *   fallback "singles" (типово): кожне фото окремо тим самим шляхом, що photo (із запасним завантаженням), з паузою
 *   між ними ≈ 1 с (T128: ≈ 1 повідомлення / с у чат); fallback "none" — відмова викликачу (відправник черги веде хід сам).
 *   Після фото / альбому наступне повідомлення тієї самої доставки — після такої ж паузи.
 * - answer → answerCallbackQuery (T47, текст ≤ 200 — T78); delete → deleteMessage (T76: лише молодші за 48 год; відмова
 *   400 + fallbackHtml → editMessageText цим текстом без кнопок — «🙈 Приховано.» замість даних, D5; документ так не
 *   змінити — відмову лише журналюємо кодом); typing → sendChatAction (T85 / T86). Ці три — «за можливості»: помилка API
 *   не зриває решту дій.
 * - 429 (T6): retry_after ≤ 5 с → очікування й одна повторна спроба; інакше помилка з error.retryAfter (черга).
 * Повертає в порядку дій id НОВИХ повідомлень, надісланих дією (як симулятор): message / document — id (останньої
 * частини); edit — null, якщо лише відредаговано, або id останнього нового повідомлення (запасне надсилання /
 * продовження довгого тексту); answer / delete / typing — null; message_id 0 від Telegram («непридатне», T38) — null.
 * Помилки — TelegramApiError (код, без токена й тексту запиту).
 */
import {
  TELEGRAM_PHOTO_URL_RE,
  TelegramApiError,
  withFloodRetry,
  type FetchLike,
  type FloodRetryOptions,
  type TelegramBotClient,
} from "~/integrations/telegram/client.server";
import { splitAtLastLineBreak, splitHtmlMessage, truncateCaption, truncatePlain } from "~/integrations/telegram/html";
import { TELEGRAM_CAPABILITIES, TELEGRAM_LIMITS } from "~/integrations/telegram/limits";
import { allowedPhotoSource, downloadShopifyPhoto } from "~/integrations/telegram/photo-download.server";
import type { InlineKeyboardButton, InlineKeyboardMarkup, LinkPreviewOptions, Message, ReplyKeyboardMarkup, ReplyMarkup } from "~/integrations/telegram/types";
import { logger } from "~/lib/logger.server";
import { utf8Bytes } from "~/modules/messenger/callbacks";
import type {
  ChannelCapabilities,
  MessengerTransport,
  OutAction,
  OutAlbum,
  OutButton,
  OutDelete,
  OutDocument,
  OutEdit,
  OutMessage,
  OutPhoto,
  OutReplyKeyboard,
} from "~/modules/messenger/types";

/** T60: посилання в повідомленнях бота — без попереднього перегляду. */
const NO_PREVIEW: LinkPreviewOptions = { is_disabled: true };

/** Адреса чату Telegram (десятковий запис id, T37) → число. Адреси симулятора «sim-…» сюди не потрапляють. */
export function telegramChatId(address: string): number {
  if (!/^-?\d{1,20}$/.test(address)) throw new Error("TelegramTransport: address is not a Telegram chat id");
  const id = Number(address);
  if (!Number.isSafeInteger(id)) throw new Error("TelegramTransport: chat id is out of the safe integer range");
  return id;
}

/** T49 / T50: кнопка — дані 1–64 байти або посилання http(s):// чи tg://. Порушення — помилка програми (не надсилаємо). */
function inlineButton(b: OutButton): InlineKeyboardButton {
  if (typeof b.callback === "string") {
    const bytes = utf8Bytes(b.callback);
    if (bytes < TELEGRAM_LIMITS.callbackDataMinBytes || bytes > TELEGRAM_LIMITS.callbackDataMaxBytes) {
      throw new Error("TelegramTransport: callback data must be 1-64 bytes");
    }
    return { text: b.text, callback_data: b.callback };
  }
  if (typeof b.url === "string" && /^(https?:\/\/|tg:\/\/)/i.test(b.url)) return { text: b.text, url: b.url };
  throw new Error("TelegramTransport: button URL must start with http://, https:// or tg://");
}

function inlineKeyboard(buttons: readonly (readonly OutButton[])[] | undefined): InlineKeyboardButton[][] | null {
  if (!buttons) return null;
  const rows = buttons.map((row) => row.map(inlineButton)).filter((row) => row.length > 0);
  return rows.length > 0 ? rows : null;
}

function placeholderOf(text: string | undefined): string | undefined {
  const p = text?.trim();
  return p ? truncatePlain(p, TELEGRAM_LIMITS.placeholderMax) : undefined;
}

/** T51 / T52: постійна клавіатура головного меню. */
function replyKeyboard(kb: OutReplyKeyboard): ReplyKeyboardMarkup {
  const keyboard = kb.rows.map((row) => row.filter((text) => text.length > 0).map((text) => ({ text }))).filter((row) => row.length > 0);
  if (keyboard.length === 0) throw new Error("TelegramTransport: reply keyboard has no buttons");
  const placeholder = placeholderOf(kb.placeholder);
  return { keyboard, is_persistent: true, resize_keyboard: true, ...(placeholder ? { input_field_placeholder: placeholder } : {}) };
}

/** Telegram повертає 0 для ефемерних / ще не надісланих повідомлень (T38) — такий id непридатний для редагування. */
const usableId = (m: Message): number | null => (m.message_id > 0 ? m.message_id : null);

/**
 * Редагування тим самим вмістом. Telegram відповідає відмовою з текстом «message is not modified»; цей текст і код у
 * документації — НЕ ЗНАЙДЕНО (T5: error_code може змінитися), тож це найкраще можливе розпізнавання.
 */
export function isNotModifiedError(e: unknown): boolean {
  return e instanceof TelegramApiError && e.code.startsWith("api_") && /message is not modified/i.test(e.description ?? "");
}

/** Відмова Telegram виконати запит із такими даними (400): повідомлення не можна редагувати / видалити тощо. */
const isBadRequest = (e: unknown): e is TelegramApiError => e instanceof TelegramApiError && e.code === "api_400";

/** Результат невідомий: тайм-аут (Telegram міг уже надіслати — повтор дав би дубль). */
const isTimeout = (e: unknown): e is TelegramApiError => e instanceof TelegramApiError && e.code === "timeout";

/** Пауза між фото / після фото в той самий чат (T128: ≈ 1 повідомлення / с; короткі пачки Telegram дозволяє). */
export const PHOTO_PAUSE_MS = 1000;

interface PartsMarkup {
  /** Розмітка першої частини (лише постійна клавіатура разом з inline-кнопками — див. опис модуля). */
  first?: ReplyMarkup;
  /** Розмітка останньої частини. */
  last?: ReplyMarkup;
  protect?: boolean;
  silent?: boolean;
}

/**
 * Політика 429 (очікування й межа — тести підставляють миттєве очікування), мережа запасного завантаження фото (тести —
 * модель CDN Shopify; справжній cdn.shopify.com не викликається) і пауза між фото.
 */
export interface TelegramTransportOptions extends FloodRetryOptions {
  photoFetch?: FetchLike;
  /** Тайм-аут запасного завантаження фото, мс (типово photoDownloadTimeoutMs — 10 с). */
  photoDownloadTimeoutMs?: number;
  photoPauseMs?: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Дії, що створюють нове повідомлення в чаті (пауза після фото / альбому — перед ними). */
const createsMessage = (a: OutAction) => a.kind === "message" || a.kind === "document" || a.kind === "photo" || a.kind === "album";

export class TelegramTransport implements MessengerTransport {
  readonly channel = "telegram" as const;
  readonly caps: ChannelCapabilities = TELEGRAM_CAPABILITIES;

  constructor(
    private readonly client: TelegramBotClient,
    private readonly opts: TelegramTransportOptions = {},
  ) {}

  async deliver(address: string, actions: readonly OutAction[]): Promise<Array<number | null>> {
    const chatId = telegramChatId(address);
    const ids: Array<number | null> = [];
    let afterPhotos = false;
    for (const action of actions) {
      if (afterPhotos && createsMessage(action)) await this.pause();
      ids.push(await this.deliverOne(chatId, action));
      if (createsMessage(action)) afterPhotos = action.kind === "photo" || action.kind === "album";
    }
    return ids;
  }

  private retry<T>(fn: () => Promise<T>): Promise<T> {
    return withFloodRetry(fn, this.opts);
  }

  private pause(): Promise<void> {
    return (this.opts.sleep ?? defaultSleep)(this.opts.photoPauseMs ?? PHOTO_PAUSE_MS);
  }

  private async deliverOne(chatId: number, action: OutAction): Promise<number | null> {
    switch (action.kind) {
      case "message":
        return this.sendMessage(chatId, action);
      case "edit":
        return this.edit(chatId, action);
      case "document":
        return this.sendDocument(chatId, action);
      case "photo":
        return this.sendPhoto(chatId, action);
      case "album":
        return this.sendAlbum(chatId, action);
      case "answer": {
        const text = action.text ? truncatePlain(action.text, TELEGRAM_LIMITS.callbackAnswerMax) : undefined;
        await this.bestEffort("answer", () =>
          this.client.answerCallbackQuery({
            callback_query_id: action.callbackId,
            ...(text ? { text } : {}),
            ...(action.alert ? { show_alert: true } : {}),
          }),
        );
        return null;
      }
      case "delete":
        await this.deleteOrHide(chatId, action);
        return null;
      case "typing":
        await this.bestEffort("typing", () => this.client.sendChatAction({ chat_id: chatId, action: action.action }));
        return null;
    }
  }

  /**
   * deleteMessage; відмова 400 (T76: старше 48 год) і є fallbackHtml → той самий вміст замінюється цим текстом без
   * кнопок (editMessageText без reply_markup). Документ так не змінити (теж 400) — лише код у журналі логера.
   */
  private async deleteOrHide(chatId: number, action: OutDelete): Promise<void> {
    try {
      await this.retry(() => this.client.deleteMessage({ chat_id: chatId, message_id: action.messageId }));
      return;
    } catch (e) {
      if (!(e instanceof TelegramApiError)) throw e;
      logger.warn("telegram.transport_ignored", { kind: "delete", code: e.code });
      if (!isBadRequest(e) || !action.fallbackHtml) return;
    }
    const text = splitHtmlMessage(action.fallbackHtml, TELEGRAM_LIMITS.messageTextMax)[0];
    if (!text) return;
    await this.bestEffort("hide", () =>
      this.client.editMessageText({ chat_id: chatId, message_id: action.messageId, text, parse_mode: "HTML", link_preview_options: NO_PREVIEW }),
    );
  }

  /** Дія «за можливості»: відмова / недоступність Telegram (після політики 429) лише журналюється кодом. */
  private async bestEffort(kind: "answer" | "delete" | "hide" | "typing", fn: () => Promise<unknown>): Promise<void> {
    try {
      await this.retry(fn);
    } catch (e) {
      if (!(e instanceof TelegramApiError)) throw e;
      logger.warn("telegram.transport_ignored", { kind, code: e.code });
    }
  }

  private async sendMessage(chatId: number, m: OutMessage): Promise<number | null> {
    const inline = inlineKeyboard(m.buttons);
    const keyboard: ReplyMarkup | null =
      m.replyKeyboard === undefined ? null : m.replyKeyboard === "remove" ? { remove_keyboard: true } : replyKeyboard(m.replyKeyboard);
    const markup: PartsMarkup = { protect: m.protect === true, silent: m.silent === true };
    if (inline) {
      // force_reply у InlineKeyboardMarkup — Bot API 10.3 (підказки поля введення там немає).
      markup.last = { inline_keyboard: inline, ...(m.forceReply ? { force_reply: true } : {}) } satisfies InlineKeyboardMarkup;
      if (keyboard) markup.first = keyboard;
    } else if (keyboard) {
      markup.last = keyboard;
      if (m.forceReply) logger.warn("telegram.force_reply_dropped", { reason: "reply_keyboard" });
    } else if (m.forceReply) {
      const placeholder = placeholderOf(m.forceReply.placeholder);
      markup.last = { force_reply: true, ...(placeholder ? { input_field_placeholder: placeholder } : {}) };
    }

    let parts = splitHtmlMessage(m.html, TELEGRAM_LIMITS.messageTextMax);
    if (parts.length === 0) {
      // Текст без видимих символів Telegram не прийме (400) — не надсилаємо, решта дій доставляється.
      logger.warn("telegram.empty_text_skipped", { kind: "message" });
      return null;
    }
    if (markup.first && parts.length === 1) {
      const two = splitAtLastLineBreak(parts[0]!);
      if (two) parts = two;
      else {
        logger.warn("telegram.reply_keyboard_dropped", { reason: "single_line" });
        delete markup.first;
      }
    }
    return this.sendParts(chatId, parts, markup);
  }

  private async sendParts(chatId: number, parts: readonly string[], markup: PartsMarkup): Promise<number | null> {
    let lastId: number | null = null;
    for (let i = 0; i < parts.length; i++) {
      const isLast = i === parts.length - 1;
      const replyMarkup = isLast ? markup.last : i === 0 ? markup.first : undefined;
      const sent = await this.retry(() =>
        this.client.sendMessage({
          chat_id: chatId,
          text: parts[i]!,
          parse_mode: "HTML",
          link_preview_options: NO_PREVIEW,
          ...(markup.protect ? { protect_content: true } : {}),
          ...(markup.silent ? { disable_notification: true } : {}),
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        }),
      );
      lastId = usableId(sent);
    }
    return lastId;
  }

  private async edit(chatId: number, e: OutEdit): Promise<number | null> {
    const inline = inlineKeyboard(e.buttons);
    const markup: InlineKeyboardMarkup | undefined = inline ? { inline_keyboard: inline } : undefined;
    const parts = splitHtmlMessage(e.html, TELEGRAM_LIMITS.messageTextMax);
    if (parts.length === 0) {
      logger.warn("telegram.empty_text_skipped", { kind: "edit" });
      return null;
    }
    try {
      await this.retry(() =>
        this.client.editMessageText({
          chat_id: chatId,
          message_id: e.messageId,
          text: parts[0]!,
          parse_mode: "HTML",
          link_preview_options: NO_PREVIEW,
          // Без reply_markup Telegram прибирає inline-кнопки (результат дії замість кнопок підтвердження).
          ...(parts.length === 1 && markup ? { reply_markup: markup } : {}),
        }),
      );
    } catch (err) {
      if (!isNotModifiedError(err)) {
        if (!isBadRequest(err)) throw err;
        logger.warn("telegram.edit_fallback", { code: err.code });
        return this.sendParts(chatId, parts, { last: markup, protect: true });
      }
    }
    if (parts.length === 1) return null;
    // Текст понад 4096: перша частина — у відредагованому повідомленні, решта — новими (кнопки — під останнім).
    return this.sendParts(chatId, parts.slice(1), { last: markup, protect: true });
  }

  private async sendPhoto(chatId: number, p: OutPhoto): Promise<number | null> {
    const caption = p.caption ? truncateCaption(p.caption, TELEGRAM_LIMITS.captionMax) : "";
    const inline = inlineKeyboard(p.buttons);
    const common = {
      chat_id: chatId,
      ...(caption ? { caption, parse_mode: "HTML" as const } : {}),
      ...(p.protect ? { protect_content: true } : {}),
      ...(p.silent ? { disable_notification: true } : {}),
      ...(inline ? { reply_markup: { inline_keyboard: inline } satisfies InlineKeyboardMarkup } : {}),
    };
    try {
      const sent = await this.retry(() => this.client.sendPhoto({ ...common, photo: p.url }));
      return usableId(sent);
    } catch (e) {
      // Фото, яке Telegram не зміг завантажити, не зупиняє решту дій (картку з кнопками під фото) — див. опис модуля.
      if (isTimeout(e)) {
        logger.warn("telegram.photo_skipped", { code: e.code });
        return null;
      }
      if (!isBadRequest(e)) throw e;
      logger.warn("telegram.photo_skipped", { code: e.code });
    }
    // Запасний шлях: фото з CDN Shopify сервер завантажує сам і надсилає файлом (інші адреси — не завантажуються).
    if (!allowedPhotoSource(p.url)) return null;
    const downloaded = await downloadShopifyPhoto(p.url, { fetch: this.opts.photoFetch, timeoutMs: this.opts.photoDownloadTimeoutMs });
    if (!downloaded.ok) {
      logger.warn("telegram.photo_download_failed", { code: downloaded.code });
      return null;
    }
    try {
      const sent = await this.retry(() =>
        this.client.sendPhoto({ ...common, photo: { name: downloaded.photo.name, contentType: downloaded.photo.contentType, bytes: downloaded.photo.bytes } }),
      );
      return usableId(sent);
    } catch (e) {
      if (!isBadRequest(e) && !isTimeout(e)) throw e;
      logger.warn("telegram.photo_upload_skipped", { code: e.code });
      return null;
    }
  }

  /** Альбом (див. опис модуля): 2–10 фото — sendMediaGroup; одне — sendPhoto; відмова 400 → окремі фото (fallback). */
  private async sendAlbum(chatId: number, a: OutAlbum): Promise<number | null> {
    const photos = a.photos.filter((p) => TELEGRAM_PHOTO_URL_RE.test(p.url)).slice(0, TELEGRAM_LIMITS.mediaGroupMax);
    const single = (p: OutAlbum["photos"][number]): OutPhoto => ({
      kind: "photo",
      url: p.url,
      ...(p.caption ? { caption: p.caption } : {}),
      ...(a.protect ? { protect: true } : {}),
      ...(a.silent ? { silent: true } : {}),
    });
    if (photos.length === 0) return null;
    if (photos.length < TELEGRAM_LIMITS.mediaGroupMin) return this.sendPhoto(chatId, single(photos[0]!));
    try {
      const sent = await this.retry(() =>
        this.client.sendMediaGroup({
          chat_id: chatId,
          media: photos.map((p) => {
            const caption = p.caption ? truncateCaption(p.caption, TELEGRAM_LIMITS.captionMax) : "";
            return { type: "photo" as const, media: p.url, ...(caption ? { caption, parse_mode: "HTML" as const } : {}) };
          }),
          ...(a.silent ? { disable_notification: true } : {}),
          ...(a.protect ? { protect_content: true } : {}),
        }),
      );
      return sent[0] ? usableId(sent[0]) : null;
    } catch (e) {
      if (isTimeout(e)) {
        // Telegram міг уже надіслати альбом — не повторюємо (дубль гірший за відсутні фото).
        logger.warn("telegram.album_skipped", { code: e.code });
        return null;
      }
      if (!isBadRequest(e) || a.fallback === "none") throw e;
      logger.warn("telegram.album_fallback", { code: e.code, photos: photos.length });
    }
    let first: number | null = null;
    for (let i = 0; i < photos.length; i++) {
      if (i > 0) await this.pause();
      const id = await this.sendPhoto(chatId, single(photos[i]!));
      first ??= id;
    }
    return first;
  }

  private async sendDocument(chatId: number, d: OutDocument): Promise<number | null> {
    if (d.file.bytes.byteLength > TELEGRAM_LIMITS.documentMaxBytes) throw new Error("TelegramTransport: document exceeds the 50 MB limit");
    const caption = d.caption ? truncateCaption(d.caption, TELEGRAM_LIMITS.captionMax) : "";
    // T61: sendDocument приймає reply_markup — кнопка «🙈 Приховати» під документом з персональними даними (§5.6).
    const inline = inlineKeyboard(d.buttons);
    const sent = await this.retry(() =>
      this.client.sendDocument({
        chat_id: chatId,
        document: { name: d.file.name, contentType: d.file.contentType, bytes: d.file.bytes },
        ...(caption ? { caption, parse_mode: "HTML" as const } : {}),
        ...(d.protect ? { protect_content: true } : {}),
        ...(inline ? { reply_markup: { inline_keyboard: inline } satisfies InlineKeyboardMarkup } : {}),
      }),
    );
    return usableId(sent);
  }
}
