/**
 * Етап 7 (S7-1): обрізання текстів магазину (назви товарів/варіантів/партій) для відповідей інструментів —
 * RESPONSE_TITLE_MAX_CHARS (80) з «…». Лише тексти; числа й коди НІКОЛИ не обрізаються. Тексти покупця сюди не
 * потрапляють взагалі (проєкції їх не вибирають, §8).
 */
import { RESPONSE_TITLE_MAX_CHARS } from "../limits";

/** Рядок ≤ max символів (кодові точки, без розриву сурогатних пар); довший — обрізається з «…». */
export function clipText(text: string, max: number = RESPONSE_TITLE_MAX_CHARS): string {
  const clean = text.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  const chars = Array.from(clean);
  if (chars.length <= max) return clean;
  return `${chars.slice(0, Math.max(0, max - 1)).join("").trimEnd()}…`;
}

/** Те саме для необов'язкового тексту: null/порожній → null. */
export function clipOptional(text: string | null | undefined, max: number = RESPONSE_TITLE_MAX_CHARS): string | null {
  if (text === null || text === undefined) return null;
  const out = clipText(text, max);
  return out === "" ? null : out;
}
