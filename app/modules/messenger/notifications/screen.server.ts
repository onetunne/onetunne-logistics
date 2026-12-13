/**
 * Етап 8 (S8-3A): розділ бота «🔔 Сповіщення» (простір n, docs/stage8-design.md §7, §10) — для всіх прив'язаних:
 *  - n:m — типи, доступні актору, з перемикачами ✅ / ⬜ (n:t <тип> → updateNotificationPrefs з версією прив'язки — CAS;
 *    паралельна зміна → «налаштування щойно змінилися», екран із поточним станом) і пояснення тихих годин (22:00–08:00
 *    за Києвом, QUIET_HOURS: усі автоматичні сповіщення — без звуку; відповіді на команди — як завжди);
 *  - лише власник (може отримувати щоденний фінансовий звіт): n:time — час звіту (готові варіанти, «інший час» →
 *    покрокове введення ГГ:ХХ, REPORT_TIME_RE) і день звіту n:day today | yesterday.
 * Рішення про доступ — сервер (updateNotificationPrefs: недоступний тип / час звіту не власнику → ForbiddenError).
 */
import { ConflictError } from "~/lib/errors";
import { encodeRoute, NS, VERBS } from "../callbacks";
import { DAILY_REPORT_DAYS, type DailyReportDay } from "../constants";
import { getLinkById, toLinkView } from "../links.server";
import { card, esc, kv, menuButton, note, respond } from "../render";
import { clearStateFor, setStateFor } from "../state.server";
import type { BotReply, BotRequest, ConversationState, OutAction, OutButton, Screen } from "../types";
import { updateNotificationPrefs, type NotificationPrefsPatch } from "./prefs.server";
import { parseReportTime } from "./time";
import { canReceiveType, effectivePrefs, isNotificationType, NOTIFICATION_RULES, REPORT_TIME_PRESETS } from "./types";

const HOME = encodeRoute(NS.notify, VERBS.entry);
const TIME = encodeRoute(NS.notify, VERBS.notify.time);
/** Аргумент «інший час» (покрокове введення). */
const ASK = "ask";
/** Крок стану розмови «чекаю час звіту». */
const TIME_STEP = "time";

const timeArg = (time: string) => time.replace(":", "");
const argTime = (arg: string | undefined) => (arg && /^\d{4}$/.test(arg) ? parseReportTime(arg) : null);

function toast(text: string): OutAction {
  return { kind: "answer", callbackId: "", text };
}

function ownsReport(req: Pick<BotRequest, "actor">): boolean {
  return canReceiveType(req.actor, "daily_finance_report");
}

function dayLabel(req: BotRequest, day: DailyReportDay): string {
  return req.t(`bot.notify.day.${day}`);
}

/** Головний екран: перемикачі доступних типів (по 2 в рядку) + звіт (власник) + меню. */
function homeReply(req: BotRequest, extra: OutAction[] = []): BotReply {
  const t = req.t;
  const eff = effectivePrefs(req.link.prefs, req.actor);
  const lines: string[] = [esc(t(eff.visible.length ? "bot.notify.intro" : "bot.notify.none"))];
  // Тихі години (QUIET_HOURS, Київ; sender.server.ts) — для будь-якого виду черги, оцінюються в момент надсилання.
  if (eff.visible.length > 0) lines.push(esc(t("bot.notify.quiet")));
  if (ownsReport(req)) {
    lines.push(kv(t("bot.notify.reportLabel"), t("bot.notify.reportValue", { time: eff.dailyReportTime, day: dayLabel(req, eff.dailyReportDay) })));
  }
  const toggles: OutButton[] = eff.visible.map((type) => ({
    text: `${eff.enabled[type] ? "✅" : "⬜"} ${t(`bot.notify.type.${type}`)}`,
    callback: encodeRoute(NS.notify, VERBS.notify.toggle, type),
  }));
  const rows: OutButton[][] = [];
  for (let i = 0; i < toggles.length; i += 2) rows.push(toggles.slice(i, i + 2));
  // Час звіту — в одному рядку з «Меню»: типів у власника 13 (7 рядків перемикачів), разом ≤ maxButtonRows (8).
  rows.push(ownsReport(req) ? [{ text: t("bot.notify.reportButton"), callback: TIME }, menuButton(t)] : [menuButton(t)]);
  const reply = respond(req, card(t("bot.notify.title"), lines), rows, note("n.m"));
  return { actions: [...extra, ...reply.actions], journal: reply.journal };
}

/** Екран часу й дня звіту (лише власник). */
function timeReply(req: BotRequest, extra: OutAction[] = [], journal = note("n.time")): BotReply {
  const t = req.t;
  const eff = effectivePrefs(req.link.prefs, req.actor);
  const presets: OutButton[] = REPORT_TIME_PRESETS.map((time) => ({
    text: time === eff.dailyReportTime ? `✅ ${time}` : time,
    callback: encodeRoute(NS.notify, VERBS.notify.time, timeArg(time)),
  }));
  const days: OutButton[] = DAILY_REPORT_DAYS.map((day) => ({
    text: `${day === eff.dailyReportDay ? "✅" : "⬜"} ${t(`bot.notify.dayButton.${day}`)}`,
    callback: encodeRoute(NS.notify, VERBS.notify.day, day),
  }));
  const html = card(t("bot.notify.time.title"), [
    kv(t("bot.notify.reportLabel"), t("bot.notify.reportValue", { time: eff.dailyReportTime, day: dayLabel(req, eff.dailyReportDay) })),
    esc(t("bot.notify.time.intro")),
  ]);
  const reply = respond(
    req,
    html,
    [presets.slice(0, 3), presets.slice(3), [{ text: t("bot.notify.time.other"), callback: encodeRoute(NS.notify, VERBS.notify.time, ASK) }], days, [{ text: t("bot.common.back"), callback: HOME }]],
    journal,
  );
  return { actions: [...extra, ...reply.actions], journal: reply.journal };
}

