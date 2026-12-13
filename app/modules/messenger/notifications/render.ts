/**
 * Етап 8 (S8-3A): текст сповіщень (docs/stage8-design.md §5.6, §10) — ЧИСТА функція: вид рядка черги + payload (кілька
 * подій одного виду для одного одержувача, зібраних за один прохід відправника) → HTML і кнопки мовою одержувача.
 *
 * МАЄ: лише номер замовлення, країна (ISO-код і назва), коди проблем / статусів / видів (людською мовою), кількості,
 * назва й артикул позиції складу, номер партії, тип фонового завдання; суми — лише у видах власника (refund,
 * daily_finance_report). НІКОЛИ: ім'я, адреса, телефон, email, нотатка, вільний текст перевізника, номер накладної /
 * трек-номер, текст помилки — їх немає і в payload (payloads.ts).
 * Кілька подій одного виду → одне повідомлення-перелік (≤ RENDER_MAX_LINES рядків, далі «… та ще N»), щоб пачка подій
 * (масове створення накладних, перевізник недоступний) не ставала десятками повідомлень.
 */
import { hasKey, makeT, type TFunction } from "~/i18n";
import { localizeCountry } from "~/i18n/localize";
import type { Locale } from "~/i18n/types";
import { formatIsoDate, formatMoney, formatNumber } from "~/lib/format";
import type { ReportData } from "~/modules/finance/core/contracts";
import { formatFinanceReportText } from "~/modules/finance-reports/report-text";
import { FINANCE_JOB } from "~/modules/finance/jobs";
import { INVENTORY_SYNC_JOB } from "~/modules/inventory-sync/jobs";
import { DELAY_THRESHOLD_HOURS } from "~/modules/commands/limits";
import { JOB } from "~/modules/shopify-sync/jobs";
import { encodeRoute, isRouteArg, NS, VERBS } from "../callbacks";
import type { OutboxKind } from "../constants";
import { MESSENGER_JOB } from "../jobs";
import { bold, esc } from "../render";
import type { OutButton } from "../types";
import type {
  ActionResultPayload,
  AddressProblemPayload,
  DailyReportPayload,
  DeliveryDelayPayload,
  LinkEventPayload,
  LowStockPayload,
  NewOrderPayload,
  OutboxPayloads,
  ParcelReturnedPayload,
  ProductionReadyPayload,
  RefundPayload,
  SystemErrorPayload,
  WaybillErrorPayload,
  PickingCardPayload,
  ProblemAlertPayload,
  DailyOpsReportPayload,
} from "./payloads";
import { renderPickingCard } from "./render-picking";
import { renderDailyOpsReport, renderProblemAlerts } from "./render-monitoring";
import { kyivClock } from "./time";

/** Рядків переліку в одному повідомленні; решта — «… та ще N». */
export const RENDER_MAX_LINES = 10;
/** Запізнення щоденного звіту, після якого додається позначка «із запізненням» (Render Free «засинає», §10). */
export const DAILY_REPORT_LATE_MS = 3 * 60 * 60 * 1000;

/** Види, події яких об'єднуються в одне повідомлення для одержувача (щоденний звіт, результат і подія прив'язки — ні). */
export const GROUPABLE_KINDS: ReadonlySet<OutboxKind> = new Set<OutboxKind>([
  "new_order",
  "address_problem",
  "waybill_error",
  "delivery_delay",
  "parcel_returned",
  "low_stock",
  "production_ready",
  "refund",
  "system_error",
  // Зведення проблем: усі нові / погіршені / повторні проблеми проходу — одне повідомлення власнику.
  "problem_alert",
]);

export interface RenderContext {
  locale: Locale;
  /** Момент надсилання (позначка «із запізненням» щоденного звіту). */
  now: Date;
  /** link_event: збережені мітки прив'язок (id прив'язки → «@username» / ім'я з каналу) — без id чату. */
  linkLabels?: ReadonlyMap<string, string | null>;
}

