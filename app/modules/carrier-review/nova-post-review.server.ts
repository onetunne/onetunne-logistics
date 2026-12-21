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
import { loadSettings } from "~/modules/settings/settings.server";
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
  REVIEW_FILL_FIELDS,
  type NovaPostWaybillReview,
  type ReviewCount,
  type ReviewOrder,
  type ReviewPlanRow,
  type ReviewVariant,
} from "./nova-post-review";

/** Розмір сторінки GET /shipments (документація: limit, за замовчуванням 15). */
export const NOVA_POST_REVIEW_PAGE_SIZE = 50;
/** Найбільше сторінок за одну звірку: перша + дві з найновішого кінця. */
export const NOVA_POST_REVIEW_MAX_PAGES = 3;

export interface ReviewTrackingTest {
  requested: number;
  returned: number;
  statuses: ReviewCount[];
  /** Коди статусів, яких немає в документованому переліку застосунку (tracking-codes.ts). */
  undocumented: string[];
  error: string | null;
}

export type WaybillReviewOutcome =
  | { ok: false; reason: "not_configured" }
  | { ok: false; reason: "fetch_failed"; status: number | null; error: string }
  | {
      ok: true;
      review: NovaPostWaybillReview;
      fetch: { total: number | null; lastPage: number | null; pages: number[] };
      tracking: ReviewTrackingTest;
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

/** Відстеження найновіших номерів тим самим адаптером, що й робоче опитування (лише GET). */
async function trackingTest(client: NovaPostClient, ctx: ServiceContext, shipmentsRead: readonly ListedShipment[]): Promise<ReviewTrackingTest> {
  const numbers = [...shipmentsRead]
    .filter((s) => !s.deleted && s.number && s.recipientCountry && s.recipientCountry !== "UA")
    .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""))
    .map((s) => s.number!)
    .slice(0, NOVA_POST_TRACKING_BATCH);
  const out: ReviewTrackingTest = { requested: numbers.length, returned: 0, statuses: [], undocumented: [], error: null };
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
  return out;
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
  const gids = new Set<string>();
  for (const s of shipmentsRead) {
    for (const token of clientOrderTokens(s.clientOrder)) {
      numbers.add(token);
      const digits = token.replace(/\D/g, "");
      if (digits.length >= 3) {
        numbers.add(digits);
        numbers.add(`#${digits}`);
        gids.add(`gid://shopify/Order/${digits}`);
      }
    }
  }
  if (numbers.size === 0) return [];
  const rows = await db
    .select({ id: orders.id, orderNumber: orders.orderNumber, shopifyOrderId: orders.shopifyOrderId, status: orders.status })
    .from(orders)
    .where(or(inArray(orders.orderNumber, [...numbers]), gids.size > 0 ? inArray(orders.shopifyOrderId, [...gids]) : sql`false`))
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
  const client = new NovaPostClient({ apiKey, baseUrl: deps.baseUrl ?? env?.NOVA_POSHTA_API_BASE ?? NOVA_POST_ENDPOINTS.ua, fetch: deps.fetch });

  const cabinet = await readCabinet(client);
  if (!cabinet.ok) {
    logger.warn("nova_post.waybill_review_failed", { status: cabinet.status ?? "network" });
    return { ok: false, reason: "fetch_failed", status: cabinet.status, error: cabinet.error };
  }
  const { values } = await loadSettings(ctx.db);
  const sh = values.shipper;
  const organization = isOrganizationSender(sh);
  const [variants, reviewOrders, boxes, tracking] = await Promise.all([
    loadReviewVariants(ctx.db),
    loadReviewOrders(ctx.db, cabinet.shipments),
    ctx.db
      .select({ name: packagingMaterials.name, lengthMm: packagingMaterials.innerLengthMm, widthMm: packagingMaterials.innerWidthMm, heightMm: packagingMaterials.innerHeightMm })
      .from(packagingMaterials)
      .where(and(eq(packagingMaterials.active, true), inArray(packagingMaterials.kind, [...BOX_KINDS]))),
    trackingTest(client, ctx, cabinet.shipments),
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
  logger.info("nova_post.waybill_review", counts);
  await writeAudit(ctx.db, ctx.actor, "nova_post.waybill_review", { type: "carrier", id: NOVA_POST_CODE }, counts);
  return {
    ok: true,
    review,
    fetch: { total: cabinet.total, lastPage: cabinet.lastPage, pages: cabinet.pages },
    tracking,
    checkedAt: ctx.now().toISOString(),
  };
}

const planRowSchema = z
  .object({
    shopifyVariantId: z.string().regex(/^gid:\/\/shopify\/ProductVariant\/\d{1,20}$/),
    label: z.string().max(300).optional(),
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
    for (const field of REVIEW_FILL_FIELDS) {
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
