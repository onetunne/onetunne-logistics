/**
 * Незалежний інтерфейс інтеграцій перевізників.
 *
 * Кожен перевізник (тестовий, Nova Global, у майбутньому DHL/UPS/DPD/GLS…) — окремий адаптер.
 * Можливості різних перевізників відрізняються, тому адаптер явно декларує `capabilities`,
 * а необов'язкові методи викликаються лише якщо відповідна можливість = true.
 *
 * НЕ додавайте методи, яких немає в підтвердженій документації конкретного перевізника.
 */

export type CarrierCode = string;
export type CarrierMode = "test" | "live";

export interface CarrierCapabilities {
  /** Розрахунок вартості доставки (Checkout/CarrierService). */
  rates: boolean;
  /** Перевірка доступності доставки до країни/адреси. */
  availability: boolean;
  createShipment: boolean;
  updateShipment: boolean;
  cancelShipment: boolean;
  /** Друк накладних/інвойсів у форматі перевізника. */
  documents: boolean;
  tracking: boolean;
  returns: boolean;
  /** Пошук раніше створеного відправлення за нашим reference (потрібно для звірки після збою). */
  findByReference: boolean;
  /**
   * true — відповідь «не знайдено» від findShipmentByReference гарантує, що відправлення
   * НЕ існує (можна безпечно повторити створення). false — потрібен ручний розгляд.
   */
  referenceLookupAuthoritative: boolean;
  /** Види документів, які можна отримати через getDocument (якщо documents = true). */
  documentKinds?: readonly CarrierDocumentKind[];
}

export interface CarrierAddress {
  countryCode: string;
  city: string;
  postalCode: string | null;
  province: string | null;
  address1: string;
  address2: string | null;
  /**
   * Вулиця й номер будинку окремо — лише якщо однозначно виділяються з address1
   * (modules/customs/address-parts.ts). null — не виділено (адаптер вирішує: відмова з поясненням або address1).
   */
  street?: string | null;
  building?: string | null;
  /** Решта рядка address1 — квартира, поверх, назва будинку («Flat 3»); разом зі street і building це весь address1. */
  unit?: string | null;
}

export interface CarrierParty {
  name: string;
  company: string | null;
  phone: string;
  email: string | null;
  address: CarrierAddress;
  /** Відділення/склад перевізника (для відправника), якщо застосовно: номер (Nova Post — формат `32521/1`). */
  branchCode?: string | null;
  /**
   * Ідентифікатор відділення з довідника перевізника (Nova Post: `GET /divisions` → `items[].id`, у накладну —
   * `divisionId`). Має перевагу над branchCode.
   */
  branchId?: number | null;
  /** Податковий номер компанії (ЄДРПОУ/ІПН) — для митних документів, якщо відомий. */
  taxId?: string | null;
  /** EORI (ЄС), IOSS (ЄС, посилки до 150 EUR) — якщо відомі. */
  eori?: string | null;
  ioss?: string | null;
  /**
   * Адреса реєстрації (не доставки), якщо відома. Nova Post вимагає її для одержувачів у DE/SK/HU/FR
   * (recipient.registrationAddressRecipient). null/відсутня — адаптер не підставляє адресу доставки сам.
   */
  registrationAddress?: CarrierAddress | null;
}

export interface Money {
  /** Десятковий рядок, напр. "49.80". */
  amount: string;
  currency: string;
}

export interface ParcelSpec {
  packageCode: string | null;
  lengthCm: number | null;
  widthCm: number | null;
  heightCm: number | null;
  actualWeightGrams: number;
  volumetricWeightGrams: number | null;
  chargeableWeightGrams: number;
}

