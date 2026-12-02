/**
 * Етап 6, WP5: розбір файлу рахунку перевізника у worker_threads Worker (docs/stage6-design.md §7.3, §20.5).
 * Звичайний ESM поза збіркою Vite: сервер запускає його як `path.join(process.cwd(), "workers/xlsx-parse.mjs")`
 * (у збірці серверний код працює з build/server/index.js, у Vitest і `vite dev` — з app/), з
 * `resourceLimits.maxOldGenerationSizeMb = 256` і жорстким тайм-аутом 15 с (`terminate()`), тож навіть файл, що
 * розбирається хвилину (20 МБ пробілів, мільйон рядків), не блокує цикл подій сервера.
 *
 * Вхід (workerData): { kind: "xlsx" | "csv", bytes: ArrayBuffer, limits, csv?: { delimiter?: ";" | "," | "\t" | null } }.
 * Вихід (postMessage): { ok: true, sheets: [{ name, rows }], encoding?, delimiter? } | { ok: false, code }.
 * Клітинки: null | рядок | { n: "<сирий текст числа>" } (числова клітинка XLSX — без перетворення на float) |
 * { d: "YYYY-MM-DD" } (дата XLSX) | булеве. Формули не обчислюються: read-excel-file читає збережені значення.
 * Файл ніде не зберігається; персональні дані в журнали не пишуться (лише коди помилок).
 */
import { parentPort, workerData } from "node:worker_threads";

const post = (msg) => parentPort?.postMessage(msg);

function limitsOf(raw) {
  const l = raw && typeof raw === "object" ? raw : {};
  return {
    maxRows: Number.isInteger(l.maxRows) ? l.maxRows : 50_000,
    maxColumns: Number.isInteger(l.maxColumns) ? l.maxColumns : 200,
    maxCellChars: Number.isInteger(l.maxCellChars) ? l.maxCellChars : 1_000,
    maxRecordSize: Number.isInteger(l.maxRecordSize) ? l.maxRecordSize : 100_000,
  };
}

class LimitError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function isoDate(d) {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return null;
  // read-excel-file переводить серійне число Excel у дату UTC: календарна дата — UTC-складові.
  return d.toISOString().slice(0, 10);
}

function normalizeCell(v, limits) {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") {
    if (v.length > limits.maxCellChars) throw new LimitError("cell_too_long");
    return v === "" ? null : v;
  }
  if (typeof v === "boolean") return v;
  if (v instanceof Date) {
    const d = isoDate(v);
    return d ? { d } : null;
  }
  if (typeof v === "object" && typeof v.n === "string") {
    if (v.n.length > 64) throw new LimitError("cell_too_long");
    return { n: v.n };
  }
  if (typeof v === "number") return Number.isFinite(v) ? { n: String(v) } : null;
  return null;
}

function normalizeRows(rows, limits) {
  if (rows.length > limits.maxRows) throw new LimitError("too_many_rows");
  const out = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    if (row.length > limits.maxColumns) {
      // Порожні клітинки праворуч не рахуються.
      let last = row.length - 1;
      while (last >= 0 && (row[last] === null || row[last] === undefined || row[last] === "")) last--;
      if (last + 1 > limits.maxColumns) throw new LimitError("too_many_columns");
    }
    const cells = row.slice(0, limits.maxColumns).map((c) => normalizeCell(c, limits));
    while (cells.length > 0 && cells[cells.length - 1] === null) cells.pop();
    out.push(cells);
  }
  return out;
}

async function parseXlsx(bytes, limits) {
  const mod = await import("read-excel-file/node");
  const readXlsxFile = mod.default;
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // parseNumber: сирий текст числа (точні цифри номерів накладних; float сум перевіряє сервер), trim — пробіли.
  const sheets = await readXlsxFile(buffer, { parseNumber: (s) => ({ n: String(s) }), trim: true });
  if (!Array.isArray(sheets) || sheets.length === 0) throw new LimitError("no_sheets");
  if (sheets.length > 50) throw new LimitError("too_many_sheets");
  let total = 0;
  const out = [];
  for (const s of sheets) {
    const rows = normalizeRows(Array.isArray(s.data) ? s.data : [], limits);
    total += rows.length;
    if (total > limits.maxRows) throw new LimitError("too_many_rows");
    out.push({ name: String(s.sheet ?? "").slice(0, 100), rows });
  }
  return { ok: true, sheets: out };
}

function decode(view) {
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(view), encoding: "utf-8" };
  } catch {
    return { text: new TextDecoder("windows-1251").decode(view), encoding: "windows-1251" };
  }
}

/** Роздільник — лише `;`, `,`, TAB, за першим непорожнім рядком (рядком заголовка), якщо власник не вказав інший. */
function detectDelimiter(text) {
  const firstLine = (text.split(/\r?\n/).find((l) => l.trim() !== "") ?? "").slice(0, 10_000);
  const counts = [";", ",", "\t"].map((d) => [d, firstLine.split(d).length - 1]);
  counts.sort((a, b) => b[1] - a[1]);
  return counts[0][1] > 0 ? counts[0][0] : ";";
}

async function parseCsv(bytes, limits, csvOpts) {
  const { parse } = await import("csv-parse/sync");
  const { text, encoding } = decode(bytes);
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const requested = csvOpts && typeof csvOpts.delimiter === "string" && [";", ",", "\t"].includes(csvOpts.delimiter) ? csvOpts.delimiter : null;
  const delimiter = requested ?? detectDelimiter(body);
  let records;
  try {
    records = parse(body, {
      delimiter,
      bom: true,
      max_record_size: limits.maxRecordSize,
      to: limits.maxRows + 1,
      relax_column_count: true,
      relax_quotes: false,
      skip_empty_lines: false,
      trim: true,
    });
  } catch (e) {
    const code = e && typeof e.code === "string" ? e.code : "";
    if (code === "CSV_MAX_RECORD_SIZE") throw new LimitError("record_too_long");
    throw new LimitError("csv_invalid");
  }
  if (records.length > limits.maxRows) throw new LimitError("too_many_rows");
  const rows = normalizeRows(records, limits);
  return { ok: true, sheets: [{ name: "CSV", rows }], encoding, delimiter };
}

async function main() {
  const data = workerData ?? {};
  const limits = limitsOf(data.limits);
  try {
    if (!(data.bytes instanceof ArrayBuffer) && !ArrayBuffer.isView(data.bytes)) throw new LimitError("no_input");
    const bytes = data.bytes instanceof ArrayBuffer ? new Uint8Array(data.bytes) : new Uint8Array(data.bytes.buffer, data.bytes.byteOffset, data.bytes.byteLength);
    const result = data.kind === "csv" ? await parseCsv(bytes, limits, data.csv) : await parseXlsx(bytes, limits);
    post(result);
  } catch (e) {
    if (e instanceof LimitError) post({ ok: false, code: e.code });
    else post({ ok: false, code: data.kind === "csv" ? "csv_invalid" : "xlsx_invalid" });
  }
}

void main();
