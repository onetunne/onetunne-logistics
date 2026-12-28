/**
 * «Звірка з накладними Nova Post» (власник, ЛИШЕ читання Nova Post):
 * - читає до NOVA_POST_REVIEW_MAX_PAGES сторінок GET /shipments кабінету (перша й найновіші, порядок у документації не
 *   вказано) і відстеження до NOVA_POST_TRACKING_BATCH найновіших номерів (GET /shipments/tracking);
 * - НІКОЛИ не створює, не змінює й не видаляє відправлення (адаптер — allowShipmentCreation: false; лише GET);
 * - з відповідей бере тільки поля без персональних даних одержувача (shipment-list.ts); у журнал і аудит — лише кількості;
 * - звіряє з налаштуваннями й товарами (чиста функція nova-post-review.ts) і повертає план заповнення порожніх полів;
 * - застосування плану — окрема дія власника (applyNovaPostReviewPlan): той самий імпорт налаштувань (розділ products),
 *   перед записом план ще раз звужується до полів, які досі порожні.
 */
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { orderLineItems, orders, packagingMaterials, products, productVariants, shipments } from "~/db/schema";
import { ForbiddenError, requirePermission, type Actor } from "~/domain/permissions";
import { getEnv } from "~/lib/env.server";
import { logger } from "~/lib/logger.server";
import { writeAudit } from "~/modules/audit/audit.server";
import { VALIDATABLE_STATUSES } from "~/modules/orders/workflow.server";
import { effectiveVariant } from "~/modules/products/customs-overrides";
import { isOrganizationSender } from "~/modules/settings/schema";
import { loadSettings, updateSetting } from "~/modules/settings/settings.server";
import { BOX_KINDS } from "~/modules/packaging/box-selection";
import { importSettingsFile, SETTINGS_FILE_FORMAT, SETTINGS_FILE_VERSION, type TransferImportResult } from "~/modules/settings/transfer.server";
import { SETTINGS_FILE_MAX_PRODUCTS } from "~/modules/settings/transfer-products.server";
import { ACTIVE_SHIPMENT_STATUSES } from "~/modules/shipments/waybill.server";
import { CarrierError, type TrackingSnapshot } from "~/integrations/carriers/types";
import { NovaPostAdapter, NOVA_POST_TRACKING_BATCH } from "~/integrations/carriers/nova-post/adapter.server";
import { NovaPostClient, NOVA_POST_ENDPOINTS, type FetchLike } from "~/integrations/carriers/nova-post/client.server";
import { NOVA_POST_CODE, novaPostExportReason, novaPostInvoiceType } from "~/integrations/carriers/nova-post/mapping";
import { readListedShipmentsPage, type ListedShipment } from "~/integrations/carriers/nova-post/shipment-list";
import { NOVA_POST_DOCUMENTED_TRACKING_CODES } from "~/integrations/carriers/nova-post/tracking-codes";
import type { ServiceContext } from "~/server/types";
import {
  analyzeNovaPostWaybills,
  clientOrderTokens,
  REVIEW_AUTO_FILL_FIELDS,
  REVIEW_SENDER_APPLY_KEYS,
  type NovaPostWaybillReview,
  type ReviewSenderApplyKey,
  type ReviewCount,
  type ReviewOrder,
  type ReviewPlanRow,
  type ReviewVariant,
  valueShape,
} from "./nova-post-review";

/** Розмір сторінки GET /shipments (документація: limit, за замовчуванням 15). */
export const NOVA_POST_REVIEW_PAGE_SIZE = 50;
/** Найбільше сторінок за одну звірку: перша + дві з найновішого кінця. */
export const NOVA_POST_REVIEW_MAX_PAGES = 3;

/** Скільки номерів у кожному пробному запиті, коли відстеження не повернуло жодного номера. */
export const NOVA_POST_REVIEW_PROBE_SIZE = 5;

/**
 * Пробні запити (лише GET) для з'ясування, чому відстеження не повернуло номерів:
 * FullTracking за номерами й за id, BasicTracking (історія) за номерами, список накладних за номерами і FullTracking
 * за номерами на ендпоінті «для всіх напрямків» (api.novapost.com — у документації методу відстеження вказано лише його;
 * JWT для нього — від того самого ендпоінта з тим самим ключем). Номери UA-накладних — 14 цифр, а схема відповіді
 * відстеження описує «4 літери + 10 цифр» (документація Nova Post), тому відповідь саме цієї проби вирішальна.
 */
