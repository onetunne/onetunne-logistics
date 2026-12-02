/**
 * Етап 6, WP12b (крок S3): золоті випадки рівня замовлення НА РІВНІ ПЕРІОДУ (P&L, панель) проти застосунку —
 * G1 (жовтень до / після імпорту, листопад, увесь час; UAH і EUR «кожен запис окремо»; партнер 11,70 → 7,20),
 * G2 (оборот 58,40, база партнера 50,00), G6 (від'ємний баланс партнера після виплати — справжній WP4 → WP7),
 * G8 / G8b (неповне — поза прибутком факту й прогнозу, «Не враховано в прибутку»; таблиця власника → «≈»; позначка →
 * остаточне), G12 (дата Києва: визнано в листопаді).
 * Факти — GoldenOrder (як WP3 / WP2 / власник), журнал і стани — СПРАВЖНІЙ syncOrderFinance (WP4); рахунок перевізника
 * G1 — СПРАВЖНІЙ імпорт WP5 (перевірка → збереження: розбіжності 540 vs 520 немає); P&L — СПРАВЖНІЙ агрегатор WP8
 * (loadPnlRange); партнер — getPartnerDetail / createPayout (WP7). Очікування — числа §20.1 (ORDER_EXPECTED, G6_EXPECTED)
 * і, на тих самих сирих рядках застосунку, — незалежна модель pnlReport.
 * PGlite; TEST_DATABASE_URL — PostgreSQL 16.
 */
import { randomUUID } from "node:crypto";
import { and, eq, isNotNull } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { financeDiscrepancies, financeEntries, partnerCommissionEvents, shipments } from "~/db/schema";
import { getPartnerDetail } from "~/modules/partners/partners.server";
import { createPayout } from "~/modules/partners/payouts.server";
import { loadPnlRange } from "~/modules/finance-analytics/pnl.server";
import { convertAmount } from "~/modules/fx/convert";
import { ratePerUnitScaled } from "~/lib/decimal";
import * as G from "../reference/golden";
import { pnlReport, type RefCarrierDocument, type RefOrderFacts } from "../reference/model";
import { importDocument } from "../import/helpers";
import { appJournal, appRates, GoldenOrder, openGoldenEnv, pnlNumbers, prodCtx, type GoldenEnv } from "./helpers";

const OCT = { from: "2026-10-01", to: "2026-10-31" };
const NOV = { from: "2026-11-01", to: "2026-11-30" };
const ALL = { from: "2026-10-01", to: "2026-11-30" };
const E1 = G.ORDER_EXPECTED.G1;

async function pnl(env: GoldenEnv, at: string, range: { from: string; to: string }, currency: string) {
  return pnlNumbers(await loadPnlRange(prodCtx(env, at), { ...range, currency }));
}

/** Модель над сирими рядками застосунку (той самий журнал, ті самі курси). */
async function model(env: GoldenEnv, range: { from: string; to: string }, currency: string) {
  return pnlReport(await appJournal(env.db), { ...range, currency, ctx: { rates: await appRates(env.db) } });
}

async function expectModelParity(env: GoldenEnv, at: string, range: { from: string; to: string }, currency: string) {
  const app = await pnl(env, at, range, currency);
  const ref = await model(env, range, currency);
  expect(
    { fact: app.profitFact, forecast: app.profitForecast, turnover: app.turnover, nr: app.netRevenue, notCounted: app.notCountedOrders, orders: app.orders, final: app.final },
    `${range.from}..${range.to} ${currency}`,
  ).toEqual({ fact: ref.profit.fact, forecast: ref.profit.forecast, turnover: ref.turnover, nr: ref.netRevenue, notCounted: ref.notCounted.orders, orders: ref.completeness.orders, final: ref.completeness.final });
  return app;
}

async function partnerIdOf(env: GoldenEnv, orderId: string): Promise<string> {
  const [row] = await env.db
    .select({ id: financeEntries.partnerId })
    .from(financeEntries)
    .where(and(eq(financeEntries.orderId, orderId), eq(financeEntries.category, "partner_commission"), isNotNull(financeEntries.partnerId)));
  if (!row?.id) throw new Error("partner entry missing");
  return row.id;
}

