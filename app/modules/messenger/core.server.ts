/**
 * Етап 8: ядро месенджер-бота (контракт S8-0, реалізація S8-1A; docs/stage8-design.md §3, §5, §6).
 *
 * processInbound (одне вхідне оновлення від транспорту — вебхук Telegram S8-1B або симулятор демо):
 *  1. Дедуплікація: рядок messenger_journal вставляється ПЕРШИМ (унікальний (channel, update_id)); повтор → "duplicate",
 *     нічого не надсилається.
 *  2. Лише особистий чат (групи / канали → "ignored", без відповіді).
 *  3. Обмеження частоти: > MESSENGER_LIMITS.inboundPerMinute рядків журналу з цієї адреси за 60 с → "rate_limited" без
 *     обробки (попередження — не частіше разу на хвилину).
 *  4. Прив'язка: «/start <код>» / «/link <код>» → використання коду (links.server.ts; > linkFailuresPerHour невдалих
 *     спроб за годину з чату → мовчазне ігнорування). Без прив'язки — лише пояснення (/start, /help, /lang) або «бот
 *     приватний». Вимкнена власником прив'язка → «доступ вимкнено».
 *  5. Політика власника (settings "telegram"): enabled = false → жодної обробки (і прив'язки кодом): активно
 *     прив'язаний чат отримує «бот вимкнено власником» не частіше разу на годину, решта — мовчки (дедуплікація й журнал
 *     — як завжди); працівник при allowStaff = false → відмова.
 *  6. Актор ЗНОВУ з поточними правами (resolveStoredActor): null або без жодного дозволу (вимкнений працівник) →
 *     «доступ вимкнено».
 *  7. Маршрут: кнопка (decodeRoute; "cf" → підтвердження; інше → екран із перевіркою Screen.requiredAny / ownerOnly →
 *     дієслово), команда (/start, /menu, /orders …), текст (кнопка постійної клавіатури → стан розмови → номер
 *     замовлення → розбір фраз interpreter → підказка й меню), голос (не підключено), інше (ввічлива відмова).
 *  8. Кожне натискання отримує OutAnswer ПЕРШОЮ дією (T47/T78). Помилки: ForbiddenError → «немає прав», DomainError →
 *     переклад, NotFoundError → «не знайдено», інше → загальна помилка + logger.error (тип / код, без тексту й адреси).
 *  9. Доставка deps.transport.deliver(address, дії) — ядро доставляє САМЕ (повернені actions — уже доставлені, для
 *     журналу маршруту й тестів); повідомлення з постійною клавіатурою І inline-кнопками / ForceReply ділиться на два
 *     (separateReplyKeyboards — одна розмітка на повідомлення, T71); id повідомлення з confirmationId →
 *     messenger_confirmations.message_id; рядок журналу завершується (дія, результат, прив'язка, актор, ціль, тривалість
 *     — без тексту й адреси).
 * 10. Демо: async-дія після «Підтвердити» і відкладене читання (startDeferredAction) виконуються одразу після доставки
 *     (той самий запит, свій рядок журналу kind "job"); у робочому режимі — завдання messenger.action.
 *
 * runConfirmedAction — виконання рядка підтвердження в стані «executing» (завдання messenger.action; у демо — ядро):
 * прив'язка активна → актор знову → політика → дозволи дії → виконання → CAS executing → done / failed → результат
 * редагує повідомлення підтвердження (або хід), додаткові дії (документи) — після нього; журнал kind "job".
 */
