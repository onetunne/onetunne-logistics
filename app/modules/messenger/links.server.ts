/**
 * Етап 8 (S8-1A): прив'язка чату месенджера до користувача застосунку одноразовим кодом (docs/stage8-design.md §5.2,
 * §5.3) і керування прив'язками.
 *
 * - Код створює САМ користувач у застосунку (сторінка «Telegram», S8-3): 16 випадкових байтів → base64url (22 символи);
 *   у базі — лише SHA-256; строк 10 хв; новий код відкликає попередній (у тій самій транзакції; один чинний код на
 *   користувача — частковий унікальний індекс).
 * - Використання (/start <код>, /link <код>) — один раз: рядок коду блокується (FOR UPDATE), CAS used_at is null.
 *   Повтор уже використаного коду в ТОМУ САМОМУ чаті, де ним створено досі активну прив'язку того самого користувача
 *   (повторна обробка оновлення після збою процесу або друге /start), — «уже прив'язано», а не «невірний код».
 *   Актор відновлюється з ПОТОЧНИМИ правами (resolveStoredActor): вимкнений працівник / без дозволів → відмова.
 *   Працівник — лише з telegram.allowStaff. Чат, активно прив'язаний до ІНШОГО користувача, — відмова. Попередня
 *   активна прив'язка цього користувача в іншому чаті → unlinked (ядро повідомляє старий чат). Вимкнена власником
 *   прив'язка (disabled) блокує нові коди й нові прив'язки цього користувача, доки власник її не ввімкне.
 * - Журнал дій: audit_log telegram.linked / unlinked / disabled / enabled / link_code_created — лише id прив'язки,
 *   роль, канал (НІКОЛИ id чату чи username; redact маскує довгі цифри й ключі на кшталт «username»).
 * - Відв'язування (unlinked: /logout, «Відв'язати», заміна чату) прибирає мітку (@username / ім'я) — B6; рядок видаляє
 *   щоденне очищення через 180 днів (journal.server.ts purgeMessenger).
 * - Нова прив'язка працівника → подія link_event у черзі messenger_outbox для активних прив'язок власників (контроль
 *   сторонніх прив'язок; надсилає відправник S8-3).
 * - Чат недоступний (blocked_at / blocked_code): відправник сповіщень позначає прив'язку, коли канал відмовляє назавжди
 *   (Telegram: бота заблоковано, користувача деактивовано, чат не знайдено) — сповіщення їй не ставляться в чергу й не
 *   надсилаються; будь-яке вхідне оновлення з цього чату знімає позначку (ядро). Версія прив'язки не змінюється.
 */
import { randomBytes } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { DbOrTx } from "~/db/client.server";
import { messengerChannelState, messengerLinkCodes, messengerLinks, messengerOutbox } from "~/db/schema";
import { can, ForbiddenError, requirePermission, type Actor } from "~/domain/permissions";
import { isLocale, type Locale } from "~/i18n/types";
import { ConflictError, DomainError, NotFoundError } from "~/lib/errors";
import { writeAudit } from "~/modules/audit/audit.server";
import { resolveStoredActor } from "~/modules/bulk-operations/actor.server";
import { sha256Hex } from "~/modules/commands/journal.server";
import type { AppMode, ServiceContext } from "~/server/types";
import {
  DAILY_REPORT_DAYS,
  LINK_ACTOR_ID_RE,
  MESSENGER_LIMITS,
  NOTIFICATION_TYPES,
  REPORT_TIME_RE,
  type DailyReportDay,
  type LinkStatus,
  type MessengerChannel,
  type NotificationType,
} from "./constants";
import { loadBotPolicy } from "./policy.server";
import { stateFromRow } from "./state.server";
import type { InboundSender, LinkView, NotificationPrefs } from "./types";

export type LinkRow = typeof messengerLinks.$inferSelect;

/** Формат коду прив'язки: base64url 16 байтів = 22 символи. */
export const LINK_CODE_RE = /^[A-Za-z0-9_-]{22}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Сутність audit_log для прив'язок. */
export const LINK_AUDIT_ENTITY = "messenger_link";

