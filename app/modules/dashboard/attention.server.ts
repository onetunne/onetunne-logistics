import { eq, sql } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { orders, shipments, shopInstallations, stores, webhookEvents } from "~/db/schema";
import type { OrderStatus } from "~/domain/order-status";
import { carrierCutoffSql } from "~/modules/bulk-operations/filter.server";
import { DEFAULT_STORE_ID } from "~/modules/finance/core/store.server";
import { NO_TRACKING_OUTAGE, type TrackingOutage } from "~/modules/monitoring/tracking-outage.server";

/**
 * Головна → «Потребує уваги»: лічильники-плитки, кожна веде на відфільтрований список.
 *
 * Запити (мінімум): статуси замовлень і відкриті проблеми — наявні `countOrdersByStatus` / `countOpenIssues`
 * (loader головної викликав їх і раніше); відправлення — ОДИН агрегат `countShipmentAttention` (FILTER); стан
 * синхронізації Shopify — ОДИН запит `loadShopifySyncStatus` (лише в робочому режимі). Без персональних даних і сум.
 *
 * Збій опитування відстеження перевізника (monitoring/tracking-outage.server.ts — те саме правило, що в детекторі):
 * «Затримані відправлення» й «Проблеми з митницею» для накладних цього перевізника оцінюються станом на ПОЧАТОК збою —
 * без нових статусів через збій API посилка не стає «без руху». Головна показує окреме повідомлення про збій.
 */

// Пороги «Затримані» та статуси — ті самі, що й у розділі «Накладні» (одне джерело: waybill-categories.ts),
// щоб лічильник плитки збігався зі списком за посиланням.
export {
  STALE_NOT_SHIPPED_DAYS as STALE_NOT_SENT_DAYS,
  STALE_DAYS as STALE_IN_TRANSIT_DAYS,
  NOT_SENT_ORDER_STATUSES,
  IN_TRANSIT_ORDER_STATUSES,
} from "~/modules/shipments/waybill-categories";
import {
  STALE_NOT_SHIPPED_DAYS as STALE_NOT_SENT_DAYS,
  STALE_DAYS as STALE_IN_TRANSIT_DAYS,
  NOT_SENT_ORDER_STATUSES,
  IN_TRANSIT_ORDER_STATUSES,
  FINAL_TRACKING,
} from "~/modules/shipments/waybill-categories";
/** Статус відстеження «митниця» довше за N днів → «Проблеми з митницею». */
export const CUSTOMS_STUCK_DAYS = 3;

const DAY_HOURS = 24;

export interface ShipmentAttention {
  /** Активна накладна (`created`), замовлення ще не передано перевізнику. */
  createdNotSent: number;
  /** Створені й не відправлені > STALE_NOT_SENT_DAYS або в дорозі без зміни статусу > STALE_IN_TRANSIT_DAYS. */
  delayed: number;
  /** Статус відстеження «customs» довше за CUSTOMS_STUCK_DAYS. */
  customsStuck: number;
  /** Остання перевірка відстеження будь-якого відправлення (ISO) — «останнє опитування перевізника». */
  lastTrackedAt: string | null;
}

const list = (values: readonly string[]) =>
  sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  );

const toIso = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

/**
 * Один агрегат по відправленнях (shipments ⋈ orders) з FILTER-лічильниками. `outage` — поточні збої відстеження
 * (перевізник → початок): пороги тривалості для накладних цього перевізника відлічуються від початку збою.
 */
export async function countShipmentAttention(db: DbOrTx, now: Date, outage: TrackingOutage = NO_TRACKING_OUTAGE): Promise<ShipmentAttention> {
  const cutoff = (days: number) => carrierCutoffSql(sql`${shipments.carrierCode}`, now, days * DAY_HOURS, outage);
  const active = sql`${shipments.status} = 'created'`;
  const notSent = sql`${active} and ${orders.status} in (${list(NOT_SENT_ORDER_STATUSES)})`;
  const inTransit = sql`${active} and ${orders.status} in (${list(IN_TRANSIT_ORDER_STATUSES)})
    and (${shipments.trackingStatus} is null or ${shipments.trackingStatus} not in (${list(FINAL_TRACKING)}))`;
  // Час останньої зміни статусу перевізника; без відстеження — передача або створення накладної.
  const statusSince = sql`coalesce(${shipments.carrierStatusAt}, ${shipments.handedOverAt}, ${shipments.createdAt})`;
  const [row] = await db
    .select({
      createdNotSent: sql<number>`count(*) filter (where ${notSent})`.mapWith(Number),
      delayed: sql<number>`count(*) filter (where (${notSent} and ${shipments.createdAt} < ${cutoff(STALE_NOT_SENT_DAYS)})
        or (${inTransit} and ${statusSince} < ${cutoff(STALE_IN_TRANSIT_DAYS)}))`.mapWith(Number),
      customsStuck: sql<number>`count(*) filter (where ${inTransit} and ${shipments.trackingStatus} = 'customs'
        and ${statusSince} < ${cutoff(CUSTOMS_STUCK_DAYS)})`.mapWith(Number),
      lastTrackedAt: sql<unknown>`max(${shipments.lastTrackedAt})`,
    })
    .from(shipments)
    .innerJoin(orders, eq(orders.id, shipments.orderId));
  return {
    createdNotSent: Number(row?.createdNotSent ?? 0),
    delayed: Number(row?.delayed ?? 0),
    customsStuck: Number(row?.customsStuck ?? 0),
    lastTrackedAt: toIso(row?.lastTrackedAt),
  };
}