export interface RenderedNotification {
  html: string;
  buttons?: OutButton[][];
  /**
   * Фото перед повідомленням (картка комплектації: фото товарів Shopify за https-адресою, Telegram завантажує сам).
   * Відправник надсилає їх ДО тексту; фото, яке канал не прийняв, не зупиняє повідомлення (текст надсилається завжди).
   */
  photos?: Array<{ url: string; caption: string }>;
}

const button = (text: string, callback: string): OutButton => ({ text, callback });

function countryText(code: string | null, locale: Locale): string {
  return code ? localizeCountry(code, locale) : "—";
}

/** Тип фонового завдання → назва зі сторінки «Синхронізація Shopify» (shopify.jobs.type.*); невідомий — сам код. */
const JOB_LABEL_REGISTRIES: ReadonlyArray<readonly [string, Readonly<Record<string, string>>]> = [
  ["", JOB],
  ["inventory.", INVENTORY_SYNC_JOB],
  ["finance.", FINANCE_JOB],
  ["messenger.", MESSENGER_JOB],
];

export function jobLabel(type: string, t: TFunction): string {
  for (const [prefix, registry] of JOB_LABEL_REGISTRIES) {
    const key = Object.entries(registry).find(([, value]) => value === type)?.[0];
    if (key && hasKey(`shopify.jobs.type.${prefix}${key}`)) return t(`shopify.jobs.type.${prefix}${key}`);
  }
  return type;
}

/** Заголовок: одна подія — однина; кілька — множина з кількістю. */
function header(t: TFunction, kind: OutboxKind, count: number): string {
  return count === 1 ? t(`bot.notify.msg.${kind}.one`) : t(`bot.notify.msg.${kind}.many`, { count });
}

/** Перелік рядків (звичайний текст → HTML) з межею RENDER_MAX_LINES. */
function listHtml(t: TFunction, lines: readonly string[]): string[] {
  const shown = lines.slice(0, RENDER_MAX_LINES).map((l) => `• ${esc(l)}`);
  if (lines.length > RENDER_MAX_LINES) shown.push(esc(t("bot.notify.msg.more", { count: lines.length - RENDER_MAX_LINES })));
  return shown;
}

function compose(title: string, body: readonly string[], footer?: string): string {
  return [bold(title), ...body, ...(footer ? [`<i>${esc(footer)}</i>`] : [])].join("\n");
}

function orderButton(t: TFunction, orderId: string): OutButton[][] {
  return [[button(t("bot.notify.button.order"), encodeRoute(NS.orders, VERBS.orders.card, orderId))]];
}

/** Рядки по замовленню: однакові замовлення в межах проходу — один рядок (у порядку першої появи). */
function uniqueBy<T>(items: readonly T[], key: (x: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const it of items) {
    const k = key(it);
    const g = groups.get(k);
    if (g) g.push(it);
    else groups.set(k, [it]);
  }
  return [...groups.values()];
}

function renderNewOrders(t: TFunction, locale: Locale, items: readonly NewOrderPayload[]): RenderedNotification {
  const lines = items.map((p) =>
    t(p.test ? "bot.notify.msg.new_order.lineTest" : "bot.notify.msg.new_order.line", {
      order: p.orderNumber,
      country: countryText(p.country, locale),
      items: p.items,
    }),
  );
  const only = items.length === 1 ? items[0]! : null;
  return {
    html: compose(header(t, "new_order", items.length), listHtml(t, lines)),
    buttons: only ? orderButton(t, only.orderId) : [[button(t("bot.notify.button.newOrders"), encodeRoute(NS.orders, VERBS.orders.newest))]],
  };
}

function renderAddressProblems(t: TFunction, locale: Locale, items: readonly AddressProblemPayload[]): RenderedNotification {
  const byOrder = uniqueBy(items, (p) => p.orderId);
  const lines = byOrder.map((group) => {
    const first = group[0]!;
    const codes = [...new Set(group.map((p) => p.code))];
    const problems = codes.map((c) => (hasKey(`issue.${c}.title`) ? t(`issue.${c}.title`) : c)).join("; ");
    return t("bot.notify.msg.address_problem.line", { order: first.orderNumber, country: countryText(first.country, locale), problems });
  });
  const only = byOrder.length === 1 ? byOrder[0]![0]! : null;
  return {
    html: compose(header(t, "address_problem", byOrder.length), listHtml(t, lines), t("bot.notify.msg.address_problem.hint")),
    buttons: only ? orderButton(t, only.orderId) : [[button(t("bot.notify.button.problems"), encodeRoute(NS.orders, VERBS.orders.problems))]],
  };
}

