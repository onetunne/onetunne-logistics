/**
 * Етап 6, S5 — огляд R4-13: накладні, за які платить ОТРИМУВАЧ (Recipient, правило 10, §7.1), у замовленні разом із
 * накладною магазину (Sender). Накладна отримувача — не витрата магазину: її прогноз не рахується в «≈ Прогноз», і вона
 * не робить складник «Доставка» частковим. Застосунок (components.ts) уже виключав її з неоплачених, але стан рахував
 * проти ВСІХ накладних (одна неоплачена Sender + одна Recipient → «частково» замість «прогноз»); еталонна модель
 * рахувала Recipient неоплаченою (прогноз отримувача −200,00 у «≈ Прогноз», стан «частково»), і жоден тест паритету не
 * покривав змішаний випадок. Тепер обидві реалізації рахують стан лише за накладними магазину.
 * Усі суми, номери й ідентифікатори вигадані.
 */
import { afterEach, describe, expect, it } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import { carrierInvoiceLines, orderExternalWaybills } from "~/db/schema";
import { shippingComponent, type ShippingInput, type WaybillForecastInput } from "~/modules/order-finance/components";
import * as G from "../reference/golden";
import { activeEntries, postOrder, type RefOrderFacts } from "../reference/model";
import { GoldenOrder, openGoldenEnv, tuples, type GoldenEnv } from "./golden-helpers";

let env: GoldenEnv | null = null;
afterEach(async () => {
  await env?.close();
  env = null;
});

const AT = "2026-11-30T00:00:00Z";
const STEPS = ["2026-10-05T12:00:00Z", AT] as const;

/**
 * G8 (PL) з двома накладними. У застосунку одне діюче відправлення на замовлення, тож накладна МАГАЗИНУ (Sender) —
 * зовнішня (order_external_waybills; прогноз — таблиця власника 450,00 грн для PL), а відправлення застосунку — з
 * платником Recipient (оцінка перевізника 200,00 грн). Рахунок (за наявності) — 450,00 грн на зовнішню накладну.
 */
function mixed(invoiced: boolean): RefOrderFacts {
  return {
    ...G.G8_ORDER,
    id: invoiced ? "ord-s5-mixed" : "ord-s5-mixed-open",
    // Таблиця власника для PL (GoldenOrder зберігає її з noWaybillForecast; модель бере прогноз накладної з frozenForecast).
    noWaybillForecast: { basis: "owner_table", amount: "450.00", currency: "UAH" },
    waybills: [
      { id: "wb-s5-sender", source: "external", number: "20450000000088", country: "PL", frozenForecast: { basis: "owner_table", amount: "450.00", currency: "UAH" } },
      { id: "wb-s5-recipient", source: "app", number: "20450000000099", country: "PL", payerRecipient: true, frozenForecast: { basis: "carrier_reported", amount: "200.00", currency: "UAH" } },
    ],
    invoiceLines: invoiced ? [{ ...G.G8_ORDER.invoiceLines[0]!, id: "il-s5-sender", waybillId: "wb-s5-sender" }] : [],
  };
}

/** Замовлення застосунку: факти моделі + зовнішня накладна магазину; рядок рахунку зіставлено з нею (як WP5). */
async function runMixed(ref: RefOrderFacts): Promise<GoldenOrder> {
  const o = await new GoldenOrder(env!, ref).create();
  const [ext] = await env!.db
    .insert(orderExternalWaybills)
    .values({ orderId: o.orderId, carrierCode: "test", numberNorm: `20450000000088-${o.orderId.slice(0, 8)}`, numberClass: "ua14", source: "manual", createdBy: "test-owner" })
    .returning({ id: orderExternalWaybills.id });
  for (const s of STEPS) {
    await o.advance(s, { sync: false });
    await env!.db.update(carrierInvoiceLines).set({ externalWaybillId: ext!.id }).where(and(eq(carrierInvoiceLines.orderId, o.orderId), isNull(carrierInvoiceLines.shipmentId)));
    await o.advance(s);
  }
  return o;
}

