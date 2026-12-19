/**
 * Етап 8 (S8-2A): запити ЛИШЕ ДЛЯ ЧИТАННЯ розділів «Замовлення» й «Накладні» бота (docs/stage8-design.md §8.1, §8.2).
 *
 * Кожна функція для користувача ПЕРШИМ рядком перевіряє дозвіл (requirePermission): функції репозиторію замовлень
 * (loadOrderAggregate, loadOrderRow …) і фрагменти SQL командного шару дозволів не перевіряють. Списки — без
 * персональних полів (id, номер, статус, код країни, лічильник відкритих проблем). Правила відбору — ті самі, що в
 * наявних сервісах: «чекають накладної» — VALIDATABLE_STATUSES (orders/workflow.server.ts), активна накладна —
 * ACTIVE_SHIPMENT_STATUSES, затримка — delayKindSql (той самий CASE, що фільтр масових операцій), сухий прогін —
 * computeBulkCandidates (масові операції етапу 7) + чиста перевірка validateOrder з тими самими правилами країн.
 */
import { and, asc, count, desc, eq, gte, inArray, isNotNull, ne, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { auditLog, bulkOperations, issues, messengerJournal, orders, shipments, shipmentTrackingEvents } from "~/db/schema";
import type { OrderStatus } from "~/domain/order-status";
import { requirePermission } from "~/domain/permissions";
import { computeBulkCandidates, type BulkCandidates } from "~/modules/bulk-operations/candidates.server";
import { normalizeOrderNumber } from "~/modules/commands/catalog";
import { delayKindSql, OPEN_ISSUES_COUNT } from "~/modules/commands/queries/order-sql.server";
import type { DelayKind } from "~/modules/commands/types";
import { loadTrackingOutage } from "~/modules/monitoring/tracking-outage.server";
import {
  loadCountryRules,
  loadLineItems,
  loadOrderAggregate,
  loadOrderRow,
  toValidationInput,
  type OrderAggregate,
  type OrderRow,
  type ShipmentRow,
} from "~/modules/orders/repository.server";
import { VALIDATABLE_STATUSES, validationOptions } from "~/modules/orders/workflow.server";
import { getSettings } from "~/modules/settings/settings.server";
import { ACTIVE_SHIPMENT_STATUSES, findActiveShipment, missingShipperFields } from "~/modules/shipments/waybill.server";
import { validateOrder } from "~/modules/validation";
import type { AutoFixRuleId, IssueSeverity } from "~/modules/validation/types";
import type { ServiceContext } from "~/server/types";
import { MESSENGER_LIMITS } from "../constants";
import { NEW_ORDER_MAX_AGE_MS } from "../notifications/sources.server";
import { BULK_CONFIRM_ACTIONS } from "./names";

const HOUR_MS = 60 * 60 * 1000;

/**
 * «Нові» — отримані застосунком за останні 24 год (orders.created_at) за ТИМ САМИМ правилом, що сповіщення «Нове
 * замовлення» (notifications/sources.server.ts, scanOrders; фінальний огляд, C6): без скасованих, без імпорту старих
 * замовлень (аудит shopify.order_imported) і без оформлених понад NEW_ORDER_MAX_AGE_MS (14 діб) до появи в застосунку.
 */
export const NEWEST_WINDOW_MS = 24 * HOUR_MS;
/** «Чекають накладної» — оплачені / очікують перевірки / потребують виправлення (VALIDATABLE_STATUSES). */
export const WAITING_STATUSES: readonly OrderStatus[] = VALIDATABLE_STATUSES;
/** «За країною» — лише активні замовлення (без доставлених, повернених і скасованих). */
export const COUNTRY_LIST_STATUSES: readonly OrderStatus[] = [
  "paid",
  "awaiting_review",
  "needs_correction",
  "waybill_created",
  "awaiting_picking",
  "packed",
  "handed_to_carrier",
  "in_transit",
  "customs",
  "delivery_problem",
];
/** Кнопок країн у «За країною» без коду. */
export const TOP_COUNTRIES_LIMIT = 9;
/** Подій відстеження в повідомленні. */
export const TRACKING_EVENTS_SHOWN = 5;

export type OrderListScope = { kind: "newest" } | { kind: "waiting" } | { kind: "country"; country: string };

export interface OrderListRow {
  id: string;
  orderNumber: string;
  status: OrderStatus;
  countryCode: string | null;
  openIssues: number;
}

export interface OrderListPage {
  rows: OrderListRow[];
  total: number;
  /** Сторінка з 0 (у межах наявних). */
  page: number;
  pageCount: number;
}

function scopeCondition(scope: OrderListScope, now: Date): SQL {
  switch (scope.kind) {
    case "newest": {
      const from = new Date(now.getTime() - NEWEST_WINDOW_MS);
      return and(
        gte(orders.createdAt, from),
        // Надлишкова межа за placed_at (є індекс orders_placed_at_idx; created_at індексу не має) — та сама вибірка.
        gte(orders.placedAt, new Date(from.getTime() - NEW_ORDER_MAX_AGE_MS)),
        ne(orders.status, "cancelled"),
        sql`${orders.placedAt} >= ${orders.createdAt} - make_interval(secs => ${NEW_ORDER_MAX_AGE_MS / 1000}::int)`,
        sql`not exists (select 1 from ${auditLog} a where a.entity_type = 'order' and a.entity_id = ${orders.id}::text and a.action = 'shopify.order_imported')`,
      )!;
    }
    case "waiting":
      return inArray(orders.status, [...WAITING_STATUSES]);
    case "country":
      return and(inArray(orders.status, [...COUNTRY_LIST_STATUSES]), sql`upper(trim(${orders.shipCountryCode})) = ${scope.country.toUpperCase()}`)!;
    default: {
      const unexpected: never = scope;
      throw new RangeError(`unknown list scope ${String(unexpected)}`);
    }
  }
}

function scopeOrder(scope: OrderListScope) {
  switch (scope.kind) {
    case "newest":
      return [desc(orders.createdAt), desc(orders.orderNumber)];
    case "waiting":
      // Найдовше чекають — першими.
      return [asc(orders.placedAt), asc(orders.orderNumber)];
    default:
      return [desc(orders.placedAt), desc(orders.orderNumber)];
  }
}

/** Сторінка списку замовлень (≤ listPageSize рядків) — orders.view. */
export async function listOrderPage(
  ctx: ServiceContext,
  scope: OrderListScope,
  page: number,
  pageSize: number = MESSENGER_LIMITS.listPageSize,
): Promise<OrderListPage> {
  requirePermission(ctx.actor, "orders.view");
  const where = scopeCondition(scope, ctx.now());
  const [totalRow] = await ctx.db.select({ value: count() }).from(orders).where(where);
  const total = Number(totalRow?.value ?? 0);
  const size = Math.max(1, pageSize);
  const pageCount = Math.max(1, Math.ceil(total / size));
  const p = Math.min(Math.max(0, Math.trunc(page)), pageCount - 1);
  const rows = await ctx.db
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      status: orders.status,
      countryCode: orders.shipCountryCode,
      openIssues: OPEN_ISSUES_COUNT,
    })
    .from(orders)
    .where(where)
    .orderBy(...scopeOrder(scope))
    .limit(size)
    .offset(p * size);
  return {
    rows: rows.map((r) => ({ ...r, countryCode: r.countryCode?.trim().toUpperCase() || null, openIssues: Number(r.openIssues) })),
    total,
    page: p,
    pageCount,
  };
}