describe("G1 — period P&L, EUR reporting, real carrier invoice import, partner (§20.1)", () => {
  let env: GoldenEnv;
  let o: GoldenOrder;
  const BEFORE = G.G1_AS_OF_BEFORE_IMPORT;
  const AFTER = G.G1_AS_OF_AFTER_IMPORT;
  const WAYBILL = `2045${String(Date.now()).slice(-10)}`;

  beforeAll(async () => {
    env = await openGoldenEnv(G.G1_RATES);
    // Рахунок перевізника НЕ вставляється напряму — його імпортує справжній WP5 (нижче).
    o = await new GoldenOrder(env, { ...G.G1_ORDER, invoiceLines: [] }, { partnerCode: "GOLDP1" }).create();
    for (const t of ["2026-10-05T12:00:00Z", "2026-11-04T10:00:00Z", "2026-11-06T10:00:00Z", BEFORE]) await o.advance(t);
    // Накладна застосунку — перевізник, з яким працює імпорт рахунків у робочому режимі; номер — 14 цифр.
    await env.db.update(shipments).set({ carrierCode: "nova_post", waybillNumber: WAYBILL, trackingNumber: WAYBILL }).where(eq(shipments.orderId, o.orderId));
  }, 120_000);
  afterAll(async () => env?.close());

  it("October before the import: turnover 6 256,50 (A 5 674,50 + B 582,00), gross 5 206,50, «Факт» — (0 of 1), «≈ Прогноз» 3 902,11", async () => {
    const x = E1.octoberBeforeImport;
    const n = await expectModelParity(env, BEFORE, OCT, "UAH");
    expect(n.turnover).toBe(x.turnover);
    expect([n.summary.row("A").total, n.summary.row("B").total].map((v) => (Number(v) / 100).toFixed(2))).toEqual([x.A, x.B]);
    expect(n.grossProfit).toBe(x.grossProfit);
    expect([n.profitFact, n.final, n.orders]).toEqual([x.profitFact, x.profitFactOrders, x.orders]);
    expect(n.profitForecast).toBe(x.profitForecast);
    // У звітності EUR (кожен запис за курсом свого fx_on): «≈ Прогноз» 80,47; «Факт» — «—».
    const eur = await expectModelParity(env, BEFORE, OCT, "EUR");
    expect([eur.profitFact, eur.profitForecast]).toEqual([null, E1.eur.octoberBeforeImport]);
  });

  it("partner: accrued 11,70 held until 04.11 → adjustment −4,50 (04.11) → payable 7,20 from 05.11", async () => {
    const x = E1.partner;
    const pid = await partnerIdOf(env, o.orderId);
    const on0411 = (await getPartnerDetail(prodCtx(env, "2026-11-04T12:00:00Z"), pid))!;
    const row0411 = on0411.commissions.find((c) => c.orderId === o.orderId)!;
    expect(row0411).toMatchObject({ accrued: x.accrual, adjustments: x.adjustment, net: x.net, holdUntil: x.holdUntil, payable: "0.00", state: "accrued" });
    const on0511 = (await getPartnerDetail(prodCtx(env, "2026-11-05T12:00:00Z"), pid))!;
    expect(on0511.commissions.find((c) => c.orderId === o.orderId)).toMatchObject({ state: "payable", payable: x.payableOn0511, net: x.net });
    expect(on0511.ledger[0]).toMatchObject({ payable: x.payableOn0511, balance: x.net });
  });

  it("the carrier invoice (540,00, service date 05.10) imported 10.11 by the REAL WP5 import: matched, no amount_vs_forecast (20,00 < max(78,00; 50,00)); late completion dated 05.10", async () => {
    const doc: RefCarrierDocument = {
      id: "doc-g1",
      carrier: "nova_post",
      accountRef: "G1-ACC",
      invoiceNumber: `G1-${WAYBILL.slice(-6)}`,
      kind: "invoice",
      sha256: "-",
      invoiceDate: "2026-11-10",
      total: { amount: "540.00", currency: "UAH" },
      importedAt: "2026-11-10T09:00:00Z",
      rows: [{ rowNumber: 2, number: WAYBILL, service: "Доставка", amount: "540.00", currency: "UAH", chargeDate: "2026-10-05" }],
    };
    const { save } = await importDocument(prodCtx(env, "2026-11-10T09:00:00Z"), { doc });
    expect(save).toMatchObject({ status: "saved", matched: 1, discrepancies: 0, posting: true });
    const disc = await env.db.select().from(financeDiscrepancies).where(eq(financeDiscrepancies.type, "amount_vs_forecast"));
    expect(disc).toEqual([]);
    await o.advance(AFTER);
    const ship = (await o.entries()).filter((e) => e.category === "shipping_cost");
    expect(ship.map((e) => [e.amount, e.recognizedOn, e.fxOn, e.isLateCompletion, e.isLate])).toEqual([["-540.00", "2026-10-05", "2026-10-05", true, false]]);
    expect((await o.finance()).profitState).toBe(E1.octoberAfterImport.state);
  });

  it("after the import: October «Факт» 3 882,11; November −1 576,40 (−2 196,00 + 400,00 + 219,60); all time 2 305,71, NR 4 060,50, 56,8 %", async () => {
    const oct = await expectModelParity(env, AFTER, OCT, "UAH");
    expect(oct.profitFact).toBe(E1.octoberAfterImport.profitFact);
    const nov = await expectModelParity(env, AFTER, NOV, "UAH");
    expect(nov.profitFact).toBe(E1.november.profitFact);
    expect((Number(nov.summary.row("D").total) / 100).toFixed(2)).toBe(E1.november.D);
    const all = await expectModelParity(env, AFTER, ALL, "UAH");
    expect([all.profitFact, all.netRevenue, all.orderMarginFact, all.periodMarginFact]).toEqual([E1.allTime.profitFact, E1.allTime.netRevenue, E1.allTime.orderMargin, E1.allTime.periodMargin]);
  });

  it("EUR reporting converts EACH entry at its own rate: October 80,06 (not 80,04 = 3 882,11 converted once), November −32,30, all time 47,76 · 56,9 %", async () => {
    const x = E1.eur;
    const oct = await expectModelParity(env, AFTER, OCT, "EUR");
    expect(oct.profitFact).toBe(x.octoberAfterImport);
    // Конвертація підсумку одним числом дала б інше значення — тест перевіряє обидва (§20.1).
    const once = convertAmount(E1.octoberAfterImport.profitFact, "UAH", "EUR", 10n ** 10n, ratePerUnitScaled("48.5000", 1));
    expect(once).toBe(x.octoberTotalConvertedOnce);
    expect(oct.profitFact).not.toBe(once);
    expect((await expectModelParity(env, AFTER, NOV, "EUR")).profitFact).toBe(x.november);
    const all = await expectModelParity(env, AFTER, ALL, "EUR");
    expect([all.profitFact, all.orderMarginFact]).toEqual([x.allTime, x.margin]);
  });
});

