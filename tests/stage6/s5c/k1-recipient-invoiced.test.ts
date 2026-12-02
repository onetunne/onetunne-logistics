/**
 * Етап 6, S5c (K1, хвіст огляду R4-13, docs/stage6-minor-findings.md §8.2): рядок рахунку перевізника, зіставлений з
 * накладною, за яку (за оцінкою перевізника) платить ОТРИМУВАЧ (Recipient), WP4 проводить — гроші вже в журналі
 * (`shipping_cost`). До S5c складник «Доставка» при цьому показував «Не застосовується» (`not_applicable`,
 * `recipient_pays`): у прибутку −X, а в стані — «не стосується». Тепер накладна з фактичним рядком рахунку — витрата
 * магазину незалежно від записаного платника: лише Recipient з рахунком → `actual` (invoice); разом із неоплаченою
 * накладною Sender → `partial` (факт + прогноз Sender). Без рахунку — як у S5 (R4-13): прогноз отримувача не рахується,
 * «частково» не робить, лише Recipient → `not_applicable`. Позначки власника «Платить отримувач» / «Без витрат на
 * доставку» (правило 10, CI2-fix2: «позначка перемагає») — без змін.
 *
 * Чисті випадки — components.ts; паритет — справжній syncOrderFinance (WP4) = еталонна модель postOrder (змінена так
 * само). Усі суми, номери й ідентифікатори вигадані; персональних даних немає. PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { and, eq, isNull } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { carrierInvoiceLines, orderExternalWaybills } from "~/db/schema";
import { shippingComponent, type ShippingInput, type WaybillForecastInput } from "~/modules/order-finance/components";
import { GoldenOrder, openGoldenEnv, tuples, type GoldenEnv } from "../order-finance/golden-helpers";
import * as G from "../reference/golden";
import { activeEntries, postOrder, type RefOrderFacts } from "../reference/model";

let env: GoldenEnv | null = null;
afterEach(async () => {
  await env?.close();
  env = null;
});

const AT = "2026-11-30T00:00:00Z";
const STEPS = ["2026-10-05T12:00:00Z", AT] as const;

describe("pure (components.ts): a Recipient waybill with a posted invoice line is the shop's cost", () => {
  const sender: WaybillForecastInput = { key: "shipment:s", hasActual: false, payerRecipient: false, forecast: { basis: "owner_table", amount: "450.00", currency: "UAH" } };
  const recipient: WaybillForecastInput = { key: "shipment:r", hasActual: false, payerRecipient: true, forecast: { basis: "carrier_reported", amount: "200.00", currency: "UAH" } };
  const invoiced = (w: WaybillForecastInput, amount: string): WaybillForecastInput => ({ ...w, hasActual: true, invoiced: [{ amount, currency: "UAH" }] });
  const base: ShippingInput = { state: "recognized", needsShipping: true, override: null, manual: false, covering: null, waybills: [recipient], orderForecast: null };

  it("only a Recipient waybill: no invoice → not_applicable (S5 R4-13 unchanged); with an invoice → actual (invoice), no forecast", () => {
    expect(shippingComponent(base)).toEqual({ value: expect.objectContaining({ state: "not_applicable", reason: "recipient_pays", basis: "carrier_reported" }), forecasts: [] });
    const r = shippingComponent({ ...base, waybills: [invoiced(recipient, "210.00")] });
    expect(r.value).toMatchObject({ state: "actual", basis: "invoice", hasForecast: false });
    expect(r.forecasts).toEqual([]);
  });

  it("uninvoiced Sender + invoiced Recipient → partial (fact + the Sender forecast −450,00); uninvoiced Sender + uninvoiced Recipient → forecast (S5)", () => {
    const mixed = shippingComponent({ ...base, waybills: [sender, invoiced(recipient, "210.00")] });
    expect(mixed.value).toMatchObject({ state: "partial", reason: "no_invoice", hasForecast: true, basis: "owner_table" });
    expect(mixed.forecasts.map((f) => f.amount)).toEqual(["-450.00"]);
    expect(shippingComponent({ ...base, waybills: [sender, recipient] }).value).toMatchObject({ state: "forecast", hasForecast: true });
    // Обидві оплачені → actual.
    expect(shippingComponent({ ...base, waybills: [invoiced(sender, "450.00"), invoiced(recipient, "210.00")] }).value).toMatchObject({ state: "actual", basis: "invoice" });
  });

  it("open order: the Recipient waybill's invoice is a forecast with basis invoice (posted at recognition), not «not applicable»", () => {
    const r = shippingComponent({ ...base, state: "open", waybills: [invoiced(recipient, "210.00")] });
    expect(r.value).toMatchObject({ state: "forecast", basis: "invoice", hasForecast: true });
    expect(r.forecasts.map((f) => [f.amount, f.basis])).toEqual([["-210.00", "invoice"]]);
    expect(shippingComponent({ ...base, state: "open" }).value).toMatchObject({ state: "not_applicable", reason: "recipient_pays" });
  });

  it("owner marks and «no shippable lines» still win (rule 10, CI2-fix2: the mark wins) — unchanged", () => {
    for (const override of ["recipient_pays", "no_shipping_cost"] as const) {
      expect(shippingComponent({ ...base, override, waybills: [invoiced(recipient, "210.00")] }).value).toMatchObject({ state: "not_applicable", reason: override, basis: "manual" });
    }
    expect(shippingComponent({ ...base, needsShipping: false, waybills: [invoiced(recipient, "210.00")] }).value).toMatchObject({ state: "not_applicable", reason: "no_shippable_lines" });
  });
});

/** G8 (PL): відправлення застосунку з платником Recipient (оцінка перевізника 200,00 грн); рахунок 210,00 грн на нього. */
const RECIPIENT_ONLY: RefOrderFacts = {
  ...G.G8_ORDER,
  id: "ord-k1-recipient-only",
  waybills: [{ id: "wb-k1-r", source: "app", number: "20450000000101", country: "PL", payerRecipient: true, frozenForecast: { basis: "carrier_reported", amount: "200.00", currency: "UAH" } }],
  invoiceLines: [{ ...G.G8_ORDER.invoiceLines[0]!, id: "il-k1-r", waybillId: "wb-k1-r", amount: "210.00" }],
};

