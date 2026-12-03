/**
 * Етап 8 (S8-2B): розділ «💰 Фінанси» бота — ЛИШЕ власник (простір "f", Screen.ownerOnly; docs/stage8-design.md §8.5).
 *
 * Доступ тричі: ядро не відкриває екран без ролі owner + finance.view (screenAccess / ownerOnly), кожен обробник першим
 * рядком — requireFinance(ctx, "view"), і кожен сервіс етапу 6 перевіряє requireFinance сам. ForbiddenError (напр.,
 * роль змінилася між оновленнями) → «Доступно лише власнику» і журнал forbidden (financeGuard). Працівник розділу не
 * бачить у меню, а підроблену кнопку f:* відхиляє ядро.
 *
 *   f:m       меню;
 *   f:sum:<п> підсумок за період — buildLiveReport + formatFinanceReportText (ТІ САМІ дані й текст, що сторінка
 *             «Фінанси → Звіти» показує як «текст для бота»): оборот, повернення, чиста виручка, валовий прибуток, прибуток —
 *             факт і «≈ Прогноз» окремо; назва прибутку — з даних звіту (profitLabelFor: «Чистий прибуток» лише для
 *             закритого місяця з усіма витратами); відсутні суми — «—», ніколи не 0. Періоди — finance/periods.ts
 *             (тиждень — з понеділка до сьогодні, місяць — з 1-го числа до сьогодні; дати Києва);
 *   f:ord     запит номера (стан) → f:o:<номер> — runFinanceCommand finance_order;
 *   f:top:<п> топ-10 товарів за валовим прибутком — finance_top (products); f:ship:<п> — витрати доставки (finance_shipping);
 *   f:prod[:30|90|365] собівартість виробництва — інструмент етапу 7 ot_finance_breakdown (dimension production) через
 *             executeCommand(channel telegram): останні N днів ЗА ДАТОЮ НАДХОДЖЕННЯ з виробництва (не за датою партії),
 *             поточна вартість отриманих одиниць окремо за валютами, одиниці без собівартості — окремо (не 0);
 *   f:rep     знімки звітів (listReportSnapshots) → текст обраного знімка (getReportSnapshot + formatFinanceReportText);
 *   f:exp     експорт файлом (finance/export.server.ts).
 * Внутрішні модулі фінансів (реєстр F8) і finance-reports/jobs.server сюди не імпортуються (сканери).
 * Нові повідомлення розділу — з protect (finance/protect.ts, огляд B3): вхід із команди / клавіатури / фрази — нове
 * захищене повідомлення, кнопки далі редагують його ж.
 */
import { ForbiddenError } from "~/domain/permissions";
import { formatIsoDate, formatMoney, formatNumber } from "~/lib/format";
import { businessDate } from "~/lib/periods";
import { executeCommand } from "~/modules/commands/dispatch.server";
import { requireFinance } from "~/modules/finance/core/access.server";
import { getFinanceSettings } from "~/modules/finance/core/settings.server";
import { formatFinanceCommandOutcome, runFinanceCommand, type FinanceCommandOutcome } from "~/modules/finance-reports/commands.server";
import { formatFinanceReportText, reportPeriodTitle } from "~/modules/finance-reports/report-text";
import { buildLiveReport, getReportSnapshot, listReportSnapshots } from "~/modules/finance-reports/snapshots.server";
import { encodeRoute, NS, VERBS } from "../callbacks";
import type { MessengerOutcome } from "../constants";
import { FINANCE_EXPORT_ACTION, exportVerb } from "../finance/export.server";
import { financeRespond, protectNewMessages } from "../finance/protect";
import { RANGE_PERIOD_BUTTONS, SUMMARY_PERIOD_BUTTONS, botCommandPeriod, botReportPeriod, isBotFinancePeriod, type BotFinancePeriod } from "../finance/periods";
import { button, card, esc, layoutButtons, menuButton, note, pageLabel, pagerRow, parsePage } from "../render";
import { clearStateFor, setStateFor } from "../state.server";
import type { ActionDefinition, BotReply, BotRequest, ConversationState, OutButton, Screen } from "../types";

const F = NS.finance;
const FV = VERBS.finance;
/** Крок стану «номер замовлення» (f:ord). */
const ORDER_STEP = "ord";
const ORDER_NUMBER_RE = /^#?([A-Za-z0-9-]{1,31})$/;
const PRODUCTION_DAYS = ["30", "90", "365"] as const;
type ProductionDays = (typeof PRODUCTION_DAYS)[number];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Знімків на сторінці (кнопка на рядок + сторінки + «Назад» — у межах 8 рядків кнопок). */
const REPORTS_PER_PAGE = 6;

