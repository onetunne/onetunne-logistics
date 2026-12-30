/**
 * Чисте зіставлення даних Nova Post API v1.0 (без мережі й побічних ефектів).
 *
 * - CreateShipmentRequest → тіло POST /shipments (міжнародне відправлення з України);
 * - тіло помилки перевізника → CarrierErrorDetail[] з полями нашої моделі (FieldPath);
 * - відповіді розрахунку (POST /shipments/calculations) → RateQuote[];
 * - відповідь FullTracking (GET /shipments/tracking) → TrackingSnapshot[] (і деталі одного номера: пов'язані
 *   відправлення createdOnTheBasis, причини недоставки undeliveryReasons);
 * - параметри друку (GET /shipments/print).
 *
 * Джерело фактів: https://api-portal.novapost.com/methods/methods/shipments/create-shipments/cross-border-shipments-from-ukraine.md
 * (таблиця полів + OpenAPI), …/shipments.md, …/print-documents/*.md, …/tracking-shipment.md, …/delivery-cost.md.
 * У OpenAPI деякі назви полів мають «*» (позначка обов'язковості, напр. `payerType*`) — на дроті назва без «*».
 *
 * Персональні дані НЕ обрізаються мовчки: якщо значення довше за документований ліміт — помилка "rejected"
 * з полем нашої моделі, щоб менеджер виправив дані. Тексти помилок не містять самих значень.
 */
import { fromMinor, isDecimalString, toMinor } from "~/lib/money";
import { mapNovaPostTrackingCode, novaPostConfirmsHandover, novaPostMarker } from "./tracking-codes";
import {
  CarrierError,
  type CarrierAddress,
  type CarrierDocumentKind,
  type CarrierErrorDetail,
  type CarrierParty,
  type CarrierReportedCost,
  type CreateShipmentRequest,
  type CreatedShipment,
  type CustomsDeclaration,
  type CustomsItem,
  type ExportReason,
  type Incoterm,
  type Money,
  type RateQuote,
  type TrackingEvent,
  type TrackingRelatedShipment,
  type TrackingSnapshot,
  type TrackingUndeliveryReason,
} from "../types";

export const NOVA_POST_CODE = "nova_post";

/** Документовані значення deliveryType для POST /shipments і deliveryTypes для розрахунку. */
export const NOVA_POST_DELIVERY_TYPES = ["standard", "economy", "express"] as const;
export type NovaPostDeliveryType = (typeof NOVA_POST_DELIVERY_TYPES)[number];
export const isNovaPostDeliveryType = (v: string): v is NovaPostDeliveryType => (NOVA_POST_DELIVERY_TYPES as readonly string[]).includes(v);

export type NovaPostPayerType = "Sender" | "Recipient" | "ThirdPerson";

/** Країни ЄС (ISO 3166-1 alpha-2) — для полів, які документація дозволяє лише для напрямку UA → ЄС. */
export const EU_COUNTRY_CODES: ReadonlySet<string> = new Set([
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU",
  "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
]);

const EXPORT_REASONS: Record<ExportReason, "ForPersonalPurposes" | "Selling" | "Repair" | "Return" | "Other"> = {
  sale: "Selling",
  personal: "ForPersonalPurposes",
  repair: "Repair",
  return: "Return",
  other: "Other",
};

/** Причина експорту застосунку → значення Nova Post (invoice.exportReason). */
export function novaPostExportReason(reason: ExportReason): (typeof EXPORT_REASONS)[ExportReason] {
  return EXPORT_REASONS[reason];
}

/** Тип інвойсу застосунку → значення Nova Post (invoice.type). */
export function novaPostInvoiceType(type: "commercial" | "proforma"): "Invoice" | "ProformaInvoice" {
  return type === "proforma" ? "ProformaInvoice" : "Invoice";
}

/** Ліміт IOSS (ЄС): посилки з внутрішньою вартістю до 150 EUR. */
const IOSS_MAX_EUR_MINOR = 15000n;
/** Макс. значення сум у інвойсі (документація: Max 9999999.99). */
const INVOICE_MAX_MINOR = 999999999n;
/** Макс. габарит, мм (помилка API: «must be less than or equal to 32767»). */
const MAX_DIMENSION_MM = 32767;
/** addressParts.region обов'язковий, якщо країна відправника АБО одержувача — США, Ірландія чи Канада. */
const REGION_REQUIRED_COUNTRIES: ReadonlySet<string> = new Set(["US", "IE", "CA"]);
/**
 * recipient.registrationAddressRecipient (адреса реєстрації одержувача) обов'язковий для країн з особливими
 * митними вимогами — документація називає Німеччину, Словаччину, Угорщину й Францію («such as» — перелік може бути неповним).
 */
export const REGISTRATION_ADDRESS_COUNTRIES: ReadonlySet<string> = new Set(["DE", "SK", "HU", "FR"]);
/** hsCode: рівно 10 цифр, якщо країна відправника або одержувача — Молдова чи Канада; інакше 8–10 цифр. */
const HS_CODE_10_DIGIT_COUNTRIES: ReadonlySet<string> = new Set(["MD", "CA"]);
/** Коди, для яких документація вимагає measurementCode = kg, кількість ≤ 10 і лише один такий товар в інвойсі. */
const HS_CODES_MEASURED_IN_KG = ["210690", "630900"] as const;

// --- Типи тіла запиту POST /shipments ---

export interface NovaPostAddressParts {
  city?: string;
  region?: string;
  street?: string;
  building?: string;
  postCode?: string;
  note?: string;
}

/** recipient.registrationAddressRecipient: увага — індекс тут `zipCode`, а не `postCode`. */
export interface NovaPostRegistrationAddress {
  city?: string;
  street?: string;
  zipCode?: string;
  building?: string;
  apartment?: string;
  state?: string;
}

export interface NovaPostPartyBody {
  name?: string;
  phone?: string;
  email?: string;
  companyName?: string;
  companyTin?: string;
  eoriCode?: string;
  ioss?: string;
  countryCode?: string;
  /** Ідентифікатор відділення з довідника (GET /divisions → items[].id). */
  divisionId?: number;
  divisionNumber?: string;
  addressParts?: NovaPostAddressParts;
  registrationAddressRecipient?: NovaPostRegistrationAddress;
}

export interface NovaPostParcelBody {
  rowNumber: number;
  cargoCategory: "parcel";
  parcelDescription: string;
  insuranceCost: number;
  insuranceCurrencyCode?: string;
  length: number;
  width: number;
  height: number;
  actualWeight: number;
}

export interface NovaPostInvoiceItemBody {
  customerId?: string;
  hsCode?: string;
  name?: string;
  nameEng?: string;
  material?: string;
  materialEng?: string;
  madeInCountryCode?: string;
  producerAndModel?: string;
  actualWeight: number;
  measurementCode: string;
  amount: number;
  cost: number;
  /** Митниця ЄС з 01.11.2026 (чек-лист Nova Post): номер товару продавця (C127), до 50 символів. */
  mPid?: string;
  /** Номер товару виробника / постачальника (C128), до 50 символів. */
  nsPid?: string;
  /** GTIN / EAN (C129), до 30 символів — лише якщо існує. */
  sPid?: string;
}

export interface NovaPostInvoiceBody {
  customerNumber?: string;
  customerCreatedAt?: string;
  type: "Invoice" | "ProformaInvoice";
  incoterm: Incoterm;
  exportReason: (typeof EXPORT_REASONS)[ExportReason];
  cost: number;
  currency?: string;
  payerFeesCustoms?: "Sender" | "Recipient";
  items: NovaPostInvoiceItemBody[];
}

export interface NovaPostCreateShipmentBody {
  status: "ReadyToShip";
  clientOrder: string;
  note: string;
  deliveryType?: NovaPostDeliveryType;
  payerType: NovaPostPayerType;
  payerContractNumber?: string;
  parcels: NovaPostParcelBody[];
  sender: NovaPostPartyBody;
  recipient: NovaPostPartyBody;
  invoice?: NovaPostInvoiceBody;
}

/** Параметри Nova Post з налаштувань, потрібні для створення накладної. */
export interface NovaPostShipmentSettings {
  payerType: NovaPostPayerType;
  payerContractNumber: string;
  /** "" — тариф визначає перевізник. */
  deliveryType: string;
}

// --- Відповіді API (лише поля, які ми читаємо; усі необов'язкові — схема не має required) ---

export interface NovaPostCreatedResponse {
  id?: string | number | null;
  number?: string | null;
  status?: string | null;
  createdAt?: string | null;
  deletedAt?: string | null;
  /**
   * Етап 6 (WP5): «Total cost calculated for the delivery services…» відповіді 201 POST /shipments (docs/stage6-design.md
   * §7.1) — БЕЗ валюти. Лише прогноз («Розрахунок перевізника, не рахунок»); остаточність і ПДВ не документовані.
   */
  cost?: number | string | null;
}