export const REVIEW_PROBE_KINDS = ["tracking_numbers", "tracking_ids", "tracking_history", "list_numbers", "tracking_world"] as const;
export type ReviewProbeKind = (typeof REVIEW_PROBE_KINDS)[number];

export interface ReviewTrackingProbe {
  kind: ReviewProbeKind;
  /** HTTP-статус; null — запит не відбувся (мережа / таймаут). */
  status: number | null;
  requested: number;
  /** Скільки запитаних номерів є у відповіді (поля `number`). */
  found: number;
  /** Імена ключів верхнього рівня відповіді (без значень). */
  keys: string[];
  /** Формат номерів у відповіді (valueShape), без самих номерів. */
  shapes: ReviewCount[];
  /** Текст помилки без цифр (послідовності цифр → «#»). */
  error: string | null;
}

export interface ReviewTrackingTest {
  requested: number;
  returned: number;
  statuses: ReviewCount[];
  /** Коди статусів, яких немає в документованому переліку застосунку (tracking-codes.ts). */
  undocumented: string[];
  error: string | null;
  /** Формат запитаних номерів (valueShape). */
  requestedShapes: ReviewCount[];
  /** Пробні запити — лише коли відстеження не повернуло жодного номера без помилки. */
  probes: ReviewTrackingProbe[];
}

/** Замовлення в застосунку: кількість, період (placed_at) і формат номерів — для пояснення зіставлення з clientOrder. */
export interface ReviewAppOrders {
  total: number;
  from: string | null;
  to: string | null;
  shapes: ReviewCount[];
}

export type WaybillReviewOutcome =
  | { ok: false; reason: "not_configured" }
  | { ok: false; reason: "fetch_failed"; status: number | null; error: string }
  | {
      ok: true;
      review: NovaPostWaybillReview;
      fetch: { total: number | null; lastPage: number | null; pages: number[] };
      tracking: ReviewTrackingTest;
      appOrders: ReviewAppOrders;
      checkedAt: string;
    };

export interface WaybillReviewDeps {
  apiKey?: string;
  baseUrl?: string;
  fetch?: FetchLike;
}

function assertOwner(actor: Actor) {
  requirePermission(actor, "settings.manage");
  if (actor.role !== "owner") throw new ForbiddenError("settings.manage");
}

function errorText(e: unknown): string {
  return e instanceof CarrierError ? `${e.kind}: ${e.message}`.slice(0, 300) : "error";
}

function newest(items: readonly ListedShipment[]): string {
  return items.reduce((max, s) => (s.createdAt && s.createdAt > max ? s.createdAt : max), "");
}

type PageResult = { ok: true; page: ReturnType<typeof readListedShipmentsPage> } | { ok: false; status: number | null; error: string };

async function readPage(client: NovaPostClient, page: number): Promise<PageResult> {
  try {
    const res = await client.request<unknown>("GET", "/shipments", undefined, {
      query: { limit: String(NOVA_POST_REVIEW_PAGE_SIZE), page: String(page) },
    });
    if (res.status !== 200 || !res.body) return { ok: false, status: res.status, error: (res.errorText ?? "").slice(0, 300) };
    return { ok: true, page: readListedShipmentsPage(res.body) };
  } catch (e) {
    return { ok: false, status: null, error: errorText(e) };
  }
}

/** Сторінки кабінету: перша; якщо їх більше — остання й сусідня з найновішого кінця (порядок не документовано). */
async function readCabinet(client: NovaPostClient) {
  const first = await readPage(client, 1);
  if (!first.ok) return first;
  const pages = [1];
  const byKey = new Map<string, ListedShipment>();
  const add = (items: readonly ListedShipment[]) => {
    for (const s of items) byKey.set(s.id ?? s.number ?? `#${byKey.size}`, s);
  };
  add(first.page.items);
  const lastPage = first.page.lastPage;
  if (lastPage !== null && lastPage > 1) {
    const last = await readPage(client, lastPage);
    if (last.ok) {
      pages.push(lastPage);
      add(last.page.items);
      const lastIsNewer = newest(last.page.items) > newest(first.page.items);
      const next = lastIsNewer ? lastPage - 1 : 2;
      if (pages.length < NOVA_POST_REVIEW_MAX_PAGES && next > 1 && next < lastPage) {
        const extra = await readPage(client, next);
        if (extra.ok) {
          pages.push(next);
          add(extra.page.items);
        }
      }
    }
  }
  return { ok: true as const, shipments: [...byKey.values()], total: first.page.total, lastPage, pages };
}

