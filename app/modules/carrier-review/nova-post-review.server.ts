/**
 * «Звірка з накладними Nova Post» (власник, ЛИШЕ читання Nova Post):
 * - накладні кабінету й замовлення, яким вони належать, — refreshCabinet (cabinet.server.ts); відстеження найновіших
 *   номерів (≤ NOVA_POST_TRACKING_BATCH) — checkTracking, тим самим методом, що й робоче опитування;
 * - НІКОЛИ не створює, не змінює й не видаляє відправлення (лише GET), не змінює замовлень і нічого не надсилає в Shopify;
 * - з відповідей бере тільки поля без персональних даних одержувача (shipment-list.ts); у журнал і аудит — лише кількості;
 * - звіряє з налаштуваннями й товарами (чиста функція nova-post-review.ts) і повертає план заповнення порожніх полів;
 * - застосування плану — окрема дія власника (applyNovaPostReviewPlan): той самий імпорт налаштувань (розділ products),
 *   перед записом план ще раз звужується до полів, які досі порожні.
 */
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { orderLineItems, orders, packagingMaterials, products, productVariants, shipments } from "~/db/schema";
import { ForbiddenError, requirePermission, type Actor } from "~/domain/permissions";
import { logger } from "~/lib/logger.server";
import { writeAudit } from "~/modules/audit/audit.server";
import { enqueueFinanceOrderSync } from "~/modules/finance-sync/schedule.server";
import { withHsRule } from "~/modules/products/hs-rule";
import { loadHsRule } from "~/modules/products/hs-rule.server";
import { effectiveVariant } from "~/modules/products/customs-overrides";
import { isOrganizationSender, type AllSettings } from "~/modules/settings/schema";
import { loadSettings, updateSetting } from "~/modules/settings/settings.server";
import { boundShop } from "~/modules/shopify-sync/store-binding.server";
import { BOX_KINDS } from "~/modules/packaging/box-selection";
import { importSettingsFile, SETTINGS_FILE_FORMAT, SETTINGS_FILE_VERSION, type TransferImportResult } from "~/modules/settings/transfer.server";
import { SETTINGS_FILE_MAX_PRODUCTS } from "~/modules/settings/transfer-products.server";
import { ACTIVE_SHIPMENT_STATUSES } from "~/modules/shipments/waybill.server";
import { checkTracking } from "~/modules/tracking/source-state.server";
import type { CarrierAdapter, TrackingMethodState } from "~/integrations/carriers/types";
import { NOVA_POST_TRACKING_BATCH, NovaPostAdapter } from "~/integrations/carriers/nova-post/adapter.server";
import { NOVA_POST_CODE, novaPostExportReason, novaPostInvoiceType } from "~/integrations/carriers/nova-post/mapping";
import { isInternationalFromUkraine, type ListedShipment } from "~/integrations/carriers/nova-post/shipment-list";
import { NOVA_POST_DOCUMENTED_TRACKING_CODES } from "~/integrations/carriers/nova-post/tracking-codes";
import type { ServiceContext } from "~/server/types";
import { cabinetClient, carrierErrorText, refreshCabinet, type CabinetRead, type WaybillReviewDeps } from "./cabinet.server";
import {
  analyzeNovaPostWaybills,
  countShapes,
  LEGAL_SENDER_MAX_LENGTH,
  REVIEW_AUTO_FILL_FIELDS,
  REVIEW_SENDER_APPLY_KEYS,
  type NovaPostWaybillReview,
  type ReviewSenderApplyKey,
  type ReviewCount,
  type ReviewOrder,
  type ReviewPlanRow,
  type ReviewVariant,
} from "./nova-post-review";
import type { MatchContext } from "./waybill-match.server";
import type { WaybillMatch } from "./waybill-order-match";

export type { WaybillReviewDeps } from "./cabinet.server";

/** Скільки виконаних у Shopify замовлень без прочитаних номерів поставити в чергу читання за одну звірку. */
export const REVIEW_FACTS_QUEUE_LIMIT = 50;

/** Перевірка відстеження на найновіших номерах кабінету. */
export interface ReviewTrackingTest {
  requested: number;
  returned: number;
  statuses: ReviewCount[];
  /** Коди статусів, яких немає в документованому переліку застосунку (tracking-codes.ts). */
  undocumented: string[];
  error: string | null;
  /** Формат запитаних номерів (valueShape). */
  requestedShapes: ReviewCount[];
  /** Скільки з повернутих знають лише стан ДОКУМЕНТА, а не рух посилки (snapshot.basis === "document"). */
  documentOnly: number;
  /** Який метод працює й що відповів останній обхід методів; null — адаптер цього не повідомляє. */
  methods: TrackingMethodState | null;
}

