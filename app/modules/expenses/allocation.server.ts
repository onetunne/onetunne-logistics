/**
 * Етап 6, WP6: розподіл суми періоду, що замінює прогнози замовлень (docs/stage6-design.md §10.3, I16) — ВНУТРІШНІЙ
 * розрахунок (без перевірки актора; викликають сервіси витрат у своїй транзакції; сторінки не імпортують).
 *
 * Розподіляється лише ДОДАТНА сума з виміром (шлюз для комісій, перевізник для доставки; упаковка — без виміру):
 * кредит і сума без виміру (рахунок Shopify за тариф, «Доставка (інше)» без перевізника) — звичайні витрати періоду
 * (rules.ts coverageApplies).
 * Кандидати — замовлення виміру витрати (шлюз / перевізник / усі для упаковки), оформлені (`placed_at`, Київ) у вікні
 * витрати (`coverageWindow`: період послуги або місяць дати), не скасовані, не виключені (тестові без
 * includeTestOrders, `excluded`, `closed_unrecognized`), у яких цей складник ЩЕ НЕ ФАКТИЧНИЙ — ні проведеним записом,
 * ні фактом джерела, що чекає визнання (R1: факти до визнання не проводяться, §3.3):
 * - немає діючого запису тієї самої категорії з order_id з іншого джерела, ніж розподіл (рядок рахунку, оцінка
 *   упаковки, ручна витрата замовлення; комісія Shopify — див. нижче, по оплаті);
 * - немає факту джерела: комісії — ПО ОПЛАТІ ШЛЮЗУ (§8.1, CI2): у замовлення є оплата шлюзу суми (SUCCESS SALE /
 *   CAPTURE), комісія якої НЕ відома з рядків `order_transaction_fees` (власних або батьківської AUTHORIZATION) — те
 *   саме правило, що складник «Комісії» WP4 (order-finance/fee-coverage.ts `uncoveredFeeGateways`); оплата Shopify
 *   Payments з комісією поряд з оплатою PayPal без рядків НЕ робить PayPal-частину «фактичною» (розділена оплата);
 *   без жодної оплати — шлюз із paymentGatewayNames і жодного рядка комісії. Так кожна пара (замовлення, шлюз, місяць)
 *   рахується рівно один раз: рядки Shopify, частка суми періоду або прогноз (лише доки не покрито, I16);
 *   упаковка — оцінка виходу `material_consume` з order_id (`inventory_valuations`); доставка — ПО НАКЛАДНІЙ (правила 3 і
 *   10, виправлення після раунду 3; order-finance/waybill-coverage.ts — той самий предикат, що складник «Доставка» WP4):
 *   замовлення — кандидат суми перевізника X, лише якщо має хоч одну НЕОПЛАЧЕНУ накладну X (діюче відправлення
 *   застосунку або зовнішній номер X без зіставленого рядка нарахування доставки діючого документа, що проводить, —
 *   §7.3; не мито, не зворотна доставка / переадресація / кредит, сума > 0), за яку платить магазин (не Recipient), і
 *   складник доставки обліковується (немає позначки власника «Платить отримувач» / «Без витрат на доставку», є позиція,
 *   що потребує доставки). Оплачена накладна іншого рядка того самого замовлення кандидатства не знімає;
 * - немає діючої ручної витрати замовлення тієї самої категорії (вона ще може чекати визнання);
 * - замовлення не покрите поточною версією розподілу ІНШОЇ діючої (додатної) суми періоду тієї самої категорії (для
 *   комісій — тієї самої категорії й шлюзу: частини (шлюз, вид) незалежні, огляд CI2; для доставки — того самого
 *   перевізника).
 * Ваги — прогнози складника (`order_finance_forecasts`, §4) для упаковки; доставки — Σ прогнозів НЕОПЛАЧЕНИХ накладних
 * перевізника суми (визнане — заморожений знімок накладної `shipping_forecast_snapshots`, відкрите — поточний ланцюжок
 * shippingForecastChain, як WP4; оплачені накладні й накладні інших перевізників вагою не є); для комісій — прогноз
 * правила виду суми (payment / platform) на непокриті оплати її шлюзу (fee-coverage.ts feeAllocationWeightLines), не
 * рядок складника (кілька валют → гривні за курсом дати оформлення); замовлення
 * без прогнозу (вага 0) у розподіл не входять — лишаються «Немає даних» (F4: невідоме не стає нулем). Якщо прогнозів
 * немає в жодного кандидата — за виручкою (`orders.total` замовлення; усі 0 — порівну). Частки — найбільші остачі в
 * цілих одиницях валюти, Σ = сума точно; нічия — раніше оформлене замовлення.
 * Рядок частки має детермінований id (`allocationRowId`): (витрата, версія, замовлення) + для доставки — відбиток набору
 * покритих накладних. Набір змінився (рахунок на одну з накладних, анулювання рядка, нова / скасована накладна) — частка
 * застаріла (`stale_share`), перерахунок дає нову версію навіть за тих самих сум.
 */
