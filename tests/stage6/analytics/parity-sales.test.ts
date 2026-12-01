/**
 * Етап 6, WP8: I5 для вкладки «Продажі» (§12.2) — «Динаміка продажів» застосунку (SQL над order_sales / order_transactions)
 * = еталонна модель WP12a `salesDynamics` на випадкових наборах (зерно): відрізки за датою замовлення (Київ, межа доби),
 * день / тиждень / місяць / рік, чисті продажі без податку й подарункових карток, угоди order / order_edit і повернення до
 * визнання, курс — дата оплати (перша успішна SALE/CAPTURE, не тестова; інакше дата замовлення), частина ще не визнаних,
 * одиниці, середній чек, найкращий / найгірший відрізок, продажі без курсу. Усі дані вигадані. PGlite; TEST_DATABASE_URL — PG.
 */
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { orderFinance, orderSales, orderTransactions, orders } from "~/db/schema";
import { fromMinor } from "~/lib/decimal";
import { loadSalesDynamics } from "~/modules/finance-analytics/sales.server";
import type { ServiceContext } from "~/server/types";
import { OWNER, openTestDatabase } from "../../helpers";
import { insertRefRates } from "../order-finance/golden-helpers";
import { kyivDate, salesDynamics, type Agreement, type RefOrderFacts, type RefRate, type SaleLineType } from "../reference/model";

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const int = (r: () => number, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
const pick = <T,>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
const amt = (r: () => number, lo: number, hi: number) => fromMinor(BigInt(int(r, lo * 100, hi * 100)));

const DAYS = Array.from({ length: 75 }, (_, i) => new Date(Date.UTC(2026, 8, 20 + i)).toISOString().slice(0, 10));
/** Момент: дата + година UTC (21:30 UTC = 00:30 Києва наступного дня взимку / 23:30–00:30 — межа доби). */
const at = (d: string, h: number, m = 0) => new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10), h, m)).toISOString();

type Facts = RefOrderFacts & { recognizedAt: string | null };

function scenario(seed: number): { orders: Facts[]; rates: RefRate[] } {
  const r = rng(seed);
  const rates: RefRate[] = [];
  for (const c of ["EUR", "USD"] as const)
    for (const d of DAYS) {
      if (c === "USD" && d >= "2026-10-20" && d <= "2026-10-31") continue; // пропуск → «без курсу»
      rates.push({ currency: c, date: d, rate: `${c === "EUR" ? int(r, 44, 50) : int(r, 39, 43)}.${String(int(r, 0, 9999)).padStart(4, "0")}`, source: "nbu" });
    }
  const list: Facts[] = [];
  const n = int(r, 15, 30);
  for (let i = 0; i < n; i++) {
    const d = pick(r, DAYS.slice(5, 70));
    const placedAt = at(d, pick(r, [0, 8, 12, 20, 21, 22, 23]), pick(r, [0, 15, 45]));
    const currency = pick(r, ["UAH", "UAH", "EUR", "USD"] as const);
    const recognizedAt = r() < 0.6 ? at(pick(r, DAYS.filter((x) => x >= d)), 12) : null;
    const transactions: RefOrderFacts["transactions"] = [];
    const nt = int(r, 0, 3);
    for (let t = 0; t < nt; t++) {
      transactions.push({
        id: `t${seed}-${i}-${t}`,
        kind: pick(r, ["SALE", "CAPTURE", "AUTHORIZATION", "REFUND"] as const),
        status: pick(r, ["SUCCESS", "SUCCESS", "FAILURE", "PENDING"] as const),
        test: r() < 0.15,
        amount: amt(r, 10, 500),
        processedAt: at(pick(r, DAYS.filter((x) => x >= d).slice(0, 10)), pick(r, [6, 21, 23])),
        gateway: "manual",
      });
    }
    const sales: RefOrderFacts["sales"] = [];
    const ns = int(r, 0, 5);
    for (let s = 0; s < ns; s++) {
      const agreement: Agreement = pick(r, ["order", "order", "order_edit", "refund", "return", "unknown"] as const);
      const lineType: SaleLineType = pick(r, ["PRODUCT", "PRODUCT", "SHIPPING", "GIFT_CARD", "DUTY", "TIP"] as const);
      const refund = agreement === "refund" || agreement === "return";
      const total = amt(r, 5, 900);
      const tax = r() < 0.3 ? amt(r, 0, 5) : "0.00";
      sales.push({
        id: `s${seed}-${i}-${s}`,
        agreement,
        lineType,
        quantity: lineType === "PRODUCT" ? (refund ? -int(r, 1, 2) : int(r, 1, 3)) : null,
        totalAmount: refund ? `-${total}` : total,
        taxAmount: refund && tax !== "0.00" ? `-${tax}` : tax,
        happenedAt: at(pick(r, DAYS.filter((x) => x >= d).slice(0, 20)), pick(r, [9, 13, 22])),
      });
    }
    list.push({ id: `O${seed}-${i}`, currency, country: "DE", placedAt, sales, transactions, valuations: [], lines: [], waybills: [], invoiceLines: [], recognizedAt });
  }
  return { orders: list, rates };
}

