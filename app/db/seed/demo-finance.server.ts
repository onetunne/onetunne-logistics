/**
 * Етап 6, WP11: ВИГАДАНІ фінансові демо-дані (docs/stage6-design.md §19). Сигнатура — contracts.ts SeedDemoFinance;
 * точка підключення — кінець seedDemoData (app/db/seed/seed.server.ts, файл не змінюється). Дані — demo-finance-data.ts
 * (за номером замовлення), рахунок перевізника — fixtures/demo-carrier-invoice-1.ts (рядкові константи CSV).
 *
 * Усе — через ТІ САМІ сервіси, що й робочий режим: курси (WP1 seedDemoRates, createFxConversion), налаштування фінансів
 * (saveFinanceSettings), правила комісій (WP6 saveFeeRule), ручна собівартість (WP2 saveManualCost), перебудова оцінки
 * складу (WP2 rebuildValuationForDemo) і фінансів замовлень (WP4 rebuildOrderFinanceForDemo / syncOrderFinanceMany),
 * виробництво й склад (етап 5: createBatch → startProduction → receiveProduction → closeBatch, updateBatchCosts,
 * receiveStock, markDefective, repairDefective), оцінка перевізника (WP5 recordCarrierEstimate), імпорт рахунку
 * (WP5 checkImport → saveImport), chargeback (WP4 saveOrderChargeback), партнери (WP7 createPartner, createPayout),
 * витрати й суми періоду (WP6 createExpense), підтвердження місяця (WP6 confirmMonthItems). Прямі записи — лише там,
 * де §19 прямо це передбачає: «факти у формі Shopify» (order_shopify_finance, order_sales, order_transactions,
 * order_transaction_fees, order_refunds/_lines, order_disputes — source = demo; синхронізації Shopify в демо немає),
 * демо-відправлення історії (етап 3: shipments, події відстеження), ціни зі знижкою в уже вставлених позиціях
 * (discounted_unit_price, subtotal, total), `stores.shop_currency` демо-магазину, ознака тестового замовлення
 * (orders.shopify_test), і — як demo-history.server.ts — перенесення дат рухів історії та поглинання їх рухом opening
 * (історія відбулася ДО знімка Shopify: кінцеві залишки складу не змінюються).
 *
 * Ідемпотентно: детерміновані uuid (demoUuid), ключі demo:* / ret:demo:*, operationId сервісів — повтор дає «дубль»; уся
 * процедура — один раз на демо-базу (запис журналу дій `demo.finance_seeded`): демо-база, заповнена до етапу 6, отримує
 * фінансові дані один раз під час запуску (дати — від цього моменту). resetDemoData видаляє все (FINANCE_DEMO_RESET_TABLES
 * + таблиці етапів 1–5). Дати — від ctx.now() за Києвом.
 *
 * Місяці: M0 — поточний, M1 — минулий (відкритий: «Можна закрити» або перелік того, чого бракує), M2 — позаминулий
 * (дані повні: усі його замовлення `final`, підтвердження чек-листа внесено) — ЗАКРИТИЙ останнім ідемпотентним кроком
 * (WP11b, §19 п. 13–14): справжнє закриття WP6 closeMonth (остаточні знімки в КОЖНІЙ валюті показу через WP8
 * buildReportData, «Чистий прибуток») і один знімок, збережений вручну (ядро saveReportSnapshot, source = manual). Демо-
 * база, заповнена до цього кроку, отримує закриття свого позаминулого місяця один раз (позначка кроку `close`).
 *
 * Тести: фінансові демо-дані засіваються в демо-режимі застосунку завжди; у Vitest — лише на явний запит
 * (`DEMO_FINANCE_SEED_ENV` = "1"): тести інших пакетів засівають власні курси й факти на ті самі місяці
 * (docs/stage6-design.md §21.5 «Відхилення кроку S2 (WP11a)»).
 */
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "~/db/client.server";
import {
  auditLog,
  carrierInvoices,
  financeChangeLog,
  financeReportSnapshots,
  inventoryBalances,
  inventoryMovements,
  orderDisputes,
  orderLineItems,
  orderRefundLines,
  orderRefunds,
  orderSales,
  orderShopifyFinance,
  orderTransactionFees,
  orderTransactions,
  orders,
  partners,
  productVariants,
  productionBatchLines,
  productionBatches,
  productionReceiptLines,
  shipmentEvents,
  shipmentTrackingEvents,
  shipments,
  stockItems,
  stores,
} from "~/db/schema";
import { makeActor, SYSTEM_ACTOR, type Actor } from "~/domain/permissions";
import { testCarrierReportedCost, TEST_CARRIER_CODE } from "~/integrations/carriers/test-carrier";
import { DomainError } from "~/lib/errors";
import { logger } from "~/lib/logger.server";
import { fromMinor, toMinor } from "~/lib/money";
import { addDays, addMonths, businessDate, monthEnd, monthStart } from "~/lib/periods";
import { writeAudit } from "~/modules/audit/audit.server";
import { rebuildValuationForDemo } from "~/modules/costing/backfill.server";
import { saveManualCost, type SaveManualCostInput } from "~/modules/costing/manual-costs.server";
import { createExpense, type ExpenseInput } from "~/modules/expenses/expenses.server";
import { saveFeeRule } from "~/modules/expenses/fee-rules.server";
import { checkImport, saveImport, type CheckImportInput } from "~/modules/finance-import/import.server";
import { reconcileOrder, type ReconcileSale, type ReconcileTransaction } from "~/modules/finance-sync/reconcile";
import { emptySnapshot, type OrderShopifySnapshot, type StoredMoney } from "~/modules/finance-sync/snapshot";
import type { SeedDemoFinance } from "~/modules/finance/core/contracts";
import { lockFinanceOrders } from "~/modules/finance/core/locks.server";
import { loadFinanceSettings, saveFinanceSettings } from "~/modules/finance/core/settings.server";
import { saveReportSnapshot } from "~/modules/finance/core/snapshots.server";
import { DEFAULT_STORE_ID } from "~/modules/finance/core/store.server";
import { closeMonth, confirmMonthItems, loadPeriodRow } from "~/modules/finance/periods/periods.server";
import { buildReportData } from "~/modules/finance-analytics/report-data.server";
import { createFxConversion } from "~/modules/fx/conversions.server";
import { seedDemoRates } from "~/modules/fx/demo-rates.server";
import { convertAmount, UAH_SCALED_RATE } from "~/modules/fx/convert";
import { rateFor } from "~/modules/fx/rate-for.server";
import { inventoryKeys } from "~/modules/inventory/keys";
import { applyMovements, ensureStockItemsForVariants, lockBalances } from "~/modules/inventory/ledger.server";
import { getDefaultWarehouse } from "~/modules/inventory/warehouse.server";
import { saveOrderChargeback } from "~/modules/order-finance/actions.server";
import { rebuildOrderFinanceForDemo, syncOrderFinanceMany } from "~/modules/order-finance/sync.server";
import { createPartner, getPartnerDetail } from "~/modules/partners/partners.server";
import { createPayout } from "~/modules/partners/payouts.server";
import { closeBatch, createBatch, receiveProduction, startProduction, updateBatchCosts } from "~/modules/production/batches.server";
import { recordCarrierEstimate } from "~/modules/shipping-costs/estimates.server";
import { markDefective, receiveStock, repairDefective } from "~/modules/warehouse/operations.server";
import type { ServiceContext } from "~/server/types";
import {
  DEMO_ADS,
  DEMO_BANK_FEE,
  DEMO_DELIVERY_DAYS,
  DEMO_DUTY,
  DEMO_EUR_BATCH,
  DEMO_EXTRA_BILLED_GRAMS,
  DEMO_FEE_RULES,
  DEMO_FEE_RULES_DAYS_BACK,
  DEMO_FX_EXCHANGE,
  DEMO_GATEWAYS,
  DEMO_MANUAL_COST_CURRENCY,
  DEMO_MANUAL_COSTS,
  DEMO_ORDER_FINANCE,
  DEMO_OWNER_ID,
  DEMO_PACKAGING_TOTAL,
  DEMO_PARTNER_FIXED_FEE,
  DEMO_PARTNERS,
  DEMO_PAYPAL_SUM_EXTRA_PERMILLE,
  DEMO_REPAIR,
  DEMO_SERVICES,
  DEMO_SHIPPING_TABLE,
  DEMO_SHOP_CURRENCY,
  DEMO_SHOPIFY_PLAN,
  DEMO_SINGLE_TAX,
  DEMO_STORAGE,
  DEMO_UNMATCHED,
  HISTORY_BY_NUMBER,
  SCENARIO_BY_NUMBER,
  demoOrderMoney,
  demoParcelWeightGrams,
  demoWaybillNumber,
  invoiceLineAmount,
  paypalRuleFee,
  platformThirdPartyFee,
  shopifyPaymentsFee,
  type DemoOrderFinance,
  type DemoOrderMoney,
} from "./demo-finance-data";
import { DEMO_PRODUCTS } from "./demo-data";
import { demoUuid } from "./demo-history.server";
import {
  DEMO_INVOICE_ACCOUNT,
  DEMO_INVOICE_HEADER_ROW,
  DEMO_INVOICE_NUMBER_PREFIX,
  DEMO_INVOICE_PROFILE,
  DEMO_SERVICE_DELIVERY,
  demoCarrierInvoiceCsv,
  demoInvoiceRowsTotal,
  type DemoInvoiceRow,
} from "./fixtures/demo-carrier-invoice-1";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** Змінна середовища Vitest, що вмикає фінансові демо-дані в тестовій базі (див. шапку). */
export const DEMO_FINANCE_SEED_ENV = "OT_DEMO_FINANCE_SEED";

/** Запис журналу дій «фінансові демо-дані створено» — ознака «один раз на демо-базу». */
export const DEMO_FINANCE_SEEDED_ACTION = "demo.finance_seeded";

/** Демо-власник: дії власника в демо (історія змін, posted_by) — той самий id, що й власник демо-режиму. */
export const DEMO_FINANCE_OWNER: Actor = makeActor({ id: DEMO_OWNER_ID, displayName: "Demo Owner", role: "owner" });

/** Детермінований uuid фінансових демо-даних (простір імен demo-history: `finance:<назва>`). */
export const financeDemoUuid = (name: string) => demoUuid(`finance:${name}`);

/** Чи засівати фінансові демо-дані (демо-режим — завжди; Vitest — лише з DEMO_FINANCE_SEED_ENV = "1"). */
export function demoFinanceSeedEnabled(): boolean {
  if (!process.env.VITEST) return true;
  return process.env[DEMO_FINANCE_SEED_ENV] === "1";
}

