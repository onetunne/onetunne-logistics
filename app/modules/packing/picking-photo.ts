/**
 * Фото товару для картки комплектації в Telegram (чиста функція, без бази й мережі).
 *
 * Telegram сам завантажує фото за адресою (sendPhoto / sendMediaGroup, T62: до 5 МБ), тож адреса має бути публічною
 * https://. Для CDN Shopify (cdn.shopify.com) просимо менше зображення — параметр width=800 (Shopify віддає зменшену
 * копію): швидше й у межах розміру. Інші адреси — як є. Не https, з обліковими даними в адресі, з пробілами чи керівними
 * символами або довші за 1000 символів (межа payload сповіщення) — null (фото немає, лише підпис). Відносні адреси
 * демо-зображень (/demo-images/…) — теж null.
 *
 * Формат (документація Shopify, фільтр image_url, параметр format — https://shopify.dev/docs/api/liquid/filters/image_url.md):
 * «The valid formats are `pjpg` and `jpg`. … Shopify can do only the following conversions: `png` to `jpg`, `png` to
 * `pjpg`, `jpg` to `pjpg`» і примітка: «Shopify automatically detects which image formats are supported by the client
 * (e.g. WebP, AVIF, etc.) … When a format is specified, Shopify takes into account the features (e.g. progressive, alpha
 * channel) of the specified file format when making the final automatic format selection». Тож для оригіналів JPEG
 * (.jpg / .jpeg) і PNG (.png) просимо документоване перетворення format=pjpg (прогресивний JPEG) разом із width. Інші
 * оригінали (WebP, GIF, AVIF, SVG, без розширення) перетворення не мають — лише width.
 *
 * Остаточний формат CDN обирає сам за заголовком Accept завантажувача (Vary: Accept), а Accept завантажувача Telegram не
 * задокументовано. Перевірка справжніми запитами (2026-12-14, модель — tests/stage8/telegram/fake-bot-api.ts
 * shopifyCdnPhoto): для JPEG-оригіналу format=pjpg дає image/jpeg за будь-якого Accept; для PNG-оригіналу клієнт, що
 * оголошує WebP / AVIF, може отримати WebP / AVIF, і Telegram такий файл відхиляє («wrong type of the web page content»).
 * Для цього випадку транспорт Telegram має запасний шлях (app/integrations/telegram/photo-download.server.ts): сервер
 * завантажує фото ЛИШЕ з https://cdn.shopify.com з Accept image/jpeg, image/png (≤ 5 МБ, ≤ 10 с, перевірка типу й
 * сигнатури файлу) і надсилає його Telegram файлом (multipart).
 */

/** Ширина зменшеного фото з CDN Shopify, пікселів. */
export const PICKING_PHOTO_WIDTH = 800;
/** Найдовша адреса фото (та сама межа, що в PICKING_CARD_ITEM.imageUrl). */
export const PICKING_PHOTO_URL_MAX = 1000;
/** Формат CDN Shopify для оригіналів JPEG і PNG: прогресивний JPEG (документовані перетворення jpg / png → pjpg). */
export const PICKING_PHOTO_JPEG_FORMAT = "pjpg";
/** Хост CDN Shopify (єдиний, для якого змінюється адреса і з якого сервер може завантажити фото сам). */
export const SHOPIFY_CDN_HOST = "cdn.shopify.com";

const SAFE_URL_RE = /^https:\/\/[^\s"<>]+$/;
/** Оригінали з документованим перетворенням у pjpg (Shopify: jpg → pjpg, png → pjpg). */
const CONVERTIBLE_RE = /\.(?:jpe?g|png)$/i;

export function pickingPhotoUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!/^https:\/\//i.test(value) || /[\s"<>\u0000-\u001f\u007f]/.test(value) || value.length > PICKING_PHOTO_URL_MAX) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password) return null;
  if (url.hostname.toLowerCase() === SHOPIFY_CDN_HOST) {
    url.searchParams.set("width", String(PICKING_PHOTO_WIDTH));
    if (CONVERTIBLE_RE.test(url.pathname)) url.searchParams.set("format", PICKING_PHOTO_JPEG_FORMAT);
  }
  const out = url.href;
  return out.length <= PICKING_PHOTO_URL_MAX && SAFE_URL_RE.test(out) ? out : null;
}