export interface CustomsItem {
  sku: string | null;
  /** Опис товару англійською (митний опис). */
  description: string;
  /** Опис товару мовою країни відправлення (укр.), якщо є. */
  descriptionLocal?: string | null;
  hsCode: string;
  countryOfOrigin: string;
  quantity: number;
  unitValue: Money;
  /** Вага ОДНІЄЇ одиниці, г. */
  weightGrams: number;
  /** Основний матеріал англійською / мовою відправника, якщо відомий. */
  material?: string | null;
  materialLocal?: string | null;
  /** Виробник і модель (для техніки), якщо відомі. */
  producerAndModel?: string | null;
  /**
   * Ідентифікатори товару для митниці ЄС (з 01.11.2026, коди C127–C129). Номер товару в магазині (M-PID):
   * SKU варіанта, а без SKU — номер варіанта Shopify (його теж призначає магазин). null — немає жодного.
   */
  merchantProductId?: string | null;
  /** Номер товару виробника / постачальника (NS-PID). Товари ONE TUNNE виробляє сам — той самий номер, що M-PID. */
  manufacturerProductId?: string | null;
  /** GTIN / EAN (S-PID) — лише коректний штрихкод варіанта (8, 12, 13 або 14 цифр із правильною контрольною цифрою). */
  gtin?: string | null;
}

/** Умови поставки: DAP — мита сплачує одержувач, DDP — відправник. */
export const INCOTERMS = ["DAP", "DDP"] as const;
export type Incoterm = (typeof INCOTERMS)[number];

/** Мета експорту (адаптер зіставляє з кодами перевізника). */
export const EXPORT_REASONS = ["sale", "personal", "repair", "return", "other"] as const;
export type ExportReason = (typeof EXPORT_REASONS)[number];

/** Дані комерційного інвойсу для митного оформлення. */
export interface CustomsDeclaration {
  /** Номер інвойсу (наш), напр. номер замовлення. */
  invoiceNumber: string;
  /** Дата інвойсу, YYYY-MM-DD. */
  invoiceDate: string;
  invoiceType: "commercial" | "proforma";
  incoterm: Incoterm;
  /**
   * Хто сплачує митні платежі (рішення для країни й вартості — modules/shipments/waybill.server.ts). null — рішення «платника
   * не передавати» (перевізник визначає сам); не задано — рішення не приймали, адаптер діє за умовою поставки.
   */
  dutiesPayer?: "Sender" | "Recipient" | null;
  exportReason: ExportReason;
  /** Загальна вартість товарів (валюта інвойсу). */
  totalValue: Money;
}

export interface CreateShipmentRequest {
  /** Наш стабільний ідентифікатор відправлення (ідемпотентність/звірка). */
  reference: string;
  orderNumber: string;
  sender: CarrierParty;
  recipient: CarrierParty;
  parcels: ParcelSpec[];
  customsItems: CustomsItem[];
  declaredValue: Money;
  serviceCode?: string | null;
  /** Митні дані інвойсу (міжнародні відправлення). */
  customs?: CustomsDeclaration | null;
}

export interface CreatedShipment {
  carrierShipmentId: string;
  waybillNumber: string;
  trackingNumber: string | null;
  createdAt: Date;
  /**
   * Етап 6 (WP5, docs/stage6-design.md §7.1): «Розрахунок перевізника, не рахунок» — вартість, яку перевізник повернув
   * у відповіді на СТВОРЕННЯ (додаткових запитів немає). Необов'язкове: відсутнє / null — оцінки немає. Пошкоджене чи
   * невідоме значення адаптер не передає (накладна від цього не стає помилкою).
   */
  reportedCost?: CarrierReportedCost | null;
}

/** Етап 6 (WP5): розрахунок вартості перевізника при створенні накладної (прогноз №1, не факт). */
export interface CarrierReportedCost {
  /** Десятковий рядок ≥ 0 (2 знаки), напр. "410.00". */
  amount: string;
  currency: string;
  /** Валюти у відповіді немає — взято з налаштувань (напр. novaPost.tariffCurrency), §7.1. */
  currencyAssumed: boolean;
  /** Тариф / тип доставки, з яким створено накладну (shipments.service_code), якщо відомий. */
  serviceCode?: string | null;
  /** Платник доставки, переданий перевізнику (Sender | Recipient | ThirdPerson), якщо відомий. */
  payer?: string | null;
}

export type LookupResult =
  | { found: true; shipment: CreatedShipment; cancelled: boolean }
  | { found: false; authoritative: boolean };

/**
 * Типи помилок перевізника:
 * - rejected — перевізник точно відхилив запит, накладна НЕ створена (помилка даних, 4xx);
 * - unavailable — запит точно не дійшов до перевізника (немає з'єднання до відправки, вимкнено);
 * - unknown_outcome — запит міг бути виконаний (тайм-аут, 5xx, обрив після відправки) → звірка;
 * - not_supported — можливість не підтримується адаптером;
 * - not_configured — немає ключів/документації (напр. Nova Global до отримання API);
 * - auth — помилка автентифікації.
 */
