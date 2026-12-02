/**
 * Етап 6, WP8: панель «Фінанси · Огляд» (docs/stage6-design.md §18.3, §2.3). Маршрут …/finance (app/routes.ts).
 * Доступ (§14.2): loader — finance.view + роль owner (інакше 403 без переадресації), action — finance.manage + роль owner
 * (дій на панелі немає — «Закрити місяць» веде на «Місяці»). Кожен сервіс ще раз перевіряє requireFinance.
 *
 * Будова: період (шаблон / довільний, порівняння, валюта показу) → банер повноти (§2.6) → «Потребує уваги» → плитки
 * (Оборот, Повернення коштів, Валовий прибуток, Прибуток після врахованих витрат «Факт» / «≈ Прогноз»; рентабельність
 * замовлень і періоду (поріг 90 %), середній чек факт / «≈ з оцінками», середній прибуток, «Оплачено, ще не
 * відвантажено») → графік прибутку за відрізками (факт, ≈ прогноз, порівняння; «Показати таблицею») → витрати з часткою
 * чистої виручки (факт і «≈» окремо, «Не віднімається») → стислий P&L → найприбутковіші товари й країни. Кожне число —
 * зі станом; відсутнє — «—» з причиною (порожня база — чесне «Немає даних»), прогноз — «≈». Розкладки: ПК ≥ 1024,
 * планшет / вузький iframe 768–1023, телефон 320–390 (одна колонка; P&L і рейтинги згорнуто).
 */