describe("G2 — prices with tax: turnover 58,40, partner base 50,00 (§20.1)", () => {
  let env: GoldenEnv;
  afterAll(async () => env?.close());
  it("October in EUR: turnover 58,40 (tax only as memo), partner commission 5,00 = 10 % of 50,00; P&L = model on the same rows", async () => {
    env = await openGoldenEnv(G.G1_RATES);
    const x = G.ORDER_EXPECTED.G2;
    const o = await new GoldenOrder(env, G.G2_ORDER, { partnerCode: "GOLDP2" }).create();
    for (const t of ["2026-10-05T12:00:00Z", "2026-10-10T00:00:00Z"]) await o.advance(t);
    const n = await expectModelParity(env, "2026-10-10T00:00:00Z", OCT, "EUR");
    expect(n.turnover).toBe(x.turnover);
    const partner = (await o.entries()).filter((e) => e.category === "partner_commission");
    expect(partner.map((e) => e.amount)).toEqual([`-${x.partnerCommission}`]);
    const events = await env.db.select().from(partnerCommissionEvents).where(eq(partnerCommissionEvents.orderId, o.orderId));
    expect(events.map((e) => [e.kind, e.base, e.rateBp, e.amount])).toEqual([["accrual", x.partnerBase, 1000, x.partnerCommission]]);
  });
});

