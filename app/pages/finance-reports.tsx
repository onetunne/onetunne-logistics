/**
 * Етап 6, WP10: «Фінанси → Звіти» (docs/stage6-design.md §13.1, §13.2, §14.4, §18.2) — маршрут …/finance/reports.
 * Доступ (§14.2): loader — finance.view + роль owner (інакше 403 без переадресації), action — finance.manage + роль owner
 * (Origin сторінок перевіряє React Router). Кожен сервіс ще раз перевіряє requireFinance.
 *
 * Вкладки (`?tab=`):
 * - report (типово) — звіт «День / Тиждень / Місяць / Рік / Свій період» НАЖИВО (ті самі агрегати, що знімок, WP8
 *   buildReportData; закриті місяці — з остаточних знімків): повнота, показники (факт і ≈ прогноз окремо; «—» для
 *   відсутнього), P&L, топ товарів / країн / партнерів (коди), доставка, повернення, блок прогнозу («Прогноз, а не факт»),
 *   обмеження, примітка про курси; «Зберегти звіт» (знімок вручну); знімки цього періоду; текст для Telegram (підготовка).
 *   `?snapshot=<id>` — перегляд знімка: його дані + «Змінено після формування» (перерахунок наживо й версії курсів).
 * - snapshots — усі знімки (вид, валюта, джерело), версії, остаточні.
 * - export — набори FINANCE_EXPORT_DATASETS × CSV / XLSX (завантаження fetch + Blob; обрізаний файл — попередження).
 * - history — «Історія змін» фінансів (finance_change_log) з фільтрами.
 */