export type CarrierErrorKind =
  | "rejected"
  | "unavailable"
  | "unknown_outcome"
  | "not_supported"
  | "not_configured"
  | "auth";

export interface CarrierErrorDetail {
  /** Поле, якого стосується помилка (наш FieldPath, якщо адаптер зміг зіставити). */
  field?: string;
  /** Код помилки перевізника. */
  carrierCode?: string;
  message: string;
}

export class CarrierError extends Error {
  constructor(
    readonly kind: CarrierErrorKind,
    readonly carrier: CarrierCode,
    message: string,
    readonly details: CarrierErrorDetail[] = [],
  ) {
    super(message);
    this.name = "CarrierError";
  }

  /** true, якщо перевізник МІГ створити відправлення. */
  get outcomeUnknown(): boolean {
    return this.kind === "unknown_outcome";
  }
}

export interface CarrierCallOptions {
  signal?: AbortSignal;
}

export interface CarrierAdapter {
  readonly code: CarrierCode;
  readonly displayName: string;
  readonly mode: CarrierMode;
  readonly capabilities: CarrierCapabilities;

  createShipment(req: CreateShipmentRequest, opts?: CarrierCallOptions): Promise<CreatedShipment>;
  findShipmentByReference(reference: string, opts?: CarrierCallOptions): Promise<LookupResult>;
  cancelShipment(waybillNumber: string, opts?: CarrierCallOptions): Promise<{ cancelled: boolean }>;

  /**
   * Сухий прогін створення: перевіряє запит за правилами перевізника БЕЗ мережі (нічого не створюється й не надсилається).
   * Порожній масив — перевізник не має зауважень до даних. Необов'язковий: адаптер без нього — перевірки немає.
   */
  validateShipmentRequest?(req: CreateShipmentRequest): Promise<CarrierErrorDetail[]>;

  // --- Додаткові можливості. Викликати лише якщо відповідне capabilities.* = true. ---
  quoteRates?(req: RateRequest, opts?: CarrierCallOptions): Promise<RateQuote[]>;
  checkAvailability?(countryCode: string, opts?: CarrierCallOptions): Promise<{ available: boolean }>;
  /** Пакетне відстеження: результат для кожного знайденого номера (невідомі номери пропускаються). */
  getTracking?(waybillNumbers: string[], opts?: CarrierCallOptions): Promise<TrackingSnapshot[]>;
  /**
   * Детальне відстеження ОДНОГО номера з пов'язаними відправленнями й причинами недоставки (Nova Post: FullTracking
   * з withCreatedOnTheBasis / withUndeliveryReason). Лише для посилок з ознаками повернення / відмови (окремий запит на
   * номер — пов'язані записи відповіді не мають номера батьківського відправлення). null — номер невідомий перевізнику.
   */
  getTrackingDetails?(waybillNumber: string, opts?: CarrierCallOptions): Promise<TrackingSnapshot | null>;
  /** Перевізник із кількома методами відстеження: який із них працює; restore — стан, збережений до перезапуску. */
  readonly trackingMethods?: { state(): TrackingMethodState; restore(state: TrackingMethodState): void };
  /** Документ перевізника (PDF тощо) для створеного відправлення. Види — capabilities.documentKinds. */
  getDocument?(shipment: ShipmentRef, kind: CarrierDocumentKind, opts?: CarrierCallOptions): Promise<CarrierDocument>;
  /** Дані для передачі трек-номера в Shopify (назва перевізника зі списку Shopify і публічне посилання). */
  trackingInfo?(trackingNumber: string): ShopifyTrackingInfo;
}

// --- Типи для додаткових можливостей ---

export interface ShipmentRef {
  carrierShipmentId: string | null;
  waybillNumber: string;
}

export interface RateItem {
  hsCode: string | null;
  quantity: number;
  unitValue: Money;
  weightGrams: number;
}

