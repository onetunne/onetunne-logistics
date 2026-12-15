/**
 * Етап 8 (S8-1A): серверні підтвердження дій бота й відкладені важкі читання (docs/stage8-design.md §5.4).
 *
 * Підтвердження (createConfirmation / confirmationReply): рядок messenger_confirmations (pending) прив'язаний до чату
 * (link_id), актора, назви дії й SHA-256 канонічного payload; строк — MESSENGER_LIMITS.confirmationTtlMs; id — у кнопках
 * «cf:y:<id>» / «cf:n:<id>». Натискання «Підтвердити» (handleConfirmCallback):
 *   та сама прив'язка І той самий актор → pending → не прострочене (інакше CAS → expired) → зареєстрована дія з
 *   підтвердженням → дозволи й ownerOnly ПОТОЧНОГО актора → def.parse(payload) → CAS pending → executing за version
 *   (подвійне натискання / повтор нічого не повторює) →
 *     async: робочий режим — завдання messenger.action {confirmationId} (dedupe msgr-act:<id>, початок через
 *            DEFERRED_JOB_DELAY_MS — D2: ядро встигає показати «⏳ Виконую…», і швидкий результат завдання його не
 *            перезапише) у тій самій транзакції і «⏳ Виконую…»; демо — виконання одразу після доставки відповіді;
 *     інакше — виконання зараз, CAS executing → done / failed, результат замінює повідомлення підтвердження.
 *   Повторна доставка ТОГО САМОГО натискання після збою процесу посеред синхронної дії (BotRequest.redelivered — ядро
 *   перехопило незавершений рядок журналу): рядок у стані «executing» синхронної дії виконується знову (CAS executing →
 *   executing за version — лише одна повторна обробка; синхронні дії ідемпотентні: перевірка, поле з очікуваною
 *   версією, повторна синхронізація, масові дії CAS, «Запаковано» — already_packed, приймання — operationId = id
 *   підтвердження, партія — позначка id підтвердження). Без redelivered — як і раніше «Дія вже виконується».
 *   «Скасувати» → CAS pending → cancelled; /cancel скасовує так само всі чинні pending цього чату (cancelPendingConfirmations).
 * Відкладене важке читання (startDeferredAction, дія з confirm: false): без кнопки підтвердження — рядок одразу
 *   «executing», повідомлення про хід (його id ядро зберігає) і те саме завдання messenger.action (у демо — одразу після
 *   відповіді). Дію з confirm: false не запустити через cf:y, а дію з підтвердженням — через startDeferredAction. Поки
 *   така сама дія (прив'язка, назва, SHA-256 payload) ще виконується — другий рядок і друге завдання не створюються
 *   (A4: «Дія вже виконується»; перевірка й вставка — під рекомендаційним блокуванням).
 * Завершений стан (done, failed, cancelled, expired) дії з персональними даними в payload (PERSONAL_DATA_PAYLOAD_ACTIONS —
 *   нове значення поля доставки) — у тій самій інструкції payload → {}, payload_sha256 → sha256("{}") (B7: введене
 *   значення не зберігається й не відновлюється перебором хешу). Payload інших дій (id, коди, кількості) лишається до
 *   24-годинного очищення (journal.server.ts): повтор того самого підтвердження читає його (S8-2B, «already_created»).
 * Виконання з завдання (executeConfirmation, ядро — runConfirmedAction): прив'язка активна → актор ЗНОВУ з поточними
 *   правами → політика → дозволи дії → parse → execute → CAS executing → done / failed → редагування повідомлення
 *   підтвердження (або хід) результатом + додаткові дії (документи) після нього.
 */
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { messengerConfirmations } from "~/db/schema";
import { can, ForbiddenError, type Actor } from "~/domain/permissions";
import { makeT, type TFunction } from "~/i18n";
import { logger } from "~/lib/logger.server";
import { DomainError } from "~/lib/errors";
import { resolveStoredActor } from "~/modules/bulk-operations/actor.server";
import { canonicalJson, sha256Hex } from "~/modules/commands/journal.server";
import { enqueueJob } from "~/modules/jobs/queue.server";
import type { ServiceContext } from "~/server/types";
import { runtimeErrorLogFields } from "~/db/client.server";
import { actionAccess, actorIsActive } from "./access.server";
import { encodeRoute, NS, VERBS } from "./callbacks";
import {
  CONFIRMATION_TERMINAL_STATUSES,
  MESSENGER_LIMITS,
  type ConfirmationStatus,
  type MessengerChannel,
  type MessengerOutcome,
} from "./constants";
import { describeError, RESULT_CODE_RE } from "./errors.server";
import { actionJobDedupeKey, MESSENGER_JOB } from "./jobs";
import { finishedPayloadColumns } from "./journal.server";
import { getLinkById, toLinkView } from "./links.server";
import { loadBotPolicy, policyAllowsActor } from "./policy.server";
import { actionNeedsConfirmation, getAction } from "./registry";
import { esc, separateReplyKeyboards } from "./render";
import type {
  ActionDefinition,
  ActionRequest,
  ActionResult,
  BotReply,
  BotRequest,
  ChannelCapabilities,
  JournalNote,
  MessengerTransport,
  OutAction,
  OutButton,
} from "./types";

