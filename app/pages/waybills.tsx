/**
 * «Накладні»: компактний список для логістики (спершу телефон).
 * Вкладки категорій з лічильниками, пошук (замовлення / накладна / ім'я), фільтри (країна, період створення, перевізник),
 * сортування, «Без змін» (?stale=1), 50 на сторінку. Категорії й пороги — app/modules/shipments/waybill-categories.ts,
 * запити — waybill-list.server.ts (лічильники одним GROUP BY, сторінка, варіанти фільтрів).
 *
 * Дії з вибраними — лише через наявні маршрути й сервіси (сторінка нічого не змінює й не звертається до перевізника):
 *  - «Оновити статуси» → /bulk/shipments.refresh_tracking?orders=… (перегляд масової дії; оновлення — лише після
 *    підтвердження людиною; дозволи BULK_KIND_PERMISSIONS перевіряє сервер тієї сторінки);
 *  - «Друкувати етикетки» → picking/labels?ids=<замовлення> (об'єднаний PDF; packing.perform + orders.view на сервері).
 * Останній рядок запиту зберігається в браузері (localStorage `ot:waybills:filters`) і відновлюється на /waybills без
 * параметрів.
 */
import { Fragment, useEffect, useRef, useState } from "react";
import { Form, Link, useLoaderData, useLocation, useNavigate, useNavigation, type LoaderFunctionArgs } from "react-router";
import { BulkEntryLinks } from "~/components/bulk-entry-links";
import { LabelsBanner, downloadLabels, type LabelsOutcome } from "~/components/labels-download";
import { useCan, useHref, useShell } from "~/components/shell";
import { ShipmentStatusBadge, TestBadge } from "~/components/status-badge";
import { TrackingStatusBadge, isTrackingStatus } from "~/components/tracking-badge";
import { ForbiddenError } from "~/domain/permissions";
import { hasKey, useLocale, useT, type TFunction } from "~/i18n";
import { NOVA_GLOBAL_CODE } from "~/integrations/carriers/nova-global";
import type { CarrierCapabilities } from "~/integrations/carriers/types";
import { countryName, formatDate, formatDateTime, formatWeight } from "~/lib/format";
import { BULK_ENTRY_KINDS, bulkEntryLinks } from "~/modules/bulk-operations/entry-links.server";
import { bulkFilterToQuery } from "~/modules/commands/catalog";
import { BULK_FILTER_MAX_ORDER_NUMBERS } from "~/modules/commands/limits";
import { BULK_KIND_PERMISSIONS } from "~/modules/commands/types";
import { MAX_LABEL_ORDERS } from "~/modules/packing/constants";
import {
  DAY_MS,
  STALE_DAYS,
  STALE_NOT_SHIPPED_DAYS,
  WAYBILL_CATEGORIES,
  WAYBILL_QUERY_MAX,
  WAYBILL_SORTS,
  activeWaybillFilterCount,
  countryFlag,
  parseWaybillFilters,
  waybillSearch,
  type WaybillCategory,
  type WaybillFilters,
} from "~/modules/shipments/waybill-categories";
import { loadWaybillList } from "~/modules/shipments/waybill-list.server";
import { getRequestContext } from "~/server/context.server";
import {
  Badge,
  Button,
  Card,
  DataTable,
  Disclosure,
  Divider,
  EmptyState,
  Grid,
  InlineCode,
  KeyValueList,
  Page,
  Pagination,
  Select,
  Stack,
  Tabs,
  Text,
  TextField,
  type BadgeTone,
  type DataTableColumn,
  type TabItem,
} from "~/ui";

/** Ключ збереженого рядка запиту (localStorage браузера; лише зручність, не обов'язковий стан). */
export const WAYBILLS_FILTERS_STORAGE_KEY = "ot:waybills:filters";

/** Права масових дій — ті самі, що перевіряють сервери відповідних маршрутів. */
const REFRESH_PERMISSIONS = BULK_KIND_PERMISSIONS["shipments.refresh_tracking"];
const LABELS_PERMISSIONS = ["packing.perform", "orders.view"] as const;

