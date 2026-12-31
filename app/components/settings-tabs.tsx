/**
 * Вкладки «Налаштувань» (категорії) і нові розділи: коробки складу, габарити, працівники, сповіщення, історія дій,
 * імпорт / резервна копія налаштувань. Дані — з loader сторінки settings.tsx; дії — її action (intent).
 */
import { useEffect, useMemo, useState } from "react";
import { Form } from "react-router";
import { ActionBanner } from "~/components/action-banner";
import { useShell } from "~/components/shell";
import { hasKey, useLocale, useT, type TFunction } from "~/i18n";
import { formatDateTime, formatWeight } from "~/lib/format";
import type { BoxOverview, HistoryEntry, HistoryFilter, SettingsTab, SettingsView } from "~/modules/settings/overview.server";
import type { TransferImportResult } from "~/modules/settings/transfer.server";
import { Badge, Banner, Button, Card, ConfirmSubmitButton, DataTable, FileInput, InlineCode, Stack, Tabs, Text, TextField } from "~/ui";

export function SettingsTabs({ tabs, selected, counts }: { tabs: readonly SettingsTab[]; selected: SettingsView; counts?: Partial<Record<SettingsTab, number>> }) {
  const t = useT();
  return (
    <Tabs
      ariaLabel={t("settingsTabs.aria")}
      selected={selected}
      items={[
        ...tabs.map((key) => ({ key, label: t(`settingsTabs.${key}`), href: `?tab=${key}`, count: counts?.[key] ?? null })),
        { key: "all", label: t("settingsTabs.all"), href: "?tab=all" },
      ]}
    />
  );
}

export function BoxesCard({ boxes }: { boxes: BoxOverview[] }) {
  const t = useT();
  const locale = useLocale();
  const { basePath } = useShell();
  return (
    <Card
      title={t("settingsTabs.boxes.title")}
      description={t("settingsTabs.boxes.body")}
      actions={
        <Stack direction="horizontal" gap={2} wrap>
          <Button to={`${basePath}/warehouse/materials`}>{t("settingsTabs.boxes.open")}</Button>
          <Button variant="plain" to={`${basePath}/warehouse/kits`}>
            {t("settingsTabs.boxes.kits")}
          </Button>
        </Stack>
      }
    >
      {boxes.length === 0 ? (
        <Text tone="subdued">{t("settingsTabs.boxes.empty")}</Text>
      ) : (
        <Stack gap={2}>
          <Text variant="body-sm" tone="subdued">
            {t("settingsTabs.boxes.count", { count: boxes.length })}
          </Text>
          <DataTable<BoxOverview>
            caption={t("settingsTabs.boxes.title")}
            rows={boxes}
            rowKey={(b) => b.code}
            columns={[
              { key: "name", header: t("settingsTabs.boxes.col.name"), primary: true, render: (b) => b.name },
              {
                key: "size",
                header: t("settingsTabs.boxes.col.size"),
                render: (b) => (b.lengthMm && b.widthMm && b.heightMm ? `${b.lengthMm} × ${b.widthMm} × ${b.heightMm}` : "—"),
              },
              {
                key: "tare",
                header: t("settingsTabs.boxes.col.tare"),
                align: "end",
                render: (b) => (b.tareWeightGrams !== null ? formatWeight(b.tareWeightGrams, locale) : <Text tone="subdued" as="span">{t("settingsTabs.boxes.noTare")}</Text>),
              },
            ]}
          />
          {boxes.some((b) => b.tareWeightGrams === null) ? (
            <Text variant="body-sm" tone="subdued">
              {t("settingsTabs.boxes.tareOptional")}
            </Text>
          ) : null}
        </Stack>
      )}
    </Card>
  );
}

export type RememberedBox = { key: string; goods: string; box: string; orderNumber: string; at: string };