import { createHash } from "node:crypto";
import { and, asc, eq, gte, inArray, isNull, lte, ne, notExists, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbOrTx } from "~/db/client.server";
import {
  carrierInvoiceLines,
  carrierInvoices,
  financeEntries,
  financeExpenseAllocations,
  financeExpenses,
  inventoryValuations,
  orderExternalWaybills,
  orderFinance,
  orderFinanceForecasts,
  orderLineItems,
  orders,
  orderShopifyFinance,
  orderTransactionFees,
  orderTransactions,
  shipmentCostEstimates,
  shipments,
  shippingForecastSnapshots,
} from "~/db/schema";
import type { OrderComponent } from "~/domain/finance";
import { DomainError } from "~/lib/errors";
import { fromMinor, isSupportedCurrency, RATE_SCALE_FACTOR, toMinor, toMinorForCurrency } from "~/lib/decimal";
import { businessDate, monthEnd, monthStart } from "~/lib/periods";
import { loadFinanceSettings } from "~/modules/finance/core/settings.server";
import { businessDayEnd, businessDayStart } from "~/modules/warehouse/dates";
import { rateFor } from "~/modules/fx/rate-for.server";
import type { AppMode } from "~/server/types";
import {
  allocateCurrencyMinor,
  coverageApplies,
  COVERING_COMPONENT,
  COVERING_DIMENSION,
  coverageWindow,
  isCoveringCategory,
  type CoveringCategory,
} from "./rules";
import { resolveRateMode } from "~/modules/finance/core/rate-mode.server";
import { testTransactionsCounted } from "~/modules/order-finance/counted-transactions";
import { feeAllocationWeightLines, feeKindOfCategory, uncoveredFeeGroups, type FeeMoney, type UncoveredFeeGroups } from "~/modules/order-finance/fee-coverage";
import { shippingForecastChain, type ShippingForecast } from "~/modules/order-finance/forecast.server";
import { parseOrderOverrides, type OrderOverrides } from "~/modules/order-finance/overrides";
import { paymentDateOf } from "~/modules/order-finance/recognition";
import {
  isRecipientPayer,
  orderDestinationCountry,
  periodSumWaybills,
  snapshotText,
  waybillCoverKey,
  type CoverageWaybill,
  type WaybillCostLine,
} from "~/modules/order-finance/waybill-coverage";
import { loadFeeRules } from "./fee-rules.server";

const reversals = alias(financeEntries, "fe_alloc_rev");

export type AllocationRow = typeof financeExpenseAllocations.$inferSelect;
type ExpenseRow = typeof financeExpenses.$inferSelect;

export interface AllocationShare {
  orderId: string;
  /** Соті частки у валюті витрати (≥ 0 для суми > 0). */
  minor: bigint;
  /** Доставка: ключі неоплачених накладних перевізника суми, які покриває частка (відбиток — у id рядка частки). */
  cover?: string[];
}

export interface ComputedAllocation {
  weightBasis: "forecast" | "revenue";
  shares: AllocationShare[];
}

interface Candidate {
  id: string;
  placedAt: Date;
  currency: string;
  total: string;
  /** orders.shopify_test: тестові транзакції замовлення рахуються лише з includeTestOrders (R2-01, counted-transactions.ts). */
  test: boolean;
  /**
   * Сума комісій (категорія, шлюз): вага — прогноз правила ЦЬОГО виду комісії на непокриті оплати шлюзу (додатні рядки;
   * [] — прогнозу немає: «Шлюз без комісії» власника, правила цього виду немає, «без комісії»). Не рядки
   * order_finance_forecasts: там одна сума на валюту для всього складника «Комісії» (відома частина Shopify Payments,
   * інший вид, інший шлюз) — розподіл був би непропорційним (огляд CI2).
   */
  feeWeight?: FeeMoney[];
  /**
   * Сума доставки перевізника X: неоплачені накладні X замовлення, за які платить магазин (waybill-coverage.ts
   * periodSumWaybills — той самий предикат, що складник «Доставка» WP4). Вага — Σ їхніх прогнозів; ключі — відбиток частки.
   */
  shippingCover?: ShippingCoverWaybill[];
  /** Стан фінансів замовлення (немає рядка — open): прогноз ваги доставки — знімок визнаного або поточний ланцюжок. */
  financeState?: string;
}

/** Неоплачена накладна-кандидат суми доставки з даними прогнозу (як WaybillRef WP4). */
export interface ShippingCoverWaybill extends CoverageWaybill {
  country: string | null;
  estimate: { amount: string; currency: string; source: string; currencyAssumed: boolean } | null;
}

/** Активний запис журналу (не сторно й не сторнований). */
const activeEntry = (db: DbOrTx) =>
  and(isNull(financeEntries.reversesEntryId), notExists(db.select({ one: sql`1` }).from(reversals).where(eq(reversals.reversesEntryId, financeEntries.id))));

/** Чи може рядок бути сумою, що замінює прогнози: категорія, без замовлення, додатна, з виміром (rules.ts). */
export function isAllocatableRow(row: Pick<ExpenseRow, "category" | "orderId" | "amount" | "currency" | "gateway" | "carrierCode">): boolean {
  if (!isCoveringCategory(row.category as never)) return false;
  return coverageApplies({
    category: row.category as CoveringCategory,
    hasOrder: row.orderId !== null,
    amountMinor: toMinorForCurrency(row.amount, row.currency.trim()),
    gateway: row.gateway,
    carrierCode: row.carrierCode,
  });
}

/**
 * Факт складника в джерелі (ще не проведений або вже проведений) — замовлення не кандидат (див. вгорі файла). Комісії —
 * не тут: по оплаті шлюзу (feeGatewayUncovered), бо рядок комісії однієї оплати не робить відомою комісію іншої;
 * доставка — не тут: ПО НАКЛАДНІЙ (shippingCoverFactsOf + waybill-coverage.ts periodSumWaybills), бо рахунок однієї
 * накладної не робить відомою вартість іншої (правило 3).
 */
