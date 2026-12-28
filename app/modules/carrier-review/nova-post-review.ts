/**
 * Звірка наявних накладних Nova Post (кабінет власника) з налаштуваннями й товарами застосунку — чиста функція.
 *
 * Навіщо: власник уже створює міжнародні накладні в кабінеті Nova Post (вручну або іншим застосунком). Ці накладні
 * Nova Post ПРИЙНЯЛА, тож їхні митні дані (HS-код, країна виробництва, опис англійською, матеріал), умови поставки,
 * платник і відділення — найнадійніше джерело для налаштувань ONE TUNNE Logistics. Звірка показує збіги й розбіжності
 * та готує план заповнення ЛИШЕ порожніх полів товарів (застосовується кнопкою власника через імпорт налаштувань).
 *
 * Правила (НІКОЛИ не вигадувати):
 * - беруться лише міжнародні накладні з України (одержувач не в UA), не видалені;
 * - значення поля для варіанта — лише якщо серед рядків, однозначно зіставлених із ЦИМ варіантом (SKU / номер варіанта чи
 *   товару Shopify у customerId, назва товару, єдина позиція замовлення), воно ОДНЕ; кілька різних → «суперечність», поле не
 *   заповнюється. Значення, однакове в усіх накладних, на інші товари НЕ поширюється: застосунок, який створював накладні, має
 *   один матеріал і один опис «для всіх товарів», а власник підтвердив сталь лише для WHEELIE BAR (28.12.2026). З тієї ж
 *   причини матеріал чи опис, який стоїть у рядках РІЗНИХ товарів, не заповнюється навіть цим товарам (сталь WHEELIE BAR —
 *   окреме правило, products/wheelie-bar.ts), а назва товару не стає його митним описом (customs/invoice.ts);
 * - заповнюються лише поля, яких у застосунку немає (ні з Shopify, ні перевизначення) — наявні дані не змінюються;
 * - вага з накладних лише показується (у накладній вага позицій може бути розподіленою вагою посилки), не заповнюється;
 * - HS-код НІКОЛИ не заповнюється автоматично (рішення власника 28.12.2026: код підтверджується окремо) — лише показується,
 *   скільки варіантів мають у накладних одне значення (REVIEW_AUTO_FILL_FIELDS без hsCode);
 * - одержувач — лише країна; дані відправника — «збігається / інше», а при розбіжності — значення для власника
 *   (сторінка лише власника; договір, ЄДРПОУ, телефон і email — замасковані; у журнал і аудит не потрапляють);
 * - накладна ↔ замовлення — лише готовий результат waybill-order-match.ts; сам текст clientOrder / customerNumber у
 *   результат НЕ потрапляє (людина могла вписати туди ім'я) — тільки форма значення й кількості.
 */
import { normalizeCatalogName } from "~/lib/catalog-name";
import { EU_COUNTRY_CODES } from "~/integrations/carriers/nova-post/mapping";
import { mapNovaPostTrackingCode, NOVA_POST_DOCUMENTED_TRACKING_CODES } from "~/integrations/carriers/nova-post/tracking-codes";
import { isInternationalFromUkraine, type ListedInvoiceItem, type ListedShipment } from "~/integrations/carriers/nova-post/shipment-list";
import {
  MATCH_DAYS_BEFORE,
  summarizeWaybillMatches,
  valueShape,
  waybillRef,
  type WaybillMatch,
  type WaybillMatchKey,
  type WaybillMatchWarning,
  type WaybillUnmatchedReason,
} from "./waybill-order-match";

export { REVIEW_SHAPE_MAX, valueShape } from "./waybill-order-match";

/** HS-код для Nova Post — 8–10 цифр (mapping.ts). */
export const REVIEW_MIN_HS_DIGITS = 8;
/** Найбільші довжини полів товару застосунку (customsOverridesInputSchema). */
export const REVIEW_MAX_DESCRIPTION = 200;
export const REVIEW_MAX_MATERIAL = 50;
/** Скільки значень показувати в переліках «значення — кількість». */
export const REVIEW_LIST_LIMIT = 12;
/** Скільки номерів замовлень показувати в попередженні про дублікати. */
export const REVIEW_ORDERS_LIMIT = 30;
/** Скільки незіставлених накладних показувати (останні 4 цифри номера). */
export const REVIEW_TAILS_LIMIT = 20;
/** Скільки форматів номера показувати для кожного поля. */
export const REVIEW_SHAPES_LIMIT = 5;
/** Скільки рядків «країна — умова поставки» зберігати. */
export const REVIEW_TERMS_LIMIT = 60;
/** Юридична назва відправника: скільки накладних мають її підтвердити й найбільша довжина (Nova Post: «max 100»). */
export const LEGAL_SENDER_MIN_WAYBILLS = 5;
export const LEGAL_SENDER_MAX_LENGTH = 100;
/** Відхилення ваги одиниці (накладна ↔ застосунок), з якого вага вважається «іншою». */
export const REVIEW_WEIGHT_TOLERANCE = 0.3;

export const REVIEW_FILL_FIELDS = ["hsCode", "countryOfOrigin", "customsDescription", "customsDescriptionLocal", "material"] as const;
export type ReviewFillField = (typeof REVIEW_FILL_FIELDS)[number];
/** Поля, які звірка може заповнити (план). HS-код — ні: його підтверджує власник (лише показується). */
/** Англійські поля: кирилиця в чужій накладній у них не переноситься. */
const CYRILLIC = /\p{Script=Cyrillic}/u;
export const REVIEW_AUTO_FILL_FIELDS = ["countryOfOrigin", "customsDescription", "customsDescriptionLocal", "material"] as const satisfies readonly ReviewFillField[];
export type ReviewAutoFillField = (typeof REVIEW_AUTO_FILL_FIELDS)[number];
const AUTO_FILL: ReadonlySet<ReviewFillField> = new Set(REVIEW_AUTO_FILL_FIELDS);
/** Поля, для яких показується «одне значення в усіх накладних» (різних товарів): на інші товари воно НЕ поширюється. */
export const REVIEW_COMMON_FIELDS = ["hsCode", "countryOfOrigin"] as const satisfies readonly ReviewFillField[];