/** Країни замовлень, що чекають накладної (найчастіші першими) — orders.view. */
export async function topWaitingCountries(ctx: ServiceContext, limit = TOP_COUNTRIES_LIMIT): Promise<Array<{ country: string; count: number }>> {
  requirePermission(ctx.actor, "orders.view");
  const cc = sql<string>`upper(trim(${orders.shipCountryCode}))`;
  const rows = await ctx.db
    .select({ country: cc, n: sql<number>`count(*)::int` })
    .from(orders)
    .where(and(inArray(orders.status, [...WAITING_STATUSES]), isNotNull(orders.shipCountryCode)))
    .groupBy(cc)
    .orderBy(desc(sql`count(*)`), asc(cc))
    .limit(Math.max(1, limit));
  return rows.filter((r) => /^[A-Z]{2}$/.test(r.country)).map((r) => ({ country: r.country, count: Number(r.n) }));
}

/** Точний пошук за номером («1001» → «#1001», normalizeOrderNumber) — orders.view. Немає — null. */
export async function findOrderByNumber(ctx: ServiceContext, raw: string): Promise<{ id: string; orderNumber: string } | null> {
  requirePermission(ctx.actor, "orders.view");
  const number = normalizeOrderNumber(raw);
  const [row] = await ctx.db.select({ id: orders.id, orderNumber: orders.orderNumber }).from(orders).where(eq(orders.orderNumber, number)).limit(1);
  return row ?? null;
}

