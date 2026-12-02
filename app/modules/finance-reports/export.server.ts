/**
 * Етап 6, WP10: експорт фінансів (docs/stage6-design.md §13.2) — СЕРВІС ВЛАСНИКА (requireFinance("view") першим рядком;
 * ресурсний маршрут …/finance/export перевіряє те саме ще до виклику). Набір FINANCE_EXPORT_DATASETS → CSV (одна
 * таблиця; buildCsv) або XLSX (аркуш на таблицю + «Пояснення»; write-excel-file без формул). Ліміт — FINANCE_EXPORT_MAX_ROWS
 * рядків на таблицю (обрізано → truncated, заголовок X-Export-Truncated: 1, сторінка попереджає; у поясненнях — рядок).
 * XLSX (S5 R6-22) — не більше FINANCE_EXPORT_XLSX_MAX_ROWS рядків на книгу (набір читається з цим лімітом; більше →
 * DomainError `financeReports.export.error.xlsxTooLarge`, файл не будується — порада взяти CSV або коротший період).
 * Експорти в процесі виконуються ПО ОДНОМУ (черга withExportSlot): пікова пам'ять не складається з кількох паралельних
 * завантажень, тож сервер із `--max-old-space-size=192` не падає від двох одночасних експортів.
 * Кожен експорт → audit_log `finance.exported {dataset, format, rows, truncated, fromDay, toDay}` — без сум і персональних
 * даних (дати — числами РРРРММДД: журнал маскує рядки цифр як телефони).
 * «Пояснення» → «Стани» (S5d, запит K2 2): значення стовпця `state` САМЕ ЦЬОГО набору (DATASET_STATES; `shipping` —
 * SHIPPING_EXPORT_STATES) — рядок на стан з поясненням uk/en (`financeReports.export.state.<набір>.<код>`, інакше
 * `financeReports.export.state.<код>`); стан, що трапився у файлі, але не оголошений, теж пояснюється (не мовчить);
 * набір замовлень — ще стани складників (`state_<складник>`, COMPONENT_STATES).
 */
import type { ProfitLabel } from "~/domain/finance";
import { COMPONENT_STATES } from "~/domain/finance";
import { hasKey, translate, type Locale } from "~/i18n";
import { DomainError } from "~/lib/errors";
import { formatDateTime, formatIsoDate } from "~/lib/format";
import { writeAudit } from "~/modules/audit/audit.server";
import { requireFinance } from "~/modules/finance/core/access.server";
import { financeLabelKeys } from "~/modules/finance/core/labels";
import { getFinanceSettings } from "~/modules/finance/core/settings.server";
import type { ServiceContext } from "~/server/types";
import {
  DATASET_FORMATS,
  FINANCE_CSV_CONTENT_TYPE,
  exportRowLimit,
  FINANCE_EXPORT_MAX_ROWS,
  FINANCE_EXPORT_XLSX_MAX_ROWS,
  financeExportFileName,
  XLSX_CONTENT_TYPE,
  type FinanceExportDataset,
  type FinanceExportFormat,
  type FinanceExportParams,
} from "./export-contract";
import { loadFinanceDataset, NBU_REFERENCE_URL, RETURNS_AMOUNT_CASES, SHIPPING_EXPORT_STATES, type DatasetResult } from "./export-datasets.server";
import { buildXlsx, tableToCsv, type ExportTable } from "./export-file.server";

export interface FinanceExportFile {
  dataset: FinanceExportParams["dataset"];
  format: FinanceExportFormat;
  fileName: string;
  contentType: string;
  body: string | Uint8Array;
  /** Рядків даних (усі таблиці). */
  rows: number;
  truncated: boolean;
  currency: string;
}

const ymd = (date: string) => Number(date.replace(/-/g, ""));

/** Коди стовпця `state` наборів експорту; кожен має пояснення `financeReports.export.state.<код>` (uk/en). */
export const EXPORT_STATE_CODES = ["actual", "partial", "forecast", "missing", "not_applicable", "credit_only", "converted", "no_rate", "omitted"] as const;
export type ExportStateCode = (typeof EXPORT_STATE_CODES)[number];

const PNL_STATES = ["actual", "partial", "forecast", "missing"] as const;
const CONVERSION_STATES = ["converted", "no_rate"] as const;

/**
 * Значення стовпця `state` кожного набору — ті самі, що пишуть реалізації export-datasets.server.ts (`col("state", …)`);
 * `shipping` — SHIPPING_EXPORT_STATES (новий стан там без пояснення тут не компілюється). Порожньо — набір без `state`
 * (курси, рядки рахунків: там `match_status` / джерело). Книга для бухгалтерії — P&L + записи + витрати + курси.
 */
