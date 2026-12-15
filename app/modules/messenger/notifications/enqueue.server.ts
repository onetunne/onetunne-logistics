/**
 * Етап 8 (S8-3A): одержувачі сповіщень і запис у чергу messenger_outbox (docs/stage8-design.md §10, §5.3).
 *
 * Одержувач — АКТИВНА прив'язка (status = active) доступного чату (без blocked_at: бот не заблокований, чат існує —
 * позначку ставить відправник, знімає будь-яке вхідне оновлення з чату), чий актор ЗНОВУ визначений з поточними правами (resolveStoredActor)
 * активний (хоч один дозвіл), дозволений політикою бота (policyAllowsActor: працівник — лише з allowStaff), бот
 * увімкнено (telegram.enabled), адреса доставна (симулятор — лише демо; Telegram — лише з токеном І підключеним ботом:
 * telegramDeliverable), а тип доступний актору
 * (canReceiveType: аудиторія + дозвіл; фінансові / критичні / link_event — лише власник) і ввімкнений у налаштуваннях
 * прив'язки (поверх типових значень ролі). Подія раніше за прив'язку — не надсилається (без історії).
 *
 * «Відключити» на сторінці «Telegram» (огляд E2): адреси Telegram недоставні, доки бот знову не підключено. Події цього
 * періоду НЕ стають у чергу: одержувачів у Telegram немає → курсори джерел переводяться на «зараз» (те саме правило, що
 * «немає одержувачів»), тож після повторного підключення вони не надходять. Рядки, що вже чекали в черзі, відправник
 * пропускає (skipped «bot_disconnected»). Межі правила: після повторного підключення можуть надійти події останнього
 * проходу перед ним (≈ 2 хв — курсор стоїть на моменті останнього проходу; у демо, де чат симулятора тримає джерело в
 * скануванні, — до 10 хв перекриття вікна); щоденний звіт, час якого настав під час відключення, надходить як пропущений
 * (позначка «із запізненням»); підсумок масової операції, підтвердженої в боті (вікно доби без курсора), — якщо операція
 * завершилася за останню добу. Подій НЕ відсікаємо за моментом підключення: «Підключити ще раз» без відключення
 * (connectedAt оновлюється) інакше губив би події кількох останніх хвилин. Симулятор демо від підключення не залежить.
 * Запис — ON CONFLICT (link_id, dedupe_key) DO NOTHING: паралельні проходи й перекриття вікна не дублюють рядків.
 *
 * Картка комплектації замінює «🆕 Нове замовлення» (types.ts newOrderReplacedByPicking — типове правило без явного
 * вибору): ставлячи картку в чергу прив'язці, якій «Нове замовлення» не надсилається, черга (1) переводить ще не
 * надіслані рядки «Нове замовлення» того самого замовлення цієї прив'язки в skipped «superseded» (CAS: pending, не «у
 * польоті») і (2) ставить «надгробок» — skipped-рядок із тим самим ключем new_order:<замовлення>, тож пізніший запис
 * «Нового замовлення» (стара версія застосунку під час розгортання, яка правила не знає) конфліктує й не з'являється.
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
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
  /** Бізнес-дата останнього щоденного звіту (messenger_links.last_daily_report_on). */
  lastDailyReportOn: string | null;
}

export interface RecipientOptions {
  mode: AppMode;
  ownerIds: ReadonlySet<string>;
  /** Чи можна доставити на адресу (симулятор — лише демо; Telegram — лише з TELEGRAM_BOT_TOKEN і підключеним ботом). */
  deliverable: (address: string) => boolean;
  now: Date;
}

/**
 * Типове правило доставності адреси для середовища: симулятор — лише демо (підключення бота не потрібне); Telegram —
 * telegramAvailable (токен І підключений бот — telegramDeliverable).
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

/** Чи доставляти сповіщення в Telegram: є транспорт (TELEGRAM_BOT_TOKEN) І бот підключений. Без токена база не читається. */
export async function telegramDeliverable(ctx: ServiceContext, transportAvailable: boolean): Promise<boolean> {
  return transportAvailable && (await telegramChannelConnected(ctx));
}

