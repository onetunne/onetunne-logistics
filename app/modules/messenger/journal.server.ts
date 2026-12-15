/**
 * Етап 8 (S8-1A): журнал бота (`messenger_journal`, docs/stage8-design.md §5.5) і щоденне очищення таблиць бота.
 *
 * Рядок на КОЖНЕ вхідне оновлення (зокрема відмови, сторонні чати й групи), фонову дію (kind "job") і надіслане
 * сповіщення (kind "notification", S8-3). Вхідний рядок вставляється ПЕРШИМ (дедуплікація update_id — унікальний індекс
 * (channel, update_id)) і завершується (finished_at, міграція 0017), щойно обробку (і її зміни в базі) закінчено — ДО
 * доставки відповіді. Повторна доставка того самого update_id: рядок завершено → повтор ("duplicate", нічого не робимо);
 * не завершено й старший за INBOUND_RECLAIM_AFTER_MS (процес упав посеред обробки) → рядок перехоплюється CAS і оновлення
 * обробляється знову (натискання не губиться; обробники ідемпотентні); не завершено й молодший → «ще обробляється»
 * (вебхук відповідає 503 — Telegram повторить пізніше). Рядок старої версії (без finished_at) вважається завершеним, якщо
 * обробка записала дію чи результат (не "none" / "error"). Зберігається: канал, update_id, SHA-256 адреси чату, прив'язка,
 * актор (id + роль), вид, назва дії (латиниця), результат, ціль (uuid), тривалість. НІКОЛИ: текст повідомлень, адреса
 * чату, ім'я / username, персональні дані, суми, текст помилки.
 *
 * Очищення (purgeMessenger, завдання messenger.purge): журнал — 180 днів; прострочені підтвердження → expired;
 * «завислі» executing (> 24 год) → failed; payload і його SHA-256 завершених підтверджень → {} / sha256("{}") через
 * 24 год; черга (sent / skipped / failed) — 30 днів; коди прив'язки (використані / відкликані / прострочені) — 7 днів;
 * відв'язані прив'язки — 180 днів після відв'язування (разом із їхніми підтвердженнями й чергою; журнал лишається без
 * link_id); завершені завдання бота messenger.* (succeeded / failed / dead) у таблиці jobs — 7 днів (queued і running —
 * ніколи).
 *
 * Payload з персональними даними покупця (B7 фінального огляду; PERSONAL_DATA_PAYLOAD_ACTIONS — нове значення поля
 * доставки) очищується в ТІЙ САМІЙ інструкції, що перехід у завершений стан (done, failed, cancelled, expired): payload →
 * {}, payload_sha256 → sha256("{}") — введений індекс / телефон не відновити й перебором хешу. Payload інших дій (id,
 * коди, кількості) лишається до 24-годинного очищення: повторне виконання того самого підтвердження (повтор завдання)
 * читає його, і ідемпотентний сервіс відповідає «already_created» / «replay» (S8-2B).
 */