export async function isDemoFinanceSeeded(db: DbOrTx): Promise<boolean> {
  const [row] = await db.select({ id: auditLog.id }).from(auditLog).where(eq(auditLog.action, DEMO_FINANCE_SEEDED_ACTION)).limit(1);
  return Boolean(row);
}

// ---------------------------------------------------------------------------------------------------------------
// Календар демо (Київ)
// ---------------------------------------------------------------------------------------------------------------

export interface DemoCalendar {
  now: Date;
  today: string;
  /** Перший день поточного, минулого, позаминулого й попереднього місяців. */
  m0: string;
  m1: string;
  m2: string;
  m3: string;
}

export function demoCalendar(now: Date): DemoCalendar {
  const today = businessDate(now);
  const m0 = monthStart(today);
  return { now, today, m0, m1: addMonths(m0, -1), m2: addMonths(m0, -2), m3: addMonths(m0, -3) };
}

const minDate = (a: string, b: string) => (a <= b ? a : b);
const maxDate = (a: string, b: string) => (a >= b ? a : b);
const comma = (amount: string) => amount.replace(".", ",");

// ---------------------------------------------------------------------------------------------------------------
// Демо-замовлення в базі
// ---------------------------------------------------------------------------------------------------------------

interface DemoLine {
  id: string;
  variantId: string | null;
  sku: string | null;
  quantity: number;
  unitPrice: string;
  position: number;
}

interface DemoOrder {
  id: string;
  number: string;
  status: string;
  placedAt: Date;
  country: string | null;
  shippingPaid: string;
  fin: DemoOrderFinance;
  items: Array<{ variant: string; quantity: number }>;
  lines: DemoLine[];
  money: DemoOrderMoney;
  /** Історія продажів (а не сценарне замовлення). */
  history: boolean;
}

/** Демо-замовлення з фінансовими властивостями (позиції з бази за SKU). Невідомий варіант — замовлення пропускається. */
async function loadDemoOrders(db: DbOrTx): Promise<DemoOrder[]> {
  const numbers = Object.keys(DEMO_ORDER_FINANCE);
  const rows = await db
    .select({ id: orders.id, number: orders.orderNumber, status: orders.status, placedAt: orders.placedAt, country: orders.shipCountryCode, shippingPaid: orders.shippingPaid, source: orders.source })
    .from(orders)
    .where(and(inArray(orders.orderNumber, numbers), eq(orders.source, "demo")))
    .orderBy(asc(orders.orderNumber));
  if (rows.length === 0) return [];
  const lineRows = await db
    .select({ id: orderLineItems.id, orderId: orderLineItems.orderId, variantId: orderLineItems.variantId, sku: orderLineItems.sku, quantity: orderLineItems.quantity, unitPrice: orderLineItems.unitPrice, position: orderLineItems.position })
    .from(orderLineItems)
    .where(inArray(orderLineItems.orderId, rows.map((r) => r.id)))
    .orderBy(asc(orderLineItems.position), asc(orderLineItems.id));
  const out: DemoOrder[] = [];
  for (const r of rows) {
    const history = HISTORY_BY_NUMBER.get(r.number);
    const scenario = SCENARIO_BY_NUMBER.get(r.number);
    const seedItems = history?.items ?? scenario?.items;
    if (!seedItems) continue;
    const lines = lineRows.filter((l) => l.orderId === r.id);
    // Позиції в базі — у порядку сіда (варіанти, яких бракує в каталозі, сід пропустив).
    const items = seedItems.filter((i) => lines.some((l) => l.sku === skuOf(i.variant)));
    if (items.length !== lines.length) continue;
    const fin = DEMO_ORDER_FINANCE[r.number]!;
    out.push({
      id: r.id,
      number: r.number,
      status: r.status,
      placedAt: r.placedAt,
      country: r.country?.trim().toUpperCase() ?? null,
      shippingPaid: r.shippingPaid,
      fin,
      items,
      lines: lines.map((l) => ({ id: l.id, variantId: l.variantId, sku: l.sku, quantity: l.quantity, unitPrice: l.unitPrice, position: l.position })),
      money: demoOrderMoney(items, r.shippingPaid, fin),
      history: Boolean(history),
    });
  }
  return out;
}

const SKU_BY_KEY = new Map(DEMO_PRODUCTS.flatMap((p) => p.variants.map((v) => [v.key, v.sku] as const)));
const skuOf = (variantKey: string) => SKU_BY_KEY.get(variantKey) ?? null;

/** Дата передачі перевізнику (історія): оформлено + 1 день. */
const handoverOf = (o: DemoOrder) => new Date(o.placedAt.getTime() + DAY_MS);

// ---------------------------------------------------------------------------------------------------------------
// Контексти
// ---------------------------------------------------------------------------------------------------------------

type Ctx = ServiceContext;
const ownerCtx = (ctx: Ctx, at?: Date): Ctx => ({ ...ctx, mode: "demo", actor: DEMO_FINANCE_OWNER, now: at ? () => at : ctx.now });
/** Момент події в минулому за датою (12:00 за Києвом приблизно — 10:00 UTC). */
const atNoon = (date: string) => new Date(`${date}T10:00:00.000Z`);

// ---------------------------------------------------------------------------------------------------------------
// Крок 1. Магазин і налаштування (§19 п. 1, таблиця прогнозу доставки власника)
// ---------------------------------------------------------------------------------------------------------------

