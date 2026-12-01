/**
 * Етап 6, WP5: генератор ВИГАДАНОГО зразка файла рахунку для майстра імпорту (docs/stage6-design.md §19 п. 9) — ЛИШЕ демо.
 * Справжніх зразків рахунків / специфікацій Нової пошти немає (D-9): зразок показує формат, який розуміє майстер, а не
 * формат перевізника. Рядки — накладні тестового перевізника з демо-бази (номери TEST…), суми — розрахунок тестового
 * перевізника (shipment_cost_estimates) або вигадана сума; плюс рядок зберігання без номера, невідомий номер і «Разом».
 * Перший рядок файлу прямо каже, що це вигаданий зразок. Без персональних даних (лише номери TEST…, дати, суми).
 * Сервіс — finance.view (requireFinance першим рядком) і лише режим demo (інакше NotFoundError → 404).
 */
import { and, desc, eq, isNotNull } from "drizzle-orm";
import writeXlsxFile, { type SheetData } from "write-excel-file/node";
import { shipmentCostEstimates, shipments } from "~/db/schema";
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

/** Профіль колонок зразка (той самий, що запропонує крок 2) — для тестів і демо-даних WP11. */
export const DEMO_SAMPLE_PROFILE: CarrierImportProfile = {
  version: 1,
  columns: { waybill: 0, serviceDate: 1, service: 2, weight: 3, amount: 4, currency: 5, invoiceNumber: null, invoiceDate: null, vat: null, amountExclVat: null, lineType: null },
  constCurrency: null,
  decimalSeparator: ",",
  thousandsSeparator: "",
  dateFormat: "dd.mm.yyyy",
  amountsIncludeVat: false,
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

/** Рядки зразка з демо-бази (детерміновано для того самого стану бази). */
export async function loadDemoSampleLines(ctx: Pick<ServiceContext, "db" | "actor" | "mode" | "now">): Promise<DemoSampleLine[]> {
  requireFinance(ctx, "view");
  if (ctx.mode !== "demo") throw new NotFoundError("sample");
  const rows = await ctx.db
    .select({ id: shipments.id, number: shipments.waybillNumber, createdAt: shipments.createdAt, weight: shipments.chargeableWeightGrams, estimate: shipmentCostEstimates.amount, currency: shipmentCostEstimates.currency })
    .from(shipments)
    .leftJoin(shipmentCostEstimates, and(eq(shipmentCostEstimates.shipmentId, shipments.id), eq(shipmentCostEstimates.kind, "carrier_reported")))
    .where(and(eq(shipments.carrierCode, TEST_CARRIER_CODE), isNotNull(shipments.waybillNumber), eq(shipments.status, "created")))
    .orderBy(desc(shipments.createdAt), desc(shipments.id))
    .limit(DEMO_SAMPLE_MAX_LINES);
  const lines: DemoSampleLine[] = [];
  rows.forEach((r, i) => {
    const currency = r.currency?.trim() ?? "UAH";
    // Вигадана сума: розрахунок тестового перевізника; кожна п'ята — +20 % (щоб показати «прогноз vs факт»).
    const base = r.estimate ? toMinor(r.estimate) : 18000n + BigInt((i % 7) * 1250);
    const amount = i % 5 === 4 ? base + (base * 20n) / 100n : base;
    lines.push({ waybill: r.number!, serviceDate: businessDate(r.createdAt), service: "Доставка", weightGrams: r.weight ?? null, amount: fromMinor(amount), currency });
  });
  return lines;
}

/** Таблиця зразка: назва, порожній рядок, заголовок, рядки, зберігання без номера, невідомий номер, «Разом». */
export function demoSampleTable(lines: readonly DemoSampleLine[], today: string): string[][] {
  const currency = lines[0]?.currency ?? "UAH";
  const extra: DemoSampleLine[] = [
    { waybill: "", serviceDate: today, service: "Зберігання", weightGrams: null, amount: "35.00", currency },
    { waybill: DEMO_SAMPLE_UNKNOWN_NUMBER, serviceDate: today, service: "Доставка", weightGrams: 500, amount: "210.00", currency },
  ];
  const all = [...lines.filter((l) => l.currency === currency), ...extra];
  const total = all.reduce((s, l) => s + toMinor(l.amount), 0n);
  return [
    [DEMO_SAMPLE_TITLE],
    [],
    [...DEMO_SAMPLE_HEADER],
    ...all.map((l) => [l.waybill, ddmmyyyy(l.serviceDate), l.service, kg(l.weightGrams), comma(l.amount), l.currency]),
    ["", "", "Разом", "", comma(fromMinor(total)), currency],
  ];
}

const csvCell = (v: string) => (/[;"\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

export function demoSampleCsv(table: readonly string[][]): string {
  return `${table.map((row) => row.map(csvCell).join(";")).join("\r\n")}\r\n`;
}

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
  const today = businessDate(ctx.now());
  const table = demoSampleTable(lines, today);
  if (format === "xlsx") {
    return { body: await demoSampleXlsx(table), contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", fileName: `demo-carrier-invoice-${today}.xlsx` };
  }
  return { body: new TextEncoder().encode(demoSampleCsv(table)), contentType: "text/csv; charset=utf-8", fileName: `demo-carrier-invoice-${today}.csv` };
}
