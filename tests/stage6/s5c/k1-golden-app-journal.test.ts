/**
 * Етап 6, S5c (K1, огляд R2-01 — повнота, запит I1 3): допоміжна функція золотих тестів `appJournal`
 * (tests/stage6/golden/helpers.ts) рахує дату оплати прогнозу (D-25) за спільним правилом транзакцій
 * (order-finance/counted-transactions.ts) з параметром `includeTestOrders` — так само, як звіти застосунку
 * (sqlPaymentDate з правилом). Тоді «модель над сирими рядками застосунку» (pnlReport(appJournal)) збігається із P&L
 * застосунку й для тестового замовлення, оплаченого тестовою транзакцією, при увімкненому налаштуванні (до S5c помічник
 * відкидав усі тестові транзакції, і тест паритету I1 тому брав журнал моделі postOrder).
 *
 * G-стиль: факти — GoldenOrder, журнал — справжній syncOrderFinance (WP4), P&L — справжній loadPnlRange (WP8);
 * очікування — незалежна модель (pnlReport над appJournal і над postOrder). Типово (без параметра) помічник поводиться
 * як до S5c — це теж перевірено (звичайні золоті тести не змінюються).
 * Усі суми, шлюзи й ідентифікатори вигадані; персональних даних немає. PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadPnlRange } from "~/modules/finance-analytics/pnl.server";
import { saveFinanceSettings } from "~/modules/finance/core/settings.server";
import { OWNER } from "../../helpers";
import { appJournal, appRates, GoldenOrder, openGoldenEnv, pnlNumbers, prodCtx, type GoldenEnv } from "../golden/helpers";
import * as G from "../reference/golden";
import { journalFrom, pnlReport, postOrder, type OrderPosting, type RefJournal, type RefOrderFacts } from "../reference/model";

const PLACED = "2026-10-03T07:00:00Z"; // 03.10 — оформлено (запасний курс 01.10, 48,00)
const STRAY = "2026-10-04T07:00:00Z"; // 04.10 — тестова SALE у звичайному замовленні
const PAID = "2026-10-05T07:00:00Z"; // 05.10 — оплата (48,50)
const AT = "2026-10-10T00:00:00Z";
const STEPS = ["2026-10-05T12:00:00Z", AT] as const;
const OCT = { from: "2026-10-01", to: "2026-10-31" };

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
/** T — тестове замовлення, тестова SALE Bogus без рядка комісії (прогноз правила 2 % = −1,39 EUR за датою оплати). */
const T: RefOrderFacts = { ...G2, id: "ord-k1g-t", test: true, placedAt: PLACED, transactions: [sale("t-k1g-t", PAID, "69.50", true, "bogus_k1g")], feeRule: { kind: "percent", percentBp: 200 } };
/** R — звичайне замовлення з поодинокою тестовою SALE (охоронець: тестова транзакція звичайного замовлення не рахується). */
const R: RefOrderFacts = {
  ...G2,
  id: "ord-k1g-r",
  placedAt: PLACED,
  transactions: [sale("t-k1g-r-stray", STRAY, "10.00", true, "rgate_k1g"), sale("t-k1g-r", PAID, "69.50", false, "rgate_k1g")],
  feeRule: { kind: "percent", percentBp: 200 },
};

const feeForecasts = (j: RefJournal) =>
  j.forecasts
    .filter((f) => f.component === "fees")
    .map((f) => `${f.amount} ${f.currency} ${f.fxOn}`)
    .sort();

describe("S5c K1-3: golden appJournal computes the forecast payment date with the shared transaction rule (test order, setting on)", () => {
  let env: GoldenEnv;
  let model: OrderPosting[];
  beforeAll(async () => {
    env = await openGoldenEnv(G.G1_RATES);
    await saveFinanceSettings(env.ctx(OWNER), { includeTestOrders: true }, { reason: "test" });
    const app = [await new GoldenOrder(env, T).create(), await new GoldenOrder(env, R).create()];
    for (const s of STEPS) for (const o of app) await o.advance(s);
    model = [postOrder(T, AT, { includeTestOrders: true }), postOrder(R, AT, { includeTestOrders: true })];
  }, 180_000);
  afterAll(async () => env?.close());

  it("fee forecasts of appJournal({ includeTestOrders: true }) = model (05.10 for both: T's test SALE counts, R's stray test SALE never)", async () => {
    expect(feeForecasts(journalFrom(model))).toEqual(["-1.39 EUR 2026-10-05", "-1.39 EUR 2026-10-05"]);
    expect(feeForecasts(await appJournal(env.db, { includeTestOrders: true }))).toEqual(feeForecasts(journalFrom(model)));
  });

  it("model over the app rows (pnlReport(appJournal)) = app P&L = model over postOrder (UAH, live)", async () => {
    const ctx = { rates: await appRates(env.db) };
    const app = pnlNumbers(await loadPnlRange(prodCtx(env, AT), { ...OCT, currency: "UAH" }));
    const overApp = pnlReport(await appJournal(env.db, { includeTestOrders: true }), { ...OCT, currency: "UAH", ctx });
    const overModel = pnlReport(journalFrom(model), { ...OCT, currency: "UAH", ctx: { rates: G.G1_RATES, opts: { mode: "production" } } });
    const pick = (r: ReturnType<typeof pnlReport>) => ({ fact: r.profit.fact, forecast: r.profit.forecast, turnover: r.turnover, nr: r.netRevenue, orders: r.completeness.orders, preliminary: r.completeness.preliminary });
    expect(pick(overApp)).toEqual(pick(overModel));
    expect({ fact: app.profitFact, forecast: app.profitForecast, turnover: app.turnover, nr: app.netRevenue, orders: app.orders, preliminary: app.preliminary }).toEqual(pick(overApp));
    expect(app.preliminary).toBe(2);
  });

  it("default (no option) keeps the pre-S5c behaviour: test transactions never count — T's forecast falls back to the order date (so existing golden tests are unchanged)", async () => {
    const byDefault = await appJournal(env.db);
    expect(feeForecasts(byDefault)).toEqual(["-1.39 EUR 2026-10-03", "-1.39 EUR 2026-10-05"]);
    // …і тому з налаштуванням без параметра модель над рядками застосунку НЕ збігалася б із застосунком (не порожньо).
    const ctx = { rates: await appRates(env.db) };
    const app = pnlNumbers(await loadPnlRange(prodCtx(env, AT), { ...OCT, currency: "UAH" }));
    expect(pnlReport(byDefault, { ...OCT, currency: "UAH", ctx }).profit.forecast).not.toBe(app.profitForecast);
  });
});