export type ConfirmationRow = typeof messengerConfirmations.$inferSelect;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Межа канонічного JSON payload (id + нові значення — кілька сотень символів). */
const PAYLOAD_MAX_CHARS = 8_000;
/**
 * Затримка завдання messenger.action у робочому режимі (відкладене читання й async-дія після «Підтвердити»): ядро
 * встигає доставити повідомлення про хід / «⏳ Виконую…» і зберегти його id, тож результат редагує саме його й не
 * перезаписується цим «⏳» (D2).
 */
export const DEFERRED_JOB_DELAY_MS = 2_000;
/** Спроб завдання messenger.action (помилки дії завершують підтвердження без повтору; повтор — лише збій інфраструктури). */
export const ACTION_JOB_MAX_ATTEMPTS = 3;
/** Клас рекомендаційного блокування відкладених дій («MSDA»; друге число — hashtext(прив'язка|дія|SHA-256 payload)). */
const DEFERRED_ACTION_LOCK_CLASS = 0x4d534441;
/** Скільки повідомлень підтверджень /cancel редагує (скасовуються в базі всі чинні). */
const CANCEL_EDIT_LIMIT = 10;

/** Залежності виконання (ті самі поля, що CoreDeps ядра). */
export interface ExecutionDeps {
  ctx: ServiceContext;
  transport: MessengerTransport;
  ownerIds: ReadonlySet<string>;
}

// ---------------------------------------------------------------------------------------------------------------
// Payload, рядки, переходи
// ---------------------------------------------------------------------------------------------------------------

/** Нормалізований payload (JSON-значення) і SHA-256 його канонічного JSON (ключі за абеткою). */
export function normalizePayload(payload: Record<string, unknown>): { payload: Record<string, unknown>; sha256: string } {
  const json = canonicalJson(payload);
  if (json.length > PAYLOAD_MAX_CHARS) throw new Error("messenger: confirmation payload is too large");
  const normalized: unknown = JSON.parse(json);
  if (!normalized || typeof normalized !== "object" || Array.isArray(normalized)) throw new Error("messenger: confirmation payload must be an object");
  return { payload: normalized as Record<string, unknown>, sha256: sha256Hex(json) };
}

export async function loadConfirmation(db: DbOrTx, id: string): Promise<ConfirmationRow | null> {
  if (!UUID_RE.test(id)) return null;
  const [row] = await db.select().from(messengerConfirmations).where(eq(messengerConfirmations.id, id));
  return row ?? null;
}

function isTerminal(status: ConfirmationStatus): boolean {
  return (CONFIRMATION_TERMINAL_STATUSES as readonly string[]).includes(status);
}

/** CAS переходу стану (з переліку from, за потреби — за version). Повертає, чи перехід відбувся. */
async function transition(
  db: DbOrTx,
  id: string,
  from: readonly ConfirmationStatus[],
  to: ConfirmationStatus,
  now: Date,
  opts: { resultCode?: string; version?: number } = {},
): Promise<boolean> {
  const rows = await db
    .update(messengerConfirmations)
    .set({
      status: to,
      version: sql`${messengerConfirmations.version} + 1`,
      // Завершений стан: payload з персональними даними і його хеш очищуються в тій самій інструкції (B7).
      ...(isTerminal(to) ? { finishedAt: now, ...finishedPayloadColumns() } : {}),
      ...(opts.resultCode !== undefined ? { resultCode: safeResultCode(opts.resultCode, to) } : {}),
    })
    .where(
      and(
        eq(messengerConfirmations.id, id),
        inArray(messengerConfirmations.status, [...from]),
        opts.version !== undefined ? eq(messengerConfirmations.version, opts.version) : undefined,
      ),
    )
    .returning({ id: messengerConfirmations.id });
  return rows.length === 1;
}

function safeResultCode(code: string, status: ConfirmationStatus): string {
  if (RESULT_CODE_RE.test(code)) return code;
  return status === "done" ? "ok" : "error";
}

/** executing → failed з кодом (завдання мертве, транспорту немає, …). Повертає, чи перехід відбувся. */
export function failExecutingConfirmation(db: DbOrTx, id: string, code: string, now: Date): Promise<boolean> {
  return transition(db, id, ["executing"], "failed", now, { resultCode: code });
}

