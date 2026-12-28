/**
 * «Налаштування → Nova Post → Звірка з вашими накладними Nova Post» (власник).
 * Дані — з дії сторінки settings.tsx (intent reviewNovaPost / applyNovaPostReview); Nova Post лише читається.
 */
import { Form } from "react-router";
import { ActionBanner } from "~/components/action-banner";
import { TransferResult, type TransferActionData } from "~/components/settings-tabs";
import { useLocale, useT, type TFunction } from "~/i18n";
import { countryName, formatWeight } from "~/lib/format";
import {
  orderMatchDiagnosis,
  REVIEW_SENDER_APPLY_KEYS,
  trackingDiagnosis,
  type ReviewCount,
  type ReviewFillField,
  type ReviewSenderApplyKey,
  type ReviewSettingRow,
  type ReviewVerdict,
} from "~/modules/carrier-review/nova-post-review";
import type { WaybillReviewOutcome } from "~/modules/carrier-review/nova-post-review.server";
import { Badge, Banner, Button, Card, Checkbox, ConfirmSubmitButton, DataTable, KeyValueList, Stack, Text, type BadgeTone } from "~/ui";

export type NovaPostReviewActionData =
  | (TransferActionData & {
      waybillReview?: WaybillReviewOutcome;
      reviewApplied?: { applied: boolean; rows: number };
      senderApplied?: { changed: ReviewSenderApplyKey[] };
    })
  | undefined;

const FIELDS: readonly ReviewFillField[] = ["hsCode", "countryOfOrigin", "customsDescription", "customsDescriptionLocal", "material"];

const VERDICT_TONE: Record<ReviewVerdict, BadgeTone> = { match: "success", differs: "critical", mixed: "warning", no_data: "outline" };

function counts(list: readonly ReviewCount[], render: (v: string) => string = (v) => v): string {
  return list.length === 0 ? "—" : list.map((c) => `${render(c.value)} (${c.n})`).join(", ");
}

/** Дата з відповіді Nova Post («2026-12-20 14:33:00» або ISO) → лише дата. */
function dayOf(value: string | null): string {
  if (!value) return "—";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : value.slice(0, 10);
}

function theirsText(t: TFunction, row: ReviewSettingRow): string {
  if (row.theirs.length === 0) return "—";
  // Приховане поле з розбіжністю: значення для власника (договір, ЄДРПОУ, телефон, email — замасковані).
  if (row.shown && row.shown.theirs.length > 0) {
    const more = row.shown.distinct > row.shown.theirs.length ? ` ${t("npReview.settings.moreValues", { n: row.shown.distinct - row.shown.theirs.length })}` : "";
    return `${counts(row.shown.theirs)}${more}`;
  }
  if (row.sensitive) return row.theirs.map((c) => `${t(`npReview.compare.${c.value === "same" ? "same" : "different"}`)} (${c.n})`).join(", ");
  return counts(row.theirs);
}

function oursText(t: TFunction, row: ReviewSettingRow): string {
  if (row.shown) return row.shown.ours ?? t("npReview.ours.empty");
  if (row.sensitive) return row.oursFilled ? t("npReview.ours.filled") : t("npReview.ours.empty");
  return row.ours ?? t("npReview.ours.empty");
}

/** Поля відправника, які можна взяти з накладних: розбіжність і одне значення в усіх накладних. */
function senderCandidates(rows: readonly ReviewSettingRow[]): { key: ReviewSenderApplyKey; value: string; n: number }[] {
  const out: { key: ReviewSenderApplyKey; value: string; n: number }[] = [];
  for (const key of REVIEW_SENDER_APPLY_KEYS) {
    const row = rows.find((r) => r.key === key);
    const only = row?.shown?.distinct === 1 ? row.shown.theirs[0] : undefined;
    if (only) out.push({ key, value: only.value, n: only.n });
  }
  return out;
}

