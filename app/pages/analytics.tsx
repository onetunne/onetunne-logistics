/**
 * Етап 6, WP8: «Аналітика» бізнесу …/analytics (docs/stage6-design.md §12, §18.2) — вкладки `?tab=` profit / products /
 * countries / sales / returns / delivery / forecast / compare. Лише власник: finance.view + роль owner. Працівник із
 * warehouse.view → переадресація на аналітику складу (як пункт меню), інакше 403 (§12.1). Кожен сервіс ще раз перевіряє
 * requireFinance.
 *
 * Дві бази (підписано на кожній вкладці): «облік періоду» (записи за датою визнання — прибуток за відрізками, P&L) і
 * «замовлення періоду» (визнані в періоді, з усіма їхніми записами — товари, країни, середні). Продажі — за датою
 * замовлення. Кожне число — зі станом; відсутнє — «—» з причиною; прогноз — «≈». Обмеження логістики §7.7 — на вкладці.
 */
import { Link, redirect, useLoaderData, type LoaderFunctionArgs } from "react-router";
import { CompletenessBanner } from "~/components/finance/completeness-banner";
import { CurrencySwitch } from "~/components/finance/currency-switch";
import { formatDateRange, moneyText } from "~/components/finance/format-ui";
import { PeriodBar } from "~/components/finance/period-bar";
import { ProfitChart } from "~/components/finance/profit-chart";
import { AnalyticsStyles, RankList, StatTile, bucketLabels, forecastText } from "~/components/finance-analytics/ui";
import { useHref } from "~/components/shell";
import { can } from "~/domain/permissions";
import { useLocale, useT } from "~/i18n";
import { countryName, formatIsoDate, formatPercent } from "~/lib/format";
import { COMPARE_MODES, businessDate, type CompareMode, type DateRange } from "~/lib/periods";
import { completenessOf, deltaOf, markerOf, pnlFigures, str } from "~/modules/finance-analytics/views";
import { loadFinanceForecast } from "~/modules/finance-analytics/forecast.server";
import { FIXED_GROUPS, VARIABLE_GROUPS, comparePercentPoints } from "~/modules/finance-analytics/metrics";
import { loadAutomationStats, loadLogistics } from "~/modules/finance-analytics/operations.server";
import { loadPeriodOrders, loadProductRanking } from "~/modules/finance-analytics/orders.server";
import {
  ANALYTICS_TABS,
  analyticsPeriodOf,
  analyticsTabOf,
  compareTemplateOf,
  currencyOf,
  templateRanges,
  type AnalyticsTab,
} from "~/modules/finance-analytics/params";
import { isEmptyPart, summarizePart } from "~/modules/finance-analytics/pnl-part";
import { displayCurrenciesOf, loadPnlRange } from "~/modules/finance-analytics/pnl.server";
import { loadPaidNotShipped, loadSalesDynamics } from "~/modules/finance-analytics/sales.server";
import { canFinance } from "~/modules/finance/core/access.server";
import { financeLabelKeys } from "~/modules/finance/core/labels";
import { getFinanceSettings } from "~/modules/finance/core/settings.server";
import { returnMoneyStats, returnStats } from "~/modules/returns/stats.server";
import { getRequestContext } from "~/server/context.server";
import type { RequestContext } from "~/server/types";
import { Card, DataTable, EmptyState, Page, Stack, Tabs, Text } from "~/ui";

const fromMinorStr = (v: bigint | null) => str(v);

async function profitTab(ctx: RequestContext, period: ReturnType<typeof analyticsPeriodOf>, currency: string) {
  const pnl = await loadPnlRange(ctx, {
    ...period.range,
    currency,
    granularity: period.granularity,
  });
  const cmp = period.compareRange
    ? await loadPnlRange(ctx, {
        ...period.compareRange,
        currency,
        granularity: period.granularity,
      })
    : null;
  const rows = pnl.buckets.map((b, i) => {
    const s = summarizePart(b.part);
    const c = cmp?.buckets[i] ? summarizePart(cmp.buckets[i]!.part) : null;
    return {
      key: b.key,
      from: b.from,
      to: b.to,
      turnover: fromMinorStr(s.turnover),
      netRevenue: fromMinorStr(s.netRevenue),
      grossProfit: fromMinorStr(s.grossProfit.value),
      fact: fromMinorStr(s.profitFact),
      forecast: fromMinorStr(s.profitForecast),
      compare: c ? fromMinorStr(c.profitFact) : null,
      orders: s.coverage.orders,
      final: s.coverage.final,
    };
  });
  const completeness = completenessOf(pnl.total, {
    staleRates: pnl.staleRates,
    closedMonths: pnl.months.filter((m) => m.status === "closed").map((m) => m.month),
    profitLabel: pnl.profitLabel,
  });
  return {
    kind: "profit" as const,
    rows,
    figures: pnlFigures(pnl.total),
    completeness,
    marker: markerOf(completeness),
    profitLabel: pnl.profitLabel,
    includesTestOrders: pnl.includesTestOrders,
    months: pnl.months,
  };
}

/** Чи той самий діапазон (порівняння періоду з самим собою — заборонено, R9-33). */
const sameRange = (a: DateRange, b: DateRange) => a.from === b.from && a.to === b.to;

/**
 * Вкладка «Порівняння» (§12.2). База — шаблон або «Порівняти з» PeriodBar (типово попередній період); немає бази
 * («Без порівняння») або база збігається з поточним періодом — `noBase` (EmptyState), НІКОЛИ не порівняння періоду з
 * самим собою (усі Δ = 0 читалися б як «без змін», R9-33). «Валовий прибуток» / «Валова маржа» — рядок звіту P&L
 * GP = NR + F (та сама база, що рядки «Чиста виручка» й «Собівартість» поруч, R9-34), не показник плитки «за N з M».
 */
