/**
 * Суворі правила Telegram Bot API 10.5 для тестових підробок Telegram (core.telegram.org/bots/api, перечитано
 * 2026-12-14). Справжній api.telegram.org у тестах не викликається, тож підробка має відхиляти все, що відхилив би
 * Telegram (400), і все, що Telegram мовчки відкинув би (параметр, якого метод не має), — інакше тест показує «успіх»
 * там, де в справжньому чаті була б помилка.
 *
 * Правила (цитати з документації):
 * - «Formatting options → HTML style»: лише перелічені теги; «All <, > and & symbols that are not a part of a tag or an
 *   HTML entity must be replaced with the corresponding HTML entities»; «The API currently supports only the following
 *   named HTML entities: &lt;, &gt;, &amp; and &quot;»; «All numerical HTML entities are supported»; вкладення: «bold,
 *   italic, underline, strikethrough, and spoiler entities can contain and can be part of any other entities, except pre
 *   and code», «blockquote and expandable_blockquote entities can't be nested», «All other entities can't contain each
 *   other». (Справжній Telegram на практиці терпить окремі «&» і «>», але документація їх забороняє — підробка суворіша.)
 * - sendMessage / editMessageText: text «1-4096 characters after entities parsing»; sendPhoto / sendDocument /
 *   editMessageCaption: caption «0-1024 characters after entities parsing» («символ» — кодова одиниця UTF-16, як у
 *   html.ts: не менше за кодові точки).
 * - InlineKeyboardButton: «Exactly one of the fields other than text, icon_custom_emoji_id, and style must be used»;
 *   callback_data «1-64 bytes»; url «HTTP or tg:// URL».
 * - «Updating messages»: «it is currently only possible to edit messages without reply_markup or with inline keyboards»;
 *   editMessageText — «edit text, rich and game messages» (фото / документ — лише editMessageCaption / editMessageMedia /
 *   editMessageReplyMarkup).
 * - sendMediaGroup: media «must include 2-10 items»; параметра reply_markup у методі НЕМАЄ (альбом без кнопок).
 * - answerCallbackQuery: text «0-200 characters».
 * Тексти помилок — як у справжнього Telegram там, де вони відомі; інші позначено «fake:».
 */

/** Відмова, яку повернув би Telegram ({ ok: false, error_code, description }). */
export class BotApiRuleError extends Error {
  constructor(
    readonly errorCode: number,
    readonly description: string,
    readonly parameters?: Record<string, unknown>,
  ) {
    super(description);
    this.name = "BotApiRuleError";
  }
}

const bad = (description: string) => new BotApiRuleError(400, `Bad Request: ${description}`);

export const LIMITS = {
  messageText: 4096,
  caption: 1024,
  callbackData: 64,
  callbackAnswer: 200,
  placeholder: 64,
  mediaGroupMin: 2,
  mediaGroupMax: 10,
  /** fake: розумна межа кількості кнопок (у документації числа немає). */
  inlineButtonsMax: 100,
} as const;

export interface Entity {
  type: string;
  /** Зсув і довжина — у кодових одиницях UTF-16 (так рахує Telegram). */
  offset: number;
  length: number;
  url?: string;
}

export interface ParsedText {
  text: string;
  entities: Entity[];
}

/** «HTML style»: підтримувані теги → тип сутності. */
const TAGS: Readonly<Record<string, string>> = {
  b: "bold",
  strong: "bold",
  i: "italic",
  em: "italic",
  u: "underline",
  ins: "underline",
  s: "strikethrough",
  strike: "strikethrough",
  del: "strikethrough",
  span: "spoiler",
  "tg-spoiler": "spoiler",
  a: "text_link",
  code: "code",
  pre: "pre",
  blockquote: "blockquote",
  "tg-emoji": "custom_emoji",
  "tg-time": "date_time",
};
/** Сутності, які можуть містити інші / бути в інших (крім pre і code). */
const FORMATTING = new Set(["bold", "italic", "underline", "strikethrough", "spoiler"]);

const NAMED: Readonly<Record<string, string>> = { lt: "<", gt: ">", amp: "&", quot: '"' };

function byteOffset(s: string, index: number): number {
  return Buffer.byteLength(s.slice(0, index), "utf8");
}

interface Open {
  tag: string;
  type: string;
  start: number;
  url?: string;
}

