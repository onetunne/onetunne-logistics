/**
 * Перелік накладних для сторінки «Накладні» (лише читання, дозвіл orders.view).
 *
 * Три запити на сторінку:
 *  1) лічильники: GROUP BY (категорія, стан накладної) з усіма фільтрами, крім категорії й «без змін»
 *     (count(*) і count(*) FILTER (WHERE «без змін»)) — з них вкладки, чип «Без змін» і загальна кількість;
 *  2) сторінка рядків (LIMIT 50 OFFSET …) з тими самими фільтрами + категорія / «без змін»;
 *  3) варіанти фільтрів: DISTINCT (країна, перевізник) серед усіх накладних.
 * У робочому режимі ще один дрібний запит — прив'язаний магазин (boundShop) для посилань на адмінку Shopify; з
 * перевізником, що вміє відстеження, — ще 1–2 (налаштування tracking і поточний збій опитування, loadTrackingOutage).
 *
 * Категорія й «без змін» у SQL будуються з тих самих таблиць, що чисті функції (waybill-categories.ts), — тест
 * порівнює обидва шляхи на всіх комбінаціях станів. Визначення «Створені, не відправлені», «Без змін» (?stale=1) і
 * «На митниці» узгоджені з плитками головної (modules/dashboard/attention.server.ts). Під час збою опитування відстеження
 * перевізника «без змін» для його накладних — станом на початок збою (monitoring/tracking-outage.server.ts, як плитка
 * «Затримані» й детектор): без нових статусів через збій API накладна не стає «без змін N дн.».
 *
 * У браузер не передаються знімок запиту до перевізника (персональні дані) і текст помилок.
 */
