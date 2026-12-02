/**
 * Етап 6, WP10: файли експорту фінансів (docs/stage6-design.md §13.2) — чисті правила клітинок:
 * - XLSX: текст із = + - @ — ТЕКСТОВІ клітинки (shared string), без префікса «'» і НІКОЛИ не формула; керівні символи
 *   прибрано; рядок ≤ 2 000 символів; гроші — числа (від'ємні — числа) з форматом #,##0.00 лише до 15 значущих цифр,
 *   інакше точний текст; дати — текст; аркуш «Пояснення» останнім;
 * - CSV (buildCsv): текст із = + - @ — з префіксом «'»; від'ємна сума — число без префікса; десяткова кома для «;»,
 *   крапка для «,»; відсутнє — порожня клітинка (не 0).
 */
import { describe, expect, it } from "vitest";
import { FINANCE_EXPORT_DATASET_NAMES } from "~/domain/finance";
import {
  DATASET_FORMATS,
  DATASET_GROUPS,
  FINANCE_EXPORT_MAX_ROWS,
  FINANCE_EXPORT_MAX_TEXT,
  financeExportFileName,
  financeExportOutcome,
  parseFinanceExportParams,
  XLSX_CONTENT_TYPE,
} from "~/modules/finance-reports/export-contract";
import { buildXlsx, cleanText, csvValue, exactNumber, significantDigits, tableToCsv, xlsxCell, type ExportTable } from "~/modules/finance-reports/export-file.server";
import { csvObjects, parseCsv, readXlsx, sheetObjects } from "./helpers";

interface Row {
  text: string;
  amount: string | null;
  date: string;
  n: number;
  flag: boolean;
}

const FORMULAS = ["=1+2", "+SUM(A1:A9)", "-2+3", "@SUM(A1)", "=HYPERLINK(\"http://evil\")", " =1+1", "\t=1"];

const table: ExportTable<Row> = {
  sheet: "data",
  truncated: false,
  columns: [
    { key: "text", kind: "text", value: (r) => r.text },
    { key: "amount", kind: "money", value: (r) => r.amount },
    { key: "date", kind: "date", value: (r) => r.date },
    { key: "n", kind: "int", value: (r) => r.n },
    { key: "flag", kind: "bool", value: (r) => r.flag },
  ],
  rows: [
    ...FORMULAS.map((text, i) => ({ text, amount: i % 2 ? "-12.50" : "1234.56", date: "2026-11-27", n: i, flag: i % 2 === 0 })),
    { text: "ok", amount: null, date: "2026-11-28", n: 99, flag: false },
    { text: "big", amount: "1234567890123456.78", date: "2026-11-29", n: 100, flag: true },
  ],
};

describe("XLSX cells (write-excel-file, no formulas)", () => {
  it("text starting with = + - @ stays TEXT (shared string), no «'» prefix, no formula; negative sums are numbers with #,##0.00; >15 significant digits — exact text", async () => {
    const book = readXlsx(await buildXlsx([table as ExportTable<unknown>], { sheet: "Пояснення", lines: [["Набір", "=не формула"]] }));
    expect(book.sheets).toEqual(["data", "Пояснення"]);
    for (const xml of Object.values(book.rawSheets)) expect(xml).not.toMatch(/<f[\s>]/);
    const rows = sheetObjects(book, "data");
    expect(rows).toHaveLength(table.rows.length);
    FORMULAS.forEach((f, i) => {
      const cell = rows[i]!.text!;
      expect(cell.type, f).toBe("s");
      expect(cell.formula).toBe(false);
      // Текст як є (керівні символи прибрано: «\t=1» → «=1»), без префікса «'».
      expect(cell.value).toBe(cleanText(f));
      expect(cell.value.startsWith("'")).toBe(false);
    });
    const neg = rows[1]!.amount!;
    expect([neg.type, neg.value]).toEqual(["n", "-12.5"]);
    expect(neg.style).not.toBeNull();
    expect(book.styles).toContain("#,##0.00");
    expect([rows[0]!.amount!.type, rows[0]!.amount!.value]).toEqual(["n", "1234.56"]);
    // Відсутня сума — порожня клітинка (не 0).
    expect(rows[FORMULAS.length]!.amount).toBeUndefined();
    // 18 значущих цифр — не число (втрата точності), а точний текст.
    const big = rows[FORMULAS.length + 1]!.amount!;
    expect([big.type, big.value]).toEqual(["s", "1234567890123456.78"]);
    // Дати — текст ISO (не Date: бібліотека пише UTC-складники).
    expect([rows[0]!.date!.type, rows[0]!.date!.value]).toEqual(["s", "2026-11-27"]);
    expect([rows[0]!.n!.type, rows[0]!.n!.value]).toEqual(["n", "0"]);
    expect(rows[0]!.flag!.type).toBe("b");
    // Пояснення: текст «=…» теж лишається текстом.
    expect(sheetObjects(book, "Пояснення").length).toBeGreaterThanOrEqual(0);
    expect(book.rows["Пояснення"]![0]![1]!.value).toBe("=не формула");
  });

  it("control characters are removed and text is capped at 2 000 characters", () => {
    expect(cleanText("a\u0000b\u0007c\u001Fd\u007Fe")).toBe("abcde");
    expect(cleanText("line1\r\nline2")).toBe("line1\nline2");
    const long = cleanText("x".repeat(FINANCE_EXPORT_MAX_TEXT + 50));
    expect(long).toHaveLength(FINANCE_EXPORT_MAX_TEXT);
    expect(long.endsWith("…")).toBe(true);
    expect(xlsxCell("text", "=1+2")).toEqual({ type: String, value: "=1+2" });
    expect(xlsxCell("money", null)).toBeNull();
    expect(xlsxCell("money", "")).toBeNull();
  });

  it("money → Number only without precision loss (≤ 15 significant digits)", () => {
    expect(significantDigits("-0012.50")).toBe(3);
    expect(significantDigits("123456789012.34")).toBe(14);
    expect(significantDigits("0.0000000001")).toBe(1);
    expect(exactNumber("1234567890123.45")).toBe(1234567890123.45);
    expect(exactNumber("12345678901234.56")).toBeNull();
    expect(exactNumber("abc")).toBeNull();
    expect(exactNumber("-0.01")).toBe(-0.01);
  });
});