import { Link, useLoaderData, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import { BreakdownBars } from "~/components/finance/breakdown-bars";
import { CompletenessBanner } from "~/components/finance/completeness-banner";
import { CurrencySwitch } from "~/components/finance/currency-switch";
import { FinanceTabs } from "~/components/finance/finance-tabs";
import { formatDateRange, formatMonth, moneyText } from "~/components/finance/format-ui";
import { KpiTile } from "~/components/finance/kpi-tile";
import { PeriodBar } from "~/components/finance/period-bar";
import { ProfitChart } from "~/components/finance/profit-chart";
import { PnlTable } from "~/components/finance-analytics/pnl-table";
import { AnalyticsStyles, RankList, StatTile, bucketLabels, forecastText } from "~/components/finance-analytics/ui";
import { useHref } from "~/components/shell";
import { useLocale, useT } from "~/i18n";
import { countryName, formatPercent } from "~/lib/format";
import { businessDate } from "~/lib/periods";
import { loadFinanceDashboard } from "~/modules/finance-analytics/dashboard.server";
import { analyticsPeriodOf, currencyOf } from "~/modules/finance-analytics/params";
import type { PeriodMarginGap } from "~/modules/finance-analytics/pnl-part";
import { displayCurrenciesOf } from "~/modules/finance-analytics/pnl.server";
import { requireFinanceOr403 } from "~/modules/finance/core/access.server";
import { financeLabelKeys } from "~/modules/finance/core/labels";
import { getFinanceSettings } from "~/modules/finance/core/settings.server";
import { getRequestContext } from "~/server/context.server";
import { Button, Card, Disclosure, Page, Stack, Text } from "~/ui";

export async function loader({ request }: LoaderFunctionArgs) {
  const ctx = await getRequestContext(request);
  requireFinanceOr403(ctx, "view");
  const sp = new URL(request.url).searchParams;
  const today = businessDate(ctx.now());
  const period = analyticsPeriodOf(sp, today, { preset: "thisMonth", compare: "previous" });
  const { value: settings } = await getFinanceSettings(ctx);
  const currency = currencyOf(sp, displayCurrenciesOf(settings), settings.reportingCurrency);
  const data = await loadFinanceDashboard(ctx, { period, currency });
  return { demo: ctx.mode === "demo", today, period: { preset: period.preset, range: period.range, granularity: period.granularity, compare: period.compare }, data };
}

/** На панелі дій немає (закриття місяця — сторінка «Місяці»); доступ — як у ядра. */
export async function action({ request }: ActionFunctionArgs) {
  const ctx = await getRequestContext(request);
  requireFinanceOr403(ctx, "manage");
  return { ok: false as const, error: "error.generic" };
}

export default function FinanceDashboardPage() {
  const { demo, period, data } = useLoaderData<typeof loader>();
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  const cur = data.currency;
  const f = data.figures;
  const money = (amount: string | null) => (amount === null ? null : { amount, currency: cur });
  const delta = (d: { delta: string | null; deltaPct: string | null } | undefined) => (d ? { amount: money(d.delta), percent: d.deltaPct } : null);
  const profitTitle = t(financeLabelKeys.profitLabel(data.profitLabel));
  const hasOrders = data.completeness.orders > 0;
  const analyticsHref = (tab: string) => `${href("analytics")}?tab=${tab}&period=${period.preset}${period.preset === "custom" ? `&from=${period.range.from}&to=${period.range.to}` : ""}&currency=${cur}`;
  const chart = data.chart.map((p) => {
    const l = bucketLabels(p.key, data.period.granularity, t, locale, p.from);
    return { key: p.key, label: l.label, axisLabel: l.axisLabel, actual: p.actual, forecast: p.forecast, ...(data.compareRange ? { compare: p.compare } : {}) };
  });
  // Рядок факту: «0,00» — лише відомий нуль. Факту немає, а є лише ≈ прогноз (доставка без рахунку перевізника тощо) або
  // «Немає даних» — «—» з поясненням «немає факту (N …)» і значком, НІКОЛИ не 0,00 / 0,0 % (§2.3, блок 9 власника; R9-37).
  const breakdownRows = data.breakdown.flatMap((b) => {
    const label = t(`financeDashboard.breakdown.${b.key}`);
    const rows: Array<{ key: string; label: string; value: string | null; state?: "actual" | "forecast" | "missing" }> = [];
    const isZero = b.actual === "0.00";
    const noFact = isZero && (b.missingOrders > 0 || b.forecast !== null);
    const noFactLabel = noFact
      ? t(b.key === "shipping" ? "financeDashboard.breakdown.noFactShipping" : "financeDashboard.breakdown.noFact", { label, n: b.forecastOrders + b.missingOrders })
      : label;
    if (!isZero || noFact) rows.push({ key: b.key, label: noFactLabel, value: noFact ? null : b.actual, ...(noFact || b.missingOrders > 0 ? { state: "missing" as const } : {}) });
    if (b.forecast !== null)
      rows.push({
        key: `${b.key}-forecast`,
        label: b.forecastOrders > 0 ? t("financeDashboard.breakdown.forecastRowCount", { label, n: b.forecastOrders }) : t("financeDashboard.breakdown.forecastRow", { label }),
        value: b.forecast,
        state: "forecast",
      });
    return rows;
  });
  const missingRows = data.breakdown.filter((b) => b.missingOrders > 0);
  const pnlRows = [
    { key: "T", value: f.turnover },
    { key: "D", value: f.refunds },
    { key: "E", value: f.chargebacks },
    { key: "NR", value: f.netRevenue },
    { key: "F", value: f.cogs },
    // Рядок звіту P&L GP = NR + F (§2.2) — та сама база, що й рядки над ним; показник плитки «за N з M» (§2.3) — лише на
    // плитці «Валовий прибуток» (R9-34: інакше валовий прибуток більший за чисту виручку й ≠ повному звіту P&L).
    { key: "GP", value: f.grossProfitLine.value },
  ];
  return (
    <Page
      title={t("financeDashboard.page.title")}
      subtitle={t("financeDashboard.page.subtitle")}
      primaryAction={
        <Button to={href("finance/periods")} variant="primary">
          {t(financeLabelKeys.term("closeMonth"))}
        </Button>
      }
    >
      <AnalyticsStyles />
      <Stack gap={4}>
        <FinanceTabs current="overview" />
        <Card>
          <Stack gap={2}>
            <PeriodBar
              preset={period.preset}
              range={period.range}
              granularity={period.granularity}
              compare={period.compare}
              allowCustom
              showCompare
              showGranularity
              extra={<CurrencySwitch current={cur} options={data.displayCurrencies} showLabel />}
            />
            <Text variant="body-sm" tone="subdued">
              {t("financeDashboard.page.periodNote", { range: formatDateRange(data.period, locale) })}
              {data.compareRange ? ` · ${t("financeDashboard.page.compareNote", { range: formatDateRange(data.compareRange, locale) })}` : ""}
            </Text>
            <Stack direction="horizontal" gap={2} wrap>
              <Button to={`${href("finance/pnl")}?period=${period.preset}${period.preset === "custom" ? `&from=${period.range.from}&to=${period.range.to}` : ""}&currency=${cur}`} variant="secondary" size="sm">
                {t("financeDashboard.page.pnlLink")}
              </Button>
              <Button to={analyticsHref("profit")} variant="secondary" size="sm">
                {t("financeDashboard.page.analyticsLink")}
              </Button>
              <Button to={href("finance/reports")} variant="secondary" size="sm">
                {t("financeDashboard.page.reportsLink")}
              </Button>
            </Stack>
          </Stack>
        </Card>

        <CompletenessBanner completeness={data.completeness} marker={data.marker} profitLabel={data.profitLabel} includesTestOrders={data.includesTestOrders} demo={demo} />
        {data.months.some((m) => m.source === "snapshot") ? (
          <Text variant="body-sm" tone="subdued">
            {t("financeDashboard.page.fromSnapshot", { months: data.months.filter((m) => m.source === "snapshot").map((m) => formatMonth(m.month, locale)).join(", ") })}
          </Text>
        ) : null}
        {data.months
          .filter((m) => m.liveNotSnapshot)
          .map((m) => (
            <Text key={m.month} variant="body-sm" tone="subdued">
              {t("financeDashboard.page.liveNotSnapshot", { month: formatMonth(m.month, locale) })}
            </Text>
          ))}

        <Attention data={data} />

        <section aria-label={t("financeDashboard.kpi.section")}>
          <div className="ot-fa-kpis" data-testid="dashboard-kpis">
            <KpiTile
              id="turnover"
              title={t(financeLabelKeys.term("turnover"))}
              value={money(f.turnover)}
              marker={data.marker}
              delta={data.deltas ? delta(data.deltas.turnover) : null}
              note={
                f.estimate.orders > 0
                  ? t("financeDashboard.kpi.turnoverEstimate", { amount: moneyText(f.estimate.amount, cur, locale), n: f.estimate.orders })
                  : t("financeDashboard.kpi.turnoverNote", { n: f.coverage.orders })
              }
              explanation={<Text variant="body-sm">{t("financeDashboard.explain.turnover")}</Text>}
            />
            <KpiTile
              id="refunds"
              title={t("financeDashboard.kpi.refunds")}
              value={money(f.refunds)}
              marker={data.marker}
              delta={data.deltas ? delta(data.deltas.refunds) : null}
              deltaPreference="lower"
              note={t("financeDashboard.kpi.chargebacksNote", { amount: moneyText(f.chargebacks, cur, locale) })}
              explanation={<Text variant="body-sm">{t("financeDashboard.explain.refunds")}</Text>}
            />
            <KpiTile
              id="gross"
              title={t(financeLabelKeys.term("grossProfit"))}
              value={hasOrders ? money(f.grossProfit.value) : f.grossProfit.periodAdjustment !== "0.00" ? money(f.grossProfit.value) : null}
              marker={data.marker}
              delta={data.deltas ? delta(data.deltas.grossProfit) : null}
              coverage={hasOrders ? { n: f.grossProfit.orders, m: f.coverage.orders } : null}
              note={t("financeDashboard.kpi.grossNote", { margin: formatPercent(f.grossProfit.margin, locale), adjustment: moneyText(f.grossProfit.periodAdjustment, cur, locale) })}
              explanation={<Text variant="body-sm">{t("financeDashboard.explain.gross")}</Text>}
            />
            <KpiTile
              id="profit"
              title={profitTitle}
              value={money(f.profitFact)}
              forecast={money(f.profitForecast)}
              marker={data.marker}
              delta={data.deltas ? delta(data.deltas.profitFact) : null}
              note={
                hasOrders
                  ? t("financeDashboard.kpi.profitCoverage", { fact: f.coverage.final, forecast: f.coverage.final + f.coverage.preliminary, total: f.coverage.orders })
                  : t("financeDashboard.kpi.noOrders")
              }
              missing={data.breakdown.filter((b) => b.missingOrders > 0).map((b) => ({ labelKey: `financeDashboard.breakdown.${b.key}`, count: b.missingOrders }))}
              explanation={<Text variant="body-sm">{t("financeDashboard.explain.profit")}</Text>}
            />
          </div>
        </section>
        <div className="ot-fa-kpis ot-fa-kpis--secondary" data-testid="dashboard-kpis-secondary">
          <StatTile
            id="order-margin"
            title={t("financeDashboard.kpi.orderMargin")}
            value={f.orderMargin.fact === null ? null : formatPercent(f.orderMargin.fact, locale)}
            second={`≈ ${t(financeLabelKeys.state("forecast"))}: ${formatPercent(f.orderMargin.forecast, locale)}`}
            note={
              f.periodMargin.fact !== null
                ? t("financeDashboard.kpi.periodMargin", { value: formatPercent(f.periodMargin.fact, locale) })
                : periodMarginGapText(t, data.periodMarginGap)
            }
          />
          <StatTile
            id="average-check"
            title={t(financeLabelKeys.term("averageOrderValue"))}
            value={data.averages.checkFact === null ? null : moneyText(data.averages.checkFact, cur, locale)}
            second={`${t("financeDashboard.kpi.withEstimates")}: ${forecastText(data.averages.checkWithEstimates, cur, locale)}`}
            note={t("financeDashboard.kpi.coverage", { n: data.averages.checkFactOrders, m: data.averages.checkOrders })}
          />
          <StatTile
            id="average-profit"
            title={t(financeLabelKeys.term("averageProfitPerOrder"))}
            value={data.averages.profitFact === null ? null : moneyText(data.averages.profitFact, cur, locale)}
            second={`≈ ${t(financeLabelKeys.state("forecast"))}: ${forecastText(data.averages.profitForecast, cur, locale)}`}
            note={t("financeDashboard.kpi.averageProfitNote", { n: data.averages.profitFactOrders, m: data.averages.profitForecastOrders })}
          />
          <StatTile
            id="paid-not-shipped"
            title={t(financeLabelKeys.term("paidNotShipped"))}
            value={t("financeDashboard.kpi.ordersCount", { n: data.paidNotShipped.orders })}
            second={forecastText(data.paidNotShipped.amount, cur, locale)}
            note={t("financeDashboard.kpi.paidNotShippedNote")}
          />
        </div>

        <div className="ot-fa-main">
          <Card title={t(`financeDashboard.chart.title.${data.period.granularity}`)}>
            <Stack gap={2}>
              {chart.length > 0 && data.chart.some((p) => p.actual !== null || p.forecast !== null) ? (
                <ProfitChart buckets={chart} currency={cur} tableCaption={t("financeDashboard.chart.caption")} compareLabel={t(financeLabelKeys.compare(period.compare))} />
              ) : (
                <Text tone="subdued">{t("financeDashboard.chart.empty")}</Text>
              )}
              <Text variant="caption" tone="subdued">
                {t("financeDashboard.chart.note")}
              </Text>
            </Stack>
          </Card>
          <Card title={t("financeDashboard.breakdown.title")}>
            <Stack gap={2}>
              {breakdownRows.length > 0 ? <BreakdownBars rows={breakdownRows} currency={cur} total={f.netRevenue} /> : <Text tone="subdued">{t("financeDashboard.breakdown.empty")}</Text>}
              {missingRows.length > 0 ? (
                <ul className="ot-fa-attention">
                  {missingRows.map((b) => (
                    <li key={b.key}>{t("financeDashboard.breakdown.missing", { label: t(`financeDashboard.breakdown.${b.key}`), n: b.missingOrders })}</li>
                  ))}
                </ul>
              ) : null}
              <Text variant="caption" tone="subdued">
                {t("financeDashboard.breakdown.notDeducted", { produced: moneyText(f.produced, cur, locale), materials: moneyText(f.materials, cur, locale) })}
              </Text>
            </Stack>
          </Card>
        </div>

        <div className="ot-fa-split">
          <Card title={t("financeDashboard.pnlShort.title")} actions={<Link to={`${href("finance/pnl")}?period=${period.preset}${period.preset === "custom" ? `&from=${period.range.from}&to=${period.range.to}` : ""}&currency=${cur}`}>{t("financeDashboard.pnlShort.open")}</Link>}>
            <Disclosure summary={t("financeDashboard.pnlShort.title")} collapsedOnMobile>
              <ul className="ot-fa-pnl-list" data-testid="dashboard-pnl">
                {pnlRows.map((r) => (
                  <li key={r.key} className={r.key === "NR" || r.key === "GP" || r.key === "T" ? "is-total" : ""} data-line={r.key}>
                    <span>{t(financeLabelKeys.pnl(r.key as "T"))}</span>
                    <span className="ot-fa-pnl-list__value">{moneyText(r.value, cur, locale)}</span>
                  </li>
                ))}
                <li className="is-total" data-line="PR">
                  <span>{profitTitle}</span>
                  <span className="ot-fa-pnl-list__value">{moneyText(f.profitFact, cur, locale)}</span>
                  <span className="ot-fa-pnl-list__forecast">{forecastText(f.profitForecast, cur, locale)}</span>
                </li>
              </ul>
              {f.notCounted.orders > 0 ? (
                <Text variant="caption" tone="subdued">
                  {t("financeDashboard.kpi.notCounted", { n: f.notCounted.orders, amount: moneyText(f.notCounted.netRevenue, cur, locale) })}
                </Text>
              ) : null}
            </Disclosure>
          </Card>
          <Stack gap={4}>
            <Card title={t("financeDashboard.top.products")} actions={<Link to={analyticsHref("products")}>{t("financeDashboard.top.all")}</Link>}>
              <Disclosure summary={t("financeDashboard.top.products")} collapsedOnMobile>
                <RankList
                  testId="top-products"
                  locale={locale}
                  empty={t("financeDashboard.top.empty")}
                  items={data.topProducts.map((p) => ({ key: p.key, label: p.sku ? `${p.sku} · ${p.label}` : p.label, value: p.gross, currency: cur, percent: p.margin }))}
                />
                <Text variant="caption" tone="subdued">
                  {data.hiddenProducts > 0 ? t("financeDashboard.top.hidden", { n: data.hiddenProducts }) : t("financeDashboard.top.grossNote")}
                </Text>
              </Disclosure>
            </Card>
            <Card title={t("financeDashboard.top.countries")} actions={<Link to={analyticsHref("countries")}>{t("financeDashboard.top.all")}</Link>}>
              <Disclosure summary={t("financeDashboard.top.countries")} collapsedOnMobile>
                <RankList
                  testId="top-countries"
                  locale={locale}
                  empty={t("financeDashboard.top.empty")}
                  items={data.topCountries.map((c) => ({
                    key: c.country,
                    label: c.country === "??" ? t("financeDashboard.top.unknownCountry") : countryName(c.country, locale),
                    value: c.profitFact,
                    currency: cur,
                    percent: c.margin,
                    meta: `${t("financeDashboard.kpi.coverage", { n: c.factOrders, m: c.orders })} · ${forecastText(c.profitForecast, cur, locale)}`,
                  }))}
                />
                <Text variant="caption" tone="subdued">
                  {t("financeDashboard.top.unallocated", { amount: moneyText(data.periodItems, cur, locale) })}
                </Text>
              </Disclosure>
            </Card>
          </Stack>
        </div>
        <Text variant="caption" tone="subdued">
          {t("financeDashboard.page.ordersOfPeriodNote")}
        </Text>
      </Stack>
    </Page>
  );
}

/** «Рентабельність періоду: — (…)» — частка 0–89 % або причина без відсотка; ніколи не від'ємний відсоток (§2.6). */
function periodMarginGapText(t: ReturnType<typeof useT>, gap: PeriodMarginGap | null): string {
  if (gap?.kind === "share") return t("financeDashboard.kpi.periodMarginNone", { pct: String(gap.pct) });
  if (gap?.kind === "no_revenue") return t("financeDashboard.kpi.periodMarginNoRevenue");
  return t("financeDashboard.kpi.periodMarginPartial");
}

function Attention({ data }: { data: ReturnType<typeof useLoaderData<typeof loader>>["data"] }) {
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  const a = data.attention;
  const items: Array<{ key: string; text: string; to?: string }> = [];
  if (a.discrepancies > 0) items.push({ key: "discrepancies", text: t("financeDashboard.attention.discrepancies", { n: a.discrepancies, critical: a.criticalDiscrepancies }), to: href("finance/shipping") });
  if (a.payoutsPending > 0) items.push({ key: "payouts", text: t("financeDashboard.attention.payouts", { n: a.payoutsPending }), to: href("finance/partners") });
  // Закриття: «можна закрити» — лише для місяця, перевіреного чек-листом (те саме правило, що сторінка «Місяці»); інші
  // відкриті минулі місяці — «не закрито — перевірте чек-лист». Посилання — на сторінку саме цього місяця.
  for (const m of a.closableMonths) items.push({ key: `close-${m}`, text: t("financeDashboard.attention.closable", { month: formatMonth(m, locale) }), to: `${href("finance/periods")}?month=${m}` });
  for (const m of a.unclosedMonths) items.push({ key: `unclosed-${m}`, text: t("financeDashboard.attention.notClosed", { month: formatMonth(m, locale) }), to: `${href("finance/periods")}?month=${m}` });
  if (a.needsReview > 0) items.push({ key: "review", text: t("financeDashboard.attention.needsReview", { n: a.needsReview }), to: `${href("finance/orders")}?review=1` });
  for (const u of a.unconverted) items.push({ key: `rate-${u.currency}`, text: t("financeDashboard.attention.noRate", { amount: moneyText(u.amount, u.currency, locale), n: u.entries }), to: href("finance/rates") });
  if (a.unknownCostUnits > 0) items.push({ key: "cost", text: t("financeDashboard.attention.unknownCost", { n: a.unknownCostUnits }), to: href("finance/costs") });
  if (a.lateEntries > 0) items.push({ key: "late", text: t("financeDashboard.attention.late", { n: a.lateEntries }) });
  return (
    <Card title={t("financeDashboard.attention.title")}>
      {items.length === 0 ? (
        <Text tone="subdued">{t("financeDashboard.attention.none")}</Text>
      ) : (
        <ul className="ot-fa-attention" data-testid="dashboard-attention">
          {items.map((i) => (
            <li key={i.key}>
              <span aria-hidden="true">▲</span>
              {i.to ? <Link to={i.to}>{i.text}</Link> : <span>{i.text}</span>}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

export { RouteErrorBoundary as ErrorBoundary } from "~/components/route-error";