function shapesOf(values: Iterable<string>, limit: number): ReviewCount[] {
  const m = new Map<string, number>();
  for (const v of values) m.set(valueShape(v), (m.get(valueShape(v)) ?? 0) + 1);
  return [...m.entries()]
    .map(([value, n]) => ({ value, n }))
    .sort((a, b) => b.n - a.n || a.value.localeCompare(b.value))
    .slice(0, limit);
}

const normWaybill = (v: string) => v.replace(/\s+/g, "").toUpperCase();
const SAFE_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;

/** Усі рядкові значення ключів `number` у відповіді (глибина ≤ 4, ≤ 2000 значень) — лише для підрахунку й форми. */
function numbersIn(body: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown, depth: number) => {
    if (out.length >= 2000 || depth > 4 || v === null || typeof v !== "object") return;
    if (Array.isArray(v)) {
      for (const x of v.slice(0, 500)) walk(x, depth + 1);
      return;
    }
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (k === "number" && typeof x === "string" && x.trim() !== "") out.push(x.trim().slice(0, 64));
      else walk(x, depth + 1);
    }
  };
  walk(body, 0);
  return out;
}

/** Текст без цифрових послідовностей (номери накладних, id) і не довший за 160 символів. */
const maskDigits = (v: string) => v.replace(/\d{3,}/g, "#").slice(0, 160);

/** Повідомлення з документованої форми помилки `{"errors": {"<поле>": "<текст>"}}` (лише рядки). */
function errorMessages(body: unknown): string | null {
  const errors = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>).errors : null;
  if (!errors || typeof errors !== "object") return null;
  const parts = (Array.isArray(errors) ? errors : Object.values(errors as Record<string, unknown>)).filter((v): v is string => typeof v === "string" && v.trim() !== "");
  return parts.length > 0 ? parts.slice(0, 3).join("; ") : null;
}

/** Один пробний GET: статус, скільки запитаних номерів знайдено, ключі й формат номерів відповіді — без значень. */
async function probe(
  client: NovaPostClient,
  kind: ReviewProbeKind,
  path: string,
  query: Record<string, string[]>,
  requestedNumbers: readonly string[],
): Promise<ReviewTrackingProbe> {
  const requested = Object.values(query)[0]?.length ?? 0;
  try {
    const res = await client.request<unknown>("GET", path, undefined, { query });
    const body = res.status === 200 ? res.body : null;
    const numbers = numbersIn(body);
    const wanted = new Set(requestedNumbers.map(normWaybill));
    const seen = new Set(numbers.map(normWaybill));
    return {
      kind,
      status: res.status,
      requested,
      found: [...wanted].filter((n) => seen.has(n)).length,
      keys: body && typeof body === "object" ? (Array.isArray(body) ? ["[]"] : Object.keys(body).filter((k) => SAFE_KEY_RE.test(k)).slice(0, 12)) : [],
      shapes: shapesOf(new Set(numbers), 3),
      error: res.status === 200 ? null : maskDigits(errorMessages(res.errorBody) ?? res.errorText ?? "") || null,
    };
  } catch (e) {
    return { kind, status: null, requested, found: 0, keys: [], shapes: [], error: maskDigits(errorText(e)) };
  }
}

/** Пробні запити, коли відстеження не повернуло жодного номера: ≤ NOVA_POST_REVIEW_PROBE_SIZE найновіших. Лише GET. */
async function trackingProbes(
  client: NovaPostClient,
  sample: readonly ListedShipment[],
  worldClient: NovaPostClient | null,
): Promise<ReviewTrackingProbe[]> {
  const picked = sample.slice(0, NOVA_POST_REVIEW_PROBE_SIZE);
  const numbers = picked.map((s) => s.number!).filter(Boolean);
  const ids = picked.map((s) => s.id).filter((id): id is string => id !== null && /^\d{1,20}$/.test(id));
  const out: ReviewTrackingProbe[] = [];
  out.push(await probe(client, "tracking_numbers", "/shipments/tracking", { "numbers[]": numbers }, numbers));
  if (ids.length > 0) out.push(await probe(client, "tracking_ids", "/shipments/tracking", { "ids[]": ids }, numbers));
  out.push(await probe(client, "tracking_history", "/shipments/tracking/history", { "numbers[]": numbers }, numbers));
  out.push(await probe(client, "list_numbers", "/shipments", { "numbers[]": numbers }, numbers));
  if (worldClient) out.push(await probe(worldClient, "tracking_world", "/shipments/tracking", { "numbers[]": numbers }, numbers));
  return out;
}

