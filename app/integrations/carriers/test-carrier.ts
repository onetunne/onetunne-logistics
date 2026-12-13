/**
 * Тестовий перевізник (sandbox, mode "test").
 *
 * Поводиться як справжній перевізник: базова перевірка запиту, ідемпотентність за reference,
 * пошук за reference (авторитетний), скасування. Імітація збоїв керується налаштуванням
 * testCarrier.simulation — для перевірки захисту від дублікатів і звірки після збою.
 * Реальних зовнішніх запитів не робить.
 * Документи: лише зразок етикетки (PDF, A6), позначений «TEST — NOT VALID FOR SHIPPING», — щоб друк етикеток (зокрема
 * об'єднаний PDF у черзі пакування) можна було перевірити в демо. На етикетці немає персональних даних: лише номер
 * тестової накладної, reference і дата. Тестовий перевізник реєструється лише в демо.
 */
import { createHash } from "node:crypto";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import type { TestCarrierSimulation } from "~/modules/settings/schema";
import { SandboxWaybillConflictError, type SandboxPayload, type SandboxRecord, type SandboxStore } from "./sandbox-store";
import {
  CarrierError,
  type CarrierAdapter,
  type CarrierCallOptions,
  type CarrierCapabilities,
  type CarrierDocument,
  type CarrierDocumentKind,
  type CarrierErrorDetail,
  type CarrierErrorKind,
  type CarrierReportedCost,
  type CreatedShipment,
  type CreateShipmentRequest,
  type LookupResult,
  type ShipmentRef,
} from "./types";

export const TEST_CARRIER_CODE = "test";

const PHONE_RE = /^\+[1-9]\d{6,14}$/;
const HS_CODE_RE = /^\d{6,10}$/;
const COUNTRY_RE = /^[A-Z]{2}$/;
/** Ліміт спроб підбору вільного номера накладної (на практиці колізії поодинокі). */
const MAX_WAYBILL_ATTEMPTS = 50;

/**
 * Детермінований номер накладної: "TEST" + 10 цифр із sha256(reference)
 * (attempt ≥ 1 → sha256(reference + ":" + attempt) — при колізії з іншим reference).
 */
export function deriveTestWaybillNumber(reference: string, attempt = 0): string {
  const input = attempt === 0 ? reference : `${reference}:${attempt}`;
  const hex = createHash("sha256").update(input, "utf8").digest("hex");
  const digits = (BigInt(`0x${hex.slice(0, 16)}`) % 10_000_000_000n).toString().padStart(10, "0");
  return `TEST${digits}`;
}

/**
 * Етап 6 (WP5, docs/stage6-design.md §7.1): ВИГАДАНА детермінована «вартість перевізника» тестової накладної (демо) —
 * 150,00 + 0,12 × платна вага, г (UAH): 1 200 г → 294,00 грн. Не тариф і не рахунок; лише щоб у демо був прогноз №1.
 */
export const TEST_CARRIER_COST_CURRENCY = "UAH";
export function testCarrierReportedCost(chargeableWeightGrams: number): CarrierReportedCost | null {
  if (!Number.isSafeInteger(chargeableWeightGrams) || chargeableWeightGrams <= 0) return null;
  const minor = 15_000n + 12n * BigInt(chargeableWeightGrams);
  const whole = minor / 100n;
  const cents = (minor % 100n).toString().padStart(2, "0");
  return { amount: `${whole}.${cents}`, currency: TEST_CARRIER_COST_CURRENCY, currencyAssumed: false, serviceCode: null, payer: "Sender" };
}

/** Скільки оцінок пам'ятає адаптер для пошуку за reference (обмеження пам'яті довгого демо-процесу). */
const MAX_REMEMBERED_COSTS = 2_000;

/** Мінімізований payload для sandbox-сховища: без імен, телефонів та адрес. */
export function toSandboxPayload(req: CreateShipmentRequest): SandboxPayload {
  return {
    orderNumber: req.orderNumber,
    parcelCount: req.parcels.length,
    itemCount: req.customsItems.reduce((sum, item) => sum + item.quantity, 0),
    chargeableWeightGrams: req.parcels.reduce((sum, p) => sum + p.chargeableWeightGrams, 0),
    destinationCountry: req.recipient.address.countryCode,
  };
}

