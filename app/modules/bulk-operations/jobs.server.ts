/**
 * Етап 7 (S7-3): фонові завдання масових операцій (docs/stage7-design.md §7.4, §7.6). Підключаються одним рядком у
 * мапу обробників (modules/shopify-sync/handlers.server.ts — createBulkJobHandlers).
 *
 * - bulk.operation {operationId}: одна частина (≤ BULK_CHUNK_SIZE елементів, новий не починається після
 *   BULK_CHUNK_DEADLINE_MS) від імені збереженого актора; лишилися pending → завдання ставить себе знову
 *   (dedupe bulk:<id>). Остаточна невдача (dead) → операція failed «job_dead», решта елементів — skipped «error».
 *   jobs.last_error пише обробник черги через jobErrorMessage (без SQL і параметрів).
 * - commands.purge: щодня — журнал команд (purgeCommandJournal, S7-1) і масові операції (purgeBulkOperations):
 *   180 днів; прострочені перегляди → expired; старі завершені завдання черги й оброблені події Shopify
 *   (jobs/retention.server.ts: 30 днів, найновіше на тип / тему лишається); проблеми перевірки даних відправлених
 *   замовлень закриваються (problems/shipped-orders.server.ts). Ланцюжок: спершу планує наступне (dedupe), потім очищає.
 */
import type { Db } from "~/db/client.server";
import { logger } from "~/lib/logger.server";
import { purgeCommandJournal } from "~/modules/commands/journal.server";
import { BULK_CHUNK_DEADLINE_MS, BULK_CHUNK_SIZE } from "~/modules/commands/limits";
import { enqueueJob } from "~/modules/jobs/queue.server";
import { purgeFinishedJobs, purgeProcessedWebhooks } from "~/modules/jobs/retention.server";
import { closeDataIssuesOfShippedOrders } from "~/modules/problems/shipped-orders.server";
import type { JobHandlers } from "~/modules/jobs/worker.server";
import { JOB } from "~/modules/shopify-sync/jobs";
import type { ServiceContext } from "~/server/types";
import { bulkJobDedupeKey, failBulkOperation, isOperationId, processBulkOperationChunk, purgeBulkOperations } from "./operations.server";

/** Інтервал щоденного очищення. */
export const COMMANDS_PURGE_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Перше очищення після старту обробника. */
export const COMMANDS_PURGE_FIRST_DELAY_MS = 30 * 60 * 1000;

/** Планує наступне очищення (одне очікуване завдання завдяки dedupeKey). true — поставлено. */
export function scheduleCommandsPurge(db: Db, opts: { now?: Date; delayMs?: number } = {}): Promise<boolean> {
  const now = opts.now ?? new Date();
  return enqueueJob(db, JOB.commandsPurge, {}, {
    dedupeKey: JOB.commandsPurge,
    runAt: new Date(now.getTime() + (opts.delayMs ?? COMMANDS_PURGE_INTERVAL_MS)),
    maxAttempts: 3,
  });
}

/** Одна частина операції завдання (і продовження, якщо лишилися елементи). */
export async function runBulkOperationJob(ctx: ServiceContext, operationId: string, opts: { ownerIds?: ReadonlySet<string> } = {}) {
  const result = await processBulkOperationChunk(ctx, operationId, {
    maxItems: BULK_CHUNK_SIZE,
    deadlineAt: Date.now() + BULK_CHUNK_DEADLINE_MS,
    ...(opts.ownerIds ? { ownerIds: opts.ownerIds } : {}),
  });
  if (result.status === "running" && (result.remaining > 0 || result.busy)) {
    await enqueueJob(ctx.db, JOB.bulkOperation, { operationId }, { dedupeKey: bulkJobDedupeKey(operationId), runAt: new Date(Date.now() + (result.busy ? 5_000 : 0)) });
  }
  logger.info("bulk.chunk", { operationId, processed: result.processed, remaining: result.remaining, status: result.status ?? "missing" });
  return result;
}

export function createBulkJobHandlers(deps: { db: Db; serviceContext: () => ServiceContext }): JobHandlers {
  return {
    [JOB.bulkOperation]: {
      run: async (job) => {
        const operationId = (job.payload as Record<string, unknown>).operationId;
        if (!isOperationId(operationId)) return;
        await runBulkOperationJob(deps.serviceContext(), operationId);
      },
      onDead: async (job) => {
        const operationId = (job.payload as Record<string, unknown>).operationId;
        if (isOperationId(operationId)) await failBulkOperation(deps.serviceContext(), operationId, "job_dead");
      },
    },
    [JOB.commandsPurge]: {
      run: async () => {
        const now = new Date();
        await scheduleCommandsPurge(deps.db, { now });
        const journal = await purgeCommandJournal(deps.db, now);
        const bulk = await purgeBulkOperations(deps.db, now);
        const oldJobs = await purgeFinishedJobs(deps.db, now);
        const oldWebhooks = await purgeProcessedWebhooks(deps.db, now);
        const shippedIssues = await closeDataIssuesOfShippedOrders(deps.db, now);
        logger.info("commands.purged", { journal, bulkDeleted: bulk.deleted, bulkExpired: bulk.expired, oldJobs, oldWebhooks, shippedIssues });
      },
    },
  };
}