function sourceFactExists(category: CoveringCategory): SQL | null {
  const component = COVERING_COMPONENT[category];
  if (component === "packaging") {
    return sql`exists (select 1 from ${inventoryValuations} where ${inventoryValuations.orderId} = ${orders.id}
      and ${inventoryValuations.kind} = 'outflow' and ${inventoryValuations.details}->>'movementType' = 'material_consume')`;
  }
  return null;
}

/** Кандидати розподілу витрати (див. вгорі файла); onlyOrderId — перевірити одне замовлення. */
export async function allocationCandidates(
  db: DbOrTx,
  row: ExpenseRow,
  opts: {
    includeTestOrders: boolean;
    onlyOrderId?: string;
    /** Виправлення: записи цієї (щойно анульованої, ще не сторнованої) витрати не роблять складник фактичним. */
    ignoreExpenseId?: string;
  },
): Promise<Candidate[]> {
  if (!isAllocatableRow(row)) return [];
  const category = row.category as CoveringCategory;
  const window = coverageWindow(row);
  const sourceFact = sourceFactExists(category);
  const feesByPayment = COVERING_COMPONENT[category] === "fees";
  const shippingByWaybill = COVERING_COMPONENT[category] === "shipping_cost";
  const conds: SQL[] = [
    gte(orders.placedAt, businessDayStart(window.from)),
    lte(orders.placedAt, businessDayEnd(window.to)),
    ne(orders.status, "cancelled"),
    sql`coalesce(${orderFinance.state}, 'open') in ('open', 'recognized')`,
  ];
  if (sourceFact) conds.push(sql`not ${sourceFact}`);
  if (opts.onlyOrderId) conds.push(eq(orders.id, opts.onlyOrderId));
  if (!opts.includeTestOrders) conds.push(eq(orders.shopifyTest, false));
  const dimension = COVERING_DIMENSION[category];
  if (dimension === "gateway" && row.gateway) {
    const g = row.gateway;
    conds.push(
      or(
        sql`exists (select 1 from ${orderShopifyFinance} where ${orderShopifyFinance.orderId} = ${orders.id} and ${g} = any(${orderShopifyFinance.paymentGatewayNames}))`,
        sql`exists (select 1 from ${orderTransactions} where ${orderTransactions.orderId} = ${orders.id} and ${orderTransactions.gateway} = ${g})`,
      )!,
    );
  }
  if (dimension === "carrier" && row.carrierCode) {
    // Накладна перевізника (§7.1): діюче відправлення застосунку або зовнішній номер; чи вона неоплачена — нижче, по
    // накладній (waybill-coverage.ts).
    const c = row.carrierCode;
    conds.push(
      or(
        sql`exists (select 1 from ${shipments} where ${shipments.orderId} = ${orders.id} and ${shipments.carrierCode} = ${c} and ${shipments.status} = 'created')`,
        sql`exists (select 1 from ${orderExternalWaybills} where ${orderExternalWaybills.orderId} = ${orders.id} and ${orderExternalWaybills.carrierCode} = ${c})`,
      )!,
    );
  }
  // Складник уже фактичний з іншого джерела (запис тієї самої категорії, не розподіл).
  conds.push(
    notExists(
      db
        .select({ one: sql`1` })
        .from(financeEntries)
        .where(
          and(
            eq(financeEntries.orderId, orders.id),
            eq(financeEntries.category, category),
            ne(financeEntries.sourceType, "allocation"),
            // Записи комісій Shopify — наслідок рядків order_transaction_fees: їх перевіряє правило по оплаті шлюзу.
            feesByPayment ? ne(financeEntries.sourceType, "shopify_fee") : undefined,
            // Записи рядків рахунків — наслідок carrier_invoice_lines: їх перевіряє правило по накладній (рахунок однієї
            // накладної не робить відомою вартість іншої; рядок без накладної — окрема витрата замовлення).
            shippingByWaybill ? ne(financeEntries.sourceType, "invoice_line") : undefined,
            opts.ignoreExpenseId ? sql`${financeEntries.sourceId} is distinct from ${opts.ignoreExpenseId}` : undefined,
            activeEntry(db),
          ),
        ),
    ),
  );
  // Діюча ручна витрата замовлення тієї самої категорії (може ще чекати визнання).
  conds.push(
    sql`not exists (select 1 from ${financeExpenses} fx where fx.order_id = ${orders.id} and fx.category = ${category} and fx.status = 'active')`,
  );
  // Покрите поточною версією розподілу іншої діючої (додатної) суми періоду тієї самої категорії — для комісій тієї
  // самої (категорії, шлюзу): частка суми PayPal не робить фактичною частину Stripe того самого замовлення (§8.1); для
  // доставки — того самого перевізника: частка суми перевізника X не покриває накладну перевізника Y (правило 3).
  const sameDimension =
    feesByPayment && row.gateway ? sql`and fo.gateway = ${row.gateway}` : shippingByWaybill && row.carrierCode ? sql`and fo.carrier_code = ${row.carrierCode}` : sql``;
  conds.push(
    sql`not exists (select 1 from ${financeExpenseAllocations} fa join ${financeExpenses} fo on fo.id = fa.expense_id
      where fa.order_id = ${orders.id} and fa.expense_version = fo.version and fo.status = 'active'
        and fo.covers_forecast and fo.amount > 0 and fo.category = ${category} and fo.id <> ${row.id} ${sameDimension})`,
  );
  const rows = await db
    .select({
      id: orders.id,
      placedAt: orders.placedAt,
      currency: orders.currency,
      total: orders.total,
      test: orders.shopifyTest,
      shipCountryCode: orders.shipCountryCode,
      financeState: sql<string>`coalesce(${orderFinance.state}, 'open')`,
      overrides: orderFinance.overrides,
    })
    .from(orders)
    .leftJoin(orderFinance, eq(orderFinance.orderId, orders.id))
    .where(and(...conds))
    .orderBy(asc(orders.placedAt), asc(orders.id));
  const out: Candidate[] = rows.map((r) => ({ id: r.id, placedAt: r.placedAt, currency: r.currency.trim(), total: r.total, test: r.test }));
  if (shippingByWaybill && row.carrierCode) {
    // Правила 3 і 10 (§10.3): кандидат — лише з неоплаченою накладною перевізника суми, за яку платить магазин, і зі
    // складником доставки, що обліковується (позначки власника, позиції без доставки — не кандидати й за виручкою).
    const facts = await shippingCoverFactsOf(db, rows);
    const result: Candidate[] = [];
    for (const [i, c] of out.entries()) {
      const f = facts.get(c.id)!;
      const cover = periodSumWaybills({ overrides: f.overrides, lines: f.lines, waybills: f.waybills, costLines: f.costLines, carrierCode: row.carrierCode });
      if (cover.length > 0) result.push({ ...c, shippingCover: cover, financeState: rows[i]!.financeState });
    }
    return result;
  }
  if (!feesByPayment || !row.gateway) return out;
  const kind = feeKindOfCategory(category)!;
  const facts = await feeFactsOf(db, out, opts.includeTestOrders);
  const rules = await loadFeeRules(db, { gateways: [row.gateway] });
  const result: Candidate[] = [];
  for (const c of out) {
    const f = facts.get(c.id)!;
    if (!f.groups.groups.some((g) => g.gateway === row.gateway)) continue;
    result.push({ ...c, feeWeight: f.ownerZero ? [] : feeAllocationWeightLines(f.groups, rules, row.gateway, kind, f.paymentDate) });
  }
  return result;
}

