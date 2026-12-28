/**
 * Комерційний інвойс / проформа для міжнародного відправлення (митні дані товарів).
 *
 * Чистий модуль (без БД/мережі): замовлення + товари + налаштування → модель інвойсу.
 * Використовується для: друку інвойсу застосунку, митних даних запиту до перевізника
 * (CreateShipmentRequest.customs + customsItems) і перевірки повноти митних даних.
 *
 * Дані не вигадуються: відсутні HS-код/країна походження/опис позначаються в `missing`.
 * Митні дані позицій — ЛИШЕ з товару (Shopify або «Товари»): описи й матеріал «за замовчуванням» із налаштувань не
 * підставляються (рішення власника 2026-12-19), номер виробника або постачальника для митниці ЄС — лише з підтвердженням
 * власника (customs.manufacturerConfirmed). Назва товару замість опису — лише для показу (друк), не для перевізника.
 */
import { addMoney, fromMinor, isDecimalString, multiplyMoney, toMinor } from "~/lib/money";
import { effectiveLineQuantity } from "~/modules/inventory/quantities";
import { isKnownWeight, lineWeighedAsParcel, normalizeHsCode } from "~/modules/validation";
import { isOrganizationSender, type AllSettings } from "~/modules/settings/schema";
import type { CustomsDeclaration, CustomsItem, ExportReason, Incoterm } from "~/integrations/carriers/types";

export interface InvoiceOrderInput {
  orderNumber: string;
  currency: string;
  /**
   * Сума позицій ПІСЛЯ всіх знижок (Shopify Order.subtotalPriceSet: «after discounts»; податок включено так само,
   * як у цінах позицій). Ціни позицій — ДО знижок (LineItem.originalUnitPriceSet), тому різниця — знижка.
   * Відсутнє значення → ціни позицій без змін.
   */
  subtotal?: string | null;
  shippingPaid: string;
  email: string | null;
  shipFirstName: string | null;
  shipLastName: string | null;
  shipCompany: string | null;
  shipAddress1: string | null;
  shipAddress2: string | null;
  shipCity: string | null;
  shipProvince: string | null;
  shipPostalCode: string | null;
  shipCountryCode: string | null;
  shipPhone: string | null;
  /**
   * Вага зваженої посилки, г (orders.parcel_weight_grams): вага ЄДИНОЇ позиції, якщо ваги товару немає. Для кількох позицій не
   * використовується — поділити її між ними означало б вигадати вагу. null / не передано — посилку не зважували.
   */
  parcelWeightGrams?: number | null;
}

export interface InvoiceItemInput {
  title: string;
  sku: string | null;
  /** Замовлена кількість (Shopify LineItem.quantity — разом із поверненими й видаленими одиницями). */
  quantity: number;
  /**
   * Етап 5: кількість до відправлення (Shopify LineItem.currentQuantity — без повернених і видалених одиниць).
   * Саме її декларує інвойс (і митні позиції запиту): ті самі одиниці пакуються, зважуються й списуються зі складу
   * (effectiveLineQuantity). null / не передано — як quantity (демо, позиції до етапу 5).
   */
  currentQuantity?: number | null;
  unitPrice: string;
  /**
   * Етап 5: ціна одиниці після ВСІХ знижок — Shopify LineItem.discountedUnitPriceAfterAllDiscountsSet (shopMoney, та
   * сама валюта, що й unitPrice): «The approximate unit price … This value includes discounts applied to refunded and
   * removed quantities» (2026-10). Якщо є в усіх позиціях — це митна вартість одиниці (customsUnitValues); null / не
   * передано (позиції до етапу 5, демо) — розподіл subtotal (transactionUnitValues).
   */
  discountedUnitPrice?: string | null;
  currency: string;
  variant: {
    sku: string | null;
    weightGrams: number | null;
    hsCode: string | null;
    countryOfOrigin: string | null;
    customsDescription: string | null;
    customsDescriptionLocal?: string | null;
    material?: string | null;
    /** Штрихкод варіанта Shopify (GTIN/EAN — лише якщо коректний, див. gtinOf). */
    barcode?: string | null;
    /** GID варіанта Shopify (gid://shopify/ProductVariant/<номер>) — номер товару в магазині, якщо немає SKU. */
    shopifyVariantId?: string | null;
  } | null;
}

export interface InvoiceParty {
  name: string;
  company: string | null;
  taxId: string | null;
  eori: string | null;
  ioss: string | null;
  phone: string | null;
  email: string | null;
  addressLines: string[];
  countryCode: string;
}

