/**
 * Етап 7 (S7-4): заповнення форм складу з параметрів запиту — для посилань `ot_form_link` (Sidekick повертає посилання
 * на НАШУ форму замість зміни; docs/stage7-design.md §5.1 №11, §10 п. 4).
 *
 * Чисті правила (ключі, розбір, побудова рядка запиту) — app/lib/form-prefill.ts (спільні з сервером: посилання
 * `ot_form_link` будує той самий itemFormPrefillSearch); тут лише хук і повторний експорт для наявних імпортів.
 *
 * Лише ЗАПОВНЕННЯ: форма відкривається з кількістю, людина перевіряє попередній перегляд і натискає кнопку сама —
 * нічого не надсилається автоматично. Невідомий/недійсний параметр мовчки ігнорується (це підказка, не дані).
 */
import { useMemo } from "react";
import { useLocation } from "react-router";
import { parseItemFormPrefill, type ItemFormPrefill } from "~/lib/form-prefill";

export {
  FORM_PREFILL_KEYS,
  ITEM_PREFILL_FORMS,
  itemFormPrefillSearch,
  parseItemFormPrefill,
  type ItemFormPrefill,
  type ItemPrefillForm,
} from "~/lib/form-prefill";

/** Заповнення форми картки позиції з поточної адреси (той самий результат на сервері й у браузері). */
export function useItemFormPrefill(): ItemFormPrefill | null {
  const { search } = useLocation();
  return useMemo(() => parseItemFormPrefill(new URLSearchParams(search)), [search]);
}
