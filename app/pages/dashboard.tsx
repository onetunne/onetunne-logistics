import type { ReactNode } from "react";
import {
  Form,
  Link,
  useActionData,
  useLoaderData,
  useNavigation,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from "react-router";
import type { ActionResult } from "~/components/action-banner";
import { ActionBanner } from "~/components/action-banner";
import { useCan, useHref } from "~/components/shell";
import { ShipmentStatusBadge, TestBadge } from "~/components/status-badge";
import { insertSimulatedOrder } from "~/db/seed/seed.server";
import { can, requirePermission } from "~/domain/permissions";
import { useLocale, useT, type Locale } from "~/i18n";
import { formatDateTime, formatNumber } from "~/lib/format";
import { logger } from "~/lib/logger.server";
import { countOpenIssues, countOrdersByStatus, listShipments, loadOrderRow } from "~/modules/orders/repository.server";
import { listOrderIdsByStatus, validateOrders } from "~/modules/orders/workflow.server";
import { countPackingQueue } from "~/modules/packing/queue.server";
import { countProductionDue } from "~/modules/production/queries.server";
import { businessDate } from "~/modules/warehouse/dates";
import { loadAlertSummary } from "~/modules/warehouse/stock.server";
import { loadRecommendationSummary } from "~/modules/warehouse-analytics/queries.server";
import { displayVariantTitle } from "~/modules/warehouse/constants";
import { getSetting, loadSettings, updateSetting } from "~/modules/settings/settings.server";
import { processPaidOrder } from "~/modules/shipments/waybill.server";
import { KpiTile } from "~/components/finance/kpi-tile";
import { loadHomeFinanceWidget, type HomeFinanceWidget } from "~/modules/finance-analytics/dashboard.server";
import { financeFieldOrNull } from "~/modules/finance/core/access.server";
import { financeLabelKeys } from "~/modules/finance/core/labels";
import { formatDateRange } from "~/components/finance/format-ui";
import { telegramStatus } from "~/modules/telegram/setup.server";
import {
  buildAttentionTiles,
  countShipmentAttention,
  loadShopifySyncStatus,
  type AttentionTile,
} from "~/modules/dashboard/attention.server";
import { loadTrackingOutage, NO_TRACKING_OUTAGE } from "~/modules/monitoring/tracking-outage.server";
import { canManageBackups } from "~/modules/backup/access.server";
import { loadBackupStatus } from "~/modules/backup/status.server";
import { loadLaunchReadiness } from "~/modules/launch-readiness/readiness.server";
import { ReadinessReminder } from "~/components/launch-readiness";
import { getRequestContext } from "~/server/context.server";
import { formString, toActionError } from "~/server/http.server";
import type { RequestContext } from "~/server/types";
import {
  Badge,
  Banner,
  Button,
  Card,
  ConfirmSubmitButton,
  DataTable,
  EmptyState,
  Grid,
  InlineCode,
  KeyValueList,
  Page,
  Stack,
  Text,
} from "~/ui";

/** Скільки замовлень validateOrders() перевіряє за один запуск (див. slice у workflow.server.ts). */
const BULK_VALIDATE_LIMIT = 200;
/** «Готові найближчим часом» — партії з плановою готовністю в найближчі N днів. */
const PRODUCTION_DUE_SOON_DAYS = 7;
/** Порядок видів попереджень складу на головній (найважливіші спершу). */
const ALERT_KIND_ORDER = ["negative_on_hand", "oversold", "out_of_stock", "low_stock"] as const;

/**
 * Головна (мобільна насамперед): «Потребує уваги» (плитки-лічильники → відфільтровані списки), смуга «Синхронізація»,
 * далі — останні накладні, склад, фінанси (лише власник), автоматизація одним рядком.
 */
export async function loader({ request }: LoaderFunctionArgs) {
  const ctx = await getRequestContext(request);
  const canViewOrders = can(ctx.actor, "orders.view");
  const canBulk = can(ctx.actor, "orders.bulk");
  const canViewProblems = can(ctx.actor, "problems.view");
  // Етап 5 на головній — лише за дозволами: склад/виробництво — warehouse.view, черга пакування — packing.perform.
  const canViewWarehouse = can(ctx.actor, "warehouse.view");
  const canPack = can(ctx.actor, "packing.perform");
  // Ризики закінчення й рекомендації нових партій — для того, хто планує виробництво (production.manage), з переглядом
  // складу (посилання веде на «Аналітику складу»). Лише кількості позицій і одиниць, без собівартості.
  const canPlanBatches = canViewWarehouse && can(ctx.actor, "production.manage");
  const now = ctx.now();
  const today = businessDate(now);
  // Збій опитування відстеження перевізника (те саме правило, що в детекторі): плитки відправлень рахують «без руху»
  // станом на початок збою, а головна показує одне повідомлення на перевізника. Без перевізників з відстеженням (демо)
  // — без запитів.
  const trackingOutage = canViewOrders || canViewProblems ? await loadTrackingOutage(ctx) : NO_TRACKING_OUTAGE;

  // Етап 6, WP8 (§18.3): віджет фінансів — лише власник (finance.view + роль owner); працівнику `finance: null` і жодної
  // фінансової розмітки (сервіс віджета навіть не викликається).
  const [counts, problemCounts, shipmentAttention, shipmentRows, automation, stockAlerts, production, packingQueue, recommendations, shopify, finance] =
    await Promise.all([
      canViewOrders || canBulk ? countOrdersByStatus(ctx.db) : null,
      canViewProblems ? countOpenIssues(ctx.db) : null,
      canViewOrders ? countShipmentAttention(ctx.db, now, trackingOutage) : null,
      canViewOrders ? listShipments(ctx.db, { limit: 5 }) : null,
      getSetting(ctx.db, "automation"),
      canViewWarehouse ? loadAlertSummary(ctx.db, 3) : null,
      canViewWarehouse ? countProductionDue(ctx.db, today, PRODUCTION_DUE_SOON_DAYS) : null,
      canPack ? countPackingQueue(ctx.db) : null,
      canPlanBatches ? loadRecommendationSummary(ctx.db, today) : null,
      // Демо не має магазину Shopify — запиту немає, смуга показує «Демо».
      ctx.mode === "production" ? loadShopifySyncStatus(ctx.db) : null,
      financeFieldOrNull(ctx, () => loadHomeFinanceWidget(ctx)),
    ]);
  const carrier = ctx.carriers.getDefault();
  // Етап 8: фактичний стан бота (один запит; без адреси вебхука, імені бота й кодів помилок — їх бачить лише власник на
  // сторінці «Telegram»).
  const telegram = await telegramStatus(ctx);
  // Нагадування про резервну копію бази — лише власнику (той, хто може її завантажити): один запит за індексом журналу.
  const backup = canManageBackups(ctx.actor) ? await loadBackupStatus(ctx.db, { now }) : null;
  // «Готовність до запуску» — лише власнику в робочій версії (у демо — лише вкладка в «Налаштуваннях»): скільки пунктів
  // ще потребують його даних і скільки чекають API Nova Post. Лише читання бази. Це нагадування, а не робота: збій
  // підрахунку не ламає «Головну» (лише запис у журнал; помилку логер маскує).
  const readiness =
    ctx.mode === "production" && ctx.actor.role === "owner" && can(ctx.actor, "settings.manage")
      ? await loadLaunchReadiness(ctx).catch((error: unknown) => {
          logger.warn("dashboard.readiness_failed", { error });
          return null;
        })
      : null;

  return {
    mode: ctx.mode,
    /** Момент відповіді сервера — основа відносного часу «5 хв тому» (однаково на сервері й у браузері). */
    now: now.toISOString(),
    finance,
    telegram: { tokenConfigured: telegram.tokenConfigured, connected: telegram.connected },
    /** Лише власнику: копії бази не було або вона старша за remindAfterDays днів. */
    backupReminder: backup?.stale ? { lastDownloadAt: backup.lastDownloadAt, days: backup.daysSince, remindAfterDays: backup.remindAfterDays } : null,
    /** Лише власнику (робоча версія): залишились пункти «Готовності до запуску». */
    readinessReminder:
      readiness && (readiness.counts.todo > 0 || readiness.counts.api > 0) ? { todo: readiness.counts.todo, api: readiness.counts.api } : null,
    attention: buildAttentionTiles({
      orderCounts: counts && canViewOrders ? counts : null,
      problemOrders: problemCounts ? problemCounts.orders : null,
      shipments: shipmentAttention,
    }),
    paidCount: counts && canBulk ? counts.paid : null,
    /** Поточні збої відстеження: перевізник (код і назва) і початок збою (ISO). */
    trackingOutages: [...trackingOutage.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([code, sinceMs]) => ({ code, name: ctx.carriers.get(code)?.displayName ?? code, since: new Date(sinceMs).toISOString() })),
    sync: {
      shopify: shopify
        ? { demo: false as const, connected: shopify.connected, lastWebhookAt: shopify.lastWebhookAt, productsSyncedAt: shopify.productsSyncedAt }
        : { demo: ctx.mode === "demo", connected: false, lastWebhookAt: null, productsSyncedAt: null },
      lastTrackedAt: shipmentAttention?.lastTrackedAt ?? null,
    },
    shipments:
      shipmentRows?.map((r) => ({
        id: r.shipment.id,
        orderId: r.shipment.orderId,
        orderNumber: r.orderNumber,
        waybillNumber: r.shipment.waybillNumber,
        reference: r.shipment.carrierReference,
        mode: r.shipment.mode,
        status: r.shipment.status,
        createdAt: r.shipment.createdAt,
      })) ?? null,
    automation: { mode: automation.mode, globalPause: automation.globalPause },
    warehouse:
      stockAlerts || production || packingQueue !== null || recommendations
        ? {
            alerts: stockAlerts
              ? {
                  total: stockAlerts.total,
                  byKind: stockAlerts.byKind,
                  materials: stockAlerts.materials,
                  top: stockAlerts.top.map((a) => ({
                    id: a.id,
                    kind: a.kind,
                    stockItemId: a.stockItemId,
                    title: a.title,
                    variantTitle: displayVariantTitle(a.variantTitle),
                    sku: a.sku,
                  })),
                }
              : null,
            production,
            packingQueue,
            recommendations,
          }
        : null,
    carrier: carrier
      ? { code: carrier.code, displayName: carrier.displayName, mode: carrier.mode, canCreateShipment: carrier.capabilities.createShipment }
      : null,
  };
}

export async function action({ request }: ActionFunctionArgs): Promise<ActionResult> {
  const ctx = await getRequestContext(request);
  const form = await request.formData();
  const intent = formString(form, "intent");
  try {
    switch (intent) {
      case "validateAllPaid":
        return await validateAllPaid(ctx);
      case "simulateOrder":
        return await simulateOrder(ctx);
      case "toggleGlobalPause":
        return await setGlobalPause(ctx, formString(form, "globalPause"));
      default:
        return { ok: false, error: "error.generic" };
    }
  } catch (e) {
    return toActionError(e);
  }
}

async function validateAllPaid(ctx: RequestContext): Promise<ActionResult> {
  requirePermission(ctx.actor, "orders.bulk");
  const ids = await listOrderIdsByStatus(ctx.db, ["paid"]);
  if (ids.length === 0) return { ok: true, message: "dashboard.quick.validateAll.none", tone: "info" };
  const result = await validateOrders(ctx, ids);
  const ready = result.ok.filter((s) => !s.blocking).length;
  const fixes = result.ok.reduce((sum, s) => sum + s.autoFixes.length, 0);
  return {
    ok: true,
    message: "result.bulk.validated",
    params: { ok: result.ok.length, failed: result.failed.length, ready, blocked: result.ok.length - ready, fixes },
    extra: ["dashboard.result.validateAll.outcome"],
    tone: result.failed.length > 0 ? "warning" : "success",
  };
}

type PaidOrderOutcome = Awaited<ReturnType<typeof processPaidOrder>>;

/** Опис того, що зробила автоматизація з новим замовленням (додаткові рядки повідомлення). */
function describeAutomation(outcome: PaidOrderOutcome): Pick<Extract<ActionResult, { ok: true }>, "params" | "extra" | "tone"> {
  if (!outcome.validated) {
    return { extra: [`dashboard.simulate.skipped.${outcome.reason}`], tone: "info" };
  }
  const params: Record<string, string | number> = {
    fixes: outcome.summary.autoFixes.length,
    issues: outcome.summary.issueCount,
  };
  const waybill = outcome.waybill;
  if (!waybill) {
    return {
      params,
      extra: [outcome.summary.blocking ? "dashboard.simulate.validated.blocking" : "dashboard.simulate.validated.semi"],
      tone: "success",
    };
  }
  const extra = ["dashboard.simulate.validated.auto"];
  switch (waybill.kind) {
    case "created":
    case "already_exists":
    case "recovered":
      params.waybill = waybill.shipment.waybillNumber ?? waybill.shipment.carrierReference;
      extra.push(
        waybill.kind === "created"
          ? "dashboard.simulate.waybill.created"
          : waybill.kind === "recovered"
            ? "dashboard.simulate.waybill.recovered"
            : "dashboard.simulate.waybill.existing",
      );
      return { params, extra, tone: "success" };
    case "blocked":
      Object.assign(params, waybill.params ?? {});
      extra.push(`result.waybill.blocked.${waybill.reason}`);
      return { params, extra, tone: "warning" };
    case "rejected":
      params.message = waybill.message;
      extra.push("result.waybill.rejected");
      return { params, extra, tone: "warning" };
    case "not_created":
      extra.push("result.waybill.not_created");
      return { params, extra, tone: "warning" };
    case "unknown":
      extra.push("result.waybill.unknown");
      return { params, extra, tone: "warning" };
  }
}

/** Демо: нове оплачене замовлення + обробка відповідно до режиму автоматизації. */
async function simulateOrder(ctx: RequestContext): Promise<ActionResult> {
  if (ctx.mode !== "demo") throw new Response("Not Found", { status: 404 });
  requirePermission(ctx.actor, "orders.edit");
  const orderId = await insertSimulatedOrder(ctx);
  const { orderNumber } = await loadOrderRow(ctx.db, orderId);
  try {
    const described = describeAutomation(await processPaidOrder(ctx, orderId));
    return { ok: true, message: "result.demo.simulated", ...described, params: { ...described.params, number: orderNumber } };
  } catch (e) {
    if (e instanceof Response) throw e;
    logger.error("dashboard.simulate.automation_failed", { error: e });
    return {
      ok: true,
      message: "result.demo.simulated",
      params: { number: orderNumber },
      extra: ["dashboard.simulate.automationFailed"],
      tone: "warning",
    };
  }
}

/** Глобальна пауза: форма передає бажаний стан (ідемпотентно, без «перемикання навпаки» при повторі). */
async function setGlobalPause(ctx: RequestContext, value: string): Promise<ActionResult> {
  requirePermission(ctx.actor, "automation.manage");
  if (value !== "true" && value !== "false") return { ok: false, error: "error.validation" };
  const globalPause = value === "true";
  const { values, versions } = await loadSettings(ctx.db);
  const current = values.automation;
  if (current.globalPause === globalPause) {
    return { ok: true, message: "dashboard.automation.result.unchanged", tone: "info" };
  }
  const result = await updateSetting(ctx.db, ctx.actor, "automation", { ...current, globalPause }, versions.automation);
  if (!result.ok) return { ok: false, error: "error.validation", fieldErrors: result.fieldErrors };
  return globalPause
    ? { ok: true, message: "dashboard.automation.result.paused", tone: "warning" }
    : { ok: true, message: "dashboard.automation.result.resumed", tone: "success" };
}


type LoaderData = Awaited<ReturnType<typeof loader>>;
type WarehouseData = NonNullable<LoaderData["warehouse"]>;

/**
 * Сигнали етапу 5: попередження складу, черга пакування, партії до готовності, ризики закінчення й рекомендації нових
 * партій (кожен блок — за дозволом).
 */
function WarehouseSignals({ data }: { data: WarehouseData }) {
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  const n = (v: number) => formatNumber(v, locale);
  const { alerts, production, packingQueue, recommendations } = data;
  const cards = [alerts, packingQueue !== null, production, recommendations].filter(Boolean).length;
  return (
    <Stack gap={3} as="section">
      <Text as="h2" variant="heading-md">
        {t("dashboard.stage5.title")}
      </Text>
      <Grid columns={{ xs: 1, md: cards >= 4 ? 2 : Math.max(1, cards), lg: Math.max(1, cards) }} gap={3}>
        {alerts ? (
          <Card
            title={t("dashboard.stage5.alerts.title")}
            titleAs="h3"
            actions={
              <Button
                to={href(alerts.byKind.out_of_stock > 0 ? "warehouse?status=out" : alerts.byKind.low_stock > 0 ? "warehouse?status=low" : "warehouse")}
                variant="plain"
                size="sm"
              >
                {t("dashboard.stage5.alerts.open")}
              </Button>
            }
          >
            <Stack gap={2}>
              <Text as="p" variant="heading-lg" numeric tone={alerts.total > 0 ? "critical" : undefined}>
                {n(alerts.total)}
              </Text>
              {alerts.total === 0 ? (
                <Text variant="body-sm" tone="subdued">
                  {/* «Немає» лише коли немає й попереджень матеріалів (вони показані нижче окремим посиланням). */}
                  {t(alerts.materials > 0 ? "dashboard.stage5.alerts.noneProducts" : "dashboard.stage5.alerts.none")}
                </Text>
              ) : (
                <KeyValueList
                  items={ALERT_KIND_ORDER.filter((k) => alerts.byKind[k] > 0).map((k) => ({
                    key: k,
                    label: t(`stockAlert.${k}`),
                    value: n(alerts.byKind[k]),
                  }))}
                />
              )}
              {alerts.top.length > 0 ? (
                <Stack as="ul" gap={1}>
                  {alerts.top.map((a) => (
                    <li key={a.id}>
                      <Link to={href(`warehouse/items/${a.stockItemId}`)}>
                        {[a.title, a.variantTitle].filter(Boolean).join(" · ")}
                      </Link>{" "}
                      <Text as="span" variant="caption" tone="subdued">
                        {t(`stockAlert.${a.kind}`)}
                      </Text>
                    </li>
                  ))}
                </Stack>
              ) : null}
              {alerts.materials > 0 ? (
                <Text variant="body-sm" tone="subdued">
                  <Link to={href("warehouse/materials")}>{t("dashboard.stage5.alerts.materials", { count: n(alerts.materials) })}</Link>
                </Text>
              ) : null}
            </Stack>
          </Card>
        ) : null}
        {packingQueue !== null ? (
          <Card
            title={t("dashboard.stage5.packing.title")}
            titleAs="h3"
            actions={
              <Button to={href("picking")} variant="plain" size="sm">
                {t("dashboard.stage5.packing.open")}
              </Button>
            }
          >
            <Text as="p" variant="heading-lg" numeric>
              {n(packingQueue)}
            </Text>
          </Card>
        ) : null}
        {production ? (
          <Card
            title={t("dashboard.stage5.production.title")}
            titleAs="h3"
            actions={
              <Button to={href(production.overdue > 0 ? "production?overdue=1" : "production")} variant="plain" size="sm">
                {t("dashboard.stage5.production.open")}
              </Button>
            }
          >
            <Stack gap={2}>
              <Text as="p" variant="heading-lg" numeric>
                {n(production.active)}
              </Text>
              <Text variant="body-sm" tone="subdued">
                {t("dashboard.stage5.production.active")}
              </Text>
              {production.overdue > 0 ? (
                <Text variant="body-sm" tone="critical" weight="semibold">
                  {t("dashboard.stage5.production.overdue", { count: n(production.overdue) })}
                </Text>
              ) : null}
              <Text variant="body-sm" tone="subdued">
                {t("dashboard.stage5.production.dueSoon", { count: n(production.dueSoon), days: PRODUCTION_DUE_SOON_DAYS })}
              </Text>
            </Stack>
          </Card>
        ) : null}
        {recommendations ? <RecommendationsCard data={recommendations} /> : null}
      </Grid>
    </Stack>
  );
}

/** Ризики закінчення й рекомендації нових партій (production.manage) — посилання на «Аналітику складу». */
function RecommendationsCard({ data }: { data: NonNullable<WarehouseData["recommendations"]> }) {
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  const n = (v: number) => formatNumber(v, locale);
  const nothing = data.atRisk === 0 && data.recommendations === 0;
  return (
    <Card
      title={t("dashboard.stage5.recommendations.title")}
      titleAs="h3"
      actions={
        <Button to={href("warehouse/analytics")} variant="plain" size="sm">
          {t("dashboard.stage5.recommendations.open")}
        </Button>
      }
    >
      {nothing ? (
        <Text variant="body-sm" tone="subdued">
          {t("dashboard.stage5.recommendations.none")}
        </Text>
      ) : (
        <Stack gap={2}>
          <KeyValueList
            items={[
              { key: "atRisk", label: t("dashboard.stage5.recommendations.atRisk"), value: n(data.atRisk) },
              { key: "needBatch", label: t("dashboard.stage5.recommendations.needBatch"), value: n(data.recommendations) },
            ]}
          />
          {data.outOfStock > 0 ? (
            <Text variant="body-sm" tone="critical" weight="semibold">
              {t("dashboard.stage5.recommendations.outOfStock", { count: n(data.outOfStock) })}
            </Text>
          ) : null}
          {data.recommendedUnits > 0 ? (
            <Text variant="body-sm" tone="subdued">
              {t("dashboard.stage5.recommendations.units", { units: n(data.recommendedUnits) })}
            </Text>
          ) : null}
        </Stack>
      )}
    </Card>
  );
}

/**
 * Віджет «Фінанси за цей місяць» (§18.3; лише власник): «Оборот» і «Прибуток після врахованих витрат» (Факт / ≈ Прогноз)
 * у валюті звітності, рядок покриття, лічильник «Потребує уваги», посилання на панель фінансів. Назва прибутку — §2.7.
 */
function FinanceWidget({ finance }: { finance: HomeFinanceWidget }) {
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  const money = (amount: string | null) => (amount === null ? null : { amount, currency: finance.currency });
  return (
    <section data-testid="home-finance">
      <Stack gap={3}>
        <Stack direction="horizontal" gap={2} align="center" wrap>
          <Text as="h2" variant="heading-md">
            {t("financeDashboard.widget.title")}
          </Text>
          <Text variant="body-sm" tone="subdued">
            {formatDateRange(finance.month, locale)}
          </Text>
        </Stack>
        <Grid columns={{ xs: 1, md: 2 }} gap={3}>
          <KpiTile
            id="home-turnover"
            title={t(financeLabelKeys.term("turnover"))}
            value={money(finance.turnover)}
            marker={finance.marker}
            note={t("financeDashboard.widget.turnoverNote", { n: finance.coverage.orders })}
          />
          <KpiTile
            id="home-profit"
            title={t(financeLabelKeys.profitLabel(finance.profitLabel))}
            value={money(finance.profitFact)}
            forecast={money(finance.profitForecast)}
            marker={finance.marker}
            coverage={finance.coverage.orders > 0 ? { n: finance.coverage.final, m: finance.coverage.orders } : null}
            note={finance.unconverted > 0 ? t("financeDashboard.widget.unconverted", { n: finance.unconverted }) : null}
          />
        </Grid>
        <Stack direction="horizontal" gap={3} align="center" wrap>
          {finance.attention > 0 ? <Badge tone="warning">{t("financeDashboard.widget.attention", { n: finance.attention })}</Badge> : null}
          <Button to={href("finance")} variant="secondary" size="sm">
            {t("financeDashboard.widget.open")}
          </Button>
        </Stack>
      </Stack>
    </section>
  );
}

/** Стилі головної: плитки «Потребує уваги» (вся плитка — посилання) і смуга «Синхронізація». */
const PAGE_CSS = `
.ot-home-tile{display:flex;flex-direction:column;justify-content:space-between;gap:var(--ot-space-1);min-height:96px;min-width:0;padding:var(--ot-space-3);border:1px solid var(--ot-color-border);border-radius:var(--ot-radius-card);background:var(--ot-color-surface);box-shadow:var(--ot-shadow-card);color:var(--ot-color-text);text-decoration:none}
.ot-home-tile:hover{background:var(--ot-color-surface-hover)}
.ot-home-tile:focus-visible{outline:2px solid var(--ot-color-focus);outline-offset:2px}
.ot-home-tile__label{font-size:var(--ot-font-size-sm);font-weight:600;line-height:1.3;overflow-wrap:anywhere}
.ot-home-tile__count{font-size:28px;font-weight:700;line-height:1.1;font-variant-numeric:tabular-nums}
.ot-home-tile__hint{font-size:var(--ot-font-size-caption);line-height:1.3;color:var(--ot-color-text-subdued);overflow-wrap:anywhere}
.ot-home-tile--critical{border-color:var(--ot-color-critical-border);background:var(--ot-color-critical-bg)}
.ot-home-tile--critical .ot-home-tile__count{color:var(--ot-color-critical)}
.ot-home-tile--warning{border-color:var(--ot-color-warning-border);background:var(--ot-color-warning-bg)}
.ot-home-tile--warning .ot-home-tile__count{color:var(--ot-color-warning)}
.ot-home-tile--muted .ot-home-tile__label,.ot-home-tile--muted .ot-home-tile__count{color:var(--ot-color-text-subdued)}
.ot-home-sync{list-style:none;margin:0;padding:0;display:grid;gap:var(--ot-space-2);grid-template-columns:minmax(0,1fr)}
@media (min-width:768px){.ot-home-sync{grid-template-columns:repeat(3,minmax(0,1fr))}}
.ot-home-sync__item{display:flex;flex-direction:column;gap:var(--ot-space-1);min-width:0;min-height:44px;padding:var(--ot-space-2) var(--ot-space-3);border:1px solid var(--ot-color-border);border-radius:8px;color:var(--ot-color-text);text-decoration:none}
a.ot-home-sync__item:hover{background:var(--ot-color-surface-hover)}
a.ot-home-sync__item:focus-visible{outline:2px solid var(--ot-color-focus);outline-offset:2px}
.ot-home-sync__head{display:flex;flex-wrap:wrap;align-items:center;gap:var(--ot-space-2)}
.ot-home-sync__name{font-weight:600}
.ot-home-sync__meta{font-size:var(--ot-font-size-caption);color:var(--ot-color-text-subdued);overflow-wrap:anywhere}
`;

type AttentionItem = LoaderData["attention"][number];
type ShipmentItem = NonNullable<LoaderData["shipments"]>[number];

/** Відносний час від моменту відповіді сервера («5 хв тому»); від доби — дата й час за Києвом. */
function relativeTime(iso: string | null, nowIso: string, locale: Locale, t: (key: string) => string): string {
  if (!iso) return t("dashboard.sync.never");
  const seconds = Math.round((Date.parse(iso) - Date.parse(nowIso)) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 60) return t("dashboard.sync.justNow");
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "short" });
  if (abs < 3600) return rtf.format(Math.round(seconds / 60), "minute");
  if (abs < 86_400) return rtf.format(Math.round(seconds / 3600), "hour");
  return formatDateTime(iso, locale);
}