export interface OrderCard extends OrderAggregate {
  /** Активна накладна (creating / created / unknown) або null. */
  active: ShipmentRow | null;
  delayKind: DelayKind | null;
}

/** Картка замовлення (замовлення, позиції, відкриті проблеми, накладні, затримка) — orders.view. */
export async function loadOrderCard(ctx: ServiceContext, orderId: string): Promise<OrderCard> {
  requirePermission(ctx.actor, "orders.view");
  const agg = await loadOrderAggregate(ctx.db, orderId);
  // Збій опитування перевізника: «статус не змінювався N днів» — станом на початок збою (не через відсутність даних).
  const [row] = await ctx.db.select({ delay: delayKindSql(ctx.now(), await loadTrackingOutage(ctx)) }).from(orders).where(eq(orders.id, orderId));
  const active = agg.shipments.find((s) => (ACTIVE_SHIPMENT_STATUSES as readonly string[]).includes(s.status)) ?? null;
  return { ...agg, active, delayKind: row?.delay ?? null };
}

/** Замовлення й активна накладна (редагування, синхронізація) — orders.view. */
export async function loadOrderState(ctx: ServiceContext, orderId: string): Promise<{ order: OrderRow; active: ShipmentRow | null }> {
  requirePermission(ctx.actor, "orders.view");
  const order = await loadOrderRow(ctx.db, orderId);
  return { order, active: await findActiveShipment(ctx.db, orderId) };
}

/** Накладна з номером і статусом її замовлення (скасування, переоформлення, відстеження) — orders.view. Немає — null. */
export async function loadShipmentWithOrder(
  ctx: ServiceContext,
  shipmentId: string,
): Promise<{ shipment: ShipmentRow; orderNumber: string; orderStatus: OrderStatus } | null> {
  requirePermission(ctx.actor, "orders.view");
  const [row] = await ctx.db
    .select({ shipment: shipments, orderNumber: orders.orderNumber, orderStatus: orders.status })
    .from(shipments)
    .innerJoin(orders, eq(orders.id, shipments.orderId))
    .where(eq(shipments.id, shipmentId));
  return row ?? null;
}

/** Номери замовлень за id (документи частинами) — orders.view. */
export async function orderNumbersByIds(ctx: ServiceContext, ids: readonly string[]): Promise<Map<string, string>> {
  requirePermission(ctx.actor, "orders.view");
  if (ids.length === 0) return new Map();
  const rows = await ctx.db.select({ id: orders.id, orderNumber: orders.orderNumber }).from(orders).where(inArray(orders.id, [...ids]));
  return new Map(rows.map((r) => [r.id, r.orderNumber]));
}

export interface TrackingEventView {
  status: string;
  code: string;
  occurredAt: Date;
  /** Вільний текст перевізника — показується лише при personalData = on_request. */
  location: string | null;
  description: string | null;
}

export interface TrackingView {
  order: Pick<OrderRow, "id" | "orderNumber" | "status">;
  /** Активна накладна або (якщо активної немає) остання за часом; null — накладних не було. */
  shipment: ShipmentRow | null;
  events: TrackingEventView[];
}

