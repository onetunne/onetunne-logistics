/**
 * Фото товару для картки комплектації в Telegram (чиста функція, без бази й мережі).
 *
 * Telegram сам завантажує фото за адресою (sendPhoto, T62: до 5 МБ), тож адреса має бути публічною https://. Для CDN
 * Shopify (cdn.shopify.com) просимо менше зображення — параметр width=800 (Shopify віддає зменшену копію): швидше й
 * у межах розміру. Інші адреси — як є. Не https, з обліковими даними в адресі, з пробілами чи керівними символами або
 * довші за 1000 символів (межа payload сповіщення) — null (фото немає, лише підпис). Відносні адреси демо-зображень
 * (/demo-images/…) — теж null.
 *
 * Формат: CDN Shopify обирає формат за заголовком Accept того, хто завантажує (Vary: Accept): клієнту, що оголошує
 * image/webp чи image/avif, ?width=800 віддає WebP / AVIF. Bot API («Sending by URL»): файл за адресою має мати
 * «the correct MIME type», а «Other configurations may work but we can't guarantee that they will»; WebP за адресою,
 * за публічними звітами, Telegram відхиляє («wrong type of the web page content»); Accept завантажувача Telegram не
 * задокументовано. Тож для JPEG-оригіналу (.jpg / .jpeg) додаємо документований параметр Shopify format=pjpg: перевірено
 * справжніми запитами до cdn.shopify.com (2026-12-14), що тоді CDN за будь-якого Accept віддає image/jpeg. Для PNG та
 * інших оригіналів format=pjpg / format=jpg формат НЕ фіксують (CDN однаково віддає WebP / AVIF за Accept) — їх адреса
 * лише з width (ризик описано в docs/telegram-readiness.md; фото, яке Telegram не прийняв, не зупиняє картку).
 */

/** Ширина зменшеного фото з CDN Shopify, пікселів. */
export const PICKING_PHOTO_WIDTH = 800;
/** Найдовша адреса фото (та сама межа, що в PICKING_CARD_ITEM.imageUrl). */
export const PICKING_PHOTO_URL_MAX = 1000;
/** Формат CDN Shopify для JPEG-оригіналу: прогресивний JPEG незалежно від Accept завантажувача (див. опис модуля). */
export const PICKING_PHOTO_JPEG_FORMAT = "pjpg";

const SAFE_URL_RE = /^https:\/\/[^\s"<>]+$/;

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
  if (url.hostname.toLowerCase() === "cdn.shopify.com") {
    url.searchParams.set("width", String(PICKING_PHOTO_WIDTH));
    if (/\.jpe?g$/i.test(url.pathname)) url.searchParams.set("format", PICKING_PHOTO_JPEG_FORMAT);
  }
  const out = url.href;
  return out.length <= PICKING_PHOTO_URL_MAX && SAFE_URL_RE.test(out) ? out : null;
}
