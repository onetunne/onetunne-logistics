/**
 * Етап 6, WP10: завдання знімків звітів (docs/stage6-design.md §13.1) — модуль FinanceJobModule (контракт —
 * modules/finance/core/contracts.ts), статично зібраний modules/finance/jobs.server.ts. СУТО ВНУТРІШНІЙ (INTERNAL_JOB_MODULES):
 * обробники працюють від SYSTEM_ACTOR без перевірки власника; сторінки, маршрути, команди й ШІ його не імпортують
 * (тест-сканер). У демо обробника немає (ensureJobWorker — лише з ключами Shopify і DATABASE_URL): знімки — вручну.
 *
 * - `finance.snapshot_scheduled` щогодини (ланцюжок: спершу ставить наступну ланку, dedupe `finance.snapshot_scheduled`):
 *   якщо `finance.reports.scheduledSnapshots` увімкнено — для кожного завершеного періоду без знімка (periods.ts
 *   duePeriods: учора й до SCHEDULED_DAY_CATCHUP днів назад, минулий ISO-тиждень, минулий місяць — після 06:00 Києва)
 *   ставить `finance.snapshot {kind, from}` (dedupe `finance-snapshot:<kind>:<from>`).
 * - `finance.snapshot {kind, from}`: у валюті звітності, під тим самим FIOP-блокуванням, що й saveReportSnapshot, —
 *   перевірка «знімка ще немає» і збереження (джерело scheduled, не остаточний) в одній транзакції: повтор завдання
 *   (повторна доставка, дві ланки) нової версії не створює. Корисне навантаження й помилки — лише вид і дата (§14.2).
 */
import { and, count, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db, DbOrTx } from "~/db/client.server";
import { financeReportSnapshots } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { DomainError } from "~/lib/errors";
import { logger } from "~/lib/logger.server";
import { parseIsoDate } from "~/lib/periods";
import { writeAudit } from "~/modules/audit/audit.server";
import type { FinanceJobDeps } from "~/modules/finance/core/contracts";
import { lockFinanceOperation } from "~/modules/finance/core/locks.server";
import { loadFinanceSettings } from "~/modules/finance/core/settings.server";
import { saveReportSnapshot } from "~/modules/finance/core/snapshots.server";
import { DEFAULT_STORE_ID } from "~/modules/finance/core/store.server";
import { buildReportData } from "~/modules/finance-analytics/report-data.server";
import { FINANCE_JOB, FINANCE_JOB_TIMING, financeJobDedupe } from "~/modules/finance/jobs";
import { enqueueJob } from "~/modules/jobs/queue.server";
import type { JobHandlers } from "~/modules/jobs/worker.server";
import type { ServiceContext } from "~/server/types";
import { duePeriods, isScheduledReportKind, reportPeriodOf, scheduledReadyAt, SCHEDULED_REPORT_KINDS, type ScheduledReportKind } from "./periods";

/** Перша ланка ланцюжка — через 15 хв після старту сервера (після курсів і звірки). */
export const SNAPSHOT_FIRST_DELAY_MS = 15 * 60 * 1000;

