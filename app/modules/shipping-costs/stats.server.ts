/**
 * Етап 6, WP5: статистика доставки за період (docs/stage6-design.md §7.7) — СЕРВІС ВЛАСНИКА (`requireFinance("view")`
 * першим рядком). Період — за датою визнання замовлення. F1: кожна грошова сума — агрегат `finance_entries` (факт:
 * записи рядків рахунків `inv:` з ключем накладної, будь-які записи `shipping_cost` / `sales_shipping` замовлень,
 * `shipping_unallocated` періоду) або заморожених прогнозів `shipping_forecast_snapshots` (прогноз, окремо, з основою).
 * Одиниця — накладна: діючі відправлення застосунку й зовнішні номери визнаних замовлень (+ накладні, за якими є факт,
 * напр. прийнята вартість скасованого відправлення); замовлення без накладної — окремим лічильником.
 * WP8 (логістика в аналітиці) викликає цей сервіс і не рахує статистику доставки сам.
 * Прогноз накладної, за яку платить отримувач (платник Recipient у розрахунку перевізника або позначка власника «Платить
 * отримувач» / «Без витрат на доставку»), у статистику не йде (огляд S5, R4-10): рахунку магазину за неї не буде.
 * Кількість запитів не змінено (платник — тим самим запитом відправлень, позначки — тим самим запитом замовлень):
 * бюджет панелі «Фінанси» (tests/stage6/analytics/perf-pg.test.ts).
 */
import { and, asc, eq, gte, inArray, isNull, lte, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbOrTx } from "~/db/client.server";
import { financeDiscrepancies, financeEntries, orderExternalWaybills, orderFinance, orders, shipmentCostEstimates, shipments, shippingForecastSnapshots } from "~/db/schema";
import type { ChargeType, ShippingForecastBasis } from "~/domain/finance";
import { assertSupportedCurrency, convertMinor, isSupportedCurrency, toMinorForCurrency } from "~/lib/decimal";
import { fromMinor } from "~/lib/money";
import { businessDate, daysBetween } from "~/lib/periods";
import { requireFinance } from "~/modules/finance/core/access.server";
import { loadFinanceSettings } from "~/modules/finance/core/settings.server";
import { DEFAULT_STORE_ID } from "~/modules/finance/core/store.server";
import { createRateResolver, rateWindowOf } from "~/modules/fx/rate-for.server";
import { parseOrderOverrides, shippingOverrideOf } from "~/modules/order-finance/overrides";
import { isRecipientPayer } from "~/modules/order-finance/waybill-coverage";
import type { ServiceContext } from "~/server/types";
import { computeShippingStatistics, divRound, type ShippingStatistics, type StatWaybillInput } from "./stats";

const reversals = alias(financeEntries, "fe_ship_rev");
const activeEntry = (db: DbOrTx) => and(isNull(financeEntries.reversesEntryId), notExists(db.select({ one: sql`1` }).from(reversals).where(eq(reversals.reversesEntryId, financeEntries.id))));

export interface ShippingStatsPage {
  period: { from: string; to: string };
  stats: ShippingStatistics;
  /** «Середня фактична доставка на замовлення» (Σ shipping_cost будь-якого фактичного джерела). */
  perOrder: { recognizedOrders: number; ordersWithActual: number; average: string | null; withoutWaybill: number };
  /** «Доставка: сплачено покупцями vs фактично» за замовленнями з фактом. */
  paidVsActual: { orders: number; paid: string; actual: string; difference: string } | null;
  /** Нерозподілені рядки рахунків періоду (shipping_unallocated + мито без замовлення з рахунків). */
  unallocated: { amount: string; entries: number };
  openLossDiscrepancies: number;
  /** Обмеження робочого режиму: відправлень застосунку немає — терміни й частка доставлених недоступні. */
  limitations: { noAppShipments: boolean; mode: "demo" | "production" };
  /** Записи без курсу для валюти статистики (не в сумах). */
  unconverted: number;
}

interface EntryRow {
  orderId: string | null;
  category: string;
  amount: string;
  currency: string;
  fxOn: string;
  waybillKey: string | null;
  chargeType: string | null;
}

