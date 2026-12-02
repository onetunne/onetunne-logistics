/**
 * Етап 6, WP10: «Фінанси → Налаштування» (docs/stage6-design.md §5.2, §18.2) — маршрут …/finance/settings.
 * Доступ (§14.2): loader — finance.view + роль owner (інакше 403 без переадресації), action — finance.manage + роль owner
 * (Origin сторінок перевіряє React Router). Кожен сервіс ще раз перевіряє requireFinance.
 *
 * Усі поля zod-схеми `finance`: валюти (звітності, показу, оцінки — заблокована після першої оцінки), курси (вимикач НБУ,
 * розклад, запасний курс, політика дати курсу D-25), ПДВ, тестові замовлення (з попередженням), пороги розбіжностей
 * доставки, прогноз доставки (історія, мінімум накладних, таблиця за країнами), партнери за замовчуванням, знімки за
 * розкладом. Збереження — saveFinanceSettings ядра (версія + settings_history + finance_change_log, оптимістична версія
 * форми); вимикач НБУ — setNbuEnabled WP1 (у демо відмова; увімкнення ставить ланцюжок НБУ). Історія змін — нижче.
 * Зміна валюти звітності НЕ переписує знімків закритих місяців: вони лишаються у своїх валютах; для валюти без
 * остаточного знімка звіт закритого місяця — «Живий перерахунок, не знімок».
 */
