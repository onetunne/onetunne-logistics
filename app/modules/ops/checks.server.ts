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
import { loadSavedReview } from "~/modules/carrier-review/review-state.server";
import { loadCustomsFees } from "~/modules/customs/customs-fees.server";
import { loadLaunchReadiness } from "~/modules/launch-readiness/readiness.server";
import { loadLineItems, type LineItemWithVariant } from "~/modules/orders/repository.server";
import { redactKnownValues, redactText } from "~/modules/privacy/redact";
import { getSettings } from "~/modules/settings/settings.server";
import { preflightWaybill, quoteWaybill } from "~/modules/shipments/preflight.server";
import { ACTIVE_SHIPMENT_STATUSES } from "~/modules/shipments/waybill.server";
import type { RequestContext } from "~/server/types";

const DAY_MS = 24 * 60 * 60 * 1000;

export const opsInputSchema = z.discriminatedUnion("check", [
  z.object({ check: z.literal("status") }).strict(),
  z.object({ check: z.literal("cabinet") }).strict(),
  z.object({ check: z.literal("candidates"), days: z.number().int().min(1).max(90).default(30), limit: z.number().int().min(1).max(50).default(20) }).strict(),
  z.object({ check: z.literal("order"), order: z.string().trim().min(1).max(30), quote: z.boolean().default(false) }).strict(),
]);
export type OpsInput = z.infer<typeof opsInputSchema>;

export async function runOpsCheck(ctx: RequestContext, input: OpsInput): Promise<unknown> {
  switch (input.check) {
    case "status":
      return status(ctx);
    case "cabinet":
      return cabinet(ctx);
    case "candidates":
      return candidates(ctx, input);
    case "order":
      return orderCheck(ctx, input);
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

const itemView = (i: LineItemWithVariant) => ({
  title: i.title,
  variantTitle: i.variant?.title ?? null,
  sku: i.variant?.sku ?? i.sku,
  quantity: i.quantity,
  known: i.variant !== null,
  hsCode: i.variant?.hsCode ?? null,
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
        or(isNull(orders.fulfillmentStatus), notInArray(orders.fulfillmentStatus, ["fulfilled", "FULFILLED"])),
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

async function orderCheck(ctx: RequestContext, input: Extract<OpsInput, { check: "order" }>) {
  const wanted = input.order.replace(/^#/, "");
  const [order] = await ctx.db.select().from(orders).where(inArray(orders.orderNumber, [wanted, `#${wanted}`])).limit(1);
  if (!order) return { found: false };
  const personal = [
    order.email, order.contactPhone, order.shipPhone, order.shipFirstName, order.shipLastName, order.shipCompany,
    order.shipAddress1, order.shipAddress2, order.shipCity, order.shipPostalCode, order.note,
  ].filter((v): v is string => Boolean(v && v.trim().length > 1));
  const safe = (text: string) => redactText(redactKnownValues(text, personal).text);
  const open = await ctx.db.select({ code: issues.code, field: issues.field, severity: issues.severity }).from(issues).where(and(eq(issues.orderId, order.id), eq(issues.status, "open")));
  const p = await preflightWaybill(ctx, order.id);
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
    items: (await loadLineItems(ctx.db, order.id)).map(itemView),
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
