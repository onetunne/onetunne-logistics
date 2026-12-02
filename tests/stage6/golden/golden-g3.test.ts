/**
 * Етап 6, WP12b (крок S3): золотий G3 (§20.1) на рівні ЗАСТОСУНКУ — курси НБУ 20.11.2026 збережено справжнім
 * storeOfficialRates (EUR 49,5335; USD 45,0532; HUF 13,4308 за 100; JPY 2,818 за 10; KRW 3,0812 за 100 — вигаданий),
 * записи — справжні сервіси (продаж замовлення через WP4, витрати / доходи через WP6), суми показу — СПРАВЖНІЙ агрегатор
 * P&L WP8 (одне округлення на запис, без попереднього округлення кросу), картка замовлення — WP4:
 *  - 100,00 EUR → 4 953,35 UAH, 109,94 USD, 36 880,53 HUF, 17 578 JPY, 160 760 KRW; 123 456,78 EUR → 135 733,90 USD
 *    (крос 1,0994 дав би 135 728,38);
 *  - 0,64 EUR → 112 JPY (одне округлення; через 112,50 вийшло б 113); 1 000 JPY → 281,80 UAH і 9 146 KRW;
 *    10 000 KRW → 308,12 UAH і 6,22 EUR; 50 000 KRW → 5 467 JPY (I6 з валютами з 0 знаками в обидва боки);
 *  - продаж 100,00 EUR, покупець платив 86,40 GBP → P&L у EUR (100,00), «неявне 0,8640» лише довідково на картці;
 *  - GBP з ручним курсом лише на 12.11 (розрив 8 днів) → запис «Без курсу», поза сумами, перелічено окремо (ніколи 0).
 * Очікування — G3_EXPECTED (tests/stage6/reference/golden/misc.ts). PGlite; TEST_DATABASE_URL — PostgreSQL 16.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fxRates, orderSales, orderShopifyFinance, orderTransactions } from "~/db/schema";
import { createExpense } from "~/modules/expenses/expenses.server";
import { loadPnlRange } from "~/modules/finance-analytics/pnl.server";
import { summarizePart } from "~/modules/finance-analytics/pnl-part";
import { saveFinanceSettings } from "~/modules/finance/core/settings.server";
import { storeOfficialRates } from "~/modules/fx/rates-store.server";
import { loadOrderFinanceCard } from "~/modules/order-finance/card.server";
import { scaledRateToDecimal, ratePerUnitScaled } from "~/lib/decimal";
import * as G from "../reference/golden";
import type { RefOrderFacts } from "../reference/model";
import { GoldenOrder, money, openGoldenEnv, prodCtx, type GoldenEnv } from "./helpers";

const X = G.G3_EXPECTED;
const AT = "2026-11-28T10:00:00Z";
const DISPLAY = ["UAH", "EUR", "USD", "HUF", "JPY", "KRW", "GBP"];
let env: GoldenEnv;
let order: GoldenOrder;

const ORDER: RefOrderFacts = {
  id: "ord-g3",
  currency: "EUR",
  country: "GB",
  placedAt: "2026-11-20T08:00:00Z",
  handedOverAt: "2026-11-20T12:00:00Z",
  lines: [{ id: "li-g3", productId: "prod-g3", quantity: 1 }],
  sales: [{ id: "s-g3", agreement: "order", lineType: "PRODUCT", lineId: "li-g3", productId: "prod-g3", quantity: 1, totalAmount: "100.00", taxAmount: "0.00", happenedAt: "2026-11-20T08:00:00Z" }],
  transactions: [{ id: "t-g3", kind: "SALE", status: "SUCCESS", amount: "100.00", processedAt: "2026-11-20T08:00:00Z", gateway: "shopify_payments", fees: [] }],
  valuations: [],
  waybills: [],
  invoiceLines: [],
};

const expense = (category: string, amount: string, currency: string, date: string) =>
  createExpense(prodCtx(env, `${date}T09:00:00Z`), { operationId: randomUUID(), category, amount, currency, dateMode: "single", expenseDate: date, ...(category === "advertising" ? { channel: "meta" } : {}), description: "G3 (вигадано)" });

/** Рядок P&L застосунку за діапазоном одного дня у валюті показу. */
async function line(day: string, currency: string, row: "A" | "M" | "O") {
  const r = await loadPnlRange(prodCtx(env, AT), { from: day, to: day, currency });
  return { value: money(summarizePart(r.total).row(row).total), unconverted: r.total.unconverted, r };
}