function AttentionTileLink({ tile }: { tile: AttentionItem }) {
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  return (
    <Link to={href(tile.path)} className={`ot-home-tile ot-home-tile--${tile.tone}`} data-testid={`attention-${tile.key}`}>
      <span className="ot-home-tile__label">{t(`dashboard.attention.${tile.key}.label`)}</span>
      <span className="ot-home-tile__count">{formatNumber(tile.count, locale)}</span>
      <span className="ot-home-tile__hint">{t(`dashboard.attention.${tile.key}.hint`, tile.params)}</span>
    </Link>
  );
}

/**
 * Збій відстеження перевізника: одне повідомлення на перевізника з часом початку (Київ); посилання на центр проблем,
 * відфільтрований на помилки інтеграцій, — лише з переглядом проблем.
 */
function TrackingOutageNotice({ outage }: { outage: LoaderData["trackingOutages"][number] }) {
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  const canDo = useCan();
  return (
    <div data-testid="home-tracking-outage" data-carrier={outage.code}>
      <Banner
        tone="warning"
        title={t("dashboard.trackingOutage.title", { carrier: outage.name })}
        action={canDo("problems.view") ? <Link to={href("problems?code=INTEGRATION_ERROR")}>{t("dashboard.trackingOutage.link")}</Link> : undefined}
      >
        {t("dashboard.trackingOutage.body", { since: formatDateTime(outage.since, locale) })}
      </Banner>
    </div>
  );
}

