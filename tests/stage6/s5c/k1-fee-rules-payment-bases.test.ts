/**
 * Етап 6, S5c (K1, огляд R2-01 — повнота, запит I1 2): таблиця «Комісії: прогноз і факт» (expenses/fee-rules.server.ts
 * `feeForecastVsActual` → `paymentBases`) рахує дату оплати й базу відсотка правила лише з транзакцій, що РАХУЮТЬСЯ за
 * спільним правилом (order-finance/counted-transactions.ts): тестова транзакція — лише в тестовому замовленні з
 * увімкненим «Враховувати тестові замовлення», у звичайному — ніколи.
 *
 * До виправлення бралися всі SUCCESS SALE / CAPTURE без фільтра тестових: поодинока тестова SALE 10,00 (04.10) у
 * звичайному замовленні збільшувала базу (79,50 замість 69,50) і зсувала дату курсу прогнозу на 04.10 (запасний курс
 * 01.10, 48,00 замість 48,50 05.10); тестове замовлення з вимкненим налаштуванням усе одно порівнювалося.
 *
 * G-стиль: факти — GoldenOrder, журнал — справжній syncOrderFinance (WP4), таблиця — справжній сервіс WP6; очікування —
 * НЕЗАЛЕЖНА еталонна модель: «факт» — записи комісій postOrder, «прогноз правила» — прогноз комісій postOrder того
 * самого замовлення без рядків комісій (той самий відсоток, база й дата оплати, що їх узяв би WP4).
 * Усі суми, шлюзи й ідентифікатори вигадані; персональних даних немає. PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fromMinor } from "~/lib/decimal";
import { feeForecastVsActual } from "~/modules/expenses/fee-rules.server";
import { saveFinanceSettings } from "~/modules/finance/core/settings.server";
import { OWNER } from "../../helpers";
import { GoldenOrder, openGoldenEnv, prodCtx, type GoldenEnv } from "../order-finance/golden-helpers";
import * as G from "../reference/golden";
import { Converter, postOrder, type ConvertContext, type RefOrderFacts } from "../reference/model";

const PLACED = "2026-10-03T07:00:00Z"; // 03.10 — оформлено (запасний курс 01.10, 48,00)
const STRAY = "2026-10-04T07:00:00Z"; // 04.10 — тестова SALE у ЗВИЧАЙНОМУ замовленні (запасний курс 01.10, 48,00)
const PAID = "2026-10-05T07:00:00Z"; // 05.10 — оплата (48,50)
const AT = "2026-10-10T00:00:00Z";
const STEPS = ["2026-10-05T12:00:00Z", AT] as const;
const CTX: ConvertContext = { rates: G.G1_RATES, opts: { mode: "production" } };
const MONTH = "2026-10-01";

const { partner: _g2Partner, ...G2 } = G.G2_ORDER;
const sale = (id: string, at: string, amount: string, test: boolean, gateway: string, fee: string | null): RefOrderFacts["transactions"][number] => ({
  id,
  kind: "SALE",
  status: "SUCCESS",
  test,
  amount,
  processedAt: at,
  gateway,
  fees: fee ? [{ id: `fee-${id}`, amount: fee, currency: "EUR" }] : [],
});

const GW_T = "bogus_k1fee";
const GW_R = "rgate_k1fee";
/** T — тестовий магазин: тестове замовлення, тестова SALE Bogus з рядком комісії 2,10; правило шлюзу 2 %. */
const T: RefOrderFacts = { ...G2, id: "ord-k1f-t", test: true, placedAt: PLACED, transactions: [sale("t-k1f-t", PAID, "69.50", true, GW_T, "2.10")], feeRule: { kind: "percent", percentBp: 200 } };
/** R — звичайне замовлення: поодинока тестова SALE 10,00 раніше за справжню оплату 69,50 (з комісією 2,10); правило 2 %. */
const R: RefOrderFacts = {
  ...G2,
  id: "ord-k1f-r",
  placedAt: PLACED,
  transactions: [sale("t-k1f-r-stray", STRAY, "10.00", true, GW_R, null), sale("t-k1f-r", PAID, "69.50", false, GW_R, "2.10")],
  feeRule: { kind: "percent", percentBp: 200 },
};

