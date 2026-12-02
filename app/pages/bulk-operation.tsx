/**
 * Етап 7 (S7-3): /app|/demo/bulk/:kind — масова операція (docs/stage7-design.md §7; D4, D11).
 *
 * - loader (GET, нічого не змінює): дозволи виду (бракує — 403), фільтр із рядка запиту (bulkFilterFromQuery — ті
 *   самі ключі, що в посиланнях і намірах Sidekick; недійсний — повідомлення, а не «усі замовлення»), сухий прогін
 *   кандидатів (готові / проблемні з причинами й посиланнями на замовлення), поточна операція цього виду;
 *   documents.print — частини друку з посиланнями на наявні сторінки друку (без рядка операції).
 * - action (POST, перевірка Origin React Router + дозволи на сервері): intent=preview → рядок «previewed»
 *   (актор + відбиток + 15 хв); intent=confirm (operationId + idsSha256 + version) → CAS previewed → queued; одна кнопка.
 *   Немає дозволу виду → 403.
 * - Прогрес — на цій самій сторінці (шлях не змінюється під час наміру Sidekick): опитування /operations/:id
 *   (useFetcher.load, той самий origin); у демо кожне опитування обробляє наступну частину (D6). Кінцевий стан →
 *   повторне читання loader (лічильники й банер «зайнято» оновлюються); банер «зайнято» не показує ВЛАСНУ операцію,
 *   прогрес якої вже на сторінці.
 * - Sidekick (S7-4): useSidekickIntent — після успішного підтвердження відповідь наміру response.ok({ operationId })
 *   (лише поки намір чекає), кнопка «Закрити без змін» (response.closed()); useBulkStageFilterTool — інструмент
 *   ot_bulk_stage_filter (лише GET-перехід на той самий шлях; підтверджує людина). Сервер перевіряє все сам.
 * - `?intent=` (лише серверний рендер; intent-param.ts): JSON Shopify { action, type, value, data } або id наміру →
 *   документи documents.print (INTENT_DOCUMENTS); фільтр — лише з окремих параметрів запиту.
 * Мобільна ширина 320 px: списки — DataTable (картки) і KeyValueList.
 */
import { useEffect, useRef, useState } from "react";
import {
  Form,
  Link,
  useFetcher,
  useLoaderData,
  useLocation,
  useRevalidator,
  type ActionFunctionArgs,
  type FetcherWithComponents,
  type LoaderFunctionArgs,
  type ShouldRevalidateFunctionArgs,
} from "react-router";
import { LabelsBanner, downloadLabels, type LabelsOutcome } from "~/components/labels-download";
import { OrderStatusBadge } from "~/components/status-badge";
import { useHref } from "~/components/shell";
import { ForbiddenError } from "~/domain/permissions";
import { useSidekickIntent, type SidekickIntent } from "~/hooks/use-sidekick-intent";
import { useBulkStageFilterTool } from "~/hooks/use-staging-tools";
import { useLocale, useT, type TFunction } from "~/i18n";
import { formatDateTime } from "~/lib/format";
import { activeOperationForKind, confirmedOperationIdOfKind } from "~/modules/bulk-operations/status.server";
import {
  BULK_SCAN_LIMIT,
  computeBulkCandidates,
  groupBlocked,
  waybillScopeFilter,
  waybillStatusFilterNeverReady,
} from "~/modules/bulk-operations/candidates.server";
import { parseDocs, planDocumentParts } from "~/modules/bulk-operations/documents.server";
import { intentFromParam } from "~/modules/bulk-operations/intent-param";
import {
  cancelBulkOperation,
  confirmBulkOperation,
  isOperationId,
  missingKindPermissions,
  previewBulkOperation,
  PREVIEW_BLOCKED_LIST_LIMIT,
  type BulkPreviewOrder,
} from "~/modules/bulk-operations/operations.server";
import { INTENT_DOCUMENTS, bulkFilterFromQuery, bulkFilterToQuery, normalizeOrderNumber, orderNumberInput, type BulkFilter } from "~/modules/commands/catalog";
import { BULK_MAX_EXCLUDED, BULK_MAX_ITEMS, DEMO_PUMP_MAX_ITEMS, RESPONSE_LIST_LIMITS } from "~/modules/commands/limits";
import { BULK_DOCUMENTS, BULK_KINDS, BULK_PAGE_KINDS, type BulkKind, type BulkPageKind } from "~/modules/commands/types";
import { MAX_LABEL_ORDERS, MAX_PRINT_ORDERS } from "~/modules/packing/constants";
import { getRequestContext } from "~/server/context.server";
import { forbidden, formString, toActionError } from "~/server/http.server";
import { Badge, Banner, Button, Card, Checkbox, DataTable, KeyValueList, Page, Stack, Text, type DataTableColumn } from "~/ui";
import type { loader as progressLoader } from "./operation-status";

