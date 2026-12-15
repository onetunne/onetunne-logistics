/**
 * Зведення проблем власнику (problem_alert) і щоденний короткий звіт (daily_ops_report) — ЧИСТІ функції: payload →
 * HTML і кнопки мовою власника. Без персональних даних і сум: номер замовлення, країна, коди проблем (людською мовою),
 * пріоритет, тривалості й пороги, кількості.
 *
 * Зведення: усі нові / погіршені / повторні проблеми проходу — одне повідомлення, від найвищого пріоритету; та сама
 * проблема кількома рядками черги (напр. «нова», а потім «погіршилась» до надсилання) — один рядок із найвищим рівнем,
 * а «знову працює» (збій інтеграції минув) — найновіший стан, тож перекриває інші рядки тієї ж проблеми. Рядки «знову
 * працює» — після відкритих (✅). Заголовок: лише збої інтеграцій — «Збій інтеграції»; збої разом із замовленнями —
 * «Проблеми: N»; лише відновлення — «Збій інтеграції минув»; інакше — «Проблемні замовлення».
 * Кнопки: «Відкрити проблеми» (pr:l:all:0), картки відкритих збоїв інтеграцій (pr:i:<проблема>) і картки кількох
 * замовлень (o:c:<id>; ≤ ALERT_ORDER_BUTTONS, по 3 в рядку).
 */
import { hasKey, type TFunction } from "~/i18n";
import { localizeCountry } from "~/i18n/localize";
import type { Locale } from "~/i18n/types";
import { formatDateTime, formatIsoDate, formatNumber } from "~/lib/format";
import { INTEGRATION_WINDOW_HOURS } from "~/modules/monitoring/codes";
import { encodeRoute, NS, VERBS } from "../callbacks";
import { bold, esc } from "../render";
import type { OutButton } from "../types";
import type { DailyOpsReportPayload, ProblemAlertPayload } from "./payloads";
import type { RenderedNotification } from "./render";

/** Рядків зведення в одному повідомленні; решта — «… та ще N». */
export const ALERT_MAX_LINES = 10;
/** Кнопок карток замовлень під зведенням (по ALERT_BUTTONS_PER_ROW у рядку). */
export const ALERT_ORDER_BUTTONS = 6;
export const ALERT_BUTTONS_PER_ROW = 3;

/** Позначка пріоритету (колір — лише як допомога; назва пріоритету — у центрі проблем). */
export const PRIORITY_ICONS: Readonly<Record<0 | 1 | 2 | 3, string>> = { 3: "🔴", 2: "🟠", 1: "🟡", 0: "⚪" };

const button = (text: string, callback: string): OutButton => ({ text, callback });

/** Кнопка «Відкрити проблеми» (усі відкриті, перша сторінка). */
export function problemsListButton(t: TFunction): OutButton {
  return button(t("monitoring.alert.button.list"), encodeRoute(NS.problems, VERBS.problems.list, "all", 0));
}

/** «Довго на митниці: 5 дн. (поріг 3)» — назва проблеми і, якщо є, значення з порогом. */
export function alertReasonText(t: TFunction, p: Pick<ProblemAlertPayload, "code" | "value" | "threshold" | "integration">): string {
  const title = hasKey(`issue.${p.code}.title`) ? t(`issue.${p.code}.title`) : p.code;
  const key = `monitoring.reason.${p.code}`;
  if (p.value === null || !hasKey(key)) return title;
  const integration = p.integration ? t(`monitoring.integration.${p.integration}`) : "—";
  return `${title}: ${t(key, { value: p.value, threshold: p.threshold ?? "—", integration, hours: INTEGRATION_WINDOW_HOURS })}`;
}

/**
 * Та сама проблема кількома рядками — один: «знову працює» (найновіший стан збою) або найвищий рівень, далі — найпізніший
 * рядок.
 */