function renderWaybillErrors(t: TFunction, locale: Locale, items: readonly WaybillErrorPayload[]): RenderedNotification {
  const lines = items.map((p) =>
    t("bot.notify.msg.waybill_error.line", {
      order: p.orderNumber,
      country: countryText(p.country, locale),
      reason: t(`bot.notify.msg.waybill_error.reason.${p.reason}`),
    }),
  );
  const orders = uniqueBy(items, (p) => p.orderId);
  const only = orders.length === 1 ? orders[0]![0]! : null;
  return {
    html: compose(header(t, "waybill_error", items.length), listHtml(t, lines)),
    buttons: only ? orderButton(t, only.orderId) : [[button(t("bot.notify.button.problems"), encodeRoute(NS.orders, VERBS.orders.problems))]],
  };
}

function delayText(t: TFunction, p: DeliveryDelayPayload): string {
  switch (p.delay) {
    case "waiting_waybill":
      return t("bot.notify.msg.delivery_delay.kind.waiting_waybill", { hours: p.hours });
    case "waiting_handover":
      return t("bot.notify.msg.delivery_delay.kind.waiting_handover", { hours: p.hours });
    case "tracking_stale":
      return t("bot.notify.msg.delivery_delay.kind.tracking_stale", { days: Math.round(p.hours / 24) });
    case "delivery_problem":
      return t("bot.notify.msg.delivery_delay.kind.delivery_problem");
  }
}

function renderDelays(t: TFunction, locale: Locale, items: readonly DeliveryDelayPayload[]): RenderedNotification {
  const lines = items.map((p) =>
    t("bot.notify.msg.delivery_delay.line", { order: p.orderNumber, country: countryText(p.country, locale), delay: delayText(t, p) }),
  );
  const orders = uniqueBy(items, (p) => p.orderId);
  return {
    html: compose(header(t, "delivery_delay", items.length), listHtml(t, lines)),
    ...(orders.length === 1 ? { buttons: orderButton(t, orders[0]![0]!.orderId) } : {}),
  };
}

function renderReturns(t: TFunction, locale: Locale, items: readonly ParcelReturnedPayload[]): RenderedNotification {
  const lines = items.map((p) =>
    p.source === "tracking"
      ? t("bot.notify.msg.parcel_returned.tracking", { order: p.orderNumber, country: countryText(p.country, locale) })
      : t("bot.notify.msg.parcel_returned.case", {
          order: p.orderNumber,
          country: countryText(p.country, locale),
          kind: t(`returns.kind.${p.kind}`),
          reason: t(`returns.reason.${p.reason}`),
        }),
  );
  const orders = uniqueBy(items, (p) => p.orderId);
  return {
    html: compose(header(t, "parcel_returned", orders.length), listHtml(t, lines)),
    ...(orders.length === 1 ? { buttons: orderButton(t, orders[0]![0]!.orderId) } : {}),
  };
}

function renderLowStock(t: TFunction, locale: Locale, items: readonly LowStockPayload[]): RenderedNotification {
  const lines = items.map((p) =>
    t("bot.notify.msg.low_stock.line", {
      item: p.label,
      alert: t(`stockAlert.${p.alertKind}`),
      available: formatNumber(p.available, locale),
      onHand: formatNumber(p.onHand, locale),
      reserved: formatNumber(p.reserved, locale),
    }) + (p.threshold !== null && p.alertKind === "low_stock" ? t("bot.notify.msg.low_stock.threshold", { threshold: formatNumber(p.threshold, locale) }) : ""),
  );
  const only = items.length === 1 ? items[0]! : null;
  return {
    html: compose(header(t, "low_stock", items.length), listHtml(t, lines)),
    buttons: only
      ? [[button(t("bot.notify.button.stockItem"), encodeRoute(NS.stock, VERBS.stock.item, only.stockItemId))]]
      : [[button(t("bot.notify.button.lowStock"), encodeRoute(NS.stock, VERBS.stock.low))]],
  };
}