/** Відстеження найновіших номерів тим самим адаптером, що й робоче опитування (лише GET). */
async function trackingTest(
  client: NovaPostClient,
  ctx: ServiceContext,
  shipmentsRead: readonly ListedShipment[],
  worldClient: NovaPostClient | null,
): Promise<ReviewTrackingTest> {
  const newestFirst = [...shipmentsRead]
    .filter((s) => !s.deleted && s.number && s.recipientCountry && s.recipientCountry !== "UA")
    .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""))
    .slice(0, NOVA_POST_TRACKING_BATCH);
  const numbers = newestFirst.map((s) => s.number!);
  const out: ReviewTrackingTest = {
    requested: numbers.length,
    returned: 0,
    statuses: [],
    undocumented: [],
    error: null,
    requestedShapes: shapesOf(numbers, 3),
    probes: [],
  };
  if (numbers.length === 0) return out;
  const { values } = await loadSettings(ctx.db);
  const adapter = new NovaPostAdapter({ client, settings: async () => values, allowShipmentCreation: false, now: ctx.now });
  try {
    const snapshots: TrackingSnapshot[] = await adapter.getTracking(numbers);
    out.returned = snapshots.length;
    const counts = new Map<string, number>();
    for (const s of snapshots) counts.set(s.status, (counts.get(s.status) ?? 0) + 1);
    out.statuses = [...counts.entries()].map(([value, n]) => ({ value, n })).sort((a, b) => b.n - a.n || a.value.localeCompare(b.value));
    const documented = new Set(NOVA_POST_DOCUMENTED_TRACKING_CODES);
    out.undocumented = [
      ...new Set(snapshots.flatMap((s) => [s.carrierStatusCode, ...s.events.map((e) => e.code)]).filter((c): c is string => Boolean(c) && !documented.has(c!))),
    ].sort();
  } catch (e) {
    out.error = errorText(e);
  }
  if (out.returned === 0 && out.error === null) out.probes = await trackingProbes(client, newestFirst, worldClient);
  return out;
}

/** Кількість, період і формат номерів замовлень застосунку (без самих номерів). */
async function loadAppOrders(db: ServiceContext["db"]): Promise<ReviewAppOrders> {
  const [agg] = await db
    .select({ total: sql<number>`count(*)::int`, from: sql<string | null>`min(${orders.placedAt})`, to: sql<string | null>`max(${orders.placedAt})` })
    .from(orders);
  const rows = await db.select({ orderNumber: orders.orderNumber }).from(orders).limit(5000);
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : typeof v === "string" ? v : null);
  return { total: Number(agg?.total ?? 0), from: iso(agg?.from), to: iso(agg?.to), shapes: shapesOf(rows.map((r) => r.orderNumber), 5) };
}

/** Активні варіанти (як у «Готовності до запуску») з ефективними митними даними. */
async function loadReviewVariants(db: ServiceContext["db"]): Promise<ReviewVariant[]> {
  const rows = await db
    .select({
      id: productVariants.id,
      gid: productVariants.shopifyVariantId,
      sku: productVariants.sku,
      shopifyProductId: products.shopifyProductId,
      productId: products.id,
      productTitle: products.title,
      variantTitle: productVariants.title,
      hsCode: productVariants.hsCode,
      countryOfOrigin: productVariants.countryOfOrigin,
      customsDescription: productVariants.customsDescription,
      customsDescriptionLocal: productVariants.customsDescriptionLocal,
      material: productVariants.material,
      weightGrams: productVariants.weightGrams,
      lengthMm: productVariants.lengthMm,
      widthMm: productVariants.widthMm,
      heightMm: productVariants.heightMm,
      customsOverrides: productVariants.customsOverrides,
    })
    .from(productVariants)
    .innerJoin(products, eq(products.id, productVariants.productId))
    .where(and(sql`coalesce(${products.status}, 'ACTIVE') = 'ACTIVE'`, isNull(productVariants.removedAt)))
    .orderBy(products.title, productVariants.title, productVariants.id);
  return rows.map((r) => {
    const e = effectiveVariant(r);
    return {
      id: r.id,
      gid: r.gid,
      sku: r.sku,
      shopifyProductId: r.shopifyProductId,
      productId: r.productId,
      productTitle: r.productTitle,
      variantTitle: r.variantTitle,
      hsCode: e.hsCode,
      countryOfOrigin: e.countryOfOrigin,
      customsDescription: e.customsDescription,
      customsDescriptionLocal: e.customsDescriptionLocal,
      material: e.material,
      weightGrams: e.weightGrams,
    };
  });
}

