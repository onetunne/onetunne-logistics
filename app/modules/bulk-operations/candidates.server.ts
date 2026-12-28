/**
 * Етап 7 (S7-3): кандидати масової операції з ПОТОЧНОГО стану (сухий прогін; нічого не змінює). Ті самі передумови,
 * що перевіряє сервіс елемента (docs/stage7-design.md §7.1), — у тому самому порядку, щоб «готові» на перегляді
 * збігалися з тим, що зробить сервіс:
 * - waybills.create — createWaybill: активна накладна → перевізник (немає / не вміє створювати) → статус
 *   awaiting_review → неперенесені позиції Shopify → виконано в Shopify → накладна, зроблена поза застосунком (база й
 *   збережений стан кабінету, без мережі; справжній кабінет createWaybill читає сам) → дані відправника → перевірка
 *   даних (validateOrder — ті самі правила країн і параметри; лише однозначні автовиправлення не блокують:
 *   createWaybill застосує їх і повторить, execute.server.ts);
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
import { and, asc, desc, eq, inArray, isNull, type SQL } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { orderLineItems, orders, products, productVariants, shipments, shopInstallations } from "~/db/schema";
import { isOrderFulfilledInShopify, type OrderStatus } from "~/domain/order-status";
import { requirePermission } from "~/domain/permissions";
import { normalizeOrderNumber, type BulkFilter } from "~/modules/commands/catalog";
import type { BulkPageKind } from "~/modules/commands/types";
import { loadCountryRules, toValidationInput, type LineItemWithVariant, type OrderRow, type ShipmentRow } from "~/modules/orders/repository.server";
import { VALIDATABLE_STATUSES, validationOptions } from "~/modules/orders/workflow.server";
import { PACKING_QUEUE_STATUSES } from "~/modules/packing/constants";
import { effectiveVariant } from "~/modules/products/customs-overrides";
import { getSettings } from "~/modules/settings/settings.server";
import { externalBlock, externalWaybillChecks, savedCabinet, type ExternalWaybillCheck } from "~/modules/shipments/external-waybills.server";
import { missingShipperFields } from "~/modules/shipments/waybill.server";
import { shopifyLinesPending } from "~/modules/shopify-sync/pending-lines.server";
import { FINAL_TRACKING_STATUSES, trackable } from "~/modules/tracking/tracking.server";
import { validateOrder } from "~/modules/validation";
import type { ServiceContext } from "~/server/types";
import { waybillBlockCode, type BulkBlockCode } from "./codes";
import { loadTrackingOutage } from "~/modules/monitoring/tracking-outage.server";
import { allOf, bulkFilterConditions, filterHasExplicitScope, TRACKING_DELAY_KINDS } from "./filter.server";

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

/**
 * Фільтр для ПОСИЛАННЯ на створення накладних (waybills.create): статуси, які вже охоплює типовий набір виду (оплачені /
 * очікують перевірки / потребують виправлення — замовлення «до накладної»), знімаються; решта полів (країна, дати,
 * пріоритет, затримка, категорія, номери) лишається. Причина: накладну створюють лише для «Очікує перевірки», тож
 * посилання «для оплачених» (status=paid) не мало б жодного готового замовлення ні до, ні після масової перевірки (вона
 * переводить «Оплачено» в «Очікує перевірки» — і замовлення випадали б із фільтра). Без статусу (і без номерів) сторінка
 * показує типовий набір, де готові — перевірені. Інші статуси (напр. packed) лишаються як є. Повертає той самий об'єкт,
 * якщо змінювати нічого.
 */
export function waybillScopeFilter(filter: BulkFilter): BulkFilter {
  const scope = DEFAULT_SCOPE_STATUSES["waybills.create"];
  if (!filter.status?.length || !filter.status.every((s) => scope.includes(s))) return filter;
  const { status: _dropped, ...rest } = filter;
  return rest;
}

/**
 * Чи явний фільтр статусу на сторінці створення накладних (waybills.create) ніколи не дасть готових: усі статуси — «до
 * накладної», але без «Очікує перевірки» (напр. лише «Оплачено»). Тоді сторінка пропонує той самий фільтр без статусу
 * (waybillScopeFilter).
 */
export function waybillStatusFilterNeverReady(filter: BulkFilter): boolean {
  return waybillScopeFilter(filter) !== filter && !filter.status?.includes("awaiting_review");
}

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

/** Розмір частини списку id у запитах `in (...)` (межа параметрів запиту). */
export const CANDIDATE_ID_CHUNK = 1000;

