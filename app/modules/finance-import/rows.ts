/**
 * Етап 6, WP5: рядки файлу за профілем колонок → рядки рахунку (docs/stage6-design.md §7.2–§7.4). Чиста функція.
 * - Рядки підсумків (§7.3 «лише для звірки», `line_kind = total`; огляд S5, R4-08):
 *   * клітинка, що Є підписом профілю (`totalLabels`, без розділових знаків по краях: «Разом», «Разом:», «ВСЬОГО.»), →
 *     `total` одразу (як раніше);
 *   * рядок БЕЗ номера накладної (порожня клітинка номера або текст без цифр), чий підпис починається з підпису профілю
 *     («Разом з ПДВ», «Всього до сплати», «Total amount»), → `total`, якщо сума дорівнює Σ попередніх рядків (усіх або від
 *     попереднього підсумку) чи Σ усіх інших рядків тієї самої валюти; інакше — ПІДОЗРА (`label_not_sum`);
 *   * рядок без номера й без підпису, сума якого дорівнює такій Σ (`equals_sum`) або що стоїть ПІСЛЯ підсумку
 *     (`after_total`, напр. «ПДВ» у підвалі рахунку), — ПІДОЗРА.
 *   Підозрілий рядок не проводиться мовчки: збереження заблоковано, доки власник не вирішить «Це підсумок» / «Це
 *   витрата» (`totalDecisions`, ключ `<аркуш>:<рядок>`); «Це підсумок» → `total`, «Це витрата» → звичайний рядок.
 * - сума 0 — рядок пропускається (у журналі нульових записів немає, F4; лічильник `zeroRows`);
 * - сума ≠ 0 з ПОРОЖНІМ номером, що не підсумок (зберігання, сервісні збори), — НЕ відкидається: `no_number`
 *   (стане `shipping_unallocated`, вартість не губиться);
 * - помилки рядка (сума / дата / валюта / ПДВ) — у `errors`: збереження блокується, доки файл чи зіставлення не виправлено
 *   (сума ніколи не губиться мовчки й не стає 0). «Суми без ПДВ» (R4-12) потребують колонки ПДВ зі значенням у кожному
 *   рядку (`vat_required`), інакше сума без ПДВ стала б повною вартістю для неплатника ПДВ;
 * - кредит-нота (R4-09, §7.3 «проводить свої рядки як credit»): усі суми у файлі додатні → кожен рядок стає кредитом
 *   (сума зі знаком «−», тип за правилами як для від'ємної суми; лічильник `signFlipped`); і додатні, і від'ємні —
 *   знак неоднозначний → помилка рядка `credit_note_mixed_sign` для додатних (збереження заблоковано);
 * - номер: «Excel пошкодив число» (експонента / дробове) → `invalid_number` (рядок зберігається, вартість — нерозподілена).
 */
import type { CarrierDocumentKind, ChargeType, WaybillNumberClass } from "~/domain/finance";
import { isSupportedCurrency } from "~/lib/decimal";
import { addMoney, fromMinor, toMinor } from "~/lib/money";
import { maskFreeTextNote } from "~/modules/privacy/notes";
import { SERVICE_NAME_MAX } from "./limits";
import { chargeTypeOf, totalLabelMatch, type CarrierImportProfile } from "./profile";
import { cellText, parseCellAmount, parseCellDate, parseWeightGrams, waybillFromCell } from "./values";
import type { ParsedSheet } from "./xlsx.server";

export type RowErrorCode =
  | "amount_invalid"
  | "amount_ambiguous"
  | "amount_float"
  | "amount_empty"
  | "currency_missing"
  | "currency_unsupported"
  | "date_invalid"
  | "vat_invalid"
  | "vat_required"
  | "credit_note_mixed_sign";

/** Чому рядок без номера схожий на підсумок (огляд S5, R4-08). */
export const SUSPECTED_TOTAL_REASONS = ["label_not_sum", "equals_sum", "after_total"] as const;
export type SuspectedTotalReason = (typeof SUSPECTED_TOTAL_REASONS)[number];

