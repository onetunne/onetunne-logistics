/**
 * Перевірки сервера для розробки (/ops/check): стан підключень, замовлення, готові до накладної, і перевірка перед створенням
 * на СПРАВЖНІХ даних. Лише читання: з'єднання з базою має default_transaction_read_only, накладні не створюються.
 *
 * Без персональних даних: ім'я, телефон, email, адреса, місто, індекс і примітка замовлення сюди не потрапляють; тексти
 * перевізника (можуть повторювати дані запиту) додатково маскуються. Номер договору й реквізити відправника — лише «задано / ні».
 */
import { and, desc, eq, gte, inArray, isNull, notInArray, or } from "drizzle-orm";
import { z } from "zod";
import { issues, orders, packagingMaterials, products, shipments } from "~/db/schema";
import { loadAutoConfigState } from "~/modules/autoconfig/engine.server";
import { cabinetClient, readPage } from "~/modules/carrier-review/cabinet.server";
import { loadSavedReview } from "~/modules/carrier-review/review-state.server";
import { loadCustomsFees } from "~/modules/customs/customs-fees.server";
import { loadLaunchReadiness } from "~/modules/launch-readiness/readiness.server";
import { loadCountryRules, loadLineItems, toValidationInput, type LineItemWithVariant } from "~/modules/orders/repository.server";
import { validationOptions } from "~/modules/orders/workflow.server";
import { redactKnownValues, redactText } from "~/modules/privacy/redact";
import { getSettings } from "~/modules/settings/settings.server";
import { substituteDataProblems } from "~/modules/shipments/real-data";
import { preflightWaybill, quoteRequest, quoteWaybill } from "~/modules/shipments/preflight.server";
import { ACTIVE_SHIPMENT_STATUSES, dryRunShipmentRequest } from "~/modules/shipments/waybill.server";
import { validateOrder } from "~/modules/validation";
import { describePhone } from "~/modules/validation/phone";
import type { RequestContext } from "~/server/types";
import { packagingCatalog, packagingParcels, productFieldValues, registrationUse } from "./packaging-check.server";

const DAY_MS = 24 * 60 * 60 * 1000;

export const opsInputSchema = z.discriminatedUnion("check", [
  z.object({ check: z.literal("status") }).strict(),
  z.object({ check: z.literal("cabinet") }).strict(),
  z.object({ check: z.literal("cabinetPages"), pages: z.array(z.number().int().min(1).max(200)).min(1).max(8), limit: z.number().int().min(10).max(100).default(100) }).strict(),
  z.object({ check: z.literal("candidates"), days: z.number().int().min(1).max(90).default(30), limit: z.number().int().min(1).max(50).default(20) }).strict(),
  z.object({ check: z.literal("packaging"), days: z.number().int().min(1).max(365).default(90) }).strict(),
  z.object({ check: z.literal("productFields") }).strict(),
  z.object({ check: z.literal("registration"), pages: z.number().int().min(1).max(8).default(5) }).strict(),
  z.object({ check: z.literal("parcels"), pages: z.number().int().min(1).max(8).default(5) }).strict(),
  z.object({ check: z.literal("order"), order: z.string().trim().min(1).max(30), quote: z.boolean().default(false) }).strict(),
  z
    .object({
      check: z.literal("whatIf"),
      order: z.string().trim().min(1).max(30),
      /** Припущення — лише в пам'яті цього запиту: ні товар, ні замовлення не змінюються. */
      hsCode: z.string().regex(/^\d{8,10}$/),
      description: z.string().trim().min(3).max(120),
      manufacturer: z.boolean().default(false),
      parcel: z.object({ weightGrams: z.number().int().min(10).max(30_000), sizeMm: z.tuple([z.number().int().positive(), z.number().int().positive(), z.number().int().positive()]) }).strict(),
    })
    .strict(),
]);
export type OpsInput = z.infer<typeof opsInputSchema>;

export async function runOpsCheck(ctx: RequestContext, input: OpsInput): Promise<unknown> {
  switch (input.check) {
    case "status":
      return status(ctx);
    case "cabinet":
      return cabinet(ctx);
    case "cabinetPages":
      return cabinetPages(ctx, input);
    case "candidates":
      return candidates(ctx, input);
    case "packaging":
      return packagingCatalog(ctx, input);
    case "parcels":
      return packagingParcels(ctx, input);
    case "productFields":
      return productFieldValues(ctx);
    case "registration":
      return registrationUse(ctx, input);
    case "order":
      return orderCheck(ctx, input);
    case "whatIf":
      return whatIf(ctx, input);
  }
}

