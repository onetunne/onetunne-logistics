/**
 * Дані для зіставлення накладних кабінету із замовленнями (чисте правило — waybill-order-match.ts):
 * - loadMatchContext — три легкі запити до наявних таблиць (без мережі): номери відстеження, які інший застосунок записав у
 *   Shopify (order_external_waybills — її заповнює фінансова синхронізація кожного замовлення), відправлення застосунку та
 *   замовлення за період накладних;
 * - readCabinetWindow — які сторінки списку накладних прочитати: порядок списку в документації Nova Post не вказано, тому
 *   читання йде з новішого кінця й чесно каже, від якої дати прочитано ВСЕ.
 */
import { and, desc, eq, gte, inArray, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { orderExternalWaybills, orderShopifyFinance, orders, shipments } from "~/db/schema";
import { isOrderFulfilledInShopify } from "~/domain/order-status";
import type { ListedShipment } from "~/integrations/carriers/nova-post/shipment-list";
import { normalizeWaybillNumber } from "~/modules/finance/core/waybills";
import { flaggedUnreadable } from "~/modules/finance-sync/backfill-status.server";
import { VALIDATABLE_STATUSES } from "~/modules/orders/workflow.server";
import { identifierTokens, MATCH_DAYS_AFTER, type MatchInput, type MatchWaybill } from "./waybill-order-match";

/** Найбільше замовлень за один запуск (найновіші); досягнуто межі → meta.capped. */
export const MATCH_ORDER_LIMIT = 5_000;
/** На день більше за MATCH_DAYS_AFTER: замовлення, яке ще може підійти найстарішій накладній. */
export const MATCH_LOOKBACK_DAYS = MATCH_DAYS_AFTER + 1;

const DAY_MS = 86_400_000;

/** Номер накладної в тому самому вигляді, що й у таблицях застосунку (0 або 1 значення). */
export function normalizedNumbers(...values: (string | null | undefined)[]): string[] {
  return values.flatMap((v) => {
    const r = normalizeWaybillNumber(v);
    return r.ok ? [r.norm] : [];
  });
}

// Той самий вираз, що й в індексі shipments_waybill_norm_idx (db/schema.ts).
const shipmentNorm = sql<string>`upper(regexp_replace(${shipments.waybillNumber}, '\\s', '', 'g'))`;

/** Номер, який людина прив'язала вручну (waybill.server.ts, isManualLink): накладну створив НЕ застосунок. */
const isManualLink = (s: { carrierShipmentId: string | null; carrierReference: string }) =>
  Boolean(s.carrierShipmentId?.startsWith("manual:")) || s.carrierReference.startsWith("MANUAL-");

export interface MatchContextOrder {
  id: string;
  orderNumber: string;
  country: string | null;
  /** Виконано в Shopify (відправляти більше нічого). */
  fulfilled: boolean;
  /** Застосунок вважає, що накладна ще потрібна: статус до накладної і не виконано в Shopify. */
  needsWaybill: boolean;
}

export interface MatchContext {
  input: MatchInput;
  orders: Map<string, MatchContextOrder>;
  /** Накладні, які застосунок створив сам через API: номери (нормалізовані) й власні reference. */
  appMade: { numbers: ReadonlySet<string>; references: ReadonlySet<string> };
  /** Номери відстеження з Shopify в замовленнях цього періоду (нормалізовані) — лише для порівняння формату. */
  shopifyNumbers: string[];
  /** Виконані в Shopify замовлення, які ще ніхто не читав: чи мають вони номер, невідомо (gid, найновіші перші). */
  unreadFulfilled: string[];
  meta: {
    orders: number;
    /** Виконані в Shopify: з номером накладної / прочитано, але номера немає / не прочитано. */
    fulfilled: number;
    fulfilledWithNumber: number;
    fulfilledWithoutNumber: number;
    fulfilledNotRead: number;
    /** Досягнуто MATCH_ORDER_LIMIT (звірка це показує). */
    capped: boolean;
  };
}

/** Замовлення й номери, з якими порівнюються ці накладні. Лише читання бази. */
export async function loadMatchContext(db: DbOrTx, waybills: readonly MatchWaybill[], now: Date = new Date()): Promise<MatchContext> {
  const numbers = [...new Set(waybills.flatMap((w) => normalizedNumbers(...w.numbers)))];
  const created = waybills.map((w) => (w.createdAt ? Date.parse(w.createdAt) : NaN)).filter((t) => !Number.isNaN(t));
  const since = new Date((created.length > 0 ? Math.min(...created) : now.getTime()) - MATCH_LOOKBACK_DAYS * DAY_MS);

  // 1. Номери відстеження виконань Shopify (індекс order_external_waybills_number_idx).
  const external =
    numbers.length === 0
      ? []
      : await db
          .select({ orderId: orderExternalWaybills.orderId, numberNorm: orderExternalWaybills.numberNorm })
          .from(orderExternalWaybills)
          .where(inArray(orderExternalWaybills.numberNorm, numbers));

  // 2. Відправлення застосунку: за номером або за власним reference, який накладна має в clientOrder / customerNumber.
  const references = [
    ...new Set(waybills.flatMap((w) => [...identifierTokens(w.clientOrder), ...identifierTokens(w.customerNumber)]).filter((t) => /^(?:OT|MANUAL)-/.test(t))),
  ];
  const own =
    numbers.length === 0 && references.length === 0
      ? []
      : await db
          .select({
            orderId: shipments.orderId,
            waybillNumber: shipments.waybillNumber,
            trackingNumber: shipments.trackingNumber,
            carrierReference: shipments.carrierReference,
            carrierShipmentId: shipments.carrierShipmentId,
            status: shipments.status,
          })
          .from(shipments)
          .where(
            or(
              numbers.length > 0 ? inArray(shipmentNorm, numbers) : undefined,
              references.length > 0 ? inArray(shipments.carrierReference, references) : undefined,
            ),
          );

  // 3. Замовлення періоду (найновіші, якщо їх забагато) і — незалежно від дати — ті, що їх знайшли точні ключі.
  const rows = await selectOrders(db, gte(orders.placedAt, since), MATCH_ORDER_LIMIT + 1);
  const capped = rows.length > MATCH_ORDER_LIMIT;
  if (capped) rows.length = MATCH_ORDER_LIMIT;
  const loaded = new Set(rows.map((r) => r.id));
  const missing = [...new Set([...external.map((e) => e.orderId), ...own.map((s) => s.orderId)])].filter((id) => !loaded.has(id));
  if (missing.length > 0) rows.push(...(await selectOrders(db, inArray(orders.id, missing), missing.length)));

  const view = rows.map((r) => ({ ...r, fulfilled: isOrderFulfilledInShopify(r) }));
  const fulfilled = view.filter((r) => r.fulfilled);
  const withoutNumber = fulfilled.filter((r) => !r.hasNumber);
  const notRead = withoutNumber.filter((r) => !r.hasFacts || r.unreadable);
  // Невдала спроба накладної не створила: чинна накладна з її reference у кабінеті — «чужа», і вона має блокувати.
  const appMade = own.filter((s) => !isManualLink(s) && s.status !== "failed");
  const shopifyNumbers = await db
    .select({ n: orderExternalWaybills.numberNorm })
    .from(orderExternalWaybills)
    .innerJoin(orders, eq(orders.id, orderExternalWaybills.orderId))
    .where(and(eq(orderExternalWaybills.source, "shopify_fulfillment"), gte(orders.placedAt, since)))
    .limit(MATCH_ORDER_LIMIT);
  return {
    input: {
      waybills,
      orders: rows.map((r) => ({
        id: r.id,
        orderNumber: r.orderNumber,
        shopifyOrderId: r.shopifyOrderId,
        country: r.country,
        placedAt: r.placedAt?.toISOString() ?? null,
      })),
      external,
      shipments: own.map((s) => ({
        orderId: s.orderId,
        waybillNumber: s.waybillNumber,
        trackingNumber: s.trackingNumber,
        carrierReference: s.carrierReference,
        link: isManualLink(s) ? (s.status === "cancelled" ? "removed" : "active") : null,
      })),
    },
    orders: new Map(
      view.map((r) => [
        r.id,
        { id: r.id, orderNumber: r.orderNumber, country: r.country, fulfilled: r.fulfilled, needsWaybill: VALIDATABLE_STATUSES.includes(r.status) && !r.fulfilled },
      ]),
    ),
    appMade: {
      numbers: new Set(appMade.flatMap((s) => normalizedNumbers(s.waybillNumber, s.trackingNumber))),
      references: new Set(appMade.map((s) => s.carrierReference)),
    },
    shopifyNumbers: shopifyNumbers.map((r) => r.n),
    // Позначені unreadable Shopify вже не віддав (давні, без read_all_orders): просити їх щодня знову — даремні запити.
    unreadFulfilled: notRead
      .filter((r) => !r.hasFacts && r.shopifyOrderId !== null)
      .sort((a, b) => (b.placedAt?.getTime() ?? 0) - (a.placedAt?.getTime() ?? 0))
      .map((r) => r.shopifyOrderId!),
    meta: {
      orders: rows.length,
      fulfilled: fulfilled.length,
      fulfilledWithNumber: fulfilled.length - withoutNumber.length,
      fulfilledWithoutNumber: withoutNumber.length - notRead.length,
      fulfilledNotRead: notRead.length,
      capped,
    },
  };
}

/** Легкі рядки замовлень: без адрес, імен і сум. */
function selectOrders(db: DbOrTx, where: SQL, limit: number) {
  return db
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      shopifyOrderId: orders.shopifyOrderId,
      country: orders.shipCountryCode,
      placedAt: orders.placedAt,
      status: orders.status,
      fulfillmentStatus: orders.fulfillmentStatus,
      shopifyShippableFulfilled: orders.shopifyShippableFulfilled,
      // Факти Shopify (а з ними й номери відстеження) читає finance.sync_order; unreadable — Shopify замовлення не віддав.
      hasFacts: sql<boolean>`${orderShopifyFinance.orderId} is not null`,
      unreadable: sql<boolean>`coalesce(${flaggedUnreadable}, false)`,
      // Номер у Shopify: записав інший застосунок або передав цей (свій номер як зовнішній не записується).
      hasNumber: sql<boolean>`(exists (select 1 from ${orderExternalWaybills} w where w.order_id = ${orders.id} and w.source = 'shopify_fulfillment')
        or exists (select 1 from ${shipments} s where s.order_id = ${orders.id} and s.waybill_number is not null))`,
    })
    .from(orders)
    .leftJoin(orderShopifyFinance, eq(orderShopifyFinance.orderId, orders.id))
    .where(where)
    .orderBy(desc(orders.placedAt), desc(orders.id))
    .limit(limit);
}