/** Підсумковий стан виконання за результатом дії. */
function statusForOutcome(outcome: MessengerOutcome): "done" | "failed" {
  return outcome === "ok" || outcome === "confirmed" ? "done" : "failed";
}

/**
 * Ядро після доставки: запам'ятати id повідомлення з кнопками підтвердження / про хід (лише своєї прив'язки й лише
 * перший раз). Повертає стан підтвердження, якщо цей виклик його «прив'язав» до повідомлення (для запуску відкладеної
 * дії в демо), інакше null.
 */
export async function attachConfirmationMessage(
  db: DbOrTx,
  confirmationId: string,
  linkId: string,
  messageId: number | null,
): Promise<ConfirmationStatus | null> {
  if (!UUID_RE.test(confirmationId)) return null;
  if (messageId !== null && Number.isSafeInteger(messageId) && messageId > 0 && messageId <= 2_147_483_647) {
    const [row] = await db
      .update(messengerConfirmations)
      .set({ messageId })
      .where(and(eq(messengerConfirmations.id, confirmationId), eq(messengerConfirmations.linkId, linkId), isNull(messengerConfirmations.messageId)))
      .returning({ status: messengerConfirmations.status });
    return row?.status ?? null;
  }
  // Доставка не повернула id (збій каналу): стан — щоб відкладена дія в демо все одно виконалася (результат — новим повідомленням).
  const [row] = await db
    .select({ status: messengerConfirmations.status })
    .from(messengerConfirmations)
    .where(and(eq(messengerConfirmations.id, confirmationId), eq(messengerConfirmations.linkId, linkId), isNull(messengerConfirmations.messageId)));
  return row?.status ?? null;
}

// ---------------------------------------------------------------------------------------------------------------
// Відповіді
// ---------------------------------------------------------------------------------------------------------------

/** Кнопки «✅ Підтвердити» / «✖️ Скасувати» (≤ 41 байт даних кнопки). */
export function confirmButtons(t: TFunction, confirmationId: string): OutButton[][] {
  return [
    [
      { text: t("bot.confirm.yes"), callback: encodeRoute(NS.confirm, VERBS.confirm.yes, confirmationId) },
      { text: t("bot.confirm.no"), callback: encodeRoute(NS.confirm, VERBS.confirm.no, confirmationId) },
    ],
  ];
}

/** Редагування повідомлення (канал уміє й id відомий) або нове повідомлення. */
export function editOrSend(caps: ChannelCapabilities, messageId: number | null, html: string, buttons?: OutButton[][]): OutAction {
  const withButtons = buttons && buttons.length > 0 ? { buttons } : {};
  if (caps.supportsEdit && messageId !== null) return { kind: "edit", messageId, html, ...withButtons };
  return { kind: "message", html, ...withButtons };
}

function answer(text?: string): OutAction {
  // callbackId підставляє ядро (першою дією відповіді на натискання).
  return { kind: "answer", callbackId: "", ...(text ? { text } : {}) };
}

function confirmationTarget(id: string): Pick<JournalNote, "targetType" | "targetId"> {
  return { targetType: "confirmation", targetId: id };
}

function resultTarget(result: Pick<ActionResult, "targetType" | "targetId">, confirmationId: string): Pick<JournalNote, "targetType" | "targetId"> {
  return result.targetType && result.targetId ? { targetType: result.targetType, targetId: result.targetId } : confirmationTarget(confirmationId);
}

// ---------------------------------------------------------------------------------------------------------------
// Створення
// ---------------------------------------------------------------------------------------------------------------

export interface CreatedConfirmation {
  id: string;
  expiresAt: Date;
  /** Рядок кнопок «Підтвердити / Скасувати». */
  buttons: OutButton[][];
}

/** Перевіряє дію для запуску від імені req.actor: зареєстрована, потрібний вид підтвердження, дозволи, payload. */
function preparedAction(req: BotRequest, action: string, payload: Record<string, unknown>, confirm: boolean) {
  const def = getAction(action);
  if (!def || actionNeedsConfirmation(def) !== confirm) throw new DomainError("bot.core.actionUnavailable", 400);
  const access = actionAccess(def, req.actor);
  if (access === "owner_only") throw new ForbiddenError("finance.view");
  if (access !== "ok") throw new ForbiddenError(def.permissions.find((p) => !can(req.actor, p)) ?? "orders.view");
  def.parse(payload);
  return { def, ...normalizePayload(payload) };
}

/**
 * Нове підтвердження дії з confirm ≠ false від імені req.actor у чаті req.link (перевіряє дозволи й payload ЗАРАЗ;
 * перед виконанням — ще раз). Повідомлення з кнопками має нести confirmationId (ядро збереже id повідомлення).
 */
