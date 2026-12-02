/**
 * Етап 7 (S7-4; винесено з app/hooks/use-form-prefill.ts в інтеграційному раунді): чисті правила заповнення форм складу
 * з параметрів запиту — спільні для сторінки (хук useItemFormPrefill) і сервера (посилання `ot_form_link`,
 * modules/commands/queries/form-links.server.ts). Без React і без бази.
 *
 * Лише ЗАПОВНЕННЯ: форма відкривається з кількістю, людина перевіряє попередній перегляд і натискає кнопку сама —
 * нічого не надсилається автоматично. Невідомий/недійсний параметр мовчки ігнорується (це підказка, не дані).
 *
 * Контракт посилань (картка позиції складу `/warehouse/items/<id>`):
 *   `?op=receive_stock&qty=5`  — розгорнута форма «Надходження» з кількістю 5;
 *   `?op=mark_defective&qty=2` — розгорнута форма «Позначити брак» з кількістю 2.
 * Нова виробнича партія (`/production/new`) має власний контракт заповнення — `productionPrefill` /
 * `parseProductionPrefill` (modules/warehouse-analytics/calc.ts: `?product=<id>&qty.<variantId>=<n>`).
 */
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

/** Кількість, яку форма прийме з посилання: ціле 1…MAX_OPERATION_QUANTITY. */
export function isPrefillQuantity(quantity: number | null | undefined): quantity is number {
  return quantity != null && Number.isSafeInteger(quantity) && quantity >= 1 && quantity <= MAX_OPERATION_QUANTITY;
}

/** Форма картки позиції, яку можна заповнити з посилання. */
export function isItemPrefillForm(form: string | null | undefined): form is ItemPrefillForm {
  return (ITEM_PREFILL_FORMS as readonly (string | null | undefined)[]).includes(form);
}

/** Параметри → заповнення форми картки позиції (null — немає або недійсне). */
export function parseItemFormPrefill(params: URLSearchParams): ItemFormPrefill | null {
  const form = params.get(FORM_PREFILL_KEYS.op);
  if (!isItemPrefillForm(form)) return null;
  const raw = (params.get(FORM_PREFILL_KEYS.quantity) ?? "").trim();
  if (!/^\d{1,6}$/.test(raw)) return { form, quantity: "" };
  const n = Number(raw);
  return { form, quantity: isPrefillQuantity(n) ? String(n) : "" };
}

/** Рядок запиту посилання на форму (для ot_form_link): «?op=receive_stock&qty=5»; недійсна кількість — без qty. */
export function itemFormPrefillSearch(form: ItemPrefillForm, quantity?: number | null): string {
  const p = new URLSearchParams({ [FORM_PREFILL_KEYS.op]: form });
  if (isPrefillQuantity(quantity)) p.set(FORM_PREFILL_KEYS.quantity, String(quantity));
  return `?${p.toString()}`;
}