async function compareTab(ctx: RequestContext, current: DateRange, base: DateRange | null, currency: string) {
  if (base === null || sameRange(current, base)) {
    return { kind: "compare" as const, current, base: null, rows: [], baseComplete: false, empty: false, noBase: true };
  }
  const [a, b, oa, ob] = await Promise.all([
    loadPnlRange(ctx, { ...current, currency, granularity: "month" }),
    loadPnlRange(ctx, { ...base, currency, granularity: "month" }),
    loadPeriodOrders(ctx, { ...current, currency }),
    loadPeriodOrders(ctx, { ...base, currency }),
  ]);
  const fa = pnlFigures(a.total);
  const fb = pnlFigures(b.total);
  const complete = b.total.coverage.incomplete === 0 && b.total.unconverted.length === 0;
  const money = (key: string, x: string | null, y: string | null) => ({
    key,
    kind: "money" as const,
    current: x,
    base: y,
    ...deltaOf(x, y, complete),
  });
  const pct = (key: string, x: string | null, y: string | null) => ({
    key,
    kind: "percent" as const,
    current: x,
    base: y,
    delta: comparePercentPoints(x, y),
    deltaPct: null,
  });
  const rows = [
    money("turnover", fa.turnover, fb.turnover),
    money("netRevenue", fa.netRevenue, fb.netRevenue),
    money("refunds", fa.refunds, fb.refunds),
    money("cogs", fa.cogs, fb.cogs),
    money("grossProfit", fa.grossProfitLine.value, fb.grossProfitLine.value),
    pct("grossMargin", fa.grossProfitLine.margin, fb.grossProfitLine.margin),
    money("profitFact", fa.profitFact, fb.profitFact),
    money("profitForecast", fa.profitForecast, fb.profitForecast),
    pct("orderMargin", fa.orderMargin.fact, fb.orderMargin.fact),
    money("averageCheck", str(oa.averageCheck.fact), str(ob.averageCheck.fact)),
    money("averageProfit", str(oa.averageOrderProfit.fact), str(ob.averageOrderProfit.fact)),
    {
      key: "orders",
      kind: "count" as const,
      current: String(oa.orders),
      base: String(ob.orders),
      delta: String(oa.orders - ob.orders),
      deltaPct: ob.orders > 0 ? formatCountPct(oa.orders, ob.orders) : null,
    },
  ];
  // Порожня база / обидва періоди без жодного запису й замовлення — «Немає даних», а не таблиця нулів.
  const empty = isEmptyPart(a.total) && isEmptyPart(b.total) && oa.orders === 0 && ob.orders === 0;
  return {
    kind: "compare" as const,
    current,
    base: base as DateRange | null,
    rows,
    baseComplete: complete,
    empty,
    noBase: false,
  };
}

function formatCountPct(a: number, b: number): string {
  const tenths = Math.round(((a - b) * 1000) / b);
  return `${tenths < 0 ? "-" : ""}${Math.floor(Math.abs(tenths) / 10)}.${Math.abs(tenths) % 10}`;
}