/** Базова перевірка запиту «як у справжнього перевізника». Порожній масив — запит коректний. */
export function validateTestCarrierRequest(req: CreateShipmentRequest): CarrierErrorDetail[] {
  const details: CarrierErrorDetail[] = [];
  const blank = (v: string | null | undefined) => (v ?? "").trim() === "";
  const required = (value: string | null | undefined, label: string, field?: string) => {
    if (blank(value)) details.push({ field, carrierCode: "REQUIRED", message: `${label} is required` });
  };

  // Одержувач → поля адреси доставки (shipping.*). Ім'я — склеєне з кількох полів, тому без field.
  const r = req.recipient;
  if (blank(r.phone)) {
    details.push({ field: "shipping.phone", carrierCode: "REQUIRED", message: "recipient.phone is required" });
  } else if (!PHONE_RE.test(r.phone)) {
    details.push({
      field: "shipping.phone",
      carrierCode: "INVALID_PHONE",
      message: "recipient.phone must be in E.164 format (+<country><number>)",
    });
  }
  required(r.name, "recipient.name");
  required(r.address.address1, "recipient.address.address1", "shipping.address1");
  required(r.address.city, "recipient.address.city", "shipping.city");
  required(r.address.countryCode, "recipient.address.countryCode", "shipping.countryCode");

  // Відправник → налаштування shipper.* (ім'я відправника береться з shipper.contactName).
  const s = req.sender;
  required(s.name, "sender.name", "shipper.contactName");
  required(s.phone, "sender.phone", "shipper.phone");
  required(s.address.city, "sender.address.city", "shipper.city");
  required(s.address.address1, "sender.address.address1", "shipper.address1");
  required(s.address.countryCode, "sender.address.countryCode", "shipper.countryCode");

  if (req.parcels.length === 0) {
    details.push({ carrierCode: "NO_PARCELS", message: "at least one parcel is required" });
  }
  req.parcels.forEach((p, i) => {
    if (!(Number.isFinite(p.chargeableWeightGrams) && p.chargeableWeightGrams > 0)) {
      details.push({ carrierCode: "INVALID_WEIGHT", message: `parcels[${i}].chargeableWeightGrams must be > 0` });
    }
  });

  if (req.customsItems.length === 0) {
    details.push({ carrierCode: "NO_CUSTOMS_ITEMS", message: "at least one customs item is required" });
  }
  req.customsItems.forEach((item, i) => {
    if (!HS_CODE_RE.test(item.hsCode)) {
      details.push({ carrierCode: "INVALID_HS_CODE", message: `customsItems[${i}].hsCode must be 6-10 digits` });
    }
    if (!COUNTRY_RE.test(item.countryOfOrigin)) {
      details.push({
        carrierCode: "INVALID_ORIGIN",
        message: `customsItems[${i}].countryOfOrigin must be ISO-3166 alpha-2`,
      });
    }
    if (!(Number.isFinite(item.quantity) && item.quantity > 0)) {
      details.push({ carrierCode: "INVALID_QUANTITY", message: `customsItems[${i}].quantity must be > 0` });
    }
  });

  return details;
}

export interface TestCarrierOptions {
  store: SandboxStore;
  getSimulation: () => Promise<TestCarrierSimulation> | TestCarrierSimulation;
}

export class TestCarrierAdapter implements CarrierAdapter {
  readonly code = TEST_CARRIER_CODE;
  readonly displayName = "Test carrier (sandbox)";
  readonly mode = "test" as const;
  readonly capabilities: CarrierCapabilities = {
    rates: false,
    availability: false,
    createShipment: true,
    updateShipment: false,
    cancelShipment: true,
    documents: true,
    tracking: false,
    returns: false,
    findByReference: true,
    referenceLookupAuthoritative: true,
    documentKinds: ["label"],
  };

  private readonly store: SandboxStore;
  private readonly getSimulation: TestCarrierOptions["getSimulation"];
  /**
   * Етап 6 (WP5): вигадана оцінка вартості за reference — щоб повторне створення й пошук за reference повертали те саме
   * відправлення разом з оцінкою (sandbox-сховище ваги не зберігає). Після перезапуску процесу пошук повертає накладну
   * без оцінки — відновленим за reference оцінка й так не записується (§7.1).
   */
  private readonly costs = new Map<string, CarrierReportedCost>();

  constructor(opts: TestCarrierOptions) {
    this.store = opts.store;
    this.getSimulation = opts.getSimulation;
  }

