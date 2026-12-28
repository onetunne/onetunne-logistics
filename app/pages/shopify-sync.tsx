import { Form, useActionData, useLoaderData, useNavigation, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import { and, asc, eq } from "drizzle-orm";
import type { Db } from "~/db/client.server";
import { issues, orders, productVariants, products } from "~/db/schema";
import { requirePermission } from "~/domain/permissions";
import { useLocale, useT } from "~/i18n";
import { formatDateTime } from "~/lib/format";
import { DomainError } from "~/lib/errors";
import { writeAudit } from "~/modules/audit/audit.server";
import { jobTypeKey } from "~/modules/jobs/labels";
import { enqueueJob, jobStats, retryDeadJobs } from "~/modules/jobs/queue.server";
import { isChainTroubled, loadChainErrors, loadWorkerStatus, type ChainState, type WorkerStatus } from "~/modules/jobs/status.server";
import { JOB } from "~/modules/shopify-sync/jobs";
import {
  currentShop,
  diagnoseOrderAddressUpdate,
  shopShippingCountries,
  startOrdersImport,
  type ShippingCountries,
} from "~/modules/shopify-sync/sync.server";
import { ActionBanner, type ActionResult } from "~/components/action-banner";
import { hasScope } from "~/modules/rates/carrier-service.server";
import {
  enqueueWebhookSubscriptionCheck,
  webhookConfigKey,
  webhookSubscriptionStatus,
} from "~/modules/shopify-sync/webhook-subscriptions.server";
import { getEnv } from "~/lib/env.server";
import { getRequestContext } from "~/server/context.server";
import { formString, toActionError } from "~/server/http.server";
import {
  Badge,
  Banner,
  Button,
  Card,
  ConfirmSubmitButton,
  DataTable,
  Disclosure,
  InlineCode,
  KeyValueList,
  Page,
  Stack,
  Text,
  TextField,
  type BadgeTone,
} from "~/ui";

/**
 * Дозволи Shopify, потрібні на етапі 3 (shopify.app.toml): передача трек-номера (fulfillment) і CarrierService.
 * Інструкція з додавання — docs/shopify-test-server.md, «Етап 3».
 */
export const STAGE3_SCOPES = ["write_merchant_managed_fulfillment_orders", "write_shipping"] as const;

export { jobTypeKey };

/** Стан фонової роботи для картки (назви завдань — ключами перекладу, причина останнього збою — лише тут). */
async function backgroundStatus(db: Db, now: Date) {
  const { worker, renewedAt, renewedSecondsAgo, chains } = await loadWorkerStatus(db, now);
  const errors = await loadChainErrors(db, chains.filter((c) => c.state === "failing").map((c) => c.type));
  return {
    worker,
    renewedAt,
    renewedSecondsAgo,
    chains: chains.map((c) => ({ ...c, typeKey: jobTypeKey(c.type), troubled: isChainTroubled(c), error: errors[c.type] ?? null })),
  };
}

/** Стан підключення до Shopify, синхронізації, імпорту і фонової черги (лише власник). */
export async function loader({ request }: LoaderFunctionArgs) {
  const ctx = await getRequestContext(request);
  try {
    requirePermission(ctx.actor, "settings.manage");
  } catch {
    throw new Response("Forbidden", { status: 403 });
  }
  if (ctx.mode === "demo")
    return {
      mode: ctx.mode,
      shop: null,
      jobs: null,
      background: null,
      defaultSince: "",
      limit60: "",
      stock: [],
      shipping: null,
      failedOrders: [],
      stage3Scopes: [],
      webhooks: null,
    };
  const shop = await currentShop(ctx.db);
  const since = new Date(Date.now() - 60 * 86400_000).toISOString().slice(0, 10);
  // Залишки для звірки з Shopify (доступні для продажу, сума по локаціях).
  const stock = await ctx.db
    .select({
      id: productVariants.id,
      product: products.title,
      variant: productVariants.title,
      sku: productVariants.sku,
      available: productVariants.inventoryAvailable,
      updatedAt: productVariants.updatedAt,
      status: products.status,
    })
    .from(productVariants)
    .innerJoin(products, eq(productVariants.productId, products.id))
    .orderBy(asc(products.title), asc(productVariants.title))
    .limit(100);
  let shipping: ShippingCountries | null = null;
  if (shop) {
    try {
      const { adminClientFor } = await import("~/integrations/shopify/admin-client.server");
      shipping = await shopShippingCountries(await adminClientFor(shop.shop));
    } catch {
      shipping = null; // діагностика необов'язкова
    }
  }
  // Замовлення з помилкою оновлення адреси в Shopify — для покрокової діагностики.
  const failedOrders = await ctx.db
    .selectDistinct({ id: orders.id, orderNumber: orders.orderNumber })
    .from(issues)
    .innerJoin(orders, eq(issues.orderId, orders.id))
    .where(and(eq(issues.status, "open"), eq(issues.code, "SHOPIFY_SYNC_FAILED")))
    .limit(20);
  const jobs = await jobStats(ctx.db);
  return {
    mode: ctx.mode,
    shop,
    jobs: { ...jobs, problems: jobs.problems.map((p) => ({ ...p, typeKey: jobTypeKey(p.type) })) },
    background: await backgroundStatus(ctx.db, ctx.now()),
    defaultSince: since,
    limit60: since,
    stock,
    shipping,
    failedOrders,
    // Надані дозволи — з запису встановлення (оновлюється webhook app/scopes_update).
    stage3Scopes: STAGE3_SCOPES.map((scope) => ({ scope, granted: hasScope(shop?.scopes, scope) })),
    // Етап 5: підтверджені Shopify теми webhooks і чи відповідають вони поточній конфігурації застосунку.
    webhooks: shop ? webhookSubscriptionStatus(shop, webhookConfigKey(getEnv().SHOPIFY_APP_URL ?? "")) : null,
  };
}

export async function action({ request }: ActionFunctionArgs): Promise<ActionResult> {
  const ctx = await getRequestContext(request);
  try {
    requirePermission(ctx.actor, "settings.manage");
    if (ctx.mode !== "production") throw new DomainError("shopify.demoUnavailable", 409);
    const shop = await currentShop(ctx.db);
    if (!shop) throw new DomainError("shopify.notInstalled", 409);
    const form = await request.formData();
    const intent = formString(form, "intent");
    if (intent === "syncProducts") {
      await enqueueJob(ctx.db, JOB.productsPage, { shop: shop.shop, after: null }, { dedupeKey: "products:start" });
      await writeAudit(ctx.db, ctx.actor, "shopify.products_sync_requested", { type: "shop", id: shop.shop });
      return { ok: true, message: "shopify.result.productsQueued" };
    }
    if (intent === "importOrders") {
      const since = formString(form, "since");
      await startOrdersImport(ctx.db, shop.shop, since);
      await writeAudit(ctx.db, ctx.actor, "shopify.import_requested", { type: "shop", id: shop.shop }, { since });
      return { ok: true, message: "shopify.result.importQueued", params: { since } };
    }
    if (intent === "diagnoseAddress") {
      const orderId = formString(form, "orderId");
      if (!/^[0-9a-f-]{36}$/i.test(orderId)) throw new DomainError("error.notFound", 404);
      const { adminClientFor } = await import("~/integrations/shopify/admin-client.server");
      const report = await diagnoseOrderAddressUpdate(ctx.db, await adminClientFor(shop.shop), orderId);
      await writeAudit(ctx.db, ctx.actor, "shopify.address_diagnostic", { type: "order", id: orderId }, { succeededWith: report.succeededWith });
      return {
        ok: true,
        message: report.succeededWith ? "shopify.diag.succeeded" : "shopify.diag.failed",
        params: { variant: report.succeededWith ?? "—" },
        tone: report.succeededWith ? "success" : "warning",
        report: {
          before: report.context.before,
          countryChanged: report.context.countryChanged,
          targetCountry: report.context.targetCountry ?? "—",
          attempts: report.attempts.map((a) => ({
            variant: a.variant,
            ok: a.ok,
            requestId: a.requestId,
            fields: a.fields,
            errors: a.errors.map((e) => `${(e.field ?? []).join(".")}: ${e.message}`),
          })),
        },
      } as ActionResult & { report: unknown };
    }
    if (intent === "registerWebhooks") {
      await enqueueWebhookSubscriptionCheck(ctx.db, { force: true });
      await writeAudit(ctx.db, ctx.actor, "shopify.webhooks_register_requested", { type: "shop", id: shop.shop });
      return { ok: true, message: "shopify.result.webhooksQueued" };
    }
    if (intent === "retryDead") {
      const n = await retryDeadJobs(ctx.db);
      return { ok: true, message: "shopify.result.retried", params: { count: n } };
    }
    return { ok: false, error: "error.generic" };
  } catch (e) {
    return toActionError(e);
  }
}

export default function ShopifySyncPage() {
  const data = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const t = useT();
  const locale = useLocale();
  const busy = useNavigation().state !== "idle";
  if (data.mode === "demo") {
    return (
      <Page title={t("shopify.title")}>
        <Banner tone="info">{t("shopify.demo")}</Banner>
      </Page>
    );
  }
  const imp = (data.shop?.importState ?? null) as {
    status?: string;
    since?: string;
    imported?: number;
    updated?: number;
    skipped?: number;
    failed?: string[];
  } | null;
  const importRunning = imp?.status === "queued" || imp?.status === "running";
  const hasAllOrders = (data.shop?.scopes ?? "").split(",").includes("read_all_orders");
  const missingScopes = data.stage3Scopes.filter((s) => !s.granted);
  return (
    <Page title={t("shopify.title")} subtitle={t("shopify.subtitle")}>
      <Stack gap={4}>
        <ActionBanner data={result} />
        {!data.shop ? <Banner tone="warning">{t("shopify.notInstalled")}</Banner> : null}
        <Card title={t("shopify.connection.title")}>
          <KeyValueList
            items={[
              { label: t("shopify.connection.shop"), value: data.shop?.shop ?? "—" },
              { label: t("shopify.connection.installed"), value: formatDateTime(data.shop?.installedAt, locale) },
              { label: t("shopify.connection.webhooks"), value: formatDateTime(data.shop?.webhooksRegisteredAt, locale) },
              { label: t("shopify.connection.scopes"), value: data.shop?.scopes ?? "—" },
              { label: t("shopify.connection.products"), value: formatDateTime(data.shop?.productsSyncedAt, locale) },
              {
                label: t("shopify.connection.shipsTo"),
                value: data.shipping
                  ? [...data.shipping.countries, ...(data.shipping.restOfWorld ? [t("shopify.connection.restOfWorld")] : [])].join(", ") || "—"
                  : "—",
              },
            ]}
          />
        </Card>
        <Card title={t("shopify.jobs.title")} description={t("shopify.jobs.help")}>
          <Stack gap={3}>
            {data.background ? <BackgroundStatusView status={data.background} /> : null}
            <Stack direction="horizontal" gap={2} wrap>
              {(["queued", "running", "succeeded", "failed", "dead"] as const).map((k) => (
                <Badge key={k} tone={k === "dead" && (data.jobs?.stats.dead ?? 0) > 0 ? "critical" : "neutral"}>
                  {t(`shopify.jobs.${k}`)}: {data.jobs?.stats[k] ?? 0}
                </Badge>
              ))}
            </Stack>
            {data.jobs?.problems.map((p) => (
              <Text key={p.id} variant="body-sm" tone={p.status === "dead" ? "critical" : "subdued"}>
                {p.typeKey ? t(`shopify.jobs.type.${p.typeKey}`) : p.type} · {t(`shopify.jobs.${p.status}`)} · {t("shopify.jobs.attempts", { n: p.attempts })} · {p.lastError ?? ""}
              </Text>
            ))}
            {(data.jobs?.stats.dead ?? 0) > 0 ? (
              <Form method="post">
                <input type="hidden" name="intent" value="retryDead" />
                <Button type="submit" loading={busy}>
                  {t("shopify.jobs.retry")}
                </Button>
              </Form>
            ) : null}
          </Stack>
        </Card>
        {data.webhooks ? (
          <Card title={t("shopify.webhooks.title")} description={t("shopify.webhooks.help")}>
            <Stack gap={3}>
              <Stack direction="horizontal" gap={2} wrap align="center">
                <Badge tone={data.webhooks.state === "up_to_date" ? "success" : "warning"}>
                  {t(`shopify.webhooks.state.${data.webhooks.state}`)}
                </Badge>
                <Text variant="body-sm" tone="subdued">
                  {t("shopify.connection.webhooks")}: {formatDateTime(data.webhooks.registeredAt, locale)}
                </Text>
              </Stack>
              {data.webhooks.registered.length > 0 ? (
                <Stack gap={1}>
                  <Text variant="body-sm">{t("shopify.webhooks.registered", { count: data.webhooks.registered.length })}</Text>
                  <Stack direction="horizontal" gap={1} wrap>
                    {data.webhooks.registered.map((topic) => (
                      <InlineCode key={topic}>{topic}</InlineCode>
                    ))}
                  </Stack>
                </Stack>
              ) : null}
              {data.webhooks.missing.length > 0 ? (
                <Banner tone="warning">{t("shopify.webhooks.missing", { topics: data.webhooks.missing.join(", ") })}</Banner>
              ) : null}
              {data.webhooks.state !== "up_to_date" ? <Text variant="body-sm">{t("shopify.webhooks.pending")}</Text> : null}
              {data.webhooks.state !== "up_to_date" || data.webhooks.missing.length > 0 ? (
                <Form method="post">
                  <input type="hidden" name="intent" value="registerWebhooks" />
                  <Button type="submit" variant="primary" loading={busy}>
                    {t("shopify.webhooks.button")}
                  </Button>
                </Form>
              ) : (
                <Badge tone="success">{t("shopify.webhooks.upToDate")}</Badge>
              )}
            </Stack>
          </Card>
        ) : null}
        <Card title={t("shopify.scopes.title")} description={t("shopify.scopes.help")}>
          <Stack gap={3}>
            <KeyValueList
              items={data.stage3Scopes.map((s) => ({
                key: s.scope,
                label: <InlineCode>{s.scope}</InlineCode>,
                value: (
                  <Stack gap={1} align="start">
                    <Badge tone={s.granted ? "success" : "critical"}>
                      {s.granted ? t("shopify.scopes.granted") : t("shopify.scopes.missing")}
                    </Badge>
                    <Text variant="body-sm" tone="subdued">
                      {t(`shopify.scopes.purpose.${s.scope}`)}
                    </Text>
                  </Stack>
                ),
              }))}
            />
            {missingScopes.length > 0 ? (
              <Banner tone="warning">{t("shopify.scopes.instructions")}</Banner>
            ) : (
              <Text variant="body-sm" tone="success">
                {t("shopify.scopes.allGranted")}
              </Text>
            )}
          </Stack>
        </Card>
        <Card title={t("shopify.products.title")} description={t("shopify.products.help")}>
          <Form method="post">
            <input type="hidden" name="intent" value="syncProducts" />
            <Button type="submit" loading={busy} disabled={!data.shop}>
              {t("shopify.products.button")}
            </Button>
          </Form>
        </Card>
        <Card title={t("shopify.import.title")} description={t("shopify.import.help")}>
          <Stack gap={3}>
            {imp ? (
              <Text>
                {t("shopify.import.state", {
                  status: t(`shopify.import.status.${imp.status ?? "queued"}`),
                  since: imp.since ?? "—",
                  imported: imp.imported ?? 0,
                  skipped: imp.skipped ?? 0,
                })}{" "}
                {t("shopify.import.updated", { updated: imp.updated ?? 0 })}
              </Text>
            ) : null}
            {imp?.failed?.length ? (
              <Banner tone="warning">{t("shopify.import.failed", { orders: imp.failed.join(", ") })}</Banner>
            ) : null}
            {!hasAllOrders ? <Banner tone="info">{t("shopify.import.limit60", { date: data.limit60 })}</Banner> : null}
            <Form method="post">
              <input type="hidden" name="intent" value="importOrders" />
              <Stack gap={2}>
                <TextField label={t("shopify.import.since")} name="since" type="date" defaultValue={data.defaultSince} required />
                <ConfirmSubmitButton
                  title={t("shopify.import.confirmTitle")}
                  message={t("shopify.import.confirmMessage")}
                  confirmLabel={t("shopify.import.button")}
                  cancelLabel={t("common.cancel")}
                  disabled={!data.shop || importRunning}
                  loading={busy || importRunning}
                >
                  {importRunning ? t("shopify.import.running") : t("shopify.import.button")}
                </ConfirmSubmitButton>
              </Stack>
            </Form>
          </Stack>
        </Card>
        <Card title={t("shopify.stock.title")} description={t("shopify.stock.help")}>
          <Stack gap={1}>
            {data.stock.length === 0 ? <Text tone="subdued">{t("shopify.stock.empty")}</Text> : null}
            {data.stock.map((v) => (
              <Text key={v.id} variant="body-sm" tone={v.status === "DELETED" ? "subdued" : "default"}>
                {v.product} · {v.variant} · {v.sku ?? "—"} — {v.available === null ? t("shopify.stock.untracked") : t("shopify.stock.available", { n: v.available })}
                {" · "}
                {formatDateTime(v.updatedAt, locale)}
              </Text>
            ))}
          </Stack>
        </Card>
        <Card title={t("shopify.diag.title")} description={t("shopify.diag.help")}>
          <Stack gap={3}>
            {data.failedOrders.length === 0 ? <Text tone="subdued">{t("shopify.diag.none")}</Text> : null}
            {data.failedOrders.map((o) => (
              <Form method="post" key={o.id}>
                <input type="hidden" name="intent" value="diagnoseAddress" />
                <input type="hidden" name="orderId" value={o.id} />
                <ConfirmSubmitButton
                  title={t("shopify.diag.confirmTitle", { order: o.orderNumber })}
                  message={t("shopify.diag.confirmMessage")}
                  confirmLabel={t("shopify.diag.run")}
                  cancelLabel={t("common.cancel")}
                >
                  {t("shopify.diag.button", { order: o.orderNumber })}
                </ConfirmSubmitButton>
              </Form>
            ))}
            {result && result.ok && "report" in result ? <DiagnosticReport report={(result as { report: DiagReport }).report} /> : null}
          </Stack>
        </Card>
      </Stack>
    </Page>
  );
}

const WORKER_TONE: Readonly<Record<WorkerStatus["worker"], BadgeTone>> = { running: "success", stopped: "critical", never: "warning" };
const CHAIN_TONE: Readonly<Record<ChainState, BadgeTone>> = {
  ok: "success",
  running: "info",
  waiting: "neutral",
  failing: "warning",
  late: "warning",
  missing: "warning",
  off: "neutral",
  idle: "neutral",
};

type BackgroundStatusData = Awaited<ReturnType<typeof backgroundStatus>>;

/**
 * Одним рядком — чи працює фонова робота; далі завдання за розкладом, що потребують уваги (завжди видно), решта — у
 * згорнутому переліку: на телефоні він довгий, а коли все гаразд — не потрібен.
 */
function BackgroundStatusView({ status }: { status: BackgroundStatusData }) {
  const t = useT();
  const locale = useLocale();
  // Обробник не працює — запізнюється все одразу: причина одна, і її сказано в першому рядку.
  const troubled = status.worker === "running" ? status.chains.filter((c) => c.troubled) : [];
  const rest = status.chains.filter((c) => !troubled.includes(c));
  return (
    <>
      <Stack direction="horizontal" gap={2} wrap align="center">
        <Badge tone={WORKER_TONE[status.worker]}>{t(`shopify.jobs.worker.${status.worker}`)}</Badge>
        <Text as="span" variant="body-sm">
          {t(`shopify.jobs.worker.${status.worker}Help`, { seconds: status.renewedSecondsAgo ?? 0, time: formatDateTime(status.renewedAt, locale) })}
        </Text>
        {troubled.length > 0 ? <Badge tone="warning">{t("shopify.jobs.troubled", { count: troubled.length })}</Badge> : null}
      </Stack>
      {troubled.length > 0 ? <ChainTable caption={t("shopify.jobs.troubled", { count: troubled.length })} rows={troubled} /> : null}
      {rest.length > 0 ? (
        <Disclosure summary={t(troubled.length > 0 ? "shopify.jobs.scheduleRest" : "shopify.jobs.schedule", { count: rest.length })}>
          <ChainTable caption={t("shopify.jobs.schedule", { count: rest.length })} rows={rest} />
        </Disclosure>
      ) : null}
    </>
  );
}

function ChainTable({ caption, rows }: { caption: string; rows: BackgroundStatusData["chains"] }) {
  const t = useT();
  const locale = useLocale();
  type Chain = (typeof rows)[number];
  const note = (c: Chain): string | null => {
    if (c.state === "failing") return t("shopify.jobs.note.failing", { time: formatDateTime(c.lastFailAt, locale), error: c.error ?? "—" });
    return c.state === "missing" || c.state === "late" || c.state === "idle" ? t(`shopify.jobs.note.${c.state}`) : null;
  };
  // Вимкнене чекає в розкладі, але нічого не робить: дати лише збивали б з пантелику.
  const time = (c: Chain, value: string | null) => (c.state === "off" ? "—" : formatDateTime(value, locale));
  return (
    <DataTable
      caption={caption}
      rows={rows}
      rowKey={(c) => c.type}
      columns={[
        {
          key: "name",
          header: t("shopify.jobs.col.name"),
          primary: true,
          render: (c) => (
            <Stack gap={1}>
              <span>{c.typeKey ? t(`shopify.jobs.type.${c.typeKey}`) : c.type}</span>
              {note(c) ? (
                <Text variant="caption" tone="subdued" weight="regular">
                  {note(c)}
                </Text>
              ) : null}
            </Stack>
          ),
        },
        {
          key: "state",
          header: t("shopify.jobs.col.state"),
          render: (c) => <Badge tone={CHAIN_TONE[c.state]}>{t(`shopify.jobs.state.${c.state}`)}</Badge>,
        },
        { key: "lastOk", header: t("shopify.jobs.col.lastOk"), width: "160px", render: (c) => time(c, c.lastOkAt) },
        { key: "next", header: t("shopify.jobs.col.next"), width: "160px", render: (c) => time(c, c.nextRunAt) },
      ]}
    />
  );
}

interface DiagReport {
  before: Record<string, unknown>;
  countryChanged: boolean;
  targetCountry: string;
  attempts: Array<{ variant: string; ok: boolean; requestId: string | null; fields: string[]; errors: string[] }>;
}

/** Звіт діагностики: лише безпечні ознаки (форми значень, коди країн/регіонів), без персональних даних. */
function DiagnosticReport({ report }: { report: DiagReport }) {
  const t = useT();
  return (
    <Stack gap={2}>
      <Text variant="body-sm">
        {t("shopify.diag.before", { data: JSON.stringify(report.before) })}
      </Text>
      <Text variant="body-sm">
        {t("shopify.diag.target", { country: report.targetCountry, changed: report.countryChanged ? t("common.yes") : t("common.no") })}
      </Text>
      {report.attempts.map((a) => (
        <Stack gap={1} key={a.variant}>
          <Text weight="semibold" tone={a.ok ? "success" : "critical"}>
            {t(`shopify.diag.variant.${a.variant}`)} — {a.ok ? t("shopify.diag.ok") : t("shopify.diag.rejected")}
          </Text>
          {a.errors.map((e) => (
            <Text key={e} variant="body-sm" tone="critical">
              {e}
            </Text>
          ))}
          <Text variant="caption" tone="subdued">
            {a.fields.join(" · ")}
          </Text>
          <Text variant="caption" tone="subdued">
            X-Request-Id: {a.requestId ?? "—"}
          </Text>
        </Stack>
      ))}
    </Stack>
  );
}

export { RouteErrorBoundary as ErrorBoundary } from "~/components/route-error";