function renderProduction(t: TFunction, locale: Locale, items: readonly ProductionReadyPayload[]): RenderedNotification {
  const lines = items.map((p) =>
    t("bot.notify.msg.production_ready.line", {
      batch: p.batchNumber,
      good: formatNumber(p.good, locale),
      defective: formatNumber(p.defective, locale),
      status: t(`productionStatus.${p.status}`),
    }),
  );
  const batches = uniqueBy(items, (p) => p.batchId);
  return {
    html: compose(header(t, "production_ready", items.length), listHtml(t, lines)),
    ...(batches.length === 1 ? { buttons: [[button(t("bot.notify.button.batch"), encodeRoute(NS.stock, VERBS.stock.batch, batches[0]![0]!.batchId))]] } : {}),
  };
}

function renderRefunds(t: TFunction, locale: Locale, items: readonly RefundPayload[]): RenderedNotification {
  const lines = items.map((p) =>
    t("bot.notify.msg.refund.line", { order: p.orderNumber, country: countryText(p.country, locale), amount: formatMoney(p.amount, p.currency, locale) }),
  );
  const orders = uniqueBy(items, (p) => p.orderNumber);
  const number = orders.length === 1 ? orders[0]![0]!.orderNumber : null;
  return {
    html: compose(header(t, "refund", items.length), listHtml(t, lines)),
    // Номер у даних кнопки — лише допустимі символи (інакше кнопки немає; текст однаково містить номер).
    ...(number && isRouteArg(number) ? { buttons: [[button(t("bot.notify.button.orderProfit"), encodeRoute(NS.finance, VERBS.finance.order, number))]] } : {}),
  };
}

