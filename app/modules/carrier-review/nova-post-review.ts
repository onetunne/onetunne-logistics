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
 * - значення поля для варіанта — лише якщо в накладних воно ОДНЕ: або одне для всіх рядків усіх накладних (як HS-код,
 *   який у власника однаковий для всіх товарів, чи матеріал, заданий в іншому застосунку для кожного рядка), або одне
 *   серед рядків, однозначно зіставлених із цим варіантом (SKU / номер варіанта чи товару Shopify у customerId, назва
 *   товару, єдина позиція замовлення); кілька різних значень → «суперечність», поле не заповнюється;
 * - заповнюються лише поля, яких у застосунку немає (ні з Shopify, ні перевизначення) — наявні дані не змінюються;
 * - вага з накладних лише показується (у накладній вага позицій може бути розподіленою вагою посилки), не заповнюється;
 * - HS-код НІКОЛИ не заповнюється автоматично (рішення власника 28.12.2026: код підтверджується окремо) — лише показується,
 *   скільки варіантів мають у накладних одне значення (REVIEW_AUTO_FILL_FIELDS без hsCode);
 * - одержувач — лише країна; дані відправника — «збігається / інше», а при розбіжності — значення для власника
 *   (сторінка лише власника; договір, ЄДРПОУ, телефон і email — замасковані; у журнал і аудит не потрапляють).
 */
import type { OrderStatus } from "~/domain/order-status";
import { normalizeCatalogName } from "~/lib/catalog-name";
import { EU_COUNTRY_CODES } from "~/integrations/carriers/nova-post/mapping";
import { mapNovaPostTrackingCode, NOVA_POST_DOCUMENTED_TRACKING_CODES } from "~/integrations/carriers/nova-post/tracking-codes";
import type { ListedInvoiceItem, ListedShipment } from "~/integrations/carriers/nova-post/shipment-list";

/** HS-код для Nova Post — 8–10 цифр (mapping.ts). */
export const REVIEW_MIN_HS_DIGITS = 8;
/** Найбільші довжини полів товару застосунку (customsOverridesInputSchema). */
export const REVIEW_MAX_DESCRIPTION = 200;
export const REVIEW_MAX_MATERIAL = 50;
/** Скільки значень показувати в переліках «значення — кількість». */
export const REVIEW_LIST_LIMIT = 12;
/** Скільки номерів замовлень показувати в попередженні про дублікати. */
export const REVIEW_ORDERS_LIMIT = 30;
/** Відхилення ваги одиниці (накладна ↔ застосунок), з якого вага вважається «іншою». */
export const REVIEW_WEIGHT_TOLERANCE = 0.3;

export const REVIEW_FILL_FIELDS = ["hsCode", "countryOfOrigin", "customsDescription", "customsDescriptionLocal", "material"] as const;
export type ReviewFillField = (typeof REVIEW_FILL_FIELDS)[number];
/** Поля, які звірка може заповнити (план). HS-код — ні: його підтверджує власник (лише показується). */
export const REVIEW_AUTO_FILL_FIELDS = ["countryOfOrigin", "customsDescription", "customsDescriptionLocal", "material"] as const satisfies readonly ReviewFillField[];
export type ReviewAutoFillField = (typeof REVIEW_AUTO_FILL_FIELDS)[number];
const AUTO_FILL: ReadonlySet<ReviewFillField> = new Set(REVIEW_AUTO_FILL_FIELDS);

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

export interface ReviewOrder {
  orderNumber: string;
  /** gid://shopify/Order/… */
  shopifyOrderId: string | null;
  status: OrderStatus;
  /** У застосунку є активна накладна (creating / created / unknown). */
  hasAppWaybill: boolean;
  /** Застосунок вважає, що замовленню ще потрібна накладна (статус до накладної). */
  needsWaybill: boolean;
  lines: ReviewOrderLine[];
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
  orders: readonly ReviewOrder[];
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
}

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
  orders: {
    withClientOrder: number;
    matched: number;
    /** Замовлення, на які в кабінеті вже є накладна, а застосунок вважає, що накладна ще потрібна. */
    duplicateRisk: number;
    duplicateRiskOrders: string[];
    /** Формат номерів замовлень у clientOrder (цифра → 9, літера → A): лише форма, без самих номерів. */
    shapes: ReviewCount[];
    /** Дати створення накладних із номером замовлення (найраніша / найпізніша). */
    from: string | null;
    to: string | null;
  };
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

