/**
 * Етап 8 (S8-2B): спільне для екранів складу й виробництва бота (простір "s", docs/stage8-design.md §8.3) — ЧИСТИЙ
 * модуль: кроки покрокового введення, маршрути кнопок, розбір кількості й дати, підписи позицій.
 */
import { parseIsoDate } from "~/lib/periods";
import { displayVariantTitle } from "~/modules/warehouse/constants";
import { encodeRoute, NS, VERBS } from "../callbacks";
import { truncate } from "../render";

export const STOCK_NS = NS.stock;
export const SV = VERBS.stock;

/** Кроки стану розмови простору "s" (state.server.ts: ^[a-z][a-z0-9_]{0,31}$). */
export const STOCK_STEPS = {
  /** Пошук залишків (s:q). */
  find: "find",
  /** Нова партія: пошук товару → кількість → дата. */
  nbFind: "nb_find",
  nbQty: "nb_qty",
  nbDate: "nb_date",
  /** Приймання на склад: пошук товару → кількість → причина (кнопки). */
  rcvFind: "rcv_find",
  rcvQty: "rcv_qty",
  rcvReason: "rcv_reason",
  /** Приймання з партії: якісні → брак. */
  rcvGood: "rcv_good",
  rcvDefective: "rcv_def",
  /** Приймання матеріалу: кількість. */
  rcvMaterialQty: "rcv_mqty",
} as const;
export type StockStep = (typeof STOCK_STEPS)[keyof typeof STOCK_STEPS];

/** Маршрут кнопки простору "s". */
export function stockRoute(verb: string, ...args: Array<string | number>): string {
  return encodeRoute(STOCK_NS, verb, ...args);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Аргумент-uuid кнопки (інакше null). */
export function uuidArg(value: string | undefined | null): string | null {
  return value && UUID_RE.test(value) ? value.toLowerCase() : null;
}

/** Номер сторінки з аргументу (лише цифри; інакше null — це не сторінка). */
export function pageArg(value: string | undefined): number | null {
  return value !== undefined && /^\d{1,4}$/.test(value) ? Number(value) : null;
}

/**
 * Кількість із тексту: ціле число в межах (пробіли між розрядами й одиниці «шт / pcs» дозволено: «1 000 шт»).
 * Інакше — null.
 */
export function parseQuantity(text: string, bounds: { min: number; max: number }): number | null {
  const v = text
    .trim()
    .toLowerCase()
    .replace(/(?:шт|штук|штуки|одиниць|од|pcs|pieces|units)\.?$/u, "")
    .replace(/[\s  ]/g, "");
  if (!/^\d{1,9}$/.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= bounds.min && n <= bounds.max ? n : null;
}

/**
 * Дата з тексту → "YYYY-MM-DD": «20.12.2026», «20.12.26», «20/12/2026», «20.12» (поточний рік за `today`),
 * «2026-12-20». Недійсна дата → null.
 */
export function parseDateInput(text: string, today: string): string | null {
  const v = text.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (iso) return parseIsoDate(v);
  const m = /^(\d{1,2})[./](\d{1,2})(?:[./](\d{2}|\d{4}))?$/.exec(v);
  if (!m) return null;
  const year = m[3] ? (m[3].length === 2 ? `20${m[3]}` : m[3]) : today.slice(0, 4);
  return parseIsoDate(`${year}-${m[2]!.padStart(2, "0")}-${m[1]!.padStart(2, "0")}`);
}

/** Підпис варіанта «Товар · Варіант» (без «Default Title»), обрізаний до max символів. */
export function variantLabel(title: string, variant: string | null | undefined, max = 60): string {
  const v = displayVariantTitle(variant ?? null);
  return truncate(v ? `${title} · ${v}` : title, max);
}

/** Підпис кнопки позиції (коротший — кнопка на телефоні). */
export function buttonLabel(text: string, max = 40): string {
  return truncate(text, max);
}