export async function createConfirmation(req: BotRequest, opts: { action: string; payload: Record<string, unknown> }): Promise<CreatedConfirmation> {
  const { def, payload, sha256 } = preparedAction(req, opts.action, opts.payload, true);
  const now = req.ctx.now();
  const expiresAt = new Date(now.getTime() + MESSENGER_LIMITS.confirmationTtlMs);
  const [row] = await req.ctx.db
    .insert(messengerConfirmations)
    .values({
      linkId: req.link.id,
      actorId: req.actor.id,
      action: def.name,
      payload,
      payloadSha256: sha256,
      status: "pending",
      createdAt: now,
      expiresAt,
    })
    .returning({ id: messengerConfirmations.id });
  return { id: row!.id, expiresAt, buttons: confirmButtons(req.t, row!.id) };
}

/**
 * Готова відповідь «перевірка → підтвердження»: html (уже екранований) + рядок «Підтвердіть протягом N хв» + кнопки.
 * Журнал — confirmation_required з ціллю-підтвердженням (дія — journalAction або назва дії).
 */
export async function confirmationReply(
  req: BotRequest,
  opts: { action: string; payload: Record<string, unknown>; html: string; journalAction?: string; extraButtons?: OutButton[][] },
): Promise<BotReply> {
  const c = await createConfirmation(req, { action: opts.action, payload: opts.payload });
  const minutes = Math.round(MESSENGER_LIMITS.confirmationTtlMs / 60_000);
  return {
    actions: [
      {
        kind: "message",
        html: `${opts.html}\n\n${esc(req.t("bot.confirm.validFor", { minutes }))}`,
        buttons: [...c.buttons, ...(opts.extraButtons ?? [])],
        confirmationId: c.id,
      },
    ],
    journal: { action: opts.journalAction ?? opts.action, outcome: "confirmation_required", ...confirmationTarget(c.id) },
  };
}

/** Коротке повідомлення: на натискання — сповіщення-відповідь (ядро ставить його першою дією), інакше — повідомлення. */
function notice(req: Pick<BotRequest, "event">, text: string): OutAction {
  return req.event.kind === "callback" ? answer(text) : { kind: "message", html: esc(text) };
}

/**
 * Відкладене важке читання (дія з confirm: false): перевіряє дозволи й payload ЗАРАЗ, вставляє рядок одразу в стані
 * «executing» і повертає повідомлення про хід (progressHtml — уже екранований HTML) з confirmationId. Робочий режим —
 * завдання messenger.action у тій самій транзакції; демо — ядро виконує дію одразу після доставки цієї відповіді.
 * Та сама дія цього чату з тим самим payload ще виконується (рядок «executing» у межах строку) → нового рядка й завдання
 * немає, відповідь «Дія вже виконується» (A4: повторні натискання не множать важкі PDF / експорти).
 */
export async function startDeferredAction(
  req: BotRequest,
  opts: { action: string; payload: Record<string, unknown>; progressHtml: string },
): Promise<BotReply> {
  const { def, payload, sha256 } = preparedAction(req, opts.action, opts.payload, false);
  const now = req.ctx.now();
  const expiresAt = new Date(now.getTime() + MESSENGER_LIMITS.confirmationTtlMs);
  const started = await req.ctx.db.transaction(async (tx) => {
    // Паралельні натискання тієї самої дії чекають одне одного: перевірка «вже виконується» і вставка — атомарні.
    await tx.execute(sql`select pg_advisory_xact_lock(${DEFERRED_ACTION_LOCK_CLASS}::int, hashtext(${`${req.link.id}|${def.name}|${sha256}`}))`);
    const [running] = await tx
      .select({ id: messengerConfirmations.id })
      .from(messengerConfirmations)
      .where(
        and(
          eq(messengerConfirmations.linkId, req.link.id),
          eq(messengerConfirmations.action, def.name),
          eq(messengerConfirmations.payloadSha256, sha256),
          eq(messengerConfirmations.status, "executing"),
          // «Завислий» рядок (процес упав посеред дії) не блокує нового запиту після строку.
          gt(messengerConfirmations.expiresAt, now),
        ),
      )
      .limit(1);
    if (running) return { id: running.id, reused: true };
    const [row] = await tx
      .insert(messengerConfirmations)
      .values({
        linkId: req.link.id,
        actorId: req.actor.id,
        action: def.name,
        payload,
        payloadSha256: sha256,
        status: "executing",
        createdAt: now,
        expiresAt,
      })
      .returning({ id: messengerConfirmations.id });
    if (req.ctx.mode !== "demo") {
      await enqueueJob(tx, MESSENGER_JOB.action, { confirmationId: row!.id }, {
        dedupeKey: actionJobDedupeKey(row!.id),
        runAt: new Date(now.getTime() + DEFERRED_JOB_DELAY_MS),
        maxAttempts: ACTION_JOB_MAX_ATTEMPTS,
      });
    }
    return { id: row!.id, reused: false };
  });
  if (started.reused) {
    return {
      actions: [notice(req, req.t("bot.confirm.alreadyRunning"))],
      journal: { action: def.name, outcome: "ignored", ...confirmationTarget(started.id) },
    };
  }
  return {
    actions: [{ kind: "message", html: opts.progressHtml, confirmationId: started.id }],
    journal: { action: def.name, outcome: "ok", ...confirmationTarget(started.id) },
  };
}

