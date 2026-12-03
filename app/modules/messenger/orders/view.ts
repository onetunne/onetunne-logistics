/**
 * Етап 8 (S8-2A): чисті помічники відображення розділів «Замовлення» й «Накладні» бота (docs/stage8-design.md §5.6,
 * §8.1, §8.2): підписи статусів, країн і проблем (лише коди й короткі тексти БЕЗ значень), рядки списків без
 * персональних даних, поля редагування з межами довжини (ті самі, що orderDataPatchSchema сервісу) і маскування
 * значень за політикою telegram.personalData.
 *
 * Без бази й мережі: файл імпортують екрани, дії й тести.
 */
import { hasKey, type TFunction } from "~/i18n";
import { localizeCountry } from "~/i18n/localize";
import type { Locale } from "~/i18n/types";
import type { PersonalDataMode } from "../constants";
import { last4, maskPhone, maskPostal, maskText, personalValue } from "../render";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** id (uuid) з аргументу маршруту; інакше null (застаріла / підроблена кнопка). */
export function uuidArg(value: string | undefined): string | null {
  return value && UUID_RE.test(value) ? value.toLowerCase() : null;
}

/** Номер замовлення з аргументу маршруту текстових команд («1001», «#1001»); інакше null. */
export function orderNumberArg(value: string | undefined): string | null {
  const m = /^#?(\d{1,12})$/.exec((value ?? "").trim());
  return m ? m[1]! : null;
}

/** Код країни ISO 3166-1 alpha-2 (верхній регістр) з аргументу або тексту; інакше null. */
export function countryArg(value: string | undefined): string | null {
  const v = (value ?? "").trim();
  return /^[A-Za-z]{2}$/.test(v) ? v.toUpperCase() : null;
}

/** Підпис статусу замовлення (status.<код>); невідомий код — як є. */
export function statusLabel(t: TFunction, status: string): string {
  const key = `status.${status}`;
  return hasKey(key) ? t(key) : status;
}

/** Підпис стану накладної (shipmentStatus.<код>). */
export function shipmentStatusLabel(t: TFunction, status: string): string {
  const key = `shipmentStatus.${status}`;
  return hasKey(key) ? t(key) : status;
}

/** Підпис статусу відстеження (tracking.status.<код>; null — «ще не перевірявся»). */
export function trackingStatusLabel(t: TFunction, status: string | null | undefined): string {
  const key = `tracking.status.${status ?? "none"}`;
  return hasKey(key) ? t(key) : (status ?? "—");
}

/** Короткий текст проблеми за кодом (issue.<КОД>.title) — без параметрів і значень покупця. */
export function issueTitle(t: TFunction, code: string): string {
  const key = `issue.${code}.title`;
  return hasKey(key) ? t(key) : code;
}

/** Код масової операції / причини (bulkOp.code.<код>) — людський текст. */
export function bulkCodeLabel(t: TFunction, code: string): string {
  const key = `bulkOp.code.${code}`;
  return hasKey(key) ? t(key) : code;
}

/** Назва країни з кодом («Німеччина (DE)»); порожньо — «—». Код країни не є персональними даними (§5.6). */
export function countryText(code: string | null | undefined, locale: Locale): string {
  const v = (code ?? "").trim();
  return v ? localizeCountry(v, locale) : "—";
}

/** Код країни для рядка списку («DE»; без коду — «—»). */
export function countryCode(code: string | null | undefined): string {
  const v = (code ?? "").trim().toUpperCase();
  return v || "—";
}

/** Номер накладної / трек-номер: повністю лише при on_request, інакше «•••1234» (§5.6). */
export function waybillNumberText(mode: PersonalDataMode, value: string | null | undefined): string {
  return personalValue(mode, value, last4);
}

/** Рядок списку замовлень (без персональних даних): «#1001 · DE · Оплачено · ⚠️2». */
export interface OrderRowView {
  orderNumber: string;
  countryCode: string | null;
  status: string;
  openIssues: number;
}

export function orderRowText(t: TFunction, row: OrderRowView): string {
  const parts = [row.orderNumber, countryCode(row.countryCode), statusLabel(t, row.status)];
  if (row.openIssues > 0) parts.push(`⚠️${row.openIssues}`);
  return parts.join(" · ");
}

/** Текст кнопки рядка (коротко — кнопки по 2 у рядку): «#1001 · DE ⚠️2». */
export function orderButtonText(row: OrderRowView): string {
  const base = `${row.orderNumber} · ${countryCode(row.countryCode)}`;
  return row.openIssues > 0 ? `${base} ⚠️${row.openIssues}` : base;
}