function isUniqueViolation(e: unknown): boolean {
  const err = e as { code?: unknown; cause?: { code?: unknown } } | null;
  return (err?.code ?? err?.cause?.code) === "23505";
}

/** Мова нової прив'язки з мови клієнта каналу: uk / ru → uk; інша відома → en; невідома → uk. */
export function localeFromLanguageCode(code: string | null | undefined): Locale {
  const c = (code ?? "").trim().toLowerCase();
  if (!c) return "uk";
  return c.startsWith("uk") || c.startsWith("ru") ? "uk" : "en";
}

/** Мітка облікового запису (≤ 64 символи, без керівних символів) або null. */
export function linkLabel(label: string | null | undefined): string | null {
  const clean = (label ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!clean) return null;
  return Array.from(clean).slice(0, 64).join("");
}

function prefsFromRow(row: Pick<LinkRow, "notificationPrefs" | "dailyReportTime" | "dailyReportDay">): NotificationPrefs {
  const enabled: Partial<Record<NotificationType, boolean>> = {};
  const raw = row.notificationPrefs && typeof row.notificationPrefs === "object" ? (row.notificationPrefs as Record<string, unknown>) : {};
  for (const type of NOTIFICATION_TYPES) if (typeof raw[type] === "boolean") enabled[type] = raw[type] as boolean;
  return {
    enabled,
    dailyReportTime: REPORT_TIME_RE.test(row.dailyReportTime) ? row.dailyReportTime : "21:00",
    dailyReportDay: (DAILY_REPORT_DAYS as readonly string[]).includes(row.dailyReportDay) ? (row.dailyReportDay as DailyReportDay) : "today",
  };
}

/** Рядок прив'язки → вигляд для ядра й екранів (адреси чату тут немає). */
export function toLinkView(row: LinkRow, now: Date): LinkView {
  return {
    id: row.id,
    channel: row.channel,
    actorId: row.actorId,
    status: row.status,
    locale: isLocale(row.locale) ? row.locale : "uk",
    label: row.label,
    prefs: prefsFromRow(row),
    state: stateFromRow({ state: row.state, stateExpiresAt: row.stateExpiresAt }, now),
    version: row.version,
    linkedAt: row.linkedAt,
    lastSeenAt: row.lastSeenAt,
  };
}

export async function getLinkById(db: DbOrTx, id: string): Promise<LinkRow | null> {
  if (!UUID_RE.test(id)) return null;
  const [row] = await db.select().from(messengerLinks).where(eq(messengerLinks.id, id));
  return row ?? null;
}

/** Активна прив'язка чату (або null). Рядок містить адресу — лише для транспорту / ядра. */
export async function getActiveLinkByAddress(db: DbOrTx, channel: MessengerChannel, address: string): Promise<LinkRow | null> {
  const [row] = await db
    .select()
    .from(messengerLinks)
    .where(and(eq(messengerLinks.channel, channel), eq(messengerLinks.address, address), eq(messengerLinks.status, "active")));
  return row ?? null;
}

/**
 * Прив'язка, яка визначає, як ядро обслуговує чат: активна; інакше — найновіша вимкнена власником (чат отримує «доступ
 * вимкнено», а не «бот приватний»); інакше null.
 */
export async function findLinkForAddress(db: DbOrTx, channel: MessengerChannel, address: string): Promise<LinkRow | null> {
  const active = await getActiveLinkByAddress(db, channel, address);
  if (active) return active;
  const [disabled] = await db
    .select()
    .from(messengerLinks)
    .where(and(eq(messengerLinks.channel, channel), eq(messengerLinks.address, address), eq(messengerLinks.status, "disabled")))
    .orderBy(desc(messengerLinks.disabledAt))
    .limit(1);
  return disabled ?? null;
}

/** Оновлює last_seen_at (без зміни версії). */
export async function touchLink(db: DbOrTx, linkId: string, now: Date): Promise<void> {
  await db.update(messengerLinks).set({ lastSeenAt: now }).where(eq(messengerLinks.id, linkId));
}