/** Коробки, які люди обрали для нестандартного складу; «Забути» — лише з правом змінювати налаштування. */
export function BoxMemoryCard({ rows, canManage, result, pending }: { rows: RememberedBox[]; canManage: boolean; result: Parameters<typeof ActionBanner>[0]["data"]; pending: boolean }) {
  const t = useT();
  const locale = useLocale();
  return (
    <Card title={t("settingsTabs.boxMemory.title")} description={t("settingsTabs.boxMemory.body")}>
      <Stack gap={2}>
        <ActionBanner data={result} />
        {rows.length === 0 ? (
          <Text tone="subdued">{t("settingsTabs.boxMemory.empty")}</Text>
        ) : (
          <DataTable<RememberedBox>
            caption={t("settingsTabs.boxMemory.title")}
            rows={rows}
            rowKey={(r) => r.key}
            columns={[
              { key: "goods", header: t("settingsTabs.boxMemory.col.goods"), primary: true, render: (r) => r.goods },
              { key: "box", header: t("settingsTabs.boxMemory.col.box"), render: (r) => r.box },
              { key: "from", header: t("settingsTabs.boxMemory.col.from"), render: (r) => `${r.orderNumber}, ${formatDateTime(r.at, locale)}` },
              {
                key: "forget",
                header: "",
                align: "end",
                render: (r) =>
                  canManage ? (
                    <Form method="post">
                      <input type="hidden" name="intent" value="forgetBox" />
                      <input type="hidden" name="key" value={r.key} />
                      <Button type="submit" variant="plain" loading={pending} aria-label={t("settingsTabs.boxMemory.forgetLabel", { goods: r.goods })}>
                        {t("settingsTabs.boxMemory.forget")}
                      </Button>
                    </Form>
                  ) : null,
              },
            ]}
          />
        )}
      </Stack>
    </Card>
  );
}

export function DimensionsCard({ mapped }: { mapped: boolean }) {
  const t = useT();
  const { basePath } = useShell();
  return (
    <Card title={t("settingsTabs.dimensions.title")} description={t("settingsTabs.dimensions.body")}>
      <Stack gap={3}>
        <div>
          <Badge tone={mapped ? "success" : "outline"}>{mapped ? t("settingsTabs.dimensions.mapped") : t("settings.optional")}</Badge>
        </div>
        {mapped ? null : (
          <Text variant="body-sm" tone="subdued">
            {t("settingsTabs.dimensions.notMapped")}
          </Text>
        )}
        <Stack direction="horizontal" gap={2} wrap>
          <Button to={`${basePath}/settings?tab=store#shopify-dimensions`}>{t("settingsTabs.dimensions.openStore")}</Button>
          <Button to={`${basePath}/products`}>{t("settingsTabs.dimensions.openProducts")}</Button>
        </Stack>
      </Stack>
    </Card>
  );
}

export function LinkCard({ title, body, to, label }: { title: string; body: string; to: string; label: string }) {
  const { basePath } = useShell();
  return (
    <Card title={title} description={body}>
      <div>
        <Button variant="primary" to={`${basePath}${to}`}>
          {label}
        </Button>
      </div>
    </Card>
  );
}

const HISTORY_FILTER_KEYS: readonly HistoryFilter[] = ["all", "settings", "shipments", "orders", "warehouse", "shopify"];

/**
 * Що застосунок заповнив чи змінив сам (modules/autoconfig) — словами. null — показати код дії: дії людей і технічні
 * записи системи, для яких тексту немає.
 */
function systemActionText(entry: HistoryEntry, t: TFunction): string | null {
  if (entry.actor.kind !== "system") return null;
  if (entry.action === "settings.update") {
    const section = `settingsTabs.section.${entry.entityRef}`;
    const what = t(hasKey(section) ? section : "settingsTabs.history.auto.settings");
    // Бота застосунок не «заповнює», а вимикає, коли його видаляють із магазину.
    return t(entry.entityRef === "telegram" ? "settingsTabs.history.auto.changed" : "settingsTabs.history.auto.filled", { what });
  }
  const key = `settingsTabs.history.auto.${entry.action}`;
  return hasKey(key) ? t(key, { ref: entry.entityRef ?? "" }) : null;
}

