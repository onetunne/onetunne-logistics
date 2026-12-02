/**
 * Етап 6, S5 (I1, огляд R2-01 — повнота): дата оплати (D-25) і «оплачено» в ЗВІТАХ рахуються за тим самим правилом
 * транзакцій, що й картка / WP4 / список фінансів замовлень (app/modules/order-finance/counted-transactions.ts):
 * транзакція рахується, коли SUCCESS і (не тестова, АБО замовлення тестове й увімкнено «Враховувати тестові
 * замовлення»). Тестова транзакція звичайного замовлення не рахується ніколи.
 *
 * До виправлення SQL звітів мав `t.status = 'SUCCESS' and not t.test`: на тестовому магазині (Bogus Gateway — усі
 * транзакції тестові) при увімкненому налаштуванні дата курсу прогнозу комісій / виручки падала на дату оформлення
 * (P&L, експорт «Замовлення», «Ефективність партнера»), «Динаміка продажів» конвертувала за датою оформлення, а
 * «Оплачено, ще не відвантажено» не бачила тестове замовлення взагалі — розбіжність з карткою й журналом WP4.
 *
 * G-стиль: факти — GoldenOrder (як їх записали б WP3 / WP2 / власник), журнал і стани — справжній syncOrderFinance (WP4),
 * звіти — справжні сервіси WP8 / WP10 / WP7; очікування — НЕЗАЛЕЖНА еталонна модель (postOrder → pnlReport, orderCard,
 * salesDynamics, paidNotShipped з includeTestOrders). Курси EUR: 01.10 = 48,00, 05.10 = 48,50 — дата оплати (05.10)
 * і дата оформлення (03.10 → запасний 01.10) дають різні суми, тож тест розрізняє правила.
 * Усі суми, шлюзи, коди й ідентифікатори вигадані; персональних даних немає. PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { orders, partnerAttributions } from "~/db/schema";
import { fromMinor } from "~/lib/decimal";
import { loadPnlRange } from "~/modules/finance-analytics/pnl.server";
import { loadPaidNotShipped, loadSalesDynamics } from "~/modules/finance-analytics/sales.server";
import { saveFinanceSettings } from "~/modules/finance/core/settings.server";
import { loadFinanceDataset } from "~/modules/finance-reports/export-datasets.server";
import { loadOrderFinanceCard } from "~/modules/order-finance/card.server";
import { listOrderFinance } from "~/modules/order-finance/list.server";
import { getPartnerPerformance } from "~/modules/partners/performance.server";
import { OWNER } from "../../helpers";
import { pnlNumbers } from "../golden/helpers";
import { GoldenOrder, openGoldenEnv, prodCtx, type GoldenEnv } from "../order-finance/golden-helpers";
import * as G from "../reference/golden";
import {
  journalFrom,
  orderCard,
  paidNotShipped,
  pnlReport,
  postOrder,
  salesDynamics,
  type ConvertContext,
  type OrderPosting,
  type RefOrderFacts,
} from "../reference/model";

const PLACED = "2026-10-03T07:00:00Z"; // 03.10 10:00 Київ — оформлено (курс EUR — запасний 01.10, 48,00)
const STRAY = "2026-10-04T07:00:00Z"; // 04.10 — тестова транзакція у ЗВИЧАЙНОМУ замовленні (запасний 01.10, 48,00)
const PAID = "2026-10-05T07:00:00Z"; // 05.10 10:00 Київ — оплата (курс 48,50)
const AT = "2026-10-10T00:00:00Z";
const STEPS = ["2026-10-05T12:00:00Z", AT] as const;
const OCT = { from: "2026-10-01", to: "2026-10-31" };
const CTX: ConvertContext = { rates: G.G1_RATES, opts: { mode: "production" } };

const { partner: _g2Partner, ...G2 } = G.G2_ORDER;
const sale = (id: string, at: string, amount: string, test: boolean, gateway: string): RefOrderFacts["transactions"][number] => ({
  id,
  kind: "SALE",
  status: "SUCCESS",
  test,
  amount,
  processedAt: at,
  gateway,
  fees: [],
});

/** T — тестовий магазин: тестове замовлення, оплата — тестова SALE Bogus без рядка комісії (комісія — прогноз правила 2 %). */
const T: RefOrderFacts = {
  ...G2,
  id: "ord-i1-t",
  test: true,
  placedAt: PLACED,
  transactions: [sale("t-i1-t", PAID, "69.50", true, "bogus")],
  feeRule: { kind: "percent", percentBp: 200 },
  partner: { partnerId: "partner-i1-t", rateBp: 1000, holdDays: 30 },
};
/** R — звичайне замовлення з тестовою транзакцією раніше за справжню оплату: тестова не рахується НІКОЛИ. */
const R: RefOrderFacts = {
  ...G2,
  id: "ord-i1-r",
  placedAt: PLACED,
  transactions: [sale("t-i1-r-stray", STRAY, "10.00", true, "rgate"), sale("t-i1-r", PAID, "69.50", false, "rgate")],
  feeRule: { kind: "percent", percentBp: 200 },
  partner: { partnerId: "partner-i1-r", rateBp: 1000, holdDays: 30 },
};
/** Невизнані (без передачі й списання): U — тестове, оплачене тестовою SALE; V — звичайне, лише тестова транзакція. */
const OPEN = { handedOverAt: undefined, valuations: [], waybills: [] } satisfies Partial<RefOrderFacts>;
const U: RefOrderFacts = { ...G2, ...OPEN, id: "ord-i1-u", test: true, placedAt: PLACED, transactions: [sale("t-i1-u", PAID, "69.50", true, "bogus_u")] };
const V: RefOrderFacts = { ...G2, ...OPEN, id: "ord-i1-v", placedAt: PLACED, transactions: [sale("t-i1-v", PAID, "69.50", true, "vgate")] };

