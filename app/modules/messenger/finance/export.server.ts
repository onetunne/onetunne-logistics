/**
 * Етап 8 (S8-2B): експорт фінансів файлом у бот (простір "f", дієслово exp; docs/stage8-design.md §8.5) — ЛИШЕ власник.
 *
 * f:exp → набір даних (сторінками) → f:exp:<набір> → формат і період → f:exp:<набір>:<формат>:<період> →
 * startDeferredAction("finance.export") — важке читання БЕЗ кнопки підтвердження (confirm: false, ownerOnly): рядок
 * messenger_confirmations одразу «executing», робочий режим — завдання messenger.action, демо — одразу після відповіді.
 * Виконання — exportFinanceDataset (finance-reports/export.server.ts: requireFinance першим рядком, ліміти етапу 6 —
 * CSV ≤ 50 000 рядків, XLSX ≤ 10 000, по одному експорту в процесі; audit finance.exported). Файл — OutDocument з
 * protect: true (заборона пересилання); більший за межу каналу (Telegram — 50 МБ) — чесна відмова з порадою сторінки.
 */
import { z } from "zod";
import { FINANCE_EXPORT_DATASET_NAMES } from "~/domain/finance";
import { requireFinance } from "~/modules/finance/core/access.server";
import { formatIsoDate, formatNumber } from "~/lib/format";
import { autoGranularity, businessDate, isAllowedCustomRange, parseIsoDate, type DateRange } from "~/lib/periods";
import {
  DATASET_FORMATS,
  FINANCE_EXPORT_FORMATS,
  FINANCE_EXPORT_MAX_ROWS,
  FINANCE_EXPORT_XLSX_MAX_ROWS,
  isFinanceExportDataset,
  isFinanceExportFormat,
  type FinanceExportDataset,
  type FinanceExportFormat,
} from "~/modules/finance-reports/export-contract";
import { exportFinanceDataset } from "~/modules/finance-reports/export.server";
import { encodeRoute, NS, VERBS } from "../callbacks";
import { startDeferredAction } from "../confirm.server";
import { button, card, esc, hideButton, kv, layoutButtons, note, pageLabel, paginate, pagerRow, parsePage } from "../render";
import type { ActionDefinition, BotReply, BotRequest, OutButton } from "../types";
import { botCommandPeriod, type BotFinancePeriod } from "./periods";
import { financeRespond } from "./protect";

export const FINANCE_EXPORT_ACTION_NAME = "finance.export";
/** Періоди експорту в кнопках. */
export const EXPORT_PERIODS: readonly BotFinancePeriod[] = ["month", "lastMonth", "d30", "year"];
/** Наборів на сторінці вибору (по 2 в рядку). */
const DATASETS_PER_PAGE = 8;

const financeHome = (req: Pick<BotRequest, "t">): OutButton => ({ text: req.t("bot.finance.btn.back"), callback: encodeRoute(NS.finance, VERBS.entry) });
const exportHome = (req: Pick<BotRequest, "t">): OutButton => ({ text: req.t("bot.finance.btn.exportBack"), callback: encodeRoute(NS.finance, VERBS.finance.exportMenu) });

function datasetLabel(req: Pick<BotRequest, "t">, dataset: FinanceExportDataset): string {
  return req.t(`financeReports.export.dataset.${dataset}`);
}

function periodText(range: DateRange, locale: BotRequest["locale"]): string {
  return range.from === range.to ? formatIsoDate(range.from, locale) : `${formatIsoDate(range.from, locale)} – ${formatIsoDate(range.to, locale)}`;
}

/** f:exp[:сторінка] — набори; f:exp:<набір> — формат і період; f:exp:<набір>:<формат>:<період> — файл. */
export async function exportVerb(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  requireFinance(req.ctx, "view");
  const [first, format, period] = args;
  if (first === undefined || /^\d{1,4}$/.test(first)) return datasetList(req, parsePage(first));
  if (!isFinanceExportDataset(first)) return stale(req);
  if (format === undefined) return formatChoice(req, first);
  if (!isFinanceExportFormat(format) || !DATASET_FORMATS[first].includes(format) || !EXPORT_PERIODS.includes(period as BotFinancePeriod)) return stale(req);
  const range = botCommandPeriod(period as BotFinancePeriod, businessDate(req.ctx.now()));
  const t = req.t;
  return startDeferredAction(req, {
    action: FINANCE_EXPORT_ACTION_NAME,
    payload: { dataset: first, format, from: range.from, to: range.to },
    progressHtml: esc(t("bot.finance.exp.progress", { dataset: datasetLabel(req, first), format: format.toUpperCase(), period: periodText(range, req.locale) })),
  });
}

function stale(req: BotRequest): BotReply {
  return { actions: [{ kind: "answer", callbackId: "", text: req.t("bot.core.stale"), alert: true }], journal: note("f.exp", "invalid") };
}

