/**
 * Етап 8 (S8-3A): одержувачі сповіщень і запис у чергу messenger_outbox (docs/stage8-design.md §10, §5.3).
 *
 * Одержувач — АКТИВНА прив'язка (status = active), чий актор ЗНОВУ визначений з поточними правами (resolveStoredActor)
 * активний (хоч один дозвіл), дозволений політикою бота (policyAllowsActor: працівник — лише з allowStaff), бот
 * увімкнено (telegram.enabled), адреса доставна (симулятор — лише демо; Telegram — лише з токеном І підключеним ботом:
 * telegramDeliverable), а тип доступний актору
 * (canReceiveType: аудиторія + дозвіл; фінансові / критичні / link_event — лише власник) і ввімкнений у налаштуваннях
 * прив'язки (поверх типових значень ролі). Подія раніше за прив'язку — не надсилається (без історії).
 *
 * «Відключити» на сторінці «Telegram» (огляд E2): адреси Telegram недоставні, доки бот знову не підключено. Події цього
 * періоду НЕ стають у чергу й не надходять і після повторного підключення: одержувачів у Telegram немає → курсори джерел
 * переводяться на «зараз» (те саме правило, що «немає одержувачів»), а прив'язці Telegram не надсилається подія, старша
 * за момент підключення бота (Recipient.since — як «подія раніше за прив'язку»; це й для демо, де чат симулятора тримає
 * джерело в скануванні з перекриттям 10 хв). Рядки, що вже чекали в черзі, відправник пропускає (skipped
 * «bot_disconnected»). Винятки: щоденний звіт, час якого настав під час відключення, після підключення надходить як
 * пропущений (позначка «із запізненням»); підсумок масової операції, підтвердженої в боті (вікно доби без курсора), —
 * якщо операція завершилася за останню добу. Симулятор демо від підключення не залежить.
 * Запис — ON CONFLICT (link_id, dedupe_key) DO NOTHING: паралельні проходи й перекриття вікна не дублюють рядків.
 */
import { eq } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { messengerLinks, messengerOutbox } from "~/db/schema";
import type { Actor } from "~/domain/permissions";
import { logger } from "~/lib/logger.server";
import { resolveStoredActor } from "~/modules/bulk-operations/actor.server";
import { telegramStatus } from "~/modules/telegram/setup.server";
import type { AppMode, ServiceContext } from "~/server/types";
import { actorIsActive } from "../access.server";
import type { MessengerChannel, OutboxKind } from "../constants";
import { toLinkView } from "../links.server";
import { loadBotPolicy, policyAllowsActor } from "../policy.server";
import { isSimulatorAddress } from "../simulator/transport.server";
import type { NotificationPrefs } from "../types";
import { OUTBOX_PAYLOADS } from "./payloads";
import type { NotificationEvent } from "./sources.server";
import { canReceiveKind, isNotificationType, typeEnabledFor } from "./types";

export interface Recipient {
  linkId: string;
  channel: MessengerChannel;
  actor: Actor;
  prefs: NotificationPrefs;
  linkedAt: Date;
  /**
   * Найраніший момент події, яку можна поставити в чергу цій прив'язці: момент прив'язки, а для Telegram — і момент
   * підключення бота (події періоду «Відключено» не надходять і після повторного підключення — E2).
   */
  since: Date;
  /** Бізнес-дата останнього щоденного звіту (messenger_links.last_daily_report_on). */
  lastDailyReportOn: string | null;
}

export interface RecipientOptions {
  mode: AppMode;
  ownerIds: ReadonlySet<string>;
  /** Чи можна доставити на адресу (симулятор — лише демо; Telegram — лише з TELEGRAM_BOT_TOKEN і підключеним ботом). */
  deliverable: (address: string) => boolean;
  /** Момент, з якого події доставні на адресу (Telegram — підключення бота), або null — без обмеження (типово). */
  deliverableSince?: (address: string) => Date | null;
  now: Date;
}

/**
 * Типове правило доставності адреси для середовища: симулятор — лише демо (підключення бота не потрібне); Telegram —
 * telegramAvailable (токен І підключений бот — telegramReach).
 */
export function deliverableFor(mode: AppMode, telegramAvailable: boolean): (address: string) => boolean {
  return (address) => (isSimulatorAddress(address) ? mode === "demo" : telegramAvailable);
}

/**
 * Бот Telegram ПІДКЛЮЧЕНИЙ власником (сторінка «Telegram» → «Підключити»): той самий стан, що telegramStatus(ctx).connected
 * (messenger_channel_state з адресою вебхука й моментом підключення); після «Відключити» — false.
 */