/** Коди «чат недоступний» (messenger_links.blocked_code): канал відмовив назавжди, повтор не допоможе. */
export const LINK_BLOCK_CODES = ["bot_blocked", "user_deactivated", "chat_not_found", "chat_forbidden"] as const;
export type LinkBlockCode = (typeof LINK_BLOCK_CODES)[number];

export function isLinkBlockCode(code: unknown): code is LinkBlockCode {
  return typeof code === "string" && (LINK_BLOCK_CODES as readonly string[]).includes(code);
}

/**
 * Позначає прив'язку «чат недоступний» (відправник сповіщень після остаточної відмови каналу). Перша позначка
 * зберігається (повтор нічого не змінює). Повертає, чи позначено зараз. Без зміни версії.
 */
export async function markLinkBlocked(db: DbOrTx, linkId: string, code: LinkBlockCode, now: Date): Promise<boolean> {
  const rows = await db
    .update(messengerLinks)
    .set({ blockedAt: now, blockedCode: code })
    .where(and(eq(messengerLinks.id, linkId), isNull(messengerLinks.blockedAt)))
    .returning({ id: messengerLinks.id });
  return rows.length === 1;
}

/** Знімає позначку «чат недоступний» (чат знову написав боту). Повертає, чи позначка була. */
export async function clearLinkBlock(db: DbOrTx, linkId: string): Promise<boolean> {
  const rows = await db
    .update(messengerLinks)
    .set({ blockedAt: null, blockedCode: null })
    .where(and(eq(messengerLinks.id, linkId), isNotNull(messengerLinks.blockedAt)))
    .returning({ id: messengerLinks.id });
  return rows.length === 1;
}

async function hasDisabledLink(db: DbOrTx, channel: MessengerChannel, actorId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: messengerLinks.id })
    .from(messengerLinks)
    .where(and(eq(messengerLinks.channel, channel), eq(messengerLinks.actorId, actorId), eq(messengerLinks.status, "disabled")))
    .limit(1);
  return Boolean(row);
}

// ---------------------------------------------------------------------------------------------------------------
// Код прив'язки
// ---------------------------------------------------------------------------------------------------------------

export interface CreatedLinkCode {
  /** Код — показується ЛИШЕ користувачу, що його створив (у базі — SHA-256). */
  code: string;
  expiresAt: Date;
  /** https://t.me/<бот>?start=<код>, якщо ім'я бота відоме (messenger_channel_state), інакше null. */
  deepLink: string | null;
}

/**
 * Новий одноразовий код прив'язки для ПОТОЧНОГО користувача застосунку (ctx.actor — kind "user"). Попередні чинні коди
 * користувача відкликаються в тій самій транзакції. Працівник при telegram.allowStaff = false → ForbiddenError.
 */
