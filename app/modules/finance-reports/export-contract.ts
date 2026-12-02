/**
 * Етап 6, WP10: контракт експорту фінансів (docs/stage6-design.md §13.2) — ЧИСТИЙ модуль (імпортують і сервер, і сторінка
 * в браузері): набори, формати, ліміт рядків, службові заголовки відповіді, розбір параметрів запиту й відповіді.
 * Ресурсний маршрут — …/finance/export?dataset=&format=csv|xlsx&from=&to=&currency=&sep=&granularity=&compare=.
 */
import { FINANCE_EXPORT_DATASET_NAMES, type FinanceExportDatasetName } from "~/domain/finance";
import { addDays, autoGranularity, GRANULARITIES, isAllowedCustomRange, parseIsoDate, type DateRange, type Granularity } from "~/lib/periods";

/** Набори експорту (§13.2) — той самий перелік, що FINANCE_EXPORT_DATASET_NAMES ядра; кожен — finance.view. */
export const FINANCE_EXPORT_DATASETS: readonly FinanceExportDatasetName[] = FINANCE_EXPORT_DATASET_NAMES;
export type FinanceExportDataset = FinanceExportDatasetName;

export const FINANCE_EXPORT_FORMATS = ["csv", "xlsx"] as const;
export type FinanceExportFormat = (typeof FINANCE_EXPORT_FORMATS)[number];

/**
 * Формати набору: книга для бухгалтерії — лише XLSX (кілька аркушів: P&L, записи, витрати, курси); решта — CSV і XLSX.
 */
export const DATASET_FORMATS: Readonly<Record<FinanceExportDataset, readonly FinanceExportFormat[]>> = Object.fromEntries(
  FINANCE_EXPORT_DATASET_NAMES.map((d): [string, readonly FinanceExportFormat[]] => [d, d === "accounting" ? ["xlsx"] : FINANCE_EXPORT_FORMATS]),
) as unknown as Record<FinanceExportDataset, readonly FinanceExportFormat[]>;

/** Набори, яким потрібен період (решта — стан «на зараз» / на кінець періоду). Усім передається період. */
export const DATASET_GROUPS: ReadonlyArray<{ key: "reports" | "operations" | "analytics" | "reference"; datasets: readonly FinanceExportDataset[] }> = [
  { key: "reports", datasets: ["pnl", "accounting", "entries", "orders", "comparison"] },
  { key: "operations", datasets: ["shipping", "invoice_lines", "expenses", "partners", "partner_performance", "returns", "inventory_valuation"] },
  { key: "analytics", datasets: ["products", "countries", "sales_dynamics", "logistics", "automation", "forecast"] },
  { key: "reference", datasets: ["fx_rates"] },
];

/** Найбільше рядків даних у файлі CSV (більше → обрізано, X-Export-Truncated: 1, сторінка попереджає). */
export const FINANCE_EXPORT_MAX_ROWS = 50_000;
/**
 * Найбільше рядків даних у книзі XLSX — разом на всіх аркушах (S5 R6-22). Книга будується в пам'яті процесу сервера
 * (write-excel-file): виміряно на PostgreSQL з 50 000 записів журналу, Node 22, `--max-old-space-size=192` — `entries`
 * XLSX 50 000 рядків → V8 OOM (процес падає), 20 000 → потрібно > 128 МБ купи, 10 000 → ≤ 96 МБ (разом із ≈ 48 МБ
 * самого застосунку). Більше рядків → XLSX не будується (помилка `xlsxTooLarge` з порадою взяти CSV або коротший період).
 */
export const FINANCE_EXPORT_XLSX_MAX_ROWS = 10_000;

/** Ліміт рядків для формату: CSV — FINANCE_EXPORT_MAX_ROWS на таблицю, XLSX — FINANCE_EXPORT_XLSX_MAX_ROWS на книгу. */
export function exportRowLimit(format: FinanceExportFormat): number {
  return format === "xlsx" ? FINANCE_EXPORT_XLSX_MAX_ROWS : FINANCE_EXPORT_MAX_ROWS;
}
/** Найдовший текст клітинки (довший — обрізано з «…»). */
export const FINANCE_EXPORT_MAX_TEXT = 2_000;

export const XLSX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const FINANCE_CSV_CONTENT_TYPE = "text/csv; charset=utf-8";

/** Службові заголовки відповіді finance/export. */
export const FINANCE_EXPORT_HEADERS = {
  rows: "X-Export-Rows",
  /** "1" — у файл потрапили не всі рядки (лише перші FINANCE_EXPORT_MAX_ROWS). */
  truncated: "X-Export-Truncated",
  dataset: "X-Export-Dataset",
  format: "X-Export-Format",
  /** Ключ i18n помилки (відповідь з помилкою — text/plain людським текстом). */
  error: "X-Export-Error",
} as const;

export const COMPARE_BASES = ["previous", "lastYear"] as const;
export type CompareBase = (typeof COMPARE_BASES)[number];