function uniqueIssues(items: readonly ProblemAlertPayload[]): ProblemAlertPayload[] {
  const byIssue = new Map<string, ProblemAlertPayload>();
  for (const p of items) {
    const prev = byIssue.get(p.issueId);
    if (prev?.change === "resolved" && p.change !== "resolved") continue;
    if (!prev || p.change === "resolved" || p.level >= prev.level) byIssue.set(p.issueId, p);
  }
  return [...byIssue.values()];
}

/** Назва інтеграції збою (або назва проблеми, якщо інтеграцію не вказано). */
function integrationName(t: TFunction, p: ProblemAlertPayload): string {
  if (p.integration) return t(`monitoring.integration.${p.integration}`);
  return hasKey(`issue.${p.code}.title`) ? t(`issue.${p.code}.title`) : p.code;
}

/** Заголовок зведення: за відкритими рядками; лише відновлення — «збій минув». */
function alertTitle(t: TFunction, active: readonly ProblemAlertPayload[], resolved: readonly ProblemAlertPayload[]): string {
  if (active.length === 0) {
    return resolved.length === 1 ? t("bot.notify.msg.problem_alert.resolved.one") : t("bot.notify.msg.problem_alert.resolved.many", { count: resolved.length });
  }
  const integrations = active.filter((p) => p.code === "INTEGRATION_ERROR").length;
  if (integrations === active.length) {
    return integrations === 1 ? t("bot.notify.msg.problem_alert.integration.one") : t("bot.notify.msg.problem_alert.integration.many", { count: integrations });
  }
  if (integrations > 0) return t("bot.notify.msg.problem_alert.mixed", { count: active.length });
  return active.length === 1 ? t("bot.notify.msg.problem_alert.one") : t("bot.notify.msg.problem_alert.many", { count: active.length });
}

function alertLine(t: TFunction, locale: Locale, p: ProblemAlertPayload): string {
  if (p.change === "resolved") {
    if (p.code === "INTEGRATION_ERROR") return `✅ ${esc(t("monitoring.alert.recovered", { integration: integrationName(t, p), hours: INTEGRATION_WINDOW_HOURS }))}`;
    const where = [p.orderNumber, p.country ? localizeCountry(p.country, locale) : null].filter(Boolean).join(" · ");
    return `✅ ${esc(`${where ? `${where} — ` : ""}${alertReasonText(t, p)} · ${t("monitoring.alert.change.resolved")}`)}`;
  }
  const where = [p.orderNumber, p.country ? localizeCountry(p.country, locale) : null].filter(Boolean).join(" · ");
  const change = p.change === "new" ? "" : ` · ${t(`monitoring.alert.change.${p.change}`)}`;
  const head = where ? `${where} — ` : "";
  return `${PRIORITY_ICONS[p.priority]} ${esc(`${head}${alertReasonText(t, p)}${change}`)}`;
}