export interface NovaPostShipmentListItem {
  id?: string | number | null;
  number?: string | null;
  clientOrder?: string | null;
  status?: string | null;
  createdAt?: string | null;
  deletedAt?: string | null;
}

export interface NovaPostShipmentList {
  current_page?: number;
  last_page?: number;
  per_page?: number;
  total?: number;
  items?: NovaPostShipmentListItem[] | null;
}

export interface NovaPostCalculationService {
  cost?: number | string | null;
  price?: number | string | null;
  discount?: number | string | null;
  deliveryType?: string | null;
  deliveryTypeName?: string | null;
  serviceName?: string | null;
  recipientPayerFeesCustomsCost?: number | string | null;
  senderPayerFeesCustomsCost?: number | string | null;
  /** Валюта сум рядка (в офіційному прикладі відповіді — "UAH"). */
  currencyCode?: string | null;
}

export interface NovaPostCalculationResult {
  scheduledDeliveryDate?: string | null;
  services?: NovaPostCalculationService[] | null;
}

export interface NovaPostTrackRecord {
  number?: string | null;
  date?: string | null;
  event?: string | null;
  eventName?: string | null;
  eventStatus?: string | null;
  countryCode?: string | null;
  code?: string | number | null;
  settlementName?: string | null;
  divisionName?: string | null;
}

export interface NovaPostCurrentStatus {
  number?: string | null;
  statusCode?: string | number | null;
  status?: string | null;
  statusDate?: string | null;
}

/** Причина недоставки (FullTracking з withUndeliveryReason=true). */
export interface NovaPostUndeliveryReason {
  reasonName?: string | null;
  reasonDate?: string | null;
  reasonId?: string | null;
  subtypeOfReasonId?: string | null;
  subtypeOfReasonName?: string | null;
}

/** Відправлення, створене на основі цього (FullTracking з withCreatedOnTheBasis=true); номера батьківського немає. */
export interface NovaPostCreatedOnTheBasis {
  number?: string | null;
  type?: string | null;
  createdDate?: string | null;
}

export interface NovaPostFullTracking {
  currentStatus?: NovaPostCurrentStatus[] | null;
  /** Усі записи руху (зокрема пов'язаних відправлень — зі своїм `number`), з Passed / Now / Future. */
  detailsTracking?: NovaPostTrackRecord[] | null;
  /** Похідний від detailsTracking: без Future, з послідовних записів з однаковим кодом лишається перший. */
  historyOnlineTracking?: NovaPostTrackRecord[] | null;
  undeliveryReasons?: NovaPostUndeliveryReason[] | null;
  createdOnTheBasis?: NovaPostCreatedOnTheBasis[] | null;
}

// --- Допоміжне ---

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Видаляє ключі зі значенням undefined (чисте JSON-тіло без «порожніх» полів). */
function compact<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

/** Довжина в символах (кодових точках), як рахує валідація перевізника (mb_strlen), а не в UTF-16. */
const charLength = (s: string) => [...s].length;

class RequestProblems {
  readonly details: CarrierErrorDetail[] = [];

  add(path: string, message: string): void {
    const field = mapNovaPostErrorField(path);
    this.details.push({ ...(field ? { field } : {}), carrierCode: path, message: `${path}: ${message}` });
  }
}

interface TextRule {
  required?: boolean;
  /** Пояснення для менеджера замість «required» (що саме заповнити). */
  requiredMessage?: string;
  max?: number;
  min?: number;
  pattern?: RegExp;
}

/**
 * З 14 грудня 2026 Nova Post не приймає в текстових полях «The `<` and `>` characters; HTML tags and markup; Encoded HTML
 * constructs; Invalid control characters» (changelog «Updated Validation Rules for Shipment Creation and Update»). Правило
 * щодо `&` там «currently being clarified» — сам знак лишається дозволеним. Значення не виправляємо: що писати замість
 * нього, вирішує людина.
 */
function forbiddenContent(value: string): string | null {
  if (/[<>]/.test(value)) return 'Nova Post does not accept the characters "<" and ">": remove them';
  // eslint-disable-next-line no-control-regex -- саме керівні символи й шукаємо
  if (/[\u0000-\u001F\u007F-\u009F]/.test(value)) return "contains a line break or another invisible control character: retype this field";
  if (/&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]{1,30});/i.test(value)) return "contains an HTML code (like &amp;): write the character itself";
  return null;
}

/** Обрізає пробіли по краях; порожнє → undefined. Порушення лімітів → проблема (значення НЕ обрізається). */
function text(value: string | null | undefined, path: string, problems: RequestProblems, rule: TextRule = {}): string | undefined {
  const v = (value ?? "").trim();
  if (!v) {
    if (rule.required) problems.add(path, rule.requiredMessage ?? "required");
    return undefined;
  }
  const len = charLength(v);
  if (rule.max !== undefined && len > rule.max) problems.add(path, `longer than ${rule.max} characters (${len}); shorten it`);
  if (rule.min !== undefined && len < rule.min) problems.add(path, `shorter than ${rule.min} characters`);
  if (rule.pattern && !rule.pattern.test(v)) problems.add(path, "invalid format");
  const forbidden = forbiddenContent(v);
  if (forbidden) problems.add(path, forbidden);
  return v;
}

/** Десятковий рядок грошей → число для JSON (точне: через мінорні одиниці BigInt). */
function moneyNumber(amount: string, path: string, problems: RequestProblems, opts: { positive?: boolean } = {}): number {
  if (!isDecimalString(amount)) {
    problems.add(path, "invalid amount");
    return 0;
  }
  const minor = toMinor(amount);
  if (minor < 0n || (opts.positive && minor === 0n)) problems.add(path, opts.positive ? "must be greater than 0" : "must not be negative");
  if (minor > INVOICE_MAX_MINOR) problems.add(path, "must not exceed 9999999.99");
  return Number(fromMinor(minor));
}

/** Документація: точність ваги 10 г, менші значення перевізник округлює ВНИЗ. Округлюємо вгору самі, щоб не занижувати. */
export const ceilTo10Grams = (grams: number) => Math.ceil(grams / 10) * 10;

/**
 * Розподіл загальної ваги посилок між товарами інвойсу (кроком 10 г).
 * Документація (invoice.items[].actualWeight): сума ваг товарів має ТОЧНО дорівнювати сумі parcels[].actualWeight,
 * інакше помилка валідації. Вага посилки включає пакування, тому кожен товар отримує частку пакування
 * пропорційно своїй вазі нетто (метод найбільших залишків), але не менше 10 г.
 * Немає ваг нетто → рівними частками. Повертає null, якщо загальної ваги не вистачає на 10 г на товар.
 */
export function allocateItemWeights(totalGrams: number, netWeights: readonly number[]): number[] | null {
  const n = netWeights.length;
  if (n === 0) return [];
  const units = BigInt(Math.floor(totalGrams / 10));
  if (units < BigInt(n)) return null;
  const clean = netWeights.map((w) => (Number.isFinite(w) && w > 0 ? BigInt(Math.round(w)) : 0n));
  const sum = clean.reduce((a, b) => a + b, 0n);
  const basis = sum > 0n ? clean : clean.map(() => 1n);
  const basisSum = sum > 0n ? sum : BigInt(n);
  const rest = units - BigInt(n); // по 1 одиниці (10 г) кожному товару гарантовано
  const base = basis.map((w) => (rest * w) / basisSum);
  const remainders = basis.map((w, i) => ({ i, r: (rest * w) % basisSum }));
  let left = rest - base.reduce((a, b) => a + b, 0n);
  remainders.sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1));
  const result = base.map((b) => b + 1n);
  for (const { i } of remainders) {
    if (left <= 0n) break;
    result[i] = result[i]! + 1n;
    left -= 1n;
  }
  return result.map((u) => Number(u) * 10);
}

/** Розподіл суми (мінорні одиниці) між N посилками: рівні частки, залишок — першим. */
function splitMinor(total: bigint, n: number): bigint[] {
  const count = BigInt(n);
  const per = total / count;
  const rem = total % count;
  return Array.from({ length: n }, (_, i) => per + (BigInt(i) < rem ? 1n : 0n));
}

function truncateChars(s: string, max: number): string {
  const chars = [...s];
  return chars.length <= max ? s : `${chars.slice(0, max - 1).join("")}…`;
}

/** parcels[].parcelDescription: «Constraints: Max 90 chars» (сторінка «Cross-border shipments from Ukraine», OpenAPI maxLength 90). */
export const PARCEL_DESCRIPTION_MAX = 90;