function parseAttributes(raw: string, tag: string, at: number, source: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /\s+([a-zA-Z_-]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s"'=<>`]+))?/y;
  let i = 0;
  while (i < raw.length) {
    re.lastIndex = i;
    const m = re.exec(raw);
    if (!m) {
      if (/^\s*$/.test(raw.slice(i))) break;
      throw bad(`can't parse entities: Can't parse attributes of tag "${tag}" at byte offset ${byteOffset(source, at)}`);
    }
    const value = m[2] ?? "";
    attrs[m[1]!.toLowerCase()] = value.startsWith('"') || value.startsWith("'") ? value.slice(1, -1) : value;
    i = re.lastIndex;
  }
  return attrs;
}

/** Декодує сутності значення атрибута (href="…&amp;…"). */
function decodeAttribute(value: string): string {
  return value.replace(/&(lt|gt|amp|quot|#\d{1,7}|#[xX][0-9a-fA-F]{1,6});/g, (_, e: string) => {
    if (e.startsWith("#x") || e.startsWith("#X")) return String.fromCodePoint(Number.parseInt(e.slice(2), 16));
    if (e.startsWith("#")) return String.fromCodePoint(Number(e.slice(1)));
    return NAMED[e]!;
  });
}

/** Розбір parse_mode HTML так, як його описує документація (суворо); помилка — BotApiRuleError 400. */
export function parseTelegramHtml(html: string): ParsedText {
  let text = "";
  const entities: Entity[] = [];
  const stack: Open[] = [];
  let i = 0;
  while (i < html.length) {
    const ch = html[i]!;
    if (ch === "<") {
      const end = html.indexOf(">", i + 1);
      const at = byteOffset(html, i);
      if (end === -1) throw bad(`can't parse entities: Unclosed start tag at byte offset ${at}`);
      const raw = html.slice(i + 1, end);
      if (raw.startsWith("/")) {
        const name = raw.slice(1).trim().toLowerCase();
        const open = stack.pop();
        if (!open) throw bad(`can't parse entities: Unexpected end tag at byte offset ${at}`);
        if (open.tag !== name) throw bad(`can't parse entities: Unmatched end tag at byte offset ${at}, expected "</${open.tag}>", found "</${name}>"`);
        const length = text.length - open.start;
        if (length > 0) entities.push({ type: open.type, offset: open.start, length, ...(open.url !== undefined ? { url: open.url } : {}) });
        i = end + 1;
        continue;
      }
      const m = /^([a-zA-Z][a-zA-Z0-9-]*)([\s\S]*)$/.exec(raw);
      const tag = m?.[1]?.toLowerCase() ?? "";
      const type = TAGS[tag];
      if (!m || !type) throw bad(`can't parse entities: Unsupported start tag "${tag}" at byte offset ${at}`);
      const attrs = parseAttributes(m[2]!, tag, i, html);
      if (tag === "span" && attrs.class !== "tg-spoiler") throw bad(`can't parse entities: Tag "span" must have class "tg-spoiler" at byte offset ${at}`);
      if (tag === "a" && !attrs.href) throw bad(`can't parse entities: fake: tag "a" without href at byte offset ${at}`);
      const parent = stack[stack.length - 1];
      if (parent) {
        const nestedOk =
          (FORMATTING.has(type) && parent.type !== "pre" && parent.type !== "code") ||
          (FORMATTING.has(parent.type) && type !== "blockquote") ||
          (parent.type === "pre" && type === "code") ||
          (parent.type === "blockquote" && type !== "blockquote");
        if (!nestedOk) throw bad(`can't parse entities: fake: entity "${type}" can't be nested in "${parent.type}" at byte offset ${at}`);
      }
      stack.push({ tag, type, start: text.length, ...(tag === "a" ? { url: decodeAttribute(attrs.href!) } : {}) });
      i = end + 1;
      continue;
    }
    if (ch === ">") throw bad(`can't parse entities: fake: unescaped ">" at byte offset ${byteOffset(html, i)} (the docs require &gt;)`);
    if (ch === "&") {
      const m = /^&(lt|gt|amp|quot|#\d{1,7}|#[xX][0-9a-fA-F]{1,6});/.exec(html.slice(i, i + 12));
      if (!m) throw bad(`can't parse entities: fake: unescaped "&" or unsupported entity at byte offset ${byteOffset(html, i)}`);
      const e = m[1]!;
      const cp = e.startsWith("#x") || e.startsWith("#X") ? Number.parseInt(e.slice(2), 16) : e.startsWith("#") ? Number(e.slice(1)) : -1;
      if (cp > 0x10ffff) throw bad(`can't parse entities: fake: invalid numeric entity at byte offset ${byteOffset(html, i)}`);
      text += cp >= 0 ? String.fromCodePoint(cp) : NAMED[e]!;
      i += m[0].length;
      continue;
    }
    text += ch;
    i += 1;
  }
  const open = stack[stack.length - 1];
  if (open) throw bad(`can't parse entities: Can't find end tag corresponding to start tag "${open.tag}"`);
  return { text, entities: entities.sort((a, b) => a.offset - b.offset || b.length - a.length) };
}

function parsed(value: string, parseMode: unknown): ParsedText {
  if (parseMode === undefined || parseMode === null) return { text: value, entities: [] };
  if (parseMode !== "HTML") throw bad(`fake: unsupported parse_mode ${String(parseMode)} in tests (the app uses HTML only)`);
  return parseTelegramHtml(value);
}

/** sendMessage / editMessageText: «1-4096 characters after entities parsing». */
export function checkMessageText(text: unknown, parseMode: unknown): ParsedText {
  if (typeof text !== "string") throw bad("message text is empty");
  const p = parsed(text, parseMode);
  if (p.text.trim().length === 0) throw bad("message text is empty");
  if (p.text.length > LIMITS.messageText) throw bad("message is too long");
  return p;
}

/** sendPhoto / sendDocument / editMessageCaption: «0-1024 characters after entities parsing». */
export function checkCaption(caption: unknown, parseMode: unknown): ParsedText | null {
  if (caption === undefined || caption === null) return null;
  if (typeof caption !== "string") throw bad("fake: caption must be a string");
  const p = parsed(caption, parseMode);
  if (p.text.length > LIMITS.caption) throw bad("message caption is too long");
  return p;
}

const INLINE_BUTTON_KINDS = [
  "url",
  "callback_data",
  "web_app",
  "login_url",
  "switch_inline_query",
  "switch_inline_query_current_chat",
  "switch_inline_query_chosen_chat",
  "copy_text",
  "callback_game",
  "pay",
] as const;

function checkInlineKeyboard(markup: Record<string, unknown>): void {
  const rows = markup.inline_keyboard;
  if (!Array.isArray(rows)) throw bad("fake: inline_keyboard must be an array of button rows");
  let total = 0;
  for (const row of rows) {
    if (!Array.isArray(row)) throw bad("fake: an inline keyboard row must be an array");
    if (row.length === 0) throw bad("fake: an inline keyboard row must not be empty");
    for (const b of row as Array<Record<string, unknown>>) {
      total += 1;
      if (!b || typeof b !== "object" || typeof b.text !== "string" || b.text.trim() === "") throw bad("fake: inline keyboard button text must be non-empty");
      const kinds = INLINE_BUTTON_KINDS.filter((k) => b[k] !== undefined);
      if (kinds.length !== 1) throw bad(`can't parse inline keyboard button: exactly one of ${INLINE_BUTTON_KINDS.join(", ")} must be used`);
      if (kinds[0] === "callback_data") {
        const bytes = typeof b.callback_data === "string" ? Buffer.byteLength(b.callback_data, "utf8") : 0;
        if (bytes < 1 || bytes > LIMITS.callbackData) throw bad("BUTTON_DATA_INVALID");
      }
      if (kinds[0] === "url" && !(typeof b.url === "string" && /^(https?:\/\/|tg:\/\/)\S+$/i.test(b.url))) throw bad("inline keyboard button URL is invalid: Unsupported URL protocol");
    }
  }
  if (total > LIMITS.inlineButtonsMax) throw bad("reply markup is too long");
  if (markup.force_reply !== undefined && typeof markup.force_reply !== "boolean") throw bad("fake: force_reply must be a boolean");
}

function checkPlaceholder(p: unknown): void {
  if (p === undefined) return;
  if (typeof p !== "string" || p.length < 1 || p.length > LIMITS.placeholder) throw bad("fake: input_field_placeholder must be 1-64 characters");
}

/**
 * reply_markup: рівно один вид (InlineKeyboardMarkup | ReplyKeyboardMarkup | ReplyKeyboardRemove | ForceReply);
 * у методах редагування — лише InlineKeyboardMarkup.
 */
export function checkReplyMarkup(markup: unknown, where: "send" | "edit"): "inline" | "keyboard" | "remove" | "force_reply" | null {
  if (markup === undefined || markup === null) return null;
  if (typeof markup !== "object" || Array.isArray(markup)) throw bad("fake: reply_markup must be a JSON object");
  const m = markup as Record<string, unknown>;
  const kinds = (["inline_keyboard", "keyboard", "remove_keyboard"] as const).filter((k) => m[k] !== undefined);
  if (kinds.length > 1) throw bad("fake: reply_markup must be exactly one markup type");
  if (kinds[0] === "inline_keyboard") {
    checkInlineKeyboard(m);
    return "inline";
  }
  if (where === "edit") throw bad("fake: only an inline keyboard can be used when editing a message");
  if (kinds[0] === "keyboard") {
    if (!Array.isArray(m.keyboard) || m.keyboard.length === 0) throw bad("fake: keyboard must have rows");
    for (const row of m.keyboard as unknown[]) {
      if (!Array.isArray(row) || row.length === 0) throw bad("fake: a keyboard row must not be empty");
      for (const b of row as Array<Record<string, unknown> | string>) {
        const text = typeof b === "string" ? b : b?.text;
        if (typeof text !== "string" || text.trim() === "") throw bad("fake: keyboard button text must be non-empty");
      }
    }
    checkPlaceholder(m.input_field_placeholder);
    return "keyboard";
  }
  if (kinds[0] === "remove_keyboard") {
    if (m.remove_keyboard !== true) throw bad("fake: remove_keyboard must be true");
    return "remove";
  }
  if (m.force_reply === true) {
    checkPlaceholder(m.input_field_placeholder);
    return "force_reply";
  }
  throw bad("fake: unknown reply_markup");
}

/** answerCallbackQuery: text «0-200 characters». */
export function checkCallbackAnswerText(text: unknown): void {
  if (text === undefined) return;
  if (typeof text !== "string" || text.length > LIMITS.callbackAnswer) throw bad("MESSAGE_TOO_LONG");
}

/** Документовані параметри методів, які використовує застосунок (інші Telegram мовчки ігнорує — підробка відхиляє). */
export const METHOD_PARAMS: Readonly<Record<string, ReadonlySet<string>>> = {
  sendmessage: new Set([
    "business_connection_id",
    "chat_id",
    "message_thread_id",
    "direct_messages_topic_id",
    "ephemeral_message_parameters",
    "text",
    "parse_mode",
    "entities",
    "link_preview_options",
    "disable_notification",
    "protect_content",
    "allow_paid_broadcast",
    "message_effect_id",
    "suggested_post_parameters",
    "reply_parameters",
    "reply_markup",
  ]),
  sendphoto: new Set([
    "business_connection_id",
    "chat_id",
    "message_thread_id",
    "direct_messages_topic_id",
    "ephemeral_message_parameters",
    "photo",
    "caption",
    "parse_mode",
    "caption_entities",
    "show_caption_above_media",
    "has_spoiler",
    "disable_notification",
    "protect_content",
    "allow_paid_broadcast",
    "message_effect_id",
    "suggested_post_parameters",
    "reply_parameters",
    "reply_markup",
  ]),
  senddocument: new Set([
    "business_connection_id",
    "chat_id",
    "message_thread_id",
    "direct_messages_topic_id",
    "ephemeral_message_parameters",
    "document",
    "thumbnail",
    "caption",
    "parse_mode",
    "caption_entities",
    "disable_content_type_detection",
    "disable_notification",
    "protect_content",
    "allow_paid_broadcast",
    "message_effect_id",
    "suggested_post_parameters",
    "reply_parameters",
    "reply_markup",
  ]),
  sendmediagroup: new Set([
    "business_connection_id",
    "chat_id",
    "message_thread_id",
    "direct_messages_topic_id",
    "media",
    "disable_notification",
    "protect_content",
    "allow_paid_broadcast",
    "message_effect_id",
    "reply_parameters",
  ]),
  editmessagetext: new Set(["business_connection_id", "chat_id", "message_id", "inline_message_id", "text", "parse_mode", "entities", "link_preview_options", "rich_message", "reply_markup"]),
  editmessagecaption: new Set(["business_connection_id", "chat_id", "message_id", "inline_message_id", "caption", "parse_mode", "caption_entities", "show_caption_above_media", "reply_markup"]),
  editmessagereplymarkup: new Set(["business_connection_id", "chat_id", "message_id", "inline_message_id", "reply_markup"]),
  deletemessage: new Set(["chat_id", "message_id"]),
  answercallbackquery: new Set(["callback_query_id", "text", "show_alert", "url", "cache_time"]),
  sendchataction: new Set(["business_connection_id", "chat_id", "message_thread_id", "action"]),
};

/** Параметр, якого метод не має (Telegram його мовчки відкинув би — напр. reply_markup в sendMediaGroup). */
export function checkKnownParams(method: string, params: Record<string, unknown>): void {
  const allowed = METHOD_PARAMS[method.toLowerCase()];
  if (!allowed) return;
  for (const key of Object.keys(params)) {
    if (!allowed.has(key)) throw bad(`fake: ${method} has no parameter "${key}" (real Telegram silently ignores it)`);
  }
}

/** sendMediaGroup: «must include 2-10 items». */
export function checkMediaGroupSize(media: unknown): unknown[] {
  if (!Array.isArray(media)) throw bad("fake: media must be an array");
  if (media.length < LIMITS.mediaGroupMin || media.length > LIMITS.mediaGroupMax) throw bad("fake: media group must include 2-10 items");
  return media;
}

/** Порівняння reply_markup для «message is not modified» (порядок полів не важить). */
export function sameMarkup(a: unknown, b: unknown): boolean {
  const norm = (x: unknown): string => JSON.stringify(x ?? null, (_k, v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([p], [q]) => (p < q ? -1 : p > q ? 1 : 0))) : v));
  return norm(a) === norm(b);
}

export function sameText(a: ParsedText, b: ParsedText): boolean {
  return a.text === b.text && JSON.stringify(a.entities) === JSON.stringify(b.entities);
}
