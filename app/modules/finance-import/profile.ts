/**
 * Етап 6, WP5: профіль колонок імпорту рахунків перевізника (docs/stage6-design.md §7.3 крок 2, §17.5
 * `carrier_import_profiles.config`, zod `CarrierImportProfile`). Формат рахунків / специфікацій Нової пошти
 * НЕДОКУМЕНТОВАНИЙ і на реальних файлах НЕ перевірявся (зразків немає, D-9): вбудованого профілю «Нова пошта» немає —
 * лише словник заголовків із §7.3 для ПІДКАЗКИ зіставлення й профілі власника з версіями (історія змін).
 * Також: пошук рядка заголовка (перші 30 рядків, бал = клітинки зі словника + номери накладних нижче) і підпис
 * заголовка (SHA-256 нормалізованих клітинок) для автоматичного застосування профілю.
 */
import { z } from "zod";
import { CHARGE_TYPES, CARRIER_DOCUMENT_KINDS, type ChargeType } from "~/domain/finance";
import { classifyWaybillNumber, normalizeWaybillNumber } from "~/modules/finance/core/waybills";
import { HEADER_SCAN_ROWS, IMPORT_MAX_COLUMNS } from "./limits";
import { cellText, isNumberCell } from "./values";
import type { ParsedCell, ParsedSheet } from "./xlsx.server";

export const PROFILE_CONFIG_VERSION = 1;

/** Цілі зіставлення колонок (§7.3 крок 2): * — обов'язкові. */
export const COLUMN_TARGETS = [
  "waybill", // * номер накладної
  "amount", // * сума
  "currency",
  "serviceDate",
  "invoiceNumber",
  "invoiceDate",
  "service",
  "vat",
  "amountExclVat",
  "weight",
  "lineType",
] as const;
export type ColumnTarget = (typeof COLUMN_TARGETS)[number];

const column = z.number().int().min(0).max(IMPORT_MAX_COLUMNS - 1).nullable().default(null);

export const chargeTypeRuleSchema = z.object({
  match: z.enum(["exact", "contains"]),
  text: z.string().trim().min(1).max(100),
  chargeType: z.enum(CHARGE_TYPES),
});
export type ChargeTypeRule = z.infer<typeof chargeTypeRuleSchema>;

/** Типові правила типів витрат (назва послуги без урахування регістру; власник змінює). Не з реальних файлів — з §7.2. */
export const DEFAULT_CHARGE_TYPE_RULES: readonly ChargeTypeRule[] = [
  { match: "contains", text: "мит", chargeType: "customs_duty" },
  { match: "contains", text: "customs", chargeType: "customs_duty" },
  { match: "contains", text: "duty", chargeType: "customs_duty" },
  { match: "contains", text: "зберіган", chargeType: "storage" },
  { match: "contains", text: "storage", chargeType: "storage" },
  { match: "contains", text: "поверн", chargeType: "return_delivery" },
  { match: "contains", text: "return", chargeType: "return_delivery" },
  { match: "contains", text: "переадрес", chargeType: "redirect" },
  { match: "contains", text: "redirect", chargeType: "redirect" },
  { match: "contains", text: "страхув", chargeType: "insurance" },
  { match: "contains", text: "insurance", chargeType: "insurance" },
  { match: "contains", text: "пакуван", chargeType: "additional_service" },
  { match: "contains", text: "додатков", chargeType: "additional_service" },
];

/**
 * Типові підписи рядків підсумків (§7.3 крок 2; власник змінює на кроці 2). Збіг — точний (після нормалізації й без
 * розділових знаків по краях) або ПРЕФІКС зі словом-межею («Разом:», «Всього до сплати», «Total amount»), див.
 * `totalLabelMatch` і `mapRows` (огляд S5, R4-08).
 */
export const DEFAULT_TOTAL_LABELS: readonly string[] = ["Разом", "Всього", "Усього", "Загалом", "Підсумок", "Проміжний підсумок", "До сплати", "Total", "Subtotal", "Grand total", "Итого", "Всего"];