export interface CancelledConfirmation {
  id: string;
  action: string;
  messageId: number | null;
}

/**
 * /cancel (E20): усі ЧИННІ (pending, строк не минув) підтвердження цього чату й цього актора → cancelled (CAS у одній
 * інструкції — той самий перехід, що «✖️ Скасувати»; payload з персональними даними очищується). Повідомлення з кнопками (до CANCEL_EDIT_LIMIT
 * найновіших) — «Скасовано — нічого не змінено.» без кнопок. Повертає скасовані рядки й дії для чату.
 */
export async function cancelPendingConfirmations(req: BotRequest): Promise<{ cancelled: CancelledConfirmation[]; actions: OutAction[] }> {
  const now = req.ctx.now();
  const rows = await req.ctx.db
    .update(messengerConfirmations)
    .set({
      status: "cancelled",
      resultCode: "cancelled",
      finishedAt: now,
      ...finishedPayloadColumns(),
      version: sql`${messengerConfirmations.version} + 1`,
    })
    .where(
      and(
        eq(messengerConfirmations.linkId, req.link.id),
        eq(messengerConfirmations.actorId, req.actor.id),
        eq(messengerConfirmations.status, "pending"),
        gt(messengerConfirmations.expiresAt, now),
      ),
    )
    .returning({ id: messengerConfirmations.id, action: messengerConfirmations.action, messageId: messengerConfirmations.messageId, createdAt: messengerConfirmations.createdAt });
  const cancelled = [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).map(({ id, action, messageId }) => ({ id, action, messageId }));
  const html = esc(req.t("bot.confirm.cancelled"));
  const actions: OutAction[] = req.caps.supportsEdit
    ? cancelled
        .filter((c): c is CancelledConfirmation & { messageId: number } => c.messageId !== null)
        .slice(0, CANCEL_EDIT_LIMIT)
        .map((c) => ({ kind: "edit", messageId: c.messageId, html }))
    : [];
  return { cancelled, actions };
}

// ---------------------------------------------------------------------------------------------------------------
// Виконання
// ---------------------------------------------------------------------------------------------------------------

function storedPayload(def: ActionDefinition, row: ConfirmationRow): Record<string, unknown> {
  const raw = (row.payload ?? {}) as Record<string, unknown>;
  if (sha256Hex(canonicalJson(raw)) !== row.payloadSha256) throw new Error("messenger: confirmation payload digest mismatch");
  return def.parse(raw);
}

/** Виконує дію; будь-яка помилка → результат-відмова (підтвердження завершується без повтору дії). */
async function executeDefinition(def: ActionDefinition, areq: ActionRequest<Record<string, unknown>>): Promise<ActionResult> {
  try {
    return await def.execute(areq);
  } catch (e) {
    const d = describeError(e, areq.t, areq.locale, "messenger.action_failed");
    return { html: esc(d.text), outcome: d.outcome, code: d.code };
  }
}

/** CAS executing → done / failed за результатом. */
async function finishExecution(db: DbOrTx, id: string, result: ActionResult, now: Date): Promise<boolean> {
  const status = statusForOutcome(result.outcome);
  return transition(db, id, ["executing"], status, now, { resultCode: result.code });
}

export interface ConfirmCallbackResult {
  reply: BotReply;
  /** Демо: id підтвердження, яке ядро виконує одразу після доставки відповіді (async-дія). */
  inlineRun: string | null;
}

function toast(text: string, journal: JournalNote): ConfirmCallbackResult {
  return { reply: { actions: [answer(text)], journal }, inlineRun: null };
}

