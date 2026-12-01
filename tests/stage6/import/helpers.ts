/**
 * Етап 6, WP5: спільне для тестів імпорту рахунків і статистики доставки (PGlite; TEST_DATABASE_URL — PostgreSQL).
 * Замовлення з фактами так, як їх записали б етапи 2–5 і WP3 (продажі Shopify, відправлення з номером накладної,
 * «розрахунок перевізника» WP5, зовнішні номери), фінанси — СПРАВЖНІЙ syncOrderFinance (WP4). Документи перевізника —
 * CSV / XLSX, зібрані з документів еталонної моделі (tests/stage6/reference/golden/shipping.ts) і пропущені через
 * СПРАВЖНІ сервіси імпорту. Усе вигадане, без персональних даних.
 */
import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "~/db/client.server";
import { financeEntries, orderSales, orderShopifyFinance, orderTransactions, orders, shipmentCostEstimates, shipments } from "~/db/schema";
import { SYSTEM_ACTOR, type Actor } from "~/domain/permissions";
import { recordExternalWaybills } from "~/modules/finance/core/waybills.server";
import { emptySnapshot } from "~/modules/finance-sync/snapshot";
import { checkImport, inspectImport, saveImport, type CheckImportInput, type RawImportMeta } from "~/modules/finance-import/import.server";
import type { CarrierImportProfile } from "~/modules/finance-import/profile";
import { carrierImportProfileSchema } from "~/modules/finance-import/profile";
import { syncOrderFinance } from "~/modules/order-finance/sync.server";
import type { ServiceContext } from "~/server/types";
import type { RefCarrierDocument } from "../reference/model";
import { createTestEnv, OWNER, type TestEnv } from "../../helpers";

export { OWNER };

export async function openImportEnv(): Promise<TestEnv> {
  return createTestEnv({ seed: false });
}

/** Контекст власника з фіксованим «зараз» і режимом (production — курси nbu / вручну, як у золотих WP4). */
export function ctxAt(env: TestEnv, now: string, mode: "demo" | "production" = "production", actor: Actor = OWNER): ServiceContext {
  return { ...env.ctx(actor), mode, now: () => new Date(now) };
}

export { insertRefRates } from "../order-finance/golden-helpers";

let seq = 0;

export interface ShipOrderSpec {
  currency?: string;
  country?: string;
  /** ISO-момент оформлення (і продажів). */
  placedAt: string;
  /** ISO-момент передачі перевізнику (визнання); null — не передано. */
  handedOverAt?: string | null;
  products?: string;
  shippingPaid?: string | null;
  waybills?: Array<{ number: string; carrier?: string; weightGrams?: number | null; estimate?: string | null; cancelled?: boolean; country?: string }>;
  external?: Array<{ number: string; carrier?: string | null }>;
  /** Синхронізувати фінанси (WP4) із now = момент передачі (або оформлення). */
  sync?: boolean;
  /** Статус замовлення (типово delivered, якщо передано, інакше paid); «delivered» без відправлень — поза застосунком. */
  status?: "paid" | "delivered" | "cancelled";
}

export interface ShipOrder {
  orderId: string;
  orderNumber: string;
  shipmentIds: string[];
  externalIds: string[];
}