export interface RateRequest {
  /** Адреса відправника (з налаштувань). */
  origin: CarrierAddress;
  destination: CarrierAddress;
  parcels: ParcelSpec[];
  declaredValue: Money;
  /** Товари (для оцінки мит і податків, якщо перевізник це підтримує). */
  items?: RateItem[];
  incoterm?: Incoterm;
  /** Хто сплачує митні платежі — те саме значення, що й у накладній (CustomsDeclaration.dutiesPayer). */
  dutiesPayer?: "Sender" | "Recipient" | null;
  /** Мета експорту; не задано — з налаштувань адаптера. */
  exportReason?: ExportReason;
}

export interface RateQuote {
  serviceCode: string;
  serviceName: string;
  price: Money;
  minDeliveryDays: number | null;
  maxDeliveryDays: number | null;
  /** Орієнтовна дата доставки від перевізника (YYYY-MM-DD), якщо є. */
  estimatedDeliveryDate?: string | null;
  /** Оцінка мит/податків, якщо перевізник повертає. */
  dutiesEstimate?: Money | null;
}

export interface ShopifyTrackingInfo {
  /** Назва перевізника для Shopify (бажано зі списку підтримуваних Shopify). */
  company: string;
  number: string;
  url: string | null;
}

export type TrackingStatus =
  | "created"
  | "accepted"
  | "in_transit"
  | "customs"
  | "out_for_delivery"
  | "delivered"
  | "failed_attempt"
  /**
   * Посилка повертається відправнику (відмова одержувача, повернення за замовленням відправника, автоповернення після
   * строку зберігання, повернення нерозмитненого вантажу). Визначає модуль відстеження за кодами / подіями перевізника
   * (не таблиця кодів адаптера): посилка ще НЕ в відправника — «returned» лише коли повернення фактично завершилось.
   */
  | "returning"
  | "returned"
  | "lost"
  | "exception"
  | "cancelled"
  | "unknown";

/**
 * Ознаки повернення відправнику (carrier-neutral): адаптер позначає подію / поточний статус (TrackingEvent.marker,
 * TrackingSnapshot.marker), модуль відстеження зберігає першу ознаку в shipments.return_reason і показує статус
 * «returning». refused — відмова одержувача; return_ordered — відправник замовив повернення; auto_return —
 * автоматичне повернення відправнику (зазвичай — одержувач не забрав посилку за строк зберігання); uncleared —
 * повернення нерозмитненого вантажу; preparing — підготовка до повернення; return_shipment — перевізник створив
 * зворотне відправлення (без точнішої причини).
 */
export const TRACKING_RETURN_REASONS = ["refused", "return_ordered", "auto_return", "uncleared", "preparing", "return_shipment"] as const;
export type TrackingReturnReason = (typeof TRACKING_RETURN_REASONS)[number];

/**
 * Ознаки зміни маршруту — НЕ повернення (статус лишається за кодом перевізника), але подальше «закриття» відправлення
 * перевізником вже не доводить доставку одержувачу (посилку могли переадресувати, утилізувати, передати іншому
 * відправленню): таке закриття підтверджує людина. redirect — переадресація; utilization — утилізація; redelivery —
 * повторна доставка окремим відправленням; transfer_point — повернення в пункт передачі (не відправнику).
 */
export const TRACKING_DIVERSION_REASONS = ["redirect", "utilization", "redelivery", "transfer_point"] as const;
export type TrackingDiversionReason = (typeof TRACKING_DIVERSION_REASONS)[number];

/** Ознака повернення або зміни маршруту (shipments.return_reason). */
export type TrackingMarker = TrackingReturnReason | TrackingDiversionReason;

export function isTrackingReturnReason(value: unknown): value is TrackingReturnReason {
  return typeof value === "string" && (TRACKING_RETURN_REASONS as readonly string[]).includes(value);
}

export function isTrackingMarker(value: unknown): value is TrackingMarker {
  return isTrackingReturnReason(value) || (typeof value === "string" && (TRACKING_DIVERSION_REASONS as readonly string[]).includes(value));
}

