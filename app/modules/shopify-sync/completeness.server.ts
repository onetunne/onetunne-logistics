/**
 * «Чи всі оплачені замовлення Shopify є в застосунку»: перевірка поіменно (за id) з автоматичним дозавантаженням.
 *
 * Навіщо: webhook може не дійти (shopify.dev, apps/build/webhooks: «Webhook delivery isn't always guaranteed … use
 * reconciliation jobs to periodically fetch data from Shopify»), завдання синхронізації — вичерпати спроби, а порівняння
 * самих кількостей не каже, ЯКОГО замовлення бракує. Тут обидві сторони — один і той самий перелік Shopify: «оплачено N, з
 * них у застосунку N − бракує», тож ні часовий пояс, ні правила дат різниці не створюють.
 *
 * - Лише читання Shopify. Пропущене замовлення завантажує звичайне завдання shopify.sync_order — той самий шлях, що й
 *   webhook; іншого способу запису замовлень немає, і нічого не видаляється.
 * - Замовлення, оформлені до початку імпорту, який вибрав власник, лише рахуються (ordersImportStart).
 * - Ланцюжок: раз на добу; раніше — коли замовлення чи сторінка імпорту остаточно не завантажились, коли Shopify втратив
 *   підписки на webhooks або порівняння на сторінці знайшло пропущені (requestOrdersCheck).
 * - Результат — службовий стан state.orders_check (кількості й до ORDERS_CHECK_LIST_LIMIT номерів замовлень). У журнал і
 *   аудит — лише кількості.
 */
import { and, desc, eq, gt, gte, inArray, isNotNull, lte, notExists, sql } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { jobs, orders, shopInstallations } from "~/db/schema";
import type { AdminGraphql } from "~/integrations/shopify/admin-client.server";
import {
  ordersCreatedSinceQuery,
  ORDERS_INDEX_PAGE_SIZE,
  ORDERS_INDEX_QUERY,
  SHOP_OVERVIEW_QUERY,
  type GqlOrderIndexNode,
  type GqlOrdersIndex,
  type GqlShopOverview,
} from "~/integrations/shopify/store-graphql";
import { DomainError } from "~/lib/errors";
import { logger } from "~/lib/logger.server";
import { writeAudit } from "~/modules/audit/audit.server";
import { enqueueJob, JOB_SUPERSEDED_ERROR_PREFIX } from "~/modules/jobs/queue.server";
import { readAppState, writeAppState, type AppStateSlot } from "~/modules/settings/app-state.server";
import { businessDate, parseIsoDate } from "~/modules/warehouse/dates";
import type { ServiceContext } from "~/server/types";
import { ORDERS_DEFAULT_READ_WINDOW_MS } from "./fulfillment-refresh.server";
import { JOB, orderSyncDedupeKey } from "./jobs";
import { isPaid } from "./mappers";
import { boundShop, COMPARED_FINANCIAL_STATUSES, comparisonTimeZone, readsAllOrders } from "./store-binding.server";
import { currentShop } from "./sync.server";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

export const ORDERS_CHECK_DEDUPE_KEY = "orders-check:scheduled";
/** Як часто перевіряти. */
export const ORDERS_CHECK_INTERVAL_MS = DAY_MS;
/** Перша перевірка після старту сервера (якщо в черзі ще немає запланованої). */
export const ORDERS_CHECK_FIRST_DELAY_MS = 15 * 60_000;
/** Замовлення або сторінка імпорту остаточно не завантажились → перевірка через стільки часу. */
export const ORDERS_CHECK_AFTER_FAILURE_MS = 60_000;
/** Пропущені поставлено на завантаження → ще одна перевірка, коли всі повтори вже завершаться (≈ 19 хв для 100 замовлень). */
export const ORDERS_CHECK_FOLLOW_UP_MS = 20 * 60_000;
/** Іде імпорт: ще не імпортоване — не пропущене, тож перевірка чекає. */
export const ORDERS_CHECK_IMPORT_WAIT_MS = 30 * 60_000;
/** Сторінок переліку за раз (≤ 5 000 замовлень); більше — перевірено найновіші, `complete: false`. */
export const ORDERS_CHECK_MAX_PAGES = 20;
/** Скільки номерів замовлень зберігає результат. */
export const ORDERS_CHECK_LIST_LIMIT = 50;
/** Завантажень за одну перевірку (решту візьме наступна — ORDERS_CHECK_FOLLOW_UP_MS). */
export const ORDERS_CHECK_MAX_IMPORTS = 100;
/** За скільки днів показується «застосунок сам дозавантажив» (стільки ж черга зберігає завершені завдання). */
export const ORDERS_RECOVERED_DAYS = 30;