export const REVIEW_SETTING_KEYS = [
  "incoterm",
  "payerFeesCustoms",
  "exportReason",
  "invoiceType",
  "payerType",
  "payerContract",
  "senderDivision",
  "senderTin",
  "senderCompany",
  "senderName",
  "senderPhone",
  "senderEmail",
] as const;
export type ReviewSettingKey = (typeof REVIEW_SETTING_KEYS)[number];

/** Поля, значення яких не показуються (договір, реквізити й контакти відправника) — лише «збігається / інше». */
const SENSITIVE_KEYS: ReadonlySet<ReviewSettingKey> = new Set(["payerContract", "senderTin", "senderCompany", "senderName", "senderPhone", "senderEmail"]);
/** Скільки різних значень із накладних показувати власнику при розбіжності прихованого поля. */
export const REVIEW_SHOWN_LIMIT = 3;
/** Поля відправника, які власник може взяти з накладних кнопкою (одне значення в усіх накладних). */
export const REVIEW_SENDER_APPLY_KEYS = ["senderCompany", "senderName"] as const satisfies readonly ReviewSettingKey[];
export type ReviewSenderApplyKey = (typeof REVIEW_SENDER_APPLY_KEYS)[number];

export interface ReviewCount {
  value: string;
  n: number;
}

/** Налаштування застосунку в термінах Nova Post (значення, які застосунок передав би в накладній). */
export interface ReviewSettings {
  incoterm: string;
  /** Nova Post exportReason (Selling, …). */
  exportReason: string;
  /** Nova Post invoice.type (Invoice / ProformaInvoice). */
  invoiceType: string;
  payerType: string;
  payerContractNumber: string;
  senderDivision: { id: string; number: string } | null;
  shipper: { companyTin: string; companyName: string; contactName: string; phone: string; email: string };
}

/** Варіант товару застосунку з ЕФЕКТИВНИМИ митними даними (перевизначення → інакше Shopify). */
export interface ReviewVariant {
  id: string;
  /** gid://shopify/ProductVariant/… */
  gid: string | null;
  sku: string | null;
  /** gid://shopify/Product/… */
  shopifyProductId: string | null;
  productId: string;
  productTitle: string;
  variantTitle: string;
  hsCode: string | null;
  countryOfOrigin: string | null;
  customsDescription: string | null;
  customsDescriptionLocal: string | null;
  material: string | null;
  weightGrams: number | null;
}

export interface ReviewOrderLine {
  variantId: string | null;
  title: string;
  variantTitle: string | null;
  sku: string | null;
}

/** Замовлення, з яким зіставлено хоча б одну накладну. */
export interface ReviewOrder {
  /** orders.id */
  id: string;
  orderNumber: string;
  /** У застосунку є активна накладна (creating / created / unknown). */
  hasAppWaybill: boolean;
  /** Застосунок вважає, що замовленню ще потрібна накладна: статус до накладної, у Shopify не виконано. */
  needsWaybill: boolean;
  lines: ReviewOrderLine[];
}

/** Що відомо про замовлення Shopify того самого періоду: чи записав туди інший застосунок номери накладних. */
export interface ReviewShopifyOrders {
  /** Замовлень у застосунку за період накладних. */
  orders: number;
  /** З них уже виконано в Shopify; з номером відстеження / без номера (прочитано, номера немає) / ще не прочитано. */
  fulfilled: number;
  withNumber: number;
  withoutNumber: number;
  notRead: number;
  /** Скільки з непрочитаних поставлено в чергу на читання цією звіркою. */
  queued: number;
  /** Замовлень більше, ніж читається за один раз (MATCH_ORDER_LIMIT). */
  capped: boolean;
}

export interface ReviewBox {
  name: string;
  lengthMm: number | null;
  widthMm: number | null;
  heightMm: number | null;
}

export interface ReviewInput {
  shipments: readonly ListedShipment[];
  settings: ReviewSettings;
  variants: readonly ReviewVariant[];
  /** Замовлення, на які вказують matches. */
  orders: readonly ReviewOrder[];
  /** Накладна (waybillRef) → замовлення: matchWaybillsToOrders. */
  matches: ReadonlyMap<string, WaybillMatch>;
  shopify: ReviewShopifyOrders;
  /** Формати номерів застосунку за той самий період: номери відстеження з Shopify і назви замовлень. */
  shapes: { shopifyTracking: ReviewCount[]; order: ReviewCount[] };
  /** Дата найдавнішого замовлення застосунку; null / не задано — замовлень немає або дата невідома. */
  firstOrderAt?: string | null;
  boxes: readonly ReviewBox[];
}

export type ReviewVerdict = "match" | "differs" | "mixed" | "no_data";

export interface ReviewSettingRow {
  key: ReviewSettingKey;
  /** Значення застосунку для показу; для прихованих полів — null (див. oursFilled). */
  ours: string | null;
  oursFilled: boolean;
  sensitive: boolean;
  /** Значення в накладних (для прихованих полів — "same" / "different"). */
  theirs: ReviewCount[];
  verdict: ReviewVerdict;
  /**
   * Лише для прихованого поля з розбіжністю: значення для власника — застосунок і різні значення з накладних
   * (≤ REVIEW_SHOWN_LIMIT). Назва й контактна особа — як є; договір, ЄДРПОУ, телефон, email — замасковані (maskSensitive).
   */
  shown?: { ours: string | null; theirs: ReviewCount[]; distinct: number };
  /**
   * Лише payerContract: договір звіряється тільки в накладних, які оплачуємо ми (той самий payerType). otherPayer —
   * скільки накладних оплачує хтось інший; номери їхніх договорів не показуються й не зберігаються.
   */
  otherPayer?: number;
}

/**
 * Значення, з якими товар уже їхав у прийнятих накладних (лише його власні рядки, ≤ REVIEW_PRODUCT_VALUES на поле): підказка до
 * відповіді власника («Готовність до запуску»), а не заповнення. Значення може бути загальним значенням іншого застосунку.
 */
export interface ReviewProductValues {
  /** products.id */
  productId: string;
  hsCode: ReviewCount[];
  customsDescription: ReviewCount[];
  material: ReviewCount[];
}
export const REVIEW_PRODUCT_VALUES = 5;