export function HistoryCard({ entries, filter }: { entries: HistoryEntry[] | null; filter: HistoryFilter }) {
  const t = useT();
  const locale = useLocale();
  if (entries === null) {
    return (
      <Card title={t("settingsTabs.history.title")}>
        <Text tone="subdued">{t("settingsTabs.history.ownerOnly")}</Text>
      </Card>
    );
  }
  const actorLabel = (a: HistoryEntry["actor"]) => (a.kind === "named" ? a.name : t(`settingsTabs.history.actor.${a.kind}`));
  return (
    <Card title={t("settingsTabs.history.title")} description={t("settingsTabs.history.body")}>
      <Stack gap={3}>
        <Tabs
          ariaLabel={t("settingsTabs.history.title")}
          selected={filter}
          items={HISTORY_FILTER_KEYS.map((key) => ({ key, label: t(`settingsTabs.history.filter.${key}`), href: `?tab=history&h=${key}` }))}
        />
        {entries.length === 0 ? (
          <Text tone="subdued">{t("settingsTabs.history.empty")}</Text>
        ) : (
          <>
            <DataTable<HistoryEntry>
              caption={t("settingsTabs.history.title")}
              rows={entries}
              rowKey={(e) => String(e.id)}
              columns={[
                {
                  key: "action",
                  header: t("settingsTabs.history.col.action"),
                  primary: true,
                  render: (e) => systemActionText(e, t) ?? <InlineCode>{e.action}</InlineCode>,
                },
                { key: "time", header: t("settingsTabs.history.col.time"), render: (e) => formatDateTime(e.at, locale) },
                { key: "actor", header: t("settingsTabs.history.col.actor"), render: (e) => actorLabel(e.actor) },
                {
                  key: "object",
                  header: t("settingsTabs.history.col.object"),
                  hideOnMobile: true,
                  render: (e) => (e.entityRef ? `${e.entityType} ${e.entityRef}` : e.entityType),
                },
              ]}
            />
            <Text variant="caption" tone="subdued">
              {t("settingsTabs.history.shown", { count: entries.length })}
            </Text>
          </>
        )}
      </Stack>
    </Card>
  );
}

export type TransferActionData = {
  ok: boolean;
  message?: string;
  error?: string;
  transfer?: TransferImportResult;
  exportJson?: string;
} | undefined;

export function TransferResult({ data }: { data: TransferActionData }) {
  const t = useT();
  if (!data) return null;
  const r = data.transfer;
  if (!r) return <ActionBanner data={data.ok ? { ok: true, message: data.message ?? "settingsTabs.transfer.done" } : { ok: false, error: data.error ?? "error.generic" }} />;
  const section = (k: string) => t(`settingsTabs.section.${k}`);
  const issuePlace = (where: string) => {
    const row = /^products\[(\d+)\]$/.exec(where);
    if (row) return t("settingsTabs.transfer.productRow", { n: Number(row[1]) + 1 });
    return where.startsWith("materials") || where === "file" ? where : section(where);
  };
  if (!r.ok) {
    return (
      <Banner tone="critical" title={t("settingsTabs.transfer.failed")}>
        <ul>
          {r.issues.map((i, n) => (
            <li key={n}>
              <strong>{issuePlace(i.where)}</strong>
              {i.field ? ` · ${i.field}` : ""}: {i.code.startsWith("settings.transfer.issue.") ? t(i.code) : i.code}
            </li>
          ))}
        </ul>
      </Banner>
    );
  }
  const nothing = r.changed.length === 0 && r.materialsCreated.length === 0 && r.materialsUpdated.length === 0 && r.productsUpdated === 0;
  return (
    <Banner tone={nothing ? "info" : "success"} title={nothing ? t("settingsTabs.transfer.nothing") : t("settingsTabs.transfer.done")}>
      <ul>
        {r.changed.length > 0 ? <li>{t("settingsTabs.transfer.changed", { list: r.changed.map(section).join(", ") })}</li> : null}
        {r.unchanged.length > 0 ? <li>{t("settingsTabs.transfer.unchanged", { list: r.unchanged.map(section).join(", ") })}</li> : null}
        {r.materialsCreated.length > 0 ? <li>{t("settingsTabs.transfer.boxesCreated", { count: r.materialsCreated.length })}</li> : null}
        {r.materialsUpdated.length > 0 ? <li>{t("settingsTabs.transfer.boxesUpdated", { count: r.materialsUpdated.length })}</li> : null}
        {r.productsUpdated > 0 ? <li>{t("settingsTabs.transfer.productsUpdated", { count: r.productsUpdated })}</li> : null}
        {r.productsUnchanged > 0 ? <li>{t("settingsTabs.transfer.productsUnchanged", { count: r.productsUnchanged })}</li> : null}
        {r.ordersRevalidated > 0 ? <li>{t("settingsTabs.transfer.ordersRevalidated", { count: r.ordersRevalidated })}</li> : null}
        {r.ignoredFields.length > 0 ? <li>{t("settingsTabs.transfer.ignored", { list: r.ignoredFields.join(", ") })}</li> : null}
      </ul>
    </Banner>
  );
}