/** Пауза між завантаженнями однієї перевірки — у межах бюджету балів Admin API. */
const IMPORT_SPACING_MS = 2_000;
/** Невиконане замовлення, оформлене не раніше, — як нове (перевірка даних, сповіщення); старіше — як історія. */
const LIVE_IMPORT_DAYS = 14;
/** Повторне завантаження замовлення, яке вже не вдавалося: звичайні 6 спроб вичерпано, тож лише дві. */
const RETRY_ATTEMPTS = 2;
const DB_CHUNK = 500;

// ---------------------------------------------------------------------------
// Перевірка
// ---------------------------------------------------------------------------

function zoneOffsetMs(at: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(at));
  const get = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second")) - Math.floor(at / 1000) * 1000;
}

/** 00:00 дня YYYY-MM-DD у часовому поясі магазину як момент UTC (з урахуванням переходу на літній / зимовий час). */
export function zonedDayStart(date: string, timeZone: string): Date {
  const wall = Date.parse(`${date}T00:00:00Z`);
  // Другий крок — зсув уже знайденого моменту: у день переведення годинника він інший, ніж о 00:00 UTC.
  const guess = wall - zoneOffsetMs(wall, timeZone);
  return new Date(wall - zoneOffsetMs(guess, timeZone));
}

/**
 * Чому оплаченого замовлення немає в застосунку: чекає в черзі; завантаження не вдалося; під час останнього читання ще не
 * було оплачене (webhook про оплату не дійшов); застосунок узагалі про нього не чув.
 */
export type MissingReason = "queued" | "failed" | "was_unpaid" | "never_received";

export interface MissingOrder {
  gid: string;
  name: string;
  createdAt: string;
  financialStatus: string;
  fulfillmentStatus: string | null;
  reason: MissingReason;
  /** Технічна причина останньої невдачі (jobs.last_error — без персональних даних). */
  error: string | null;
}

export interface OrdersCheck {
  at: string;
  /** Перевірено замовлення від цієї дати (00:00 за часом магазину); from — той самий момент у UTC. */
  since: string;
  from: string;
  timeZone: string;
  /** false — замовлень більше, ніж читається за раз: перевірено лише найновіші. */
  complete: boolean;
  shopify: { total: number; paid: number; unpaid: number; cancelled: number; test: number };
  /** Скільки з оплачених у Shopify є в застосунку (= paid − missingCount). */
  inApp: number;
  missingCount: number;
  /** Пропущені від початку імпорту (≤ ORDERS_CHECK_LIST_LIMIT; спершу ті, що не завантажились). */
  missing: MissingOrder[];
  /** Із missingCount — оформлені до початку імпорту: самі не завантажуються. */
  beforeImportCount: number;
  /** Є в застосунку, але Shopify їх уже не повертає (видалені там). Лише для довідки: нічого не видаляється. */
  extraCount: number;
  extra: string[];
  /** Збережені, але зі старішими даними, ніж у Shopify (їх перечитує звірка фінансів). */
  behind: number;
  /** Поставлено на завантаження цією перевіркою; requeuedNew — з них ті, яких застосунок ще не пробував завантажити. */
  requeued: number;
  requeuedNew: number;
}

export interface CheckOrdersInput {
  shop: string;
  /** Від якої дати перевіряти (YYYY-MM-DD). */
  since: string;
  timeZone: string;
  now: Date;
  /** Пропущені, оформлені від цього моменту, ставляться на завантаження; null — лише звіт. */
  importFrom: Date | null;
  /** Лише порахувати (кнопка «Порівняти з Shopify»), навіть коли importFrom відомий. */
  reportOnly?: boolean;
  /** Чи віддає Shopify замовлення, старші за 60 днів (read_all_orders). */
  readAllOrders?: boolean;
}