export const DATASET_STATES: Readonly<Record<FinanceExportDataset, readonly ExportStateCode[]>> = {
  pnl: PNL_STATES,
  accounting: [...PNL_STATES, ...CONVERSION_STATES],
  entries: CONVERSION_STATES,
  orders: ["actual", "forecast", "not_applicable", "no_rate", "missing"],
  comparison: ["actual", "partial", "missing"],
  shipping: SHIPPING_EXPORT_STATES,
  invoice_lines: [],
  expenses: CONVERSION_STATES,
  partners: ["actual", "missing"],
  partner_performance: ["actual", "partial", "no_rate"],
  fx_rates: [],
  returns: ["actual", "no_rate", "omitted"],
  products: ["actual", "partial"],
  countries: ["actual", "partial", "forecast", "missing"],
  sales_dynamics: ["actual", "partial"],
  logistics: ["actual", "forecast", "missing"],
  automation: ["actual", "missing"],
  forecast: ["forecast", "missing"],
  inventory_valuation: ["actual", "partial", "missing"],
};

/** Набори зі стовпцями станів складників `state_<складник>` (значення — COMPONENT_STATES). */
const COMPONENT_STATE_DATASETS: ReadonlySet<FinanceExportDataset> = new Set<FinanceExportDataset>(["orders"]);

/** Значення стовпців `state` таблиць файлу (для пояснення станів, яких немає в DATASET_STATES). */
export function presentStates(tables: ReadonlyArray<ExportTable<unknown>>): string[] {
  const out = new Set<string>();
  for (const table of tables) {
    const col = table.columns.find((c) => c.key === "state");
    if (!col) continue;
    for (const row of table.rows) {
      const v = col.value(row);
      if (typeof v === "string" && v !== "") out.add(v);
    }
  }
  return [...out];
}

/** Аркуш «Пояснення» (локалізовано): набір, період, валюта, назва прибутку, стани, округлення, курси, обмеження. */
export function explanationLines(
  input: {
    dataset: FinanceExportParams["dataset"];
    period: { from: string; to: string };
    currency: string;
    generatedAt: Date;
    profitLabel?: ProfitLabel;
    snapshotMonths?: readonly string[];
    truncated: boolean;
    demo: boolean;
    includesTestOrders: boolean;
    /** Значення стовпців `state` у файлі (presentStates) — неоголошені теж пояснюються. */
    presentStates?: readonly string[];
  },
  locale: Locale,
): Array<[string, string]> {
  const t = (key: string, params?: Record<string, string | number>) => translate(locale, key, params);
  const stateText = (code: string) => {
    const own = `financeReports.export.state.${input.dataset}.${code}`;
    if (hasKey(own)) return t(own);
    const generic = `financeReports.export.state.${code}`;
    if (hasKey(generic)) return t(generic, { max: RETURNS_AMOUNT_CASES });
    return t("financeReports.export.notes.stateOther");
  };
  const lines: Array<[string, string]> = [
    [t("financeReports.export.notes.title"), t(`financeReports.export.dataset.${input.dataset}`)],
    [t("financeReports.export.notes.datasetHelp"), t(`financeReports.export.datasetHelp.${input.dataset}`)],
    [t("financeReports.export.notes.period"), `${formatIsoDate(input.period.from, locale)} – ${formatIsoDate(input.period.to, locale)}`],
    [t("financeReports.export.notes.currency"), input.currency],
    [t("financeReports.export.notes.generated"), formatDateTime(input.generatedAt, locale)],
  ];
  if (input.profitLabel) {
    lines.push([t("financeReports.export.notes.profitLabel"), t(financeLabelKeys.profitLabel(input.profitLabel))]);
    if (input.profitLabel !== "net_profit") lines.push(["", t(financeLabelKeys.notice("netProfitHint"))]);
  }
  if (input.snapshotMonths && input.snapshotMonths.length > 0) {
    lines.push([t("financeReports.export.notes.snapshots"), input.snapshotMonths.map((m) => formatIsoDate(m, locale).slice(3)).join(", ")]);
  }
  lines.push([t("financeReports.export.notes.missing"), t("financeReports.export.notes.missingText")]);
  const declared: readonly string[] = DATASET_STATES[input.dataset];
  const states = [...declared, ...(input.presentStates ?? []).filter((s) => !declared.includes(s))];
  if (states.length === 0) lines.push([t("financeReports.export.notes.states"), t("financeReports.export.notes.statesNone")]);
  else {
    lines.push([t("financeReports.export.notes.states"), t("financeReports.export.notes.statesIntro")]);
    for (const code of states) lines.push([code, stateText(code)]);
  }
  if (COMPONENT_STATE_DATASETS.has(input.dataset)) {
    lines.push([t("financeReports.export.notes.componentStates"), COMPONENT_STATES.map((s) => `${s} — ${t(financeLabelKeys.state(s))}`).join("; ")]);
  }
  lines.push([t("financeReports.export.notes.forecast"), t("financeReports.export.notes.forecastText")]);
  lines.push([t("financeReports.export.notes.rounding"), t(financeLabelKeys.notice("rounding"))]);
  lines.push([t("financeReports.export.notes.rates"), t("financeReports.export.notes.ratesText")]);
  lines.push(["", `${t(financeLabelKeys.notice("nbuSource"))}: ${NBU_REFERENCE_URL}`]);
  lines.push([t("financeReports.export.notes.privacy"), t("financeReports.export.notes.privacyText")]);
  if (input.truncated) lines.push([t("financeReports.export.notes.truncated"), t("financeReports.export.truncatedText", { max: FINANCE_EXPORT_MAX_ROWS })]);
  if (input.includesTestOrders) lines.push(["", t(financeLabelKeys.notice("testOrdersIncluded"))]);
  if (input.demo) lines.push(["", t(financeLabelKeys.notice("demo"))]);
  return lines;
}

