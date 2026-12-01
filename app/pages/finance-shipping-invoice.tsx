/**
 * Етап 6, WP5: документ перевізника — рядки, зіставлення, розбіжності, версії (docs/stage6-design.md §7.3, §7.5, §18.2).
 * Маршрут …/finance/shipping/invoices/:invoiceId (app/routes.ts). Доступ (§14.2): loader — finance.view + роль owner
 * (інакше 403 без переадресації), action — finance.manage + роль owner (Origin сторінок перевіряє React Router); сервіси
 * ще раз перевіряють requireFinance. Немає документа → «Документ не знайдено» (без даних).
 *
 * Дії: «Зіставити із замовленням…» (matchInvoiceLine, CAS за match_version), «Позначити як не нашу витрату»
 * (ignoreInvoiceLine, причина), дії розбіжностей (лише з таблиці discrepancyActionsFor), «Замінити новою версією» (майстер
 * імпорту `?replace=<id>`), «Анулювати документ» (причина + підтвердження). Телефон 320–390 px: таблиці — картки,
 * форми рядка згорнуті в Disclosure.
 */
import { Form, Link, useActionData, useLoaderData, useNavigation, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import { FinanceTabs } from "~/components/finance/finance-tabs";
import { useHref } from "~/components/shell";
import type { DiscrepancyCode, DiscrepancyResolution, DiscrepancyStatus, FinanceChangeAction } from "~/domain/finance";
import { useLocale, useT, type TFunction } from "~/i18n";
import type { Locale } from "~/i18n/types";
import { NotFoundError } from "~/lib/errors";
import { formatDateTime, formatIsoDate, formatMoney, formatWeight } from "~/lib/format";
import { requireFinanceOr403 } from "~/modules/finance/core/access.server";
import { financeLabelKeys } from "~/modules/finance/core/labels";
import { DISCREPANCY_ACTIONS, discrepancyActionsFor, type DiscrepancyAction } from "~/modules/finance-import/discrepancy-actions";
import { actOnInvoiceDiscrepancy, getCarrierInvoice, ignoreInvoiceLine, matchInvoiceLine, voidCarrierInvoice, type InvoiceDetail, type InvoiceLineView } from "~/modules/finance-import/invoices.server";
import { megabytes } from "~/modules/finance-import/file-kind";
import { getRequestContext } from "~/server/context.server";
import { formString, toActionError } from "~/server/http.server";
import { Badge, Banner, Button, Card, ConfirmSubmitButton, DataTable, Disclosure, EmptyState, FormLayout, Page, Select, Stack, Text, TextField } from "~/ui";

const LINE_FILTERS = ["matched", "manual", "unmatched", "ambiguous", "invalid", "ignored", "shipment_cancelled", "carrier_mismatch", "no_number"] as const;

export async function loader({ request, params }: LoaderFunctionArgs) {
  const ctx = await getRequestContext(request);
  requireFinanceOr403(ctx, "view");
  const sp = new URL(request.url).searchParams;
  const q = (sp.get("q") ?? "").slice(0, 64);
  const statusParam = sp.get("status") ?? "";
  const status = (LINE_FILTERS as readonly string[]).includes(statusParam) ? statusParam : "";
  // Невідомий документ — сторінка «Документ не знайдено» (200, без даних), а не помилка маршруту.
  let detail: InvoiceDetail | null = null;
  try {
    detail = await getCarrierInvoice(ctx, params.invoiceId ?? "", { q, status: status || undefined });
  } catch (e) {
    if (!(e instanceof NotFoundError)) throw e;
  }
  return { demo: ctx.mode === "demo", detail, q, status };
}

export type InvoiceActionResult = { ok: true; result: "matched" | "ignored" | "voided" | "alreadyVoided" | "resolved" } | { ok: false; error: string; params?: Record<string, string | number> };

function intOf(form: FormData, name: string): number {
  const n = Number.parseInt(formString(form, name), 10);
  return Number.isFinite(n) ? n : -1;
}

export async function action({ request, params }: ActionFunctionArgs): Promise<InvoiceActionResult> {
  const ctx = await getRequestContext(request);
  requireFinanceOr403(ctx, "manage");
  const form = await request.formData();
  const intent = formString(form, "intent");
  try {
    if (intent === "match") {
      await matchInvoiceLine(ctx, { lineId: formString(form, "lineId"), order: formString(form, "order"), expectedMatchVersion: intOf(form, "matchVersion"), reason: formString(form, "reason").trim() || null });
      return { ok: true, result: "matched" };
    }
    if (intent === "ignore") {
      await ignoreInvoiceLine(ctx, { lineId: formString(form, "lineId"), reason: formString(form, "reason"), expectedMatchVersion: intOf(form, "matchVersion") });
      return { ok: true, result: "ignored" };
    }
    if (intent === "discrepancy") {
      const act = formString(form, "action");
      if (!(DISCREPANCY_ACTIONS as readonly string[]).includes(act)) return { ok: false, error: "financeShipping.error.actionInvalid" };
      const version = intOf(form, "version");
      await actOnInvoiceDiscrepancy(ctx, { discrepancyId: formString(form, "discrepancyId"), action: act as DiscrepancyAction, note: formString(form, "note").trim() || null, expectedVersion: version >= 0 ? version : undefined });
      return { ok: true, result: "resolved" };
    }
    if (intent === "void") {
      const version = intOf(form, "version");
      const r = await voidCarrierInvoice(ctx, { invoiceId: params.invoiceId ?? "", reason: formString(form, "reason"), expectedVersion: version >= 0 ? version : undefined });
      return { ok: true, result: r.voided ? "voided" : "alreadyVoided" };
    }
    return { ok: false, error: "error.generic" };
  } catch (e) {
    const r = toActionError(e);
    return { ok: false, error: r.error, params: r.params };
  }
}

type LoaderData = ReturnType<typeof useLoaderData<typeof loader>>;
type Data = LoaderData & { detail: NonNullable<LoaderData["detail"]> };

function money(byCurrency: Record<string, string>, locale: Locale): string {
  const parts = Object.entries(byCurrency).map(([c, a]) => formatMoney(a, c, locale));
  return parts.length ? parts.join(" · ") : "—";
}

function statusTone(status: string): "success" | "warning" | "neutral" | "critical" {
  if (status === "active") return "success";
  if (status === "voided") return "critical";
  return "neutral";
}

export default function FinanceShippingInvoicePage() {
  const loaded = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  if (!loaded.detail) {
    return (
      <Page title={t(financeLabelKeys.tab("shipping"))} backHref={href("/finance/shipping")} backLabel={t("financeShipping.invoice.back")}>
        <Stack gap={4}>
          <FinanceTabs current="shipping" />
          <Card>
            <EmptyState title={t("financeShipping.invoice.notFound")} />
          </Card>
        </Stack>
      </Page>
    );
  }
  const data = loaded as Data;
  const { invoice } = data.detail;
  const active = invoice.status === "active";
  return (
    <Page
      title={t("financeShipping.invoice.title", { kind: t(`financeShipping.kind.${invoice.documentKind}`), number: invoice.invoiceNumber })}
      subtitle={t("financeShipping.invoice.version", { version: invoice.version })}
      backHref={href("/finance/shipping")}
      backLabel={t("financeShipping.invoice.back")}
    >
      <Stack gap={4}>
        <FinanceTabs current="shipping" />
        {data.demo ? <Banner tone="info">{t(financeLabelKeys.notice("demo"))}</Banner> : null}
        {result ? (
          result.ok ? (
            <Banner tone="success">{t(`financeShipping.result.${result.result}`)}</Banner>
          ) : (
            <Banner tone="critical" title={t("error.title")}>
              <p>{t(result.error, result.params)}</p>
            </Banner>
          )
        ) : null}
        <Summary data={data} t={t} locale={locale} />
        <Lines data={data} t={t} locale={locale} active={active} />
        <Discrepancies data={data} t={t} locale={locale} />
        <History data={data} t={t} locale={locale} />
        {active ? <VoidCard data={data} t={t} /> : null}
      </Stack>
    </Page>
  );
}

function Summary({ data, t, locale }: { data: Data; t: TFunction; locale: Locale }) {
  const href = useHref();
  const { invoice, replacedBy, related } = data.detail;
  const totals = data.detail.totalLines;
  return (
    <Card>
      <Stack gap={2}>
        <Stack direction="horizontal" gap={2}>
          <Badge tone={statusTone(invoice.status)}>{t(`financeShipping.invoiceStatus.${invoice.status}`)}</Badge>
          <Badge tone={invoice.posting ? "strong" : "outline"}>{t(invoice.posting ? "financeShipping.posting" : "financeShipping.notPosting")}</Badge>
          <Badge tone="outline">{t(`financeShipping.carrier.${invoice.carrierCode}`)}</Badge>
        </Stack>
        <Text variant="body-sm" tone="subdued">
          {t("financeShipping.invoice.imported", { at: formatDateTime(invoice.importedAt, locale), fileKind: invoice.fileKind.toUpperCase(), size: `${megabytes(invoice.fileSize)} MB` })}
        </Text>
        {invoice.periodFrom ? <Text variant="body-sm">{t("financeShipping.invoice.period", { from: formatIsoDate(invoice.periodFrom, locale), to: formatIsoDate(invoice.periodTo ?? invoice.periodFrom, locale) })}</Text> : null}
        <Text weight="semibold">{money(invoice.totalsByCurrency, locale)}</Text>
        {invoice.controlTotal && invoice.currency ? <Text variant="body-sm">{t("financeShipping.invoice.control", { amount: formatMoney(invoice.controlTotal, invoice.currency, locale) })}</Text> : null}
        {invoice.noNumber.count > 0 ? <Text variant="body-sm">{t("financeShipping.invoice.noNumber", { count: invoice.noNumber.count, amount: money(invoice.noNumber.byCurrency, locale) })}</Text> : null}
        {totals.length > 0 ? (
          <Text variant="body-sm" tone="subdued">
            {`${t("financeShipping.import.fileTotals")}: ${totals.map((l) => formatMoney(l.amount, l.currency, locale)).join(" · ")}`}
          </Text>
        ) : null}
        {!invoice.posting && invoice.status === "active" ? (
          <Text variant="body-sm" tone="subdued">
            {t("financeShipping.invoice.notPostingHint")}
          </Text>
        ) : null}
        {invoice.status === "voided" ? <Banner tone="warning">{t("financeShipping.invoice.voided", { at: formatDateTime(invoice.voidedAt, locale), reason: invoice.voidReason ?? "—" })}</Banner> : null}
        {replacedBy ? (
          <Text>
            <Link to={href(`/finance/shipping/invoices/${replacedBy.id}`)}>{t("financeShipping.invoice.replacedBy", { version: replacedBy.version })}</Link>
          </Text>
        ) : null}
        {invoice.replacesId ? (
          <Text>
            <Link to={href(`/finance/shipping/invoices/${invoice.replacesId}`)}>{t("financeShipping.invoice.replaces")}</Link>
          </Text>
        ) : null}
        {related.length > 0 ? (
          <Stack gap={1}>
            <Text variant="body-sm" weight="semibold">
              {t("financeShipping.invoice.related")}
            </Text>
            {related.map((r) => (
              <Text key={r.id} variant="body-sm">
                <Link to={href(`/finance/shipping/invoices/${r.id}`)}>{`${t(`financeShipping.kind.${r.documentKind}`)} № ${r.invoiceNumber} · ${t("financeShipping.invoice.version", { version: r.version })}`}</Link>
                {` · ${t(`financeShipping.invoiceStatus.${r.status}`)}${r.posting ? ` · ${t("financeShipping.posting")}` : ""}`}
              </Text>
            ))}
          </Stack>
        ) : null}
        {invoice.status === "active" ? (
          <div>
            <Button to={href(`/finance/shipping/import?replace=${invoice.id}`)}>{t("financeShipping.invoice.replace")}</Button>
          </div>
        ) : null}
      </Stack>
    </Card>
  );
}

function LineActions({ line, t }: { line: InvoiceLineView; t: TFunction }) {
  const nav = useNavigation();
  const busy = nav.state === "submitting" && nav.formData?.get("lineId") === line.id;
  return (
    <Disclosure summary={t("financeShipping.invoice.match")}>
      <Stack gap={3}>
        <Form method="post" preventScrollReset>
          <input type="hidden" name="intent" value="match" />
          <input type="hidden" name="lineId" value={line.id} />
          <input type="hidden" name="matchVersion" value={line.matchVersion} />
          <Stack gap={2}>
            <FormLayout columns={2}>
              <TextField label={t("financeShipping.invoice.matchOrder")} name="order" required maxLength={64} autoComplete="off" defaultValue={line.foundOrderNumber ?? line.orderNumber ?? ""} />
              <TextField label={t("financeShipping.invoice.note")} name="reason" maxLength={300} autoComplete="off" />
            </FormLayout>
            <div>
              <Button type="submit" variant="primary" loading={busy}>
                {t("financeShipping.invoice.matchSubmit")}
              </Button>
            </div>
          </Stack>
        </Form>
        {line.matchStatus !== "ignored" ? (
          <Form method="post" preventScrollReset>
            <input type="hidden" name="intent" value="ignore" />
            <input type="hidden" name="lineId" value={line.id} />
            <input type="hidden" name="matchVersion" value={line.matchVersion} />
            <Stack gap={2}>
              <TextField label={t("financeShipping.import.reason")} name="reason" required maxLength={300} autoComplete="off" helpText={t("financeShipping.invoice.ignore")} />
              <div>
                <Button type="submit" loading={busy}>
                  {t("financeShipping.invoice.ignoreSubmit")}
                </Button>
              </div>
            </Stack>
          </Form>
        ) : null}
      </Stack>
    </Disclosure>
  );
}

function Lines({ data, t, locale, active }: { data: Data; t: TFunction; locale: Locale; active: boolean }) {
  const href = useHref();
  const lines = data.detail.lines;
  return (
    <Card title={t("financeShipping.invoice.lines")}>
      <Stack gap={3}>
        <Form method="get">
          <FormLayout columns={2}>
            <TextField label={t("financeShipping.invoice.search")} name="q" defaultValue={data.q} maxLength={64} autoComplete="off" />
            <Select
              label={t("financeShipping.invoice.filter")}
              name="status"
              defaultValue={data.status}
              options={[{ value: "", label: t("financeShipping.invoice.filterAll") }, ...LINE_FILTERS.map((s) => ({ value: s, label: t(`financeShipping.code.${s === "unmatched" ? "unmatched_waybill" : s === "ambiguous" ? "ambiguous_match" : s === "invalid" ? "invalid_number" : s}`) }))]}
            />
            <div>
              <Button type="submit">{t("financeShipping.invoice.apply")}</Button>
            </div>
          </FormLayout>
        </Form>
        <DataTable
          caption={t("financeShipping.invoice.lines")}
          rows={lines}
          rowKey={(l) => l.id}
          emptyState={<EmptyState title={t("financeShipping.invoice.noLines")} />}
          columns={[
            { key: "row", header: "#", primary: true, render: (l) => `${t("financeShipping.import.row", { n: l.rowNumber })} · ${l.waybill ?? t("financeShipping.code.no_number")}` },
            {
              key: "code",
              header: t("financeShipping.col.status"),
              render: (l) => <Badge tone={l.matchStatus === "matched" || l.matchStatus === "manual" ? "success" : l.matchStatus === "ignored" ? "neutral" : "warning"}>{t(`financeShipping.code.${l.code}`)}</Badge>,
            },
            {
              key: "order",
              header: t("financeShipping.col.order"),
              render: (l) => (l.orderId && l.orderNumber ? <Link to={href(`/orders/${l.orderId}`)}>{l.orderNumber}</Link> : (l.foundOrderNumber ?? "—")),
            },
            { key: "type", header: t("financeShipping.col.kind"), render: (l) => `${t(`financeShipping.chargeType.${l.chargeType}`)}${l.serviceName ? ` · ${l.serviceName}` : ""}` },
            { key: "date", header: t("financeShipping.col.date"), hideOnMobile: true, render: (l) => formatIsoDate(l.chargeDate, locale) || "—" },
            { key: "weight", header: t("financeShipping.import.weightUnit"), hideOnMobile: true, render: (l) => (l.billedWeightGrams === null ? "—" : formatWeight(l.billedWeightGrams, locale)) },
            { key: "amount", header: t("financeShipping.col.total"), align: "end", render: (l) => formatMoney(l.amount, l.currency, locale) },
            ...(active ? [{ key: "act", header: "", render: (l: InvoiceLineView) => <LineActions line={l} t={t} /> }] : []),
          ]}
        />
      </Stack>
    </Card>
  );
}

function Discrepancies({ data, t, locale }: { data: Data; t: TFunction; locale: Locale }) {
  const nav = useNavigation();
  const rows = data.detail.discrepancies;
  return (
    <Card title={t("financeShipping.invoice.discrepancies")}>
      <DataTable
        caption={t("financeShipping.invoice.discrepancies")}
        rows={rows}
        rowKey={(d) => d.id}
        emptyState={<EmptyState title={t("financeShipping.discrepancies.empty")} />}
        columns={[
          { key: "type", header: t("financeShipping.col.kind"), primary: true, render: (d) => t(financeLabelKeys.discrepancy(d.type as DiscrepancyCode)) },
          {
            key: "status",
            header: t("financeShipping.col.status"),
            render: (d) => (
              <Badge tone={d.status === "open" ? (d.severity === "critical" ? "critical" : "warning") : "neutral"}>
                {`${t(financeLabelKeys.discrepancyStatus(d.status as DiscrepancyStatus))}${d.resolutionCode ? ` · ${t(financeLabelKeys.resolution(d.resolutionCode as DiscrepancyResolution))}` : ""}`}
              </Badge>
            ),
          },
          { key: "row", header: t("financeShipping.import.row", { n: "" }).trim(), hideOnMobile: true, render: (d) => (d.rowNumber === null ? "—" : String(d.rowNumber)) },
          { key: "order", header: t("financeShipping.col.order"), render: (d) => d.orderNumber ?? "—" },
          { key: "amount", header: t("financeShipping.col.total"), align: "end", render: (d) => (d.amount && d.currency ? formatMoney(d.amount, d.currency, locale) : "—") },
          {
            key: "act",
            header: "",
            render: (d) => {
              const actions = discrepancyActionsFor(d.type, d.status, d.invoiceLineId !== null);
              if (actions.length === 0) return null;
              const busy = nav.state === "submitting" && nav.formData?.get("discrepancyId") === d.id;
              return (
                <Form method="post" preventScrollReset>
                  <input type="hidden" name="intent" value="discrepancy" />
                  <input type="hidden" name="discrepancyId" value={d.id} />
                  <input type="hidden" name="version" value={d.version} />
                  <Stack gap={2}>
                    <TextField label={t("financeShipping.invoice.note")} name="note" maxLength={300} autoComplete="off" />
                    <Stack direction="horizontal" gap={2}>
                      {actions.map((a) =>
                        a === "replace_manual" || a === "not_ours" || a === "marked_duplicate" ? (
                          <ConfirmSubmitButton key={a} name="action" value={a} title={t(`financeShipping.action.${a}`)} message={t(`financeShipping.action.${a}`)} confirmLabel={t(`financeShipping.action.${a}`)} cancelLabel={t("financeShipping.import.cancel")} loading={busy} size="sm">
                            {t(`financeShipping.action.${a}`)}
                          </ConfirmSubmitButton>
                        ) : (
                          <Button key={a} type="submit" name="action" value={a} size="sm" loading={busy}>
                            {t(`financeShipping.action.${a}`)}
                          </Button>
                        ),
                      )}
                    </Stack>
                  </Stack>
                </Form>
              );
            },
          },
        ]}
      />
    </Card>
  );
}

function History({ data, t, locale }: { data: Data; t: TFunction; locale: Locale }) {
  const rows = data.detail.history;
  return (
    <Card title={t("financeShipping.invoice.history")}>
      {rows.length === 0 ? (
        <Text tone="subdued">{t("financeShipping.invoice.historyEmpty")}</Text>
      ) : (
        <Stack gap={1}>
          {rows.map((h) => (
            <Text key={h.id} variant="body-sm">
              {`${formatDateTime(h.createdAt, locale)} · ${t(financeLabelKeys.changeAction(h.action as FinanceChangeAction))}${h.reason ? ` · ${h.reason}` : ""}`}
            </Text>
          ))}
        </Stack>
      )}
    </Card>
  );
}

function VoidCard({ data, t }: { data: Data; t: TFunction }) {
  const nav = useNavigation();
  const busy = nav.state === "submitting" && nav.formData?.get("intent") === "void";
  return (
    <Card title={t("financeShipping.invoice.void")}>
      <Form method="post" preventScrollReset>
        <input type="hidden" name="intent" value="void" />
        <input type="hidden" name="version" value={data.detail.invoice.version} />
        <Stack gap={2}>
          <TextField label={t("financeShipping.invoice.voidReason")} name="reason" required maxLength={300} autoComplete="off" />
          <div>
            <ConfirmSubmitButton variant="critical" title={t("financeShipping.invoice.voidConfirmTitle")} message={t("financeShipping.invoice.voidConfirm")} confirmLabel={t("financeShipping.invoice.void")} cancelLabel={t("financeShipping.import.cancel")} loading={busy}>
              {t("financeShipping.invoice.void")}
            </ConfirmSubmitButton>
          </div>
        </Stack>
      </Form>
    </Card>
  );
}

export { RouteErrorBoundary as ErrorBoundary } from "~/components/route-error";
