/**
 * Етап 6, WP10: форма «Фінанси → Налаштування» (docs/stage6-design.md §5.2, §18.2) — ЧИСТИЙ розбір полів форми в
 * кандидата FinanceSettings (поверх збережених значень) і коди помилок полів. Остаточна перевірка — zod-схема `finance`
 * (financeSchema) у saveFinanceSettings ядра (settings_history + finance_change_log у тій самій транзакції).
 * Вимикач НБУ (`fx.nbuEnabled`) змінюється окремо сервісом WP1 setNbuEnabled (відмова в демо, запуск ланцюжка НБУ) —
 * розбір повертає його окремо, а кандидат лишає збережене значення.
 */
import type { Locale } from "~/i18n";
import { FINANCE_SETTINGS_FIELDS, type FinanceSettings, type FinanceSettingsField } from "~/modules/settings/schema";

export interface FormLike {
  get(name: string): FormDataEntryValue | null;
  getAll(name: string): FormDataEntryValue[];
  has(name: string): boolean;
}

/** Рядків таблиці прогнозу доставки у формі понад збережені (порожні — пропускаються). */
export const BY_COUNTRY_EXTRA_ROWS = 3;
/** Найбільше рядків таблиці прогнозу доставки, які читає форма (як обмеження схеми). */
export const BY_COUNTRY_MAX_ROWS = 250;

const s = (form: FormLike, name: string) => {
  const v = form.get(name);
  return typeof v === "string" ? v.trim() : "";
};

/** Ціле з поля: лише цифри; інакше NaN (схема відхилить із кодом поля, значення не «вигадується»). */
function intOf(form: FormLike, name: string, fallback: number): number {
  if (!form.has(name)) return fallback;
  const v = s(form, name);
  return /^\d{1,9}$/.test(v) ? Number(v) : Number.NaN;
}

/**
 * Збережена сума → значення поля форми (S5c, R9-40): десятковий роздільник мови — uk «610,00», en «610.00»; без
 * групування розрядів і без округлення (рядок як є; суми без сотих, напр. JPY «1500», — без змін). Розбір форми
 * (`amountOf`, рядки прогнозу доставки) приймає і кому, і крапку, тож незмінена форма зберігається без змін.
 */
export function amountInputValue(amount: string, locale: Locale): string {
  return locale === "uk" ? amount.replace(".", ",") : amount;
}

/** Сума з поля: десяткова кома → крапка; порожнє → збережене значення не підставляється — порожній рядок (помилка схеми). */
function amountOf(form: FormLike, name: string, fallback: string): string {
  if (!form.has(name)) return fallback;
  return s(form, name).replace(/\s+/g, "").replace(",", ".");
}

function currencyOf(form: FormLike, name: string, fallback: string): string {
  return form.has(name) ? s(form, name).toUpperCase() : fallback;
}

export interface ParsedFinanceSettingsForm {
  /** Кандидат (fx.nbuEnabled — збережене значення). */
  value: FinanceSettings;
  /** Індекс рядка форми (`byCountry.<i>`) для кожного рядка value.shippingForecast.byCountry (порожні рядки пропущено). */
  byCountryFormIndex: number[];
  /** Бажаний стан вимикача НБУ (змінюється окремо). */
  nbuEnabled: boolean;
  reason: string;
}