export function NovaPostReviewSection({
  editable,
  review,
  apply,
  sender,
}: {
  editable: boolean;
  review: { result: NovaPostReviewActionData; pending: boolean };
  apply: { result: NovaPostReviewActionData; pending: boolean };
  sender?: { result: NovaPostReviewActionData; pending: boolean };
}) {
  const t = useT();
  const locale = useLocale();
  const outcome = review.result?.waybillReview;
  const ok = outcome && outcome.ok ? outcome : null;

  return (
    <Card title={t("npReview.title")} description={t("npReview.description")}>
      <Stack gap={4}>
        {editable ? (
          <Form method="post">
            <input type="hidden" name="intent" value="reviewNovaPost" />
            <Button type="submit" loading={review.pending}>
              {t("npReview.run")}
            </Button>
          </Form>
        ) : (
          <Text tone="subdued">{t("settings.ownerOnly")}</Text>
        )}
        {apply.result ? (
          apply.result.reviewApplied && !apply.result.reviewApplied.applied ? (
            <Banner tone="info">{t("npReview.apply.nothing")}</Banner>
          ) : apply.result.transfer ? (
            <TransferResult data={apply.result} />
          ) : (
            <ActionBanner data={apply.result.ok ? { ok: true, message: apply.result.message ?? "npReview.apply.nothing" } : { ok: false, error: apply.result.error ?? "error.generic" }} />
          )
        ) : null}
        {sender?.result ? (
          sender.result.ok && sender.result.senderApplied ? (
            <Banner tone={sender.result.senderApplied.changed.length > 0 ? "success" : "info"}>
              {sender.result.senderApplied.changed.length > 0
                ? t("npReview.sender.applied", { fields: sender.result.senderApplied.changed.map((k) => t(`npReview.key.${k}`)).join(", ") })
                : t("npReview.sender.nothing")}
            </Banner>
          ) : (
            <ActionBanner data={{ ok: false, error: sender.result.error ?? "error.generic" }} />
          )
        ) : null}
        {outcome && !outcome.ok ? (
          <Banner tone="critical">
            {outcome.reason === "not_configured"
              ? t("npReview.notConfigured")
              : t("npReview.fetchFailed", { status: outcome.status ?? "—", error: outcome.error || "—" })}
          </Banner>
        ) : null}
        {ok ? (
          <ReviewResult outcome={ok} editable={editable} applyPending={apply.pending} senderPending={sender?.pending ?? false} t={t} locale={locale} />
        ) : null}
      </Stack>
    </Card>
  );
}