/** Порядок показу: спершу те, з чим застосунок сам не впорався. Завантаження — у зворотному порядку. */
const REASON_ORDER: readonly MissingReason[] = ["failed", "was_unpaid", "never_received", "queued"];

function chunksOf<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += DB_CHUNK) out.push(items.slice(i, i + DB_CHUNK));
  return out;
}

async function readOrdersIndex(admin: AdminGraphql, from: Date): Promise<{ nodes: GqlOrderIndexNode[]; complete: boolean }> {
  const byGid = new Map<string, GqlOrderIndexNode>();
  const query = ordersCreatedSinceQuery(from);
  let after: string | null = null;
  let complete = false;
  for (let page = 0; page < ORDERS_CHECK_MAX_PAGES && !complete; page++) {
    const data: GqlOrdersIndex = await admin<GqlOrdersIndex>(ORDERS_INDEX_QUERY, { first: ORDERS_INDEX_PAGE_SIZE, after, query });
    for (const n of data.orders.nodes) byGid.set(n.id, n);
    const { hasNextPage, endCursor } = data.orders.pageInfo;
    complete = !hasNextPage;
    if (!endCursor) break;
    after = endCursor;
  }
  return { nodes: [...byGid.values()], complete };
}

/** Які з цих замовлень збережено (GID → коли їх востаннє змінював Shopify). */
async function storedOrders(db: DbOrTx, gids: readonly string[]): Promise<Map<string, Date | null>> {
  const out = new Map<string, Date | null>();
  for (const part of chunksOf(gids)) {
    const rows = await db.select({ gid: orders.shopifyOrderId, at: orders.shopifyUpdatedAt }).from(orders).where(inArray(orders.shopifyOrderId, part));
    for (const r of rows) if (r.gid) out.set(r.gid, r.at);
  }
  return out;
}

/** Що черга знає про ці замовлення: чекає (хоч одне завдання) або чим закінчилося останнє. Немає запису — завдань не було. */
async function syncAttempts(db: DbOrTx, gids: readonly string[]): Promise<Map<string, { reason: MissingReason; error: string | null }>> {
  const out = new Map<string, { reason: MissingReason; error: string | null }>();
  for (const part of chunksOf(gids)) {
    const gidOf = new Map(part.map((gid) => [orderSyncDedupeKey(gid), gid]));
    const rows = await db
      .select({ key: jobs.dedupeKey, status: jobs.status, error: jobs.lastError })
      .from(jobs)
      .where(and(eq(jobs.type, JOB.syncOrder), inArray(jobs.dedupeKey, [...gidOf.keys()])))
      .orderBy(desc(jobs.updatedAt));
    for (const r of rows) {
      const gid = r.key ? gidOf.get(r.key) : undefined;
      if (!gid) continue;
      if (r.status === "queued" || r.status === "running") out.set(gid, { reason: "queued", error: null });
      else if (out.has(gid)) continue;
      else if (r.status === "succeeded") out.set(gid, { reason: "was_unpaid", error: null });
      else out.set(gid, { reason: "failed", error: (r.error ?? "").replace(JOB_SUPERSEDED_ERROR_PREFIX, "").slice(0, 200) || null });
    }
  }
  return out;
}

/**
 * Замовлення застосунку, яких немає в переліку Shopify. Крайні випадки пропускаються, щоб не назвати «видаленим» наявне:
 * щойно оформлене (перелік прочитано раніше) і оформлене в перший день вікна (Shopify шукає за часом створення, а
 * застосунок зберігає час оформлення). Без read_all_orders Shopify старіших за 60 днів не віддає взагалі.
 */