export async function loader({ request }: LoaderFunctionArgs) {
  const ctx = await getRequestContext(request);
  if (!canFinance(ctx.actor, "view")) {
    if (can(ctx.actor, "warehouse.view")) throw redirect(`${ctx.basePath}/warehouse/analytics`);
    throw new Response("Forbidden", { status: 403 });
  }
  const sp = new URL(request.url).searchParams;
  const tab = analyticsTabOf(sp);
  const today = businessDate(ctx.now());
  const period = analyticsPeriodOf(sp, today, {
    preset: "last30",
    // «Порівняння» без шаблону — типово попередній період (§12.1, R9-33), як «Прибуток».
    compare: tab === "profit" || tab === "compare" ? "previous" : "none",
  });
  const { value: settings } = await getFinanceSettings(ctx);
  const display = displayCurrenciesOf(settings);
  const currency = currencyOf(sp, display, settings.reportingCurrency);
  const head = {
    demo: ctx.mode === "demo",
    tab,
    today,
    currency,
    displayCurrencies: display,
    period: {
      preset: period.preset,
      range: period.range,
      granularity: period.granularity,
      compare: period.compare,
    },
    compareRange: period.compareRange,
  };
  switch (tab) {
    case "profit":
      return { ...head, profit: await profitTab(ctx, period, currency) };
    case "products": {
      const by = sp.get("by") === "product" ? "product" : "variant";
      const showIncomplete = sp.get("incomplete") === "1";
      const r = await loadProductRanking(ctx, {
        ...period.range,
        currency,
        by,
        showIncomplete,
        top: 10,
      });
      const view = (x: (typeof r.rows)[number]) => ({
        key: x.key,
        netRevenue: str(x.netRevenue),
        cogs: str(x.cogs),
        gross: str(x.gross),
        margin: x.margin,
        allocated: str(x.allocatedCosts),
        after: str(x.grossAfterAllocation),
        marginAfter: x.marginAfterAllocation,
        complete: x.complete,
        orders: x.orders,
      });
      const label = (key: string) => {
        if (key === "__others__")
          return {
            title: null as string | null,
            sku: null as string | null,
            others: true,
          };
        const l = r.by === "product" ? Object.values(r.labels).find((v) => v.productId === key) : r.labels[key];
        return {
          title: r.by === "product" ? (l?.productTitle ?? null) : [l?.productTitle, l?.variantTitle].filter(Boolean).join(" · ") || null,
          sku: r.by === "product" ? null : (l?.sku ?? null),
          others: false,
        };
      };
      const group = (rows: typeof r.models) =>
        rows.map((g) => ({
          key: g.key,
          netRevenue: str(g.netRevenue),
          gross: str(g.gross),
          margin: g.margin,
          lines: g.lines,
        }));
      const collections = Object.fromEntries(Object.values(r.labels).flatMap((l) => l.collections.map((c) => [c.id, c.title])));
      return {
        ...head,
        products: {
          by,
          showIncomplete,
          rows: r.rows.map((x) => ({ ...view(x), ...label(x.key) })),
          others: r.others ? { ...view(r.others), ...label("__others__") } : null,
          hidden: r.hidden.map((x) => ({ ...view(x), ...label(x.key) })),
          unallocated: str(r.unallocatedCosts),
          unconvertedOrders: r.unconvertedOrders,
          models: group(r.models),
          colors: group(r.colors),
          collections: group(r.collections).map((g) => ({
            ...g,
            title: collections[g.key] ?? null,
          })),
        },
      };
    }
    case "countries": {
      const [orders, pnl] = await Promise.all([
        loadPeriodOrders(ctx, { ...period.range, currency }),
        loadPnlRange(ctx, { ...period.range, currency, granularity: "month" }),
      ]);
      return {
        ...head,
        countries: {
          rows: orders.countries.map((c) => ({
            ...c,
            turnover: str(c.turnover),
            averageCheck: str(c.averageCheck),
            profitFact: str(c.profitFact),
            profitForecast: str(c.profitForecast),
            averageShipping: str(c.averageShipping),
          })),
          unallocated: str(summarizePart(pnl.total).periodItems),
          averageCheck: {
            fact: str(orders.averageCheck.fact),
            factOrders: orders.averageCheck.factOrders,
            withEstimates: str(orders.averageCheck.withEstimates),
            orders: orders.averageCheck.orders,
          },
          averageProfit: {
            fact: str(orders.averageOrderProfit.fact),
            factOrders: orders.averageOrderProfit.factOrders,
            forecast: str(orders.averageOrderProfit.forecast),
            forecastOrders: orders.averageOrderProfit.forecastOrders,
          },
        },
      };
    }
    case "sales": {
      const [s, c, auto] = await Promise.all([
        loadSalesDynamics(ctx, {
          ...period.range,
          granularity: period.granularity,
          currency,
        }),
        period.compareRange
          ? loadSalesDynamics(ctx, {
              ...period.compareRange,
              granularity: period.granularity,
              currency,
            })
          : Promise.resolve(null),
        loadAutomationStats(ctx, period.range),
      ]);
      return {
        ...head,
        sales: {
          rows: s.buckets.map((b, i) => ({
            key: b.key,
            from: b.from,
            orders: b.orders,
            units: b.units,
            netSales: str(b.netSales),
            unrecognized: str(b.unrecognizedNetSales),
            withSales: b.ordersWithSales,
            averageCheck: str(b.averageCheck),
            compare: c?.buckets[i] ? str(c.buckets[i]!.netSales) : null,
          })),
          totals: {
            ...s.totals,
            netSales: str(s.totals.netSales),
            unrecognizedNetSales: str(s.totals.unrecognizedNetSales),
            averageCheck: str(s.totals.averageCheck),
          },
          compareTotals: c
            ? {
                orders: c.totals.orders,
                netSales: str(c.totals.netSales),
                ...deltaOf(str(s.totals.netSales), str(c.totals.netSales)),
              }
            : null,
          best: s.best,
          worst: s.worst,
          unconverted: s.unconverted,
          includesTestOrders: s.includesTestOrders,
          automation: auto,
        },
      };
    }
    case "returns": {
      const [stats, money] = await Promise.all([returnStats(ctx, { range: period.range }), returnMoneyStats(ctx, { range: period.range, currency })]);
      return { ...head, returns: { stats, money } };
    }
    case "delivery": {
      const l = await loadLogistics(ctx, { ...period.range, currency });
      return { ...head, delivery: l };
    }
    case "forecast": {
      const [f, paid] = await Promise.all([loadFinanceForecast(ctx, { currency, asOf: today }), loadPaidNotShipped(ctx, { currency })]);
      const r = f.result;
      return {
        ...head,
        forecast: {
          status: r.status,
          window: f.window,
          month: r.nextMonth.month,
          historyDays: f.inputs.historyDays,
          recognizedOrders: f.inputs.recognizedOrders,
          currentMonthRevenue: str(r.currentMonthRevenue),
          revenue: str(r.nextMonth.revenue),
          variable: VARIABLE_GROUPS.map((g) => ({
            key: g,
            value: str(r.nextMonth.variable[g]),
          })),
          fixed: FIXED_GROUPS.map((g) => ({
            key: g,
            value: str(r.nextMonth.fixed[g]),
          })),
          totalCosts: str(r.nextMonth.totalCosts),
          profit: str(r.nextMonth.profit),
          missing: r.nextMonth.missing,
          unconverted: f.unconverted,
          paid: { orders: paid.orders, amount: str(paid.amount) },
        },
      };
    }
    case "compare": {
      const template = compareTemplateOf(sp);
      // Без шаблону — період і «Порівняти з» панелі періоду; база ніколи не підставляється поточним періодом.
      const ranges: { current: DateRange; base: DateRange | null } =
        template && template !== "custom" ? templateRanges(template, today) : { current: period.range, base: period.compareRange };
      return {
        ...head,
        template: template ?? "custom",
        compare: await compareTab(ctx, ranges.current, ranges.base, currency),
      };
    }
  }
}

type Data = ReturnType<typeof useLoaderData<typeof loader>>;

/** Режими «Порівняти з» на вкладці «Порівняння» (S5c): лише ті, що дають базу (§12.2, R9-33). */
const COMPARE_TAB_MODES: readonly CompareMode[] = COMPARE_MODES.filter((m) => m !== "none");

export default function AnalyticsPage() {
  const d = useLoaderData<typeof loader>();
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  const keep = (tab: AnalyticsTab) =>
    `${href("analytics")}?tab=${tab}&period=${d.period.preset}${d.period.preset === "custom" ? `&from=${d.period.range.from}&to=${d.period.range.to}` : ""}&currency=${d.currency}`;
  return (
    <Page title={t("analytics.page.title")} subtitle={t("analytics.page.subtitle")}>
      <AnalyticsStyles />
      <Stack gap={4}>
        <Tabs
          ariaLabel={t("analytics.page.tabs")}
          selected={d.tab}
          preventScrollReset={false}
          items={ANALYTICS_TABS.map((k) => ({
            key: k,
            label: t(`analytics.tab.${k}`),
            href: keep(k),
          }))}
        />
        {d.demo ? (
          <Text variant="body-sm" tone="subdued">
            {t(financeLabelKeys.notice("demo"))}
          </Text>
        ) : null}
        {d.tab !== "forecast" && (d.tab !== "compare" || !("template" in d) || d.template === "custom") ? (
          <Card>
            <Stack gap={2}>
              <PeriodBar
                preset={d.period.preset}
                range={d.period.range}
                granularity={d.period.granularity}
                compare={d.period.compare}
                allowCustom
                showGranularity={d.tab === "profit" || d.tab === "sales"}
                showCompare={d.tab === "profit" || d.tab === "sales" || d.tab === "compare"}
                // «Порівняння» без бази не має сенсу — «Без порівняння» тут не пропонується (S5c, P4b запит 3); застаріле
                // compare=none лишається вибраним і показує порожній стан «Немає періоду порівняння».
                compareModes={d.tab === "compare" ? COMPARE_TAB_MODES : COMPARE_MODES}
                extra={<CurrencySwitch current={d.currency} options={d.displayCurrencies} showLabel />}
              />
              <Text variant="body-sm" tone="subdued">
                {`${formatDateRange(d.period.range, locale)} · ${t(`analytics.basis.${d.tab}`)}`}
              </Text>
            </Stack>
          </Card>
        ) : null}
        <section data-testid={`analytics-tab-${d.tab}`}>
          <TabBody d={d} />
        </section>
      </Stack>
    </Page>
  );
}

