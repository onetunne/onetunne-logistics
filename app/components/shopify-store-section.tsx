import { Form } from "react-router";
import { useLocale, useT } from "~/i18n";
import { formatDate, formatDateTime } from "~/lib/format";
import type { ShopifyDimensionsMapping } from "~/modules/settings/schema";
import type { MissingReason } from "~/modules/shopify-sync/completeness.server";
import type { StoreStatus, CountComparison } from "~/modules/shopify-sync/store-binding.server";
import type { DimensionDefinitionView } from "~/modules/shopify-sync/dimensions.server";
import { ActionBanner, type ActionResult } from "~/components/action-banner";
import { Badge, Banner, Button, Card, ConfirmSubmitButton, DataTable, Divider, KeyValueList, Select, Stack, Text, TextField } from "~/ui";

type StoreResult = ActionResult & { compare?: CountComparison; definitions?: DimensionDefinitionView[] };

export interface ShopifyStoreSectionProps {
  store: StoreStatus;
  dimensions: ShopifyDimensionsMapping;
  warehouseVersion: number;
  units: readonly string[];
  resultFor: (intent: "storeSwitch" | "storeFullSync" | "storeCompare" | "storeDimensions" | "saveShopifyDimensions") => StoreResult | undefined;
  pendingIntent: string | null;
}

/**
 * «Магазин Shopify» (лише власник, робочий режим): до якого магазину підключено застосунок, кому належать дані, стан
 * синхронізації, повна повторна синхронізація, порівняння кількостей із Shopify, габарити з метаполів і перехід на
 * магазин (резервна копія → очищення → повна синхронізація). Ключі доступу ніколи не показуються.
 */