/** Можливості перевізника в згорнутій довідці. */
const SHOWN_CAPABILITIES = [
  "createShipment",
  "cancelShipment",
  "findByReference",
  "rates",
  "tracking",
  "documents",
] as const satisfies ReadonlyArray<keyof CarrierCapabilities>;

export async function loader({ request }: LoaderFunctionArgs) {
  const ctx = await getRequestContext(request);
  const filters = parseWaybillFilters(new URL(request.url).searchParams);
  let list;
  try {
    list = await loadWaybillList(ctx, filters);
  } catch (e) {
    if (e instanceof ForbiddenError) throw new Response("Forbidden", { status: 403 });
    throw e;
  }

  const defaultCode = ctx.carriers.getDefault()?.code ?? null;
  const carriers = ctx.carriers.list().map((adapter) => ({
    code: adapter.code,
    displayName: adapter.displayName,
    mode: adapter.mode,
    isDefault: adapter.code === defaultCode,
    configured: adapter.capabilities.createShipment,
    capabilities: SHOWN_CAPABILITIES.map((key) => ({ key, available: adapter.capabilities[key] })),
  }));

  return {
    filters: { ...filters, page: list.page },
    now: ctx.now(),
    // Етап 7: «Масові дії» для всього набору (без фільтра); лише види, на які актор має дозволи.
    bulkLinks: bulkEntryLinks(ctx.actor, BULK_ENTRY_KINDS.waybills, null),
    carriers,
    novaGlobalRegistered: carriers.some((c) => c.code === NOVA_GLOBAL_CODE),
    counts: list.counts,
    staleCount: list.staleCount,
    statusCounts: list.statusCounts,
    total: list.total,
    page: list.page,
    pages: list.pages,
    pageSize: list.pageSize,
    truncated: list.total > list.rows.length,
    options: {
      countries: list.options.countries.map((code) => ({ code, name: countryName(code, ctx.locale) })),
      carriers: list.options.carriers,
    },
    // Лише поля списку: без знімка запиту до перевізника (персональні дані) і тексту помилок.
    shipments: list.rows.map((r) => ({ ...r, countryLabel: r.countryCode ? countryName(r.countryCode, ctx.locale) : null })),
  };
}

type LoaderData = Awaited<ReturnType<typeof loader>>;
type Carrier = LoaderData["carriers"][number];
type Row = LoaderData["shipments"][number];

const DASH = "—";

const CATEGORY_TONE: Record<WaybillCategory, BadgeTone> = {
  created_not_sent: "outline",
  in_transit: "neutral",
  customs: "warning",
  awaiting: "info",
  delivered: "success",
  problem: "critical",
  returned: "warning",
  cancelled: "outline",
};

/** Назва перевізника: перекладена для відомих адаптерів (тестовий), інакше — назва з адаптера. */
function useCarrierName(): (code: string, displayName: string) => string {
  const t = useT();
  return (code, displayName) => {
    const key = `waybills.carrierName.${code}`;
    return hasKey(key) ? t(key) : displayName;
  };
}

