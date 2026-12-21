/**
 * Наявні накладні кабінету Nova Post (GET /shipments) для звірки з налаштуваннями застосунку — ЛИШЕ поля, потрібні
 * для звірки. Чиста функція: розбір відповіді без мережі й бази.
 *
 * Документація (Find Shipments List): https://api-portal.novapost.com/methods/methods/shipments.md — параметри запиту
 * `limit`, `page` (також `numbers[]`, `ids[]`, `senderDivisionId`); відповідь `current_page`, `last_page`, `per_page`,
 * `total`, `items[]` з полями id, number, status, createdAt, deletedAt, clientOrder, payerType, payerContractNumber,
 * sender{countryCode, divisionId, companyTin, companyName, phone, email, name}, recipient{countryCode, …}, parcels[]{length,
 * width, height, actual_weight}, services[]{service_type, service_name}, invoice{type, incoterm, exportReason,
 * payerFeesCustoms, currency, items[]{customerId, hsCode, name, nameEng, material, materialEng, madeInCountryCode,
 * producerAndModel, actualWeight, measurementCode, amount}}, onlineTracking{tracking_status_code}.
 * Порядок сортування списку в документації не вказано.
 *
 * Персональні дані одержувача НІКОЛИ не читаються: з recipient береться лише countryCode; note, customerNote, адреси,
 * ПІБ, телефони, email одержувача, tracking[] і parcel_description пропускаються. Дані відправника (власника) читаються
 * лише для порівняння з налаштуваннями — у результат звірки потрапляє тільки ознака «збігається / інше».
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
  lengthMm: number | null;
  widthMm: number | null;
  heightMm: number | null;
  weightGrams: number | null;
}

/** Відправник накладної — лише для порівняння з налаштуваннями (у результат значення не потрапляють). */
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
  deleted: boolean;
  clientOrder: string | null;
  payerType: string | null;
  payerContractNumber: string | null;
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
  /** Назви основних послуг (service_type = MainService). */
  mainServices: string[];
  /** onlineTracking.tracking_status_code. */
  trackingCode: string | null;
}

export interface ListedShipmentsPage {
  currentPage: number | null;
  lastPage: number | null;
  total: number | null;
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
    lengthMm: positiveInt(p.length),
    widthMm: positiveInt(p.width),
    heightMm: positiveInt(p.height),
    weightGrams: positiveInt(p.actual_weight),
  };
}

/** Одна накладна списку → лише дозволені поля. Не об'єкт → null. */
export function readListedShipment(raw: unknown): ListedShipment | null {
  const s = obj(raw);
  if (!s) return null;
  const invoice = obj(s.invoice);
  const recipient = obj(s.recipient);
  const tracking = obj(s.onlineTracking);
  return {
    id: str(s.id, 64),
    number: str(s.number, 64),
    status: str(s.status, 64),
    createdAt: str(s.createdAt, 40) ?? str(s.dateTime, 40),
    deleted: str(s.deletedAt, 40) !== null,
    clientOrder: str(s.clientOrder, 200),
    payerType: str(s.payerType, 32),
    payerContractNumber: str(s.payerContractNumber, 64),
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
    mainServices: list(s.services, MAX_ITEMS_PER_SHIPMENT)
      .map(obj)
      .filter((sv): sv is Record<string, unknown> => sv !== null && str(sv.service_type, 40) === "MainService")
      .map((sv) => str(sv.service_name, 120))
      .filter((n): n is string => n !== null),
    trackingCode: str(tracking?.tracking_status_code, 10),
  };
}

/** Сторінка відповіді GET /shipments → розібрані накладні (некоректні елементи пропускаються). */
export function readListedShipmentsPage(body: unknown): ListedShipmentsPage {
  const b = obj(body);
  const items = Array.isArray(b?.items) ? b.items : [];
  return {
    currentPage: positiveInt(b?.current_page),
    lastPage: positiveInt(b?.last_page),
    total: num(b?.total),
    items: items.map(readListedShipment).filter((s): s is ListedShipment => s !== null),
  };
}