function TabBody({ d }: { d: Data }) {
  if ("profit" in d && d.profit) return <ProfitTab d={d} p={d.profit} />;
  if ("products" in d && d.products) return <ProductsTab d={d} p={d.products} />;
  if ("countries" in d && d.countries) return <CountriesTab d={d} c={d.countries} />;
  if ("sales" in d && d.sales) return <SalesTab d={d} s={d.sales} />;
  if ("returns" in d && d.returns) return <ReturnsTab d={d} r={d.returns} />;
  if ("delivery" in d && d.delivery) return <DeliveryTab d={d} l={d.delivery} />;
  if ("forecast" in d && d.forecast) return <ForecastTab d={d} f={d.forecast} />;
  if ("compare" in d && d.compare) return <CompareTab d={d} c={d.compare} />;
  return null;
}

type Of<K extends string> = Extract<Data, Record<K, unknown>>[K & keyof Extract<Data, Record<K, unknown>>];

function ProfitTab({ d, p }: { d: Data; p: NonNullable<Of<"profit">> }) {
  const t = useT();
  const locale = useLocale();
  const cur = d.currency;
  const buckets = p.rows.map((r) => {
    const l = bucketLabels(r.key, d.period.granularity, t, locale, r.from);
    return {
      key: r.key,
      label: l.label,
      axisLabel: l.axisLabel,
      actual: r.fact,
      forecast: r.forecast,
      ...(d.compareRange ? { compare: r.compare } : {}),
    };
  });
  const any = p.rows.some((r) => r.fact !== null || r.forecast !== null);
  return (
    <Stack gap={4}>
      <CompletenessBanner completeness={p.completeness} marker={p.marker} profitLabel={p.profitLabel} includesTestOrders={p.includesTestOrders} demo={false} />
      <Card title={t(`analytics.profit.title.${d.period.granularity}`)}>
        {any ? (
          <ProfitChart
            buckets={buckets}
            currency={cur}
            tableCaption={t("analytics.profit.caption")}
            compareLabel={t(financeLabelKeys.compare(d.period.compare))}
          />
        ) : (
          <Text tone="subdued">{t("analytics.empty")}</Text>
        )}
      </Card>
      <Card title={t("analytics.profit.tableTitle")} padded={false}>
        <DataTable
          caption={t("analytics.profit.tableTitle")}
          rows={p.rows}
          rowKey={(r) => r.key}
          emptyState={<EmptyState title={t("analytics.empty")} />}
          columns={[
            {
              key: "bucket",
              header: t("analytics.col.bucket"),
              primary: true,
              render: (r) => bucketLabels(r.key, d.period.granularity, t, locale, r.from).label,
            },
            {
              key: "turnover",
              header: t(financeLabelKeys.term("turnover")),
              align: "end",
              render: (r) => moneyText(r.turnover, cur, locale),
            },
            {
              key: "nr",
              header: t(financeLabelKeys.term("netRevenue")),
              align: "end",
              render: (r) => moneyText(r.netRevenue, cur, locale),
            },
            {
              key: "gp",
              header: t(financeLabelKeys.term("grossProfit")),
              align: "end",
              render: (r) => moneyText(r.grossProfit, cur, locale),
            },
            {
              key: "fact",
              header: t(financeLabelKeys.state("actual")),
              align: "end",
              render: (r) => moneyText(r.fact, cur, locale),
            },
            {
              key: "forecast",
              header: `≈ ${t(financeLabelKeys.state("forecast"))}`,
              align: "end",
              render: (r) => forecastText(r.forecast, cur, locale),
            },
            ...(d.compareRange
              ? [
                  {
                    key: "compare",
                    header: t(financeLabelKeys.compare(d.period.compare)),
                    align: "end" as const,
                    render: (r: (typeof p.rows)[number]) => moneyText(r.compare, cur, locale),
                  },
                ]
              : []),
            {
              key: "coverage",
              header: t("analytics.col.coverage"),
              align: "end",
              render: (r) => t("analytics.coverage", { n: r.final, m: r.orders }),
            },
          ]}
        />
      </Card>
    </Stack>
  );
}