/** Замовлення з продажами Shopify (товари + доставка), відправленнями з номерами й оцінкою перевізника. */
export async function createShipOrder(db: Db, spec: ShipOrderSpec): Promise<ShipOrder> {
  seq++;
  const currency = spec.currency ?? "EUR";
  const placedAt = new Date(spec.placedAt);
  const handedOver = spec.handedOverAt ? new Date(spec.handedOverAt) : null;
  const products = spec.products ?? "100.00";
  const orderNumber = `#S${process.pid % 1000}-${seq}`;
  const [o] = await db
    .insert(orders)
    .values({
      source: "shopify",
      shopifyOrderId: `gid://shopify/Order/9${process.pid}${seq}`,
      orderNumber,
      status: spec.status ?? (handedOver ? "delivered" : "paid"),
      financialStatus: "paid",
      currency,
      subtotal: products,
      total: products,
      placedAt,
      shipCountryCode: spec.country ?? "DE",
    })
    .returning({ id: orders.id });
  const orderId = o!.id;
  const snapshot = emptySnapshot();
  snapshot.status = { sales: "complete", transactions: "complete", fees: "complete", refunds: "complete" };
  await db.insert(orderShopifyFinance).values({ orderId, shopCurrency: currency, presentmentCurrency: currency, displayFinancialStatus: "PAID", paymentGatewayNames: ["manual"], journeyReady: true, snapshot: snapshot as unknown as Record<string, unknown> });
  const sale = async (lineType: "PRODUCT" | "SHIPPING", amount: string) =>
    db.insert(orderSales).values({
      orderId,
      shopifySaleId: `gid://shopify/Sale/${randomUUID()}`,
      agreementId: `gid://shopify/Agreement/${orderId}`,
      agreementKind: "order",
      happenedAt: placedAt,
      actionType: "ORDER",
      lineType,
      quantity: lineType === "PRODUCT" ? 1 : null,
      totalAmount: amount,
      totalTax: "0.00",
      currency,
      pTotalAmount: amount,
      pTotalTax: "0.00",
      pCurrency: currency,
      source: "shopify",
      fetchedAt: placedAt,
    });
  await sale("PRODUCT", products);
  if (spec.shippingPaid) await sale("SHIPPING", spec.shippingPaid);
  await db.insert(orderTransactions).values({
    orderId,
    shopifyTransactionId: `gid://shopify/OrderTransaction/${randomUUID()}`,
    kind: "SALE",
    status: "SUCCESS",
    gateway: "manual",
    amount: products,
    currency,
    processedAt: placedAt,
    fetchedAt: placedAt,
  });
  const shipmentIds: string[] = [];
  for (const w of spec.waybills ?? []) {
    const carrier = w.carrier ?? "nova_post";
    const [s] = await db
      .insert(shipments)
      .values({
        orderId,
        carrierCode: carrier,
        mode: "test",
        status: w.cancelled ? "cancelled" : "created",
        carrierReference: `REF-${randomUUID()}`,
        waybillNumber: w.number,
        trackingNumber: w.number,
        chargeableWeightGrams: w.weightGrams ?? null,
        handedOverAt: w.cancelled ? null : handedOver,
        requestSnapshot: { destinationCountry: w.country ?? spec.country ?? "DE", customs: { incoterm: "DAP" } },
        createdBy: "test-staff",
      })
      .returning({ id: shipments.id });
    shipmentIds.push(s!.id);
    if (w.estimate) {
      await db.insert(shipmentCostEstimates).values({ shipmentId: s!.id, carrierCode: carrier, kind: "carrier_reported", amount: w.estimate, currency: "UAH", currencyAssumed: true, source: "nova_post_create", chargeableWeightGrams: w.weightGrams ?? null });
    }
  }
  const externalIds: string[] = [];
  if (spec.external?.length) {
    await db.transaction((tx) => recordExternalWaybills(tx, SYSTEM_ACTOR, { orderId, source: "shopify_fulfillment", numbers: spec.external!.map((e) => ({ number: e.number, carrierCode: e.carrier ?? null })) }));
    const rows = await db.execute(sql`select id from order_external_waybills where order_id = ${orderId} order by created_at, id`);
    const list = (rows as unknown as { rows?: Array<{ id: string }> }).rows ?? (rows as unknown as Array<{ id: string }>);
    externalIds.push(...list.map((r) => r.id));
  }
  if (spec.sync !== false) {
    const now = new Date((handedOver ?? placedAt).getTime() + 3600_000);
    await db.transaction((tx) => syncOrderFinance(tx, SYSTEM_ACTOR, orderId, { now }));
  }
  return { orderId, orderNumber, shipmentIds, externalIds };
}

/** Профіль колонок CSV тестових документів: Номер ЕН; Послуга; Сума; Валюта; Дата послуги; Вага, кг. */
export const TEST_PROFILE: CarrierImportProfile = carrierImportProfileSchema.parse({
  columns: { waybill: 0, service: 1, amount: 2, currency: 3, serviceDate: 4, weight: 5 },
  decimalSeparator: ",",
  dateFormat: "dd.mm.yyyy",
  weightUnit: "kg",
});