export async function telegramChannelConnected(ctx: ServiceContext): Promise<boolean> {
  return (await telegramStatus(ctx)).connected;
}

export interface TelegramReach {
  /** Сповіщення в Telegram доставні: є транспорт (TELEGRAM_BOT_TOKEN) І бот підключений. */
  deliverable: boolean;
  /** Момент (останнього) підключення бота — подія, старша за нього, у Telegram не ставиться; null — недоставно. */
  since: Date | null;
}

/** Доставність Telegram для проходу сповіщень. Без транспорту (токена) база не читається. */
export async function telegramReach(ctx: ServiceContext, transportAvailable: boolean): Promise<TelegramReach> {
  if (!transportAvailable) return { deliverable: false, since: null };
  const status = await telegramStatus(ctx);
  return status.connected ? { deliverable: true, since: status.connectedAt } : { deliverable: false, since: null };
}

/** Обмеження «з моменту підключення» лише для адрес Telegram (симулятор — без обмеження). */
export function telegramSince(reach: TelegramReach): (address: string) => Date | null {
  return (address) => (isSimulatorAddress(address) ? null : reach.since);
}

/** Активні прив'язки, що можуть отримувати сповіщення зараз (політика, актор, доставність). */
export async function loadRecipients(db: DbOrTx, opts: RecipientOptions): Promise<Recipient[]> {
  const policy = await loadBotPolicy(db);
  if (!policy.enabled) return [];
  const rows = await db.select().from(messengerLinks).where(eq(messengerLinks.status, "active"));
  const actors = new Map<string, Actor | null>();
  const out: Recipient[] = [];
  for (const row of rows) {
    if (!opts.deliverable(row.address)) continue;
    if (!actors.has(row.actorId)) actors.set(row.actorId, await resolveStoredActor(db, row.actorId, { mode: opts.mode, ownerIds: opts.ownerIds }));
    const actor = actors.get(row.actorId) ?? null;
    if (!actorIsActive(actor) || !policyAllowsActor(policy, actor)) continue;
    const connectedAt = opts.deliverableSince?.(row.address) ?? null;
    out.push({
      linkId: row.id,
      channel: row.channel,
      actor,
      prefs: toLinkView(row, opts.now).prefs,
      linkedAt: row.linkedAt,
      since: connectedAt && connectedAt.getTime() > row.linkedAt.getTime() ? connectedAt : row.linkedAt,
      lastDailyReportOn: row.lastDailyReportOn,
    });
  }
  return out;
}

/** Хто з одержувачів отримує вид (тип — доступ + перемикач; link_event — власник зі staff.manage). */
export function recipientsForKind(kind: OutboxKind, all: readonly Recipient[]): Recipient[] {
  return all.filter((r) => (isNotificationType(kind) ? typeEnabledFor(r.prefs, r.actor, kind) : canReceiveKind(r.actor, kind)));
}

const INSERT_CHUNK = 400;

/**
 * Записує події в чергу для одержувачів (ON CONFLICT DO NOTHING). Повертає кількість НОВИХ рядків.
 * Payload кожної події перевіряється суворою схемою виду (payloads.ts): недійсна подія не записується (помилка коду).
 */
export async function enqueueEvents(db: DbOrTx, events: readonly NotificationEvent[], recipients: readonly Recipient[], now: Date): Promise<number> {
  const rows: Array<typeof messengerOutbox.$inferInsert> = [];
  for (const e of events) {
    const parsed = OUTBOX_PAYLOADS[e.kind].safeParse(e.payload);
    if (!parsed.success) {
      logger.warn("messenger.notify_invalid_event", { kind: e.kind });
      continue;
    }
    const targets = e.linkId
      ? recipients.filter((r) => r.linkId === e.linkId && canReceiveKind(r.actor, e.kind))
      : recipientsForKind(e.kind, recipients).filter((r) => e.at.getTime() >= r.since.getTime());
    for (const r of targets) {
      rows.push({
        channel: r.channel,
        linkId: r.linkId,
        kind: e.kind,
        dedupeKey: e.dedupeKey,
        payload: parsed.data as Record<string, unknown>,
        status: "pending",
        attempts: 0,
        nextAttemptAt: now,
        createdAt: now,
      });
    }
  }
  let inserted = 0;
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    const chunk = rows.slice(i, i + INSERT_CHUNK);
    const res = await db
      .insert(messengerOutbox)
      .values(chunk)
      .onConflictDoNothing({ target: [messengerOutbox.linkId, messengerOutbox.dedupeKey] })
      .returning({ id: messengerOutbox.id });
    inserted += res.length;
  }
  return inserted;
}