/** «щойно» / «N хв тому» / «N год тому» / «N дн. тому» — від часу сервера (однаково при SSR і гідратації). */
function relativeLabel(t: TFunction, at: Date, now: Date): string {
  const minutes = Math.floor((now.getTime() - at.getTime()) / 60_000);
  if (minutes < 1) return t("waybills.relative.now");
  if (minutes < 60) return t("waybills.relative.minutes", { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("waybills.relative.hours", { count: hours });
  return t("waybills.relative.days", { count: Math.floor(hours / 24) });
}

function durationLabel(t: TFunction, ms: number): string {
  const days = Math.floor(ms / DAY_MS);
  return days < 1 ? t("waybills.duration.lessThanDay") : t("waybills.duration.days", { count: days });
}

/** Рядок запиту для збереження: лише відомі параметри, без номера сторінки. */
function storableSearch(search: string): string {
  const f = parseWaybillFilters(new URLSearchParams(search));
  return waybillSearch({ ...f, page: 1 });
}

/** Зберігає останній рядок запиту й відновлює його на /waybills без параметрів (лише перший показ сторінки). */
function useRememberedFilters() {
  const location = useLocation();
  const navigate = useNavigate();
  const first = useRef(true);
  useEffect(() => {
    const current = storableSearch(location.search);
    if (first.current) {
      first.current = false;
      if (!current) {
        let stored: string | null = null;
        try {
          stored = window.localStorage.getItem(WAYBILLS_FILTERS_STORAGE_KEY);
        } catch {
          stored = null;
        }
        const restored = stored ? storableSearch(stored) : "";
        if (restored) navigate({ pathname: location.pathname, search: restored }, { replace: true, preventScrollReset: true });
        return;
      }
    }
    try {
      if (current) window.localStorage.setItem(WAYBILLS_FILTERS_STORAGE_KEY, current);
      else window.localStorage.removeItem(WAYBILLS_FILTERS_STORAGE_KEY);
    } catch {
      // Сховище недоступне (приватний режим, заборона) — працюємо без запам'ятовування.
    }
  }, [location.search, location.pathname, navigate]);
}

function CopyNumber({ value }: { value: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="plain"
      size="sm"
      aria-label={t("waybills.copy", { number: value })}
      title={copied ? t("waybills.copied") : t("waybills.copy", { number: value })}
      onClick={() => {
        void navigator.clipboard
          ?.writeText(value)
          .then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          })
          .catch(() => undefined);
      }}
    >
      <span aria-hidden="true">{copied ? "✓" : "⧉"}</span>
    </Button>
  );
}