export interface ShopifySyncStatus {
  /** Прив'язаний магазин встановлено (не видалено). */
  connected: boolean;
  lastWebhookAt: string | null;
  productsSyncedAt: string | null;
}

/** Стан синхронізації прив'язаного магазину (stores.default) — один запит, лише читання; без домену магазину. */
export async function loadShopifySyncStatus(db: DbOrTx): Promise<ShopifySyncStatus> {
  const bound = sql`(select ${stores.shopDomain} from ${stores} where ${stores.id} = ${DEFAULT_STORE_ID})`;
  const [row] = await db
    .select({
      connected: sql<boolean | null>`bool_or(${shopInstallations.uninstalledAt} is null)`,
      productsSyncedAt: sql<unknown>`max(${shopInstallations.productsSyncedAt})`,
      lastWebhookAt: sql<unknown>`(select max(${webhookEvents.receivedAt}) from ${webhookEvents} where ${webhookEvents.shop} = ${bound})`,
    })
    .from(shopInstallations)
    .where(sql`${shopInstallations.shop} = ${bound}`);
  return {
    connected: row?.connected === true,
    lastWebhookAt: toIso(row?.lastWebhookAt),
    productsSyncedAt: toIso(row?.productsSyncedAt),
  };
}

export const ATTENTION_KEYS = ["newOrders", "problemOrders", "readyForWaybill", "createdNotSent", "delayed", "customs"] as const;
export type AttentionKey = (typeof ATTENTION_KEYS)[number];
export type AttentionTone = "critical" | "warning" | "muted";

export interface AttentionTile {
  key: AttentionKey;
  count: number;
  /** Шлях відносно /demo або /app (з параметрами фільтра сторінки-призначення). */
  path: string;
  tone: AttentionTone;
  /** Параметри підказки плитки (пороги днів). */
  params?: Record<string, number>;
}

/** Тон ненульової плитки; 0 — завжди «muted». */
const TONE: Record<AttentionKey, Exclude<AttentionTone, "muted">> = {
  newOrders: "warning",
  problemOrders: "critical",
  readyForWaybill: "warning",
  createdNotSent: "warning",
  delayed: "critical",
  customs: "critical",
};

/** Куди веде плитка (параметри — ті, що підтримують сторінки «Замовлення», «Проблеми», «Накладні»). */
export const ATTENTION_PATHS: Record<AttentionKey, string> = {
  newOrders: "orders?status=paid",
  problemOrders: "problems",
  readyForWaybill: "orders?status=awaiting_review",
  createdNotSent: "waybills?cat=created_not_sent",
  delayed: "waybills?stale=1",
  customs: "waybills?cat=customs",
};

/**
 * Плитки «Потребує уваги» з уже порахованих даних; null-джерело (немає дозволу) — плиток цього розділу немає.
 * Замовлення — `orders.view`, проблеми — `problems.view`, накладні — `orders.view` (як сторінка «Накладні»).
 */
export function buildAttentionTiles(input: {
  orderCounts: Record<OrderStatus, number> | null;
  problemOrders: number | null;
  shipments: ShipmentAttention | null;
}): AttentionTile[] {
  const counts: Partial<Record<AttentionKey, number>> = {};
  if (input.orderCounts) {
    counts.newOrders = input.orderCounts.paid;
    counts.readyForWaybill = input.orderCounts.awaiting_review;
  }
  if (input.problemOrders !== null) counts.problemOrders = input.problemOrders;
  if (input.shipments) {
    counts.createdNotSent = input.shipments.createdNotSent;
    counts.delayed = input.shipments.delayed;
    counts.customs = input.shipments.customsStuck;
  }
  return ATTENTION_KEYS.flatMap((key) => {
    const count = counts[key];
    if (count === undefined) return [];
    const tile: AttentionTile = { key, count, path: ATTENTION_PATHS[key], tone: count > 0 ? TONE[key] : "muted" };
    if (key === "delayed") tile.params = { notSent: STALE_NOT_SENT_DAYS, inTransit: STALE_IN_TRANSIT_DAYS };
    if (key === "customs") tile.params = { days: CUSTOMS_STUCK_DAYS };
    return [tile];
  });
}