/** Нагадування власнику про резервну копію бази: копії не було або вона старша за тиждень. */
function BackupReminder({ reminder }: { reminder: NonNullable<LoaderData["backupReminder"]> }) {
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  return (
    <div data-testid="home-backup-reminder">
      <Banner
        tone="warning"
        title={t("dashboard.backupReminder.title")}
        action={<Link to={href("settings?tab=backup")}>{t("dashboard.backupReminder.link")}</Link>}
      >
        {reminder.lastDownloadAt
          ? t("dashboard.backupReminder.body", { date: formatDateTime(reminder.lastDownloadAt, locale), days: reminder.days ?? reminder.remindAfterDays })
          : t("dashboard.backupReminder.never")}
      </Banner>
    </div>
  );
}

/** Один пункт смуги «Синхронізація»: посилання на сторінку налаштувань/синхронізації, якщо вона доступна. */
function SyncItem({ to, name, badge, meta, testId }: { to: string | null; name: string; badge: ReactNode; meta: ReactNode; testId: string }) {
  const body = (
    <>
      <span className="ot-home-sync__head">
        <span className="ot-home-sync__name">{name}</span>
        {badge}
      </span>
      <span className="ot-home-sync__meta">{meta}</span>
    </>
  );
  return (
    <li>
      {to ? (
        <Link to={to} className="ot-home-sync__item" data-testid={testId}>
          {body}
        </Link>
      ) : (
        <div className="ot-home-sync__item" data-testid={testId}>
          {body}
        </div>
      )}
    </li>
  );
}

