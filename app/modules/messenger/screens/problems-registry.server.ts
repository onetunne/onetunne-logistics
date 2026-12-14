/**
 * Реєстр екранів і дій центру проблем (простір pr). Підключення — screens/index.server.ts (registerBuiltinScreens).
 * - SCREENS: «🚨 Проблеми» (problems.server.ts) — підсумок за пріоритетами, перелік, картка з історією.
 * - ACTIONS: problem.resolve — «✅ Вирішено» після підтвердження (resolveProblem, як на сторінці «Проблеми»).
 * - PUMP_STEPS: «насос» демо — прохід детектора контролю (monitoring/demo.server.ts; не частіше ніж раз на хвилину).
 *   Реєструється ПЕРЕД кроком сповіщень, щоб нові проблеми потрапили в зведення того самого циклу.
 */
import { MONITORING_PUMP_STEP_NAME, monitoringPumpStep } from "~/modules/monitoring/demo.server";
import type { PumpStep } from "../registry";
import type { ActionDefinition, Screen } from "../types";
import { PROBLEM_ACTIONS, PROBLEMS_SCREEN } from "./problems.server";

export const SCREENS: Screen[] = [PROBLEMS_SCREEN];
export const ACTIONS: ActionDefinition[] = [...PROBLEM_ACTIONS];
export const PUMP_STEPS: Array<{ name: string; step: PumpStep }> = [{ name: MONITORING_PUMP_STEP_NAME, step: monitoringPumpStep }];