describe("CSV cells (buildCsv / csvAmount)", () => {
  it("formula-like text gets the «'» prefix; negative sums stay numbers; «;» — decimal comma, «,» — decimal point; missing — empty", () => {
    const semi = tableToCsv(table, "semicolon");
    expect(semi.startsWith("﻿")).toBe(true);
    expect(semi).toContain("\r\n");
    const rows = csvObjects(semi, ";");
    FORMULAS.forEach((f, i) => expect(rows[i]!.text!.replace(/^\s+/, "").startsWith("'"), f).toBe(true));
    expect(rows[1]!.amount).toBe("-12,50");
    expect(rows[0]!.amount).toBe("1234,56");
    expect(rows[FORMULAS.length]!.amount).toBe("");
    const comma = csvObjects(tableToCsv(table, "comma"), ",");
    expect(comma[1]!.amount).toBe("-12.50");
    expect(comma[FORMULAS.length + 1]!.amount).toBe("1234567890123456.78");
    // Заголовки — стабільні ключі.
    expect(parseCsv(semi, ";")[0]).toEqual(["text", "amount", "date", "n", "flag"]);
    expect(csvValue("money", "abc")).toBe("abc");
    expect(csvValue("money", null)).toBeNull();
  });
});

describe("export contract", () => {
  it("every FINANCE_EXPORT_DATASETS name has formats (accounting — XLSX only) and is in exactly one page group", () => {
    for (const d of FINANCE_EXPORT_DATASET_NAMES) {
      expect(DATASET_FORMATS[d].length, d).toBeGreaterThan(0);
      expect(DATASET_GROUPS.filter((g) => g.datasets.includes(d)), d).toHaveLength(1);
    }
    expect(DATASET_FORMATS.accounting).toEqual(["xlsx"]);
    expect(DATASET_FORMATS.entries).toEqual(["csv", "xlsx"]);
    expect(FINANCE_EXPORT_MAX_ROWS).toBe(50_000);
  });

  it("parses parameters strictly (unknown dataset / format / period → error key, never a guess)", () => {
    const p = (q: string) => parseFinanceExportParams(new URLSearchParams(q), "2026-11-27");
    expect(p("dataset=bogus")).toEqual({ ok: false, error: "dataset" });
    expect(p("dataset=accounting&format=csv")).toEqual({ ok: false, error: "format" });
    expect(p("dataset=pnl&format=xls")).toEqual({ ok: false, error: "format" });
    expect(p("dataset=pnl&from=2026-11-30&to=2026-11-01")).toEqual({ ok: false, error: "period" });
    expect(p("dataset=pnl&from=2019-01-01&to=2026-11-01")).toEqual({ ok: false, error: "period" });
    const ok = p("dataset=entries&format=xlsx&from=2026-10-01&to=2026-10-31&currency=eur&sep=comma&compare=lastYear");
    expect(ok).toEqual({
      ok: true,
      params: { dataset: "entries", format: "xlsx", period: { from: "2026-10-01", to: "2026-10-31" }, currency: "EUR", separator: "comma", granularity: "day", compare: "lastYear" },
    });
    const def = p("dataset=pnl");
    expect(def.ok && def.params.period).toEqual({ from: "2026-10-29", to: "2026-11-27" });
    expect(financeExportFileName("invoice_lines", { from: "2026-10-01", to: "2026-10-31" }, "xlsx")).toBe("finance-invoice_lines-2026-10-01-2026-10-31.xlsx");
  });

  it("response outcome: session / 403 / 400 key / file type / truncated header", () => {
    const res = (status: number, headers: Record<string, string>, extra: Partial<Response> = {}) =>
      ({ status, ok: status >= 200 && status < 300, type: "basic", redirected: false, headers: new Headers(headers), ...extra }) as Response;
    expect(financeExportOutcome(res(200, {}, { redirected: true }))).toEqual({ ok: false, error: "financeReports.export.error.session" });
    expect(financeExportOutcome(res(403, {}))).toEqual({ ok: false, error: "financeReports.export.error.forbidden" });
    expect(financeExportOutcome(res(400, { "X-Export-Error": "financeReports.export.error.format" }))).toEqual({ ok: false, error: "financeReports.export.error.format" });
    expect(financeExportOutcome(res(400, { "X-Export-Error": "<script>" }))).toEqual({ ok: false, error: "financeReports.export.error.generic" });
    expect(financeExportOutcome(res(200, { "Content-Type": "text/html" }))).toEqual({ ok: false, error: "financeReports.export.error.session" });
    expect(financeExportOutcome(res(200, { "Content-Type": XLSX_CONTENT_TYPE, "X-Export-Truncated": "1", "X-Export-Rows": "50000" }))).toEqual({ ok: true, truncated: true, rows: 50000 });
  });
});