function renderSystemErrors(t: TFunction, items: readonly SystemErrorPayload[]): RenderedNotification {
  const lines = items.map((p) =>
    p.source === "job"
      ? t("bot.notify.msg.system_error.job", { job: jobLabel(p.jobType, t), attempts: p.attempts })
      : t("bot.notify.msg.system_error.carrier", { order: p.orderNumber, carrier: p.carrier ?? "—" }),
  );
  return { html: compose(header(t, "system_error", items.length), listHtml(t, lines), t("bot.notify.msg.system_error.hint")) };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Мінімальна форма ReportData, яку читає formatFinanceReportText; інша (пошкоджена / інша версія) → null («не прочитано»). */
function reportDataOf(data: Record<string, unknown>): ReportData | null {
  const top = data.top;
  const ok =
    isObject(data.metrics) &&
    isObject(data.completeness) &&
    isObject(data.completeness.missingByComponent) &&
    Array.isArray(data.completeness.unconverted) &&
    isObject(data.shipping) &&
    isObject(data.returns) &&
    isObject(top) &&
    Array.isArray(top.products) &&
    Array.isArray(top.countries) &&
    Array.isArray(top.partners);
  return ok ? (data as unknown as ReportData) : null;
}

function renderDailyReport(t: TFunction, locale: Locale, p: DailyReportPayload, now: Date): RenderedNotification {
  const text = formatFinanceReportText(
    { kind: "day", periodFrom: p.date, periodTo: p.date, reportingCurrency: p.currency, isFinal: false, version: null, data: reportDataOf(p.data) },
    locale,
  );
  const lines = [bold(t("bot.notify.msg.daily_finance_report.one", { day: t(`bot.notify.day.${p.day}`) })), esc(text)];
  const slotAt = new Date(p.slotAt);
  if (now.getTime() - slotAt.getTime() > DAILY_REPORT_LATE_MS) {
    lines.push(`<i>${esc(t("bot.notify.msg.daily_finance_report.late", { time: p.time, date: formatIsoDate(kyivClock(slotAt).date, locale) }))}</i>`);
  }
  return { html: lines.join("\n") };
}

function renderActionResult(t: TFunction, locale: Locale, p: ActionResultPayload): RenderedNotification {
  const kindLabel = hasKey(`bulkOp.title.${p.bulkKind}`) ? t(`bulkOp.title.${p.bulkKind}`) : p.bulkKind;
  const statusLabel = hasKey(`bulkOp.status.${p.status}`) ? t(`bulkOp.status.${p.status}`) : p.status;
  const n = (v: number) => formatNumber(v, locale);
  const body = [
    esc(t("bot.notify.msg.action_result.status", { status: statusLabel })),
    esc(t("bot.notify.msg.action_result.counts", { done: n(p.done), already: n(p.alreadyExists), skipped: n(p.skipped), failed: n(p.failed), total: n(p.total) })),
  ];
  return {
    html: compose(t("bot.notify.msg.action_result.title", { kind: kindLabel }), body),
    buttons: [[button(t("bot.notify.button.bulk"), encodeRoute(NS.waybills, VERBS.waybills.bulkStatus, p.operationId))]],
  };
}

function renderLinkEvent(t: TFunction, p: LinkEventPayload, labels: ReadonlyMap<string, string | null> | undefined): RenderedNotification {
  const label = labels?.get(p.linkId) ?? null;
  const body = [label ? esc(t("bot.notify.msg.link_event.label", { label })) : null, esc(t("bot.notify.msg.link_event.hint"))].filter(
    (x): x is string => x !== null,
  );
  return { html: compose(t("bot.notify.msg.link_event.one"), body) };
}

/**
 * Повідомлення для одержувача: вид і payload ОДНОГО виду (уже розібрані схемою payloads.ts). Для видів поза
 * GROUPABLE_KINDS — рівно один payload.
 */
export function renderNotification<K extends OutboxKind>(kind: K, payloads: ReadonlyArray<OutboxPayloads[K]>, ctx: RenderContext): RenderedNotification {
  if (payloads.length === 0) throw new Error("messenger: nothing to render");
  if (!GROUPABLE_KINDS.has(kind) && payloads.length !== 1) throw new Error(`messenger: ${kind} is not groupable`);
  const t = makeT(ctx.locale);
  const l = ctx.locale;
  const items = payloads as ReadonlyArray<unknown>;
  switch (kind) {
    case "new_order":
      return renderNewOrders(t, l, items as NewOrderPayload[]);
    case "address_problem":
      return renderAddressProblems(t, l, items as AddressProblemPayload[]);
    case "waybill_error":
      return renderWaybillErrors(t, l, items as WaybillErrorPayload[]);
    case "delivery_delay":
      return renderDelays(t, l, items as DeliveryDelayPayload[]);
    case "parcel_returned":
      return renderReturns(t, l, items as ParcelReturnedPayload[]);
    case "low_stock":
      return renderLowStock(t, l, items as LowStockPayload[]);
    case "production_ready":
      return renderProduction(t, l, items as ProductionReadyPayload[]);
    case "refund":
      return renderRefunds(t, l, items as RefundPayload[]);
    case "system_error":
      return renderSystemErrors(t, items as SystemErrorPayload[]);
    case "daily_finance_report":
      return renderDailyReport(t, l, items[0] as DailyReportPayload, ctx.now);
    case "action_result":
      return renderActionResult(t, l, items[0] as ActionResultPayload);
    case "link_event":
      return renderLinkEvent(t, items[0] as LinkEventPayload, ctx.linkLabels);
    case "picking_card":
      return renderPickingCard(t, l, items[0] as PickingCardPayload);
    case "problem_alert":
      return renderProblemAlerts(t, l, items as ProblemAlertPayload[]);
    case "daily_ops_report":
      return renderDailyOpsReport(t, l, items[0] as DailyOpsReportPayload);
    default: {
      throw new Error(`messenger: unknown outbox kind ${String(kind)}`);
    }
  }
}

/** Пороги затримок (години) для payload — ті самі, що delayCondition (commands/limits.ts). */
export function delayHours(kind: DeliveryDelayPayload["delay"]): number {
  return kind === "delivery_problem" ? 0 : DELAY_THRESHOLD_HOURS[kind];
}
