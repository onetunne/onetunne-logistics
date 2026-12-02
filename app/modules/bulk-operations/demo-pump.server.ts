/**
 * Етап 7 (S7-3, D6): демо без обробника черги — кожен запит прогресу операції (/demo/operations/:id, опитування
 * сторінки /demo/bulk/:kind) обробляє наступну частину ≤ DEMO_PUMP_MAX_ITEMS елементів ЦІЄЇ операції тим самим кодом,
 * що й фонове завдання (processBulkOperationChunk: збережений актор, дозволи, скасування, CAS результатів).
 * Лише в режимі demo; у робочому режимі запит прогресу нічого не змінює (обробляє лише завдання bulk.operation).
 */
import { BULK_CHUNK_DEADLINE_MS, DEMO_PUMP_MAX_ITEMS } from "~/modules/commands/limits";
import type { ServiceContext } from "~/server/types";
import { processBulkOperationChunk, type ProcessResult } from "./operations.server";

export async function pumpDemoOperation(ctx: ServiceContext, operationId: string): Promise<ProcessResult | null> {
  if (ctx.mode !== "demo") return null;
  return processBulkOperationChunk(ctx, operationId, {
    maxItems: DEMO_PUMP_MAX_ITEMS,
    deadlineAt: Date.now() + BULK_CHUNK_DEADLINE_MS,
    ownerIds: new Set(),
  });
}