const ddmmyyyy = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;
const comma = (amount: string) => amount.replace(".", ",");

/** Документ моделі → CSV (вигаданий формат за словником §7.3; НЕ формат реальних файлів перевізника). */
export function csvOfDocument(doc: Pick<RefCarrierDocument, "rows">, extraHeader = ""): string {
  const lines = ["Номер ЕН;Послуга;Сума;Валюта;Дата послуги;Вага, кг" + extraHeader];
  for (const r of doc.rows) {
    const number = r.number === null ? "" : String(r.number);
    const weight = r.chargedWeightGrams ? comma(String(r.chargedWeightGrams / 1000)) : "";
    lines.push([number, r.service, comma(r.amount), r.currency, r.chargeDate ? ddmmyyyy(r.chargeDate) : "", weight].join(";"));
  }
  return `${lines.join("\n")}\n`;
}

export interface DocInput {
  doc: RefCarrierDocument;
  carrier?: string;
  accountRef?: string;
  /** Перекрити текст CSV (напр. «ті самі байти»). */
  csv?: string;
}

export function metaOf(input: DocInput): RawImportMeta {
  const d = input.doc;
  return {
    carrierCode: input.carrier ?? d.carrier,
    accountRef: input.accountRef ?? d.accountRef,
    documentKind: d.kind,
    invoiceNumber: d.invoiceNumber,
    invoiceDate: d.invoiceDate,
    controlTotal: d.total?.amount ?? "",
    controlCurrency: d.total?.currency ?? "",
  };
}

export function checkInputOf(input: DocInput, extra: Partial<CheckImportInput> = {}): CheckImportInput {
  return {
    upload: { kind: "text", text: input.csv ?? csvOfDocument(input.doc) },
    meta: metaOf(input),
    mapping: { sheetIndex: 0, headerRow: 1, profile: TEST_PROFILE },
    ...extra,
  };
}

/** Перевірка (крок 3) і збереження (крок 4) тим самим вмістом. */
export async function importDocument(
  ctx: ServiceContext,
  input: DocInput,
  opts: { replace?: { reason: string }; confirmSeparate?: { reason: string }; confirmTotalMismatch?: boolean; replaceManual?: boolean; operationId?: string } = {},
) {
  const check = await checkImport(ctx, checkInputOf(input, { replace: opts.replace ?? null, confirmSeparate: opts.confirmSeparate ?? null }));
  if (!check.ok) throw new Error(`check refused: ${check.refusal.code}`);
  const save = await saveImport(ctx, {
    ...checkInputOf(input, { replace: opts.replace ?? null, confirmSeparate: opts.confirmSeparate ?? null }),
    operationId: opts.operationId ?? randomUUID(),
    expectedSha256: check.sha256,
    confirmTotalMismatch: opts.confirmTotalMismatch,
    replaceManual: opts.replaceManual,
  });
  return { check, save };
}

export { inspectImport };

const reversals = alias(financeEntries, "fe_t_rev");

/** Записи журналу (усі; з ознакою «сторновано»). */
export async function entriesWhere(db: Db, where: ReturnType<typeof eq> | ReturnType<typeof and>) {
  const rows = await db.select().from(financeEntries).where(where).orderBy(asc(financeEntries.seq));
  return rows;
}

/** Діючі записи (не сторно й не сторновані). */
export async function activeEntriesWhere(db: Db, where: ReturnType<typeof eq> | ReturnType<typeof and>) {
  return db
    .select()
    .from(financeEntries)
    .where(and(where, isNull(financeEntries.reversesEntryId), notExists(db.select({ one: sql`1` }).from(reversals).where(eq(reversals.reversesEntryId, financeEntries.id)))))
    .orderBy(asc(financeEntries.seq));
}

export const tuple = (e: { category: string; amount: string; currency: string; recognizedOn: string; fxOn: string }) => `${e.category}|${e.amount}|${e.currency.trim()}|${e.recognizedOn}|${e.fxOn}`;