function ReviewResult({
  outcome,
  editable,
  applyPending,
  senderPending,
  t,
  locale,
}: {
  outcome: Extract<WaybillReviewOutcome, { ok: true }>;
  editable: boolean;
  applyPending: boolean;
  senderPending: boolean;
  t: TFunction;
  locale: ReturnType<typeof useLocale>;
}) {
  const { review, fetch, tracking, appOrders } = outcome;
  const p = review.products;
  const planRows = review.plan.length;
  const fieldsToFill = FIELDS.reduce((sum, f) => sum + p.fill[f], 0);
  const senderApply = senderCandidates(review.settings);
  const shownAny = review.settings.some((r) => r.shown);
  const trackingVerdict = trackingDiagnosis(tracking);
  const ordersVerdict = orderMatchDiagnosis(review.orders, appOrders);
  return (
    <Stack gap={4}>
      <KeyValueList
        items={[
          {
            key: "read",
            label: t("npReview.read"),
            value: t("npReview.readValue", { read: review.shipments.read, total: fetch.total ?? "—", considered: review.shipments.considered }),
          },
          { key: "period", label: t("npReview.period"), value: `${dayOf(review.shipments.from)} – ${dayOf(review.shipments.to)}` },
          { key: "countries", label: t("npReview.countries"), value: counts(review.countries, (c) => countryName(c, locale)) },
          { key: "statuses", label: t("npReview.statuses"), value: counts(review.statuses) },
          { key: "services", label: t("npReview.services"), value: counts(review.services) },
        ]}
      />
      {review.shipments.considered === 0 ? <Banner tone="warning">{t("npReview.noInternational")}</Banner> : null}

      <Stack gap={2}>
        <Text as="h3" variant="heading-sm">
          {t("npReview.settings.title")}
        </Text>
        <DataTable<ReviewSettingRow>
          caption={t("npReview.settings.title")}
          rows={review.settings.filter((r) => r.oursFilled || r.theirs.length > 0)}
          rowKey={(r) => r.key}
          columns={[
            { key: "param", header: t("npReview.col.param"), primary: true, render: (r) => t(`npReview.key.${r.key}`) },
            { key: "ours", header: t("npReview.col.ours"), render: (r) => oursText(t, r) },
            {
              key: "theirs",
              header: t("npReview.col.theirs"),
              // «Хто сплачує мито (ЄС)» без значень: або немає накладних у ЄС, або Nova Post не повертає це поле в списку.
              render: (r) =>
                r.key === "payerFeesCustoms" && r.theirs.length === 0
                  ? review.shipments.eu === 0
                    ? t("npReview.settings.noEu")
                    : t("npReview.settings.notReturned", { n: review.shipments.eu })
                  : theirsText(t, r),
            },
            { key: "verdict", header: t("npReview.col.verdict"), render: (r) => <Badge tone={VERDICT_TONE[r.verdict]}>{t(`npReview.verdict.${r.verdict}`)}</Badge> },
          ]}
        />
        <Text variant="body-sm" tone="subdued">
          {t(shownAny ? "npReview.settings.helpShown" : "npReview.settings.help")}
        </Text>
        {editable && senderApply.length > 0 ? (
          <Form method="post">
            <input type="hidden" name="intent" value="applyNovaPostSender" />
            <Stack gap={2}>
              <Text variant="body-sm">{t("npReview.sender.summary")}</Text>
              {senderApply.map((c) => (
                <div key={c.key}>
                  <input type="hidden" name={`value_${c.key}`} value={c.value} />
                  <Checkbox name={`apply_${c.key}`} defaultChecked label={t("npReview.sender.option", { field: t(`npReview.key.${c.key}`), value: c.value, n: c.n })} />
                </div>
              ))}
              <div>
                <ConfirmSubmitButton
                  loading={senderPending}
                  title={t("npReview.sender.confirmTitle")}
                  message={t("npReview.sender.confirmMessage")}
                  confirmLabel={t("npReview.sender.button")}
                  cancelLabel={t("common.cancel")}
                >
                  {t("npReview.sender.button")}
                </ConfirmSubmitButton>
              </div>
            </Stack>
          </Form>
        ) : null}
      </Stack>

      <Stack gap={2}>
        <Text as="h3" variant="heading-sm">
          {t("npReview.products.title")}
        </Text>
        <KeyValueList
          items={[
            { key: "lines", label: t("npReview.products.lines"), value: t("npReview.products.linesValue", { lines: p.lines, matched: p.matchedLines }) },
            { key: "hs", label: t("npReview.products.hs"), value: counts(p.hsCodes) },
            { key: "origin", label: t("npReview.products.origin"), value: counts(p.origins, (c) => `${c} — ${countryName(c, locale)}`) },
            { key: "material", label: t("npReview.products.material"), value: counts(p.materials) },
            { key: "materialLocal", label: t("npReview.products.materialLocal"), value: counts(p.materialsLocal) },
            { key: "producer", label: t("npReview.products.producer"), value: counts(p.producers) },
            { key: "descriptions", label: t("npReview.products.descriptions"), value: String(p.descriptions) },
            { key: "variants", label: t("npReview.products.variants"), value: t("npReview.products.variantsValue", { total: p.variants, matched: p.matchedVariants }) },
          ]}
        />
        <DataTable<{ field: ReviewFillField | "weightGrams" }>
          caption={t("npReview.products.fillTitle")}
          rows={[...FIELDS.map((field) => ({ field })), { field: "weightGrams" as const }]}
          rowKey={(r) => r.field}
          columns={[
            { key: "field", header: t("npReview.col.field"), primary: true, render: (r) => t(`npReview.field.${r.field}`) },
            { key: "missing", header: t("npReview.col.missing"), render: (r) => String(p.missing[r.field]) },
            {
              key: "fill",
              header: t("npReview.col.fill"),
              render: (r) =>
                r.field === "weightGrams"
                  ? t("npReview.weightNotFilled")
                  : r.field === "hsCode"
                    ? t("npReview.hsNotFilled", { n: p.hsSuggested })
                    : p.single[r.field]
                    ? t("npReview.fillSingle", { n: p.fill[r.field], value: p.single[r.field]! })
                    : String(p.fill[r.field]),
            },
            { key: "conflicts", header: t("npReview.col.conflicts"), render: (r) => (r.field === "weightGrams" ? "—" : String(p.conflicts[r.field])) },
          ]}
        />
        {p.weights.compared > 0 || p.weights.observedForMissing > 0 ? (
          <Text variant="body-sm" tone="subdued">
            {t("npReview.weights", { compared: p.weights.compared, differ: p.weights.differ, observed: p.weights.observedForMissing })}
          </Text>
        ) : null}
        {planRows > 0 ? (
          editable ? (
            <Form method="post">
              <input type="hidden" name="intent" value="applyNovaPostReview" />
              <input type="hidden" name="plan" value={JSON.stringify(review.plan)} />
              <Stack gap={2}>
                <Text variant="body-sm">{t("npReview.apply.summary", { rows: planRows, fields: fieldsToFill })}</Text>
                <div>
                  <ConfirmSubmitButton
                    variant="primary"
                    loading={applyPending}
                    title={t("npReview.apply.confirmTitle")}
                    message={t("npReview.apply.confirmMessage", { rows: planRows })}
                    confirmLabel={t("npReview.apply.button", { rows: planRows })}
                    cancelLabel={t("common.cancel")}
                  >
                    {t("npReview.apply.button", { rows: planRows })}
                  </ConfirmSubmitButton>
                </div>
              </Stack>
            </Form>
          ) : null
        ) : (
          <Text variant="body-sm" tone="subdued">
            {t("npReview.apply.none")}
          </Text>
        )}
      </Stack>

      <Stack gap={2}>
        <Text as="h3" variant="heading-sm">
          {t("npReview.parcels.title")}
        </Text>
        {review.parcels.sizes.length > 0 ? (
          <DataTable<(typeof review.parcels.sizes)[number]>
            caption={t("npReview.parcels.title")}
            rows={review.parcels.sizes}
            rowKey={(r) => r.size}
            columns={[
              { key: "size", header: t("npReview.col.size"), primary: true, render: (r) => r.size },
              { key: "n", header: t("npReview.col.count"), render: (r) => String(r.n) },
              { key: "box", header: t("npReview.col.box"), render: (r) => r.box ?? t("npReview.parcels.noBox") },
            ]}
          />
        ) : (
          <Text tone="subdued">—</Text>
        )}
        <Text variant="body-sm" tone="subdued">
          {review.parcels.weightGrams
            ? t("npReview.parcels.weights", {
                count: review.parcels.count,
                min: formatWeight(review.parcels.weightGrams.min, locale),
                median: formatWeight(review.parcels.weightGrams.median, locale),
                max: formatWeight(review.parcels.weightGrams.max, locale),
                perShipment: counts(review.parcels.perShipment),
              })
            : t("npReview.parcels.noWeights")}
        </Text>
      </Stack>

      <Stack gap={2}>
        <Text as="h3" variant="heading-sm">
          {t("npReview.orders.title")}
        </Text>
        {review.orders.withClientOrder === 0 ? (
          <Text tone="subdued">{t("npReview.orders.noClientOrder")}</Text>
        ) : review.orders.duplicateRisk > 0 ? (
          <Banner tone="warning" title={t("npReview.orders.riskTitle", { n: review.orders.duplicateRisk })}>
            {t("npReview.orders.riskBody", { list: review.orders.duplicateRiskOrders.join(", ") })}
          </Banner>
        ) : review.orders.matched === 0 ? (
          // Нічого не зіставлено — це НЕ «дублів немає»: захист за кабінетом не працює, поки причину не усунуто.
          <Banner tone="warning" title={t("npReview.orders.noneMatchedTitle")}>
            {t("npReview.orders.noneMatchedBody", { withClientOrder: review.orders.withClientOrder })}
          </Banner>
        ) : (
          <Text tone="subdued">{t("npReview.orders.noRisk", { matched: review.orders.matched, withClientOrder: review.orders.withClientOrder })}</Text>
        )}
        {review.orders.withClientOrder > 0 ? (
          <KeyValueList
            items={[
              { key: "shapes", label: t("npReview.orders.shapes"), value: counts(review.orders.shapes) },
              { key: "dates", label: t("npReview.orders.dates"), value: `${dayOf(review.orders.from)} – ${dayOf(review.orders.to)}` },
              {
                key: "app",
                label: t("npReview.orders.app"),
                value: t("npReview.orders.appValue", { total: appOrders.total, from: dayOf(appOrders.from), to: dayOf(appOrders.to) }),
              },
              { key: "appShapes", label: t("npReview.orders.appShapes"), value: counts(appOrders.shapes) },
            ]}
          />
        ) : null}
        {review.orders.withClientOrder > 0 && review.orders.matched === 0 ? (
          <>
            <Text variant="body-sm">
              <strong>{t("npReview.verdictLabel")}:</strong> {t(`npReview.orders.diagnosis.${ordersVerdict}`)}
            </Text>
            <Text variant="body-sm" tone="subdued">
              {t("npReview.orders.noneMatchedHelp")}
            </Text>
          </>
        ) : null}
      </Stack>

      <Stack gap={2}>
        <Text as="h3" variant="heading-sm">
          {t("npReview.tracking.title")}
        </Text>
        {trackingVerdict !== "ok" ? (
          <Text variant="body-sm">
            <strong>{t("npReview.verdictLabel")}:</strong> {t(`npReview.tracking.diagnosis.${trackingVerdict}`)}
          </Text>
        ) : null}
        <KeyValueList
          items={[
            {
              key: "test",
              label: t("npReview.tracking.test"),
              value: tracking.error
                ? `${t("settings.novaPost.check.failed")}: ${tracking.error}`
                : t("npReview.tracking.testValue", {
                    returned: tracking.returned,
                    requested: tracking.requested,
                    statuses: counts(tracking.statuses, (s) => t(`tracking.status.${s}`)),
                  }),
            },
            {
              key: "list",
              label: t("npReview.tracking.list"),
              value: counts(review.tracking.statuses, (s) => t(`tracking.status.${s}`)),
            },
            { key: "shapes", label: t("npReview.tracking.shapes"), value: counts(tracking.requestedShapes) },
            {
              key: "undocumented",
              label: t("npReview.tracking.undocumented"),
              value: [...new Set([...tracking.undocumented, ...review.tracking.undocumented])].join(", ") || t("npReview.tracking.none"),
            },
            ...tracking.probes.map((p) => ({
              key: `probe-${p.kind}`,
              label: t(`npReview.probe.${p.kind}`),
              value: [
                p.status === null
                  ? t("npReview.probe.noResponse", { found: p.found, requested: p.requested })
                  : t("npReview.probe.value", { status: p.status, found: p.found, requested: p.requested }),
                p.keys.length > 0 ? t("npReview.probe.keys", { keys: p.keys.join(", ") }) : null,
                p.shapes.length > 0 ? t("npReview.probe.shapes", { shapes: counts(p.shapes) }) : null,
                p.error ? t("npReview.probe.error", { error: p.error }) : null,
              ]
                .filter(Boolean)
                .join("; "),
            })),
          ]}
        />
        {tracking.probes.length > 0 ? (
          <Banner tone="warning" title={t("npReview.tracking.probesTitle")}>
            {t("npReview.tracking.probesHelp")}
          </Banner>
        ) : null}
      </Stack>
    </Stack>
  );
}