/** Рядок таблиці за моделлю: факт — записи комісій; прогноз — прогноз комісій того самого замовлення без рядків комісій. */
function modelRow(o: RefOrderFacts, includeTestOrders: boolean): { forecast: string; actual: string } {
  const s = { includeTestOrders };
  const conv = new Converter("UAH", CTX);
  const posted = postOrder(o, AT, s);
  const actual = posted.entries.filter((e) => e.category === "payment_fees" || e.category === "platform_fees").reduce((a, e) => a - conv.of(e)!, 0n);
  const noFeeRows = postOrder({ ...o, transactions: o.transactions.map((t) => ({ ...t, fees: [] })) }, AT, s);
  const fc = noFeeRows.forecasts.filter((f) => f.component === "fees");
  expect(fc).toHaveLength(1);
  const forecast = fc.reduce((a, f) => a - conv.of(f)!, 0n);
  expect(conv.list()).toEqual([]);
  return { forecast: fromMinor(forecast), actual: fromMinor(actual) };
}

interface World {
  env: GoldenEnv;
}

async function world(includeTestOrders: boolean): Promise<World> {
  const env = await openGoldenEnv(G.G1_RATES);
  await saveFinanceSettings(env.ctx(OWNER), { includeTestOrders }, { reason: "test" });
  const app = [await new GoldenOrder(env, T).create(), await new GoldenOrder(env, R).create()];
  for (const s of STEPS) for (const o of app) await o.advance(s);
  return { env };
}

const rowOf = async (w: World, gateway: string) => (await feeForecastVsActual(prodCtx(w.env, AT), { months: 3, reportingCurrency: "UAH" })).rows.find((r) => r.gateway === gateway && r.month === MONTH);

for (const includeTestOrders of [true, false]) {
  describe(`S5c K1-2 «Враховувати тестові замовлення» ${includeTestOrders ? "on" : "off"}: «Комісії: прогноз і факт» — base and payment date of counted transactions = model`, () => {
    let w: World;
    beforeAll(async () => {
      w = await world(includeTestOrders);
    }, 180_000);
    afterAll(async () => w?.env.close());

    it("a regular order with a stray test SALE: the test transaction is neither in the base nor the payment date (forecast 1,39 EUR at 05.10, not 1,59 at 04.10)", async () => {
      const ref = modelRow(R, includeTestOrders);
      expect(ref).toEqual({ forecast: "67.42", actual: "101.85" }); // 1,39 × 48,50; 2,10 × 48,50
      expect(await rowOf(w, GW_R)).toEqual({ gateway: GW_R, month: MONTH, orders: 1, ordersWithActual: 1, compared: 1, noRule: 0, ordersUnconverted: 0, ...ref, unconverted: [] });
    });

    it(`a test order paid by a test SALE: ${includeTestOrders ? "in the comparison (base 69,50 at 05.10) = model" : "excluded by WP4 — no fee fact, not compared"}`, async () => {
      const row = await rowOf(w, GW_T);
      if (includeTestOrders) {
        const ref = modelRow(T, true);
        expect(ref).toEqual({ forecast: "67.42", actual: "101.85" });
        expect(row).toEqual({ gateway: GW_T, month: MONTH, orders: 1, ordersWithActual: 1, compared: 1, noRule: 0, ordersUnconverted: 0, ...ref, unconverted: [] });
      } else {
        expect(postOrder(T, AT, { includeTestOrders: false }).order.state).toBe("excluded");
        expect(row).toMatchObject({ orders: 1, ordersWithActual: 0, compared: 0, forecast: null, actual: null });
      }
    });

    if (includeTestOrders) {
      it("setting switched off (fee fact still posted until the resync): the test order's test SALE no longer counts — no base, out of the comparison (not a forecast from test payments)", async () => {
        expect(await rowOf(w, GW_T)).toMatchObject({ compared: 1 });
        await saveFinanceSettings(w.env.ctx(OWNER), { includeTestOrders: false }, { reason: "test" });
        // Рядок комісії тестового замовлення ще чинний (перепроведення — окремим завданням), а база правила — порожня.
        expect(await rowOf(w, GW_T)).toEqual({ gateway: GW_T, month: MONTH, orders: 1, ordersWithActual: 1, compared: 0, noRule: 1, ordersUnconverted: 0, forecast: null, actual: null, unconverted: [] });
        // Звичайне замовлення — без змін (його тестова транзакція не рахувалася й раніше).
        expect(await rowOf(w, GW_R)).toMatchObject({ compared: 1, ...modelRow(R, false) });
      });
    }
  });
}