describe("pure: the shipping state counts only shop-paid waybills (components.ts)", () => {
  const sender: WaybillForecastInput = { key: "shipment:s", hasActual: false, payerRecipient: false, forecast: { basis: "carrier_reported", amount: "450.00", currency: "UAH" } };
  const recipient: WaybillForecastInput = { key: "shipment:r", hasActual: false, payerRecipient: true, forecast: { basis: "carrier_reported", amount: "200.00", currency: "UAH" } };
  const base: ShippingInput = { state: "recognized", needsShipping: true, override: null, manual: false, covering: null, waybills: [sender, recipient], orderForecast: null };

  it("uninvoiced Sender + Recipient → forecast (not partial); only the Sender forecast counts", () => {
    const r = shippingComponent(base);
    expect(r.value).toMatchObject({ state: "forecast", reason: null, hasForecast: true, basis: "carrier_reported" });
    expect(r.forecasts.map((f) => f.amount)).toEqual(["-450.00"]);
  });

  it("invoiced Sender + Recipient → actual (invoice); two Sender waybills, one invoiced → partial", () => {
    expect(shippingComponent({ ...base, waybills: [{ ...sender, hasActual: true, invoiced: [{ amount: "450.00", currency: "UAH" }] }, recipient] }).value).toMatchObject({ state: "actual", basis: "invoice" });
    const two = shippingComponent({ ...base, waybills: [{ ...sender, hasActual: true, invoiced: [{ amount: "450.00", currency: "UAH" }] }, { ...sender, key: "shipment:s2" }, recipient] });
    expect(two.value).toMatchObject({ state: "partial", reason: "no_invoice" });
    expect(two.forecasts.map((f) => f.amount)).toEqual(["-450.00"]);
  });
});

describe("parity: mixed Sender + Recipient waybills — app (real syncOrderFinance) = reference model", () => {
  it("Sender invoiced 450,00 + Recipient (forecast 200,00): shipping actual from the invoice, no shipping forecast counted", async () => {
    env = await openGoldenEnv(G.G1_RATES);
    const ref = mixed(true);
    const o = await runMixed(ref);
    const model = postOrder(ref, AT);
    expect(model.order.components.shipping_cost).toMatchObject({ state: "actual", basis: "invoice" });
    expect((await o.finance()).componentsParsed.shipping_cost).toMatchObject({ state: "actual", basis: "invoice" });
    expect(model.forecasts.filter((f) => f.component === "shipping_cost")).toEqual([]);
    expect((await o.forecasts()).filter((f) => f.component === "shipping_cost")).toEqual([]);
    expect(tuples(await o.entries())).toEqual(tuples(activeEntries(model.entries)));
    expect((await o.entries()).filter((e) => e.category === "shipping_cost").map((e) => e.amount)).toEqual(["-450.00"]);
  });

  it("Sender uninvoiced + Recipient: both «forecast» with only the Sender forecast −450,00 (the recipient's 200,00 is not the shop's cost)", async () => {
    env = await openGoldenEnv(G.G1_RATES);
    const ref = mixed(false);
    const o = await runMixed(ref);
    const model = postOrder(ref, AT);
    const app = (await o.finance()).componentsParsed.shipping_cost;
    expect(model.order.components.shipping_cost).toMatchObject({ state: "forecast", hasForecast: true, basis: "owner_table" });
    expect(app).toMatchObject({ state: "forecast", hasForecast: true, basis: "owner_table" });
    const shipForecasts = (await o.forecasts()).filter((f) => f.component === "shipping_cost").map((f) => [f.amount, f.currency]);
    expect(shipForecasts).toEqual(model.forecasts.filter((f) => f.component === "shipping_cost").map((f) => [f.amount, f.currency]));
    expect(shipForecasts).toEqual([["-450.00", "UAH"]]);
    expect(tuples(await o.entries())).toEqual(tuples(activeEntries(model.entries)));
  });
});
