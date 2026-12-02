/**
 * Етап 6, WP12b (крок S3): спільне для золотих випадків G1–G19 проти ЗАСТОСУНКУ.
 *  - Замовлення з фактами — GoldenOrder (tests/stage6/order-finance/golden-helpers.ts): факти пишуться так, як їх
 *    записують WP3 / WP2 / WP5 / власник, а журнал, стани й прогнози робить СПРАВЖНІЙ syncOrderFinance (WP4).
 *  - appJournal / appRates — сирі рядки застосунку (finance_entries, order_finance, order_finance_forecasts, fx_rates)
 *    у формі незалежної еталонної моделі (tests/stage6/reference/model, відображення — model/index.ts), щоб порівняти
 *    показники застосунку з моделлю НА ТИХ САМИХ даних (а не лише з числами §20.1).
 * Усі дані вигадані; персональних даних немає; зовнішніх систем немає.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "~/db/client.server";
import { financeEntries, fxRates, orderFinance, orderFinanceForecasts, orderTransactions, orders } from "~/db/schema";
import { businessDate } from "~/lib/periods";
import { fromMinor } from "~/lib/decimal";
import { summarizePart } from "~/modules/finance-analytics/pnl-part";
import { testTransactionsCounted, transactionCounts } from "~/modules/order-finance/counted-transactions";
import type { PnlRange } from "~/modules/finance-analytics/pnl.server";
import type { RefEntry, RefForecast, RefJournal, RefOrderMeta, RefRate } from "../reference/model";

export { GoldenOrder, insertRefRates, openGoldenEnv, prodCtx, tuples, type GoldenEnv } from "../order-finance/golden-helpers";

const SETTLED = new Set(["actual", "zero_confirmed", "not_applicable"]);

/** Рядок суми застосунку (соті) → «0.00» або null. */
export const money = (v: bigint | null): string | null => (v === null ? null : fromMinor(v));

/** Головні числа P&L застосунку (WP8 summarizePart) у формі, зручній для порівняння з моделлю. */
export function pnlNumbers(r: Pick<PnlRange, "total">) {
  const s = summarizePart(r.total);
  return {
    turnover: money(s.turnover),
    grossProfit: money(s.grossProfit.value),
    grossMargin: s.grossProfit.margin,
    profitFact: money(s.profitFact),
    profitForecast: money(s.profitForecast),
    factValue: money(s.factValue),
    forecastValue: money(s.forecastValue),
    orders: s.coverage.orders,
    final: s.coverage.final,
    preliminary: s.coverage.preliminary,
    incomplete: s.coverage.incomplete,
    orderMarginFact: s.orderMargin.fact,
    orderMarginForecast: s.orderMargin.forecast,
    periodMarginFact: s.periodMargin.fact,
    periodMarginForecast: s.periodMargin.forecast,
    notCountedOrders: s.notCounted.orders,
    notCountedRevenue: money(s.notCounted.netRevenue),
    netRevenue: money(s.netRevenue),
    summary: s,
  };
}

/**
 * Журнал застосунку у формі моделі (RefJournal). Записи — УСІ (зі сторно: reversesKey — ключ сторнованого запису);
 * замовлення — order_finance (state = profit_state для recognized, інакше state); прогнози — лише ті, що рахуються
 * (§4: попереднє замовлення, складник не остаточний і має прогноз; «Оцінка» виручки order_snapshot — окремо).
 * `includeTestOrders` — налаштування «Враховувати тестові замовлення», з яким звіти застосунку рахують дату оплати
 * прогнозу (S5c K1: спільне правило order-finance/counted-transactions.ts, як sqlPaymentDate звітів). Типово false —
 * тестові транзакції не рахуються (поведінка до S5c; для звичайних замовлень те саме за будь-якого налаштування).
 */