/** Замовлення в застосунку: кількість і період (placed_at) — накладні, старші за них, зіставити неможливо. */
export interface ReviewAppOrders {
  total: number;
  from: string | null;
  to: string | null;
}

export type WaybillReviewOutcome =
  | { ok: false; reason: "not_configured" }
  | { ok: false; reason: "fetch_failed"; status: number | null; error: string }
  | {
      ok: true;
      review: NovaPostWaybillReview;
      fetch: Extract<CabinetRead, { ok: true }>["window"];
      tracking: ReviewTrackingTest;
      appOrders: ReviewAppOrders;
      checkedAt: string;
    };

function assertOwner(actor: Actor) {
  requirePermission(actor, "settings.manage");
  if (actor.role !== "owner") throw new ForbiddenError("settings.manage");
}

const sortedCounts = (values: Iterable<string>): ReviewCount[] => {
  const m = new Map<string, number>();
  for (const v of values) m.set(v, (m.get(v) ?? 0) + 1);
  return [...m.entries()].map(([value, n]) => ({ value, n })).sort((a, b) => b.n - a.n || a.value.localeCompare(b.value));
};

/**
 * Адаптер для перевірки: робочий (той самий екземпляр, що й погодинне опитування, — знайдений метод відстеження одразу діє
 * для нього) або, якщо задано deps (тести) чи перевізника Nova Post не зареєстровано, — власний, який накладних не створює.
 */
function trackingAdapter(ctx: ServiceContext, deps: WaybillReviewDeps, values: AllSettings): CarrierAdapter | null {
  const production = ctx.carriers.get(NOVA_POST_CODE);
  if (production?.getTracking && !deps.apiKey && !deps.baseUrl && !deps.fetch) return production;
  const client = cabinetClient(ctx, deps);
  return client && new NovaPostAdapter({ client, settings: async () => values, allowShipmentCreation: false, now: ctx.now });
}

/** Відстеження найновіших міжнародних номерів (лише GET). Збій перевізника — у полі error, звірку він не зупиняє. */
async function trackingTest(ctx: ServiceContext, adapter: CarrierAdapter | null, shipmentsRead: readonly ListedShipment[]): Promise<ReviewTrackingTest> {
  const numbers = shipmentsRead
    .filter((s) => !s.deleted && s.number && isInternationalFromUkraine(s))
    .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""))
    .slice(0, NOVA_POST_TRACKING_BATCH)
    .map((s) => s.number!);
  const out: ReviewTrackingTest = {
    requested: numbers.length,
    returned: 0,
    statuses: [],
    undocumented: [],
    error: null,
    requestedShapes: countShapes(numbers),
    documentOnly: 0,
    methods: null,
  };
  if (!adapter) return out;
  try {
    const { snapshots, methods } = await checkTracking(ctx, adapter, numbers);
    out.returned = snapshots.length;
    out.statuses = sortedCounts(snapshots.map((s) => s.status));
    out.documentOnly = snapshots.filter((s) => s.basis === "document").length;
    out.methods = methods;
    const documented = new Set(NOVA_POST_DOCUMENTED_TRACKING_CODES);
    // Стан документа («doc:Accepted») — не код руху посилки, у переліку кодів відстеження його й не може бути.
    const codes = snapshots.filter((s) => s.basis !== "document").flatMap((s) => [s.carrierStatusCode, ...s.events.map((e) => e.code)]);
    out.undocumented = [...new Set(codes.filter((c): c is string => Boolean(c) && !documented.has(c!)))].sort();
  } catch (e) {
    out.error = carrierErrorText(e);
    // Чому статусів немає, видно у звірці. Спільний стан відстеження не змінюється: збій — це не «Nova Post не знає цих
    // накладних», і доведене раніше «працює» він не стирає.
    out.methods = adapter.trackingMethods?.state() ?? null;
  }
  return out;
}

