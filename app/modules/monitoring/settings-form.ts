/**
 * Форма порогів контролю («Налаштування» → «Сповіщення») — ЧИСТИЙ розбір полів у кандидата `monitoring` і коди помилок
 * полів. Остаточна перевірка — zod-схема monitoringSchema в updateSetting (settings.server.ts).
 *
 * Винятки — повторювані поля рядків (`ovCountry`, `ovCarrier`, `ov<Поріг>`; form.getAll — у порядку рядків форми).
 * Повністю порожній рядок пропускається (так рядок видаляється і без JavaScript). Рядок без країни й без перевізника,
 * але з порогами — помилка `scopeRequired` (він нічим не відрізнявся б від загальних порогів). Друга пара
 * «країна × перевізник» — помилка `duplicate` (у thresholds.ts діяв би лише перший). Помилки рядків — за індексом рядка
 * ФОРМИ (`overrides.<рядок форми>.<поле>`), а не за індексом у збереженому масиві.
 */
import { MONITORING_MAX_OVERRIDES, MONITORING_THRESHOLD_LIMITS, type MonitoringSettings } from "~/modules/settings/schema";
import { THRESHOLD_KEYS, type ThresholdKey } from "./thresholds";

export interface MonitoringFormLike {
  get(name: string): FormDataEntryValue | null;
  getAll(name: string): FormDataEntryValue[];
  has(name: string): boolean;
}

/** Межі «повторного сповіщення» (як у monitoringSchema.renotifyHours). */
export const RENOTIFY_LIMITS = { min: 1, max: 168 } as const;

/** Назви полів рядка винятку у формі. */
export const OVERRIDE_INPUT = {
  countryCode: "ovCountry",
  carrierCode: "ovCarrier",
  noWaybillHours: "ovNoWaybillHours",
  notHandedOverHours: "ovNotHandedOverHours",
  customsDays: "ovCustomsDays",
  staleDays: "ovStaleDays",
  deliveryDays: "ovDeliveryDays",
} as const satisfies Record<"countryCode" | "carrierCode" | ThresholdKey, string>;

export type OverrideField = keyof typeof OVERRIDE_INPUT;

/** Скільки рядків винятків читає форма (понад межу схеми — щоб схема відповіла зрозумілою помилкою «забагато»). */
const MAX_FORM_ROWS = MONITORING_MAX_OVERRIDES + 10;

const text = (v: FormDataEntryValue | null | undefined): string => (typeof v === "string" ? v.trim() : "");

/** Ціле з поля: лише цифри; інакше NaN (схема відхилить із шляхом поля — значення не «вигадується»). */
function intOf(raw: string): number {
  return /^\d{1,9}$/.test(raw) ? Number(raw) : Number.NaN;
}

/** Необов'язковий поріг: порожньо → null. */
function optionalIntOf(raw: string): number | null {
  return raw === "" ? null : intOf(raw);
}

export interface MonitoringCarrierOption {
  code: string;
  name: string;
}

/** Дані форми порогів (loader сторінки налаштувань). */
export interface MonitoringSettingsView {
  value: MonitoringSettings;
  version: number;
  canManage: boolean;
  /** Перевізники для винятків: зареєстровані + ті, що вже є у збережених винятках (назва — код). */
  carriers: MonitoringCarrierOption[];
  limits: typeof MONITORING_THRESHOLD_LIMITS;
  renotifyLimits: typeof RENOTIFY_LIMITS;
  maxOverrides: number;
}

export interface ParsedMonitoringForm {
  /** Кандидат для updateSetting (поля, яких форма не знає, — зі збереженого значення). */
  input: Record<string, unknown>;
  /** Індекс рядка форми для кожного збереженого винятку (порожні рядки пропущено). */
  formIndex: number[];
  /** Помилки, знайдені до схеми (scopeRequired, duplicate) — за рядком форми. */
  errors: Record<string, string>;
}