export interface InvoiceLine {
  position: number;
  sku: string | null;
  title: string;
  /** Митний опис англійською (або назва товару, якщо опису немає — тоді є в missing). Для показу. */
  description: string;
  /** Митний опис англійською ЛИШЕ з даних товару (null — немає): саме він іде перевізнику. */
  customsDescription: string | null;
  descriptionLocal: string | null;
  material: string | null;
  /** Матеріал українською: у даних товару такого поля немає, а «матеріал за замовчуванням» більше не підставляється. */
  materialLocal?: string | null;
  hsCode: string | null;
  countryOfOrigin: string | null;
  quantity: number;
  unitValue: string;
  lineValue: string;
  unitWeightGrams: number | null;
  lineWeightGrams: number | null;
  /**
   * Номер товару в магазині для митниці ЄС (M-PID, з 01.11.2026): SKU, а без нього — номер варіанта Shopify.
   * null — немає ні SKU, ні варіанта Shopify (накладну до ЄС перевізник не прийме).
   */
  productId: string | null;
  /** Звідки productId: SKU або номер варіанта Shopify (показується в перевірці перед створенням). */
  productIdSource: "sku" | "shopify_variant" | null;
  /**
   * Номер виробника або постачальника (NS-PID, митниця ЄС): = productId лише коли власник підтвердив, що товари виробляє сам магазин
   * (customs.manufacturerConfirmed); інакше null — накладна до ЄС не створюється (дані не вигадуються).
   */
  manufacturerProductId: string | null;
  /** GTIN / EAN зі штрихкоду варіанта — лише коректний (gtinOf), інакше null. */
  gtin: string | null;
}

export type InvoiceMissingField = "hsCode" | "countryOfOrigin" | "customsDescription" | "weight";

export interface CommercialInvoice {
  number: string;
  /** YYYY-MM-DD (Europe/Kyiv). */
  date: string;
  type: "commercial" | "proforma";
  incoterm: Incoterm;
  exportReason: ExportReason;
  currency: string;
  seller: InvoiceParty;
  buyer: InvoiceParty;
  lines: InvoiceLine[];
  goodsTotal: string;
  shippingCharge: string;
  total: string;
  totalWeightGrams: number;
  /** Вага позиції — вага зваженої посилки разом із пакуванням: у друці підсумок не можна назвати вагою нетто. */
  weightIncludesPackaging?: boolean;
  waybillNumber: string | null;
  /** Відсутні митні дані по позиціях: [{position, field}]. Порожньо — інвойс повний. */
  missing: { position: number; field: InvoiceMissingField }[];
}

/** Дата у часовому поясі Києва, YYYY-MM-DD. */
export function kyivDate(value: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit", day: "2-digit" }).format(value);
}

/** Номер інвойсу: стабільний для замовлення (лише латиниця/цифри/дефіс). */
export function invoiceNumberFor(orderNumber: string): string {
  return `INV-${orderNumber.replace(/[^A-Za-z0-9-]/g, "")}`;
}

/**
 * Митна вартість одиниці = ціна угоди (фактично сплачена, після знижок). Знижка (Σ ціна до знижок × кількість −
 * subtotal) розподіляється між рядками пропорційно їхній вартості (BigInt, метод найбільших залишків), потім
 * ділиться на кількість з округленням до цента (рядок = ціна × кількість, тож сума може відрізнятися від subtotal
 * не більше ніж на половину цента на одиницю). Без знижки або без subtotal — ціни без змін.
 * Обмеження: рядки, що не входять у subtotal (подарункові картки, чайові), Shopify не позначено в наших даних —
 * для них розподіл неточний (такі позиції й без того не мають бути в митному інвойсі).
 */
