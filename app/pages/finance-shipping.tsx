/**
 * Етап 6, WP5: «Фінанси → Доставка» (docs/stage6-design.md §7.7, §18.2). Маршрут …/finance/shipping (app/routes.ts).
 * Доступ (§14.2): loader — finance.view + роль owner (інакше 403 без переадресації), action — finance.manage + роль owner
 * (Origin сторінок перевіряє React Router); кожен сервіс ще раз перевіряє requireFinance.
 *
 * Показники (одиниця — накладна): середня вартість відправлення «на основі N з M накладних», середня фактична доставка
 * на замовлення й «без накладної», прогноз vs факт (Σ, Δ, середнє |Δ %|, понад поріг, за основою, найбільші), сплачено
 * покупцями vs фактично, незіставлені рядки періоду (завжди видно), повернення / зберігання / мито окремо, таблиця за
 * країнами (середня, за кг, прогноз, різниця, сплатили покупці, днів у дорозі — лише відправлення застосунку), рахунки,
 * відкриті розбіжності доставки, чесні обмеження робочого режиму. Порожня база — «Немає даних». Прогноз ніколи не
 * підмішується у факт; відсутнє — «—», ніколи 0.
 */
import { Link, useLoaderData, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import { CurrencySwitch } from "~/components/finance/currency-switch";
import { FinanceTabs } from "~/components/finance/finance-tabs";
import { KpiTile } from "~/components/finance/kpi-tile";
import { MoneyValue } from "~/components/finance/money-value";
import { PeriodBar } from "~/components/finance/period-bar";
import { useHref } from "~/components/shell";
import type { DiscrepancyCode } from "~/domain/finance";
import { useLocale, useT, type TFunction } from "~/i18n";
import type { Locale } from "~/i18n/types";
import { countryName, formatDecimal, formatIsoDate, formatMoney } from "~/lib/format";
import { businessDate } from "~/lib/periods";
import { requireFinanceOr403 } from "~/modules/finance/core/access.server";
import { listDiscrepancies } from "~/modules/finance/core/discrepancies.server";
import { financeLabelKeys } from "~/modules/finance/core/labels";
import { getFinanceSettings } from "~/modules/finance/core/settings.server";
import { listCarrierInvoices } from "~/modules/finance-import/invoices.server";
import { isShippingDiscrepancy } from "~/modules/finance-import/discrepancy-actions";
import { orderFinancePeriodOf } from "~/modules/order-finance/list-params";
import { loadShippingStatistics } from "~/modules/shipping-costs/stats.server";
import { getRequestContext } from "~/server/context.server";
import { Badge, Banner, Button, Card, DataTable, EmptyState, Grid, Page, Stack, Text } from "~/ui";


export async function loader({ request }: LoaderFunctionArgs) {
  const ctx = await getRequestContext(request);
  requireFinanceOr403(ctx, "view");
  const sp = new URL(request.url).searchParams;
  const today = businessDate(ctx.now());
  const { preset, range } = orderFinancePeriodOf(sp, today);
  const { value: settings } = await getFinanceSettings(ctx);
  const currencies = [...new Set([settings.reportingCurrency, ...settings.displayCurrencies])];
  const currencyParam = (sp.get("currency") ?? "").toUpperCase();
  const currency = currencies.includes(currencyParam) ? currencyParam : settings.reportingCurrency;
  const [page, invoices, discrepancies] = await Promise.all([
    loadShippingStatistics(ctx, { from: range.from, to: range.to, currency }),
    listCarrierInvoices(ctx, { status: "all", limit: 30 }),
    listDiscrepancies(ctx, { status: "open", limit: 500 }),
  ]);
  const shipping = discrepancies
    .filter((d) => isShippingDiscrepancy(d.type))
    .slice(0, 50)
    .map((d) => ({ id: d.id, type: d.type as DiscrepancyCode, severity: d.severity, invoiceId: typeof (d.details as Record<string, unknown>).invoiceId === "string" ? ((d.details as Record<string, unknown>).invoiceId as string) : null, createdAt: d.createdAt }));
  return { demo: ctx.mode === "demo", preset, range, currency, currencies, page, invoices, discrepancies: shipping };
}

/** Сторінка показників дій не має (дії — на сторінках імпорту й рахунку); доступ — як у ядра. */
export async function action({ request }: ActionFunctionArgs) {
  const ctx = await getRequestContext(request);
  requireFinanceOr403(ctx, "manage");
  return { ok: false as const, error: "error.generic" };
}

type Data = ReturnType<typeof useLoaderData<typeof loader>>;
interface SectionProps {
  data: Data;
  t: TFunction;
  locale: Locale;
}

const money = (amount: string | null, currency: string) => (amount === null ? null : { amount, currency });

export default function FinanceShippingPage() {
  const data = useLoaderData<typeof loader>();
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  const s = data.page.stats;
  return (
    <Page
      title={t(financeLabelKeys.tab("shipping"))}
      subtitle={t("financeShipping.page.subtitle")}
      primaryAction={
        <Button to={href("/finance/shipping/import")} variant="primary">
          {t("financeShipping.page.import")}
        </Button>
      }
    >
      <Stack gap={4}>
        <FinanceTabs current="shipping" />
        {data.demo ? <Banner tone="info">{t(financeLabelKeys.notice("demo"))}</Banner> : null}
        <Card>
          <Stack gap={3}>
            <PeriodBar preset={data.preset} range={data.range} granularity="month" compare="none" allowCustom extra={<CurrencySwitch current={data.currency} options={data.currencies} showLabel />} />
            <Text variant="body-sm" tone="subdued">
              {t("financeShipping.page.period", { from: formatIsoDate(data.range.from, locale), to: formatIsoDate(data.range.to, locale) })}
            </Text>
            {data.demo ? (
              <Stack direction="horizontal" gap={2}>
                <Button to={href("/finance/shipping/sample?format=csv")} reloadDocument variant="secondary" size="sm">
                  {t("financeShipping.page.sampleCsv")}
                </Button>
                <Button to={href("/finance/shipping/sample?format=xlsx")} reloadDocument variant="secondary" size="sm">
                  {t("financeShipping.page.sampleXlsx")}
                </Button>
              </Stack>
            ) : null}
          </Stack>
        </Card>
        {data.page.limitations.noAppShipments ? <Banner tone="info">{t("financeShipping.page.limitations")}</Banner> : null}
        {data.page.unconverted > 0 ? <Banner tone="warning">{t("financeShipping.kpi.unconverted", { n: data.page.unconverted })}</Banner> : null}
        <Kpis data={data} t={t} locale={locale} />
        {s.waybills === 0 ? (
          <Card>
            <EmptyState title={t("financeShipping.page.empty")} />
          </Card>
        ) : (
          <>
            <Extras data={data} t={t} locale={locale} />
            <Countries data={data} t={t} locale={locale} />
            <ForecastVsActual data={data} t={t} locale={locale} />
          </>
        )}
        <Invoices data={data} t={t} locale={locale} />
        <Discrepancies data={data} t={t} locale={locale} />
        <Text variant="body-sm" tone="subdued">
          {t("financeShipping.page.formatNote")}
        </Text>
      </Stack>
    </Page>
  );
}

function Kpis({ data, t, locale }: SectionProps) {
  const s = data.page.stats;
  const c = data.currency;
  const fva = s.forecastVsActual;
  const pva = data.page.paidVsActual;
  return (
    <Grid columns={{ xs: 1, md: 2, lg: 3 }} gap={3}>
      <KpiTile
        id="ship-average"
        title={t("financeShipping.kpi.average")}
        value={money(s.averageCost, c)}
        marker={s.withActual === 0 ? "incomplete" : s.withActual < s.waybills ? "with_forecast" : "complete"}
        coverage={{ n: s.withActual, m: s.waybills, kind: "waybills" }}
        note={t("financeShipping.kpi.averageNote")}
      />
      <KpiTile
        id="ship-per-order"
        title={t("financeShipping.kpi.perOrder")}
        value={money(data.page.perOrder.average, c)}
        marker={data.page.perOrder.ordersWithActual === 0 ? "incomplete" : data.page.perOrder.ordersWithActual < data.page.perOrder.recognizedOrders ? "with_forecast" : "complete"}
        note={t("financeShipping.kpi.perOrderNote", { n: data.page.perOrder.ordersWithActual, m: data.page.perOrder.recognizedOrders, none: data.page.perOrder.withoutWaybill })}
      />
      <KpiTile
        id="ship-fva"
        title={t("financeShipping.kpi.forecastVsActual")}
        value={fva.count > 0 ? money(fva.actual, c) : null}
        forecast={fva.count > 0 ? money(fva.forecast, c) : null}
        marker={fva.count > 0 ? "with_forecast" : "incomplete"}
        note={fva.count > 0 ? t("financeShipping.kpi.forecastVsActualNote", { n: fva.count, pct: fva.meanAbsDeltaPct === null ? "—" : formatDecimal(Number(fva.meanAbsDeltaPct), locale, { maximumFractionDigits: 1, minimumFractionDigits: 1 }) }) : null}
      />
      <KpiTile
        id="ship-paid"
        title={t("financeShipping.kpi.paidVsActual")}
        value={pva ? money(pva.difference, c) : null}
        marker={pva ? "complete" : "incomplete"}
        note={pva ? `${t("financeShipping.kpi.paidVsActualNote", { n: pva.orders })}${pva.difference.startsWith("-") ? ` · ${t("financeShipping.kpi.lossy")}` : ""}` : null}
      />
      <KpiTile
        id="ship-unallocated"
        title={t("financeShipping.kpi.unallocated")}
        // Без жодного імпортованого документа «0,00» було б вигаданим — «Немає даних».
        value={data.invoices.length === 0 && data.page.unallocated.entries === 0 ? null : money(data.page.unallocated.amount, c)}
        marker={data.invoices.length === 0 && data.page.unallocated.entries === 0 ? "incomplete" : "complete"}
        note={data.invoices.length === 0 && data.page.unallocated.entries === 0 ? null : t("financeShipping.kpi.unallocatedNote", { n: data.page.unallocated.entries })}
      />
    </Grid>
  );
}

function Extras({ data, t, locale }: SectionProps) {
  const s = data.page.stats;
  const c = data.currency;
  return (
    <Card title={t("financeShipping.section.extra")}>
      <Stack gap={3}>
      <Grid columns={{ xs: 1, md: 3 }} gap={3}>
        {(
          [
            ["financeShipping.section.returns", s.returns],
            ["financeShipping.section.storage", s.storage],
            ["financeShipping.section.duty", s.customsDuty],
          ] as const
        ).map(([key, amount]) => (
          <Stack key={key} gap={1}>
            <Text variant="body-sm" tone="subdued">
              {t(key)}
            </Text>
            <MoneyValue value={{ amount, currency: c }} />
          </Stack>
        ))}
      </Grid>
      {s.creditOnly.waybills > 0 ? (
        // Накладні лише з кредитом (нарахування в іншому документі / періоді) — не «від'ємна вартість відправлення» (R4-17).
        <Text variant="body-sm" tone="subdued">
          {t("financeShipping.kpi.creditOnly", { n: s.creditOnly.waybills, amount: formatMoney(s.creditOnly.amount, c, locale) })}
        </Text>
      ) : null}
      </Stack>
    </Card>
  );
}

function Countries({ data, t, locale }: SectionProps) {
  const c = data.currency;
  const rows = data.page.stats.byCountry;
  const m = (v: string | null) => (v === null ? "—" : formatMoney(v, c, locale));
  return (
    <Card title={t("financeShipping.section.countries")}>
      <Stack gap={2}>
      <Text variant="body-sm" tone="subdued">
        {t("financeShipping.countries.note")}
      </Text>
      <DataTable
        caption={t("financeShipping.section.countries")}
        rows={rows}
        rowKey={(r) => r.country}
        columns={[
          { key: "country", header: t("financeShipping.col.country"), primary: true, render: (r) => (r.country === "—" ? "—" : countryName(r.country, locale)) },
          { key: "waybills", header: t("financeShipping.col.waybills"), align: "end", render: (r) => String(r.waybills) },
          { key: "with", header: t("financeShipping.col.withActual"), align: "end", render: (r) => String(r.withActual) },
          { key: "avg", header: t("financeShipping.col.average"), align: "end", render: (r) => m(r.averageCost) },
          { key: "kg", header: t("financeShipping.col.perKg"), align: "end", render: (r) => m(r.perKg) },
          { key: "fc", header: t("financeShipping.col.forecast"), align: "end", render: (r) => (r.averageForecast === null ? "—" : `≈ ${m(r.averageForecast)}`) },
          // Різниця — лише за накладними з І прогнозом, І фактом (R4-10); у дужках — їхня кількість.
          { key: "diff", header: t("financeShipping.col.difference"), align: "end", render: (r) => (r.difference === null ? "—" : t("financeShipping.col.differenceValue", { amount: m(r.difference), n: r.comparable })) },
          { key: "paid", header: t("financeShipping.col.paid"), align: "end", hideOnMobile: true, render: (r) => m(r.averagePaid) },
          { key: "days", header: t("financeShipping.col.days"), align: "end", hideOnMobile: true, render: (r) => (r.averageDeliveryDays === null ? "—" : formatDecimal(Number(r.averageDeliveryDays), locale, { maximumFractionDigits: 1 })) },
        ]}
      />
      </Stack>
    </Card>
  );
}

function ForecastVsActual({ data, t, locale }: SectionProps) {
  const f = data.page.stats.forecastVsActual;
  const c = data.currency;
  const m = (v: string) => formatMoney(v, c, locale);
  const href = useHref();
  if (f.count === 0) {
    return (
      <Card title={t("financeShipping.section.fva")}>
        <Text tone="subdued">{t("financeShipping.fva.empty")}</Text>
      </Card>
    );
  }
  const bases = Object.entries(f.byBasis) as Array<[string, { count: number; delta: string }]>;
  return (
    <Card title={t("financeShipping.section.fva")}>
      <Stack gap={3}>
        <Text>{t("financeShipping.fva.totals", { forecast: `≈ ${m(f.forecast)}`, actual: m(f.actual), delta: m(f.delta) })}</Text>
        <Text variant="body-sm" tone="subdued">
          {t("financeShipping.fva.over", { n: f.overThreshold, m: f.count })}
        </Text>
        <Text variant="heading-sm">{t("financeShipping.fva.byBasis")}</Text>
        <DataTable
          caption={t("financeShipping.fva.byBasis")}
          rows={bases}
          rowKey={([k]) => k}
          columns={[
            { key: "basis", header: t("financeShipping.col.basis"), primary: true, render: ([k]) => t(`financeShipping.basis.${k}`) },
            { key: "count", header: t("financeShipping.col.count"), align: "end", render: ([, v]) => String(v.count) },
            { key: "delta", header: t("financeShipping.col.delta"), align: "end", render: ([, v]) => m(v.delta) },
          ]}
        />
        <Text variant="heading-sm">{t("financeShipping.fva.largest")}</Text>
        <DataTable
          caption={t("financeShipping.fva.largest")}
          rows={f.largest}
          rowKey={(r) => r.key}
          columns={[
            { key: "order", header: t("financeShipping.col.order"), primary: true, render: (r) => (r.orderNumber ? <Link to={href(`/finance/orders?q=${encodeURIComponent(r.orderNumber)}`)}>{r.orderNumber}</Link> : "—") },
            { key: "basis", header: t("financeShipping.col.basis"), render: (r) => t(`financeShipping.basis.${r.basis}`) },
            { key: "fc", header: t("financeShipping.col.forecast"), align: "end", render: (r) => `≈ ${m(r.forecast)}` },
            { key: "actual", header: t("financeShipping.col.actual"), align: "end", render: (r) => m(r.actual) },
            { key: "delta", header: t("financeShipping.col.delta"), align: "end", render: (r) => m(r.delta) },
          ]}
        />
      </Stack>
    </Card>
  );
}

function Invoices({ data, t, locale }: SectionProps) {
  const href = useHref();
  return (
    <Card title={t("financeShipping.section.invoices")}>
      {data.invoices.length === 0 ? (
        <EmptyState title={t("financeShipping.invoices.empty")} />
      ) : (
        <DataTable
          caption={t("financeShipping.section.invoices")}
          rows={data.invoices}
          rowKey={(r) => r.id}
          rowHref={(r) => href(`/finance/shipping/invoices/${r.id}`)}
          columns={[
            { key: "number", header: t("financeShipping.col.number"), primary: true, render: (r) => r.invoiceNumber },
            { key: "kind", header: t("financeShipping.col.kind"), render: (r) => `${t(`financeShipping.kind.${r.documentKind}`)} · ${t(`financeShipping.carrier.${r.carrierCode}`)}` },
            { key: "date", header: t("financeShipping.col.date"), render: (r) => (r.invoiceDate ? formatIsoDate(r.invoiceDate, locale) : "—") },
            { key: "lines", header: `${t("financeShipping.col.matched")} / ${t("financeShipping.col.lines")}`, align: "end", render: (r) => `${r.matchedCount} / ${r.rowCount}` },
            { key: "total", header: t("financeShipping.col.total"), align: "end", render: (r) => Object.entries(r.totalsByCurrency).map(([cur, a]) => formatMoney(a, cur, locale)).join(" · ") || (r.controlTotal && r.currency ? formatMoney(r.controlTotal, r.currency, locale) : "—") },
            { key: "open", header: t("financeShipping.col.open"), align: "end", render: (r) => (r.openDiscrepancies > 0 ? <Badge tone="warning">{String(r.openDiscrepancies)}</Badge> : "0") },
            {
              key: "status",
              header: t("financeShipping.col.status"),
              render: (r) => (
                <Stack direction="horizontal" gap={1}>
                  <Badge tone={r.status === "active" ? "success" : "neutral"}>{t(`financeShipping.invoiceStatus.${r.status}`)}</Badge>
                  {r.status === "active" ? <Badge tone={r.posting ? "info" : "neutral"}>{t(r.posting ? "financeShipping.posting" : "financeShipping.notPosting")}</Badge> : null}
                </Stack>
              ),
            },
          ]}
        />
      )}
    </Card>
  );
}

function Discrepancies({ data, t, locale }: SectionProps) {
  const href = useHref();
  return (
    <Card title={t("financeShipping.section.discrepancies")}>
      {data.discrepancies.length === 0 ? (
        <Text tone="subdued">{t("financeShipping.discrepancies.empty")}</Text>
      ) : (
        <DataTable
          caption={t("financeShipping.section.discrepancies")}
          rows={data.discrepancies}
          rowKey={(r) => r.id}
          columns={[
            { key: "type", header: t("financeShipping.col.status"), primary: true, render: (r) => <Badge tone={r.severity === "critical" ? "critical" : "warning"}>{t(financeLabelKeys.discrepancy(r.type))}</Badge> },
            { key: "date", header: t("financeShipping.col.date"), render: (r) => formatIsoDate(businessDate(new Date(r.createdAt)), locale) },
            { key: "link", header: "", render: (r) => (r.invoiceId ? <Link to={href(`/finance/shipping/invoices/${r.invoiceId}`)}>{t("financeShipping.discrepancies.open")}</Link> : "—") },
          ]}
        />
      )}
    </Card>
  );
}

export { RouteErrorBoundary as ErrorBoundary } from "~/components/route-error";