/** Стан відстеження замовлення (накладна + останні події) — orders.view. */
export async function loadTrackingView(ctx: ServiceContext, orderId: string): Promise<TrackingView> {
  requirePermission(ctx.actor, "orders.view");
  const order = await loadOrderRow(ctx.db, orderId);
  const all = await ctx.db.select().from(shipments).where(eq(shipments.orderId, orderId)).orderBy(desc(shipments.createdAt));
  const shipment = all.find((s) => (ACTIVE_SHIPMENT_STATUSES as readonly string[]).includes(s.status)) ?? all[0] ?? null;
  const events = shipment
    ? await ctx.db
        .select({
          status: shipmentTrackingEvents.status,
          code: shipmentTrackingEvents.code,
          occurredAt: shipmentTrackingEvents.occurredAt,
          location: shipmentTrackingEvents.location,
          description: shipmentTrackingEvents.description,
        })
        .from(shipmentTrackingEvents)
        .where(eq(shipmentTrackingEvents.shipmentId, shipment.id))
        .orderBy(desc(shipmentTrackingEvents.occurredAt), desc(shipmentTrackingEvents.createdAt))
        .limit(TRACKING_EVENTS_SHOWN)
    : [];
  return { order: { id: order.id, orderNumber: order.orderNumber, status: order.status }, shipment, events };
}

// ---------------------------------------------------------------------------------------------------------------
// Сухі прогони (нічого не змінюють)
// ---------------------------------------------------------------------------------------------------------------

export interface KindReadiness {
  ready: boolean;
  /** Код причини (bulk-operations/codes.ts), якщо не готове. */
  code: string | null;
}

function readiness(c: BulkCandidates): KindReadiness {
  if (c.ready.length > 0) return { ready: true, code: null };
  return { ready: false, code: c.blocked[0]?.code ?? null };
}

export interface CheckDryRun {
  order: OrderRow;
  /** orders.revalidate: чи можна перевірити (статус до накладної, без активної накладної) + прогноз. */
  revalidate: KindReadiness & { autoFix: boolean; stillBlocking: boolean };
  /** waybills.create: чи готове до накладної зараз (без перевірки). */
  create: KindReadiness;
  /** Правила автовиправлень, які застосує перевірка (без значень). */
  autoFixRules: AutoFixRuleId[];
  /** Проблеми, що лишаться після автовиправлень (код і серйозність; без параметрів). */
  remaining: Array<{ code: string; severity: IssueSeverity }>;
}

/**
 * Перевірка без змін (o:chk): computeBulkCandidates (orders.revalidate і waybills.create — ті самі передумови, що
 * validateOrderById / createWaybill) + чиста перевірка validateOrder (ті самі правила країн і параметри, що
 * validateOrderInTx) для переліку автовиправлень і проблем. orders.view.
 */
export async function checkDryRun(ctx: ServiceContext, orderId: string): Promise<CheckDryRun> {
  requirePermission(ctx.actor, "orders.view");
  const order = await loadOrderRow(ctx.db, orderId);
  const filter = { orderNumbers: [order.orderNumber] };
  const revalidate = await computeBulkCandidates(ctx, "orders.revalidate", filter);
  const create = await computeBulkCandidates(ctx, "waybills.create", filter);
  let autoFixRules: AutoFixRuleId[] = [];
  let remaining: CheckDryRun["remaining"] = [];
  if (revalidate.ready.length > 0) {
    const items = await loadLineItems(ctx.db, orderId);
    const result = validateOrder(toValidationInput({ order, items }), await loadCountryRules(ctx.db), await validationOptions(ctx.db));
    autoFixRules = [...new Set(result.autoFixes.map((f) => f.ruleId))];
    const seen = new Set<string>();
    remaining = result.issues
      .slice()
      .sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1))
      .filter((i) => (seen.has(i.code) ? false : (seen.add(i.code), true)))
      .map((i) => ({ code: i.code, severity: i.severity }));
  }
  return {
    order,
    revalidate: {
      ...readiness(revalidate),
      autoFix: (revalidate.forecast?.autoFix ?? 0) > 0,
      stillBlocking: (revalidate.forecast?.stillBlocking ?? 0) > 0,
    },
    create: readiness(create),
    autoFixRules,
    remaining,
  };
}

