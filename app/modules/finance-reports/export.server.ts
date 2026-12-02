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
 */
import type { ProfitLabel } from "~/domain/finance";
import { COMPONENT_STATES } from "~/domain/finance";
import { translate, type Locale } from "~/i18n";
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
  type FinanceExportFormat,
  type FinanceExportParams,
} from "./export-contract";
import { loadFinanceDataset, NBU_REFERENCE_URL, type DatasetResult } from "./export-datasets.server";
import { buildXlsx, tableToCsv } from "./export-file.server";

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
  },
  locale: Locale,
): Array<[string, string]> {
  const t = (key: string, params?: Record<string, string | number>) => translate(locale, key, params);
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
  lines.push([t("financeReports.export.notes.states"), COMPONENT_STATES.map((s) => `${s} — ${t(financeLabelKeys.state(s))}`).join("; ")]);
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