async function ordersOnlyInApp(db: DbOrTx, seen: ReadonlyMap<string, unknown>, from: Date, now: Date, readAllOrders: boolean): Promise<string[]> {
  const readableFrom = readAllOrders ? 0 : now.getTime() - ORDERS_DEFAULT_READ_WINDOW_MS;
  const rows = await db
    .select({ gid: orders.shopifyOrderId, number: orders.orderNumber })
    .from(orders)
    .where(
      and(
        eq(orders.source, "shopify"),
        isNotNull(orders.shopifyOrderId),
        inArray(orders.financialStatus, [...COMPARED_FINANCIAL_STATUSES]),
        gte(orders.placedAt, new Date(Math.max(from.getTime(), readableFrom) + DAY_MS)),
        lte(orders.placedAt, new Date(now.getTime() - HOUR_MS)),
      ),
    )
    .orderBy(desc(orders.placedAt));
  return rows.filter((r) => !seen.has(r.gid!)).map((r) => r.number);
}

/**
 * Ставить пропущені замовлення в чергу. Спершу ті, яких застосунок ще не пробував завантажити: замовлення, що не
 * завантажуються щодня, не мають забирати місце в межі ORDERS_CHECK_MAX_IMPORTS.
 */
async function queueImports(
  db: DbOrTx,
  shop: string,
  missing: ReadonlyArray<{ node: GqlOrderIndexNode; reason: MissingReason }>,
  now: Date,
): Promise<{ all: number; fresh: number }> {
  const queue = missing
    .filter((m) => m.reason !== "queued")
    .sort((a, b) => REASON_ORDER.indexOf(b.reason) - REASON_ORDER.indexOf(a.reason))
    .slice(0, ORDERS_CHECK_MAX_IMPORTS);
  const liveSince = now.getTime() - LIVE_IMPORT_DAYS * DAY_MS;
  const out = { all: 0, fresh: 0 };
  for (const { node, reason } of queue) {
    const dedupeKey = orderSyncDedupeKey(node.id);
    const mode = node.displayFulfillmentStatus !== "FULFILLED" && Date.parse(node.createdAt) >= liveSince ? "live" : "import";
    const queued = await enqueueJob(
      db,
      JOB.syncOrder,
      // check — момент перевірки: за ним видно, що саме дозавантажила вона, і збій такого завдання нової не викликає.
      { shop, orderGid: node.id, mode, check: now.toISOString() },
      { dedupeKey, runAt: new Date(now.getTime() + out.all * IMPORT_SPACING_MS), ...(reason === "failed" ? { maxAttempts: RETRY_ATTEMPTS } : {}) },
    );
    if (!queued) continue;
    out.all++;
    if (reason === "never_received") out.fresh++;
    // Як кнопка «Повторити»: стара невдача більше не рахується «не виконано» — її замінила нова спроба.
    if (reason === "failed") {
      await db
        .update(jobs)
        .set({ status: "failed", updatedAt: now })
        .where(and(eq(jobs.type, JOB.syncOrder), eq(jobs.dedupeKey, dedupeKey), eq(jobs.status, "dead")));
    }
  }
  return out;
}