export function transactionUnitValues(items: readonly { unitPrice: string; quantity: number }[], subtotal: string | null | undefined): string[] {
  const original = items.map((i) => i.unitPrice);
  if (!subtotal || !isDecimalString(subtotal) || !items.every((i) => isDecimalString(i.unitPrice))) return original;
  const lines = items.map((i) => (i.quantity > 0 ? toMinor(i.unitPrice) * BigInt(i.quantity) : 0n));
  const sum = lines.reduce((a, b) => a + b, 0n);
  let discount = sum - toMinor(subtotal);
  if (sum <= 0n || discount <= 0n) return original;
  if (discount > sum) discount = sum;
  const shares = lines.map((l) => (discount * l) / sum);
  let rest = discount - shares.reduce((a, b) => a + b, 0n);
  const byRemainder = lines
    .map((l, index) => ({ index, rem: (discount * l) % sum }))
    .sort((a, b) => (a.rem === b.rem ? a.index - b.index : a.rem > b.rem ? -1 : 1));
  for (const { index } of byRemainder) {
    if (rest <= 0n) break;
    if (lines[index]! - shares[index]! <= 0n) continue;
    shares[index]! += 1n;
    rest -= 1n;
  }
  return items.map((item, i) => {
    if (item.quantity <= 0) return item.unitPrice;
    const q = BigInt(item.quantity);
    const lineAfter = lines[i]! - shares[i]!;
    return fromMinor((2n * lineAfter + q) / (2n * q));
  });
}

const clean = (v: string | null | undefined): string | null => {
  const t = (v ?? "").trim();
  return t === "" ? null : t;
};

const isUnitAmount = (v: string | null | undefined): v is string => typeof v === "string" && isDecimalString(v) && toMinor(v) >= 0n;

/**
 * Штрихкод → GTIN (S-PID для митниці ЄС), лише якщо це справжній GTIN: 8, 12, 13 або 14 цифр і правильна контрольна
 * цифра GS1 (ваги 3/1 справа наліво без контрольної). Внутрішні коди складу, ISBN-10, текст — null (не передаються:
 * S-PID надсилається лише «якщо такий ідентифікатор існує»).
 */
export function gtinOf(barcode: string | null | undefined): string | null {
  const v = (barcode ?? "").trim();
  if (!/^(?:\d{8}|\d{12}|\d{13}|\d{14})$/.test(v) || /^0+$/.test(v)) return null;
  const digits = [...v].map(Number);
  const check = digits.pop()!;
  let sum = 0;
  for (let i = digits.length - 1, weight = 3; i >= 0; i -= 1, weight = weight === 3 ? 1 : 3) sum += digits[i]! * weight;
  return (10 - (sum % 10)) % 10 === check ? v : null;
}

/** GID варіанта Shopify → його номер (той, що в посиланні `?variant=<номер>` вітрини). Інший формат — null. */
export function shopifyVariantNumber(gid: string | null | undefined): string | null {
  const v = (gid ?? "").trim();
  const m = /^(?:gid:\/\/shopify\/ProductVariant\/)?(\d{1,30})$/.exec(v);
  return m ? m[1]! : null;
}

/**
 * Митна вартість одиниці кожної позиції.
 * - Усі позиції мають ціну після всіх знижок від Shopify (discountedUnitPrice, LineItem.
 *   discountedUnitPriceAfterAllDiscountsSet) — вона й є вартістю одиниці: знижка на одиницю з урахуванням знижок на
 *   повернені й видалені одиниці, незалежно від того, як Shopify змінює subtotal після редагування замовлення.
 * - Інакше (хоч одна позиція без неї — збережена до етапу 5 або демо) — для ВСІХ позицій розподіл subtotal
 *   (transactionUnitValues): змішування двох джерел розподілило б знижку двічі або не розподілило зовсім.
 */
export function customsUnitValues(
  items: readonly { unitPrice: string; quantity: number; discountedUnitPrice?: string | null }[],
  subtotal: string | null | undefined,
): string[] {
  if (items.length > 0 && items.every((i) => isUnitAmount(i.discountedUnitPrice))) {
    return items.map((i) => fromMinor(toMinor(i.discountedUnitPrice!)));
  }
  return transactionUnitValues(items, subtotal);
}

/**
 * Матеріал українською (`material` Nova Post) — лише точні відповідники, які вже є в прийнятих накладних власника. Інше
 * значення не перекладається: тоді `material` = англійська назва (документація Nova Post має такі приклади).
 */
const MATERIAL_LOCAL: ReadonlyMap<string, string> = new Map([
  ["steel", "сталь"],
  ["plastic, metal, rubber", "пластик, метал, гума"],
]);

export function materialLocalOf(material: string | null): string | null {
  return material ? (MATERIAL_LOCAL.get(material.trim().replace(/\s+/g, " ").toLowerCase()) ?? null) : null;
}