import { useState } from "react";
import { Form, Link, useActionData, useLoaderData, useLocation, useNavigation, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import { ActionBanner, type ActionResult } from "~/components/action-banner";
import { CompletenessBanner } from "~/components/finance/completeness-banner";
import { FinanceTabs } from "~/components/finance/finance-tabs";
import { formatDateRange, formatMonth, moneyText } from "~/components/finance/format-ui";
import { KpiTile } from "~/components/finance/kpi-tile";
import { PnlTable, type PnlNoFactCounts } from "~/components/finance-analytics/pnl-table";
import { AnalyticsStyles, RankList, StatTile, forecastText } from "~/components/finance-analytics/ui";
import { useHref } from "~/components/shell";
import { FINANCE_CHANGE_ACTIONS, FINANCE_CHANGE_ENTITY_TYPES, REPORT_KINDS, SNAPSHOT_SOURCES, type ReportKind, type SnapshotSource } from "~/domain/finance";
import { useLocale, useT, type Locale, type TFunction } from "~/i18n";
import { countryName, formatDateTime, formatIsoDate, formatNumber, formatPercent } from "~/lib/format";
import { businessDate, parseIsoDate, type DateRange } from "~/lib/periods";
import { requireFinanceOr403 } from "~/modules/finance/core/access.server";
import type { ReportData } from "~/modules/finance/core/contracts";
import { financeLabelKeys } from "~/modules/finance/core/labels";
import { getFinanceSettings } from "~/modules/finance/core/settings.server";
import { isMachineRow } from "~/modules/finance-analytics/pnl-part";
import { completenessMarker } from "~/modules/finance/core/states";
import {
  DATASET_FORMATS,
  DATASET_GROUPS,
  FINANCE_EXPORT_MAX_ROWS,
  FINANCE_EXPORT_XLSX_MAX_ROWS,
  financeExportOutcome,
  financeExportSearch,
  type FinanceExportDataset,
  type FinanceExportFormat,
} from "~/modules/finance-reports/export-contract";
import { listFinanceHistory } from "~/modules/finance-reports/history.server";
import { customReportPeriod, isReportKind, reportPeriodOf, shiftReportPeriod } from "~/modules/finance-reports/periods";
import { formatFinanceReportText } from "~/modules/finance-reports/report-text";
import {
  buildLiveReport,
  compareSnapshotWithLive,
  getReportSnapshot,
  listReportSnapshots,
  saveManualSnapshot,
  SNAPSHOT_PAGE_SIZE,
  type SnapshotComparison,
  type SnapshotListItem,
} from "~/modules/finance-reports/snapshots.server";
import { getRequestContext } from "~/server/context.server";
import { formString, toActionError } from "~/server/http.server";
import { Badge, Banner, Button, Card, DataTable, Disclosure, EmptyState, KeyValueList, Page, Pagination, Select, Stack, Tabs, Text, TextField } from "~/ui";

const TABS = ["report", "snapshots", "export", "history"] as const;
type Tab = (typeof TABS)[number];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Дані звіту для клієнта — без денних рядків (на сторінці не показуються; є у знімку й експорті). */
type ViewData = Omit<ReportData, "daily"> & { dailyDays: number };
const toView = (d: ReportData): ViewData => {
  const { daily, ...rest } = d;
  return { ...rest, dailyDays: daily.length };
};

function reportParams(sp: URLSearchParams, today: string): { kind: ReportKind; period: DateRange; anchor: string } {
  const rawKind = sp.get("kind");
  const kind: ReportKind = isReportKind(rawKind) ? rawKind : "month";
  if (kind === "custom") {
    const p = customReportPeriod(sp.get("from"), sp.get("to"));
    if (p) return { kind, period: p, anchor: p.from };
    return { kind: "month", period: reportPeriodOf("month", today), anchor: today };
  }
  const anchor = parseIsoDate(sp.get("date")) ?? today;
  return { kind, period: reportPeriodOf(kind, anchor), anchor };
}

export async function loader({ request }: LoaderFunctionArgs) {
  const ctx = await getRequestContext(request);
  requireFinanceOr403(ctx, "view");
  const sp = new URL(request.url).searchParams;
  const today = businessDate(ctx.now());
  const rawTab = sp.get("tab") ?? "report";
  const tab: Tab = (TABS as readonly string[]).includes(rawTab) ? (rawTab as Tab) : "report";
  const { value: settings } = await getFinanceSettings(ctx);
  const displayCurrencies = [...new Set([settings.reportingCurrency, ...settings.displayCurrencies])];
  const rawCurrency = (sp.get("currency") ?? "").trim().toUpperCase();
  const currency = displayCurrencies.includes(rawCurrency) ? rawCurrency : settings.reportingCurrency;
  const base = { demo: ctx.mode === "demo", tab, today, currency, displayCurrencies, reportingCurrency: settings.reportingCurrency, includesTestOrders: settings.includeTestOrders };

  if (tab === "snapshots") {
    const page = Math.max(1, Math.min(Number(sp.get("page")) || 1, 10_000));
    const kind = isReportKind(sp.get("kind")) ? (sp.get("kind") as ReportKind) : null;
    const source = (SNAPSHOT_SOURCES as readonly string[]).includes(sp.get("source") ?? "") ? (sp.get("source") as SnapshotSource) : null;
    const cur = /^[A-Z]{3}$/.test(sp.get("snapCurrency") ?? "") ? sp.get("snapCurrency") : null;
    const list = await listReportSnapshots(ctx, { kind, source, currency: cur, limit: SNAPSHOT_PAGE_SIZE, offset: (page - 1) * SNAPSHOT_PAGE_SIZE });
    return { ...base, snapshots: { ...list, page, pageSize: SNAPSHOT_PAGE_SIZE, kind, source, currency: cur }, report: null, snapshot: null, history: null, exportDefaults: null };
  }
  if (tab === "history") {
    const page = Math.max(1, Math.min(Number(sp.get("page")) || 1, 100_000));
    const filter = { entityType: sp.get("entity"), action: sp.get("action"), from: sp.get("from"), to: sp.get("to"), page };
    const history = await listFinanceHistory(ctx, filter);
    return { ...base, history: { ...history, filter: { entity: filter.entityType ?? "", action: filter.action ?? "", from: filter.from ?? "", to: filter.to ?? "" } }, report: null, snapshot: null, snapshots: null, exportDefaults: null };
  }
  if (tab === "export") {
    const { period } = reportParams(sp, today);
    return { ...base, exportDefaults: { from: period.from, to: period.to < today ? period.to : today }, report: null, snapshot: null, snapshots: null, history: null };
  }
  const snapshotId = sp.get("snapshot");
  if (snapshotId && UUID_RE.test(snapshotId)) {
    const snap = await getReportSnapshot(ctx, snapshotId);
    if (!snap) throw new Response("Not Found", { status: 404 });
    const comparison = await compareSnapshotWithLive(ctx, snapshotId);
    const { data, ratesUsed, ...meta } = snap;
    return {
      ...base,
      snapshot: {
        meta,
        data: data ? toView(data) : null,
        ratesUsed: ratesUsed.length,
        comparison,
        botText: { uk: formatFinanceReportText({ kind: snap.kind, periodFrom: snap.periodFrom, periodTo: snap.periodTo, reportingCurrency: snap.reportingCurrency, isFinal: snap.isFinal, version: snap.version, data }, "uk"), en: formatFinanceReportText({ kind: snap.kind, periodFrom: snap.periodFrom, periodTo: snap.periodTo, reportingCurrency: snap.reportingCurrency, isFinal: snap.isFinal, version: snap.version, data }, "en") },
      },
      report: null,
      snapshots: null,
      history: null,
      exportDefaults: null,
    };
  }
  const { kind, period, anchor } = reportParams(sp, today);
  const live = await buildLiveReport(ctx, { kind, period, currency });
  const sameSnapshots = await listReportSnapshots(ctx, { kind, from: period.from, to: period.to, limit: 20 });
  const textInput = { kind, periodFrom: period.from, periodTo: period.to, reportingCurrency: live.currency, isFinal: false, version: null, data: live.data };
  return {
    ...base,
    report: {
      kind,
      anchor,
      period,
      prev: shiftReportPeriod(kind, period, -1),
      next: shiftReportPeriod(kind, period, 1),
      data: toView(live.data),
      ratesUsed: live.ratesUsed.length,
      dataSha256: live.dataSha256,
      snapshots: sameSnapshots.items.filter((s) => s.periodFrom === period.from && s.periodTo === period.to),
      botText: { uk: formatFinanceReportText(textInput, "uk"), en: formatFinanceReportText(textInput, "en") },
    },
    snapshot: null,
    snapshots: null,
    history: null,
    exportDefaults: null,
  };
}

type ReportsActionResult = ActionResult & { snapshotId?: string };

export async function action({ request }: ActionFunctionArgs): Promise<ReportsActionResult> {
  const ctx = await getRequestContext(request);
  requireFinanceOr403(ctx, "manage");
  try {
    const form = await request.formData();
    const intent = formString(form, "intent");
    if (intent === "save") {
      const kind = formString(form, "kind");
      if (!isReportKind(kind)) return { ok: false, error: "financeReports.error.kind" };
      const from = parseIsoDate(formString(form, "from"));
      const to = parseIsoDate(formString(form, "to"));
      if (!from || !to) return { ok: false, error: "financeReports.error.period" };
      const saved = await saveManualSnapshot(ctx, { kind, period: { from, to }, currency: formString(form, "currency").toUpperCase() });
      return { ok: true, message: "financeReports.result.saved", params: { version: saved.version }, snapshotId: saved.id };
    }
    return { ok: false, error: "error.generic" };
  } catch (e) {
    return toActionError(e);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Сторінка
// ---------------------------------------------------------------------------------------------------------------

type Data = ReturnType<typeof useLoaderData<typeof loader>>;

const PAGE_CSS = `
.ot-fr-bar{display:flex;flex-wrap:wrap;gap:var(--ot-space-2) var(--ot-space-3);align-items:flex-end}
.ot-fr-bar > *{min-width:0}
.ot-fr-nav{display:flex;gap:var(--ot-space-2);align-items:center;flex-wrap:wrap}
.ot-fr-nav a{min-height:44px;display:inline-flex;align-items:center;padding:0 var(--ot-space-2)}
.ot-fr-pre{white-space:pre-wrap;overflow-wrap:anywhere;font-family:inherit;margin:0;padding:var(--ot-space-3);border:1px solid var(--ot-color-border);border-radius:8px;background:var(--ot-color-surface-subdued, transparent)}
.ot-fr-list{list-style:none;margin:0;padding:0;display:grid;gap:var(--ot-space-2)}
.ot-fr-list li{overflow-wrap:anywhere}
/* Телефони: додаткові показники в одну колонку — великі суми не переносяться посеред числа. */
@media (max-width:519px){.ot-fr-report .ot-fa-kpis--secondary{grid-template-columns:minmax(0,1fr)}}
.ot-fr-datasets{display:grid;gap:var(--ot-space-3);grid-template-columns:minmax(0,1fr)}
@media (min-width:768px){.ot-fr-datasets{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (min-width:1024px){.ot-fr-datasets{grid-template-columns:repeat(3,minmax(0,1fr))}}
.ot-fr-dataset{border:1px solid var(--ot-color-border);border-radius:10px;padding:var(--ot-space-3);display:grid;gap:var(--ot-space-2);min-width:0}
.ot-fr-dataset__title{font-weight:600;margin:0;overflow-wrap:anywhere}
.ot-fr-dataset__help{margin:0;color:var(--ot-color-text-subdued);font-size:var(--ot-font-size-caption);overflow-wrap:anywhere}
.ot-fr-dataset__actions{display:flex;gap:var(--ot-space-2);flex-wrap:wrap}
.ot-fr-change{font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
`;

export default function FinanceReportsPage() {
  const d = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  const location = useLocation();
  const tabHref = (tab: Tab) => {
    const sp = new URLSearchParams(location.search);
    for (const k of ["tab", "page", "snapshot", "entity", "action", "source", "snapCurrency"]) sp.delete(k);
    if (tab !== "report") sp.set("tab", tab);
    const q = sp.toString();
    return `${href("finance/reports")}${q ? `?${q}` : ""}`;
  };
  return (
    <Page title={t(financeLabelKeys.tab("reports"))} subtitle={t("financeReports.page.subtitle")}>
      <AnalyticsStyles />
      <style data-ot-fr="" dangerouslySetInnerHTML={{ __html: PAGE_CSS }} />
      <Stack gap={4}>
        <FinanceTabs current="reports" />
        {d.demo ? <Banner tone="info">{t(financeLabelKeys.notice("demo"))}</Banner> : null}
        <Tabs
          ariaLabel={t("financeReports.page.tabs")}
          selected={d.tab}
          items={TABS.map((key) => ({ key, label: t(`financeReports.tab.${key}`), href: tabHref(key) }))}
          className="ot-fr-tabs"
        />
        <ActionBanner data={actionData} />
        {actionData && actionData.ok && actionData.snapshotId ? (
          <Text variant="body-sm">
            <Link to={`${href("finance/reports")}?snapshot=${actionData.snapshotId}`} data-testid="report-saved-link">
              {t("financeReports.result.openSnapshot")}
            </Link>
          </Text>
        ) : null}
        {d.tab === "report" && d.snapshot ? <SnapshotSection d={d} t={t} locale={locale} /> : null}
        {d.tab === "report" && d.report ? <ReportSection d={d} t={t} locale={locale} /> : null}
        {d.tab === "snapshots" && d.snapshots ? <SnapshotsSection d={d} t={t} locale={locale} /> : null}
        {d.tab === "export" && d.exportDefaults ? <ExportSection d={d} t={t} locale={locale} /> : null}
        {d.tab === "history" && d.history ? <HistorySection d={d} t={t} locale={locale} /> : null}
      </Stack>
    </Page>
  );
}

interface SectionProps {
  d: Data;
  t: TFunction;
  locale: Locale;
}

// ---------------------------------------------------------------------------------------------------------------
// Звіт (наживо)
// ---------------------------------------------------------------------------------------------------------------

function periodTitle(kind: ReportKind, period: DateRange, t: TFunction, locale: Locale): string {
  if (kind === "month") return `${t(financeLabelKeys.reportKind("month"))} ${formatMonth(period.from, locale)}`;
  if (kind === "year") return `${t(financeLabelKeys.reportKind("year"))} ${period.from.slice(0, 4)}`;
  return `${t(financeLabelKeys.reportKind(kind))} ${formatDateRange(period, locale)}`;
}

function ReportSection({ d, t, locale }: SectionProps) {
  const r = d.report!;
  const href = useHref();
  const nav = useNavigation();
  const base = href("finance/reports");
  const linkFor = (p: DateRange) =>
    r.kind === "custom" ? `${base}?kind=custom&from=${p.from}&to=${p.to}&currency=${d.currency}` : `${base}?kind=${r.kind}&date=${p.from}&currency=${d.currency}`;
  const [kind, setKind] = useState<ReportKind>(r.kind);
  return (
    <Stack gap={4}>
      <Card>
        <Stack gap={3}>
          <Form method="get" className="ot-fr-bar" preventScrollReset>
            <Select
              id="fr-kind"
              label={t("financeReports.report.kind")}
              name="kind"
              value={kind}
              onChange={(e) => setKind(e.currentTarget.value as ReportKind)}
              options={REPORT_KINDS.map((k) => ({ value: k, label: t(financeLabelKeys.reportKind(k)) }))}
            />
            {kind === "custom" ? (
              <>
                <TextField id="fr-from" type="date" label={t("financeReports.report.from")} name="from" defaultValue={r.period.from} required />
                <TextField id="fr-to" type="date" label={t("financeReports.report.to")} name="to" defaultValue={r.period.to} required />
              </>
            ) : (
              <TextField id="fr-date" type="date" label={t("financeReports.report.date")} name="date" defaultValue={r.anchor} required />
            )}
            <Select
              id="fr-currency"
              label={t("financeReports.report.currency")}
              name="currency"
              defaultValue={d.currency}
              options={d.displayCurrencies.map((c) => ({ value: c, label: c }))}
            />
            <Button type="submit" variant="secondary">
              {t("common.apply")}
            </Button>
          </Form>
          <div className="ot-fr-nav">
            <Link to={linkFor(r.prev)} preventScrollReset aria-label={t("financeReports.report.prev")}>
              ‹ {t("financeReports.report.prev")}
            </Link>
            <span data-testid="report-period" data-from={r.period.from} data-to={r.period.to}>
              <Text as="span" weight="semibold">
                {periodTitle(r.kind, r.period, t, locale)}
              </Text>
            </span>
            <Link to={linkFor(r.next)} preventScrollReset aria-label={t("financeReports.report.next")}>
              {t("financeReports.report.next")} ›
            </Link>
          </div>
          <Form method="post" className="ot-fr-bar">
            <input type="hidden" name="intent" value="save" />
            <input type="hidden" name="kind" value={r.kind} />
            <input type="hidden" name="from" value={r.period.from} />
            <input type="hidden" name="to" value={r.period.to} />
            <input type="hidden" name="currency" value={d.currency} />
            <Button type="submit" variant="primary" data-testid="report-save" disabled={nav.state === "submitting" || r.period.from > d.today}>
              {t("financeReports.report.save")}
            </Button>
            <Text variant="body-sm" tone="subdued">
              {t("financeReports.report.saveHelp")}
            </Text>
          </Form>
        </Stack>
      </Card>
      <ReportBody data={r.data} t={t} locale={locale} ratesUsed={r.ratesUsed} testId="report-view" />
      <Card title={t("financeReports.report.snapshotsOfPeriod")} padded={false}>
        <SnapshotTable rows={r.snapshots} t={t} locale={locale} empty={t("financeReports.report.noSnapshots")} />
      </Card>
      <BotTextCard texts={r.botText} t={t} />
    </Stack>
  );
}

function BotTextCard({ texts, t }: { texts: { uk: string; en: string }; t: TFunction }) {
  return (
    <Card title={t("financeReports.bot.title")}>
      <Stack gap={2}>
        <Text variant="body-sm" tone="subdued">
          {t("financeReports.bot.help")}
        </Text>
        <Disclosure summary={t("financeReports.bot.show")}>
          <Stack gap={2}>
            <pre className="ot-fr-pre" data-testid="report-bot-text" lang="uk">
              {texts.uk}
            </pre>
            <pre className="ot-fr-pre" lang="en">
              {texts.en}
            </pre>
          </Stack>
        </Disclosure>
      </Stack>
    </Card>
  );
}

/** Значення метрики знімка як десятковий рядок або null. */
const dec = (v: unknown): string | null => (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v) ? v : null);
const int = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

const LIMITATION_RE = /^([a-z_]+)(?::(.+))?$/;

function limitationText(code: string, t: TFunction, locale: Locale): string {
  const m = LIMITATION_RE.exec(code);
  const key = m ? `financeReports.limitation.${m[1]}` : "";
  const known = [
    "daily_rows_omitted",
    "test_orders_included",
    "fallback_rates",
    "unconverted_entries",
    "live_not_snapshot",
    "orders_of_period_live",
    "no_app_shipments",
    "delivery_terms_app_shipments_only",
  ];
  if (!m || !known.includes(m[1]!)) return code;
  return t(key, { month: m[2] ? formatMonth(m[2], locale) : "" });
}

const countsObj = (v: unknown): Partial<Record<string, number>> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Partial<Record<string, number>>) : {});