/** Поля форми → кандидат налаштувань поверх збережених (`current`). Прапорці: присутність поля = так (Checkbox). */
export function parseFinanceSettingsForm(form: FormLike, current: FinanceSettings): ParsedFinanceSettingsForm {
  const checked = (name: string) => form.has(name);
  const display = [
    ...form.getAll("displayCurrencies").map((v) => String(v).trim().toUpperCase()),
    ...s(form, "displayCurrenciesExtra")
      .split(/[\s,;]+/)
      .map((v) => v.trim().toUpperCase())
      .filter(Boolean),
  ];
  const displayCurrencies = [...new Set(display)];
  const byCountry: FinanceSettings["shippingForecast"]["byCountry"] = [];
  const byCountryFormIndex: number[] = [];
  for (let i = 0; i < BY_COUNTRY_MAX_ROWS + BY_COUNTRY_EXTRA_ROWS; i++) {
    const p = `byCountry.${i}`;
    if (!form.has(`${p}.country`)) {
      if (i >= current.shippingForecast.byCountry.length + BY_COUNTRY_EXTRA_ROWS) break;
      continue;
    }
    const country = s(form, `${p}.country`).toUpperCase();
    const amount = s(form, `${p}.amount`).replace(/\s+/g, "").replace(",", ".");
    if (!country && !amount) continue;
    byCountry.push({ country, amount, currency: s(form, `${p}.currency`).toUpperCase() || current.reportingCurrency });
    byCountryFormIndex.push(i);
  }
  const value: FinanceSettings = {
    ...current,
    reportingCurrency: currencyOf(form, "reportingCurrency", current.reportingCurrency),
    valuationCurrency: currencyOf(form, "valuationCurrency", current.valuationCurrency),
    displayCurrencies: displayCurrencies.length ? displayCurrencies : current.displayCurrencies,
    fx: {
      ...current.fx,
      autoFetch: checked("fx.autoFetch"),
      fallbackDays: intOf(form, "fx.fallbackDays", current.fx.fallbackDays),
      rateDatePolicy: s(form, "fx.rateDatePolicy") === "recognition_date" ? "recognition_date" : "payment_date",
    },
    vatPayer: checked("vatPayer"),
    includeTestOrders: checked("includeTestOrders"),
    shippingVariance: {
      percent: intOf(form, "shippingVariance.percent", current.shippingVariance.percent),
      minAmount: amountOf(form, "shippingVariance.minAmount", current.shippingVariance.minAmount),
      currency: currencyOf(form, "shippingVariance.currency", current.shippingVariance.currency),
      weightPercent: intOf(form, "shippingVariance.weightPercent", current.shippingVariance.weightPercent),
      weightMinGrams: intOf(form, "shippingVariance.weightMinGrams", current.shippingVariance.weightMinGrams),
      lossMinAmount: amountOf(form, "shippingVariance.lossMinAmount", current.shippingVariance.lossMinAmount),
    },
    shippingForecast: {
      historyDays: intOf(form, "shippingForecast.historyDays", current.shippingForecast.historyDays),
      minSamples: intOf(form, "shippingForecast.minSamples", current.shippingForecast.minSamples),
      byCountry,
    },
    partners: {
      defaultRateBp: intOf(form, "partners.defaultRateBp", current.partners.defaultRateBp),
      holdDays: intOf(form, "partners.holdDays", current.partners.holdDays),
    },
    reports: { scheduledSnapshots: checked("reports.scheduledSnapshots") },
  };
  return { value, byCountryFormIndex, nbuEnabled: checked("fx.nbuEnabled"), reason: s(form, "reason") };
}

const NEGATIVE_AMOUNT_RE = /^-\s*\d/;

/**
 * Перевірки форми до схеми (S5 R9-40), що дають точне повідомлення: код країни з двох літер, але не країна ISO 3166-1
 * («XX») → countryUnknown (схема `finance` перевіряє лише форму коду, тож інакше рядок зберігся б); від'ємна сума →
 * amountNegative (замість загального «число з двома знаками»). `isCountry` — серверний список країн
 * (countries.server.ts). Повертає ім'я поля форми → ключ i18n; порожньо — далі перевіряє схема.
 */
export function settingsFormErrors(parsed: Pick<ParsedFinanceSettingsForm, "value" | "byCountryFormIndex">, isCountry: (code: string) => boolean): Record<string, string> {
  const out: Record<string, string> = {};
  parsed.value.shippingForecast.byCountry.forEach((row, i) => {
    const name = `byCountry.${parsed.byCountryFormIndex[i] ?? i}`;
    if (/^[A-Z]{2}$/.test(row.country) && !isCountry(row.country)) out[`${name}.country`] = "financeReports.settings.error.countryUnknown";
    if (NEGATIVE_AMOUNT_RE.test(row.amount)) out[`${name}.amount`] = "financeReports.settings.error.amountNegative";
  });
  for (const field of ["minAmount", "lossMinAmount"] as const) {
    if (NEGATIVE_AMOUNT_RE.test(parsed.value.shippingVariance[field])) out[`shippingVariance.${field}`] = "financeReports.settings.error.amountNegative";
  }
  return out;
}

/** Відомі коди помилок полів схеми `finance` (повідомлення zod) → ключ i18n сторінки; інше — «Неприпустиме значення». */
const KNOWN_ERRORS = new Set(["currency", "amount", "country", "duplicateCountry", "duplicateCurrency", "amountWholeUnits"]);