/**
 * Короткий англійський опис вмісту (згенерований нами з митних описів, не персональні дані — тому його можна скоротити).
 * Не довше за 90 символів: повні назви товарів, що вміщуються, і «etc.», якщо решта не вмістилася; одну задовгу назву
 * обрізаємо. Повний перелік товарів — у митних позиціях інвойсу.
 */
export function describeContents(items: readonly CustomsItem[]): string {
  const names = [...new Set(items.map((i) => i.description.trim()).filter(Boolean))];
  // parcelDescription обов'язковий; якщо товарів немає (внутрішнє відправлення без митних даних) — загальний опис.
  if (names.length === 0) return "Goods";
  const all = names.join(", ");
  if ([...all].length <= PARCEL_DESCRIPTION_MAX) return all;
  const suffix = ", etc.";
  let fitted = "";
  for (const name of names) {
    const next = fitted ? `${fitted}, ${name}` : name;
    if ([...next].length + suffix.length > PARCEL_DESCRIPTION_MAX) break;
    fitted = next;
  }
  return fitted ? `${fitted}${suffix}` : truncateChars(names[0]!, PARCEL_DESCRIPTION_MAX);
}

function cmToMm(cm: number | null, path: string, problems: RequestProblems): number {
  if (cm === null || !Number.isFinite(cm) || cm <= 0) {
    problems.add(path, "parcel dimensions are required");
    return 0;
  }
  const mm = Math.max(1, Math.round(cm * 10));
  if (mm > MAX_DIMENSION_MM) problems.add(path, `must not exceed ${MAX_DIMENSION_MM} mm`);
  return mm;
}

/** Дата інвойсу YYYY-MM-DD → формат документації `Y-m-d\TH:i:s.u\Z` (6 знаків мікросекунд). */
function invoiceDateTime(date: string, problems: RequestProblems): string | undefined {
  const d = date.trim();
  if (!/^20\d{2}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(`${d}T00:00:00Z`))) {
    problems.add("invoice.customerCreatedAt", "invoice date must be YYYY-MM-DD");
    return undefined;
  }
  return `${d}T00:00:00.000000Z`;
}

const BUILDING_REQUIRED =
  'house/building number is required as a separate field: write address line 1 as "High Street 12" or "12 High Street" and the flat in address line 2';

const NOTE_MAX = 100;
const noteTooLong = (length: number) =>
  `the flat from address line 1 and address line 2 together are longer than ${NOTE_MAX} characters (${length}): shorten address line 2`;

