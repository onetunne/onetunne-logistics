/**
 * Етап 6, S5c (K1, огляд R2-01 — повнота, запит I1 1): «Замовлення періоду», рейтинг товарів і вкладка «Порівняння»
 * (finance-analytics/orders.server.ts) конвертують прогнози виручки й комісій за ДАТОЮ ОПЛАТИ, порахованою за спільним
 * правилом транзакцій (order-finance/counted-transactions.ts): тестова транзакція рахується лише в ТЕСТОВОМУ
 * замовленні з увімкненим «Враховувати тестові замовлення», у звичайному — ніколи. Так само, як картка, WP4, P&L і
 * список фінансів замовлень.
 *
 * До виправлення `forecastFx` викликав `sqlPaymentDate` без правила: для тестового замовлення, оплаченого тестовою SALE
 * (тестовий магазин, Bogus Gateway), «≈ Прогноз» комісії конвертувався за датою оформлення (03.10 → запасний курс 01.10,
 * 48,00), а WP4 / модель — за датою оплати (05.10, 48,50).
 *
 * G-стиль: факти — GoldenOrder, журнал і прогнози — справжній syncOrderFinance (WP4), показники — справжні сервіси WP8;
 * очікування — НЕЗАЛЕЖНА еталонна модель (postOrder → journalFrom → averageOrderProfit / averageCheck / countryRanking,
 * rateFor для «Курси, використані»). Налаштування — увімкнено й вимкнено.
 * Усі суми, шлюзи й ідентифікатори вигадані; персональних даних немає. PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fromMinor } from "~/lib/decimal";
import { loadPeriodOrders, loadProductRanking } from "~/modules/finance-analytics/orders.server";
import { saveFinanceSettings } from "~/modules/finance/core/settings.server";
import { OWNER } from "../../helpers";
import { GoldenOrder, openGoldenEnv, prodCtx, type GoldenEnv } from "../order-finance/golden-helpers";
import * as G from "../reference/golden";
import {
  averageCheck,
  averageOrderProfit,
  Converter,
  countryRanking,
  journalFrom,
  postOrder,
  rateFor,
  type ConvertContext,
  type OrderPosting,
  type RefJournal,
  type RefOrderFacts,
} from "../reference/model";

const PLACED = "2026-10-03T07:00:00Z"; // 03.10 10:00 Київ — оформлено (курс EUR — запасний 01.10, 48,00)
const STRAY = "2026-10-04T07:00:00Z"; // 04.10 — тестова транзакція у ЗВИЧАЙНОМУ замовленні (запасний 01.10, 48,00)
const PAID = "2026-10-05T07:00:00Z"; // 05.10 10:00 Київ — оплата (48,50)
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

/** T — тестовий магазин: тестове замовлення, оплата — тестова SALE Bogus без рядка комісії (прогноз правила 2 % = −1,39). */
const T: RefOrderFacts = { ...G2, id: "ord-k1-t", test: true, placedAt: PLACED, transactions: [sale("t-k1-t", PAID, "69.50", true, "bogus_k1")], feeRule: { kind: "percent", percentBp: 200 } };
/** R — звичайне замовлення з тестовою транзакцією раніше за справжню оплату (охоронець: тестова не рахується НІКОЛИ). */
const R: RefOrderFacts = {
  ...G2,
  id: "ord-k1-r",
  placedAt: PLACED,
  transactions: [sale("t-k1-r-stray", STRAY, "10.00", true, "rgate_k1"), sale("t-k1-r", PAID, "69.50", false, "rgate_k1")],
  feeRule: { kind: "percent", percentBp: 200 },
};

interface World {
  env: GoldenEnv;
  model: Record<"T" | "R", OrderPosting>;
  journal: RefJournal;
}

async function world(includeTestOrders: boolean): Promise<World> {
  const env = await openGoldenEnv(G.G1_RATES);
  await saveFinanceSettings(env.ctx(OWNER), { includeTestOrders }, { reason: "test" });
  const app = { T: await new GoldenOrder(env, T).create(), R: await new GoldenOrder(env, R).create() };
  for (const s of STEPS) for (const o of Object.values(app)) await o.advance(s);
  const s = { includeTestOrders };
  const model = { T: postOrder(T, AT, s), R: postOrder(R, AT, s) };
  return { env, model, journal: journalFrom([model.T, model.R]) };
}

const s = (v: bigint | null) => (v === null ? null : fromMinor(v));
const o = { ...OCT, currency: "UAH", ctx: CTX };

/** «Курси, використані» за моделлю: (валюта, дата курсу) записів і прогнозів, що рахуються, визнаних у періоді замовлень. */
function modelRatesUsed(j: RefJournal): string[] {
  const inPeriod = new Set(j.orders.filter((m) => m.recognizedOn !== null && m.recognizedOn >= OCT.from && m.recognizedOn <= OCT.to && ["final", "preliminary", "incomplete"].includes(m.state)).map((m) => m.orderId));
  const out = new Set<string>();
  for (const x of [...j.entries, ...j.forecasts]) {
    if (!x.orderId || !inPeriod.has(x.orderId) || x.currency === "UAH") continue;
    const hit = rateFor(G.G1_RATES, x.currency, x.fxOn, { mode: "production" });
    if (hit) out.add(`${x.currency} ${hit.rateDate}`);
  }
  return [...out].sort();
}

