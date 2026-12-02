/**
 * Етап 6, WP5: розбір значень клітинок рахунку (docs/stage6-design.md §7.3, §7.4) — чисті функції без float для грошей.
 * - Сума: власний десятковий парсер з роздільниками профілю (десятковий — ОБОВ'ЯЗКОВИЙ: «1,234» без нього
 *   неоднозначне → помилка рядка), мінус або дужки = від'ємне; «сирий» float числової клітинки XLSX
 *   (`1234.5599999999999`) приймається, лише якщо відрізняється від 2-знакового значення < 1e-9, інакше помилка.
 * - Дата: `dd.mm.yyyy` / `yyyy-mm-dd` / число Excel; дата-клітинка XLSX — календарна дата (Київ = дата документа).
 * - Номер накладної: текст → нормалізація ядра (waybills.ts); ціла числова клітинка → точні цифри; експонента чи
 *   дробове → invalid_number («Excel пошкодив число…»).
 */
import { normalizeWaybillNumber, type WaybillNormalization } from "~/modules/finance/core/waybills";
import type { ParsedCell } from "./xlsx.server";

export type DecimalSeparator = "," | ".";
export type ThousandsSeparator = "" | " " | "." | "," | "'";
export type DateFormat = "dd.mm.yyyy" | "yyyy-mm-dd" | "excel";

export type AmountParse = { ok: true; value: string } | { ok: false; error: "amount_empty" | "amount_invalid" | "amount_ambiguous" | "amount_float" };

/** Текст клітинки для показу / порівняння (числа — сирий текст, дати — ISO). */
export function cellText(cell: ParsedCell | undefined): string {
  if (cell === null || cell === undefined) return "";
  if (typeof cell === "string") return cell;
  if (typeof cell === "boolean") return cell ? "TRUE" : "FALSE";
  if ("n" in cell) return cell.n;
  return cell.d;
}

export function isNumberCell(cell: ParsedCell | undefined): cell is { n: string } {
  return typeof cell === "object" && cell !== null && "n" in cell;
}

const NUMERIC_RAW_RE = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/** Нормалізований десятковий рядок «-?\d+.\d\d» з цілих і дробових цифр (без float). */
function toMoneyString(negative: boolean, intPart: string, frac: string): AmountParse {
  const i = intPart.replace(/^0+(?=\d)/, "") || "0";
  if (i.length > 12) return { ok: false, error: "amount_invalid" };
  if (frac.length > 2) {
    // Більше 2 знаків — лише нулі (напр. «12.500»); інакше округлення суми рахунку — не наша справа.
    if (/[^0]/.test(frac.slice(2))) return { ok: false, error: "amount_invalid" };
    frac = frac.slice(0, 2);
  }
  const f = frac.padEnd(2, "0");
  const zero = /^0+$/.test(i) && /^0+$/.test(f);
  return { ok: true, value: `${negative && !zero ? "-" : ""}${i}.${f}` };
}

/** «Сирий» текст числової клітинки XLSX → сума (точне 2-знакове значення або помилка). */
export function parseNumericCellAmount(raw: string): AmountParse {
  const s = raw.trim();
  if (!NUMERIC_RAW_RE.test(s)) return { ok: false, error: "amount_invalid" };
  if (/[eE]/.test(s)) {
    const v = Number(s);
    if (!Number.isFinite(v)) return { ok: false, error: "amount_invalid" };
    return floatToMoney(v);
  }
  const negative = s.startsWith("-");
  const [intPart, frac = ""] = s.replace(/^-/, "").split(".");
  if (frac.length <= 2 || !/[^0]/.test(frac.slice(2))) return toMoneyString(negative, intPart!, frac);
  return floatToMoney(Number(s));
}

/** Float Excel: приймається, лише якщо |v − round2(v)| < 1e-9 (напр. 1234.5599999999999 → 1234.56). */
function floatToMoney(v: number): AmountParse {
  if (!Number.isFinite(v) || Math.abs(v) >= 1e12) return { ok: false, error: "amount_invalid" };
  const cents = Math.round(v * 100);
  if (Math.abs(v - cents / 100) >= 1e-9) return { ok: false, error: "amount_float" };
  const negative = cents < 0;
  const abs = Math.abs(cents);
  return toMoneyString(negative, String(Math.trunc(abs / 100)), String(abs % 100).padStart(2, "0"));
}

/**
 * Текст суми з роздільниками профілю. Мінус спереду / позаду або дужки — від'ємне; пробіли (і NBSP) прибираються,
 * якщо роздільник тисяч — пробіл або його немає (тоді пробіли всередині числа — помилка).
 */
