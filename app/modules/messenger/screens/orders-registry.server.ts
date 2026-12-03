/**
 * Етап 8: реєстр екранів і дій пакета S8-2A — замовлення, накладні, відстеження, документи (простори o, w). Файл заповнює
 * лише S8-2A. Підключення — screens/index.server.ts (registerBuiltinScreens; один простір імен — один екран).
 * PUMP_STEPS — кроки «насоса» демо (pump.server.ts): масові операції, підтверджені через бота (bulk.waybills — створення
 * накладних, bulk.revalidate — перевірка оплачених; BULK_CONFIRM_ACTIONS), обробляються частинами тим самим кодом, що
 * фонове завдання bulk.operation (pumpDemoOperation; збережений актор із поточними правами).
 */
import { pumpDemoOperation } from "~/modules/bulk-operations/demo-pump.server";
import type { PumpDeps, PumpStep } from "../registry";
import type { ActionDefinition, Screen } from "../types";
import { ORDER_ACTIONS, WAYBILL_ACTIONS } from "../orders/actions.server";
import { DOCUMENT_ACTIONS } from "../orders/documents.server";
import { botBulkOperationsToPump } from "../orders/queries.server";
import { ORDERS_SCREEN } from "./orders.server";
import { WAYBILLS_SCREEN } from "./waybills.server";

/** Операцій за один крок насоса (кожна — ≤ DEMO_PUMP_MAX_ITEMS елементів за виклик pumpDemoOperation). */
export const PUMP_OPERATIONS_PER_STEP = 1;

/** Крок насоса демо: наступна частина масової операції будь-якого виду, підтвердженої через бота (queued / running). */
export async function pumpBotBulkOperations(deps: PumpDeps): Promise<number> {
  if (deps.ctx.mode !== "demo") return 0;
  const ids = await botBulkOperationsToPump(deps.ctx.db, deps.ctx.now(), PUMP_OPERATIONS_PER_STEP);
  let processed = 0;
  for (const id of ids) processed += (await pumpDemoOperation(deps.ctx, id))?.processed ?? 0;
  return processed;
}

export const SCREENS: Screen[] = [ORDERS_SCREEN, WAYBILLS_SCREEN];
export const ACTIONS: ActionDefinition[] = [...ORDER_ACTIONS, ...WAYBILL_ACTIONS, ...DOCUMENT_ACTIONS];
export const PUMP_STEPS: Array<{ name: string; step: PumpStep }> = [{ name: "orders.bulk_waybills", step: pumpBotBulkOperations }];