function SyncStrip({ data }: { data: LoaderData }) {
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  const canDo = useCan();
  const rel = (iso: string | null) => relativeTime(iso, data.now, locale, t);
  const { shopify, lastTrackedAt } = data.sync;
  const carrier = data.carrier;
  const connected = <Badge tone="success">{t("dashboard.integrations.status.connected")}</Badge>;
  const notConnected = <Badge tone="outline">{t("dashboard.integrations.status.notConnected")}</Badge>;
  return (
    <Stack gap={2} as="section">
      <Text as="h2" variant="heading-sm">
        {t("dashboard.sync.title")}
      </Text>
      <ul className="ot-home-sync" data-testid="home-sync">
        <SyncItem
          testId="sync-shopify"
          to={canDo("settings.manage") ? href("shopify") : null}
          name="Shopify"
          badge={shopify.demo ? <Badge tone="info">{t("dashboard.sync.demo")}</Badge> : shopify.connected ? connected : notConnected}
          meta={
            shopify.demo
              ? t("dashboard.sync.shopify.demoMeta")
              : t("dashboard.sync.shopify.meta", { webhook: rel(shopify.lastWebhookAt), products: rel(shopify.productsSyncedAt) })
          }
        />
        <SyncItem
          testId="sync-carrier"
          to={canDo("settings.view") ? href("settings") : null}
          name={carrier ? carrier.displayName : t("dashboard.sync.carrier")}
          badge={
            !carrier ? (
              <Badge tone="critical">{t("dashboard.sync.carrier.notConfigured")}</Badge>
            ) : carrier.mode === "test" ? (
              <TestBadge />
            ) : carrier.canCreateShipment ? (
              connected
            ) : (
              <Badge tone="warning">{t("dashboard.sync.carrier.notConfigured")}</Badge>
            )
          }
          meta={
            carrier
              ? t("dashboard.sync.carrier.meta", { code: carrier.code, tracking: rel(lastTrackedAt) })
              : t("dashboard.sync.carrier.none")
          }
        />
        <SyncItem
          testId="sync-telegram"
          to={href("telegram")}
          name="Telegram"
          badge={
            data.telegram.connected ? (
              connected
            ) : data.telegram.tokenConfigured ? (
              <Badge tone="warning">{t("dashboard.integrations.status.waiting")}</Badge>
            ) : data.mode === "demo" ? (
              <Badge tone="info">{t("dashboard.sync.demo")}</Badge>
            ) : (
              notConnected
            )
          }
          meta={t(
            data.telegram.connected
              ? "dashboard.sync.telegram.connected"
              : data.telegram.tokenConfigured
                ? "dashboard.sync.telegram.tokenOnly"
                : data.mode === "demo"
                  ? "dashboard.sync.telegram.demo"
                  : "dashboard.sync.telegram.notConnected",
          )}
        />
      </ul>
    </Stack>
  );
}