export interface WaybillDryRun {
  order: OrderRow;
  active: ShipmentRow | null;
  /** Перевізник за замовчуванням: код (для перекладу назви — present.ts carrierLabel), назва адаптера, режим. */
  carrier: { code: string; displayName: string; mode: string; canCreate: boolean } | null;
  missingShipper: string[];
  /**
   * Відкрита відмова перевізника (CARRIER_REJECTED): перевірка даних (validateOrderInTx) вважає її блокуючою — повтор із
   * тими самими даними не має сенсу; закриває її лише ручне виправлення даних.
   */
  carrierRejected: boolean;
  revalidate: KindReadiness & { stillBlocking: boolean };
  create: KindReadiness;
}

/**
 * Перевірка перед створенням однієї накладної (w:new): активна накладна, перевізник і його готовність, дані
 * відправника, computeBulkCandidates (orders.revalidate + waybills.create) для цього замовлення. Нічого не змінює.
 * orders.view.
 */
export async function waybillDryRun(ctx: ServiceContext, orderId: string): Promise<WaybillDryRun> {
  requirePermission(ctx.actor, "orders.view");
  const order = await loadOrderRow(ctx.db, orderId);
  const active = await findActiveShipment(ctx.db, orderId);
  const adapter = ctx.carriers.getDefault();
  const missingShipper = missingShipperFields(await getSettings(ctx.db));
  const filter = { orderNumbers: [order.orderNumber] };
  const revalidate = await computeBulkCandidates(ctx, "orders.revalidate", filter);
  const create = await computeBulkCandidates(ctx, "waybills.create", filter);
  const [rejection] = await ctx.db
    .select({ id: issues.id })
    .from(issues)
    .where(and(eq(issues.orderId, orderId), eq(issues.status, "open"), eq(issues.code, "CARRIER_REJECTED")))
    .limit(1);
  return {
    order,
    active,
    carrier: adapter ? { code: adapter.code, displayName: adapter.displayName, mode: adapter.mode, canCreate: adapter.capabilities.createShipment } : null,
    missingShipper,
    carrierRejected: Boolean(rejection),
    revalidate: { ...readiness(revalidate), stillBlocking: (revalidate.forecast?.stillBlocking ?? 0) > 0 },
    create: readiness(create),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// «Насос» демо: масові операції, підтверджені через бота
// ---------------------------------------------------------------------------------------------------------------

/** Скільки часу після підтвердження насос шукає операцію в журналі. */
const PUMP_LOOKBACK_MS = 24 * HOUR_MS;

/**
 * id масових операцій у стані queued / running, підтверджених через бота (рядок журналу дії BULK_CONFIRM_ACTIONS —
 * bulk.waybills або bulk.revalidate — з ціллю bulk_operation) — для кроку насоса демо. Системний запит без актора:
 * обробка однаково визначає ЗБЕРЕЖЕНОГО актора операції з поточними правами (processBulkOperationChunk). Повертає лише
 * id (без персональних даних).
 */
export async function botBulkOperationsToPump(db: DbOrTx, now: Date, limit: number): Promise<string[]> {
  const rows = await db
    .selectDistinct({ id: bulkOperations.id, createdAt: bulkOperations.createdAt })
    .from(messengerJournal)
    .innerJoin(bulkOperations, eq(bulkOperations.id, messengerJournal.targetId))
    .where(
      and(
        eq(messengerJournal.targetType, "bulk_operation"),
        inArray(messengerJournal.action, [...BULK_CONFIRM_ACTIONS]),
        eq(messengerJournal.outcome, "ok"),
        gte(messengerJournal.at, new Date(now.getTime() - PUMP_LOOKBACK_MS)),
        inArray(bulkOperations.status, ["queued", "running"]),
      ),
    )
    .orderBy(asc(bulkOperations.createdAt), asc(bulkOperations.id))
    .limit(Math.max(1, limit));
  return rows.map((r) => r.id);
}
