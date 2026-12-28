/**
 * «Налаштування → Nova Post → Звірка з вашими накладними Nova Post» (лише власник).
 *
 * Показує збережений результат останньої звірки (review-state.server.ts), тож без жодної кнопки видно, чи працюють захист від
 * дублів і відстеження: п'ять висновків (review-verdicts.ts), кожен — одним реченням, таблиці — у «Подробицях». Невдала
 * спроба не ховає попереднього результату. Nova Post лише читається; дані застосунку змінюють тільки дві кнопки власника —
 * заповнити порожні поля товарів і взяти дані відправника з накладних.
 */
import type { ReactNode } from "react";
import { Form, Link } from "react-router";
import { ActionBanner } from "~/components/action-banner";
import { TransferResult, type TransferActionData } from "~/components/settings-tabs";
import { hasKey, useLocale, useT, type Locale, type TFunction } from "~/i18n";
import { novaPostExportReason, novaPostInvoiceType } from "~/integrations/carriers/nova-post/mapping";
import { EXPORT_REASONS, type TrackingAttempt } from "~/integrations/carriers/types";
import { countryName, formatDate, formatDateTime, formatIsoDate, formatWeight } from "~/lib/format";
import {
  REVIEW_FILL_FIELDS,
  REVIEW_LIST_LIMIT,
  REVIEW_ORDERS_LIMIT,
  REVIEW_SENDER_APPLY_KEYS,
  type NovaPostWaybillReview,
  type ReviewCount,
  type ReviewFillField,
  type ReviewSenderApplyKey,
  type ReviewSettingKey,
  type ReviewSettingRow,
  type ReviewVerdict,
} from "~/modules/carrier-review/nova-post-review";
import type { WaybillReviewOutcome } from "~/modules/carrier-review/nova-post-review.server";
import type { SavedWaybillReview } from "~/modules/carrier-review/review-state.server";
import {
  carrierFailure,
  REVIEW_SENDER_KEYS,
  REVIEW_TERM_KEYS,
  reviewAfterApply,
  reviewVerdicts,
  settingRowsOf,
  type ReviewVerdictId,
  type ReviewVerdictRow,
  type ReviewVerdictTone,
} from "~/modules/carrier-review/review-verdicts";
import { Badge, Banner, Button, Card, Checkbox, ConfirmSubmitButton, DataTable, Disclosure, KeyValueList, Stack, Text, VisuallyHidden, type BadgeTone, type KeyValueItem } from "~/ui";
import { useHref } from "./shell";

export type NovaPostReviewActionData =
  | (TransferActionData & {
      waybillReview?: WaybillReviewOutcome;
      reviewApplied?: { applied: boolean; rows: number };
      senderApplied?: { changed: ReviewSenderApplyKey[] };
    })
  | undefined;

interface ActionState {
  result: NovaPostReviewActionData;
  pending: boolean;
}

type ReviewOk = Extract<WaybillReviewOutcome, { ok: true }>;
interface DetailsProps {
  outcome: ReviewOk;
  t: TFunction;
  locale: Locale;
}

const TONE_BADGE: Record<ReviewVerdictTone, BadgeTone> = { ok: "success", attention: "warning", problem: "critical", neutral: "outline" };
/** «Інше» саме по собі — не помилка: що з цим робити, каже висновок рядка (review-verdicts.ts). */
const COMPARE_BADGE: Record<ReviewVerdict, BadgeTone> = { match: "success", differs: "neutral", mixed: "outline", no_data: "outline" };

// ---------------------------------------------------------------------------------------------------- тексти й значення

/** Число не відривається від свого підпису на межі рядка (вузький екран). */
const NBSP = "\u00a0";

/** «значення (n), …»; звірка лишає в переліку REVIEW_LIST_LIMIT найчастіших — «…» каже, що решти тут немає. */
function counts(list: readonly ReviewCount[], render: (v: string) => string = (v) => v): string {
  if (list.length === 0) return "—";
  return `${list.map((c) => `${render(c.value)}${NBSP}(${c.n})`).join(", ")}${list.length >= REVIEW_LIST_LIMIT ? ", …" : ""}`;
}