export function ShopifyStoreSection({ store, dimensions, warehouseVersion, units, resultFor, pendingIntent }: ShopifyStoreSectionProps) {
  const t = useT();
  const locale = useLocale();
  const dt = (v: string | null) => formatDateTime(v, locale);
  const active = store.installations.find((i) => i.shop === (store.sessionShop ?? store.boundShop)) ?? null;
  const syncing = store.jobs.queued + store.jobs.running > 0;
  // Повна синхронізація — лише прив'язаного магазину, відкритого зараз (інакше спершу перехід / повторне завантаження).
  const fullSyncReady = !store.needsSwitch && store.boundShop !== null && (store.sessionShop === null || store.sessionShop === store.boundShop);
  const importState = active?.importState ?? null;
  const importStatus = importState?.status;
  const yes = (ok: boolean) => <Badge tone={ok ? "success" : "critical"}>{ok ? t("shopifyStore.yes") : t("shopifyStore.no")}</Badge>;

  const compare = resultFor("storeCompare")?.compare;
  const definitions = resultFor("storeDimensions")?.definitions;

  return (
    <Card id="shopify-store" title={t("shopifyStore.title")} description={t("shopifyStore.description")}>
      <Stack gap={4}>
        {store.needsSwitch && store.sessionShop ? (
          <Banner tone="critical" title={t("shopifyStore.switch.title")}>
            <Stack gap={3}>
              <Text>
                {t("shopifyStore.switch.body", { session: store.sessionShop, bound: store.foreignShop ?? t("shopifyStore.unknownShop") })}
              </Text>
              <Text variant="body-sm">{t("shopifyStore.switch.safety")}</Text>
              <ActionBanner data={resultFor("storeSwitch")} />
              <Form method="post">
                <input type="hidden" name="intent" value="storeSwitch" />
                <input type="hidden" name="shop" value={store.sessionShop} />
                <ConfirmSubmitButton
                  variant="primary"
                  loading={pendingIntent === "storeSwitch"}
                  disabled={!active?.offlineSession}
                  title={t("shopifyStore.switch.confirmTitle")}
                  message={t("shopifyStore.switch.confirmMessage", { session: store.sessionShop })}
                  confirmLabel={t("shopifyStore.switch.confirm")}
                  cancelLabel={t("common.cancel")}
                >
                  {t("shopifyStore.switch.button", { session: store.sessionShop })}
                </ConfirmSubmitButton>
              </Form>
              {!active?.offlineSession ? (
                <Text variant="body-sm" tone="critical">
                  {t("shopifyStore.switch.noSession")}
                </Text>
              ) : null}
            </Stack>
          </Banner>
        ) : null}

        <KeyValueList
          items={[
            { key: "session", label: t("shopifyStore.field.session"), value: store.sessionShop ?? "—" },
            {
              key: "bound",
              label: t("shopifyStore.field.bound"),
              value: (
                <Stack gap={2} direction="horizontal" align="center">
                  <span>{store.boundShop ?? t("shopifyStore.unknownShop")}</span>
                  {store.needsSwitch ? <Badge tone="critical">{t("shopifyStore.status.mismatch")}</Badge> : <Badge tone="success">{t("shopifyStore.status.bound")}</Badge>}
                </Stack>
              ),
            },
            {
              key: "token",
              label: t("shopifyStore.field.token"),
              value: (
                <Stack gap={1}>
                  {yes(Boolean(active?.offlineSession))}
                  {active?.offlineExpires ? (
                    <Text variant="body-sm" tone="subdued">
                      {t("shopifyStore.field.tokenExpires", { at: dt(active.offlineExpires), refresh: dt(active.refreshTokenExpires) })}
                    </Text>
                  ) : null}
                </Stack>
              ),
            },
            {
              key: "scopes",
              label: t("shopifyStore.field.scopes"),
              value: (
                <Stack gap={1}>
                  <Stack gap={2} direction="horizontal" align="center">
                    <span>read_orders</span>
                    {yes(store.scopes.readOrders)}
                    <span>read_products</span>
                    {yes(store.scopes.readProducts)}
                    <span>read_inventory</span>
                    {yes(store.scopes.readInventory)}
                    <span>read_all_orders</span>
                    {yes(store.scopes.readAllOrders)}
                  </Stack>
                  {!store.scopes.readAllOrders ? (
                    <Text variant="body-sm" tone="subdued">
                      {t("shopifyStore.field.readAllOrdersHint")}
                    </Text>
                  ) : null}
                </Stack>
              ),
            },
            {
              key: "status",
              label: t("shopifyStore.field.status"),
              value: (
                <Stack gap={1}>
                  <Stack gap={2} direction="horizontal" align="center">
                    {syncing ? <Badge tone="info">{t("shopifyStore.status.syncing")}</Badge> : <Badge tone="success">{t("shopifyStore.status.idle")}</Badge>}
                    {store.jobs.dead > 0 ? <Badge tone="critical">{t("shopifyStore.status.dead", { count: store.jobs.dead })}</Badge> : null}
                  </Stack>
                  <Text variant="body-sm" tone="subdued">
                    {t("shopifyStore.status.jobs", { queued: store.jobs.queued, running: store.jobs.running })}
                  </Text>
                </Stack>
              ),
            },
            { key: "products", label: t("shopifyStore.field.productsSynced"), value: dt(active?.productsSyncedAt ?? null) },
            {
              key: "import",
              label: t("shopifyStore.field.import"),
              value: importState ? (
                <Stack gap={1}>
                  <span>
                    {t("shopifyStore.field.importState", {
                      status:
                        importStatus === "queued" || importStatus === "running" || importStatus === "done" || importStatus === "failed"
                          ? t(`shopify.import.status.${importStatus}`)
                          : "—",
                      since: formatDate(typeof importState.since === "string" ? importState.since : null, locale),
                      imported: Number(importState.imported ?? 0),
                      updated: Number(importState.updated ?? 0),
                      skipped: Number(importState.skipped ?? 0),
                      at: dt(typeof importState.updatedAt === "string" ? importState.updatedAt : null),
                    })}
                  </span>
                  {importStatus === "failed" ? (
                    <Text variant="body-sm" tone="critical">
                      {t("shopifyStore.orders.importBroken")}
                    </Text>
                  ) : null}
                  {store.importFailed.length ? (
                    <Text variant="body-sm" tone="critical">
                      {t("shopifyStore.orders.importFailed", { names: store.importFailed.join(", ") })}
                    </Text>
                  ) : null}
                </Stack>
              ) : (
                "—"
              ),
            },
            { key: "webhook", label: t("shopifyStore.field.lastWebhook"), value: dt(store.lastWebhookAt) },
            { key: "fullSync", label: t("shopifyStore.field.lastFullSync"), value: dt(store.lastFullSyncAt) },
            {
              key: "local",
              label: t("shopifyStore.field.local"),
              value: t("shopifyStore.field.localCounts", {
                orders: store.local.orders,
                products: store.local.products,
                variants: store.local.variants,
                dims: store.local.variantsWithDimensions,
              }),
            },
            {
              key: "archives",
              label: t("shopifyStore.field.archives"),
              value: store.archives.length ? store.archives.join(", ") : "—",
            },
          ]}
        />

        <Stack gap={2}>
          <Text variant="heading-sm">{t("shopifyStore.diag.title")}</Text>
          <Text variant="body-sm">{t(`shopifyStore.diag.reason.${store.switchReason}`)}</Text>
          {store.installations.length ? (
            <DataTable
              rows={store.installations}
              rowKey={(i) => i.shop}
              columns={[
                { key: "shop", header: t("shopifyStore.diag.shop"), primary: true, render: (i) => i.shop },
                { key: "installed", header: t("shopifyStore.diag.installed"), render: (i) => dt(i.installedAt) },
                { key: "uninstalled", header: t("shopifyStore.diag.uninstalled"), render: (i) => (i.uninstalledAt ? dt(i.uninstalledAt) : "—") },
                { key: "token", header: t("shopifyStore.field.token"), render: (i) => (i.offlineSession ? t("shopifyStore.yes") : t("shopifyStore.no")) },
              ]}
            />
          ) : (
            <Text variant="body-sm" tone="subdued">
              {t("shopifyStore.diag.noInstallations")}
            </Text>
          )}
          {store.lastSwitch ? (
            <Text variant="body-sm" tone="subdued">
              {t("shopifyStore.diag.lastSwitch", {
                at: dt(store.lastSwitch.at),
                from: store.lastSwitch.from ?? t("shopifyStore.unknownShop"),
                to: store.lastSwitch.to,
                archive: store.lastSwitch.archive,
              })}
            </Text>
          ) : null}
        </Stack>

        {!store.needsSwitch && store.sessionShop ? (
          <>
            <Divider />
            <Stack gap={3}>
              <Text variant="heading-sm">{t("shopifyStore.reload.title", { session: store.sessionShop })}</Text>
              <Text variant="body-sm" tone="subdued">
                {t("shopifyStore.reload.body")}
              </Text>
              <ActionBanner data={resultFor("storeSwitch")} />
              <Form method="post">
                <input type="hidden" name="intent" value="storeSwitch" />
                <input type="hidden" name="shop" value={store.sessionShop} />
                <input type="hidden" name="force" value="1" />
                <ConfirmSubmitButton
                  variant="critical"
                  loading={pendingIntent === "storeSwitch"}
                  disabled={!active?.offlineSession}
                  title={t("shopifyStore.reload.confirmTitle")}
                  message={t("shopifyStore.reload.confirmMessage", { session: store.sessionShop })}
                  confirmLabel={t("shopifyStore.reload.confirm")}
                  cancelLabel={t("common.cancel")}
                >
                  {t("shopifyStore.reload.button", { session: store.sessionShop })}
                </ConfirmSubmitButton>
              </Form>
              {!active?.offlineSession ? (
                <Text variant="body-sm" tone="critical">
                  {t("shopifyStore.switch.noSession")}
                </Text>
              ) : null}
            </Stack>
          </>
        ) : null}

        <Divider />
        <Stack gap={3}>
          <Text variant="heading-sm">{t("shopifyStore.fullSync.title")}</Text>
          <Text variant="body-sm" tone="subdued">
            {t("shopifyStore.fullSync.body")}
          </Text>
          <ActionBanner data={resultFor("storeFullSync")} />
          <Form method="post">
            <input type="hidden" name="intent" value="storeFullSync" />
            <Stack gap={3} direction="horizontal" align="end" wrap>
              <TextField
                id="store-sync-since"
                label={t("shopifyStore.field.since")}
                name="since"
                type="date"
                defaultValue={store.importStart?.chosen ? store.importStart.since : undefined}
                helpText={t("shopifyStore.field.sinceHelp")}
              />
              <Button type="submit" variant="primary" loading={pendingIntent === "storeFullSync"} disabled={!fullSyncReady}>
                {t("shopifyStore.fullSync.button")}
              </Button>
            </Stack>
          </Form>
          {!fullSyncReady ? (
            <Text variant="body-sm" tone="subdued">
              {t("shopifyStore.fullSync.needsSwitch")}
            </Text>
          ) : null}
        </Stack>

        <Divider />
        <Stack gap={3}>
          <Text variant="heading-sm">{t("shopifyStore.compare.title")}</Text>
          <Text variant="body-sm" tone="subdued">
            {t("shopifyStore.compare.body")}
          </Text>
          <OrdersCheckSummary status={store.ordersCheck} />
          <ActionBanner data={resultFor("storeCompare")} />
          <Form method="post">
            <input type="hidden" name="intent" value="storeCompare" />
            <Stack gap={3} direction="horizontal" align="end" wrap>
              <TextField
                id="store-compare-since"
                label={t("shopifyStore.compare.since")}
                name="since"
                type="date"
                defaultValue={store.importStart?.since}
                helpText={t("shopifyStore.compare.sinceHelp")}
              />
              <Button type="submit" loading={pendingIntent === "storeCompare"} disabled={!(store.boundShop ?? store.sessionShop)}>
                {t("shopifyStore.compare.button")}
              </Button>
            </Stack>
          </Form>
          {compare ? <CompareTable compare={compare} /> : null}
        </Stack>

        <Divider />
        <Stack gap={3}>
          <Text variant="heading-sm" id="shopify-dimensions">{t("shopifyStore.dimensions.title")}</Text>
          <Text variant="body-sm" tone="subdued">
            {t("shopifyStore.dimensions.body")} {t("settings.optionalNote")} {t("settingsTabs.dimensions.notMapped")}
          </Text>
          {store.lastDimensions ? (
            <Text variant="body-sm">
              {t("shopifyStore.dimensions.last", {
                at: dt(store.lastDimensions.at),
                scanned: store.lastDimensions.scanned,
                updated: store.lastDimensions.updated,
                partial: store.lastDimensions.partial,
                missing: store.lastDimensions.missing,
              })}
            </Text>
          ) : null}
          <ActionBanner data={resultFor("saveShopifyDimensions")} />
          <Form method="post">
            <input type="hidden" name="intent" value="saveShopifyDimensions" />
            <input type="hidden" name="expectedVersion" value={warehouseVersion} />
            <Stack gap={3}>
              <TextField label={t("shopifyStore.dimensions.namespace")} name="dimNamespace" defaultValue={dimensions.namespace} placeholder="custom" />
              <Stack gap={3} direction="horizontal" wrap>
                <TextField label={t("shopifyStore.dimensions.length")} name="dimLengthKey" defaultValue={dimensions.lengthKey} placeholder="length" />
                <TextField label={t("shopifyStore.dimensions.width")} name="dimWidthKey" defaultValue={dimensions.widthKey} placeholder="width" />
                <TextField label={t("shopifyStore.dimensions.height")} name="dimHeightKey" defaultValue={dimensions.heightKey} placeholder="height" />
                <Select
                  label={t("shopifyStore.dimensions.unit")}
                  name="dimUnit"
                  defaultValue={dimensions.unit}
                  options={units.map((u) => ({ value: u, label: u }))}
                />
              </Stack>
              <div>
                <Button type="submit" loading={pendingIntent === "saveShopifyDimensions"}>
                  {t("shopifyStore.dimensions.save")}
                </Button>
              </div>
            </Stack>
          </Form>
          <ActionBanner data={resultFor("storeDimensions")} />
          <Form method="post">
            <input type="hidden" name="intent" value="storeDimensions" />
            <Button type="submit" loading={pendingIntent === "storeDimensions"} disabled={store.needsSwitch || !store.boundShop}>
              {t("shopifyStore.dimensions.find")}
            </Button>
          </Form>
          {definitions && definitions.length > 0 ? (
            <DataTable
              rows={definitions}
              rowKey={(r) => `${r.owner}:${r.namespace}.${r.key}`}
              columns={[
                {
                  key: "key",
                  header: t("shopifyStore.dimensions.col.key"),
                  primary: true,
                  render: (r) => (
                    <Stack gap={1}>
                      <span>
                        {r.namespace}.{r.key}
                      </span>
                      {r.likelyDimension ? <Badge tone="info">{t("shopifyStore.dimensions.likely")}</Badge> : null}
                    </Stack>
                  ),
                },
                { key: "name", header: t("shopifyStore.dimensions.col.name"), render: (r) => r.name },
                { key: "owner", header: t("shopifyStore.dimensions.col.owner"), render: (r) => t(`shopifyStore.dimensions.owner.${r.owner}`) },
                { key: "type", header: t("shopifyStore.dimensions.col.type"), render: (r) => r.type },
              ]}
            />
          ) : null}
        </Stack>
      </Stack>
    </Card>
  );
}