/**
 * Позиції, що фізично відправляються (одне джерело для інвойсу, митних позицій і задекларованої вартості запиту):
 * кількість — effectiveLineQuantity (Shopify currentQuantity), позиції з нульовою кількістю (повністю повернені або
 * видалені редагуванням) не декларуються. unitValue — митна вартість одиниці (customsUnitValues), помножена на кількість
 * до відправлення.
 * Джерело вартості одиниці: LineItem.discountedUnitPriceAfterAllDiscountsSet (точна, якщо є в усіх позиціях); для
 * позицій без неї — розподіл Order.subtotalPriceSet («after discounts and before returns», shopify.dev, Order, 2026-10)
 * на ЗАМОВЛЕНІ кількості (LineItem.quantity — «including refunded and removed units»). Обмеження розподілу: якщо Shopify
 * зменшує subtotalPriceSet при видаленні одиниць редагуванням (документацією не визначено), різниця вважається знижкою
 * й вартість одиниці занижується — тому розподіл лише запасний варіант для позицій, збережених до етапу 5.
 */
export function shippedInvoiceLines<T extends InvoiceItemInput>(
  items: readonly T[],
  subtotal: string | null | undefined,
): Array<{ item: T; quantity: number; unitValue: string }> {
  const unitValues = customsUnitValues(items, subtotal);
  return items
    .map((item, index) => ({ item, quantity: effectiveLineQuantity(item), unitValue: unitValues[index]! }))
    .filter((l) => l.quantity > 0);
}

/** Вага посилки з однією позицією → вага одиниці товару, г (ціле число, ніколи не 0). Вага позиції — уся вага посилки. */
export function parcelWeightPerUnit(parcelWeightGrams: number, quantity: number): number {
  return Math.max(1, Math.round(parcelWeightGrams / quantity));
}

export function buildCommercialInvoice(input: {
  order: InvoiceOrderInput;
  items: InvoiceItemInput[];
  settings: Pick<AllSettings, "shipper" | "customs">;
  issuedAt: Date;
  waybillNumber?: string | null;
}): CommercialInvoice {
  const { order, items, settings } = input;
  const s = settings.shipper;
  const manufacturerConfirmed = settings.customs.manufacturerConfirmed === true;
  const missing: CommercialInvoice["missing"] = [];
  // Лише одиниці, що відправляються (ті самі, що пакуються й зважуються): повернені/видалені не декларуються.
  const shipped = shippedInvoiceLines(items, order.subtotal);
  // Єдина позиція без ваги товару, а посилку зважено: її вага — вага посилки (те саме правило, що в перевірці даних).
  const weighed =
    lineWeighedAsParcel(shipped, order.parcelWeightGrams) && !isKnownWeight(shipped[0]!.item.variant?.weightGrams) ? order.parcelWeightGrams! : null;
  const lines: InvoiceLine[] = shipped.map(({ item, quantity, unitValue }, index) => {
    const position = index + 1;
    const v = item.variant;
    const hsCode = normalizeHsCode(v?.hsCode ?? "") ?? null;
    const origin = clean(v?.countryOfOrigin)?.toUpperCase() ?? null;
    const ownDescription = clean(v?.customsDescription);
    const ownMaterial = clean(v?.material);
    const weight = isKnownWeight(v?.weightGrams) ? v.weightGrams : weighed === null ? null : parcelWeightPerUnit(weighed, quantity);
    if (!hsCode) missing.push({ position, field: "hsCode" });
    if (!origin) missing.push({ position, field: "countryOfOrigin" });
    if (!ownDescription) missing.push({ position, field: "customsDescription" });
    if (weight === null) missing.push({ position, field: "weight" });
    const sku = clean(v?.sku) ?? clean(item.sku);
    const variantNumber = shopifyVariantNumber(v?.shopifyVariantId);
    const productId = sku ?? variantNumber;
    return {
      position,
      sku,
      productId,
      productIdSource: sku ? "sku" : variantNumber ? "shopify_variant" : null,
      manufacturerProductId: manufacturerConfirmed ? productId : null,
      gtin: gtinOf(v?.barcode),
      title: item.title,
      description: ownDescription ?? item.title,
      customsDescription: ownDescription,
      descriptionLocal: clean(v?.customsDescriptionLocal),
      material: ownMaterial,
      materialLocal: materialLocalOf(ownMaterial),
      hsCode,
      countryOfOrigin: origin,
      quantity,
      unitValue,
      lineValue: multiplyMoney(unitValue, quantity),
      unitWeightGrams: weight,
      lineWeightGrams: weighed ?? (weight === null ? null : weight * quantity),
    };
  });
  const goodsTotal = addMoney("0.00", ...lines.map((l) => l.lineValue));
  const shippingCharge = addMoney("0.00", order.shippingPaid || "0");
  const buyerName = [order.shipFirstName, order.shipLastName].filter((x) => clean(x)).join(" ");
  return {
    number: invoiceNumberFor(order.orderNumber),
    date: kyivDate(input.issuedAt),
    type: settings.customs.invoiceType,
    incoterm: settings.customs.incoterm,
    exportReason: settings.customs.exportReason,
    currency: order.currency,
    seller: {
      name: s.contactName,
      company: isOrganizationSender(s) ? clean(s.companyName) : null,
      taxId: clean(s.taxId),
      eori: clean(s.eori),
      // IOSS продавця — для посилок до ЄС до 150 EUR (ПДВ сплачено при продажу).
      ioss: clean(s.ioss),
      phone: clean(s.phone),
      email: clean(s.email),
      addressLines: [s.address1, s.address2, [s.postalCode, s.city].filter((x) => clean(x)).join(" ")].filter((x) => clean(x)),
      countryCode: s.countryCode,
    },
    buyer: {
      name: buyerName,
      company: clean(order.shipCompany),
      taxId: null,
      eori: null,
      ioss: null,
      phone: clean(order.shipPhone),
      email: clean(order.email),
      addressLines: [
        order.shipAddress1 ?? "",
        order.shipAddress2 ?? "",
        [order.shipPostalCode, order.shipCity].filter((x) => clean(x)).join(" "),
        order.shipProvince ?? "",
      ].filter((x) => clean(x)),
      countryCode: order.shipCountryCode ?? "",
    },
    lines,
    goodsTotal,
    shippingCharge,
    total: addMoney(goodsTotal, shippingCharge),
    totalWeightGrams: lines.reduce((sum, l) => sum + (l.lineWeightGrams ?? 0), 0),
    ...(weighed === null ? {} : { weightIncludesPackaging: true }),
    waybillNumber: input.waybillNumber ?? null,
    missing,
  };
}