export function isFinanceExportDataset(v: unknown): v is FinanceExportDataset {
  return typeof v === "string" && (FINANCE_EXPORT_DATASET_NAMES as readonly string[]).includes(v);
}

export function isFinanceExportFormat(v: unknown): v is FinanceExportFormat {
  return v === "csv" || v === "xlsx";
}

export interface FinanceExportParams {
  dataset: FinanceExportDataset;
  format: FinanceExportFormat;
  period: DateRange;
  /** Запитана валюта показу (сервер звіряє з валютами показу; порожньо — валюта звітності). */
  currency: string | null;
  separator: "semicolon" | "comma";
  granularity: Granularity;
  compare: CompareBase;
}

export type FinanceExportParamsResult = { ok: true; params: FinanceExportParams } | { ok: false; error: "dataset" | "format" | "period" };

/** Розбір параметрів запиту експорту (неприпустиме значення — помилка з ключем, без винятку). */
export function parseFinanceExportParams(sp: URLSearchParams, today: string): FinanceExportParamsResult {
  const dataset = sp.get("dataset");
  if (!isFinanceExportDataset(dataset)) return { ok: false, error: "dataset" };
  const format = sp.get("format") ?? "csv";
  if (!isFinanceExportFormat(format) || !DATASET_FORMATS[dataset].includes(format)) return { ok: false, error: "format" };
  const fromRaw = sp.get("from");
  const toRaw = sp.get("to");
  let period: DateRange;
  if (fromRaw || toRaw) {
    const from = parseIsoDate(fromRaw);
    const to = parseIsoDate(toRaw);
    if (!from || !to || from > to || !isAllowedCustomRange({ from, to }, "month")) return { ok: false, error: "period" };
    period = { from, to };
  } else {
    period = { from: addDays(today, -29), to: today };
  }
  const currency = (sp.get("currency") ?? "").trim().toUpperCase();
  const g = sp.get("granularity") ?? "";
  const granularity = (GRANULARITIES as readonly string[]).includes(g) && isAllowedCustomRange(period, g as Granularity) ? (g as Granularity) : autoGranularity(period);
  const compare = sp.get("compare") === "lastYear" ? "lastYear" : "previous";
  return {
    ok: true,
    params: {
      dataset,
      format,
      period,
      currency: /^[A-Z]{3}$/.test(currency) ? currency : null,
      separator: sp.get("sep") === "comma" ? "comma" : "semicolon",
      granularity,
      compare,
    },
  };
}

/** Рядок запиту експорту (для посилань сторінки). */
export function financeExportSearch(p: Omit<FinanceExportParams, "granularity" | "compare"> & { granularity?: Granularity | null; compare?: CompareBase | null }): string {
  const sp = new URLSearchParams({ dataset: p.dataset, format: p.format, from: p.period.from, to: p.period.to, sep: p.separator });
  if (p.currency) sp.set("currency", p.currency);
  if (p.granularity) sp.set("granularity", p.granularity);
  if (p.compare) sp.set("compare", p.compare);
  return `?${sp.toString()}`;
}

export type FinanceExportOutcome =
  | { ok: true; truncated: boolean; rows: number | null }
  /** error — ключ i18n для показу людині. */
  | { ok: false; error: string };

type ResponseLike = Pick<Response, "type" | "redirected" | "status" | "ok" | "headers">;

/**
 * Відповідь маршруту → що показати: помилка (сесія, права, параметри, збій) або файл (з ознакою «обрізано», яку сторінка
 * МАЄ показати). У вбудованому застосунку завершена сесія повертає перенаправлення або не-файл — «сесія завершилася».
 */
export function financeExportOutcome(response: ResponseLike): FinanceExportOutcome {
  if (response.type === "opaqueredirect" || response.redirected || response.status === 401) return { ok: false, error: "financeReports.export.error.session" };
  if (response.status === 403) return { ok: false, error: "financeReports.export.error.forbidden" };
  if (response.status === 400) {
    const key = response.headers.get(FINANCE_EXPORT_HEADERS.error);
    return { ok: false, error: key && /^financeReports\.export\.error\.[a-zA-Z]+$/.test(key) ? key : "financeReports.export.error.generic" };
  }
  if (!response.ok) return { ok: false, error: "financeReports.export.error.generic" };
  const type = (response.headers.get("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (type !== "text/csv" && type !== XLSX_CONTENT_TYPE) return { ok: false, error: "financeReports.export.error.session" };
  const rowsRaw = response.headers.get(FINANCE_EXPORT_HEADERS.rows);
  return {
    ok: true,
    truncated: response.headers.get(FINANCE_EXPORT_HEADERS.truncated) === "1",
    rows: rowsRaw && /^\d{1,9}$/.test(rowsRaw) ? Number(rowsRaw) : null,
  };
}

/** Безпечне ім'я файлу: finance-<набір>-<від>-<до>.<розширення> ([a-z0-9._-]). */
export function financeExportFileName(dataset: FinanceExportDataset, period: DateRange, format: FinanceExportFormat): string {
  const base = `finance-${dataset}-${period.from}-${period.to}`.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  return `${base}.${format}`;
}
