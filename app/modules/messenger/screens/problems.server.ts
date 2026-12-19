/**
 * Бот: розділ «🚨 Проблеми» (простір pr) — центр проблем у Telegram (той самий, що сторінка «Проблеми»).
 *  - pr:m — підсумок за пріоритетами і кнопки переліків;
 *  - pr:l:<пріоритет|all>:<сторінка> — відкриті проблеми окремими рядками, від найвищого пріоритету (по 10);
 *  - pr:i:<проблема> — картка: причина зі значеннями, пояснення, замовлення (номер, країна, статус), останні події історії;
 *    кнопки «📦 Картка замовлення» (o:c) і «✅ Вирішено» (лише відкриті коди, які центр закриває вручну, і лише тим, хто
 *    може їх закрити — canCloseProblem);
 *  - pr:i:<проблема>:ok — підтвердження (messenger_confirmations, 10 хв) → дія problem.resolve → resolveProblem — той
 *    самий сервіс, що кнопка «Вирішено» на сторінці (історія, журнал дій, повторна перевірка прав).
 * Перегляд — problems.view; закриття — orders.edit (INTEGRATION_ERROR — ще й settings.manage). Без персональних даних:
 * номер замовлення, країна, коди, тривалості й пороги; примітки історії — текст працівників (уже маскований).
 */
import { z } from "zod";
import { requirePermission } from "~/domain/permissions";
import { hasKey } from "~/i18n";
import { DomainError, NotFoundError } from "~/lib/errors";
import { ISSUE_PRIORITIES, isResolvableCode, type IssuePriority } from "~/modules/monitoring/codes";
import { canCloseProblem, resolveProblem } from "~/modules/problems/actions.server";
import { problemCategory } from "~/modules/problems/categories";
import { loadIssueHistory, type IssueHistoryEntry } from "~/modules/problems/history.server";
import { problemHelpParams, problemReason } from "~/modules/problems/present";
import { PRIORITY_LABEL_KEYS } from "~/modules/problems/priority";
import { countOpenByPriority, listOpenProblems, loadProblem, type ProblemRow } from "~/modules/problems/problems.server";
import { encodeRoute, NS, VERBS } from "../callbacks";
import { confirmationReply } from "../confirm.server";
import { PRIORITY_ICONS } from "../notifications/render-monitoring";
import { cardButton } from "../orders/present";
import { statusLabel, waybillNumberText } from "../orders/view";
import { backButton, bold, button, card, esc, formatDateKyiv, italic, kv, layoutButtons, menuButton, note, pageLabel, pagerRow, parsePage, respond, truncate } from "../render";
import type { ActionDefinition, ActionRequest, ActionResult, BotReply, BotRequest, OutButton, Screen } from "../types";

const ns = NS.problems;
const V = VERBS.problems;
/** Подій історії на картці. */
export const BOT_HISTORY_LINES = 3;
const PAGE_SIZE = 10;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const PROBLEM_ACTION = { resolve: "problem.resolve" } as const;

const route = (verb: string, ...args: Array<string | number>) => encodeRoute(ns, verb, ...args);
const orderTarget = (id: string | null) => (id ? { type: "order" as const, id } : undefined);

function stale(req: BotRequest, action: string): BotReply {
  const text = req.t("bot.core.stale");
  if (req.event.kind === "callback") return { actions: [{ kind: "answer", callbackId: "", text, alert: true }], journal: note(action, "invalid") };
  return { actions: [{ kind: "message", html: esc(text) }], journal: note(action, "invalid") };
}

function priorityArg(arg: string | undefined): IssuePriority | null | undefined {
  if (arg === undefined || arg === "all") return null;
  const n = Number(arg);
  return /^[0-3]$/.test(arg) && (ISSUE_PRIORITIES as readonly number[]).includes(n) ? (n as IssuePriority) : undefined;
}

function titleOf(req: BotRequest, code: string): string {
  return hasKey(`issue.${code}.title`) ? req.t(`issue.${code}.title`) : code;
}

/** «🔴 #1001 · DE — Довго на митниці: на митниці 5 дн. (поріг 3)». */
function rowText(req: BotRequest, p: ProblemRow): string {
  const where = p.orderNumber ? [p.orderNumber, (p.countryCode ?? "").trim().toUpperCase() || null].filter(Boolean).join(" · ") : null;
  const reason = problemReason(p, req.t);
  const text = `${where ? `${where} — ` : ""}${titleOf(req, p.code)}${reason ? `: ${reason}` : ""}`;
  return `${PRIORITY_ICONS[p.priority]} ${esc(truncate(text, 160))}`;
}

