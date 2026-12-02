/**
 * Етап 7 (S7-1): `ot_operation_status` — прогрес масової операції (docs/stage7-design.md §5.1 №6, §7.6).
 *
 * Стан — getBulkOperationStatus (bulk-operations/status.server.ts, S7-3): та сама функція, що сторінка прогресу
 * /operations/:operationId; працівник бачить лише власні операції (чужа = null, як «не знайдено»), власник — усі.
 * Тут лише посилання: сторінка прогресу (або сторінка виду, якщо операції немає) і gid операції.
 */
import { getBulkOperationStatus } from "~/modules/bulk-operations/status.server";
import type { ServiceContext } from "~/server/types";
import type { ToolOutput, ToolParsedInput } from "../catalog";
import { appLink, gidLink } from "../projections/links";

type Output = ToolOutput<"ot_operation_status">;

export async function loadOperationStatus(ctx: ServiceContext, input: ToolParsedInput<"ot_operation_status">): Promise<Output> {
  const operation = await getBulkOperationStatus(ctx, { ...(input.operationId ? { operationId: input.operationId } : {}), ...(input.kind ? { kind: input.kind } : {}) });
  const links: Output["links"] = operation
    ? [appLink(`/bulk/${operation.kind}?operation=${operation.operationId}`, "Operation progress"), gidLink("BulkOperation", operation.operationId, "Bulk operation")]
    : [appLink(input.kind ? `/bulk/${input.kind}` : "/bulk/waybills.create", "Bulk operations")];
  return { operation, links };
}