async function status(ctx: RequestContext) {
  const [settings, saved, autoconfig, fees] = [
    await getSettings(ctx.db),
    await loadSavedReview(ctx),
    await loadAutoConfigState(ctx),
    await loadCustomsFees(ctx.db),
  ];
  const readiness = await loadLaunchReadiness(ctx, saved);
  const boxes = await ctx.db
    .select({
      name: packagingMaterials.name,
      kind: packagingMaterials.kind,
      active: packagingMaterials.active,
      innerMm: packagingMaterials.innerLengthMm,
      innerWidthMm: packagingMaterials.innerWidthMm,
      innerHeightMm: packagingMaterials.innerHeightMm,
      tareWeightGrams: packagingMaterials.tareWeightGrams,
    })
    .from(packagingMaterials);
  const { shipper, novaPost, customs, packaging, tracking } = settings;
  return {
    readiness: readiness.items.map(({ group, item, state, params, notes }) => ({ item: `${group}.${item}`, state, params, notes })),
    autoconfig: autoconfig?.results ?? null,
    settings: {
      sender: {
        type: shipper.senderType,
        country: shipper.countryCode,
        division: shipper.senderDivision ? { number: shipper.senderDivision.number, maxWeightGrams: shipper.senderDivision.maxWeightGrams } : null,
        filled: Object.fromEntries((["companyName", "contactName", "phone", "email", "taxId", "address1"] as const).map((k) => [k, Boolean(shipper[k]?.trim())])),
      },
      novaPost: { payerType: novaPost.payerType, contractSet: Boolean(novaPost.payerContractNumber.trim()), deliveryType: novaPost.deliveryType, tariffCurrency: novaPost.tariffCurrency },
      customs: {
        incoterm: customs.incoterm,
        exportReason: customs.exportReason,
        invoiceType: customs.invoiceType,
        manufacturerConfirmed: customs.manufacturerConfirmed,
        registrationAddress: customs.recipientRegistrationAddress,
        registrationAddressConfirmed: customs.recipientRegistrationAddressConfirmed,
      },
      tracking: { enabled: tracking.enabled, pushToShopify: tracking.pushToShopify },
      templatePackages: packaging.packages.length,
    },
    boxes,
    customsFees: fees ? Object.fromEntries(Object.entries(fees.countries).map(([c, e]) => [c, e])) : null,
  };
}

/** З чим товари вже їхали у прийнятих накладних кабінету (збережена звірка). Приховані поля відправника — лише висновок. */
async function cabinet(ctx: RequestContext) {
  const last = (await loadSavedReview(ctx))?.last;
  if (!last) return { found: false };
  const { shipments: read, countries, settings, products: goods, parcels } = last.review;
  const titles = await ctx.db.select({ id: products.id, title: products.title }).from(products);
  return {
    found: true,
    checkedAt: last.checkedAt,
    shipments: read,
    countries,
    settings: settings.map(({ key, ours, theirs, verdict, sensitive, otherPayer }) => ({ key, verdict, otherPayer, ...(sensitive ? {} : { ours, theirs }) })),
    products: { ...goods, byProduct: (goods.byProduct ?? []).map(({ productId, ...v }) => ({ title: titles.find((t) => t.id === productId)?.title ?? null, ...v })) },
    parcels,
  };
}

/** Сторінки списку накладних кабінету наживо (лише GET): кількості, дати й повтори між сторінками — без самих накладних. */
async function cabinetPages(ctx: RequestContext, input: Extract<OpsInput, { check: "cabinetPages" }>) {
  const client = cabinetClient(ctx);
  if (!client) return { found: false };
  const seen = new Map<string, number>();
  const out = [];
  for (const [index, page] of input.pages.entries()) {
    const read = await readPage(client, page, input.limit);
    if (!read.ok) {
      out.push({ page, status: read.status });
      continue;
    }
    const keys = read.page.items.map((i) => i.id ?? i.number ?? "");
    const repeatedFrom = [...new Set(keys.flatMap((k) => (seen.has(k) ? [input.pages[seen.get(k)!]!] : [])))];
    const repeated = keys.filter((k) => seen.has(k)).length;
    keys.forEach((k) => seen.has(k) || seen.set(k, index));
    const at = read.page.items.map((i) => i.createdAt);
    out.push({ page, total: read.page.total, lastPage: read.page.lastPage, items: keys.length, first: at[0], last: at.at(-1), sorted: at.slice().sort().join() === at.join() ? "asc" : at.slice().sort().reverse().join() === at.join() ? "desc" : "no", repeated, repeatedFrom });
  }
  return { found: true, pages: out };
}