export function TransferCards({
  importResult,
  exportResult,
  pendingImport,
  pendingExport,
  maxBytes,
}: {
  importResult: TransferActionData;
  exportResult: TransferActionData;
  pendingImport: boolean;
  pendingExport: boolean;
  maxBytes: number;
}) {
  const t = useT();
  const exportJson = exportResult?.exportJson ?? null;
  const [href, setHref] = useState<string | null>(null);
  useEffect(() => {
    if (!exportJson || typeof URL.createObjectURL !== "function") return;
    const url = URL.createObjectURL(new Blob([exportJson], { type: "application/json" }));
    setHref(url);
    return () => URL.revokeObjectURL(url);
  }, [exportJson]);
  const fileName = useMemo(() => `onetunne-settings-${new Date().toISOString().slice(0, 10)}.json`, [exportJson]);

  return (
    <Stack gap={4}>
      <Card title={t("settingsTabs.transfer.title")} description={t("settingsTabs.transfer.body")}>
        <Form method="post" encType="multipart/form-data">
          <input type="hidden" name="intent" value="importSettings" />
          <Stack gap={3}>
            <TransferResult data={importResult} />
            <FileInput
              label={t("settingsTabs.transfer.file")}
              name="settingsFile"
              accept=".json"
              maxBytes={maxBytes}
              buttonLabel={t("settingsTabs.transfer.choose")}
              changeLabel={t("settingsTabs.transfer.change")}
              emptyLabel={t("settingsTabs.transfer.none")}
              tooLargeMessage={() => t("settingsTabs.transfer.tooLarge")}
            />
            <TextField label={t("settingsTabs.transfer.orPaste")} name="settingsJson" multiline={4} autoComplete="off" spellCheck={false} />
            <div>
              <ConfirmSubmitButton
                variant="primary"
                loading={pendingImport}
                title={t("settingsTabs.transfer.confirmTitle")}
                message={t("settingsTabs.transfer.confirmMessage")}
                confirmLabel={t("settingsTabs.transfer.import")}
                cancelLabel={t("common.cancel")}
              >
                {t("settingsTabs.transfer.import")}
              </ConfirmSubmitButton>
            </div>
          </Stack>
        </Form>
      </Card>
      <Card title={t("settingsTabs.transfer.exportTitle")} description={t("settingsTabs.transfer.exportBody")}>
        <Stack gap={3}>
          {exportJson && href ? (
            <div>
              <a className="ot-button ot-button--primary ot-button--md" href={href} download={fileName}>
                <span className="ot-button__label">{t("settingsTabs.transfer.export")}</span>
              </a>
            </div>
          ) : (
            <Form method="post">
              <input type="hidden" name="intent" value="exportSettings" />
              <Button type="submit" loading={pendingExport}>
                {t("settingsTabs.transfer.export")}
              </Button>
            </Form>
          )}
          {exportJson ? <TextField label={t("settingsTabs.transfer.exportTitle")} name="exported" multiline={6} value={exportJson} readOnly autoComplete="off" /> : null}
        </Stack>
      </Card>
    </Stack>
  );
}
