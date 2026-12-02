/**
 * Етап 8 (S8-3A): фонові завдання сповіщень (робочий режим; у демо — крок «насоса», pump.server.ts):
 *
 * - messenger.notify — ланцюжок кожні 2 хв (СПЕРШУ ставить наступний запуск, dedupe — назва завдання; потім один прохід
 *   runNotifyPass: джерела → черга, результати масових операцій, щоденні звіти). Є рядки pending → завдання
 *   messenger.outbox на «зараз».
 * - messenger.outbox — відправник (sendOutboxBatch: ≤ 25 рядків за прохід, темп Telegram); поки лишаються рядки pending —
 *   наступний прохід через 30 с; черга порожня — завдання не плануються, доки messenger.notify знову не поставить його.
 * Транспорт — Telegram лише з TELEGRAM_BOT_TOKEN (deps.transport) І підключеним ботом (сторінка «Telegram»,
 * messenger_channel_state — огляд E2). Без токена адреси Telegram недоставні (у чергу нічого не пишеться, наявні рядки
 * підключеного бота — failed «transport_unavailable»); бот відключено — у чергу нічого не пишеться (курсори → «зараз»:
 * події цього періоду не надходять і після повторного підключення), наявні рядки — skipped «bot_disconnected».
 */
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "~/db/client.server";
import { jobs } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { getEnv } from "~/lib/env.server";
import { enqueueJob } from "~/modules/jobs/queue.server";
import type { JobHandlers } from "~/modules/jobs/worker.server";
import type { ServiceContext } from "~/server/types";
import { MESSENGER_JOB } from "../jobs";
import { isSimulatorAddress, SimulatorTransport } from "../simulator/transport.server";
import type { MessengerTransport } from "../types";
import { telegramChannelConnected } from "./enqueue.server";
import { runNotifyPass } from "./notify.server";
import { sendOutboxBatch } from "./sender.server";

/** Інтервал ланцюжка messenger.notify. */
export const MESSENGER_NOTIFY_INTERVAL_MS = 2 * 60 * 1000;
/** Перший прохід після старту обробника. */
export const MESSENGER_NOTIFY_FIRST_DELAY_MS = 90 * 1000;
/** Інтервал messenger.outbox, поки в черзі є рядки pending. */
export const MESSENGER_OUTBOX_INTERVAL_MS = 30 * 1000;

/** Планує наступний прохід сповіщень (одне очікуване завдання завдяки dedupeKey). true — поставлено. */
export function scheduleMessengerNotify(db: Db, opts: { now?: Date; delayMs?: number } = {}): Promise<boolean> {
  const now = opts.now ?? new Date();
  return enqueueJob(db, MESSENGER_JOB.notify, {}, {
    dedupeKey: MESSENGER_JOB.notify,
    runAt: new Date(now.getTime() + (opts.delayMs ?? MESSENGER_NOTIFY_INTERVAL_MS)),
    maxAttempts: 3,
  });
}

/**
 * Завдання відправника не пізніше runAt: нове (dedupe — назва завдання) або вже очікуване переноситься раніше
 * (нові рядки не чекають запланованого пізніше повтору).
 */
export async function ensureOutboxJob(db: Db, runAt: Date): Promise<void> {
  const created = await enqueueJob(db, MESSENGER_JOB.outbox, {}, { dedupeKey: MESSENGER_JOB.outbox, runAt, maxAttempts: 3 });
  if (created) return;
  await db
    .update(jobs)
    .set({ runAt: sql`least(${jobs.runAt}, ${runAt.toISOString()}::timestamptz)` })
    .where(and(eq(jobs.dedupeKey, MESSENGER_JOB.outbox), eq(jobs.status, "queued")));
}

/** Те саме, що MessengerJobDeps (jobs.server.ts), — локальний тип без циклу модулів. */
export interface NotificationJobDeps {
  db: Db;
  baseCtx: () => ServiceContext;
  transport: () => Promise<MessengerTransport | null> | MessengerTransport | null;
  ownerIds?: () => ReadonlySet<string>;
}

export function createNotificationJobHandlers(deps: NotificationJobDeps): JobHandlers {
  const ownerIds = deps.ownerIds ?? (() => getEnv().ownerShopifyUserIds);
  return {
    [MESSENGER_JOB.notify]: {
      run: async () => {
        const now = new Date();
        await scheduleMessengerNotify(deps.db, { now });
        const base = deps.baseCtx();
        const telegram = await deps.transport();
        const pass = await runNotifyPass({
          ctx: { ...base, actor: SYSTEM_ACTOR },
          ownerIds: ownerIds(),
          now,
          // Доставність Telegram (токен І підключений бот, момент підключення) — runNotifyPass (telegramReach).
          telegramTransport: telegram !== null,
        });
        if (pass.pending > 0) await ensureOutboxJob(deps.db, now);
      },
    },
    [MESSENGER_JOB.outbox]: {
      run: async () => {
        const base = deps.baseCtx();
        const telegram = await deps.transport();
        let simulator: MessengerTransport | null = null;
        // Стан підключення читається один раз за прохід і лише коли трапилася адреса Telegram.
        let telegramConnected: Promise<boolean> | null = null;
        const r = await sendOutboxBatch({
          db: deps.db,
          mode: base.mode,
          ownerIds: ownerIds(),
          connected: (address) => isSimulatorAddress(address) || (telegramConnected ??= telegramChannelConnected(base)),
          transportFor: (address) => {
            if (!isSimulatorAddress(address)) return telegram;
            if (base.mode !== "demo") return null;
            simulator ??= new SimulatorTransport(deps.db);
            return simulator;
          },
        });
        if (r.pending > 0) await ensureOutboxJob(deps.db, new Date(Date.now() + MESSENGER_OUTBOX_INTERVAL_MS));
      },
    },
  };
}