/** Звіряє перелік замовлень Shopify від дати `since` із застосунком; пропущені ставить на завантаження (importFrom). */
export async function checkOrders(db: DbOrTx, admin: AdminGraphql, input: CheckOrdersInput): Promise<OrdersCheck> {
  const since = parseIsoDate(input.since);
  if (!since) throw new DomainError("shopify.invalidDate", 400);
  const { now, importFrom } = input;
  const from = zonedDayStart(since, input.timeZone);
  const { nodes, complete } = await readOrdersIndex(admin, from);
  const paid = nodes.filter(isPaid);
  const stored = await storedOrders(db, nodes.map((n) => n.id));

  const absent = paid.filter((n) => !stored.has(n.id));
  const attempts = await syncAttempts(db, absent.map((n) => n.id));
  const missing = absent
    .filter((n) => !importFrom || Date.parse(n.createdAt) >= importFrom.getTime())
    .map((node) => ({ node, ...(attempts.get(node.id) ?? { reason: "never_received" as const, error: null }) }));
  const queued = importFrom && !input.reportOnly ? await queueImports(db, input.shop, missing, now) : { all: 0, fresh: 0 };

  const extra = complete ? await ordersOnlyInApp(db, new Map(nodes.map((n) => [n.id, n])), from, now, input.readAllOrders ?? false) : [];
  const behind = nodes.filter((n) => stored.has(n.id) && (stored.get(n.id)?.getTime() ?? 0) < Date.parse(n.updatedAt)).length;
  return {
    at: now.toISOString(),
    since,
    from: from.toISOString(),
    timeZone: input.timeZone,
    complete,
    shopify: {
      total: nodes.length,
      paid: paid.length,
      unpaid: nodes.length - paid.length,
      cancelled: nodes.filter((n) => n.cancelledAt).length,
      test: nodes.filter((n) => n.test).length,
    },
    inApp: paid.length - absent.length,
    missingCount: absent.length,
    missing: [...missing]
      .sort((a, b) => REASON_ORDER.indexOf(a.reason) - REASON_ORDER.indexOf(b.reason))
      .slice(0, ORDERS_CHECK_LIST_LIMIT)
      .map(({ node, reason, error }) => ({
        gid: node.id,
        name: node.name,
        createdAt: node.createdAt,
        financialStatus: (node.displayFinancialStatus ?? "").toLowerCase(),
        fulfillmentStatus: node.displayFulfillmentStatus?.toLowerCase() ?? null,
        reason,
        error,
      })),
    beforeImportCount: absent.length - missing.length,
    extraCount: extra.length,
    extra: extra.slice(0, ORDERS_CHECK_LIST_LIMIT),
    behind,
    requeued: queued.all,
    requeuedNew: queued.fresh,
  };
}

// ---------------------------------------------------------------------------
// Збережений результат
// ---------------------------------------------------------------------------

/** Версія форми збереженого результату: зміна OrdersCheck → нова версія (старий запис не читається). */
const ORDERS_CHECK_FORMAT = 1;

interface StoredCheck {
  check: OrdersCheck;
  /** Початок імпорту, який вибрав власник (ordersImportStart); null — імпорту ще не було. */
  importSince: string | null;
}

async function slotOf(db: DbOrTx): Promise<AppStateSlot> {
  return { key: "state.orders_check", format: ORDERS_CHECK_FORMAT, shop: await boundShop(db) };
}

/** Результат останньої автоматичної перевірки (null — для цього магазину ще не було). */
export async function loadOrdersCheck(db: DbOrTx): Promise<OrdersCheck | null> {
  return (await readAppState<StoredCheck>(db, await slotOf(db)))?.data.check ?? null;
}

export interface ImportStart {
  /** YYYY-MM-DD. */
  since: string;
  /** Дату вибрав власник; false — імпорту не було, тож від дня встановлення застосунку. */
  chosen: boolean;
}

/**
 * Від якої дати застосунок веде замовлення: найраніша дата імпорту, яку вибрав власник. Саме найраніша — повторний імпорт
 * «за останні 60 днів» не означає, що старіші замовлення більше не потрібні. null — застосунок не встановлено.
 */
export async function ordersImportStart(db: DbOrTx): Promise<ImportStart | null> {
  const install = await currentShop(db);
  if (!install) return null;
  const saved = await readAppState<StoredCheck>(db, await slotOf(db));
  const [first] = [install.importState?.since, saved?.data.importSince]
    .map((v) => parseIsoDate(typeof v === "string" ? v : null))
    .filter((v): v is string => v !== null)
    .sort();
  return first ? { since: first, chosen: true } : { since: businessDate(install.installedAt), chosen: false };
}

export interface OrdersCheckStatus {
  /** Остання автоматична перевірка; null — ще не було. */
  check: OrdersCheck | null;
  nextAt: string | null;
  /** Із замовлень, яких бракувало під час перевірки: уже завантажено… */
  imported: number;
  /** …чекають у черзі… */
  pending: number;
  /** …не вдалося завантажити (наступна перевірка спробує знову). */
  failed: Array<{ name: string; error: string | null }>;
  /** Досі бракує (без оформлених до початку імпорту). */
  outstanding: number;
  /** Що перевірки дозавантажили самі за останні `days` днів (names — від останніх, ≤ ORDERS_CHECK_LIST_LIMIT). */
  recovered: { days: number; count: number; names: string[] };
}