export default function WaybillsPage() {
  const data = useLoaderData<typeof loader>();
  const t = useT();
  const locale = useLocale();
  const can = useCan();
  const href = useHref();
  const { mode } = useShell();
  const location = useLocation();
  const navigate = useNavigate();
  const navigation = useNavigation();
  const carrierName = useCarrierName();
  useRememberedFilters();

  const { shipments: rows, filters } = data;
  const now = new Date(data.now);
  const basePath = href("waybills");
  const listHref = (f: Partial<WaybillFilters>) => `${basePath}${waybillSearch(f)}`;
  const keep: Partial<WaybillFilters> = { q: filters.q, country: filters.country, from: filters.from, to: filters.to, carrier: filters.carrier, sort: filters.sort, stale: filters.stale };
  const active = activeWaybillFilterCount(filters);
  const isFiltering = navigation.state === "loading" && navigation.location.pathname === location.pathname;

  const carriersByCode = new Map(data.carriers.map((c) => [c.code, c]));
  const nameOf = (code: string) => carrierName(code, carriersByCode.get(code)?.displayName ?? code);
  const multiCarrier = data.options.carriers.length > 1;

  // Дії з вибраними (видно лише з дозволами; рішення однаково ухвалює сервер відповідного маршруту).
  const canRefresh = REFRESH_PERMISSIONS.every((p) => can(p));
  const canLabels = LABELS_PERMISSIONS.every((p) => can(p));
  const canBulk = (canRefresh || canLabels) && rows.length > 0;
  const tableRef = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [labels, setLabels] = useState<LabelsOutcome | null>(null);
  const [labelsBusy, setLabelsBusy] = useState(false);
  useEffect(() => {
    const boxes = tableRef.current?.querySelectorAll<HTMLInputElement>("input[data-ot-row-select]:checked");
    setSelected(boxes ? Array.from(boxes).map((b) => b.value) : []);
  }, [rows]);
  const selectedRows = rows.filter((r) => selected.includes(r.id));
  const orderNumbers = [...new Set(selectedRows.map((r) => r.orderNumber))];
  const orderIds = [...new Set(selectedRows.map((r) => r.orderId))];
  const refreshOver = orderNumbers.length > BULK_FILTER_MAX_ORDER_NUMBERS;
  const labelsOver = orderIds.length > MAX_LABEL_ORDERS;

  function onRefresh() {
    if (orderNumbers.length === 0 || refreshOver) return;
    navigate(`${href("bulk/shipments.refresh_tracking")}?${bulkFilterToQuery({ orderNumbers })}`);
  }

  async function onLabels() {
    if (orderIds.length === 0 || labelsOver) return;
    setLabels(null);
    setLabelsBusy(true);
    try {
      setLabels(await downloadLabels(`${href("picking/labels")}?${orderIds.map((id) => `ids=${encodeURIComponent(id)}`).join("&")}`));
    } finally {
      setLabelsBusy(false);
    }
  }

  const tabs: TabItem[] = [
    { key: "all", label: t("waybills.cat.all"), href: listHref(keep), count: data.counts.all },
    ...WAYBILL_CATEGORIES.map((cat) => ({ key: cat, label: t(`waybills.cat.${cat}`), href: listHref({ ...keep, cat }), count: data.counts[cat] })),
  ];

  const columns: Array<DataTableColumn<Row>> = [
    {
      key: "waybill",
      header: t("waybills.col.waybill"),
      primary: true,
      render: (r) => (
        <Stack as="span" direction="horizontal" gap={1} align="center" wrap>
          {r.waybillNumber ? (
            <>
              <InlineCode>{r.waybillNumber}</InlineCode>
              <CopyNumber value={r.waybillNumber} />
            </>
          ) : (
            <Text as="span" variant="caption" tone="subdued">
              {t("waybills.noNumber")} <InlineCode>{r.reference}</InlineCode>
            </Text>
          )}
          {r.mode === "test" ? <TestBadge /> : null}
          {r.generation > 1 ? (
            <Badge tone="outline" size="sm" title={t("waybills.reissued.hint")}>
              {t("waybills.reissued", { generation: r.generation })}
            </Badge>
          ) : null}
        </Stack>
      ),
    },
    {
      key: "order",
      header: t("waybills.col.order"),
      render: (r) => (
        <Stack as="span" direction="horizontal" gap={2} align="center">
          <Link to={href(`orders/${r.orderId}`)}>{r.orderNumber}</Link>
          {r.shopifyAdminUrl ? (
            <a href={r.shopifyAdminUrl} target="_blank" rel="noopener noreferrer" title={t("waybills.shopifyTitle", { number: r.orderNumber })}>
              <Text as="span" variant="caption">
                {t("waybills.shopify")} ↗
              </Text>
            </a>
          ) : null}
        </Stack>
      ),
    },
    {
      key: "category",
      header: t("waybills.col.category"),
      render: (r) => (
        <Stack as="span" direction="horizontal" gap={1} align="center" wrap>
          <Badge tone={CATEGORY_TONE[r.category]} size="sm">
            {t(`waybills.badge.${r.category}`)}
          </Badge>
          {r.staleDays !== null ? (
            <Badge tone="warning" size="sm" title={t("waybills.stale.hint", { notShipped: STALE_NOT_SHIPPED_DAYS, other: STALE_DAYS })}>
              {t("waybills.stale.badge", { days: r.staleDays })}
            </Badge>
          ) : null}
        </Stack>
      ),
    },
    {
      key: "tracking",
      header: t("tracking.col.tracking"),
      hideOnMobile: true,
      render: (r) =>
        r.status === "created" ? <TrackingStatusBadge status={isTrackingStatus(r.trackingStatus) ? r.trackingStatus : null} checked={r.trackingChecked} size="sm" /> : <ShipmentStatusBadge status={r.status} />,
    },
    {
      key: "customer",
      header: t("waybills.col.customer"),
      hideOnMobile: true,
      render: (r) => r.customerName || DASH,
    },
    {
      key: "destination",
      header: t("waybills.col.destination"),
      render: (r) =>
        r.countryCode ? (
          <span title={r.countryLabel ?? r.countryCode}>
            <span aria-hidden="true">{countryFlag(r.countryCode)} </span>
            {r.countryCode}
          </span>
        ) : (
          DASH
        ),
    },
    ...(multiCarrier
      ? [{ key: "carrier", header: t("waybills.col.carrier"), hideOnMobile: true, render: (r: Row) => nameOf(r.carrierCode) } satisfies DataTableColumn<Row>]
      : []),
    {
      key: "created",
      header: t("waybills.col.created"),
      hideOnMobile: true,
      render: (r) => <time dateTime={new Date(r.createdAt).toISOString()}>{formatDate(r.createdAt, locale)}</time>,
    },
    {
      key: "updated",
      header: t("waybills.col.updated"),
      render: (r) => (
        <time dateTime={new Date(r.lastChangeAt).toISOString()} title={formatDateTime(r.lastChangeAt, locale)}>
          {relativeLabel(t, new Date(r.lastChangeAt), now)}
        </time>
      ),
    },
    {
      key: "duration",
      header: t("waybills.col.duration"),
      hideOnMobile: true,
      align: "end",
      render: (r) => (
        <Text as="span" numeric>
          {durationLabel(t, r.durationMs)}
        </Text>
      ),
    },
    {
      key: "weight",
      header: t("waybills.col.weight"),
      hideOnMobile: true,
      align: "end",
      render: (r) => (
        <Text as="span" numeric>
          {formatWeight(r.chargeableWeightGrams, locale)}
        </Text>
      ),
    },
  ];

  const filtered = active > 0 || filters.cat !== null || filters.stale;
  const emptyState = filtered ? (
    <EmptyState
      title={t("waybills.empty.filtered")}
      description={t("waybills.empty.filteredHint")}
      action={<Button to={basePath}>{t("common.reset")}</Button>}
    />
  ) : (
    <EmptyState
      title={t("waybills.empty.title")}
      description={t("waybills.empty.description")}
      action={<Button to={href("orders")}>{t("waybills.empty.toOrders")}</Button>}
    />
  );

  const from = data.total === 0 ? 0 : (data.page - 1) * data.pageSize + 1;
  const to = from === 0 ? 0 : from + rows.length - 1;

  return (
    <Page title={t("nav.waybills")}>
      <Stack gap={3}>
        <Text variant="caption" tone="subdued">
          {t(mode === "demo" ? "waybills.hint.demo" : "waybills.hint.live")}
        </Text>
        {labels ? <LabelsBanner outcome={labels} isDemo={mode === "demo"} /> : null}
        <BulkEntryLinks links={data.bulkLinks} />

        <Tabs items={tabs} selected={filters.cat ?? "all"} ariaLabel={t("waybills.tabs.label")} />

        <Card>
          <Form key={location.search} method="get" role="search" aria-label={t("waybills.filters.label")}>
            {filters.cat ? <input type="hidden" name="cat" value={filters.cat} /> : null}
            {filters.stale ? <input type="hidden" name="stale" value="1" /> : null}
            <Stack gap={3}>
              <Stack direction="horizontal" gap={2} align="end" wrap>
                <div style={{ flex: "1 1 14rem", minWidth: 0 }}>
                  <TextField
                    id="waybills-q"
                    type="search"
                    name="q"
                    label={t("waybills.filters.q")}
                    placeholder={t("waybills.filters.qPlaceholder")}
                    defaultValue={filters.q}
                    maxLength={WAYBILL_QUERY_MAX}
                    autoComplete="off"
                    spellCheck={false}
                  />
                </div>
                <Button type="submit" variant="primary" loading={isFiltering}>
                  {t("common.apply")}
                </Button>
              </Stack>
              <Disclosure collapsedOnMobile summary={active > 0 ? t("waybills.filters.titleActive", { count: active }) : t("common.filters")}>
                <Stack gap={3}>
                  <Grid columns={{ xs: 1, md: 2, lg: 5 }} gap={3}>
                    <Select
                      id="waybills-country"
                      name="country"
                      label={t("waybills.filters.country")}
                      placeholder={t("waybills.filters.any")}
                      options={data.options.countries.map((c) => ({ value: c.code, label: `${countryFlag(c.code)} ${c.name}`.trim() }))}
                      defaultValue={filters.country ?? ""}
                    />
                    <Select
                      id="waybills-carrier"
                      name="carrier"
                      label={t("waybills.filters.carrier")}
                      placeholder={t("waybills.filters.any")}
                      options={data.options.carriers.map((code) => ({ value: code, label: nameOf(code) }))}
                      defaultValue={filters.carrier ?? ""}
                    />
                    <TextField id="waybills-from" type="date" name="from" label={t("waybills.filters.from")} defaultValue={filters.from ?? ""} />
                    <TextField id="waybills-to" type="date" name="to" label={t("waybills.filters.to")} defaultValue={filters.to ?? ""} />
                    <Select
                      id="waybills-sort"
                      name="sort"
                      label={t("waybills.filters.sort")}
                      options={WAYBILL_SORTS.map((s) => ({ value: s, label: t(`waybills.sort.${s}`) }))}
                      defaultValue={filters.sort}
                    />
                  </Grid>
                  <Stack direction="horizontal" gap={2}>
                    <Button to={listHref({ cat: filters.cat, stale: filters.stale })} disabled={active === 0} size="sm">
                      {t("common.reset")}
                    </Button>
                  </Stack>
                </Stack>
              </Disclosure>
            </Stack>
          </Form>
        </Card>

        <Stack direction="horizontal" gap={2} align="center" justify="between" wrap>
          <Button
            size="sm"
            variant={filters.stale ? "primary" : "secondary"}
            to={listHref({ ...keep, cat: filters.cat, stale: !filters.stale })}
            title={t("waybills.stale.hint", { notShipped: STALE_NOT_SHIPPED_DAYS, other: STALE_DAYS })}
            aria-pressed={filters.stale}
          >
            {t("waybills.stale.chip", { count: data.staleCount })}
          </Button>
          {data.total > 0 ? (
            <Text as="span" variant="caption" tone="subdued">
              {t("waybills.range", { from, to, total: data.total })}
            </Text>
          ) : null}
        </Stack>

        {canBulk ? (
          <section aria-label={t("waybills.bulk.label")}>
            <Stack direction="horizontal" gap={2} align="center" wrap>
              <span aria-live="polite">
                <Text as="span" variant="body-sm" weight="semibold">
                  {t("common.selected", { count: selectedRows.length })}
                </Text>
              </span>
              {canRefresh ? (
                <Button size="sm" disabled={orderNumbers.length === 0 || refreshOver} onClick={onRefresh} title={t("waybills.bulk.refreshNote")}>
                  {t("waybills.bulk.refresh")}
                </Button>
              ) : null}
              {canLabels ? (
                <Button size="sm" disabled={orderIds.length === 0 || labelsOver || labelsBusy} loading={labelsBusy} onClick={() => void onLabels()}>
                  {t("waybills.bulk.labels")}
                </Button>
              ) : null}
              <Text as="span" variant="caption" tone="subdued">
                {selectedRows.length === 0
                  ? t("waybills.bulk.hint")
                  : refreshOver && canRefresh
                    ? t("waybills.bulk.refreshLimit", { max: BULK_FILTER_MAX_ORDER_NUMBERS })
                    : labelsOver && canLabels
                      ? t("waybills.bulk.labelsLimit", { max: MAX_LABEL_ORDERS })
                      : canRefresh
                        ? t("waybills.bulk.refreshNote")
                        : null}
              </Text>
            </Stack>
          </section>
        ) : null}

        <Card padded={false}>
          <div ref={tableRef}>
            <DataTable<Row>
              caption={t("waybills.table.caption")}
              rows={rows}
              rowKey={(r) => r.id}
              columns={columns}
              selection={
                canBulk
                  ? {
                      name: "shipment",
                      value: (r) => r.id,
                      label: (r) => t("common.selectRow", { label: r.waybillNumber ?? r.orderNumber }),
                      allLabel: t("common.selectAll"),
                      onChange: setSelected,
                    }
                  : undefined
              }
              emptyState={emptyState}
            />
          </div>
        </Card>

        <Pagination
          prevHref={data.page > 1 ? listHref({ ...keep, cat: filters.cat, page: data.page - 1 }) : null}
          nextHref={data.page < data.pages ? listHref({ ...keep, cat: filters.cat, page: data.page + 1 }) : null}
          label={t("common.pageOf", { page: data.page, pages: data.pages })}
          prevLabel={t("common.previous")}
          nextLabel={t("common.next")}
          ariaLabel={t("common.pagination")}
        />

        <Disclosure summary={t("waybills.about.title")}>
          <Stack gap={3}>
            <Text variant="body-sm">{t("waybills.info.notShipped")}</Text>
            <Text variant="body-sm">{t("waybills.info.stage3")}</Text>
            <Divider />
            <Text as="h2" variant="heading-sm">
              {t("waybills.carriers.title")}
            </Text>
            {data.carriers.length === 0 ? (
              <Text tone="subdued">{t("waybills.carriers.none")}</Text>
            ) : (
              data.carriers.map((carrier, index) => (
                <Fragment key={carrier.code}>
                  {index > 0 ? <Divider /> : null}
                  <CarrierItem carrier={carrier} name={carrierName(carrier.code, carrier.displayName)} />
                </Fragment>
              ))
            )}
            {!data.novaGlobalRegistered ? (
              <Text variant="body-sm" tone="subdued">
                {t("waybills.carriers.novaPending")}
              </Text>
            ) : null}
          </Stack>
        </Disclosure>
      </Stack>
    </Page>
  );
}