export const carrierImportProfileSchema = z
  .object({
    version: z.literal(PROFILE_CONFIG_VERSION).default(PROFILE_CONFIG_VERSION),
    documentKind: z.enum(CARRIER_DOCUMENT_KINDS).nullable().default(null),
    columns: z
      .object({
        waybill: column,
        amount: column,
        currency: column,
        serviceDate: column,
        invoiceNumber: column,
        invoiceDate: column,
        service: column,
        vat: column,
        amountExclVat: column,
        weight: column,
        lineType: column,
      })
      .default({
        waybill: null,
        amount: null,
        currency: null,
        serviceDate: null,
        invoiceNumber: null,
        invoiceDate: null,
        service: null,
        vat: null,
        amountExclVat: null,
        weight: null,
        lineType: null,
      }),
    /** Стала валюта (коли колонки валюти немає), підтверджується власником один раз. */
    constCurrency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).nullable().default(null),
    /** ОБОВ'ЯЗКОВИЙ: без нього «1,234» неоднозначне. */
    decimalSeparator: z.enum([",", "."]),
    thousandsSeparator: z.enum(["", " ", ".", ",", "'"]).default(""),
    dateFormat: z.enum(["dd.mm.yyyy", "yyyy-mm-dd", "excel"]).default("dd.mm.yyyy"),
    /** Суми у файлі з ПДВ (типово так). */
    amountsIncludeVat: z.boolean().default(true),
    weightUnit: z.enum(["g", "kg"]).default("kg"),
    chargeTypeRules: z.array(chargeTypeRuleSchema).max(100).default([...DEFAULT_CHARGE_TYPE_RULES]),
    totalLabels: z.array(z.string().trim().min(1).max(60)).max(30).default([...DEFAULT_TOTAL_LABELS]),
    csvDelimiter: z.enum([";", ",", "\t"]).nullable().default(null),
  })
  .superRefine((v, ctx) => {
    if (v.columns.waybill === null) ctx.addIssue({ code: "custom", path: ["columns", "waybill"], message: "required" });
    if (v.columns.amount === null) ctx.addIssue({ code: "custom", path: ["columns", "amount"], message: "required" });
    if (v.columns.currency === null && v.constCurrency === null) ctx.addIssue({ code: "custom", path: ["constCurrency"], message: "required" });
    if (v.thousandsSeparator !== "" && v.thousandsSeparator !== " " && v.thousandsSeparator === v.decimalSeparator) {
      ctx.addIssue({ code: "custom", path: ["thousandsSeparator"], message: "sameAsDecimal" });
    }
    const used = Object.entries(v.columns).filter(([, c]) => c !== null);
    const seen = new Map<number, string>();
    for (const [k, c] of used) {
      if (seen.has(c!)) ctx.addIssue({ code: "custom", path: ["columns", k], message: "duplicateColumn" });
      seen.set(c!, k);
    }
  });
export type CarrierImportProfile = z.infer<typeof carrierImportProfileSchema>;

// ---------------------------------------------------------------------------------------------------------------
// Заголовок
// ---------------------------------------------------------------------------------------------------------------

/** Нормалізований текст клітинки заголовка: NFKC, нижній регістр, один пробіл. */
export function normalizeHeaderText(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[\s ]+/g, " ").trim();
}

/** Нормалізований підпис підсумку: як заголовок + без розділових знаків і символів по краях («Разом:» → «разом»). */
export function normalizeTotalLabel(text: string): string {
  return normalizeHeaderText(text).replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, "");
}

/**
 * Збіг тексту клітинки з підписами рядків підсумків (огляд S5, R4-08): `exact` — текст і є підписом («Разом», «Разом:»,
 * «ВСЬОГО.»); `prefix` — текст починається з підпису, за яким іде НЕ літера й не цифра («Разом з ПДВ», «Всього до
 * сплати», «Total amount»); «Разомпослуга» чи «Totality» — не збіг. null — не підпис.
 */
export function totalLabelMatch(text: string, labels: readonly string[]): "exact" | "prefix" | null {
  const t = normalizeTotalLabel(text);
  if (!t) return null;
  let prefix = false;
  for (const raw of labels) {
    const l = normalizeTotalLabel(raw);
    if (!l) continue;
    if (t === l) return "exact";
    if (t.startsWith(l) && !/[\p{L}\p{N}]/u.test(t.charAt(l.length))) prefix = true;
  }
  return prefix ? "prefix" : null;
}

/** Словник заголовків §7.3 (підрядок нормалізованого тексту). */
const HEADER_WORDS = [
  "номер ен",
  "експрес-накладна",
  "експрес накладна",
  "ттн",
  "накладна",
  "накладної",
  "waybill",
  "tracking",
  "сума",
  "вартість",
  "до сплати",
  "amount",
  "валюта",
  "currency",
  "дата",
  "date",
  "послуга",
  "service",
  "пдв",
  "vat",
  "вага",
  "weight",
  "рахунок",
  "invoice",
];

const isWaybillLike = (cell: ParsedCell | undefined): boolean => {
  const text = cellText(cell);
  if (!text) return false;
  const n = normalizeWaybillNumber(isNumberCell(cell) && /^\d+$/.test(text) ? Number(text) : text);
  return n.ok && classifyWaybillNumber(n.norm) !== "unrecognized";
};

