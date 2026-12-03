/**
 * Етап 8 (S8-1B): типи Telegram Bot API 10.5, які використовує застосунок (docs/stage8-design.md §3, §6).
 *
 * Лише потрібні поля й лише ті, що є в офіційній документації (core.telegram.org/bots/api, прочитано 2026-12-02;
 * факти з цитатами — docs/stage8-handoffs/research/telegram-render-facts.md, позначки T…). Невикористані поля
 * документованих об'єктів тут не описані; поля, яких немає в документації, — не вигадуються.
 *
 * Вхідне оновлення перевіряється zod-схемою telegramUpdateSchema: вона бере лише потрібні поля й ігнорує (відкидає)
 * будь-які інші — нові поля Telegram не ламають розбір. Чистий модуль: без мережі, бази й React.
 */
import { z } from "zod";

// ---------------------------------------------------------------------------------------------------------------
// Відповідь API (T4–T6)
// ---------------------------------------------------------------------------------------------------------------

/** T6: ResponseParameters — retry_after (секунди очікування після flood control), migrate_to_chat_id. */
export interface ResponseParameters {
  migrate_to_chat_id?: number;
  retry_after?: number;
}

/** T4 / T5: `{ ok, result | description, error_code, parameters }`. error_code «subject to change» (T5). */
export interface ApiResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: ResponseParameters;
}

// ---------------------------------------------------------------------------------------------------------------
// Об'єкти, що приходять від Telegram
// ---------------------------------------------------------------------------------------------------------------

/** T35 / T36: User. id — до 52 значущих бітів (безпечно для number). */
export interface User {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
  /** IETF-тег мови клієнта. */
  language_code?: string;
}

/** T37: тип чату — private, group, supergroup або channel. */
export type ChatType = "private" | "group" | "supergroup" | "channel";

/** T37: Chat (id — signed 64-bit, до 52 значущих бітів). */
export interface Chat {
  id: number;
  type: ChatType;
}

/** T41 / T42: Voice. */
export interface Voice {
  file_id: string;
  file_unique_id: string;
  /** Тривалість у секундах (як визначив відправник). */
  duration: number;
  mime_type?: string;
  file_size?: number;
}

/** T38–T40: Message (лише потрібні поля). message_id 0 — ефемерне / ще не надіслане повідомлення (непридатне). */
export interface Message {
  message_id: number;
  /** Може бути відсутнім для повідомлень у каналах (T38). */
  from?: User;
  chat: Chat;
  /** Unix-час; для звичайних повідомлень — завжди додатний. */
  date: number;
  text?: string;
  voice?: Voice;
  reply_markup?: InlineKeyboardMarkup;
}

/** T46: InaccessibleMessage — видалене чи недоступне повідомлення; date завжди 0. */
export interface InaccessibleMessage {
  chat: Chat;
  message_id: number;
  date: 0;
}

/** T43 / T46: MaybeInaccessibleMessage — Message або InaccessibleMessage (ознака — date = 0). */
export type MaybeInaccessibleMessage = Message | InaccessibleMessage;

/**
 * T43–T47: CallbackQuery. message — відсутнє, якщо використано inline_message_id (T45; ми inline-режиму й
 * callback_query_mode не вмикаємо). Рівно одне з data / game_short_name (T44). Відповідати треба на КОЖЕН (T47).
 */
export interface CallbackQuery {
  id: string;
  from: User;
  message?: MaybeInaccessibleMessage;
  inline_message_id?: string;
  chat_instance: string;
  /** Дані кнопки: 1–64 байти (T49); НЕ гарантує, що така кнопка існує (T44). */
  data?: string;
  game_short_name?: string;
}

/** T9–T12: Update — щонайбільше одне поле-подія (T11); тут лише ті, що ми обробляємо або явно ігноруємо. */
export interface Update {
  update_id: number;
  message?: Message;
  /** T13: ігнорується (застосунок не реагує на редагування). */
  edited_message?: Message;
  callback_query?: CallbackQuery;
}

/** T65 / T66: getMe повертає BotFullInfo (Bot API 10.5). Лише поля, які показуємо власнику. */
export interface BotFullInfo {
  id: number;
  is_bot: true;
  first_name: string;
  /** Optional у документації; без нього посилання t.me/<бот> (T110) не побудувати. */
  username?: string;
  /** True — бота можна додавати в групи (T122: рекомендовано вимкнути /setjoingroups). */
  can_join_groups?: boolean;
}

/** T30–T32: WebhookInfo (getWebhookInfo). */
export interface WebhookInfo {
  /** Може бути порожнім, якщо вебхук не встановлено. */
  url: string;
  has_custom_certificate: boolean;
  pending_update_count: number;
  ip_address?: string;
  /** Unix-час останньої помилки доставки оновлення. */
  last_error_date?: number;
  /** Людський текст останньої помилки — у застосунку НЕ показується й не зберігається (лише факт і час). */
  last_error_message?: string;
  last_synchronization_error_date?: number;
  max_connections?: number;
  allowed_updates?: string[];
}

// ---------------------------------------------------------------------------------------------------------------
// Об'єкти, що надсилає застосунок
// ---------------------------------------------------------------------------------------------------------------