/** « і ще N» після обрізаного переліку. */
const moreText = (t: TFunction, n: number) => (n > 0 ? ` ${t("npReview.more", { n })}` : "");

/** Дата Nova Post («2026-12-20 14:33:00», без зони) — як є; наш час ISO — день за Києвом. */
function dayText(value: string | null, locale: Locale): string {
  if (!value) return "—";
  return /(?:Z|[+-]\d{2}:?\d{2})$/.test(value) ? formatDate(value, locale) : formatIsoDate(value.slice(0, 10), locale);
}

const rangeText = (t: TFunction, locale: Locale, from: string | null, to: string | null) =>
  t("npReview.range", { from: dayText(from, locale), to: dayText(to, locale) });

/** Слово для коду перевізника; невідомий код — «інше (код)», а не голий код. */
function word(t: TFunction, prefix: string, code: string): string {
  const key = `${prefix}.${code}`;
  return hasKey(key) ? t(key) : t("npReview.otherCode", { code });
}

/** Значення параметра словами (коди Nova Post → підписи налаштувань). */
function settingWord(t: TFunction, key: ReviewSettingKey, value: string): string {
  switch (key) {
    case "incoterm":
      return word(t, "settings.customs.incoterm", value);
    case "payerFeesCustoms":
    case "payerType":
      return word(t, "settings.novaPost.payerType", value);
    case "exportReason":
      return word(t, "settings.customs.exportReason", EXPORT_REASONS.find((r) => novaPostExportReason(r) === value) ?? value);
    case "invoiceType":
      return word(t, "settings.customs.invoiceType", (["commercial", "proforma"] as const).find((v) => novaPostInvoiceType(v) === value) ?? value);
    default:
      return value;
  }
}

/** Речення висновку: коди полів, причин і дат у params → підписи. */
export function reviewVerdictText(t: TFunction, locale: Locale, row: Pick<ReviewVerdictRow, "id" | "code" | "params">): string {
  const p = { ...row.params };
  if (typeof p.list === "string") {
    p.list = p.list
      .split(",")
      .map((part) => {
        const [key, n] = part.split(":");
        return `${t(`npReview.short.${key}`)}${n ? ` —${NBSP}${n}` : ""}`;
      })
      .join(", ");
  }
  if (typeof p.incoterm === "string") p.incoterm = settingWord(t, "incoterm", p.incoterm);
  if (typeof p.reason === "string") p.reason = t(`npReview.failure.${p.reason}`);
  if (typeof p.date === "string") p.date = dayText(p.date, locale);
  if (typeof p.older === "number") p.older = p.older > 0 ? t("npReview.olderPart", { count: p.older }) : "";
  return t(`npReview.status.${row.id}.${row.code}`, p);
}

function theirsText(t: TFunction, row: ReviewSettingRow): string {
  // Приховане поле з розбіжністю: значення для власника (договір, ЄДРПОУ, телефон, email — замасковані).
  if (row.shown && row.shown.theirs.length > 0) {
    return `${counts(row.shown.theirs)}${moreText(t, row.shown.distinct - row.shown.theirs.length)}`;
  }
  if (row.sensitive) return counts(row.theirs, (v) => t(`npReview.compare.${v === "same" ? "same" : "different"}`));
  return counts(row.theirs, (v) => settingWord(t, row.key, v));
}

function oursText(t: TFunction, row: ReviewSettingRow): string {
  if (row.shown) return row.shown.ours ?? t("npReview.ours.empty");
  if (row.sensitive) return t(row.oursFilled ? "npReview.ours.filled" : "npReview.ours.empty");
  return row.ours ? settingWord(t, row.key, row.ours) : t("npReview.ours.empty");
}

