/**
 * Етап 7 (S7-3): обробка ОДНОГО елемента масової операції наявним сервісом (docs/stage7-design.md §7.1). Жодної
 * власної бізнес-логіки: сервіс сам перевіряє стан замовлення, дозвіл і ідемпотентність; тут — лише відображення
 * результату сервісу на код елемента (codes.ts).
 * - waybills.create → createWaybill(ctx, orderId, { source: "bulk" }) (одна активна накладна, стабільний reference:
 *   повтор після збою дає already_exists). Якщо createWaybill щойно застосував однозначні автовиправлення
 *   (blocked validation + revalidated) і блокуючих проблем немає — один повтор, як зробила б людина кнопкою.
 * - orders.revalidate → validateOrderById(ctx, orderId, "bulk") (лише однозначні автовиправлення з історією).
 * - orders.resync → requestShopifyResync(ctx, orderId) (лише ставить читання з Shopify у чергу).
 * - shipments.refresh_tracking → refreshShipmentTracking(ctx, <поточна активна накладна>).
 * Помилка елемента не зупиняє інших: ForbiddenError → skipped forbidden; DomainError → відомий код або failed error;
 * будь-що інше → failed error (у журнал — без тексту SQL і параметрів, логер маскує).
 */
import { ForbiddenError } from "~/domain/permissions";
import { DomainError } from "~/lib/errors";
import { logger } from "~/lib/logger.server";
import type { BulkKind } from "~/modules/commands/types";
import { validateOrderById } from "~/modules/orders/workflow.server";
import { createWaybill, findActiveShipment } from "~/modules/shipments/waybill.server";
import { requestShopifyResync } from "~/modules/shopify-sync/pending-lines.server";
import { refreshShipmentTracking } from "~/modules/tracking/tracking.server";
import type { ServiceContext } from "~/server/types";
import { domainErrorOutcome, waybillOutcome, type BulkItemOutcome } from "./codes";

async function runService(ctx: ServiceContext, kind: BulkKind, orderId: string): Promise<BulkItemOutcome> {
  switch (kind) {
    case "waybills.create": {
      let result = await createWaybill(ctx, orderId, { source: "bulk" });
      if (result.kind === "blocked" && result.reason === "validation" && result.params?.revalidated === 1) {
        result = await createWaybill(ctx, orderId, { source: "bulk" });
      }
      return waybillOutcome(result);
    }
    case "orders.revalidate": {
      const summary = await validateOrderById(ctx, orderId, "bulk");
      return summary.blocking ? { status: "skipped", code: "needs_manual" } : { status: "done", code: "validated" };
    }
    case "orders.resync": {
      const result = await requestShopifyResync(ctx, orderId);
      switch (result) {
        case "queued":
          return { status: "done", code: "queued" };
        case "demo":
          return { status: "skipped", code: "blocked.demo" };
        case "not_shopify":
          return { status: "skipped", code: "blocked.not_shopify" };
        case "no_shop":
          return { status: "skipped", code: "blocked.no_shop" };
        default: {
          const unexpected: never = result;
          throw new Error(`unexpected resync result ${String(unexpected)}`);
        }
      }
    }
    case "shipments.refresh_tracking": {
      // Поточна активна накладна (після перегляду її могли переоформити) — сервіс сам перевіряє стан і перевізника.
      const shipment = await findActiveShipment(ctx.db, orderId);
      if (!shipment) return { status: "skipped", code: "blocked.waybill_not_active" };
      await refreshShipmentTracking(ctx, shipment.id);
      return { status: "done", code: "refreshed", shipmentId: shipment.id };
    }
    default: {
      const unexpected: never = kind;
      throw new RangeError(`unknown bulk kind ${String(unexpected)}`);
    }
  }
}

export async function executeBulkItem(ctx: ServiceContext, kind: BulkKind, orderId: string): Promise<BulkItemOutcome> {
  try {
    return await runService(ctx, kind, orderId);
  } catch (e) {
    if (e instanceof ForbiddenError) return { status: "skipped", code: "forbidden" };
    if (e instanceof DomainError) return domainErrorOutcome(e.code);
    logger.error("bulk.item_failed", { kind, error: e });
    return { status: "failed", code: "error" };
  }
}
