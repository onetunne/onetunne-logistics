/**
 * Етап 6, WP5: рядки файлу за профілем колонок → рядки рахунку (docs/stage6-design.md §7.2–§7.4). Чиста функція.
 * - «Разом» / «Всього» / «Total» (мітки профілю) → `total` — лише для звірки;
 * - сума 0 — рядок пропускається (у журналі нульових записів немає, F4; лічильник `zeroRows`);
 * - сума ≠ 0 з ПОРОЖНІМ номером, що не підсумок (зберігання, сервісні збори), — НЕ відкидається: `no_number`
 *   (стане `shipping_unallocated`, вартість не губиться);
 * - помилки рядка (сума / дата / валюта) — у `errors`: збереження блокується, доки файл чи зіставлення не виправлено
 *   (сума ніколи не губиться мовчки й не стає 0);
 * - номер: «Excel пошкодив число» (експонента / дробове) → `invalid_number` (рядок зберігається, вартість — нерозподілена).
 */
import type { ChargeType, WaybillNumberClass } from "~/domain/finance";
import { isSupportedCurrency } from "~/lib/decimal";
import { addMoney, fromMinor, toMinor } from "~/lib/money";
import { maskFreeTextNote } from "~/modules/privacy/notes";
import { SERVICE_NAME_MAX } from "./limits";
import { chargeTypeOf, normalizeHeaderText, type CarrierImportProfile } from "./profile";
import { cellText, parseCellAmount, parseCellDate, parseWeightGrams, waybillFromCell } from "./values";
import type { ParsedSheet } from "./xlsx.server";

export type RowErrorCode = "amount_invalid" | "amount_ambiguous" | "amount_float" | "amount_empty" | "currency_missing" | "currency_unsupported" | "date_invalid" | "vat_invalid";

export interface ImportRowLine {
  sheet: string;
  /** 1-based номер рядка у файлі (аркуші). */
  rowNumber: number;
  /** Сирий текст номера (для показу; ≤ 64). */
  waybillRaw: string | null;
  /** Нормалізований номер або null (порожній / пошкоджений). */
  waybillNorm: string | null;
  numberClass: WaybillNumberClass | null;
  /** Номер пошкоджено Excel / недопустимий (`invalid_number`). */
  invalidNumber: boolean;
  lineKind: "charge" | "credit" | "total";
  serviceName: string | null;
  chargeType: ChargeType;
  chargeDate: string | null;
  /** Сума з ПДВ («до сплати»), ≠ 0. */
  amount: string;
  amountExclVat: string | null;
  vatAmount: string | null;
  currency: string;
  billedWeightGrams: number | null;
}

export interface RowError {
  sheet: string;
  rowNumber: number;
  code: RowErrorCode;
}

export interface MappedRows {
  lines: ImportRowLine[];
  errors: RowError[];
  zeroRows: number;
  /** Перше непорожнє значення колонки номера / дати рахунку (якщо зіставлено). */
  invoiceNumberFromFile: string | null;
  invoiceDateFromFile: string | null;
}

