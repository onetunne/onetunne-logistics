/**
 * Етап 7 (S7-3): /app|/demo/operations/:operationId — прогрес масової операції (docs/stage7-design.md §7.6).
 *
 * - loader (GET): getRequestContext (у /app — authenticate.admin) → orders.view → стан операції в межах видимості
 *   (працівник — лише свої; чужа = 404): лічильники, кожен елемент (номер замовлення + код результату, без
 *   персональних даних), причини пропусків. Ці самі дані опитує сторінка /bulk/:kind (useFetcher.load — той самий
 *   origin, з токеном App Bridge у вбудованому застосунку).
 * - Демо (D6): обробника черги немає — кожен такий запит обробляє наступну частину (≤ DEMO_PUMP_MAX_ITEMS) цієї
 *   операції (лише режим demo і запит того самого origin). У робочому режимі GET нічого не змінює.
 * - action (POST): intent=cancel — скасування необроблених (той самий актор або власник).
 */
import { useEffect } from "react";
import { Form, Link, useActionData, useLoaderData, useNavigation, useRevalidator, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import { ActionBanner, type ActionResult } from "~/components/action-banner";
import { useHref } from "~/components/shell";
import { can } from "~/domain/permissions";
import { useLocale, useT } from "~/i18n";
import { formatDateTime } from "~/lib/format";
import { waybillScopeFilter } from "~/modules/bulk-operations/candidates.server";
import { pumpDemoOperation } from "~/modules/bulk-operations/demo-pump.server";
import { cancelBulkOperation, isOperationId, missingKindPermissions } from "~/modules/bulk-operations/operations.server";
import { getBulkOperationDetail, getBulkOperationStatus, type BulkOperationItemView } from "~/modules/bulk-operations/status.server";
import { bulkFilterToQuery, bulkFilterSchema } from "~/modules/commands/catalog";
import { DEMO_PUMP_MAX_ITEMS } from "~/modules/commands/limits";
import type { BulkItemStatus, BulkStatus } from "~/modules/commands/types";
import { getRequestContext } from "~/server/context.server";
import { forbidden, formString, isSameOrigin } from "~/server/http.server";
import { Badge, Button, Card, ConfirmSubmitButton, DataTable, KeyValueList, Page, Stack, Text, type BadgeTone, type DataTableColumn } from "~/ui";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const ctx = await getRequestContext(request);
  if (!can(ctx.actor, "orders.view")) throw forbidden();
  const operationId = params.operationId;
  if (!isOperationId(operationId)) throw new Response("Not Found", { status: 404 });
  // Демо-«насос»: лише видима актору операція і лише запит з того самого origin.
  if (ctx.mode === "demo" && isSameOrigin(request) && (await getBulkOperationStatus(ctx, { operationId }))) {
    await pumpDemoOperation(ctx, operationId);
  }
  const detail = await getBulkOperationDetail(ctx, operationId);
  if (!detail) throw new Response("Not Found", { status: 404 });
  const filter = bulkFilterSchema.safeParse(Object.fromEntries(Object.entries(detail.filter).filter(([k]) => k !== "exclude")));
  // Після масової перевірки — наступний крок: створення накладних з тим самим фільтром без статусів «до накладної»
  // (waybillScopeFilter: перевірені замовлення вже не «Оплачено»). Лише з дозволами виду waybills.create.
  const waybillsQuery =
    detail.operation.kind === "orders.revalidate" && filter.success && missingKindPermissions(ctx.actor, "waybills.create").length === 0
      ? bulkFilterToQuery(waybillScopeFilter(filter.data))
      : null;
  return {
    mode: ctx.mode,
    detail,
    /** Рядок запиту фільтра перевірки — посилання «До масової дії». */
    filterQuery: filter.success ? bulkFilterToQuery(filter.data) : "",
    /** Рядок запиту для «Створити накладні» (null — кнопки немає). */
    waybillsQuery,
    demoPumpSize: DEMO_PUMP_MAX_ITEMS,
  };
}

export async function action({ request, params }: ActionFunctionArgs): Promise<ActionResult> {
  const ctx = await getRequestContext(request);
  if (!can(ctx.actor, "orders.view")) throw forbidden();
  const form = await request.formData();
  if (formString(form, "intent") !== "cancel") return { ok: false, error: "error.validation" };
  const result = await cancelBulkOperation(ctx, params.operationId ?? "");
  if (result.ok) return { ok: true, message: "bulkOp.progress.cancelled" };
  return { ok: false, error: result.reason === "not_found" ? "error.notFound" : "bulkOp.progress.notCancellable" };
}

const STATUS_TONE: Record<BulkStatus, BadgeTone> = {
  previewed: "outline",
  queued: "info",
  running: "info",
  completed: "success",
  completed_with_errors: "warning",
  cancelled: "outline",
  expired: "outline",
  failed: "critical",
};

const ITEM_TONE: Record<BulkItemStatus, BadgeTone> = {
  pending: "outline",
  done: "success",
  already_exists: "neutral",
  skipped: "warning",
  failed: "critical",
};