/**
 * Лічильники «Немає даних» / ≈ прогноз за складником для маркера «немає факту» в «Разом» P&L (S5d, запит K3 1) — з повноти,
 * що вже є в даних звіту (без нових запитів). Знімок — збережений JSON: не об'єкт → {} (маркер лише за ≈ прогнозом).
 */
function noFactCounts(c: ViewData["completeness"]): PnlNoFactCounts {
  return { missingByComponent: countsObj(c.missingByComponent), forecastByComponent: countsObj(c.forecastByComponent) };
}

// Позначка демо — один банер сторінки (не дублюється в банері повноти).
function ReportBody({ data, t, locale, ratesUsed, testId }: { data: ViewData; t: TFunction; locale: Locale; ratesUsed: number; testId: string }) {
  const cur = data.reportingCurrency;
  const mt = data.metrics;
  const marker = completenessMarker(data.completeness);
  const rows = data.pnl.filter((r) => !isMachineRow(r.line));
  const money = (v: unknown) => {
    const x = dec(v);
    return x === null ? null : { amount: x, currency: cur };
  };
  const empty = data.completeness.orders === 0 && rows.every((r) => r.line === "PR" || (r.columns?.total ?? "0.00") === "0.00");
  const profitTitle = t(financeLabelKeys.profitLabel(data.profitLabel));
  return (
    <div className="ot-fr-report" data-testid={testId}>
      <Stack gap={4}>
        <CompletenessBanner completeness={data.completeness} marker={marker} profitLabel={data.profitLabel} includesTestOrders={data.includesTestOrders} demo={false} />
        {data.completeness.openDiscrepancies > 0 ? (
          // R9-41: у звіті — лише розбіжності періоду; панель «Фінанси» рахує всі відкриті (інша область, не помилка).
          <div data-testid="report-discrepancy-scope">
            <Text variant="body-sm" tone="subdued">
              {t("financeReports.report.discrepancyScope", { n: data.completeness.openDiscrepancies })}
            </Text>
          </div>
        ) : null}
        <div className="ot-fa-kpis" data-testid="report-kpis">
          <KpiTile id="report-turnover" title={t(financeLabelKeys.term("turnover"))} value={money(mt.turnover)} marker={marker} />
          <KpiTile id="report-net-revenue" title={t(financeLabelKeys.term("netRevenue"))} value={money(mt.netRevenue)} marker={marker} />
          <KpiTile
            id="report-gross"
            title={t(financeLabelKeys.term("grossProfit"))}
            value={money(mt.grossProfit)}
            marker={marker}
            note={dec(mt.grossMargin) ? t("financeReports.report.margin", { value: formatPercent(dec(mt.grossMargin), locale) }) : null}
          />
          <KpiTile
            id="report-profit"
            title={profitTitle}
            value={money(mt.profitFact)}
            forecast={money(mt.profitForecast)}
            marker={marker}
            coverage={{ n: data.completeness.final, m: data.completeness.orders }}
          />
        </div>
        <div className="ot-fa-kpis ot-fa-kpis--secondary">
          <StatTile
            id="report-average-check"
            title={t(financeLabelKeys.term("averageOrderValue"))}
            value={moneyText(dec(mt.averageCheckFact), cur, locale) === "—" ? null : moneyText(dec(mt.averageCheckFact), cur, locale)}
            note={t("financeReports.report.ordersBase", { n: formatNumber(int(mt.averageCheckFactOrders) ?? 0, locale) })}
          />
          <StatTile
            id="report-average-profit"
            title={t(financeLabelKeys.term("averageProfitPerOrder"))}
            value={moneyText(dec(mt.averageOrderProfitFact), cur, locale) === "—" ? null : moneyText(dec(mt.averageOrderProfitFact), cur, locale)}
            second={dec(mt.averageOrderProfitForecast) ? forecastText(dec(mt.averageOrderProfitForecast), cur, locale) : undefined}
          />
          <StatTile id="report-orders" title={t("financeReports.report.orders")} value={formatNumber(data.completeness.orders, locale)} note={t("financeReports.report.ordersHelp", { final: formatNumber(data.completeness.final, locale), preliminary: formatNumber(data.completeness.preliminary, locale), incomplete: formatNumber(data.completeness.incomplete, locale) })} />
          <StatTile id="report-produced" title={t(financeLabelKeys.term("producedValue"))} value={moneyText(dec(mt.producedValue), cur, locale) === "—" ? null : moneyText(dec(mt.producedValue), cur, locale)} />
        </div>
        <Card title={t("financeReports.report.pnlTitle")}>
          {empty ? <EmptyState title={t("financeReports.report.empty")} /> : <PnlTable rows={rows} currency={cur} profitLabel={data.profitLabel} t={t} locale={locale} completeness={noFactCounts(data.completeness)} />}
        </Card>
        <div className="ot-fa-split" data-testid="report-top">
          <Card title={t("financeReports.report.topProducts")}>
            <RankList
              items={data.top.products.map((p) => ({ key: p.key, label: `${p.label}${p.key && p.key !== p.label ? ` · ${p.key}` : ""}`, value: p.profit, currency: cur, percent: p.margin, meta: p.state !== "actual" ? t(financeLabelKeys.state(p.state)) : undefined }))}
              locale={locale}
              empty={t("financeReports.report.noData")}
            />
          </Card>
          <Card title={t("financeReports.report.topCountries")}>
            <RankList
              items={data.top.countries.map((c) => ({
                key: c.key,
                label: `${countryName(c.key, locale)} (${c.key})`,
                value: c.profit,
                currency: cur,
                percent: c.margin,
                meta: c.state !== "actual" ? t(financeLabelKeys.state(c.state)) : undefined,
              }))}
              locale={locale}
              empty={t("financeReports.report.noData")}
            />
          </Card>
          <Card title={t("financeReports.report.topPartners")}>
            <RankList
              items={data.top.partners.map((p) => ({ key: p.key, label: p.key, value: p.profit, currency: cur, percent: p.margin, meta: t("financeReports.report.partnerOrders", { n: formatNumber(p.orders, locale) }) }))}
              locale={locale}
              empty={t("financeReports.report.noData")}
            />
          </Card>
          <Card title={t("financeReports.report.shipping")}>
            <KeyValueList
              items={[
                { key: "w", label: t("financeReports.report.waybills"), value: `${formatNumber(int(data.shipping.waybills) ?? 0, locale)} · ${t("financeReports.report.withActual", { n: formatNumber(int(data.shipping.withActual) ?? 0, locale) })}` },
                { key: "a", label: t("financeReports.report.averageShipping"), value: moneyText(dec(data.shipping.averageCost), cur, locale) },
                { key: "t", label: t("financeReports.report.totalShipping"), value: int(data.shipping.withActual) ? moneyText(dec(data.shipping.totalCost), cur, locale) : "—" },
                { key: "d", label: t("financeReports.report.forecastDelta"), value: int(data.shipping.forecastVsActualCount) ? moneyText(dec(data.shipping.forecastVsActualDelta), cur, locale) : "—" },
              ]}
            />
          </Card>
          <Card title={t("financeReports.report.returns")}>
            <KeyValueList
              items={[
                { key: "c", label: t("financeReports.report.returnCases"), value: formatNumber(int(data.returns.cases) ?? 0, locale) },
                { key: "r", label: t("financeReports.report.returnRate"), value: formatPercent(dec(data.returns.returnRatePct), locale) },
                { key: "u", label: t("financeReports.report.returnUnits"), value: formatNumber(int(data.returns.units) ?? 0, locale) },
                { key: "f", label: t("financeReports.report.refunds"), value: moneyText(dec(data.returns.refunds), cur, locale) },
              ]}
            />
          </Card>
          <Card title={t("financeReports.report.forecast")}>
            {data.forecast ? (
              <Stack gap={2}>
                <Badge tone="warning">{t(financeLabelKeys.notice("forecastNotFact"))}</Badge>
                <KeyValueList
                  items={[
                    { key: "m", label: t("financeReports.report.forecastMonth"), value: typeof data.forecast.month === "string" ? formatMonth(data.forecast.month, locale) : "—" },
                    { key: "r", label: t("financeReports.report.forecastRevenue"), value: forecastText(dec(data.forecast.revenue), cur, locale) },
                    { key: "c", label: t("financeReports.report.forecastCosts"), value: forecastText(dec(data.forecast.totalCosts), cur, locale) },
                    { key: "p", label: t("financeReports.report.forecastProfit"), value: forecastText(dec(data.forecast.profit), cur, locale) },
                  ]}
                />
              </Stack>
            ) : (
              <Text tone="subdued" variant="body-sm">
                {t("financeReports.report.forecastNone")}
              </Text>
            )}
          </Card>
        </div>
        <Card title={t("financeReports.report.notesTitle")}>
          <ul className="ot-fr-list" data-testid="report-limitations">
            <li>{t("financeReports.report.ratesNote", { n: formatNumber(ratesUsed, locale) })}</li>
            <li>{t(financeLabelKeys.notice("rounding"))}</li>
            {data.completeness.closedMonths.length > 0 ? <li>{t("financeReports.report.closedMonths", { months: data.completeness.closedMonths.map((m) => formatMonth(m, locale)).join(", ") })}</li> : null}
            {data.limitations.map((code) => (
              <li key={code} data-code={code}>
                {limitationText(code, t, locale)}
              </li>
            ))}
            {data.profitLabel !== "net_profit" ? <li>{t(financeLabelKeys.notice("netProfitHint"))}</li> : null}
          </ul>
        </Card>
      </Stack>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Знімок
// ---------------------------------------------------------------------------------------------------------------

function ComparisonBanner({ c, currency, t, locale }: { c: SnapshotComparison | null; currency: string; t: TFunction; locale: Locale }) {
  if (!c) return null;
  const testProps = { "data-testid": "snapshot-compare", "data-status": c.status } as const;
  if (c.status === "final_closed") return <div {...testProps}><Banner tone="info">{t("financeReports.compare.finalClosed")}</Banner></div>;
  if (c.status === "superseded") return <div {...testProps}><Banner tone="warning">{t("financeReports.compare.superseded", { version: c.currentVersion })}</Banner></div>;
  if (c.status === "unreadable") return <div {...testProps}><Banner tone="critical">{t("financeReports.compare.unreadable")}</Banner></div>;
  if (c.status === "currency_unavailable") return <div {...testProps}><Banner tone="warning">{t("financeReports.compare.currencyUnavailable", { currency: c.currency })}</Banner></div>;
  const rateLines = c.rates.map((r) =>
    t("financeReports.compare.rateChange", {
      currency: r.currency,
      date: formatIsoDate(r.effectiveDate, locale),
      before: t("financeReports.compare.rateVersion", { source: t(financeLabelKeys.rateSource(r.before.source as "nbu")), version: r.before.version }),
      after: r.after ? t("financeReports.compare.rateVersion", { source: t(financeLabelKeys.rateSource(r.after.source as "nbu")), version: r.after.version }) : t("financeReports.compare.rateRemoved"),
    }),
  );
  if (c.status === "unchanged") {
    return (
      <div {...testProps}>
        <Banner tone="success" title={t("financeReports.compare.unchanged")}>
          {rateLines.length ? <p>{rateLines.join("; ")}</p> : null}
          {c.asOfToday ? <p data-testid="snapshot-compare-as-of-today">{t("financeReports.compare.asOfToday")}</p> : null}
        </Banner>
      </div>
    );
  }
  const delta = (x: { delta: string | null }) => (x.delta === null ? "—" : `${x.delta.startsWith("-") ? "" : "+"}${moneyText(x.delta, currency, locale)}`);
  return (
    <div {...testProps}>
      <Banner tone="warning" title={t("financeReports.compare.changed")}>
        <ul className="ot-fr-list">
          <li>{t("financeReports.compare.profitFact", { delta: delta(c.profitFact), before: moneyText(c.profitFact.before, currency, locale), after: moneyText(c.profitFact.after, currency, locale) })}</li>
          <li>{t("financeReports.compare.profitForecast", { delta: delta(c.profitForecast) })}</li>
          <li>{t("financeReports.compare.turnover", { delta: delta(c.turnover) })}</li>
          {c.orders.before !== c.orders.after ? <li>{t("financeReports.compare.orders", { before: c.orders.before ?? "—", after: c.orders.after ?? "—" })}</li> : null}
          <li>{t("financeReports.compare.sections", { sections: c.sections.map((s) => t(`financeReports.section.${s}`)).join(", ") })}</li>
          {rateLines.length ? <li>{t("financeReports.compare.rates", { items: rateLines.join("; ") })}</li> : null}
          {c.asOfToday ? <li data-testid="snapshot-compare-as-of-today">{t("financeReports.compare.asOfToday")}</li> : null}
        </ul>
      </Banner>
    </div>
  );
}

function SnapshotSection({ d, t, locale }: SectionProps) {
  const s = d.snapshot!;
  const href = useHref();
  const m = s.meta;
  return (
    <Stack gap={4}>
      <Card>
        <Stack gap={2}>
          <div data-testid="snapshot-title">
            <Text weight="semibold">
              {t("financeReports.snapshot.title", { period: periodTitle(m.kind, { from: m.periodFrom, to: m.periodTo }, t, locale), currency: m.reportingCurrency, version: m.version })}
            </Text>
          </div>
          <Stack direction="horizontal" gap={2} wrap>
            <Badge tone={m.isFinal ? "strong" : "neutral"}>{t(m.isFinal ? "financeReports.snapshot.final" : "financeReports.snapshot.notFinal")}</Badge>
            <Badge tone="neutral">{t(financeLabelKeys.snapshotSource(m.source))}</Badge>
            <Text as="span" variant="body-sm" tone="subdued">
              {t("financeReports.snapshot.generated", { at: formatDateTime(m.generatedAt, locale) })}
            </Text>
          </Stack>
          <Text variant="caption" tone="subdued" className="ot-fr-change">
            SHA-256 {m.dataSha256}
          </Text>
          <Link to={`${href("finance/reports")}?kind=${m.kind}&${m.kind === "custom" ? `from=${m.periodFrom}&to=${m.periodTo}` : `date=${m.periodFrom}`}&currency=${m.reportingCurrency}`}>
            {t("financeReports.snapshot.openLive")}
          </Link>
        </Stack>
      </Card>
      <ComparisonBanner c={s.comparison} currency={m.reportingCurrency} t={t} locale={locale} />
      {s.data ? (
        <ReportBody data={s.data} t={t} locale={locale} ratesUsed={s.ratesUsed} testId="snapshot-view" />
      ) : (
        <Banner tone="critical">{t("financeReports.compare.unreadable")}</Banner>
      )}
      <BotTextCard texts={s.botText} t={t} />
    </Stack>
  );
}

function SnapshotTable({ rows, t, locale, empty }: { rows: readonly SnapshotListItem[]; t: TFunction; locale: Locale; empty: string }) {
  const href = useHref();
  return (
    <DataTable
      caption={t("financeReports.snapshots.title")}
      rows={[...rows]}
      rowKey={(r) => r.id}
      emptyState={<EmptyState title={empty} />}
      columns={[
        {
          key: "period",
          header: t("financeReports.snapshots.period"),
          primary: true,
          render: (r) => (
            <Link to={`${href("finance/reports")}?snapshot=${r.id}`} data-testid="snapshot-link">
              {periodTitle(r.kind, { from: r.periodFrom, to: r.periodTo }, t, locale)}
            </Link>
          ),
        },
        { key: "currency", header: t("financeReports.snapshots.currency"), render: (r) => r.reportingCurrency },
        { key: "version", header: t("financeReports.snapshots.version"), align: "end", render: (r) => formatNumber(r.version, locale) },
        {
          key: "kind",
          header: t("financeReports.snapshots.type"),
          render: (r) => (
            <Stack direction="horizontal" gap={1} wrap>
              {r.isFinal ? <Badge size="sm" tone="strong">{t("financeReports.snapshot.final")}</Badge> : null}
              <Badge size="sm" tone="neutral">{t(financeLabelKeys.snapshotSource(r.source))}</Badge>
            </Stack>
          ),
        },
        { key: "at", header: t("financeReports.snapshots.generated"), render: (r) => formatDateTime(r.generatedAt, locale) },
      ]}
    />
  );
}

function SnapshotsSection({ d, t, locale }: SectionProps) {
  const s = d.snapshots!;
  const href = useHref();
  const pages = Math.max(1, Math.ceil(s.total / s.pageSize));
  const pageHref = (p: number) => {
    const sp = new URLSearchParams({ tab: "snapshots", page: String(p) });
    if (s.kind) sp.set("kind", s.kind);
    if (s.source) sp.set("source", s.source);
    if (s.currency) sp.set("snapCurrency", s.currency);
    return `${href("finance/reports")}?${sp.toString()}`;
  };
  return (
    <Card title={t("financeReports.snapshots.title")} padded={false}>
      <div style={{ padding: "12px 16px" }}>
        <Form method="get" className="ot-fr-bar">
          <input type="hidden" name="tab" value="snapshots" />
          <Select id="fs-kind" label={t("financeReports.report.kind")} name="kind" defaultValue={s.kind ?? ""} options={[{ value: "", label: t("financeReports.filter.all") }, ...REPORT_KINDS.map((k) => ({ value: k, label: t(financeLabelKeys.reportKind(k)) }))]} />
          <Select id="fs-source" label={t("financeReports.snapshots.source")} name="source" defaultValue={s.source ?? ""} options={[{ value: "", label: t("financeReports.filter.all") }, ...SNAPSHOT_SOURCES.map((x) => ({ value: x, label: t(financeLabelKeys.snapshotSource(x)) }))]} />
          <Select id="fs-cur" label={t("financeReports.snapshots.currency")} name="snapCurrency" defaultValue={s.currency ?? ""} options={[{ value: "", label: t("financeReports.filter.all") }, ...d.displayCurrencies.map((c) => ({ value: c, label: c }))]} />
          <Button type="submit" variant="secondary">
            {t("common.apply")}
          </Button>
        </Form>
      </div>
      <div data-testid="snapshots-list">
        <SnapshotTable rows={s.items} t={t} locale={locale} empty={t("financeReports.snapshots.empty")} />
      </div>
      {pages > 1 ? (
        <div style={{ padding: "12px 16px" }}>
          <Pagination
            prevHref={s.page > 1 ? pageHref(s.page - 1) : null}
            nextHref={s.page < pages ? pageHref(s.page + 1) : null}
            label={t("financeReports.page.pageOf", { page: s.page, pages })}
            prevLabel={t("financeReports.page.prev")}
            nextLabel={t("financeReports.page.next")}
          />
        </div>
      ) : null}
    </Card>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Експорт
// ---------------------------------------------------------------------------------------------------------------

function fileNameFrom(response: Response, fallback: string): string {
  const header = response.headers.get("Content-Disposition") ?? "";
  const match = /filename="?([A-Za-z0-9][A-Za-z0-9._-]{0,150})"?\s*(?:;|$)/.exec(header);
  return match?.[1] ?? fallback;
}

/** Завантаження файлу через fetch + Blob (у вбудованому застосунку App Bridge додає токен сесії). */
async function downloadFile(url: string, fallbackName: string): Promise<{ error: string } | { truncated: boolean; rows: number | null }> {
  let response: Response;
  try {
    response = await window.fetch(url, { credentials: "same-origin", redirect: "manual" });
  } catch {
    return { error: "financeReports.export.error.network" };
  }
  const outcome = financeExportOutcome(response);
  if (!outcome.ok) return { error: outcome.error };
  const blob = new Blob([await response.arrayBuffer()], { type: response.headers.get("Content-Type") ?? "application/octet-stream" });
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = objectUrl;
  a.download = fileNameFrom(response, fallbackName);
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
  return { truncated: outcome.truncated, rows: outcome.rows };
}

function ExportSection({ d, t }: SectionProps) {
  const href = useHref();
  const defaults = d.exportDefaults!;
  const [from, setFrom] = useState(defaults.from);
  const [to, setTo] = useState(defaults.to);
  const [currency, setCurrency] = useState(d.currency);
  const [separator, setSeparator] = useState<"semicolon" | "comma">("semicolon");
  const [compare, setCompare] = useState<"previous" | "lastYear">("previous");
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [truncated, setTruncated] = useState<FinanceExportDataset | null>(null);
  const [done, setDone] = useState<{ dataset: FinanceExportDataset; rows: number | null } | null>(null);
  const download = async (dataset: FinanceExportDataset, format: FinanceExportFormat) => {
    if (pending) return;
    setPending(`${dataset}-${format}`);
    setError(null);
    setDone(null);
    try {
      const url = `${href("finance/export")}${financeExportSearch({ dataset, format, period: { from, to }, currency, separator, compare })}`;
      const r = await downloadFile(url, `finance-${dataset}.${format}`);
      if ("error" in r) setError(r.error);
      else {
        setTruncated(r.truncated ? dataset : null);
        setDone({ dataset, rows: r.rows });
      }
    } catch {
      setError("financeReports.export.error.generic");
    } finally {
      setPending(null);
    }
  };
  return (
    <Card title={t("financeReports.export.title")} description={t("financeReports.export.description")}>
      <Stack gap={4}>
        <div className="ot-fr-bar">
          <TextField id="fe-from" name="from" type="date" label={t("financeReports.report.from")} value={from} onChange={(e) => setFrom(e.currentTarget.value)} />
          <TextField id="fe-to" name="to" type="date" label={t("financeReports.report.to")} value={to} onChange={(e) => setTo(e.currentTarget.value)} />
          <Select id="fe-currency" name="currency" label={t("financeReports.report.currency")} value={currency} onChange={(e) => setCurrency(e.currentTarget.value)} options={d.displayCurrencies.map((c) => ({ value: c, label: c }))} />
          <Select
            id="fe-sep"
            name="sep"
            label={t("financeReports.export.separator")}
            value={separator}
            onChange={(e) => setSeparator(e.currentTarget.value === "comma" ? "comma" : "semicolon")}
            options={[
              { value: "semicolon", label: t("financeReports.export.sep.semicolon") },
              { value: "comma", label: t("financeReports.export.sep.comma") },
            ]}
          />
          <Select
            id="fe-compare"
            name="compare"
            label={t("financeReports.export.compare")}
            value={compare}
            onChange={(e) => setCompare(e.currentTarget.value === "lastYear" ? "lastYear" : "previous")}
            options={[
              { value: "previous", label: t(financeLabelKeys.compare("previous")) },
              { value: "lastYear", label: t(financeLabelKeys.compare("lastYear")) },
            ]}
          />
        </div>
        {error ? (
          <Banner tone="critical" title={t("financeReports.export.error.title")}>
            {t(error, { max: FINANCE_EXPORT_XLSX_MAX_ROWS, csvMax: FINANCE_EXPORT_MAX_ROWS })}
          </Banner>
        ) : null}
        {truncated ? (
          <Banner tone="warning" title={t("financeReports.export.truncatedTitle")}>
            {t("financeReports.export.truncatedText", { max: FINANCE_EXPORT_MAX_ROWS })}
          </Banner>
        ) : null}
        {done && !truncated ? (
          <Banner tone="success">{t("financeReports.export.done", { dataset: t(`financeReports.export.dataset.${done.dataset}`), rows: done.rows ?? "—" })}</Banner>
        ) : null}
        {DATASET_GROUPS.map((g) => (
          <section key={g.key} aria-labelledby={`fe-group-${g.key}`}>
            <Stack gap={2}>
              <Text as="h3" variant="heading-sm" id={`fe-group-${g.key}`}>
                {t(`financeReports.export.group.${g.key}`)}
              </Text>
              <div className="ot-fr-datasets" data-testid={`export-group-${g.key}`}>
                {g.datasets.map((ds) => (
                  <div key={ds} className="ot-fr-dataset" data-dataset={ds}>
                    <p className="ot-fr-dataset__title">{t(`financeReports.export.dataset.${ds}`)}</p>
                    <p className="ot-fr-dataset__help">{t(`financeReports.export.datasetHelp.${ds}`)}</p>
                    <div className="ot-fr-dataset__actions">
                      {DATASET_FORMATS[ds].map((f) => (
                        <Button key={f} type="button" variant="secondary" size="sm" data-testid={`export-${ds}-${f}`} disabled={pending !== null} onClick={() => void download(ds, f)}>
                          {pending === `${ds}-${f}` ? t("financeReports.export.pending") : f.toUpperCase()}
                        </Button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </Stack>
          </section>
        ))}
        <Text variant="body-sm" tone="subdued">
          {t("financeReports.export.help", { max: FINANCE_EXPORT_MAX_ROWS, xlsxMax: FINANCE_EXPORT_XLSX_MAX_ROWS })}
        </Text>
      </Stack>
    </Card>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Історія змін
// ---------------------------------------------------------------------------------------------------------------

/**
 * Позначки й поля впливу — першими в «Історії змін» (S5d, запит K2 1; §8.9 «R1-00 / K2, R9-39»): PostgreSQL jsonb
 * упорядковує ключі за довжиною, тож без явного порядку `closedMonth` курсу був видимий, а `rateVersion`, `affectedEntries`,
 * `deltaReporting` — обрізані лімітом. Порядок тут — у переліку; далі змінені поля, потім незмінені (кожна група — за
 * абеткою), тож показ не залежить від порядку ключів jsonb.
 */
const CHANGE_PRIORITY_KEYS = [
  "closedMonth",
  "status",
  "isFinal",
  "active",
  "confirmed",
  "netProfitEligible",
  "rateVersion",
  "affectedEntries",
  "deltaReporting",
  "reportingCurrency",
  "deltaStock",
  "deltaSales",
  "difference",
  "differenceCurrency",
] as const;
/** Скільки полів показати в рядку (решта — «… (+N)»). */
export const CHANGE_TEXT_MAX_KEYS = 10;

/** Стисле «було → стало» (ключі об'єкта; значення — як записано, без грошового форматування). */
export function changeText(before: Record<string, unknown> | null, after: Record<string, unknown> | null): string {
  const v = (x: unknown) => (x === null || x === undefined ? "—" : typeof x === "object" ? JSON.stringify(x).slice(0, 80) : String(x).slice(0, 80));
  const changed = (k: string) => !before || !after || !(k in before) || !(k in after) || JSON.stringify(before[k]) !== JSON.stringify(after[k]);
  const priority = (k: string) => (CHANGE_PRIORITY_KEYS as readonly string[]).indexOf(k);
  const rank = (k: string) => (priority(k) >= 0 ? priority(k) : CHANGE_PRIORITY_KEYS.length + (changed(k) ? 0 : 1));
  const all = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
  const keys = all.slice(0, CHANGE_TEXT_MAX_KEYS);
  const text = keys.map((k) => (before && k in before ? `${k}: ${v(before[k])} → ${v(after?.[k])}` : `${k}: ${v(after?.[k])}`)).join("; ");
  return all.length > keys.length ? `${text}; … (+${all.length - keys.length})` : text;
}

function HistorySection({ d, t, locale }: SectionProps) {
  const h = d.history!;
  const href = useHref();
  const pages = Math.max(1, Math.ceil(h.total / h.pageSize));
  const pageHref = (p: number) => {
    const sp = new URLSearchParams({ tab: "history", page: String(p) });
    if (h.filter.entity) sp.set("entity", h.filter.entity);
    if (h.filter.action) sp.set("action", h.filter.action);
    if (h.filter.from) sp.set("from", h.filter.from);
    if (h.filter.to) sp.set("to", h.filter.to);
    return `${href("finance/reports")}?${sp.toString()}`;
  };
  return (
    <Card title={t("financeReports.history.title")} description={t("financeReports.history.description")} padded={false}>
      <div style={{ padding: "12px 16px" }}>
        <Form method="get" className="ot-fr-bar">
          <input type="hidden" name="tab" value="history" />
          <Select
            id="fh-entity"
            label={t("financeReports.history.entity")}
            name="entity"
            defaultValue={h.filter.entity}
            options={[{ value: "", label: t("financeReports.filter.all") }, ...FINANCE_CHANGE_ENTITY_TYPES.map((e) => ({ value: e, label: t(financeLabelKeys.changeEntity(e)) }))]}
          />
          <Select
            id="fh-action"
            label={t("financeReports.history.action")}
            name="action"
            defaultValue={h.filter.action}
            options={[{ value: "", label: t("financeReports.filter.all") }, ...FINANCE_CHANGE_ACTIONS.map((a) => ({ value: a, label: t(financeLabelKeys.changeAction(a)) }))]}
          />
          <TextField id="fh-from" type="date" label={t("financeReports.report.from")} name="from" defaultValue={h.filter.from} />
          <TextField id="fh-to" type="date" label={t("financeReports.report.to")} name="to" defaultValue={h.filter.to} />
          <Button type="submit" variant="secondary">
            {t("common.apply")}
          </Button>
        </Form>
      </div>
      <div data-testid="history-list">
        <DataTable
          caption={t("financeReports.history.title")}
          rows={h.rows}
          rowKey={(r) => r.id}
          emptyState={<EmptyState title={t("financeReports.history.empty")} />}
          columns={[
            { key: "at", header: t("financeReports.history.at"), primary: true, render: (r) => formatDateTime(r.createdAt, locale) },
            { key: "entity", header: t("financeReports.history.entity"), render: (r) => t(financeLabelKeys.changeEntity(r.entityType)) },
            { key: "action", header: t("financeReports.history.action"), render: (r) => t(financeLabelKeys.changeAction(r.action)) },
            { key: "id", header: t("financeReports.history.entityId"), hideOnMobile: true, render: (r) => <span className="ot-fr-change">{r.entityId}</span> },
            { key: "change", header: t("financeReports.history.change"), render: (r) => <span className="ot-fr-change">{changeText(r.before, r.after) || "—"}</span> },
            { key: "reason", header: t("financeReports.history.reason"), render: (r) => r.reason ?? "—" },
            { key: "actor", header: t("financeReports.history.actor"), hideOnMobile: true, render: (r) => t(`financeReports.history.role.${r.actorRole === "owner" || r.actorRole === "staff" || r.actorRole === "system" ? r.actorRole : "other"}`) },
          ]}
        />
      </div>
      {pages > 1 ? (
        <div style={{ padding: "12px 16px" }}>
          <Pagination
            prevHref={h.page > 1 ? pageHref(h.page - 1) : null}
            nextHref={h.page < pages ? pageHref(h.page + 1) : null}
            label={t("financeReports.page.pageOf", { page: h.page, pages })}
            prevLabel={t("financeReports.page.prev")}
            nextLabel={t("financeReports.page.next")}
          />
        </div>
      ) : null}
    </Card>
  );
}

export { RouteErrorBoundary as ErrorBoundary } from "~/components/route-error";
