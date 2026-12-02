/**
 * Етап 8 (S8-1B): секрет вебхука Telegram (docs/stage8-design.md §5.1).
 *
 * T24 / T25: setWebhook(secret_token) — 1–256 символів [A-Za-z0-9_-]; Telegram надсилає його в заголовку
 * X-Telegram-Bot-Api-Secret-Token кожного запиту вебхука. Секрет виводиться з токена бота:
 * base64url(HMAC-SHA256(ключ = токен, дані = "onetunne-telegram-webhook-v1")) — 43 символи без «=». Окремого секрету
 * зберігати не треба; новий токен (@BotFather /token, T119) дає новий секрет — після зміни токена бота треба
 * підключити ЗНОВУ (setWebhook із новим секретом), інакше вебхук відповідатиме 401.
 * Порівняння — за сталий час (timingSafeEqual), без винятків для рядків іншої довжини.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

/** T25: назва заголовка (Fetch API нечутливий до регістру). */
export const TELEGRAM_SECRET_HEADER = "X-Telegram-Bot-Api-Secret-Token";

/** Мітка версії виведення (зміна → новий секрет → повторне підключення бота). */
const SECRET_LABEL = "onetunne-telegram-webhook-v1";

/**
 * secret_token для setWebhook: 43 символи [A-Za-z0-9_-] (T24). Токен — без пробілів на краях (як у createTelegramClient),
 * тож однаковий секрет за будь-якого викликача. Порожній токен — помилка (без значення токена).
 */
export function webhookSecretFor(token: string): string {
  const key = token.trim();
  if (!key) throw new Error("Telegram bot token is not configured");
  return createHmac("sha256", key).update(SECRET_LABEL).digest("base64url");
}

/**
 * Чи збігається заголовок вебхука з секретом цього токена. Відсутній заголовок / порожній токен / інша довжина →
 * false (порівняння однаково виконується за сталий час на буфері очікуваної довжини).
 */
export function verifyWebhookSecret(headerValue: string | null | undefined, token: string): boolean {
  if (!token.trim()) return false;
  const expected = Buffer.from(webhookSecretFor(token), "utf8");
  const actual = Buffer.from(typeof headerValue === "string" ? headerValue : "", "utf8");
  if (actual.length !== expected.length) {
    timingSafeEqual(expected, expected);
    return false;
  }
  return timingSafeEqual(actual, expected);
}
