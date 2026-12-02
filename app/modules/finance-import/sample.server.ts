/**
 * Етап 6, WP5 / WP11b: генератор ВИГАДАНОГО зразка файла рахунку для майстра імпорту (docs/stage6-design.md §19 п. 9) —
 * ЛИШЕ демо. Справжніх зразків рахунків / специфікацій Нової пошти немає (D-9): зразок показує формат, який розуміє
 * майстер, а не формат перевізника. Перший рядок файлу прямо каже, що це вигаданий зразок. Без персональних даних (лише
 * номери TEST…, дати, назви послуг, вага, суми).
 *
 * Рядки (§19 п. 9 — покривають усі шляхи імпорту):
 * - накладні тестового перевізника з демо-бази БЕЗ ФАКТУ (без рядка діючого документа перевізника) — суми: розрахунок
 *   тестового перевізника (shipment_cost_estimates) або вигадана сума; кожна п'ята — +20 % («прогноз vs факт»);
 * - дубль першого рядка (той самий номер, послуга, сума, валюта) → `duplicate_in_file`;
 * - кредит-нота до першої накладної (від'ємна сума, тип `credit`) — зменшує фактичну доставку замовлення;
 * - скасована накладна (відправлення `cancelled`) → `shipment_cancelled` (нерозподілена вартість);
 * - клітинка «2,0451E+13» (Excel пошкодив номер) → `invalid_number` (нерозподілена вартість);
 * - зберігання без номера → `shipping_unallocated`; невідомий номер TEST0000000000 → `unmatched_waybill`;
 * - рядок «Разом» (= сума рядків — без `invoice_total_mismatch`).
 * Повторний імпорт того самого файла → «Цей файл уже імпортовано» (same_file).
 * Сервіси — finance.view (requireFinance першим рядком) і лише режим demo (інакше NotFoundError → 404).
 */
import { and, desc, eq, inArray, isNotNull, ne, notExists, sql } from "drizzle-orm";
import writeXlsxFile, { type SheetData } from "write-excel-file/node";
import { carrierInvoiceLines, carrierInvoices, shipmentCostEstimates, shipments } from "~/db/schema";
import type { DbOrTx } from "~/db/client.server";
import { NotFoundError } from "~/lib/errors";
import { fromMinor, toMinor } from "~/lib/money";
import { businessDate } from "~/lib/periods";
import { requireFinance } from "~/modules/finance/core/access.server";
import { TEST_CARRIER_CODE } from "~/integrations/carriers/test-carrier";
import type { ServiceContext } from "~/server/types";
import type { CarrierImportProfile } from "./profile";
import { DEFAULT_CHARGE_TYPE_RULES, DEFAULT_TOTAL_LABELS } from "./profile";

export const DEMO_SAMPLE_TITLE = "Вигаданий зразок для демо — не справжній рахунок перевізника / Fictional demo sample — not a real carrier invoice";
export const DEMO_SAMPLE_HEADER = ["Номер ЕН", "Дата послуги", "Послуга", "Вага, кг", "Сума", "Валюта"] as const;
/** Рядок заголовка зразка (1-based): назва, порожній рядок, заголовок. */
export const DEMO_SAMPLE_HEADER_ROW = 3;
export const DEMO_SAMPLE_MAX_LINES = 30;
/** Номер, якого немає серед відправлень (рядок «Не знайдено»). */
export const DEMO_SAMPLE_UNKNOWN_NUMBER = "TEST0000000000";
/** Номер, пошкоджений Excel (експонента з десятковою комою) — «Excel пошкодив число…» (invalid_number). */
export const DEMO_SAMPLE_EXCEL_NUMBER = "2,0451E+13";
export const DEMO_SAMPLE_SERVICE_DELIVERY = "Доставка";
export const DEMO_SAMPLE_SERVICE_STORAGE = "Зберігання";
/** Назва рядка кредит-ноти (без слів правил типів витрат: від'ємна сума → тип `credit`). */
export const DEMO_SAMPLE_SERVICE_CREDIT = "Кредит-нота: коригування вартості доставки";
/** Сума кредит-ноти — частка першого рядка, ‰ (10 %). */
export const DEMO_SAMPLE_CREDIT_PERMILLE = 100n;