async function summary(req: BotRequest): Promise<BotReply> {
  requirePermission(req.actor, "problems.view");
  const t = req.t;
  const counts = await countOpenByPriority(req.ctx.db);
  const total = ISSUE_PRIORITIES.reduce<number>((s, p) => s + counts.priorities[p], 0);
  const order: IssuePriority[] = [3, 2, 1, 0];
  const lines = [
    total > 0 ? esc(t("bot.problems.summary", { count: total })) : esc(t("bot.problems.none")),
    ...order.filter((p) => counts.priorities[p] > 0).map((p) => `${PRIORITY_ICONS[p]} ${esc(t(PRIORITY_LABEL_KEYS[p]))}: ${counts.priorities[p]}`),
    counts.integrationErrors > 0 ? esc(t("bot.problems.integrationErrors", { count: counts.integrationErrors })) : null,
  ];
  const buttons: OutButton[][] = [
    ...layoutButtons(
      [
        ...order
          .filter((p) => counts.priorities[p] > 0)
          .map((p) => button(`${PRIORITY_ICONS[p]} ${t(PRIORITY_LABEL_KEYS[p])} (${counts.priorities[p]})`, route(V.list, p, 0))),
        ...(total > 0 ? [button(t("bot.problems.btn.all", { count: total }), route(V.list, "all", 0))] : []),
      ],
      req.caps,
      2,
    ),
    [menuButton(t)],
  ];
  return respond(req, card(t("bot.problems.title"), lines), buttons, note("pr.menu"));
}

async function list(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  requirePermission(req.actor, "problems.view");
  const t = req.t;
  const priority = priorityArg(args[0]);
  if (priority === undefined || args.length > 2) return stale(req, "pr.list");
  const res = await listOpenProblems(req.ctx.db, { priority, page: parsePage(args[1]), pageSize: PAGE_SIZE });
  const title = priority === null ? t("bot.problems.listAll") : t("bot.problems.listPriority", { priority: t(PRIORITY_LABEL_KEYS[priority]) });
  const html = card(title, [
    esc([t("bot.problems.total", { count: res.total }), pageLabel(t, res.page, res.pages)].filter(Boolean).join(" · ")),
    res.rows.length > 0 ? res.rows.map((r) => rowText(req, r)).join("\n") : esc(t("bot.problems.none")),
    res.rows.length > 0 ? italic(t("bot.problems.hint")) : null,
  ]);
  // Кілька проблем одного замовлення на сторінці — до номера на кнопці додається коротка назва (інакше кнопки однакові).
  const perOrder = new Map<string, number>();
  for (const r of res.rows) if (r.orderNumber) perOrder.set(r.orderNumber, (perOrder.get(r.orderNumber) ?? 0) + 1);
  const label = (r: ProblemRow) =>
    !r.orderNumber
      ? truncate(titleOf(req, r.code), 28)
      : (perOrder.get(r.orderNumber) ?? 0) > 1
        ? `${truncate(r.orderNumber, 12)} · ${truncate(titleOf(req, r.code), 22)}`
        : truncate(r.orderNumber, 28);
  const buttons: OutButton[][] = [
    ...layoutButtons(
      res.rows.map((r) => button(`${PRIORITY_ICONS[r.priority]} ${label(r)}`, route(V.issue, r.id))),
      req.caps,
      2,
    ),
    pagerRow(t, { ns, verb: V.list, args: [args[0] ?? "all"] }, res.page, res.pages),
    [backButton(t, route(VERBS.entry)), menuButton(t)],
  ].filter((row) => row.length > 0);
  return respond(req, html, buttons, note("pr.list"));
}

function historyLine(req: BotRequest, e: IssueHistoryEntry): string {
  const who = e.system ? req.t("problems.history.system") : (e.actorName ?? "—");
  const type = req.t(`problems.history.type.${e.type}`);
  const text = [formatDateKyiv(e.createdAt, req.locale), type, who, e.note ? truncate(e.note, 120) : null].filter(Boolean).join(" · ");
  return `• ${esc(text)}`;
}

/**
 * Параметри підказки проблеми для бота: номер накладної (`{waybill}` — скасування без відповіді, повернення, накладну
 * видалено у перевізника…) — за правилом персональних даних бота: повністю лише при `on_request`, інакше «•••1234»
 * (waybillNumberText, §5.6). Аудит Telegram перед запуском: картка показувала повний номер і при `off`.
 */
function botHelpParams(req: BotRequest, p: ProblemRow, carrierName: (code: string) => string | null) {
  const params = problemHelpParams(p, req.t, req.locale, carrierName);
  if (typeof params.waybill === "string" && params.waybill !== "—" && params.waybill !== "") {
    params.waybill = waybillNumberText(req.policy.personalData, params.waybill);
  }
  return params;
}