/** Митна декларація для запиту до перевізника. */
export function toCustomsDeclaration(invoice: CommercialInvoice): CustomsDeclaration {
  return {
    invoiceNumber: invoice.number,
    invoiceDate: invoice.date,
    invoiceType: invoice.type,
    incoterm: invoice.incoterm,
    exportReason: invoice.exportReason,
    totalValue: { amount: invoice.goodsTotal, currency: invoice.currency },
  };
}

/** Позиції інвойсу → митні позиції запиту до перевізника. */
export function toCustomsItems(invoice: CommercialInvoice): CustomsItem[] {
  return invoice.lines.map((l) => ({
    sku: l.sku,
    // Лише опис товару: немає — порожньо (перевізник отримає відмову до запиту; назву товару не підставляємо).
    description: l.customsDescription ?? "",
    descriptionLocal: l.descriptionLocal,
    hsCode: l.hsCode ?? "",
    countryOfOrigin: l.countryOfOrigin ?? "",
    quantity: l.quantity,
    unitValue: { amount: l.unitValue, currency: invoice.currency },
    weightGrams: l.unitWeightGrams ?? 0,
    material: l.material,
    materialLocal: l.materialLocal ?? null,
    producerAndModel: null,
    merchantProductId: l.productId,
    // Номер виробника (постачальника) = номер у магазині лише з підтвердженням власника «товари виробляємо самі» (customs.manufacturerConfirmed).
    manufacturerProductId: l.manufacturerProductId,
    gtin: l.gtin,
  }));
}