/** Профіль колонок зразка (той самий, що запропонує крок 2) — для тестів і демо-даних WP11. */
export const DEMO_SAMPLE_PROFILE: CarrierImportProfile = {
  version: 1,
  columns: { waybill: 0, serviceDate: 1, service: 2, weight: 3, amount: 4, currency: 5, invoiceNumber: null, invoiceDate: null, vat: null, amountExclVat: null, lineType: null },
  constCurrency: null,
  decimalSeparator: ",",
  thousandsSeparator: "",
  dateFormat: "dd.mm.yyyy",
  // «Сума» зразка — до сплати (огляд S5, R4-12: «суми без ПДВ» тепер потребують колонки ПДВ; у зразку її немає).
  amountsIncludeVat: true,
  weightUnit: "kg",
  chargeTypeRules: [...DEFAULT_CHARGE_TYPE_RULES],
  totalLabels: [...DEFAULT_TOTAL_LABELS],
  csvDelimiter: ";",
  documentKind: null,
};

export interface DemoSampleLine {
  waybill: string;
  serviceDate: string;
  service: string;
  weightGrams: number | null;
  amount: string;
  currency: string;
}

const ddmmyyyy = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;
const comma = (amount: string) => amount.replace(".", ",");
const kg = (grams: number | null) => (grams === null ? "" : `${Math.floor(grams / 1000)},${String(grams % 1000).padStart(3, "0")}`);

/** Відправлення без факту: немає рядка діючого документа перевізника (не підсумок і не проігнорований) для нього. */
const withoutFact = (db: DbOrTx) =>
  notExists(
    db
      .select({ one: sql`1` })
      .from(carrierInvoiceLines)
      .innerJoin(carrierInvoices, eq(carrierInvoices.id, carrierInvoiceLines.invoiceId))
      .where(and(eq(carrierInvoiceLines.shipmentId, shipments.id), eq(carrierInvoices.status, "active"), inArray(carrierInvoiceLines.lineKind, ["charge", "credit"]), ne(carrierInvoiceLines.matchStatus, "ignored"))),
  );

async function sampleShipments(db: DbOrTx, status: "created" | "cancelled", limit: number) {
  return db
    .select({ id: shipments.id, number: shipments.waybillNumber, createdAt: shipments.createdAt, weight: shipments.chargeableWeightGrams, estimate: shipmentCostEstimates.amount, currency: shipmentCostEstimates.currency })
    .from(shipments)
    .leftJoin(shipmentCostEstimates, and(eq(shipmentCostEstimates.shipmentId, shipments.id), eq(shipmentCostEstimates.kind, "carrier_reported")))
    .where(and(eq(shipments.carrierCode, TEST_CARRIER_CODE), isNotNull(shipments.waybillNumber), eq(shipments.status, status), withoutFact(db)))
    .orderBy(desc(shipments.createdAt), desc(shipments.id))
    .limit(limit);
}

/** Рядки зразка з демо-бази: відправлення без факту (детерміновано для того самого стану бази). */
export async function loadDemoSampleLines(ctx: Pick<ServiceContext, "db" | "actor" | "mode" | "now">): Promise<DemoSampleLine[]> {
  requireFinance(ctx, "view");
  if (ctx.mode !== "demo") throw new NotFoundError("sample");
  const rows = await sampleShipments(ctx.db, "created", DEMO_SAMPLE_MAX_LINES);
  const lines: DemoSampleLine[] = [];
  rows.forEach((r, i) => {
    const currency = r.currency?.trim() ?? "UAH";
    // Вигадана сума: розрахунок тестового перевізника; кожна п'ята — +20 % (щоб показати «прогноз vs факт»).
    const base = r.estimate ? toMinor(r.estimate) : 18000n + BigInt((i % 7) * 1250);
    const amount = i % 5 === 4 ? base + (base * 20n) / 100n : base;
    lines.push({ waybill: r.number!, serviceDate: businessDate(r.createdAt), service: DEMO_SAMPLE_SERVICE_DELIVERY, weightGrams: r.weight ?? null, amount: fromMinor(amount), currency });
  });
  return lines;
}

/** Скасована накладна тестового перевізника без факту (найновіша) — рядок «нарахування за скасовану накладну». */
export async function loadDemoSampleCancelled(ctx: Pick<ServiceContext, "db" | "actor" | "mode" | "now">): Promise<DemoSampleLine | null> {
  requireFinance(ctx, "view");
  if (ctx.mode !== "demo") throw new NotFoundError("sample");
  const [r] = await sampleShipments(ctx.db, "cancelled", 1);
  if (!r) return null;
  return {
    waybill: r.number!,
    serviceDate: businessDate(ctx.now()),
    service: DEMO_SAMPLE_SERVICE_DELIVERY,
    weightGrams: r.weight ?? null,
    amount: r.estimate ? fromMinor(toMinor(r.estimate)) : "150.00",
    currency: r.currency?.trim() ?? "UAH",
  };
}