describe("G6 — partner after a payout: negative balance (real WP4 → WP7, §20.1; I10: commission = round(base × rate), balance = Σ events − Σ payouts)", () => {
  let env: GoldenEnv;
  afterAll(async () => env?.close());
  it("accrued 11,70 (05.10) → payable 05.11 → paid 10.11 → full refund 15.11 cancels −11,70 → balance −11,70; next order +8,00 → −3,70, payable 0", async () => {
    env = await openGoldenEnv(G.G1_RATES);
    const X = G.G6_EXPECTED;
    const o1 = await new GoldenOrder(
      env,
      {
        ...G.G1_ORDER_NO_RETURN,
        id: "ord-g6-1",
        sales: [
          ...G.G1_ORDER_NO_RETURN.sales,
          { id: "s-g6-ret-a", agreement: "return", lineType: "PRODUCT", lineId: "li-g1-a", productId: "prod-a", quantity: -2, totalAmount: "-90.00", taxAmount: "0.00", happenedAt: "2026-11-15T09:00:00Z" },
          { id: "s-g6-ret-b", agreement: "return", lineType: "PRODUCT", lineId: "li-g1-b", productId: "prod-b", quantity: -1, totalAmount: "-27.00", taxAmount: "0.00", happenedAt: "2026-11-15T09:00:00Z" },
          { id: "s-g6-ret-s", agreement: "refund", lineType: "SHIPPING", totalAmount: "-12.00", taxAmount: "0.00", happenedAt: "2026-11-15T09:00:00Z" },
        ],
        transactions: [...G.G1_ORDER_NO_RETURN.transactions, { id: "t-g6-ref", kind: "REFUND", status: "SUCCESS", amount: "129.00", processedAt: "2026-11-15T09:00:00Z", gateway: "shopify_payments" }],
      },
      { partnerCode: "GOLDG6" },
    ).create();
    await o1.advance("2026-10-05T12:00:00Z");
    await o1.advance("2026-10-20T09:00:00Z");
    const pid = await partnerIdOf(env, o1.orderId);
    const detail = async (on: string) => (await getPartnerDetail(prodCtx(env, `${on}T12:00:00Z`), pid))!;
    const check = async (on: keyof typeof X) => {
      const d = await detail(on);
      const x = X[on];
      expect(d.ledger[0], on).toMatchObject({ balance: x.balance, payable: x.payable });
      const row = d.commissions.find((c) => c.orderId === o1.orderId)!;
      expect(row.state === "accrued" ? "accrued_hold" : row.state, on).toBe(x.o1);
    };
    await check("2026-11-04");
    await check("2026-11-05");
    const payout = await createPayout(prodCtx(env, "2026-11-10T10:00:00Z"), { operationId: randomUUID(), partnerId: pid, paidOn: "2026-11-10", amount: "11,70", currency: "EUR", method: "bank" });
    expect(payout).toMatchObject({ duplicate: false, advance: false, covers: { amount: "11.70", currency: "EUR" } });
    await check("2026-11-11");
    await o1.advance("2026-11-15T10:00:00Z");
    const cancel = (await o1.entries()).filter((e) => e.category === "partner_commission").map((e) => [e.amount, e.recognizedOn]);
    expect(cancel).toEqual([
      ["-11.70", "2026-10-05"],
      ["11.70", "2026-11-15"],
    ]);
    await check("2026-11-16");
    // Наступне замовлення з кодом партнера: 80,00 → +8,00 (20.11).
    const o2ref: RefOrderFacts = {
      ...G.G1B_ORDER,
      id: "ord-g6-2",
      placedAt: "2026-11-20T08:00:00Z",
      handedOverAt: "2026-11-20T12:00:00Z",
      sales: [{ ...G.G1B_ORDER.sales[0]!, totalAmount: "80.00", happenedAt: "2026-11-20T08:00:00Z" }],
      transactions: [{ ...G.G1B_ORDER.transactions[0]!, amount: "80.00", processedAt: "2026-11-20T08:00:00Z" }],
      valuations: G.G1B_ORDER.valuations.map((v) => ({ ...v, occurredAt: "2026-11-20T12:00:00Z" })),
    };
    // Партнер уже існує (G1B_ORDER без partner → GoldenOrder партнера не створює): лише той самий код знижки.
    const o2 = await new GoldenOrder(env, o2ref, { partnerCode: "GOLDG6" }).create();
    await o2.advance("2026-11-20T13:00:00Z");
    expect((await o2.entries()).filter((e) => e.category === "partner_commission").map((e) => e.amount)).toEqual(["-8.00"]);
    await check("2026-11-21");
  });
});