/** Замовлення, на які посилаються clientOrder прочитаних накладних (номер або id замовлення Shopify). */
async function loadReviewOrders(db: ServiceContext["db"], shipmentsRead: readonly ListedShipment[]): Promise<ReviewOrder[]> {
  const numbers = new Set<string>();
  const digitSet = new Set<string>();
  const gids = new Set<string>();
  for (const s of shipmentsRead) {
    for (const token of clientOrderTokens(s.clientOrder)) {
      numbers.add(token);
      const digits = token.replace(/\D/g, "");
      if (digits.length >= 3) {
        numbers.add(digits);
        numbers.add(`#${digits}`);
        digitSet.add(digits);
        gids.add(`gid://shopify/Order/${digits}`);
      }
    }
  }
  if (numbers.size === 0) return [];
  // Ті самі ключі, що й у зіставленні (orderKeys): номер як є, лише цифри (префікс / суфікс назви замовлення
  // в Shopify, напр. «#OT1234», не заважає), id замовлення Shopify.
  const orderDigits = sql`regexp_replace(${orders.orderNumber}, '[^0-9]', '', 'g')`;
  const rows = await db
    .select({ id: orders.id, orderNumber: orders.orderNumber, shopifyOrderId: orders.shopifyOrderId, status: orders.status })
    .from(orders)
    .where(
      or(
        inArray(orders.orderNumber, [...numbers]),
        digitSet.size > 0 ? sql`${orderDigits} in (${sql.join([...digitSet].map((d) => sql`${d}`), sql`, `)})` : sql`false`,
        gids.size > 0 ? inArray(orders.shopifyOrderId, [...gids]) : sql`false`,
      ),
    )
    .limit(2000);
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const active = await db
    .select({ orderId: shipments.orderId })
    .from(shipments)
    .where(and(inArray(shipments.orderId, ids), inArray(shipments.status, [...ACTIVE_SHIPMENT_STATUSES])));
  const withWaybill = new Set(active.map((r) => r.orderId));
  const lines = await db
    .select({ orderId: orderLineItems.orderId, variantId: orderLineItems.variantId, title: orderLineItems.title, variantTitle: orderLineItems.variantTitle, sku: orderLineItems.sku })
    .from(orderLineItems)
    .where(inArray(orderLineItems.orderId, ids));
  const byOrder = new Map<string, ReviewOrder["lines"]>();
  for (const l of lines) {
    const arr = byOrder.get(l.orderId) ?? [];
    arr.push({ variantId: l.variantId, title: l.title, variantTitle: l.variantTitle, sku: l.sku });
    byOrder.set(l.orderId, arr);
  }
  return rows.map((r) => ({
    orderNumber: r.orderNumber,
    shopifyOrderId: r.shopifyOrderId,
    status: r.status,
    hasAppWaybill: withWaybill.has(r.id),
    needsWaybill: (VALIDATABLE_STATUSES as readonly string[]).includes(r.status),
    lines: byOrder.get(r.id) ?? [],
  }));
}

