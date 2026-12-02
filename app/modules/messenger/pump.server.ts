/**
 * Етап 8 (S8-1A): «насос» демо (docs/stage8-design.md §11): у демо немає обробника черги, тож фонову роботу бота
 * (сповіщення S8-3, масові операції S8-2A) просувають зареєстровані кроки (registerPumpStep / PUMP_STEPS реєстрів) на
 * запитах симулятора. Обмежено: не більше maxSteps викликів кроків за раз (≤ PUMP_MAX_STEPS); прохід по кроках
 * повторюється, доки хоч один крок щось зробив. Збій кроку лише логується. У робочому режимі — нічого (там завдання).
 */
import { runtimeErrorLogFields } from "~/db/client.server";
import { logger } from "~/lib/logger.server";
import type { CoreDeps } from "./core.server";
import { listPumpSteps } from "./registry";
import { registerBuiltinScreens } from "./screens/index.server";

/** Верхня межа викликів кроків за один виклик насоса. */
export const PUMP_MAX_STEPS = 50;

export interface PumpResult {
  /** Скільки разів викликано кроки. */
  steps: number;
  /** Скільки одиниць роботи виконали кроки (сума їхніх результатів). */
  done: number;
}

export async function pumpMessenger(deps: CoreDeps, opts: { maxSteps: number }): Promise<PumpResult> {
  if (deps.ctx.mode !== "demo") return { steps: 0, done: 0 };
  registerBuiltinScreens();
  const max = Math.max(0, Math.min(Math.trunc(opts.maxSteps), PUMP_MAX_STEPS));
  const registered = listPumpSteps();
  let steps = 0;
  let done = 0;
  while (steps < max && registered.length > 0) {
    let round = 0;
    for (const { name, step } of registered) {
      if (steps >= max) break;
      steps++;
      try {
        const n = await step(deps);
        if (Number.isFinite(n) && n > 0) round += n;
      } catch (e) {
        logger.warn("messenger.pump_step_failed", { step: name, ...runtimeErrorLogFields(e) });
      }
    }
    done += round;
    if (round === 0) break;
  }
  return { steps, done };
}