const CHECK_OF_JOB = sql<string | null>`${jobs.payload}->>'check'`;
const GID_OF_JOB = sql<string>`${jobs.payload}->>'orderGid'`;

/**
 * Остання перевірка разом із тим, що сталося після неї: завантаження йде у фоні, тож збережене «бракує 2» за кілька хвилин
 * уже неправда. Лише читання бази.
 */
export async function loadOrdersCheckStatus(db: DbOrTx, now: Date = new Date()): Promise<OrdersCheckStatus> {
  const check = await loadOrdersCheck(db);
  const [next] = await db
    .select({ at: jobs.runAt })
    .from(jobs)
    .where(and(eq(jobs.dedupeKey, ORDERS_CHECK_DEDUPE_KEY), eq(jobs.status, "queued")))
    .limit(1);
  const recovered = await db
    .select({ name: orders.orderNumber })
    .from(jobs)
    .innerJoin(orders, eq(orders.shopifyOrderId, GID_OF_JOB))
    .where(
      and(
        eq(jobs.type, JOB.syncOrder),
        eq(jobs.status, "succeeded"),
        isNotNull(CHECK_OF_JOB),
        gte(jobs.updatedAt, new Date(now.getTime() - ORDERS_RECOVERED_DAYS * DAY_MS)),
      ),
    )
    .groupBy(orders.id, orders.orderNumber)
    .orderBy(desc(sql`max(${jobs.updatedAt})`));
  const status: OrdersCheckStatus = {
    check,
    nextAt: next?.at.toISOString() ?? null,
    imported: 0,
    pending: 0,
    failed: [],
    outstanding: 0,
    recovered: { days: ORDERS_RECOVERED_DAYS, count: recovered.length, names: recovered.slice(0, ORDERS_CHECK_LIST_LIMIT).map((r) => r.name) },
  };
  const wanted = check ? check.missingCount - check.beforeImportCount : 0;
  if (!check || wanted <= 0) return status;
  // Перелік перевірки обмежений, а завантажень може бути більше: решту видно із завдань, які вона поставила.
  const queuedByCheck = await db.select({ gid: GID_OF_JOB }).from(jobs).where(and(eq(jobs.type, JOB.syncOrder), eq(CHECK_OF_JOB, check.at)));
  const gids = [...new Set([...check.missing.map((m) => m.gid), ...queuedByCheck.map((r) => r.gid)])];
  const stored = await storedOrders(db, gids);
  const attempts = await syncAttempts(db, gids.filter((gid) => !stored.has(gid)));
  status.imported = stored.size;
  status.pending = [...attempts.values()].filter((a) => a.reason === "queued").length;
  status.outstanding = Math.max(0, wanted - stored.size);
  status.failed = check.missing.flatMap((m) => {
    const attempt = attempts.get(m.gid);
    return attempt?.reason === "failed" ? [{ name: m.name, error: attempt.error }] : [];
  });
  return status;
}

// ---------------------------------------------------------------------------
// Ланцюжок і обробник
// ---------------------------------------------------------------------------

/** Наступна планова перевірка (одне очікуване завдання; уже заплановане не переноситься). */
export function scheduleOrdersCheck(db: DbOrTx, opts: { now?: Date; delayMs?: number } = {}): Promise<boolean> {
  const now = opts.now ?? new Date();
  return enqueueJob(db, JOB.ordersCheck, {}, {
    dedupeKey: ORDERS_CHECK_DEDUPE_KEY,
    maxAttempts: 3,
    runAt: new Date(now.getTime() + (opts.delayMs ?? ORDERS_CHECK_INTERVAL_MS)),
  });
}

/** Позачергова перевірка: заплановану переносить ближче (за розкладом вона могла б бути аж завтра), ніколи не відкладає. */
export async function requestOrdersCheck(db: DbOrTx, opts: { now?: Date; delayMs?: number } = {}): Promise<void> {
  const now = opts.now ?? new Date();
  const delayMs = opts.delayMs ?? 0;
  if (await scheduleOrdersCheck(db, { now, delayMs })) return;
  const runAt = new Date(now.getTime() + delayMs);
  await db
    .update(jobs)
    .set({ runAt, updatedAt: now })
    .where(and(eq(jobs.dedupeKey, ORDERS_CHECK_DEDUPE_KEY), eq(jobs.status, "queued"), gt(jobs.runAt, runAt)));
}