export interface ReviewProducts {
  /** Рядків митних інвойсів у прочитаних накладних. */
  lines: number;
  hsCodes: ReviewCount[];
  origins: ReviewCount[];
  materials: ReviewCount[];
  materialsLocal: ReviewCount[];
  producers: ReviewCount[];
  /** Різних описів англійською. */
  descriptions: number;
  /** Рядків, однозначно зіставлених з варіантами застосунку. */
  matchedLines: number;
  /** Активних варіантів у застосунку. */
  variants: number;
  matchedVariants: number;
  /** Скільки варіантів застосунку без поля. */
  missing: Record<ReviewFillField | "weightGrams", number>;
  /** Скільки порожніх полів буде заповнено. */
  fill: Record<ReviewFillField, number>;
  /** Порожні поля, для яких у накладних кілька різних значень (не заповнюються). */
  conflicts: Record<ReviewFillField, number>;
  /** Порожній HS-код, для якого в накладних одне значення: лише підказка — HS-код не заповнюється (підтверджує власник). */
  hsSuggested: number;
  /** Одне значення для всіх рядків усіх накладних. */
  single: Partial<Record<ReviewFillField, string>>;
  weights: { compared: number; differ: number; observedForMissing: number };
  /** Немає у звіті, збереженому попередньою версією. */
  byProduct?: ReviewProductValues[];
}

export interface ReviewPlanRow {
  shopifyVariantId: string;
  label: string;
  countryOfOrigin?: string;
  customsDescription?: string;
  customsDescriptionLocal?: string;
  material?: string;
}

export interface ReviewParcelSize {
  size: string;
  n: number;
  box: string | null;
}

export interface NovaPostWaybillReview {
  shipments: {
    read: number;
    considered: number;
    deleted: number;
    domestic: number;
    /** Найраніша й найпізніша дата створення серед розглянутих (як у відповіді). */
    from: string | null;
    to: string | null;
    /** Розглянутих накладних з одержувачем у країні ЄС (для «Хто сплачує мито (ЄС)»). */
    eu: number;
  };
  countries: ReviewCount[];
  statuses: ReviewCount[];
  services: ReviewCount[];
  settings: ReviewSettingRow[];
  products: ReviewProducts;
  plan: ReviewPlanRow[];
  parcels: {
    count: number;
    sizes: ReviewParcelSize[];
    weightGrams: { min: number; median: number; max: number } | null;
    perShipment: ReviewCount[];
  };
  /** «Захист від дублів»: які замовлення вже мають накладну кабінету (кількості й номери замовлень). */
  orders: {
    /** Розглянутих накладних і скільки з них зіставлено із замовленням (обидва числа — НАКЛАДНІ). */
    waybills: number;
    matched: number;
    by: Record<WaybillMatchKey, number>;
    unmatched: Record<WaybillUnmatchedReason, number>;
    /**
     * З незіставлених — створені до першого замовлення застосунку (замовлення є лише від першого завантаження): пари для них
     * бути не може, тому «не знайдено» тут не означає, що замовлення загубилося. Немає — дата першого замовлення невідома.
     */
    older?: number;
    warnings: Record<WaybillMatchWarning, number>;
    /** Різних замовлень, які мають накладну. */
    orders: number;
    /** Номери замовлень із двома й більше чинними накладними (≤ REVIEW_ORDERS_LIMIT). */
    several: string[];
    /** Замовлення, на які в кабінеті вже є накладна, а застосунок запропонував би створити ще одну. */
    risk: { total: number; orders: string[] };
    /** Останні 4 цифри номерів незіставлених накладних (≤ REVIEW_TAILS_LIMIT). */
    unmatchedTails: string[];
    shopify: ReviewShopifyOrders;
    /** Формати номерів (цифра → 9, літера → A): лише форма, без самих номерів. */
    shapes: { clientOrder: ReviewCount[]; customerNumber: ReviewCount[]; waybill: ReviewCount[]; shopifyTracking: ReviewCount[]; order: ReviewCount[] };
    /** Дати створення розглянутих накладних (найраніша / найпізніша). */
    from: string | null;
    to: string | null;
  };
  /**
   * Назва відправника, з якою Nova Post приймає накладні нашого ЄДРПОУ / ІПН: лише якщо відправник — організація, назва в
   * накладних одна, накладних не менше LEGAL_SENDER_MIN_WAYBILLS і вона не довша за LEGAL_SENDER_MAX_LENGTH; інакше null.
   */
  legalSender: { name: string; waybills: number } | null;
  /** Оплата: стан оплати накладних і хто платить за які послуги (≤ REVIEW_LIST_LIMIT рядків). */
  payments: { status: ReviewCount[]; services: { type: string; name: string | null; payer: string | null; n: number }[] };
  /** З якою умовою поставки Nova Post приймала накладні в кожну країну (≤ REVIEW_TERMS_LIMIT, за країною). */
  terms: { country: string; incoterm: string; n: number }[];
  /** Статуси відстеження зі списку накладних (onlineTracking): коди та статуси застосунку. */
  tracking: { codes: ReviewCount[]; statuses: ReviewCount[]; undocumented: string[] };
}

// ---------------------------------------------------------------------------------------------------------- допоміжні

function clean(v: string | null | undefined): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t === "" ? null : t;
}

function countAll(values: Iterable<string | null | undefined>): Map<string, number> {
  const m = new Map<string, number>();
  for (const v of values) if (v) m.set(v, (m.get(v) ?? 0) + 1);
  return m;
}

function top(m: Map<string, number>, limit = REVIEW_LIST_LIMIT): ReviewCount[] {
  return [...m.entries()]
    .map(([value, n]) => ({ value, n }))
    .sort((a, b) => b.n - a.n || a.value.localeCompare(b.value))
    .slice(0, limit);
}

/** Формати значень (valueShape) з кількістю — самі значення в результат не потрапляють. */
export function countShapes(values: Iterable<string | null | undefined>, limit = REVIEW_SHAPES_LIMIT): ReviewCount[] {
  return top(countAll([...values].map((v) => (clean(v) ? valueShape(v!) : null))), limit);
}

function verdictOf(m: Map<string, number>, ours: string | null): ReviewVerdict {
  let total = 0;
  for (const n of m.values()) total += n;
  if (total === 0) return "no_data";
  const same = ours === null ? 0 : (m.get(ours) ?? 0);
  return same === total ? "match" : same === 0 ? "differs" : "mixed";
}