/** Поля відправника, які можна взяти з накладних: розбіжність і одне значення в усіх накладних. */
function senderCandidates(rows: readonly ReviewSettingRow[]): { key: ReviewSenderApplyKey; value: string; n: number }[] {
  return REVIEW_SENDER_APPLY_KEYS.flatMap((key) => {
    const shown = rows.find((r) => r.key === key)?.shown;
    const only = shown?.distinct === 1 ? shown.theirs[0] : undefined;
    return only ? [{ key, value: only.value, n: only.n }] : [];
  });
}

// ------------------------------------------------------------------------------------------------------------- розділ

export function NovaPostReviewSection({
  editable,
  saved,
  review,
  apply,
  sender,
}: {
  editable: boolean;
  /** Збережений результат останньої звірки (null — ще не було або не власник). */
  saved: SavedWaybillReview | null;
  review: ActionState;
  apply: ActionState;
  sender: ActionState;
}) {
  const t = useT();
  const locale = useLocale();
  const fresh = review.result?.waybillReview;
  const outcome = fresh?.ok ? fresh : (saved?.last ?? null);
  // Невдала спроба — щойно або під час автоматичної звірки; попередній результат лишається нижче.
  const failure = !fresh ? (saved?.failure ?? null) : fresh.ok || fresh.reason === "not_configured" ? null : { at: saved?.failure?.at ?? null, status: fresh.status, error: fresh.error };

  return (
    <Card title={t("npReview.title")} description={t("npReview.description")}>
      <Stack gap={4}>
        <div className="ot-readiness__head">
          {outcome || editable ? (
            <Text variant="body-sm" tone="subdued">
              {outcome
                ? t("npReview.last", { date: formatDateTime(outcome.checkedAt, locale), count: outcome.review.shipments.considered })
                : t(failure ? "npReview.neverOk" : "npReview.never")}
            </Text>
          ) : null}
          {editable ? (
            <Form method="post">
              <input type="hidden" name="intent" value="reviewNovaPost" />
              <Button type="submit" loading={review.pending}>
                {t("npReview.run")}
              </Button>
            </Form>
          ) : (
            <Text variant="body-sm" tone="subdued">
              {t("settings.ownerOnly")}
            </Text>
          )}
        </div>
        {fresh?.ok ? <Banner tone="success">{t("npReview.done")}</Banner> : null}
        {fresh && !fresh.ok && fresh.reason === "not_configured" ? <Banner tone="warning">{t("npReview.notConfigured")}</Banner> : null}
        {review.result && !fresh && !review.result.ok ? <ActionBanner data={{ ok: false, error: review.result.error ?? "error.generic" }} /> : null}
        {failure ? <FailureBanner failure={failure} hasPrevious={outcome !== null} t={t} locale={locale} /> : null}
        {outcome ? (
          <Verdicts outcome={outcome} editable={editable} apply={apply} sender={sender} t={t} locale={locale} />
        ) : (
          <>
            <ApplyResult data={apply.result} t={t} />
            <SenderResult data={sender.result} t={t} />
          </>
        )}
      </Stack>
    </Card>
  );
}

function FailureBanner({ failure, hasPrevious, t, locale }: { failure: { at: string | null; status: number | null; error: string }; hasPrevious: boolean; t: TFunction; locale: Locale }) {
  const reason = carrierFailure(failure.status, failure.error);
  const details = [failure.status === null ? null : t("npReview.httpStatus", { status: failure.status }), failure.error].filter(Boolean).join(" — ");
  return (
    <Banner
      tone="warning"
      title={failure.at ? t("npReview.failed.title", { date: formatDateTime(failure.at, locale) }) : t("npReview.failed.titleNow")}
    >
      <p>
        {t("npReview.failed.body", { reason: t(`npReview.failure.${reason}`) })} {reason === "refused" ? `${t("npReview.todo.check_key")} ` : null}
        {hasPrevious ? t("npReview.failed.previous") : null}
      </p>
      <Text variant="caption" tone="subdued">
        {t("npReview.failed.technical", { details: details || t("npReview.noResponse") })}
      </Text>
    </Banner>
  );
}