function chunks<T>(list: readonly T[], size = CANDIDATE_ID_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

async function activeShipments(ctx: ServiceContext, orderIds: readonly string[]): Promise<Map<string, ShipmentRow>> {
  const out = new Map<string, ShipmentRow>();
  for (const part of chunks(orderIds)) {
    const rows = await ctx.db
      .select()
      .from(shipments)
      .where(and(inArray(shipments.orderId, part), inArray(shipments.status, ["creating", "created", "unknown"])));
    for (const r of rows) out.set(r.orderId, r);
  }
  return out;
}

/**
 * Позиції кількох замовлень одним запитом на частину (≤ CANDIDATE_ID_CHUNK id) — замість loadLineItems на кожне
 * замовлення (N+1, запит S7-1 №2). ТЕ САМЕ читання й відображення, що loadLineItems (orders/repository.server.ts):
 * позиція + варіант (effectiveVariant — ефективні митні дані/вага/габарити) + назва й зображення товару; порядок у
 * межах замовлення — за position. Паритет із loadLineItems — tests/stage7/bulk/candidates-batch.test.ts.
 * Замовлення без позицій — порожній список.
 */
export async function loadLineItemsByOrder(db: DbOrTx, orderIds: readonly string[]): Promise<Map<string, LineItemWithVariant[]>> {
  const out = new Map<string, LineItemWithVariant[]>(orderIds.map((id) => [id, []]));
  for (const part of chunks([...new Set(orderIds)])) {
    const rows = await db
      .select({ item: orderLineItems, variant: productVariants, product: products })
      .from(orderLineItems)
      .leftJoin(productVariants, eq(orderLineItems.variantId, productVariants.id))
      .leftJoin(products, eq(productVariants.productId, products.id))
      .where(inArray(orderLineItems.orderId, part))
      .orderBy(asc(orderLineItems.orderId), asc(orderLineItems.position), asc(orderLineItems.id));
    for (const { item, variant, product } of rows) {
      out.get(item.orderId)?.push({
        ...item,
        variant: variant
          ? { ...effectiveVariant(variant), productTitle: product?.title ?? item.title, productImageUrl: product?.imageUrl ?? null }
          : null,
      });
    }
  }
  return out;
}

/**
 * Перевірка даних кількох замовлень — validateOrder з тими самими правилами країн і параметрами, що validateOrderById /
 * createWaybill; позиції — loadLineItemsByOrder (одне читання на частину). Порожній список — без жодного запиту.
 */
async function validateMany(db: DbOrTx, list: readonly OrderRow[]): Promise<Map<string, ReturnType<typeof validateOrder>>> {
  const out = new Map<string, ReturnType<typeof validateOrder>>();
  if (list.length === 0) return out;
  // Послідовно, не Promise.all: db може бути транзакцією (одне з'єднання — паралельні запити на ньому pg не дозволяє).
  const rules = await loadCountryRules(db);
  const options = await validationOptions(db);
  const items = await loadLineItemsByOrder(db, list.map((o) => o.id));
  for (const o of list) out.set(o.id, validateOrder(toValidationInput({ order: o, items: items.get(o.id) ?? [] }), rules, options));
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
  // Затримка відстеження під час збою опитування перевізника — станом на початок збою (як ot_orders_find і бот).
  const outage = filter.delay && TRACKING_DELAY_KINDS.has(filter.delay) ? await loadTrackingOutage(ctx) : undefined;
  const conditions: SQL[] = bulkFilterConditions(filter, ctx.now(), outage);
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
      const missingShipper = missingShipperFields(settings).length > 0;
      const precheck = (o: OrderRow): BulkBlockCode | null => {
        if (o.status === "cancelled") return "blocked.status";
        if (active.has(o.id)) return "blocked.waybill_active";
        if (!carrier) return "blocked.no_carrier";
        if (!carrier.capabilities.createShipment) return "blocked.carrier_not_configured";
        if (o.status !== "awaiting_review") return "blocked.status";
        if (shopifyLinesPending(o)) return "blocked.shopify_lines_pending";
        if (isOrderFulfilledInShopify(o)) return "blocked.fulfilled_in_shopify";
        return null;
      };
      // Накладні, зроблені поза застосунком, — одним читанням для всіх замовлень, що дійшли до цієї перевірки.
      const open = considered.filter((o) => precheck(o) === null);
      const external =
        open.length > 0 ? await externalWaybillChecks(ctx.db, open, await savedCabinet(ctx), ctx.now()) : new Map<string, ExternalWaybillCheck>();
      const externalCode = (o: OrderRow): BulkBlockCode | null => {
        const check = external.get(o.id);
        const outside = check ? externalBlock(check) : null;
        return outside ? waybillBlockCode(outside.reason) : null;
      };
      // Передумови createWaybill у тому самому порядку; null — дійшло до перевірки даних (потрібні позиції).
      const codes = considered.map((o) => ({ o, code: precheck(o) ?? externalCode(o) ?? (missingShipper ? ("blocked.shipper_incomplete" as const) : null) }));
      const checks = await validateMany(ctx.db, codes.flatMap((c) => (c.code === null ? [c.o] : [])));
      for (const { o, code } of codes) {
        if (code) block(o, code);
        else if (checks.get(o.id)?.blocking !== false) block(o, "blocked.validation");
        else ready.push(ref(o));
      }
      break;
    }
    case "orders.revalidate": {
      forecast = { autoFix: 0, stillBlocking: 0 };
      const checks = await validateMany(
        ctx.db,
        considered.filter((o) => VALIDATABLE_STATUSES.includes(o.status) && !active.has(o.id)),
      );
      for (const o of considered) {
        if (!VALIDATABLE_STATUSES.includes(o.status)) block(o, "blocked.status");
        else if (active.has(o.id)) block(o, "blocked.waybill_active");
        else {
          ready.push(ref(o));
          const check = checks.get(o.id);
          if (check && check.autoFixes.length > 0) forecast.autoFix++;
          if (check?.blocking) forecast.stillBlocking++;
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