beforeAll(async () => {
  env = await openGoldenEnv([]);
  // Курси НБУ — справжнім шляхом збереження офіційних курсів (як щоденне завдання НБУ).
  await storeOfficialRates(
    env.db,
    G.G3_RATES.map((r) => ({ currency: r.currency, effectiveDate: r.date, rate: r.rate, units: r.units ?? 1, setOn: null })),
    { fetchedAt: new Date("2026-11-20T15:00:00Z"), mode: "production" },
  );
  // GBP — лише ручна таблиця з розривом 8 днів (12.11 → 20.11).
  const gbp = G.G3_MANUAL_RATES.find((r) => r.currency === "GBP")!;
  await env.db.insert(fxRates).values({ source: "manual", currency: "GBP", quoteCurrency: "UAH", effectiveDate: gbp.date, rate: gbp.rate, units: 1, ratePerUnit: scaledRateToDecimal(ratePerUnitScaled(gbp.rate, 1)), version: 1, isCurrent: true, enteredBy: "test-owner", reason: "G3" });
  await saveFinanceSettings(prodCtx(env, "2026-11-01T08:00:00Z"), { displayCurrencies: DISPLAY }, { reason: "G3" });
  order = await new GoldenOrder(env, ORDER).create();
  await order.advance("2026-11-20T12:00:00Z", { sync: false });
  // Покупець платив у GBP (presentment): 86,40 GBP за 100,00 EUR магазину.
  await env.db.update(orderShopifyFinance).set({ presentmentCurrency: "GBP" }).where(eq(orderShopifyFinance.orderId, order.orderId));
  await env.db.update(orderTransactions).set({ pAmount: X.implied.presentmentGbp, pCurrency: "GBP" }).where(eq(orderTransactions.orderId, order.orderId));
  await env.db.update(orderSales).set({ pTotalAmount: X.implied.presentmentGbp, pCurrency: "GBP" }).where(eq(orderSales.orderId, order.orderId));
  await order.advance("2026-11-20T13:00:00Z");
  // Витрати й доходи в різних валютах — справжній сервіс WP6 (кожна — окремий день / рядок P&L).
  await expense("advertising", "1000", "JPY", "2026-11-20"); // M: 1 000 JPY
  await expense("services", "10000", "KRW", "2026-11-20"); // O: 10 000 KRW
  await expense("services", "50000", "KRW", "2026-11-21"); // O 21.11: 50 000 KRW → JPY
  await expense("other_income", "0.64", "EUR", "2026-11-22"); // O 22.11: 0,64 EUR → JPY
  await expense("other_income", "123456.78", "EUR", "2026-11-23"); // O 23.11: → USD
  await expense("other_expense", "10.00", "GBP", "2026-11-24"); // O 24.11: GBP без курсу (розрив 8 днів)
}, 120_000);

afterAll(async () => {
  await env?.close();
});

