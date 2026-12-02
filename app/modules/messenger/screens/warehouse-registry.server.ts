/**
 * Етап 8: реєстр екранів і дій пакета S8-2B — склад, виробництво, фінанси (простори s, f). Файл заповнює лише S8-2B.
 * Підключення — screens/index.server.ts (registerBuiltinScreens; один простір імен — один екран).
 *
 * Екрани: «s» — склад і виробництво (screens/stock.server.ts), «f» — фінанси, лише власник (screens/finance.server.ts).
 * Дії (лише через підтвердження / відкладене читання): production.create, warehouse.receive_stock,
 * warehouse.receive_production, warehouse.receive_material (підтвердження) і finance.export (відкладене важке читання,
 * confirm: false). Кроків «насоса» пакет не має: дії з підтвердженням виконуються одразу після «Підтвердити»
 * (async: false), відкладений експорт у демо ядро виконує одразу після відповіді.
 */
import type { PumpStep } from "../registry";
import type { ActionDefinition, Screen } from "../types";
import { FINANCE_ACTIONS, FINANCE_SCREEN } from "./finance.server";
import { STOCK_ACTIONS, STOCK_SCREEN } from "./stock.server";

export const SCREENS: Screen[] = [STOCK_SCREEN, FINANCE_SCREEN];
export const ACTIONS: ActionDefinition[] = [...STOCK_ACTIONS, ...FINANCE_ACTIONS];
export const PUMP_STEPS: Array<{ name: string; step: PumpStep }> = [];