/** Кількість і період замовлень застосунку. */
async function loadAppOrders(db: ServiceContext["db"]): Promise<ReviewAppOrders> {
  const [agg] = await db
    .select({ total: sql<number>`count(*)::int`, from: sql<string | null>`min(${orders.placedAt})`, to: sql<string | null>`max(${orders.placedAt})` })
    .from(orders);
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : typeof v === "string" ? v : null);
  return { total: Number(agg?.total ?? 0), from: iso(agg?.from), to: iso(agg?.to) };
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
      handle: products.handle,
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
  const rule = await loadHsRule(db);
  return rows.map((r) => {
    const e = withHsRule(effectiveVariant({ ...r, title: r.variantTitle }), { title: r.productTitle, handle: r.handle }, null, rule);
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

/** Замовлення, з якими зіставлено накладні: чи потрібна їм іще накладна і які в них товари. */
async function loadReviewOrders(db: ServiceContext["db"], context: MatchContext, matches: ReadonlyMap<string, WaybillMatch>): Promise<ReviewOrder[]> {
  const ids = [...new Set([...matches.values()].flatMap((m) => (m.kind === "matched" ? m.orderIds : [])))].filter((id) => context.orders.has(id));
  if (ids.length === 0) return [];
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
  return ids.map((id) => {
    const o = context.orders.get(id)!;
    return { id, orderNumber: o.orderNumber, hasAppWaybill: withWaybill.has(id), needsWaybill: o.needsWaybill, lines: byOrder.get(id) ?? [] };
  });
}

/**
 * Виконані в Shopify замовлення, номери яких ще не прочитано: поставити в чергу наявне читання фактів (finance.sync_order,
 * лише читання Shopify, дедуплікація за замовленням). Планова звірка прочитала б їх і так — це лише прискорює.
 */
async function queueUnreadOrders(ctx: ServiceContext, orderGids: readonly string[]): Promise<number> {
  if (ctx.mode !== "production" || orderGids.length === 0) return 0;
  const shop = await boundShop(ctx.db);
  if (!shop) return 0;
  const now = ctx.now();
  let queued = 0;
  for (const [i, orderGid] of orderGids.slice(0, REVIEW_FACTS_QUEUE_LIMIT).entries()) {
    if (await enqueueFinanceOrderSync(ctx.db, { shop, orderGid }, { now, delayMs: 30_000 + i * 2_000 })) queued += 1;
  }
  return queued;
}

/** Звірка (лише читання Nova Post). У демо або без ключа — not_configured, без мережевих запитів. */
export async function runNovaPostWaybillReview(ctx: ServiceContext, deps: WaybillReviewDeps = {}): Promise<WaybillReviewOutcome> {
  assertOwner(ctx.actor);
  const cabinet = await refreshCabinet(ctx, deps);
  if (!cabinet.ok) {
    if (cabinet.reason === "not_configured") return { ok: false, reason: "not_configured" };
    logger.warn("nova_post.waybill_review_failed", { status: cabinet.status ?? "network" });
    return { ok: false, reason: "fetch_failed", status: cabinet.status, error: cabinet.error };
  }
  const { values } = await loadSettings(ctx.db);
  const sh = values.shipper;
  const organization = isOrganizationSender(sh);
  const { context } = cabinet;
  const [variants, reviewOrders, boxes, tracking, appOrders, queued] = await Promise.all([
    loadReviewVariants(ctx.db),
    loadReviewOrders(ctx.db, context, cabinet.matches),
    ctx.db
      .select({ name: packagingMaterials.name, lengthMm: packagingMaterials.innerLengthMm, widthMm: packagingMaterials.innerWidthMm, heightMm: packagingMaterials.innerHeightMm })
      .from(packagingMaterials)
      .where(and(eq(packagingMaterials.active, true), inArray(packagingMaterials.kind, [...BOX_KINDS]))),
    trackingTest(ctx, trackingAdapter(ctx, deps, values), cabinet.shipments),
    loadAppOrders(ctx.db),
    queueUnreadOrders(ctx, context.unreadFulfilled),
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
    matches: cabinet.matches,
    shopify: {
      orders: context.meta.orders,
      fulfilled: context.meta.fulfilled,
      withNumber: context.meta.fulfilledWithNumber,
      withoutNumber: context.meta.fulfilledWithoutNumber,
      notRead: context.meta.fulfilledNotRead,
      queued,
      capped: context.meta.capped,
    },
    shapes: { shopifyTracking: countShapes(context.shopifyNumbers), order: countShapes(context.input.orders.map((o) => o.orderNumber)) },
    firstOrderAt: appOrders.from,
    boxes,
  });
  // Лише кількості: жодних номерів накладних, замовлень чи назв.
  const by = Object.entries(review.orders.by).flatMap(([key, n]) => (n > 0 ? [`${key}:${n}`] : []));
  const counts = {
    read: review.shipments.read,
    considered: review.shipments.considered,
    pages: cabinet.window.pages.length,
    planRows: review.plan.length,
    matched: review.orders.matched,
    by: by.join(",") || "none",
    risk: review.orders.risk.total,
    tracked: tracking.returned,
  };
  logger.info("nova_post.waybill_review", { ...counts, factsQueued: queued });
  await writeAudit(ctx.db, ctx.actor, "nova_post.waybill_review", { type: "carrier", id: NOVA_POST_CODE }, counts);
  return { ok: true, review, fetch: cabinet.window, tracking, appOrders, checkedAt: ctx.now().toISOString() };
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

/** Найбільша довжина назви / контактної особи відправника: Nova Post приймає до 100 знаків (документація — «max 100»). */
export const REVIEW_SENDER_VALUE_MAX = LEGAL_SENDER_MAX_LENGTH;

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
