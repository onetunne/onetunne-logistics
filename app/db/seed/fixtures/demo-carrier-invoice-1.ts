/**
 * Етап 6, WP11: ВИГАДАНИЙ рахунок тестового перевізника для демо (docs/stage6-design.md §19 п. 9) — вміст CSV рядковими
 * константами (без читання файлу з диска: однаково працює в збірці, на сервері й у Vitest). Формат — «Демо-формат
 * (вигаданий, не формат Нової пошти)»: перший рядок прямо каже, що це вигаданий документ; порожній рядок; заголовок
 * `Номер ЕН;Дата послуги;Послуга;Вага, кг;Сума;Валюта`; роздільник `;`, десяткова кома; рядок «Разом». Справжніх
 * рахунків / специфікацій Нової пошти немає (D-9) — це не їхній формат.
 *
 * Рядки (номери накладних TEST…, дати послуг, суми) підставляє seedDemoFinance із поточних демо-відправлень: дати демо —
 * від моменту заповнення, тож номери й суми детерміновані, а дати — відносні. Без персональних даних (лише номери TEST…,
 * дати, назви послуг, вага, суми).
 *
 * Документи (імпортуються справжнім сервісом WP5 checkImport → saveImport):
 * - `DEMO-НП-<місяць до позаминулого>` — рахунок із рядками (давніші накладні + одна накладна, яку перевізник потім
 *   нарахує вдруге — «можливе повторне нарахування»);
 * - `DEMO-НП-<позаминулий місяць>` — рахунок лише з підсумком (рядок «Разом»);
 * - той самий номер, вид «специфікація» — рядки накладних, старших за 30 днів (переважно розрахунок перевізника ± 10 %),
 *   один рядок понад поріг (amount_vs_forecast), один із платною вагою понад розрахункову (weight_mismatch — у тому
 *   документі, що містить цю накладну), мито DDP-відправлення (customs_duty → duties_paid), невідомий номер
 *   TEST9999999999 (unmatched_waybill), зберігання без номера (shipping_unallocated) і дубль рядка першого рахунку
 *   (possible_double_billing). Сума специфікації = підсумок рахунку (без invoice_total_mismatch).
 */
import { DEMO_SAMPLE_PROFILE } from "~/modules/finance-import/sample.server";
import type { CarrierImportProfile } from "~/modules/finance-import/profile";

export const DEMO_INVOICE_TITLE = "Вигаданий демо-рахунок перевізника — не справжній документ / Fictional demo carrier invoice — not a real carrier document";
export const DEMO_INVOICE_HEADER = "Номер ЕН;Дата послуги;Послуга;Вага, кг;Сума;Валюта";
/** Рядок заголовка (1-based): назва, порожній рядок, заголовок. */
export const DEMO_INVOICE_HEADER_ROW = 3;
export const DEMO_INVOICE_TOTAL_LABEL = "Разом";
/** Номери демо-документів: `DEMO-НП-<рік-місяць>`. */
export const DEMO_INVOICE_NUMBER_PREFIX = "DEMO-НП-";
/** Рахунок клієнта перевізника (вигаданий). */
export const DEMO_INVOICE_ACCOUNT = "DEMO-CLIENT-001";
export const DEMO_SERVICE_DELIVERY = "Доставка";

/** Профіль колонок «Демо-формат (вигаданий, не формат Нової пошти)» — той самий, що зразок майстра імпорту (WP5). */
export const DEMO_INVOICE_PROFILE: CarrierImportProfile = { ...DEMO_SAMPLE_PROFILE, chargeTypeRules: [...DEMO_SAMPLE_PROFILE.chargeTypeRules], totalLabels: [...DEMO_SAMPLE_PROFILE.totalLabels] };

export interface DemoInvoiceRow {
  /** Номер накладної ("" — рядок без номера, напр. зберігання). */
  waybill: string;
  /** Дата послуги (ISO yyyy-mm-dd). */
  serviceDate: string;
  service: string;
  /** Платна вага, г (null — порожня клітинка). */
  weightGrams: number | null;
  /** Сума (десятковий рядок з крапкою). */
  amount: string;
  currency: string;
}

const ddmmyyyy = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;
const comma = (amount: string) => amount.replace(".", ",");
const kg = (grams: number | null) => (grams === null ? "" : `${Math.floor(grams / 1000)},${String(grams % 1000).padStart(3, "0")}`);

/** Сума рядків (мінорні одиниці → десятковий рядок), без float. */
function sum(rows: readonly DemoInvoiceRow[]): string {
  let minor = 0n;
  for (const r of rows) {
    const [w, f = ""] = r.amount.replace("-", "").split(".");
    const v = BigInt(w!) * 100n + BigInt((f + "00").slice(0, 2));
    minor += r.amount.startsWith("-") ? -v : v;
  }
  const neg = minor < 0n;
  const abs = neg ? -minor : minor;
  return `${neg ? "-" : ""}${abs / 100n}.${String(abs % 100n).padStart(2, "0")}`;
}

/**
 * Текст CSV документа: назва, порожній рядок, заголовок, рядки, «Разом» (сума рядків або `total` — для рахунку лише з
 * підсумком, без рядків). Кінець рядка — CRLF, як у зразку майстра.
 */
export function demoCarrierInvoiceCsv(rows: readonly DemoInvoiceRow[], opts: { total?: string; currency?: string } = {}): string {
  const currency = opts.currency ?? rows[0]?.currency ?? "UAH";
  const lines = [
    DEMO_INVOICE_TITLE,
    "",
    DEMO_INVOICE_HEADER,
    ...rows.map((r) => [r.waybill, ddmmyyyy(r.serviceDate), r.service, kg(r.weightGrams), comma(r.amount), r.currency].join(";")),
    ["", "", DEMO_INVOICE_TOTAL_LABEL, "", comma(opts.total ?? sum(rows)), currency].join(";"),
  ];
  return `${lines.join("\r\n")}\r\n`;
}

/** Сума рядків документа (для підсумку рахунку). */
export const demoInvoiceRowsTotal = sum;