// ---------------------------------------------------------------------------------------------------------------
// Поля редагування (docs/stage8-design.md §8.1): вулиця й будинок, квартира, місто, область, індекс, телефон
// отримувача, контактний телефон. Межі довжини — ті самі, що orderDataPatchSchema (orders/workflow.server.ts).
// ---------------------------------------------------------------------------------------------------------------

export const EDIT_FIELDS = ["address1", "address2", "city", "province", "postalCode", "phone", "contactPhone"] as const;
export type EditField = (typeof EDIT_FIELDS)[number];

/** Найбільша довжина значення (символів) — як у orderDataPatchSchema; загальна межа бота — 200. */
export const EDIT_FIELD_MAX: Readonly<Record<EditField, number>> = {
  address1: 200,
  address2: 200,
  city: 120,
  province: 120,
  postalCode: 20,
  phone: 40,
  contactPhone: 40,
};

/** Поле, яке можна очистити (надіслати «-»); решта — обов'язково непорожні. */
export const CLEARABLE_FIELDS: ReadonlySet<EditField> = new Set<EditField>(["address2"]);

export function isEditField(value: unknown): value is EditField {
  return typeof value === "string" && (EDIT_FIELDS as readonly string[]).includes(value);
}

/** Маскування значення поля в режимі personalData = off. */
export function editFieldMask(field: EditField): (value: string | null | undefined) => string {
  if (field === "postalCode") return maskPostal;
  if (field === "phone" || field === "contactPhone") return maskPhone;
  return maskText;
}

/** Поточне значення поля із рядка замовлення. */
export function editFieldValue(
  order: { shipAddress1: string | null; shipAddress2: string | null; shipCity: string | null; shipProvince: string | null; shipPostalCode: string | null; shipPhone: string | null; contactPhone: string | null },
  field: EditField,
): string | null {
  switch (field) {
    case "address1":
      return order.shipAddress1;
    case "address2":
      return order.shipAddress2;
    case "city":
      return order.shipCity;
    case "province":
      return order.shipProvince;
    case "postalCode":
      return order.shipPostalCode;
    case "phone":
      return order.shipPhone;
    case "contactPhone":
      return order.contactPhone;
    default: {
      const unexpected: never = field;
      throw new RangeError(`unknown edit field ${String(unexpected)}`);
    }
  }
}

/** Значення поля для показу за політикою (on_request — як є, off — замасковано; порожнє — «—»). */
export function editFieldShown(mode: PersonalDataMode, field: EditField, value: string | null | undefined): string {
  return personalValue(mode, value, editFieldMask(field));
}

/**
 * Нове значення з тексту користувача: обрізані пробіли, внутрішні пробіли — один (як optionalText сервісу); «-» / «—»
 * для поля, яке можна очистити, — порожній рядок (очистити). Повертає помилку «empty» / «too_long».
 */
export function parseEditValue(field: EditField, raw: string): { ok: true; value: string } | { ok: false; reason: "empty" | "too_long"; max: number } {
  const max = EDIT_FIELD_MAX[field];
  const value = raw.trim().replace(/\s+/g, " ");
  const dash = value === "-" || value === "—";
  if (dash && CLEARABLE_FIELDS.has(field)) return { ok: true, value: "" };
  // «-» для обов'язкового поля — спроба очистити його, а не значення.
  if (!value || dash) return { ok: false, reason: "empty", max };
  if (Array.from(value).length > max) return { ok: false, reason: "too_long", max };
  return { ok: true, value };
}

// ---------------------------------------------------------------------------------------------------------------
// Документи (§8.4): аргумент маршруту w:dl ↔ вид документа перевізника
// ---------------------------------------------------------------------------------------------------------------

export const DOC_ARGS = ["label", "invoice", "customs", "own_invoice"] as const;
export type DocArg = (typeof DOC_ARGS)[number];

export function isDocArg(value: unknown): value is DocArg {
  return typeof value === "string" && (DOC_ARGS as readonly string[]).includes(value);
}

/** Вид документа перевізника → аргумент кнопки (customs_declaration → customs, ≤ 64 байти даних кнопки). */
export function docArgOfKind(kind: "label" | "invoice" | "customs_declaration"): DocArg {
  return kind === "customs_declaration" ? "customs" : kind;
}

/** Аргумент кнопки → вид документа перевізника (own_invoice — власний PDF застосунку, не перевізника). */
export function carrierKindOfDocArg(arg: DocArg): "label" | "invoice" | "customs_declaration" | null {
  if (arg === "own_invoice") return null;
  return arg === "customs" ? "customs_declaration" : arg;
}

/** Безпечне ім'я файлу з номера замовлення («#1001» → «1001»). */
export function fileSafeNumber(orderNumber: string): string {
  const v = orderNumber.replace(/[^A-Za-z0-9-]/g, "");
  return v || "order";
}