function datasetList(req: BotRequest, page: number): BotReply {
  const t = req.t;
  const p = paginate(FINANCE_EXPORT_DATASET_NAMES, page, DATASETS_PER_PAGE);
  const label = pageLabel(t, p.page, p.pageCount);
  const buttons = p.items.map((d) => button(datasetLabel(req, d), encodeRoute(NS.finance, VERBS.finance.exportMenu, d)));
  return financeRespond(
    req,
    card(t("bot.finance.exp.title"), [esc(t("bot.finance.exp.chooseDataset")), esc(t("bot.finance.exp.limits", { csv: formatNumber(FINANCE_EXPORT_MAX_ROWS, req.locale), xlsx: formatNumber(FINANCE_EXPORT_XLSX_MAX_ROWS, req.locale) })), label ? esc(label) : null]),
    [...layoutButtons(buttons, req.caps, 2), pagerRow(t, { ns: NS.finance, verb: VERBS.finance.exportMenu }, p.page, p.pageCount), [financeHome(req)]],
    note("f.exp"),
  );
}

function formatChoice(req: BotRequest, dataset: FinanceExportDataset): BotReply {
  const t = req.t;
  const rows: OutButton[][] = EXPORT_PERIODS.map((period) =>
    DATASET_FORMATS[dataset].map((format) =>
      button(t("bot.finance.exp.button", { format: format.toUpperCase(), period: t(`bot.finance.period.${period}`) }), encodeRoute(NS.finance, VERBS.finance.exportMenu, dataset, format, period)),
    ),
  );
  return financeRespond(req, card(t("bot.finance.exp.title"), [esc(t("bot.finance.exp.chooseFormat", { dataset: datasetLabel(req, dataset) }))]), [...rows, [exportHome(req), financeHome(req)]], note("f.exp"));
}

// ---------------------------------------------------------------------------------------------------------------
// Відкладена дія «finance.export»
// ---------------------------------------------------------------------------------------------------------------

const isoDate = z.string().refine((v) => parseIsoDate(v) === v, "invalid date");
const exportPayload = z
  .object({
    dataset: z.enum(FINANCE_EXPORT_DATASET_NAMES),
    format: z.enum(FINANCE_EXPORT_FORMATS),
    from: isoDate,
    to: isoDate,
  })
  .strict()
  .refine((p) => DATASET_FORMATS[p.dataset].includes(p.format as FinanceExportFormat), "format not available for the dataset")
  .refine((p) => p.from <= p.to && isAllowedCustomRange({ from: p.from, to: p.to }, "month"), "invalid period");
type ExportPayload = z.infer<typeof exportPayload>;

function sizeText(bytes: number, locale: BotRequest["locale"]): string {
  return `${formatNumber(Math.round((bytes / 1_000_000) * 10) / 10, locale)} MB`;
}

export const FINANCE_EXPORT_ACTION: ActionDefinition<ExportPayload> = {
  name: FINANCE_EXPORT_ACTION_NAME,
  permissions: ["finance.view"],
  ownerOnly: true,
  async: true,
  // Важке читання без змін: без кнопки «Підтвердити» (startDeferredAction), але поза вебхуком.
  confirm: false,
  parse: (payload) => exportPayload.parse(payload),
  execute: async (req) => {
    const t = req.t;
    const p = req.payload;
    const period: DateRange = { from: p.from, to: p.to };
    const file = await exportFinanceDataset(
      req.ctx,
      { dataset: p.dataset, format: p.format, period, currency: null, separator: "semicolon", granularity: autoGranularity(period), compare: "previous" },
      { locale: req.locale },
    );
    const bytes = typeof file.body === "string" ? new TextEncoder().encode(file.body) : file.body;
    const label = datasetLabel(req, p.dataset);
    const buttons = [[exportHome(req), financeHome(req)]];
    if (bytes.byteLength > req.caps.maxDocumentBytes) {
      return { html: card(t("bot.finance.exp.title"), [esc(t("bot.finance.exp.tooLarge", { size: sizeText(bytes.byteLength, req.locale) }))]), buttons, outcome: "refused", code: "too_large" };
    }
    return {
      html: card(t("bot.finance.exp.ready"), [
        kv(t("bot.finance.exp.dataset"), label),
        kv(t("bot.finance.exp.period"), periodText(period, req.locale)),
        kv(t("bot.finance.exp.format"), p.format.toUpperCase()),
        kv(t("bot.finance.exp.rows"), formatNumber(file.rows, req.locale)),
        file.truncated ? esc(t("bot.finance.exp.truncated", { max: formatNumber(FINANCE_EXPORT_MAX_ROWS, req.locale) })) : null,
      ]),
      buttons,
      outcome: "ok",
      code: "exported",
      extra: [
        {
          kind: "document",
          file: { name: file.fileName, contentType: file.contentType, bytes },
          caption: esc(`${label} · ${periodText(period, req.locale)}`),
          protect: true,
          buttons: [[hideButton(req.t)]],
        },
      ],
    };
  },
};