function ProductsTab({ d, p }: { d: Data; p: NonNullable<Of<"products">> }) {
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  const cur = d.currency;
  const base = `${href("analytics")}?tab=products&period=${d.period.preset}${d.period.preset === "custom" ? `&from=${d.period.range.from}&to=${d.period.range.to}` : ""}&currency=${cur}`;
  type Row = (typeof p.rows)[number];
  const name = (r: Row) => (r.others ? t("analytics.products.others") : r.sku ? `${r.sku} · ${r.title ?? ""}` : (r.title ?? r.key.slice(0, 8)));
  const rows: Row[] = [...p.rows, ...(p.others ? [p.others] : [])];
  const groupTable = (
    title: string,
    items: Array<{
      key: string;
      netRevenue: string | null;
      gross: string | null;
      margin: string | null;
      lines: number;
      title?: string | null;
    }>,
    none: string,
    testId: string,
  ) => (
    <Card title={title}>
      <RankList
        testId={testId}
        locale={locale}
        empty={t("analytics.empty")}
        items={items.map((g) => ({
          key: g.key,
          label: g.key === "__none__" ? none : (g.title ?? g.key),
          value: g.gross,
          currency: cur,
          percent: g.margin,
          meta: `${t(financeLabelKeys.term("netRevenue"))}: ${moneyText(g.netRevenue, cur, locale)}`,
        }))}
      />
    </Card>
  );
  return (
    <Stack gap={4}>
      <Card>
        <Stack direction="horizontal" gap={3} wrap>
          <Link to={`${base}&by=variant${p.showIncomplete ? "&incomplete=1" : ""}`} aria-current={p.by === "variant" ? "page" : undefined}>
            {t("analytics.products.byVariant")}
          </Link>
          <Link to={`${base}&by=product${p.showIncomplete ? "&incomplete=1" : ""}`} aria-current={p.by === "product" ? "page" : undefined}>
            {t("analytics.products.byProduct")}
          </Link>
          <Link to={`${base}&by=${p.by}${p.showIncomplete ? "" : "&incomplete=1"}`}>
            {t(p.showIncomplete ? "analytics.products.hideIncomplete" : "analytics.products.showIncomplete")}
          </Link>
        </Stack>
      </Card>
      <Card title={t("analytics.products.title")} padded={false}>
        <DataTable
          caption={t("analytics.products.title")}
          rows={rows}
          rowKey={(r) => r.key}
          emptyState={<EmptyState title={t("analytics.empty")} />}
          columns={[
            {
              key: "name",
              header: t("analytics.col.product"),
              primary: true,
              render: (r) => `${name(r)}${r.complete ? "" : ` · ${t("analytics.products.incomplete")}`}`,
            },
            {
              key: "nr",
              header: t(financeLabelKeys.term("netRevenue")),
              align: "end",
              render: (r) => moneyText(r.netRevenue, cur, locale),
            },
            {
              key: "cogs",
              header: t(financeLabelKeys.term("cogs")),
              align: "end",
              render: (r) => moneyText(r.cogs, cur, locale),
            },
            {
              key: "gross",
              header: t(financeLabelKeys.term("grossProfit")),
              align: "end",
              render: (r) => moneyText(r.gross, cur, locale),
            },
            {
              key: "margin",
              header: t(financeLabelKeys.term("margin")),
              align: "end",
              render: (r) => formatPercent(r.margin, locale),
            },
            {
              key: "after",
              header: t("analytics.products.afterAllocation"),
              align: "end",
              render: (r) => `${moneyText(r.after, cur, locale)} · ${formatPercent(r.marginAfter, locale)}`,
            },
            {
              key: "orders",
              header: t("analytics.col.orders"),
              align: "end",
              hideOnMobile: true,
              render: (r) => String(r.orders),
            },
          ]}
        />
        <div style={{ padding: "12px 16px" }}>
          <Stack gap={1}>
            <Text variant="caption" tone="subdued">
              {t("analytics.products.allocationNote")}
            </Text>
            {p.hidden.length > 0 && !p.showIncomplete ? (
              <Text variant="caption" tone="subdued">
                {t("analytics.products.hiddenNote", { n: p.hidden.length })}
              </Text>
            ) : null}
            {p.unconvertedOrders > 0 ? (
              <Text variant="caption" tone="subdued">
                {t("analytics.unconvertedOrders", { n: p.unconvertedOrders })}
              </Text>
            ) : null}
            {p.unallocated !== "0.00" ? (
              <Text variant="caption" tone="subdued">
                {t("analytics.products.unallocated", {
                  amount: moneyText(p.unallocated, cur, locale),
                })}
              </Text>
            ) : null}
          </Stack>
        </div>
      </Card>
      <div className="ot-fa-split">
        {groupTable(t("analytics.products.models"), p.models, t("analytics.products.noModel"), "models")}
        {groupTable(t("analytics.products.colors"), p.colors, t("analytics.products.noColor"), "colors")}
      </div>
      {groupTable(t("analytics.products.collections"), p.collections, t("analytics.products.noCollection"), "collections")}
      <Text variant="caption" tone="subdued">
        {t("analytics.products.groupsNote")}
      </Text>
    </Stack>
  );
}

function CountriesTab({ d, c }: { d: Data; c: NonNullable<Of<"countries">> }) {
  const t = useT();
  const locale = useLocale();
  const cur = d.currency;
  return (
    <Stack gap={4}>
      <div className="ot-fa-kpis">
        <StatTile
          id="avg-check"
          title={t(financeLabelKeys.term("averageOrderValue"))}
          value={c.averageCheck.fact === null ? null : moneyText(c.averageCheck.fact, cur, locale)}
          second={`${t("analytics.withEstimates")}: ${forecastText(c.averageCheck.withEstimates, cur, locale)}`}
          note={t("analytics.coverage", {
            n: c.averageCheck.factOrders,
            m: c.averageCheck.orders,
          })}
        />
        <StatTile
          id="avg-profit"
          title={t(financeLabelKeys.term("averageProfitPerOrder"))}
          value={c.averageProfit.fact === null ? null : moneyText(c.averageProfit.fact, cur, locale)}
          second={`≈ ${t(financeLabelKeys.state("forecast"))}: ${forecastText(c.averageProfit.forecast, cur, locale)}`}
          note={t("analytics.averageProfitNote", {
            n: c.averageProfit.factOrders,
            m: c.averageProfit.forecastOrders,
          })}
        />
      </div>
      <Card title={t("analytics.countries.title")} padded={false}>
        <DataTable
          caption={t("analytics.countries.title")}
          rows={c.rows}
          rowKey={(r) => r.country}
          emptyState={<EmptyState title={t("analytics.empty")} />}
          columns={[
            {
              key: "country",
              header: t("analytics.col.country"),
              primary: true,
              render: (r) => (r.country === "??" ? t("analytics.countries.unknown") : countryName(r.country, locale)),
            },
            {
              key: "fact",
              header: t(financeLabelKeys.state("actual")),
              align: "end",
              render: (r) => moneyText(r.profitFact, cur, locale),
            },
            {
              key: "forecast",
              header: `≈ ${t(financeLabelKeys.state("forecast"))}`,
              align: "end",
              render: (r) => forecastText(r.profitForecast, cur, locale),
            },
            {
              key: "orders",
              header: t("analytics.col.orders"),
              align: "end",
              render: (r) => t("analytics.coverage", { n: r.factOrders, m: r.orders }),
            },
            {
              key: "turnover",
              header: t(financeLabelKeys.term("turnover")),
              align: "end",
              render: (r) => moneyText(r.turnover, cur, locale),
            },
            {
              key: "avg",
              header: t(financeLabelKeys.term("averageOrderValue")),
              align: "end",
              hideOnMobile: true,
              render: (r) => moneyText(r.averageCheck, cur, locale),
            },
            {
              key: "ship",
              header: t("analytics.countries.averageShipping"),
              align: "end",
              hideOnMobile: true,
              render: (r) => moneyText(r.averageShipping, cur, locale),
            },
            {
              key: "margin",
              header: t(financeLabelKeys.term("margin")),
              align: "end",
              render: (r) => formatPercent(r.margin, locale),
            },
          ]}
        />
        <div style={{ padding: "12px 16px" }}>
          <Text variant="caption" tone="subdued">
            {t("analytics.countries.unallocated", {
              amount: moneyText(c.unallocated, cur, locale),
            })}
          </Text>
        </div>
      </Card>
    </Stack>
  );
}