import { and, eq, gte, inArray, isNull, like, lt, ne, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { jobs, messengerConfirmations, messengerJournal, messengerLinkCodes, messengerLinks, messengerOutbox } from "~/db/schema";
import type { Actor } from "~/domain/permissions";
import { logger } from "~/lib/logger.server";
import { canonicalJson, sha256Hex } from "~/modules/commands/journal.server";
import { ORDER_ACTION } from "./orders/names";
import {
  ACTION_NAME_RE,
  JOURNAL_KINDS,
  JOURNAL_TARGET_TYPES,
  MESSENGER_LIMITS,
  type JournalKind,
  type JournalTargetType,
  type MessengerChannel,
  type MessengerOutcome,
} from "./constants";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Через скільки «executing» вважається завислим (процес упав посеред дії; у робочому режимі завдання вже мертве). */
export const STALE_EXECUTING_MS = DAY_MS;
/**
 * Через скільки незавершену обробку вхідного оновлення вважаємо перерваною (збій процесу): повторна доставка того самого
 * update_id після цього обробляється знову (до цього — «ще обробляється»).
 */
export const INBOUND_RECLAIM_AFTER_MS = 60_000;
/** Скільки зберігаються використані / відкликані / прострочені коди прив'язки. */
export const LINK_CODE_RETENTION_DAYS = 7;
/** Скільки днів після відв'язування зберігається рядок прив'язки (B6 фінального огляду). */
export const UNLINKED_LINK_RETENTION_DAYS = 180;
/** Скільки днів зберігаються завершені завдання бота в таблиці jobs (D8 фінального огляду). */
export const MESSENGER_JOB_RETENTION_DAYS = 7;
/** Завершені стани завдань черги (queue.server.ts): лише їх очищення видаляє. */
const FINISHED_JOB_STATUSES = ["succeeded", "failed", "dead"] as const;

/** SHA-256 порожнього payload «{}» — payload_sha256 очищеного підтвердження (B7). */
export const CLEARED_PAYLOAD_SHA256 = sha256Hex(canonicalJson({}));

/**
 * Дії, payload яких містить персональні дані покупця (B7): order.update_field — нове значення поля доставки (адреса,
 * індекс, телефон). Решта дій бота несуть лише id, коди, переліки й кількості. Нова дія з персональними даними в payload
 * → рядок тут (тест tests/stage8/core/payload-retention.test.ts перевіряє, що payload решти дій персональних даних не має).
 */
export const PERSONAL_DATA_PAYLOAD_ACTIONS: readonly string[] = [ORDER_ACTION.updateField];

/** Стовпці очищеного payload підтвердження (24-годинне очищення завершених — будь-яких дій). */
export function clearedPayloadColumns(): { payload: Record<string, unknown>; payloadSha256: string } {
  return { payload: {}, payloadSha256: CLEARED_PAYLOAD_SHA256 };
}

/**
 * Стовпці payload для ПЕРЕХОДУ в завершений стан (у тій самій інструкції UPDATE): дія з персональними даними в payload →
 * {} і sha256("{}"); інші дії — без змін (повтор того самого підтвердження, S8-2B).
 */
export function finishedPayloadColumns(): { payload: SQL; payloadSha256: SQL } {
  const personal = inArray(messengerConfirmations.action, [...PERSONAL_DATA_PAYLOAD_ACTIONS]);
  return {
    payload: sql`case when ${personal} then '{}'::jsonb else ${messengerConfirmations.payload} end`,
    payloadSha256: sql`case when ${personal} then ${CLEARED_PAYLOAD_SHA256} else ${messengerConfirmations.payloadSha256} end`,
  };
}

/** Види рядків вхідних оновлень (без фонових дій і сповіщень) — для обмеження частоти з чату. */
export const INBOUND_JOURNAL_KINDS: readonly JournalKind[] = JOURNAL_KINDS.filter((k) => k !== "job" && k !== "notification");

/** SHA-256 адреси чату для журналу: sha256(`<канал>:<адреса>`), hex. Сама адреса в журнал не потрапляє. */
export function addressSha256(channel: MessengerChannel, address: string): string {
  return sha256Hex(`${channel}:${address}`);
}

/** Назва дії для стовпця action: латиниця за ACTION_NAME_RE, інакше "none" (сирий текст не зберігається). */
export function journalActionName(action: string | null | undefined): string {
  return action && ACTION_NAME_RE.test(action) ? action : "none";
}

/** Ціль запису: лише відомий тип + uuid, інакше без цілі. */
export function journalTarget(type: string | null | undefined, id: string | null | undefined): { targetType: JournalTargetType; targetId: string } | null {
  if (!type || !id || !(JOURNAL_TARGET_TYPES as readonly string[]).includes(type) || !UUID_RE.test(id)) return null;
  return { targetType: type as JournalTargetType, targetId: id.toLowerCase() };
}

function actorColumns(actor: Pick<Actor, "id" | "role"> | null | undefined): { actorId: string | null; actorRole: "owner" | "staff" | null } {
  if (!actor) return { actorId: null, actorRole: null };
  return { actorId: String(actor.id).slice(0, 200) || "unknown", actorRole: actor.role === "owner" ? "owner" : "staff" };
}

const duration = (ms: number) => Math.max(0, Math.min(2_147_483_647, Math.round(Number.isFinite(ms) ? ms : 0)));

export interface JournalBegin {
  channel: MessengerChannel;
  /** update_id каналу (дедуплікація); null — подія симулятора / без id. */
  updateId: number | null;
  addressSha256: string | null;
  kind: JournalKind;
  at: Date;
}

export type JournalBeginResult =
  /** Обробляти: новий рядок або перехоплений рядок перерваної обробки (redelivered — з часом початку тієї спроби). */
  | { kind: "process"; id: number; redelivered: { since: Date } | null }
  /** Оновлення вже оброблено — нічого не робити. */
  | { kind: "duplicate" }
  /** Те саме оновлення ще обробляється (або обробка щойно перервалася) — нічого не робити, канал повторить пізніше. */
  | { kind: "in_progress" };

/** Рядок вхідного оновлення ще не завершено (новий рядок: finished_at; рядок старої версії — ще "none" / "error"). */
const unfinished = () =>
  and(isNull(messengerJournal.finishedAt), eq(messengerJournal.action, "none"), eq(messengerJournal.outcome, "error"));

/**
 * Вставляє вхідний рядок ДО обробки (результат "error", дія "none" — якщо обробка впаде, рядок це покаже). Повтор того
 * самого update_id: завершений рядок → duplicate; незавершений, старший за INBOUND_RECLAIM_AFTER_MS → перехоплення CAS
 * (at = зараз; паралельна повторна доставка бачить «ще обробляється») і повторна обробка; молодший → in_progress.
 */
export async function beginJournal(db: DbOrTx, begin: JournalBegin): Promise<JournalBeginResult> {
  const updateId = begin.updateId !== null && Number.isSafeInteger(begin.updateId) ? begin.updateId : null;
  const rows = await db
    .insert(messengerJournal)
    .values({
      at: begin.at,
      channel: begin.channel,
      updateId,
      addressSha256: begin.addressSha256,
      kind: begin.kind,
      action: "none",
      outcome: "error",
    })
    .onConflictDoNothing()
    .returning({ id: messengerJournal.id });
  if (rows[0]) return { kind: "process", id: rows[0].id, redelivered: null };
  if (updateId === null) return { kind: "duplicate" };
  const [open] = await db
    .select({ id: messengerJournal.id, at: messengerJournal.at })
    .from(messengerJournal)
    .where(and(eq(messengerJournal.channel, begin.channel), eq(messengerJournal.updateId, updateId), unfinished()))
    .limit(1);
  if (!open) return { kind: "duplicate" };
  if (open.at.getTime() >= begin.at.getTime() - INBOUND_RECLAIM_AFTER_MS) return { kind: "in_progress" };
  // CAS за id і попереднім at: з кількох одночасних повторних доставок обробляє лише одна.
  const reclaimed = await db
    .update(messengerJournal)
    .set({ at: begin.at })
    .where(and(eq(messengerJournal.id, open.id), eq(messengerJournal.at, open.at), unfinished()))
    .returning({ id: messengerJournal.id });
  return reclaimed[0] ? { kind: "process", id: reclaimed[0].id, redelivered: { since: open.at } } : { kind: "in_progress" };
}

export interface JournalFinish {
  action: string;
  outcome: MessengerOutcome;
  linkId?: string | null;
  actor?: Pick<Actor, "id" | "role"> | null;
  targetType?: string | null;
  targetId?: string | null;
  durationMs: number;
}

/**
 * Завершує вхідний рядок (finished_at = finishedAt): ядро викликає ДО доставки відповіді — повторна доставка того самого
 * оновлення після цього вже повтор, тож відповідь не надсилається вдруге (збій посеред доставки губить лише відповідь, а
 * не дію). Збій запису лише логується.
 */
export async function finishJournal(db: DbOrTx, id: number, finish: JournalFinish & { finishedAt?: Date }): Promise<void> {
  const target = journalTarget(finish.targetType, finish.targetId);
  try {
    await db
      .update(messengerJournal)
      .set({
        action: journalActionName(finish.action),
        outcome: finish.outcome,
        linkId: finish.linkId && UUID_RE.test(finish.linkId) ? finish.linkId : null,
        ...actorColumns(finish.actor),
        targetType: target?.targetType ?? null,
        targetId: target?.targetId ?? null,
        durationMs: duration(finish.durationMs),
        finishedAt: finish.finishedAt ?? new Date(),
      })
      .where(eq(messengerJournal.id, id));
  } catch (e) {
    logger.warn("messenger.journal_failed", { kind: e instanceof Error ? e.name : typeof e });
  }
}

export interface JournalEntry extends JournalFinish {
  channel: MessengerChannel;
  kind: JournalKind;
  addressSha256?: string | null;
  at: Date;
}

/** Окремий рядок (фонова дія kind "job", сповіщення kind "notification"). Збій лише логується. */
export async function writeJournal(db: DbOrTx, entry: JournalEntry): Promise<number | null> {
  const target = journalTarget(entry.targetType, entry.targetId);
  try {
    const [row] = await db
      .insert(messengerJournal)
      .values({
        at: entry.at,
        finishedAt: entry.at,
        channel: entry.channel,
        updateId: null,
        addressSha256: entry.addressSha256 && /^[0-9a-f]{64}$/.test(entry.addressSha256) ? entry.addressSha256 : null,
        linkId: entry.linkId && UUID_RE.test(entry.linkId) ? entry.linkId : null,
        ...actorColumns(entry.actor),
        kind: entry.kind,
        action: journalActionName(entry.action),
        outcome: entry.outcome,
        targetType: target?.targetType ?? null,
        targetId: target?.targetId ?? null,
        durationMs: duration(entry.durationMs),
      })
      .returning({ id: messengerJournal.id });
    return row?.id ?? null;
  } catch (e) {
    logger.warn("messenger.journal_failed", { kind: e instanceof Error ? e.name : typeof e });
    return null;
  }
}

/** Рядок фонової дії (завдання messenger.action; у демо — виконання одразу після відповіді). */
export function journalJob(db: DbOrTx, entry: Omit<JournalEntry, "kind">): Promise<number | null> {
  return writeJournal(db, { ...entry, kind: "job" });
}

/**
 * Скільки рядків журналу з цієї адреси (SHA-256) з моменту since (без рядка excludeId), за потреби — з дією /
 * результатом / лише вхідні оновлення (inboundOnly: без фонових дій і сповіщень — їх ініціює не користувач).
 */
export async function countRecentJournal(
  db: DbOrTx,
  addressSha: string,
  since: Date,
  filter: { action?: string; outcome?: MessengerOutcome; excludeId?: number; inboundOnly?: boolean } = {},
): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(messengerJournal)
    .where(
      and(
        eq(messengerJournal.addressSha256, addressSha),
        gte(messengerJournal.at, since),
        filter.action ? eq(messengerJournal.action, filter.action) : undefined,
        filter.outcome ? eq(messengerJournal.outcome, filter.outcome) : undefined,
        filter.excludeId !== undefined ? ne(messengerJournal.id, filter.excludeId) : undefined,
        filter.inboundOnly ? inArray(messengerJournal.kind, [...INBOUND_JOURNAL_KINDS]) : undefined,
      ),
    );
  return Number(row?.n ?? 0);
}

