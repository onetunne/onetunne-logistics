/**
 * «Налаштування» → «Сповіщення»: пороги контролю доставки (центр «Проблеми» і сповіщення власнику в Telegram) та
 * винятки для країни й/або перевізника. Змінює лише власник (settings.manage перевіряє сервер); працівник бачить
 * значення без кнопки збереження.
 *
 * Винятки: рядки додаються й видаляються на сторінці; помилки з сервера прив'язуються до рядків у момент відповіді й
 * далі рухаються разом із рядком (як таблиця курсів). Після успішного збереження форма перемальовується з новими
 * значеннями (key = версія).
 */
import { useRef, useState } from "react";
import { Form } from "react-router";
import { ActionBanner, type ActionResult } from "~/components/action-banner";
import { useLocale, useT } from "~/i18n";
import { countryName } from "~/lib/format";
import { THRESHOLD_KEYS, type ThresholdKey } from "~/modules/monitoring/thresholds";
import {
  monitoringFieldErrorText,
  OVERRIDE_INPUT,
  type MonitoringSettingsView,
  type OverrideField,
} from "~/modules/monitoring/settings-form";
import type { MonitoringOverride } from "~/modules/settings/schema";
import { Banner, Button, Card, Checkbox, Divider, FormLayout, Grid, Select, Stack, Text, TextField } from "~/ui";

export interface MonitoringSettingsProps {
  view: MonitoringSettingsView;
  result: ActionResult | undefined;
  pending: boolean;
}

type RowValues = Record<OverrideField, string>;
interface Row extends RowValues {
  id: number;
}
type RowErrors = Record<number, Partial<Record<OverrideField, string>>>;

const UNIT_KEY: Readonly<Record<ThresholdKey, "h" | "d">> = {
  noWaybillHours: "h",
  notHandedOverHours: "h",
  customsDays: "d",
  staleDays: "d",
  deliveryDays: "d",
};

function rowValues(o: MonitoringOverride): RowValues {
  const n = (v: number | null) => (v === null ? "" : String(v));
  return {
    countryCode: o.countryCode,
    carrierCode: o.carrierCode,
    noWaybillHours: n(o.noWaybillHours),
    notHandedOverHours: n(o.notHandedOverHours),
    customsDays: n(o.customsDays),
    staleDays: n(o.staleDays),
    deliveryDays: n(o.deliveryDays),
  };
}

const EMPTY_ROW: RowValues = {
  countryCode: "",
  carrierCode: "",
  noWaybillHours: "",
  notHandedOverHours: "",
  customsDays: "",
  staleDays: "",
  deliveryDays: "",
};

/** Помилки відповіді (`overrides.<рядок форми>.<поле>`) → id рядків, як вони стоять зараз. */
function errorsByRowId(rows: readonly Row[], errors: Record<string, string>): RowErrors {
  const out: RowErrors = {};
  for (const [path, message] of Object.entries(errors)) {
    const m = /^overrides\.(\d+)\.(\w+)$/.exec(path);
    const row = m ? rows[Number(m[1])] : undefined;
    if (!m || !row || !(m[2]! in OVERRIDE_INPUT)) continue;
    (out[row.id] ??= {})[m[2] as OverrideField] = message;
  }
  return out;
}

export function MonitoringSettings({ view, result, pending }: MonitoringSettingsProps) {
  const t = useT();
  return (
    <Card title={t("monitoring.settings.title")} description={t("monitoring.settings.description")} id="monitoring-settings">
      <MonitoringForm key={view.version} view={view} result={result} pending={pending} />
    </Card>
  );
}