const itemView = (i: LineItemWithVariant) => ({
  title: i.title,
  variantTitle: i.variant?.title ?? null,
  sku: i.variant?.sku ?? i.sku,
  quantity: i.quantity,
  known: i.variant !== null,
  hsCode: i.variant?.hsCode ?? null,
  hsCodeSource: i.variant?.hsCodeSource ?? null,
  countryOfOrigin: i.variant?.countryOfOrigin ?? null,
  customsDescription: i.variant?.customsDescription ?? null,
  material: i.variant?.material ?? null,
  weightGrams: i.variant?.weightGrams ?? null,
  sizeMm: i.variant ? [i.variant.lengthMm, i.variant.widthMm, i.variant.heightMm] : null,
});

/** Оплачені, не виконані й не скасовані замовлення без активної накладної — від найновіших. */
async function candidates(ctx: RequestContext, input: Extract<OpsInput, { check: "candidates" }>) {
  const busy = ctx.db.select({ id: shipments.orderId }).from(shipments).where(inArray(shipments.status, [...ACTIVE_SHIPMENT_STATUSES]));
  const rows = await ctx.db
    .select({ id: orders.id, orderNumber: orders.orderNumber, status: orders.status, country: orders.shipCountryCode, placedAt: orders.placedAt, fulfillment: orders.fulfillmentStatus, financial: orders.financialStatus })
    .from(orders)
    .where(
      and(
        inArray(orders.status, ["paid", "needs_correction", "awaiting_review"]),
        gte(orders.placedAt, new Date(ctx.now().getTime() - input.days * DAY_MS)),
        eq(orders.shopifyTest, false),
        isNull(orders.cancelledAt),
        or(isNull(orders.fulfillmentStatus), notInArray(orders.fulfillmentStatus, ["fulfilled", "fulfillment_not_required"])),
        notInArray(orders.id, busy),
      ),
    )
    .orderBy(desc(orders.placedAt))
    .limit(input.limit);
  const out = [];
  for (const { id, ...row } of rows) {
    const open = await ctx.db.select({ code: issues.code }).from(issues).where(and(eq(issues.orderId, id), eq(issues.status, "open")));
    const p = await preflightWaybill(ctx, id).catch(() => null);
    out.push({
      ...row,
      issues: open.map((i) => i.code),
      failed: p?.checks.filter((c) => !c.ok).map((c) => c.key) ?? null,
      items: (await loadLineItems(ctx.db, id)).map(itemView),
    });
  }
  return { count: out.length, orders: out };
}