/** HS-код → лише цифри, 8–10 знаків; інакше null. */
export function reviewHsCode(raw: string | null | undefined): string | null {
  const digits = (raw ?? "").replace(/[\s.]/g, "");
  return /^\d+$/.test(digits) && digits.length >= REVIEW_MIN_HS_DIGITS && digits.length <= 10 ? digits : null;
}

const digitsOnly = (v: string) => v.replace(/\D/g, "");

/** Маска приховуваного значення для показу власнику: лише хвіст (договір, ЄДРПОУ, телефон) або перша літера й домен (email). */
export type ReviewMask = "none" | "tail" | "email";

export function maskSensitive(value: string, mask: ReviewMask): string {
  const v = value.trim();
  if (mask === "none") return v.slice(0, 120);
  if (mask === "email") {
    const at = v.lastIndexOf("@");
    if (at <= 0) return "•••";
    return `${v[0]}•••${v.slice(at).toLowerCase().slice(0, 80)}`;
  }
  const alnum = v.replace(/[^0-9A-Za-z\u0400-\u04ff]/g, "");
  return alnum.length <= 4 ? "••••" : `••••${alnum.slice(-4)}`;
}
/** Телефон: порівнюються останні 9 цифр (+380 67… і 067… — той самий номер). */
const phoneKey = (v: string) => digitsOnly(v).slice(-9);
const emailKey = (v: string) => v.trim().toLowerCase();
const textKey = (v: string) => normalizeCatalogName(v).replace(/["']/g, "");
const contractKey = (v: string) => normalizeCatalogName(v).replace(/\s/g, "");

function gidNumber(gid: string | null): string | null {
  const m = gid ? /\/(\d{1,20})$/.exec(gid) : null;
  return m ? m[1]! : null;
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : Math.round((s[mid - 1]! + s[mid]!) / 2);
}

function sortedDims(l: number | null, w: number | null, h: number | null): [number, number, number] | null {
  if (!l || !w || !h) return null;
  const d = [l, w, h].sort((a, b) => b - a);
  return [d[0]!, d[1]!, d[2]!];
}

// ------------------------------------------------------------------------------------------------ зіставлення товарів

interface CatalogIndex {
  bySku: Map<string, ReviewVariant[]>;
  byVariantNumber: Map<string, ReviewVariant>;
  byProductNumber: Map<string, ReviewVariant[]>;
  byTitle: Map<string, ReviewVariant[]>;
  byId: Map<string, ReviewVariant>;
}

function push<K, V>(m: Map<K, V[]>, k: K, v: V) {
  const arr = m.get(k);
  if (arr) arr.push(v);
  else m.set(k, [v]);
}

/** Назви, під якими варіант може стояти в накладній: назва товару і «товар — варіант». */
function titleKeys(v: Pick<ReviewVariant, "productTitle" | "variantTitle">): string[] {
  const keys = [normalizeCatalogName(v.productTitle)];
  const variant = normalizeCatalogName(v.variantTitle);
  if (variant && variant !== "default title") {
    for (const sep of [" - ", " / ", " — ", " "]) keys.push(normalizeCatalogName(`${v.productTitle}${sep}${v.variantTitle}`));
    keys.push(normalizeCatalogName(`${v.productTitle} (${v.variantTitle})`));
  }
  return keys;
}

function buildIndex(variants: readonly ReviewVariant[]): CatalogIndex {
  const idx: CatalogIndex = { bySku: new Map(), byVariantNumber: new Map(), byProductNumber: new Map(), byTitle: new Map(), byId: new Map() };
  for (const v of variants) {
    idx.byId.set(v.id, v);
    if (v.sku) push(idx.bySku, normalizeCatalogName(v.sku), v);
    const vn = gidNumber(v.gid);
    if (vn) idx.byVariantNumber.set(vn, v);
    const pn = gidNumber(v.shopifyProductId);
    if (pn) push(idx.byProductNumber, pn, v);
    for (const key of titleKeys(v)) push(idx.byTitle, key, v);
  }
  return idx;
}

/** Варіанти одного товару (усі мають той самий productId) — інакше неоднозначно. */
function sameProduct(vs: readonly ReviewVariant[]): ReviewVariant[] | null {
  const unique = [...new Map(vs.map((v) => [v.id, v])).values()];
  if (unique.length === 0) return null;
  return unique.every((v) => v.productId === unique[0]!.productId) ? unique : null;
}

function matchByCustomerId(customerId: string | null, idx: CatalogIndex): ReviewVariant[] | null {
  if (!customerId) return null;
  const bySku = idx.bySku.get(normalizeCatalogName(customerId));
  if (bySku && bySku.length === 1) return bySku;
  const number = /^\d{1,20}$/.test(customerId) ? customerId : gidNumber(customerId);
  if (number) {
    const variant = idx.byVariantNumber.get(number);
    if (variant) return [variant];
    const product = idx.byProductNumber.get(number);
    if (product && product.length > 0) return product;
  }
  return null;
}

function matchByName(item: ListedInvoiceItem, order: ReviewOrder | null, idx: CatalogIndex): ReviewVariant[] | null {
  for (const raw of [item.nameEng, item.name]) {
    if (!raw) continue;
    const key = normalizeCatalogName(raw);
    // Позиції замовлення: назва товару (і «товар — варіант»), лише один варіант.
    if (order) {
      const ids = new Set<string>();
      for (const l of order.lines) {
        if (!l.variantId) continue;
        const keys = [normalizeCatalogName(l.title)];
        if (l.variantTitle) for (const sep of [" - ", " / ", " — ", " "]) keys.push(normalizeCatalogName(`${l.title}${sep}${l.variantTitle}`));
        if (keys.includes(key)) ids.add(l.variantId);
      }
      if (ids.size === 1) {
        const v = idx.byId.get([...ids][0]!);
        if (v) return [v];
      }
    }
    const byTitle = idx.byTitle.get(key);
    const product = byTitle ? sameProduct(byTitle) : null;
    if (product) return product;
  }
  return null;
}

// ------------------------------------------------------------------------------------------- нові частини результату

const byOrderNumber = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });

