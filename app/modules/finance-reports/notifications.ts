/**
 * Етап 6, WP10: фінансовий звіт як сповіщення майбутнього бота (docs/stage6-design.md §13.3) — ЧИСТА функція; надсилання
 * немає (етап 8). Аудиторія — ЛИШЕ власник (`audience: "owner"`, `requiredPermission: "finance.view"`): відбір
 * одержувачів — recipientsFor (app/integrations/notifications/types.ts) перевіряє і роль, і дозвіл. Текст —
 * formatFinanceReportText (без даних покупців, імен партнерів і номерів накладних).
 */
import type { FinanceReportNotification } from "~/integrations/notifications/types";
import { makeT, type Locale } from "~/i18n";
import { formatFinanceReportText, reportPeriodTitle, type ReportTextInput } from "./report-text";

/** Сповіщення «Фінансовий звіт» (щоденний / тижневий / місячний) зі знімка. */
export function financeReportNotification(input: ReportTextInput, locale: Locale, link: string | null = null): FinanceReportNotification {
  const t = makeT(locale);
  return {
    category: "daily_report",
    severity: "info",
    audience: "owner",
    requiredPermission: "finance.view",
    title: t("financeCommands.report.notificationTitle", { period: reportPeriodTitle(input.kind, input.periodFrom, input.periodTo, locale) }),
    body: formatFinanceReportText(input, locale),
    link,
  };
}