export function mapRows(sheet: ParsedSheet, headerRow: number, profile: CarrierImportProfile): MappedRows {
  const out: MappedRows = { lines: [], errors: [], zeroRows: 0, invoiceNumberFromFile: null, invoiceDateFromFile: null };
  const c = profile.columns;
  const totals = new Set(profile.totalLabels.map(normalizeHeaderText));
  const amountOpts = { decimal: profile.decimalSeparator, thousands: profile.thousandsSeparator };
  for (let i = headerRow; i < sheet.rows.length; i++) {
    const row = sheet.rows[i] ?? [];
    if (row.every((x) => x === null || x === undefined || cellText(x).trim() === "")) continue;
    const rowNumber = i + 1;
    const at = (col: number | null) => (col === null ? undefined : (row[col] ?? undefined));
    const isTotal = row.some((x) => typeof x === "string" && totals.has(normalizeHeaderText(x)));
    const amount = parseCellAmount(at(c.amount), amountOpts);
    if (!amount.ok) {
      // Рядок без суми (напр. проміжний заголовок / примітка) — не рядок рахунку; лише явно неоднозначна / пошкоджена
      // сума — помилка (вартість не губиться мовчки).
      if (amount.error === "amount_empty") continue;
      if (isTotal) continue;
      out.errors.push({ sheet: sheet.name, rowNumber, code: amount.error });
      continue;
    }
    const minor = toMinor(amount.value);
    if (minor === 0n) {
      if (!isTotal) out.zeroRows++;
      continue;
    }
    const currencyText = c.currency !== null ? cellText(at(c.currency)).trim().toUpperCase() : "";
    const currency = currencyText || profile.constCurrency || "";
    if (!currency) {
      out.errors.push({ sheet: sheet.name, rowNumber, code: "currency_missing" });
      continue;
    }
    const iso = currency === "ГРН" || currency === "ГРН." ? "UAH" : currency;
    if (!/^[A-Z]{3}$/.test(iso) || !isSupportedCurrency(iso)) {
      out.errors.push({ sheet: sheet.name, rowNumber, code: "currency_unsupported" });
      continue;
    }
    const date = c.serviceDate !== null ? parseCellDate(at(c.serviceDate), profile.dateFormat) : ({ ok: true, value: "" } as const);
    if (!date.ok) {
      out.errors.push({ sheet: sheet.name, rowNumber, code: "date_invalid" });
      continue;
    }
    if (c.invoiceNumber !== null && out.invoiceNumberFromFile === null) {
      const t = cellText(at(c.invoiceNumber)).trim();
      if (t && !isTotal) out.invoiceNumberFromFile = t.slice(0, 64);
    }
    if (c.invoiceDate !== null && out.invoiceDateFromFile === null && !isTotal) {
      const d = parseCellDate(at(c.invoiceDate), profile.dateFormat);
      if (d.ok && d.value) out.invoiceDateFromFile = d.value;
    }
    if (isTotal) {
      out.lines.push({
        sheet: sheet.name,
        rowNumber,
        waybillRaw: null,
        waybillNorm: null,
        numberClass: null,
        invalidNumber: false,
        lineKind: "total",
        serviceName: maskFreeTextNote(cellText(at(c.service)) || cellText(row.find((x) => typeof x === "string" && totals.has(normalizeHeaderText(x)))), SERVICE_NAME_MAX),
        chargeType: minor < 0n ? "credit" : "delivery",
        chargeDate: date.value || null,
        amount: amount.value,
        amountExclVat: null,
        vatAmount: null,
        currency: iso,
        billedWeightGrams: null,
      });
      continue;
    }
    // ПДВ: «суми з ПДВ» — сума рядка = до сплати; без ПДВ — сума рядка = сума без ПДВ + ПДВ.
    let vat: string | null = null;
    let excl: string | null = null;
    if (c.vat !== null) {
      const v = parseCellAmount(at(c.vat), amountOpts);
      if (v.ok) vat = v.value;
      else if (v.error !== "amount_empty") {
        out.errors.push({ sheet: sheet.name, rowNumber, code: "vat_invalid" });
        continue;
      }
    }
    if (c.amountExclVat !== null) {
      const e = parseCellAmount(at(c.amountExclVat), amountOpts);
      if (e.ok) excl = e.value;
      else if (e.error !== "amount_empty") {
        out.errors.push({ sheet: sheet.name, rowNumber, code: "vat_invalid" });
        continue;
      }
    }
    let gross = amount.value;
    if (!profile.amountsIncludeVat) {
      excl = amount.value;
      if (vat !== null) gross = addMoney(amount.value, vat);
    } else if (excl === null && vat !== null) {
      excl = fromMinor(toMinor(amount.value) - toMinor(vat));
    } else if (vat === null && excl !== null) {
      vat = fromMinor(toMinor(amount.value) - toMinor(excl));
    }
    const wb = waybillFromCell(at(c.waybill));
    const service = maskFreeTextNote(cellText(at(c.service)), SERVICE_NAME_MAX);
    const lineTypeText = c.lineType !== null ? cellText(at(c.lineType)) : "";
    const grossMinor = toMinor(gross);
    if (grossMinor === 0n) {
      out.zeroRows++;
      continue;
    }
    out.lines.push({
      sheet: sheet.name,
      rowNumber,
      waybillRaw: wb.raw.trim() ? wb.raw.slice(0, 64) : null,
      waybillNorm: wb.ok ? wb.norm : null,
      numberClass: wb.ok ? wb.numberClass : null,
      invalidNumber: !wb.ok && wb.error === "invalid_number",
      lineKind: grossMinor < 0n ? "credit" : "charge",
      serviceName: service,
      chargeType: chargeTypeOf(service ?? "", lineTypeText, grossMinor < 0n, profile.chargeTypeRules),
      chargeDate: date.value || null,
      amount: gross,
      amountExclVat: excl,
      vatAmount: vat,
      currency: iso,
      billedWeightGrams: c.weight !== null ? parseWeightGrams(at(c.weight), profile.weightUnit, profile.decimalSeparator) : null,
    });
  }
  return out;
}