/** Слова й числа поля без регістру та розділових знаків — «Hauptstr. 12» і «hauptstr 12» однакові. */
const addressTokens = (value: string | null | undefined): string[] => (value ?? "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Чи складається рядок лише з цілих інших полів адреси (кожне — не більше одного разу, у будь-якому порядку). */
function consistsOf(tokens: readonly string[], fields: readonly (readonly string[])[]): boolean {
  if (tokens.length === 0) return true;
  return fields.some(
    (f, i) => f.length > 0 && f.every((t, k) => tokens[k] === t) && consistsOf(tokens.slice(f.length), fields.filter((_, j) => j !== i)),
  );
}

/**
 * Примітка (рядок адреси 2) лише повторює інші поля. Документація (recipient.addressParts): «The values in the nested address
 * fields must not duplicate each other. Providing the same address information in multiple inner fields will result in an
 * error.» Повтор вулиці, міста, області, індексу чи квартири з рядка 1 нічого не додає — не надсилаємо. А самий номер будинку
 * може бути номером квартири ("ambiguous") — він іде в примітку з позначкою.
 */
function noteRepeats(address: CarrierAddress, street: string | null | undefined, building: string, unit: string): "repeated" | "ambiguous" | null {
  const note = addressTokens(address.address2);
  if (note.length === 0) return null;
  const streetTokens = addressTokens(street);
  const buildingTokens = addressTokens(building);
  const unitTokens = addressTokens(unit);
  // «Flat 3» уже є в рядку 1. Саме число — ні: «3» поруч із «3. OG» може бути номером дверей (примітка одна, повтор не шкодить).
  const bareNumber = note.every((t) => /^\d+$/.test(t));
  if (!bareNumber && unitTokens.some((_, i) => note.every((t, k) => unitTokens[i + k] === t))) return "repeated";
  if (buildingTokens.length > 0 && note.join(" ") === buildingTokens.join(" ")) return "ambiguous";
  const fields = [
    [...streetTokens, ...buildingTokens],
    [...buildingTokens, ...streetTokens],
    streetTokens,
    unitTokens,
    addressTokens(address.city),
    addressTokens(address.province),
    addressTokens(address.postalCode),
  ];
  return consistsOf(note, fields) ? "repeated" : null;
}

/**
 * Квартира, поверх чи назва будинку з рядка адреси 1 («Flat 3, 12 High Street»). Не надсилаємо лише повтор міста, області чи
 * індексу («Hauptstr. 5, Berlin») — інакше перевізник відмовить через однакові значення.
 */
function unitOf(address: CarrierAddress): string {
  const placeFields = [addressTokens(address.city), addressTokens(address.province), addressTokens(address.postalCode)];
  return consistsOf(addressTokens(address.unit), placeFields) ? "" : (address.unit ?? "").trim();
}

interface AddressRules {
  /** Країна відправника або одержувача — US/IE/CA (документація: region обов'язковий). */
  regionRequired: boolean;
}

/**
 * Адреса без відділення. Документація (рядки addressParts.*): city, street, postCode і building обов'язкові, якщо
 * немає divisionNumber/divisionID; значення вкладених полів не повинні дублювати одне одного — тому вулиця й номер
 * будинку передаються ЛИШЕ окремо (CarrierAddress.street/building, однозначне розділення address1). Не розділено →
 * помилка до запиту (поле address1), а не address1 у двох полях.
 */
function addressParts(address: CarrierAddress, path: string, problems: RequestProblems, rules: AddressRules): NovaPostAddressParts {
  const country = (address.countryCode ?? "").trim().toUpperCase();
  const building = (address.building ?? "").trim();
  const street = building ? address.street?.trim() || address.address1 : address.address1;
  const unit = building ? unitOf(address) : "";
  const repeats = noteRepeats(address, street, building, unit);
  // Квартира стоїть першою і не скорочується: якщо разом із рядком 2 задовго, людина скорочує рядок 2.
  // Саме число, що дорівнює номеру будинку, може бути й номером квартири: передаємо його як є, з позначкою, звідки воно, —
  // кур'єр бачить слова покупця, а значення полів не однакові (однакові Nova Post відхиляє).
  const written = (address.address2 ?? "").trim();
  const line2 = repeats === null ? written : repeats === "ambiguous" ? `Address line 2: ${written}` : "";
  const note = [unit, line2].filter(Boolean).join(", ");
  const tooLong = unit !== "" && line2 !== "" && charLength(note) > NOTE_MAX;
  if (tooLong) problems.add(`${path}.note`, noteTooLong(charLength(note)));
  return compact({
    city: text(address.city, `${path}.city`, problems, { required: true, max: 100 }),
    region: text(address.province, `${path}.region`, problems, {
      required: rules.regionRequired,
      requiredMessage: "region/state is required for shipments from or to the USA, Ireland or Canada",
      max: 100,
      // США: двобуквений код штату ISO 3166-2:US (напр. "WA").
      pattern: country === "US" ? /^[A-Z]{2}$/ : undefined,
    }),
    street: text(street, `${path}.street`, problems, { required: true, max: 100 }),
    building: text(building, `${path}.building`, problems, { required: true, requiredMessage: BUILDING_REQUIRED, max: 100 }),
    postCode: text(address.postalCode, `${path}.postCode`, problems, { required: true, max: 10 }),
    // Квартира (з рядка 1) і рядок 2 — приміткою («The space for any additional recipient-related address instructions or
    // details»), а не полем flat: воно до 10 символів і не може дорівнювати building («Flat 12, 12 High Street»).
    note: text(note, `${path}.note`, problems, tooLong ? {} : { max: NOTE_MAX }),
  });
}

/**
 * registrationAddressRecipient.apartment — «The flat or apartment number within the building. Constraints: Max 10 chars».
 * Поле необов'язкове: довше або без числа («Hinterhaus») — не надсилаємо (адреса реєстрації зараз — це адреса доставки, і в її
 * примітці текст є повністю).
 */
function registeredApartment(reg: CarrierAddress): string | undefined {
  const unit = unitOf(reg);
  return /\d/.test(unit) && charLength(unit) <= 10 ? unit : undefined;
}

/**
 * recipient.registrationAddressRecipient для DE/SK/HU/FR — з адреси РЕЄСТРАЦІЇ одержувача (CarrierParty.registrationAddress).
 * Адресу доставки замість неї НЕ підставляємо: чи це допустимо, має підтвердити власник. Немає → помилка до запиту.
 */
function registrationAddress(p: CarrierParty, problems: RequestProblems): NovaPostRegistrationAddress | undefined {
  const path = "recipient.registrationAddressRecipient";
  const reg = p.registrationAddress;
  if (!reg) {
    problems.add(
      path,
      "Nova Post requires the recipient's registered address for shipments to Germany, Slovakia, Hungary and France; it is not available for this order yet",
    );
    return undefined;
  }
  return compact({
    city: text(reg.city, `${path}.city`, problems, { required: true, max: 100 }),
    street: text(reg.street?.trim() || reg.address1, `${path}.street`, problems, { required: true, max: 100 }),
    zipCode: text(reg.postalCode, `${path}.zipCode`, problems, { required: true, max: 10 }),
    building: text(reg.building, `${path}.building`, problems, { required: true, requiredMessage: BUILDING_REQUIRED, max: 100 }),
    apartment: registeredApartment(reg),
    state: text(reg.province, `${path}.state`, problems, { max: 100 }),
  });
}

interface PartyOptions {
  ioss: boolean;
  /** Документація: email обов'язковий для відправлень через кордон ЄС або за межі ЄС (тобто будь-яке міжнародне з України). */
  emailRequired: boolean;
  regionRequired: boolean;
}

/**
 * Документований формат номера відділення для `divisionNumber` (приклади документації Nova Post: `32521/1`, `02/11`).
 * Текст на кшталт «Відділення №5» номером не є: його не передаємо (інакше — відмова або чуже відділення), а просимо
 * вибрати відділення з довідника (`divisionId`, рекомендований Nova Post ідентифікатор).
 */
export const NOVA_POST_DIVISION_NUMBER_PATTERN = /^\d{1,10}\/\d{1,10}$/;

/** Пояснення для менеджера: відділення відправника задано текстом, який не є номером відділення Nova Post. */
export const DIVISION_FROM_DIRECTORY =
  "the sender branch is free text, not a Nova Post division number (format 32521/1): choose the branch from the Nova Post directory in Settings → Sender";

function party(p: CarrierParty, path: "sender" | "recipient", problems: RequestProblems, opts: PartyOptions): NovaPostPartyBody {
  const branchId = typeof p.branchId === "number" && Number.isInteger(p.branchId) && p.branchId > 0 ? p.branchId : null;
  const branch = (p.branchCode ?? "").trim();
  let divisionNumber: string | undefined;
  if (branchId === null && branch) {
    if (NOVA_POST_DIVISION_NUMBER_PATTERN.test(branch)) divisionNumber = branch;
    else problems.add(`${path}.divisionNumber`, DIVISION_FROM_DIRECTORY);
  }
  // Відділення (id з довідника або номер) АБО адреса: документація вимагає одне з них.
  const atDivision = branchId !== null || branch !== "";
  return compact({
    name: text(p.name, `${path}.name`, problems, { required: true, max: 100 }),
    // Телефон — як є (E.164 після перевірки замовлення). Ліміти телефону й email — чинні з 14 грудня 2026 (forbiddenContent).
    phone: text(p.phone, `${path}.phone`, problems, { required: true, max: 20 }),
    email: text(p.email, `${path}.email`, problems, {
      required: opts.emailRequired,
      requiredMessage: "email is required for international shipments",
      max: path === "sender" ? 150 : 200,
    }),
    companyName: text(p.company, `${path}.companyName`, problems, { max: 100 }),
    companyTin: text(p.taxId, `${path}.companyTin`, problems, { max: 20 }),
    eoriCode: text(p.eori, `${path}.eoriCode`, problems, { min: 3, max: 17 }),
    ioss: opts.ioss ? text(p.ioss, `${path}.ioss`, problems, { max: 12, pattern: /^[A-Za-z0-9]+$/ }) : undefined,
    countryCode: text((p.address.countryCode ?? "").toUpperCase(), `${path}.countryCode`, problems, { required: true, pattern: /^[A-Z]{2}$/ }),
    // Документація: divisionId (рекомендований ідентифікатор з GET /divisions) або divisionNumber ("32521/1") або адреса.
    divisionId: branchId ?? undefined,
    divisionNumber,
    addressParts: atDivision ? undefined : addressParts(p.address, `${path}.addressParts`, problems, { regionRequired: opts.regionRequired }),
    registrationAddressRecipient:
      path === "recipient" && REGISTRATION_ADDRESS_COUNTRIES.has((p.address.countryCode ?? "").trim().toUpperCase())
        ? registrationAddress(p, problems)
        : undefined,
  });
}

/**
 * hsCode (документація): нецифрові символи прибираються перед перевіркою; MD або CA (відправник чи одержувач) —
 * рівно 10 цифр, інші країни — 8–10 цифр. Коди 210690/630900 вимагають measurementCode = kg і кількість у кг —
 * такий формат інвойсу ми не формуємо (кількість у нас — штуки), тому відмова до запиту з поясненням.
 */
function hsCode(raw: string | null | undefined, path: string, problems: RequestProblems, tenDigits: boolean): string | undefined {
  const value = (raw ?? "").trim();
  if (!value) {
    problems.add(path, "required");
    return undefined;
  }
  const digits = value.replace(/\D/g, "");
  if (tenDigits ? digits.length !== 10 : digits.length < 8 || digits.length > 10) {
    problems.add(path, tenDigits ? "HS code must have exactly 10 digits for Moldova or Canada" : "HS code must have 8 to 10 digits (UKT ZED)");
  }
  if (HS_CODES_MEASURED_IN_KG.some((code) => digits.startsWith(code))) {
    problems.add(path, "HS codes 210690/630900 must be declared in kilograms (measurementCode kg); not supported, create this waybill manually");
  }
  return digits || undefined;
}

/**
 * Ідентифікатори товару для митниці ЄС (чек-лист Nova Post «Changes to EU Customs Clearance Rules for Goods from
 * November 1, 2026»): для відправлень до країни ЄС поля invoice.items[].mPid і nsPid обов'язкові для B2C (відправник —
 * компанія) і для C2C з причиною «Selling»; sPid — лише якщо GTIN/EAN існує. Для країн поза ЄС правило не діє —
 * поля не надсилаються (документація не каже, що вони там допустимі).
 */
export interface EuProductIdRule {
  /** Відправлення з-поза ЄС до країни ЄС: поля надсилаються, якщо відомі. */
  send: boolean;
  /** mPid і nsPid обов'язкові (немає → відмова до запиту з поясненням). */
  required: boolean;
}

const EU_PID_REQUIRED =
  "EU customs (from 1 November 2026) require the product's item number for shipments to EU countries: set the SKU of this product variant in Shopify";
/**
 * nsPid (C128) — «Item number or reference number assigned by the product manufacturer or supplier»: застосунок не вигадує
 * його (лише з підтвердження власника «товари виробляємо самі»).
 */
const EU_NSPID_REQUIRED =
  "EU customs (from 1 November 2026) require the manufacturer's or supplier's item number for shipments to EU countries: confirm in Settings → Customs documents that your shop manufactures these products";

/**
 * Правило ідентифікаторів товару для митниці ЄС — одне джерело для тіла запиту й перевірки «лише справжні дані»
 * (modules/shipments/real-data.ts): ввезення з-поза ЄС до країни ЄС; B2C (відправник — компанія) — завжди,
 * C2C — коли причина «Selling».
 */
export function euProductIdRule(req: Pick<CreateShipmentRequest, "sender" | "recipient" | "customs">): EuProductIdRule {
  const senderCountry = (req.sender.address.countryCode ?? "").trim().toUpperCase();
  const recipientCountry = (req.recipient.address.countryCode ?? "").trim().toUpperCase();
  const importToEu = senderCountry !== recipientCountry && EU_COUNTRY_CODES.has(recipientCountry) && !EU_COUNTRY_CODES.has(senderCountry);
  return {
    send: importToEu,
    required: importToEu && (Boolean(req.sender.company?.trim()) || req.customs?.exportReason === "sale"),
  };
}

function buildInvoice(
  req: CreateShipmentRequest,
  customs: CustomsDeclaration,
  totalParcelGrams: number,
  toEu: boolean,
  tenDigitHs: boolean,
  euPids: EuProductIdRule,
  problems: RequestProblems,
): NovaPostInvoiceBody {
  const currency = text(customs.totalValue.currency, "invoice.currency", problems, { required: true, pattern: /^[A-Z]{3}$/ });
  const weights = allocateItemWeights(
    totalParcelGrams,
    req.customsItems.map((i) => (Number.isFinite(i.weightGrams) && i.weightGrams > 0 ? i.weightGrams : 0) * Math.max(0, i.quantity)),
  );
  if (!weights) problems.add("invoice.items", "parcel weight is too small to declare at least 10 g per customs item");

  const items = req.customsItems.map((item, i): NovaPostInvoiceItemBody => {
    const path = `invoice.items.${i}`;
    if (currency && item.unitValue.currency !== currency) problems.add(`${path}.cost`, "all customs items must use the invoice currency");
    if (!Number.isInteger(item.quantity) || item.quantity < 1) problems.add(`${path}.amount`, "quantity must be a positive integer");
    return compact({
      customerId: text(item.sku, `${path}.customerId`, problems),
      hsCode: hsCode(item.hsCode, `${path}.hsCode`, problems, tenDigitHs),
      name: text(item.descriptionLocal?.trim() || item.description, `${path}.name`, problems, { required: true, max: 512 }),
      nameEng: text(item.description, `${path}.nameEng`, problems, { required: true, max: 512 }),
      // Без матеріалу перевізник підставляє власне значення за замовчуванням (документація) — тому лише якщо відомий.
      material: text(item.materialLocal?.trim() || item.material, `${path}.material`, problems, { max: 50 }),
      materialEng: text(item.material, `${path}.materialEng`, problems, { max: 255 }),
      madeInCountryCode: text((item.countryOfOrigin ?? "").toUpperCase(), `${path}.madeInCountryCode`, problems, { pattern: /^[A-Z]{2}$/ }),
      producerAndModel: text(item.producerAndModel, `${path}.producerAndModel`, problems, { max: 255 }),
      actualWeight: weights?.[i] ?? 0,
      // "pieces" — значення з офіційних прикладів запиту (повний перелік кодів — довідник GET /dictionary/measurements).
      // Кількість у нас — штуки (коди 210690/630900, що вимагають kg, відхиляються вище — hsCode()).
      measurementCode: "pieces",
      amount: item.quantity,
      cost: moneyNumber(item.unitValue.amount, `${path}.cost`, problems),
      ...(euPids.send
        ? {
            mPid: text(item.merchantProductId, `${path}.mPid`, problems, { required: euPids.required, requiredMessage: EU_PID_REQUIRED, max: 50 }),
            nsPid: text(item.manufacturerProductId, `${path}.nsPid`, problems, { required: euPids.required, requiredMessage: EU_NSPID_REQUIRED, max: 50 }),
            sPid: text(item.gtin, `${path}.sPid`, problems, { max: 30 }),
          }
        : {}),
    });
  });

  return compact({
    customerNumber: text(customs.invoiceNumber, "invoice.customerNumber", problems, { required: true, max: 50 }),
    customerCreatedAt: invoiceDateTime(customs.invoiceDate, problems),
    type: novaPostInvoiceType(customs.invoiceType),
    incoterm: customs.incoterm,
    exportReason: EXPORT_REASONS[customs.exportReason],
    // exportReasonId не передаємо: зіставлення id → причина не документоване («Possible values: 1»).
    cost: moneyNumber(customs.totalValue.amount, "invoice.cost", problems),
    currency,
    // Платника вирішує викликач за країною й вартістю (customs-fees.ts); null — «поля не передавати». Рішення не передали —
    // лише документований напрямок UA-EU за умовою поставки: DAP — мита платить одержувач, DDP — відправник.
    payerFeesCustoms:
      customs.dutiesPayer === undefined ? (toEu ? (customs.incoterm === "DDP" ? "Sender" : "Recipient") : undefined) : (customs.dutiesPayer ?? undefined),
    items,
  });
}

/**
 * IOSS — лише для ввезення до ЄС і внутрішньої вартості до 150 EUR (документація поля sender.ioss). Інша валюта → не перевірити →
 * не передаємо. Одна умова для накладної й розрахунку вартості: інакше розраховане мито відрізнялося б від фактичного.
 */
export function iossApplies(senderCountry: string | null | undefined, recipientCountry: string | null | undefined, total: Money | null | undefined): boolean {
  const from = (senderCountry ?? "").trim().toUpperCase();
  const to = (recipientCountry ?? "").trim().toUpperCase();
  if (from === to || !EU_COUNTRY_CODES.has(to) || EU_COUNTRY_CODES.has(from)) return false;
  if (!total || total.currency !== "EUR" || !isDecimalString(total.amount)) return false;
  return toMinor(total.amount) <= IOSS_MAX_EUR_MINOR;
}

/**
 * deliveryType: тариф запиту (serviceCode обраної пропозиції) → тариф з налаштувань → не передається (перевізник
 * визначає сам). Передаються ЛИШЕ документовані значення standard/economy/express (помилка API «The selected delivery
 * type is invalid»); UUID тарифу з відповіді розрахунку сюди не потрапляє — інше значення → відмова до запиту.
 */
function resolveDeliveryType(serviceCode: string | null | undefined, configured: string | null | undefined, problems: RequestProblems): NovaPostDeliveryType | undefined {
  const fromRequest = (serviceCode ?? "").trim().toLowerCase();
  if (fromRequest) {
    if (isNovaPostDeliveryType(fromRequest)) return fromRequest;
    problems.add("serviceCode", "selected tariff is not a Nova Post delivery type (standard, economy, express)");
    return undefined;
  }
  const fromSettings = (configured ?? "").trim().toLowerCase();
  if (!fromSettings) return undefined;
  if (isNovaPostDeliveryType(fromSettings)) return fromSettings;
  problems.add("deliveryType", "Nova Post tariff in settings must be standard, economy or express");
  return undefined;
}

/**
 * CreateShipmentRequest → тіло POST /shipments. Кидає CarrierError("rejected") з усіма знайденими проблемами
 * (поле зіставлене з нашою моделлю), якщо дані не відповідають документованим вимогам. Мережі не торкається.
 */
export function buildCreateShipmentBody(req: CreateShipmentRequest, settings: NovaPostShipmentSettings): NovaPostCreateShipmentBody {
  const problems = new RequestProblems();
  const senderCountry = (req.sender.address.countryCode ?? "").trim().toUpperCase();
  const recipientCountry = (req.recipient.address.countryCode ?? "").trim().toUpperCase();
  const international = senderCountry !== recipientCountry;
  const toEu = EU_COUNTRY_CODES.has(recipientCountry);

  // clientOrder — наш стабільний reference: «Max 30 chars» (сторінка «Cross-border shipments from Ukraine», OpenAPI maxLength 30).
  const clientOrder = text(req.reference, "clientOrder", problems, { required: true, max: 30 }) ?? "";
  const note = text(req.orderNumber, "note", problems, { max: 255 }) ?? "";

  if (!["Sender", "Recipient", "ThirdPerson"].includes(settings.payerType)) problems.add("payerType", "unsupported payer type");
  const payerContractNumber = text(settings.payerContractNumber, "payerContractNumber", problems, { min: 2, max: 20 });
  if (settings.payerType === "ThirdPerson" && !payerContractNumber) problems.add("payerContractNumber", "required for payer type ThirdPerson");
  const deliveryType = resolveDeliveryType(req.serviceCode, settings.deliveryType, problems);

  if (international && !req.customs) problems.add("invoice", "customs data required for an international shipment");
  if (international && req.customs && req.customsItems.length === 0) problems.add("invoice.items", "customs items required for an international shipment");

  if (req.parcels.length === 0) problems.add("parcels", "at least one parcel is required");
  const insuranceCurrency = text(req.declaredValue.currency, "parcels.insuranceCurrencyCode", problems, { required: true, pattern: /^[A-Z]{3}$/ });
  let insurance: bigint[] = [];
  if (!isDecimalString(req.declaredValue.amount)) {
    problems.add("parcels.insuranceCost", "invalid declared value");
  } else if (req.parcels.length > 0) {
    const total = toMinor(req.declaredValue.amount);
    insurance = splitMinor(total > 0n ? total : 0n, req.parcels.length);
    // Документація: insuranceCost «завжди більше 0».
    if (insurance.some((v) => v <= 0n)) problems.add("parcels.insuranceCost", "declared value must be greater than 0");
  }
  const parcelDescription = describeContents(req.customsItems);
  // З інвойсом ті самі назви перевіряються як invoice.items[].nameEng; без нього (внутрішнє відправлення) — тут.
  if (!international) text(parcelDescription, "parcels.parcelDescription", problems);
  const parcels = req.parcels.map((parcel, i): NovaPostParcelBody => {
    const path = `parcels.${i}`;
    if (!Number.isFinite(parcel.actualWeightGrams) || parcel.actualWeightGrams <= 0) problems.add(`${path}.actualWeight`, "parcel weight is required");
    return compact({
      rowNumber: i + 1,
      cargoCategory: "parcel" as const,
      parcelDescription,
      insuranceCost: Number(fromMinor(insurance[i] ?? 0n)),
      // З кодом валюти сума може бути в будь-якій підтримуваній валюті — перевізник сам перерахує у валюту країни відправника.
      insuranceCurrencyCode: insuranceCurrency,
      length: cmToMm(parcel.lengthCm, `${path}.length`, problems),
      width: cmToMm(parcel.widthCm, `${path}.width`, problems),
      height: cmToMm(parcel.heightCm, `${path}.height`, problems),
      // Фактична вага (об'ємну перевізник рахує сам), кратна 10 г.
      actualWeight: parcel.actualWeightGrams > 0 ? ceilTo10Grams(parcel.actualWeightGrams) : 0,
    });
  });
  const totalParcelGrams = parcels.reduce((sum, p) => sum + p.actualWeight, 0);

  const regionRequired = REGION_REQUIRED_COUNTRIES.has(senderCountry) || REGION_REQUIRED_COUNTRIES.has(recipientCountry);
  const sender = party(req.sender, "sender", problems, { ioss: iossApplies(senderCountry, recipientCountry, req.customs?.totalValue), emailRequired: international, regionRequired });
  const recipient = party(req.recipient, "recipient", problems, { ioss: false, emailRequired: international, regionRequired });
  const tenDigitHs = HS_CODE_10_DIGIT_COUNTRIES.has(senderCountry) || HS_CODE_10_DIGIT_COUNTRIES.has(recipientCountry);
  // Митниця ЄС: ввезення з-поза ЄС до країни ЄС. B2C (відправник — компанія) — завжди; C2C — коли причина «Selling».
  const euPids = euProductIdRule(req);
  const invoice = international && req.customs ? buildInvoice(req, req.customs, totalParcelGrams, toEu, tenDigitHs, euPids, problems) : undefined;

  if (problems.details.length > 0) {
    const summary = problems.details.map((d) => d.message).join("; ");
    throw new CarrierError("rejected", NOVA_POST_CODE, truncateChars(`Nova Post request is invalid: ${summary}`, 500), problems.details);
  }

  return compact({
    status: "ReadyToShip" as const,
    clientOrder,
    note,
    deliveryType,
    payerType: settings.payerType,
    payerContractNumber,
    parcels,
    sender,
    recipient,
    invoice,
  });
}

// --- Помилки перевізника ---

/** Поле Nova Post → поле нашої моделі (FieldPath). Ключі — у нижньому регістрі (divisionID/divisionId). */
const ERROR_FIELD_MAP: Readonly<Record<string, string>> = {
  "recipient.phone": "shipping.phone",
  // Перелік помилок API прив'язує validation.phone також до ключів recipientPhone/senderPhone.
  recipientphone: "shipping.phone",
  senderphone: "shipper.phone",
  // Ім'я одержувача — це firstName + lastName разом, тому зіставляємо з замовленням загалом.
  "recipient.name": "order",
  "recipient.email": "email",
  "recipient.companyname": "shipping.company",
  "recipient.countrycode": "shipping.countryCode",
  "recipient.addressparts": "shipping.address1",
  "recipient.addressparts.city": "shipping.city",
  "recipient.addressparts.postcode": "shipping.postalCode",
  "recipient.addressparts.street": "shipping.address1",
  "recipient.addressparts.building": "shipping.address1",
  "recipient.addressparts.region": "shipping.province",
  "recipient.addressparts.note": "shipping.address2",
  "recipient.addressparts.flat": "shipping.address2",
  "sender.phone": "shipper.phone",
  "sender.name": "shipper.contactName",
  "sender.email": "shipper.email",
  "sender.companyname": "shipper.companyName",
  "sender.companytin": "shipper.taxId",
  "sender.eoricode": "shipper.eori",
  "sender.ioss": "shipper.ioss",
  "sender.countrycode": "shipper.countryCode",
  "sender.divisionnumber": "shipper.carrierBranch",
  "sender.divisionid": "shipper.carrierBranch",
  "sender.addressparts": "shipper.address1",
  "sender.addressparts.city": "shipper.city",
  "sender.addressparts.postcode": "shipper.postalCode",
  "sender.addressparts.street": "shipper.address1",
  "sender.addressparts.building": "shipper.address1",
  "sender.addressparts.note": "shipper.address2",
  "sender.addressparts.flat": "shipper.address2",
  payertype: "novaPost.payerType",
  payercontractnumber: "novaPost.payerContractNumber",
  // Перелік помилок API: `"App\\Dictionary\\Domain\\Contract\\ContractEntity.number": "validation.exists"` — договору з таким номером немає.
  "app\\dictionary\\domain\\contract\\contractentity.number": "novaPost.payerContractNumber",
  deliverytype: "novaPost.deliveryType",
};

/** Ключ помилки Nova Post (напр. "recipient.addressParts.city", "parcels.0.width") → наш FieldPath або undefined. */
export function mapNovaPostErrorField(key: string): string | undefined {
  return ERROR_FIELD_MAP[key.trim().toLowerCase()];
}

function messageOf(v: unknown): string | null {
  if (typeof v === "string") return v.trim().slice(0, 300) || null;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return null;
}

/**
 * Тіло помилки → деталі. Документована схема: {"errors": {<ключ>: string}} (ключі не документовані: шлях поля
 * на кшталт "parcels.0.rowNumber" або "errorMessage"). Розбираємо захисно: значення-масив, масив об'єктів, рядок,
 * {"message": …} (метод перевірки UA→World), або сирий текст.
 */
export function parseNovaPostErrors(body: unknown, fallbackText?: string | null): CarrierErrorDetail[] {
  const out: CarrierErrorDetail[] = [];
  const push = (key: string | null, value: unknown) => {
    const message = messageOf(value);
    if (!message) return;
    const k = key?.trim() || null;
    const field = k ? mapNovaPostErrorField(k) : undefined;
    out.push({ ...(field ? { field } : {}), ...(k ? { carrierCode: k } : {}), message });
  };
  const errors = isObject(body) ? body.errors : undefined;
  if (Array.isArray(errors)) {
    for (const e of errors) {
      if (isObject(e)) {
        const key = [e.field, e.key, e.path, e.code].find((x): x is string => typeof x === "string") ?? null;
        push(key, e.message ?? e.error ?? e.description);
      } else push(null, e);
    }
  } else if (isObject(errors)) {
    for (const [key, value] of Object.entries(errors)) {
      if (Array.isArray(value)) value.forEach((v) => push(key, v));
      else push(key, value);
    }
  } else if (typeof errors === "string") {
    push(null, errors);
  }
  if (out.length === 0 && isObject(body)) push(null, body.message ?? body.error);
  if (out.length === 0 && typeof body === "string") push(null, body);
  if (out.length === 0 && fallbackText) push(null, fallbackText);
  return out.slice(0, 20);
}

/** Короткий текст деталей для повідомлення CarrierError. */
export function summarizeErrorDetails(details: readonly CarrierErrorDetail[]): string {
  return truncateChars(details.map((d) => (d.carrierCode && !d.message.startsWith(d.carrierCode) ? `${d.carrierCode}: ${d.message}` : d.message)).join("; "), 300);
}

// --- Друк документів ---

export const NOVA_POST_PRINT_TYPES: Readonly<Record<CarrierDocumentKind, "marking" | "invoice" | "international">> = {
  label: "marking",
  invoice: "invoice", // комерційний інвойс
  customs_declaration: "international", // митна декларація / інвойс для митниці
};

/**
 * Параметри GET /shipments/print. Документація: для type=marking — РІВНО один номер у запиті;
 * printSizeType: marking → size_100_100 (остаточний формат PDF визначає перевізник), international/invoice → size_A4.
 * deliveryType (Pickup/Shipment, лише для marking) не передаємо: необов'язковий, без нього діє внутрішня логіка друку.
 */
export function buildPrintQuery(kind: CarrierDocumentKind, numbers: readonly string[]): Record<string, string | string[]> {
  const type = NOVA_POST_PRINT_TYPES[kind];
  const list = numbers.map((n) => n.trim()).filter(Boolean);
  if (list.length === 0) throw new CarrierError("rejected", NOVA_POST_CODE, "Nova Post print: shipment number is required");
  if (type === "marking" && list.length !== 1) {
    throw new CarrierError("rejected", NOVA_POST_CODE, "Nova Post prints marking labels for exactly one shipment number per request");
  }
  return { "numbers[]": list, type, printSizeType: type === "marking" ? "size_100_100" : "size_A4" };
}

export function documentFileName(kind: CarrierDocumentKind, waybillNumber: string): string {
  const safe = waybillNumber.replace(/[^A-Za-z0-9_-]/g, "") || "shipment";
  const prefix = kind === "customs_declaration" ? "customs-declaration" : kind;
  return `${prefix}-${safe}.pdf`;
}

/** PDF: за content-type або сигнатурою "%PDF". */
export function looksLikePdf(contentType: string | null, bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  const signature = bytes.length >= 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;
  return signature || /^application\/pdf\b/i.test(contentType ?? "");
}

// --- Відправлення: пошук і відповіді ---

function parseDate(value: string | null | undefined): Date | null {
  if (!value || typeof value !== "string") return null;
  let v = value.trim();
  // Документація: дати ISO 8601 в UTC. Без зони — трактуємо як UTC (не як локальний час сервера).
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(v)) v = `${v.replace(" ", "T")}Z`;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Відповідь створення/рядок списку → CreatedShipment; без id або номера → null. */
export function toCreatedShipment(item: NovaPostCreatedResponse | NovaPostShipmentListItem, fallbackCreatedAt: Date): CreatedShipment | null {
  const id = typeof item.id === "number" ? String(item.id) : typeof item.id === "string" ? item.id.trim() : "";
  const number = typeof item.number === "string" ? item.number.trim() : "";
  // Номер не перевіряємо за шаблоном ^[A-Z]{4}\d{10}$ зі схеми: для України це 14-значна експрес-накладна.
  if (!id || !number) return null;
  return { carrierShipmentId: id, waybillNumber: number, trackingNumber: number, createdAt: parseDate(item.createdAt) ?? fallbackCreatedAt };
}

/**
 * Етап 6 (WP5, §7.1): `cost` відповіді створення → «Розрахунок перевізника, не рахунок». Розбирає наявний amountToMinor
 * (без float); валюти у відповіді немає → валюта тарифу з налаштувань (novaPost.tariffCurrency) з currencyAssumed = true.
 * Тариф і платник — ті, що МИ передали в запиті (body.deliveryType, body.payerType). Будь-яке пошкоджене / відсутнє /
 * від'ємне значення → null: оцінки немає, а накладна лишається створеною (ніколи не помилка й не повтор).
 */
export function reportedCostFromCreated(
  response: unknown,
  opts: { tariffCurrency: string; deliveryType?: string | null; payerType?: string | null },
): CarrierReportedCost | null {
  try {
    if (!response || typeof response !== "object") return null;
    const minor = amountToMinor((response as NovaPostCreatedResponse).cost);
    if (minor === null || minor < 0n || minor > 99_999_999_999n) return null;
    const currency = typeof opts.tariffCurrency === "string" ? opts.tariffCurrency.trim().toUpperCase() : "";
    if (!/^[A-Z]{3}$/.test(currency)) return null;
    const serviceCode = typeof opts.deliveryType === "string" && opts.deliveryType.trim() ? opts.deliveryType.trim().slice(0, 40) : null;
    const payer = typeof opts.payerType === "string" && opts.payerType.trim() ? opts.payerType.trim().slice(0, 40) : null;
    return { amount: fromMinor(minor), currency, currencyAssumed: true, serviceCode, payer };
  } catch {
    return null;
  }
}

/**
 * Чи відповідає clientOrder нашому reference. Документація: clientOrder «може містити всі можливі ідентифікатори замовлення»,
 * формат/роздільник не документовані — збігом вважаємо точний збіг або окремий токен, відокремлений комою/пробілом/крапкою з комою.
 */
export function clientOrderMatches(clientOrder: string | null | undefined, reference: string): boolean {
  if (!clientOrder) return false;
  const value = clientOrder.trim();
  if (value === reference) return true;
  return value.split(/[\s,;]+/).some((token) => token === reference);
}

export function isDeletedListItem(item: NovaPostShipmentListItem): boolean {
  return Boolean(item.deletedAt) || item.status === "Deleted";
}

// --- Розрахунок вартості ---

/** Число/десятковий рядок → мінорні одиниці (округлення half-up до 2 знаків, без накопичення float). */
export function amountToMinor(value: unknown): bigint | null {
  let s: string;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) return null;
    s = String(value);
    if (/e/i.test(s)) s = value.toFixed(6);
  } else if (typeof value === "string") {
    s = value.trim();
  } else return null;
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return null;
  const frac = (m[2] ?? "").padEnd(3, "0");
  let minor = BigInt(m[1]!) * 100n + BigInt(frac.slice(0, 2));
  if (Number(frac[2]) >= 5) minor += 1n;
  return minor;
}