const DETAILS: Record<ReviewVerdictId, (props: DetailsProps) => ReactNode> = {
  duplicates: DuplicatesDetails,
  tracking: TrackingDetails,
  sender: SenderDetails,
  terms: TermsDetails,
  products: ProductsDetails,
};

function Verdicts({
  outcome: read,
  editable,
  apply,
  sender,
  t,
  locale,
}: DetailsProps & { editable: boolean; apply: ActionState; sender: ActionState }) {
  const href = useHref();
  // Після вдалої дії висновок має показувати новий стан, хоча самі накладні від цього не змінилися.
  const review = reviewAfterApply(read.review, {
    plan: apply.result?.ok === true && apply.result.reviewApplied !== undefined,
    sender: sender.result?.ok ? (sender.result.senderApplied?.changed ?? []) : [],
  });
  const outcome: ReviewOk = { ...read, review };
  const { risk, several } = review.orders;
  return (
    <ul className="ot-readiness" data-testid="nova-post-review">
      {reviewVerdicts(outcome).map((row) => {
        const Details = DETAILS[row.id];
        return (
          <li key={row.id} className="ot-readiness__item" data-review-row={row.id} data-tone={row.tone} data-code={row.code}>
            <div className="ot-readiness__head">
              <Text as="h3" variant="heading-sm">
                {t(`npReview.row.${row.id}`)}
              </Text>
              <Badge tone={TONE_BADGE[row.tone]}>{t(`npReview.tone.${row.tone}`)}</Badge>
            </div>
            <Text variant="body-sm">{reviewVerdictText(t, locale, row)}</Text>
            {row.id === "duplicates" && risk.orders.length > 0 ? (
              <OrderLinks label={t("npReview.orders.list")} orders={risk.orders} more={moreText(t, risk.total - risk.orders.length)} />
            ) : null}
            {row.todo ? (
              <Text variant="body-sm" tone="subdued">
                {t(`npReview.todo.${row.todo}`)}
              </Text>
            ) : null}
            {row.href ? (
              <div>
                <Button variant="plain" to={href(row.href)}>
                  {t(`npReview.open.${row.id}`)}
                </Button>
              </div>
            ) : null}
            {row.id === "duplicates" && several.length > 0 ? (
              // Перелік обрізано звіркою, а скільки їх усього, вона не каже — повним він не показується.
              <OrderLinks
                label={t("npReview.orders.several")}
                orders={several}
                more={several.length >= REVIEW_ORDERS_LIMIT ? ` ${t("npReview.orders.firstShown", { n: several.length })}` : ""}
              />
            ) : null}
            {row.id === "sender" ? (
              <>
                <SenderResult data={sender.result} t={t} />
                {editable ? <SenderForm review={review} pending={sender.pending} t={t} /> : null}
              </>
            ) : null}
            {row.id === "products" ? (
              <>
                <ApplyResult data={apply.result} t={t} />
                {editable ? <PlanForm review={review} pending={apply.pending} t={t} /> : null}
              </>
            ) : null}
            <Disclosure
              summary={
                <>
                  {t("npReview.details")}
                  <VisuallyHidden>: {t(`npReview.row.${row.id}`)}</VisuallyHidden>
                </>
              }
            >
              {/* Рядок переліку дозволяє перенос посеред слова — у картках таблиць так ламалися б назви колонок. */}
              <div style={{ overflowWrap: "break-word" }}>
                <Details outcome={outcome} t={t} locale={locale} />
              </div>
            </Disclosure>
          </li>
        );
      })}
    </ul>
  );
}

/** Номери замовлень із посиланням на пошук у «Замовленнях» (звірка знає номер, а не id сторінки). */
function OrderLinks({ label, orders, more }: { label: string; orders: readonly string[]; more: string }) {
  const href = useHref();
  return (
    <Text variant="body-sm">
      {label}{" "}
      {orders.map((o, i) => (
        <span key={o}>
          {i > 0 ? ", " : null}
          <Link to={href(`orders?q=${encodeURIComponent(o)}`)}>{o}</Link>
        </span>
      ))}
      {more}
    </Text>
  );
}