/** Рішення власника щодо підозрілого рядка: «Це підсумок» / «Це витрата». */
export type TotalDecision = "total" | "charge";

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
  /** Рядок без номера схожий на підсумок (null — ні). Рішення — `totalDecisions` (ключ `lineRef`). */
  suspectedTotal: SuspectedTotalReason | null;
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
  /** Рядки кредит-ноти з додатною сумою у файлі, проведені як кредит (знак «−»). */
  signFlipped: number;
}

export interface MapRowsOptions {
  /** Вид документа (кредит-нота — знак рядків, R4-09). */
  documentKind?: CarrierDocumentKind | null;
  /** Рішення власника щодо підозрілих рядків підсумків (ключ `lineRef`). */
  totalDecisions?: Readonly<Record<string, TotalDecision>> | null;
}

/** Ключ рядка файлу для рішень власника: `<аркуш>:<рядок>`. */
export const lineRef = (l: { sheet: string; rowNumber: number }) => `${l.sheet}:${l.rowNumber}`;

interface LineMeta {
  /** Номера немає: порожня клітинка або текст без жодної цифри. */
  numberless: boolean;
  /** Підпис рядка починається з підпису підсумку (не точний збіг). */
  labelPrefix: boolean;
  /** Сума колонки «Сума» (без додавання ПДВ) — сума рядка, якщо він стане підсумком. */
  rawAmount: string;
  labelText: string;
  lineTypeText: string;
  /** «Суми без ПДВ», а ПДВ немає (колонки чи значення) — помилка, якщо рядок лишиться рядком витрати. */
  vatMissing: boolean;
  invoiceNumber: string | null;
  invoiceDate: string | null;
}

const neg = (v: string | null) => (v === null ? null : fromMinor(-toMinor(v)));

function toTotalLine(l: ImportRowLine, meta: LineMeta): ImportRowLine {
  const minor = toMinor(meta.rawAmount);
  return {
    ...l,
    waybillRaw: null,
    waybillNorm: null,
    numberClass: null,
    invalidNumber: false,
    lineKind: "total",
    serviceName: l.serviceName ?? maskFreeTextNote(meta.labelText, SERVICE_NAME_MAX),
    chargeType: minor < 0n ? "credit" : "delivery",
    amount: meta.rawAmount,
    amountExclVat: null,
    vatAmount: null,
    billedWeightGrams: null,
  };
}