async function issueCard(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  requirePermission(req.actor, "problems.view");
  const t = req.t;
  const id = args[0];
  if (!id || !UUID_RE.test(id) || args.length > 2 || (args[1] !== undefined && args[1] !== "ok")) return stale(req, "pr.issue");
  const p = await loadProblem(req.ctx.db, id.toLowerCase());
  if (!p) return respond(req, esc(t("bot.problems.notFound")), [[backButton(t, route(V.list, "all", 0)), menuButton(t)]], note("pr.issue", "not_found"));
  const closable = p.status === "open" && isResolvableCode(p.code) && canCloseProblem(req.actor, p.code);

  if (args[1] === "ok") {
    if (!closable) return respond(req, esc(t("bot.problems.cannotResolve")), [[button(t("bot.problems.btn.back"), route(V.issue, p.id))]], note("pr.resolve", "refused", orderTarget(p.orderId)));
    return confirmationReply(req, {
      action: PROBLEM_ACTION.resolve,
      payload: { issueId: p.id },
      html: card(t("bot.problems.confirmTitle"), [esc(`${p.orderNumber ? `${p.orderNumber} — ` : ""}${titleOf(req, p.code)}`), esc(t("bot.problems.confirmBody"))]),
    });
  }

  const history = (await loadIssueHistory(req.ctx.db, [p.id], BOT_HISTORY_LINES)).get(p.id) ?? [];
  const reason = problemReason(p, t);
  const helpKey = `issue.${p.code}.help`;
  const carrierName = (code: string) => req.ctx.carriers.get(code)?.displayName ?? null;
  const lines = [
    kv(t("bot.problems.card.priority"), `${PRIORITY_ICONS[p.priority]} ${t(PRIORITY_LABEL_KEYS[p.priority])}`),
    kv(t("bot.problems.card.category"), t(`problems.category.${problemCategory(p.code)}`)),
    p.orderNumber
      ? kv(t("bot.problems.card.order"), [p.orderNumber, (p.countryCode ?? "").trim().toUpperCase() || null, p.orderStatus ? statusLabel(t, p.orderStatus) : null].filter(Boolean).join(" · "))
      : null,
    reason ? kv(t("bot.problems.card.reason"), reason) : null,
    hasKey(helpKey) ? esc(t(helpKey, botHelpParams(req, p, carrierName))) : null,
    kv(t("bot.problems.card.detected"), formatDateKyiv(p.createdAt, req.locale)),
    p.status !== "open" ? kv(t("bot.problems.card.closed"), formatDateKyiv(p.resolvedAt, req.locale)) : null,
    history.length > 0 ? [bold(t("bot.problems.card.history")), ...history.map((e) => historyLine(req, e))].join("\n") : null,
  ];
  const buttons: OutButton[][] = [];
  if (closable) buttons.push([button(t("bot.problems.btn.resolve"), route(V.issue, p.id, "ok"))]);
  if (p.orderId) buttons.push([cardButton(t, p.orderId)]);
  buttons.push([backButton(t, route(V.list, "all", 0)), menuButton(t)]);
  return respond(req, card(titleOf(req, p.code), lines), buttons, note("pr.issue", "ok", orderTarget(p.orderId)));
}

export const PROBLEMS_SCREEN: Screen = {
  ns,
  requiredAny: ["problems.view"],
  verbs: {
    [VERBS.entry]: (req) => summary(req),
    [V.list]: list,
    [V.issue]: issueCard,
  },
};

// ---------------------------------------------------------------------------------------------------------------
// Дія «Вирішено»
// ---------------------------------------------------------------------------------------------------------------

const resolvePayload = z
  .object({
    issueId: z
      .string()
      .regex(UUID_RE)
      .transform((v) => v.toLowerCase()),
  })
  .strict();
type ResolvePayload = z.infer<typeof resolvePayload>;

async function executeResolve(req: ActionRequest<ResolvePayload>): Promise<ActionResult> {
  const t = req.t;
  const back: OutButton[][] = [[button(t("bot.problems.btn.back"), route(V.issue, req.payload.issueId))], [button(t("bot.problems.btn.list"), route(V.list, "all", 0))]];
  try {
    const r = await resolveProblem(req.ctx, req.payload.issueId, null);
    const target = orderTarget(r.orderId);
    return {
      html: esc(t(r.status === "done" ? "bot.problems.resolved" : "bot.problems.alreadyClosed")),
      buttons: r.orderId ? [[cardButton(t, r.orderId)], ...back] : back,
      outcome: "ok",
      code: r.status === "done" ? "resolved" : "already_closed",
      ...(target ? { targetType: target.type, targetId: target.id } : {}),
    };
  } catch (e) {
    if (e instanceof NotFoundError) return { html: esc(t("bot.problems.notFound")), buttons: back, outcome: "not_found", code: "not_found" };
    if (e instanceof DomainError && e.code === "problems.error.notResolvable") return { html: esc(t("bot.problems.cannotResolve")), buttons: back, outcome: "refused", code: "not_resolvable" };
    throw e;
  }
}

const RESOLVE_ACTION: ActionDefinition<ResolvePayload> = {
  name: PROBLEM_ACTION.resolve,
  permissions: ["problems.view", "orders.edit"],
  async: false,
  parse: (p) => resolvePayload.parse(p),
  execute: executeResolve,
};

export const PROBLEM_ACTIONS: ActionDefinition[] = [RESOLVE_ACTION as unknown as ActionDefinition];