function MonitoringForm({ view, result, pending }: MonitoringSettingsProps) {
  const t = useT();
  const locale = useLocale();
  const { value, version, canManage: editable, limits } = view;
  const errors = result && !result.ok ? (result.fieldErrors ?? {}) : {};
  const fieldError = (path: string): string | null => {
    const message = errors[path];
    if (!message) return null;
    const text = monitoringFieldErrorText(path, message);
    return t(text.key, text.params);
  };

  const nextId = useRef(0);
  const withId = (values: RowValues): Row => ({ ...values, id: nextId.current++ });
  const [rows, setRows] = useState<Row[]>(() => value.overrides.map((o) => withId(rowValues(o))));
  const [rowErrors, setRowErrors] = useState<RowErrors>(() => errorsByRowId(rows, errors));
  const [seenResult, setSeenResult] = useState(result);
  if (result !== seenResult) {
    setSeenResult(result);
    setRowErrors(errorsByRowId(rows, errors));
  }
  const rowError = (row: Row, field: OverrideField): string | null => {
    const message = rowErrors[row.id]?.[field];
    if (!message) return null;
    const text = monitoringFieldErrorText(`overrides.0.${field}`, message);
    return t(text.key, text.params);
  };
  const clearError = (id: number, field: OverrideField) => {
    if (!rowErrors[id]?.[field]) return;
    setRowErrors((all) => ({ ...all, [id]: { ...all[id], [field]: undefined } }));
  };
  const add = () => setRows((r) => (r.length >= view.maxOverrides ? r : [...r, withId(EMPTY_ROW)]));
  const remove = (id: number) => {
    setRows((r) => r.filter((row) => row.id !== id));
    setRowErrors(({ [id]: _removed, ...rest }) => rest);
  };
  const tooMany = errors.overrides !== undefined;

  const unit = (key: ThresholdKey) => t(UNIT_KEY[key] === "h" ? "monitoring.settings.unit.hours" : "monitoring.settings.unit.days");
  const thresholdField = (key: ThresholdKey, optional: boolean) => (
    <TextField
      key={key}
      label={t(`monitoring.settings.field.${key}`)}
      name={key}
      type="number"
      inputMode="numeric"
      min={limits[key].min}
      max={limits[key].max}
      step={1}
      defaultValue={value[key] ?? ""}
      suffix={unit(key)}
      helpText={optional ? t("monitoring.settings.help.deliveryDays") : t(`monitoring.settings.help.${key}`)}
      error={fieldError(key)}
      disabled={!editable}
      required={!optional}
    />
  );
  const carrierOptions = [
    { value: "", label: t("monitoring.settings.override.anyCarrier") },
    ...view.carriers.map((c) => ({ value: c.code, label: c.name })),
  ];

  return (
    <Form method="post" data-testid="monitoring-settings-form">
      <input type="hidden" name="intent" value="saveMonitoring" />
      <input type="hidden" name="expectedVersion" value={version} />
      <Stack gap={4}>
        <ActionBanner data={result} />
        {!value.enabled ? <Banner tone="warning">{t("monitoring.settings.disabledBanner")}</Banner> : null}
        <Checkbox
          label={t("monitoring.settings.enabled")}
          name="enabled"
          defaultChecked={value.enabled}
          helpText={t("monitoring.settings.enabledHelp")}
          error={fieldError("enabled")}
          disabled={!editable}
        />
        <FormLayout columns={2}>
          {THRESHOLD_KEYS.map((key) => thresholdField(key, key === "deliveryDays"))}
          <TextField
            label={t("monitoring.settings.field.renotifyHours")}
            name="renotifyHours"
            type="number"
            inputMode="numeric"
            min={view.renotifyLimits.min}
            max={view.renotifyLimits.max}
            step={1}
            defaultValue={value.renotifyHours}
            suffix={t("monitoring.settings.unit.hours")}
            helpText={t("monitoring.settings.help.renotifyHours")}
            error={fieldError("renotifyHours")}
            disabled={!editable}
            required
          />
          <Checkbox
            label={t("monitoring.settings.dailyReport")}
            name="dailyReport"
            defaultChecked={value.dailyReport}
            helpText={t("monitoring.settings.dailyReportHelp")}
            error={fieldError("dailyReport")}
            disabled={!editable}
          />
        </FormLayout>

        <Stack gap={3}>
          <Stack gap={1}>
            <Text as="h3" variant="heading-sm">
              {t("monitoring.settings.overrides.title")}
            </Text>
            <Text variant="body-sm" tone="subdued">
              {t("monitoring.settings.overrides.help")}
            </Text>
          </Stack>
          {tooMany ? <Banner tone="critical">{fieldError("overrides")}</Banner> : null}
          {rows.length === 0 ? (
            <Text variant="body-sm" tone="subdued">
              {t("monitoring.settings.overrides.empty")}
            </Text>
          ) : null}
          {rows.map((row, i) => (
            <div key={row.id} role="group" aria-label={t("monitoring.settings.override.rowLabel", { n: i + 1 })}>
              <Stack gap={3}>
                <Divider />
                <Text variant="body-sm" weight="semibold">
                  {t("monitoring.settings.override.rowLabel", { n: i + 1 })}
                </Text>
                <Grid columns={{ xs: 1, md: 2 }} gap={3}>
                  <TextField
                    id={`ovCountry-${row.id}`}
                    label={t("monitoring.settings.override.country")}
                    name={OVERRIDE_INPUT.countryCode}
                    defaultValue={row.countryCode}
                    onChange={() => clearError(row.id, "countryCode")}
                    maxLength={2}
                    autoComplete="off"
                    autoCapitalize="characters"
                    spellCheck={false}
                    placeholder="DE"
                    helpText={
                      row.countryCode
                        ? countryName(row.countryCode, locale)
                        : t("monitoring.settings.override.countryHelp")
                    }
                    error={rowError(row, "countryCode")}
                    disabled={!editable}
                  />
                  <Select
                    id={`ovCarrier-${row.id}`}
                    label={t("monitoring.settings.override.carrier")}
                    name={OVERRIDE_INPUT.carrierCode}
                    options={carrierOptions}
                    defaultValue={row.carrierCode}
                    onChange={() => clearError(row.id, "carrierCode")}
                    error={rowError(row, "carrierCode")}
                    disabled={!editable}
                  />
                </Grid>
                <Grid columns={{ xs: 2, md: 3, lg: 5 }} gap={3}>
                  {THRESHOLD_KEYS.map((key) => (
                    <TextField
                      key={key}
                      id={`ov-${key}-${row.id}`}
                      label={t(`monitoring.settings.short.${key}`)}
                      name={OVERRIDE_INPUT[key]}
                      type="number"
                      inputMode="numeric"
                      min={limits[key].min}
                      max={limits[key].max}
                      step={1}
                      defaultValue={row[key]}
                      onChange={() => clearError(row.id, key)}
                      suffix={unit(key)}
                      placeholder={t("monitoring.settings.override.inherit")}
                      error={rowError(row, key)}
                      disabled={!editable}
                    />
                  ))}
                </Grid>
                {editable ? (
                  <Stack direction="horizontal" justify="end">
                    <Button onClick={() => remove(row.id)} aria-label={t("monitoring.settings.override.removeLabel", { n: i + 1 })}>
                      {t("monitoring.settings.override.remove")}
                    </Button>
                  </Stack>
                ) : null}
              </Stack>
            </div>
          ))}
          {editable ? (
            <Stack direction="horizontal" gap={3} align="center">
              <Button onClick={add} disabled={rows.length >= view.maxOverrides}>
                {t("monitoring.settings.override.add")}
              </Button>
              <Text variant="caption" tone="subdued">
                {t("monitoring.settings.override.limit", { max: view.maxOverrides })}
              </Text>
            </Stack>
          ) : null}
        </Stack>

        <Stack direction="horizontal" gap={3} align="center" justify="between">
          {editable ? (
            <Button type="submit" variant="primary" loading={pending}>
              {t("common.save")}
            </Button>
          ) : (
            <Text variant="body-sm" tone="subdued">
              {t("settings.ownerOnly")}
            </Text>
          )}
          {version > 0 ? (
            <Text variant="caption" tone="subdued">
              {t("settings.version", { version })}
            </Text>
          ) : null}
        </Stack>
      </Stack>
    </Form>
  );
}