/** Рядки зразка в порядку файла (без назви, заголовка й «Разом»). Чиста функція. */
export function demoSampleRows(lines: readonly DemoSampleLine[], today: string, opts: { cancelled?: DemoSampleLine | null } = {}): DemoSampleLine[] {
  const currency = lines[0]?.currency ?? "UAH";
  const own = lines.filter((l) => l.currency === currency);
  const out: DemoSampleLine[] = [...own];
  const first = own[0];
  if (first) {
    // Дубль рядка у файлі (той самий кортеж номер × послуга × сума × валюта).
    out.push({ ...first });
    // Кредит-нота до першої накладної: −10 % її суми (не нуль).
    const credit = (toMinor(first.amount) * DEMO_SAMPLE_CREDIT_PERMILLE) / 1000n;
    if (credit > 0n) out.push({ waybill: first.waybill, serviceDate: today, service: DEMO_SAMPLE_SERVICE_CREDIT, weightGrams: null, amount: fromMinor(-credit), currency });
  }
  const cancelled = opts.cancelled;
  if (cancelled && cancelled.currency === currency) out.push({ ...cancelled, serviceDate: today });
  out.push(
    { waybill: DEMO_SAMPLE_EXCEL_NUMBER, serviceDate: today, service: DEMO_SAMPLE_SERVICE_DELIVERY, weightGrams: 1000, amount: "230.00", currency },
    { waybill: "", serviceDate: today, service: DEMO_SAMPLE_SERVICE_STORAGE, weightGrams: null, amount: "35.00", currency },
    { waybill: DEMO_SAMPLE_UNKNOWN_NUMBER, serviceDate: today, service: DEMO_SAMPLE_SERVICE_DELIVERY, weightGrams: 500, amount: "210.00", currency },
  );
  return out;
}

/** Таблиця зразка: назва, порожній рядок, заголовок, рядки (demoSampleRows), «Разом» (сума рядків). */
export function demoSampleTable(lines: readonly DemoSampleLine[], today: string, opts: { cancelled?: DemoSampleLine | null } = {}): string[][] {
  const rows = demoSampleRows(lines, today, opts);
  const currency = rows[0]?.currency ?? "UAH";
  const total = rows.reduce((s, l) => s + toMinor(l.amount), 0n);
  return [
    [DEMO_SAMPLE_TITLE],
    [],
    [...DEMO_SAMPLE_HEADER],
    ...rows.map((l) => [l.waybill, ddmmyyyy(l.serviceDate), l.service, kg(l.weightGrams), comma(l.amount), l.currency]),
    ["", "", "Разом", "", comma(fromMinor(total)), currency],
  ];
}

const csvCell = (v: string) => (/[;"\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

export function demoSampleCsv(table: readonly string[][]): string {
  return `${table.map((row) => row.map(csvCell).join(";")).join("\r\n")}\r\n`;
}

/** XLSX з ТЕКСТОВИМИ клітинками (номер «2,0451E+13» лишається текстом — як у CSV, вивантаженому з Excel). */
export async function demoSampleXlsx(table: readonly string[][]): Promise<Uint8Array> {
  const data: SheetData = table.map((row) => (row.length ? row.map((v) => (v === "" ? null : { type: String, value: v })) : [null]));
  const buf = await writeXlsxFile(data, { sheet: "Зразок" }).toBuffer();
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export interface DemoSampleFile {
  body: Uint8Array;
  contentType: string;
  fileName: string;
}

/** Файл зразка (CSV `;` з десятковою комою або XLSX з текстовими клітинками). */
export async function buildDemoSample(ctx: Pick<ServiceContext, "db" | "actor" | "mode" | "now">, format: "csv" | "xlsx"): Promise<DemoSampleFile> {
  const lines = await loadDemoSampleLines(ctx);
  const cancelled = await loadDemoSampleCancelled(ctx);
  const today = businessDate(ctx.now());
  const table = demoSampleTable(lines, today, { cancelled });
  if (format === "xlsx") {
    return { body: await demoSampleXlsx(table), contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", fileName: `demo-carrier-invoice-${today}.xlsx` };
  }
  return { body: new TextEncoder().encode(demoSampleCsv(table)), contentType: "text/csv; charset=utf-8", fileName: `demo-carrier-invoice-${today}.csv` };
}
