/**
 * Етап 7 (S7-3): кандидати масової операції з ПОТОЧНОГО стану (сухий прогін; нічого не змінює). Ті самі передумови,
 * що перевіряє сервіс елемента (docs/stage7-design.md §7.1), — у тому самому порядку, щоб «готові» на перегляді
 * збігалися з тим, що зробить сервіс:
 * - waybills.create — createWaybill: активна накладна → перевізник (немає / не вміє створювати) → статус
 *   awaiting_review → неперенесені позиції Shopify → виконано в Shopify → дані відправника → перевірка даних
 *   (validateOrder — ті самі правила країн і параметри; лише однозначні автовиправлення не блокують: createWaybill
 *   застосує їх і повторить, execute.server.ts);
 * - orders.revalidate — validateOrderById: статус VALIDATABLE_STATUSES, без активної накладної;
 * - orders.resync — requestShopifyResync: демо → джерело Shopify → встановлений магазин;
 * - shipments.refresh_tracking — refreshShipmentTracking: активна накладна created з номером, перевізник відстежує,
 *   замовлення ще не доставлене / не повернене;
 * - documents.print — друк у черзі пакування: статус черги й створена накладна.
 * Сервіс елемента під час обробки все одно перевіряє все сам (стан міг змінитися) — перегляд лише показує людині.
 *
 * Порядок готових: (placed_at, order_number); documents.print — як у черзі пакування (пріоритет ↓, дата ↑, id).
 * Без персональних даних у результаті: id, номер замовлення, статус, код причини.
 */
import { and, asc, desc, inArray, isNull, type SQL } from "drizzle-orm";
import { orders, shipments, shopInstallations } from "~/db/schema";
import { isOrderFulfilledInShopify, type OrderStatus } from "~/domain/order-status";
import { requirePermission } from "~/domain/permissions";
import type { CarrierAdapter } from "~/integrations/carriers/types";
import { normalizeOrderNumber, type BulkFilter } from "~/modules/commands/catalog";
import type { BulkPageKind } from "~/modules/commands/types";
import { loadCountryRules, loadLineItems, toValidationInput, type OrderRow, type ShipmentRow } from "~/modules/orders/repository.server";
import { VALIDATABLE_STATUSES, validationOptions } from "~/modules/orders/workflow.server";
import { PACKING_QUEUE_STATUSES } from "~/modules/packing/constants";
import { REQUIRED_SHIPPER_FIELDS } from "~/modules/settings/schema";
import { getSettings } from "~/modules/settings/settings.server";
import { shopifyLinesPending } from "~/modules/shopify-sync/pending-lines.server";
import { FINAL_TRACKING_STATUSES } from "~/modules/tracking/tracking.server";
import { validateOrder } from "~/modules/validation";
import type { ServiceContext } from "~/server/types";
import type { BulkBlockCode } from "./codes";
import { allOf, bulkFilterConditions, filterHasExplicitScope } from "./filter.server";

/** Найбільше замовлень, які розглядає один перегляд (захист пам'яті; більше — scanTruncated). */
export const BULK_SCAN_LIMIT = 5_000;

/** Типові статуси виду, якщо фільтр не задає статусів і номерів (docs/stage7-design.md §7.1; «Відхилення» S7-3). */
export const DEFAULT_SCOPE_STATUSES: Readonly<Record<BulkPageKind, readonly OrderStatus[]>> = {
  // До створення накладної: «Оплачено» й «Потребує виправлення» показуються заблокованими (статус) — підказка
  // спершу виконати orders.revalidate / виправити дані.
  "waybills.create": VALIDATABLE_STATUSES,
  "orders.revalidate": VALIDATABLE_STATUSES,
  // Повторне читання з Shopify має сенс до передачі перевізнику (позиції/адреса ще впливають на відправлення).
  "orders.resync": ["paid", "awaiting_review", "needs_correction", "waybill_created", "awaiting_picking", "packed"],
  "shipments.refresh_tracking": [
    "waybill_created",
    "awaiting_picking",
    "packed",
    "handed_to_carrier",
    "in_transit",
    "customs",
    "delivery_problem",
  ],
  "documents.print": PACKING_QUEUE_STATUSES,
};

/** Статуси, для яких відстеження вже не потрібне. */
const TRACKING_DONE_STATUSES: readonly OrderStatus[] = ["delivered", "returned", "cancelled"];

export interface BulkCandidate {
  orderId: string;
  orderNumber: string;
  status: OrderStatus;
  /** Активна накладна (shipments.refresh_tracking, documents.print, waybills.create — заблоковані наявною). */
  shipmentId: string | null;
}