let exportQueue: Promise<unknown> = Promise.resolve();

/** Черга експортів процесу: наступний починається після завершення (успіху чи помилки) попереднього. */
export function withExportSlot<T>(fn: () => Promise<T>): Promise<T> {
  const run = exportQueue.then(fn, fn);
  exportQueue = run.catch(() => undefined);
  return run;
}

/** Файл набору (CSV / XLSX) з журналом експорту. */
export async function exportFinanceDataset(ctx: ServiceContext, params: FinanceExportParams, opts: { locale: Locale }): Promise<FinanceExportFile> {
  requireFinance(ctx, "view");
  if (!DATASET_FORMATS[params.dataset]?.includes(params.format)) throw new DomainError("financeReports.export.error.format", 400);
  return withExportSlot(() => buildExportFile(ctx, params, opts));
}

async function buildExportFile(ctx: ServiceContext, params: FinanceExportParams, opts: { locale: Locale }): Promise<FinanceExportFile> {
  const { value: settings } = await getFinanceSettings(ctx);
  const display = [...new Set([settings.reportingCurrency, ...settings.displayCurrencies])];
  const currency = params.currency && display.includes(params.currency) ? params.currency : settings.reportingCurrency;
  const result: DatasetResult = await loadFinanceDataset(ctx, params.dataset, {
    period: params.period,
    currency,
    granularity: params.granularity,
    compare: params.compare,
    locale: opts.locale,
    maxRows: exportRowLimit(params.format),
  });
  const rows = result.tables.reduce((a, t) => a + t.rows.length, 0);
  const truncated = result.tables.some((t) => t.truncated);
  // XLSX понад ліміт книги не будується (R6-22: OOM процесу) — чесна відмова з порадою, а не обрізаний файл.
  if (params.format === "xlsx" && (rows > FINANCE_EXPORT_XLSX_MAX_ROWS || truncated)) {
    throw new DomainError("financeReports.export.error.xlsxTooLarge", 400, { max: FINANCE_EXPORT_XLSX_MAX_ROWS, csvMax: FINANCE_EXPORT_MAX_ROWS });
  }
  let body: string | Uint8Array;
  if (params.format === "csv") {
    const [table] = result.tables;
    if (!table || result.tables.length !== 1) throw new DomainError("financeReports.export.error.format", 400);
    body = tableToCsv(table, params.separator);
  } else {
    body = await buildXlsx(result.tables, {
      sheet: translate(opts.locale, "financeReports.export.notes.sheet"),
      lines: explanationLines(
        {
          dataset: params.dataset,
          period: params.period,
          currency,
          generatedAt: ctx.now(),
          profitLabel: result.profitLabel,
          snapshotMonths: result.snapshotMonths,
          truncated,
          demo: ctx.mode === "demo",
          includesTestOrders: settings.includeTestOrders,
          presentStates: presentStates(result.tables),
        },
        opts.locale,
      ),
    });
  }
  await writeAudit(ctx.db, ctx.actor, "finance.exported", { type: "finance_export" }, {
    dataset: params.dataset,
    format: params.format,
    rows,
    truncated,
    fromDay: ymd(params.period.from),
    toDay: ymd(params.period.to),
  });
  return {
    dataset: params.dataset,
    format: params.format,
    fileName: financeExportFileName(params.dataset, params.period, params.format),
    contentType: params.format === "csv" ? FINANCE_CSV_CONTENT_TYPE : XLSX_CONTENT_TYPE,
    body,
    rows,
    truncated,
    currency,
  };
}