describe("G8 / G8b — no data never becomes 0; owner table → «≈»; owner mark → final (§20.1)", () => {
  let env: GoldenEnv | null = null;
  afterEach(async () => {
    await env?.close();
    env = null;
  });
  const AT = "2026-10-10T00:00:00Z";
  const run = async (ref: RefOrderFacts, steps: readonly string[]) => {
    env = await openGoldenEnv(G.G1_RATES);
    const o = await new GoldenOrder(env, ref).create();
    for (const s of steps) await o.advance(s);
    return o;
  };

  it("G8: incomplete — out of «Факт» and «≈ Прогноз» (both «—», null — never 0); revenue 80,00 EUR in turnover and «Не враховано в прибутку»", async () => {
    const x = G.ORDER_EXPECTED.G8;
    await run(G.G8_ORDER, ["2026-10-05T12:00:00Z", "2026-10-06T09:00:00Z", AT]);
    const n = await expectModelParity(env!, AT, OCT, "EUR");
    expect([n.profitFact, n.profitForecast]).toEqual([x.profitFact, x.profitForecast]);
    expect([n.notCountedOrders, n.notCountedRevenue, n.turnover]).toEqual([x.notCountedOrders, x.turnoverEur, x.turnoverEur]);
    expect(n.periodMarginFact).toBeNull();
    expect(JSON.parse(JSON.stringify({ fact: n.profitFact, forecast: n.profitForecast }))).toEqual({ fact: null, forecast: null });
  });

  it("G8b owner table → preliminary: no «Факт» (0 of 1), the owner-table forecast −300,00 is in «≈ Прогноз» only", async () => {
    const o = await run(G.G8B_ORDER_TABLE, ["2026-10-05T12:00:00Z", AT]);
    const n = await expectModelParity(env!, AT, OCT, "UAH");
    expect([n.profitFact, n.preliminary]).toEqual([null, 1]);
    expect(n.profitForecast).not.toBeNull();
    expect(n.summary.forecastTotal).toBe(-30000n);
    expect((await o.finance()).profitState).toBe(G.ORDER_EXPECTED.G8b.table);
  });

  it("G8b without table and average → incomplete: neither «Факт» nor «≈ Прогноз»; «Не враховано»: 1", async () => {
    await run(G.G8B_ORDER_NOTHING, ["2026-10-05T12:00:00Z", AT]);
    const n = await expectModelParity(env!, AT, OCT, "UAH");
    expect([n.profitFact, n.profitForecast, n.notCountedOrders]).toEqual([null, null, 1]);
  });

  it("G8b «Без витрат на доставку» → final: «Факт» = «≈ Прогноз» (no forecast rows)", async () => {
    await run(G.G8B_ORDER_OWNER_MARK, ["2026-10-05T12:00:00Z", AT]);
    const n = await expectModelParity(env!, AT, OCT, "UAH");
    expect(n.final).toBe(1);
    expect(n.profitFact).not.toBeNull();
    expect(n.profitForecast).toBe(n.profitFact);
    expect(n.summary.forecastTotal).toBe(0n);
  });

  it("G12: placed 30.10 23:30 UTC (31.10 Kyiv), handed over 02.11 → the November P&L, not October; the 05.11 refund — November", async () => {
    await run(G.G12_ORDER, ["2026-11-02T10:00:00Z", "2026-11-05T09:00:00Z", "2026-11-30T00:00:00Z"]);
    const oct = await expectModelParity(env!, "2026-11-30T00:00:00Z", OCT, "UAH");
    expect([oct.orders, oct.turnover]).toEqual([0, "0.00"]);
    const nov = await expectModelParity(env!, "2026-11-30T00:00:00Z", NOV, "UAH");
    expect(nov.orders).toBe(1);
    expect(nov.turnover).toBe("1500.00");
    expect((Number(nov.summary.row("D").total) / 100).toFixed(2)).toBe("-1500.00");
  });
});