/** Перевізник: режим (тестовий/робочий), чи налаштований, і які можливості доступні. */
function CarrierItem({ carrier, name }: { carrier: Carrier; name: string }) {
  const t = useT();
  const available = carrier.capabilities.filter((c) => c.available);
  const unavailable = carrier.capabilities.filter((c) => !c.available);
  const badges = (list: typeof carrier.capabilities, tone: "success" | "outline") =>
    list.length > 0 ? (
      <Stack as="span" direction="horizontal" gap={1} wrap>
        {list.map((c) => (
          <Badge key={c.key} tone={tone} size="sm">
            {t(`waybills.capability.${c.key}`)}
          </Badge>
        ))}
      </Stack>
    ) : (
      t("common.none")
    );

  return (
    <Stack gap={2}>
      <Stack direction="horizontal" gap={2} align="center" wrap>
        <Text as="h3" variant="heading-sm">
          {name}
        </Text>
        {carrier.mode === "test" ? <TestBadge /> : <Badge tone="neutral">{t("waybills.carriers.mode.live")}</Badge>}
        {carrier.isDefault ? <Badge tone="info">{t("waybills.carriers.default")}</Badge> : null}
        {!carrier.configured ? <Badge tone="warning">{t("waybills.carriers.notConfigured")}</Badge> : null}
      </Stack>
      {!carrier.configured ? (
        <Text variant="body-sm" tone="subdued">
          {t("waybills.carriers.notConfiguredHelp")}
        </Text>
      ) : null}
      <KeyValueList
        items={[
          { key: "available", label: t("waybills.carriers.available"), value: badges(available, "success") },
          { key: "unavailable", label: t("waybills.carriers.unavailable"), value: badges(unavailable, "outline") },
        ]}
      />
    </Stack>
  );
}

export { RouteErrorBoundary as ErrorBoundary } from "~/components/route-error";