export default function OperationStatusPage() {
  const data = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  const revalidator = useRevalidator();
  const busy = useNavigation().state !== "idle";
  const { operation: op, items, preview, live, canCancel } = data.detail;

  // Опитування, поки операція в черзі або виконується (у демо кожне опитування обробляє наступну частину).
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => {
      if (revalidator.state === "idle") void revalidator.revalidate();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [live, revalidator]);

  const columns: Array<DataTableColumn<BulkOperationItemView>> = [
    { key: "order", header: t("bulkOp.col.order"), primary: true, render: (r) => <Link to={href(`orders/${r.orderId}`)}>{r.orderNumber}</Link> },
    { key: "status", header: t("bulkOp.col.status"), render: (r) => <Badge tone={ITEM_TONE[r.status]}>{t(`bulkOp.itemStatus.${r.status}`)}</Badge> },
    { key: "result", header: t("bulkOp.col.result"), render: (r) => (r.code ? t(`bulkOp.code.${r.code}`) : "—") },
  ];
  const backHref = `${href(`bulk/${op.kind}`)}${data.filterQuery ? `?${data.filterQuery}` : ""}`;
  const finished = op.status === "completed" || op.status === "completed_with_errors";
  const waybillsHref = data.waybillsQuery !== null && finished ? `${href("bulk/waybills.create")}${data.waybillsQuery ? `?${data.waybillsQuery}` : ""}` : null;
  // Неперевірена перевірка (ніхто не підтвердив) — «Перевірив», а не «Запустив».
  const byKey = op.status === "previewed" || op.status === "expired" ? "bulkOp.progress.previewedBy" : "bulkOp.progress.startedBy";

  return (
    <Page
      title={t("bulkOp.progress.title")}
      subtitle={t(`bulkOp.title.${op.kind}`)}
      backHref={backHref}
      backLabel={t("bulkOp.progress.back")}
      titleMeta={<Badge tone={STATUS_TONE[op.status]}>{t(`bulkOp.status.${op.status}`)}</Badge>}
    >
      <Stack gap={4}>
        <ActionBanner data={result} />
        {op.errorCode ? <Text tone="critical">{t(`bulkOp.progress.error.${op.errorCode}`)}</Text> : null}
        <Card title={t("bulkOp.summary.title")}>
          <Stack gap={3}>
            <KeyValueList
              items={[
                { key: "done", label: t("bulkOp.count.done"), value: String(op.counts.done) },
                { key: "already", label: t("bulkOp.count.alreadyExists"), value: String(op.counts.alreadyExists) },
                { key: "skipped", label: t("bulkOp.count.skipped"), value: String(op.counts.skipped) },
                { key: "failed", label: t("bulkOp.count.failed"), value: String(op.counts.failed) },
                { key: "pending", label: t("bulkOp.count.pending"), value: String(op.counts.pending) },
              ]}
            />
            <Stack gap={1}>
              <Text variant="body-sm" tone="subdued">
                {t(byKey, { role: t(`role.${op.startedBy}`) })}
              </Text>
              <Text variant="body-sm" tone="subdued">
                {t("bulkOp.progress.createdAt", { time: formatDateTime(op.createdAt, locale) })}
              </Text>
              {op.expiresAt ? (
                <Text variant="body-sm" tone="subdued">
                  {t("bulkOp.progress.expiresAt", { time: formatDateTime(op.expiresAt, locale) })}
                </Text>
              ) : null}
              {op.startedAt ? (
                <Text variant="body-sm" tone="subdued">
                  {t("bulkOp.progress.startedAt", { time: formatDateTime(op.startedAt, locale) })}
                </Text>
              ) : null}
              {op.finishedAt ? (
                <Text variant="body-sm" tone="subdued">
                  {t("bulkOp.progress.finishedAt", { time: formatDateTime(op.finishedAt, locale) })}
                </Text>
              ) : null}
              {preview.blocked > 0 ? <Text variant="body-sm">{t("bulkOp.progress.previewBlocked", { count: preview.blocked })}</Text> : null}
              {preview.overflow > 0 ? <Text variant="body-sm">{t("bulkOp.progress.previewOverflow", { count: preview.overflow })}</Text> : null}
            </Stack>
            {live ? (
              <Text variant="body-sm" tone="subdued">
                {data.mode === "demo" ? t("bulkOp.progress.demoPump", { count: data.demoPumpSize }) : t("bulkOp.progress.polling")}
              </Text>
            ) : null}
            {canCancel ? (
              <Form method="post">
                <ConfirmSubmitButton
                  title={t("bulkOp.progress.cancel")}
                  message={t("bulkOp.progress.cancelHelp")}
                  confirmLabel={t("bulkOp.progress.cancel")}
                  cancelLabel={t("common.cancel")}
                  name="intent"
                  value="cancel"
                  loading={busy}
                >
                  {t("bulkOp.progress.cancel")}
                </ConfirmSubmitButton>
              </Form>
            ) : null}
          </Stack>
        </Card>
        {op.skippedByReason.length > 0 ? (
          <Card title={t("bulkOp.progress.skippedByReason")}>
            <KeyValueList items={op.skippedByReason.map((r) => ({ key: r.code, label: t(`bulkOp.code.${r.code}`), value: String(r.count) }))} />
          </Card>
        ) : null}
        <Card title={`${t("bulkOp.progress.items")} (${items.length})`}>
          <DataTable columns={columns} rows={items} rowKey={(r) => r.orderId} caption={t("bulkOp.progress.items")} />
        </Card>
        <Stack direction="horizontal" gap={2} wrap>
          {waybillsHref ? (
            <Button variant="primary" to={waybillsHref}>
              {t("bulkOp.hint.nextWaybills")}
            </Button>
          ) : null}
          <Button to={backHref}>{t("bulkOp.progress.back")}</Button>
        </Stack>
      </Stack>
    </Page>
  );
}

export { RouteErrorBoundary as ErrorBoundary } from "~/components/route-error";