function isPageKind(value: unknown): value is BulkPageKind {
  return typeof value === "string" && (BULK_PAGE_KINDS as readonly string[]).includes(value);
}

function isBackground(kind: BulkPageKind): kind is BulkKind {
  return (BULK_KINDS as readonly string[]).includes(kind);
}

/** Виключені людиною номери (?exclude=1850,1851): лише коректні номери, без повторів, ≤ BULK_MAX_EXCLUDED. */
function parseExclude(value: string | null): string[] {
  const out = new Set<string>();
  for (const part of (value ?? "").split(",")) {
    const parsed = orderNumberInput.safeParse(part);
    if (parsed.success) out.add(normalizeOrderNumber(parsed.data));
    if (out.size >= BULK_MAX_EXCLUDED) break;
  }
  return [...out];
}

/** Ключ виключених номерів у рядку запиту (той самий, що в інструменті ot_bulk_stage_filter). */
const EXCLUDE_KEY = "exclude";

/**
 * Рядок запиту ТІЄЇ САМОЇ сторінки з іншим списком виключених номерів: решта параметрів (фільтр, параметри вбудованого
 * застосунку) лишається, `operation` прибирається (нова перевірка), номери — без «#», через кому (як parseExclude).
 */
export function searchWithExclude(search: string, exclude: readonly string[]): string {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  params.delete("operation");
  if (exclude.length > 0) params.set(EXCLUDE_KEY, exclude.map((n) => n.replace(/^#/, "")).join(","));
  else params.delete(EXCLUDE_KEY);
  const query = params.toString().replace(/%2C/gi, ",");
  return query ? `?${query}` : "";
}

/** Шлях масової сторінки відносно основи (/app або /demo) з фільтром. */
function bulkPath(kind: BulkPageKind, filter: BulkFilter): string {
  const query = bulkFilterToQuery(filter);
  return query ? `bulk/${kind}?${query}` : `bulk/${kind}`;
}

function requireKind(ctx: Awaited<ReturnType<typeof getRequestContext>>, kind: string | undefined): BulkPageKind {
  if (!isPageKind(kind)) throw new Response("Not Found", { status: 404 });
  if (missingKindPermissions(ctx.actor, kind).length > 0) throw forbidden();
  return kind;
}

export async function loader({ request, params }: LoaderFunctionArgs) {
  const ctx = await getRequestContext(request);
  const kind = requireKind(ctx, params.kind);
  const url = new URL(request.url);
  const parsed = bulkFilterFromQuery(url.searchParams);
  const exclude = parseExclude(url.searchParams.get("exclude"));
  const operationParam = url.searchParams.get("operation");
  const base = {
    kind,
    mode: ctx.mode,
    filterValid: parsed.ok,
    filter: parsed.ok ? parsed.filter : ({} as BulkFilter),
    filterQuery: parsed.ok ? bulkFilterToQuery(parsed.filter) : "",
    explicitScope: parsed.ok ? Boolean(parsed.filter.status?.length || parsed.filter.orderNumbers?.length) : false,
    exclude,
    // ?operation=<id> — прогрес операції на цій сторінці (лише видима актору ПІДТВЕРДЖЕНА операція цього виду; неперевірена
    // перевірка — ні: тоді сторінка показує звичайну перевірку з підтвердженням).
    operationId: null as string | null,
    // Наступний крок — масове створення накладних (той самий фільтр без статусів «до накладної», waybillScopeFilter): на
    // сторінці перевірки — завжди; на сторінці накладних — коли фільтр статусу ніколи не дасть готових (напр. лише
    // «Оплачено»). Лише за наявності дозволів виду waybills.create.
    waybillsPath: null as string | null,
  };
  if (isOperationId(operationParam) && isBackground(kind)) {
    base.operationId = await confirmedOperationIdOfKind(ctx, operationParam, kind);
  }
  if (
    parsed.ok &&
    missingKindPermissions(ctx.actor, "waybills.create").length === 0 &&
    (kind === "orders.revalidate" || (kind === "waybills.create" && waybillStatusFilterNeverReady(parsed.filter)))
  ) {
    base.waybillsPath = bulkPath("waybills.create", waybillScopeFilter(parsed.filter));
  }
  if (!parsed.ok) return { ...base, dryRun: null, documents: null, active: null, carrierReady: true };
  if (kind === "documents.print") {
    // Документи: ?docs=… має пріоритет; інакше — за наміром Sidekick (?intent=<JSON Shopify> або id наміру цієї
    // сторінки — packing_slip_create / invoice_create; INTENT_DOCUMENTS); інакше — усі.
    const docsParam = url.searchParams.getAll("docs").join(",");
    const intent = intentFromParam(url.searchParams.get("intent"), kind);
    const docs = docsParam || !intent ? parseDocs(docsParam) : [...INTENT_DOCUMENTS[intent.type]];
    const plan = await planDocumentParts(ctx, parsed.filter, docs, { excludeOrderNumbers: exclude });
    return { ...base, dryRun: null, documents: plan, active: null, carrierReady: true };
  }
  const candidates = await computeBulkCandidates(ctx, kind, parsed.filter, { excludeOrderNumbers: exclude });
  const ready = Math.min(candidates.ready.length, BULK_MAX_ITEMS);
  return {
    ...base,
    dryRun: {
      matched: candidates.matched,
      excluded: candidates.excluded,
      ready,
      overflow: candidates.ready.length - ready,
      blocked: candidates.blocked.length,
      blockedByReason: groupBlocked(candidates.blocked, RESPONSE_LIST_LIMITS.groupSamples),
      blockedOrders: candidates.blocked.slice(0, PREVIEW_BLOCKED_LIST_LIMIT).map(({ orderId, orderNumber, status, code }) => ({ orderId, orderNumber, status, code })),
      paidBlocked: candidates.blocked.filter((b) => b.code === "blocked.status" && b.status === "paid").length,
      sampleReady: candidates.ready.slice(0, RESPONSE_LIST_LIMITS.sampleOrderNumbers).map((c) => c.orderNumber),
      scanTruncated: candidates.scanTruncated,
      scanLimit: BULK_SCAN_LIMIT,
      forecast: candidates.forecast,
    },
    documents: null,
    active: await activeOperationForKind(ctx, kind),
    carrierReady: kind !== "waybills.create" || Boolean(ctx.carriers.getDefault()?.capabilities.createShipment),
  };
}

export type BulkActionResult =
  | {
      ok: true;
      intent: "preview";
      preview: {
        operationId: string | null;
        idsSha256: string | null;
        version: number | null;
        expiresAt: string | null;
        itemCount: number;
        blocked: number;
        overflow: number;
        /** Увесь прив'язаний список (елементи перевірки в порядку обробки) — людина бачить його перед підтвердженням. */
        readyOrders: BulkPreviewOrder[];
      };
    }
  | { ok: true; intent: "confirm"; operationId: string }
  | { ok: true; intent: "cancel"; operationId: string }
  | { ok: false; intent?: string; error: string; params?: Record<string, string | number> };

export async function action({ request, params }: ActionFunctionArgs): Promise<BulkActionResult> {
  const ctx = await getRequestContext(request);
  const kind = requireKind(ctx, params.kind);
  if (!isBackground(kind)) throw new Response("Method Not Allowed", { status: 405 });
  const form = await request.formData();
  const intent = formString(form, "intent");
  try {
    if (intent === "preview") {
      const parsed = bulkFilterFromQuery(new URLSearchParams(formString(form, "filter")));
      if (!parsed.ok) return { ok: false, intent, error: "bulkOp.filter.invalid" };
      const preview = await previewBulkOperation(ctx, { kind, filter: parsed.filter, excludeOrderNumbers: parseExclude(formString(form, "exclude")) });
      return {
        ok: true,
        intent: "preview",
        preview: {
          operationId: preview.operationId,
          idsSha256: preview.idsSha256,
          version: preview.version,
          expiresAt: preview.expiresAt?.toISOString() ?? null,
          itemCount: preview.itemCount,
          blocked: preview.counts.blocked,
          overflow: preview.counts.overflow,
          readyOrders: preview.readyOrders,
        },
      };
    }
    if (intent === "confirm") {
      const result = await confirmBulkOperation(ctx, {
        operationId: formString(form, "operationId"),
        idsSha256: formString(form, "idsSha256"),
        version: Number(formString(form, "version")),
        expectedKind: kind,
      });
      if (!result.ok && result.reason === "forbidden") throw forbidden();
      return result.ok ? { ok: true, intent: "confirm", operationId: result.operationId } : { ok: false, intent, error: `bulkOp.refusal.${result.reason}` };
    }
    if (intent === "cancel") {
      const operationId = formString(form, "operationId");
      const result = await cancelBulkOperation(ctx, operationId);
      return result.ok ? { ok: true, intent: "cancel", operationId } : { ok: false, intent, error: result.reason === "not_found" ? "error.notFound" : "bulkOp.progress.notCancellable" };
    }
    return { ok: false, intent, error: "error.validation" };
  } catch (e) {
    if (e instanceof ForbiddenError) throw forbidden();
    return toActionError(e);
  }
}

/** Перевірка (intent=preview) лише створює рядок перегляду — повторно читати сухий прогін сторінки не потрібно. */
export function shouldRevalidate({ formData, defaultShouldRevalidate }: ShouldRevalidateFunctionArgs): boolean {
  if (formData?.get("intent") === "preview") return false;
  return defaultShouldRevalidate;
}

type Data = ReturnType<typeof useLoaderData<typeof loader>>;

function FilterSummary({ data }: { data: Data }) {
  const t = useT();
  const location = useLocation();
  const f = data.filter;
  const lines: string[] = [];
  if (f.status?.length) lines.push(t("bulkOp.filter.status", { list: f.status.map((s) => t(`status.${s}`)).join(", ") }));
  if (f.country) lines.push(t("bulkOp.filter.country", { country: f.country }));
  if (f.orderNumbers?.length) lines.push(t("bulkOp.filter.orders", { list: f.orderNumbers.join(", ") }));
  if (f.problemCategory) lines.push(t("bulkOp.filter.category", { category: t(`problems.category.${f.problemCategory}`) }));
  if (f.placedFrom) lines.push(t("bulkOp.filter.from", { date: f.placedFrom }));
  if (f.placedTo) lines.push(t("bulkOp.filter.to", { date: f.placedTo }));
  if (f.priority) lines.push(t("bulkOp.filter.priority", { priority: t(`packing.priority.${f.priority}`) }));
  if (f.delay) lines.push(t("bulkOp.filter.delay", { delay: t(`bulkOp.delay.${f.delay}`) }));
  return (
    <Card title={t("bulkOp.filter.title")}>
      <Stack gap={2}>
        {lines.length === 0 && data.exclude.length === 0 ? <Text>{t("bulkOp.filter.none")}</Text> : lines.map((line) => <Text key={line}>{line}</Text>)}
        {data.exclude.length > 0 ? (
          // Виключені людиною — кожен можна повернути (GET на той самий шлях; сторінка робить нову перевірку).
          <Stack direction="horizontal" gap={2} wrap align="center">
            <Text>{t("bulkOp.filter.excluded")}</Text>
            {data.exclude.map((n) => (
              <Link
                key={n}
                to={{ pathname: location.pathname, search: searchWithExclude(location.search, data.exclude.filter((x) => x !== n)) }}
                preventScrollReset
                aria-label={t("bulkOp.exclude.undoLabel", { number: n })}
              >
                {t("bulkOp.exclude.undo", { number: n })}
              </Link>
            ))}
          </Stack>
        ) : null}
        {data.explicitScope ? null : (
          <Text variant="body-sm" tone="subdued">
            {t(scopeKey(data.kind))}
          </Text>
        )}
      </Stack>
    </Card>
  );
}

function scopeKey(kind: BulkPageKind): string {
  switch (kind) {
    case "waybills.create":
      return "bulkOp.scope.waybills";
    case "orders.revalidate":
      return "bulkOp.scope.revalidate";
    case "orders.resync":
      return "bulkOp.scope.resync";
    case "shipments.refresh_tracking":
      return "bulkOp.scope.tracking";
    default:
      return "bulkOp.scope.documents";
  }
}

interface ProblemRow {
  orderId: string;
  orderNumber: string;
  status: Parameters<typeof OrderStatusBadge>[0]["status"];
  code: string;
}

function Problems({ blocked, byReason, rows }: { blocked: number; byReason: Array<{ code: string; count: number }>; rows: ProblemRow[] }) {
  const t = useT();
  const href = useHref();
  if (blocked === 0) return null;
  const columns: Array<DataTableColumn<ProblemRow>> = [
    { key: "order", header: t("bulkOp.col.order"), primary: true, render: (r) => <Link to={href(`orders/${r.orderId}`)}>{r.orderNumber}</Link> },
    { key: "status", header: t("bulkOp.col.status"), render: (r) => <OrderStatusBadge status={r.status} /> },
    { key: "reason", header: t("bulkOp.col.reason"), render: (r) => t(`bulkOp.code.${r.code}`) },
  ];
  return (
    <Card title={`${t("bulkOp.problems.title")} (${blocked})`}>
      <Stack gap={3}>
        <Text weight="semibold">{t("bulkOp.problems.byReason")}</Text>
        <KeyValueList items={byReason.map((r) => ({ key: r.code, label: t(`bulkOp.code.${r.code}`), value: String(r.count) }))} />
        <DataTable columns={columns} rows={rows} rowKey={(r) => r.orderId} caption={t("bulkOp.problems.title")} />
        {rows.length < blocked ? (
          <Text variant="body-sm" tone="subdued">
            {t("bulkOp.problems.more", { shown: rows.length, total: blocked })}
          </Text>
        ) : null}
      </Stack>
    </Card>
  );
}

/**
 * Прогрес підтвердженої операції на цій самій сторінці (опитування /operations/:id). Кінцевий стан → один раз повторно
 * читається loader сторінки (лічильники перевірки, банер «зайнято», список проблемних — актуальні).
 */
function InlineProgress({ operationId, isDemo, next }: { operationId: string; isDemo: boolean; next: { path: string; label: string } | null }) {
  const t = useT();
  const href = useHref();
  const fetcher = useFetcher<typeof progressLoader>();
  const revalidator = useRevalidator();
  const url = href(`operations/${operationId}`);
  const live = fetcher.data ? fetcher.data.detail.live : true;
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const revalidateRef = useRef(revalidator.revalidate);
  revalidateRef.current = revalidator.revalidate;
  useEffect(() => {
    if (!live) return;
    if (fetcherRef.current.state === "idle" && !fetcherRef.current.data) fetcherRef.current.load(url);
    const timer = window.setInterval(() => {
      if (fetcherRef.current.state === "idle") fetcherRef.current.load(url);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [live, url]);
  // Перехід у кінцевий стан (залежності ефекту) → рівно одне повторне читання loader для цієї операції.
  const terminal = Boolean(fetcher.data && !fetcher.data.detail.live);
  useEffect(() => {
    if (terminal) void revalidateRef.current();
  }, [terminal, operationId]);
  const op = fetcher.data?.detail.operation;
  return (
    <Card title={t("bulkOp.progress.title")} actions={<Button size="sm" to={url}>{t("bulkOp.progress.open")}</Button>}>
      <Stack gap={2}>
        {op ? (
          <>
            <div>
              <Badge tone={op.status === "completed" ? "success" : op.status === "failed" ? "critical" : "info"}>{t(`bulkOp.status.${op.status}`)}</Badge>
            </div>
            <KeyValueList
              items={[
                { key: "done", label: t("bulkOp.count.done"), value: String(op.counts.done) },
                { key: "already", label: t("bulkOp.count.alreadyExists"), value: String(op.counts.alreadyExists) },
                { key: "skipped", label: t("bulkOp.count.skipped"), value: String(op.counts.skipped) },
                { key: "failed", label: t("bulkOp.count.failed"), value: String(op.counts.failed) },
                { key: "pending", label: t("bulkOp.count.pending"), value: String(op.counts.pending) },
              ]}
            />
          </>
        ) : (
          <Text tone="subdued">{t("common.loading")}</Text>
        )}
        {live ? (
          <Text variant="body-sm" tone="subdued">
            {isDemo ? t("bulkOp.progress.demoPump", { count: DEMO_PUMP_MAX_ITEMS }) : t("bulkOp.progress.polling")}
          </Text>
        ) : null}
        {next && terminal ? (
          <div>
            <Button size="sm" variant="primary" to={href(next.path)}>
              {next.label}
            </Button>
          </div>
        ) : null}
      </Stack>
    </Card>
  );
}

/** Список, відкритий одразу, якщо замовлень не більше (довший — згорнутий, розгортається одним натиском). */
const READY_LIST_OPEN_MAX = 20;

/**
 * Увесь список, який підтверджує людина (елементи перевірки — той самий список, що покриває відбиток), з «Не включати»
 * для кожного: GET на той самий шлях із доданим номером у ?exclude= (≤ BULK_MAX_EXCLUDED) → нова перевірка без нього.
 * Шлях не змінюється (намір Sidekick лишається відкритим). На 320 px — картки DataTable.
 */
export function ReadyOrdersList({ orders: rows, exclude }: { orders: readonly BulkPreviewOrder[]; exclude: readonly string[] }) {
  const t = useT();
  const href = useHref();
  const location = useLocation();
  const canExclude = exclude.length < BULK_MAX_EXCLUDED;
  const title = t("bulkOp.confirm.list", { count: rows.length });
  const columns: Array<DataTableColumn<BulkPreviewOrder>> = [
    { key: "order", header: t("bulkOp.col.order"), primary: true, render: (r) => <Link to={href(`orders/${r.orderId}`)}>{r.orderNumber}</Link> },
    { key: "status", header: t("bulkOp.col.status"), render: (r) => <OrderStatusBadge status={r.status} /> },
  ];
  if (canExclude) {
    columns.push({
      key: "exclude",
      header: t("bulkOp.col.action"),
      render: (r) => (
        <Link
          to={{ pathname: location.pathname, search: searchWithExclude(location.search, [...exclude, r.orderNumber]) }}
          preventScrollReset
          aria-label={t("bulkOp.exclude.linkLabel", { number: r.orderNumber })}
        >
          {t("bulkOp.exclude.link")}
        </Link>
      ),
    });
  }
  return (
    <details open={rows.length <= READY_LIST_OPEN_MAX || undefined}>
      <summary>
        <Text as="span" weight="semibold">
          {title}
        </Text>
      </summary>
      <div className="ot-disclosure__content">
        <Stack gap={2}>
          {canExclude ? null : (
            <Text variant="body-sm" tone="subdued">
              {t("bulkOp.exclude.limit", { max: BULK_MAX_EXCLUDED })}
            </Text>
          )}
          <DataTable columns={columns} rows={[...rows]} rowKey={(r) => r.orderId} caption={title} />
        </Stack>
      </div>
    </details>
  );
}

type ConfirmFetcher = FetcherWithComponents<BulkActionResult>;

/** id операції, яку щойно підтвердила людина на цій сторінці (відповідь дії confirm), або null. */
function confirmedOperationId(fetcher: ConfirmFetcher): string | null {
  return fetcher.data?.ok && fetcher.data.intent === "confirm" ? fetcher.data.operationId : null;
}

function ConfirmPanel({ data, confirmFetcher, progressId }: { data: Data; confirmFetcher: ConfirmFetcher; progressId: string | null }) {
  const t = useT();
  const locale = useLocale();
  const previewFetcher = useFetcher<typeof action>();
  const dryRun = data.dryRun;
  // Поки на сторінці прогрес (підтверджено / ?operation=) — нова перевірка не створюється автоматично.
  const canPreview = Boolean(dryRun && dryRun.ready > 0 && data.carrierReady && !data.active && !progressId);
  const previewRef = useRef(previewFetcher);
  previewRef.current = previewFetcher;
  const excludeValue = data.exclude.join(",");
  // Перевірка (рядок «previewed») — автоматично після відкриття сторінки й після кожної зміни фільтра (той самий шлях).
  useEffect(() => {
    if (!canPreview) return;
    void previewRef.current.submit({ intent: "preview", filter: data.filterQuery, exclude: excludeValue }, { method: "post" });
  }, [canPreview, data.filterQuery, excludeValue]);

  if (progressId) {
    const next = data.kind === "orders.revalidate" && data.waybillsPath ? { path: data.waybillsPath, label: t("bulkOp.hint.nextWaybills") } : null;
    return <InlineProgress operationId={progressId} isDemo={data.mode === "demo"} next={next} />;
  }
  if (!canPreview || !isBackground(data.kind)) return null;

  const preview = previewFetcher.data?.ok && previewFetcher.data.intent === "preview" ? previewFetcher.data.preview : null;
  const previewError = previewFetcher.data && !previewFetcher.data.ok ? previewFetcher.data : null;
  const confirmError = confirmFetcher.data && !confirmFetcher.data.ok ? confirmFetcher.data : null;
  const busy = previewFetcher.state !== "idle";
  return (
    <Card title={t("bulkOp.confirm.title")}>
      <Stack gap={3}>
        {previewError ? <Banner tone="critical">{t(previewError.error, previewError.params)}</Banner> : null}
        {confirmError ? <Banner tone="critical">{t(confirmError.error, confirmError.params)}</Banner> : null}
        {!preview || busy ? (
          <Text tone="subdued">{t("bulkOp.confirm.preparing")}</Text>
        ) : preview.operationId && preview.idsSha256 && preview.version !== null && preview.expiresAt ? (
          <confirmFetcher.Form method="post">
            <input type="hidden" name="intent" value="confirm" />
            <input type="hidden" name="operationId" value={preview.operationId} />
            <input type="hidden" name="idsSha256" value={preview.idsSha256} />
            <input type="hidden" name="version" value={String(preview.version)} />
            <Stack gap={2}>
              <Text>{t("bulkOp.confirm.help", { count: preview.itemCount, expires: formatDateTime(preview.expiresAt, locale) })}</Text>
              <ReadyOrdersList orders={preview.readyOrders} exclude={data.exclude} />
              <Text variant="body-sm" tone="subdued">
                {t("bulkOp.confirm.digest", { digest: preview.idsSha256.slice(0, 12) })}
              </Text>
              <div>
                <Button type="submit" variant="primary" loading={confirmFetcher.state !== "idle"}>
                  {t(`bulkOp.confirm.button.${data.kind}`, { count: preview.itemCount })}
                </Button>
              </div>
            </Stack>
          </confirmFetcher.Form>
        ) : (
          <Text>{t("bulkOp.summary.noneReady")}</Text>
        )}
        <previewFetcher.Form method="post">
          <input type="hidden" name="intent" value="preview" />
          <input type="hidden" name="filter" value={data.filterQuery} />
          <input type="hidden" name="exclude" value={excludeValue} />
          <Button type="submit" size="sm" loading={busy}>
            {t("bulkOp.confirm.recheck")}
          </Button>
        </previewFetcher.Form>
      </Stack>
    </Card>
  );
}

function DryRunSummary({ data }: { data: Data }) {
  const t = useT();
  const href = useHref();
  const d = data.dryRun;
  if (!d) return null;
  const revalidateHref = `${href("bulk/orders.revalidate")}${data.filterQuery ? `?${data.filterQuery}` : ""}`;
  return (
    <Card title={t("bulkOp.summary.title")}>
      <Stack gap={2}>
        <KeyValueList
          items={[
            { key: "matched", label: t("bulkOp.summary.matched"), value: String(d.matched) },
            { key: "ready", label: t("bulkOp.summary.ready"), value: String(d.ready) },
            { key: "blocked", label: t("bulkOp.summary.blocked"), value: String(d.blocked) },
          ]}
        />
        {d.overflow > 0 ? <Banner tone="info">{t("bulkOp.summary.overflow", { max: BULK_MAX_ITEMS, count: d.overflow })}</Banner> : null}
        {d.excluded > 0 ? <Text variant="body-sm">{t("bulkOp.summary.excluded", { count: d.excluded })}</Text> : null}
        {d.scanTruncated ? <Banner tone="warning">{t("bulkOp.summary.scanTruncated", { count: d.scanLimit })}</Banner> : null}
        {d.sampleReady.length > 0 ? <Text variant="body-sm">{t("bulkOp.summary.sample", { list: d.sampleReady.join(", ") })}</Text> : null}
        {d.forecast ? <Text variant="body-sm">{t("bulkOp.summary.forecast", d.forecast)}</Text> : null}
        {d.ready === 0 ? <Text tone="subdued">{t("bulkOp.summary.noneReady")}</Text> : null}
        {data.kind === "waybills.create" && d.paidBlocked > 0 ? (
          <Banner tone="info">
            <p>{t("bulkOp.hint.revalidateFirst")}</p>
            <p>
              <Link to={revalidateHref}>{t("bulkOp.hint.revalidateLink")}</Link>
            </p>
          </Banner>
        ) : null}
        {data.kind === "waybills.create" && data.waybillsPath ? (
          <Banner tone="info">
            <p>{t("bulkOp.hint.statusNeverReady")}</p>
            <p>
              <Link to={href(data.waybillsPath)}>{t("bulkOp.hint.allAwaitingWaybill")}</Link>
            </p>
          </Banner>
        ) : null}
        {data.kind === "orders.revalidate" && data.waybillsPath ? (
          <Text variant="body-sm">
            {t("bulkOp.hint.next")} <Link to={href(data.waybillsPath)}>{t("bulkOp.hint.nextWaybills")}</Link>
          </Text>
        ) : null}
        {!data.carrierReady ? <Banner tone="warning">{t("bulkOp.hint.carrierNotConfigured")}</Banner> : null}
      </Stack>
    </Card>
  );
}

function DocumentsView({ data }: { data: Data }) {
  const t = useT();
  const href = useHref();
  const plan = data.documents;
  const [labels, setLabels] = useState<LabelsOutcome | null>(null);
  if (!plan) return null;
  const partLabel = (p: (typeof plan.printParts)[number]) => t("bulkOp.docs.part", { index: p.index, first: p.firstOrderNumber, last: p.lastOrderNumber, count: p.count });
  const onLabels = async (path: string) => {
    setLabels(null);
    setLabels(await downloadLabels(href(path)));
  };
  return (
    <Stack gap={4}>
      <Card title={t("bulkOp.docs.title")} description={t("bulkOp.docs.help")}>
        <Form method="get">
          {[...new URLSearchParams(data.filterQuery).entries()].map(([k, v]) => (
            <input key={k} type="hidden" name={k} value={v} />
          ))}
          {data.exclude.length > 0 ? <input type="hidden" name="exclude" value={data.exclude.join(",")} /> : null}
          <Stack gap={2}>
            <Text weight="semibold">{t("bulkOp.docs.choose")}</Text>
            {BULK_DOCUMENTS.map((d) => (
              <Checkbox key={d} id={`doc-${d}`} name="docs" value={d} label={t(`bulkOp.docs.${d}`)} defaultChecked={plan.docs.includes(d)} />
            ))}
            <div>
              <Button type="submit" size="sm">
                {t("bulkOp.docs.apply")}
              </Button>
            </div>
          </Stack>
        </Form>
      </Card>
      <Card title={t("bulkOp.summary.title")}>
        <KeyValueList
          items={[
            { key: "ready", label: t("bulkOp.summary.ready"), value: String(plan.ready) },
            { key: "blocked", label: t("bulkOp.summary.blocked"), value: String(plan.blocked) },
          ]}
        />
        {plan.overflow > 0 ? <Banner tone="info">{t("bulkOp.summary.overflow", { max: BULK_MAX_ITEMS, count: plan.overflow })}</Banner> : null}
        {plan.ready === 0 ? <Text tone="subdued">{t("bulkOp.docs.none")}</Text> : null}
      </Card>
      {plan.printParts.length > 0 ? (
        <Card title={t("bulkOp.docs.printParts", { size: MAX_PRINT_ORDERS })}>
          <Stack gap={2}>
            {plan.printParts.map((p) => (
              <Stack key={p.index} direction="horizontal" gap={2} wrap align="center">
                <Text>{partLabel(p)}</Text>
                <Button size="sm" to={href(p.path)}>
                  {t("bulkOp.docs.openPrint")}
                </Button>
              </Stack>
            ))}
          </Stack>
        </Card>
      ) : null}
      {plan.labelParts.length > 0 ? (
        <Card title={t("bulkOp.docs.labelParts", { size: MAX_LABEL_ORDERS })}>
          <Stack gap={2}>
            {labels ? <LabelsBanner outcome={labels} isDemo={data.mode === "demo"} /> : null}
            {plan.labelParts.map((p) => (
              <Stack key={p.index} direction="horizontal" gap={2} wrap align="center">
                <Text>{partLabel(p)}</Text>
                <Button size="sm" onClick={() => void onLabels(p.path)}>
                  {t("bulkOp.docs.openLabels")}
                </Button>
              </Stack>
            ))}
          </Stack>
        </Card>
      ) : null}
      <Problems blocked={plan.blocked} byReason={plan.blockedByReason} rows={plan.blockedOrders} />
    </Stack>
  );
}

/** «Зараз виконується інша операція цього виду» — але не для власної операції, прогрес якої вже на сторінці. */
function BusyBanner({ data, t, progressId }: { data: Data; t: TFunction; progressId: string | null }) {
  const href = useHref();
  if (!data.active) return null;
  if (progressId && data.active.operationId === progressId) return null;
  return (
    <Banner tone="warning">
      <p>{t("bulkOp.busy")}</p>
      {data.active.operationId ? (
        <p>
          <Link to={href(`operations/${data.active.operationId}`)}>{t("bulkOp.busy.link")}</Link>
        </p>
      ) : null}
    </Banner>
  );
}

/**
 * Намір Sidekick на цій сторінці: поки чекає відповіді — пояснення й «Закрити без змін» (response.closed()); після
 * відповіді — підтвердження, що Sidekick отримав результат. Без наміру (звичайне відкриття, демо) — нічого.
 */
function SidekickIntentBanner({ intent, t }: { intent: SidekickIntent; t: TFunction }) {
  if (intent.phase === "pending") {
    return (
      <Banner tone="info" title={t("bulkOp.sidekick.title")}>
        <Stack gap={2}>
          <Text>{t("bulkOp.sidekick.pending")}</Text>
          <div>
            <Button size="sm" onClick={() => void intent.close()}>
              {t("bulkOp.sidekick.close")}
            </Button>
          </div>
        </Stack>
      </Banner>
    );
  }
  if (intent.phase === "answered") return <Banner tone="success">{t("bulkOp.sidekick.answered")}</Banner>;
  if (intent.phase === "failed") return <Banner tone="warning">{t("bulkOp.sidekick.failed")}</Banner>;
  return null;
}

export default function BulkOperationPage() {
  const data = useLoaderData<typeof loader>();
  const t = useT();
  const intent = useSidekickIntent();
  // Підтвердження — тут (а не в ConfirmPanel): id операції потрібен відповіді наміру й банеру «зайнято».
  const confirmFetcher = useFetcher<typeof action>();
  const confirmedId = confirmedOperationId(confirmFetcher);
  const progressId = isBackground(data.kind) ? (confirmedId ?? data.operationId) : null;
  useBulkStageFilterTool({ kind: data.kind, operationStarted: Boolean(progressId), readyCount: data.dryRun?.ready ?? data.documents?.ready ?? null });
  // Людина підтвердила саме цей список → Sidekick отримує лише id операції (без персональних даних), один раз.
  const { phase: intentPhase, complete: completeIntent } = intent;
  useEffect(() => {
    if (confirmedId && intentPhase === "pending") void completeIntent({ operationId: confirmedId });
  }, [confirmedId, intentPhase, completeIntent]);
  return (
    <Page title={t(`bulkOp.title.${data.kind}`)} subtitle={t(`bulkOp.subtitle.${data.kind}`)}>
      <Stack gap={4}>
        <SidekickIntentBanner intent={intent} t={t} />
        {!data.filterValid ? <Banner tone="critical">{t("bulkOp.filter.invalid")}</Banner> : null}
        {data.filterValid ? <FilterSummary data={data} /> : null}
        {data.kind === "documents.print" ? (
          <DocumentsView data={data} />
        ) : (
          <>
            <BusyBanner data={data} t={t} progressId={progressId} />
            <DryRunSummary data={data} />
            <ConfirmPanel data={data} confirmFetcher={confirmFetcher} progressId={progressId} />
            {data.dryRun ? <Problems blocked={data.dryRun.blocked} byReason={data.dryRun.blockedByReason} rows={data.dryRun.blockedOrders} /> : null}
          </>
        )}
      </Stack>
    </Page>
  );
}

export { RouteErrorBoundary as ErrorBoundary } from "~/components/route-error";
