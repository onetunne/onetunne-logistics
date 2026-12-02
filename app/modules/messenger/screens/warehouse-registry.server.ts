/**
 * Етап 8: реєстр екранів і дій пакета S8-2B — склад, виробництво, фінанси (простори s, f). Порожній до пакета S8-2B: файл заповнює
 * лише S8-2B. Підключення — screens/index.server.ts (registerBuiltinScreens; один простір імен — один екран).
 * PUMP_STEPS — кроки «насоса» демо (pump.server.ts), якщо пакету потрібна фонова робота в симуляторі.
 */
import type { PumpStep } from "../registry";
import type { ActionDefinition, Screen } from "../types";

export const SCREENS: Screen[] = [];
export const ACTIONS: ActionDefinition[] = [];
export const PUMP_STEPS: Array<{ name: string; step: PumpStep }> = [];