interface World {
  env: GoldenEnv;
  includeTestOrders: boolean;
  app: Record<"T" | "R" | "U" | "V", GoldenOrder>;
  model: Record<"T" | "R" | "U" | "V", OrderPosting>;
}

async function world(includeTestOrders: boolean): Promise<World> {
  const env = await openGoldenEnv(G.G1_RATES);
  await saveFinanceSettings(env.ctx(OWNER), { includeTestOrders }, { reason: "test" });
  const app = {
    T: await new GoldenOrder(env, T, { partnerCode: "I1TEST" }).create(),
    R: await new GoldenOrder(env, R, { partnerCode: "I1REGULAR" }).create(),
    U: await new GoldenOrder(env, U).create(),
    V: await new GoldenOrder(env, V).create(),
  };
  for (const s of STEPS) for (const o of Object.values(app)) await o.advance(s);
  const s = { includeTestOrders };
  const model = { T: postOrder(T, AT, s), R: postOrder(R, AT, s), U: postOrder(U, AT, s), V: postOrder(V, AT, s) };
  return { env, includeTestOrders, app, model };
}

const ctxOf = (w: World) => prodCtx(w.env, AT);
const withRecognized = (w: World) =>
  (["T", "R", "U", "V"] as const).map((k) => ({ ...({ T, R, U, V } as const)[k], recognizedAt: w.model[k].order.recognizedAt }));
const orderNumber = async (w: World, o: GoldenOrder) => (await w.env.db.select({ n: orders.orderNumber }).from(orders).where(eq(orders.id, o.orderId)))[0]!.n;
const modelCard = (w: World, k: "T" | "R") => orderCard(journalFrom([w.model[k]]), w.model[k].order.orderId, "UAH", CTX).profit;

