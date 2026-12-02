/**
 * Етап 6, WP8: звіт «Прибутки і збитки» (docs/stage6-design.md §2.2, §2.6, §2.7, §18.2). Маршрут …/finance/pnl.
 * Доступ (§14.2): loader — finance.view + роль owner (інакше 403 без переадресації), action — finance.manage + роль owner
 * (дій немає). Кожен сервіс ще раз перевіряє requireFinance.
 *
 * Звіт за період (шаблон / довільний; облік за датою визнання), валюта показу, порівняння (Δ, Δ %), стовпці повноти
 * (§2.6): «Остаточні замовлення», «Попередні (факт + прогноз)», «Без повних даних», «Витрати періоду», «Разом»;
 * прибуток — «Факт» і «≈ Прогноз»; назва — «Чистий прибуток» лише за §2.7. Закриті місяці — з остаточних знімків
 * (підпис), відкриті — наживо (I15). Рядок розгортається до записів журналу (`?line=`). Довідкові рядки — не в прибутку.
 */
import { Link, useLoaderData, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import { CompletenessBanner } from "~/components/finance/completeness-banner";
import { CurrencySwitch } from "~/components/finance/currency-switch";
import { FinanceTabs } from "~/components/finance/finance-tabs";
import { formatDateRange, formatMonth, moneyText } from "~/components/finance/format-ui";
import { PeriodBar } from "~/components/finance/period-bar";
import { PnlTable } from "~/components/finance-analytics/pnl-table";
import { AnalyticsStyles } from "~/components/finance-analytics/ui";
import { useHref } from "~/components/shell";
import { FINANCE_CATEGORIES, isFinanceCategory, type PnlLine, type PnlMemoLine, type PnlSubline } from "~/domain/finance";
import { useLocale, useT } from "~/i18n";
import { formatIsoDate } from "~/lib/format";
import { businessDate } from "~/lib/periods";
import { analyticsPeriodOf, currencyOf } from "~/modules/finance-analytics/params";
import { summarizePart } from "~/modules/finance-analytics/pnl-part";
import { displayCurrenciesOf, loadPnlLineEntries, loadPnlRange } from "~/modules/finance-analytics/pnl.server";
import { completenessOf, deltaOf, markerOf, pnlFigures, pnlRows } from "~/modules/finance-analytics/views";
import { requireFinanceOr403 } from "~/modules/finance/core/access.server";
import { financeLabelKeys } from "~/modules/finance/core/labels";
import { getFinanceSettings } from "~/modules/finance/core/settings.server";
import { getRequestContext } from "~/server/context.server";
import { Badge, Card, DataTable, EmptyState, Page, Stack, Text } from "~/ui";

const LINE_RE = /^[A-Za-z_]{1,40}$/;

export async function loader({ request }: LoaderFunctionArgs) {
  const ctx = await getRequestContext(request);
  requireFinanceOr403(ctx, "view");
  const sp = new URL(request.url).searchParams;
  const today = businessDate(ctx.now());
  const period = analyticsPeriodOf(sp, today, { preset: "thisMonth", compare: "none" });
  const { value: settings } = await getFinanceSettings(ctx);
  const currency = currencyOf(sp, displayCurrenciesOf(settings), settings.reportingCurrency);
  const pnl = await loadPnlRange(ctx, { ...period.range, currency, granularity: "month" });
  const cmp = period.compareRange ? await loadPnlRange(ctx, { ...period.compareRange, currency, granularity: "month" }) : null;
  const rows = pnlRows(pnl.total);
  const cmpRows = cmp ? pnlRows(cmp.total) : null;
  const cmpComplete = cmp ? cmp.total.coverage.incomplete === 0 && cmp.total.unconverted.length === 0 : false;
  const compare = cmpRows
    ? Object.fromEntries(
        rows.map((r) => {
          const c = cmpRows.find((x) => x.line === r.line);
          const cur = r.line === "PR" ? r.actual : (r.columns?.total ?? r.actual);
          const base = c ? (c.line === "PR" ? c.actual : (c.columns?.total ?? c.actual)) : null;
          return [r.line, { actual: base, ...deltaOf(cur, base, cmpComplete) }];
        }),
      )
    : null;
  const lineParam = sp.get("line");
  const line = lineParam && LINE_RE.test(lineParam) ? lineParam : null;
  const entries = line ? await loadPnlLineEntries(ctx, { ...period.range, currency, line }) : null;
  const completeness = completenessOf(pnl.total, { staleRates: pnl.staleRates, closedMonths: pnl.months.filter((m) => m.status === "closed").map((m) => m.month), profitLabel: pnl.profitLabel });
  return {
    demo: ctx.mode === "demo",
    period: { preset: period.preset, range: period.range, granularity: period.granularity, compare: period.compare },
    compareRange: period.compareRange,
    currency: pnl.currency,
    displayCurrencies: pnl.displayCurrencies,
    profitLabel: pnl.profitLabel,
    includesTestOrders: pnl.includesTestOrders,
    months: pnl.months,
    rows,
    compare,
    figures: pnlFigures(pnl.total, summarizePart(pnl.total)),
    completeness,
    marker: markerOf(completeness),
    line,
    entries,
  };
}

/** Звіт дій не має; доступ — як у ядра. */
export async function action({ request }: ActionFunctionArgs) {
  const ctx = await getRequestContext(request);
  requireFinanceOr403(ctx, "manage");
  return { ok: false as const, error: "error.generic" };
}

export default function FinancePnlPage() {
  const d = useLoaderData<typeof loader>();
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  const base = `${href("finance/pnl")}?period=${d.period.preset}${d.period.preset === "custom" ? `&from=${d.period.range.from}&to=${d.period.range.to}` : ""}&compare=${d.period.compare}&currency=${d.currency}`;
  const lineLabel = (line: string) => (line === "PR" ? t(financeLabelKeys.profitLabel(d.profitLabel)) : t(financeLabelKeys.pnl(line as PnlLine | PnlMemoLine | PnlSubline)));
  const empty = d.completeness.orders === 0 && d.rows.every((r) => r.line === "PR" || (r.columns?.total ?? "0.00") === "0.00");
  return (
    <Page title={t("financeDashboard.pnlPage.title")} subtitle={t("financeDashboard.pnlPage.subtitle")}>
      <AnalyticsStyles />
      <Stack gap={4}>
        <FinanceTabs current="overview" />
        <Card>
          <Stack gap={2}>
            <PeriodBar
              preset={d.period.preset}
              range={d.period.range}
              granularity={d.period.granularity}
              compare={d.period.compare}
              allowCustom
              showCompare
              extra={<CurrencySwitch current={d.currency} options={d.displayCurrencies} showLabel />}
            />
            <Text variant="body-sm" tone="subdued">
              {t("financeDashboard.page.periodNote", { range: formatDateRange(d.period.range, locale) })}
              {d.compareRange ? ` · ${t("financeDashboard.page.compareNote", { range: formatDateRange(d.compareRange, locale) })}` : ""}
            </Text>
            <Stack direction="horizontal" gap={2} wrap>
              {d.months.map((m) => (
                <Badge key={m.month} tone={m.source === "snapshot" ? "success" : m.liveNotSnapshot ? "warning" : "neutral"}>
                  {`${formatMonth(m.month, locale)} · ${t(m.source === "snapshot" ? "financeDashboard.pnlPage.snapshot" : m.liveNotSnapshot ? "financeDashboard.pnlPage.liveNotSnapshot" : "financeDashboard.pnlPage.live")}`}
                </Badge>
              ))}
            </Stack>
          </Stack>
        </Card>
        <CompletenessBanner completeness={d.completeness} marker={d.marker} profitLabel={d.profitLabel} includesTestOrders={d.includesTestOrders} demo={d.demo} />
        <Card title={t("financeDashboard.pnlPage.reportTitle")}>
          {empty ? (
            <EmptyState title={t("financeDashboard.pnlPage.empty")} />
          ) : (
            <Stack gap={3}>
              <PnlTable rows={d.rows} currency={d.currency} profitLabel={d.profitLabel} t={t} locale={locale} compare={d.compare} lineHref={(line) => (line === "PR" ? null : `${base}&line=${line}#entries`)} completeness={d.completeness} />
              {d.figures.notCounted.orders > 0 ? (
                <Text variant="body-sm" tone="subdued">
                  {t("financeDashboard.kpi.notCounted", { n: d.figures.notCounted.orders, amount: moneyText(d.figures.notCounted.netRevenue, d.currency, locale) })}
                </Text>
              ) : null}
              {d.figures.estimate.orders > 0 ? (
                <Text variant="body-sm" tone="subdued">
                  {t("financeDashboard.kpi.turnoverEstimate", { amount: moneyText(d.figures.estimate.amount, d.currency, locale), n: d.figures.estimate.orders })}
                </Text>
              ) : null}
              <Text variant="caption" tone="subdued">
                {t("financeDashboard.pnlPage.columnsHelp")}
              </Text>
            </Stack>
          )}
        </Card>
        {d.line && d.entries ? (
          <section id="entries">
            <Card
              title={t("financeDashboard.pnlPage.entriesTitle", { line: lineLabel(d.line) })}
              actions={<Link to={base}>{t("financeDashboard.pnlPage.entriesClose")}</Link>}
              padded={false}
            >
              <DataTable
                caption={t("financeDashboard.pnlPage.entriesTitle", { line: lineLabel(d.line) })}
                rows={d.entries.entries}
                rowKey={(r) => r.id}
                emptyState={<EmptyState title={t("financeDashboard.pnlPage.entriesEmpty")} />}
                columns={[
                  { key: "date", header: t("financeDashboard.pnlPage.col.date"), primary: true, render: (r) => formatIsoDate(r.recognizedOn, locale) },
                  {
                    key: "category",
                    header: t("financeDashboard.pnlPage.col.category"),
                    render: (r) => (isFinanceCategory(r.category) && FINANCE_CATEGORIES.includes(r.category) ? t(financeLabelKeys.category(r.category)) : r.category),
                  },
                  { key: "order", header: t("financeDashboard.pnlPage.col.order"), render: (r) => (r.orderId && r.orderNumber ? <Link to={href(`orders/${r.orderId}`)}>{r.orderNumber}</Link> : "—") },
                  { key: "amount", header: t("financeDashboard.pnlPage.col.amount"), align: "end", render: (r) => moneyText(r.amount, r.currency, locale) },
                  { key: "converted", header: t("financeDashboard.pnlPage.col.converted", { currency: d.currency }), align: "end", render: (r) => moneyText(r.converted, d.currency, locale) },
                  {
                    key: "flags",
                    header: t("financeDashboard.pnlPage.col.flags"),
                    render: (r) => [r.isLate ? t(financeLabelKeys.term("lateEntry")) : null, r.reversal ? t("financeDashboard.pnlPage.reversal") : null].filter(Boolean).join(" · ") || "—",
                  },
                ]}
              />
              {d.entries.total > d.entries.entries.length ? (
                <div style={{ padding: "12px 16px" }}>
                  <Text variant="caption" tone="subdued">
                    {t("financeDashboard.pnlPage.entriesMore", { shown: d.entries.entries.length, total: d.entries.total })}
                  </Text>
                </div>
              ) : null}
            </Card>
          </section>
        ) : null}
      </Stack>
    </Page>
  );
}

export { RouteErrorBoundary as ErrorBoundary } from "~/components/route-error";
