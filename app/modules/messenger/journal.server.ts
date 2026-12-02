/**
 * Етап 8 (S8-1A): журнал бота (`messenger_journal`, docs/stage8-design.md §5.5) і щоденне очищення таблиць бота.
 *
 * Рядок на КОЖНЕ вхідне оновлення (зокрема відмови, сторонні чати й групи), фонову дію (kind "job") і надіслане
 * сповіщення (kind "notification", S8-3). Вхідний рядок вставляється ПЕРШИМ (дедуплікація update_id — унікальний індекс
 * (channel, update_id)) і завершується в кінці обробки. Зберігається: канал, update_id, SHA-256 адреси чату, прив'язка,
 * актор (id + роль), вид, назва дії (латиниця), результат, ціль (uuid), тривалість. НІКОЛИ: текст повідомлень, адреса
 * чату, ім'я / username, персональні дані, суми, текст помилки.
 *
 * Очищення (purgeMessenger, завдання messenger.purge): журнал — 180 днів; прострочені підтвердження → expired;
 * «завислі» executing (> 24 год) → failed; payload завершених підтверджень → {} через 24 год; черга (sent / skipped /
 * failed) — 30 днів; коди прив'язки (використані / відкликані / прострочені) — 7 днів.
 */
import { and, eq, gte, inArray, lt, ne, sql } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { messengerConfirmations, messengerJournal, messengerLinkCodes, messengerOutbox } from "~/db/schema";
import type { Actor } from "~/domain/permissions";
import { logger } from "~/lib/logger.server";
import { sha256Hex } from "~/modules/commands/journal.server";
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
/** Скільки зберігаються використані / відкликані / прострочені коди прив'язки. */
export const LINK_CODE_RETENTION_DAYS = 7;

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

/**
 * Вставляє вхідний рядок ДО обробки (результат "error", дія "none" — якщо обробка впаде, рядок це покаже). Повтор того
 * самого update_id → null (оновлення вже оброблено; нічого не робимо й нічого не надсилаємо).
 */
export async function beginJournal(db: DbOrTx, begin: JournalBegin): Promise<number | null> {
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
  return rows[0]?.id ?? null;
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

/** Завершує вхідний рядок. Збій запису лише логується (відповідь уже доставлено). */
export async function finishJournal(db: DbOrTx, id: number, finish: JournalFinish): Promise<void> {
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
}

/** Щоденне очищення таблиць бота (§5.5). Повертає лічильники (без даних). */
export async function purgeMessenger(db: DbOrTx, now: Date): Promise<MessengerPurgeResult> {
  const journalCutoff = new Date(now.getTime() - MESSENGER_LIMITS.journalRetentionDays * DAY_MS);
  const journal = await db.delete(messengerJournal).where(lt(messengerJournal.at, journalCutoff)).returning({ id: messengerJournal.id });

  // Непідтверджені після строку → expired (payload очиститься наступними проходами через 24 год).
  const expired = await db
    .update(messengerConfirmations)
    .set({ status: "expired", resultCode: "expired", finishedAt: now, version: sql`${messengerConfirmations.version} + 1` })
    .where(and(eq(messengerConfirmations.status, "pending"), lt(messengerConfirmations.expiresAt, now)))
    .returning({ id: messengerConfirmations.id });
  // «Завислі» виконання (процес упав посеред дії; завдання вже мертве або демо без обробника) → failed.
  const stale = await db
    .update(messengerConfirmations)
    .set({ status: "failed", resultCode: "stale", finishedAt: now, version: sql`${messengerConfirmations.version} + 1` })
    .where(and(eq(messengerConfirmations.status, "executing"), lt(messengerConfirmations.createdAt, new Date(now.getTime() - STALE_EXECUTING_MS))))
    .returning({ id: messengerConfirmations.id });
  const payloadCutoff = new Date(now.getTime() - MESSENGER_LIMITS.confirmationPayloadRetentionHours * HOUR_MS);
  const cleared = await db
    .update(messengerConfirmations)
    .set({ payload: {} })
    .where(and(lt(messengerConfirmations.finishedAt, payloadCutoff), sql`${messengerConfirmations.payload} <> '{}'::jsonb`))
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

  return {
    journal: journal.length,
    confirmationsExpired: expired.length,
    confirmationsStale: stale.length,
    payloadsCleared: cleared.length,
    outbox: outbox.length,
    linkCodes: codes.length,
  };
}