import { and, asc, desc, eq, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { orders, shipments } from "~/db/schema";
import { requirePermission } from "~/domain/permissions";
import { BUSINESS_TIME_ZONE } from "~/lib/format";
import { carrierCutoffSql } from "~/modules/bulk-operations/filter.server";
import { dataNowMsFor, loadTrackingOutage, type TrackingOutage } from "~/modules/monitoring/tracking-outage.server";
import { boundShop } from "~/modules/shopify-sync/store-binding.server";
import type { ServiceContext } from "~/server/types";
import {
  DAY_MS,
  FINAL_TRACKING,
  IN_TRANSIT_ORDER_STATUSES,
  NOT_SENT_ORDER_STATUSES,
  ORDER_FALLBACK_CATEGORY,
  SHIPMENT_STATUSES,
  SHIPMENT_STATUS_CATEGORY,
  STALE_DAYS,
  STALE_NOT_SHIPPED_DAYS,
  TRACKING_STATUS_CATEGORY,
  WAYBILL_CATEGORIES,
  WAYBILL_PAGE_SIZE,
  isKnownTrackingStatus,
  shopifyAdminOrderUrl,
  staleDays,
  type ShipmentStatus,
  type WaybillCategory,
  type WaybillFilters,
} from "./waybill-categories";

// --- SQL-вирази (лише константи з waybill-categories.ts; перевірені на допустимі символи) ---

const SAFE = /^[a-z_]+$/;
function lit(value: string): string {
  if (!SAFE.test(value)) throw new Error(`unsafe SQL literal: ${value}`);
  return `'${value}'`;
}
const litList = (values: readonly string[]) => values.map(lit).join(", ");

const S_STATUS = `"shipments"."status"`;
const S_TRACKING = `"shipments"."tracking_status"`;
const O_STATUS = `"orders"."status"`;

/** Групує ключі таблиці за категорією: { категорія: [ключі] } (порядок — як у таблиці). */
function groupByCategory(table: Readonly<Record<string, WaybillCategory | null | "by_order">>): Map<WaybillCategory, string[]> {
  const out = new Map<WaybillCategory, string[]>();
  for (const [key, cat] of Object.entries(table)) {
    if (cat && cat !== "by_order") out.set(cat, [...(out.get(cat) ?? []), key]);
  }
  return out;
}

/** CASE категорії (дзеркало waybillCategory). Однаковий текст у SELECT і GROUP BY — без параметрів. */
const CATEGORY_SQL: string = (() => {
  const parts = ["case"];
  for (const [cat, list] of groupByCategory(SHIPMENT_STATUS_CATEGORY)) parts.push(`when ${S_STATUS} in (${litList(list)}) then ${lit(cat)}`);
  // Далі — лише created: замовлення до передачі → статус відстеження → статус замовлення.
  parts.push(`when ${O_STATUS} in (${litList(NOT_SENT_ORDER_STATUSES)}) then ${lit("created_not_sent")}`);
  for (const [cat, list] of groupByCategory(TRACKING_STATUS_CATEGORY)) parts.push(`when ${S_TRACKING} in (${litList(list)}) then ${lit(cat)}`);
  for (const [cat, list] of groupByCategory(ORDER_FALLBACK_CATEGORY)) parts.push(`when ${O_STATUS} in (${litList(list)}) then ${lit(cat)}`);
  parts.push(`else ${lit("problem")}`, "end");
  return parts.join(" ");
})();
const categorySql = sql.raw(`(${CATEGORY_SQL})`);

/** Остання зміна (як «Затримані» на головній): статус перевізника → передача → створення. */
const LAST_UPDATE_SQL = `coalesce("shipments"."carrier_status_at", "shipments"."handed_over_at", "shipments"."created_at")`;
const lastUpdateSql = sql.raw(`(${LAST_UPDATE_SQL})`);

/** Початок терміну: передача перевізнику, інакше створення. */
const durationStartSql = sql.raw(`coalesce("shipments"."handed_over_at", "shipments"."created_at")`);
/**
 * Кінець терміну: доставка; для скасованих / відхилених — updated_at (момент скасування / збою); для повернутих і
 * скасованих перевізником — час статусу перевізника; інакше null (= зараз).
 */
const durationEndSql = sql.raw(
  `(coalesce("shipments"."delivered_at", case when ${S_STATUS} in ('cancelled', 'failed') then "shipments"."updated_at" when ${S_TRACKING} in ('returned', 'cancelled') then coalesce("shipments"."carrier_status_at", "shipments"."updated_at") end))`,
);

/** «Без змін» (дзеркало staleDays; те саме, що плитка «Затримані» на головній); outage — збої опитування перевізників. */
function staleSql(now: Date, outage?: TrackingOutage): SQL {
  const cutoff = (days: number) => carrierCutoffSql(sql`${shipments.carrierCode}`, now, (days * DAY_MS) / HOUR_MS, outage);
  return sql`(${sql.raw(S_STATUS)} = 'created' and (
    (${sql.raw(O_STATUS)} in (${sql.raw(litList(NOT_SENT_ORDER_STATUSES))}) and ${shipments.createdAt} < ${cutoff(STALE_NOT_SHIPPED_DAYS)})
    or (${sql.raw(O_STATUS)} in (${sql.raw(litList(IN_TRANSIT_ORDER_STATUSES))})
      and (${sql.raw(S_TRACKING)} is null or ${sql.raw(S_TRACKING)} not in (${sql.raw(litList(FINAL_TRACKING))}))
      and ${lastUpdateSql} < ${cutoff(STALE_DAYS)})))`;
}
const HOUR_MS = 60 * 60 * 1000;

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** Умови панелі фільтрів (без категорії й «без змін»). */
function baseConditions(f: WaybillFilters): SQL[] {
  const out: SQL[] = [];
  if (f.country) out.push(eq(orders.shipCountryCode, f.country));
  if (f.carrier) out.push(eq(shipments.carrierCode, f.carrier));
  if (f.from) out.push(sql`(${shipments.createdAt} at time zone ${BUSINESS_TIME_ZONE})::date >= ${f.from}::date`);
  if (f.to) out.push(sql`(${shipments.createdAt} at time zone ${BUSINESS_TIME_ZONE})::date <= ${f.to}::date`);
  const q = f.q.trim();
  if (q) {
    const like = `%${escapeLike(q)}%`;
    // Номер накладної — також без пробілів («20 4500 1234» = «2045001234»).
    const compact = q.replace(/\s+/g, "");
    const compactLike = `%${escapeLike(compact)}%`;
    out.push(
      sql`(${orders.orderNumber} ilike ${like}
        or ${shipments.waybillNumber} ilike ${like}
        or regexp_replace(coalesce(${shipments.waybillNumber}, ''), '\\s', '', 'g') ilike ${compactLike}
        or ${shipments.trackingNumber} ilike ${like}
        or ${shipments.carrierReference} ilike ${like}
        or concat_ws(' ', ${orders.shipFirstName}, ${orders.shipLastName}) ilike ${like}
        or concat_ws(' ', ${orders.shipLastName}, ${orders.shipFirstName}) ilike ${like}
        or ${orders.shipCompany} ilike ${like})`,
    );
  }
  return out;
}

export type CategoryCounts = Record<WaybillCategory | "all", number>;

export interface WaybillListRow {
  id: string;
  orderId: string;
  orderNumber: string;
  /** Посилання на замовлення в адмінці Shopify (лише робочий режим і замовлення з Shopify). */
  shopifyAdminUrl: string | null;
  customerName: string;
  countryCode: string | null;
  carrierCode: string;
  mode: "test" | "live";
  status: ShipmentStatus;
  /** Нормалізований статус відстеження (лише для created; невідоме значення → "unknown"). */
  trackingStatus: string | null;
  /** Перевізника вже запитували про цю накладну (без статусу → «ще не має даних», а не «ще не перевірявся»). */
  trackingChecked: boolean;
  category: WaybillCategory;
  waybillNumber: string | null;
  reference: string;
  generation: number;
  chargeableWeightGrams: number | null;
  createdAt: Date;
  /** Остання зміна: статус перевізника → передача → створення. */
  lastChangeAt: Date;
  /** Повних днів без змін, якщо перевищено поріг; інакше null. */
  staleDays: number | null;
  /** Термін (мс): від передачі (або створення) до доставки / кінцевої зміни / зараз. */
  durationMs: number;
}

export interface WaybillList {
  rows: WaybillListRow[];
  /** Кількість для вибраної вкладки з урахуванням «без змін» (основа пагінації). */
  total: number;
  page: number;
  pageSize: number;
  pages: number;
  /** Вкладки: з фільтрами панелі; якщо ввімкнено «без змін» — лише такі. */
  counts: CategoryCounts;
  /** Чип «Без змін»: кількість у вибраній вкладці з фільтрами панелі. */
  staleCount: number;
  /** Стан накладної в межах вибраної вкладки й фільтрів (усі сторінки). */
  statusCounts: Record<ShipmentStatus, number>;
  options: { countries: string[]; carriers: string[] };
}

const emptyCounts = (): CategoryCounts => Object.fromEntries(["all", ...WAYBILL_CATEGORIES].map((k) => [k, 0])) as CategoryCounts;

export async function loadWaybillList(ctx: ServiceContext & { sessionShop?: string }, f: WaybillFilters): Promise<WaybillList> {
  requirePermission(ctx.actor, "orders.view");
  const db: DbOrTx = ctx.db;
  const now = ctx.now();
  // Збій опитування перевізника: «без змін» — станом на початок збою (0 запитів без перевізників з відстеженням).
  const outage = await loadTrackingOutage(ctx);
  const stale = staleSql(now, outage);
  const base = baseConditions(f);

  // 1) Лічильники.
  const grouped = await db
    .select({
      category: sql<string>`${categorySql}`,
      status: shipments.status,
      total: sql<number>`count(*)::int`,
      stale: sql<number>`(count(*) filter (where ${stale}))::int`,
    })
    .from(shipments)
    .innerJoin(orders, eq(shipments.orderId, orders.id))
    .where(base.length ? and(...base) : undefined)
    .groupBy(categorySql, shipments.status);

  const totals = emptyCounts();
  const staleTotals = emptyCounts();
  const statusCounts = Object.fromEntries(SHIPMENT_STATUSES.map((s) => [s, 0])) as Record<ShipmentStatus, number>;
  for (const g of grouped) {
    const cat = g.category as WaybillCategory;
    const n = Number(g.total);
    const st = Number(g.stale);
    totals[cat] += n;
    totals.all += n;
    staleTotals[cat] += st;
    staleTotals.all += st;
    if (f.cat === null || f.cat === cat) statusCounts[g.status] += f.stale ? st : n;
  }
  const counts = f.stale ? staleTotals : totals;
  const tab = f.cat ?? "all";
  const total = counts[tab];
  const pageSize = WAYBILL_PAGE_SIZE;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(f.page, pages);

  // 2) Сторінка рядків.
  const conditions = [...base];
  if (f.cat) conditions.push(sql`${categorySql} = ${f.cat}`);
  if (f.stale) conditions.push(stale);
  const order =
    f.sort === "updated_desc"
      ? [desc(lastUpdateSql), desc(shipments.createdAt)]
      : f.sort === "duration_desc"
        ? [desc(sql`(coalesce(${durationEndSql}, ${now.toISOString()}::timestamptz) - ${durationStartSql})`), desc(shipments.createdAt)]
        : [desc(shipments.createdAt)];
  const raw =
    total === 0
      ? []
      : await db
          .select({
            id: shipments.id,
            orderId: shipments.orderId,
            orderNumber: orders.orderNumber,
            shopifyOrderId: orders.shopifyOrderId,
            firstName: orders.shipFirstName,
            lastName: orders.shipLastName,
            company: orders.shipCompany,
            countryCode: orders.shipCountryCode,
            carrierCode: shipments.carrierCode,
            mode: shipments.mode,
            status: shipments.status,
            trackingStatus: shipments.trackingStatus,
            lastTrackedAt: shipments.lastTrackedAt,
            orderStatus: orders.status,
            waybillNumber: shipments.waybillNumber,
            reference: shipments.carrierReference,
            generation: shipments.generation,
            chargeableWeightGrams: shipments.chargeableWeightGrams,
            createdAt: shipments.createdAt,
            category: sql<string>`${categorySql}`,
            lastChangeAt: sql<Date>`${lastUpdateSql}`.mapWith(shipments.createdAt),
            durationStart: sql<Date>`${durationStartSql}`.mapWith(shipments.createdAt),
            durationEnd: sql<Date | null>`${durationEndSql}`.mapWith(shipments.createdAt),
          })
          .from(shipments)
          .innerJoin(orders, eq(shipments.orderId, orders.id))
          .where(conditions.length ? and(...conditions) : undefined)
          .orderBy(...order, asc(shipments.id))
          .limit(pageSize)
          .offset((page - 1) * pageSize);

  // 3) Варіанти фільтрів (усі накладні, без фільтрів — щоб вибране значення не зникало зі списку).
  const distinct = await db
    .selectDistinct({ country: orders.shipCountryCode, carrier: shipments.carrierCode })
    .from(shipments)
    .innerJoin(orders, eq(shipments.orderId, orders.id));
  const countries = [...new Set(distinct.map((d) => d.country).filter((c): c is string => Boolean(c)))].sort();
  const carriers = [...new Set(distinct.map((d) => d.carrier))].sort();

  const shop = ctx.mode === "production" && raw.some((r) => r.shopifyOrderId) ? ((await boundShop(db)) ?? ctx.sessionShop ?? null) : null;

  const rows: WaybillListRow[] = raw.map((r) => {
    const category = r.category as WaybillCategory;
    const lastChangeAt = r.lastChangeAt;
    const end = r.durationEnd ?? now;
    return {
      id: r.id,
      orderId: r.orderId,
      orderNumber: r.orderNumber,
      shopifyAdminUrl: shop ? shopifyAdminOrderUrl(shop, r.shopifyOrderId) : null,
      customerName: [r.firstName, r.lastName].filter(Boolean).join(" ") || (r.company ?? ""),
      countryCode: r.countryCode,
      carrierCode: r.carrierCode,
      mode: r.mode,
      status: r.status,
      trackingStatus: r.status !== "created" || r.trackingStatus === null ? null : isKnownTrackingStatus(r.trackingStatus) ? r.trackingStatus : "unknown",
      trackingChecked: r.lastTrackedAt !== null,
      category,
      waybillNumber: r.waybillNumber,
      reference: r.reference,
      generation: r.generation,
      chargeableWeightGrams: r.chargeableWeightGrams,
      createdAt: r.createdAt,
      lastChangeAt,
      staleDays: staleDays(
        { status: r.status, orderStatus: r.orderStatus, trackingStatus: r.trackingStatus, createdAt: r.createdAt, lastUpdateAt: lastChangeAt },
        new Date(dataNowMsFor(outage, r.carrierCode, now.getTime())),
      ),
      durationMs: Math.max(0, end.getTime() - r.durationStart.getTime()),
    };
  });

  return {
    rows,
    total,
    page,
    pageSize,
    pages,
    counts,
    staleCount: staleTotals[tab],
    statusCounts,
    options: { countries, carriers },
  };
}