/**
 * Факти комісій кандидатів (fee-coverage.ts — те саме правило, що складник «Комісії» WP4): непокриті оплати за шлюзом
 * (кандидат суми шлюзу G — лише з непокритою оплатою G), дата оплати (дата правила) і позначка «Шлюз без комісії».
 */
async function feeFactsOf(db: DbOrTx, candidates: readonly Candidate[], includeTestOrders: boolean): Promise<Map<string, { groups: UncoveredFeeGroups; paymentDate: string; ownerZero: boolean }>> {
  const out = new Map<string, { groups: UncoveredFeeGroups; paymentDate: string; ownerZero: boolean }>();
  for (let i = 0; i < candidates.length; i += 500) {
    const chunk = candidates.slice(i, i + 500);
    const ids = chunk.map((c) => c.id);
    // Послідовно: одна транзакція — один клієнт pg.
    const txs = await db
      .select({
        id: orderTransactions.id,
        orderId: orderTransactions.orderId,
        kind: orderTransactions.kind,
        status: orderTransactions.status,
        test: orderTransactions.test,
        gateway: orderTransactions.gateway,
        amount: orderTransactions.amount,
        currency: orderTransactions.currency,
        processedAt: orderTransactions.processedAt,
        shopifyId: orderTransactions.shopifyTransactionId,
        parentShopifyId: orderTransactions.parentTransactionId,
      })
      .from(orderTransactions)
      .where(inArray(orderTransactions.orderId, ids));
    const fees = await db
      .select({ orderId: orderTransactionFees.orderId, transactionId: orderTransactionFees.transactionId, type: orderTransactionFees.type, currency: orderTransactionFees.currency })
      .from(orderTransactionFees)
      .where(inArray(orderTransactionFees.orderId, ids));
    const names = await db
      .select({ orderId: orderShopifyFinance.orderId, names: orderShopifyFinance.paymentGatewayNames })
      .from(orderShopifyFinance)
      .where(inArray(orderShopifyFinance.orderId, ids));
    const marks = await db.select({ orderId: orderFinance.orderId, overrides: orderFinance.overrides }).from(orderFinance).where(inArray(orderFinance.orderId, ids));
    for (const c of chunk) {
      const t = txs.filter((x) => x.orderId === c.id).map((x) => ({ ...x, currency: x.currency.trim() }));
      const f = fees.filter((x) => x.orderId === c.id).map((x) => ({ ...x, currency: x.currency.trim() }));
      // Те саме правило «транзакція рахується», що складник «Комісії» WP4 (counted-transactions.ts, огляд S5 R2-01).
      const includeTest = testTransactionsCounted(c.test, includeTestOrders);
      const groups = uncoveredFeeGroups(t, f, { paymentGatewayNames: names.find((x) => x.orderId === c.id)?.names ?? [], orderTotal: { amount: c.total, currency: c.currency }, includeTest });
      const ownerZero = Boolean(parseOrderOverrides(marks.find((x) => x.orderId === c.id)?.overrides).fees_zero_confirmed);
      out.set(c.id, { groups, paymentDate: paymentDateOf(t, c.placedAt, includeTest), ownerZero });
    }
  }
  return out;
}

interface ShippingCoverFacts {
  overrides: OrderOverrides;
  lines: Array<{ requiresShipping: boolean | null }>;
  /** Діючі відправлення застосунку (created) і зовнішні номери — як waybillRefs WP4. */
  waybills: ShippingCoverWaybill[];
  costLines: WaybillCostLine[];
}

