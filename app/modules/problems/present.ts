/**
 * Подання проблеми людською мовою — ЧИСТИЙ модуль (сторінка «Проблеми», бот, сповіщення): параметри пояснення
 * (issue.<код>.help), коротка причина зі значеннями («на митниці 5 дн. (поріг 3)»), назви інтеграцій і перевізників.
 * Без персональних даних: лише коди, кількості, тривалості, дати подій інтеграцій (за Києвом).
 */
import { hasKey, type Locale, type TFunction, type TranslateParams } from "~/i18n";
import { localizeParams } from "~/i18n/localize";
import { formatDateTime } from "~/lib/format";
import { INTEGRATION_WINDOW_HOURS, unitOfCode, type MonitoredIntegration } from "~/modules/monitoring/codes";

export interface PresentableIssue {
  code: string;
  params: Record<string, string | number>;
  /** INTEGRATION_ERROR: інтеграція (з fingerprint). */
  integration?: MonitoredIntegration | null;
}

export function integrationLabel(t: TFunction, integration: MonitoredIntegration | null | undefined): string {
  return integration ? t(`monitoring.integration.${integration}`) : "—";
}

/** Назва перевізника: переклад waybills.carrierName.<код>, назва адаптера, інакше сам код. */
export function carrierText(t: TFunction, code: string | null | undefined, displayName?: string | null): string {
  if (!code) return "—";
  const key = `waybills.carrierName.${code}`;
  if (hasKey(key)) return t(key);
  return displayName?.trim() || code;
}

/** Значення умови контролю і поріг (год / дн. / кількість збоїв) з params проблеми; null — не застосовується. */
export function monitorValueOf(issue: PresentableIssue): { value: number | null; threshold: number | null } {
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  if (issue.code === "INTEGRATION_ERROR") return { value: num(issue.params.count), threshold: num(issue.params.threshold) };
  const unit = unitOfCode(issue.code);
  if (!unit) return { value: null, threshold: null };
  return { value: num(unit === "h" ? issue.params.hours : issue.params.days), threshold: num(issue.params.threshold) };
}

/** Параметри пояснення issue.<код>.help (інтеграція, перевізник, дата останнього збою — людською мовою). */
export function problemHelpParams(issue: PresentableIssue, t: TFunction, locale: Locale, carrierName?: (code: string) => string | null): TranslateParams {
  const out: TranslateParams = { ...(localizeParams(issue.params, t, locale) ?? {}) };
  if (issue.code === "INTEGRATION_ERROR") {
    out.integration = integrationLabel(t, issue.integration);
    const lastAt = issue.params.lastAt;
    out.lastAt = typeof lastAt === "string" ? formatDateTime(lastAt, locale) : "—";
    if (out.hours === undefined) out.hours = INTEGRATION_WINDOW_HOURS;
  }
  if (["DELIVERY_REFUSED", "PARCEL_RETURNING", "PARCEL_LOST"].includes(issue.code)) {
    const code = typeof issue.params.carrier === "string" ? issue.params.carrier : null;
    out.carrier = carrierText(t, code, code ? (carrierName?.(code) ?? null) : null);
  }
  return out;
}

/**
 * Коротка причина зі значеннями (рядок списку, сповіщення): «на митниці 5 дн. (поріг 3)», «Shopify: 4 збої за 6 год».
 * Для кодів без значень — null (досить назви проблеми).
 */
export function problemReason(issue: PresentableIssue, t: TFunction): string | null {
  const { value, threshold } = monitorValueOf(issue);
  if (value === null) return null;
  const key = `monitoring.reason.${issue.code}`;
  if (!hasKey(key)) return null;
  return t(key, {
    value,
    threshold: threshold ?? "—",
    integration: integrationLabel(t, issue.integration),
    hours: INTEGRATION_WINDOW_HOURS,
  });
}