/** Номери через кому; перелік обмежений, тож решта — числом: «#1, #2 (+3)». */
const namesOf = (names: readonly string[], total = names.length) =>
  names.join(", ") + (total > names.length ? ` (+${total - names.length})` : "");

/** Остання автоматична звірка замовлень: коли була, скільки бракувало, що застосунок завантажив сам і що не вдалося. */
function OrdersCheckSummary({ status }: { status: StoreStatus["ordersCheck"] }) {
  const t = useT();
  const locale = useLocale();
  const { check, nextAt, imported, pending, failed, outstanding, recovered } = status;
  if (!check) {
    return (
      <Text variant="body-sm">
        {nextAt ? t("shopifyStore.orders.neverNext", { at: formatDateTime(nextAt, locale) }) : t("shopifyStore.orders.neverStarted")}
      </Text>
    );
  }
  const missing = check.missingCount - check.beforeImportCount;
  const rest = outstanding - pending - failed.length;
  const reasons = [...new Set(failed.flatMap((f) => f.error ?? []))];
  return (
    <Stack gap={1}>
      <Text variant="body-sm">{t("shopifyStore.orders.last", { at: formatDateTime(check.at, locale), next: formatDateTime(nextAt, locale) })}</Text>
      <Stack gap={2} direction="horizontal" align="center" wrap>
        <Text as="span" variant="body-sm">
          {t("shopifyStore.orders.counts", { since: formatDate(check.since, locale), paid: check.shopify.paid, inApp: check.inApp + imported })}
        </Text>
        {outstanding === 0 ? (
          check.complete ? (
            <Badge tone="success">{t("shopifyStore.orders.allPresent")}</Badge>
          ) : null
        ) : outstanding === pending ? (
          <Badge tone="info">{t("shopifyStore.orders.loading", { count: pending })}</Badge>
        ) : (
          <Badge tone="warning">{t("shopifyStore.orders.outstanding", { count: outstanding })}</Badge>
        )}
      </Stack>
      {missing > 0 ? <Text variant="body-sm">{t("shopifyStore.orders.found", { missing, imported, pending })}</Text> : null}
      {failed.length > 0 ? (
        <Text variant="body-sm" tone="critical">
          {t("shopifyStore.orders.failed", { names: namesOf(failed.map((f) => f.name)) })}
        </Text>
      ) : null}
      {reasons.length > 0 ? (
        <Text variant="body-sm" tone="subdued">
          {t("shopifyStore.orders.failedReason", { reasons: reasons.join("; ") })}
        </Text>
      ) : null}
      {rest > 0 ? <Text variant="body-sm">{t("shopifyStore.orders.rest", { count: rest })}</Text> : null}
      {recovered.count > 0 ? (
        <Text variant="body-sm">
          {t("shopifyStore.orders.recovered", {
            days: recovered.days,
            count: recovered.count,
            names: namesOf(recovered.names, recovered.count),
          })}
        </Text>
      ) : null}
      {check.extraCount > 0 ? (
        <Text variant="body-sm" tone="subdued">
          {t("shopifyStore.orders.extra", { names: namesOf(check.extra, check.extraCount) })}
        </Text>
      ) : null}
      {!check.complete ? <Text variant="body-sm">{t("shopifyStore.orders.incomplete", { total: check.shopify.total })}</Text> : null}
    </Stack>
  );
}

