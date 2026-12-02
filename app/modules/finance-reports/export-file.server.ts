/**
 * Етап 6, WP10: файли експорту фінансів (docs/stage6-design.md §13.2) — таблиця набору → CSV або XLSX.
 *
 * CSV — наявні buildCsv / csvAmount (warehouse-analytics/csv.ts): UTF-8 BOM, CRLF, «;» + десяткова кома або «,» + крапка,
 * захист від формул (текст із = + - @ — префікс «'»). Гроші й курси — лише CsvDecimal (від'ємна сума — число, без
 * префікса). Відсутнє — порожня клітинка + стовпець `state` (НІКОЛИ не 0).
 *
 * XLSX — write-excel-file 4.1.1 (`/node`): аркуш на таблицю + аркуш «Пояснення»; текст — ЗАВЖДИ текстові клітинки
 * (НІКОЛИ `type: 'Formula'`: текст із = + - @ лишається текстом, без префікса «'»); керівні символи прибираємо самі
 * (бібліотека мовчки їх відкидає); рядки ≤ 2 000 символів; гроші — Number лише якщо скінченне й ≤ 15 значущих цифр
 * (інакше точний текст), формат `#,##0.00`, окремий стовпець валюти; від'ємні суми — числа; дати — текст ISO yyyy-mm-dd
 * за Києвом (бібліотека пише UTC-складники дат — тому не Date).
 */
import writeXlsxFile, { type Cell, type SheetData } from "write-excel-file/node";
import { buildCsv, CsvDecimal, type CsvColumn, type CsvSeparatorKey, type CsvValue } from "~/modules/warehouse-analytics/csv";
import { FINANCE_EXPORT_MAX_TEXT } from "./export-contract";

/**
 * Вид стовпця: text — вільний текст (захист від формул); code — код / ключ; money — десяткова сума (рядок);
 * rate — курс (рядок до 10 знаків); int — ціле; percent — відсоток (десятковий рядок); date — ISO-дата Києва; bool.
 */
export type ColumnKind = "text" | "code" | "money" | "rate" | "int" | "percent" | "date" | "bool";
export type CellValue = string | number | boolean | null | undefined;

export interface ExportColumn<T> {
  /** Стабільний англійський snake_case (заголовок CSV і XLSX — для програм, бухгалтерії, ШІ). */
  key: string;
  kind: ColumnKind;
  value: (row: T) => CellValue;
}

export interface ExportTable<T = unknown> {
  /** Назва аркуша XLSX (≤ 31 символ, без []:*?/\). */
  sheet: string;
  columns: ReadonlyArray<ExportColumn<T>>;
  rows: readonly T[];
  /** Рядків було більше за ліміт — у таблиці лише перші. */
  truncated: boolean;
}

export const MONEY_FORMAT = "#,##0.00";
export const PERCENT_FORMAT = "0.0";

const DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
// Керівні символи C0 (крім табуляції й переносу рядка) і DEL — бібліотека XLSX їх мовчки відкидає; прибираємо самі.
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** Текст для клітинки: без керівних символів, ≤ FINANCE_EXPORT_MAX_TEXT (з «…»). Формули НЕ знешкоджуються тут. */
export function cleanText(value: string): string {
  const text = value.replace(/\r\n?/g, "\n").replace(CONTROL_RE, "");
  return text.length > FINANCE_EXPORT_MAX_TEXT ? `${text.slice(0, FINANCE_EXPORT_MAX_TEXT - 1)}…` : text;
}

/** Кількість значущих цифр десяткового рядка («-0012.50» → 3: 1, 2, 5; хвостові нулі дробу не рахуються). */
export function significantDigits(decimal: string): number {
  const m = /^-?(\d+)(?:\.(\d+))?$/.exec(decimal);
  if (!m) return Infinity;
  const int = m[1]!.replace(/^0+/, "");
  const frac = (m[2] ?? "").replace(/0+$/, "");
  const digits = int + frac;
  return int.length > 0 ? digits.length : frac.replace(/^0+/, "").length;
}

/** Десятковий рядок → Number для XLSX лише без втрати точності (скінченне, ≤ 15 значущих цифр); інакше null. */
export function exactNumber(decimal: string): number | null {
  if (!DECIMAL_RE.test(decimal)) return null;
  if (significantDigits(decimal) > 15) return null;
  const n = Number(decimal);
  return Number.isFinite(n) ? n : null;
}