// ------------------------------------------------------------------------------------------------ вікно кабінету

export interface CabinetPage {
  items: ListedShipment[];
  /** last_page відповіді; null — відповідь його не має. */
  lastPage: number | null;
  /** Скільки накладних у кабінеті за його власним лічильником; null / немає — відповідь його не має. */
  total?: number | null;
  /** Рядків у відповіді разом із тими, які не вдалося розібрати (немає — усі розібрано). */
  rows?: number;
}

export interface CabinetWindow {
  items: ListedShipment[];
  /** Прочитані сторінки. */
  pages: number[];
  /** Прочитано весь список. */
  complete: boolean;
  /** Не весь список: усі накладні, створені від цього моменту, прочитано; null — невідомо (або complete). */
  coveredSince: string | null;
}

const ts = (v: string | null) => (v ? Date.parse(v) : NaN);
const times = (p: CabinetPage) => p.items.map((i) => ts(i.createdAt)).filter((t) => !Number.isNaN(t));

function direction(p: CabinetPage): "asc" | "desc" | "flat" | "mixed" {
  const t = times(p);
  if (t.length < p.items.length) return "mixed"; // накладна без дати: порядок не доведено
  let up = false;
  let down = false;
  for (let i = 1; i < t.length; i++) {
    if (t[i]! > t[i - 1]!) up = true;
    if (t[i]! < t[i - 1]!) down = true;
  }
  return up && down ? "mixed" : up ? "asc" : down ? "desc" : "flat";
}

