/**
 * Етап 6, WP10: текст фінансового звіту для бота (docs/stage6-design.md §13.3 «Звіти, які бот надсилатиме сам»,
 * REQUIREMENTS §12 «Щоденні звіти») — ЧИСТА функція зі знімка (день / тиждень / місяць / рік / свій період), uk / en.
 * Лише підготовка: бота й надсилання немає (етап 8).
 *
 * Правила: назва прибутку — з даних знімка (§2.7: «Чистий прибуток» лише для закритого місяця з усіма витратами);
 * «Факт» і «≈ Прогноз» — окремі числа; відсутнє — «—» (ніколи не 0); покриття «за N з M замовлень»; неповне —
 * «Неповні дані: …»; записи без курсу — окремо в початковій валюті. Без даних покупців, без імен партнерів (лише коди) і
 * без номерів накладних: у знімку їх немає, товари — за артикулом.
 */
import type { ProfitLabel, ReportKind } from "~/domain/finance";
import { ORDER_COMPONENTS } from "~/domain/finance";
import { makeT, type Locale } from "~/i18n";
import { countryName, formatIsoDate, formatMoney, formatNumber, formatPercent } from "~/lib/format";
import { isoWeekOf } from "~/lib/periods";
import type { ReportData, ReportTopRow } from "~/modules/finance/core/contracts";
import { financeLabelKeys } from "~/modules/finance/core/labels";

/** Знімок (або живий звіт) для тексту: вид, період, валюта, остаточність, версія, дані. */
export interface ReportTextInput {
  kind: ReportKind;
  periodFrom: string;
  periodTo: string;
  reportingCurrency: string;
  isFinal: boolean;
  /** Версія знімка; null — живий звіт (не знімок). */
  version: number | null;
  /** null — дані не прочитано (пошкоджено / інша версія схеми). */
  data: ReportData | null;
}

/** Скільки рядків топу в тексті (у знімку — топ-10). */
export const REPORT_TEXT_TOP = 3;

const DEC_RE = /^-?\d+(\.\d+)?$/;
const asDec = (v: unknown): string | null => (typeof v === "string" && DEC_RE.test(v) ? v : null);
const asInt = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Заголовок періоду звіту: «день 27.11.2026», «тиждень 48 (23.11.2026 – 29.11.2026)», «місяць 11.2026», «рік 2026». */
export function reportPeriodTitle(kind: ReportKind, from: string, to: string, locale: Locale): string {
  const t = makeT(locale);
  const d = (x: string) => formatIsoDate(x, locale);
  switch (kind) {
    case "day":
      return t("financeCommands.report.period.day", { date: d(from) });
    case "week":
      return t("financeCommands.report.period.week", { week: isoWeekOf(from).week, from: d(from), to: d(to) });
    case "month":
      return t("financeCommands.report.period.month", { month: d(from).slice(3) });
    case "year":
      return t("financeCommands.report.period.year", { year: from.slice(0, 4) });
    case "custom":
      return t("financeCommands.report.period.custom", { from: d(from), to: d(to) });
  }
}

/** Текст звіту зі знімка (uk / en). */
export function formatFinanceReportText(input: ReportTextInput, locale: Locale = "uk"): string {
  const t = makeT(locale);
  const cur = input.reportingCurrency;
  const m = (v: unknown) => {
    const x = asDec(v);
    return x === null ? "—" : formatMoney(x, cur, locale);
  };
  const n = (v: number) => formatNumber(v, locale);
  const pct = (v: unknown) => formatPercent(asDec(v), locale);
  const lines: string[] = [];
  const title = t("financeCommands.report.title", { period: reportPeriodTitle(input.kind, input.periodFrom, input.periodTo, locale), currency: cur });
  const kindNote = input.version === null ? t("financeCommands.report.live") : t(input.isFinal ? "financeCommands.report.final" : "financeCommands.report.snapshot", { version: input.version });
  lines.push(`${title} · ${kindNote}`);
  const data = input.data;
  if (!data) {
    lines.push(t("financeCommands.report.unreadable"));
    return lines.join("\n");
  }
  const mt = data.metrics;
  const c = data.completeness;
  const label: ProfitLabel = data.profitLabel === "net_profit" ? "net_profit" : "profit_after_recorded_costs";
  lines.push(t("financeCommands.report.turnover", { amount: m(mt.turnover) }));
  lines.push(t("financeCommands.report.refunds", { amount: m(mt.refunds) }));
  lines.push(t("financeCommands.report.netRevenue", { amount: m(mt.netRevenue) }));
  lines.push(t("financeCommands.report.grossProfit", { amount: m(mt.grossProfit), margin: pct(mt.grossMargin) }));
  lines.push(
    t("financeCommands.report.profitFact", {
      label: t(financeLabelKeys.profitLabel(label)),
      amount: m(mt.profitFact),
      final: n(c.final),
      orders: n(c.orders),
    }),
  );
  lines.push(t("financeCommands.report.profitForecast", { amount: m(mt.profitForecast) }));
  lines.push(t("financeCommands.report.averageCheck", { amount: m(mt.averageCheckFact), n: n(asInt(mt.averageCheckFactOrders) ?? 0) }));
  const waybills = asInt(data.shipping.waybills);
  if (waybills !== null) {
    lines.push(t("financeCommands.report.shipping", { n: n(waybills), actual: n(asInt(data.shipping.withActual) ?? 0), average: m(data.shipping.averageCost) }));
  }
  const cases = asInt(data.returns.cases);
  if (cases !== null) lines.push(t("financeCommands.report.returns", { n: n(cases), rate: pct(data.returns.returnRatePct) }));
  const top = (rows: readonly ReportTopRow[], name: (r: ReportTopRow) => string) =>
    rows
      .slice(0, REPORT_TEXT_TOP)
      .map((r, i) => `${i + 1}) ${name(r)} — ${r.state === "forecast" ? `≈ ${m(r.profit)}` : m(r.profit)}`)
      .join("; ");
  if (data.top.products.length) lines.push(t("financeCommands.report.topProducts", { items: top(data.top.products, (r) => r.key) }));
  if (data.top.countries.length) lines.push(t("financeCommands.report.topCountries", { items: top(data.top.countries, (r) => `${countryName(r.key, locale)} (${r.key})`) }));
  // Партнери — ЛИШЕ коди (ключ рядка знімка — код партнера, F9).
  if (data.top.partners.length) lines.push(t("financeCommands.report.topPartners", { items: top(data.top.partners, (r) => r.key) }));
  const missing = ORDER_COMPONENTS.filter((k) => (c.missingByComponent[k] ?? 0) > 0).map((k) =>
    t("financeCommands.missingItem", { component: t(financeLabelKeys.component(k)), n: n(c.missingByComponent[k]!) }),
  );
  if (c.incomplete > 0 || missing.length > 0) {
    lines.push(t("financeCommands.incomplete", { items: missing.length ? missing.join(", ") : t("financeCommands.incompleteOrders", { n: n(c.incomplete) }) }));
  }
  if (c.unconverted.length > 0) {
    lines.push(t("financeCommands.unconverted", { items: c.unconverted.map((u) => `${formatMoney(u.amount, u.currency, locale)} (${n(u.entries)})`).join(", ") }));
  }
  if (label !== "net_profit") lines.push(t(financeLabelKeys.notice("netProfitHint")));
  if (data.includesTestOrders) lines.push(t(financeLabelKeys.notice("testOrdersIncluded")));
  return lines.join("\n");
}