/** Ключі замовлення: номер без «#» і пробілів (регістр не важливий) і лише цифри. */
function orderKeys(value: string): string[] {
  const alnum = value.toLowerCase().replace(/[^0-9a-z\u0400-\u04ff]/g, "");
  const digits = digitsOnly(value);
  return [...new Set([alnum, digits].filter((k) => k.length >= 3))];
}

/** Ідентифікатори замовлення з clientOrder (може містити кілька, через кому / пробіл). */
export function clientOrderTokens(clientOrder: string | null): string[] {
  if (!clientOrder) return [];
  return [...new Set(clientOrder.split(/[\s,;|]+/).map((t) => t.trim()).filter((t) => t.length >= 3 && t.length <= 64))].slice(0, 5);
}

/** Найбільша довжина форми значення (довші обрізаються з «…»). */
export const REVIEW_SHAPE_MAX = 24;

/**
 * Форма значення без самого значення: цифра → «9», літера (латиниця / кирилиця) → «A», роздільники «#-_/.:» лишаються,
 * інше → «·». «#1234» → «#9999», «NPLV0000000000» → «AAAA9999999999». Так видно формат номера без номера.
 */
export function valueShape(value: string): string {
  const out = [...value.trim()]
    .map((c) => (/\d/.test(c) ? "9" : /[A-Za-z\u0400-\u04ff]/.test(c) ? "A" : /[#\-_/.:]/.test(c) ? c : "·"))
    .join("");
  return out.length > REVIEW_SHAPE_MAX ? `${out.slice(0, REVIEW_SHAPE_MAX)}…` : out;
}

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

function buildIndex(variants: readonly ReviewVariant[]): CatalogIndex {
  const idx: CatalogIndex = { bySku: new Map(), byVariantNumber: new Map(), byProductNumber: new Map(), byTitle: new Map(), byId: new Map() };
  for (const v of variants) {
    idx.byId.set(v.id, v);
    if (v.sku) push(idx.bySku, normalizeCatalogName(v.sku), v);
    const vn = gidNumber(v.gid);
    if (vn) idx.byVariantNumber.set(vn, v);
    const pn = gidNumber(v.shopifyProductId);
    if (pn) push(idx.byProductNumber, pn, v);
    const product = normalizeCatalogName(v.productTitle);
    push(idx.byTitle, product, v);
    const variant = normalizeCatalogName(v.variantTitle);
    if (variant && variant !== "default title") {
      for (const sep of [" - ", " / ", " — ", " "]) push(idx.byTitle, normalizeCatalogName(`${v.productTitle}${sep}${v.variantTitle}`), v);
      push(idx.byTitle, normalizeCatalogName(`${v.productTitle} (${v.variantTitle})`), v);
    }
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

// --------------------------------------------------------------------------------------------------------- головна

export function analyzeNovaPostWaybills(input: ReviewInput): NovaPostWaybillReview {
  const all = input.shipments;
  const live = all.filter((s) => !s.deleted);
  const considered = live.filter((s) => s.recipientCountry !== null && s.recipientCountry !== "UA" && (s.sender.countryCode ?? "UA") === "UA");
  const dates = considered.map((s) => s.createdAt).filter((d): d is string => d !== null).sort();

  // -------------------------------------------------------------------------------------- замовлення (clientOrder)
  const orderIndex = new Map<string, ReviewOrder[]>();
  for (const o of input.orders) {
    const keys = new Set([...orderKeys(o.orderNumber), ...(gidNumber(o.shopifyOrderId) ? [gidNumber(o.shopifyOrderId)!] : [])]);
    for (const k of keys) push(orderIndex, k, o);
  }
  const orderFor = (s: ListedShipment): ReviewOrder | null => {
    const found = new Map<string, ReviewOrder>();
    for (const token of clientOrderTokens(s.clientOrder)) {
      for (const k of orderKeys(token)) for (const o of orderIndex.get(k) ?? []) found.set(o.orderNumber, o);
    }
    return found.size === 1 ? [...found.values()][0]! : null;
  };
  const shipmentOrders = new Map<ListedShipment, ReviewOrder | null>(considered.map((s) => [s, orderFor(s)]));
  const matchedOrders = new Map<string, ReviewOrder>();
  for (const o of shipmentOrders.values()) if (o) matchedOrders.set(o.orderNumber, o);
  const risky = [...matchedOrders.values()].filter((o) => o.needsWaybill && !o.hasAppWaybill).map((o) => o.orderNumber).sort();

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
  // payerFeesCustoms — лише для напрямку UA → ЄС (документація); DDP → Sender, DAP → Recipient.
  addRow(
    "payerFeesCustoms",
    s.incoterm === "DDP" ? "Sender" : "Recipient",
    countAll(considered.filter((x) => EU_COUNTRY_CODES.has(x.recipientCountry!)).map((x) => x.invoice?.payerFeesCustoms)),
  );
  addRow("exportReason", s.exportReason, countAll(considered.map((x) => x.invoice?.exportReason)));
  addRow("invoiceType", s.invoiceType, countAll(considered.map((x) => x.invoice?.type)));
  addRow("payerType", s.payerType, countAll(considered.map((x) => x.payerType)));
  const compare = (ours: string, theirs: (x: ListedShipment) => string | null, key: (v: string) => string) =>
    countAll(
      considered.map((x) => {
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
  ) => {
    addRow(key, ours, compare(ours, theirs, keyFn));
    const row = settingsRows[settingsRows.length - 1]!;
    if (row.verdict !== "differs" && row.verdict !== "mixed") return;
    const byKey = new Map<string, Map<string, number>>();
    for (const x of considered) {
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
  addSensitive("payerContract", s.payerContractNumber, (x) => x.payerContractNumber, contractKey, "tail");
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
  const lines: Line[] = considered.flatMap((x) => x.items.map((item) => ({ item, order: shipmentOrders.get(x) ?? null, itemsInShipment: x.items.length })));

  const valueOf: Record<ReviewFillField, (i: ListedInvoiceItem) => string | null> = {
    hsCode: (i) => reviewHsCode(i.hsCode),
    countryOfOrigin: (i) => i.madeInCountryCode,
    customsDescription: (i) => {
      const v = clean(i.nameEng);
      return v && v.length <= REVIEW_MAX_DESCRIPTION ? v : null;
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
      return v && v.length <= REVIEW_MAX_MATERIAL ? v : null;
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

  // Одне значення для всіх рядків, що мають поле (найчастіше написання) — і лише якщо рядки належать щонайменше двом
  // різним товарам: значення з накладних одного товару не поширюється на весь каталог.
  const single: Partial<Record<ReviewFillField, string>> = {};
  for (const field of REVIEW_FILL_FIELDS) {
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
      else if (single[field]) value = single[field]!;
      if (!value || !row) continue;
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
  const withOrder = considered.filter((x) => clientOrderTokens(x.clientOrder).length > 0);
  const withOrderDates = withOrder.map((x) => x.createdAt).filter((d): d is string => d !== null).sort();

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
    orders: {
      withClientOrder: withOrder.length,
      matched: matchedOrders.size,
      duplicateRisk: risky.length,
      duplicateRiskOrders: risky.slice(0, REVIEW_ORDERS_LIMIT),
      shapes: top(countAll(withOrder.flatMap((x) => clientOrderTokens(x.clientOrder).map(valueShape))), 5),
      from: withOrderDates[0] ?? null,
      to: withOrderDates[withOrderDates.length - 1] ?? null,
    },
    tracking: {
      codes: top(codes, 20),
      statuses: top(countAll(considered.filter((x) => x.trackingCode !== null).map((x) => mapNovaPostTrackingCode(x.trackingCode)))),
      undocumented: [...codes.keys()].filter((c) => !documented.has(c)).sort(),
    },
  };
}

// ------------------------------------------------------------------------------------------------------ висновки

/**
 * Висновок про відстеження простими словами (за перевіркою й пробними запитами звірки):
 * - ok — відстеження повернуло статуси; no_numbers — немає номерів для перевірки; error — помилка запиту;
 * - ids_work — FullTracking знаходить накладні за id, а за номером — ні;
 * - world_works — знаходить FullTracking на ендпоінті «для всіх напрямків» (api.novapost.com), а на українському — ні;
 * - history_works — знаходить лише коротке відстеження (BasicTracking);
 * - format_mismatch — відстеження відповідає (200), але номери у відповіді іншого формату, ніж запитані;
 * - list_only — накладні знаходить лише список (GET /shipments), методи відстеження — ні;
 * - not_found — жоден запит не знайшов накладних.
 */
export const TRACKING_DIAGNOSES = ["ok", "no_numbers", "error", "ids_work", "world_works", "history_works", "format_mismatch", "list_only", "not_found"] as const;
export type TrackingDiagnosis = (typeof TRACKING_DIAGNOSES)[number];

export interface TrackingDiagnosisInput {
  requested: number;
  returned: number;
  error: string | null;
  requestedShapes: readonly ReviewCount[];
  probes: readonly { kind: string; status: number | null; found: number; shapes: readonly ReviewCount[] }[];
}

export function trackingDiagnosis(t: TrackingDiagnosisInput): TrackingDiagnosis {
  if (t.requested === 0) return "no_numbers";
  if (t.returned > 0) return "ok";
  if (t.error) return "error";
  const found = (kind: string) => t.probes.some((p) => p.kind === kind && p.found > 0);
  if (found("tracking_ids")) return "ids_work";
  if (found("tracking_world")) return "world_works";
  if (found("tracking_history")) return "history_works";
  const requested = new Set(t.requestedShapes.map((s) => s.value));
  const mismatch = t.probes.some(
    (p) => p.kind.startsWith("tracking") && p.status === 200 && p.shapes.length > 0 && p.shapes.every((s) => !requested.has(s.value)),
  );
  if (mismatch) return "format_mismatch";
  if (found("list_numbers")) return "list_only";
  return "not_found";
}

/**
 * Висновок про зіставлення накладних із замовленнями (clientOrder ↔ замовлення застосунку):
 * - matched — є зіставлення; no_client_order — у накладних немає номера замовлення; no_app_orders — у застосунку немає
 *   замовлень;
 * - older_than_app_orders — усі накладні з номером замовлення старші за найраніше замовлення застосунку (імпорт замовлень
 *   почався пізніше) — зіставити неможливо, це не помилка;
 * - formats_differ — довжина номера в накладних (найдовша група цифр) не збігається з жодним форматом застосунку
 *   (10–20 цифр — id замовлення Shopify, з ним застосунок теж звіряє);
 * - not_found — формати й дати сумісні, але номерів не знайдено.
 */
export const ORDER_MATCH_DIAGNOSES = ["matched", "no_client_order", "no_app_orders", "older_than_app_orders", "formats_differ", "not_found"] as const;
export type OrderMatchDiagnosis = (typeof ORDER_MATCH_DIAGNOSES)[number];

/** Найдовша група «9» у формі значення: «#9999» → 4. */
function longestDigitRun(shape: string): number {
  let best = 0;
  for (const m of shape.matchAll(/9+/g)) best = Math.max(best, m[0].length);
  return best;
}

/** Формат номера: 10–20 цифр — «id» (id замовлення Shopify), коротший — довжина групи цифр. */
function numberFormats(shapes: readonly ReviewCount[]): Set<string> {
  const out = new Set<string>();
  for (const s of shapes) {
    const n = longestDigitRun(s.value);
    if (n >= 10) out.add("id");
    else if (n >= 3) out.add(String(n));
  }
  return out;
}

const dayOf = (v: string | null) => (v && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);

export function orderMatchDiagnosis(
  o: { withClientOrder: number; matched: number; shapes: readonly ReviewCount[]; from: string | null; to: string | null },
  app: { total: number; from: string | null; to: string | null; shapes: readonly ReviewCount[] },
): OrderMatchDiagnosis {
  if (o.withClientOrder === 0) return "no_client_order";
  if (o.matched > 0) return "matched";
  if (app.total === 0) return "no_app_orders";
  const waybillsTo = dayOf(o.to);
  const ordersFrom = dayOf(app.from);
  if (waybillsTo && ordersFrom && waybillsTo < ordersFrom) return "older_than_app_orders";
  const theirs = numberFormats(o.shapes);
  const ours = numberFormats(app.shapes);
  ours.add("id");
  if (theirs.size > 0 && ![...theirs].some((f) => ours.has(f))) return "formats_differ";
  return "not_found";
}