/** Автоматизація одним рядком: режим, пауза, кнопка паузи (власник), посилання на налаштування. */
function AutomationLine({ automation, pendingIntent }: { automation: LoaderData["automation"]; pendingIntent: FormDataEntryValue | null | undefined }) {
  const t = useT();
  const href = useHref();
  const canDo = useCan();
  const modeLabel = t(`dashboard.automation.mode.${automation.mode}`);
  return (
    <section aria-label={t("dashboard.automation.title")} data-testid="home-automation">
      <Stack direction="horizontal" gap={2} align="center" wrap>
        <Text as="span" weight="semibold">
          {t("dashboard.automation.title")}:
        </Text>
        <Badge tone="info">{modeLabel}</Badge>
        {automation.globalPause ? <Badge tone="warning">{t("dashboard.automation.pausedTitle")}</Badge> : null}
        {canDo("automation.manage") ? (
          <Form method="post">
            <input type="hidden" name="intent" value="toggleGlobalPause" />
            <input type="hidden" name="globalPause" value={automation.globalPause ? "false" : "true"} />
            {automation.globalPause ? (
              <ConfirmSubmitButton
                variant="primary"
                size="sm"
                title={t("dashboard.automation.resumeConfirmTitle")}
                message={<Text>{t("dashboard.automation.resumeConfirmMessage", { mode: modeLabel })}</Text>}
                confirmLabel={t("dashboard.automation.resumeConfirm")}
                cancelLabel={t("common.cancel")}
                loading={pendingIntent === "toggleGlobalPause"}
              >
                {t("dashboard.automation.resumeButton")}
              </ConfirmSubmitButton>
            ) : (
              <ConfirmSubmitButton
                variant="secondary"
                size="sm"
                confirmVariant="critical"
                title={t("dashboard.automation.pauseConfirmTitle")}
                message={<Text>{t("dashboard.automation.pauseConfirmMessage", { mode: modeLabel })}</Text>}
                confirmLabel={t("dashboard.automation.pauseConfirm")}
                cancelLabel={t("common.cancel")}
                loading={pendingIntent === "toggleGlobalPause"}
              >
                {t("dashboard.automation.pauseButton")}
              </ConfirmSubmitButton>
            )}
          </Form>
        ) : null}
        {canDo("settings.view") ? (
          <Button to={href("settings")} variant="plain" size="sm">
            {t("dashboard.automation.changeMode")}
          </Button>
        ) : null}
      </Stack>
    </section>
  );
}

