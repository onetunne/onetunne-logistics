/**
 * Етап 8: реєстр екранів і дій пакета S8-3A — сповіщення (простір n). Файл заповнює лише S8-3A. Підключення —
 * screens/index.server.ts (registerBuiltinScreens; один простір імен — один екран).
 * - SCREENS: «🔔 Сповіщення» (notifications/screen.server.ts) — перемикачі типів, час і день щоденного звіту (власник).
 * - ACTIONS: немає (налаштування сповіщень змінює сам користувач — без підтвердження; CAS за версією прив'язки).
 * - PUMP_STEPS: «насос» демо — прохід сповіщень + прохід відправника (notifications/pump.server.ts).
 */
import { NOTIFY_PUMP_STEP_NAME, notifyPumpStep } from "../notifications/pump.server";
import { NOTIFY_SCREEN } from "../notifications/screen.server";
import type { PumpStep } from "../registry";
import type { ActionDefinition, Screen } from "../types";

export const SCREENS: Screen[] = [NOTIFY_SCREEN];
export const ACTIONS: ActionDefinition[] = [];
export const PUMP_STEPS: Array<{ name: string; step: PumpStep }> = [{ name: NOTIFY_PUMP_STEP_NAME, step: notifyPumpStep }];