/** Звірка (лише читання Nova Post). У демо або без ключа — not_configured, без мережевих запитів. */
export async function runNovaPostWaybillReview(ctx: ServiceContext, deps: WaybillReviewDeps = {}): Promise<WaybillReviewOutcome> {
  assertOwner(ctx.actor);
  const env = ctx.mode === "production" ? getEnv() : null;
  const apiKey = deps.apiKey ?? env?.NOVA_POSHTA_API_KEY;
  if (!apiKey) return { ok: false, reason: "not_configured" };
  const baseUrl = deps.baseUrl ?? env?.NOVA_POSHTA_API_BASE ?? NOVA_POST_ENDPOINTS.ua;
  const client = new NovaPostClient({ apiKey, baseUrl, fetch: deps.fetch });
  // Проба відстеження на ендпоінті «для всіх напрямків» — лише якщо робочий ендпоінт інший (лише GET, той самий ключ).
  const worldClient =
    baseUrl.replace(/\/+$/, "") === NOVA_POST_ENDPOINTS.world ? null : new NovaPostClient({ apiKey, baseUrl: NOVA_POST_ENDPOINTS.world, fetch: deps.fetch });

  const cabinet = await readCabinet(client);
  if (!cabinet.ok) {
    logger.warn("nova_post.waybill_review_failed", { status: cabinet.status ?? "network" });
    return { ok: false, reason: "fetch_failed", status: cabinet.status, error: cabinet.error };
  }
  const { values } = await loadSettings(ctx.db);
  const sh = values.shipper;
  const organization = isOrganizationSender(sh);
  const [variants, reviewOrders, boxes, tracking, appOrders] = await Promise.all([
    loadReviewVariants(ctx.db),
    loadReviewOrders(ctx.db, cabinet.shipments),
    ctx.db
      .select({ name: packagingMaterials.name, lengthMm: packagingMaterials.innerLengthMm, widthMm: packagingMaterials.innerWidthMm, heightMm: packagingMaterials.innerHeightMm })
      .from(packagingMaterials)
      .where(and(eq(packagingMaterials.active, true), inArray(packagingMaterials.kind, [...BOX_KINDS]))),
    trackingTest(client, ctx, cabinet.shipments, worldClient),
    loadAppOrders(ctx.db),
  ]);
  const review = analyzeNovaPostWaybills({
    shipments: cabinet.shipments,
    settings: {
      incoterm: values.customs.incoterm,
      exportReason: novaPostExportReason(values.customs.exportReason),
      invoiceType: novaPostInvoiceType(values.customs.invoiceType),
      payerType: values.novaPost.payerType,
      payerContractNumber: values.novaPost.payerContractNumber,
      senderDivision: sh.senderDivision ? { id: String(sh.senderDivision.id), number: sh.senderDivision.number } : null,
      shipper: {
        companyTin: organization ? sh.taxId : "",
        companyName: organization ? sh.companyName : "",
        contactName: sh.contactName,
        phone: sh.phone,
        email: sh.email,
      },
    },
    variants,
    orders: reviewOrders,
    boxes,
  });
  const counts = {
    read: review.shipments.read,
    considered: review.shipments.considered,
    pages: cabinet.pages.length,
    planRows: review.plan.length,
    duplicateRisk: review.orders.duplicateRisk,
    tracked: tracking.returned,
  };
  // Пробні запити — лише вид, HTTP-статус і кількість знайдених (без номерів).
  const probes = tracking.probes.map((p) => `${p.kind}:${p.status ?? "net"}:${p.found}/${p.requested}`).join(",");
  logger.info("nova_post.waybill_review", probes ? { ...counts, probes } : counts);
  await writeAudit(ctx.db, ctx.actor, "nova_post.waybill_review", { type: "carrier", id: NOVA_POST_CODE }, counts);
  return {
    ok: true,
    review,
    fetch: { total: cabinet.total, lastPage: cabinet.lastPage, pages: cabinet.pages },
    tracking,
    appOrders,
    checkedAt: ctx.now().toISOString(),
  };
}

const planRowSchema = z
  .object({
    shopifyVariantId: z.string().regex(/^gid:\/\/shopify\/ProductVariant\/\d{1,20}$/),
    label: z.string().max(300).optional(),
    /** Лише для сумісності зі сторінкою старої версії: значення ігнорується (HS-код не заповнюється звіркою). */
    hsCode: z.string().max(20).optional(),
    countryOfOrigin: z.string().max(2).optional(),
    customsDescription: z.string().max(200).optional(),
    customsDescriptionLocal: z.string().max(200).optional(),
    material: z.string().max(50).optional(),
  })
  .strict();
const planSchema = z.array(planRowSchema).max(SETTINGS_FILE_MAX_PRODUCTS);

export type ApplyReviewOutcome =
  | { ok: false; reason: "invalid_plan" }
  | { ok: true; applied: false }
  | { ok: boolean; applied: true; transfer: TransferImportResult; rows: number };

/**
 * Застосувати план звірки: лише поля, які ДОСІ порожні (ні Shopify, ні перевизначення), через імпорт налаштувань
 * (розділ products: перевірка всього до запису, одна транзакція, повторна перевірка замовлень; Shopify не змінюється).
 */