const financeBack = (req: Pick<BotRequest, "t">): OutButton => ({ text: req.t("bot.finance.btn.back"), callback: encodeRoute(F, VERBS.entry) });

/**
 * Відмова фінансового сервісу (ForbiddenError від requireFinance / runFinanceCommand) → «лише власнику», журнал
 * forbidden. Інші помилки — ядру (core guarded: переклад, журнал).
 */
async function financeGuard(req: BotRequest, action: string, fn: () => Promise<BotReply>): Promise<BotReply> {
  try {
    requireFinance(req.ctx, "view");
    return await fn();
  } catch (e) {
    if (!(e instanceof ForbiddenError)) throw e;
    const text = req.t("bot.core.ownerOnly");
    if (req.event.kind === "callback") return { actions: [{ kind: "answer", callbackId: "", text, alert: true }], journal: note(action, "forbidden") };
    return { actions: [{ kind: "message", html: esc(text) }], journal: note(action, "forbidden") };
  }
}

/** Ряди кнопок періодів (поточний — з «✓»). */
function periodRows(req: BotRequest, verb: string, current: BotFinancePeriod, keys: readonly BotFinancePeriod[]): OutButton[][] {
  const buttons = keys.map((k) => button(`${k === current ? "✓ " : ""}${req.t(`bot.finance.period.${k}`)}`, encodeRoute(F, verb, k)));
  return layoutButtons(buttons, req.caps, 3);
}

/** Результат команди фінансів → результат журналу. */
function commandOutcome(o: FinanceCommandOutcome): MessengerOutcome {
  if (o.status === "ok") return "ok";
  if (o.status === "refused") return o.reason === "forbidden" ? "forbidden" : "invalid";
  if (o.status === "error") return /notfound|nofinance/i.test(o.code) ? "not_found" : "refused";
  return "error";
}

// ---------------------------------------------------------------------------------------------------------------
// Меню й підсумок
// ---------------------------------------------------------------------------------------------------------------

function financeHome(req: BotRequest): Promise<BotReply> {
  return financeGuard(req, "f.m", async () => {
    if (req.link.state?.ns === F) await clearStateFor(req);
    const t = req.t;
    const p = (k: BotFinancePeriod) => button(t(`bot.finance.period.${k}`), encodeRoute(F, FV.summary, k));
    return financeRespond(
      req,
      card(t("bot.finance.title"), [esc(t("bot.finance.intro"))]),
      [
        [p("today"), p("week"), p("month")],
        [p("lastMonth"), button(t("bot.finance.btn.order"), encodeRoute(F, FV.orderAsk))],
        [button(t("bot.finance.btn.top"), encodeRoute(F, FV.top, "month")), button(t("bot.finance.btn.shipping"), encodeRoute(F, FV.shipping, "month"))],
        [button(t("bot.finance.btn.production"), encodeRoute(F, FV.production)), button(t("bot.finance.btn.reports"), encodeRoute(F, FV.reports))],
        [button(t("bot.finance.btn.export"), encodeRoute(F, FV.exportMenu))],
        [menuButton(t)],
      ],
      note("f.m"),
    );
  });
}