/** Натискання «cf:y:<id>» / «cf:n:<id>» (ядро вже перевірило прив'язку, актора й політику). */
export async function handleConfirmCallback(req: BotRequest, verb: string, args: readonly string[]): Promise<ConfirmCallbackResult> {
  const t = req.t;
  const id = args.length === 1 ? args[0]! : "";
  const verbAction = verb === VERBS.confirm.no ? "cf.n" : "cf.y";
  if ((verb !== VERBS.confirm.yes && verb !== VERBS.confirm.no) || !UUID_RE.test(id)) {
    return toast(t("bot.core.stale"), { action: verbAction, outcome: "invalid" });
  }
  const db = req.ctx.db;
  const row = await loadConfirmation(db, id);
  // Чуже підтвердження (інший чат або інший користувач) — так само «застаріла кнопка», без подробиць.
  if (!row || row.linkId !== req.link.id || row.actorId !== req.actor.id) {
    return toast(t("bot.core.stale"), { action: verbAction, outcome: row ? "forbidden" : "invalid" });
  }
  const target = confirmationTarget(row.id);
  const now = req.ctx.now();
  const messageId = req.messageId ?? row.messageId;
  const caps = req.caps;

  if (verb === VERBS.confirm.no) {
    if (row.status !== "pending" || !(await transition(db, row.id, ["pending"], "cancelled", now, { resultCode: "cancelled" }))) {
      return toast(t("bot.confirm.alreadyDone"), { action: row.action, outcome: "ignored", ...target });
    }
    return {
      reply: {
        actions: [answer(t("bot.confirm.cancelledShort")), editOrSend(caps, messageId, esc(t("bot.confirm.cancelled")))],
        journal: { action: row.action, outcome: "cancelled", ...target },
      },
      inlineRun: null,
    };
  }

  if (row.status === "executing") {
    const resumable = req.redelivered ? getAction(row.action) : undefined;
    if (!resumable || resumable.async || !actionNeedsConfirmation(resumable)) {
      return toast(t("bot.confirm.alreadyRunning"), { action: row.action, outcome: "ignored", ...target });
    }
    return resumeSync(req, row, resumable, messageId);
  }
  if (row.status === "expired") {
    return {
      reply: { actions: [answer(), editOrSend(caps, messageId, esc(t("bot.confirm.expired")))], journal: { action: row.action, outcome: "expired", ...target } },
      inlineRun: null,
    };
  }
  if (row.status !== "pending") return toast(t("bot.confirm.alreadyDone"), { action: row.action, outcome: "ignored", ...target });
  if (row.expiresAt.getTime() <= now.getTime()) {
    await transition(db, row.id, ["pending"], "expired", now, { resultCode: "expired" });
    return {
      reply: { actions: [answer(), editOrSend(caps, messageId, esc(t("bot.confirm.expired")))], journal: { action: row.action, outcome: "expired", ...target } },
      inlineRun: null,
    };
  }
  const def = getAction(row.action);
  if (!def || !actionNeedsConfirmation(def)) {
    await transition(db, row.id, ["pending"], "failed", now, { resultCode: "not_confirmable" });
    return toast(t("bot.core.stale"), { action: row.action, outcome: "invalid", ...target });
  }
  const access = actionAccess(def, req.actor);
  if (access !== "ok") {
    await transition(db, row.id, ["pending"], "cancelled", now, { resultCode: "forbidden" });
    const text = t(access === "owner_only" ? "bot.core.ownerOnly" : "bot.core.forbidden");
    return { reply: { actions: [answer(), editOrSend(caps, messageId, esc(text))], journal: { action: row.action, outcome: "forbidden", ...target } }, inlineRun: null };
  }
  let payload: Record<string, unknown>;
  try {
    payload = storedPayload(def, row);
  } catch {
    await transition(db, row.id, ["pending"], "failed", now, { resultCode: "invalid_payload" });
    return {
      reply: { actions: [answer(), editOrSend(caps, messageId, esc(t("bot.core.invalidInput")))], journal: { action: row.action, outcome: "invalid", ...target } },
      inlineRun: null,
    };
  }

  if (def.async) {
    const won = await db.transaction(async (tx) => {
      const ok = await transition(tx, row.id, ["pending"], "executing", now, { version: row.version });
      if (ok && req.ctx.mode !== "demo") {
        // D2: початок через DEFERRED_JOB_DELAY_MS — спершу ядро редагує повідомлення на «⏳ Виконую…», лише потім завдання
        // редагує його результатом (інакше швидкий результат могло б перезаписати «⏳»).
        await enqueueJob(tx, MESSENGER_JOB.action, { confirmationId: row.id }, {
          dedupeKey: actionJobDedupeKey(row.id),
          runAt: new Date(now.getTime() + DEFERRED_JOB_DELAY_MS),
          maxAttempts: ACTION_JOB_MAX_ATTEMPTS,
        });
      }
      return ok;
    });
    if (!won) return toast(t("bot.confirm.alreadyRunning"), { action: row.action, outcome: "ignored", ...target });
    return {
      reply: { actions: [answer(), editOrSend(caps, messageId, esc(t("bot.confirm.executing")))], journal: { action: row.action, outcome: "confirmed", ...target } },
      inlineRun: req.ctx.mode === "demo" ? row.id : null,
    };
  }

  if (!(await transition(db, row.id, ["pending"], "executing", now, { version: row.version }))) {
    return toast(t("bot.confirm.alreadyRunning"), { action: row.action, outcome: "ignored", ...target });
  }
  return runSync(req, row, def, payload, messageId);
}