export async function createLinkCode(ctx: ServiceContext, channel: MessengerChannel = "telegram"): Promise<CreatedLinkCode> {
  const actor = ctx.actor;
  if (actor.kind !== "user" || !LINK_ACTOR_ID_RE.test(actor.id)) throw new DomainError("bot.link.error.unsupportedActor", 400);
  if (actor.permissions.size === 0) throw new DomainError("bot.link.error.inactive", 403);
  const policy = await loadBotPolicy(ctx.db);
  if (actor.role !== "owner" && !policy.allowStaff) throw new ForbiddenError("settings.manage");
  if (await hasDisabledLink(ctx.db, channel, actor.id)) throw new DomainError("bot.link.error.disabled", 403);

  const code = randomBytes(MESSENGER_LIMITS.linkCodeBytes).toString("base64url");
  const now = ctx.now();
  const expiresAt = new Date(now.getTime() + MESSENGER_LIMITS.linkCodeTtlMs);
  try {
    await ctx.db.transaction(async (tx) => {
      await tx
        .update(messengerLinkCodes)
        .set({ revokedAt: now })
        .where(
          and(
            eq(messengerLinkCodes.channel, channel),
            eq(messengerLinkCodes.actorId, actor.id),
            isNull(messengerLinkCodes.usedAt),
            isNull(messengerLinkCodes.revokedAt),
          ),
        );
      const [row] = await tx
        .insert(messengerLinkCodes)
        .values({ channel, actorId: actor.id, actorRole: actor.role, codeSha256: sha256Hex(code), createdAt: now, expiresAt })
        .returning({ id: messengerLinkCodes.id });
      await writeAudit(tx, actor, "telegram.link_code_created", { type: "messenger_link_code", id: row!.id }, { channel });
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new ConflictError();
    throw e;
  }
  const [state] = await ctx.db
    .select({ botUsername: messengerChannelState.botUsername })
    .from(messengerChannelState)
    .where(eq(messengerChannelState.channel, channel));
  const deepLink = channel === "telegram" && state?.botUsername ? `https://t.me/${state.botUsername}?start=${code}` : null;
  return { code, expiresAt, deepLink };
}

export type RedeemRefusal = "invalid" | "chat_taken" | "staff_not_allowed" | "actor_inactive" | "link_disabled";

export type RedeemResult =
  | {
      ok: true;
      link: LinkRow;
      actor: Actor;
      /** Цей самий користувач уже прив'язаний у цьому чаті (код використано, нової прив'язки немає). */
      alreadyLinked: boolean;
      /** Адреса попереднього чату цього користувача (його прив'язку замінено) — ядро повідомляє старий чат; інакше null. */
      previousAddress: string | null;
      previousLocale: Locale | null;
    }
  | { ok: false; reason: RedeemRefusal };

export interface RedeemInput {
  channel: MessengerChannel;
  address: string;
  sender: InboundSender;
  code: string;
  now: Date;
  mode: AppMode;
  ownerIds: ReadonlySet<string>;
}

/**
 * Використання коду в особистому чаті (§5.2). Відмови — без змін у базі (код лишається чинним, крім успіху).
 * Рядки прив'язок блокуються FOR NO KEY UPDATE: не конфліктує з FOR KEY SHARE зовнішніх ключів (подія link_event у
 * черзі посилається на прив'язку власника, яку паралельна транзакція саме замінює). Взаємне блокування / збій
 * серіалізації (паралельні прив'язки) → транзакція відкочена, одна повторна спроба.
 */
export async function redeemLinkCode(db: DbOrTx, input: RedeemInput): Promise<RedeemResult> {
  if (!LINK_CODE_RE.test(input.code)) return { ok: false, reason: "invalid" };
  for (let attempt = 1; ; attempt++) {
    try {
      return await redeemOnce(db, input);
    } catch (e) {
      if (attempt < 2 && isRetryableTxError(e)) continue;
      throw e;
    }
  }
}

function isRetryableTxError(e: unknown): boolean {
  const err = e as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = err?.code ?? err?.cause?.code;
  return code === "40P01" || code === "40001";
}

async function redeemOnce(db: DbOrTx, input: RedeemInput): Promise<RedeemResult> {
  const sha = sha256Hex(input.code);
  try {
    return await db.transaction(async (tx): Promise<RedeemResult> => {
      const [code] = await tx.select().from(messengerLinkCodes).where(eq(messengerLinkCodes.codeSha256, sha)).for("update");
      if (code && code.channel === input.channel && code.usedAt !== null && code.revokedAt === null && code.linkId) {
        const repeat = await repeatedRedeem(tx, input, { linkId: code.linkId, actorId: code.actorId, usedAt: code.usedAt });
        if (repeat) return repeat;
      }
      if (
        !code ||
        code.channel !== input.channel ||
        code.usedAt !== null ||
        code.revokedAt !== null ||
        code.expiresAt.getTime() <= input.now.getTime()
      ) {
        return { ok: false, reason: "invalid" };
      }
      const actor = await resolveStoredActor(tx, code.actorId, { mode: input.mode, ownerIds: input.ownerIds });
      if (!actor || actor.permissions.size === 0) return { ok: false, reason: "actor_inactive" };
      const policy = await loadBotPolicy(tx);
      if (actor.role !== "owner" && !policy.allowStaff) return { ok: false, reason: "staff_not_allowed" };
      if (await hasDisabledLink(tx, input.channel, actor.id)) return { ok: false, reason: "link_disabled" };

      const [chatLink] = await tx
        .select()
        .from(messengerLinks)
        .where(and(eq(messengerLinks.channel, input.channel), eq(messengerLinks.address, input.address), eq(messengerLinks.status, "active")))
        .for("no key update");
      if (chatLink && chatLink.actorId !== actor.id) return { ok: false, reason: "chat_taken" };
      if (chatLink) {
        await tx.update(messengerLinkCodes).set({ usedAt: input.now, linkId: chatLink.id }).where(eq(messengerLinkCodes.id, code.id));
        return { ok: true, link: chatLink, actor, alreadyLinked: true, previousAddress: null, previousLocale: null };
      }

      const [previous] = await tx
        .select()
        .from(messengerLinks)
        .where(and(eq(messengerLinks.channel, input.channel), eq(messengerLinks.actorId, actor.id), eq(messengerLinks.status, "active")))
        .for("no key update");
      if (previous) {
        await tx
          .update(messengerLinks)
          .set({
            status: "unlinked",
            unlinkedAt: input.now,
            // Мітка (@username / ім'я) відв'язаного чату не потрібна (B6).
            label: null,
            state: null,
            stateExpiresAt: null,
            version: sql`${messengerLinks.version} + 1`,
            updatedAt: input.now,
          })
          .where(and(eq(messengerLinks.id, previous.id), eq(messengerLinks.status, "active")));
      }
      const [link] = await tx
        .insert(messengerLinks)
        .values({
          channel: input.channel,
          actorId: actor.id,
          actorRole: actor.role,
          address: input.address,
          label: linkLabel(input.sender.label),
          locale: localeFromLanguageCode(input.sender.languageCode),
          // Налаштування сповіщень і час звіту — того самого користувача (заміна чату їх не скидає).
          ...(previous
            ? { notificationPrefs: previous.notificationPrefs, dailyReportTime: previous.dailyReportTime, dailyReportDay: previous.dailyReportDay }
            : {}),
          linkedAt: input.now,
          lastSeenAt: input.now,
          createdAt: input.now,
          updatedAt: input.now,
        })
        .returning();
      const used = await tx
        .update(messengerLinkCodes)
        .set({ usedAt: input.now, linkId: link!.id })
        .where(and(eq(messengerLinkCodes.id, code.id), isNull(messengerLinkCodes.usedAt), isNull(messengerLinkCodes.revokedAt)))
        .returning({ id: messengerLinkCodes.id });
      if (used.length !== 1) throw new ConflictError();
      await writeAudit(tx, actor, "telegram.linked", { type: LINK_AUDIT_ENTITY, id: link!.id }, {
        linkId: link!.id,
        role: actor.role,
        channel: input.channel,
        replaced: previous ? previous.id : null,
      });
      if (actor.role !== "owner") await queueLinkEventForOwners(tx, { link: link!, now: input.now, mode: input.mode, ownerIds: input.ownerIds });
      return {
        ok: true,
        link: link!,
        actor,
        alreadyLinked: false,
        previousAddress: previous && previous.address !== input.address ? previous.address : null,
        previousLocale: previous && isLocale(previous.locale) ? previous.locale : null,
      };
    });
  } catch (e) {
    // Паралельна прив'язка цього чату іншим користувачем (частковий унікальний індекс активної прив'язки).
    if (isUniqueViolation(e)) return { ok: false, reason: "chat_taken" };
    if (e instanceof ConflictError) return { ok: false, reason: "invalid" };
    throw e;
  }
}

/**
 * Уже використаний код у тому самому чаті: прив'язка, створена ним (або наявна, до якої його застосовано), досі активна й
 * належить тому самому користувачу → «уже прив'язано» (без змін у базі). Повторна обробка оновлення після збою процесу
 * отримує ту саму відповідь, що й перша (зокрема адресу старого чату, прив'язку якого замінено тим самим кодом, — щоб
 * повідомлення «прив'язку перенесено» не загубилося). Інакше — null (звичайна відмова «невірний код»).
 */
async function repeatedRedeem(
  tx: DbOrTx,
  input: RedeemInput,
  used: { linkId: string; actorId: string; usedAt: Date },
): Promise<RedeemResult | null> {
  const link = await getLinkById(tx, used.linkId);
  if (!link || link.status !== "active" || link.channel !== input.channel || link.address !== input.address || link.actorId !== used.actorId) {
    return null;
  }
  const actor = await resolveStoredActor(tx, used.actorId, { mode: input.mode, ownerIds: input.ownerIds });
  if (!actor || actor.permissions.size === 0) return { ok: false, reason: "actor_inactive" };
  if (actor.role !== "owner" && !(await loadBotPolicy(tx)).allowStaff) return { ok: false, reason: "staff_not_allowed" };
  const fresh = link.linkedAt.getTime() === used.usedAt.getTime();
  const [previous] = fresh
    ? await tx
        .select({ address: messengerLinks.address, locale: messengerLinks.locale })
        .from(messengerLinks)
        .where(
          and(
            eq(messengerLinks.channel, input.channel),
            eq(messengerLinks.actorId, used.actorId),
            eq(messengerLinks.status, "unlinked"),
            eq(messengerLinks.unlinkedAt, used.usedAt),
            ne(messengerLinks.address, input.address),
          ),
        )
        .limit(1)
    : [];
  return {
    ok: true,
    link,
    actor,
    alreadyLinked: !fresh,
    previousAddress: previous?.address ?? null,
    previousLocale: previous && isLocale(previous.locale) ? previous.locale : null,
  };
}

/** Подія «прив'язано працівника» для активних прив'язок власників (дедуплікація link:<id>; надсилає S8-3). */
async function queueLinkEventForOwners(
  tx: DbOrTx,
  input: { link: LinkRow; now: Date; mode: AppMode; ownerIds: ReadonlySet<string> },
): Promise<number> {
  const candidates = await tx
    .select({ id: messengerLinks.id, actorId: messengerLinks.actorId, channel: messengerLinks.channel })
    .from(messengerLinks)
    .where(and(eq(messengerLinks.status, "active"), ne(messengerLinks.id, input.link.id)));
  let queued = 0;
  for (const c of candidates) {
    const actor = await resolveStoredActor(tx, c.actorId, { mode: input.mode, ownerIds: input.ownerIds });
    if (!actor || actor.role !== "owner" || !can(actor, "staff.manage")) continue;
    const rows = await tx
      .insert(messengerOutbox)
      .values({
        channel: c.channel,
        linkId: c.id,
        kind: "link_event",
        dedupeKey: `link:${input.link.id}`,
        payload: { linkId: input.link.id, role: input.link.actorRole, event: "linked" },
        status: "pending",
        nextAttemptAt: input.now,
        createdAt: input.now,
      })
      .onConflictDoNothing()
      .returning({ id: messengerOutbox.id });
    queued += rows.length;
  }
  return queued;
}

// ---------------------------------------------------------------------------------------------------------------
// Керування прив'язками (застосунок і бот)
// ---------------------------------------------------------------------------------------------------------------

async function setStatus(
  db: DbOrTx,
  linkId: string,
  from: LinkStatus,
  to: LinkStatus,
  now: Date,
  extra: { disabledBy?: string | null; actorId?: string } = {},
): Promise<LinkRow | null> {
  const set: Partial<typeof messengerLinks.$inferInsert> = { status: to, updatedAt: now, state: null, stateExpiresAt: null };
  if (to === "disabled") {
    set.disabledAt = now;
    set.disabledBy = extra.disabledBy ?? null;
  }
  if (from === "disabled") {
    set.disabledAt = null;
    set.disabledBy = null;
  }
  if (to === "unlinked") {
    set.unlinkedAt = now;
    // Мітка (@username / ім'я) відв'язаного чату більше не потрібна (B6); сам рядок видаляє очищення через 180 днів.
    set.label = null;
  }
  const [row] = await db
    .update(messengerLinks)
    .set({ ...set, version: sql`${messengerLinks.version} + 1` })
    .where(
      and(
        eq(messengerLinks.id, linkId),
        eq(messengerLinks.status, from),
        extra.actorId !== undefined ? eq(messengerLinks.actorId, extra.actorId) : undefined,
      ),
    )
    .returning();
  return row ?? null;
}

/**
 * Відв'язати АКТИВНУ прив'язку (CAS active → unlinked) від імені її власника. Внутрішній шлях для дії бота
 * link.logout і для unlinkOwn; вимкнену власником прив'язку так не прибрати (інакше обхід вимкнення).
 */
export async function unlinkLink(
  db: DbOrTx,
  input: { linkId: string; actor: Actor; now: Date; via: "bot" | "app" },
): Promise<LinkRow | null> {
  return dbTransaction(db, async (tx) => {
    const row = await setStatus(tx, input.linkId, "active", "unlinked", input.now, { actorId: input.actor.id });
    if (row) {
      await writeAudit(tx, input.actor, "telegram.unlinked", { type: LINK_AUDIT_ENTITY, id: row.id }, { linkId: row.id, role: row.actorRole, via: input.via });
    }
    return row;
  });
}

/** «Відв'язати» в застосунку: лише власна активна прив'язка. Інакше — NotFoundError. */
export async function unlinkOwn(ctx: ServiceContext, linkId: string): Promise<LinkView> {
  if (!UUID_RE.test(linkId)) throw new NotFoundError("messenger_link");
  const row = await unlinkLink(ctx.db, { linkId, actor: ctx.actor, now: ctx.now(), via: "app" });
  if (!row) throw new NotFoundError("messenger_link");
  return toLinkView(row, ctx.now());
}

/** Власник (staff.manage) вимикає прив'язку: бот її не обслуговує, нові коди цього користувача не створюються. */
export async function disableLink(ctx: ServiceContext, linkId: string): Promise<LinkView> {
  requirePermission(ctx.actor, "staff.manage");
  if (!UUID_RE.test(linkId)) throw new NotFoundError("messenger_link");
  const now = ctx.now();
  const row = await ctx.db.transaction(async (tx) => {
    const r = await setStatus(tx, linkId, "active", "disabled", now, { disabledBy: ctx.actor.id });
    if (r) await writeAudit(tx, ctx.actor, "telegram.disabled", { type: LINK_AUDIT_ENTITY, id: r.id }, { linkId: r.id, role: r.actorRole });
    return r;
  });
  if (!row) throw new NotFoundError("messenger_link");
  return toLinkView(row, now);
}

/** Власник (staff.manage) вмикає вимкнену прив'язку. Чат уже прив'язано до іншого користувача → ConflictError. */
export async function enableLink(ctx: ServiceContext, linkId: string): Promise<LinkView> {
  requirePermission(ctx.actor, "staff.manage");
  if (!UUID_RE.test(linkId)) throw new NotFoundError("messenger_link");
  const now = ctx.now();
  let row: LinkRow | null;
  try {
    row = await ctx.db.transaction(async (tx) => {
      const r = await setStatus(tx, linkId, "disabled", "active", now);
      if (r) await writeAudit(tx, ctx.actor, "telegram.enabled", { type: LINK_AUDIT_ENTITY, id: r.id }, { linkId: r.id, role: r.actorRole });
      return r;
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new ConflictError();
    throw e;
  }
  if (!row) throw new NotFoundError("messenger_link");
  return toLinkView(row, now);
}

export interface LinkListItem extends LinkView {
  /** Роль на момент прив'язки (довідково; поточну визначає resolveStoredActor). */
  actorRole: "owner" | "staff";
  disabledAt: Date | null;
  unlinkedAt: Date | null;
  /** Чат недоступний (бота заблоковано / чат не знайдено) — сповіщення не надсилаються, доки чат не напише боту. */
  blockedAt: Date | null;
  blockedCode: LinkBlockCode | null;
}

/** Прив'язки: власник (staff.manage) — усі; інші — лише власні. Без адрес чатів. Найновіші — першими (≤ 200). */
export async function listLinks(ctx: ServiceContext, opts: { includeUnlinked?: boolean } = {}): Promise<LinkListItem[]> {
  const all = ctx.actor.role === "owner" && can(ctx.actor, "staff.manage");
  const rows = await ctx.db
    .select()
    .from(messengerLinks)
    .where(
      and(
        all ? undefined : eq(messengerLinks.actorId, ctx.actor.id),
        opts.includeUnlinked ? undefined : inArray(messengerLinks.status, ["active", "disabled"]),
      ),
    )
    .orderBy(asc(messengerLinks.status), desc(messengerLinks.linkedAt))
    .limit(200);
  const now = ctx.now();
  return rows.map((r) => ({
    ...toLinkView(r, now),
    actorRole: r.actorRole === "owner" ? "owner" : "staff",
    disabledAt: r.disabledAt,
    unlinkedAt: r.unlinkedAt,
    blockedAt: r.blockedAt,
    blockedCode: r.blockedAt ? (isLinkBlockCode(r.blockedCode) ? r.blockedCode : "chat_forbidden") : null,
  }));
}

/** Мова активної прив'язки (бот: «Налаштування» → мова). Повертає оновлений вигляд або null. */
export async function updateLinkLocale(db: DbOrTx, linkId: string, locale: Locale, now: Date = new Date()): Promise<LinkView | null> {
  if (!isLocale(locale)) throw new DomainError("error.validation", 400);
  const [row] = await db
    .update(messengerLinks)
    .set({ locale, version: sql`${messengerLinks.version} + 1`, updatedAt: now })
    .where(and(eq(messengerLinks.id, linkId), eq(messengerLinks.status, "active")))
    .returning();
  return row ? toLinkView(row, now) : null;
}

/** Зміна налаштувань сповіщень (частково): типи (лише відомі), час звіту HH:MM, день звіту. */
export const linkPrefsPatchSchema = z
  .object({
    enabled: z.partialRecord(z.enum(NOTIFICATION_TYPES), z.boolean()).optional(),
    dailyReportTime: z.string().regex(REPORT_TIME_RE).optional(),
    dailyReportDay: z.enum(DAILY_REPORT_DAYS).optional(),
  })
  .strict();
export type LinkPrefsPatch = z.infer<typeof linkPrefsPatchSchema>;

/**
 * Налаштування сповіщень активної прив'язки (бот S8-3, сторінка «Telegram»). Недійсний patch → ZodError;
 * actorId (власник налаштувань) не збігається / прив'язка неактивна → NotFoundError; версія не та → ConflictError.
 */
export async function updateLinkPrefs(
  db: DbOrTx,
  linkId: string,
  patch: unknown,
  opts: { actorId?: string; expectedVersion?: number; now?: Date } = {},
): Promise<LinkView> {
  const p = linkPrefsPatchSchema.parse(patch);
  const now = opts.now ?? new Date();
  return dbTransaction(db, async (tx) => {
    const [row] = await tx
      .select()
      .from(messengerLinks)
      .where(and(eq(messengerLinks.id, linkId), eq(messengerLinks.status, "active")))
      .for("no key update");
    if (!row || (opts.actorId !== undefined && row.actorId !== opts.actorId)) throw new NotFoundError("messenger_link");
    if (opts.expectedVersion !== undefined && row.version !== opts.expectedVersion) throw new ConflictError();
    const current = prefsFromRow(row);
    const enabled: Record<string, boolean> = { ...current.enabled };
    for (const [type, on] of Object.entries(p.enabled ?? {})) if (typeof on === "boolean") enabled[type] = on;
    const [updated] = await tx
      .update(messengerLinks)
      .set({
        notificationPrefs: enabled,
        dailyReportTime: p.dailyReportTime ?? current.dailyReportTime,
        dailyReportDay: p.dailyReportDay ?? current.dailyReportDay,
        version: sql`${messengerLinks.version} + 1`,
        updatedAt: now,
      })
      .where(and(eq(messengerLinks.id, row.id), eq(messengerLinks.version, row.version)))
      .returning();
    if (!updated) throw new ConflictError();
    return toLinkView(updated, now);
  });
}

/** Транзакція на Db або вкладена (savepoint) на Tx — обидва мають transaction(). */
function dbTransaction<T>(db: DbOrTx, fn: (tx: DbOrTx) => Promise<T>): Promise<T> {
  return (db as { transaction: (cb: (tx: DbOrTx) => Promise<T>) => Promise<T> }).transaction(fn);
}