const shipmentKey = (id: string) => `shipment:${id}`;
const externalKey = (id: string) => `external:${id}`;

/**
 * Факти доставки кандидатів (ті самі, що читає WP4 facts.server: позиції, позначки власника, відправлення з розрахунком
 * перевізника, зовнішні номери, зіставлені рядки рахунків) — для спільного предиката waybill-coverage.ts.
 */
async function shippingCoverFactsOf(
  db: DbOrTx,
  candidates: ReadonlyArray<{ id: string; shipCountryCode: string | null; overrides: unknown }>,
): Promise<Map<string, ShippingCoverFacts>> {
  const out = new Map<string, ShippingCoverFacts>();
  for (let i = 0; i < candidates.length; i += 500) {
    const chunk = candidates.slice(i, i + 500);
    const ids = chunk.map((c) => c.id);
    // Послідовно: одна транзакція — один клієнт pg.
    const lines = await db.select({ orderId: orderLineItems.orderId, requiresShipping: orderLineItems.requiresShipping }).from(orderLineItems).where(inArray(orderLineItems.orderId, ids));
    const ships = await db
      .select({
        id: shipments.id,
        orderId: shipments.orderId,
        status: shipments.status,
        carrierCode: shipments.carrierCode,
        requestSnapshot: shipments.requestSnapshot,
        eAmount: shipmentCostEstimates.amount,
        eCurrency: shipmentCostEstimates.currency,
        eSource: shipmentCostEstimates.source,
        eAssumed: shipmentCostEstimates.currencyAssumed,
        ePayer: shipmentCostEstimates.payer,
      })
      .from(shipments)
      .leftJoin(shipmentCostEstimates, and(eq(shipmentCostEstimates.shipmentId, shipments.id), eq(shipmentCostEstimates.kind, "carrier_reported")))
      .where(inArray(shipments.orderId, ids))
      .orderBy(asc(shipments.createdAt), asc(shipments.id));
    const external = await db
      .select({ id: orderExternalWaybills.id, orderId: orderExternalWaybills.orderId, carrierCode: orderExternalWaybills.carrierCode })
      .from(orderExternalWaybills)
      .where(inArray(orderExternalWaybills.orderId, ids))
      .orderBy(asc(orderExternalWaybills.createdAt), asc(orderExternalWaybills.id));
    const invoice = await db
      .select({
        orderId: carrierInvoiceLines.orderId,
        shipmentId: carrierInvoiceLines.shipmentId,
        externalWaybillId: carrierInvoiceLines.externalWaybillId,
        chargeType: carrierInvoiceLines.chargeType,
        amount: carrierInvoiceLines.amount,
        currency: carrierInvoiceLines.currency,
        matchStatus: carrierInvoiceLines.matchStatus,
        docStatus: carrierInvoices.status,
        posting: carrierInvoices.posting,
      })
      .from(carrierInvoiceLines)
      .innerJoin(carrierInvoices, eq(carrierInvoices.id, carrierInvoiceLines.invoiceId))
      .where(and(inArray(carrierInvoiceLines.orderId, ids), inArray(carrierInvoiceLines.lineKind, ["charge", "credit"])));
    for (const c of chunk) {
      const own = ships
        .filter((s) => s.orderId === c.id)
        .map((s) => ({ ...s, destinationCountry: snapshotText(s.requestSnapshot, ["destinationCountry"])?.toUpperCase() ?? null }));
      const country = orderDestinationCountry(own, c.shipCountryCode?.trim().toUpperCase() || null);
      const waybills: ShippingCoverWaybill[] = [
        ...own
          .filter((s) => s.status === "created")
          .map((s) => ({
            key: shipmentKey(s.id),
            carrierCode: s.carrierCode,
            payerRecipient: isRecipientPayer(s.ePayer),
            country: s.destinationCountry ?? country,
            estimate:
              s.eAmount !== null && s.eCurrency !== null
                ? { amount: s.eAmount, currency: s.eCurrency.trim(), source: s.eSource ?? "", currencyAssumed: Boolean(s.eAssumed) }
                : null,
          })),
        ...external.filter((e) => e.orderId === c.id).map((e) => ({ key: externalKey(e.id), carrierCode: e.carrierCode, payerRecipient: false, country, estimate: null })),
      ];
      const costLines: WaybillCostLine[] = invoice
        .filter((l) => l.orderId === c.id)
        .map((l) => ({
          waybillKey: l.shipmentId ? shipmentKey(l.shipmentId) : l.externalWaybillId ? externalKey(l.externalWaybillId) : null,
          active: l.docStatus === "active" && l.posting && (l.matchStatus === "matched" || l.matchStatus === "manual"),
          chargeType: l.chargeType,
          amount: l.amount,
          currency: l.currency.trim(),
        }));
      out.set(c.id, { overrides: parseOrderOverrides(c.overrides), lines: lines.filter((l) => l.orderId === c.id), waybills, costLines });
    }
  }
  return out;
}

/**
 * Ваги суми доставки: прогноз кожної неоплаченої накладної перевізника суми — визнане замовлення: заморожений знімок
 * (shipping_forecast_snapshots, §7.1 — саме його WP4 показує «≈»), відкрите: поточний ланцюжок shippingForecastChain
 * (carrier_reported → country_average → owner_table) на дату `now`, режим курсів — ядра (як WP4). Без суми — вага 0.
 */