export function parseMonitoringForm(form: MonitoringFormLike, stored: MonitoringSettings): ParsedMonitoringForm {
  const column = (field: OverrideField) => form.getAll(OVERRIDE_INPUT[field]).slice(0, MAX_FORM_ROWS).map(text);
  const columns = Object.fromEntries((Object.keys(OVERRIDE_INPUT) as OverrideField[]).map((f) => [f, column(f)])) as Record<
    OverrideField,
    string[]
  >;
  const rowCount = Math.max(...Object.values(columns).map((c) => c.length), 0);
  const overrides: Array<Record<string, unknown>> = [];
  const formIndex: number[] = [];
  const errors: Record<string, string> = {};
  const seen = new Map<string, number>();
  for (let i = 0; i < rowCount; i++) {
    const cell = (f: OverrideField) => columns[f][i] ?? "";
    const countryCode = cell("countryCode").toUpperCase();
    const carrierCode = cell("carrierCode");
    const thresholds = Object.fromEntries(THRESHOLD_KEYS.map((k) => [k, optionalIntOf(cell(k))])) as Record<ThresholdKey, number | null>;
    const hasThreshold = THRESHOLD_KEYS.some((k) => cell(k) !== "");
    if (countryCode === "" && carrierCode === "" && !hasThreshold) continue;
    if (countryCode === "" && carrierCode === "") {
      errors[`overrides.${i}.countryCode`] = "scopeRequired";
      continue;
    }
    const pair = `${countryCode}|${carrierCode}`;
    if (seen.has(pair)) {
      errors[`overrides.${i}.countryCode`] = "duplicate";
      continue;
    }
    seen.set(pair, i);
    overrides.push({ countryCode, carrierCode, ...thresholds });
    formIndex.push(i);
  }

  const has = (name: string) => form.has(name);
  const input: Record<string, unknown> = {
    ...stored,
    enabled: has("enabled"),
    dailyReport: has("dailyReport"),
    noWaybillHours: intOf(text(form.get("noWaybillHours"))),
    notHandedOverHours: intOf(text(form.get("notHandedOverHours"))),
    customsDays: intOf(text(form.get("customsDays"))),
    staleDays: intOf(text(form.get("staleDays"))),
    deliveryDays: optionalIntOf(text(form.get("deliveryDays"))),
    renotifyHours: intOf(text(form.get("renotifyHours"))),
    overrides,
  };
  return { input, formIndex, errors };
}

/** Помилки схеми (`overrides.<індекс у масиві>.<поле>`) → індекс рядка форми. */
export function remapOverrideErrors(errors: Record<string, string>, formIndex: readonly number[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [path, message] of Object.entries(errors)) {
    const m = /^overrides\.(\d+)\.(.+)$/.exec(path);
    const row = m ? formIndex[Number(m[1])] : undefined;
    out[m && row !== undefined ? `overrides.${row}.${m[2]}` : path] = message;
  }
  return out;
}

export interface FieldErrorText {
  key: string;
  params?: Record<string, number>;
}

function rangeOf(field: string): { min: number; max: number } | null {
  if (field === "renotifyHours") return RENOTIFY_LIMITS;
  return field in MONITORING_THRESHOLD_LIMITS ? MONITORING_THRESHOLD_LIMITS[field as ThresholdKey] : null;
}

/** Ключ перекладу помилки поля форми (шлях — як у відповіді дії: поле або overrides.<рядок>.<поле>). */
export function monitoringFieldErrorText(path: string, message: string): FieldErrorText {
  const field = /^overrides\.\d+\.(.+)$/.exec(path)?.[1] ?? path;
  if (path === "overrides") return { key: "monitoring.settings.error.tooMany", params: { max: MONITORING_MAX_OVERRIDES } };
  if (field === "countryCode") {
    if (message === "duplicate") return { key: "monitoring.settings.error.duplicate" };
    if (message === "scopeRequired") return { key: "monitoring.settings.error.scopeRequired" };
    return { key: "monitoring.settings.error.country" };
  }
  if (field === "carrierCode") return { key: "monitoring.settings.error.carrier" };
  const range = rangeOf(field);
  if (range) return { key: "monitoring.settings.error.range", params: { min: range.min, max: range.max } };
  return { key: "monitoring.settings.error.invalid" };
}