/**
 * Перерахунок оголошеної вартості у валюту тарифу (для insuranceCost розрахунку: «у валюті країни відправника»).
 * fxRates — «скільки одиниць валюти перевізника коштує 1 одиниця валюти» (налаштування checkoutRates), до 6 знаків.
 * Округлення вгору до копійки (не занижувати страхову вартість). Немає курсу → null.
 */
export function convertMoney(value: Money, target: string, fxRates?: ReadonlyArray<{ currency: string; rate: string }>): Money | null {
  if (!isDecimalString(value.amount)) return null;
  if (value.currency === target) return { amount: fromMinor(toMinor(value.amount)), currency: target };
  const fx = fxRates?.find((r) => r.currency === value.currency);
  const m = fx ? /^(\d+)(?:\.(\d{1,6}))?$/.exec(fx.rate.trim()) : null;
  if (!m) return null;
  const rate = BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"));
  if (rate <= 0n) return null;
  const scaled = toMinor(value.amount) * rate;
  const minor = scaled / 1_000_000n + (scaled % 1_000_000n > 0n ? 1n : 0n);
  return { amount: fromMinor(minor), currency: target };
}

export interface QuoteMappingOptions {
  /** Валюта сум, якщо рядок відповіді не має власної (services[].currencyCode), — settings.novaPost.tariffCurrency. */
  tariffCurrency: string;
  incoterm: Incoterm;
  /** Чи передавали інвойс (без нього оцінка мит не має сенсу). */
  invoiceSent: boolean;
}