function SalesTab({ d, s }: { d: Data; s: NonNullable<Of<"sales">> }) {
  const t = useT();
  const locale = useLocale();
  const cur = d.currency;
  const buckets = s.rows.map((r) => {
    const l = bucketLabels(r.key, d.period.granularity, t, locale, r.from);
    return {
      key: r.key,
      label: l.label,
      axisLabel: l.axisLabel,
      actual: r.netSales,
      forecast: null,
      ...(d.compareRange ? { compare: r.compare } : {}),
    };
  });
  const a = s.automation;
  return (
    <Stack gap={4}>
      <div className="ot-fa-kpis">
        <StatTile
          id="sales-total"
          title={t("analytics.sales.netSales")}
          value={moneyText(s.totals.netSales, cur, locale)}
          second={t("analytics.sales.unrecognized", {
            amount: moneyText(s.totals.unrecognizedNetSales, cur, locale),
          })}
          note={
            s.compareTotals
              ? `${t("analytics.delta")}: ${moneyText(s.compareTotals.delta, cur, locale)} · ${formatPercent(s.compareTotals.deltaPct, locale)}`
              : null
          }
        />
        <StatTile
          id="sales-orders"
          title={t("analytics.sales.orders")}
          value={String(s.totals.orders)}
          second={t("analytics.sales.units", { n: s.totals.units })}
        />
        <StatTile
          id="sales-avg"
          title={t(financeLabelKeys.term("averageOrderValue"))}
          value={s.totals.averageCheck === null ? null : moneyText(s.totals.averageCheck, cur, locale)}
          note={t("analytics.sales.withSales", {
            n: s.totals.ordersWithSales,
            m: s.totals.orders,
          })}
        />
        <StatTile
          id="sales-best"
          title={t("analytics.sales.bestWorst")}
          value={s.best ? bucketLabels(s.best, d.period.granularity, t, locale).label : null}
          second={
            s.worst
              ? t("analytics.sales.worst", {
                  bucket: bucketLabels(s.worst, d.period.granularity, t, locale).label,
                })
              : null
          }
        />
      </div>
      <Card title={t("analytics.sales.chartTitle")}>
        {s.rows.some((r) => r.orders > 0) ? (
          <ProfitChart
            buckets={buckets}
            currency={cur}
            tableCaption={t("analytics.sales.chartTitle")}
            compareLabel={t(financeLabelKeys.compare(d.period.compare))}
          />
        ) : (
          <Text tone="subdued">{t("analytics.empty")}</Text>
        )}
        <Text variant="caption" tone="subdued">
          {t("analytics.sales.note")}
          {s.unconverted > 0 ? ` ${t("analytics.sales.unconverted", { n: s.unconverted })}` : ""}
          {s.includesTestOrders ? ` ${t(financeLabelKeys.notice("testOrdersIncluded"))}` : ""}
        </Text>
      </Card>
      <Card title={t("analytics.automation.title")}>
        <div className="ot-fa-kpis" data-testid="automation">
          <StatTile
            id="auto-fixes"
            title={t("analytics.automation.autoFixes")}
            value={formatPercent(a.autoFixesPct, locale)}
            note={t("analytics.coverage", { n: a.withAutoFixes, m: a.orders })}
          />
          <StatTile
            id="auto-no-manual"
            title={t("analytics.automation.noManual")}
            value={formatPercent(a.withoutManualPct, locale)}
            note={t("analytics.coverage", {
              n: a.withoutManualChanges,
              m: a.withWaybill,
            })}
          />
          <StatTile
            id="auto-issues"
            title={t("analytics.automation.issuesPer100")}
            value={a.issuesPer100 === null ? null : a.issuesPer100.replace(".", locale === "uk" ? "," : ".")}
            note={t("analytics.automation.issues", { n: a.issues })}
          />
        </div>
      </Card>
    </Stack>
  );
}

function ReturnsTab({ d, r }: { d: Data; r: NonNullable<Of<"returns">> }) {
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  const s = r.stats;
  const m = r.money;
  return (
    <Stack gap={4}>
      <div className="ot-fa-kpis">
        <StatTile
          id="return-rate"
          title={t("analytics.returns.rate")}
          value={formatPercent(s.rate.percent, locale)}
          note={t("analytics.returns.rateNote", {
            n: s.rate.returned,
            m: s.rate.known,
            all: s.rate.recognized,
          })}
        />
        <StatTile
          id="return-cases"
          title={t("analytics.returns.cases")}
          value={String(s.cases)}
          second={t("analytics.returns.units", {
            n: s.units.total,
            restocked: s.units.restocked,
            damaged: s.units.damaged,
          })}
        />
        <StatTile
          id="return-refunds"
          title={t("analytics.returns.refunds")}
          value={moneyText(m.refunds.total, m.currency, locale)}
          note={m.refunds.unconverted.length ? t("analytics.unconverted") : null}
        />
        <StatTile
          id="return-costs"
          title={t("analytics.returns.costs")}
          value={moneyText(m.returnCosts.total, m.currency, locale)}
          second={`${t("analytics.returns.cogsReturn")}: ${moneyText(m.cogsReturn.total, m.currency, locale)}`}
        />
      </div>
      <div className="ot-fa-split">
        <Card title={t("analytics.returns.byReason")}>
          <RankList
            locale={locale}
            empty={t("analytics.empty")}
            items={s.byReason.map((x) => ({
              key: x.key,
              label: t(`returns.reason.${x.key}`),
              value: null,
              currency: d.currency,
              meta: t("analytics.returns.casesUnits", {
                cases: x.cases,
                units: x.units,
              }),
            }))}
          />
        </Card>
        <Card title={t("analytics.returns.byProduct")}>
          <RankList
            locale={locale}
            empty={t("analytics.empty")}
            items={s.byProduct.slice(0, 10).map((x) => ({
              key: x.key,
              label: x.label ?? t("analytics.products.noModel"),
              value: null,
              currency: d.currency,
              meta: t("analytics.returns.casesUnits", {
                cases: x.cases,
                units: x.units,
              }),
            }))}
          />
        </Card>
      </div>
      <Text variant="caption" tone="subdued">
        <Link to={`${href("returns")}?tab=stats&period=${d.period.preset}`}>{t("analytics.returns.open")}</Link>
      </Text>
    </Stack>
  );
}