  async createShipment(req: CreateShipmentRequest, opts?: CarrierCallOptions): Promise<CreatedShipment> {
    this.ensureNotAborted(opts);

    const details = validateTestCarrierRequest(req);
    if (details.length > 0) {
      throw this.error("rejected", `Request rejected by test carrier: ${details.length} validation error(s)`, details);
    }

    const simulation = await this.guard("unavailable", "Test carrier settings unavailable", () =>
      Promise.resolve(this.getSimulation()),
    );
    switch (simulation) {
      case "reject":
        throw this.error("rejected", "simulated_rejection", [{ carrierCode: "SIMULATED", message: "simulated_rejection" }]);
      case "unavailable":
        throw this.error("unavailable", "simulated_unavailable");
      case "timeout_before_create":
        throw this.error("unknown_outcome", "simulated_timeout_before_create");
      case "fail_after_create": {
        await this.createRecord(req, opts);
        throw this.error("unknown_outcome", "simulated_failure_after_create");
      }
      case "none":
        return this.withCost(toCreated(await this.createRecord(req, opts)), req.reference);
      default: {
        const unexpected: never = simulation;
        throw this.error("unavailable", `Unknown test carrier simulation: ${String(unexpected)}`);
      }
    }
  }

  /** Сухий прогін: ті самі правила, що й у createShipment, без запису в sandbox-сховище. */
  async validateShipmentRequest(req: CreateShipmentRequest): Promise<CarrierErrorDetail[]> {
    return validateTestCarrierRequest(req);
  }

  async findShipmentByReference(reference: string, opts?: CarrierCallOptions): Promise<LookupResult> {
    this.ensureNotAborted(opts);
    const rec = await this.guard("unavailable", "Test carrier lookup failed", () => this.store.findByReference(reference));
    if (!rec) return { found: false, authoritative: true };
    return { found: true, shipment: this.withCost(toCreated(rec), reference), cancelled: rec.cancelled };
  }

  async cancelShipment(waybillNumber: string, opts?: CarrierCallOptions): Promise<{ cancelled: boolean }> {
    this.ensureNotAborted(opts);
    const rec = await this.guard("unavailable", "Test carrier lookup failed", () => this.store.findByWaybill(waybillNumber));
    if (!rec) {
      throw this.error("rejected", `Waybill not found: ${waybillNumber}`, [
        { carrierCode: "NOT_FOUND", message: "waybill not found" },
      ]);
    }
    if (rec.cancelled) return { cancelled: true };
    const ok = await this.guard("unknown_outcome", "Test carrier cancellation failed", () =>
      this.store.markCancelled(waybillNumber),
    );
    if (!ok) throw this.error("rejected", `Waybill not found: ${waybillNumber}`);
    return { cancelled: true };
  }

  /** Зразок етикетки (PDF, A6) для створеної й не скасованої тестової накладної — з позначкою TEST, без персональних даних. */
  async getDocument(shipment: ShipmentRef, kind: CarrierDocumentKind, opts?: CarrierCallOptions): Promise<CarrierDocument> {
    this.ensureNotAborted(opts);
    if (kind !== "label") throw this.error("not_supported", `Test carrier provides only sample labels, not ${kind}`);
    const rec = await this.guard("unavailable", "Test carrier lookup failed", () => this.store.findByWaybill(shipment.waybillNumber));
    if (!rec || rec.cancelled) {
      throw this.error("rejected", `Waybill not found or cancelled: ${shipment.waybillNumber}`, [
        { carrierCode: rec ? "CANCELLED" : "NOT_FOUND", message: "no active test waybill" },
      ]);
    }
    return {
      kind,
      format: "pdf",
      contentType: "application/pdf",
      content: await sampleLabelPdf(rec),
      fileName: `test-label-${rec.waybillNumber}.pdf`,
    };
  }

  /** Етап 6 (WP5): оцінка вартості за reference, якщо адаптер її пам'ятає (див. costs). */
  private withCost(created: CreatedShipment, reference: string): CreatedShipment {
    const reportedCost = this.costs.get(reference);
    return reportedCost ? { ...created, reportedCost } : created;
  }

  private rememberCost(req: CreateShipmentRequest): void {
    const grams = req.parcels.reduce((sum, p) => sum + (Number.isFinite(p.chargeableWeightGrams) ? p.chargeableWeightGrams : 0), 0);
    const cost = testCarrierReportedCost(grams);
    if (!cost || this.costs.has(req.reference)) return;
    if (this.costs.size >= MAX_REMEMBERED_COSTS) {
      const oldest = this.costs.keys().next().value;
      if (oldest !== undefined) this.costs.delete(oldest);
    }
    this.costs.set(req.reference, cost);
  }