async function seedStoreAndSettings(ctx: Ctx): Promise<void> {
  // Валюта демо-магазину — як демо-замовлення (у робочому режимі її записує синхронізація Shopify один раз).
  await ctx.db.update(stores).set({ shopCurrency: DEMO_SHOP_CURRENCY }).where(and(eq(stores.id, DEFAULT_STORE_ID), isNull(stores.shopCurrency)));
  const owner = ownerCtx(ctx);
  const { loadSettings } = await import("~/modules/settings/settings.server");
  const current = (await loadSettings(ctx.db)).values.finance;
  const wanted = [...DEMO_SHIPPING_TABLE];
  const same =
    current.shippingForecast.byCountry.length === wanted.length &&
    wanted.every((w) => current.shippingForecast.byCountry.some((r) => r.country === w.country && toMinor(r.amount) === toMinor(w.amount) && r.currency === w.currency));
  if (!same) {
    await saveFinanceSettings(owner, { shippingForecast: { ...current.shippingForecast, byCountry: wanted } }, { reason: "(демо) таблиця прогнозу доставки" });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Крок 2. Ціни зі знижкою в позиціях (§19 вступ, п. 5) і ознаки замовлень (тестове, статус оплати)
// ---------------------------------------------------------------------------------------------------------------

async function seedOrderProperties(ctx: Ctx, list: readonly DemoOrder[]): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    for (const o of list) {
      if (o.fin.discount) {
        for (const [i, line] of o.lines.entries()) {
          const m = o.money.lines[i]!;
          await tx.update(orderLineItems).set({ discountedUnitPrice: m.discountedUnitPrice }).where(eq(orderLineItems.id, line.id));
        }
        await tx.update(orders).set({ subtotal: o.money.subtotal, total: o.money.total }).where(eq(orders.id, o.id));
      }
      if (o.fin.test) await tx.update(orders).set({ shopifyTest: true }).where(eq(orders.id, o.id));
      const financial = o.fin.fullRefundAfterPayout || o.fin.fullRefundBeforeShipment ? "refunded" : o.fin.partialReturn ? "partially_refunded" : null;
      if (financial) await tx.update(orders).set({ financialStatus: financial }).where(eq(orders.id, o.id));
    }
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Крок 3. Демо-відправлення історії (§19 п. 7): тестовий перевізник, передача + 1 день, доставка + 5–9 днів
// ---------------------------------------------------------------------------------------------------------------

export interface DemoShipmentPlan {
  orderId: string;
  number: string;
  shipmentId: string;
  waybill: string;
  weightGrams: number;
  handedOverAt: Date;
  deliveredAt: Date | null;
  country: string;
  ddp: boolean;
  estimate: string;
}

async function seedHistoryShipments(ctx: Ctx, list: readonly DemoOrder[], cal: DemoCalendar): Promise<DemoShipmentPlan[]> {
  const plans: DemoShipmentPlan[] = [];
  await ctx.db.transaction(async (tx) => {
    for (const o of list) {
      if (!o.history || o.fin.shippedOutside || !o.country) continue;
      const weight = demoParcelWeightGrams(o.items);
      const handedOverAt = handoverOf(o);
      const days = DEMO_DELIVERY_DAYS[o.country] ?? 7;
      const deliveredFull = new Date(handedOverAt.getTime() + days * DAY_MS);
      const latest = new Date(cal.now.getTime() - 12 * HOUR_MS);
      const deliveredAt = o.fin.carrierReturnCode ? null : deliveredFull < latest ? deliveredFull : latest;
      const snapshot = { demo: true, destinationCountry: o.country, customs: { incoterm: o.fin.ddp ? "DDP" : "DAP" } };
      const createdAt = new Date(o.placedAt.getTime() + 3 * HOUR_MS);
      if (o.fin.cancelledFirstWaybill) {
        // Перша накладна скасована до передачі (покоління 1), діє друга (покоління 2).
        await tx
          .insert(shipments)
          .values({
            id: financeDemoUuid(`shipment:${o.number}:1`),
            orderId: o.id,
            carrierCode: TEST_CARRIER_CODE,
            mode: "test",
            status: "cancelled",
            carrierReference: `DEMO-FIN-${o.number.replace("#", "")}-1`,
            generation: 1,
            waybillNumber: demoWaybillNumber(o.number, 2),
            trackingNumber: demoWaybillNumber(o.number, 2),
            chargeableWeightGrams: weight,
            actualWeightGrams: weight,
            declaredValue: o.money.subtotal,
            currency: DEMO_SHOP_CURRENCY,
            requestSnapshot: snapshot,
            trackingStatus: "cancelled",
            createdBy: "demo",
            createdAt,
            updatedAt: new Date(createdAt.getTime() + HOUR_MS),
          })
          .onConflictDoNothing();
      }
      const generation = o.fin.cancelledFirstWaybill ? 2 : 1;
      const id = financeDemoUuid(`shipment:${o.number}:${generation}`);
      const waybill = demoWaybillNumber(o.number);
      const created = o.fin.cancelledFirstWaybill ? new Date(createdAt.getTime() + 2 * HOUR_MS) : createdAt;
      const returnAt = new Date(handedOverAt.getTime() + 3 * DAY_MS);
      const last = deliveredAt ?? returnAt;
      const inserted = await tx
        .insert(shipments)
        .values({
          id,
          orderId: o.id,
          carrierCode: TEST_CARRIER_CODE,
          mode: "test",
          status: "created",
          carrierReference: `DEMO-FIN-${o.number.replace("#", "")}-${generation}`,
          generation,
          waybillNumber: waybill,
          trackingNumber: waybill,
          chargeableWeightGrams: weight,
          actualWeightGrams: weight,
          declaredValue: o.money.subtotal,
          currency: DEMO_SHOP_CURRENCY,
          requestSnapshot: snapshot,
          trackingStatus: o.fin.carrierReturnCode ? "exception" : deliveredAt ? "delivered" : "in_transit",
          carrierStatusCode: o.fin.carrierReturnCode ? "TEST-RETURN" : null,
          carrierStatusText: o.fin.carrierReturnCode ? "Повернення (замовив відправник)" : null,
          carrierStatusAt: last,
          lastTrackedAt: last,
          handedOverAt,
          deliveredAt,
          createdBy: "demo",
          createdAt: created,
          updatedAt: last,
        })
        .onConflictDoNothing()
        .returning({ id: shipments.id });
      const cost = testCarrierReportedCost(weight);
      plans.push({ orderId: o.id, number: o.number, shipmentId: id, waybill, weightGrams: weight, handedOverAt, deliveredAt, country: o.country, ddp: Boolean(o.fin.ddp), estimate: cost!.amount });
      if (inserted.length === 0) continue;
      await recordCarrierEstimate(tx, { shipmentId: id, carrierCode: TEST_CARRIER_CODE, reportedCost: cost, chargeableWeightGrams: weight, mode: "demo", capturedAt: created });
      // Події відстеження (без персональних даних): прийнято → у дорозі → [невдала спроба] → доставлено / повернення.
      const events: Array<{ status: string; code: string; at: Date; description: string }> = [
        { status: "accepted", code: "", at: handedOverAt, description: "Прийнято перевізником (демо)" },
        { status: "in_transit", code: "", at: new Date(handedOverAt.getTime() + DAY_MS), description: "У дорозі (демо)" },
      ];
      if (o.fin.deliveryProblem && deliveredAt) {
        events.push({ status: "failed_attempt", code: "", at: new Date(deliveredAt.getTime() - DAY_MS), description: "Невдала спроба доставки (демо)" });
      }
      if (o.fin.carrierReturnCode) events.push({ status: "exception", code: "TEST-RETURN", at: returnAt, description: "Повернення (замовив відправник)" });
      else if (deliveredAt) events.push({ status: "delivered", code: "", at: deliveredAt, description: "Доставлено (демо)" });
      await tx
        .insert(shipmentTrackingEvents)
        .values(events.map((e) => ({ shipmentId: id, status: e.status, code: e.code, occurredAt: e.at, description: e.description, createdAt: e.at })))
        .onConflictDoNothing();
      await tx.insert(shipmentEvents).values({ shipmentId: id, type: "handed_over", message: "tracking", data: { demo: true }, createdAt: handedOverAt });
    }
  });
  return plans;
}

// ---------------------------------------------------------------------------------------------------------------
// Крок 4. Факти «у формі Shopify» (§19 п. 6) — source = demo; проводить той самий syncOrderFinance (WP4)
// ---------------------------------------------------------------------------------------------------------------

const stored = (amount: string, currency: string, presentment: string | null, pCurrency: string | null): StoredMoney => ({
  amount,
  currency,
  presentmentAmount: presentment,
  presentmentCurrency: pCurrency,
});

interface RefundPlan {
  key: string;
  at: Date;
  kind: "refund" | "return";
  /** Позиції: індекс позиції, кількість. */
  lines: Array<{ index: number; quantity: number }>;
  shipping: boolean;
  restockType: "RETURN" | "NO_RESTOCK" | "CANCEL";
  restocked: boolean;
}

/** Повернення коштів замовлення (за властивостями), що відомі на момент `asOf` (late — після виплати партнеру). */
function refundPlansOf(o: DemoOrder, extra: { refundAfterPayoutAt: Date | null; partialReturnAt: Date | null }): RefundPlan[] {
  const out: RefundPlan[] = [];
  if (o.fin.fullRefundBeforeShipment) {
    out.push({
      key: "cancel",
      at: new Date(o.placedAt.getTime() + 20 * HOUR_MS),
      kind: "refund",
      lines: o.lines.map((_, index) => ({ index, quantity: o.lines[index]!.quantity })),
      shipping: true,
      restockType: "CANCEL",
      restocked: true,
    });
  }
  if (o.fin.partialReturn && extra.partialReturnAt) {
    const index = o.lines.findIndex((l) => l.sku === o.fin.partialReturn!.sku);
    if (index >= 0) out.push({ key: "return", at: extra.partialReturnAt, kind: "return", lines: [{ index, quantity: o.fin.partialReturn.quantity }], shipping: false, restockType: "RETURN", restocked: true });
  }
  if (o.fin.fullRefundAfterPayout && extra.refundAfterPayoutAt) {
    out.push({ key: "full", at: extra.refundAfterPayoutAt, kind: "refund", lines: o.lines.map((l, index) => ({ index, quantity: l.quantity })), shipping: true, restockType: "NO_RESTOCK", restocked: false });
  }
  return out;
}

/**
 * Записує факти замовлення (ідемпотентно за детермінованими id): знімок і звірка (order_shopify_finance), продажі угод
 * замовлення й повернень, транзакції (SALE, REFUND) з комісіями Shopify Payments, повернення з рядками, спір без суми.
 * Синхронізацію фінансів (WP4) викликає викликач.
 */
async function writeDemoFacts(tx: Tx, o: DemoOrder, refunds: readonly RefundPlan[], now: Date): Promise<void> {
  const cur = DEMO_SHOP_CURRENCY;
  const gbp = o.fin.presentmentGbp ? "GBP" : null;
  const pCur = gbp ?? cur;
  const p = (amount: string) => o.money.presentment(amount) ?? amount;
  const gateway = DEMO_GATEWAYS[o.fin.gateway];
  const gid = (kind: string, part: string) => `demo:${kind}:${o.number.replace("#", "")}:${part}`;
  const placedAt = o.placedAt;
  const paidAt = new Date(placedAt.getTime() + 60_000);
  // Продажі угоди замовлення: позиції (зі знижкою; податок у ціні — окремо) і доставка.
  const sales: Array<typeof orderSales.$inferInsert> = [];
  o.money.lines.forEach((m, i) => {
    const line = o.lines[i]!;
    sales.push({
      id: financeDemoUuid(`sale:${o.number}:order:${i}`),
      storeId: DEFAULT_STORE_ID,
      orderId: o.id,
      shopifySaleId: gid("sale", `order-${i}`),
      agreementId: gid("agreement", "order"),
      agreementKind: "order",
      agreementReason: "ORDER",
      happenedAt: placedAt,
      actionType: "ORDER",
      lineType: "PRODUCT",
      quantity: m.quantity,
      lineItemGid: null,
      orderLineItemId: line.id,
      totalAmount: m.total,
      totalTax: m.tax,
      discountBeforeTax: toMinor(m.discount) === 0n ? null : m.discount,
      currency: cur,
      pTotalAmount: p(m.total),
      pTotalTax: p(m.tax),
      pCurrency: pCur,
      source: "demo",
      fetchedAt: now,
    });
  });
  if (toMinor(o.money.shipping) !== 0n) {
    sales.push({
      id: financeDemoUuid(`sale:${o.number}:order:shipping`),
      storeId: DEFAULT_STORE_ID,
      orderId: o.id,
      shopifySaleId: gid("sale", "order-shipping"),
      agreementId: gid("agreement", "order"),
      agreementKind: "order",
      agreementReason: "ORDER",
      happenedAt: placedAt,
      actionType: "ORDER",
      lineType: "SHIPPING",
      quantity: null,
      lineItemGid: null,
      orderLineItemId: null,
      totalAmount: o.money.shipping,
      totalTax: "0.00",
      discountBeforeTax: null,
      currency: cur,
      pTotalAmount: p(o.money.shipping),
      pTotalTax: p("0.00"),
      pCurrency: pCur,
      source: "demo",
      fetchedAt: now,
    });
  }
  // Транзакції: оплата SALE (Shopify Payments — з комісією TransactionFee), повернення REFUND.
  const txs: Array<{ row: typeof orderTransactions.$inferInsert; fee: string | null }> = [
    {
      row: {
        id: financeDemoUuid(`tx:${o.number}:sale`),
        storeId: DEFAULT_STORE_ID,
        orderId: o.id,
        shopifyTransactionId: gid("tx", "sale"),
        parentTransactionId: null,
        kind: "SALE",
        status: "SUCCESS",
        test: Boolean(o.fin.test),
        gateway,
        manualGateway: o.fin.gateway === "bank",
        amount: o.money.total,
        currency: cur,
        pAmount: gbp ? p(o.money.total) : null,
        pCurrency: gbp,
        processedAt: paidAt,
        createdAtShopify: paidAt,
        fetchedAt: now,
      },
      fee: o.fin.gateway === "shopify_payments" ? shopifyPaymentsFee(o.money.total) : null,
    },
  ];
  const refundRows: Array<{ header: typeof orderRefunds.$inferInsert; lines: Array<typeof orderRefundLines.$inferInsert> }> = [];
  for (const r of refunds) {
    let total = 0n;
    const headerId = financeDemoUuid(`refund:${o.number}:${r.key}`);
    const lineRows: Array<typeof orderRefundLines.$inferInsert> = [];
    for (const l of r.lines) {
      const m = o.money.lines[l.index]!;
      const line = o.lines[l.index]!;
      const amount = toMinor(m.discountedUnitPrice) * BigInt(l.quantity);
      const tax = m.quantity > 0 ? (toMinor(m.tax) * BigInt(l.quantity)) / BigInt(m.quantity) : 0n;
      total += amount;
      sales.push({
        id: financeDemoUuid(`sale:${o.number}:${r.key}:${l.index}`),
        storeId: DEFAULT_STORE_ID,
        orderId: o.id,
        shopifySaleId: gid("sale", `${r.key}-${l.index}`),
        agreementId: gid("agreement", r.key),
        agreementKind: r.kind,
        agreementReason: r.kind === "return" ? "RETURN" : "REFUND",
        happenedAt: r.at,
        refundId: gid("refund", r.key),
        actionType: r.kind === "return" ? "RETURN" : "REFUND",
        lineType: "PRODUCT",
        quantity: -l.quantity,
        lineItemGid: null,
        orderLineItemId: line.id,
        totalAmount: fromMinor(-amount),
        totalTax: fromMinor(-tax),
        discountBeforeTax: null,
        currency: cur,
        pTotalAmount: p(fromMinor(-amount)),
        pTotalTax: p(fromMinor(-tax)),
        pCurrency: pCur,
        source: "demo",
        fetchedAt: now,
      });
      lineRows.push({
        id: financeDemoUuid(`refund-line:${o.number}:${r.key}:${l.index}`),
        refundId: headerId,
        shopifyLineItemId: `demo:line:${line.id}`,
        orderLineItemId: line.id,
        quantity: l.quantity,
        restockType: r.restockType,
        restocked: r.restocked,
        subtotal: fromMinor(amount),
        currency: cur,
      });
    }
    if (r.shipping && toMinor(o.money.shipping) !== 0n) {
      total += toMinor(o.money.shipping);
      sales.push({
        id: financeDemoUuid(`sale:${o.number}:${r.key}:shipping`),
        storeId: DEFAULT_STORE_ID,
        orderId: o.id,
        shopifySaleId: gid("sale", `${r.key}-shipping`),
        agreementId: gid("agreement", r.key),
        agreementKind: r.kind,
        agreementReason: "REFUND",
        happenedAt: r.at,
        refundId: gid("refund", r.key),
        actionType: "REFUND",
        lineType: "SHIPPING",
        quantity: null,
        lineItemGid: null,
        orderLineItemId: null,
        totalAmount: fromMinor(-toMinor(o.money.shipping)),
        totalTax: "0.00",
        discountBeforeTax: null,
        currency: cur,
        pTotalAmount: p(fromMinor(-toMinor(o.money.shipping))),
        pTotalTax: p("0.00"),
        pCurrency: pCur,
        source: "demo",
        fetchedAt: now,
      });
    }
    const amount = fromMinor(total);
    refundRows.push({
      header: {
        id: headerId,
        storeId: DEFAULT_STORE_ID,
        orderId: o.id,
        shopifyRefundId: gid("refund", r.key),
        processedAt: r.at,
        createdAtShopify: r.at,
        total: amount,
        currency: cur,
        pTotal: gbp ? p(amount) : null,
        pCurrency: gbp,
        fetchedAt: now,
      },
      lines: lineRows,
    });
    txs.push({
      row: {
        id: financeDemoUuid(`tx:${o.number}:refund:${r.key}`),
        storeId: DEFAULT_STORE_ID,
        orderId: o.id,
        shopifyTransactionId: gid("tx", `refund-${r.key}`),
        parentTransactionId: gid("tx", "sale"),
        kind: "REFUND",
        status: "SUCCESS",
        test: Boolean(o.fin.test),
        gateway,
        manualGateway: o.fin.gateway === "bank",
        amount,
        currency: cur,
        pAmount: gbp ? p(amount) : null,
        pCurrency: gbp,
        processedAt: r.at,
        createdAtShopify: r.at,
        fetchedAt: now,
      },
      fee: null,
    });
  }
  await tx.insert(orderSales).values(sales).onConflictDoNothing();
  for (const t of txs) {
    await tx.insert(orderTransactions).values(t.row).onConflictDoNothing();
    if (t.fee) {
      await tx
        .insert(orderTransactionFees)
        .values({
          id: financeDemoUuid(`fee:${t.row.id}`),
          storeId: DEFAULT_STORE_ID,
          transactionId: t.row.id!,
          orderId: o.id,
          shopifyFeeId: gid("fee", "sale"),
          type: "card",
          amount: t.fee,
          currency: cur,
          rate: "0.029",
          rateName: "(демо) 2,9 % + 0,30 EUR",
          createdAtShopify: t.row.processedAt ?? null,
          fetchedAt: now,
        })
        .onConflictDoNothing();
    }
  }
  for (const r of refundRows) {
    await tx.insert(orderRefunds).values(r.header).onConflictDoNothing();
    if (r.lines.length > 0) await tx.insert(orderRefundLines).values(r.lines).onConflictDoNothing();
  }
  if (o.fin.lostDispute) {
    await tx
      .insert(orderDisputes)
      .values({
        id: financeDemoUuid(`dispute:${o.number}`),
        storeId: DEFAULT_STORE_ID,
        orderId: o.id,
        disputeGid: gid("dispute", "1"),
        initiatedAs: "CHARGEBACK",
        status: "LOST",
        source: "demo",
        firstSeenAt: new Date(handoverOf(o).getTime() + 10 * DAY_MS),
      })
      .onConflictDoNothing();
  }

  // Знімок і звірка — з УСІХ збережених фактів замовлення (як writeOrderFinanceFacts WP3).
  const allSales = await tx.select().from(orderSales).where(eq(orderSales.orderId, o.id));
  const allTx = await tx.select().from(orderTransactions).where(eq(orderTransactions.orderId, o.id));
  const allRefunds = await tx.select().from(orderRefunds).where(eq(orderRefunds.orderId, o.id));
  const sum = (xs: readonly string[]) => xs.reduce((s, x) => s + toMinor(x), 0n);
  const currentTotal = sum(allSales.map((s) => s.totalAmount));
  const currentTax = sum(allSales.filter((s) => s.lineType === "PRODUCT").map((s) => s.totalTax));
  const paid = sum(allTx.filter((t) => t.status === "SUCCESS" && (t.kind === "SALE" || t.kind === "CAPTURE")).map((t) => t.amount));
  const refunded = sum(allTx.filter((t) => t.status === "SUCCESS" && t.kind === "REFUND").map((t) => t.amount));
  const money = (minor: bigint) => stored(fromMinor(minor), cur, gbp ? p(fromMinor(minor)) : fromMinor(minor), pCur);
  const snapshot: OrderShopifySnapshot = {
    ...emptySnapshot(),
    orderUpdatedAt: new Date(Math.max(placedAt.getTime(), ...allRefunds.map((r) => (r.processedAt ?? placedAt).getTime()))).toISOString(),
    createdAt: placedAt.toISOString(),
    processedAt: placedAt.toISOString(),
    cancelledAt: o.fin.fullRefundBeforeShipment ? new Date(placedAt.getTime() + 20 * HOUR_MS).toISOString() : null,
    test: Boolean(o.fin.test),
    totals: {
      totalPrice: money(toMinor(o.money.total)),
      currentTotalPrice: money(currentTotal),
      currentTotalTax: money(currentTax),
      currentShippingPrice: money(sum(allSales.filter((s) => s.lineType === "SHIPPING").map((s) => s.totalAmount))),
      totalRefunded: money(refunded),
      totalReceived: money(paid),
      netPayment: money(paid - refunded),
    },
    status: { sales: "complete", transactions: "complete", fees: "complete", refunds: allRefunds.length > 0 ? "complete" : "none" },
    agreementsReadFor: placedAt.toISOString(),
    refundGids: allRefunds.map((r) => r.shopifyRefundId).sort(),
  };
  const reconciliation = reconcileOrder({
    shopCurrency: cur,
    currentTotalPrice: fromMinor(currentTotal),
    currentTotalTax: fromMinor(currentTax),
    netPayment: fromMinor(paid - refunded),
    totalRefunded: fromMinor(refunded),
    sales: allSales.map((s): ReconcileSale => ({ agreementKind: s.agreementKind, lineType: s.lineType, quantity: s.quantity, totalAmount: s.totalAmount, totalTax: s.totalTax, currency: s.currency.trim() })),
    salesStatus: "complete",
    transactions: allTx.map((t): ReconcileTransaction => ({ kind: t.kind, status: t.status, amount: t.amount, currency: t.currency.trim() })),
    transactionsStatus: "complete",
    refundHeaders: allRefunds.map((r) => ({ total: r.total, currency: r.currency.trim() })),
  });
  const fullyRefunded = currentTotal === 0n && refunded > 0n;
  const values = {
    orderId: o.id,
    storeId: DEFAULT_STORE_ID,
    shopCurrency: cur,
    presentmentCurrency: pCur,
    taxesIncluded: Boolean(o.fin.taxIncludedPercent),
    edited: false,
    returnStatus: o.fin.partialReturn && allRefunds.length > 0 ? "RETURNED" : "NO_RETURN",
    displayFinancialStatus: fullyRefunded ? "REFUNDED" : refunded > 0n ? "PARTIALLY_REFUNDED" : "PAID",
    paymentGatewayNames: [gateway],
    discountCodes: o.fin.discount ? [o.fin.discount.code] : [],
    referralCode: o.fin.referral ?? null,
    journeyReady: true,
    journeyChecks: 1,
    transactionsCount: allTx.length,
    snapshot: snapshot as unknown as Record<string, unknown>,
    reconciliation: reconciliation as unknown as Record<string, unknown>,
    flags: [] as string[],
    shopifyUpdatedAt: new Date(snapshot.orderUpdatedAt!),
    fetchedAt: now,
  };
  const { orderId: _o, ...update } = values;
  await tx.insert(orderShopifyFinance).values(values).onConflictDoUpdate({ target: orderShopifyFinance.orderId, set: update });
}

// ---------------------------------------------------------------------------------------------------------------
// Крок 5. Склад для фінансів (§19 п. 5, п. 8): партія в EUR, списання замовлень, що пройшли склад, повернення на склад,
// ремонт браку — справжніми сервісами; дати подій у минулому; рух opening поглинає історію (кінцеві залишки ті самі)
// ---------------------------------------------------------------------------------------------------------------

/** Рух opening позиції поглинає подію до знімка (дельта opening і баланс on_hand змінюються разом — сума рухів = баланс). */
async function absorbIntoOpening(tx: Tx, warehouseId: string, stockItemId: string, delta: number): Promise<void> {
  if (delta === 0) return;
  const [opening] = await tx
    .select({ id: inventoryMovements.id, onHandDelta: inventoryMovements.onHandDelta })
    .from(inventoryMovements)
    .where(and(eq(inventoryMovements.idempotencyKey, inventoryKeys.opening(warehouseId, stockItemId)), eq(inventoryMovements.type, "opening")));
  if (!opening) throw new Error("demo finance: opening movement is missing");
  if (opening.onHandDelta + delta < 0) throw new Error("demo finance: opening would become negative");
  await tx.update(inventoryMovements).set({ onHandDelta: sql`${inventoryMovements.onHandDelta} + ${delta}` }).where(eq(inventoryMovements.id, opening.id));
  await tx
    .update(inventoryBalances)
    .set({ onHand: sql`${inventoryBalances.onHand} + ${delta}`, version: sql`${inventoryBalances.version} + 1`, updatedAt: new Date() })
    .where(and(eq(inventoryBalances.warehouseId, warehouseId), eq(inventoryBalances.stockItemId, stockItemId)));
}

async function setMovementTimes(tx: Tx, keys: readonly string[], at: Date): Promise<void> {
  if (keys.length === 0) return;
  await tx.update(inventoryMovements).set({ createdAt: at }).where(inArray(inventoryMovements.idempotencyKey, [...keys]));
}

/** Останній id журналу дій і перенесення часу записів, які додав сервіс (як demo-history.server.ts). */
async function lastAuditId(tx: DbOrTx): Promise<number> {
  const [row] = await tx.select({ id: sql<number>`coalesce(max(${auditLog.id}), 0)`.mapWith(Number) }).from(auditLog);
  return row?.id ?? 0;
}
async function setAuditTime(tx: DbOrTx, sinceId: number, at: Date): Promise<void> {
  await tx.update(auditLog).set({ createdAt: at }).where(sql`${auditLog.id} > ${sinceId}`);
}

export interface DemoWarehouseResult {
  /** Партія в EUR (id), щойно створена в цьому виклику — для зміни ціни після продажу 40 %. */
  eurBatchId: string | null;
}

async function seedWarehouseScenarios(ctx: Ctx, list: readonly DemoOrder[], cal: DemoCalendar): Promise<DemoWarehouseResult> {
  const db = ctx.db;
  const warehouse = await getDefaultWarehouse(db);
  const owner = DEMO_FINANCE_OWNER;
  const daysAgo = (d: number) => new Date(cal.now.getTime() - d * DAY_MS);
  // Сервіси етапу 5 у ТІЙ САМІЙ транзакції, «зараз» = момент події; записи журналу дій, які додав сервіс, — моментом події.
  const result = await db.transaction(async (tx) => {
    const at = (moment: Date): Ctx => ({ ...ctx, mode: "demo", db: tx as unknown as Ctx["db"], actor: owner, now: () => moment });
    const run = async <T>(moment: Date, service: (c: Ctx) => Promise<T>): Promise<T> => {
      const mark = await lastAuditId(tx);
      const out = await service(at(moment));
      await setAuditTime(tx, mark, moment);
      return out;
    };
    const absorbed = new Map<string, number>();
    const absorb = (stockItemId: string, delta: number) => absorbed.set(stockItemId, (absorbed.get(stockItemId) ?? 0) + delta);

    // 5.1 Партія в EUR (конвертація за курсом дати надходження), повністю отримана й закрита.
    let eurBatchId: string | null = null;
    const [existingBatch] = await tx.select({ id: productionBatches.id }).from(productionBatches).where(eq(productionBatches.notes, DEMO_EUR_BATCH.note));
    const [fenderS] = await tx.select({ id: productVariants.id }).from(productVariants).where(eq(productVariants.sku, DEMO_EUR_BATCH.sku));
    if (!existingBatch && fenderS) {
      const stockBy = await ensureStockItemsForVariants(tx, [fenderS.id]);
      const stockItemId = stockBy.get(fenderS.id)!;
      const created = await run(daysAgo(DEMO_EUR_BATCH.createdDaysAgo), (c) =>
        createBatch(c, {
          title: DEMO_EUR_BATCH.title,
          plannedReadyDate: businessDate(daysAgo(DEMO_EUR_BATCH.readyDaysAgo)),
          manufacturer: DEMO_EUR_BATCH.manufacturer,
          notes: DEMO_EUR_BATCH.note,
          extraCost: DEMO_EUR_BATCH.extraCost,
          costCurrency: DEMO_EUR_BATCH.currency,
          lines: [{ variantId: fenderS.id, quantity: DEMO_EUR_BATCH.quantity, unitCost: DEMO_EUR_BATCH.unitCost }],
        }),
      );
      eurBatchId = created.batchId;
      const startedAt = daysAgo(DEMO_EUR_BATCH.startedDaysAgo);
      await run(startedAt, (c) => startProduction(c, created.batchId, 1));
      const startKeys = await tx
        .select({ key: inventoryMovements.idempotencyKey })
        .from(inventoryMovements)
        .where(and(eq(inventoryMovements.productionBatchId, created.batchId), eq(inventoryMovements.type, "production_start")));
      await setMovementTimes(tx, startKeys.map((k) => k.key), startedAt);
      const [line] = await tx.select().from(productionBatchLines).where(eq(productionBatchLines.batchId, created.batchId));
      const receivedAt = daysAgo(DEMO_EUR_BATCH.receivedDaysAgo);
      const receipt = await run(receivedAt, (c) =>
        receiveProduction(c, created.batchId, {
          idempotencyKey: financeDemoUuid("eur-batch:receipt"),
          lines: [{ batchLineId: line!.id, good: DEMO_EUR_BATCH.quantity, defective: 0 }],
          note: "DEMO",
        }),
      );
      const rl = await tx.select().from(productionReceiptLines).where(eq(productionReceiptLines.receiptId, receipt.receiptId));
      const keys = rl.map((r) => inventoryKeys.productionReceipt(r.id));
      await setMovementTimes(tx, keys, receivedAt);
      // Надходження вже в знімку Shopify (opening його поглинає) — стан передачі "none".
      await tx.update(inventoryMovements).set({ shopifySyncState: "none" }).where(inArray(inventoryMovements.idempotencyKey, keys));
      absorb(stockItemId, -DEMO_EUR_BATCH.quantity);
      const [b] = await tx.select({ version: productionBatches.version }).from(productionBatches).where(eq(productionBatches.id, created.batchId));
      await run(daysAgo(DEMO_EUR_BATCH.closeDaysAgo), (c) => closeBatch(c, created.batchId, b!.version));
    }

    // 5.2 Замовлення, що пройшли склад застосунку: списання consume_sale при передачі (без резерву: історія до знімка).
    const processed = list.filter((o) => o.history && o.fin.warehouseProcessed);
    const variantIds = [...new Set(processed.flatMap((o) => o.lines.map((l) => l.variantId).filter((v): v is string => Boolean(v))))];
    const stockByVariant = await ensureStockItemsForVariants(tx, variantIds);
    const consumeInputs = processed.flatMap((o) =>
      o.lines
        .filter((l) => l.variantId && stockByVariant.has(l.variantId))
        .map((l) => ({
          warehouseId: warehouse.id,
          stockItemId: stockByVariant.get(l.variantId!)!,
          type: "consume_sale" as const,
          idempotencyKey: inventoryKeys.consume(l.id),
          onHandDelta: -l.quantity,
          orderId: o.id,
          orderLineItemId: l.id,
          reason: "handed_over_unreserved",
          note: "DEMO",
          at: handoverOf(o),
        })),
    );
    if (consumeInputs.length > 0) {
      const res = await applyMovements(
        tx,
        SYSTEM_ACTOR,
        consumeInputs.map(({ at: _a, ...m }) => m),
        { evaluateAlerts: false, shopifyPush: "off" },
      );
      const appliedKeys = new Set(res.applied.map((m) => m.idempotencyKey));
      for (const m of consumeInputs) {
        if (!appliedKeys.has(m.idempotencyKey)) continue;
        await setMovementTimes(tx, [m.idempotencyKey], m.at);
        absorb(m.stockItemId, -m.onHandDelta);
      }
    }

    // 5.3 Часткове повернення покупця (придатне): надходження на склад формою «Надходження» (повернення покупця).
    for (const o of list.filter((x) => x.fin.partialReturn)) {
      const line = o.lines.find((l) => l.sku === o.fin.partialReturn!.sku);
      if (!line?.variantId) continue;
      const stockItemId = (await ensureStockItemsForVariants(tx, [line.variantId])).get(line.variantId)!;
      const operationId = financeDemoUuid(`return-receipt:${o.number}`);
      const when = partialReturnAt(o, cal);
      const r = await run(when, (c) =>
        receiveStock(c, { operationId, stockItemId, quantity: o.fin.partialReturn!.quantity, reason: "customer_return", orderId: o.id, restockedInShopify: true, note: "DEMO" }),
      );
      if (!r.replay) {
        await setMovementTimes(tx, [inventoryKeys.manual(operationId)], when);
        absorb(stockItemId, -o.fin.partialReturn!.quantity);
      }
    }

    // 5.4 Пошкоджена на складі одиниця, згодом відремонтована (inventory_loss → inventory_gain).
    const [repairVariant] = await tx.select({ id: productVariants.id }).from(productVariants).where(eq(productVariants.sku, DEMO_REPAIR.sku));
    if (repairVariant) {
      const stockItemId = (await ensureStockItemsForVariants(tx, [repairVariant.id])).get(repairVariant.id)!;
      const markOp = financeDemoUuid("repair:mark");
      const repairOp = financeDemoUuid("repair:repair");
      const markedAt = daysAgo(DEMO_REPAIR.markedDaysAgo);
      const repairedAt = daysAgo(DEMO_REPAIR.repairedDaysAgo);
      await run(markedAt, (c) => markDefective(c, { operationId: markOp, stockItemId, quantity: 1, reason: "damaged_in_warehouse", note: "DEMO" }));
      await setMovementTimes(tx, [inventoryKeys.manual(markOp)], markedAt);
      await run(repairedAt, (c) => repairDefective(c, { operationId: repairOp, stockItemId, quantity: 1, note: "DEMO" }));
      await setMovementTimes(tx, [inventoryKeys.manual(repairOp)], repairedAt);
    }

    // Поглинання opening (у порядку блокувань журналу).
    const items = [...absorbed.keys()].sort();
    if (items.length > 0) {
      await lockBalances(tx, items.map((stockItemId) => ({ warehouseId: warehouse.id, stockItemId })));
      for (const stockItemId of items) await absorbIntoOpening(tx, warehouse.id, stockItemId, absorbed.get(stockItemId)!);
    }
    return { eurBatchId };
  });
  return result;
}

/** Дата часткового повернення: доставка + N днів (не пізніше вчора). */
function partialReturnAt(o: DemoOrder, cal: DemoCalendar): Date {
  const days = DEMO_DELIVERY_DAYS[o.country ?? ""] ?? 7;
  const t = handoverOf(o).getTime() + (days + (o.fin.partialReturn?.daysAfterDelivery ?? 6)) * DAY_MS;
  return new Date(Math.min(t, cal.now.getTime() - DAY_MS));
}

// ---------------------------------------------------------------------------------------------------------------
// Крок 6. Ручна собівартість (§19 п. 4) — після перебудови оцінки (завершення продажів і залишку)
// ---------------------------------------------------------------------------------------------------------------

async function seedManualCosts(ctx: Ctx, cal: DemoCalendar, which: "base" | "month2"): Promise<void> {
  const owner = ownerCtx(ctx);
  for (const m of DEMO_MANUAL_COSTS.filter((x) => (x.from === "month2") === (which === "month2"))) {
    const rows = await ctx.db
      .select({ id: stockItems.id })
      .from(stockItems)
      .innerJoin(productVariants, eq(productVariants.id, stockItems.variantId))
      .where(inArray(productVariants.sku, [...m.skus]))
      .orderBy(asc(stockItems.id));
    if (rows.length === 0) continue;
    const effectiveFrom = m.from === "month2" ? cal.m2 : addDays(cal.today, -m.from.days);
    const input: SaveManualCostInput = {
      operationId: financeDemoUuid(`manual-cost:${m.key}`),
      target: { kind: "stockItems", stockItemIds: rows.map((r) => r.id) },
      unitCost: m.unitCost,
      currency: DEMO_MANUAL_COST_CURRENCY,
      effectiveFrom,
      // Лише рядки собівартості (рівень 2 для замовлень без списання, §6.5): «до залишку» не застосовується — залишок
      // покришки й ліхтаря лишається «без собівартості» («Немає даних» на сторінці «Собівартість»).
      applyToStock: false,
      applyToSold: true,
      note: m.note,
      // source = demo (§19 п. 4; значення є в STOCK_ITEM_COST_SOURCES).
      source: "demo",
    };
    await saveManualCost(owner, input);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Крок 7. Правила комісій (§19 п. 3)
// ---------------------------------------------------------------------------------------------------------------

async function seedFeeRules(ctx: Ctx, cal: DemoCalendar): Promise<void> {
  const owner = ownerCtx(ctx);
  for (const r of DEMO_FEE_RULES) {
    await saveFeeRule(owner, {
      gateway: DEMO_GATEWAYS[r.gateway],
      kind: r.kind,
      percent: r.percent,
      fixedAmount: r.fixedAmount,
      fixedCurrency: r.fixedCurrency,
      noFees: r.noFees,
      appliesFrom: addDays(cal.today, -DEMO_FEE_RULES_DAYS_BACK),
      reason: r.reason,
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Крок 8. Партнери, виплата, повне повернення виплаченого замовлення (§19 п. 11)
// ---------------------------------------------------------------------------------------------------------------

async function seedPartners(ctx: Ctx): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (const p of DEMO_PARTNERS) {
    const [existing] = await ctx.db.select({ id: partners.id }).from(partners).where(eq(partners.displayName, p.displayName));
    if (existing) {
      ids.set(p.key, existing.id);
      continue;
    }
    const created = await createPartner(ownerCtx(ctx), {
      displayName: p.displayName,
      kind: p.kind,
      rateBp: p.rateBp,
      holdDays: p.holdDays,
      note: p.note,
      codes: p.codes.map((c) => ({ source: c.source, code: c.code })),
    });
    ids.set(p.key, created.id);
  }
  return ids;
}

/** Дата виплати партнеру А: у минулому місяці, після утримання комісії замовлення (і не пізніше позавчора). */
function payoutDateFor(order: DemoOrder, cal: DemoCalendar): string {
  const recognized = businessDate(handoverOf(order));
  const holdDone = addDays(recognized, 31);
  const d = maxDate(addDays(cal.m1, 9), holdDone);
  return minDate(minDate(d, monthEnd(cal.m1)), addDays(cal.today, -2));
}

async function seedPartnerPayout(ctx: Ctx, partnerId: string, paidOn: string): Promise<boolean> {
  const at = atNoon(paidOn);
  const owner = ownerCtx(ctx, at);
  const detail = await getPartnerDetail(owner, partnerId);
  const eur = detail?.ledger.find((l) => l.currency === DEMO_SHOP_CURRENCY);
  if (!eur || toMinor(eur.payable) <= 0n) return false;
  const rate = await rateFor(ctx.db, DEMO_SHOP_CURRENCY, paidOn, { mode: "demo" });
  if (!rate.ok) return false;
  const uah = convertAmount(eur.payable, DEMO_SHOP_CURRENCY, "UAH", rate.scaled, UAH_SCALED_RATE);
  await createPayout(owner, {
    operationId: financeDemoUuid("payout:A:1"),
    partnerId,
    paidOn,
    amount: comma(uah),
    currency: "UAH",
    coversAmount: comma(eur.payable),
    coversCurrency: DEMO_SHOP_CURRENCY,
    method: "bank",
    reference: "(демо) виплата партнеру",
    note: "(демо) виплата за минулий місяць",
  });
  return true;
}

// ---------------------------------------------------------------------------------------------------------------
// Крок 9. Рахунок перевізника (§19 п. 9) — справжній імпорт WP5 з рядкового модуля фікстури
// ---------------------------------------------------------------------------------------------------------------

export interface DemoInvoiceDocs {
  /** Рахунок із рядками (давніші накладні + рядок, нарахований потім удруге). */
  earlier: { number: string; date: string; rows: DemoInvoiceRow[] };
  /** Рахунок лише з підсумком і специфікація до нього. */
  main: { number: string; date: string; total: string; rows: DemoInvoiceRow[] };
}

/** Документи рахунку з поточних демо-відправлень (детерміновано для того самого стану й дати). */
export function demoInvoiceDocs(plans: readonly DemoShipmentPlan[], cal: DemoCalendar): DemoInvoiceDocs {
  const cutoff = addDays(cal.today, -30);
  const invoiced = plans
    .map((p) => ({ p, on: businessDate(p.handedOverAt) }))
    .filter(({ on }) => on <= cutoff || on < cal.m1)
    .sort((a, b) => (a.on === b.on ? (a.p.number < b.p.number ? -1 : 1) : a.on < b.on ? -1 : 1));
  const rowOf = (p: DemoShipmentPlan): DemoInvoiceRow => {
    const fin = DEMO_ORDER_FINANCE[p.number];
    return {
      waybill: p.waybill,
      serviceDate: businessDate(p.handedOverAt),
      service: DEMO_SERVICE_DELIVERY,
      weightGrams: p.weightGrams + (fin?.invoiceWeightMismatch ? DEMO_EXTRA_BILLED_GRAMS : 0),
      amount: invoiceLineAmount(p.estimate, p.number, fin),
      currency: "UAH",
    };
  };
  const older = invoiced.filter(({ on }) => on < cal.m2);
  const main = invoiced.filter(({ on }) => on >= cal.m2);
  // Накладна, яку перевізник нарахує вдруге: перша накладна основного документа (або остання давніша).
  const dup = main[0] ?? older[older.length - 1];
  const earlierRows = older.map(({ p }) => rowOf(p));
  if (dup && main[0] === dup) earlierRows.push(rowOf(dup.p));
  const mainRows: DemoInvoiceRow[] = main.map(({ p }) => rowOf(p));
  if (dup && main[0] !== dup) mainRows.unshift(rowOf(dup.p));
  const ddp = plans.find((p) => p.ddp);
  if (ddp) mainRows.push({ waybill: ddp.waybill, serviceDate: businessDate(ddp.handedOverAt), service: DEMO_DUTY.service, weightGrams: null, amount: DEMO_DUTY.amount, currency: "UAH" });
  const lastMain = mainRows.reduce((m, r) => maxDate(m, r.serviceDate), cal.m2);
  mainRows.push({ waybill: DEMO_UNMATCHED.waybill, serviceDate: lastMain, service: DEMO_SERVICE_DELIVERY, weightGrams: DEMO_UNMATCHED.weightGrams, amount: DEMO_UNMATCHED.amount, currency: "UAH" });
  mainRows.push({ waybill: "", serviceDate: lastMain, service: DEMO_STORAGE.service, weightGrams: null, amount: DEMO_STORAGE.amount, currency: "UAH" });
  const m2Label = cal.m2.slice(0, 7);
  const m3Label = cal.m3.slice(0, 7);
  return {
    earlier: { number: `${DEMO_INVOICE_NUMBER_PREFIX}${m3Label}`, date: minDate(monthEnd(cal.m3), cal.today), rows: earlierRows },
    main: { number: `${DEMO_INVOICE_NUMBER_PREFIX}${m2Label}`, date: minDate(monthEnd(cal.m2), cal.today), total: demoInvoiceRowsTotal(mainRows), rows: mainRows },
  };
}

async function importDocument(
  ctx: Ctx,
  key: string,
  meta: { documentKind: "invoice" | "specification"; invoiceNumber: string; invoiceDate: string },
  csv: string,
): Promise<"saved" | "duplicate" | "skipped"> {
  const owner = ownerCtx(ctx);
  const operationId = financeDemoUuid(`invoice:${key}`);
  const [done] = await ctx.db.select({ id: carrierInvoices.id }).from(carrierInvoices).where(eq(carrierInvoices.operationId, operationId));
  if (done) return "duplicate";
  const input: CheckImportInput = {
    upload: { kind: "text", text: csv },
    meta: { carrierCode: TEST_CARRIER_CODE, accountRef: DEMO_INVOICE_ACCOUNT, documentKind: meta.documentKind, invoiceNumber: meta.invoiceNumber, invoiceDate: meta.invoiceDate },
    mapping: { sheetIndex: 0, headerRow: DEMO_INVOICE_HEADER_ROW, profile: DEMO_INVOICE_PROFILE },
  };
  const check = await checkImport(owner, input);
  if (!check.ok) throw new Error(`demo finance: carrier document ${key} refused: ${check.refusal.code}`);
  if (check.refusal) throw new Error(`demo finance: carrier document ${key} refused: ${check.refusal.code}`);
  const saved = await saveImport(owner, { ...input, operationId, expectedSha256: check.sha256 });
  if (saved.status === "refused") throw new Error(`demo finance: carrier document ${key} not saved: ${saved.refusal.code}`);
  return saved.status;
}

async function seedCarrierInvoice(ctx: Ctx, plans: readonly DemoShipmentPlan[], cal: DemoCalendar): Promise<DemoInvoiceDocs | null> {
  if (plans.length === 0) return null;
  const docs = demoInvoiceDocs(plans, cal);
  if (docs.earlier.rows.length > 0) {
    await importDocument(ctx, "earlier", { documentKind: "invoice", invoiceNumber: docs.earlier.number, invoiceDate: docs.earlier.date }, demoCarrierInvoiceCsv(docs.earlier.rows));
  }
  await importDocument(ctx, "main-total", { documentKind: "invoice", invoiceNumber: docs.main.number, invoiceDate: docs.main.date }, demoCarrierInvoiceCsv([], { total: docs.main.total, currency: "UAH" }));
  await importDocument(ctx, "main-spec", { documentKind: "specification", invoiceNumber: docs.main.number, invoiceDate: docs.main.date }, demoCarrierInvoiceCsv(docs.main.rows));
  return docs;
}

// ---------------------------------------------------------------------------------------------------------------
// Крок 10. Витрати й суми періоду (§19 п. 10)
// ---------------------------------------------------------------------------------------------------------------

async function expense(ctx: Ctx, key: string, input: Omit<ExpenseInput, "operationId">): Promise<void> {
  await createExpense(ownerCtx(ctx), { operationId: financeDemoUuid(`expense:${key}`), ...input });
}

async function seedExpenses(ctx: Ctx, list: readonly DemoOrder[], cal: DemoCalendar, partnerB: string | null): Promise<void> {
  const months = [cal.m3, cal.m2, cal.m1];
  for (const m of months) {
    for (const a of DEMO_ADS) {
      await expense(ctx, `ads:${a.key}:${m}`, { category: "advertising", amount: a.amount, currency: "UAH", dateMode: "period", periodFrom: m, periodTo: monthEnd(m), channel: a.channel, description: a.description });
    }
    await expense(ctx, `shopify-plan:${m}`, {
      category: "platform_fees",
      amount: DEMO_SHOPIFY_PLAN.amount,
      currency: DEMO_SHOPIFY_PLAN.currency,
      dateMode: "single",
      expenseDate: m,
      description: DEMO_SHOPIFY_PLAN.description,
    });
  }
  for (const m of [cal.m2, cal.m1]) {
    await expense(ctx, `bank-fee:${m}`, { category: "bank_fees", amount: DEMO_BANK_FEE.amount, currency: DEMO_BANK_FEE.currency, dateMode: "single", expenseDate: monthEnd(m), description: DEMO_BANK_FEE.description });
    await expense(ctx, `services:${m}`, { category: "services", amount: DEMO_SERVICES.amount, currency: DEMO_SERVICES.currency, dateMode: "single", expenseDate: addDays(m, 14), description: DEMO_SERVICES.description });
  }
  await expense(ctx, `tax:${cal.m2}`, { category: "taxes_company", amount: DEMO_SINGLE_TAX.amount, currency: DEMO_SINGLE_TAX.currency, dateMode: "single", expenseDate: monthEnd(cal.m2), description: DEMO_SINGLE_TAX.description });
  await expense(ctx, `packaging-total:${cal.m2}`, {
    category: "packaging",
    amount: DEMO_PACKAGING_TOTAL.amount,
    currency: DEMO_PACKAGING_TOTAL.currency,
    dateMode: "period",
    periodFrom: cal.m2,
    periodTo: monthEnd(cal.m2),
    description: DEMO_PACKAGING_TOTAL.description,
    coverage: "separate",
    separateReason: "(демо) упаковку замовлень місяця обліковано загальною сумою",
  });
  if (partnerB) {
    await expense(ctx, `partner-fee:B`, {
      category: "partner_fixed_fee",
      amount: DEMO_PARTNER_FIXED_FEE.amount,
      currency: DEMO_PARTNER_FIXED_FEE.currency,
      dateMode: "single",
      expenseDate: addDays(cal.m1, 14),
      partnerId: partnerB,
      description: DEMO_PARTNER_FIXED_FEE.description,
    });
  }
  // Суми PayPal за минулі місяці (до кінця позаминулого) — «замінює прогноз» (розподіл між замовленнями PayPal).
  const from = monthStart(addDays(cal.today, -DEMO_FEE_RULES_DAYS_BACK + 20));
  const to = monthEnd(cal.m2);
  const covered = list.filter((o) => o.fin.gateway === "paypal" && !o.fin.test && businessDate(o.placedAt) >= from && businessDate(o.placedAt) <= to && o.status !== "cancelled");
  if (covered.length > 0) {
    const ruleSum = covered.reduce((s, o) => s + toMinor(paypalRuleFee(o.money.total)), 0n);
    const paypal = ruleSum + (ruleSum * DEMO_PAYPAL_SUM_EXTRA_PERMILLE) / 1000n;
    await expense(ctx, `paypal-fees:${from}:${to}`, {
      category: "payment_fees",
      amount: comma(fromMinor(paypal)),
      currency: DEMO_SHOP_CURRENCY,
      dateMode: "period",
      periodFrom: from,
      periodTo: to,
      gateway: DEMO_GATEWAYS.paypal,
      coverage: "covers",
      description: "(демо) Комісії PayPal за минулі місяці (виписка)",
    });
    const platform = covered.reduce((s, o) => s + toMinor(platformThirdPartyFee(o.money.total)), 0n);
    await expense(ctx, `paypal-platform:${from}:${to}`, {
      category: "platform_fees",
      amount: comma(fromMinor(platform)),
      currency: DEMO_SHOP_CURRENCY,
      dateMode: "period",
      periodFrom: from,
      periodTo: to,
      gateway: DEMO_GATEWAYS.paypal,
      coverage: "covers",
      description: "(демо) Shopify — комісія за сторонній шлюз PayPal за минулі місяці",
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Крок 11. Обмін валюти (§19 п. 12)
// ---------------------------------------------------------------------------------------------------------------

async function seedFxExchange(ctx: Ctx, cal: DemoCalendar): Promise<void> {
  const occurredOn = addDays(cal.today, -DEMO_FX_EXCHANGE.daysAgo);
  const r = await rateFor(ctx.db, DEMO_FX_EXCHANGE.soldCurrency, occurredOn, { mode: "demo" });
  if (!r.ok || r.fallback) return;
  // Отримано на 1,5 % менше за демо-курс дати обміну → курсова різниця (fx_difference).
  const expected = toMinor(convertAmount(DEMO_FX_EXCHANGE.sold, DEMO_FX_EXCHANGE.soldCurrency, DEMO_FX_EXCHANGE.boughtCurrency, r.scaled, UAH_SCALED_RATE));
  const bought = expected - (expected * DEMO_FX_EXCHANGE.lossPermille) / 1000n;
  await createFxConversion(ownerCtx(ctx), {
    operationId: financeDemoUuid("fx-exchange:1"),
    occurredOn,
    soldAmount: comma(DEMO_FX_EXCHANGE.sold),
    soldCurrency: DEMO_FX_EXCHANGE.soldCurrency,
    boughtAmount: comma(fromMinor(bought)),
    boughtCurrency: DEMO_FX_EXCHANGE.boughtCurrency,
    counterparty: "bank",
    note: "(демо) продаж валютної виручки",
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Фаза собівартості (§19 п. 4, п. 8): склад → ручна собівартість → перебудова фінансів замовлень і оцінки складу
// ---------------------------------------------------------------------------------------------------------------

/** Запис журналу дій «крок фінансових демо-даних виконано» (без грошей). */
export const DEMO_FINANCE_STEP_ACTION = "demo.finance_step";

async function isDemoFinanceStepDone(db: DbOrTx, step: string): Promise<boolean> {
  const [row] = await db
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(and(eq(auditLog.action, DEMO_FINANCE_STEP_ACTION), sql`${auditLog.details}->>'step' = ${step}`))
    .limit(1);
  return Boolean(row);
}

async function seedCostingPhase(ctx: Ctx, list: readonly DemoOrder[], cal: DemoCalendar): Promise<void> {
  const db = ctx.db;
  // Склад (партія в EUR, списання, повернення, ремонт) → ручна собівартість (рівень 2, до перебудов: stdcogs за датою
  // визнання) → фінанси замовлень наново (WP4: визнання за датами історії) → оцінка складу наново (WP2: повернення
  // замовлення без списання — за ручною собівартістю з уже проведеного stdcogs).
  const warehouse = await seedWarehouseScenarios(ctx, list, cal);
  await seedManualCosts(ctx, cal, "base");
  await db.transaction((tx) => rebuildOrderFinanceForDemo(tx, { mode: "demo" }, SYSTEM_ACTOR, { now: cal.now }));
  await db.transaction((tx) => rebuildValuationForDemo(tx, { mode: "demo" }));
  // Покришка й ліхтар: собівартість відома лише з позаминулого місяця — ПІСЛЯ перебудови оцінки (залишок лишається без
  // собівартості, «Немає даних»).
  await seedManualCosts(ctx, cal, "month2");
  // Фінанси всіх демо-замовлень за остаточною оцінкою складу — останнім кроком заповнення (resyncAllDemoOrders).
  // Ціну партії в EUR змінено після продажу 40 % її одиниць (історія змін: 60 % — до залишку, 40 % — cogs_adjustment).
  if (warehouse.eurBatchId) {
    const [b] = await db.select().from(productionBatches).where(eq(productionBatches.id, warehouse.eurBatchId));
    const [line] = await db.select({ id: productionBatchLines.id }).from(productionBatchLines).where(eq(productionBatchLines.batchId, warehouse.eurBatchId));
    if (b && line) {
      await updateBatchCosts(ownerCtx(ctx), b.id, b.version, { extraCost: b.extraCost, costCurrency: b.costCurrency?.trim() ?? null, lines: [{ batchLineId: line.id, unitCost: DEMO_EUR_BATCH.revisedUnitCost }] });
    }
  }
  await writeAudit(db, SYSTEM_ACTOR, DEMO_FINANCE_STEP_ACTION, { type: "system" }, { step: "costing" });
}

// ---------------------------------------------------------------------------------------------------------------
// Крок 13. Закритий позаминулий місяць і знімки (§19 п. 13–14, §3.4, §13.1) — WP11b
// ---------------------------------------------------------------------------------------------------------------

/** Крок `demo.finance_step` «закриття демо-місяця» (один раз на демо-базу, зокрема для бази, заповненої до кроку). */
export const DEMO_FINANCE_CLOSE_STEP = "close";

/** Причина підтверджень чек-листа демо (за нею закриття знаходить місяць демо-бази, заповненої до кроку закриття). */
export const DEMO_CONFIRM_REASON = "(демо) витрати місяця внесено";

export interface DemoCloseResult {
  month: string;
  /** Місяць закрито в цьому виклику (false — уже був закритий або закриття відмовлено). */
  closedNow: boolean;
  /** Стан місяця після кроку. */
  status: "open" | "closed";
  /** «Чистий прибуток» (finance_periods.net_profit_eligible) після кроку. */
  netProfitEligible: boolean;
  /** Остаточних знімків місяця (по одному на валюту показу) після кроку. */
  finalSnapshots: number;
  /** Знімок, збережений вручну, створено в цьому виклику. */
  manualSnapshotNow: boolean;
  /** Код відмови закриття (DomainError), якщо місяць не вдалося закрити, — демо працює далі, журнал — warn. */
  refusal: string | null;
}

async function monthSnapshotCounts(db: DbOrTx, month: string): Promise<{ final: number; manual: number }> {
  const rows = await db
    .select({ isFinal: financeReportSnapshots.isFinal, source: financeReportSnapshots.source })
    .from(financeReportSnapshots)
    .where(and(eq(financeReportSnapshots.storeId, DEFAULT_STORE_ID), eq(financeReportSnapshots.kind, "month"), eq(financeReportSnapshots.periodFrom, month)));
  return { final: rows.filter((r) => r.isFinal).length, manual: rows.filter((r) => r.source === "manual").length };
}

/**
 * Закриває місяць демо СПРАВЖНІМ сервісом WP6 (closeMonth: чек-лист ■, остаточні знімки в кожній валюті показу —
 * WP8 buildReportData, «Чистий прибуток», якщо всі ☐ підтверджено) і додає ОДИН знімок звіту місяця, збережений вручну
 * (як кнопка «Зберегти звіт»: buildReportData + ядро saveReportSnapshot, source = manual, не остаточний; валюта
 * звітності). Ідемпотентно: закриття — лише якщо місяць ще не закритий; ручний знімок — лише якщо закритий і ручного ще
 * немає (повторне заповнення не додає версій). Відмова закриття (DomainError, напр. чек-лист змінено в старій демо-базі)
 * не зупиняє демо: журнал warn, позначка кроку з кодом відмови (повтору немає).
 */
async function seedClosedMonth(ctx: Ctx, month: string): Promise<DemoCloseResult> {
  const db = ctx.db;
  const owner = ownerCtx(ctx);
  let closedNow = false;
  let refusal: string | null = null;
  if ((await loadPeriodRow(db, month))?.status !== "closed") {
    try {
      await closeMonth(owner, { month });
      closedNow = true;
    } catch (e) {
      if (!(e instanceof DomainError)) throw e;
      refusal = e.code;
      logger.warn("demo.finance_close_refused", { month, code: e.code });
    }
  }
  const row = await loadPeriodRow(db, month);
  let manualSnapshotNow = false;
  if (row?.status === "closed" && (await monthSnapshotCounts(db, month)).manual === 0) {
    await db.transaction(async (tx) => {
      const settings = await loadFinanceSettings(tx);
      const reportCtx: Ctx = { ...owner, db: tx as unknown as Ctx["db"] };
      const built = await buildReportData(reportCtx, { kind: "month", period: { from: month, to: monthEnd(month) }, reportingCurrency: settings.reportingCurrency });
      await saveReportSnapshot(tx, DEMO_FINANCE_OWNER, {
        kind: "month",
        periodFrom: month,
        periodTo: monthEnd(month),
        reportingCurrency: settings.reportingCurrency,
        source: "manual",
        isFinal: false,
        schemaVersion: built.data.schemaVersion,
        data: built.data,
        ratesUsed: built.ratesUsed,
      });
    });
    manualSnapshotNow = true;
  }
  const counts = await monthSnapshotCounts(db, month);
  if (!(await isDemoFinanceStepDone(db, DEMO_FINANCE_CLOSE_STEP))) {
    await writeAudit(db, SYSTEM_ACTOR, DEMO_FINANCE_STEP_ACTION, { type: "system" }, { step: DEMO_FINANCE_CLOSE_STEP, closed: row?.status === "closed", refusal });
  }
  return {
    month,
    closedNow,
    status: row?.status === "closed" ? "closed" : "open",
    netProfitEligible: row?.netProfitEligible ?? false,
    finalSnapshots: counts.final,
    manualSnapshotNow,
    refusal,
  };
}

/**
 * Місяць, підтверджений заповненням демо (найдавніше підтвердження чек-листа демо-власником із причиною демо), — для
 * демо-бази, заповненої до кроку закриття (дати демо відносні до моменту ТОГО заповнення, тож позаминулий місяць — свій).
 */
async function demoConfirmedMonth(db: DbOrTx): Promise<string | null> {
  const [row] = await db
    .select({ month: financeChangeLog.entityId })
    .from(financeChangeLog)
    .where(and(eq(financeChangeLog.entityType, "period"), eq(financeChangeLog.action, "confirm"), eq(financeChangeLog.actorId, DEMO_OWNER_ID), eq(financeChangeLog.reason, DEMO_CONFIRM_REASON)))
    .orderBy(asc(financeChangeLog.id))
    .limit(1);
  return row?.month ?? null;
}

// ---------------------------------------------------------------------------------------------------------------
// Головна процедура
// ---------------------------------------------------------------------------------------------------------------

export interface DemoFinanceSeedResult {
  seeded: boolean;
  orders: number;
  shipments: number;
  invoice: DemoInvoiceDocs | null;
  /** Крок закриття позаминулого місяця в цьому виклику (null — не виконувався: уже виконаний або демо не засівається). */
  close: DemoCloseResult | null;
}

export async function seedDemoFinanceDetailed(ctx: ServiceContext): Promise<DemoFinanceSeedResult> {
  const skip: DemoFinanceSeedResult = { seeded: false, orders: 0, shipments: 0, invoice: null, close: null };
  if (ctx.mode !== "demo" || !demoFinanceSeedEnabled()) return skip;
  if (await isDemoFinanceSeeded(ctx.db)) {
    // Демо-база, заповнена до кроку закриття (WP11a): закриття її позаминулого місяця — один раз.
    if (await isDemoFinanceStepDone(ctx.db, DEMO_FINANCE_CLOSE_STEP)) return skip;
    const month = await demoConfirmedMonth(ctx.db);
    if (!month) {
      await writeAudit(ctx.db, SYSTEM_ACTOR, DEMO_FINANCE_STEP_ACTION, { type: "system" }, { step: DEMO_FINANCE_CLOSE_STEP, closed: false, refusal: "no_demo_month" });
      return skip;
    }
    return { ...skip, close: await seedClosedMonth(ctx, month) };
  }
  const list = await loadDemoOrders(ctx.db);
  if (list.length === 0) return skip;
  const cal = demoCalendar(ctx.now());
  const db = ctx.db;

  // 1–2. Магазин, налаштування, курси.
  await seedStoreAndSettings(ctx);
  await seedDemoRates(ctx);
  await seedOrderProperties(ctx, list);

  // 3. Демо-відправлення історії; 4. факти Shopify (крім повернення, що настане після виплати партнеру).
  const plans = await seedHistoryShipments(ctx, list, cal);
  await db.transaction(async (tx) => {
    for (const o of list) {
      const refunds = refundPlansOf(o, { refundAfterPayoutAt: null, partialReturnAt: o.fin.partialReturn ? partialReturnAt(o, cal) : null });
      await writeDemoFacts(tx, o, refunds, cal.now);
    }
  });

  // 5. Склад і собівартість — ОДИН раз (окрема позначка журналу дій: перебудова оцінки складу залежить від ручної
  // собівартості, наявної на момент перебудови, тож повтор після збою наступних кроків цю фазу не повторює).
  if (!(await isDemoFinanceStepDone(db, "costing"))) await seedCostingPhase(ctx, list, cal);

  // 7. Правила комісій; 8. партнери, виплата, повне повернення виплаченого замовлення; спір.
  await seedFeeRules(ctx, cal);
  const partnerIds = await seedPartners(ctx);
  const refundOrder = list.find((o) => o.fin.fullRefundAfterPayout);
  const partnerA = partnerIds.get("A");
  if (refundOrder && partnerA) {
    const paidOn = payoutDateFor(refundOrder, cal);
    await seedPartnerPayout(ctx, partnerA, paidOn);
    const refundAt = atNoon(minDate(addDays(paidOn, 4), addDays(cal.today, -1)));
    await db.transaction(async (tx) => {
      await lockFinanceOrders(tx, [refundOrder.id]);
      const refunds = refundPlansOf(refundOrder, { refundAfterPayoutAt: refundAt, partialReturnAt: null });
      await writeDemoFacts(tx, refundOrder, refunds, cal.now);
      await syncOrderFinanceMany(tx, SYSTEM_ACTOR, [refundOrder.id], { now: cal.now });
    });
  }
  for (const o of list.filter((x) => x.fin.lostDispute)) {
    const d = o.fin.lostDispute!;
    const [dispute] = await db.select().from(orderDisputes).where(eq(orderDisputes.orderId, o.id));
    if (!dispute || dispute.amount !== null) continue;
    const decidedOn = minDate(addDays(businessDate(handoverOf(o)), d.decidedDaysAfterHandover), addDays(cal.today, -1));
    await saveOrderChargeback(ownerCtx(ctx), {
      orderId: o.id,
      disputeId: dispute.id,
      operationId: financeDemoUuid(`chargeback:${o.number}`),
      amount: comma(d.amount),
      recovered: comma(d.recovered),
      currency: d.currency,
      fee: comma(d.fee),
      feeCurrency: d.currency,
      outcome: "lost",
      decidedOn,
      vatReducible: false,
      fullPartnerCancellation: false,
      expectedVersion: dispute.version,
      reason: "(демо) спір програно",
    });
  }

  // 9. Рахунок перевізника; 10. витрати й суми періоду; 11. обмін валюти.
  const invoice = await seedCarrierInvoice(ctx, plans, cal);
  await seedExpenses(ctx, list, cal, partnerIds.get("B") ?? null);
  await seedFxExchange(ctx, cal);

  // Усі демо-замовлення — за остаточним станом (оцінка складу після собівартості покришки й ліхтаря: stdcogs — пізнє
  // завершення за датою визнання, прогноз собівартості відкритих — середня пулу; прогноз доставки відкритих — середня
  // країни з рахунку перевізника). Без цього кроку прогнози відкритих замовлень лишаються такими, як до імпорту
  // рахунку, до наступної синхронізації замовлення (тест «re-syncing every order changes no numbers»).
  await db.transaction((tx) => syncOrderFinanceMany(tx, SYSTEM_ACTOR, list.map((o) => o.id), { now: cal.now }));

  // 12. Позаминулий місяць: підтвердження чек-листа (податки внесено, упаковку обліковано загальною сумою тощо) — поки
  // місяць відкритий (повтор після збою між закриттям і позначкою заповнення: закритий місяць підтверджень не приймає).
  if ((await loadPeriodRow(db, cal.m2))?.status !== "closed") {
    await confirmMonthItems(ownerCtx(ctx), {
      month: cal.m2,
      values: {
        advertising: "entered",
        payment_fees: "entered",
        platform_fees: "entered",
        salaries: "none_this_month",
        rent_services: "entered",
        taxes_company: "entered",
        other_expenses: "entered",
        packaging_total_accounted: "entered",
      },
      reason: DEMO_CONFIRM_REASON,
    });
  }

  // 13. Закриття позаминулого місяця (остаточні знімки в кожній валюті показу, «Чистий прибуток») і один знімок,
  // збережений вручну — ОСТАННІМ кроком: усі записи місяця вже проведено.
  const close = await seedClosedMonth(ctx, cal.m2);

  await writeAudit(db, SYSTEM_ACTOR, DEMO_FINANCE_SEEDED_ACTION, { type: "system" }, { orders: list.length, shipments: plans.length, monthClosed: close.status === "closed" });
  return { seeded: true, orders: list.length, shipments: plans.length, invoice, close };
}

export const seedDemoFinance: SeedDemoFinance = async (ctx: ServiceContext): Promise<void> => {
  await seedDemoFinanceDetailed(ctx);
};