// --------------------------------------------------------------------------------------------------------- дві дії

function ApplyResult({ data, t }: { data: NovaPostReviewActionData; t: TFunction }) {
  if (!data) return null;
  if (data.reviewApplied && !data.reviewApplied.applied) return <Banner tone="info">{t("npReview.apply.nothing")}</Banner>;
  if (data.transfer) return <TransferResult data={data} />;
  return <ActionBanner data={data.ok ? { ok: true, message: data.message ?? "npReview.apply.nothing" } : { ok: false, error: data.error ?? "error.generic" }} />;
}

function SenderResult({ data, t }: { data: NovaPostReviewActionData; t: TFunction }) {
  if (!data) return null;
  if (!data.ok || !data.senderApplied) return <ActionBanner data={{ ok: false, error: data.error ?? "error.generic" }} />;
  const { changed } = data.senderApplied;
  return (
    <Banner tone={changed.length > 0 ? "success" : "info"}>
      {changed.length > 0
        ? t("npReview.sender.applied", { fields: changed.map((k) => t(`npReview.key.${k}`)).join(", ") })
        : t("npReview.sender.nothing")}
    </Banner>
  );
}

function SenderForm({ review, pending, t }: { review: NovaPostWaybillReview; pending: boolean; t: TFunction }) {
  const candidates = senderCandidates(review.settings);
  if (candidates.length === 0) return null;
  return (
    <Form method="post">
      <input type="hidden" name="intent" value="applyNovaPostSender" />
      <Stack gap={2}>
        <Text variant="body-sm">{t("npReview.sender.summary")}</Text>
        {candidates.map((c) => (
          <div key={c.key}>
            <input type="hidden" name={`value_${c.key}`} value={c.value} />
            <Checkbox name={`apply_${c.key}`} defaultChecked label={t("npReview.sender.option", { field: t(`npReview.key.${c.key}`), value: c.value, n: c.n })} />
          </div>
        ))}
        <div>
          <ConfirmSubmitButton
            loading={pending}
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
  );
}

function PlanForm({ review, pending, t }: { review: NovaPostWaybillReview; pending: boolean; t: TFunction }) {
  const rows = review.plan.length;
  if (rows === 0) return null;
  return (
    <Form method="post">
      <input type="hidden" name="intent" value="applyNovaPostReview" />
      <input type="hidden" name="plan" value={JSON.stringify(review.plan)} />
      <Stack gap={2}>
        <Text variant="body-sm" tone="subdued">
          {t("npReview.apply.help")}
        </Text>
        <div>
          <ConfirmSubmitButton
            variant="primary"
            loading={pending}
            title={t("npReview.apply.confirmTitle")}
            message={t("npReview.apply.confirmMessage", { rows })}
            confirmLabel={t("npReview.apply.button", { rows })}
            cancelLabel={t("common.cancel")}
          >
            {t("npReview.apply.button", { rows })}
          </ConfirmSubmitButton>
        </div>
      </Stack>
    </Form>
  );
}

// ------------------------------------------------------------------------------------------------------- подробиці

/** Кілька значень у рядку «назва — значення»: кожне з нового рядка. */
function Lines({ lines }: { lines: readonly string[] }) {
  return (
    <Stack gap={1}>
      {lines.map((line) => (
        <div key={line}>{line}</div>
      ))}
    </Stack>
  );
}

/** «N — підпис» для ненульових лічильників. */
const nonZero = <K extends string>(t: TFunction, prefix: string, record: Readonly<Record<K, number>>, keys: readonly K[] = Object.keys(record) as K[]) =>
  keys.flatMap((key) => (record[key] > 0 ? [`${record[key]} — ${t(`${prefix}.${key}`)}`] : []));

/** Рядок без значень не показується. */
const linesItem = (key: string, label: string, lines: readonly string[]): KeyValueItem[] => (lines.length > 0 ? [{ key, label, value: <Lines lines={lines} /> }] : []);
const countsItem = (key: string, label: string, list: readonly ReviewCount[], render?: (v: string) => string): KeyValueItem[] =>
  list.length > 0 ? [{ key, label, value: counts(list, render) }] : [];