/** Яких замовлень бракує за звіркою, запущеною кнопкою, — за причинами. */
function MissingOrders({ compare }: { compare: CountComparison }) {
  const t = useT();
  const locale = useLocale();
  const { check, importStart } = compare;
  const missing = check.missingCount - check.beforeImportCount;
  const byReason = new Map<MissingReason, string[]>();
  for (const m of check.missing) byReason.set(m.reason, [...(byReason.get(m.reason) ?? []), m.name]);
  return (
    <>
      {missing > 0 ? (
        <Banner tone="warning" title={t("shopifyStore.compare.missing", { count: missing })}>
          <Stack gap={1}>
            {[...byReason].map(([reason, names]) => (
              <Text key={reason} variant="body-sm">
                {names.join(", ")} — {t(`shopifyStore.orders.reason.${reason}`)}
              </Text>
            ))}
            {importStart ? <Text variant="body-sm">{t("shopifyStore.compare.importing")}</Text> : null}
          </Stack>
        </Banner>
      ) : null}
      {importStart && check.beforeImportCount > 0 ? (
        <Text variant="body-sm">
          {t("shopifyStore.compare.older", { count: check.beforeImportCount, since: formatDate(importStart.since, locale) })}
        </Text>
      ) : null}
      {!check.complete ? <Text variant="body-sm">{t("shopifyStore.orders.incomplete", { total: check.shopify.total })}</Text> : null}
    </>
  );
}

