/**
 * Детектор у демо (обробника черги немає): прохід під час відкриття сторінки «Проблеми» і крок «насоса» бота — не
 * частіше ніж раз на DEMO_DETECT_MIN_INTERVAL_MS для однієї бази (у пам'яті процесу); кнопка власника «Перевірити
 * зараз» — без обмеження (force). У робочому режимі — завдання monitoring.detect (jobs.server.ts), тут нічого.
 */
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { runtimeErrorLogFields } from "~/db/client.server";
import { logger } from "~/lib/logger.server";
import type { PumpDeps } from "~/modules/messenger/registry";
import type { ServiceContext } from "~/server/types";
import { detectChanges, runMonitoringDetector, type DetectOptions, type DetectSummary } from "./detector.server";

export const DEMO_DETECT_MIN_INTERVAL_MS = 60_000;
export const MONITORING_PUMP_STEP_NAME = "monitoring.detect";

const lastRunMs = new WeakMap<object, number>();

/** Прохід детектора від імені системи; без force — не частіше за інтервал (null — пропущено). */
export async function runDetectorThrottled(
  ctx: ServiceContext,
  opts: DetectOptions & { force?: boolean; minIntervalMs?: number } = {},
): Promise<DetectSummary | null> {
  const nowMs = ctx.now().getTime();
  const last = lastRunMs.get(ctx.db);
  if (!opts.force && last !== undefined && nowMs - last >= 0 && nowMs - last < (opts.minIntervalMs ?? DEMO_DETECT_MIN_INTERVAL_MS)) return null;
  lastRunMs.set(ctx.db, nowMs);
  return runMonitoringDetector({ ...ctx, actor: SYSTEM_ACTOR }, opts);
}

/** Демо: прохід детектора на сторінці «Проблеми» (помилка детектора не ламає сторінку). */
export async function demoDetectOnPageLoad(ctx: ServiceContext): Promise<void> {
  if (ctx.mode !== "demo") return;
  try {
    await runDetectorThrottled(ctx);
  } catch (e) {
    logger.warn("monitoring.demo_detect_failed", runtimeErrorLogFields(e));
  }
}

/** Крок «насоса» бота в демо: прохід детектора (≤ раз на хвилину); повертає кількість змін стану проблем. */
export async function monitoringPumpStep(deps: PumpDeps): Promise<number> {
  if (deps.ctx.mode !== "demo") return 0;
  const summary = await runDetectorThrottled(deps.ctx);
  return summary ? detectChanges(summary) : 0;
}

/** Лише для тестів: скинути обмеження частоти для бази. */
export function resetDemoDetectThrottle(db: object): void {
  lastRunMs.delete(db);
}
