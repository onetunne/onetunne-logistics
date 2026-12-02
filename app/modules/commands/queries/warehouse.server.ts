/**
 * Етап 7 (S7-1): склад і виробництво без собівартості (docs/stage7-design.md §5.1 №8–10).
 *
 * - `ot_stock` — runWarehouseCommand (stock_summary / item_stock / low_stock; ЛИШЕ команди читання, без `confirmed`)
 *   і listMaterials (без includeCosts) для пакувальних матеріалів.
 * - `ot_production_status` — runWarehouseCommand(production_status) для однієї партії; listBatches (includeCosts: false)
 *   для списку (без виробника й собівартості).
 * - `ot_restock_recommendations` — runWarehouseCommand(recommendations); `velocity30/velocity` → `salesPerDay30/
 *   salesPerDay` (ключ «…city» заборонений правилом персональних даних, §8), значення без змін.
 *
 * Відповіді — лише SKU, назви товарів/матеріалів/партій (дані магазину, ≤ 80 символів), кількості, коди, дати.
 */
import { STOCK_ALERT_KINDS } from "~/db/schema";
import { listMaterials } from "~/modules/packaging/materials.server";
import { ACTIVE_BATCH_STATUSES, kyivDate } from "~/modules/production/calc";
import { listBatches } from "~/modules/production/queries.server";
import { STOCK_LEVEL_STATUSES } from "~/modules/inventory/alerts";
import {
  runWarehouseCommand,
  type ItemStockResult,
  type LowStockResult,
  type ProductionStatusResult,
  type RecommendationsResult,
  type StockSummaryResult,
  type WarehouseCommandName,
} from "~/modules/warehouse/commands.server";
import type { ServiceContext } from "~/server/types";
import type { ToolOutput, ToolParsedInput } from "../catalog";
import { RESPONSE_LIST_LIMITS as L } from "../limits";
import { appLink, pathWithQuery } from "../projections/links";
import { clipOptional, clipText } from "../projections/text";
import { CommandToolError } from "./errors";

/** Команди складу, які командний шар має право викликати (лише читання; записувальні — недосяжні з каналів §10). */
export const READ_WAREHOUSE_COMMANDS = ["stock_summary", "item_stock", "low_stock", "production_status", "recommendations"] as const satisfies readonly WarehouseCommandName[];
type ReadWarehouseCommand = (typeof READ_WAREHOUSE_COMMANDS)[number];

const NOT_FOUND_CODES = new Set(["error.notFound", "warehouseCommands.error.itemNotFound"]);

/** Виконує команду читання складу від імені актора; відмови/помилки → коди інструмента. */
export async function runReadWarehouseCommand<T>(ctx: ServiceContext, name: ReadWarehouseCommand, input: unknown): Promise<T> {
  const outcome = await runWarehouseCommand(ctx, name, input);
  switch (outcome.status) {
    case "ok":
      if (outcome.risk !== "read") throw new CommandToolError("error");
      return outcome.data as T;
    case "refused":
      throw new CommandToolError(outcome.reason === "forbidden" ? "forbidden" : outcome.reason === "invalid_input" ? "invalid_input" : "error");
    case "error":
      throw new CommandToolError(NOT_FOUND_CODES.has(outcome.code) ? "not_found" : "error");
    case "confirmation_required":
      // Команди читання підтвердження не потребують; якщо це сталося — щось змінилося в реєстрі, нічого не виконуємо.
      throw new CommandToolError("error");
  }
}

const sku = (v: string | null | undefined) => (v ? v.slice(0, 100) : null);

// ---------------------------------------------------------------------------------------------------------------
// ot_stock
// ---------------------------------------------------------------------------------------------------------------

type StockOutput = ToolOutput<"ot_stock">;