async function findOrder(ctx: RequestContext, number: string) {
  const wanted = number.replace(/^#/, "");
  const [order] = await ctx.db.select().from(orders).where(inArray(orders.orderNumber, [wanted, `#${wanted}`])).limit(1);
  return order ?? null;
}

/** Маскування текстів перевізника: значення саме цього замовлення + шаблони (телефон, email, …). */
function masker(order: typeof orders.$inferSelect) {
  const personal = [
    order.email, order.contactPhone, order.shipPhone, order.shipFirstName, order.shipLastName, order.shipCompany,
    order.shipAddress1, order.shipAddress2, order.shipCity, order.shipPostalCode, order.note,
  ];
  return (text: string) => redactText(redactKnownValues(text, personal).text);
}

/** Що скаже Nova Post, якби дані товару й посилка були такими: правила перевізника й ціна з митом. Нічого не записується. */
async function whatIf(ctx: RequestContext, input: Extract<OpsInput, { check: "whatIf" }>) {
  const order = await findOrder(ctx, input.order);
  const adapter = ctx.carriers.getDefault();
  if (!order || !adapter) return { found: false };
  const settings = await getSettings(ctx.db);
  const [lengthMm, widthMm, heightMm] = input.parcel.sizeMm;
  const request = await dryRunShipmentRequest(
    ctx.db,
    { ...order, parcelWeightGrams: input.parcel.weightGrams, parcelLengthMm: lengthMm, parcelWidthMm: widthMm, parcelHeightMm: heightMm },
    (await loadLineItems(ctx.db, order.id)).map((i) => ({ ...i, variant: i.variant && { ...i.variant, hsCode: input.hsCode, customsDescription: input.description } })),
    { ...settings, customs: { ...settings.customs, manufacturerConfirmed: settings.customs.manufacturerConfirmed || input.manufacturer } },
    ctx.now(),
    { carrierCode: adapter.code, mode: ctx.mode },
  );
  const safe = masker(order);
  const quote = await quoteRequest(adapter, request);
  return {
    found: true,
    country: order.shipCountryCode,
    parcels: request.parcels,
    declaredValue: request.declaredValue,
    customs: request.customs && { incoterm: request.customs.incoterm, dutiesPayer: request.customs.dutiesPayer },
    substitutes: substituteDataProblems(request),
    problems: ((await adapter.validateShipmentRequest?.(request)) ?? []).map((x) => ({ field: x.field, message: safe(x.message) })),
    quote: quote.kind === "failed" ? { ...quote, message: safe(quote.message) } : quote,
  };
}

/** «High Street 12A» → «w w m»: ні назв, ні номерів. */
/** Форма запису телефону без самого номера. */
const phoneShape = (phone: string | null) => ({ digits: phone?.replace(/\D/g, "").length ?? 0, plus: phone?.trim().startsWith("+") ?? false, zero: phone?.trim().startsWith("0") ?? false });

export const addressShape = (line: string | null) =>
  line?.replace(/[\p{L}\p{N}'’]+/gu, (t) => (/^\d+$/.test(t) ? "9" : /\d/.test(t) ? "m" : "w")) ?? null;

async function orderCheck(ctx: RequestContext, input: Extract<OpsInput, { check: "order" }>) {
  const order = await findOrder(ctx, input.order);
  if (!order) return { found: false };
  const safe = masker(order);
  const open = await ctx.db.select({ code: issues.code, field: issues.field, severity: issues.severity }).from(issues).where(and(eq(issues.orderId, order.id), eq(issues.status, "open")));
  const p = await preflightWaybill(ctx, order.id);
  const items = await loadLineItems(ctx.db, order.id);
  const check = validateOrder(toValidationInput({ order, items }), await loadCountryRules(ctx.db), await validationOptions(ctx.db));
  const quote = input.quote ? await quoteWaybill(ctx, order.id) : null;
  return {
    found: true,
    orderNumber: order.orderNumber,
    status: order.status,
    country: order.shipCountryCode,
    placedAt: order.placedAt,
    fulfillment: order.fulfillmentStatus,
    total: { amount: order.total, currency: order.currency },
    issues: open,
    // Форма адреси без самої адреси: 9 — число, w — слово, m — разом літери й цифри.
    addressShape: [order.shipAddress1, order.shipAddress2].map(addressShape),
    // Коди перевірки даних зараз (замовлення ручного режиму ще не має збережених проблем); значення покупця не показуються.
    validation: check.issues.map((i) => ({ code: i.code, severity: i.severity, field: i.field, fixes: i.suggestion?.candidates.length ?? 0 })),
    autoFixes: check.autoFixes.map((f) => f.ruleId),
    phoneShape: { ...phoneShape(order.shipPhone), candidates: check.issues.find((i) => i.code === "PHONE_AMBIGUOUS")?.suggestion?.candidates.map(describePhone) ?? [] },
    items: items.map(itemView),
    preflight: p && {
      ready: p.ready,
      canCreate: p.carrier?.canCreate ?? false,
      checks: p.checks.map((c) => ({ ...c, params: c.key === "external" ? undefined : c.params })),
      problems: p.carrierProblems.map((x) => ({ field: x.field, message: safe(x.message) })),
      notices: p.notices,
      summary: p.summary && {
        packageCode: p.summary.packageCode,
        parcelSource: p.summary.parcelSource,
        dimensionsCm: p.summary.dimensionsCm,
        actualWeightGrams: p.summary.actualWeightGrams,
        volumetricWeightGrams: p.summary.volumetricWeightGrams,
        chargeableWeightGrams: p.summary.chargeableWeightGrams,
        weightSource: p.summary.weightSource,
        declaredValue: p.summary.declaredValue,
        customs: p.summary.customs,
        hasBuilding: p.summary.recipientBuilding !== null,
        hasUnit: p.summary.recipientUnit !== null,
      },
    },
    quote: quote?.kind === "failed" ? { ...quote, message: safe(quote.message) } : quote,
  };
}
