/**
 * Етап 8 (S8-1B): межі Telegram Bot API 10.5 і можливості каналу для рендерера ядра (docs/stage8-design.md §2, §6).
 *
 * Кожне число — з офіційної документації; у коментарі — номер факту з
 * docs/stage8-handoffs/research/telegram-render-facts.md (T…). Числа «наші» (не з документації) позначені «ВЛАСНА межа».
 * Чистий модуль: без мережі, бази й React.
 */
import type { ChannelCapabilities } from "~/modules/messenger/types";

export const TELEGRAM_LIMITS = {
  /** T49: InlineKeyboardButton.callback_data — 1–64 БАЙТИ (UTF-8). */
  callbackDataMinBytes: 1,
  callbackDataMaxBytes: 64,
  /** T67 / T73: текст sendMessage / editMessageText — 1–4096 символів ПІСЛЯ розбору сутностей. */
  messageTextMax: 4096,
  /** T82: підпис sendDocument — 0–1024 символи після розбору сутностей. */
  captionMax: 1024,
  /** T78: текст answerCallbackQuery — 0–200 символів. */
  callbackAnswerMax: 200,
  /**
   * T80 / T62: файл, завантажений multipart/form-data, — до 50 МБ. Одиниця «MB» у документації не уточнена, тому беремо
   * меншу (10^6 байтів): 50 000 000 байтів ніколи не перевищить межу Telegram.
   */
  documentMaxBytes: 50_000_000,
  /** T84: sendMediaGroup — 2–10 елементів (документи — лише з документами). */
  mediaGroupMin: 2,
  mediaGroupMax: 10,
  /**
   * T62: фото за адресою (Telegram завантажує сам) — до 5 МБ; фото файлом (multipart/form-data) — до 10 МБ. Одиниця
   * «MB» не уточнена — беремо 10^6 байтів (менша межа).
   */
  photoUrlMaxBytes: 5_000_000,
  photoUploadMaxBytes: 10_000_000,
  /** T56 / T104: команда — 1–32 символи, лише малі латинські літери, цифри й «_». */
  commandMaxLength: 32,
  commandRe: /^[a-z0-9_]{1,32}$/,
  /** T56: опис команди — 1–256 символів. */
  commandDescriptionMax: 256,
  /** T87: setMyCommands — щонайбільше 100 команд. */
  commandsMax: 100,
  /** T89: setMyDescription — 0–512 символів; setMyShortDescription — 0–120. */
  descriptionMax: 512,
  shortDescriptionMax: 120,
  /** T20: setWebhook max_connections — 1–100 (типово 40). */
  maxConnectionsMin: 1,
  maxConnectionsMax: 100,
  /** T24: secret_token — 1–256 символів, лише A-Z, a-z, 0-9, «_» і «-». */
  secretTokenMaxLength: 256,
  secretTokenRe: /^[A-Za-z0-9_-]{1,256}$/,
  /** T111: параметр start глибокого посилання — до 64 символів A-Z, a-z, 0-9, «_», «-». */
  startParameterMax: 64,
  startParameterRe: /^[A-Za-z0-9_-]{1,64}$/,
  /** T52 / T55: input_field_placeholder — 1–64 символи. */
  placeholderMax: 64,
  /** T128: в один чат — не частіше ~1 повідомлення / с (далі — 429). */
  perChatMessagesPerSecond: 1,
  /** T129: у групі — до 20 повідомлень / хв; масові розсилки — ≈ 30 / с. */
  groupMessagesPerMinute: 20,
  broadcastMessagesPerSecond: 30,
  /** T76: deleteMessage — лише повідомлення, надіслані менше ніж 48 год тому. */
  deleteMaxAgeMs: 48 * 60 * 60 * 1000,
  /** T26 / T148: порти вебхука — 443, 80, 88, 8443. */
  webhookPorts: [443, 80, 88, 8443] as readonly number[],
} as const;

/** ВЛАСНІ межі транспорту й вебхука (не з документації Telegram; обґрунтування — docs/stage8-design.md §5.1, §6). */
export const TELEGRAM_TRANSPORT_LIMITS = {
  /** Тайм-аут одного JSON-запиту до Bot API. */
  requestTimeoutMs: 10_000,
  /** Тайм-аут завантаження файлу (sendDocument, multipart). */
  uploadTimeoutMs: 30_000,
  /** 429: одна повторна спроба, лише якщо retry_after (T6) ≤ 5 с; інакше помилка (черга вирішує, коли повторити). */
  retryAfterMaxWaitMs: 5_000,
  /** Тіло вебхука: більше → 413. Оновлення Telegram (T16) — короткий JSON; 64 КБ із запасом. */
  webhookMaxBodyBytes: 64 * 1024,
  /** Наш max_connections для setWebhook (T20: 1–100): кілька одночасних запитів вистачає одному магазину. */
  webhookMaxConnections: 4,
  /** Довжина тексту помилки Telegram (description), яку зберігаємо в TelegramApiError (без токена). */
  errorDescriptionMax: 200,
  /**
   * Запасний шлях фото (photo-download.server.ts): сервер сам завантажує фото ЛИШЕ з https://cdn.shopify.com, коли
   * Telegram не прийняв адресу, — не більше 5 МБ (та сама межа, що в Telegram для фото за адресою), не довше 10 с на все
   * завантаження, щонайбільше 2 переадресації в межах того самого хоста.
   */
  photoDownloadMaxBytes: 5_000_000,
  photoDownloadTimeoutMs: 10_000,
  photoDownloadMaxRedirects: 2,
} as const;

/**
 * Можливості каналу Telegram для рендерера ядра (app/modules/messenger/types.ts ChannelCapabilities). Межі тексту,
 * підпису, кнопок і файлів — з документації (вище); кнопок у рядку / рядків — ВЛАСНА межа зручності на телефоні
 * (docs/stage8-design.md §6: «кнопки ≤ 8 рядків × 3»).
 */
export const TELEGRAM_CAPABILITIES: ChannelCapabilities = {
  channel: "telegram",
  maxTextLength: TELEGRAM_LIMITS.messageTextMax,
  maxCaptionLength: TELEGRAM_LIMITS.captionMax,
  maxCallbackBytes: TELEGRAM_LIMITS.callbackDataMaxBytes,
  maxButtonsPerRow: 3,
  maxButtonRows: 8,
  maxAnswerLength: TELEGRAM_LIMITS.callbackAnswerMax,
  maxDocumentBytes: TELEGRAM_LIMITS.documentMaxBytes,
  supportsEdit: true,
  supportsDelete: true,
};