export async function loadShippingStatistics(ctx: Pick<ServiceContext, "db" | "actor" | "mode">, input: { from: string; to: string; currency?: string | null }): Promise<ShippingStatsPage> {
  requireFinance(ctx, "view");
  const db = ctx.db;
  const settings = await loadFinanceSettings(db);
  const currency = input.currency && isSupportedCurrency(input.currency) ? input.currency : settings.reportingCurrency;
  const recognized = await db
    .select({ orderId: orderFinance.orderId, recognizedOn: orderFinance.recognizedOn, orderNumber: orders.orderNumber, country: orders.shipCountryCode, overrides: orderFinance.overrides })
    .from(orderFinance)
    .innerJoin(orders, eq(orders.id, orderFinance.orderId))
    .where(and(eq(orderFinance.storeId, DEFAULT_STORE_ID), eq(orderFinance.state, "recognized"), gte(orderFinance.recognizedOn, input.from), lte(orderFinance.recognizedOn, input.to)))
    .orderBy(asc(orderFinance.recognizedOn), asc(orderFinance.orderId));
  const orderIds = recognized.map((r) => r.orderId);
  const byOrder = new Map(recognized.map((r) => [r.orderId, r]));
  const chunks = <T>(xs: readonly T[], n = 500) => Array.from({ length: Math.ceil(xs.length / n) }, (_v, i) => xs.slice(i * n, i * n + n));

  const ship: Array<{ id: string; orderId: string; status: string; weight: number | null; country: string | null; handedOverAt: Date | null; deliveredAt: Date | null; payer: string | null }> = [];
  const ext: Array<{ id: string; orderId: string }> = [];
  const snaps: Array<{ orderId: string; key: string; basis: ShippingForecastBasis; amount: string | null; currency: string | null }> = [];
  const entries: EntryRow[] = [];
  for (const ids of chunks(orderIds)) {
    ship.push(
      ...(await db
        .select({
          id: shipments.id,
          orderId: shipments.orderId,
          status: shipments.status,
          weight: shipments.chargeableWeightGrams,
          country: sql<string | null>`${shipments.requestSnapshot} ->> 'destinationCountry'`,
          handedOverAt: shipments.handedOverAt,
          deliveredAt: shipments.deliveredAt,
          payer: shipmentCostEstimates.payer,
        })
        .from(shipments)
        .leftJoin(shipmentCostEstimates, and(eq(shipmentCostEstimates.shipmentId, shipments.id), eq(shipmentCostEstimates.kind, "carrier_reported")))
        .where(inArray(shipments.orderId, ids))),
    );
    ext.push(...(await db.select({ id: orderExternalWaybills.id, orderId: orderExternalWaybills.orderId }).from(orderExternalWaybills).where(inArray(orderExternalWaybills.orderId, ids))));
    snaps.push(
      ...(await db
        .select({ orderId: shippingForecastSnapshots.orderId, key: shippingForecastSnapshots.waybillKey, basis: shippingForecastSnapshots.basis, amount: shippingForecastSnapshots.amount, currency: shippingForecastSnapshots.currency })
        .from(shippingForecastSnapshots)
        .where(inArray(shippingForecastSnapshots.orderId, ids))),
    );
    entries.push(
      ...(await db
        .select({
          orderId: financeEntries.orderId,
          category: financeEntries.category,
          amount: financeEntries.amount,
          currency: financeEntries.currency,
          fxOn: financeEntries.fxOn,
          waybillKey: sql<string | null>`${financeEntries.details} ->> 'waybillKey'`,
          chargeType: sql<string | null>`${financeEntries.details} ->> 'chargeType'`,
        })
        .from(financeEntries)
        .where(and(eq(financeEntries.storeId, DEFAULT_STORE_ID), inArray(financeEntries.orderId, ids), inArray(financeEntries.category, ["shipping_cost", "return_shipping_cost", "duties_paid", "sales_shipping"]), activeEntry(db)))),
    );
  }
  const unalloc = await db
    .select({ amount: financeEntries.amount, currency: financeEntries.currency, fxOn: financeEntries.fxOn })
    .from(financeEntries)
    .where(
      and(
        eq(financeEntries.storeId, DEFAULT_STORE_ID),
        isNull(financeEntries.orderId),
        eq(financeEntries.sourceType, "invoice_line"),
        inArray(financeEntries.category, ["shipping_unallocated", "duties_paid"]),
        gte(financeEntries.recognizedOn, input.from),
        lte(financeEntries.recognizedOn, input.to),
        activeEntry(db),
      ),
    );
  const all = [...entries.map((e) => ({ currency: e.currency.trim(), fxOn: e.fxOn })), ...unalloc.map((e) => ({ currency: e.currency.trim(), fxOn: e.fxOn }))];
  for (const s of snaps) {
    const o = byOrder.get(s.orderId);
    if (s.amount !== null && s.currency && o?.recognizedOn) all.push({ currency: s.currency.trim(), fxOn: o.recognizedOn });
  }
  // Поріг розбіжності (shippingVariance) конвертується на кінець періоду (нижче `conv(…, input.to)`): дата має бути у
  // вікні курсів, інакше resolver відмовляє (RangeError) для статистики у валюті, відмінній від валюти порогу (WP8, S2).
  all.push({ currency: settings.shippingVariance.currency, fxOn: input.to });
  const window = rateWindowOf(all, [currency]);
  const resolver = window ? await createRateResolver(db, window, { mode: ctx.mode }) : null;
  const rate = (c: string, d: string) => (c === "UAH" ? 10_000_000_000n : resolver ? resolver.scaled(c, d) : null);
  const dY = assertSupportedCurrency(currency);
  let unconverted = 0;
  const conv = (amount: string, cur: string, fxOn: string): bigint | null => {
    const minor = toMinorForCurrency(amount, cur);
    if (cur === currency) return minor;
    const px = rate(cur, fxOn);
    const py = rate(currency, fxOn);
    if (px === null || py === null) {
      unconverted += 1;
      return null;
    }
    return convertMinor(minor, px, py, dY);
  };

  // Накладні.
  const waybills = new Map<string, StatWaybillInput>();
  /** Замовлення з позначкою «Платить отримувач» / «Без витрат на доставку» — прогнозу витрати немає. */
  const noShippingCost = new Set(recognized.filter((r) => shippingOverrideOf(parseOrderOverrides(r.overrides)) !== null).map((r) => r.orderId));
  const addWaybill = (key: string, orderId: string, source: "app" | "external", weight: number | null, country: string | null, deliveryDays: number | null, recipientPays = false) => {
    const o = byOrder.get(orderId)!;
    const snap = recipientPays || noShippingCost.has(orderId) ? undefined : snaps.find((s) => s.orderId === orderId && s.key === key);
    waybills.set(key, {
      key,
      orderId,
      orderNumber: o.orderNumber,
      source,
      country: (country ?? o.country ?? null)?.trim().toUpperCase() || null,
      chargeableWeightGrams: weight,
      recognizedOn: o.recognizedOn!,
      forecast:
        snap && snap.basis !== "none" && snap.amount !== null && snap.currency ? { basis: snap.basis, amount: snap.amount, currency: snap.currency.trim(), fxOn: o.recognizedOn! } : null,
      lines: [],
      deliveryDays,
    });
  };
  for (const s of ship) {
    if (s.status !== "created") continue;
    const days = s.handedOverAt && s.deliveredAt ? Math.max(0, daysBetween(businessDate(s.handedOverAt), businessDate(s.deliveredAt))) : null;
    addWaybill(`shipment:${s.id}`, s.orderId, "app", s.weight, s.country, days, isRecipientPayer(s.payer));
  }
  for (const e of ext) addWaybill(`external:${e.id}`, e.orderId, "external", null, null, null);
  for (const e of entries) {
    if (!e.orderId || !e.waybillKey || e.category === "sales_shipping") continue;
    if (!waybills.has(e.waybillKey)) {
      // Факт за накладною поза діючими (напр. «Прийняти як витрату замовлення» скасованого відправлення).
      const s = e.waybillKey.startsWith("shipment:") ? ship.find((x) => `shipment:${x.id}` === e.waybillKey) : null;
      addWaybill(e.waybillKey, e.orderId, s ? "app" : "external", s?.weight ?? null, s?.country ?? null, null, isRecipientPayer(s?.payer));
    }
    waybills.get(e.waybillKey)!.lines.push({ chargeType: (e.chargeType ?? "other") as ChargeType, amount: fromMinor(-toMinorForCurrency(e.amount, e.currency.trim())), currency: e.currency.trim(), fxOn: e.fxOn });
  }
  const variance = settings.shippingVariance;
  const minVar = conv(variance.minAmount, variance.currency, input.to);

  // Сплачено покупцями — на замовлення (для країн і «сплачено vs фактично»).
  const paidByOrder = new Map<string, bigint | null>();
  const actualByOrder = new Map<string, bigint | null>();
  for (const e of entries) {
    if (!e.orderId) continue;
    const v = conv(e.amount, e.currency.trim(), e.fxOn);
    if (e.category === "sales_shipping") {
      const prev = paidByOrder.has(e.orderId) ? paidByOrder.get(e.orderId)! : 0n;
      paidByOrder.set(e.orderId, prev === null || v === null ? null : prev + v);
    } else if (e.category === "shipping_cost") {
      const prev = actualByOrder.has(e.orderId) ? actualByOrder.get(e.orderId)! : 0n;
      // Записи витрат від'ємні → вартість додатна.
      actualByOrder.set(e.orderId, prev === null || v === null ? null : prev - v);
    }
  }
  const stats = computeShippingStatistics([...waybills.values()], {
    currency,
    rate,
    variance: { percent: variance.percent, minMinor: minVar ?? toMinorForCurrency(variance.minAmount, variance.currency) },
    paidByOrder,
    countryOfOrder: new Map(recognized.map((r) => [r.orderId, r.country?.trim().toUpperCase() || null])),
  });

  const withActual = [...actualByOrder.entries()].filter(([, v]) => v !== null) as Array<[string, bigint]>;
  const sumActual = withActual.reduce((a, [, v]) => a + v, 0n);
  const ordersWithWaybill = new Set([...waybills.values()].map((w) => w.orderId));
  let pvaPaid = 0n;
  let pvaActual = 0n;
  let pvaN = 0;
  for (const [orderId, actual] of withActual) {
    const paid = paidByOrder.get(orderId);
    if (paid === undefined || paid === null) continue;
    pvaPaid += paid;
    pvaActual += actual;
    pvaN += 1;
  }
  let unallocMinor = 0n;
  for (const u of unalloc) {
    const v = conv(u.amount, u.currency.trim(), u.fxOn);
    if (v !== null) unallocMinor -= v;
  }
  const [loss] = await db
    .select({ c: sql<number>`count(*)::int` })
    .from(financeDiscrepancies)
    .where(and(eq(financeDiscrepancies.storeId, DEFAULT_STORE_ID), eq(financeDiscrepancies.type, "shipping_loss"), eq(financeDiscrepancies.status, "open")));
  return {
    period: { from: input.from, to: input.to },
    stats,
    perOrder: {
      recognizedOrders: recognized.length,
      ordersWithActual: withActual.length,
      average: withActual.length > 0 ? fromMinor(divRound(sumActual, BigInt(withActual.length))) : null,
      withoutWaybill: recognized.filter((r) => !ordersWithWaybill.has(r.orderId)).length,
    },
    paidVsActual: pvaN > 0 ? { orders: pvaN, paid: fromMinor(pvaPaid), actual: fromMinor(pvaActual), difference: fromMinor(pvaPaid - pvaActual) } : null,
    unallocated: { amount: fromMinor(unallocMinor), entries: unalloc.length },
    openLossDiscrepancies: Number(loss?.c ?? 0),
    limitations: { noAppShipments: !ship.some((s) => s.status === "created"), mode: ctx.mode },
    unconverted: unconverted + stats.unconverted,
  };
}
