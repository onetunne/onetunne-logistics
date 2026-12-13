/**
 * Зведення проблем власнику (problem_alert) і щоденний короткий звіт (daily_ops_report) — ЧИСТІ функції: payload →
 * HTML і кнопки мовою власника. Без персональних даних і сум: номер замовлення, країна, коди проблем (людською мовою),
 * пріоритет, тривалості й пороги, кількості.
 *
 * Початкова реалізація (WP0) — простий перелік; групування за видом, пріоритети й кнопки фільтрів додає пакет контролю.
 */
import type { TFunction } from "~/i18n";
import type { Locale } from "~/i18n/types";
import { bold, esc } from "../render";
import type { DailyOpsReportPayload, ProblemAlertPayload } from "./payloads";
import type { RenderedNotification } from "./render";

export function renderProblemAlerts(t: TFunction, _locale: Locale, items: readonly ProblemAlertPayload[]): RenderedNotification {
  const lines = items.map((p) => {
    const title = t(`issue.${p.code}.title`);
    return p.orderNumber ? `• ${esc(p.orderNumber)} — ${esc(title)}` : `• ${esc(title)}`;
  });
  const title = items.length === 1 ? t("bot.notify.msg.problem_alert.one") : t("bot.notify.msg.problem_alert.many", { count: items.length });
  return { html: [bold(title), ...lines].join("\n") };
}

export function renderDailyOpsReport(t: TFunction, _locale: Locale, p: DailyOpsReportPayload): RenderedNotification {
  return {
    html: [
      bold(t("bot.monitoring.daily.title", { day: p.day })),
      t("bot.monitoring.daily.line.newPaid", { count: p.newPaid }),
      t("bot.monitoring.daily.line.noWaybill", { count: p.noWaybill }),
      t("bot.monitoring.daily.line.notHandedOver", { count: p.notHandedOver }),
      t("bot.monitoring.daily.line.inTransit", { count: p.inTransit }),
      t("bot.monitoring.daily.line.customs", { count: p.customs }),
      t("bot.monitoring.daily.line.delivered", { count: p.delivered }),
    ].join("\n"),
  };
}