export function fieldErrorKey(message: string): string {
  return KNOWN_ERRORS.has(message) ? `financeReports.settings.error.${message}` : "financeReports.settings.error.invalid";
}

/**
 * Помилки zod (шлях → повідомлення) → помилки полів форми (ім'я поля → ключ i18n). `byCountryFormIndex` (з розбору) —
 * індекс рядка масиву → індекс рядка форми (порожні рядки форми в масив не потрапляють).
 */
export function settingsFieldErrors(errors: Record<string, string>, byCountryFormIndex?: readonly number[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [path, message] of Object.entries(errors)) {
    // shippingForecast.byCountry.<i>.<поле> → byCountry.<рядок форми>.<поле> (імена полів форми).
    let name = path.startsWith("shippingForecast.byCountry.") ? path.slice("shippingForecast.".length) : path;
    const m = /^byCountry\.(\d+)(\..+)?$/.exec(name);
    if (m && byCountryFormIndex) name = `byCountry.${byCountryFormIndex[Number(m[1])] ?? Number(m[1])}${m[2] ?? ""}`;
    out[name] = fieldErrorKey(message);
  }
  return out;
}

/** Змінені верхні ключі налаштувань (для підсумку збереження). */
export function changedSettingKeys(before: FinanceSettings, after: FinanceSettings): Array<keyof FinanceSettings> {
  return (Object.keys(after) as Array<keyof FinanceSettings>).filter((k) => JSON.stringify(after[k]) !== JSON.stringify(before[k]));
}

/** Значення рядка історії: немає / так-ні / текст (без JSON у інтерфейсі). */
export type SettingsChangeValue = { kind: "none" } | { kind: "bool"; value: boolean } | { kind: "text"; value: string };
export interface SettingsChangeLine {
  /** Поле налаштувань (FINANCE_SETTINGS_FIELDS) або верхній ключ, якщо поле невідоме. */
  field: string;
  known: boolean;
  before: SettingsChangeValue;
  after: SettingsChangeValue;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
function changeValue(v: unknown): SettingsChangeValue {
  if (v === undefined || v === null) return { kind: "none" };
  if (typeof v === "boolean") return { kind: "bool", value: v };
  if (Array.isArray(v)) {
    if (v.length === 0) return { kind: "none" };
    // Таблиця прогнозу доставки: «DE 250.00 UAH; PL 180.00 UAH».
    return {
      kind: "text",
      value: v
        .map((x) =>
          isPlainObject(x) && "country" in x ? [x.country, x.amount, x.currency].filter((p) => p !== undefined && p !== null).join(" ") : isPlainObject(x) ? JSON.stringify(x) : String(x),
        )
        .join(x0(v)),
    };
  }
  if (isPlainObject(v)) return { kind: "text", value: JSON.stringify(v) };
  return { kind: "text", value: String(v) };
}
const x0 = (v: unknown[]) => (v.some(isPlainObject) ? "; " : ", ");

/**
 * Рядки історії зміни налаштувань: верхні ключі «до → після» розгорнуто до полів FINANCE_SETTINGS_FIELDS (лише
 * змінені поля), значення — текстом (так/ні, списки, рядки таблиці прогнозу), не JSON.
 */
export function settingsChangeLines(before: Record<string, unknown>, after: Record<string, unknown>): SettingsChangeLine[] {
  const known = new Set<string>(FINANCE_SETTINGS_FIELDS);
  const lines: SettingsChangeLine[] = [];
  const push = (field: string, b: unknown, a: unknown) => {
    if (JSON.stringify(b ?? null) === JSON.stringify(a ?? null)) return;
    lines.push({ field, known: known.has(field), before: changeValue(b), after: changeValue(a) });
  };
  for (const key of Object.keys(after)) {
    const b = before[key];
    const a = after[key];
    if (isPlainObject(a) || isPlainObject(b)) {
      const bo = isPlainObject(b) ? b : {};
      const ao = isPlainObject(a) ? a : {};
      for (const sub of [...new Set([...Object.keys(bo), ...Object.keys(ao)])]) {
        const field = `${key}.${sub}`;
        push(known.has(field) ? field : key, bo[sub], ao[sub]);
      }
    } else push(key, b, a);
  }
  return lines;
}
export const isFinanceSettingsField = (f: string): f is FinanceSettingsField => (FINANCE_SETTINGS_FIELDS as readonly string[]).includes(f);