/** Активні прив'язки, що можуть отримувати сповіщення зараз (політика, актор, доставність). */
export async function loadRecipients(db: DbOrTx, opts: RecipientOptions): Promise<Recipient[]> {
  const policy = await loadBotPolicy(db);
  if (!policy.enabled) return [];
  const rows = await db.select().from(messengerLinks).where(eq(messengerLinks.status, "active"));
  const actors = new Map<string, Actor | null>();
  const out: Recipient[] = [];
  for (const row of rows) {
    // Чат недоступний (бота заблоковано / чат не знайдено) — подій не ставимо, доки чат знову не напише боту.
    if (row.blockedAt) continue;
    if (!opts.deliverable(row.address)) continue;
    if (!actors.has(row.actorId)) actors.set(row.actorId, await resolveStoredActor(db, row.actorId, { mode: opts.mode, ownerIds: opts.ownerIds }));
    const actor = actors.get(row.actorId) ?? null;
    if (!actorIsActive(actor) || !policyAllowsActor(policy, actor)) continue;
    out.push({
      linkId: row.id,
      channel: row.channel,
      actor,
      prefs: toLinkView(row, opts.now).prefs,
      linkedAt: row.linkedAt,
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
  /** Картки комплектації: «Нове замовлення» того самого замовлення цим прив'язкам — замінено (див. опис модуля). */
  const replaced = new Map<string, { channel: MessengerChannel; linkIds: string[] }>();
  for (const e of events) {
    const parsed = OUTBOX_PAYLOADS[e.kind].safeParse(e.payload);
    if (!parsed.success) {
      logger.warn("messenger.notify_invalid_event", { kind: e.kind });
      continue;
    }
    const targets = e.linkId
      ? recipients.filter((r) => r.linkId === e.linkId && canReceiveKind(r.actor, e.kind))
      : recipientsForKind(e.kind, recipients).filter((r) => e.at.getTime() >= r.linkedAt.getTime());
    if (e.kind === "picking_card") {
      const orderId = (parsed.data as { orderId: string }).orderId;
      for (const r of targets) {
        if (typeEnabledFor(r.prefs, r.actor, "new_order")) continue;
        const key = newOrderDedupeKey(orderId);
        const entry = replaced.get(key);
        if (entry) entry.linkIds.push(r.linkId);
        else replaced.set(key, { channel: r.channel, linkIds: [r.linkId] });
      }
    }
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
  for (const [dedupeKey, { channel, linkIds }] of replaced) await supersedeNewOrders(db, channel, dedupeKey, linkIds, now);
  return inserted;
}

/** Ключ дедуплікації «Нового замовлення» (той самий, що в джерелі orders — sources.server.ts). */
export function newOrderDedupeKey(orderId: string): string {
  return `new_order:${orderId}`;
}

/**
 * «Нове замовлення» замінено карткою комплектації: незахоплені рядки (pending, не «у польоті») → skipped «superseded»;
 * для решти прив'язок — «надгробок» (skipped-рядок із тим самим ключем: новий запис «Нового замовлення» конфліктує).
 * Надгробки не рахуються в «нових рядках» і не надсилаються.
 */
async function supersedeNewOrders(db: DbOrTx, channel: MessengerChannel, dedupeKey: string, linkIds: readonly string[], now: Date): Promise<void> {
  const ids = [...new Set(linkIds)];
  for (let i = 0; i < ids.length; i += INSERT_CHUNK) {
    const chunk = ids.slice(i, i + INSERT_CHUNK);
    await db
      .update(messengerOutbox)
      .set({ status: "skipped", errorCode: "superseded" })
      .where(
        and(
          inArray(messengerOutbox.linkId, chunk),
          eq(messengerOutbox.dedupeKey, dedupeKey),
          eq(messengerOutbox.kind, "new_order"),
          eq(messengerOutbox.status, "pending"),
          isNull(messengerOutbox.inflightAt),
        ),
      );
    await db
      .insert(messengerOutbox)
      .values(
        chunk.map((linkId) => ({
          channel,
          linkId,
          kind: "new_order" as const,
          dedupeKey,
          payload: {},
          status: "skipped" as const,
          errorCode: "superseded",
          attempts: 0,
          nextAttemptAt: now,
          createdAt: now,
        })),
      )
      .onConflictDoNothing({ target: [messengerOutbox.linkId, messengerOutbox.dedupeKey] });
  }
}