export async function appJournal(
  db: Db,
  opts: { orderIds?: readonly string[]; rateDatePolicy?: "payment_date" | "recognition_date"; includeTestOrders?: boolean } = {},
): Promise<RefJournal> {
  const rev = alias(financeEntries, "gj_rev");
  const where = opts.orderIds ? inArray(financeEntries.orderId, [...opts.orderIds]) : undefined;
  const rows = await db
    .select({ e: financeEntries, reversedKey: rev.idempotencyKey })
    .from(financeEntries)
    .leftJoin(rev, eq(rev.id, financeEntries.reversesEntryId))
    .where(where)
    .orderBy(asc(financeEntries.seq));
  const entries: RefEntry[] = rows.map(({ e, reversedKey }) => {
    const d = (e.details ?? {}) as Record<string, unknown>;
    const details: Record<string, string | number | boolean | null> = {};
    for (const [k, v] of Object.entries(d)) if (v === null || ["string", "number", "boolean"].includes(typeof v)) details[k] = v as string | number | boolean | null;
    if (e.quantity !== null) details.quantity = e.quantity;
    if (e.partnerId) details.partnerId = e.partnerId;
    return {
      key: e.idempotencyKey,
      orderId: e.orderId,
      lineId: e.orderLineItemId,
      productId: e.variantId ?? e.stockItemId,
      category: e.category as RefEntry["category"],
      amount: e.amount,
      currency: e.currency.trim(),
      recognizedOn: e.recognizedOn,
      fxOn: e.fxOn,
      originalOn: e.originalOn,
      isLate: e.isLate,
      isLateCompletion: e.isLateCompletion,
      reversesKey: reversedKey ?? null,
      details,
    };
  });
  const fin = await db
    .select({ f: orderFinance, country: orders.shipCountryCode })
    .from(orderFinance)
    .innerJoin(orders, eq(orders.id, orderFinance.orderId))
    .where(opts.orderIds ? inArray(orderFinance.orderId, [...opts.orderIds]) : undefined);
  const metas: RefOrderMeta[] = [];
  const forecastable = new Map<string, Set<string>>();
  for (const { f, country } of fin) {
    const comps = (f.components ?? {}) as Record<string, { state?: string; basis?: string | null; hasForecast?: boolean }>;
    const components: NonNullable<RefOrderMeta["components"]> = {};
    const missing: string[] = [];
    const counted = new Set<string>();
    for (const [k, c] of Object.entries(comps)) {
      if (!c?.state) continue;
      (components as Record<string, unknown>)[k] = { state: c.state, basis: c.basis ?? null };
      if (!SETTLED.has(c.state) && !c.hasForecast && (c.state === "missing" || c.state === "partial")) missing.push(k);
      if (!SETTLED.has(c.state) && c.hasForecast) counted.add(k);
    }
    forecastable.set(f.orderId, counted);
    metas.push({
      orderId: f.orderId,
      state: (f.state === "recognized" ? f.profitState : f.state) as RefOrderMeta["state"],
      recognizedOn: f.recognizedOn,
      country: country ?? undefined,
      components,
      missing: missing as RefOrderMeta["missing"],
    });
  }
  const stateOf = new Map(metas.map((m) => [m.orderId, m]));
  // Дата курсу прогнозу виручки й комісій (D-25): «дата оплати» — перша SALE / CAPTURE, що РАХУЄТЬСЯ (спільне правило
  // транзакцій: SUCCESS і не тестова, або тестова в тестовому замовленні з includeTestOrders), інакше дата оформлення;
  // «дата визнання» — recognized_on.
  const paymentDate = new Map<string, string>();
  if ((opts.rateDatePolicy ?? "payment_date") === "payment_date") {
    const tx = await db
      .select({
        orderId: orderTransactions.orderId,
        at: orderTransactions.processedAt,
        kind: orderTransactions.kind,
        status: orderTransactions.status,
        test: orderTransactions.test,
        orderTest: orders.shopifyTest,
      })
      .from(orderTransactions)
      .innerJoin(orders, eq(orders.id, orderTransactions.orderId))
      .orderBy(asc(orderTransactions.processedAt));
    for (const t of tx) {
      if (paymentDate.has(t.orderId) || (t.kind !== "SALE" && t.kind !== "CAPTURE") || !t.at) continue;
      if (!transactionCounts(t, testTransactionsCounted(t.orderTest, opts.includeTestOrders ?? false))) continue;
      paymentDate.set(t.orderId, businessDate(t.at));
    }
    const placed = await db.select({ id: orders.id, placedAt: orders.placedAt }).from(orders);
    for (const o of placed) if (!paymentDate.has(o.id) && o.placedAt) paymentDate.set(o.id, businessDate(o.placedAt));
  }
  const fcRows = await db
    .select()
    .from(orderFinanceForecasts)
    .where(opts.orderIds ? inArray(orderFinanceForecasts.orderId, [...opts.orderIds]) : undefined);
  const forecasts: RefForecast[] = [];
  for (const r of fcRows) {
    const m = stateOf.get(r.orderId);
    if (!m || !m.recognizedOn) continue;
    const isEstimate = r.component === "revenue" && r.basis === "order_snapshot";
    if (!isEstimate && !(m.state === "preliminary" && forecastable.get(r.orderId)?.has(r.component))) continue;
    forecasts.push({
      orderId: r.orderId,
      component: r.component as RefForecast["component"],
      amount: r.amount,
      currency: r.currency.trim(),
      fxOn: (r.component === "revenue" || r.component === "fees") && paymentDate.has(r.orderId) ? paymentDate.get(r.orderId)! : m.recognizedOn,
      recognizedOn: m.recognizedOn,
      basis: r.basis,
    });
  }
  return { entries, orders: metas, forecasts };
}

/** Курси застосунку (fx_rates: НБУ / ручні чинні) у формі моделі. */
export async function appRates(db: Db): Promise<RefRate[]> {
  const rows = await db
    .select()
    .from(fxRates)
    .where(and(eq(fxRates.quoteCurrency, "UAH"), sql`(${fxRates.source} <> 'manual' or ${fxRates.isCurrent})`));
  return rows.map((r) => ({
    currency: r.currency.trim(),
    date: r.effectiveDate,
    rate: r.rate,
    units: r.units,
    source: r.source as RefRate["source"],
    version: r.version,
    isCurrent: r.isCurrent,
  }));
}
