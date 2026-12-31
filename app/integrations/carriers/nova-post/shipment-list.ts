/**
 * Наявні накладні кабінету Nova Post (GET /shipments) для звірки з налаштуваннями застосунку — ЛИШЕ поля, потрібні
 * для звірки. Чиста функція: розбір відповіді без мережі й бази.
 *
 * Документація (Find Shipments List): https://api-portal.novapost.com/methods/methods/shipments.md — параметри запиту
 * `limit`, `page` (також `numbers[]`, `ids[]`, `senderDivisionId`); відповідь `current_page`, `last_page`, `per_page`,
 * `total`, `items[]` з полями id, number, status, createdAt, deletedAt, clientOrder, paymentStatus, currencyCode,
 * payerType, payerContractNumber, sender{countryCode, divisionId, companyTin, companyName, phone, email, name},
 * recipient{countryCode, …}, parcels[]{number, length, width, height, actual_weight}, services[]{service_type, service_name,
 * payer_type, payment_status}, invoice{customerNumber, type, incoterm, exportReason, payerFeesCustoms, currency,
 * items[]{customerId, hsCode, name, nameEng, material, materialEng, madeInCountryCode, producerAndModel, actualWeight,
 * measurementCode, amount}}, onlineTracking{tracking_status_code}. Порядок сортування списку в документації не вказано.
 *
 * Персональні дані одержувача НІКОЛИ не читаються: з recipient береться лише countryCode; note, customerNote, адреси,
 * ПІБ, телефони, email одержувача, tracking[] і parcel_description пропускаються. Дані відправника (власника) читаються
 * лише для порівняння з налаштуваннями. clientOrder і customerNumber — вільний текст клієнта (людина могла вписати туди
 * ім'я): вони потрібні лише для зіставлення із замовленнями в пам'яті — не зберігаються, не показуються й не журналюються.
 */

/** Позиція митного інвойсу накладної (без вартості). */
export interface ListedInvoiceItem {
  customerId: string | null;
  hsCode: string | null;
  name: string | null;
  nameEng: string | null;
  material: string | null;
  materialEng: string | null;
  madeInCountryCode: string | null;
  producerAndModel: string | null;
  /** Вага всіх одиниць позиції, г. */
  actualWeight: number | null;
  amount: number | null;
  measurementCode: string | null;
}

export interface ListedParcel {
  /** Номер місця (для накладної з кількома місцями може відрізнятися від номера накладної). */
  number: string | null;
  lengthMm: number | null;
  widthMm: number | null;
  heightMm: number | null;
  weightGrams: number | null;
}

/** Послуга накладної: вид, назва й хто її оплачує (вартість не читається). */
export interface ListedService {
  /** service_type: MainService, AdditionalServices, InternationalServices… */
  type: string;
  name: string | null;
  /** payer_type: Sender / Recipient / ThirdPerson. */
  payerType: string | null;
  /** payment_status: Paid, NeedPay, ContractAfterPayment, FreeOfCharge, Holded. */
  paymentStatus: string | null;
}

/** Відправник накладної — лише для порівняння з налаштуваннями (реквізити власника). */
export interface ListedSender {
  countryCode: string | null;
  divisionId: string | null;
  companyTin: string | null;
  companyName: string | null;
  phone: string | null;
  email: string | null;
  name: string | null;
}

export interface ListedShipment {
  id: string | null;
  number: string | null;
  status: string | null;
  /** createdAt (або dateTime), як у відповіді. */
  createdAt: string | null;
  /** Видалено: status «Deleted» (або deletedAt, коли статусу у відповіді немає). */
  deleted: boolean;
  /**
   * deletedAt заповнено, але статус не «Deleted». Так кабінет може позначати й ЧИННУ накладну: за документацією v.2.0 deletedAt
   * отримує й накладна, від якої відв'язали платника — третю особу. Захист від дублів питає про таку людину.
   */
  deletionUnclear: boolean;
  /** Номери замовлення, які вказав клієнт (вільний текст — лише для зіставлення). */
  clientOrder: string | null;
  /** invoice.customerNumber — номер інвойсу клієнта (вільний текст — лише для зіставлення). */
  customerNumber: string | null;
  payerType: string | null;
  payerContractNumber: string | null;
  /** Стан оплати доставки: Paid, NeedPay, ContractAfterPayment… */
  paymentStatus: string | null;
  /** Валюта за договором платника (ISO 4217). */
  currencyCode: string | null;
  sender: ListedSender;
  /** Лише країна одержувача (ISO 3166-1 alpha-2). */
  recipientCountry: string | null;
  invoice: {
    type: string | null;
    incoterm: string | null;
    exportReason: string | null;
    payerFeesCustoms: string | null;
    currency: string | null;
  } | null;
  items: ListedInvoiceItem[];
  parcels: ListedParcel[];
  services: ListedService[];
  /** Назви основних послуг (service_type = MainService). */
  mainServices: string[];
  /** onlineTracking.tracking_status_code. */
  trackingCode: string | null;
}