function summary(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  return financeGuard(req, "f.sum", async () => {
    const t = req.t;
    const period: BotFinancePeriod = isBotFinancePeriod(args[0]) ? args[0] : "today";
    const { kind, range } = botReportPeriod(period, businessDate(req.ctx.now()));
    const { value: settings } = await getFinanceSettings(req.ctx);
    const live = await buildLiveReport(req.ctx, { kind, period: range, currency: settings.reportingCurrency });
    const text = formatFinanceReportText(
      { kind, periodFrom: range.from, periodTo: range.to, reportingCurrency: live.currency, isFinal: false, version: null, data: live.data },
      req.locale,
    );
    const html = card(t("bot.finance.sum.title", { period: t(`bot.finance.period.${period}`) }), [esc(text), kind === "custom" ? esc(t("bot.finance.sum.toToday")) : null]);
    return financeRespond(req, html, [...periodRows(req, FV.summary, period, SUMMARY_PERIOD_BUTTONS), [financeBack(req)]], note("f.sum"));
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Прибуток замовлення
// ---------------------------------------------------------------------------------------------------------------

function orderAsk(req: BotRequest): Promise<BotReply> {
  return financeGuard(req, "f.ord", async () => {
    await setStateFor(req, { ns: F, step: ORDER_STEP, data: {} });
    return protectNewMessages({
      actions: [{ kind: "message", html: card(req.t("bot.finance.order.title"), [esc(req.t("bot.finance.order.ask"))]), forceReply: { placeholder: req.t("bot.finance.order.placeholder") }, buttons: [[financeBack(req)]] }],
      journal: note("f.ord"),
    });
  });
}

function orderProfit(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  return financeGuard(req, "f.o", async () => {
    const m = ORDER_NUMBER_RE.exec(args[0] ?? "");
    if (!m) return financeRespond(req, esc(req.t("bot.finance.order.bad")), [[financeBack(req)]], note("f.o", "invalid"));
    return orderReply(req, m[1]!);
  });
}

async function orderReply(req: BotRequest, orderNumber: string): Promise<BotReply> {
  const t = req.t;
  if (req.link.state?.ns === F) await clearStateFor(req);
  // runFinanceCommand: requireFinance першим (працівник → ForbiddenError → financeGuard).
  const outcome = await runFinanceCommand(req.ctx, "finance_order", { orderNumber }, { via: "telegram" });
  return financeRespond(
    req,
    card(t("bot.finance.order.title"), [esc(formatFinanceCommandOutcome(outcome, req.locale))]),
    [[button(t("bot.finance.btn.otherOrder"), encodeRoute(F, FV.orderAsk))], [financeBack(req)]],
    note("f.o", commandOutcome(outcome)),
  );
}

async function financeInput(req: BotRequest, state: ConversationState, text: string): Promise<BotReply> {
  return financeGuard(req, "f.ord", async () => {
    if (state.step !== ORDER_STEP) {
      await clearStateFor(req);
      return financeRespond(req, esc(req.t("bot.stock.stateLost")), [[financeBack(req)]], note("f.input", "invalid"));
    }
    const m = ORDER_NUMBER_RE.exec(text.trim());
    if (!m) {
      return {
        actions: [{ kind: "message", html: esc(req.t("bot.finance.order.bad")), forceReply: { placeholder: req.t("bot.finance.order.placeholder") } }],
        journal: note("f.ord", "invalid"),
      };
    }
    return orderReply(req, m[1]!);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Топ товарів, доставка
// ---------------------------------------------------------------------------------------------------------------

function commandScreen(req: BotRequest, args: readonly string[], opts: { verb: string; action: string; title: string; command: "finance_top" | "finance_shipping"; extra?: Record<string, unknown> }) {
  return financeGuard(req, opts.action, async () => {
    const period: BotFinancePeriod = isBotFinancePeriod(args[0]) ? args[0] : "month";
    const range = botCommandPeriod(period, businessDate(req.ctx.now()));
    const outcome = await runFinanceCommand(req.ctx, opts.command, { ...opts.extra, period: range }, { via: "telegram" });
    return financeRespond(
      req,
      card(opts.title, [esc(formatFinanceCommandOutcome(outcome, req.locale))]),
      [...periodRows(req, opts.verb, period, RANGE_PERIOD_BUTTONS), [financeBack(req)]],
      note(opts.action, commandOutcome(outcome)),
    );
  });
}

function topProducts(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  return commandScreen(req, args, { verb: FV.top, action: "f.top", title: req.t("bot.finance.top.title"), command: "finance_top", extra: { dimension: "products" } });
}

function shipping(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  return commandScreen(req, args, { verb: FV.shipping, action: "f.ship", title: req.t("bot.finance.ship.title"), command: "finance_shipping" });
}

// ---------------------------------------------------------------------------------------------------------------
// Собівартість виробництва (інструмент етапу 7)
// ---------------------------------------------------------------------------------------------------------------

interface ProductionCosts {
  kind: "production_costs";
  periodDays: ProductionDays;
  period: { from: string; to: string };
  produced: number;
  good: number;
  defective: number;
  totals: Array<{ currency: string; amount: string; goodUnits: number; perGoodUnit: string | null }>;
  unitsWithoutCost: number;
}

function production(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  return financeGuard(req, "f.prod", async () => {
    const t = req.t;
    const days: ProductionDays = (PRODUCTION_DAYS as readonly string[]).includes(args[0] ?? "") ? (args[0] as ProductionDays) : "90";
    const result = await executeCommand(req.ctx, { channel: "telegram", name: "ot_finance_breakdown", input: { dimension: "production", productionPeriod: days } });
    const rows = [PRODUCTION_DAYS.map((d) => button(`${d === days ? "✓ " : ""}${t("bot.finance.prod.days", { days: d })}`, encodeRoute(F, FV.production, d))), [financeBack(req)]];
    if (!result.ok) {
      const text = t(result.code === "owner_only" ? "bot.core.ownerOnly" : "bot.core.error");
      return financeRespond(req, card(t("bot.finance.prod.title"), [esc(text)]), rows, note("f.prod", result.code === "owner_only" ? "forbidden" : "error"));
    }
    const r = (result.output as { result: ProductionCosts }).result;
    const n = (v: number) => formatNumber(v, req.locale);
    const money = (v: string | null, currency: string) => (v ? formatMoney(v, currency, req.locale) : "—");
    const lines = [
      esc(t("bot.finance.prod.period", { days: r.periodDays, from: formatIsoDate(r.period.from, req.locale), to: formatIsoDate(r.period.to, req.locale) })),
      r.produced === 0 ? esc(t("bot.finance.prod.none")) : esc(t("bot.finance.prod.units", { produced: n(r.produced), good: n(r.good), defective: n(r.defective) })),
      ...r.totals.map((x) => esc(t("bot.finance.prod.total", { amount: money(x.amount, x.currency), perUnit: money(x.perGoodUnit, x.currency), good: n(x.goodUnits) }))),
      r.produced > 0 && r.totals.length === 0 ? esc(t("bot.finance.prod.noTotals")) : null,
      r.unitsWithoutCost > 0 ? esc(t("bot.finance.prod.noCost", { count: n(r.unitsWithoutCost) })) : null,
    ];
    return financeRespond(req, card(t("bot.finance.prod.title"), lines), rows, note("f.prod"));
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Звіти (знімки)
// ---------------------------------------------------------------------------------------------------------------

function reports(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  return financeGuard(req, "f.rep", async () => {
    const t = req.t;
    const id = args[0] && UUID_RE.test(args[0]) ? args[0] : null;
    if (id) {
      const snap = await getReportSnapshot(req.ctx, id);
      const back: OutButton = { text: t("bot.finance.btn.reportsBack"), callback: encodeRoute(F, FV.reports) };
      if (!snap) return financeRespond(req, esc(t("bot.core.notFound")), [[back]], note("f.rep", "not_found"));
      const text = formatFinanceReportText(
        { kind: snap.kind, periodFrom: snap.periodFrom, periodTo: snap.periodTo, reportingCurrency: snap.reportingCurrency, isFinal: snap.isFinal, version: snap.version, data: snap.data },
        req.locale,
      );
      return financeRespond(req, card(t("bot.finance.rep.title"), [esc(text)]), [[back, financeBack(req)]], note("f.rep", "ok", { type: "report", id: snap.id }));
    }
    const size = REPORTS_PER_PAGE;
    let page = parsePage(args[0]);
    let list = await listReportSnapshots(req.ctx, { limit: size, offset: page * size });
    const pageCount = Math.max(1, Math.ceil(list.total / size));
    if (page > pageCount - 1) {
      page = pageCount - 1;
      list = await listReportSnapshots(req.ctx, { limit: size, offset: page * size });
    }
    if (list.total === 0) return financeRespond(req, card(t("bot.finance.rep.title"), [esc(t("bot.finance.rep.empty"))]), [[financeBack(req)]], note("f.rep"));
    const label = pageLabel(t, page, pageCount);
    const buttons = list.items.map((s) =>
      button(
        t("bot.finance.rep.line", {
          period: reportPeriodTitle(s.kind, s.periodFrom, s.periodTo, req.locale),
          currency: s.reportingCurrency,
          version: s.version,
          final: s.isFinal ? " ✅" : "",
        }),
        encodeRoute(F, FV.reports, s.id),
      ),
    );
    return financeRespond(
      req,
      card(t("bot.finance.rep.title"), [esc(t("bot.finance.rep.choose")), label ? esc(label) : null]),
      [...layoutButtons(buttons, req.caps, 1), pagerRow(t, { ns: F, verb: FV.reports }, page, pageCount), [financeBack(req)]],
      note("f.rep"),
    );
  });
}

function exportMenu(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  return financeGuard(req, "f.exp", () => exportVerb(req, args));
}

// ---------------------------------------------------------------------------------------------------------------
// Реєстрація
// ---------------------------------------------------------------------------------------------------------------

export const FINANCE_SCREEN: Screen = {
  ns: F,
  requiredAny: ["finance.view"],
  ownerOnly: true,
  verbs: {
    [VERBS.entry]: financeHome,
    [FV.summary]: summary,
    [FV.orderAsk]: orderAsk,
    [FV.order]: orderProfit,
    [FV.top]: topProducts,
    [FV.shipping]: shipping,
    [FV.production]: production,
    [FV.reports]: reports,
    [FV.exportMenu]: exportMenu,
  },
  onStateInput: financeInput,
};

export const FINANCE_ACTIONS: readonly ActionDefinition[] = [FINANCE_EXPORT_ACTION as unknown as ActionDefinition];