function DeliveryTab({ d, l }: { d: Data; l: NonNullable<Of<"delivery">> }) {
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  const st = l.stats.stats;
  const costBy = new Map(st.byCountry.map((c) => [c.country, c]));
  const countries = [...new Set([...st.byCountry.map((c) => c.country), ...l.byCountry.map((c) => c.country)])].sort();
  const rows = countries.map((c) => ({
    country: c,
    cost: costBy.get(c) ?? null,
    ops: l.byCountry.find((x) => x.country === c) ?? null,
  }));
  return (
    <Stack gap={4}>
      <Card>
        <Text variant="body-sm">{t("analytics.delivery.limitations")}</Text>
      </Card>
      <div className="ot-fa-kpis">
        <StatTile
          id="ship-avg"
          title={t("analytics.delivery.averageCost")}
          value={moneyText(st.averageCost, st.currency, locale)}
          note={t("analytics.delivery.waybills", {
            n: st.withActual,
            m: st.waybills,
          })}
        />
        <StatTile
          id="ship-delivered"
          title={t("analytics.delivery.delivered")}
          value={formatPercent(l.totals.deliveredPct, locale)}
          note={t("analytics.delivery.tracked", { n: l.totals.tracked })}
        />
        <StatTile
          id="ship-problems"
          title={t("analytics.delivery.problems")}
          value={formatPercent(l.totals.problemPct, locale)}
          second={t("analytics.delivery.lostReturned", {
            lost: l.totals.lost,
            returned: l.totals.carrierReturned,
          })}
        />
        <StatTile
          id="ship-days"
          title={t("analytics.delivery.days")}
          value={
            l.totals.averageDays === null
              ? null
              : t("analytics.delivery.daysValue", {
                  avg: l.totals.averageDays.replace(".", locale === "uk" ? "," : "."),
                  median: (l.totals.medianDays ?? "—").replace(".", locale === "uk" ? "," : "."),
                })
          }
          note={
            l.totals.customsDelayDays === null
              ? null
              : t("analytics.delivery.customs", {
                  days: l.totals.customsDelayDays.replace(".", locale === "uk" ? "," : "."),
                  n: l.totals.customsShipments,
                })
          }
        />
      </div>
      <Card title={t("analytics.delivery.byCountry")} padded={false}>
        <DataTable
          caption={t("analytics.delivery.byCountry")}
          rows={rows}
          rowKey={(r) => r.country}
          emptyState={<EmptyState title={t("analytics.empty")} />}
          columns={[
            {
              key: "country",
              header: t("analytics.col.country"),
              primary: true,
              render: (r) => (r.country === "??" ? t("analytics.countries.unknown") : countryName(r.country, locale)),
            },
            {
              key: "waybills",
              header: t("analytics.delivery.colWaybills"),
              align: "end",
              render: (r) => String(r.cost?.waybills ?? 0),
            },
            {
              key: "avg",
              header: t("analytics.delivery.averageCost"),
              align: "end",
              render: (r) => moneyText(r.cost?.averageCost ?? null, st.currency, locale),
            },
            {
              key: "forecast",
              header: t("analytics.delivery.averageForecast"),
              align: "end",
              hideOnMobile: true,
              render: (r) => forecastText(r.cost?.averageForecast ?? null, st.currency, locale),
            },
            {
              key: "delivered",
              header: t("analytics.delivery.delivered"),
              align: "end",
              render: (r) => formatPercent(r.ops?.deliveredPct ?? null, locale),
            },
            {
              key: "problems",
              header: t("analytics.delivery.problems"),
              align: "end",
              hideOnMobile: true,
              render: (r) => formatPercent(r.ops?.problemPct ?? null, locale),
            },
            {
              key: "lost",
              header: t("analytics.delivery.colLostReturned"),
              align: "end",
              hideOnMobile: true,
              render: (r) => `${r.ops?.lost ?? 0} / ${r.ops?.carrierReturned ?? 0}`,
            },
            {
              key: "days",
              header: t("analytics.delivery.days"),
              align: "end",
              hideOnMobile: true,
              render: (r) => (r.ops?.averageDays ? `${r.ops.averageDays} / ${r.ops.medianDays ?? "—"}` : "—"),
            },
          ]}
        />
      </Card>
      <Text variant="caption" tone="subdued">
        <Link to={`${href("finance/shipping")}?period=${d.period.preset}&currency=${d.currency}`}>{t("analytics.delivery.open")}</Link>
      </Text>
    </Stack>
  );
}