const range = (a: number, b: number) => Array.from({ length: Math.max(0, b - a + 1) }, (_, i) => a + i);

/**
 * Справжній кабінет (29.12.2026): список іде від найновішої, але не строго — накладні однієї партії переставлені на ≈ 10 годин,
 * а сторінка last_page порожня. Відхилення до CABINET_MAX_DISORDER_MS допускається, якщо відступити від найстарішої прочитаної
 * накладної на CABINET_DISORDER_MARGIN_MS; більший безлад — «прочитано від дати» не стверджується (накладна не створюється).
 */
export const CABINET_MAX_DISORDER_MS = 36 * 3_600_000;
export const CABINET_DISORDER_MARGIN_MS = 3 * 86_400_000;

/** Від якої дати прочитано суцільний шматок «майже впорядкованого» списку (сторінки підряд від найновішої); null — не доведено. */
function nearlySortedSince(pages: readonly CabinetPage[]): number | null {
  let oldest = Infinity;
  for (const item of pages.flatMap((p) => p.items)) {
    const t = ts(item.createdAt);
    if (Number.isNaN(t) || t - oldest > CABINET_MAX_DISORDER_MS) return null;
    oldest = Math.min(oldest, t);
  }
  if (pages.some((p) => (p.rows ?? p.items.length) > p.items.length)) return null;
  return Number.isFinite(oldest) ? oldest + CABINET_DISORDER_MARGIN_MS : null;
}