/** Надіслано з України (країни відправника у відповіді немає — теж: кабінет український). */
export const isSentFromUkraine = (s: Pick<ListedShipment, "sender">): boolean => (s.sender.countryCode ?? "UA") === "UA";

/** Міжнародна накладна з України — такі самі створюватиме застосунок. */
export const isInternationalFromUkraine = (s: Pick<ListedShipment, "sender" | "recipientCountry">): boolean =>
  isSentFromUkraine(s) && s.recipientCountry !== null && s.recipientCountry !== "UA";

export interface ListedShipmentsPage {
  currentPage: number | null;
  lastPage: number | null;
  total: number | null;
  /** Скільки рядків було у відповіді — разом із некоректними, яких немає в items (порівнюється з total). */
  rows: number;
  items: ListedShipment[];
}

/** Найбільша кількість позицій інвойсу / місць однієї накладної, що розбираються (захист від завеликих відповідей). */
const MAX_ITEMS_PER_SHIPMENT = 100;
const MAX_PARCELS_PER_SHIPMENT = 50;

function obj(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function str(v: unknown, max = 255): string | null {
  if (typeof v === "number" && Number.isFinite(v)) return String(v).slice(0, max);
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t === "" ? null : t.slice(0, max);
}

function num(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && /^-?\d+(?:\.\d+)?$/.test(v.trim())) {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function positiveInt(v: unknown): number | null {
  const n = num(v);
  return n !== null && n > 0 ? Math.round(n) : null;
}

function country(v: unknown): string | null {
  const s = str(v, 8)?.toUpperCase() ?? null;
  return s && /^[A-Z]{2}$/.test(s) ? s : null;
}

function list(v: unknown, max: number): unknown[] {
  return Array.isArray(v) ? v.slice(0, max) : [];
}

function readSender(v: unknown): ListedSender {
  const s = obj(v);
  return {
    countryCode: country(s?.countryCode),
    divisionId: str(s?.divisionId, 40),
    companyTin: str(s?.companyTin, 40),
    companyName: str(s?.companyName, 255),
    phone: str(s?.phone, 40),
    email: str(s?.email, 255),
    name: str(s?.name, 255),
  };
}

function readItem(v: unknown): ListedInvoiceItem | null {
  const i = obj(v);
  if (!i) return null;
  return {
    customerId: str(i.customerId, 100),
    hsCode: str(i.hsCode, 20),
    name: str(i.name, 512),
    nameEng: str(i.nameEng, 512),
    material: str(i.material, 255),
    materialEng: str(i.materialEng, 255),
    madeInCountryCode: country(i.madeInCountryCode),
    producerAndModel: str(i.producerAndModel, 255),
    actualWeight: positiveInt(i.actualWeight),
    amount: positiveInt(i.amount),
    measurementCode: str(i.measurementCode, 40),
  };
}

function readParcel(v: unknown): ListedParcel | null {
  const p = obj(v);
  if (!p) return null;
  return {
    number: str(p.number, 64),
    lengthMm: positiveInt(p.length),
    widthMm: positiveInt(p.width),
    heightMm: positiveInt(p.height),
    weightGrams: positiveInt(p.actual_weight),
  };
}

/** Послуга без виду нічого не каже про оплату — пропускається. */
function readService(v: unknown): ListedService | null {
  const s = obj(v);
  const type = str(s?.service_type, 40);
  if (!s || !type) return null;
  return { type, name: str(s.service_name, 120), payerType: str(s.payer_type, 32), paymentStatus: str(s.payment_status, 40) };
}

/** Частини адреси, які порівнюються (назви — як у відповіді й запиті Nova Post). */
const ADDRESS_KEYS = ["city", "street", "building", "postCode"] as const;

export type RegistrationUse = "absent" | "same" | "different";

/**
 * Адреса реєстрації одержувача в накладній (вимога Nova Post для DE, SK, HU, FR) проти адреси доставки: немає / та сама /
 * інша. Лише висновок: самі адреси не повертаються. У відповіді поле — registrationAddressParts (у запиті —
 * registrationAddressRecipient, індекс — zipCode).
 */
export function registrationAddressUse(raw: unknown): { country: string | null; use: RegistrationUse; differs: string[] } | null {
  const recipient = obj(obj(raw)?.recipient);
  if (!recipient) return null;
  const norm = (v: unknown) => (str(v, 200) ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const read = (v: unknown) => {
    const a = obj(v);
    return Object.fromEntries(ADDRESS_KEYS.map((k) => [k, norm(a?.[k] ?? (k === "postCode" ? a?.zipCode : null))]));
  };
  const registration = read(recipient.registrationAddressParts ?? recipient.registrationAddressRecipient);
  const delivery = read(recipient.addressParts);
  const given = ADDRESS_KEYS.some((k) => registration[k] !== "");
  const differs = given ? ADDRESS_KEYS.filter((k) => registration[k] !== delivery[k]) : [];
  return { country: country(recipient.countryCode), use: !given ? "absent" : differs.length === 0 ? "same" : "different", differs };
}

/** Назви полів адреси одержувача, які є у відповіді (без значень): чи взагалі перевізник повертає адресу реєстрації. */
export const recipientFieldNames = (raw: unknown): string[] => Object.keys(obj(obj(raw)?.recipient) ?? {}).sort();

/** Одна накладна списку → лише дозволені поля. Не об'єкт → null. */
export function readListedShipment(raw: unknown): ListedShipment | null {
  const s = obj(raw);
  if (!s) return null;
  const invoice = obj(s.invoice);
  const recipient = obj(s.recipient);
  const tracking = obj(s.onlineTracking);
  const status = str(s.status, 64);
  const services = list(s.services, MAX_ITEMS_PER_SHIPMENT)
    .map(readService)
    .filter((sv): sv is ListedService => sv !== null);
  return {
    id: str(s.id, 64),
    number: str(s.number, 64),
    status,
    createdAt: str(s.createdAt, 40) ?? str(s.dateTime, 40),
    deleted: status === "Deleted" || (status === null && str(s.deletedAt, 40) !== null),
    deletionUnclear: status !== null && status !== "Deleted" && str(s.deletedAt, 40) !== null,
    clientOrder: str(s.clientOrder, 200),
    customerNumber: str(invoice?.customerNumber, 100),
    payerType: str(s.payerType, 32),
    payerContractNumber: str(s.payerContractNumber, 64),
    paymentStatus: str(s.paymentStatus, 40),
    currencyCode: str(s.currencyCode, 3)?.toUpperCase() ?? null,
    sender: readSender(s.sender),
    recipientCountry: country(recipient?.countryCode),
    invoice: invoice
      ? {
          type: str(invoice.type, 40),
          incoterm: str(invoice.incoterm, 10)?.toUpperCase() ?? null,
          exportReason: str(invoice.exportReason, 40),
          payerFeesCustoms: str(invoice.payerFeesCustoms, 32),
          currency: str(invoice.currency, 3)?.toUpperCase() ?? null,
        }
      : null,
    items: list(invoice?.items, MAX_ITEMS_PER_SHIPMENT)
      .map(readItem)
      .filter((i): i is ListedInvoiceItem => i !== null),
    parcels: list(s.parcels, MAX_PARCELS_PER_SHIPMENT)
      .map(readParcel)
      .filter((p): p is ListedParcel => p !== null),
    services,
    mainServices: services.filter((sv) => sv.type === "MainService" && sv.name !== null).map((sv) => sv.name!),
    trackingCode: str(tracking?.tracking_status_code, 10),
  };
}

/**
 * Сторінка відповіді GET /shipments → розібрані накладні (некоректні елементи пропускаються). null — у відповіді немає масиву
 * items, тобто це не список накладних (інша форма, повідомлення про помилку з HTTP 200): «накладних немає» з цього НЕ випливає.
 * Лічильники сторінок: v.1.0 — current_page / last_page, v.2.0 — currentPage / lastPage.
 */
export function readListedShipmentsPage(body: unknown): ListedShipmentsPage | null {
  const b = obj(body);
  if (!b || !Array.isArray(b.items)) return null;
  return {
    currentPage: positiveInt(b.current_page ?? b.currentPage),
    lastPage: positiveInt(b.last_page ?? b.lastPage),
    total: num(b.total),
    rows: b.items.length,
    items: b.items.map(readListedShipment).filter((s): s is ListedShipment => s !== null),
  };
}