function ForecastTab({ d, f }: { d: Data; f: NonNullable<Of<"forecast">> }) {
  const t = useT();
  const locale = useLocale();
  const cur = d.currency;
  if (f.status !== "ok") {
    return (
      <Card title={t("analytics.forecast.title")}>
        <Stack gap={2}>
          <Text>
            {t("analytics.forecast.insufficient", {
              days: f.historyDays,
              orders: f.recognizedOrders,
            })}
          </Text>
          <Text variant="body-sm" tone="subdued">
            {t("analytics.forecast.paid", {
              n: f.paid.orders,
              amount: forecastText(f.paid.amount, cur, locale),
            })}
          </Text>
        </Stack>
      </Card>
    );
  }
  const range = `${formatIsoDate(f.window.from, locale)}–${formatIsoDate(f.window.to, locale)}`;
  return (
    <Stack gap={4}>
      <Card>
        <Text variant="body-sm">{t("analytics.forecast.method", { range })}</Text>
      </Card>
      <div className="ot-fa-kpis">
        <StatTile
          id="fc-current"
          title={t("analytics.forecast.currentMonth")}
          value={forecastText(f.currentMonthRevenue, cur, locale)}
          note={t(financeLabelKeys.notice("forecastNotFact"))}
        />
        <StatTile
          id="fc-revenue"
          title={t("analytics.forecast.nextRevenue")}
          value={forecastText(f.revenue, cur, locale)}
          note={t(financeLabelKeys.notice("forecastNotFact"))}
        />
        <StatTile id="fc-costs" title={t("analytics.forecast.totalCosts")} value={f.totalCosts === null ? null : forecastText(f.totalCosts, cur, locale)} />
        <StatTile
          id="fc-profit"
          title={t(financeLabelKeys.term("forecastProfit"))}
          value={f.profit === null ? null : forecastText(f.profit, cur, locale)}
          note={
            f.profit === null
              ? t("analytics.forecast.profitImpossible", {
                  list: f.missing.map((k) => t(`analytics.forecast.group.${k}`)).join(", "),
                })
              : null
          }
        />
      </div>
      <Card title={t("analytics.forecast.categories")} padded={false}>
        <DataTable
          caption={t("analytics.forecast.categories")}
          rows={[...f.variable.map((x) => ({ ...x, type: "variable" })), ...f.fixed.map((x) => ({ ...x, type: "fixed" }))]}
          rowKey={(r) => r.key}
          columns={[
            {
              key: "group",
              header: t("analytics.forecast.group.title"),
              primary: true,
              render: (r) => t(`analytics.forecast.group.${r.key}`),
            },
            {
              key: "type",
              header: t("analytics.forecast.type"),
              render: (r) => t(r.type === "variable" ? "analytics.forecast.variable" : "analytics.forecast.fixed"),
            },
            {
              key: "value",
              header: t("analytics.forecast.value"),
              align: "end",
              render: (r) => (r.value === null ? t("analytics.forecast.none") : forecastText(r.value, cur, locale)),
            },
          ]}
        />
      </Card>
      <Text variant="body-sm" tone="subdued">
        {t("analytics.forecast.paid", {
          n: f.paid.orders,
          amount: forecastText(f.paid.amount, cur, locale),
        })}
      </Text>
    </Stack>
  );
}

function CompareTab({ d, c }: { d: Data; c: NonNullable<Of<"compare">> }) {
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  const template = "template" in d ? d.template : "custom";
  const link = (tpl: string) => `${href("analytics")}?tab=compare&template=${tpl}&currency=${d.currency}`;
  // «Свій період» — панель періоду з «Порівняти з» (без шаблону; типово попередній період).
  const customLink = `${href("analytics")}?tab=compare&period=${d.period.preset}${d.period.preset === "custom" ? `&from=${d.period.range.from}&to=${d.period.range.to}` : ""}&compare=${d.period.compare === "none" ? "previous" : d.period.compare}&currency=${d.currency}`;
  const fmt = (kind: string, v: string | null) =>
    kind === "money" ? moneyText(v, d.currency, locale) : kind === "percent" ? formatPercent(v, locale) : (v ?? "—");
  return (
    <Stack gap={4}>
      <Card>
        <Stack direction="horizontal" gap={3} wrap>
          {(["monthVsPrevious", "monthVsLastYear", "ytdVsLastYear"] as const).map((k) => (
            <Link key={k} to={link(k)} aria-current={template === k ? "page" : undefined}>
              {t(`analytics.compare.template.${k}`)}
            </Link>
          ))}
          <Link to={customLink} aria-current={template === "custom" ? "page" : undefined}>
            {t("analytics.compare.template.custom")}
          </Link>
        </Stack>
        {c.base ? (
          <Text variant="body-sm" tone="subdued">
            {t("analytics.compare.ranges", {
              current: formatDateRange(c.current, locale),
              base: formatDateRange(c.base, locale),
            })}
          </Text>
        ) : null}
      </Card>
      {c.noBase || !c.base ? (
        <div data-testid="analytics-compare-no-base">
          <EmptyState title={t("analytics.compare.noBase")} description={t("analytics.compare.noBaseHelp")} />
        </div>
      ) : c.empty ? (
        <EmptyState title={t("analytics.empty")} />
      ) : (
        <Card title={t("analytics.compare.title")} padded={false}>
          <DataTable
            caption={t("analytics.compare.title")}
            rows={c.rows}
            rowKey={(r) => r.key}
            columns={[
              {
                key: "metric",
                header: t("analytics.compare.metric"),
                primary: true,
                render: (r) => t(`analytics.compare.row.${r.key}`),
              },
              {
                key: "current",
                header: t("analytics.compare.current"),
                align: "end",
                render: (r) => fmt(r.kind, r.current),
              },
              {
                key: "base",
                header: t("analytics.compare.base"),
                align: "end",
                render: (r) => fmt(r.kind, r.base),
              },
              {
                key: "delta",
                header: t("analytics.delta"),
                align: "end",
                render: (r) =>
                  r.kind === "percent"
                    ? r.delta === null
                      ? "—"
                      : `${r.delta.replace(".", locale === "uk" ? "," : ".")} ${t("analytics.compare.pp")}`
                    : fmt(r.kind, r.delta),
              },
              {
                key: "deltaPct",
                header: t("analytics.deltaPct"),
                align: "end",
                render: (r) => formatPercent(r.deltaPct, locale),
              },
            ]}
          />
          <div style={{ padding: "12px 16px" }}>
            <Text variant="caption" tone="subdued">
              {c.baseComplete ? t("analytics.compare.note") : t("analytics.compare.baseIncomplete")} {t("analytics.compare.grossLineNote")}
            </Text>
          </div>
        </Card>
      )}
    </Stack>
  );
}

export { RouteErrorBoundary as ErrorBoundary } from "~/components/route-error";