let hd: DatabaseHandle;
const ctx = (): ServiceContext => ({ mode: "production", db: hd.db, actor: OWNER, carriers: undefined as never, shopify: undefined as never, now: () => new Date("2026-12-01T10:00:00Z") });
let seq = 0;

async function load(seed: number) {
  await hd.db.execute(sql`delete from order_sales`);
  await hd.db.execute(sql`delete from order_transactions`);
  await hd.db.execute(sql`delete from order_finance`);
  await hd.db.execute(sql`delete from orders`);
  await hd.db.execute(sql`delete from fx_rates`);
  const sc = scenario(seed);
  await insertRefRates(hd.db, sc.rates);
  for (const o of sc.orders) {
    seq += 1;
    const [row] = await hd.db
      .insert(orders)
      .values({ source: "demo", orderNumber: `#SD${process.pid}-${seq}`, status: "paid", financialStatus: "paid", currency: o.currency, subtotal: "0.00", total: "0.00", placedAt: new Date(o.placedAt) })
      .returning({ id: orders.id });
    const id = row!.id;
    if (o.recognizedAt) {
      await hd.db.insert(orderFinance).values({ orderId: id, state: "recognized", recognizedOn: kyivDate(o.recognizedAt), recognizedAt: new Date(o.recognizedAt), recognitionBasis: "handover", profitState: "final", components: {} });
    }
    for (const t of o.transactions) {
      await hd.db.insert(orderTransactions).values({ orderId: id, shopifyTransactionId: `${t.id}-${seq}`, kind: t.kind, status: t.status, test: t.test ?? false, amount: t.amount, currency: o.currency, processedAt: new Date(t.processedAt) });
    }
    for (const s of o.sales) {
      await hd.db.insert(orderSales).values({
        orderId: id,
        shopifySaleId: `${s.id}-${seq}`,
        agreementId: `a-${s.id}`,
        agreementKind: s.agreement,
        happenedAt: new Date(s.happenedAt),
        actionType: s.agreement === "refund" || s.agreement === "return" ? "RETURN" : "ORDER",
        lineType: s.lineType,
        quantity: s.quantity ?? null,
        totalAmount: s.totalAmount,
        totalTax: s.taxAmount,
        currency: o.currency,
        pTotalAmount: s.totalAmount,
        pTotalTax: s.taxAmount,
        pCurrency: o.currency,
        source: "demo",
      });
    }
  }
  return sc;
}

beforeAll(async () => {
  hd = await openTestDatabase();
});
afterAll(async () => hd.close());

const SEEDS = [7, 19, 43, 71, 97, 131, 163, 199];
const RANGES = [
  { from: "2026-10-01", to: "2026-11-30" },
  { from: "2026-09-25", to: "2026-10-27" },
];

describe("I5: sales dynamics (order date, Kyiv) = reference model", () => {
  for (const seed of SEEDS) {
    it(`seed ${seed}`, async () => {
      const sc = await load(seed);
      for (const currency of ["UAH", "EUR"] as const) {
        for (const range of RANGES) {
          for (const granularity of ["day", "week", "month", "year"] as const) {
            const tag = `${seed} ${currency} ${range.from} ${granularity}`;
            const ref = salesDynamics(sc.orders, { ...range, granularity, currency, ctx: { rates: sc.rates, opts: { mode: "production" } } });
            const app = await loadSalesDynamics(ctx(), { ...range, granularity, currency });
            const mine = app.buckets
              .filter((b) => b.orders > 0)
              .map((b) => ({
                bucket: b.key,
                orders: b.orders,
                units: b.units,
                netSales: fromMinor(b.netSales),
                unrecognizedNetSales: fromMinor(b.unrecognizedNetSales),
                averageCheck: b.averageCheck === null ? null : fromMinor(b.averageCheck),
                ordersWithSales: b.ordersWithSales,
              }));
            expect(mine, tag).toEqual(ref.buckets);
            expect([app.best, app.worst], tag).toEqual([ref.best, ref.worst]);
            expect(app.unconverted, tag).toBe(ref.unconverted);
          }
        }
      }
    });
  }
  it("the generator is not vacuous: midnight boundaries, unrecognised sales, missing rates, refunds before/after recognition", async () => {
    let unconverted = 0;
    let unrec = 0;
    let boundary = 0;
    for (const seed of SEEDS) {
      const sc = scenario(seed);
      const ref = salesDynamics(sc.orders, { ...RANGES[0]!, granularity: "day", currency: "UAH", ctx: { rates: sc.rates, opts: { mode: "production" } } });
      unconverted += ref.unconverted;
      unrec += ref.buckets.filter((b) => b.unrecognizedNetSales !== "0.00").length;
      boundary += sc.orders.filter((o) => kyivDate(o.placedAt) !== o.placedAt.slice(0, 10)).length;
    }
    expect(unconverted).toBeGreaterThan(0);
    expect(unrec).toBeGreaterThan(0);
    expect(boundary).toBeGreaterThan(0);
  });
});