/**
 * Відповідь розрахунку → RateQuote[] (одна пропозиція на тариф). Кілька рядків одного тарифу — сума `cost`
 * (як summarizeCalculation). `cost` — «вартість доставки без мит після персональних знижок».
 * serviceCode — код тарифу з `deliveryTypeName` (документовано: standard/economy/express — саме ці значення приймає
 * deliveryType у POST /shipments). `deliveryType` відповіді — UUID тарифу, у POST /shipments він не документований,
 * тому рядки без документованого deliveryTypeName пропускаються: пропозиція, за якою не можна створити накладну
 * з тим самим тарифом, покупцю не показується.
 * Мита: DDP → senderPayerFeesCustomsCost, DAP → recipientPayerFeesCustomsCost; чи повторюються вони в кожному рядку
 * тарифу — не документовано, тому беремо максимум, а не суму.
 * Валюта — services[].currencyCode («The service cost is returned in the currency of the shipment's origin country»): інакше
 * гривні показалися б у валюті з налаштувань. Рядки одного тарифу в різних валютах не додаються — такого тарифу немає.
 */
export function mapCalculationToQuotes(result: NovaPostCalculationResult | null, opts: QuoteMappingOptions): RateQuote[] {
  const services = Array.isArray(result?.services) ? result.services : [];
  const groups = new Map<
    NovaPostDeliveryType,
    { code: NovaPostDeliveryType; name: string; cost: bigint; hasCost: boolean; duties: bigint | null; currencies: Set<string> }
  >();
  for (const s of services) {
    if (!isObject(s)) continue;
    const code = typeof s.deliveryTypeName === "string" ? s.deliveryTypeName.trim().toLowerCase() : "";
    if (!isNovaPostDeliveryType(code)) continue;
    const g = groups.get(code) ?? { code, name: code, cost: 0n, hasCost: false, duties: null, currencies: new Set<string>() };
    const rowCurrency = trimmed(s.currencyCode);
    if (/^[A-Z]{3}$/.test(rowCurrency)) g.currencies.add(rowCurrency);
    const cost = amountToMinor(s.cost);
    if (cost !== null) {
      g.cost += cost;
      g.hasCost = true;
    }
    const duties = amountToMinor(opts.incoterm === "DDP" ? s.senderPayerFeesCustomsCost : s.recipientPayerFeesCustomsCost);
    if (duties !== null) g.duties = g.duties === null || duties > g.duties ? duties : g.duties;
    groups.set(code, g);
  }
  const date = typeof result?.scheduledDeliveryDate === "string" ? /^(\d{4}-\d{2}-\d{2})/.exec(result.scheduledDeliveryDate)?.[1] ?? null : null;
  const quotes: RateQuote[] = [];
  for (const g of groups.values()) {
    if (!g.hasCost || g.currencies.size > 1) continue;
    const currency = [...g.currencies][0] ?? opts.tariffCurrency;
    quotes.push({
      serviceCode: g.code,
      serviceName: g.name,
      price: { amount: fromMinor(g.cost), currency },
      minDeliveryDays: null,
      maxDeliveryDays: null,
      estimatedDeliveryDate: date,
      dutiesEstimate: opts.invoiceSent && g.duties !== null ? { amount: fromMinor(g.duties), currency } : null,
    });
  }
  return quotes;
}