export async function applyNovaPostReviewPlan(ctx: ServiceContext, planJson: string): Promise<ApplyReviewOutcome> {
  assertOwner(ctx.actor);
  let raw: unknown;
  try {
    raw = JSON.parse(planJson);
  } catch {
    return { ok: false, reason: "invalid_plan" };
  }
  const parsed = planSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: "invalid_plan" };
  const current = new Map((await loadReviewVariants(ctx.db)).filter((v) => v.gid).map((v) => [v.gid!, v]));
  const rows: ReviewPlanRow[] = [];
  for (const row of parsed.data) {
    const v = current.get(row.shopifyVariantId);
    if (!v) continue;
    const out: ReviewPlanRow = { shopifyVariantId: row.shopifyVariantId, label: row.label ?? "" };
    let fields = 0;
    // HS-код із плану не застосовується ніколи (навіть якщо його надіслала стара сторінка): його підтверджує власник.
    for (const field of REVIEW_AUTO_FILL_FIELDS) {
      const value = row[field]?.trim();
      const existing = v[field];
      if (!value || (existing && existing.trim() !== "")) continue;
      out[field] = value;
      fields += 1;
    }
    if (fields > 0) rows.push(out);
  }
  if (rows.length === 0) return { ok: true, applied: false };
  const file = {
    format: SETTINGS_FILE_FORMAT,
    version: SETTINGS_FILE_VERSION,
    note: "nova-post-waybill-review",
    products: rows.map(({ label, ...rest }) => (label ? { label, ...rest } : rest)),
  };
  const transfer = await importSettingsFile(ctx, JSON.stringify(file));
  await writeAudit(ctx.db, ctx.actor, "nova_post.waybill_review_applied", { type: "carrier", id: NOVA_POST_CODE }, { rows: rows.length, ok: transfer.ok });
  return { ok: transfer.ok, applied: true, transfer, rows: rows.length };
}

/** Найбільша довжина назви / контактної особи відправника (shipperSchema: trimmed(120)). */
export const REVIEW_SENDER_VALUE_MAX = 120;

export type ApplySenderOutcome =
  | { ok: true; changed: ReviewSenderApplyKey[] }
  | { ok: false; reason: "invalid_field" | "invalid_value" | "private_sender" | "nothing_selected" };

const SENDER_FIELD: Record<ReviewSenderApplyKey, "companyName" | "contactName"> = { senderCompany: "companyName", senderName: "contactName" };

/**
 * «Взяти з накладних»: власник переносить назву відправника й / або контактну особу, які побачив у звірці, у налаштування
 * «Дані відправника» (те саме, що ввести вручну: один updateSetting з версією, історією й аудитом «settings.update»).
 * Значення приходять зі сторінки власника; у журнал і аудит — лише назви полів. Nova Post не змінюється.
 */
export async function applyNovaPostSenderValues(ctx: ServiceContext, input: Readonly<Record<string, string>>): Promise<ApplySenderOutcome> {
  assertOwner(ctx.actor);
  const entries = Object.entries(input);
  if (entries.length === 0) return { ok: false, reason: "nothing_selected" };
  const patch: Partial<Record<"companyName" | "contactName", string>> = {};
  const keys: ReviewSenderApplyKey[] = [];
  for (const [key, raw] of entries) {
    const applyKey = REVIEW_SENDER_APPLY_KEYS.find((k) => k === key);
    if (!applyKey) return { ok: false, reason: "invalid_field" };
    const v = raw.replace(/\s+/g, " ").trim();
    if (v === "" || v.length > REVIEW_SENDER_VALUE_MAX) return { ok: false, reason: "invalid_value" };
    patch[SENDER_FIELD[applyKey]] = v;
    keys.push(applyKey);
  }
  const { values, versions } = await loadSettings(ctx.db);
  const shipper = values.shipper;
  if (patch.companyName !== undefined && !isOrganizationSender(shipper)) return { ok: false, reason: "private_sender" };
  const changed = keys.filter((k) => shipper[SENDER_FIELD[k]] !== patch[SENDER_FIELD[k]]);
  if (changed.length === 0) return { ok: true, changed: [] };
  await updateSetting(ctx.db, ctx.actor, "shipper", { ...shipper, ...patch }, versions.shipper);
  await writeAudit(ctx.db, ctx.actor, "nova_post.sender_values_applied", { type: "carrier", id: NOVA_POST_CODE }, { fields: changed });
  logger.info("nova_post.sender_values_applied", { fields: changed.join(",") });
  return { ok: true, changed };
}