describe("G3 — currencies through the real P&L aggregator (one rounding per entry)", () => {
  it("100,00 EUR → 4 953,35 UAH, 109,94 USD, 36 880,53 HUF, 17 578 JPY, 160 760 KRW", async () => {
    const d = X.date;
    expect((await line(d, "UAH", "A")).value).toBe(X.eurToUah.expected);
    expect((await line(d, "USD", "A")).value).toBe(X.eurToUsd.expected);
    expect((await line(d, "HUF", "A")).value).toBe(X.eurToHuf.expected);
    expect((await line(d, "JPY", "A")).value).toBe(X.jpy.eurToJpy.expected);
    expect((await line(d, "KRW", "A")).value).toBe(X.krw.eurToKrw.expected);
    expect((await line(d, "EUR", "A")).value).toBe("100.00");
  });

  it("zero-decimal currencies both ways: 1 000 JPY → −281,80 UAH / −9 146 KRW; 10 000 KRW → −308,12 UAH / −6,22 EUR; 50 000 KRW → −5 467 JPY", async () => {
    expect((await line(X.date, "UAH", "M")).value).toBe(`-${X.jpy.jpyToUah.expected}`);
    expect((await line(X.date, "KRW", "M")).value).toBe(`-${X.krw.jpyToKrw.expected}`);
    expect((await line(X.date, "UAH", "O")).value).toBe(`-${X.krw.krwToUah.expected}`);
    expect((await line(X.date, "EUR", "O")).value).toBe(`-${X.krw.krwToEur.expected}`);
    expect((await line("2026-11-21", "JPY", "O")).value).toBe(`-${X.krw.krwToJpy.expected}`);
  });

  it("0,64 EUR → 112 JPY (one rounding; 113 via 112,50); 123 456,78 EUR → 135 733,90 USD (not 135 728,38 via the rounded cross 1,0994)", async () => {
    const jpy = await line("2026-11-22", "JPY", "O");
    expect(jpy.value).toBe(X.jpy.smallEurToJpy.expected);
    expect(jpy.value).not.toBe(X.jpy.smallEurToJpy.twoStep);
    const usd = await line("2026-11-23", "USD", "O");
    expect(usd.value).toBe(X.bigEurToUsd.expected);
    expect(usd.value).not.toBe(X.bigEurToUsd.crossRounded);
  });

  it("an 8-day gap in the only (manual) GBP table → «Без курсу»: outside every sum, listed separately, never 0", async () => {
    const r = await line("2026-11-24", "UAH", "O");
    expect(r.value).toBe("0.00");
    expect(r.unconverted).toEqual([{ currency: "GBP", amount: -1000n, entries: 1 }]);
    const sum = summarizePart(r.r.total);
    // Прибуток періоду без цього запису — «Факт» лише з записів, що мають курс (тут жодного: 0 записів зі сумою).
    expect(sum.factValue).toBe(0n);
  });

  it("sale 100,00 EUR paid as 86,40 GBP: the journal and P&L are in the shop currency EUR; the implied 0,8640 is shown on the card for reference only", async () => {
    const sales = (await order.entries()).filter((e) => e.category === "sales_product");
    expect(sales.map((e) => [e.amount, e.currency])).toEqual([["100.00", "EUR"]]);
    const card = (await loadOrderFinanceCard(prodCtx(env, AT), order.orderId, { currency: "EUR" }))!;
    expect(card.paid).toMatchObject({ currency: "EUR", received: "100.00", presentment: { currency: "GBP", received: X.implied.presentmentGbp, impliedRatio: X.implied.expected } });
    expect(card.rows.products.net.converted).toBe("100.00");
    // У P&L у GBP продаж конвертується за курсом GBP на дату (немає → «Без курсу»), а НЕ за неявним співвідношенням.
    const gbp = await line(X.date, "GBP", "A");
    expect(gbp.value).toBe("0.00");
    // Того дня ще реклама в JPY і послуги в KRW — без курсу GBP теж поза сумою, кожна валюта окремо.
    expect(gbp.unconverted.map((u) => u.currency)).toEqual(["EUR", "JPY", "KRW"]);
    expect(gbp.unconverted.find((u) => u.currency === "EUR")).toEqual({ currency: "EUR", amount: 10000n, entries: 1 });
  });
});