const snapshotPayload = z.object({
  kind: z.enum(SCHEDULED_REPORT_KINDS),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

/** Ставить наступну ланку ланцюжка (dedupe: уже заплановану не переносить). */
export function scheduleSnapshotChain(db: Db, opts: { now?: Date; delayMs?: number } = {}): Promise<boolean> {
  const now = opts.now ?? new Date();
  return enqueueJob(db, FINANCE_JOB.snapshotScheduled, {}, {
    dedupeKey: financeJobDedupe.snapshotScheduled(),
    maxAttempts: 3,
    runAt: new Date(now.getTime() + (opts.delayMs ?? FINANCE_JOB_TIMING.snapshotIntervalMs)),
  });
}

/** Ставить знімок одного періоду (dedupe за видом і початком). */
export function enqueueSnapshot(db: Db, input: { kind: ScheduledReportKind; from: string }, now: Date = new Date()): Promise<boolean> {
  return enqueueJob(db, FINANCE_JOB.snapshot, { kind: input.kind, from: input.from }, { dedupeKey: financeJobDedupe.snapshot(input.kind, input.from), runAt: now, maxAttempts: 3 });
}

async function snapshotExists(db: DbOrTx, kind: ScheduledReportKind, from: string, currency: string): Promise<boolean> {
  const [row] = await db
    .select({ n: count() })
    .from(financeReportSnapshots)
    .where(
      and(
        eq(financeReportSnapshots.storeId, DEFAULT_STORE_ID),
        eq(financeReportSnapshots.kind, kind),
        eq(financeReportSnapshots.periodFrom, from),
        eq(financeReportSnapshots.reportingCurrency, currency),
      ),
    );
  return Number(row?.n ?? 0) > 0;
}

export interface SnapshotScheduledOutcome {
  status: "disabled" | "checked";
  enqueued: number;
  existing: number;
}

/** Одна ланка ланцюжка: наступна ланка + знімки завершених періодів без знімка. */
export async function runSnapshotScheduled(db: Db, now: Date = new Date()): Promise<SnapshotScheduledOutcome> {
  await scheduleSnapshotChain(db, { now });
  const settings = await loadFinanceSettings(db);
  if (!settings.reports.scheduledSnapshots) return { status: "disabled", enqueued: 0, existing: 0 };
  let enqueued = 0;
  let existing = 0;
  for (const p of duePeriods(now)) {
    if (await snapshotExists(db, p.kind, p.from, settings.reportingCurrency)) {
      existing += 1;
      continue;
    }
    if (await enqueueSnapshot(db, p, now)) enqueued += 1;
  }
  return { status: "checked", enqueued, existing };
}

export type ScheduledSnapshotOutcome =
  | { status: "saved"; id: string; version: number }
  | { status: "exists" }
  | { status: "disabled" }
  /** Період ще не завершено (або не готовий до 06:00 наступного дня) — знімок не робиться. */
  | { status: "not_ready" };

/** Знімок періоду за розкладом (SYSTEM_ACTOR; валюта звітності; ідемпотентно — під FIOP-блокуванням ядра). */
export async function runScheduledSnapshot(ctx: ServiceContext, input: { kind: ScheduledReportKind; from: string }): Promise<ScheduledSnapshotOutcome> {
  const from = parseIsoDate(input.from);
  if (!from || !isScheduledReportKind(input.kind)) throw new DomainError("job.invalidPayload", 422, { type: FINANCE_JOB.snapshot });
  const period = reportPeriodOf(input.kind, from);
  if (period.from !== from) throw new DomainError("job.invalidPayload", 422, { type: FINANCE_JOB.snapshot });
  if (ctx.now().getTime() < scheduledReadyAt(period).getTime()) return { status: "not_ready" };
  const settings = await loadFinanceSettings(ctx.db);
  if (!settings.reports.scheduledSnapshots) return { status: "disabled" };
  const currency = settings.reportingCurrency;
  return ctx.db.transaction(async (tx) => {
    // Той самий ключ, що бере saveReportSnapshot (повторне взяття тією самою транзакцією — без очікування).
    await lockFinanceOperation(tx, `snapshot|${DEFAULT_STORE_ID}|${input.kind}|${period.from}|${currency}`);
    if (await snapshotExists(tx, input.kind, period.from, currency)) return { status: "exists" } as const;
    const reportCtx: ServiceContext = { ...ctx, db: tx as unknown as Db };
    const built = await buildReportData(reportCtx, { kind: input.kind, period, reportingCurrency: currency });
    const saved = await saveReportSnapshot(tx, ctx.actor, {
      kind: input.kind,
      periodFrom: period.from,
      periodTo: period.to,
      reportingCurrency: built.data.reportingCurrency,
      source: "scheduled",
      isFinal: false,
      schemaVersion: built.data.schemaVersion,
      data: built.data,
      ratesUsed: built.ratesUsed,
    });
    await writeAudit(tx, ctx.actor, "finance.snapshot_saved", { type: "finance_report_snapshot", id: saved.id }, { kind: input.kind, version: saved.version, source: "scheduled" });
    return { status: "saved", id: saved.id, version: saved.version } as const;
  });
}

export function handlers(deps: FinanceJobDeps): JobHandlers {
  return {
    [FINANCE_JOB.snapshotScheduled]: {
      run: async () => {
        const outcome = await runSnapshotScheduled(deps.db);
        logger.info("finance.snapshot_scheduled", { ...outcome });
      },
    },
    [FINANCE_JOB.snapshot]: {
      run: async (job) => {
        const p = snapshotPayload.safeParse(job.payload);
        if (!p.success) throw new DomainError("job.invalidPayload", 422, { type: FINANCE_JOB.snapshot });
        const base = deps.serviceContext();
        const outcome = await runScheduledSnapshot({ ...base, actor: SYSTEM_ACTOR }, p.data);
        logger.info("finance.snapshot", { kind: p.data.kind, status: outcome.status });
      },
    },
  };
}

/** Запуск ланцюжка знімків (не кидає винятків: помилку логує). */
export async function ensureSchedules(db: Db): Promise<void> {
  try {
    await scheduleSnapshotChain(db, { delayMs: SNAPSHOT_FIRST_DELAY_MS });
  } catch (error) {
    logger.error("finance.snapshot_schedule_failed", { error });
  }
}