async function shippingWeightLines(db: DbOrTx, candidates: readonly Candidate[], now: Date): Promise<Array<{ orderId: string; currency: string; amount: string }>> {
  const out: Array<{ orderId: string; currency: string; amount: string }> = [];
  const recognized = candidates.filter((c) => c.financeState === "recognized").map((c) => c.id);
  const snaps: Array<{ orderId: string; waybillKey: string; basis: string; amount: string | null; currency: string | null }> = [];
  for (let i = 0; i < recognized.length; i += 500) {
    snaps.push(
      ...(await db
        .select({ orderId: shippingForecastSnapshots.orderId, waybillKey: shippingForecastSnapshots.waybillKey, basis: shippingForecastSnapshots.basis, amount: shippingForecastSnapshots.amount, currency: shippingForecastSnapshots.currency })
        .from(shippingForecastSnapshots)
        .where(inArray(shippingForecastSnapshots.orderId, recognized.slice(i, i + 500)))),
    );
  }
  const open = candidates.some((c) => c.financeState !== "recognized");
  const settings = open ? await loadFinanceSettings(db) : null;
  const mode = open ? await resolveRateMode(db) : null;
  const cache = new Map<string, ShippingForecast | null>();
  const today = businessDate(now);
  for (const c of candidates) {
    for (const w of c.shippingCover ?? []) {
      let f: { basis: string; amount: string | null; currency: string | null } | null;
      if (c.financeState === "recognized") f = snaps.find((s) => s.orderId === c.id && s.waybillKey === w.key) ?? null;
      else f = await shippingForecastChain(db, { country: w.country, date: today, estimate: w.estimate, settings: settings!, mode: mode!, cache });
      const currency = f?.currency?.trim() ?? null;
      if (!f || f.basis === "none" || f.amount === null || currency === null || !isSupportedCurrency(currency)) continue;
      out.push({ orderId: c.id, currency, amount: f.amount });
    }
  }
  return out;
}

/** Значення в різних валютах → спільні одиниці (гривні × 10^10 за курсом дати; одна валюта — без конвертації). */
async function commonWeights(
  db: DbOrTx,
  values: ReadonlyArray<{ orderId: string; currency: string; minor: bigint; date: string }>,
  mode: AppMode,
): Promise<Map<string, bigint>> {
  const out = new Map<string, bigint>();
  const currencies = new Set(values.map((v) => v.currency));
  if (currencies.size <= 1) {
    for (const v of values) out.set(v.orderId, (out.get(v.orderId) ?? 0n) + (v.minor > 0n ? v.minor : 0n));
    return out;
  }
  for (const v of values) {
    const r = await rateFor(db, v.currency, v.date, { mode });
    if (!r.ok) throw new DomainError("finance.error.noRate", 422, { currency: v.currency, date: v.date });
    // Гривні в сотих частках × 10^10 (без округлення — лише ваги).
    const w = v.minor > 0n ? v.minor * r.scaled : 0n;
    out.set(v.orderId, (out.get(v.orderId) ?? 0n) + w);
  }
  return out;
}

/** Розподіл суми витрати на кандидатів (null — кандидатів немає: сума проводиться одним записом періоду). */
export async function computeAllocation(
  db: DbOrTx,
  row: ExpenseRow,
  opts: {
    mode: AppMode;
    includeTestOrders: boolean;
    ignoreExpenseId?: string;
    /** Момент розрахунку: дата поточного прогнозу доставки відкритих замовлень (як `today` WP4); типово — зараз. */
    now?: Date;
  },
): Promise<ComputedAllocation | null> {
  if (!row.coversForecast || row.status !== "active" || !isAllocatableRow(row)) return null;
  const candidates = await allocationCandidates(db, row, opts);
  if (candidates.length === 0) return null;
  const component = COVERING_COMPONENT[row.category as keyof typeof COVERING_COMPONENT];
  const dateOf = new Map(candidates.map((c) => [c.id, businessDate(c.placedAt)]));
  // Комісії: вага — прогноз правила виду суми на непокриті оплати її шлюзу (allocationCandidates); доставка — прогнози
  // неоплачених накладних перевізника суми (shippingWeightLines, правило 3); упаковка — прогноз складника
  // (order_finance_forecasts).
  const forecasts =
    component === "fees" && row.gateway
      ? candidates.flatMap((c) => (c.feeWeight ?? []).map((l) => ({ orderId: c.id, currency: l.currency, amount: l.amount })))
      : component === "shipping_cost"
        ? await shippingWeightLines(db, candidates, opts.now ?? new Date())
        : await db
            .select({ orderId: orderFinanceForecasts.orderId, currency: orderFinanceForecasts.currency, amount: orderFinanceForecasts.amount })
            .from(orderFinanceForecasts)
            .where(and(inArray(orderFinanceForecasts.orderId, candidates.map((c) => c.id)), eq(orderFinanceForecasts.component, component)));
  // Прогнози order_finance_forecasts — зі знаком впливу на прибуток (витрата «−», WP4/WP7, модель WP12a): вага —
  // величина прогнозу витрати (|сума|), інакше кожен справжній прогноз комісії / доставки / упаковки відкидався б (> 0) і
  // розподіл завжди падав би на виручку (§10.3 «пропорційно їхнім прогнозам», G13).
  const fWeights = await commonWeights(
    db,
    forecasts.map((f) => {
      const minor = toMinorForCurrency(f.amount, f.currency.trim());
      return { orderId: f.orderId, currency: f.currency.trim(), minor: minor < 0n ? -minor : minor, date: dateOf.get(f.orderId)! };
    }),
    opts.mode,
  );
  const total = toMinorForCurrency(row.amount, row.currency);
  let basis: ComputedAllocation["weightBasis"] = "forecast";
  let participants = candidates.filter((c) => (fWeights.get(c.id) ?? 0n) > 0n);
  let weights = participants.map((c) => fWeights.get(c.id)!);
  if (participants.length === 0) {
    basis = "revenue";
    const rWeights = await commonWeights(
      db,
      candidates.map((c) => ({ orderId: c.id, currency: c.currency, minor: toMinorForCurrency(c.total, c.currency), date: dateOf.get(c.id)! })),
      opts.mode,
    );
    const positive = candidates.filter((c) => (rWeights.get(c.id) ?? 0n) > 0n);
    participants = positive.length > 0 ? positive : candidates;
    weights = positive.length > 0 ? positive.map((c) => rWeights.get(c.id)!) : candidates.map(() => RATE_SCALE_FACTOR);
  }
  const parts = allocateCurrencyMinor(total, row.currency, weights);
  return {
    weightBasis: basis,
    shares: participants.map((c, i) => ({ orderId: c.id, minor: parts[i]!, ...(c.shippingCover ? { cover: c.shippingCover.map((w) => w.key) } : {}) })),
  };
}

