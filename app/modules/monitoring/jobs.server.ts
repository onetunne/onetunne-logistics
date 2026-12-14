/**
 * Фонове завдання детектора проблем (робочий режим; у демо обробника черги немає — детектор запускає сторінка
 * «Проблеми» і крок «насоса» бота, demo.server.ts).
 *
 * monitoring.detect — ланцюжок кожні 10 хв: СПЕРШУ ставить наступний запуск (dedupe — назва завдання: у черзі завжди
 * щонайбільше одне очікуване), потім один прохід runMonitoringDetector від імені системи.
 */
import type { Db } from "~/db/client.server";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { enqueueJob } from "~/modules/jobs/queue.server";
import type { JobHandlers } from "~/modules/jobs/worker.server";
import type { ServiceContext } from "~/server/types";
import { runMonitoringDetector } from "./detector.server";
import { MONITORING_DETECT_INTERVAL_MS, MONITORING_JOB } from "./jobs";

export { MONITORING_DETECT_FIRST_DELAY_MS } from "./jobs";

/** Планує наступний прохід детектора (одне очікуване завдання завдяки dedupeKey). true — поставлено. */
export function scheduleMonitoringDetect(db: Db, opts: { now?: Date; delayMs?: number } = {}): Promise<boolean> {
  const now = opts.now ?? new Date();
  return enqueueJob(db, MONITORING_JOB.detect, {}, {
    dedupeKey: MONITORING_JOB.detect,
    runAt: new Date(now.getTime() + (opts.delayMs ?? MONITORING_DETECT_INTERVAL_MS)),
    maxAttempts: 3,
  });
}

export interface MonitoringJobDeps {
  db: Db;
  serviceContext: () => ServiceContext;
}

export function createMonitoringJobHandlers(deps: MonitoringJobDeps): JobHandlers {
  return {
    [MONITORING_JOB.detect]: {
      run: async () => {
        await scheduleMonitoringDetect(deps.db);
        await runMonitoringDetector({ ...deps.serviceContext(), actor: SYSTEM_ACTOR });
      },
    },
  };
}
