/**
 * Етап 6, WP1: обробники й розклади завдань курсів НБУ (docs/stage6-design.md §5.6): finance.fx_fetch_scheduled,
 * finance.fx_fetch, finance.fx_backfill. Контракт — FinanceJobModule (modules/finance/core/contracts.ts); статично
 * збирає modules/finance/jobs.server.ts. Обробники виконуються з SYSTEM_ACTOR; корисне навантаження й помилки — лише
 * коди валют, дати й коди помилок (§14.2). Кожен обробник НБУ ще раз перевіряє `finance.fx.nbuEnabled` ДО мережевого
 * запиту (I18). У демо обробника черги немає (ensureJobWorker — лише з ключами Shopify і DATABASE_URL).
 */
import { and, eq, gte, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "~/db/client.server";
import { fxRates, jobs } from "~/db/schema";
import type { OfficialFxRateSource } from "~/integrations/directories/types";
import { createNbuSource } from "~/integrations/fx/nbu.server";
import { DomainError } from "~/lib/errors";
import { logger } from "~/lib/logger.server";
import { addDays, businessDate, parseIsoDate } from "~/lib/periods";
import type { FinanceJobDeps } from "~/modules/finance/core/contracts";
import { FINANCE_JOB, FINANCE_JOB_TIMING } from "~/modules/finance/jobs";
import type { JobRow } from "~/modules/jobs/queue.server";
import { isRetryable, type JobHandlers } from "~/modules/jobs/worker.server";
import { NBU_BACKFILL_WINDOW_DAYS, splitWindows } from "./nbu-parse";
import { runFxBackfill, runFxFetch, runFxFetchScheduled, scheduleFxChain } from "./nbu-fetch.server";
import { enqueueNbuGaps } from "./nbu-gaps.server";

const isoDate = z.string().refine((v) => parseIsoDate(v) === v, "date");

const backfillPayload = z
  .object({ currency: z.string().regex(/^[A-Z]{3}$/), from: isoDate, to: isoDate })
  .refine((p) => p.from <= p.to && splitWindows(p.from, p.to, NBU_BACKFILL_WINDOW_DAYS).length === 1, "window");

export interface FxJobOptions {
  /** Джерело курсів (тести — фікстури); типово — НБУ (createNbuSource). */
  source?: OfficialFxRateSource;
}

export function handlers(deps: FinanceJobDeps, opts: FxJobOptions = {}): JobHandlers {
  const source = () => opts.source ?? createNbuSource();
  return {
    [FINANCE_JOB.fxFetchScheduled]: {
      run: async () => {
        const outcome = await runFxFetchScheduled(deps.db);
        logger.info("fx.fetch_scheduled", { status: outcome.status });
      },
    },
    [FINANCE_JOB.fxFetch]: {
      run: async (job) => runFetchJob(deps, job, source()),
    },
    [FINANCE_JOB.fxBackfill]: {
      run: async (job) => {
        const p = backfillPayload.safeParse(job.payload);
        if (!p.success) throw new DomainError("job.invalidPayload", 422, { type: FINANCE_JOB.fxBackfill });
        const outcome = await runFxBackfill(deps.db, { source: source(), ...p.data, mode: deps.serviceContext().mode });
        if (outcome.status === "disabled") logger.info("fx.backfill_skipped", { status: outcome.status });
      },
    },
  };
}

/** Курси «застаріли», коли найновіший рядок НБУ старший за стільки днів (запасний курс діє fx.fallbackDays = 7). */
export const NBU_STALE_DAYS = 2;
/** Не частіше одного повідомлення про застарілі курси на добу (менше 24 год — щоб слот щодня збігався). */
export const NBU_ALERT_PAUSE_MS = 20 * 60 * 60 * 1000;

async function nbuRatesStale(db: Db, today: string): Promise<boolean> {
  const [row] = await db.select({ d: sql<string | null>`max(${fxRates.effectiveDate})` }).from(fxRates).where(eq(fxRates.source, "nbu"));
  return !row?.d || row.d < addDays(today, -NBU_STALE_DAYS);
}

async function reportedRecently(db: Db, now: Date): Promise<boolean> {
  const rows = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.type, FINANCE_JOB.fxFetch), eq(jobs.status, "dead"), gte(jobs.updatedAt, new Date(now.getTime() - NBU_ALERT_PAUSE_MS))))
    .limit(1);
  return rows.length > 0;
}

/**
 * Одне отримання курсів. Завдання стає «мертвим» (→ повідомлення власнику system_error) лише тоді, коли курси справді
 * застаріли, і не частіше разу на добу; інакше збій видно в стані курсів, а наступна спроба — за розкладом.
 */
async function runFetchJob(deps: FinanceJobDeps, job: Pick<JobRow, "attempts" | "maxAttempts">, source: OfficialFxRateSource): Promise<void> {
  let failure: unknown = null;
  try {
    const outcome = await runFxFetch(deps.db, { source, mode: deps.serviceContext().mode });
    if (outcome.status === "disabled" || outcome.status === "demo") {
      if (outcome.status === "disabled") logger.info("fx.fetch_skipped", { status: outcome.status });
      return;
    }
    if (outcome.inserted > 0) await enqueueNbuGaps(deps.db);
  } catch (error) {
    if (isRetryable(error) && job.attempts < job.maxAttempts) throw error;
    failure = error;
  }
  const now = new Date();
  if (!(await nbuRatesStale(deps.db, businessDate(now)))) return;
  if (await reportedRecently(deps.db, now)) return;
  throw failure ?? new DomainError("nbu.stale", 502);
}

/**
 * Запуск ланцюжка розкладу: перша ланка — через 5 хв після старту (уже заплановану не переносить). Сам ланцюжок
 * мережі не торкається: отримання ставиться лише з увімкненими nbuEnabled і autoFetch. Не кидає винятків.
 */
export async function ensureSchedules(db: Db): Promise<void> {
  try {
    await scheduleFxChain(db, { delayMs: FINANCE_JOB_TIMING.fxFetchFirstDelayMs });
  } catch (error) {
    logger.error("fx.schedules_failed", { error });
  }
}