function DuplicatesDetails({ outcome: { review, fetch, appOrders }, t, locale }: DetailsProps) {
  const s = review.shipments;
  const o = review.orders;
  const read = [
    fetch.complete
      ? t("npReview.read.all", { n: s.read })
      : fetch.coveredSince
        ? t("npReview.read.since", { n: s.read, date: dayText(fetch.coveredSince, locale) })
        : t("npReview.read.newest", { n: s.read }),
    ...(fetch.complete || fetch.total === null ? [] : [t("npReview.read.total", { n: fetch.total })]),
    ...nonZero(t, "npReview.read", s, ["considered", "domestic", "deleted"]),
  ];
  const shapes = (["clientOrder", "customerNumber", "order", "waybill", "shopifyTracking"] as const).flatMap((k) =>
    o.shapes[k].length > 0 ? [`${t(`npReview.orders.shape.${k}`)}: ${counts(o.shapes[k])}`] : [],
  );
  return (
    <KeyValueList
      items={[
        ...linesItem("by", t("npReview.orders.by"), nonZero(t, "npReview.orders.by", o.by)),
        ...(o.orders > 0 ? [{ key: "orders", label: t("npReview.orders.distinct"), value: String(o.orders) }] : []),
        ...linesItem("unmatched", t("npReview.orders.unmatched"), [
          ...nonZero(t, "npReview.orders.unmatched", o.unmatched),
          ...(o.older ? [t("npReview.orders.older", { n: o.older })] : []),
        ]),
        ...linesItem("tails", t("npReview.orders.tails"), o.unmatchedTails.length > 0 ? [`${o.unmatchedTails.join(", ")}${moreText(t, o.waybills - o.matched - o.unmatchedTails.length)}`] : []),
        ...linesItem("warnings", t("npReview.orders.warnings"), nonZero(t, "npReview.orders.warning", o.warnings)),
        { key: "read", label: t("npReview.read"), value: <Lines lines={read} /> },
        ...linesItem("period", t("npReview.period"), o.from || o.to ? [rangeText(t, locale, o.from, o.to)] : []),
        ...linesItem("app", t("npReview.orders.app"), [
          String(appOrders.total),
          ...(appOrders.total > 0 ? [t("npReview.orders.placed", { from: dayText(appOrders.from, locale), to: dayText(appOrders.to, locale) })] : []),
        ]),
        ...linesItem("shopify", t("npReview.orders.shopify"), [
          ...nonZero(t, "npReview.orders.shopify", o.shopify, ["orders", "fulfilled", "withNumber", "withoutNumber", "notRead"]),
          ...(o.shopify.capped ? [t("npReview.orders.capped")] : []),
        ]),
        ...linesItem("shapes", t("npReview.orders.shapes"), shapes),
      ]}
    />
  );
}

/** «0 з 20 — цих накладних не знає (HTTP 404)». */
function attemptText(t: TFunction, a: TrackingAttempt): string {
  const reason = a.reason ? ` — ${word(t, "npReview.tracking.reason", a.reason)}` : "";
  const answer = a.status === null ? t("npReview.noResponse") : t("npReview.httpStatus", { status: a.status });
  return `${t("npReview.tracking.attempt", { found: a.found, requested: a.requested })}${reason} (${answer})`;
}