export function parseTextAmount(raw: string, opts: { decimal: DecimalSeparator; thousands: ThousandsSeparator }): AmountParse {
  let s = raw.normalize("NFKC").replace(/[   ]/g, " ").trim();
  if (s === "") return { ok: false, error: "amount_empty" };
  // Позначення валюти поруч із числом («грн», «UAH», «₴») — прибираємо лише по краях.
  s = s.replace(/^(?:[A-Za-z]{3}|грн\.?|₴)\s*/i, "").replace(/\s*(?:[A-Za-z]{3}|грн\.?|₴)$/i, "").trim();
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1).trim();
  }
  if (s.startsWith("-") || s.startsWith("−")) {
    negative = !negative;
    s = s.slice(1).trim();
  } else if (s.endsWith("-")) {
    negative = !negative;
    s = s.slice(0, -1).trim();
  }
  if (opts.thousands === " ") s = s.replace(/ /g, "");
  else if (/\s/.test(s)) return { ok: false, error: "amount_invalid" };
  const t = opts.thousands;
  const d = opts.decimal;
  if (t !== "" && t !== " " && t === d) return { ok: false, error: "amount_invalid" };
  // Інший символ-роздільник (не десятковий і не тисяч) → неоднозначно.
  const other = d === "," ? "." : ",";
  if (s.includes(other) && t !== other) return { ok: false, error: "amount_ambiguous" };
  if (t !== "" && t !== " ") {
    const groups = s.split(d)[0]!;
    // Групи тисяч — по 3 цифри.
    if (groups.includes(t) && !new RegExp(`^\\d{1,3}(?:\\${t}\\d{3})+$`).test(groups)) return { ok: false, error: "amount_invalid" };
    s = s.split(t).join("");
  }
  const parts = s.split(d);
  if (parts.length > 2) return { ok: false, error: "amount_invalid" };
  const [intPart, frac = ""] = parts;
  if (!/^\d+$/.test(intPart ?? "") || (parts.length === 2 && !/^\d+$/.test(frac))) return { ok: false, error: "amount_invalid" };
  return toMoneyString(negative, intPart!, frac);
}

/** Сума з клітинки: числова XLSX — точне значення; текст — за роздільниками профілю. */
export function parseCellAmount(cell: ParsedCell | undefined, opts: { decimal: DecimalSeparator; thousands: ThousandsSeparator }): AmountParse {
  if (cell === null || cell === undefined) return { ok: false, error: "amount_empty" };
  if (isNumberCell(cell)) return parseNumericCellAmount(cell.n);
  if (typeof cell === "string") return parseTextAmount(cell, opts);
  return { ok: false, error: "amount_invalid" };
}

const pad = (n: number) => String(n).padStart(2, "0");

function validIso(y: number, m: number, d: number): string | null {
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

/** Серійне число Excel (система 1900) → ISO-дата. */
export function excelSerialToIso(serial: number): string | null {
  if (!Number.isFinite(serial) || serial < 1 || serial > 80_000) return null;
  const ms = Date.UTC(1899, 11, 30) + Math.floor(serial) * 86_400_000;
  const dt = new Date(ms);
  return validIso(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

export type DateParse = { ok: true; value: string } | { ok: false; error: "date_invalid" };

/** Дата клітинки за форматом профілю (порожня → ok з value "" — дата необов'язкова). */
export function parseCellDate(cell: ParsedCell | undefined, format: DateFormat): DateParse | { ok: true; value: "" } {
  if (cell === null || cell === undefined || (typeof cell === "string" && cell.trim() === "")) return { ok: true, value: "" };
  if (typeof cell === "object" && "d" in cell) return { ok: true, value: cell.d };
  if (isNumberCell(cell)) {
    const iso = excelSerialToIso(Number(cell.n));
    return iso ? { ok: true, value: iso } : { ok: false, error: "date_invalid" };
  }
  if (typeof cell !== "string") return { ok: false, error: "date_invalid" };
  const s = cell.trim().slice(0, 40);
  let m: RegExpExecArray | null;
  // Час після дати ігнорується («05.10.2026 14:20»).
  if ((m = /^(\d{1,2})[./](\d{1,2})[./](\d{4})(?:[ T].*)?$/.exec(s)) && format !== "yyyy-mm-dd") {
    const iso = validIso(Number(m[3]), Number(m[2]), Number(m[1]));
    return iso ? { ok: true, value: iso } : { ok: false, error: "date_invalid" };
  }
  if ((m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T].*)?$/.exec(s))) {
    const iso = validIso(Number(m[1]), Number(m[2]), Number(m[3]));
    return iso ? { ok: true, value: iso } : { ok: false, error: "date_invalid" };
  }
  if (format === "excel" && /^\d{4,5}(?:\.\d+)?$/.test(s)) {
    const iso = excelSerialToIso(Number(s));
    return iso ? { ok: true, value: iso } : { ok: false, error: "date_invalid" };
  }
  return { ok: false, error: "date_invalid" };
}

/** Номер накладної з клітинки (§7.4). */
export function waybillFromCell(cell: ParsedCell | undefined): WaybillNormalization & { raw: string } {
  const raw = cellText(cell).slice(0, 64);
  if (isNumberCell(cell)) {
    const n = cell.n.trim();
    // Ціла числова клітинка (точні цифри < 2^53); експонента / дробове — Excel пошкодив число.
    if (/^\d+$/.test(n) && n.length <= 15 && Number.isSafeInteger(Number(n))) return { ...normalizeWaybillNumber(Number(n)), raw };
    return { ok: false, error: "invalid_number", raw };
  }
  if (typeof cell !== "string") return { ok: false, error: "empty", raw };
  return { ...normalizeWaybillNumber(cell), raw };
}

/** Вага з рахунку → грами (ціле). Кілограми — з десятковим роздільником профілю. */
export function parseWeightGrams(cell: ParsedCell | undefined, unit: "g" | "kg", decimal: DecimalSeparator): number | null {
  if (cell === null || cell === undefined) return null;
  const text = isNumberCell(cell) ? cell.n : typeof cell === "string" ? cell.trim().replace(/\s/g, "") : "";
  if (text === "") return null;
  const normalized = isNumberCell(cell) ? text : decimal === "," ? text.replace(",", ".") : text;
  if (!/^\d+(?:\.\d+)?$/.test(normalized)) return null;
  const v = Number(normalized);
  if (!Number.isFinite(v) || v < 0) return null;
  const grams = Math.round(unit === "kg" ? v * 1000 : v);
  return grams > 0 && grams <= 1_000_000 ? grams : null;
}