/** Те саме + зовнішня накладна магазину (Sender) без рахунку — прогноз таблиці власника 450,00 грн (PL). */
const MIXED: RefOrderFacts = {
  ...RECIPIENT_ONLY,
  id: "ord-k1-mixed",
  noWaybillForecast: { basis: "owner_table", amount: "450.00", currency: "UAH" },
  waybills: [{ id: "wb-k1-s", source: "external", number: "20450000000102", country: "PL", frozenForecast: { basis: "owner_table", amount: "450.00", currency: "UAH" } }, ...RECIPIENT_ONLY.waybills],
};

async function run(ref: RefOrderFacts, opts: { externalSender: boolean }): Promise<GoldenOrder> {
  const o = await new GoldenOrder(env!, ref).create();
  if (opts.externalSender) {
    await env!.db
      .insert(orderExternalWaybills)
      .values({ orderId: o.orderId, carrierCode: "test", numberNorm: `20450000000102-${o.orderId.slice(0, 8)}`, numberClass: "ua14", source: "manual", createdBy: "test-owner" });
  }
  for (const s of STEPS) await o.advance(s);
  // Рядок рахунку зіставлено саме з відправленням отримувача (як WP5).
  const lines = await env!.db.select().from(carrierInvoiceLines).where(and(eq(carrierInvoiceLines.orderId, o.orderId), isNull(carrierInvoiceLines.externalWaybillId)));
  expect(lines.map((l) => [l.shipmentId === o.shipmentIds.get("wb-k1-r"), l.amount])).toEqual([[true, "210.00"]]);
  return o;
}

describe("parity: an invoice line on a Recipient-paid waybill — app (real syncOrderFinance) = reference model", () => {
  it("only the Recipient waybill, invoiced 210,00: posted −210,00 and the component is actual (invoice), not not_applicable", async () => {
    env = await openGoldenEnv(G.G1_RATES);
    const o = await run(RECIPIENT_ONLY, { externalSender: false });
    const model = postOrder(RECIPIENT_ONLY, AT);
    const app = await o.finance();
    expect(model.order.components.shipping_cost).toMatchObject({ state: "actual", basis: "invoice", hasForecast: false });
    expect(app.componentsParsed.shipping_cost).toMatchObject({ state: "actual", basis: "invoice", hasForecast: false });
    expect((await o.entries()).filter((e) => e.category === "shipping_cost").map((e) => e.amount)).toEqual(["-210.00"]);
    expect(tuples(await o.entries())).toEqual(tuples(activeEntries(model.entries)));
    expect((await o.forecasts()).filter((f) => f.component === "shipping_cost")).toEqual([]);
    expect(model.forecasts.filter((f) => f.component === "shipping_cost")).toEqual([]);
    expect(app.profitState).toBe(model.order.state);
  });

  it("uninvoiced Sender (450,00) + invoiced Recipient (210,00): both «partial» with the single Sender forecast −450,00", async () => {
    env = await openGoldenEnv(G.G1_RATES);
    const o = await run(MIXED, { externalSender: true });
    const model = postOrder(MIXED, AT);
    const app = await o.finance();
    expect(model.order.components.shipping_cost).toMatchObject({ state: "partial", reason: "no_invoice", hasForecast: true, basis: "owner_table" });
    expect(app.componentsParsed.shipping_cost).toMatchObject({ state: "partial", reason: "no_invoice", hasForecast: true, basis: "owner_table" });
    const fc = (await o.forecasts()).filter((f) => f.component === "shipping_cost").map((f) => [f.amount, f.currency]);
    expect(fc).toEqual(model.forecasts.filter((f) => f.component === "shipping_cost").map((f) => [f.amount, f.currency]));
    expect(fc).toEqual([["-450.00", "UAH"]]);
    expect(tuples(await o.entries())).toEqual(tuples(activeEntries(model.entries)));
    expect(app.profitState).toBe(model.order.state);
  });
});
