/**
 * Етап 7 (S7-4): заповнення форм складу з параметрів запиту — для посилань `ot_form_link` (Sidekick повертає посилання
 * на НАШУ форму замість зміни; docs/stage7-design.md §5.1 №11, §10 п. 4).
 *
 * Лише ЗАПОВНЕННЯ: форма відкривається з кількістю, людина перевіряє попередній перегляд і натискає кнопку сама —
 * нічого не надсилається автоматично. Невідомий/недійсний параметр мовчки ігнорується (це підказка, не дані).
 *
 * Контракт посилань (картка позиції складу `/warehouse/items/<id>`):
 *   `?op=receive_stock&qty=5`  — розгорнута форма «Надходження» з кількістю 5;
 *   `?op=mark_defective&qty=2` — розгорнута форма «Позначити брак» з кількістю 2.
 * Нова виробнича партія (`/production/new`) вже має власний контракт заповнення — `productionPrefill` /
 * `parseProductionPrefill` (modules/warehouse-analytics/calc.ts: `?product=<id>&qty.<variantId>=<n>`), без змін.
 */
import { useMemo } from "react";
import { useLocation } from "react-router";
import { MAX_OPERATION_QUANTITY } from "~/modules/warehouse/constants";

/** Ключі рядка запиту. */
export const FORM_PREFILL_KEYS = { op: "op", quantity: "qty" } as const;

/** Форми картки позиції складу, які можна заповнити (значення — FORM_KINDS каталогу команд). */
export const ITEM_PREFILL_FORMS = ["receive_stock", "mark_defective"] as const;
export type ItemPrefillForm = (typeof ITEM_PREFILL_FORMS)[number];

export interface ItemFormPrefill {
  form: ItemPrefillForm;
  /** Кількість рядком (значення поля форми), 1…MAX_OPERATION_QUANTITY. */
  quantity: string;
}

/** Параметри → заповнення форми картки позиції (null — немає або недійсне). */
export function parseItemFormPrefill(params: URLSearchParams): ItemFormPrefill | null {
  const form = params.get(FORM_PREFILL_KEYS.op);
  if (!(ITEM_PREFILL_FORMS as readonly (string | null)[]).includes(form)) return null;
  const raw = (params.get(FORM_PREFILL_KEYS.quantity) ?? "").trim();
  if (!/^\d{1,6}$/.test(raw)) return { form: form as ItemPrefillForm, quantity: "" };
  const n = Number(raw);
  return { form: form as ItemPrefillForm, quantity: n >= 1 && n <= MAX_OPERATION_QUANTITY ? String(n) : "" };
}

/** Рядок запиту посилання на форму (для ot_form_link): «?op=receive_stock&qty=5». */
export function itemFormPrefillSearch(form: ItemPrefillForm, quantity?: number | null): string {
  const p = new URLSearchParams({ [FORM_PREFILL_KEYS.op]: form });
  if (quantity != null && Number.isSafeInteger(quantity) && quantity >= 1 && quantity <= MAX_OPERATION_QUANTITY) {
    p.set(FORM_PREFILL_KEYS.quantity, String(quantity));
  }
  return `?${p.toString()}`;
}

/** Заповнення форми картки позиції з поточної адреси (той самий результат на сервері й у браузері). */
export function useItemFormPrefill(): ItemFormPrefill | null {
  const { search } = useLocation();
  return useMemo(() => parseItemFormPrefill(new URLSearchParams(search)), [search]);
}
