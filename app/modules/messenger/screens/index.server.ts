/**
 * Етап 8 (S8-1A): реєстрація ВСІХ екранів, дій і кроків «насоса» бота (docs/stage8-design.md §3, §16).
 *
 * Ядро (processInbound, runConfirmedAction, pumpMessenger) викликає registerBuiltinScreens() перед роботою; повторний
 * виклик нічого не робить. Пакети додають свої екрани лише у власні файли-реєстри (orders-registry — S8-2A,
 * warehouse-registry — S8-2B, notify-registry — S8-3); простір імен — один екран (дублікат — помилка при старті).
 */
import { registerAction, registerPumpStep, registerScreen } from "../registry";
import type { ActionDefinition, Screen } from "../types";
import { HELP_SCREEN } from "./help.server";
import { MENU_SCREEN } from "./menu.server";
import * as notify from "./notify-registry.server";
import * as orders from "./orders-registry.server";
import * as picking from "./picking.server";
import * as problems from "./problems-registry.server";
import { SETTINGS_ACTIONS, SETTINGS_SCREEN } from "./settings.server";
import * as warehouse from "./warehouse-registry.server";

/** Екрани ядра (S8-1A). */
export const CORE_SCREENS: readonly Screen[] = [MENU_SCREEN, HELP_SCREEN, SETTINGS_SCREEN];
export const CORE_ACTIONS: readonly ActionDefinition[] = SETTINGS_ACTIONS;

let registered = false;

export function registerBuiltinScreens(): void {
  if (registered) return;
  for (const screen of [...CORE_SCREENS, ...orders.SCREENS, ...warehouse.SCREENS, ...problems.SCREENS, ...notify.SCREENS, ...picking.SCREENS]) registerScreen(screen);
  for (const action of [...CORE_ACTIONS, ...orders.ACTIONS, ...warehouse.ACTIONS, ...problems.ACTIONS, ...notify.ACTIONS, ...picking.ACTIONS]) registerAction(action);
  // Детектор контролю (демо) — перед сповіщеннями: нові проблеми потрапляють у зведення того самого циклу.
  for (const { name, step } of [...orders.PUMP_STEPS, ...warehouse.PUMP_STEPS, ...problems.PUMP_STEPS, ...notify.PUMP_STEPS]) registerPumpStep(name, step);
  registered = true;
}