export interface MessengerPurgeResult {
  journal: number;
  confirmationsExpired: number;
  confirmationsStale: number;
  payloadsCleared: number;
  outbox: number;
  linkCodes: number;
  /** Видалені відв'язані прив'язки (старші за UNLINKED_LINK_RETENTION_DAYS). */
  links: number;
  /** Видалені завершені завдання бота (старші за MESSENGER_JOB_RETENTION_DAYS). */
  jobs: number;
}

/** Транзакція на Db або вкладена (savepoint) на Tx — обидва мають transaction(). */
function inTransaction<T>(db: DbOrTx, fn: (tx: DbOrTx) => Promise<T>): Promise<T> {
  return (db as { transaction: (cb: (tx: DbOrTx) => Promise<T>) => Promise<T> }).transaction(fn);
}

/** Щоденне очищення таблиць бота (§5.5). Повертає лічильники (без даних). */
export async function purgeMessenger(db: DbOrTx, now: Date): Promise<MessengerPurgeResult> {
  const journalCutoff = new Date(now.getTime() - MESSENGER_LIMITS.journalRetentionDays * DAY_MS);
  const journal = await db.delete(messengerJournal).where(lt(messengerJournal.at, journalCutoff)).returning({ id: messengerJournal.id });

  // Непідтверджені після строку → expired; «завислі» виконання (процес упав посеред дії; завдання вже мертве або демо
  // без обробника) → failed. Обидва переходи очищають payload з персональними даними в тій самій інструкції (B7).
  const expired = await db
    .update(messengerConfirmations)
    .set({ status: "expired", resultCode: "expired", finishedAt: now, ...finishedPayloadColumns(), version: sql`${messengerConfirmations.version} + 1` })
    .where(and(eq(messengerConfirmations.status, "pending"), lt(messengerConfirmations.expiresAt, now)))
    .returning({ id: messengerConfirmations.id });
  const stale = await db
    .update(messengerConfirmations)
    .set({ status: "failed", resultCode: "stale", finishedAt: now, ...finishedPayloadColumns(), version: sql`${messengerConfirmations.version} + 1` })
    .where(and(eq(messengerConfirmations.status, "executing"), lt(messengerConfirmations.createdAt, new Date(now.getTime() - STALE_EXECUTING_MS))))
    .returning({ id: messengerConfirmations.id });
  // Завершені понад 24 год тому (будь-які дії; також рядки, завершені до B7): payload і хеш (B7) → {} / sha256("{}").
  const payloadCutoff = new Date(now.getTime() - MESSENGER_LIMITS.confirmationPayloadRetentionHours * HOUR_MS);
  const cleared = await db
    .update(messengerConfirmations)
    .set(clearedPayloadColumns())
    .where(
      and(
        lt(messengerConfirmations.finishedAt, payloadCutoff),
        or(sql`${messengerConfirmations.payload} <> '{}'::jsonb`, ne(messengerConfirmations.payloadSha256, CLEARED_PAYLOAD_SHA256)),
      ),
    )
    .returning({ id: messengerConfirmations.id });

  const outboxCutoff = new Date(now.getTime() - MESSENGER_LIMITS.outboxRetentionDays * DAY_MS);
  const outbox = await db
    .delete(messengerOutbox)
    .where(and(inArray(messengerOutbox.status, ["sent", "skipped", "failed"]), lt(messengerOutbox.createdAt, outboxCutoff)))
    .returning({ id: messengerOutbox.id });

  const codeCutoff = new Date(now.getTime() - LINK_CODE_RETENTION_DAYS * DAY_MS);
  const codes = await db
    .delete(messengerLinkCodes)
    .where(sql`coalesce(${messengerLinkCodes.usedAt}, ${messengerLinkCodes.revokedAt}, ${messengerLinkCodes.expiresAt}) < ${codeCutoff.toISOString()}::timestamptz`)
    .returning({ id: messengerLinkCodes.id });

  // Відв'язані прив'язки (B6): підтвердження й черга видаляються каскадом, журнал лишається (link_id → null). Використаний
  // код посилається на прив'язку (CHECK link_id) — такі коди видаляються першими, в одній транзакції з прив'язками.
  const linkCutoff = new Date(now.getTime() - UNLINKED_LINK_RETENTION_DAYS * DAY_MS);
  const purgedLinks = await inTransaction(db, async (tx) => {
    const old = and(eq(messengerLinks.status, "unlinked"), lt(messengerLinks.unlinkedAt, linkCutoff));
    const linkedCodes = await tx
      .delete(messengerLinkCodes)
      .where(inArray(messengerLinkCodes.linkId, tx.select({ id: messengerLinks.id }).from(messengerLinks).where(old)))
      .returning({ id: messengerLinkCodes.id });
    const links = await tx.delete(messengerLinks).where(old).returning({ id: messengerLinks.id });
    return { links: links.length, codes: linkedCodes.length };
  });

  // Завершені завдання бота (D8): лише succeeded / failed / dead, старші за тиждень; queued і running не чіпаються.
  const jobCutoff = new Date(now.getTime() - MESSENGER_JOB_RETENTION_DAYS * DAY_MS);
  const oldJobs = await db
    .delete(jobs)
    .where(and(like(jobs.type, "messenger.%"), inArray(jobs.status, [...FINISHED_JOB_STATUSES]), lt(jobs.updatedAt, jobCutoff)))
    .returning({ id: jobs.id });

  return {
    journal: journal.length,
    confirmationsExpired: expired.length,
    confirmationsStale: stale.length,
    payloadsCleared: cleared.length,
    outbox: outbox.length,
    linkCodes: codes.length + purgedLinks.codes,
    links: purgedLinks.links,
    jobs: oldJobs.length,
  };
}