function CompareTable({ compare }: { compare: CountComparison }) {
  const t = useT();
  const locale = useLocale();
  const fmt = (n: number | null) => (n === null ? "—" : String(n));
  const rows = [
    {
      key: "orders",
      label: t("shopifyStore.compare.paidOrders", { since: formatDate(compare.since, locale) }),
      shopify: compare.shopify.paidOrders,
      local: compare.local.orders,
    },
    { key: "products", label: t("shopifyStore.compare.products"), shopify: compare.shopify.products, local: compare.local.products },
    { key: "variants", label: t("shopifyStore.compare.variants"), shopify: compare.shopify.variants, local: compare.local.variants },
  ];
  return (
    <Stack gap={2}>
      <Text variant="body-sm">
        {t("shopifyStore.compare.shop", {
          name: compare.shop.name,
          domain: compare.shop.domain,
          primary: compare.shop.primaryDomain ?? "—",
          currency: compare.shop.currency,
        })}
      </Text>
      <DataTable
        rows={rows}
        rowKey={(r) => r.key}
        columns={[
          { key: "label", header: t("shopifyStore.compare.col.what"), primary: true, render: (r) => r.label },
          { key: "shopify", header: "Shopify", align: "end", render: (r) => fmt(r.shopify) },
          { key: "local", header: t("shopifyStore.compare.col.app"), align: "end", render: (r) => fmt(r.local) },
          {
            key: "diff",
            header: t("shopifyStore.compare.col.match"),
            render: (r) =>
              r.shopify === null ? "—" : r.shopify === r.local ? (
                <Badge tone="success">{t("shopifyStore.compare.match")}</Badge>
              ) : (
                <Badge tone="warning">{t("shopifyStore.compare.diff", { diff: r.local - r.shopify })}</Badge>
              ),
          },
        ]}
      />
      <MissingOrders compare={compare} />
      <Text variant="body-sm" tone="subdued">
        {t("shopifyStore.compare.note", { all: compare.shopify.orders, unpaid: compare.check.shopify.unpaid })}
      </Text>
      {!compare.shopify.precise ? (
        <Text variant="body-sm" tone="subdued">
          {t("shopifyStore.compare.estimate")}
        </Text>
      ) : null}
      {compare.grantedScopes ? (
        <Text variant="body-sm">
          {t("shopifyStore.compare.granted", { scopes: compare.grantedScopes.join(", ") })}{" "}
          {compare.grantedScopes.includes("read_all_orders") ? (
            <Badge tone="success">read_all_orders</Badge>
          ) : (
            <Badge tone="warning">{t("shopifyStore.compare.noReadAllOrders")}</Badge>
          )}
        </Text>
      ) : null}
    </Stack>
  );
}

/** «Магазин Shopify» без стану: демо (Shopify немає) або стан не вдалося прочитати — розділ однаково видно власнику. */
export function ShopifyStoreUnavailable({ kind }: { kind: "demo" | "error" }) {
  const t = useT();
  return (
    <Card id="shopify-store" title={t("shopifyStore.title")} description={t("shopifyStore.description")}>
      <Banner tone={kind === "demo" ? "info" : "critical"}>{t(`shopifyStore.unavailable.${kind}`)}</Banner>
    </Card>
  );
}