export interface HeaderCandidate {
  sheetIndex: number;
  /** 1-based рядок заголовка. */
  headerRow: number;
  score: number;
}

/** Найкращий рядок заголовка кожного аркуша (перші 30 рядків). */
export function findHeaderCandidates(sheets: readonly ParsedSheet[]): HeaderCandidate[] {
  const out: HeaderCandidate[] = [];
  sheets.forEach((sheet, sheetIndex) => {
    let best: HeaderCandidate | null = null;
    const limit = Math.min(sheet.rows.length, HEADER_SCAN_ROWS);
    for (let r = 0; r < limit; r++) {
      const row = sheet.rows[r] ?? [];
      let score = 0;
      for (const cell of row) {
        if (typeof cell !== "string") continue;
        const t = normalizeHeaderText(cell);
        if (t.length > 60) continue;
        if (HEADER_WORDS.some((w) => t.includes(w)) || t === "ен") score += 2;
      }
      if (score === 0) continue;
      // Номери накладних нижче (до 10 рядків) — ознака справжнього заголовка таблиці.
      for (let k = r + 1; k < Math.min(sheet.rows.length, r + 11); k++) if ((sheet.rows[k] ?? []).some(isWaybillLike)) score += 1;
      if (!best || score > best.score) best = { sheetIndex, headerRow: r + 1, score };
    }
    if (best) out.push(best);
  });
  return out.sort((a, b) => b.score - a.score || a.sheetIndex - b.sheetIndex);
}

/** Тексти клітинок заголовка (нормалізовані) — підпис профілю й підказки. */
export function headerCells(sheet: ParsedSheet, headerRow: number): string[] {
  return (sheet.rows[headerRow - 1] ?? []).map((c) => normalizeHeaderText(cellText(c)));
}

/** Канонічний рядок підпису заголовка (SHA-256 рахує сервер). */
export function headerSignatureSource(cells: readonly string[]): string {
  const trimmed = [...cells];
  while (trimmed.length > 0 && trimmed[trimmed.length - 1] === "") trimmed.pop();
  return trimmed.join("\u001f");
}

const firstIndex = (cells: readonly string[], test: (t: string) => boolean, used: Set<number>): number | null => {
  for (let i = 0; i < cells.length; i++) if (!used.has(i) && cells[i] && test(cells[i]!)) return i;
  return null;
};

/** Підказка зіставлення колонок за словником (власник підтверджує на кроці 2). */
export function suggestColumns(cells: readonly string[]): CarrierImportProfile["columns"] {
  const used = new Set<number>();
  const pick = (test: (t: string) => boolean) => {
    const i = firstIndex(cells, test, used);
    if (i !== null) used.add(i);
    return i;
  };
  const waybill = pick((t) => /накладн|ттн|waybill|tracking|експрес/.test(t) || t === "ен" || t.includes("номер ен"));
  const amountExclVat = pick((t) => /без пдв|excl|net amount|without vat/.test(t));
  const vat = pick((t) => /(^|\s)(пдв|vat)(\s|$)/.test(t) && !/без/.test(t));
  const amount = pick((t) => /сума|вартість|до сплати|amount|total|разом/.test(t));
  const currency = pick((t) => /валют|currency/.test(t));
  const serviceDate = pick((t) => /дата послуг|дата відправ|service date|shipment date/.test(t)) ?? pick((t) => /^дата$|^date$/.test(t));
  const invoiceDate = pick((t) => /дата рахунк|invoice date/.test(t));
  const invoiceNumber = pick((t) => /рахунок|invoice/.test(t));
  const service = pick((t) => /послуг|service|опис|description/.test(t));
  const weight = pick((t) => /вага|weight/.test(t));
  const lineType = pick((t) => /тип|type/.test(t));
  return { waybill, amount, currency, serviceDate, invoiceNumber, invoiceDate, service, vat, amountExclVat, weight, lineType };
}

/** Тип витрати рядка (§7.2): правила профілю за назвою послуги; типово delivery; від'ємна сума без правила → credit. */
export function chargeTypeOf(service: string, lineTypeText: string, negative: boolean, rules: readonly ChargeTypeRule[]): ChargeType {
  const code = lineTypeText.trim().toLowerCase();
  if ((CHARGE_TYPES as readonly string[]).includes(code)) return code as ChargeType;
  const name = normalizeHeaderText(`${lineTypeText} ${service}`);
  for (const r of rules) {
    const t = normalizeHeaderText(r.text);
    if (r.match === "exact" ? normalizeHeaderText(service) === t || normalizeHeaderText(lineTypeText) === t : name.includes(t)) return r.chargeType;
  }
  return negative ? "credit" : "delivery";
}
