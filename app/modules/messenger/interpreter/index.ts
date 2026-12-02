/**
 * Етап 8: розбір текстових команд uk / en звичайною логікою програми, без ШІ (docs/stage8-design.md §9).
 *
 * ЗАГЛУШКА пакета S8-1A: parseCommand завжди повертає null (ядро відповідає підказкою й меню). Реалізація — пакет
 * S8-2B, з тими самими експортами (Intent, parseCommand, INTERPRETER_EXAMPLES). Розпізнаний інтент веде на ТОЙ САМИЙ
 * маршрут, що й кнопка; зміни — лише через підтвердження (§5.4).
 */
import type { Locale } from "~/i18n/types";
import type { Route } from "../callbacks";

export interface Intent {
  /** Назва інтенту (латиниця, для тестів і журналу), напр. "orders.problems". */
  name: string;
  /** Маршрут екрана. Аргументи можуть бути довгими (пошуковий запит) — у кнопку вони не кодуються. */
  route: Route;
}

/** Приклади фраз для довідки (/help). Порожньо — розбір не підключено, довідка прикладів не показує. */
export const INTERPRETER_EXAMPLES: Readonly<Record<Locale, readonly string[]>> = { uk: [], en: [] };

export function parseCommand(_text: string, _locale: Locale): Intent | null {
  return null;
}