function TrackingDetails({ outcome: { review, tracking }, t, locale }: DetailsProps) {
  const working = tracking.methods?.working ?? [];
  const attempts = tracking.methods?.attempts ?? [];
  const severalFormats = new Set(attempts.map((a) => a.format)).size > 1;
  const source = (code: string) => word(t, "npReview.tracking.source", code);
  const format = (code: string) => word(t, "npReview.tracking.format", code);
  const status = (code: string) => word(t, "tracking.status", code);
  const methodText = (w: (typeof working)[number]) =>
    t("npReview.tracking.methodValue", {
      source: source(w.source),
      format: format(w.format),
      sees: t(w.movement ? "npReview.tracking.sees.movement" : "npReview.tracking.sees.document"),
      date: formatDateTime(w.hitAt, locale),
    });
  const undocumented = [...new Set([...tracking.undocumented, ...review.tracking.undocumented])].join(", ");
  return (
    <Stack gap={3}>
      <KeyValueList
        items={[
          ...linesItem("found", t("npReview.tracking.found"), [
            t("npReview.tracking.foundValue", { found: tracking.returned, requested: tracking.requested }),
            ...(tracking.documentOnly > 0 ? [t("npReview.tracking.documentOnly", { n: tracking.documentOnly })] : []),
          ]),
          ...countsItem("statuses", t("npReview.tracking.statuses"), tracking.statuses, status),
          // Адаптер не повідомляє методів (null) → рядка немає: «поки жоден» було б вигадкою.
          ...linesItem("method", t("npReview.tracking.method"), tracking.methods && working.length === 0 ? [t("npReview.tracking.methodNone")] : working.map(methodText)),
          ...countsItem("list", t("npReview.tracking.list"), review.tracking.statuses, status),
          ...countsItem("documents", t("npReview.tracking.documents"), review.statuses, (v) => word(t, "npReview.tracking.document", v)),
          ...(undocumented ? [{ key: "undocumented", label: t("npReview.tracking.undocumented"), value: undocumented }] : []),
          ...countsItem("shapes", t("npReview.orders.shapes"), tracking.requestedShapes),
        ]}
      />
      {tracking.error ? (
        <Text variant="body-sm" tone="subdued">
          {t("npReview.failed.technical", { details: tracking.error })}
        </Text>
      ) : null}
      {attempts.length > 0 ? (
        <Stack gap={2}>
          <Text as="h4" variant="body-sm" weight="semibold">
            {t("npReview.tracking.walk", { date: formatDateTime(tracking.methods?.attemptsAt, locale) })}
          </Text>
          <KeyValueList
            items={attempts.map((a, i) => ({ key: String(i), label: severalFormats ? `${source(a.source)} (${format(a.format)})` : source(a.source), value: attemptText(t, a) }))}
          />
        </Stack>
      ) : null}
      <Text variant="body-sm" tone="subdued">
        {t("npReview.tracking.about")}
      </Text>
    </Stack>
  );
}

function SettingsTable({ rows, eu, title, t }: { rows: readonly ReviewSettingRow[]; eu: number; title: string; t: TFunction }) {
  const otherPayer = rows.find((r) => r.otherPayer)?.otherPayer;
  return (
    <Stack gap={2}>
      <DataTable<ReviewSettingRow>
        caption={title}
        rows={rows.filter((r) => r.oursFilled || r.theirs.length > 0)}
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
                ? eu === 0
                  ? t("npReview.settings.noEu")
                  : t("npReview.settings.notReturned", { n: eu })
                : theirsText(t, r),
          },
          { key: "verdict", header: t("npReview.col.verdict"), render: (r) => <Badge tone={COMPARE_BADGE[r.verdict]}>{t(`npReview.verdict.${r.verdict}`)}</Badge> },
        ]}
      />
      {otherPayer ? (
        <Text variant="body-sm" tone="subdued">
          {t("npReview.settings.otherPayer", { n: otherPayer })}
        </Text>
      ) : null}
      {rows.some((r) => r.shown) ? (
        <Text variant="body-sm" tone="subdued">
          {t("npReview.settings.masked")}
        </Text>
      ) : null}
    </Stack>
  );
}

function SenderDetails({ outcome: { review }, t }: DetailsProps) {
  return <SettingsTable rows={settingRowsOf(review, REVIEW_SENDER_KEYS)} eu={review.shipments.eu} title={t("npReview.row.sender")} t={t} />;
}