export async function loadStock(ctx: ServiceContext, input: ToolParsedInput<"ot_stock">): Promise<StockOutput> {
  const limit = Math.min(input.limit ?? L.stockItems, L.stockItems);
  switch (input.mode) {
    case "summary": {
      const r = await runReadWarehouseCommand<StockSummaryResult>(ctx, "stock_summary", {});
      return {
        mode: "summary",
        variants: r.variants,
        opened: r.opened,
        onHand: r.onHand,
        reserved: r.reserved,
        available: r.available,
        defective: r.defective,
        inProduction: r.inProduction,
        levels: STOCK_LEVEL_STATUSES.map((status) => ({ status, count: r.status[status] ?? 0 })),
        alerts: STOCK_ALERT_KINDS.map((kind) => ({ kind, count: r.openAlerts[kind] ?? 0 })),
        materialAlerts: r.materialAlerts,
        links: [appLink("/warehouse", "Warehouse")],
      };
    }
    case "item": {
      if ((input.sku ? 1 : 0) + (input.barcode ? 1 : 0) !== 1) throw new CommandToolError("invalid_input");
      const r = await runReadWarehouseCommand<ItemStockResult>(ctx, "item_stock", input.sku ? { sku: input.sku } : { barcode: input.barcode });
      return {
        mode: "item",
        total: r.total,
        truncated: r.truncated || r.matches.length > L.stockMatches,
        matches: r.matches.slice(0, L.stockMatches).map((m) => ({
          sku: sku(m.sku),
          title: clipText(m.title),
          variant: clipOptional(m.variant),
          onHand: m.onHand,
          reserved: m.reserved,
          available: m.available,
          defective: m.defective,
          inProduction: m.inProduction,
          threshold: m.threshold,
          status: m.status,
          barcode: m.barcode ? m.barcode.slice(0, 64) : null,
          model: clipOptional(m.model, 100),
          color: clipOptional(m.color, 100),
          tracking: m.tracking,
          planned: m.planned,
          nextReadyDate: m.nextReadyDate,
        })),
        links: [appLink(pathWithQuery("/warehouse", { q: input.sku ?? input.barcode }), "Warehouse")],
      };
    }
    case "low": {
      const r = await runReadWarehouseCommand<LowStockResult>(ctx, "low_stock", { limit });
      return {
        mode: "low",
        total: r.total,
        truncated: r.truncated,
        items: r.items.map((i) => ({ ...i, sku: sku(i.sku), title: clipText(i.title), variant: clipOptional(i.variant) })),
        links: [appLink(pathWithQuery("/warehouse", { status: "low" }), "Low stock")],
      };
    }
    case "materials": {
      const r = await listMaterials(ctx.db, { activity: "active" }, { includeCosts: false, now: ctx.now() });
      const rows = r.rows.slice(0, limit);
      return {
        mode: "materials",
        total: r.total,
        truncated: r.total > rows.length,
        items: rows.map((m) => ({
          sku: sku(m.code),
          title: clipText(m.name),
          kind: m.kind,
          unit: m.unit,
          onHand: m.onHand,
          threshold: m.threshold,
          low: m.status !== "ok",
        })),
        links: [appLink("/warehouse/materials", "Packaging materials")],
      };
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// ot_production_status
// ---------------------------------------------------------------------------------------------------------------

type ProductionOutput = ToolOutput<"ot_production_status">;

export async function loadProductionStatus(ctx: ServiceContext, input: ToolParsedInput<"ot_production_status">): Promise<ProductionOutput> {
  if (input.batchNumber) {
    const d = await runReadWarehouseCommand<ProductionStatusResult>(ctx, "production_status", { batchNumber: input.batchNumber });
    return {
      batch: {
        batchNumber: d.number,
        title: clipText(d.title),
        status: d.status as NonNullable<ProductionOutput["batch"]>["status"],
        plannedReadyDate: d.plannedReadyDate,
        overdue: d.overdue,
        ordered: d.ordered,
        received: d.received,
        defective: d.defective,
        remaining: d.remaining,
        inProduction: d.inProduction,
        receipts: d.receipts,
        lastReceiptAt: d.lastReceiptAt,
        linesTotal: d.linesTotal,
        lines: d.lines.slice(0, L.batchLines).map((l) => ({
          sku: sku(l.sku),
          title: clipText(l.title),
          variant: clipOptional(l.variant),
          ordered: l.ordered,
          received: l.received,
          defective: l.defective,
          remaining: l.remaining,
        })),
      },
      batches: [],
      total: 1,
      truncated: false,
      links: [appLink(pathWithQuery("/production", { q: d.number }), "Production")],
    };
  }
  const limit = Math.min(input.limit ?? L.batches, L.batches);
  const statuses = input.status ? [input.status] : input.overdueOnly ? undefined : [...ACTIVE_BATCH_STATUSES];
  const r = await listBatches(ctx.db, { ...(statuses ? { statuses } : {}), ...(input.overdueOnly ? { overdue: true } : {}) }, { today: kyivDate(ctx.now()), includeCosts: false, limit });
  return {
    batch: null,
    batches: r.rows.map((b) => ({
      batchNumber: b.number,
      status: b.status,
      plannedReadyDate: b.plannedReadyDate,
      overdue: b.overdue,
      ordered: b.totals.ordered,
      received: b.totals.received,
      defective: b.totals.defective,
      remaining: b.totals.remaining,
    })),
    total: r.total,
    truncated: r.total > r.rows.length,
    links: [appLink(pathWithQuery("/production", { overdue: input.overdueOnly === true }), "Production")],
  };
}

// ---------------------------------------------------------------------------------------------------------------
// ot_restock_recommendations
// ---------------------------------------------------------------------------------------------------------------

export async function loadRestockRecommendations(ctx: ServiceContext, input: ToolParsedInput<"ot_restock_recommendations">): Promise<ToolOutput<"ot_restock_recommendations">> {
  const r = await runReadWarehouseCommand<RecommendationsResult>(ctx, "recommendations", {
    limit: Math.min(input.limit ?? 10, L.recommendations),
    ...(input.model ? { model: input.model } : {}),
    ...(input.color ? { color: input.color } : {}),
  });
  return {
    settings: r.settings,
    total: r.total,
    truncated: r.truncated,
    items: r.items.map((i) => ({
      sku: sku(i.sku),
      title: clipText(i.title),
      variant: clipOptional(i.variant),
      quantity: i.quantity,
      salesPerDay30: i.velocity30,
      salesPerDay: i.velocity,
      available: i.available,
      inProduction: i.inProduction,
      planned: i.planned,
      coverDays: i.coverDays,
      stockOutDate: i.stockOutDate,
    })),
    links: [appLink("/warehouse/analytics", "Warehouse analytics")],
  };
}
