/**
 * Запасний шлях фото товару для Telegram (комплектація): Telegram не прийняв адресу фото (400 — «wrong type of the web
 * page content», «failed to get HTTP URL content» тощо; напр. CDN Shopify віддав його завантажувачу WebP / AVIF) → сервер
 * завантажує фото сам і надсилає файлом (sendPhoto multipart, T62: до 10 МБ).
 *
 * Захист від SSRF — завантажується ЛИШЕ https://cdn.shopify.com/… (точний хост, типовий порт, без облікових даних в
 * адресі); переадресація — лише на той самий хост (щонайбільше photoDownloadMaxRedirects), інакше відмова без запиту;
 * будь-яка інша адреса не завантажується взагалі. Межі: ≤ 5 МБ (Content-Length і фактично прочитані байти — читання
 * зупиняється на межі), ≤ 10 с на все завантаження разом із переадресаціями; тип — лише image/jpeg або image/png (Accept
 * просить саме їх — CDN Shopify тоді не віддає WebP / AVIF), і вміст має сигнатуру цього типу (JPEG FF D8 FF, PNG
 * 89 50 4E 47 0D 0A 1A 0A).
 *
 * Без винятків назовні: результат — фото або код причини (без адреси й тексту помилки; адреса фото не журналюється).
 * Мережа — лише через opts.fetch (тести підставляють модель CDN; справжній cdn.shopify.com у тестах не викликається).
 */
import type { FetchLike } from "./client.server";
import { TELEGRAM_TRANSPORT_LIMITS } from "./limits";

/** Єдиний хост, з якого сервер завантажує фото (CDN Shopify). */
export const PHOTO_DOWNLOAD_HOST = "cdn.shopify.com";
/** Лише JPEG / PNG (Telegram гарантовано приймає їх як фото; WebP / AVIF CDN тоді не обирає). */
export const PHOTO_DOWNLOAD_ACCEPT = "image/jpeg,image/png;q=0.9";

export type PhotoContentType = "image/jpeg" | "image/png";

export interface DownloadedPhoto {
  /** Ім'я файлу для multipart (без частин адреси). */
  name: string;
  contentType: PhotoContentType;
  bytes: Uint8Array;
}

export type PhotoDownloadCode =
  | "not_allowed"
  | "redirect_refused"
  | "http_error"
  | "timeout"
  | "network"
  | "too_large"
  | "content_type"
  | "not_image";

export type PhotoDownloadResult = { ok: true; photo: DownloadedPhoto } | { ok: false; code: PhotoDownloadCode };

export interface PhotoDownloadOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
}

/** Адреса, з якої сервер може завантажити фото (https://cdn.shopify.com, типовий порт, без облікових даних), або null. */
export function allowedPhotoSource(raw: string): URL | null {
  if (typeof raw !== "string" || raw.length > 2000 || /[\s\u0000-\u001f\u007f]/.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname.toLowerCase() !== PHOTO_DOWNLOAD_HOST || url.port !== "" || url.username || url.password) return null;
  return url;
}

const JPEG_MAGIC = [0xff, 0xd8, 0xff];
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const startsWith = (bytes: Uint8Array, magic: readonly number[]) => bytes.length >= magic.length && magic.every((b, i) => bytes[i] === b);

/** Чи вміст справді має тип, заявлений сервером (сигнатура файлу). */
export function hasImageSignature(bytes: Uint8Array, type: PhotoContentType): boolean {
  return type === "image/jpeg" ? startsWith(bytes, JPEG_MAGIC) : startsWith(bytes, PNG_MAGIC);
}

function contentTypeOf(res: Response): PhotoContentType | null {
  const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  return type === "image/jpeg" || type === "image/png" ? type : null;
}

async function discard(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // тіло вже прочитане / закрите — нічого
  }
}

/** Тіло відповіді не більше maxBytes (null — більше: читання зупинено на межі). */
async function readLimited(res: Response, maxBytes: number): Promise<Uint8Array | null> {
  const body = res.body;
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/**
 * Завантажує фото з CDN Shopify (див. опис модуля). Будь-яка інша адреса — { ok: false, code: "not_allowed" } без
 * жодного запиту.
 */
export async function downloadShopifyPhoto(raw: string, opts: PhotoDownloadOptions = {}): Promise<PhotoDownloadResult> {
  let url = allowedPhotoSource(raw);
  if (!url) return { ok: false, code: "not_allowed" };
  const fetchFn: FetchLike = opts.fetch ?? ((u, init) => fetch(u, init));
  const maxBytes = opts.maxBytes ?? TELEGRAM_TRANSPORT_LIMITS.photoDownloadMaxBytes;
  const maxRedirects = opts.maxRedirects ?? TELEGRAM_TRANSPORT_LIMITS.photoDownloadMaxRedirects;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? TELEGRAM_TRANSPORT_LIMITS.photoDownloadTimeoutMs);
  try {
    let res: Response;
    for (let hop = 0; ; hop++) {
      res = await fetchFn(url.href, { method: "GET", redirect: "manual", headers: { Accept: PHOTO_DOWNLOAD_ACCEPT }, signal: controller.signal });
      if (res.status < 300 || res.status > 399) break;
      // Переадресація — лише на той самий хост (і не більше maxRedirects); куди інде — не ходимо.
      const location = res.headers.get("location");
      await discard(res);
      let next: URL | null = null;
      if (location && hop < maxRedirects) {
        try {
          next = allowedPhotoSource(new URL(location, url).href);
        } catch {
          next = null;
        }
      }
      if (!next) return { ok: false, code: "redirect_refused" };
      url = next;
    }
    if (res.status < 200 || res.status > 299) {
      await discard(res);
      return { ok: false, code: "http_error" };
    }
    const type = contentTypeOf(res);
    if (!type) {
      await discard(res);
      return { ok: false, code: "content_type" };
    }
    const declared = res.headers.get("content-length");
    if (declared && /^\d{1,15}$/.test(declared.trim()) && Number(declared) > maxBytes) {
      await discard(res);
      return { ok: false, code: "too_large" };
    }
    const bytes = await readLimited(res, maxBytes);
    if (bytes === null) return { ok: false, code: "too_large" };
    if (!hasImageSignature(bytes, type)) return { ok: false, code: "not_image" };
    return { ok: true, photo: { name: type === "image/png" ? "photo.png" : "photo.jpg", contentType: type, bytes } };
  } catch {
    return { ok: false, code: controller.signal.aborted ? "timeout" : "network" };
  } finally {
    clearTimeout(timer);
  }
}