export default function DashboardPage() {
  const data = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const t = useT();
  const locale = useLocale();
  const canDo = useCan();
  const href = useHref();
  const navigation = useNavigation();
  const pendingIntent = navigation.state !== "idle" ? navigation.formData?.get("intent") : null;

  const canBulk = canDo("orders.bulk") && data.paidCount !== null;
  const canSimulate = data.mode === "demo" && canDo("orders.edit");
  const allClear = data.attention.length > 0 && data.attention.every((tile) => tile.count === 0);

  return (
    <Page title={t("nav.dashboard")}>
      <style data-ot-home="" dangerouslySetInnerHTML={{ __html: PAGE_CSS }} />
      <Stack gap={5}>
        <ActionBanner data={actionData} />

        {data.trackingOutages.map((outage) => (
          <TrackingOutageNotice key={outage.code} outage={outage} />
        ))}

        {data.readinessReminder ? <ReadinessReminder todo={data.readinessReminder.todo} api={data.readinessReminder.api} /> : null}
        {data.backupReminder ? <BackupReminder reminder={data.backupReminder} /> : null}

        {data.attention.length > 0 ? (
          <section data-testid="home-attention">
            <Stack gap={2}>
              <Stack direction="horizontal" gap={2} align="center" wrap>
                <Text as="h2" variant="heading-md">
                  {t("dashboard.attention.title")}
                </Text>
                {allClear ? <Badge tone="success">{t("dashboard.attention.allClear")}</Badge> : null}
              </Stack>
              <Grid columns={{ xs: 2, lg: 4 }} gap={2}>
                {data.attention.map((tile) => (
                  <AttentionTileLink key={tile.key} tile={tile} />
                ))}
              </Grid>
            </Stack>
          </section>
        ) : null}

        {canBulk || canSimulate ? (
          <Stack direction="horizontal" gap={2} align="center" wrap>
            {canBulk && data.paidCount !== null ? (
              <Form method="post">
                <input type="hidden" name="intent" value="validateAllPaid" />
                <ConfirmSubmitButton
                  variant="secondary"
                  size="sm"
                  title={t("dashboard.quick.validateAll.confirmTitle")}
                  message={
                    <Stack gap={2}>
                      <Text weight="semibold">
                        {t("dashboard.quick.validateAll.confirmCount", { count: Math.min(data.paidCount, BULK_VALIDATE_LIMIT) })}
                      </Text>
                      {data.paidCount > BULK_VALIDATE_LIMIT ? (
                        <Text>{t("dashboard.quick.validateAll.limit", { limit: BULK_VALIDATE_LIMIT })}</Text>
                      ) : null}
                      <Text>{t("dashboard.quick.validateAll.confirmFixes")}</Text>
                      <Text>{t("dashboard.quick.validateAll.confirmIssues")}</Text>
                    </Stack>
                  }
                  confirmLabel={t("dashboard.quick.validateAll.confirm")}
                  cancelLabel={t("common.cancel")}
                  disabled={data.paidCount === 0}
                  loading={pendingIntent === "validateAllPaid"}
                >
                  {t("dashboard.quick.validateAll.button")}
                </ConfirmSubmitButton>
              </Form>
            ) : null}
            {canSimulate ? (
              <Form method="post">
                <input type="hidden" name="intent" value="simulateOrder" />
                <Button type="submit" variant="secondary" size="sm" loading={pendingIntent === "simulateOrder"}>
                  {t("demo.simulate.button")}
                </Button>
              </Form>
            ) : null}
          </Stack>
        ) : null}

        <SyncStrip data={data} />

        {data.shipments ? (
          <Card
            title={t("dashboard.waybills.title")}
            actions={
              <Button to={href("waybills")} variant="plain" size="sm">
                {t("dashboard.waybills.viewAll")}
              </Button>
            }
            padded={false}
          >
            <DataTable<ShipmentItem>
              caption={t("dashboard.waybills.title")}
              rows={data.shipments}
              rowKey={(r) => r.id}
              emptyState={<EmptyState title={t("dashboard.waybills.empty.title")} description={t("dashboard.waybills.empty.description")} />}
              columns={[
                {
                  key: "waybill",
                  header: t("dashboard.waybills.col.waybill"),
                  primary: true,
                  render: (r) => (
                    <Stack gap={2} direction="horizontal" align="center">
                      {r.waybillNumber ? (
                        <InlineCode>{r.waybillNumber}</InlineCode>
                      ) : (
                        <Text as="span" variant="body-sm" tone="subdued">
                          {t("dashboard.waybills.noNumber")} <InlineCode>{r.reference}</InlineCode>
                        </Text>
                      )}
                      {r.mode === "test" ? <TestBadge /> : null}
                    </Stack>
                  ),
                },
                {
                  key: "status",
                  header: t("dashboard.waybills.col.status"),
                  render: (r) => <ShipmentStatusBadge status={r.status} />,
                },
                {
                  key: "order",
                  header: t("dashboard.waybills.col.order"),
                  render: (r) => <Link to={href(`orders/${r.orderId}`)}>{r.orderNumber}</Link>,
                },
                {
                  key: "created",
                  header: t("dashboard.waybills.col.created"),
                  hideOnMobile: true,
                  render: (r) => formatDateTime(r.createdAt, locale),
                },
              ]}
            />
          </Card>
        ) : null}

        {data.warehouse ? <WarehouseSignals data={data.warehouse} /> : null}

        {data.finance ? <FinanceWidget finance={data.finance} /> : null}

        <AutomationLine automation={data.automation} pendingIntent={pendingIntent} />
      </Stack>
    </Page>
  );
}

export { RouteErrorBoundary as ErrorBoundary } from "~/components/route-error";
