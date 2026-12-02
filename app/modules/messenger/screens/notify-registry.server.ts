/**
 * Етап 8: реєстр екранів і дій пакета S8-3 — сповіщення (простір n). Порожній до пакета S8-3: файл заповнює
 * лише S8-3. Підключення — screens/index.server.ts (registerBuiltinScreens; один простір імен — один екран).
 * PUMP_STEPS — кроки «насоса» демо (pump.server.ts), якщо пакету потрібна фонова робота в симуляторі.
 */
import type { PumpStep } from "../registry";
import type { ActionDefinition, Screen } from "../types";

export const SCREENS: Screen[] = [];
export const ACTIONS: ActionDefinition[] = [];
export const PUMP_STEPS: Array<{ name: string; step: PumpStep }> = [];