  /** Створює запис у sandbox (ідемпотентно за reference) з підбором вільного номера накладної. */
  private async createRecord(req: CreateShipmentRequest, opts?: CarrierCallOptions): Promise<SandboxRecord> {
    this.rememberCost(req);
    const existing = await this.guard("unavailable", "Test carrier lookup failed", () =>
      this.store.findByReference(req.reference),
    );
    if (existing) return this.ensureActive(existing);

    const payload = toSandboxPayload(req);
    for (let attempt = 0; attempt < MAX_WAYBILL_ATTEMPTS; attempt++) {
      const waybillNumber = deriveTestWaybillNumber(req.reference, attempt);
      const holder = await this.guard("unavailable", "Test carrier lookup failed", () =>
        this.store.findByWaybill(waybillNumber),
      );
      if (holder) {
        if (holder.reference === req.reference) return this.ensureActive(holder);
        continue; // номер зайнятий іншим reference → наступний кандидат
      }

      this.ensureNotAborted(opts);
      try {
        const { record } = await this.store.insert({ reference: req.reference, waybillNumber, payload });
        return this.ensureActive(record);
      } catch (err) {
        if (err instanceof SandboxWaybillConflictError) continue; // гонка за номер з іншим reference
        if (err instanceof CarrierError) throw err;
        // Збій запису: невідомо, чи створено відправлення → звірка за reference.
        throw this.error("unknown_outcome", "Test carrier storage failure during creation");
      }
    }
    throw this.error("unavailable", "Test carrier could not allocate a waybill number");
  }

  /** Reference уже використаний скасованим відправленням — не повертаємо його як нове. */
  private ensureActive(rec: SandboxRecord): SandboxRecord {
    if (rec.cancelled) {
      throw this.error("rejected", `Reference already used by a cancelled shipment: ${rec.reference}`, [
        { carrierCode: "REFERENCE_CANCELLED", message: "reference belongs to a cancelled shipment" },
      ]);
    }
    return rec;
  }

  private ensureNotAborted(opts?: CarrierCallOptions): void {
    if (opts?.signal?.aborted) throw this.error("unavailable", "Request aborted before it was sent to the carrier");
  }

  /** Обгортає збої сховища у CarrierError потрібного типу. */
  private async guard<T>(kind: CarrierErrorKind, message: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof CarrierError) throw err;
      throw this.error(kind, message);
    }
  }

  private error(kind: CarrierErrorKind, message: string, details: CarrierErrorDetail[] = []): CarrierError {
    return new CarrierError(kind, this.code, message, details);
  }
}

/** A6 у пунктах. */
const LABEL_SIZE: [number, number] = [297.64, 419.53];

/**
 * Зразок етикетки тестового перевізника: великий напис TEST, номер накладної, reference, дата створення й умовні
 * «штрихи» з цифр номера (не справжній штрихкод). Лише ASCII (стандартний шрифт PDF).
 */
export async function sampleLabelPdf(rec: Pick<SandboxRecord, "waybillNumber" | "reference" | "createdAt">): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(`TEST LABEL ${rec.waybillNumber}`);
  doc.setProducer("ONE TUNNE Logistics (test carrier)");
  const page = doc.addPage(LABEL_SIZE);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const [w, h] = LABEL_SIZE;
  const black = rgb(0, 0, 0);
  page.drawRectangle({ x: 10, y: 10, width: w - 20, height: h - 20, borderColor: black, borderWidth: 2 });
  page.drawText("TEST", { x: 24, y: h - 90, size: 64, font: bold, color: black });
  page.drawText("SAMPLE LABEL - NOT VALID FOR SHIPPING", { x: 24, y: h - 115, size: 10, font: bold, color: black });
  page.drawText("Test carrier (sandbox)", { x: 24, y: h - 135, size: 10, font: regular, color: black });
  page.drawText("Waybill", { x: 24, y: h - 170, size: 9, font: regular, color: black });
  page.drawText(rec.waybillNumber, { x: 24, y: h - 192, size: 20, font: bold, color: black });
  page.drawText(`Ref: ${rec.reference.replace(/[^\x20-\x7e]/g, "?")}`, { x: 24, y: h - 214, size: 9, font: regular, color: black });
  page.drawText(`Created: ${rec.createdAt.toISOString().slice(0, 10)}`, { x: 24, y: h - 228, size: 9, font: regular, color: black });
  // Умовні штрихи (ширина за цифрами номера) — візуальна імітація, НЕ штрихкод перевізника.
  let x = 24;
  for (const ch of rec.waybillNumber.replace(/\D/g, "")) {
    const bar = 1 + (Number(ch) % 4);
    page.drawRectangle({ x, y: 60, width: bar, height: 80, color: black });
    x += bar + 2 + (Number(ch) % 3);
    if (x > w - 30) break;
  }
  page.drawText("TEST - DO NOT HAND OVER TO A CARRIER", { x: 24, y: 36, size: 9, font: bold, color: black });
  return doc.save();
}

function toCreated(rec: SandboxRecord): CreatedShipment {
  return {
    carrierShipmentId: rec.id,
    waybillNumber: rec.waybillNumber,
    trackingNumber: rec.waybillNumber,
    createdAt: rec.createdAt,
  };
}