function ordersBlock(
  considered: readonly ListedShipment[],
  matchOf: (s: ListedShipment) => WaybillMatch,
  orderById: ReadonlyMap<string, ReviewOrder>,
  input: Pick<ReviewInput, "shopify" | "shapes" | "firstOrderAt">,
  dates: { from: string | null; to: string | null },
): NovaPostWaybillReview["orders"] {
  const matches = considered.map((s) => ({ s, m: matchOf(s) }));
  const summary = summarizeWaybillMatches(new Map(matches.map((x, i) => [String(i), x.m])));
  const matchedIds = new Set(matches.flatMap((x) => (x.m.kind === "matched" ? x.m.orderIds : [])));
  const names = (ids: Iterable<string>) => [...ids].flatMap((id) => orderById.get(id)?.orderNumber ?? []).sort(byOrderNumber);
  const risky = names([...matchedIds].filter((id) => orderById.get(id)?.needsWaybill && !orderById.get(id)?.hasAppWaybill));
  const unmatched = matches
    .filter((x) => x.m.kind === "unmatched")
    .sort((a, b) => (b.s.createdAt ?? "").localeCompare(a.s.createdAt ?? ""))
    .flatMap((x) => (x.s.number ? [x.s.number.replace(/\s/g, "").slice(-4)] : []));
  // Той самий допуск, що й у зіставленні: накладну могли створити за день до замовлення.
  const firstOrder = Date.parse(input.firstOrderAt ?? "") - MATCH_DAYS_BEFORE * 86_400_000;
  const older = matches.filter((x) => x.m.kind === "unmatched" && Date.parse(x.s.createdAt ?? "") < firstOrder).length;
  return {
    waybills: summary.waybills,
    matched: summary.matched,
    by: summary.by,
    unmatched: summary.unmatched,
    ...(Number.isNaN(firstOrder) ? {} : { older }),
    warnings: summary.warnings,
    orders: summary.orders,
    several: names(summary.ordersWithSeveral).slice(0, REVIEW_ORDERS_LIMIT),
    risk: { total: risky.length, orders: risky.slice(0, REVIEW_ORDERS_LIMIT) },
    unmatchedTails: unmatched.slice(0, REVIEW_TAILS_LIMIT),
    shopify: input.shopify,
    shapes: {
      clientOrder: countShapes(considered.map((x) => x.clientOrder)),
      customerNumber: countShapes(considered.map((x) => x.customerNumber)),
      waybill: countShapes(considered.map((x) => x.number)),
      shopifyTracking: input.shapes.shopifyTracking,
      order: input.shapes.order,
    },
    ...dates,
  };
}

/** Юридична назва, з якою Nova Post приймає накладні НАШОГО ЄДРПОУ / ІПН (порожній ourTin — відправник не організація). */
function legalSenderOf(considered: readonly ListedShipment[], ourTin: string): NovaPostWaybillReview["legalSender"] {
  const tin = digitsOnly(ourTin);
  if (tin === "") return null;
  const names = considered
    .filter((x) => digitsOnly(x.sender.companyTin ?? "") === tin)
    .flatMap((x) => clean(x.sender.companyName)?.replace(/\s+/g, " ") ?? [])
    .filter((name) => textKey(name) !== "");
  if (names.length < LEGAL_SENDER_MIN_WAYBILLS || new Set(names.map(textKey)).size !== 1) return null;
  const name = top(countAll(names), 1)[0]!.value;
  return name.length <= LEGAL_SENDER_MAX_LENGTH ? { name, waybills: names.length } : null;
}

/** Накладна з кількома однаковими послугами (кілька місць) рахується один раз. */
function paymentsOf(considered: readonly ListedShipment[]): NovaPostWaybillReview["payments"] {
  const services = new Map<string, { type: string; name: string | null; payer: string | null; n: number }>();
  for (const x of considered) {
    const unique = new Map(x.services.map((sv) => [JSON.stringify([sv.type, sv.name, sv.payerType]), sv]));
    for (const [key, sv] of unique) {
      const row = services.get(key) ?? { type: sv.type, name: sv.name, payer: sv.payerType, n: 0 };
      row.n += 1;
      services.set(key, row);
    }
  }
  return {
    status: top(countAll(considered.map((x) => x.paymentStatus))),
    services: [...services.values()]
      .sort((a, b) => b.n - a.n || a.type.localeCompare(b.type) || (a.name ?? "").localeCompare(b.name ?? ""))
      .slice(0, REVIEW_LIST_LIMIT),
  };
}

function termsOf(considered: readonly ListedShipment[]): NovaPostWaybillReview["terms"] {
  const counts = countAll(considered.map((x) => (x.invoice?.incoterm ? `${x.recipientCountry} ${x.invoice.incoterm}` : null)));
  return [...counts]
    .map(([key, n]) => ({ country: key.slice(0, 2), incoterm: key.slice(3), n }))
    .sort((a, b) => a.country.localeCompare(b.country) || b.n - a.n || a.incoterm.localeCompare(b.incoterm))
    .slice(0, REVIEW_TERMS_LIMIT);
}

// --------------------------------------------------------------------------------------------------------- головна