/**
 * Детермінований id рядка частки (формат uuid v5): (витрата, версія, замовлення) + для доставки — відбиток набору
 * покритих накладних (waybill-coverage.ts waybillCoverKey). Так частка «пам'ятає», які накладні вона покриває: інший набір
 * зараз — частка застаріла (coveringStatusForOrder → stale_share; sameAllocation → нова версія).
 */
export function allocationRowId(expenseId: string, version: number, orderId: string, cover?: readonly string[]): string {
  const fingerprint = cover ? waybillCoverKey(cover) : "-";
  const b = createHash("sha256").update(`finance_expense_allocation|${expenseId.toLowerCase()}|v${version}|${orderId.toLowerCase()}|${fingerprint}`).digest();
  b[6] = (b[6]! & 0x0f) | 0x50;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.subarray(0, 16).toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** Рядки часток нової версії (ЄДИНЕ місце вставки: id — allocationRowId). */
export async function insertAllocationRows(db: DbOrTx, row: Pick<ExpenseRow, "id" | "currency">, version: number, computed: ComputedAllocation): Promise<void> {
  if (computed.shares.length === 0) return;
  await db.insert(financeExpenseAllocations).values(
    computed.shares.map((s) => ({
      id: allocationRowId(row.id, version, s.orderId, s.cover),
      expenseId: row.id,
      expenseVersion: version,
      orderId: s.orderId,
      amount: fromMinor(s.minor),
      currency: row.currency,
      weightBasis: computed.weightBasis,
    })),
  );
}

/** Поточні частки витрати (версія = версія витрати). */
export async function currentAllocations(db: DbOrTx, expense: Pick<ExpenseRow, "id" | "version">): Promise<AllocationRow[]> {
  return db
    .select()
    .from(financeExpenseAllocations)
    .where(and(eq(financeExpenseAllocations.expenseId, expense.id), eq(financeExpenseAllocations.expenseVersion, expense.version)))
    .orderBy(asc(financeExpenseAllocations.createdAt), asc(financeExpenseAllocations.orderId));
}

/**
 * Чи збігається новий розрахунок із поточними частками (ті самі замовлення й суми; для доставки — і той самий набір
 * покритих накладних: id рядка = allocationRowId з відбитком).
 */
export function sameAllocation(current: readonly Pick<AllocationRow, "id" | "expenseId" | "expenseVersion" | "orderId" | "amount">[], computed: ComputedAllocation | null): boolean {
  const next = computed?.shares ?? [];
  if (current.length !== next.length) return false;
  const byOrder = new Map(current.map((c) => [c.orderId, c]));
  return next.every((s) => {
    const a = byOrder.get(s.orderId);
    if (a === undefined || toMinor(a.amount) !== s.minor) return false;
    return s.cover === undefined || a.id === allocationRowId(a.expenseId, a.expenseVersion, s.orderId, s.cover);
  });
}

// ---------------------------------------------------------------------------
// I16 для WP4: стан покриття складника замовлення сумою періоду
// ---------------------------------------------------------------------------

export interface OrderCoveringStatus {
  /** Складник замовлення (fees / shipping_cost / packaging). */
  component: OrderComponent;
  category: CoveringCategory;
  expenseId: string;
  expenseVersion: number;
  /** Вимір суми: шлюз (комісії) / перевізник (доставка); null — без виміру (упаковка). */
  gateway: string | null;
  carrierCode: string | null;
  /**
   * - `allocated` — у замовлення є рядок частки ПОТОЧНОЇ версії діючої суми, і воно досі кандидат: частина складника
   *   (для комісій — пара (категорія, шлюз) суми) фактична (`basis = allocated`, частка може бути 0), прогноз її НЕ
   *   рахується;
   * - `awaiting_reallocation` — замовлення входить у вимір і вікно діючої суми й перерахунок дав би йому частку, але
   *   частки поточної версії немає (оформлене / імпортоване / знову враховане після збереження суми): прогноз НЕ
   *   рахується в «≈ Прогноз» (I16), доки розподіл не перераховано (завдання / «Перерахувати розподіл»);
   * - `stale_share` — частка поточної версії Є, але замовлення вже НЕ кандидат (комісія / доставка / упаковка стала
   *   відомою з іншого джерела: рядки комісій Shopify, ручна витрата замовлення, зіставлений рахунок, оцінка упаковки;
   *   замовлення скасовано чи виключено; доставка — позначка власника «Платить отримувач» / «Без витрат на доставку»,
   *   або змінився набір неоплачених накладних перевізника, які покриває частка): частка й новий факт не можуть обидва
   *   бути «Фактом» (§4) — складник «очікує перерахунку» (не остаточний; місяць не закривається), WP4 ставить перерахунок.
   */
  state: "allocated" | "awaiting_reallocation" | "stale_share";
}

/**
 * ВНУТРІШНЄ (WP4 syncOrderFinance, у його транзакції; без перевірки актора, без грошей): які складники замовлення
 * покриває сума періоду (§10.3, I16). Один рядок на (категорію, суму). Порожньо — сум немає. `state` — стан фінансів
 * замовлення (поза open / recognized кандидатом бути не може: лише частки, що застаріли).
 */
export async function coveringStatusForOrder(
  db: DbOrTx,
  orderId: string,
  opts: { mode?: AppMode; includeTestOrders?: boolean; state?: string; now?: Date } = {},
): Promise<OrderCoveringStatus[]> {
  const out: OrderCoveringStatus[] = [];
  const seen = new Set<string>();
  const allocated = await db
    .select({ expense: financeExpenses, allocationId: financeExpenseAllocations.id })
    .from(financeExpenseAllocations)
    .innerJoin(financeExpenses, eq(financeExpenses.id, financeExpenseAllocations.expenseId))
    .where(
      and(
        eq(financeExpenseAllocations.orderId, orderId),
        eq(financeExpenseAllocations.expenseVersion, financeExpenses.version),
        eq(financeExpenses.status, "active"),
        eq(financeExpenses.coversForecast, true),
        isNull(financeExpenses.orderId),
      ),
    )
    .orderBy(asc(financeExpenses.id));
  const counted = opts.state === undefined || opts.state === "open" || opts.state === "recognized";
  let includeTestOrders = opts.includeTestOrders;
  const testSetting = async () => (includeTestOrders ??= (await loadFinanceSettings(db)).includeTestOrders);
  for (const { expense: a, allocationId } of allocated) {
    if (!isCoveringCategory(a.category as never)) continue;
    const category = a.category as CoveringCategory;
    seen.add(a.id);
    // Частка поточної версії лишається чинною, лише поки замовлення — кандидат цієї суми (той самий предикат, що
    // розподіл); інакше факт з іншого джерела й частка рахувалися б обидва (огляд CI2). Доставка — ще й лише поки набір
    // неоплачених накладних, які покриває частка, той самий (відбиток у id рядка частки, правило 3): рахунок на одну з
    // двох накладних, анулювання рядка, нова / скасована накладна — частка застаріла.
    const [c] = counted ? await allocationCandidates(db, a, { includeTestOrders: await testSetting(), onlyOrderId: orderId }) : [];
    const candidate = c !== undefined && (!c.shippingCover || allocationId === allocationRowId(a.id, a.version, orderId, c.shippingCover.map((w) => w.key)));
    out.push({
      component: COVERING_COMPONENT[category],
      category,
      expenseId: a.id,
      expenseVersion: a.version,
      gateway: a.gateway,
      carrierCode: a.carrierCode,
      state: candidate ? "allocated" : "stale_share",
    });
  }
  if (!counted) return out;
  const [order] = await db.select({ placedAt: orders.placedAt }).from(orders).where(eq(orders.id, orderId));
  if (!order) return out;
  const day = businessDate(order.placedAt);
  const sums = await db
    .select()
    .from(financeExpenses)
    .where(
      and(
        eq(financeExpenses.status, "active"),
        eq(financeExpenses.coversForecast, true),
        isNull(financeExpenses.orderId),
        sql`${financeExpenses.amount} > 0`,
        or(
          and(isNull(financeExpenses.periodFrom), gte(financeExpenses.expenseDate, monthStart(day)), lte(financeExpenses.expenseDate, monthEnd(day))),
          and(lte(financeExpenses.periodFrom, day), gte(financeExpenses.periodTo, day)),
        ),
      ),
    )
    .orderBy(asc(financeExpenses.id));
  const pending = sums.filter((r) => !seen.has(r.id) && isAllocatableRow(r));
  if (pending.length === 0) return out;
  const tests = await testSetting();
  // syncOrderFinance (WP4) не знає режиму: ядро (resolveRateMode) — робочий сервер завжди production; демо й тести —
  // demo за наявністю демо-курсів (як costingRateMode WP2).
  const mode: AppMode = opts.mode ?? (await resolveRateMode(db));
  for (const r of pending) {
    const category = r.category as CoveringCategory;
    let wouldShare: boolean;
    try {
      const computed = await computeAllocation(db, r, { mode, includeTestOrders: tests, now: opts.now });
      wouldShare = computed?.shares.some((x) => x.orderId === orderId) ?? false;
    } catch {
      // Немає курсу для ваг різних валют: обережно — кандидат виміру й вікна вважається непокритим.
      wouldShare = (await allocationCandidates(db, r, { includeTestOrders: tests, onlyOrderId: orderId })).length > 0;
    }
    if (wouldShare) {
      out.push({ component: COVERING_COMPONENT[category], category, expenseId: r.id, expenseVersion: r.version, gateway: r.gateway, carrierCode: r.carrierCode, state: "awaiting_reallocation" });
    }
  }
  return out;
}