export interface BulkBlockedCandidate extends BulkCandidate {
  code: BulkBlockCode;
}

export interface BulkCandidates {
  kind: BulkPageKind;
  /** Замовлень за фільтром (після виключених людиною). */
  matched: number;
  /** Виключено людиною (номери, що збіглися з фільтром). */
  excluded: number;
  /** Готові — у порядку обробки (усі; межу BULK_MAX_ITEMS застосовує перегляд). */
  ready: BulkCandidate[];
  /** Заблоковані з причиною — у порядку дати оформлення. */
  blocked: BulkBlockedCandidate[];
  /** Фільтр охопив більше за BULK_SCAN_LIMIT замовлень — розглянуто лише перші. */
  scanTruncated: boolean;
  /** orders.revalidate: скільки готових матимуть автовиправлення / лишаться з блокуючими проблемами (прогноз). */
  forecast: { autoFix: number; stillBlocking: number } | null;
}

export interface CandidateOptions {
  /** Номери, які людина виключила (normalizeOrderNumber). */
  excludeOrderNumbers?: readonly string[];
}

function trackable(adapter: CarrierAdapter | undefined): boolean {
  // Та сама умова, що trackable() у tracking.server.ts (refreshShipmentTracking → tracking.notSupported).
  return Boolean(adapter?.capabilities.tracking && adapter.getTracking);
}

/** Відсутні поля відправника — те саме правило, що missingShipperFields у createWaybill (REQUIRED_SHIPPER_FIELDS). */
function shipperIncomplete(shipper: Record<string, unknown>): boolean {
  return REQUIRED_SHIPPER_FIELDS.some((f) => !String(shipper[f] ?? "").trim());
}

async function activeShipments(ctx: ServiceContext, orderIds: readonly string[]): Promise<Map<string, ShipmentRow>> {
  const out = new Map<string, ShipmentRow>();
  for (let i = 0; i < orderIds.length; i += 1000) {
    const rows = await ctx.db
      .select()
      .from(shipments)
      .where(and(inArray(shipments.orderId, orderIds.slice(i, i + 1000)), inArray(shipments.status, ["creating", "created", "unknown"])));
    for (const r of rows) out.set(r.orderId, r);
  }
  return out;
}

/**
 * Кандидати виду за фільтром з поточного стану. Дозвіл — orders.view (сторінка й інструмент додатково перевіряють
 * дозволи виду). Кидає ForbiddenError без orders.view.
 */