/** T49 / T50: кнопка inline-клавіатури — рівно одне з url / callback_data. */
export type InlineKeyboardButton = { text: string; callback_data: string; url?: never } | { text: string; url: string; callback_data?: never };

/**
 * T48: InlineKeyboardMarkup. force_reply — поле Bot API 10.3 (api.txt, розділ «Reply markup»: «Added the field
 * force_reply to the classes InlineKeyboardMarkup and ReplyKeyboardMarkup»; опис поля в InlineKeyboardMarkup:
 * «Pass True if the reply interface must be shown to the user…»).
 */
export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][];
  force_reply?: boolean;
}

/** T53: KeyboardButton — проста кнопка надсилає свій текст повідомленням. */
export interface KeyboardButton {
  text: string;
}

/** T51 / T52: ReplyKeyboardMarkup (постійна клавіатура головного меню). */
export interface ReplyKeyboardMarkup {
  keyboard: KeyboardButton[][];
  is_persistent?: boolean;
  resize_keyboard?: boolean;
  one_time_keyboard?: boolean;
  /** 1–64 символи. */
  input_field_placeholder?: string;
  selective?: boolean;
}

/** T54: ReplyKeyboardRemove. */
export interface ReplyKeyboardRemove {
  remove_keyboard: true;
  selective?: boolean;
}

/** T55: ForceReply (покрокове введення). */
export interface ForceReply {
  force_reply: true;
  /** 1–64 символи. */
  input_field_placeholder?: string;
  selective?: boolean;
}

/** T71: reply_markup sendMessage / sendDocument. */
export type ReplyMarkup = InlineKeyboardMarkup | ReplyKeyboardMarkup | ReplyKeyboardRemove | ForceReply;

/** T56: BotCommand — command 1–32 [a-z0-9_], description 1–256. */
export interface BotCommand {
  command: string;
  description: string;
}

/** T57: BotCommandScope — 7 областей. */
export type BotCommandScope =
  | { type: "default" }
  | { type: "all_private_chats" }
  | { type: "all_group_chats" }
  | { type: "all_chat_administrators" }
  | { type: "chat"; chat_id: number | string }
  | { type: "chat_administrators"; chat_id: number | string }
  | { type: "chat_member"; chat_id: number | string; user_id: number };

/** T60: LinkPreviewOptions (використовуємо лише is_disabled). */
export interface LinkPreviewOptions {
  is_disabled?: boolean;
}

/** T86: значення sendChatAction, які використовує застосунок. */
export type ChatAction = "typing" | "upload_document";

/** T96: єдиний режим форматування застосунку. */
export type ParseMode = "HTML";

// ---------------------------------------------------------------------------------------------------------------
// zod: вхідне оновлення (лише потрібні поля; невідомі поля відкидаються — z.object за замовчуванням їх прибирає)
// ---------------------------------------------------------------------------------------------------------------

/** T34 / T35 / T37: ідентифікатори — цілі до 52 значущих бітів (безпечні для number). */
const safeId = z.number().int().refine((n) => Number.isSafeInteger(n));

/** Відправник: потрібні лише id і підпис / мова; is_bot — щоб не обробляти ботів (T137). */
export const telegramUserSchema = z.object({
  id: safeId,
  is_bot: z.boolean().optional(),
  first_name: z.string().optional(),
  username: z.string().optional(),
  language_code: z.string().optional(),
});

export const telegramChatSchema = z.object({
  id: safeId,
  /** Рядок, а не перелік: новий тип чату не ламає розбір (→ chatType "other"). */
  type: z.string(),
});

export const telegramVoiceSchema = z.object({
  duration: z.number().int().nonnegative(),
});

export const telegramMessageSchema = z.object({
  message_id: z.number().int().nonnegative(),
  from: telegramUserSchema.optional(),
  chat: telegramChatSchema,
  /** 0 — InaccessibleMessage (T46). */
  date: z.number().int().optional(),
  text: z.string().optional(),
  voice: telegramVoiceSchema.optional(),
});

export const telegramCallbackQuerySchema = z.object({
  id: z.string().min(1),
  from: telegramUserSchema,
  /** MaybeInaccessibleMessage: обидва варіанти мають chat і message_id (T46). */
  message: telegramMessageSchema.optional(),
  data: z.string().optional(),
});

/**
 * Оновлення: update_id і події, які ми розрізняємо. Інші типи оновлень (my_chat_member тощо) і невідомі поля
 * відкидаються; edited_message лише позначається (ігнорується — T13).
 */
export const telegramUpdateSchema = z.object({
  update_id: z.number().int().nonnegative().refine((n) => Number.isSafeInteger(n)),
  message: telegramMessageSchema.optional(),
  edited_message: z.unknown().optional(),
  callback_query: telegramCallbackQuerySchema.optional(),
});

export type ParsedTelegramUpdate = z.infer<typeof telegramUpdateSchema>;
export type ParsedTelegramMessage = z.infer<typeof telegramMessageSchema>;
export type ParsedTelegramUser = z.infer<typeof telegramUserSchema>;