/** Митні дані, фактично надіслані перевізнику (знімок запиту відправлення shipments.requestSnapshot). */
export interface SentCustomsData {
  customs?: CustomsDeclaration | null;
  customsItems?: CustomsItem[] | null;
  /** Посилка запиту та звідки її вага («manual» — посилку зважили). */
  parcels?: ReadonlyArray<{ actualWeightGrams?: number | null }> | null;
  parcelWeightSource?: string | null;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isMoney = (m: unknown): m is { amount: string; currency: string } =>
  Boolean(m) && typeof (m as { amount?: unknown }).amount === "string" && isDecimalString((m as { amount: string }).amount);

/**
 * Друкований інвойс має збігатися з електронним інвойсом перевізника (той самий номер). Якщо запит уже надіслано,
 * дата, тип, Incoterms, причина експорту і митні дані позицій (HS-код, походження, опис, кількість, вартість, вага)
 * беруться зі знімка запиту, а не з поточних налаштувань/товарів (вони могли змінитися після створення накладної,
 * а повтор після збою міг надіслати іншу дату). Дані сторін (адреси) — поточні: у знімку їх немає (без персональних даних).
 * Немає знімка або він іншого формату — інвойс без змін.
 */
export function withSentCustomsData(invoice: CommercialInvoice, sent: SentCustomsData | null | undefined): CommercialInvoice {
  const customs = sent?.customs;
  if (!customs || typeof customs !== "object" || !DATE_RE.test(String(customs.invoiceDate ?? ""))) return invoice;
  const out: CommercialInvoice = {
    ...invoice,
    number: typeof customs.invoiceNumber === "string" && customs.invoiceNumber ? customs.invoiceNumber : invoice.number,
    date: customs.invoiceDate,
    type: customs.invoiceType ?? invoice.type,
    incoterm: customs.incoterm ?? invoice.incoterm,
    exportReason: customs.exportReason ?? invoice.exportReason,
  };
  const items = Array.isArray(sent?.customsItems) ? sent.customsItems : null;
  if (!items || items.length !== invoice.lines.length || !items.every((i) => isMoney(i?.unitValue) && Number.isInteger(i.quantity))) {
    return out;
  }
  // Єдину позицію надіслали з вагою зваженої посилки (buildCommercialInvoice): у знімку — вага одиниці, округлена до грама, тож
  // вагу всієї позиції беремо з посилки, а не множимо округлене.
  const parcelWeight = sent?.parcelWeightSource === "manual" ? sent.parcels?.[0]?.actualWeightGrams : null;
  const weighed =
    items.length === 1 && isKnownWeight(parcelWeight) && items[0]!.weightGrams === parcelWeightPerUnit(parcelWeight, items[0]!.quantity) ? parcelWeight : null;
  const lines = invoice.lines.map((line, index): InvoiceLine => {
    const item = items[index]!;
    const weight = Number.isFinite(item.weightGrams) && item.weightGrams > 0 ? item.weightGrams : null;
    // Знімки запитів, надісланих до цієї зміни, ідентифікаторів товару (ЄС) не мають — тоді поточні дані товару.
    const sentProductId = clean(item.merchantProductId);
    return {
      ...line,
      sku: clean(item.sku) ?? line.sku,
      productId: sentProductId ?? line.productId,
      productIdSource: sentProductId ? (sentProductId === clean(item.sku) ? "sku" : "shopify_variant") : line.productIdSource,
      gtin: "gtin" in item ? clean(item.gtin) : line.gtin,
      manufacturerProductId: "manufacturerProductId" in item ? clean(item.manufacturerProductId) : line.manufacturerProductId,
      description: clean(item.description) ?? line.description,
      customsDescription: clean(item.description),
      descriptionLocal: clean(item.descriptionLocal),
      material: clean(item.material),
      materialLocal: clean(item.materialLocal),
      hsCode: clean(item.hsCode),
      countryOfOrigin: clean(item.countryOfOrigin),
      quantity: item.quantity,
      unitValue: item.unitValue.amount,
      lineValue: multiplyMoney(item.unitValue.amount, item.quantity),
      unitWeightGrams: weight,
      lineWeightGrams: weighed ?? (weight === null ? null : weight * item.quantity),
    };
  });
  const missing: CommercialInvoice["missing"] = [];
  for (const l of lines) {
    if (!l.hsCode) missing.push({ position: l.position, field: "hsCode" });
    if (!l.countryOfOrigin) missing.push({ position: l.position, field: "countryOfOrigin" });
    // Опис у знімку вже містить назву товару як запасний варіант — відсутність опису беремо з поточних даних.
    if (invoice.missing.some((m) => m.position === l.position && m.field === "customsDescription")) {
      missing.push({ position: l.position, field: "customsDescription" });
    }
    if (l.unitWeightGrams === null) missing.push({ position: l.position, field: "weight" });
  }
  const goodsTotal = addMoney("0.00", ...lines.map((l) => l.lineValue));
  return {
    ...out,
    currency: isMoney(customs.totalValue) ? customs.totalValue.currency : out.currency,
    lines,
    goodsTotal,
    total: addMoney(goodsTotal, invoice.shippingCharge),
    totalWeightGrams: lines.reduce((sum, l) => sum + (l.lineWeightGrams ?? 0), 0),
    weightIncludesPackaging: weighed === null ? undefined : true,
    missing,
  };
}