export function mapRows(sheet: ParsedSheet, headerRow: number, profile: CarrierImportProfile, options: MapRowsOptions = {}): MappedRows {
  const out: MappedRows = { lines: [], errors: [], zeroRows: 0, invoiceNumberFromFile: null, invoiceDateFromFile: null, signFlipped: 0 };
  const c = profile.columns;
  const labels = profile.totalLabels;
  const amountOpts = { decimal: profile.decimalSeparator, thousands: profile.thousandsSeparator };
  const metas = new Map<ImportRowLine, LineMeta>();
  /** Номер / дата рахунку з рядків, що не підсумки (у порядку файлу — після класифікації підсумків). */
  const caps: Array<{ rowNumber: number; number: string | null; date: string | null }> = [];
  for (let i = headerRow; i < sheet.rows.length; i++) {
    const row = sheet.rows[i] ?? [];
    if (row.every((x) => x === null || x === undefined || cellText(x).trim() === "")) continue;
    const rowNumber = i + 1;
    const at = (col: number | null) => (col === null ? undefined : (row[col] ?? undefined));
    const matches = row.map((x) => (typeof x === "string" ? totalLabelMatch(x, labels) : null));
    const exactAt = matches.indexOf("exact");
    const isTotal = exactAt >= 0;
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
    if (isTotal) {
      out.lines.push({
        sheet: sheet.name,
        rowNumber,
        waybillRaw: null,
        waybillNorm: null,
        numberClass: null,
        invalidNumber: false,
        lineKind: "total",
        serviceName: maskFreeTextNote(cellText(at(c.service)) || cellText(row[exactAt]), SERVICE_NAME_MAX),
        chargeType: minor < 0n ? "credit" : "delivery",
        chargeDate: date.value || null,
        amount: amount.value,
        amountExclVat: null,
        vatAmount: null,
        currency: iso,
        billedWeightGrams: null,
        suspectedTotal: null,
      });
      continue;
    }
    const invoiceNumberText = c.invoiceNumber !== null ? cellText(at(c.invoiceNumber)).trim().slice(0, 64) || null : null;
    let invoiceDate: string | null = null;
    if (c.invoiceDate !== null) {
      const d = parseCellDate(at(c.invoiceDate), profile.dateFormat);
      if (d.ok && d.value) invoiceDate = d.value;
    }
    // ПДВ: «суми з ПДВ» — сума рядка = до сплати; без ПДВ — сума рядка = сума без ПДВ + ПДВ (ПДВ обов'язковий).
    let vat: string | null = null;
    let excl: string | null = null;
    if (c.vat !== null) {
      const v = parseCellAmount(at(c.vat), amountOpts);
      if (v.ok) vat = v.value;
      else if (v.error !== "amount_empty") {
        caps.push({ rowNumber, number: invoiceNumberText, date: invoiceDate });
        out.errors.push({ sheet: sheet.name, rowNumber, code: "vat_invalid" });
        continue;
      }
    }
    if (c.amountExclVat !== null) {
      const e = parseCellAmount(at(c.amountExclVat), amountOpts);
      if (e.ok) excl = e.value;
      else if (e.error !== "amount_empty") {
        caps.push({ rowNumber, number: invoiceNumberText, date: invoiceDate });
        out.errors.push({ sheet: sheet.name, rowNumber, code: "vat_invalid" });
        continue;
      }
    }
    let gross = amount.value;
    let vatMissing = false;
    if (!profile.amountsIncludeVat) {
      excl = amount.value;
      if (vat !== null) gross = addMoney(amount.value, vat);
      else vatMissing = true;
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
    const waybillRaw = wb.raw.trim() ? wb.raw.slice(0, 64) : null;
    const prefixAt = matches.indexOf("prefix");
    const line: ImportRowLine = {
      sheet: sheet.name,
      rowNumber,
      waybillRaw,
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
      suspectedTotal: null,
    };
    out.lines.push(line);
    metas.set(line, {
      numberless: waybillRaw === null || !/\d/.test(waybillRaw),
      labelPrefix: prefixAt >= 0,
      rawAmount: amount.value,
      labelText: prefixAt >= 0 ? cellText(row[prefixAt]) : "",
      lineTypeText,
      vatMissing,
      invoiceNumber: invoiceNumberText,
      invoiceDate,
    });
  }

  // Підсумки за сумою / підписом / розташуванням (R4-08): у порядку файлу, окремо за валютою.
  const decisions = options.totalDecisions ?? {};
  const allSum = new Map<string, { sum: bigint; n: number }>();
  for (const l of out.lines) {
    if (l.lineKind === "total") continue;
    const s = allSum.get(l.currency) ?? { sum: 0n, n: 0 };
    s.sum += toMinor(l.amount);
    s.n += 1;
    allSum.set(l.currency, s);
  }
  const prev = new Map<string, { sum: bigint; n: number }>();
  const since = new Map<string, { sum: bigint; n: number }>();
  const add = (m: Map<string, { sum: bigint; n: number }>, cur: string, v: bigint) => {
    const s = m.get(cur) ?? { sum: 0n, n: 0 };
    s.sum += v;
    s.n += 1;
    m.set(cur, s);
  };
  const eq = (m: Map<string, { sum: bigint; n: number }>, cur: string, v: bigint) => {
    const s = m.get(cur);
    return Boolean(s && s.n > 0 && s.sum === v);
  };
  let seenTotal = false;
  const final: ImportRowLine[] = [];
  for (const l of out.lines) {
    if (l.lineKind === "total") {
      seenTotal = true;
      since.clear();
      final.push(l);
      continue;
    }
    const meta = metas.get(l)!;
    const v = toMinor(l.amount);
    if (!meta.numberless) {
      add(prev, l.currency, v);
      add(since, l.currency, v);
      final.push(l);
      continue;
    }
    const all = allSum.get(l.currency);
    const equalsSum = eq(prev, l.currency, v) || eq(since, l.currency, v) || Boolean(all && all.n > 1 && all.sum - v === v);
    let reason: SuspectedTotalReason | null = null;
    if (meta.labelPrefix && equalsSum) {
      // Підпис підсумку + сума збігається — підсумок без питань («Разом:», «Всього до сплати»).
      final.push(toTotalLine(l, meta));
      metas.set(final[final.length - 1]!, meta);
      seenTotal = true;
      since.clear();
      continue;
    }
    if (meta.labelPrefix) reason = "label_not_sum";
    else if (equalsSum) reason = "equals_sum";
    else if (seenTotal) reason = "after_total";
    if (reason === null) {
      add(prev, l.currency, v);
      add(since, l.currency, v);
      final.push(l);
      continue;
    }
    const decision = decisions[lineRef(l)];
    if (decision === "total") {
      const t = { ...toTotalLine(l, meta), suspectedTotal: reason };
      final.push(t);
      metas.set(t, meta);
      seenTotal = true;
      since.clear();
    } else if (decision === "charge") {
      add(prev, l.currency, v);
      add(since, l.currency, v);
      final.push({ ...l, suspectedTotal: reason });
      metas.set(final[final.length - 1]!, meta);
    } else {
      // Без рішення — межа підсумку (обережно), рядок лишається рядком витрати до рішення (збереження заблоковано).
      final.push({ ...l, suspectedTotal: reason });
      metas.set(final[final.length - 1]!, meta);
      seenTotal = true;
      since.clear();
    }
  }

  // «Суми без ПДВ» без ПДВ (R4-12): помилка рядка для рядків витрат; номер / дата рахунку з файлу — у порядку файлу.
  const lines: ImportRowLine[] = [];
  for (const l of final) {
    const meta = metas.get(l);
    if (l.lineKind !== "total" && meta) {
      caps.push({ rowNumber: l.rowNumber, number: meta.invoiceNumber, date: meta.invoiceDate });
      if (meta.vatMissing) {
        out.errors.push({ sheet: l.sheet, rowNumber: l.rowNumber, code: "vat_required" });
        continue;
      }
    }
    lines.push(l);
  }

  caps.sort((a, b) => a.rowNumber - b.rowNumber);
  out.invoiceNumberFromFile = caps.find((x) => x.number)?.number ?? null;
  out.invoiceDateFromFile = caps.find((x) => x.date)?.date ?? null;

  // Кредит-нота (R4-09): рядки — кредити.
  if (options.documentKind === "credit_note") {
    const charges = lines.filter((l) => l.lineKind !== "total");
    const positive = charges.filter((l) => toMinor(l.amount) > 0n);
    const negative = charges.length - positive.length;
    if (positive.length > 0 && negative > 0) {
      for (const l of positive) out.errors.push({ sheet: l.sheet, rowNumber: l.rowNumber, code: "credit_note_mixed_sign" });
      out.lines = lines.filter((l) => !positive.includes(l));
    } else {
      out.lines = lines.map((l) => {
        if (l.lineKind === "total" || toMinor(l.amount) < 0n) return l;
        out.signFlipped += 1;
        const meta = metas.get(l);
        return {
          ...l,
          lineKind: "credit",
          amount: neg(l.amount)!,
          amountExclVat: neg(l.amountExclVat),
          vatAmount: neg(l.vatAmount),
          chargeType: chargeTypeOf(l.serviceName ?? "", meta?.lineTypeText ?? "", true, profile.chargeTypeRules),
        };
      });
    }
  } else out.lines = lines;
  out.errors.sort((a, b) => a.rowNumber - b.rowNumber);
  return out;
}
