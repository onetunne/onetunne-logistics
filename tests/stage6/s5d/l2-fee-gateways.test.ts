/**
 * Етап 6, крок S5d (L2; обмеження K1 / docs/stage6-minor-findings.md §8.9 «R2-01 / K1»): таблиця «Комісії: прогноз і
 * факт» (expenses/fee-rules.server.ts `feeForecastVsActual`) будує набір шлюзів замовлення ЛИШЕ з транзакцій, що
 * рахуються (order-finance/counted-transactions.ts: SUCCESS і не тестова, або тестова в тестовому замовленні з увімкненим
 * «Враховувати тестові замовлення»).
 *
 * До виправлення набір = paymentGatewayNames ∪ шлюзи ВСІХ транзакцій: поодинока тестова SALE на іншому шлюзі (чи невдала
 * транзакція) робила звичайне замовлення «кількашлюзовим» — воно випадало з порівняння, хоча WP4 його комісію провів
 * (і з'являлося в рядках чужих шлюзів).
 *
 * G-стиль: факти — GoldenOrder, журнал — справжній syncOrderFinance (WP4), таблиця — справжній сервіс WP6; очікування —
 * незалежна еталонна модель (як k1-fee-rules-payment-bases.test.ts): «факт» — записи комісій postOrder, «прогноз
 * правила» — прогноз комісій postOrder того самого замовлення без рядків комісій.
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

const PLACED = "2026-10-03T07:00:00Z";
const STRAY = "2026-10-04T07:00:00Z";
const PAID = "2026-10-05T07:00:00Z"; // 48,50
const AT = "2026-10-10T00:00:00Z";
const STEPS = ["2026-10-05T12:00:00Z", AT] as const;
const CTX: ConvertContext = { rates: G.G1_RATES, opts: { mode: "production" } };
const MONTH = "2026-10-01";

const { partner: _g2Partner, ...G2 } = G.G2_ORDER;
type Tx = RefOrderFacts["transactions"][number];
const sale = (id: string, at: string, amount: string, gateway: string, fee: string | null, extra: Partial<Tx> = {}): Tx => ({
  id,
  kind: "SALE",
  status: "SUCCESS",
  test: false,
  amount,
  processedAt: at,
  gateway,
  fees: fee ? [{ id: `fee-${id}`, amount: fee, currency: "EUR" }] : [],
  ...extra,
});

const GW_R = "rgate_l2fee";
const GW_STRAY = "bogus_l2fee_stray";
const GW_FAILED = "card_l2fee_failed";
const GW_T = "bogus_l2fee_t";
const GW_T_FAILED = "card_l2fee_t_failed";
/**
 * R — звичайне замовлення: справжня оплата 69,50 на GW_R (комісія 2,10), поодинока ТЕСТОВА SALE 10,00 на ІНШОМУ шлюзі
 * GW_STRAY і НЕВДАЛА SALE на третьому шлюзі GW_FAILED. paymentGatewayNames (як у Shopify) — усі три шлюзи.
 */
const R: RefOrderFacts = {
  ...G2,
  id: "ord-l2f-r",
  placedAt: PLACED,
  transactions: [
    sale("t-l2f-r-stray", STRAY, "10.00", GW_STRAY, null, { test: true }),
    sale("t-l2f-r-failed", STRAY, "69.50", GW_FAILED, null, { status: "FAILURE" }),
    sale("t-l2f-r", PAID, "69.50", GW_R, "2.10"),
  ],
  feeRule: { kind: "percent", percentBp: 200 },
};
/** T — тестове замовлення: тестова SALE на GW_T (комісія 2,10) і невдала тестова спроба на GW_T_FAILED. */
const T: RefOrderFacts = {
  ...G2,
  id: "ord-l2f-t",
  test: true,
  placedAt: PLACED,
  transactions: [sale("t-l2f-t-failed", STRAY, "69.50", GW_T_FAILED, null, { status: "FAILURE", test: true }), sale("t-l2f-t", PAID, "69.50", GW_T, "2.10", { test: true })],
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

for (const includeTestOrders of [true, false]) {
  describe(`S5d L2-2 «Враховувати тестові замовлення» ${includeTestOrders ? "on" : "off"}: «Комісії: прогноз і факт» — gateways of counted transactions only`, () => {
    let env: GoldenEnv;
    beforeAll(async () => {
      env = await openGoldenEnv(G.G1_RATES);
      await saveFinanceSettings(env.ctx(OWNER), { includeTestOrders }, { reason: "test" });
      const app = [await new GoldenOrder(env, T).create(), await new GoldenOrder(env, R).create()];
      for (const s of STEPS) for (const o of app) await o.advance(s);
    }, 180_000);
    afterAll(async () => env?.close());
    const table = async () => (await feeForecastVsActual(prodCtx(env, AT), { months: 3, reportingCurrency: "UAH" })).rows.filter((r) => r.month === MONTH);

    it("a regular order with a stray test SALE and a failed SALE on other gateways is compared under its paying gateway = model; the other gateways get no row", async () => {
      // WP4 провів комісію R (модель і застосунок) — без виправлення її не порівнювали б.
      const ref = modelRow(R, includeTestOrders);
      expect(ref).toEqual({ forecast: "67.42", actual: "101.85" }); // 2 % × 69,50 = 1,39 × 48,50; 2,10 × 48,50
      const rows = await table();
      expect(rows.find((r) => r.gateway === GW_R)).toEqual({ gateway: GW_R, month: MONTH, orders: 1, ordersWithActual: 1, compared: 1, noRule: 0, ordersUnconverted: 0, ...ref, unconverted: [] });
      expect(rows.find((r) => r.gateway === GW_STRAY)).toBeUndefined();
      expect(rows.find((r) => r.gateway === GW_FAILED)).toBeUndefined();
    });

    it(`a test order (test SALE + failed attempt on another gateway): ${includeTestOrders ? "compared under its paying gateway = model, the failed gateway gets no row" : "excluded by WP4 — no fee fact, not compared"}`, async () => {
      const rows = await table();
      const row = rows.find((r) => r.gateway === GW_T);
      if (includeTestOrders) {
        const ref = modelRow(T, true);
        expect(ref).toEqual({ forecast: "67.42", actual: "101.85" });
        expect(row).toEqual({ gateway: GW_T, month: MONTH, orders: 1, ordersWithActual: 1, compared: 1, noRule: 0, ordersUnconverted: 0, ...ref, unconverted: [] });
        expect(rows.find((r) => r.gateway === GW_T_FAILED)).toBeUndefined();
      } else {
        expect(postOrder(T, AT, { includeTestOrders: false }).order.state).toBe("excluded");
        // Без транзакцій, що рахуються, — шлюзи paymentGatewayNames (запасний шлях, як у покритті комісій WP4).
        expect(row).toMatchObject({ orders: 1, ordersWithActual: 0, compared: 0, forecast: null, actual: null });
      }
    });

    if (includeTestOrders) {
      it("setting switched off (fee fact still posted until the resync): the test order's transactions no longer count — no base, not compared; the regular order is unchanged", async () => {
        await saveFinanceSettings(env.ctx(OWNER), { includeTestOrders: false }, { reason: "test" });
        const rows = await table();
        // Шлюзи — paymentGatewayNames (два): замовлення «кількашлюзове», порівняння немає; база правила порожня.
        expect(rows.find((r) => r.gateway === GW_T)).toMatchObject({ orders: 1, compared: 0, forecast: null, actual: null });
        expect(rows.find((r) => r.gateway === GW_R)).toMatchObject({ orders: 1, compared: 1, ...modelRow(R, false) });
      });
    }
  });
}