/** Сторінка імпорту чекає або виконується: імпорт ще триває. */
const activeImportPage = and(eq(jobs.type, JOB.importOrdersPage), inArray(jobs.status, ["queued", "running"]));

async function importInProgress(db: DbOrTx): Promise<boolean> {
  return (await db.select({ id: jobs.id }).from(jobs).where(activeImportPage).limit(1)).length > 0;
}

/**
 * Обірваний імпорт: його сторінка більше не повториться, а стан лишався «виконується» назавжди. Змінюється лише стан, для
 * якого в черзі справді нічого немає; решту замовлень завантажить перевірка.
 */
export async function settleBrokenImport(db: DbOrTx, now: Date): Promise<boolean> {
  const failed = JSON.stringify({ status: "failed", updatedAt: now.toISOString() });
  const rows = await db
    .update(shopInstallations)
    .set({ importState: sql`${shopInstallations.importState} || ${failed}::jsonb`, updatedAt: now })
    .where(
      and(
        sql`${shopInstallations.importState}->>'status' in ('queued', 'running')`,
        notExists(db.select({ id: jobs.id }).from(jobs).where(activeImportPage)),
      ),
    )
    .returning({ shop: shopInstallations.shop });
  if (rows.length > 0) logger.warn("shopify.orders_import_broken");
  return rows.length > 0;
}

/**
 * Обробник shopify.orders_check. Спершу планує наступну перевірку: збій цієї ланцюжка не обриває. Вікно — завжди від
 * початку імпорту: старе пропущене замовлення інакше не знайшла б жодна перевірка. null — перевіряти нічого (демо,
 * застосунок не встановлено) або ще йде імпорт.
 */
export async function runOrdersCheck(ctx: ServiceContext, adminFor: (shop: string) => Promise<AdminGraphql>): Promise<OrdersCheck | null> {
  if (ctx.mode === "demo") return null;
  const { db } = ctx;
  const now = ctx.now();
  await scheduleOrdersCheck(db, { now });
  const install = await currentShop(db);
  const start = await ordersImportStart(db);
  if (!install || !start) return null;
  if (await importInProgress(db)) {
    await requestOrdersCheck(db, { now, delayMs: ORDERS_CHECK_IMPORT_WAIT_MS });
    return null;
  }
  await settleBrokenImport(db, now);

  const admin = await adminFor(install.shop);
  const overview = await admin<GqlShopOverview>(SHOP_OVERVIEW_QUERY);
  const timeZone = comparisonTimeZone(overview.shop.ianaTimezone);
  const check = await checkOrders(db, admin, {
    shop: install.shop,
    since: start.since,
    timeZone,
    now,
    importFrom: zonedDayStart(start.since, timeZone),
    readAllOrders: readsAllOrders(overview, install.scopes),
  });
  const data: StoredCheck = { check, importSince: start.chosen ? start.since : null };
  await writeAppState(db, await slotOf(db), data, { now, actorId: ctx.actor.id });
  const counts = {
    complete: check.complete,
    paid: check.shopify.paid,
    missing: check.missingCount,
    queued: check.requeued,
    extra: check.extraCount,
    behind: check.behind,
  };
  logger.info("shopify.orders_check", counts);
  if (check.missingCount > 0) await writeAudit(db, ctx.actor, "shopify.orders_check", { type: "shop", id: install.shop }, counts, { at: now });
  // Повторна — щоб завантажити решту понад межу й показати власнику остаточний результат. Не нескінченно: після спроби
  // замовлення вже не «нове» (або збережене, або з відомою причиною).
  if (check.requeuedNew > 0) await requestOrdersCheck(db, { now, delayMs: ORDERS_CHECK_FOLLOW_UP_MS });
  return check;
}