// --- Відстеження ---

const normNumber = (n: string) => n.replace(/\s+/g, "");

/** Назва події перевізника — лише ідентифікатор (латиниця, цифри, «_»; ≤ 100 символів): жодного вільного тексту. */
export const NOVA_POST_EVENT_TYPE_MAX = 100;
/** Текст причини недоставки — щонайбільше стільки символів. */
export const NOVA_POST_UNDELIVERY_REASON_MAX = 200;
const EVENT_TYPE_RE = new RegExp(`^[A-Za-z][A-Za-z0-9_]{0,${NOVA_POST_EVENT_TYPE_MAX - 1}}$`);
/** Номер пов'язаного відправлення (його потім запитуємо як numbers[]): лише безпечні символи. */
const RELATED_NUMBER_RE = /^[A-Za-z0-9-]{1,40}$/;
const RELATED_TYPES: ReadonlySet<string> = new Set(["Return", "Redirecting", "Utilization", "Redelivery"]);

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function eventTypeOf(r: NovaPostTrackRecord): string | null {
  const name = trimmed(r.event);
  return EVENT_TYPE_RE.test(name) ? name : null;
}

function recordCode(r: NovaPostTrackRecord): string | null {
  return r.code === null || r.code === undefined || String(r.code).trim() === "" ? null : String(r.code).trim();
}