/**
 * Найновіша частина списку GET /shipments. Порядок не документовано, тож напрям визначається за датами першої й останньої
 * сторінок; «прочитано від дати X» стверджується лише поки сторінки справді впорядковані за створенням, інакше — тільки
 * повне читання. fetchPage(n) = null — сторінку прочитати не вдалося: повертається прочитане до неї.
 */
export async function readCabinetWindow(
  fetchPage: (page: number) => Promise<CabinetPage | null>,
  opts: { since: Date; pageSize: number; maxPages: number },
): Promise<CabinetWindow> {
  const read = new Map<number, CabinetPage>();
  const get = async (n: number) => {
    const p = await fetchPage(n);
    if (p) read.set(n, p);
    return p;
  };
  /**
   * «Прочитано весь список»: кожен рядок розібрано, і їх не менше, ніж каже лічильник кабінету (пара бракує, якщо накладну
   * видалили між запитами сторінок). Порожньо без лічильника — не доказ.
   */
  const wholeList = () => {
    const pages = [...read.values()];
    const rows = pages.reduce((n, p) => n + (p.rows ?? p.items.length), 0);
    if (pages.some((p) => (p.rows ?? p.items.length) > p.items.length)) return false;
    const total = read.get(1)?.total ?? null;
    if (total === null) return rows > 0;
    return rows === 0 ? total === 0 : rows >= total - Math.max(2, Math.floor(total / 50));
  };
  const done = (last: boolean, oldest: number | null): CabinetWindow => {
    const complete = last && wholeList();
    const byKey = new Map<string, ListedShipment>();
    // Та сама накладна на двох сторінках (список зсунувся між запитами) — один раз.
    for (const [n, p] of read) p.items.forEach((it, i) => byKey.set(it.id ?? it.number ?? `${n}:${i}`, it));
    return {
      items: [...byKey.values()],
      pages: [...read.keys()],
      complete,
      // +1 мс: накладна з тією самою датою могла лишитися на непрочитаній сторінці.
      coveredSince: complete || oldest === null || !Number.isFinite(oldest) ? null : new Date(oldest + 1).toISOString(),
    };
  };

  const first = await get(1);
  if (!first) return done(false, null);
  // Лічильника сторінок немає: лише неповна сторінка доводить, що це весь список.
  if (first.lastPage === null) return done(first.items.length < opts.pageSize, null);
  const last = first.lastPage;
  if (last <= 1) return done(true, null);
  const tail = await get(last);
  if (!tail) return done(false, null);

  const newest = (p: CabinetPage) => Math.max(...times(p), -Infinity);
  const isDesc = newest(first) >= newest(tail);
  const wanted = isDesc ? "desc" : "asc";
  const ordered = (p: CabinetPage) => direction(p) === "flat" || direction(p) === wanted;
  // Суцільний шматок від найновішого кінця: його найстаріша дата — те, що прочитано напевно.
  let sorted = ordered(first) && ordered(tail);
  let oldest = Math.min(...times(isDesc ? first : tail), Infinity);
  const rest = range(2, last - 1);
  // Не строго впорядкований список: лише спадання (так відповідає справжній кабінет), лише сторінки підряд від першої.
  const run = [first];
  const covered = () => (sorted ? oldest : isDesc ? nearlySortedSince(run) : null);
  for (const n of isDesc ? rest : rest.reverse()) {
    const reached = covered();
    if (reached !== null && reached < opts.since.getTime()) return done(false, reached);
    if (read.size >= opts.maxPages) return done(false, reached);
    const p = await get(n);
    if (!p) return done(false, reached);
    run.push(p);
    if (!ordered(p) || newest(p) > oldest) sorted = false; // не за датою створення: рахується лише повне читання
    oldest = Math.min(oldest, ...times(p));
  }
  return done(true, null);
}