/** Синхронна дія після переходу в «executing»: виконання → CAS executing → done / failed → результат у повідомленні. */
async function runSync(
  req: BotRequest,
  row: ConfirmationRow,
  def: ActionDefinition,
  payload: Record<string, unknown>,
  messageId: number | null,
): Promise<ConfirmCallbackResult> {
  const result = await executeDefinition(def, {
    ctx: req.ctx,
    actor: req.actor,
    link: req.link,
    locale: req.locale,
    t: req.t,
    caps: req.caps,
    policy: req.policy,
    payload,
    confirmationId: row.id,
  });
  await finishExecution(req.ctx.db, row.id, result, req.ctx.now());
  return {
    reply: {
      actions: [answer(), editOrSend(req.caps, messageId, result.html, result.buttons), ...(result.extra ?? [])],
      journal: { action: row.action, outcome: result.outcome, ...resultTarget(result, row.id) },
    },
    inlineRun: null,
  };
}

/**
 * Повторна доставка натискання «Підтвердити», перша обробка якого впала посеред синхронної дії (рядок «executing»):
 * права ПОТОЧНОГО актора → payload → CAS executing → executing за version (паралельна повторна доставка нічого не
 * повторює) → та сама ідемпотентна дія.
 */
async function resumeSync(req: BotRequest, row: ConfirmationRow, def: ActionDefinition, messageId: number | null): Promise<ConfirmCallbackResult> {
  const t = req.t;
  const db = req.ctx.db;
  const now = req.ctx.now();
  const target = confirmationTarget(row.id);
  const access = actionAccess(def, req.actor);
  if (access !== "ok") {
    await transition(db, row.id, ["executing"], "cancelled", now, { resultCode: "forbidden" });
    const text = t(access === "owner_only" ? "bot.core.ownerOnly" : "bot.core.forbidden");
    return { reply: { actions: [answer(), editOrSend(req.caps, messageId, esc(text))], journal: { action: row.action, outcome: "forbidden", ...target } }, inlineRun: null };
  }
  let payload: Record<string, unknown>;
  try {
    payload = storedPayload(def, row);
  } catch {
    await transition(db, row.id, ["executing"], "failed", now, { resultCode: "invalid_payload" });
    return {
      reply: { actions: [answer(), editOrSend(req.caps, messageId, esc(t("bot.core.invalidInput")))], journal: { action: row.action, outcome: "invalid", ...target } },
      inlineRun: null,
    };
  }
  if (!(await transition(db, row.id, ["executing"], "executing", now, { version: row.version }))) {
    return toast(t("bot.confirm.alreadyRunning"), { action: row.action, outcome: "ignored", ...target });
  }
  logger.warn("messenger.confirmation_resumed", { action: row.action });
  return runSync(req, row, def, payload, messageId);
}

export interface ExecutionReport {
  /** skipped — рядка немає або він не «executing» (уже виконано / скасовано): нічого не зроблено. */
  status: "done" | "failed" | "skipped";
  action: string;
  outcome: MessengerOutcome;
  code: string | null;
  channel: MessengerChannel;
  linkId: string | null;
  /** Адреса чату — лише для журналу (SHA-256 обчислює ядро) і доставки; у звіт назовні не віддається. */
  address: string | null;
  actor: Actor | null;
  targetType?: JournalNote["targetType"];
  targetId?: string;
  /** Доставлені дії (редагування результатом + додаткові). */
  delivered: OutAction[];
}

/** Доставка без винятку назовні (збій каналу лише логується; дія вже виконана). */
export async function safeDeliver(transport: MessengerTransport, address: string, actions: readonly OutAction[]): Promise<Array<number | null>> {
  if (actions.length === 0) return [];
  try {
    return await transport.deliver(address, actions);
  } catch (e) {
    logger.warn("messenger.deliver_failed", { channel: transport.channel, actions: actions.length, ...runtimeErrorLogFields(e) });
    return actions.map(() => null);
  }
}

/**
 * Виконання рядка в стані «executing» (завдання messenger.action; у демо — ядро одразу після відповіді). Без винятків
 * від дії: її помилка → failed + повідомлення. Збій бази — виняток (завдання повторить; сервіси ідемпотентні).
 */