import type { Actor } from "~/domain/permissions";
import { makeT, type TFunction } from "~/i18n";
import type { Locale } from "~/i18n/types";
import { runtimeErrorLogFields } from "~/db/client.server";
import { logger } from "~/lib/logger.server";
import { resolveStoredActor } from "~/modules/bulk-operations/actor.server";
import type { ServiceContext } from "~/server/types";
import { actorIsActive, screenAccess } from "./access.server";
import { decodeRoute, NS, VERBS, type Route } from "./callbacks";
import {
  attachConfirmationMessage,
  executeConfirmation,
  handleConfirmCallback,
  safeDeliver,
  type ExecutionReport,
} from "./confirm.server";
import { MESSENGER_LIMITS, SIMULATOR_ADDRESS_PREFIX, type JournalKind } from "./constants";
import { describeError } from "./errors.server";
import { parseCommand } from "./interpreter";
import { addressSha256, beginJournal, countRecentJournal, finishJournal, journalJob } from "./journal.server";
import { findLinkForAddress, localeFromLanguageCode, redeemLinkCode, toLinkView, touchLink, type LinkRow, type RedeemRefusal } from "./links.server";
import { loadBotPolicy, policyAllowsActor } from "./policy.server";
import { getScreen } from "./registry";
import { esc, note, separateReplyKeyboards } from "./render";
import { registerBuiltinScreens } from "./screens/index.server";
import { mainMenuKeyboard, mainMenuReply, sectionForLabel } from "./screens/menu.server";
import { clearStateFor } from "./state.server";
import type {
  BotPolicy,
  BotReply,
  BotRequest,
  ChannelCapabilities,
  InboundEnvelope,
  InboundEvent,
  InboundResult,
  JournalNote,
  MessengerTransport,
  OutAction,
} from "./types";