export interface TrackingEvent {
  status: TrackingStatus;
  /** Код статусу перевізника (стабільний, на ньому будується логіка адаптера). */
  code: string | null;
  occurredAt: Date;
  location: string | null;
  description: string | null;
  /**
   * Назва події перевізника без перекладу (Nova Post: поле `event` FullTracking, напр. "UndeliveryReasonsClient",
   * "OrderCargoReturn", "ArrivalSenderWarehouse"). Доповнює код: кілька подій можуть мати один код. null — немає.
   */
  eventType?: string | null;
  /**
   * Подія доводить, що перевізник ФІЗИЧНО отримав посилку (прийняв у відділенні / забрав кур'єр / посилка рухається
   * мережею). Визначає адаптер за документованими кодами й назвами подій. undefined — адаптер цього не визначає:
   * модуль відстеження вирішує за статусом події (accepted і далі в дорозі, доставка, повернення).
   */
  confirmsHandover?: boolean;
  /** Ознака повернення / зміни маршруту в цій події (адаптер); null / undefined — немає. */
  marker?: TrackingMarker | null;
}

/** Відправлення, створене перевізником на основі цього (Nova Post FullTracking `createdOnTheBasis`). */
export interface TrackingRelatedShipment {
  /** Номер створеного відправлення (напр. зворотна накладна). */
  number: string;
  type: "Return" | "Redirecting" | "Utilization" | "Redelivery";
  createdAt: Date | null;
}

/** Причина недоставки (Nova Post FullTracking `undeliveryReasons`) — лише назва причини перевізника й дата. */
export interface TrackingUndeliveryReason {
  reason: string | null;
  at: Date | null;
}

export interface TrackingSnapshot {
  waybillNumber: string;
  status: TrackingStatus;
  carrierStatusCode: string | null;
  carrierStatusText: string | null;
  /** Час останньої зміни статусу у перевізника. */
  statusAt: Date | null;
  /** Події в хронологічному порядку (найстаріша перша). */
  events: TrackingEvent[];
  /**
   * Поточний статус доводить фізичне отримання посилки перевізником (див. TrackingEvent.confirmsHandover).
   * undefined — адаптер цього не визначає (модуль відстеження вирішує за статусом).
   */
  confirmsHandover?: boolean;
  /** Ознака повернення / зміни маршруту в поточному статусі (адаптер); null / undefined — немає. */
  marker?: TrackingMarker | null;
  /**
   * Пов'язані відправлення (повернення, переадресація, утилізація, повторна доставка) — лише з детального запиту одного
   * номера (CarrierAdapter.getTrackingDetails); undefined — не запитувалися.
   */
  related?: TrackingRelatedShipment[];
  /** Причини недоставки — лише з детального запиту одного номера; undefined — не запитувалися. */
  undeliveryReasons?: TrackingUndeliveryReason[];
  /** Запасний метод перевізника, який дав знімок (Nova Post: NOVA_POST_TRACKING_SOURCES); undefined — основний метод. */
  source?: string;
  /** "document" — відомий лише стан ДОКУМЕНТА перевізника, а не рух посилки; undefined / "movement" — рух. */
  basis?: "movement" | "document";
}

/** Один запит до одного методу відстеження — без номерів і текстів перевізника. */
export interface TrackingAttempt {
  source: string;
  /** Формат номерів (Nova Post: ua / world / other). */
  format: string;
  requested: number;
  found: number;
  /** HTTP-статус; null — відповіді не було (мережа, тайм-аут, немає токена). */
  status: number | null;
  /** Чому нічого не знайдено: not_found, bad_format, not_owned, empty, other_numbers, no_status або вид помилки; null — знайдено. */
  reason: string | null;
}

/** Який метод відстеження зараз працює (зберігається між перезапусками й показується власнику). */
export interface TrackingMethodState {
  working: { format: string; source: string; movement: boolean; hitAt: string }[];
  /** Останній обхід методів (перший запит, щоденна перевірка кращих методів). */
  attempts: TrackingAttempt[];
  attemptsAt: string | null;
}

export const CARRIER_DOCUMENT_KINDS = ["label", "invoice", "customs_declaration"] as const;
export type CarrierDocumentKind = (typeof CARRIER_DOCUMENT_KINDS)[number];

export interface CarrierDocument {
  kind: CarrierDocumentKind;
  format: "pdf" | "zpl" | "png";
  contentType: string;
  content: Uint8Array;
  fileName: string;
}

export interface CarrierRegistry {
  get(code: CarrierCode): CarrierAdapter | undefined;
  list(): CarrierAdapter[];
  /** Перевізник за замовчуванням для створення накладних (з налаштувань). */
  getDefault(): CarrierAdapter | undefined;
}