export async function computeBulkCandidates(
  ctx: ServiceContext,
  kind: BulkPageKind,
  filter: BulkFilter,
  opts: CandidateOptions = {},
): Promise<BulkCandidates> {
  requirePermission(ctx.actor, "orders.view");
  const conditions: SQL[] = bulkFilterConditions(filter, ctx.now());
  if (!filterHasExplicitScope(filter)) conditions.push(inArray(orders.status, [...DEFAULT_SCOPE_STATUSES[kind]]));
  const order = kind === "documents.print" ? [desc(orders.priority), asc(orders.placedAt), asc(orders.id)] : [asc(orders.placedAt), asc(orders.orderNumber)];
  const rows: OrderRow[] = await ctx.db
    .select()
    .from(orders)
    .where(allOf(conditions))
    .orderBy(...order)
    .limit(BULK_SCAN_LIMIT + 1);
  const scanTruncated = rows.length > BULK_SCAN_LIMIT;
  const scanned = rows.slice(0, BULK_SCAN_LIMIT);
  const exclude = new Set((opts.excludeOrderNumbers ?? []).map(normalizeOrderNumber));
  const considered = scanned.filter((o) => !exclude.has(o.orderNumber));
  const active = await activeShipments(ctx, considered.map((o) => o.id));

  const ready: BulkCandidate[] = [];
  const blocked: BulkBlockedCandidate[] = [];
  const ref = (o: OrderRow): BulkCandidate => ({ orderId: o.id, orderNumber: o.orderNumber, status: o.status, shipmentId: active.get(o.id)?.id ?? null });
  const block = (o: OrderRow, code: BulkBlockCode) => blocked.push({ ...ref(o), code });
  let forecast: BulkCandidates["forecast"] = null;

  switch (kind) {
    case "waybills.create": {
      const carrier = ctx.carriers.getDefault();
      const settings = await getSettings(ctx.db);
      const missingShipper = shipperIncomplete(settings.shipper as unknown as Record<string, unknown>);
      const rules = await loadCountryRules(ctx.db);
      const options = await validationOptions(ctx.db);
      for (const o of considered) {
        if (o.status === "cancelled") block(o, "blocked.status");
        else if (active.has(o.id)) block(o, "blocked.waybill_active");
        else if (!carrier) block(o, "blocked.no_carrier");
        else if (!carrier.capabilities.createShipment) block(o, "blocked.carrier_not_configured");
        else if (o.status !== "awaiting_review") block(o, "blocked.status");
        else if (shopifyLinesPending(o)) block(o, "blocked.shopify_lines_pending");
        else if (isOrderFulfilledInShopify(o)) block(o, "blocked.fulfilled_in_shopify");
        else if (missingShipper) block(o, "blocked.shipper_incomplete");
        else {
          const items = await loadLineItems(ctx.db, o.id);
          const check = validateOrder(toValidationInput({ order: o, items }), rules, options);
          if (check.blocking) block(o, "blocked.validation");
          else ready.push(ref(o));
        }
      }
      break;
    }
    case "orders.revalidate": {
      const rules = await loadCountryRules(ctx.db);
      const options = await validationOptions(ctx.db);
      forecast = { autoFix: 0, stillBlocking: 0 };
      for (const o of considered) {
        if (!VALIDATABLE_STATUSES.includes(o.status)) block(o, "blocked.status");
        else if (active.has(o.id)) block(o, "blocked.waybill_active");
        else {
          ready.push(ref(o));
          const items = await loadLineItems(ctx.db, o.id);
          const check = validateOrder(toValidationInput({ order: o, items }), rules, options);
          if (check.autoFixes.length > 0) forecast.autoFix++;
          if (check.blocking) forecast.stillBlocking++;
        }
      }
      break;
    }
    case "orders.resync": {
      const demo = ctx.mode === "demo" || ctx.shopify.kind === "demo";
      const [shop] = demo
        ? [undefined]
        : await ctx.db.select({ shop: shopInstallations.shop }).from(shopInstallations).where(isNull(shopInstallations.uninstalledAt)).limit(1);
      for (const o of considered) {
        if (o.status === "cancelled") block(o, "blocked.status");
        else if (demo) block(o, "blocked.demo");
        else if (o.source !== "shopify" || !o.shopifyOrderId) block(o, "blocked.not_shopify");
        else if (!shop) block(o, "blocked.no_shop");
        else ready.push(ref(o));
      }
      break;
    }
    case "shipments.refresh_tracking": {
      for (const o of considered) {
        const s = active.get(o.id);
        if (TRACKING_DONE_STATUSES.includes(o.status)) block(o, "blocked.status");
        else if (!s || s.status !== "created" || !s.waybillNumber) block(o, "blocked.waybill_not_active");
        else if (s.trackingStatus && (FINAL_TRACKING_STATUSES as readonly string[]).includes(s.trackingStatus)) block(o, "blocked.status");
        else if (!trackable(ctx.carriers.get(s.carrierCode))) block(o, "blocked.tracking_not_supported");
        else ready.push(ref(o));
      }
      break;
    }
    case "documents.print": {
      for (const o of considered) {
        const s = active.get(o.id);
        if (!(PACKING_QUEUE_STATUSES as readonly OrderStatus[]).includes(o.status)) block(o, "blocked.status");
        else if (!s || s.status !== "created") block(o, "blocked.no_waybill");
        else ready.push(ref(o));
      }
      break;
    }
    default: {
      const unexpected: never = kind;
      throw new RangeError(`unknown bulk kind ${String(unexpected)}`);
    }
  }

  return {
    kind,
    matched: considered.length,
    excluded: scanned.length - considered.length,
    ready,
    blocked,
    scanTruncated,
    forecast,
  };
}

/** Причини блокування з лічильниками й прикладами (≤ samples номерів), найчастіші першими. */
export function groupBlocked(
  blocked: readonly BulkBlockedCandidate[],
  samples: number,
): Array<{ code: BulkBlockCode; count: number; sampleOrderNumbers: string[] }> {
  const map = new Map<BulkBlockCode, { code: BulkBlockCode; count: number; sampleOrderNumbers: string[] }>();
  for (const b of blocked) {
    const g = map.get(b.code) ?? { code: b.code, count: 0, sampleOrderNumbers: [] };
    g.count++;
    if (g.sampleOrderNumbers.length < samples) g.sampleOrderNumbers.push(b.orderNumber);
    map.set(b.code, g);
  }
  return [...map.values()].sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
}

