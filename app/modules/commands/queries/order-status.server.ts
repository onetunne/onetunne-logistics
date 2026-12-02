/**
 * Етап 7 (S7-1): `ot_order_status` — одне замовлення за номером (docs/stage7-design.md §5.1 №2).
 *
 * Джерела: loadOrderAggregate (замовлення, позиції, відкриті проблеми, накладні), isReissuable, problemCategory /
 * problemSource, shopifyLinesPending; доступні дії — ті самі умови, що перевіряють сервіси (createWaybill —
 * awaiting_review без активної накладної; скасування — створена й не передана; переоформлення — isReissuable;
 * редагування даних — VALIDATABLE_STATUSES без активної накладної, як propose_address_change асистента) + дозволи
 * актора. Сервіси все одно перевіряють усе повторно під час дії людини.
 *
 * Вихід — лише коди, назви полів (без значень), SKU і назви товарів (дані магазину, ≤ 80), uuid, дати. Номерів накладної
 * / трек-номера, імен, адрес, телефонів, email, приміток немає (§8).
 */
import { and, desc, eq } from "drizzle-orm";
import { orderPacking, orders } from "~/db/schema";
import { can } from "~/domain/permissions";
import { effectiveLineQuantity } from "~/modules/inventory/quantities";
import { loadOrderAggregate } from "~/modules/orders/repository.server";
import { VALIDATABLE_STATUSES } from "~/modules/orders/workflow.server";
import { problemCategory, problemSource } from "~/modules/problems/categories";
import { isReissuable } from "~/modules/shipments/reissue.server";
import { ACTIVE_SHIPMENT_STATUSES } from "~/modules/shipments/waybill.server";
import { shopifyLinesPending } from "~/modules/shopify-sync/pending-lines.server";
import { displayVariantTitle } from "~/modules/warehouse/constants";
import { businessDate } from "~/modules/warehouse/dates";
import type { ServiceContext } from "~/server/types";
import { normalizeOrderNumber, type ToolOutput, type ToolParsedInput } from "../catalog";
import { RESPONSE_LIST_LIMITS as L } from "../limits";
import { appLink, shipmentLink } from "../projections/links";
import { clipOptional, clipText } from "../projections/text";
import { notFound } from "./errors";
import { priorityCode } from "./order-sql.server";

type Output = ToolOutput<"ot_order_status">;

const PROBLEM_CODE_RE = /^[A-Z][A-Z0-9_]{2,63}$/;
const FIELD_RE = /^[A-Za-z][A-Za-z0-9_.]*$/;
const CODE_RE = /^[A-Za-z][A-Za-z0-9_.]{0,79}$/;
const ACTIVE: readonly string[] = ACTIVE_SHIPMENT_STATUSES;

function hasCandidates(suggestion: { candidates?: unknown } | null | undefined): boolean {
  return Array.isArray(suggestion?.candidates) && suggestion.candidates.length > 0;
}

export async function loadOrderStatus(ctx: ServiceContext, input: ToolParsedInput<"ot_order_status">): Promise<Output> {
  const number = normalizeOrderNumber(input.orderNumber);
  const [ref] = await ctx.db.select({ id: orders.id }).from(orders).where(eq(orders.orderNumber, number)).limit(1);
  if (!ref) throw notFound();
  const agg = await loadOrderAggregate(ctx.db, ref.id);
  const [packing] = await ctx.db
    .select({ status: orderPacking.status })
    .from(orderPacking)
    .where(and(eq(orderPacking.orderId, ref.id)))
    .orderBy(desc(orderPacking.generation))
    .limit(1);
  const o = agg.order;
  const active = agg.shipments.find((s) => ACTIVE.includes(s.status)) ?? null;
  // Немає активної — остання накладна (скасована/невдала), щоб було видно, що з нею сталося.
  const shown = active ?? agg.shipments[0] ?? null;

  const items = agg.items
    .map((i) => ({
      sku: i.variant?.sku ?? i.sku ?? null,
      title: clipText(i.variant?.productTitle ?? i.title),
      variant: clipOptional(displayVariantTitle(i.variant?.title ?? i.variantTitle)),
      quantity: effectiveLineQuantity(i),
    }))
    .filter((i) => i.quantity > 0)
    .map((i) => ({ ...i, sku: i.sku ? i.sku.slice(0, 100) : null }));

  const problems = agg.openIssues
    .filter((i) => PROBLEM_CODE_RE.test(i.code))
    .sort((a, b) => Number(b.severity === "error") - Number(a.severity === "error") || a.createdAt.getTime() - b.createdAt.getTime())
    .map((i) => ({
      code: i.code,
      severity: i.severity,
      category: problemCategory(i.code),
      source: problemSource(i.code),
      field: i.field && i.field.length <= 64 && FIELD_RE.test(i.field) ? i.field : null,
      hasSuggestion: hasCandidates(i.suggestion),
    }));

  const editable = VALIDATABLE_STATUSES.includes(o.status) && !active;
  const actor = ctx.actor;
  const available = {
    createWaybill: can(actor, "waybills.create") && o.status === "awaiting_review" && !active,
    reissue: can(actor, "waybills.manage") && can(actor, "waybills.create") && Boolean(active && isReissuable(active, o.status)),
    cancelWaybill: can(actor, "waybills.manage") && Boolean(active && active.status === "created" && !active.handedOverAt),
    editData: can(actor, "orders.edit") && editable,
    acceptSuggestions: can(actor, "orders.edit") && editable && problems.some((p) => p.hasSuggestion),
  };

  // Сторінка замовлення; активна накладна — посилання-ресурс (gid + mimeType наміру shipment_edit); створення накладної —
  // сторінка /bulk/waybills.create з цим номером (намір створення не має value — gid тут не застосовується).
  const results: Output["results"] = [appLink(`/orders/${o.id}`)];
  if (active) results.push(shipmentLink(active.id, o.orderNumber));
  if (available.createWaybill) {
    results.push(appLink(`/bulk/waybills.create?orders=${encodeURIComponent(o.orderNumber.replace(/^#/, ""))}`));
  }

  return {
    orderNumber: o.orderNumber,
    orderId: o.id,
    status: o.status,
    countryCode: o.shipCountryCode?.trim().toUpperCase() || null,
    placedOn: businessDate(o.placedAt),
    priority: priorityCode(o.priority),
    automationPaused: o.automationPaused,
    shopifyLinesPending: shopifyLinesPending(o),
    items: items.slice(0, L.orderItems),
    itemsTotal: items.length,
    problems: problems.slice(0, L.orderProblems),
    problemsTotal: problems.length,
    shipment: shown
      ? {
          shipmentId: shown.id,
          state: shown.status,
          carrierCode: shown.carrierCode.slice(0, 40),
          mode: shown.mode,
          trackingStatus: shown.trackingStatus && CODE_RE.test(shown.trackingStatus) ? shown.trackingStatus : null,
          handedOver: shown.handedOverAt !== null,
          delivered: shown.deliveredAt !== null,
          createdOn: businessDate(shown.createdAt),
        }
      : null,
    packing: packing ? { status: packing.status } : null,
    available,
    results,
  };
}