for (const includeTestOrders of [true, false]) {
  describe(`S5c K1-1 «Враховувати тестові замовлення» ${includeTestOrders ? "on" : "off"}: orders of the period = reference model (forecast FX at the shared payment date)`, () => {
    let w: World;
    beforeAll(async () => {
      w = await world(includeTestOrders);
    }, 180_000);
    afterAll(async () => w?.env.close());

    it("fixture: T preliminary with a fee forecast at 05.10 only with the setting; R preliminary at 05.10 (its stray test SALE 04.10 never counts)", () => {
      expect(w.model.T.order.state).toBe(includeTestOrders ? "preliminary" : "excluded");
      if (includeTestOrders) {
        expect(w.model.T.order.paymentDate).toBe("2026-10-05");
        expect(w.model.T.forecasts.filter((f) => f.component === "fees").map((f) => [f.amount, f.fxOn])).toEqual([["-1.39", "2026-10-05"]]);
      }
      expect(w.model.R.order.state).toBe("preliminary");
      expect(w.model.R.forecasts.filter((f) => f.component === "fees").map((f) => [f.amount, f.fxOn])).toEqual([["-1.39", "2026-10-05"]]);
    });

    it("«Замовлення періоду» (UAH): Σ «≈ Прогноз», середній прибуток (факт і прогноз), середній чек і країни = model", async () => {
      const app = await loadPeriodOrders(prodCtx(w.env, AT), { ...OCT, currency: "UAH" });
      // Σ прогнозів, що рахуються (комісії за датою оплати; доставка — дата визнання), у UAH — модель.
      const conv = new Converter("UAH", CTX);
      const refForecast = w.journal.forecasts.reduce((a, f) => a + (conv.of(f) ?? 0n), 0n);
      expect(conv.list()).toEqual([]);
      expect(app.orders).toBe(includeTestOrders ? 2 : 1);
      expect(s(app.groups.reduce((a, g) => a + g.forecast, 0n))).toBe(fromMinor(refForecast));
      expect(app.groups.every((g) => !g.unconverted)).toBe(true);
      const ap = averageOrderProfit(w.journal, o);
      expect({ fact: s(app.averageOrderProfit.fact), fo: app.averageOrderProfit.factOrders, fc: s(app.averageOrderProfit.forecast), fco: app.averageOrderProfit.forecastOrders }).toEqual({
        fact: ap.fact,
        fo: ap.factOrders,
        fc: ap.forecast,
        fco: ap.forecastOrders,
      });
      const ac = averageCheck(w.journal, o);
      expect({ fact: s(app.averageCheck.fact), n: app.averageCheck.factOrders, est: s(app.averageCheck.withEstimates), all: app.averageCheck.orders }).toEqual({
        fact: ac.fact,
        n: ac.factOrders,
        est: ac.withEstimates,
        all: ac.orders,
      });
      const rc = countryRanking(w.journal, o);
      expect(app.countries.map((c) => ({ country: c.country, orders: c.orders, fact: s(c.profitFact), fc: s(c.profitForecast), turnover: s(c.turnover) }))).toEqual(
        rc.rows.map((r) => ({ country: r.country, orders: r.orders, fact: r.profitFact, fc: r.profitForecast, turnover: r.turnover })),
      );
      // Не порожньо: дата оформлення (03.10 → 48,00) замість дати оплати дала б інший «≈ Прогноз».
      if (includeTestOrders) {
        const shifted: RefJournal = { ...w.journal, forecasts: w.journal.forecasts.map((f) => (f.component === "fees" && f.orderId === w.model.T.order.orderId ? { ...f, fxOn: "2026-10-03" } : f)) };
        expect(averageOrderProfit(shifted, o).forecast).not.toBe(ap.forecast);
        expect(countryRanking(shifted, o).rows[0]?.profitForecast).not.toBe(rc.rows[0]?.profitForecast);
      }
    });

    it("«Курси, використані» «Замовлень періоду» і рейтингу товарів — лише дати курсу записів і прогнозів за спільним правилом = model", async () => {
      const expected = modelRatesUsed(w.journal);
      expect(expected).toEqual(["EUR 2026-10-05"]); // без 01.10 (дата оформлення 03.10 / тестова транзакція R 04.10)
      const po = await loadPeriodOrders(prodCtx(w.env, AT), { ...OCT, currency: "UAH" });
      expect(po.ratesUsed.map((r) => `${r.currency} ${r.effectiveDate}`).sort()).toEqual(expected);
      for (const withAllocation of [true, false]) {
        const pr = await loadProductRanking(prodCtx(w.env, AT), { ...OCT, currency: "UAH", top: 100, showIncomplete: true, withAllocation });
        expect(pr.ratesUsed.map((r) => `${r.currency} ${r.effectiveDate}`).sort(), `withAllocation=${withAllocation}`).toEqual(expected);
        // Валовий прибуток товарів (записи) = модель: Σ чистої виручки й собівартості товарів визнаних замовлень.
        const conv = new Converter("UAH", CTX);
        const ids = new Set([w.model.R.order.orderId, ...(includeTestOrders ? [w.model.T.order.orderId] : [])]);
        const sum = (cats: readonly string[]) => w.journal.entries.filter((e) => e.orderId && ids.has(e.orderId) && cats.includes(e.category)).reduce((a, e) => a + (conv.of(e) ?? 0n), 0n);
        expect(s(pr.rows.reduce((a, r) => a + r.netRevenue, 0n))).toBe(fromMinor(sum(["sales_product", "refund_product"])));
        expect(s(pr.rows.reduce((a, r) => a + r.cogs, 0n))).toBe(fromMinor(sum(["cogs", "cogs_return"])));
      }
    });
  });
}