/**
 * Записи руху одного номера: historyOnlineTracking ∪ detailsTracking (лише Passed / Now — Future відкидаються).
 * detailsTracking (якщо перевізник його повернув) містить і проміжні записи, які historyOnlineTracking згортає
 * (послідовні записи з однаковим кодом), — так не губляться назви подій (відмова, повернення) з тим самим кодом.
 * Дублікати (та сама дата, код і подія) — один запис.
 */
function recordsOf(response: NovaPostFullTracking | null, key: string): NovaPostTrackRecord[] {
  const out: NovaPostTrackRecord[] = [];
  const seen = new Set<string>();
  for (const block of [response?.historyOnlineTracking, response?.detailsTracking]) {
    if (!Array.isArray(block)) continue;
    for (const r of block) {
      if (!isObject(r)) continue;
      const rec = r as NovaPostTrackRecord;
      if (typeof rec.number !== "string" || normNumber(rec.number) !== key) continue;
      if (rec.eventStatus && rec.eventStatus !== "Passed" && rec.eventStatus !== "Now") continue;
      const at = parseDate(rec.date);
      const dedupe = `${at?.getTime() ?? "-"}|${recordCode(rec) ?? ""}|${eventTypeOf(rec) ?? ""}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      out.push(rec);
    }
  }
  return out;
}

/**
 * Відповідь FullTracking (один об'єкт для всіх номерів, кожен запис має `number`) → знімки для запитаних номерів.
 * Статус — з currentStatus[].statusCode (числовий код, не назва). Події — записи Passed/Now (Future відкидаються)
 * historyOnlineTracking і detailsTracking, за зростанням дати; записи без дати пропускаються.
 * Кожна подія й знімок мають confirmsHandover (код / назва події доводить фізичне отримання посилки — tracking-codes.ts)
 * і marker (ознака повернення / зміни маршруту). eventType — назва події лише як ідентифікатор.
 * Номер без поточного статусу й без подій пропускається (невідомий перевізнику).
 */
export function buildTrackingSnapshots(response: NovaPostFullTracking | null, numbers: readonly string[]): TrackingSnapshot[] {
  const current = Array.isArray(response?.currentStatus) ? response.currentStatus.filter((c): c is NovaPostCurrentStatus => isObject(c)) : [];
  const out: TrackingSnapshot[] = [];
  for (const requested of numbers) {
    const key = normNumber(requested);
    const events: TrackingEvent[] = [];
    for (const r of recordsOf(response, key)) {
      const occurredAt = parseDate(r.date);
      if (!occurredAt) continue;
      const code = recordCode(r);
      const eventType = eventTypeOf(r);
      // Місце події — settlementName («населений пункт, де відбувається подія») і divisionName («склад події»).
      // countryCode запису НЕ використовується: документація описує його як країну ВІДПРАВНИКА, а не країну події.
      const settlement = trimmed(r.settlementName);
      const division = trimmed(r.divisionName);
      events.push({
        status: mapNovaPostTrackingCode(code),
        code,
        occurredAt,
        location: [settlement, division].filter(Boolean).join(", ") || null,
        description: trimmed(r.eventName) || trimmed(r.event) || null,
        eventType,
        confirmsHandover: novaPostConfirmsHandover(code, eventType),
        marker: novaPostMarker(code, eventType),
      });
    }
    events.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
    const now = current.find((c) => typeof c.number === "string" && normNumber(c.number) === key);
    const last = events[events.length - 1];
    if (!now && !last) continue;
    const statusCode = now && now.statusCode !== null && now.statusCode !== undefined && String(now.statusCode).trim() !== "" ? String(now.statusCode).trim() : null;
    out.push({
      waybillNumber: requested,
      status: now ? mapNovaPostTrackingCode(statusCode) : last!.status,
      carrierStatusCode: now ? statusCode : last!.code,
      carrierStatusText: now ? trimmed(now.status) || null : last!.description,
      statusAt: (now ? parseDate(now.statusDate) : null) ?? last?.occurredAt ?? null,
      events,
      confirmsHandover: now ? novaPostConfirmsHandover(statusCode) : last!.confirmsHandover === true,
      marker: now ? novaPostMarker(statusCode) : (last!.marker ?? null),
    });
  }
  return out;
}

/** createdOnTheBasis → пов'язані відправлення (невідомий тип, порожній / небезпечний номер, сам номер — пропускаються). */
export function mapRelatedShipments(value: unknown, ownNumber: string): TrackingRelatedShipment[] {
  if (!Array.isArray(value)) return [];
  const own = normNumber(ownNumber);
  const out: TrackingRelatedShipment[] = [];
  for (const raw of value) {
    if (!isObject(raw)) continue;
    const r = raw as NovaPostCreatedOnTheBasis;
    const number = trimmed(r.number);
    const type = trimmed(r.type);
    if (!RELATED_NUMBER_RE.test(number) || number === own || !RELATED_TYPES.has(type)) continue;
    if (out.some((o) => o.number === number && o.type === type)) continue;
    out.push({ number, type: type as TrackingRelatedShipment["type"], createdAt: parseDate(r.createdDate) });
  }
  return out.sort((a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0));
}

/** undeliveryReasons → причини недоставки: назва причини (+ підпричина), ≤ 200 символів, і дата. */
export function mapUndeliveryReasons(value: unknown): TrackingUndeliveryReason[] {
  if (!Array.isArray(value)) return [];
  const out: TrackingUndeliveryReason[] = [];
  for (const raw of value) {
    if (!isObject(raw)) continue;
    const r = raw as NovaPostUndeliveryReason;
    const name = trimmed(r.reasonName);
    const sub = trimmed(r.subtypeOfReasonName);
    const text = (name && sub && sub !== name ? `${name} — ${sub}` : name || sub).replace(/\s+/g, " ");
    const at = parseDate(r.reasonDate);
    if (!text && !at) continue;
    out.push({ reason: text ? text.slice(0, NOVA_POST_UNDELIVERY_REASON_MAX) : null, at });
  }
  return out.sort((a, b) => (a.at?.getTime() ?? 0) - (b.at?.getTime() ?? 0));
}

/**
 * Відповідь FullTracking для ОДНОГО номера з withCreatedOnTheBasis / withUndeliveryReason → знімок із пов'язаними
 * відправленнями й причинами недоставки (ці блоки не мають номера батьківського відправлення — тому лише один номер на
 * запит). Номер невідомий перевізнику → null.
 */
export function buildTrackingDetails(response: NovaPostFullTracking | null, number: string): TrackingSnapshot | null {
  const [snapshot] = buildTrackingSnapshots(response, [number]);
  if (!snapshot) return null;
  return {
    ...snapshot,
    related: mapRelatedShipments(response?.createdOnTheBasis, number),
    undeliveryReasons: mapUndeliveryReasons(response?.undeliveryReasons),
  };
}