/** Клітинка XLSX за видом стовпця. Ніколи не формула; текст — тип String як є. */
export function xlsxCell(kind: ColumnKind, value: CellValue): Cell {
  if (value === null || value === undefined || value === "") return null;
  switch (kind) {
    case "money":
    case "rate":
    case "percent": {
      const text = String(value);
      const n = exactNumber(text);
      if (n === null) return { type: String, value: cleanText(text) };
      return kind === "money" ? { type: Number, value: n, format: MONEY_FORMAT } : kind === "percent" ? { type: Number, value: n, format: PERCENT_FORMAT } : { type: Number, value: n };
    }
    case "int": {
      const n = typeof value === "number" ? value : Number(value);
      return Number.isSafeInteger(n) ? { type: Number, value: n } : { type: String, value: cleanText(String(value)) };
    }
    case "bool":
      return { type: Boolean, value: value === true || value === "true" };
    case "date":
    case "code":
    case "text":
      return { type: String, value: cleanText(String(value)) };
  }
}

/** Значення CSV за видом стовпця (гроші, курси, відсотки — CsvDecimal; текст — buildCsv захищає від формул). */
export function csvValue(kind: ColumnKind, value: CellValue): CsvValue {
  if (value === null || value === undefined || value === "") return null;
  switch (kind) {
    case "money":
    case "rate":
    case "percent": {
      const text = String(value);
      return DECIMAL_RE.test(text) ? new CsvDecimal(text) : cleanText(text);
    }
    case "int":
      return typeof value === "number" ? value : Number.isSafeInteger(Number(value)) ? Number(value) : cleanText(String(value));
    case "bool":
      return value === true || value === "true";
    case "date":
    case "code":
    case "text":
      return cleanText(String(value));
  }
}

/** CSV однієї таблиці. */
export function tableToCsv<T>(table: ExportTable<T>, separator: CsvSeparatorKey): string {
  const columns: CsvColumn<T>[] = table.columns.map((c) => ({ header: c.key, value: (row: T) => csvValue(c.kind, c.value(row)) }));
  return buildCsv(columns, table.rows, { separator });
}

/** Дані аркуша XLSX однієї таблиці (рядок заголовка — ключі стовпців, жирним). */
export function tableToSheet<T>(table: ExportTable<T>): SheetData {
  const header: Cell[] = table.columns.map((c) => ({ type: String, value: c.key, fontWeight: "bold" }));
  return [header, ...table.rows.map((r) => table.columns.map((c) => xlsxCell(c.kind, c.value(r))))];
}

/** Назва аркуша: ≤ 31 символ, без []:*?/\ (вимога формату). */
export function sheetName(name: string): string {
  return name.replace(/[[\]:*?/\\]/g, " ").slice(0, 31) || "data";
}

/** Аркуш «Пояснення»: рядки (ключ, текст) — тексти вже локалізовані викликачем. */
export function notesSheet(lines: ReadonlyArray<readonly [string, string]>): SheetData {
  return lines.map(([k, v]) => [k ? { type: String, value: cleanText(k), fontWeight: "bold" } : null, v ? { type: String, value: cleanText(v) } : null]);
}

/** XLSX: аркуші таблиць + аркуш пояснень (останнім). */
export async function buildXlsx(tables: ReadonlyArray<ExportTable<unknown>>, notes: { sheet: string; lines: ReadonlyArray<readonly [string, string]> }): Promise<Uint8Array> {
  const used = new Set<string>();
  const unique = (n: string) => {
    let name = sheetName(n);
    for (let i = 2; used.has(name); i++) name = `${sheetName(n).slice(0, 28)} ${i}`;
    used.add(name);
    return name;
  };
  const sheets = [
    ...tables.map((t) => ({ data: tableToSheet(t), sheet: unique(t.sheet), columns: t.columns.map((c) => ({ width: widthOf(c.kind) })) })),
    { data: notesSheet(notes.lines), sheet: unique(notes.sheet), columns: [{ width: 28 }, { width: 100 }] },
  ];
  const buf = await writeXlsxFile(sheets).toBuffer();
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function widthOf(kind: ColumnKind): number {
  return kind === "text" ? 32 : kind === "money" ? 16 : kind === "rate" ? 16 : kind === "date" ? 12 : kind === "code" ? 20 : 10;
}