export function renderProblemAlerts(t: TFunction, locale: Locale, items: readonly ProblemAlertPayload[]): RenderedNotification {
  const list = uniqueIssues(items)
    .map((p, i) => ({ p, i }))
    .sort(
      (a, b) =>
        Number(a.p.change === "resolved") - Number(b.p.change === "resolved") || b.p.priority - a.p.priority || b.p.level - a.p.level || a.i - b.i,
    )
    .map(({ p }) => p);
  const active = list.filter((p) => p.change !== "resolved");
  const resolved = list.filter((p) => p.change === "resolved");
  const lines = list.map((p) => alertLine(t, locale, p));
  const shown = lines.slice(0, ALERT_MAX_LINES);
  if (lines.length > ALERT_MAX_LINES) shown.push(esc(t("bot.notify.msg.more", { count: lines.length - ALERT_MAX_LINES })));

  // Картки відкритих збоїв інтеграцій (без замовлення) — у центрі проблем бота.
  const integrationButtons = active
    .filter((p) => p.code === "INTEGRATION_ERROR" && !p.orderId)
    .slice(0, ALERT_BUTTONS_PER_ROW)
    .map((p) => button(`🔌 ${integrationName(t, p)}`, encodeRoute(NS.problems, VERBS.problems.issue, p.issueId)));
  const orderButtons: OutButton[] = [];
  const seen = new Set<string>();
  for (const p of active) {
    if (!p.orderId || seen.has(p.orderId) || orderButtons.length >= ALERT_ORDER_BUTTONS) continue;
    seen.add(p.orderId);
    orderButtons.push(button(p.orderNumber ? `📦 ${p.orderNumber}` : t("bot.notify.button.order"), encodeRoute(NS.orders, VERBS.orders.card, p.orderId)));
  }
  const rows: OutButton[][] = [[problemsListButton(t)]];
  if (integrationButtons.length > 0) rows.push(integrationButtons);
  for (let i = 0; i < orderButtons.length; i += ALERT_BUTTONS_PER_ROW) rows.push(orderButtons.slice(i, i + ALERT_BUTTONS_PER_ROW));
  const footer = active.length > 0 ? [`<i>${esc(t("monitoring.alert.footer"))}</i>`] : [];
  return { html: [bold(alertTitle(t, active, resolved)), ...shown, ...footer].join("\n"), buttons: rows };
}

export function renderDailyOpsReport(t: TFunction, locale: Locale, p: DailyOpsReportPayload): RenderedNotification {
  const n = (v: number) => formatNumber(v, locale);
  const problems = ([3, 2, 1, 0] as const)
    .map((k) => `${PRIORITY_ICONS[k]} ${n(p.problems[(["low", "normal", "high", "critical"] as const)[k]])}`)
    .join(" · ");
  const lines = [
    t("bot.monitoring.daily.line.newPaid", { count: n(p.newPaid) }),
    t("bot.monitoring.daily.line.packed", { count: n(p.packedToday) }),
    t("bot.monitoring.daily.line.delivered", { count: n(p.delivered) }),
    t("bot.monitoring.daily.line.returned", { count: n(p.returned) }),
    "",
    bold(t("bot.monitoring.daily.now")),
    t("bot.monitoring.daily.line.noWaybill", { count: n(p.noWaybill) }),
    t("bot.monitoring.daily.line.notHandedOver", { count: n(p.notHandedOver) }),
    t("bot.monitoring.daily.line.inTransit", { count: n(p.inTransit) }),
    t("bot.monitoring.daily.line.customs", { count: n(p.customs) }),
    // Повернення й непідтверджена доставка — лише у звітах, побудованих після оновлення (поля необов'язкові).
    ...(p.returning === undefined ? [] : [t("bot.monitoring.daily.line.returning", { count: n(p.returning) })]),
    ...(p.returnedAwaiting === undefined ? [] : [t("bot.monitoring.daily.line.returnedAwaiting", { count: n(p.returnedAwaiting) })]),
    ...(p.deliveryUnconfirmed === undefined ? [] : [t("bot.monitoring.daily.line.deliveryUnconfirmed", { count: n(p.deliveryUnconfirmed) })]),
    t("bot.monitoring.daily.line.problems", { list: problems }),
    t("bot.monitoring.daily.line.integrationErrors", { count: n(p.integrationErrors) }),
    // Поточні збої інтеграцій — рядок на кожен (лише якщо є).
    ...(p.outages ?? []).map((o) =>
      t("bot.monitoring.daily.line.outage", { integration: t(`monitoring.integration.${o.integration}`), since: formatDateTime(o.since, locale) }),
    ),
  ];
  return {
    html: [bold(t("bot.monitoring.daily.title", { day: formatIsoDate(p.day, locale) })), ...lines.map((l) => (l.startsWith("<b>") || l === "" ? l : esc(l)))].join("\n"),
    buttons: [[problemsListButton(t)]],
  };
}