import { Form, useActionData, useLoaderData, useNavigation, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import { ActionBanner, type ActionResult } from "~/components/action-banner";
import { FinanceTabs } from "~/components/finance/finance-tabs";
import { FX_RATE_DATE_POLICIES, QUICK_CURRENCIES } from "~/domain/finance";
import { useLocale, useT, type TFunction } from "~/i18n";
import { formatDateTime, formatPercent } from "~/lib/format";
import { requireFinanceOr403 } from "~/modules/finance/core/access.server";
import { listFinanceChanges } from "~/modules/finance/core/change-log.server";
import { financeLabelKeys } from "~/modules/finance/core/labels";
import { getFinanceSettings, isValuationCurrencyLocked, saveFinanceSettings } from "~/modules/finance/core/settings.server";
import { BY_COUNTRY_EXTRA_ROWS, changedSettingKeys, isFinanceSettingsField, parseFinanceSettingsForm, settingsChangeLines, settingsFieldErrors, type SettingsChangeValue } from "~/modules/finance-reports/settings-form";
import { listRateCurrencies } from "~/modules/fx/queries.server";
import { setNbuEnabled } from "~/modules/fx/nbu-fetch.server";
import { maskFreeTextNote } from "~/modules/privacy/notes";
import type { FinanceSettingsField } from "~/modules/settings/schema";
import { getRequestContext } from "~/server/context.server";
import { formString, toActionError } from "~/server/http.server";
import { Badge, Banner, Button, Card, Checkbox, DataTable, EmptyState, FormLayout, Page, Select, Stack, Text, TextField } from "~/ui";

export async function loader({ request }: LoaderFunctionArgs) {
  const ctx = await getRequestContext(request);
  requireFinanceOr403(ctx, "view");
  const [{ value, version }, locked, rateCurrencies, history] = await Promise.all([
    getFinanceSettings(ctx),
    isValuationCurrencyLocked(ctx.db),
    listRateCurrencies(ctx),
    listFinanceChanges(ctx, { entityType: "settings_finance", limit: 50 }),
  ]);
  const currencies = [...new Set([...QUICK_CURRENCIES, ...rateCurrencies, value.reportingCurrency, ...value.displayCurrencies, value.valuationCurrency, value.shippingVariance.currency])]
    .filter((c) => /^[A-Z]{3}$/.test(c))
    .sort((a, b) => (a === "UAH" ? -1 : b === "UAH" ? 1 : a.localeCompare(b)));
  return {
    demo: ctx.mode === "demo",
    settings: value,
    version,
    valuationLocked: locked,
    currencies,
    history: history.map((h) => ({
      id: h.id,
      createdAt: h.createdAt.toISOString(),
      actorRole: h.actorRole,
      reason: h.reason,
      settingsVersion: typeof (h.after as { settingsVersion?: unknown } | null)?.settingsVersion === "number" ? ((h.after as { settingsVersion: number }).settingsVersion) : null,
      before: ((h.before as { settings?: Record<string, unknown> } | null)?.settings ?? {}) as Record<string, unknown>,
      after: ((h.after as { settings?: Record<string, unknown> } | null)?.settings ?? {}) as Record<string, unknown>,
    })),
  };
}

type SettingsActionResult = ActionResult & { fieldErrors?: Record<string, string> };

export async function action({ request }: ActionFunctionArgs): Promise<SettingsActionResult> {
  const ctx = await getRequestContext(request);
  requireFinanceOr403(ctx, "manage");
  try {
    const form = await request.formData();
    if (formString(form, "intent") !== "save") return { ok: false, error: "error.generic" };
    const rawVersion = formString(form, "expectedVersion");
    let expectedVersion = /^\d{1,9}$/.test(rawVersion) ? Number(rawVersion) : undefined;
    const { value: current } = await getFinanceSettings(ctx);
    const parsed = parseFinanceSettingsForm(form, current);
    const reason = maskFreeTextNote(parsed.reason, 300);
    const extra: string[] = [];
    if (parsed.nbuEnabled !== current.fx.nbuEnabled) {
      // Вимикач НБУ — сервіс WP1 (відмова в демо; увімкнення ставить ланцюжок отримання курсів).
      const r = await setNbuEnabled(ctx, { enabled: parsed.nbuEnabled, reason, ...(expectedVersion !== undefined ? { expectedVersion } : {}) });
      if (!r.ok || r.version === null) return { ok: false, error: "financeReports.settings.error.save" };
      expectedVersion = r.version;
      extra.push(parsed.nbuEnabled ? "financeReports.settings.nbuOn" : "financeReports.settings.nbuOff");
    }
    const { value: latest } = await getFinanceSettings(ctx);
    const candidate = { ...parsed.value, fx: { ...parsed.value.fx, nbuEnabled: latest.fx.nbuEnabled } };
    const changed = changedSettingKeys(latest, candidate);
    if (changed.length === 0) {
      return extra.length ? { ok: true, message: "financeReports.settings.saved", params: { n: 1 }, extra } : { ok: true, tone: "info", message: "financeReports.settings.unchanged" };
    }
    const result = await saveFinanceSettings(ctx, candidate, { reason, ...(expectedVersion !== undefined ? { expectedVersion } : {}) });
    if (!result.ok) return { ok: false, error: "financeReports.settings.error.fields", fieldErrors: settingsFieldErrors(result.fieldErrors) };
    if (changed.includes("reportingCurrency")) extra.push("financeReports.settings.reportingChanged");
    return { ok: true, message: "financeReports.settings.saved", params: { n: changed.length }, extra };
  } catch (e) {
    return toActionError(e);
  }
}

// ---------------------------------------------------------------------------------------------------------------

type Data = ReturnType<typeof useLoaderData<typeof loader>>;

const CSS = `
.ot-fs-grid{display:grid;gap:var(--ot-space-3);grid-template-columns:minmax(0,1fr)}
@media (min-width:768px){.ot-fs-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (min-width:1024px){.ot-fs-grid--3{grid-template-columns:repeat(3,minmax(0,1fr))}}
.ot-fs-grid > *{min-width:0}
.ot-fs-fieldset{border:1px solid var(--ot-color-border);border-radius:8px;padding:var(--ot-space-3);margin:0;min-width:0;display:grid;gap:var(--ot-space-2)}
.ot-fs-fieldset > legend{padding:0 var(--ot-space-1);font-weight:600}
.ot-fs-checks{display:flex;flex-wrap:wrap;gap:var(--ot-space-2) var(--ot-space-4)}
.ot-fs-row{display:grid;gap:var(--ot-space-2);grid-template-columns:minmax(0,1fr) minmax(0,1.4fr) minmax(0,1fr);align-items:end}
.ot-fs-change{overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.ot-fs-actions{display:flex;flex-wrap:wrap;gap:var(--ot-space-3);align-items:center}
`;

function F({ field, t }: { field: FinanceSettingsField; t: TFunction }) {
  return <>{t(financeLabelKeys.settingLabel(field))}</>;
}

export default function FinanceSettingsPage() {
  const d = useLoaderData<typeof loader>();
  const a = useActionData<typeof action>();
  const t = useT();
  const locale = useLocale();
  const nav = useNavigation();
  const s = d.settings;
  const err = (name: string) => (a && !a.ok && a.fieldErrors?.[name] ? t(a.fieldErrors[name]!) : null);
  const label = (f: FinanceSettingsField) => t(financeLabelKeys.settingLabel(f));
  const help = (f: FinanceSettingsField) => t(financeLabelKeys.settingHelp(f));
  const currencyOptions = d.currencies.map((c) => ({ value: c, label: c }));
  const extraDisplay = s.displayCurrencies.filter((c) => !(QUICK_CURRENCIES as readonly string[]).includes(c)).join(", ");
  const rows = [...s.shippingForecast.byCountry, ...Array.from({ length: BY_COUNTRY_EXTRA_ROWS }, () => ({ country: "", amount: "", currency: s.reportingCurrency }))];
  return (
    <Page title={t(financeLabelKeys.tab("settings"))} subtitle={t("financeReports.settings.subtitle")}>
      <style data-ot-fs="" dangerouslySetInnerHTML={{ __html: CSS }} />
      <Stack gap={4}>
        <FinanceTabs current="settings" />
        {d.demo ? <Banner tone="info">{t(financeLabelKeys.notice("demo"))}</Banner> : null}
        <ActionBanner data={a} />
        {s.includeTestOrders ? <Banner tone="warning">{t(financeLabelKeys.notice("testOrdersIncluded"))}</Banner> : null}
        <Form method="post" data-testid="finance-settings-form">
          <input type="hidden" name="intent" value="save" />
          <input type="hidden" name="expectedVersion" value={d.version} />
          <Stack gap={4}>
            <Card title={t("financeReports.settings.section.currencies")}>
              <Stack gap={3}>
                <div className="ot-fs-grid ot-fs-grid--3">
                  <Select id="fs-reporting" name="reportingCurrency" label={label("reportingCurrency")} helpText={help("reportingCurrency")} defaultValue={s.reportingCurrency} options={currencyOptions} error={err("reportingCurrency")} />
                  <Select
                    id="fs-valuation"
                    name="valuationCurrency"
                    label={label("valuationCurrency")}
                    helpText={d.valuationLocked ? t("financeReports.settings.valuationLocked") : help("valuationCurrency")}
                    defaultValue={s.valuationCurrency}
                    options={currencyOptions}
                    disabled={d.valuationLocked}
                    error={err("valuationCurrency")}
                  />
                  {d.valuationLocked ? <input type="hidden" name="valuationCurrency" value={s.valuationCurrency} /> : null}
                </div>
                <fieldset className="ot-fs-fieldset">
                  <legend>
                    <F field="displayCurrencies" t={t} />
                  </legend>
                  <Text variant="body-sm" tone="subdued">
                    {help("displayCurrencies")}
                  </Text>
                  <div className="ot-fs-checks">
                    {QUICK_CURRENCIES.map((c) => (
                      <Checkbox key={c} id={`fs-dc-${c}`} name="displayCurrencies" value={c} label={c} defaultChecked={s.displayCurrencies.includes(c)} />
                    ))}
                  </div>
                  <TextField id="fs-dc-extra" name="displayCurrenciesExtra" label={t("financeReports.settings.displayExtra")} helpText={t("financeReports.settings.displayExtraHelp")} defaultValue={extraDisplay} error={err("displayCurrencies")} />
                </fieldset>
                <Text variant="body-sm" tone="subdued">
                  {t("financeReports.settings.snapshotsNote")}
                </Text>
              </Stack>
            </Card>
            <Card title={t("financeReports.settings.section.fx")}>
              <Stack gap={3}>
                <Checkbox
                  id="fs-nbu"
                  name="fx.nbuEnabled"
                  label={label("fx.nbuEnabled")}
                  helpText={d.demo ? t("financeReports.settings.nbuDemo") : help("fx.nbuEnabled")}
                  defaultChecked={s.fx.nbuEnabled}
                  disabled={d.demo}
                />
                <Checkbox id="fs-auto" name="fx.autoFetch" label={label("fx.autoFetch")} helpText={help("fx.autoFetch")} defaultChecked={s.fx.autoFetch} />
                <div className="ot-fs-grid">
                  <TextField id="fs-fallback" name="fx.fallbackDays" type="number" min={0} max={31} label={label("fx.fallbackDays")} helpText={help("fx.fallbackDays")} defaultValue={s.fx.fallbackDays} error={err("fx.fallbackDays")} />
                  <Select
                    id="fs-policy"
                    name="fx.rateDatePolicy"
                    label={label("fx.rateDatePolicy")}
                    helpText={help("fx.rateDatePolicy")}
                    defaultValue={s.fx.rateDatePolicy}
                    options={FX_RATE_DATE_POLICIES.map((p) => ({ value: p, label: t(financeLabelKeys.rateDatePolicy(p)) }))}
                  />
                </div>
              </Stack>
            </Card>
            <Card title={t("financeReports.settings.section.accounting")}>
              <Stack gap={3}>
                <Checkbox id="fs-vat" name="vatPayer" label={label("vatPayer")} helpText={help("vatPayer")} defaultChecked={s.vatPayer} />
                <Checkbox id="fs-test" name="includeTestOrders" label={label("includeTestOrders")} helpText={help("includeTestOrders")} defaultChecked={s.includeTestOrders} />
                <Checkbox id="fs-snapshots" name="reports.scheduledSnapshots" label={label("reports.scheduledSnapshots")} helpText={help("reports.scheduledSnapshots")} defaultChecked={s.reports.scheduledSnapshots} />
              </Stack>
            </Card>
            <Card title={t("financeReports.settings.section.shippingVariance")}>
              <div className="ot-fs-grid ot-fs-grid--3">
                <TextField id="fs-sv-pct" name="shippingVariance.percent" type="number" min={0} max={1000} label={label("shippingVariance.percent")} helpText={help("shippingVariance.percent")} defaultValue={s.shippingVariance.percent} error={err("shippingVariance.percent")} />
                <TextField id="fs-sv-min" name="shippingVariance.minAmount" inputMode="decimal" label={label("shippingVariance.minAmount")} helpText={help("shippingVariance.minAmount")} defaultValue={s.shippingVariance.minAmount} error={err("shippingVariance.minAmount")} />
                <Select id="fs-sv-cur" name="shippingVariance.currency" label={label("shippingVariance.currency")} helpText={help("shippingVariance.currency")} defaultValue={s.shippingVariance.currency} options={currencyOptions} error={err("shippingVariance.currency")} />
                <TextField id="fs-sv-wpct" name="shippingVariance.weightPercent" type="number" min={0} max={1000} label={label("shippingVariance.weightPercent")} helpText={help("shippingVariance.weightPercent")} defaultValue={s.shippingVariance.weightPercent} error={err("shippingVariance.weightPercent")} />
                <TextField id="fs-sv-wg" name="shippingVariance.weightMinGrams" type="number" min={0} max={100000} label={label("shippingVariance.weightMinGrams")} helpText={help("shippingVariance.weightMinGrams")} defaultValue={s.shippingVariance.weightMinGrams} error={err("shippingVariance.weightMinGrams")} />
                <TextField id="fs-sv-loss" name="shippingVariance.lossMinAmount" inputMode="decimal" label={label("shippingVariance.lossMinAmount")} helpText={help("shippingVariance.lossMinAmount")} defaultValue={s.shippingVariance.lossMinAmount} error={err("shippingVariance.lossMinAmount")} />
              </div>
            </Card>
            <Card title={t("financeReports.settings.section.shippingForecast")}>
              <Stack gap={3}>
                <div className="ot-fs-grid">
                  <TextField id="fs-sf-days" name="shippingForecast.historyDays" type="number" min={7} max={730} label={label("shippingForecast.historyDays")} helpText={help("shippingForecast.historyDays")} defaultValue={s.shippingForecast.historyDays} error={err("shippingForecast.historyDays")} />
                  <TextField id="fs-sf-min" name="shippingForecast.minSamples" type="number" min={1} max={1000} label={label("shippingForecast.minSamples")} helpText={help("shippingForecast.minSamples")} defaultValue={s.shippingForecast.minSamples} error={err("shippingForecast.minSamples")} />
                </div>
                <fieldset className="ot-fs-fieldset" data-testid="settings-by-country">
                  <legend>
                    <F field="shippingForecast.byCountry" t={t} />
                  </legend>
                  <Text variant="body-sm" tone="subdued">
                    {help("shippingForecast.byCountry")} {t("financeReports.settings.byCountryHelp")}
                  </Text>
                  {err("shippingForecast.byCountry") ? <Banner tone="critical">{err("shippingForecast.byCountry")}</Banner> : null}
                  <Stack gap={2}>
                    {rows.map((r, i) => (
                      <div className="ot-fs-row" key={i}>
                        <TextField id={`fs-bc-${i}-c`} name={`byCountry.${i}.country`} label={t("financeReports.settings.country")} defaultValue={r.country} maxLength={2} placeholder="DE" error={err(`byCountry.${i}.country`)} />
                        <TextField id={`fs-bc-${i}-a`} name={`byCountry.${i}.amount`} inputMode="decimal" label={t("financeReports.settings.amount")} defaultValue={r.amount} error={err(`byCountry.${i}.amount`)} />
                        <Select id={`fs-bc-${i}-cur`} name={`byCountry.${i}.currency`} label={t("financeReports.settings.currency")} defaultValue={r.currency} options={currencyOptions} />
                      </div>
                    ))}
                  </Stack>
                </fieldset>
              </Stack>
            </Card>
            <Card title={t("financeReports.settings.section.partners")}>
              <div className="ot-fs-grid">
                <TextField
                  id="fs-p-rate"
                  name="partners.defaultRateBp"
                  type="number"
                  min={0}
                  max={10000}
                  label={label("partners.defaultRateBp")}
                  helpText={`${help("partners.defaultRateBp")} ${t("financeReports.settings.rateNow", { pct: formatPercent((s.partners.defaultRateBp / 100).toFixed(2), locale) })}`}
                  defaultValue={s.partners.defaultRateBp}
                  error={err("partners.defaultRateBp")}
                />
                <TextField id="fs-p-hold" name="partners.holdDays" type="number" min={0} max={365} label={label("partners.holdDays")} helpText={help("partners.holdDays")} defaultValue={s.partners.holdDays} error={err("partners.holdDays")} />
              </div>
            </Card>
            <Card>
              <FormLayout>
                <TextField id="fs-reason" name="reason" label={t("financeReports.settings.reason")} helpText={t("financeReports.settings.reasonHelp")} maxLength={300} />
                <div className="ot-fs-actions">
                  <Button type="submit" variant="primary" data-testid="finance-settings-save" disabled={nav.state === "submitting"}>
                    {t("financeReports.settings.save")}
                  </Button>
                  <Badge tone="neutral">{t("financeReports.settings.version", { version: d.version })}</Badge>
                </div>
              </FormLayout>
            </Card>
          </Stack>
        </Form>
        <Card title={t("financeReports.settings.historyTitle")} padded={false}>
          <div data-testid="finance-settings-history">
            <DataTable
              caption={t("financeReports.settings.historyTitle")}
              rows={d.history}
              rowKey={(r) => String(r.id)}
              emptyState={<EmptyState title={t("financeReports.settings.historyEmpty")} />}
              columns={[
                { key: "at", header: t("financeReports.history.at"), primary: true, render: (r) => formatDateTime(r.createdAt, locale) },
                { key: "version", header: t("financeReports.settings.versionColumn"), align: "end", render: (r) => (r.settingsVersion === null ? "—" : String(r.settingsVersion)) },
                {
                  key: "change",
                  header: t("financeReports.history.change"),
                  render: (r) => <SettingsChange before={r.before} after={r.after} t={t} />,
                },
                { key: "reason", header: t("financeReports.history.reason"), render: (r) => r.reason ?? "—" },
              ]}
            />
          </div>
        </Card>
      </Stack>
    </Page>
  );
}

function SettingsChange({ before, after, t }: { before: Record<string, unknown>; after: Record<string, unknown>; t: TFunction }) {
  const lines = settingsChangeLines(before, after);
  if (lines.length === 0) return <>—</>;
  const v = (x: SettingsChangeValue) => (x.kind === "none" ? "—" : x.kind === "bool" ? t(x.value ? "common.yes" : "common.no") : x.value);
  return (
    <ul className="ot-fr-list" style={{ listStyle: "none", margin: 0, padding: 0 }}>
      {lines.map((l) => (
        <li key={l.field} className="ot-fs-change">
          <Text as="span" weight="semibold">
            {isFinanceSettingsField(l.field) ? t(financeLabelKeys.settingLabel(l.field)) : t(`financeReports.settings.key.${l.field.split(".")[0]}`)}
          </Text>
          : {v(l.before)} → {v(l.after)}
        </li>
      ))}
    </ul>
  );
}

export { RouteErrorBoundary as ErrorBoundary } from "~/components/route-error";
