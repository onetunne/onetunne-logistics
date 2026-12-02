/**
 * Етап 8 (S8-1A): фонові завдання бота (docs/stage8-design.md §3, §5.5). Підключаються одним рядком у мапу обробників
 * (modules/shopify-sync/handlers.server.ts — createMessengerJobHandlers); S8-3 додає сюди сповіщення й чергу.
 *
 * - messenger.action {confirmationId}: підтверджена async-дія або відкладене важке читання (рядок «executing») →
 *   runConfirmedAction від імені ПРИВ'ЯЗАНОГО користувача з поточними правами (не SYSTEM_ACTOR). Транспорту немає
 *   (немає TELEGRAM_BOT_TOKEN) → підтвердження failed «transport_unavailable», дія не виконується. Остаточна невдача
 *   (dead) → failed «job_dead» і повідомлення «не вдалося виконати».
 * - messenger.purge: щодня (ланцюжок: спершу планує наступний запуск, потім очищає) — purgeMessenger.
 * - S8-3A: messenger.notify (сповіщення: джерела → черга, щоденні звіти; кожні 2 хв) і messenger.outbox (відправник черги;
 *   кожні 30 с, поки є рядки pending) — notifications/jobs.server.ts.
 */
import type { Db } from "~/db/client.server";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { getEnv } from "~/lib/env.server";
import { logger } from "~/lib/logger.server";
import { enqueueJob } from "~/modules/jobs/queue.server";
import type { JobHandlers } from "~/modules/jobs/worker.server";
import type { ServiceContext } from "~/server/types";
import { abandonConfirmation, failExecutingConfirmation } from "./confirm.server";
import { runConfirmedAction } from "./core.server";
import { MESSENGER_JOB } from "./jobs";
import { purgeMessenger } from "./journal.server";
import { createNotificationJobHandlers } from "./notifications/jobs.server";
import type { MessengerTransport } from "./types";

export { MESSENGER_JOB, actionJobDedupeKey } from "./jobs";
export {
  ensureOutboxJob,
  MESSENGER_NOTIFY_FIRST_DELAY_MS,
  MESSENGER_NOTIFY_INTERVAL_MS,
  MESSENGER_OUTBOX_INTERVAL_MS,
  scheduleMessengerNotify,
} from "./notifications/jobs.server";

/** Інтервал щоденного очищення. */
export const MESSENGER_PURGE_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Перше очищення після старту обробника. */
export const MESSENGER_PURGE_FIRST_DELAY_MS = 40 * 60 * 1000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Планує наступне очищення (одне очікуване завдання завдяки dedupeKey). true — поставлено. */
export function scheduleMessengerPurge(db: Db, opts: { now?: Date; delayMs?: number } = {}): Promise<boolean> {
  const now = opts.now ?? new Date();
  return enqueueJob(db, MESSENGER_JOB.purge, {}, {
    dedupeKey: MESSENGER_JOB.purge,
    runAt: new Date(now.getTime() + (opts.delayMs ?? MESSENGER_PURGE_INTERVAL_MS)),
    maxAttempts: 3,
  });
}

export interface MessengerJobDeps {
  db: Db;
  /** Контекст середовища (актор замінюється прив'язаним користувачем). */
  baseCtx: () => ServiceContext;
  /** Транспорт каналу (Telegram) або null — без TELEGRAM_BOT_TOKEN. */
  transport: () => Promise<MessengerTransport | null> | MessengerTransport | null;
  /** OWNER_SHOPIFY_USER_IDS; типово — зі змінних середовища (читається під час виконання завдання). */
  ownerIds?: () => ReadonlySet<string>;
}

function confirmationIdOf(payload: unknown): string | null {
  const id = (payload as Record<string, unknown> | null)?.confirmationId;
  return typeof id === "string" && UUID_RE.test(id) ? id : null;
}

export function createMessengerJobHandlers(deps: MessengerJobDeps): JobHandlers {
  const ownerIds = deps.ownerIds ?? (() => getEnv().ownerShopifyUserIds);
  return {
    [MESSENGER_JOB.action]: {
      run: async (job) => {
        const id = confirmationIdOf(job.payload);
        if (!id) return;
        const transport = await deps.transport();
        if (!transport) {
          if (await failExecutingConfirmation(deps.db, id, "transport_unavailable", new Date())) logger.warn("messenger.action_no_transport", { confirmationId: id });
          return;
        }
        await runConfirmedAction({ ctx: { ...deps.baseCtx(), actor: SYSTEM_ACTOR }, transport, ownerIds: ownerIds() }, id);
      },
      onDead: async (job) => {
        const id = confirmationIdOf(job.payload);
        if (!id) return;
        const transport = await Promise.resolve(deps.transport()).catch(() => null);
        await abandonConfirmation({ db: deps.db, transport, now: new Date() }, id, "job_dead");
      },
    },
    [MESSENGER_JOB.purge]: {
      run: async () => {
        const now = new Date();
        await scheduleMessengerPurge(deps.db, { now });
        const r = await purgeMessenger(deps.db, now);
        logger.info("messenger.purged", { ...r });
      },
    },
    // S8-3A: сповіщення (messenger.notify) і відправник черги (messenger.outbox).
    ...createNotificationJobHandlers({ ...deps, ownerIds }),
  };
}