export async function executeConfirmation(deps: ExecutionDeps, confirmationId: string): Promise<ExecutionReport> {
  const db = deps.ctx.db;
  const channel = deps.transport.channel;
  const row = await loadConfirmation(db, confirmationId);
  const base = { action: row?.action ?? "messenger.action", channel, linkId: row?.linkId ?? null, address: null, actor: null, code: null, delivered: [] };
  if (!row || row.status !== "executing") return { ...base, status: "skipped", outcome: "ignored" };
  const target = confirmationTarget(row.id);
  const link = await getLinkById(db, row.linkId);
  if (!link || link.status !== "active" || link.channel !== channel) {
    const code = !link || link.status !== "active" ? "link_inactive" : "channel_mismatch";
    await failExecutingConfirmation(db, row.id, code, deps.ctx.now());
    return { ...base, status: "failed", outcome: "refused", code, ...target };
  }
  const t = makeT(link.locale === "en" ? "en" : "uk");
  const deliver = async (html: string, buttons?: OutButton[][], extra: readonly OutAction[] = []): Promise<OutAction[]> => {
    // id повідомлення перечитується: у робочому режимі ядро могло зберегти його вже після постановки завдання.
    const fresh = await loadConfirmation(db, row.id);
    const actions = separateReplyKeyboards([editOrSend(deps.transport.caps, fresh?.messageId ?? row.messageId, html, buttons), ...extra], {
      shown: t("bot.menu.keyboard"),
      removed: t("bot.settings.keyboardRemoved"),
    });
    await safeDeliver(deps.transport, link.address, actions);
    return actions;
  };
  const refuse = async (code: string, text: string, outcome: MessengerOutcome, actor: Actor | null): Promise<ExecutionReport> => {
    await failExecutingConfirmation(db, row.id, code, deps.ctx.now());
    const delivered = await deliver(esc(text));
    return { ...base, address: link.address, actor, status: "failed", outcome, code, delivered, ...target };
  };

  const policy = await loadBotPolicy(db);
  if (!policy.enabled) return refuse("bot_disabled", t("bot.core.disabledByOwner"), "refused", null);
  const actor = await resolveStoredActor(db, link.actorId, { mode: deps.ctx.mode, ownerIds: deps.ownerIds });
  if (!actorIsActive(actor) || actor.id !== row.actorId) return refuse("actor_forbidden", t("bot.core.accessDisabled"), "forbidden", null);
  if (!policyAllowsActor(policy, actor)) return refuse("staff_not_allowed", t("bot.core.staffNotAllowed"), "forbidden", actor);
  const def = getAction(row.action);
  if (!def) return refuse("unknown_action", t("bot.core.actionUnavailable"), "refused", actor);
  const access = actionAccess(def, actor);
  if (access !== "ok") return refuse("forbidden", t(access === "owner_only" ? "bot.core.ownerOnly" : "bot.core.forbidden"), "forbidden", actor);
  let payload: Record<string, unknown>;
  try {
    payload = storedPayload(def, row);
  } catch {
    return refuse("invalid_payload", t("bot.core.invalidInput"), "invalid", actor);
  }

  const now = deps.ctx.now();
  const locale = link.locale === "en" ? "en" : "uk";
  const result = await executeDefinition(def, {
    ctx: { ...deps.ctx, actor },
    actor,
    link: toLinkView(link, now),
    locale,
    t,
    caps: deps.transport.caps,
    policy,
    payload,
    confirmationId: row.id,
  });
  await finishExecution(db, row.id, result, deps.ctx.now());
  const delivered = await deliver(result.html, result.buttons, result.extra ?? []);
  return {
    ...base,
    address: link.address,
    actor,
    status: statusForOutcome(result.outcome),
    outcome: result.outcome,
    code: safeResultCode(result.code, statusForOutcome(result.outcome)),
    delivered,
    ...resultTarget(result, row.id),
  };
}

/**
 * Остаточна невдача завдання (dead) або відсутній транспорт: executing → failed і (якщо можна) повідомлення
 * «не вдалося виконати». Без винятків назовні.
 */
export async function abandonConfirmation(
  deps: { db: DbOrTx; transport: MessengerTransport | null; now: Date },
  confirmationId: string,
  code: string,
): Promise<boolean> {
  try {
    const row = await loadConfirmation(deps.db, confirmationId);
    if (!row || row.status !== "executing") return false;
    const failed = await failExecutingConfirmation(deps.db, row.id, code, deps.now);
    if (!failed || !deps.transport) return failed;
    const link = await getLinkById(deps.db, row.linkId);
    if (!link || link.status !== "active" || link.channel !== deps.transport.channel) return failed;
    const t = makeT(link.locale === "en" ? "en" : "uk");
    await safeDeliver(deps.transport, link.address, [editOrSend(deps.transport.caps, row.messageId, esc(t("bot.confirm.failed")))]);
    return failed;
  } catch (e) {
    logger.warn("messenger.abandon_failed", runtimeErrorLogFields(e));
    return false;
  }
}