export function analyzeNovaPostWaybills(input: ReviewInput): NovaPostWaybillReview {
  const all = input.shipments;
  const live = all.filter((s) => !s.deleted);
  const considered = live.filter(isInternationalFromUkraine);
  const dates = considered.map((s) => s.createdAt).filter((d): d is string => d !== null).sort();

  // ----------------------------------------------------------------------------------------- накладні ↔ замовлення
  const refs = new Map(all.map((s, i) => [s, waybillRef(s, i)]));
  const matchOf = (s: ListedShipment): WaybillMatch => input.matches.get(refs.get(s)!) ?? { kind: "unmatched", reason: "no_identifier", possible: [] };
  const orderById = new Map(input.orders.map((o) => [o.id, o]));
  /** Замовлення, позиції якого показують, що в посилці: лише ОДНЕ й без застережень — від цього залежать митні дані товару. */
  const orderFor = (s: ListedShipment): ReviewOrder | null => {
    const m = matchOf(s);
    return m.kind === "matched" && m.orderIds.length === 1 && m.warnings.length === 0 ? (orderById.get(m.orderIds[0]!) ?? null) : null;
  };

  // ------------------------------------------------------------------------------------------------- налаштування
  const settingsRows: ReviewSettingRow[] = [];
  const addRow = (key: ReviewSettingKey, ours: string | null, theirs: Map<string, number>) => {
    const sensitive = SENSITIVE_KEYS.has(key);
    settingsRows.push({
      key,
      ours: sensitive ? null : ours,
      oursFilled: Boolean(ours),
      sensitive,
      theirs: top(theirs),
      verdict: verdictOf(theirs, sensitive ? "same" : ours),
    });
  };
  const s = input.settings;
  addRow("incoterm", s.incoterm, countAll(considered.map((x) => x.invoice?.incoterm)));
  // Хто сплачує мито: DDP → Sender, DAP → Recipient (для окремих країн застосунок вирішує за довідником Nova Post).
  addRow("payerFeesCustoms", s.incoterm === "DDP" ? "Sender" : "Recipient", countAll(considered.map((x) => x.invoice?.payerFeesCustoms)));
  addRow("exportReason", s.exportReason, countAll(considered.map((x) => x.invoice?.exportReason)));
  addRow("invoiceType", s.invoiceType, countAll(considered.map((x) => x.invoice?.type)));
  addRow("payerType", s.payerType, countAll(considered.map((x) => x.payerType)));
  const compare = (list: readonly ListedShipment[], ours: string, theirs: (x: ListedShipment) => string | null, key: (v: string) => string) =>
    countAll(
      list.map((x) => {
        const t = clean(theirs(x));
        if (!t) return null;
        return ours && key(ours) !== "" && key(ours) === key(t) ? "same" : "different";
      }),
    );
  /**
   * Приховане поле: «збігається / інше»; при розбіжності — значення для власника (замасковані за `mask`), згруповані за
   * ключем порівняння (найчастіше написання), щоб «ФОП Х» і «фоп х» не рахувалися різними значеннями.
   */
  const addSensitive = (
    key: ReviewSettingKey,
    ours: string,
    theirs: (x: ListedShipment) => string | null,
    keyFn: (v: string) => string,
    mask: ReviewMask,
    list: readonly ListedShipment[] = considered,
  ) => {
    addRow(key, ours, compare(list, ours, theirs, keyFn));
    const row = settingsRows[settingsRows.length - 1]!;
    if (row.verdict !== "differs" && row.verdict !== "mixed") return;
    const byKey = new Map<string, Map<string, number>>();
    for (const x of list) {
      const t = clean(theirs(x));
      if (!t || keyFn(t) === "") continue;
      const spellings = byKey.get(keyFn(t)) ?? new Map<string, number>();
      spellings.set(t, (spellings.get(t) ?? 0) + 1);
      byKey.set(keyFn(t), spellings);
    }
    const values = [...byKey.values()].map((spellings) => {
      let n = 0;
      for (const c of spellings.values()) n += c;
      return { value: maskSensitive(top(spellings, 1)[0]!.value, mask), n };
    });
    row.shown = {
      ours: clean(ours) ? maskSensitive(ours, mask) : null,
      theirs: values.sort((a, b) => b.n - a.n || a.value.localeCompare(b.value)).slice(0, REVIEW_SHOWN_LIMIT),
      distinct: byKey.size,
    };
  };
  // Договір — лише в накладних, які оплачуємо ми: номер платника «третя особа» — це договір ІНШОЇ компанії (документація:
  // «Contains the contract number if `payerType` is set to `ThirdPerson`»); він не показується й не зберігається.
  addSensitive("payerContract", s.payerContractNumber, (x) => x.payerContractNumber, contractKey, "tail", considered.filter((x) => x.payerType === s.payerType));
  const otherPayer = considered.filter((x) => x.payerType !== null && x.payerType !== s.payerType).length;
  if (otherPayer > 0) settingsRows[settingsRows.length - 1]!.otherPayer = otherPayer;
  {
    const ourId = s.senderDivision?.id ?? null;
    const theirs = countAll(considered.map((x) => x.sender.divisionId));
    // Показується номер нашого відділення, якщо id збігається; інакше id з накладної.
    const shown = new Map<string, number>();
    for (const [id, n] of theirs) shown.set(id === ourId && s.senderDivision ? s.senderDivision.number : `id ${id}`, n);
    settingsRows.push({
      key: "senderDivision",
      ours: s.senderDivision ? s.senderDivision.number : null,
      oursFilled: s.senderDivision !== null,
      sensitive: false,
      theirs: top(shown),
      verdict: verdictOf(theirs, ourId),
    });
  }
  addSensitive("senderTin", s.shipper.companyTin, (x) => x.sender.companyTin, digitsOnly, "tail");
  addSensitive("senderCompany", s.shipper.companyName, (x) => x.sender.companyName, textKey, "none");
  addSensitive("senderName", s.shipper.contactName, (x) => x.sender.name, textKey, "none");
  addSensitive("senderPhone", s.shipper.phone, (x) => x.sender.phone, phoneKey, "tail");
  addSensitive("senderEmail", s.shipper.email, (x) => x.sender.email, emailKey, "email");

  // ----------------------------------------------------------------------------------------------------- товари
  const idx = buildIndex(input.variants);
  type Line = { item: ListedInvoiceItem; order: ReviewOrder | null; itemsInShipment: number };
  const lines: Line[] = considered.flatMap((x) => {
    const order = orderFor(x);
    return x.items.map((item) => ({ item, order, itemsInShipment: x.items.length }));
  });

  const valueOf: Record<ReviewFillField, (i: ListedInvoiceItem) => string | null> = {
    hsCode: (i) => reviewHsCode(i.hsCode),
    countryOfOrigin: (i) => i.madeInCountryCode,
    customsDescription: (i) => {
      const v = clean(i.nameEng);
      return v && v.length <= REVIEW_MAX_DESCRIPTION && !CYRILLIC.test(v) ? v : null;
    },
    // Опис мовою оригіналу — лише якщо відрізняється від англійського (інакше це той самий опис).
    customsDescriptionLocal: (i) => {
      const v = clean(i.name);
      if (!v || v.length > REVIEW_MAX_DESCRIPTION) return null;
      const eng = clean(i.nameEng);
      return eng && normalizeCatalogName(eng) === normalizeCatalogName(v) ? null : v;
    },
    // Матеріал у застосунку — англійською (materialEng); без materialEng матеріал не береться (мова невідома).
    material: (i) => {
      const v = clean(i.materialEng);
      return v && v.length <= REVIEW_MAX_MATERIAL && !CYRILLIC.test(v) ? v : null;
    },
  };
  /** Ключ порівняння значень (регістр і пробіли не важливі). */
  const keyOf = (field: ReviewFillField, v: string) => (field === "hsCode" || field === "countryOfOrigin" ? v : normalizeCatalogName(v));

  // Зіставлення рядків з варіантами застосунку.
  type MatchedLine = Line & { variants: ReviewVariant[] | null; identity: string | null };
  const matched: MatchedLine[] = lines.map((l) => {
    let variants = matchByCustomerId(l.item.customerId, idx) ?? matchByName(l.item, l.order, idx);
    if (!variants && l.order && l.itemsInShipment === 1) {
      const withVariant = l.order.lines.filter((x) => x.variantId);
      const ids = new Set(withVariant.map((x) => x.variantId!));
      if (ids.size === 1 && withVariant.length === l.order.lines.length) {
        const v = idx.byId.get([...ids][0]!);
        if (v) variants = [v];
      }
    }
    // «Який це товар»: зіставлений товар застосунку → інакше customerId → інакше назва.
    const productIds = variants ? [...new Set(variants.map((v) => v.productId))] : [];
    const name = clean(l.item.nameEng) ?? clean(l.item.name);
    const identity =
      productIds.length === 1 ? `p:${productIds[0]}` : clean(l.item.customerId) ? `c:${normalizeCatalogName(l.item.customerId!)}` : name ? `n:${normalizeCatalogName(name)}` : null;
    return { ...l, variants: variants && variants.length > 0 ? variants : null, identity };
  });

  // Спільне значення всіх накладних (HS-код і країна) — лише показ і підказка: у план потрапляють тільки значення з рядків
  // ТОГО САМОГО товару. Матеріал, опис і країна іншого товару невідомі, навіть якщо в усіх накладних вони однакові.
  // Одне значення для всіх рядків, що мають поле (найчастіше написання) — і лише якщо рядки належать щонайменше двом
  // різним товарам: значення з накладних одного товару не поширюється на весь каталог.
  const single: Partial<Record<ReviewFillField, string>> = {};
  for (const field of REVIEW_COMMON_FIELDS) {
    const byKey = new Map<string, Map<string, number>>();
    const identities = new Set<string>();
    for (const l of matched) {
      const v = valueOf[field](l.item);
      if (!v) continue;
      const k = keyOf(field, v);
      const spellings = byKey.get(k) ?? new Map<string, number>();
      spellings.set(v, (spellings.get(v) ?? 0) + 1);
      byKey.set(k, spellings);
      if (l.identity) identities.add(l.identity);
    }
    if (byKey.size === 1 && identities.size >= 2) single[field] = top([...byKey.values()][0]!, 1)[0]!.value;
  }

  // Матеріал чи опис, який стоїть у рядках РІЗНИХ товарів, — це значення «для всіх товарів» з іншого застосунку, а не дані
  // товару: не заповнюється.
  const describes = new Map<string, Set<string>>();
  for (const l of matched) {
    for (const field of ["customsDescription", "customsDescriptionLocal", "material"] as const) {
      const v = valueOf[field](l.item);
      if (!v || !l.identity) continue;
      const k = `${field}:${keyOf(field, v)}`;
      describes.set(k, (describes.get(k) ?? new Set<string>()).add(l.identity));
    }
  }
  const sharedValue = (field: ReviewFillField, v: string) => (describes.get(`${field}:${keyOf(field, v)}`)?.size ?? 0) >= 2;
  /** Назва товару (і «товар — варіант») — не митний опис: у накладну вона не підставляється (customs/invoice.ts, real-data.ts). */
  const isProductTitle = (field: ReviewFillField, value: string, v: ReviewVariant) =>
    field === "customsDescription" && titleKeys(v).includes(normalizeCatalogName(value));

  // Значення, зіставлені з варіантами: ключ порівняння → написання → кількість (береться найчастіше написання).
  const observed = new Map<string, Record<ReviewFillField, Map<string, Map<string, number>>>>();
  const observedWeights = new Map<string, number[]>();
  let matchedLines = 0;
  for (const l of matched) {
    const variants = l.variants;
    if (!variants) continue;
    matchedLines += 1;
    for (const v of variants) {
      const rec =
        observed.get(v.id) ??
        ({ hsCode: new Map(), countryOfOrigin: new Map(), customsDescription: new Map(), customsDescriptionLocal: new Map(), material: new Map() } as Record<
          ReviewFillField,
          Map<string, Map<string, number>>
        >);
      for (const field of REVIEW_FILL_FIELDS) {
        const value = valueOf[field](l.item);
        if (!value) continue;
        const k = keyOf(field, value);
        const spellings = rec[field].get(k) ?? new Map<string, number>();
        spellings.set(value, (spellings.get(value) ?? 0) + 1);
        rec[field].set(k, spellings);
      }
      observed.set(v.id, rec);
    }
    // Вага одиниці — лише для рядка одного варіанта.
    if (variants.length === 1 && l.item.actualWeight && l.item.amount) {
      const arr = observedWeights.get(variants[0]!.id) ?? [];
      arr.push(Math.round(l.item.actualWeight / l.item.amount));
      observedWeights.set(variants[0]!.id, arr);
    }
  }

  const perProduct = new Map<string, MatchedLine[]>();
  for (const l of matched) {
    if (!l.variants || !l.identity?.startsWith("p:")) continue;
    const productId = l.identity.slice(2);
    perProduct.set(productId, [...(perProduct.get(productId) ?? []), l]);
  }
  const valuesOf = (ls: readonly MatchedLine[], field: ReviewFillField) => top(countAll(ls.map((l) => valueOf[field](l.item))), REVIEW_PRODUCT_VALUES);
  const byProduct: ReviewProductValues[] = [...perProduct].map(([productId, ls]) => ({
    productId,
    hsCode: valuesOf(ls, "hsCode"),
    customsDescription: valuesOf(ls, "customsDescription"),
    material: valuesOf(ls, "material"),
  }));

  const missing: ReviewProducts["missing"] = { hsCode: 0, countryOfOrigin: 0, customsDescription: 0, customsDescriptionLocal: 0, material: 0, weightGrams: 0 };
  const fill: ReviewProducts["fill"] = { hsCode: 0, countryOfOrigin: 0, customsDescription: 0, customsDescriptionLocal: 0, material: 0 };
  const conflicts: ReviewProducts["conflicts"] = { hsCode: 0, countryOfOrigin: 0, customsDescription: 0, customsDescriptionLocal: 0, material: 0 };
  const current: Record<ReviewFillField, (v: ReviewVariant) => string | null> = {
    hsCode: (v) => clean(v.hsCode),
    countryOfOrigin: (v) => clean(v.countryOfOrigin),
    customsDescription: (v) => clean(v.customsDescription),
    customsDescriptionLocal: (v) => clean(v.customsDescriptionLocal),
    material: (v) => clean(v.material),
  };
  const plan: ReviewPlanRow[] = [];
  let hsSuggested = 0;
  let weightsCompared = 0;
  let weightsDiffer = 0;
  let weightsForMissing = 0;
  for (const v of input.variants) {
    const rec = observed.get(v.id);
    const row: ReviewPlanRow | null = v.gid
      ? { shopifyVariantId: v.gid, label: [v.productTitle, v.variantTitle].filter((x) => x && x !== "Default Title").join(" / ").slice(0, 300) }
      : null;
    let fields = 0;
    for (const field of REVIEW_FILL_FIELDS) {
      if (current[field](v)) continue;
      missing[field] += 1;
      const values = rec?.[field];
      let value: string | null = null;
      if (values && values.size > 1) {
        conflicts[field] += 1;
        continue;
      }
      if (values && values.size === 1) value = top([...values.values()][0]!, 1)[0]!.value;
      else if (field === "hsCode" && single.hsCode) value = single.hsCode; // лише лічильник підказок (hsSuggested)
      if (!value || !row || sharedValue(field, value) || isProductTitle(field, value, v)) continue;
      // HS-код не заповнюється автоматично: лише рахується як підказка (код підтверджує власник).
      if (!AUTO_FILL.has(field)) {
        if (field === "hsCode") hsSuggested += 1;
        continue;
      }
      row[field as ReviewAutoFillField] = value;
      fill[field] += 1;
      fields += 1;
    }
    if (row && fields > 0) plan.push(row);
    const seen = observedWeights.get(v.id);
    if (!v.weightGrams || v.weightGrams <= 0) {
      missing.weightGrams += 1;
      if (seen && seen.length > 0) weightsForMissing += 1;
    } else if (seen && seen.length > 0) {
      weightsCompared += 1;
      if (Math.abs(median(seen) - v.weightGrams) / v.weightGrams > REVIEW_WEIGHT_TOLERANCE) weightsDiffer += 1;
    }
  }

  const products: ReviewProducts = {
    lines: lines.length,
    hsCodes: top(countAll(lines.map((l) => reviewHsCode(l.item.hsCode) ?? clean(l.item.hsCode)))),
    origins: top(countAll(lines.map((l) => l.item.madeInCountryCode))),
    materials: top(countAll(lines.map((l) => clean(l.item.materialEng)))),
    materialsLocal: top(countAll(lines.map((l) => clean(l.item.material)))),
    producers: top(countAll(lines.map((l) => clean(l.item.producerAndModel)))),
    descriptions: new Set(lines.map((l) => clean(l.item.nameEng)).filter(Boolean).map((v) => normalizeCatalogName(v!))).size,
    matchedLines,
    variants: input.variants.length,
    matchedVariants: observed.size,
    missing,
    fill,
    conflicts,
    hsSuggested,
    single,
    weights: { compared: weightsCompared, differ: weightsDiffer, observedForMissing: weightsForMissing },
    byProduct,
  };

  // ----------------------------------------------------------------------------------------------------- місця
  const parcels = considered.flatMap((x) => x.parcels);
  const sizes = new Map<string, number>();
  for (const p of parcels) {
    const d = sortedDims(p.lengthMm, p.widthMm, p.heightMm);
    if (d) sizes.set(d.join("×"), (sizes.get(d.join("×")) ?? 0) + 1);
  }
  const boxBySize = new Map<string, string>();
  for (const b of input.boxes) {
    const d = sortedDims(b.lengthMm, b.widthMm, b.heightMm);
    if (d && !boxBySize.has(d.join("×"))) boxBySize.set(d.join("×"), b.name);
  }
  const weights = parcels.map((p) => p.weightGrams).filter((w): w is number => w !== null);

  // ------------------------------------------------------------------------------------------------- відстеження
  const codes = countAll(considered.map((x) => x.trackingCode));
  const documented = new Set(NOVA_POST_DOCUMENTED_TRACKING_CODES);

  return {
    shipments: {
      read: all.length,
      considered: considered.length,
      deleted: all.length - live.length,
      domestic: live.length - considered.length,
      from: dates[0] ?? null,
      to: dates[dates.length - 1] ?? null,
      eu: considered.filter((x) => EU_COUNTRY_CODES.has(x.recipientCountry!)).length,
    },
    countries: top(countAll(considered.map((x) => x.recipientCountry)), 40),
    statuses: top(countAll(considered.map((x) => x.status))),
    services: top(countAll(considered.flatMap((x) => [...new Set(x.mainServices)]))),
    settings: settingsRows,
    products,
    plan,
    parcels: {
      count: parcels.length,
      sizes: top(sizes, 10).map((c) => ({ size: c.value, n: c.n, box: boxBySize.get(c.value) ?? null })),
      weightGrams: weights.length > 0 ? { min: Math.min(...weights), median: median(weights), max: Math.max(...weights) } : null,
      perShipment: top(countAll(considered.map((x) => (x.parcels.length >= 3 ? "3+" : String(x.parcels.length))))),
    },
    orders: ordersBlock(considered, matchOf, orderById, input, { from: dates[0] ?? null, to: dates[dates.length - 1] ?? null }),
    legalSender: legalSenderOf(considered, s.shipper.companyTin),
    payments: paymentsOf(considered),
    terms: termsOf(considered),
    tracking: {
      codes: top(codes, 20),
      statuses: top(countAll(considered.filter((x) => x.trackingCode !== null).map((x) => mapNovaPostTrackingCode(x.trackingCode)))),
      undocumented: [...codes.keys()].filter((c) => !documented.has(c)).sort(),
    },
  };
}