for (const includeTestOrders of [true, false]) {
  describe(`«Враховувати тестові замовлення» ${includeTestOrders ? "on" : "off"}: reports = WP4 card = reference model`, () => {
    let w: World;
    beforeAll(async () => {
      w = await world(includeTestOrders);
    }, 180_000);
    afterAll(async () => w?.env.close());

    it("fixture: T recognised (preliminary, fee forecast) only with the setting; R preliminary; U, V open; model states agree", async () => {
      const t = await w.app.T.finance();
      expect(t.state).toBe(includeTestOrders ? "recognized" : "excluded");
      expect(w.model.T.order.state).toBe(includeTestOrders ? "preliminary" : "excluded");
      if (includeTestOrders) {
        expect(t.profitState).toBe("preliminary");
        expect(t.componentsParsed.fees).toMatchObject({ state: "forecast", basis: "fee_rule", hasForecast: true });
        // Дата оплати моделі — тестова SALE 05.10 (не дата оформлення 03.10).
        expect(w.model.T.order.paymentDate).toBe("2026-10-05");
        expect(w.model.T.forecasts.filter((f) => f.component === "fees").map((f) => [f.amount, f.fxOn])).toEqual([["-1.39", "2026-10-05"]]);
      }
      const r = await w.app.R.finance();
      expect([r.state, r.profitState]).toEqual(["recognized", "preliminary"]);
      expect(w.model.R.order.paymentDate).toBe("2026-10-05");
      expect(w.model.R.forecasts.filter((f) => f.component === "fees").map((f) => [f.amount, f.fxOn])).toEqual([["-1.39", "2026-10-05"]]);
      expect((await w.app.U.finance()).state).toBe(includeTestOrders ? "open" : "excluded");
      expect((await w.app.V.finance()).state).toBe("open");
    });

    it("P&L (live, UAH): «≈ Прогноз» converts fee forecasts at the payment date of the shared rule = model", async () => {
      const app = pnlNumbers(await loadPnlRange(ctxOf(w), { ...OCT, currency: "UAH" }));
      const ref = pnlReport(journalFrom([w.model.T, w.model.R, w.model.U, w.model.V]), { ...OCT, currency: "UAH", ctx: CTX });
      expect({ fact: app.profitFact, forecast: app.profitForecast, turnover: app.turnover, nr: app.netRevenue, orders: app.orders, preliminary: app.preliminary }).toEqual({
        fact: ref.profit.fact,
        forecast: ref.profit.forecast,
        turnover: ref.turnover,
        nr: ref.netRevenue,
        orders: ref.completeness.orders,
        preliminary: ref.completeness.preliminary,
      });
      expect(app.preliminary).toBe(includeTestOrders ? 2 : 1);
      // Не порожньо: дата оформлення замість дати оплати дала б інший «≈ Прогноз».
      const placedDated = journalFrom([w.model.T, w.model.R, w.model.U, w.model.V]);
      const shifted = { ...placedDated, forecasts: placedDated.forecasts.map((f) => (f.component === "fees" && f.orderId === w.model.T.order.orderId ? { ...f, fxOn: "2026-10-03" } : f)) };
      if (includeTestOrders) expect(pnlReport(shifted, { ...OCT, currency: "UAH", ctx: CTX }).profit.forecast).not.toBe(ref.profit.forecast);
    });

    it("«Динаміка продажів» (order date, UAH): sales converted at the payment date of the shared rule = model", async () => {
      const app = await loadSalesDynamics(ctxOf(w), { ...OCT, granularity: "month", currency: "UAH" });
      const ref = salesDynamics(withRecognized(w), { ...OCT, granularity: "month", currency: "UAH", ctx: CTX, includeTestOrders });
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
      expect(mine).toEqual(ref.buckets);
      expect(app.unconverted).toBe(ref.unconverted);
      expect(ref.buckets[0]?.orders).toBe(includeTestOrders ? 4 : 2);
      // 58,40 EUR кожного замовлення: R і V — за 05.10 (тестова транзакція R 04.10 не рахується; у V — лише тестова → 03.10).
      if (includeTestOrders) expect(ref.buckets[0]?.netSales).toBe("11300.40"); // (T, R, U) 3 × 58,40 × 48,50 + V 58,40 × 48,00
    });

    it("«Оплачено, ще не відвантажено»: a test order paid by a test SALE counts only with the setting, at its payment date; a regular order with only a test transaction never", async () => {
      const app = await loadPaidNotShipped(ctxOf(w), { currency: "UAH" });
      const ref = paidNotShipped(withRecognized(w), "UAH", CTX, { includeTestOrders });
      expect({ orders: app.orders, amount: app.amount === null ? null : fromMinor(app.amount), unconverted: app.unconverted }).toEqual({ orders: ref.orders, amount: ref.amount, unconverted: ref.unconverted });
      expect(ref.orders).toBe(includeTestOrders ? 1 : 0);
      if (includeTestOrders) expect(ref.amount).toBe("2832.40"); // U: 58,40 EUR × 48,50 (05.10), не × 48,00 (03.10)
    });

    it("export «Замовлення» (UAH): the forecast profit uses the same payment date as the WP4 list and card = model", async () => {
      const ds = await loadFinanceDataset(ctxOf(w), "orders", { period: OCT, currency: "UAH", granularity: "month", compare: "previous", locale: "uk" });
      const rows = ds.tables[0]!.rows as Array<{ orderNumber: string; profit: string | null; profitKind: string }>;
      const list = await listOrderFinance(ctxOf(w), { currency: "UAH", from: OCT.from, to: OCT.to });
      for (const k of includeTestOrders ? (["T", "R"] as const) : (["R"] as const)) {
        const n = await orderNumber(w, w.app[k]);
        const row = rows.find((r) => r.orderNumber === n);
        const ref = modelCard(w, k);
        expect(ref.kind, k).toBe("forecast");
        expect({ kind: row?.profitKind, profit: row?.profit }, k).toEqual({ kind: "forecast", profit: ref.value });
        const card = (await loadOrderFinanceCard(ctxOf(w), w.app[k].orderId, { currency: "UAH" }))!;
        expect(card.profit.value, k).toBe(ref.value);
        const listed = list.rows.find((r) => r.orderId === w.app[k].orderId);
        expect(listed?.profit ?? null, k).toBe(ref.value);
      }
    });

    it("«Ефективність партнера»: «≈ Прогноз» = the WP4 card = model (fee forecast at the payment date of the shared rule)", async () => {
      for (const k of includeTestOrders ? (["T", "R"] as const) : (["R"] as const)) {
        const [a] = await w.env.db.select({ partnerId: partnerAttributions.partnerId }).from(partnerAttributions).where(eq(partnerAttributions.orderId, w.app[k].orderId));
        expect(a?.partnerId, k).toBeTruthy();
        const perf = (await getPartnerPerformance(ctxOf(w), { partnerId: a!.partnerId!, range: OCT, currency: "UAH" }))!.summary;
        expect(perf, k).toMatchObject({ orders: 1, preliminary: 1 });
        expect(perf.forecast.profitAfter, k).toBe(modelCard(w, k).value);
      }
    });
  });
}
