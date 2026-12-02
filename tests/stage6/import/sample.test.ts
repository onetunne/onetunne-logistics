/**
 * Етап 6, WP11b: зразок файла рахунку для власника (docs/stage6-design.md §19 п. 9) — з поточних демо-відправлень БЕЗ
 * факту + дубль рядка, скасована накладна, клітинка «2,0451E+13», кредит-нота, зберігання без номера, невідомий номер і
 * «Разом» — покриває всі шляхи імпорту; імпортується СПРАВЖНІМИ сервісами WP5 (CSV і XLSX — той самий план), повторний
 * імпорт того самого файла → «Цей файл уже імпортовано». Дані вигадані.
 */
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "~/db/schema";
import { DEMO_FINANCE_OWNER } from "~/db/seed/demo-finance.server";
import { NotFoundError } from "~/lib/errors";
import { toMinor } from "~/lib/money";
import { businessDate } from "~/lib/periods";
import { checkImport, saveImport, type CheckImportInput } from "~/modules/finance-import/import.server";
import {
  buildDemoSample,
  DEMO_SAMPLE_EXCEL_NUMBER,
  DEMO_SAMPLE_HEADER,
  DEMO_SAMPLE_HEADER_ROW,
  DEMO_SAMPLE_PROFILE,
  DEMO_SAMPLE_SERVICE_CREDIT,
  DEMO_SAMPLE_TITLE,
  DEMO_SAMPLE_UNKNOWN_NUMBER,
  demoSampleCsv,
  demoSampleRows,
  demoSampleTable,
  loadDemoSampleCancelled,
  loadDemoSampleLines,
  type DemoSampleLine,
} from "~/modules/finance-import/sample.server";
import { ForbiddenError } from "~/domain/permissions";
import { STAFF, type TestEnv } from "../../helpers";
import { createFinanceDemoEnv } from "../demo/helpers";

const line = (waybill: string, amount: string, date = "2026-11-20"): DemoSampleLine => ({ waybill, serviceDate: date, service: "Доставка", weightGrams: 1250, amount, currency: "UAH" });

describe("sample table (pure)", () => {
  it("lines, a duplicate of the first, a credit note (−10 %), the cancelled waybill, an Excel-damaged number, storage, an unknown number, «Разом» = Σ", () => {
    const table = demoSampleTable([line("TEST0000001001", "180.00"), line("TEST0000001002", "216.00")], "2026-12-01", { cancelled: line("TEST0000010982", "150.00", "2026-09-10") });
    expect(table[0]).toEqual([DEMO_SAMPLE_TITLE]);
    expect(table[1]).toEqual([]);
    expect(table[2]).toEqual([...DEMO_SAMPLE_HEADER]);
    expect(table.slice(3)).toEqual([
      ["TEST0000001001", "20.11.2026", "Доставка", "1,250", "180,00", "UAH"],
      ["TEST0000001002", "20.11.2026", "Доставка", "1,250", "216,00", "UAH"],
      ["TEST0000001001", "20.11.2026", "Доставка", "1,250", "180,00", "UAH"],
      ["TEST0000001001", "01.12.2026", DEMO_SAMPLE_SERVICE_CREDIT, "", "-18,00", "UAH"],
      ["TEST0000010982", "01.12.2026", "Доставка", "1,250", "150,00", "UAH"],
      [DEMO_SAMPLE_EXCEL_NUMBER, "01.12.2026", "Доставка", "1,000", "230,00", "UAH"],
      ["", "01.12.2026", "Зберігання", "", "35,00", "UAH"],
      [DEMO_SAMPLE_UNKNOWN_NUMBER, "01.12.2026", "Доставка", "0,500", "210,00", "UAH"],
      // 180 + 216 + 180 − 18 + 150 + 230 + 35 + 210 = 1183,00
      ["", "", "Разом", "", "1183,00", "UAH"],
    ]);
    expect(DEMO_SAMPLE_EXCEL_NUMBER).toBe("2,0451E+13");
    // CSV: «;», десяткова кома; клітинка «2,0451E+13» — без лапок (немає «;»).
    expect(demoSampleCsv(table).split("\r\n")).toContain("2,0451E+13;01.12.2026;Доставка;1,000;230,00;UAH");
  });

  it("without shipments: no duplicate / credit; without a cancelled waybill: no such line (never invented)", () => {
    const rows = demoSampleRows([], "2026-12-01");
    expect(rows.map((r) => r.waybill)).toEqual([DEMO_SAMPLE_EXCEL_NUMBER, "", DEMO_SAMPLE_UNKNOWN_NUMBER]);
    const one = demoSampleRows([line("TEST0000001001", "0.05")], "2026-12-01");
    // Кредит 10 % від 0,05 = 0 → рядка немає (нульових рядків у рахунку не буває).
    expect(one.filter((r) => r.service === DEMO_SAMPLE_SERVICE_CREDIT)).toEqual([]);
  });
});