function TermsDetails({ outcome: { review }, t, locale }: DetailsProps) {
  const byCountry = new Map<string, ReviewCount[]>();
  for (const x of review.terms) byCountry.set(x.country, [...(byCountry.get(x.country) ?? []), { value: x.incoterm, n: x.n }]);
  const services = review.payments.services.map((x) => {
    const name = `${word(t, "npReview.payments.service", x.type)}${x.name ? ` «${x.name}»` : ""}`;
    return `${name}${x.payer ? ` — ${word(t, "settings.novaPost.payerType", x.payer)}` : ""} (${x.n})`;
  });
  return (
    <Stack gap={3}>
      <SettingsTable rows={settingRowsOf(review, REVIEW_TERM_KEYS)} eu={review.shipments.eu} title={t("npReview.row.terms")} t={t} />
      <KeyValueList
        items={[
          { key: "countries", label: t("npReview.countries"), value: counts(review.countries, (c) => countryName(c, locale)) },
          ...linesItem("terms", t("npReview.terms.byCountry"), [...byCountry].map(([country, list]) => `${countryName(country, locale)}: ${counts(list)}`)),
          { key: "services", label: t("npReview.services"), value: counts(review.services) },
          ...(review.payments.status.length > 0
            ? [{ key: "payment", label: t("npReview.payments.status"), value: counts(review.payments.status, (v) => word(t, "npReview.payments.status", v)) }]
            : []),
          ...linesItem("payers", t("npReview.payments.services"), services),
        ]}
      />
    </Stack>
  );
}

function ProductsDetails({ outcome: { review }, t, locale }: DetailsProps) {
  const p = review.products;
  const { parcels } = review;
  return (
    <Stack gap={3}>
      <DataTable<{ field: ReviewFillField | "weightGrams" }>
        caption={t("npReview.products.fillTitle")}
        rows={[...REVIEW_FILL_FIELDS.map((field) => ({ field })), { field: "weightGrams" as const }]}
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
      <KeyValueList
        items={[
          { key: "variants", label: t("npReview.products.variants"), value: t("npReview.products.variantsValue", { total: p.variants, matched: p.matchedVariants }) },
          { key: "lines", label: t("npReview.products.lines"), value: t("npReview.products.linesValue", { lines: p.lines, matched: p.matchedLines }) },
          { key: "hs", label: t("npReview.products.hs"), value: counts(p.hsCodes) },
          { key: "origin", label: t("npReview.products.origin"), value: counts(p.origins, (c) => countryName(c, locale)) },
          { key: "material", label: t("npReview.products.material"), value: counts(p.materials) },
          { key: "materialLocal", label: t("npReview.products.materialLocal"), value: counts(p.materialsLocal) },
          { key: "producer", label: t("npReview.products.producer"), value: counts(p.producers) },
          { key: "descriptions", label: t("npReview.products.descriptions"), value: String(p.descriptions) },
        ]}
      />
      <Text as="h4" variant="body-sm" weight="semibold">
        {t("npReview.parcels.title")}
      </Text>
      {parcels.sizes.length > 0 ? (
        <DataTable<(typeof parcels.sizes)[number]>
          caption={t("npReview.parcels.title")}
          rows={parcels.sizes}
          rowKey={(r) => r.size}
          columns={[
            { key: "size", header: t("npReview.col.size"), primary: true, render: (r) => r.size },
            { key: "n", header: t("npReview.col.count"), render: (r) => String(r.n) },
            { key: "box", header: t("npReview.col.box"), render: (r) => r.box ?? t("npReview.parcels.noBox") },
          ]}
        />
      ) : null}
      <Text variant="body-sm" tone="subdued">
        {parcels.weightGrams
          ? t("npReview.parcels.weights", {
              count: parcels.count,
              min: formatWeight(parcels.weightGrams.min, locale),
              median: formatWeight(parcels.weightGrams.median, locale),
              max: formatWeight(parcels.weightGrams.max, locale),
              perShipment: counts(parcels.perShipment),
            })
          : t("npReview.parcels.noWeights")}
      </Text>
    </Stack>
  );
}