/** Перечитує прив'язку (після конфлікту версій) — актуальні перемикачі. */
async function reloadLink(req: BotRequest): Promise<void> {
  const row = await getLinkById(req.ctx.db, req.link.id);
  if (row) {
    const view = toLinkView(row, req.ctx.now());
    req.link.prefs = view.prefs;
    req.link.version = view.version;
  }
}

/** Зміна з версією прив'язки; конфлікт → null (екран перечитується). */
async function applyPatch(req: BotRequest, patch: NotificationPrefsPatch): Promise<boolean> {
  try {
    const view = await updateNotificationPrefs(req.ctx, req.link.id, patch, { expectedVersion: req.link.version });
    req.link.prefs = view.prefs;
    req.link.version = view.version;
    return true;
  } catch (e) {
    if (!(e instanceof ConflictError)) throw e;
    await reloadLink(req);
    return false;
  }
}

async function toggle(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  const type = args[0];
  if (args.length !== 1 || !isNotificationType(type)) return { actions: [toast(req.t("bot.core.stale"))], journal: note("n.t", "invalid") };
  if (!canReceiveType(req.actor, type)) {
    return { actions: [toast(req.t(NOTIFICATION_RULES[type].audience === "owner" ? "bot.core.ownerOnly" : "bot.core.forbidden"))], journal: note("n.t", "forbidden") };
  }
  const next = !effectivePrefs(req.link.prefs, req.actor).enabled[type];
  if (!(await applyPatch(req, { enabled: { [type]: next } }))) {
    return { ...homeReply(req, [toast(req.t("bot.notify.conflict"))]), journal: note("n.t", "refused", { type: "link", id: req.link.id }) };
  }
  const label = req.t(`bot.notify.type.${type}`);
  return { ...homeReply(req, [toast(req.t(next ? "bot.notify.toggled.on" : "bot.notify.toggled.off", { type: label }))]), journal: note("n.t", "ok", { type: "link", id: req.link.id }) };
}

function ownerOnlyReply(req: BotRequest, action: string): BotReply {
  return { actions: [toast(req.t("bot.core.ownerOnly"))], journal: note(action, "forbidden") };
}

async function time(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  if (!ownsReport(req)) return ownerOnlyReply(req, "n.time");
  if (args.length === 0) return timeReply(req);
  if (args[0] === ASK) {
    const state: ConversationState = { ns: NS.notify, step: TIME_STEP, data: {} };
    await setStateFor(req, state);
    return {
      actions: [{ kind: "message", html: esc(req.t("bot.notify.time.ask")), forceReply: { placeholder: req.t("bot.notify.time.placeholder") } }],
      journal: note("n.time", "ok"),
    };
  }
  const value = argTime(args[0]);
  if (args.length !== 1 || !value) return { actions: [toast(req.t("bot.core.stale"))], journal: note("n.time", "invalid") };
  if (!(await applyPatch(req, { dailyReportTime: value }))) return timeReply(req, [toast(req.t("bot.notify.conflict"))], note("n.time", "refused"));
  return timeReply(req, [toast(req.t("bot.notify.time.saved", { time: value }))], note("n.time", "ok", { type: "link", id: req.link.id }));
}

async function day(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  if (!ownsReport(req)) return ownerOnlyReply(req, "n.day");
  const value = args[0];
  if (args.length !== 1 || !(DAILY_REPORT_DAYS as readonly string[]).includes(value ?? "")) {
    return { actions: [toast(req.t("bot.core.stale"))], journal: note("n.day", "invalid") };
  }
  const d = value as DailyReportDay;
  if (!(await applyPatch(req, { dailyReportDay: d }))) return timeReply(req, [toast(req.t("bot.notify.conflict"))], note("n.day", "refused"));
  return timeReply(req, [toast(req.t("bot.notify.day.saved", { day: dayLabel(req, d) }))], note("n.day", "ok", { type: "link", id: req.link.id }));
}

/** Введений текстом час звіту (стан n/time): недійсний — підказка (стан лишається, /cancel — скасувати). */
async function onStateInput(req: BotRequest, state: ConversationState, text: string): Promise<BotReply> {
  if (state.step !== TIME_STEP || !ownsReport(req)) {
    await clearStateFor(req);
    return { actions: [{ kind: "message", html: esc(req.t("bot.core.stale")) }], journal: note("n.input", "invalid") };
  }
  const value = parseReportTime(text);
  if (!value) {
    return {
      actions: [{ kind: "message", html: esc(req.t("bot.notify.time.invalid")), forceReply: { placeholder: req.t("bot.notify.time.placeholder") } }],
      journal: note("n.input", "invalid"),
    };
  }
  await clearStateFor(req);
  if (!(await applyPatch(req, { dailyReportTime: value }))) return timeReply(req, [{ kind: "message", html: esc(req.t("bot.notify.conflict")) }], note("n.input", "refused"));
  return timeReply(req, [{ kind: "message", html: esc(req.t("bot.notify.time.saved", { time: value })) }], note("n.input", "ok", { type: "link", id: req.link.id }));
}

export const NOTIFY_SCREEN: Screen = {
  ns: NS.notify,
  requiredAny: [],
  verbs: {
    [VERBS.entry]: async (req) => homeReply(req),
    [VERBS.notify.toggle]: toggle,
    [VERBS.notify.time]: time,
    [VERBS.notify.day]: day,
  },
  onStateInput,
};