describe("owner sample on the finance demo: imported through the real WP5 services", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await createFinanceDemoEnv();
  }, 180_000);
  afterAll(async () => {
    await env?.close();
  });
  const owner = () => env.ctx(DEMO_FINANCE_OWNER);
  const input = (upload: CheckImportInput["upload"], invoiceNumber: string): CheckImportInput => ({
    upload,
    meta: { carrierCode: "test", accountRef: "DEMO-CLIENT-001", documentKind: "invoice", invoiceNumber, invoiceDate: businessDate(new Date()) },
    mapping: { sheetIndex: 0, headerRow: DEMO_SAMPLE_HEADER_ROW, profile: DEMO_SAMPLE_PROFILE },
  });

  it("rows come from demo shipments WITHOUT a fact; the cancelled waybill is a real cancelled shipment; staff 403; production 404", async () => {
    const db = env.handle.db;
    const lines = await loadDemoSampleLines(owner());
    expect(lines.length).toBeGreaterThan(2);
    const facts = await db
      .select({ number: schema.shipments.waybillNumber })
      .from(schema.carrierInvoiceLines)
      .innerJoin(schema.shipments, eq(schema.shipments.id, schema.carrierInvoiceLines.shipmentId))
      .innerJoin(schema.carrierInvoices, eq(schema.carrierInvoices.id, schema.carrierInvoiceLines.invoiceId))
      .where(eq(schema.carrierInvoices.status, "active"));
    expect(facts.length).toBeGreaterThan(0);
    const invoiced = new Set(facts.map((f) => f.number));
    expect(lines.filter((l) => invoiced.has(l.waybill))).toEqual([]);
    const cancelled = await loadDemoSampleCancelled(owner());
    const [s] = await db.select().from(schema.shipments).where(eq(schema.shipments.waybillNumber, cancelled!.waybill));
    expect(s!.status).toBe("cancelled");
    await expect(loadDemoSampleLines(env.ctx(STAFF))).rejects.toBeInstanceOf(ForbiddenError);
    await expect(loadDemoSampleCancelled({ ...owner(), mode: "production" })).rejects.toBeInstanceOf(NotFoundError);
  });

  it("CSV and XLSX give the same plan with every import path; saving posts it; importing the same file again → «Цей файл уже імпортовано»", async () => {
    const db = env.handle.db;
    const csv = await buildDemoSample(owner(), "csv");
    const xlsx = await buildDemoSample(owner(), "xlsx");
    const text = new TextDecoder().decode(csv.body);
    expect(text).toContain(`${DEMO_SAMPLE_EXCEL_NUMBER};`);
    expect(text).toContain(DEMO_SAMPLE_SERVICE_CREDIT);
    const number = "ЗРАЗОК-ДЕМО-1";
    const checkCsv = await checkImport(owner(), input({ kind: "text", text }, number));
    const checkXlsx = await checkImport(owner(), input({ kind: "file", bytes: xlsx.body }, number));
    if (!checkCsv.ok || !checkXlsx.ok) throw new Error("check refused");
    expect([checkCsv.refusal, checkCsv.rowErrors, checkCsv.controlMismatch]).toEqual([null, [], false]);
    expect(checkXlsx.discrepancyTypes).toEqual(checkCsv.discrepancyTypes);
    expect(checkXlsx.rows.map((r) => [r.waybill, r.code, r.chargeType, r.amount])).toEqual(checkCsv.rows.map((r) => [r.waybill, r.code, r.chargeType, r.amount]));
    // Шляхи: дубль у файлі, скасована накладна, пошкоджений Excel номер, невідомий номер; зберігання без номера; кредит.
    for (const t of ["duplicate_in_file", "shipment_cancelled", "invalid_number", "unmatched_waybill"]) expect(checkCsv.discrepancyTypes[t], t).toBe(1);
    expect(checkCsv.discrepancyTypes.credit_without_charge).toBeUndefined();
    expect(checkCsv.discrepancyTypes.possible_double_billing).toBeUndefined();
    const byWaybill = (w: string | null) => checkCsv.rows.filter((r) => r.waybill === w);
    expect(byWaybill(DEMO_SAMPLE_EXCEL_NUMBER).map((r) => r.code)).toEqual(["invalid_number"]);
    expect(byWaybill(DEMO_SAMPLE_UNKNOWN_NUMBER).map((r) => r.code)).toEqual(["unmatched_waybill"]);
    expect(checkCsv.rows.filter((r) => r.waybill === null).map((r) => [r.code, r.chargeType])).toEqual([["no_number", "storage"]]);
    const credit = checkCsv.rows.find((r) => r.chargeType === "credit")!;
    expect(toMinor(credit.amount)).toBeLessThan(0n);
    expect(credit.code).toMatch(/^(matched|shipment_not_handed_over)$/);
    expect(checkCsv.rows.filter((r) => r.duplicate).map((r) => r.waybill)).toEqual([credit.waybill]);
    // Збереження справжнім сервісом.
    const saved = await saveImport(owner(), { ...input({ kind: "text", text }, number), operationId: "00000000-0000-4000-8000-0000000b1101", expectedSha256: checkCsv.sha256 });
    if (saved.status !== "saved") throw new Error(`not saved: ${JSON.stringify(saved)}`);
    const stored = await db.select().from(schema.carrierInvoiceLines).where(eq(schema.carrierInvoiceLines.invoiceId, saved.invoiceId));
    expect(stored.filter((l) => l.lineKind === "credit").map((l) => [l.chargeType, l.amount.startsWith("-")])).toEqual([["credit", true]]);
    expect(stored.filter((l) => l.lineKind === "total")).toHaveLength(1);
    const types = (await db.select({ type: schema.financeDiscrepancies.type }).from(schema.financeDiscrepancies).where(inArray(schema.financeDiscrepancies.invoiceLineId, stored.map((l) => l.id)))).map((d) => d.type);
    for (const t of ["duplicate_in_file", "shipment_cancelled", "invalid_number", "unmatched_waybill"]) expect(types).toContain(t);
    // Нерозподілені (скасована, пошкоджений номер, невідомий, зберігання) — shipping_unallocated у відкритому місяці.
    const unallocated = await db
      .select()
      .from(schema.financeEntries)
      .where(and(eq(schema.financeEntries.category, "shipping_unallocated"), inArray(schema.financeEntries.sourceId, stored.map((l) => l.id))));
    expect(unallocated).toHaveLength(4);
    expect(unallocated.every((e) => !e.isLate)).toBe(true);
    // Повторний імпорт ТОГО САМОГО файла (CSV і XLSX) — «Цей файл уже імпортовано».
    const again = await checkImport(owner(), input({ kind: "text", text }, number));
    expect(again.ok && again.refusal?.code).toBe("same_file");
    const refused = await saveImport(owner(), { ...input({ kind: "text", text }, number), operationId: "00000000-0000-4000-8000-0000000b1102", expectedSha256: checkCsv.sha256 });
    expect(refused).toMatchObject({ status: "refused", refusal: { code: "same_file" } });
    // Наступний зразок — уже без цих накладних (вони мають факт).
    const next = await loadDemoSampleLines(owner());
    const now = new Set(stored.map((l) => l.waybillNorm));
    expect(next.filter((l) => now.has(l.waybill))).toEqual([]);
  }, 240_000);
});