export interface CoreDeps {
  /** Контекст середовища (база, перевізники, Shopify, час); актор замінюється на прив'язаного користувача. */
  ctx: ServiceContext;
  transport: MessengerTransport;
  /** OWNER_SHOPIFY_USER_IDS (робочий режим) — для resolveStoredActor. */
  ownerIds: ReadonlySet<string>;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** Номер замовлення текстом: «1001» або «#1001» (3–10 цифр). */
export const ORDER_NUMBER_TEXT_RE = /^#?(\d{3,10})$/;

/** Команди прив'язаного чату → маршрут екрана (docs/stage8-design.md §7). /cancel, /link — окремо. */
export const COMMAND_ROUTES: Readonly<Record<string, Route>> = {
  start: { ns: NS.menu, verb: VERBS.entry, args: [] },
  menu: { ns: NS.menu, verb: VERBS.entry, args: [] },
  help: { ns: NS.help, verb: VERBS.entry, args: [] },
  orders: { ns: NS.orders, verb: VERBS.entry, args: [] },
  find: { ns: NS.orders, verb: VERBS.orders.askNumber, args: [] },
  problems: { ns: NS.orders, verb: VERBS.orders.problems, args: [] },
  waybills: { ns: NS.waybills, verb: VERBS.entry, args: [] },
  stock: { ns: NS.stock, verb: VERBS.entry, args: [] },
  production: { ns: NS.stock, verb: VERBS.stock.batches, args: [] },
  finance: { ns: NS.finance, verb: VERBS.entry, args: [] },
  notifications: { ns: NS.notify, verb: VERBS.entry, args: [] },
  settings: { ns: NS.settings, verb: VERBS.entry, args: [] },
  lang: { ns: NS.settings, verb: VERBS.entry, args: [] },
  logout: { ns: NS.settings, verb: VERBS.settings.logout, args: [] },
};

/** Команди, на які бот без прив'язки відповідає поясненням «як прив'язати». */
const UNLINKED_HELP_COMMANDS: ReadonlySet<string> = new Set(["help", "lang", "start", "link"]);

export function journalKindOf(event: InboundEvent): JournalKind {
  switch (event.kind) {
    case "start":
      return "start";
    case "command":
      return "command";
    case "text":
      return "text";
    case "callback":
      return "callback";
    case "voice":
      return "voice";
    default:
      return "other";
  }
}

/** Назва дії журналу для маршруту: «<простір>.<дієслово>». */
function routeAction(route: Pick<Route, "ns" | "verb">): string {
  return `${route.ns}.${route.verb}`;
}

/** Код прив'язки з події: /start <код> або /link <код>; інакше null. */
function linkCodeOf(event: InboundEvent): string | null {
  if (event.kind === "start") return event.payload && event.payload.trim() ? event.payload.trim() : null;
  if (event.kind === "command" && event.command === "link") return event.args.trim() ? event.args.trim() : null;
  return null;
}

/** Адреси одного виду (обидві симулятора або обидві каналу) — повідомлення старому чату йде тим самим транспортом. */
function sameAddressKind(a: string, b: string): boolean {
  return a.startsWith(SIMULATOR_ADDRESS_PREFIX) === b.startsWith(SIMULATOR_ADDRESS_PREFIX);
}

/** Текст користувачу: на натискання — коротке сповіщення (якщо вміщається), інакше повідомлення. */
function textAction(event: InboundEvent, text: string, caps: ChannelCapabilities): OutAction {
  if (event.kind === "callback" && Array.from(text).length <= caps.maxAnswerLength) return { kind: "answer", callbackId: "", text, alert: true };
  return { kind: "message", html: esc(text) };
}

function textReply(req: Pick<BotRequest, "event" | "caps">, text: string, journal: JournalNote): BotReply {
  return { actions: [textAction(req.event, text, req.caps)], journal };
}

/**
 * Остаточні дії: на натискання — рівно одна OutAnswer ПЕРШОЮ (текст / alert — з першої відповіді екрана, callbackId —
 * події); на інші події відповіді на кнопку прибираються.
 */
function finalizeActions(event: InboundEvent, actions: readonly OutAction[], caps: ChannelCapabilities): OutAction[] {
  const rest = actions.filter((a) => a.kind !== "answer");
  if (event.kind !== "callback") return rest;
  const first = actions.find((a): a is Extract<OutAction, { kind: "answer" }> => a.kind === "answer");
  const text = first?.text ? Array.from(first.text).slice(0, caps.maxAnswerLength).join("") : "";
  return [{ kind: "answer", callbackId: event.callbackId, ...(text ? { text } : {}), ...(first?.alert ? { alert: true } : {}) }, ...rest];
}

interface Handled {
  actions: OutAction[];
  note: JournalNote;
  /** Нічого не надсилати (дубль, група, мовчазне обмеження) — навіть відповідь на кнопку. */
  silent?: boolean;
  linkId?: string | null;
  actor?: Pick<Actor, "id" | "role"> | null;
  /** Демо: підтвердження, які виконуються одразу після доставки. */
  inlineRuns?: string[];
  /** Повідомлення іншим чатам (старий чат після заміни прив'язки). */
  extra?: Array<{ address: string; actions: OutAction[] }>;
  /** Мова відповіді (прив'язки або клієнта) — для службових текстів доставки. */
  locale?: Locale;
}

interface Pass {
  journalId: number;
  addrSha: string;
  now: Date;
}

export async function processInbound(deps: CoreDeps, env: InboundEnvelope): Promise<InboundResult> {
  registerBuiltinScreens();
  const startedMs = Date.now();
  const db = deps.ctx.db;
  const now = deps.ctx.now();
  const kind = journalKindOf(env.event);
  const addrSha = addressSha256(env.channel, env.address);
  const journalId = await beginJournal(db, { channel: env.channel, updateId: env.updateId, addressSha256: addrSha, kind, at: now });
  if (journalId === null) return { actions: [], outcome: "duplicate", journalKind: kind };

  let handled: Handled;
  try {
    handled = await handleEnvelope(deps, env, { journalId, addrSha, now });
  } catch (e) {
    // Збій до екрана (база тощо): повідомлення «помилка» й журнал error — вебхук усе одно відповідає 200 (§3).
    const t = makeT(localeFromLanguageCode(env.sender.languageCode));
    const d = describeError(e, t, localeFromLanguageCode(env.sender.languageCode), "messenger.inbound_failed");
    handled = { actions: [textAction(env.event, d.text, deps.transport.caps)], note: { action: "none", outcome: d.outcome } };
  }

  const lt = makeT(handled.locale ?? localeFromLanguageCode(env.sender.languageCode));
  const actions = handled.silent
    ? []
    : separateReplyKeyboards(finalizeActions(env.event, handled.actions, deps.transport.caps), {
        shown: lt("bot.menu.keyboard"),
        removed: lt("bot.settings.keyboardRemoved"),
      });
  const ids = await safeDeliver(deps.transport, env.address, actions);
  const inline = [...(handled.inlineRuns ?? [])];
  try {
    if (handled.linkId) {
      for (let i = 0; i < actions.length; i++) {
        const a = actions[i]!;
        if (a.kind !== "message" || !a.confirmationId) continue;
        const status = await attachConfirmationMessage(db, a.confirmationId, handled.linkId, ids[i] ?? null);
        if (status === "executing" && deps.ctx.mode === "demo" && !inline.includes(a.confirmationId)) inline.push(a.confirmationId);
      }
    }
    for (const d of handled.extra ?? []) await safeDeliver(deps.transport, d.address, d.actions);
  } catch (e) {
    logger.error("messenger.after_delivery_failed", runtimeErrorLogFields(e));
  }
  await finishJournal(db, journalId, {
    action: handled.note.action,
    outcome: handled.note.outcome,
    linkId: handled.linkId ?? null,
    actor: handled.actor ?? null,
    targetType: handled.note.targetType ?? null,
    targetId: handled.note.targetId ?? null,
    durationMs: Date.now() - startedMs,
  });

  const delivered = [...actions];
  for (const id of inline) {
    try {
      delivered.push(...(await runConfirmed(deps, id)).delivered);
    } catch (e) {
      logger.error("messenger.inline_action_failed", runtimeErrorLogFields(e));
    }
  }
  return { actions: delivered, outcome: handled.note.outcome, journalKind: kind };
}

export async function runConfirmedAction(deps: CoreDeps, confirmationId: string): Promise<void> {
  await runConfirmed(deps, confirmationId);
}

/** Виконання + рядок журналу kind "job" (пропущене — без рядка). */
async function runConfirmed(deps: CoreDeps, confirmationId: string): Promise<ExecutionReport> {
  registerBuiltinScreens();
  const started = Date.now();
  const report = await executeConfirmation(deps, confirmationId);
  if (report.status !== "skipped") {
    await journalJob(deps.ctx.db, {
      channel: report.channel,
      addressSha256: report.address ? addressSha256(report.channel, report.address) : null,
      linkId: report.linkId,
      actor: report.actor,
      action: report.action,
      outcome: report.outcome,
      targetType: report.targetType ?? null,
      targetId: report.targetId ?? null,
      durationMs: Date.now() - started,
      at: deps.ctx.now(),
    });
  }
  return report;
}

// ---------------------------------------------------------------------------------------------------------------
// Обробка конверта
// ---------------------------------------------------------------------------------------------------------------

const silent = (action: string, outcome: JournalNote["outcome"]): Handled => ({ actions: [], note: { action, outcome }, silent: true });

async function handleEnvelope(deps: CoreDeps, env: InboundEnvelope, pass: Pass): Promise<Handled> {
  const db = deps.ctx.db;
  if (env.chatType !== "private") return silent("none", "ignored");

  const minuteAgo = new Date(pass.now.getTime() - MINUTE_MS);
  // Лише вхідні оновлення цього чату: фонові дії й сповіщення бота (kind job / notification) не обмежують користувача.
  if ((await countRecentJournal(db, pass.addrSha, minuteAgo, { excludeId: pass.journalId, inboundOnly: true })) >= MESSENGER_LIMITS.inboundPerMinute) {
    if ((await countRecentJournal(db, pass.addrSha, minuteAgo, { action: "limit.notice", excludeId: pass.journalId })) > 0) {
      return silent("limit.silent", "rate_limited");
    }
    const link = await findLinkForAddress(db, env.channel, env.address);
    const t = makeT(link ? linkLocale(link) : localeFromLanguageCode(env.sender.languageCode));
    return { actions: [textAction(env.event, t("bot.core.rateLimited"), deps.transport.caps)], note: { action: "limit.notice", outcome: "rate_limited" } };
  }

  const policy = await loadBotPolicy(db);
  const found = await findLinkForAddress(db, env.channel, env.address);
  const locale = found ? linkLocale(found) : localeFromLanguageCode(env.sender.languageCode);
  const t = makeT(locale);
  if (!policy.enabled) return { ...(await disabledFlow(deps, env, pass, found, t)), locale };

  const code = linkCodeOf(env.event);
  if (code !== null) return redeemFlow(deps, env, pass, { code, found, t });
  if (!found) return { ...unlinkedFlow(env, t, deps.transport.caps), locale };

  const linkRef = { linkId: found.id, locale };
  if (found.status !== "active") {
    return { actions: [textAction(env.event, t("bot.core.accessDisabled"), deps.transport.caps)], note: { action: "access", outcome: "forbidden" }, ...linkRef };
  }
  const actor = await resolveStoredActor(db, found.actorId, { mode: deps.ctx.mode, ownerIds: deps.ownerIds });
  if (!actorIsActive(actor)) {
    return { actions: [textAction(env.event, t("bot.core.accessDisabled"), deps.transport.caps)], note: { action: "access", outcome: "forbidden" }, ...linkRef };
  }
  if (!policyAllowsActor(policy, actor)) {
    return { actions: [textAction(env.event, t("bot.core.staffNotAllowed"), deps.transport.caps)], note: { action: "policy", outcome: "forbidden" }, ...linkRef, actor };
  }
  await touchLink(db, found.id, pass.now);
  const req = buildRequest(deps, env, found, actor, policy, pass.now);
  const r = await dispatchEvent(req);
  return { actions: r.reply.actions, note: r.reply.journal, ...linkRef, actor, inlineRuns: r.inlineRun ? [r.inlineRun] : [] };
}

function linkLocale(link: Pick<LinkRow, "locale">): Locale {
  return link.locale === "en" ? "en" : "uk";
}

/**
 * Бот вимкнено власником (telegram.enabled = false): жодної обробки, навіть прив'язки кодом. Активно прив'язаний чат
 * отримує «бот вимкнено власником» не частіше разу на годину (рядок журналу policy.notice); решта — мовчки.
 */
async function disabledFlow(deps: CoreDeps, env: InboundEnvelope, pass: Pass, found: LinkRow | null, t: TFunction): Promise<Handled> {
  if (!found || found.status !== "active") return silent("policy.off", "ignored");
  const hourAgo = new Date(pass.now.getTime() - HOUR_MS);
  if ((await countRecentJournal(deps.ctx.db, pass.addrSha, hourAgo, { action: "policy.notice", excludeId: pass.journalId })) > 0) {
    return { ...silent("policy.silent", "refused"), linkId: found.id };
  }
  return {
    actions: [textAction(env.event, t("bot.core.disabledByOwner"), deps.transport.caps)],
    note: { action: "policy.notice", outcome: "refused" },
    linkId: found.id,
  };
}

function buildRequest(deps: CoreDeps, env: InboundEnvelope, link: LinkRow, actor: Actor, policy: BotPolicy, now: Date): BotRequest {
  const locale = linkLocale(link);
  return {
    ctx: { ...deps.ctx, actor },
    actor,
    link: toLinkView(link, now),
    locale,
    t: makeT(locale),
    caps: deps.transport.caps,
    policy,
    event: env.event,
    messageId: env.event.kind === "callback" ? env.event.messageId : null,
  };
}

function unlinkedFlow(env: InboundEnvelope, t: TFunction, caps: ChannelCapabilities): Handled {
  const e = env.event;
  const explain = e.kind === "start" || (e.kind === "command" && UNLINKED_HELP_COMMANDS.has(e.command));
  if (explain) {
    return { actions: [{ kind: "message", html: `${esc(t("bot.core.private"))}\n\n${esc(t("bot.core.howToLink"))}` }], note: { action: "link.explain", outcome: "not_linked" } };
  }
  return { actions: [textAction(e, t("bot.core.private"), caps)], note: { action: "private", outcome: "not_linked" } };
}

const REDEEM_REFUSALS: Readonly<Record<RedeemRefusal, { key: string; outcome: JournalNote["outcome"] }>> = {
  invalid: { key: "bot.link.invalid", outcome: "invalid" },
  chat_taken: { key: "bot.link.chatTaken", outcome: "refused" },
  staff_not_allowed: { key: "bot.link.staffNotAllowed", outcome: "forbidden" },
  actor_inactive: { key: "bot.link.actorInactive", outcome: "forbidden" },
  link_disabled: { key: "bot.link.linkDisabled", outcome: "forbidden" },
};

async function redeemFlow(
  deps: CoreDeps,
  env: InboundEnvelope,
  pass: Pass,
  input: { code: string; found: LinkRow | null; t: TFunction },
): Promise<Handled> {
  const db = deps.ctx.db;
  const { t } = input;
  const failures = await countRecentJournal(db, pass.addrSha, new Date(pass.now.getTime() - HOUR_MS), {
    action: "link.redeem",
    outcome: "invalid",
    excludeId: pass.journalId,
  });
  // Після linkFailuresPerHour невдалих спроб за годину — мовчки (навіть чинний код), без зміни бази.
  if (failures >= MESSENGER_LIMITS.linkFailuresPerHour) return silent("link.redeem", "ignored");
  const activeLinkId = input.found?.status === "active" ? input.found.id : null;
  const r = await redeemLinkCode(db, {
    channel: env.channel,
    address: env.address,
    sender: env.sender,
    code: input.code,
    now: pass.now,
    mode: deps.ctx.mode,
    ownerIds: deps.ownerIds,
  });
  if (!r.ok) {
    const refusal = REDEEM_REFUSALS[r.reason];
    return {
      actions: [{ kind: "message", html: esc(t(refusal.key)) }],
      note: { action: "link.redeem", outcome: refusal.outcome },
      linkId: activeLinkId,
      locale: input.found ? linkLocale(input.found) : localeFromLanguageCode(env.sender.languageCode),
    };
  }
  const lt = makeT(linkLocale(r.link));
  const req = { actor: r.actor, t: lt, caps: deps.transport.caps };
  const intro = r.alreadyLinked ? lt("bot.link.alreadyLinked") : lt("bot.link.done", { role: lt(`bot.link.role.${r.actor.role}`) });
  const extra: Handled["extra"] = [];
  if (r.previousAddress && sameAddressKind(r.previousAddress, env.address)) {
    const ot = makeT(r.previousLocale ?? "uk");
    extra.push({ address: r.previousAddress, actions: [{ kind: "message", html: esc(ot("bot.link.movedAway")), replyKeyboard: "remove" }] });
  }
  return {
    actions: mainMenuReply(req, intro).actions,
    note: { action: "link.redeem", outcome: "ok", targetType: "link", targetId: r.link.id },
    linkId: r.link.id,
    actor: r.actor,
    extra,
    locale: linkLocale(r.link),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Маршрутизація прив'язаного чату
// ---------------------------------------------------------------------------------------------------------------

interface Dispatched {
  reply: BotReply;
  inlineRun: string | null;
}

const plain = (reply: BotReply): Dispatched => ({ reply, inlineRun: null });

async function dispatchEvent(req: BotRequest): Promise<Dispatched> {
  const e = req.event;
  switch (e.kind) {
    case "start":
      if (req.link.state) await clearStateFor(req);
      return plain(await dispatchRoute(req, COMMAND_ROUTES.start!, "command"));
    case "command":
      return plain(await commandReply(req, e.command, e.args));
    case "callback":
      return callbackReply(req, e.data);
    case "text":
      return plain(await textInput(req, e.text));
    case "voice":
      return plain({ actions: [{ kind: "message", html: esc(req.t("bot.core.voice")) }], journal: note("voice", "refused") });
    default:
      return plain({ actions: [{ kind: "message", html: esc(req.t("bot.core.unsupported")) }], journal: note("unsupported", "refused") });
  }
}

async function commandReply(req: BotRequest, command: string, args: string): Promise<BotReply> {
  if (command === "cancel") {
    const had = await clearStateFor(req);
    return { actions: [{ kind: "message", html: esc(req.t(had ? "bot.core.cancelled" : "bot.core.nothingToCancel")) }], journal: note("cmd.cancel") };
  }
  // Команда — явна навігація: незавершене покрокове введення скасовується.
  if (req.link.state) await clearStateFor(req);
  if (command === "find") {
    const m = ORDER_NUMBER_TEXT_RE.exec(args.trim());
    if (m) return dispatchRoute(req, { ns: NS.orders, verb: VERBS.orders.byNumber, args: [m[1]!] }, "command");
  }
  const route = Object.hasOwn(COMMAND_ROUTES, command) ? COMMAND_ROUTES[command] : undefined;
  if (!route) {
    return {
      actions: [{ kind: "message", html: esc(req.t("bot.core.unknownCommand")), replyKeyboard: mainMenuKeyboard(req) }],
      journal: note("cmd.unknown", "invalid"),
    };
  }
  return dispatchRoute(req, route, "command");
}

async function callbackReply(req: BotRequest, data: string): Promise<Dispatched> {
  const route = decodeRoute(data);
  if (!route) return plain(textReply(req, req.t("bot.core.stale"), note("cb.invalid", "invalid")));
  // Кнопка іншого розділу (зокрема підтвердження) — незавершене введення цього стану більше не чекаємо.
  if (req.link.state && req.link.state.ns !== route.ns) await clearStateFor(req);
  if (route.ns === NS.confirm) return handleConfirmCallback(req, route.verb, route.args);
  return plain(await dispatchRoute(req, route, "callback"));
}

async function textInput(req: BotRequest, raw: string): Promise<BotReply> {
  const text = raw.trim();
  // Кнопка постійної клавіатури — явна навігація (раніше за стан розмови).
  const section = sectionForLabel(text);
  if (section) {
    if (req.link.state) await clearStateFor(req);
    return dispatchRoute(req, { ns: section, verb: VERBS.entry, args: [] }, "text");
  }
  const state = req.link.state;
  if (state) {
    const screen = getScreen(state.ns);
    const onInput = screen?.onStateInput;
    if (screen && onInput && screenAccess(screen, req.actor) === "ok") {
      return guarded(req, `${state.ns}.input`, () => onInput(req, state, text));
    }
    await clearStateFor(req);
  }
  const number = ORDER_NUMBER_TEXT_RE.exec(text);
  if (number) return dispatchRoute(req, { ns: NS.orders, verb: VERBS.orders.byNumber, args: [number[1]!] }, "text");
  const intent = parseCommand(text, req.locale);
  if (intent) return dispatchRoute(req, intent.route, "text");
  return {
    actions: [{ kind: "message", html: esc(req.t("bot.core.notUnderstood")), replyKeyboard: mainMenuKeyboard(req) }],
    journal: note("text.unknown", "invalid"),
  };
}

/** Екран маршруту: зареєстрований → доступ (requiredAny / ownerOnly) → дієслово → обробник (помилки → відповідь). */
async function dispatchRoute(req: BotRequest, route: Route, source: "callback" | "command" | "text"): Promise<BotReply> {
  const action = routeAction(route);
  const screen = getScreen(route.ns);
  const handler = screen && Object.hasOwn(screen.verbs, route.verb) ? screen.verbs[route.verb] : undefined;
  if (!screen || !handler) {
    // Застаріла / підроблена кнопка або розділ, якого ще немає.
    return source === "callback"
      ? textReply(req, req.t("bot.core.stale"), note(action, "invalid"))
      : { actions: [{ kind: "message", html: esc(req.t("bot.core.unavailable")) }], journal: note(action, "not_found") };
  }
  const access = screenAccess(screen, req.actor);
  if (access !== "ok") return textReply(req, req.t(access === "owner_only" ? "bot.core.ownerOnly" : "bot.core.forbidden"), note(action, "forbidden"));
  return guarded(req, action, () => handler(req, route.args));
}

/** Виклик екрана: помилка сервісу → текст користувачу й результат журналу (назва дії — маршрут). */
async function guarded(req: BotRequest, action: string, fn: () => Promise<BotReply>): Promise<BotReply> {
  try {
    return await fn();
  } catch (e) {
    const d = describeError(e, req.t, req.locale, "messenger.screen_failed");
    return textReply(req, d.text, note(action, d.outcome));
  }
}
