import { randomUUID } from "node:crypto";
import type { Db } from "~/db/client.server";
import { logger, redact } from "~/lib/logger.server";
import { DomainError } from "~/lib/errors";
import { ShopifyApiError } from "~/integrations/shopify/admin-client.server";
import { claimJob, completeJob, failJob, type JobRow } from "./queue.server";

export interface JobHandler {
  run(job: JobRow): Promise<void>;
  /** Викликається, коли завдання остаточно не вдалося (dead). */
  onDead?(job: JobRow, error: string): Promise<void>;
}

export type JobHandlers = Record<string, JobHandler>;

/**
 * Текст помилки для `jobs.last_error` і `onDead` (етап 6, S5, R7-27; docs/stage6-design.md §14.2): `jobs.last_error`
 * зберігається без маскування й показується на сторінках (синхронізація Shopify, картка замовлення), тому лише те, що
 * лишає логер (`redact`): назва помилки, код SQLSTATE / код помилки, безпечний перший рядок повідомлення (помилка
 * запиту Drizzle «Failed query: <SQL> params: <значення>» → «Database query failed»; телефони / email замасковано).
 * Ніколи — текст SQL чи параметри.
 */
export function jobErrorMessage(error: unknown): string {
  const r = redact(error instanceof Error ? error : new Error(String(error))) as { name?: unknown; code?: unknown; message?: unknown };
  const name = typeof r.name === "string" && r.name ? r.name : "Error";
  const message = typeof r.message === "string" ? r.message.trim() : "";
  const code = typeof r.code === "string" ? r.code : null;
  const text = message || name;
  return code ? `${text} [${code}]` : text;
}

export function isRetryable(error: unknown): boolean {
  if (error instanceof ShopifyApiError) return error.retryable;
  if (error instanceof DomainError) return false;
  return true;
}

/** Обробляє готові завдання до вичерпання черги або ліміту. Повертає кількість оброблених. */
export async function runJobsOnce(db: Db, handlers: JobHandlers, opts: { workerId?: string; limit?: number } = {}): Promise<number> {
  const workerId = opts.workerId ?? `w-${process.pid}`;
  let processed = 0;
  while (processed < (opts.limit ?? 20)) {
    const job = await claimJob(db, workerId);
    if (!job) break;
    processed++;
    const handler = handlers[job.type];
    try {
      if (!handler) throw new DomainError("job.unknownType", 500, { type: job.type });
      await handler.run(job);
      await completeJob(db, job);
    } catch (e) {
      const message = jobErrorMessage(e);
      const outcome = await failJob(db, job, message, isRetryable(e));
      logger.warn("job.failed", { type: job.type, attempts: job.attempts, outcome, error: e });
      if (outcome === "dead") await handler?.onDead?.(job, message).catch(() => undefined);
    }
  }
  return processed;
}

/** Фоновий обробник у процесі сервера (опитування БД). Стан — у БД, тому перезапуск безпечний. */
export function startJobWorker(db: Db, handlers: JobHandlers, intervalMs = 3000): { stop(): void } {
  const workerId = `w-${process.pid}-${randomUUID().slice(0, 8)}`;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const tick = async () => {
    if (stopped) return;
    try {
      await runJobsOnce(db, handlers, { workerId });
    } catch (e) {
      logger.error("job.worker_error", { error: e });
    }
    if (!stopped) timer = setTimeout(tick, intervalMs);
  };
  timer = setTimeout(tick, 1000);
  logger.info("job.worker_started", { workerId });
  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
