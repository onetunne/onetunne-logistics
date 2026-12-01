/**
 * Етап 6, виправлення після раунду 3 (правила 3 і 10 CI2-fix2 §B; docs/stage6-design.md §10.3, §21.5): ЧИСТЕ спільне
 * правило WP4 / WP6 «вартість накладної відома» і «які накладні покриває сума періоду перевізника»
 * (order-finance/waybill-coverage.ts) та складник «Доставка» ПО НАКЛАДНІЙ (components.ts shippingComponent): кожна
 * накладна має рівно одне джерело — рахунок, частку суми свого перевізника або прогноз; ніколи прогноз і частку разом.
 * Дані вигадані.
 */
import { describe, expect, it } from "vitest";
import { isForecastCounted, shippingComponent, type ShippingInput, type WaybillForecastInput } from "~/modules/order-finance/components";
import {
  invoicedWaybillKeys,
  isWaybillCostFact,
  needsShipping,
  periodSumWaybills,
  uninvoicedCostWaybills,
  waybillCoverKey,
  type WaybillCostLine,
} from "~/modules/order-finance/waybill-coverage";

const line = (extra: Partial<WaybillCostLine> = {}): WaybillCostLine => ({ waybillKey: "shipment:a", active: true, chargeType: "delivery", amount: "305.00", currency: "UAH", ...extra });

describe("isWaybillCostFact — спільний предикат «вартість накладної відома» (§10.3, §7.3)", () => {
  it("зіставлений рядок нарахування доставки діючого документа, що проводить, сума > 0 — факт", () => {
    expect(isWaybillCostFact(line())).toBe(true);
    for (const t of ["delivery", "additional_service", "storage", "insurance", "other"]) expect(isWaybillCostFact(line({ chargeType: t })), t).toBe(true);
  });
  it("не факт: документ не діючий / не проводить / рядок не зіставлений (active = false), мито, R2, кредит, сума ≤ 0, без накладної, валюта, що не проводиться", () => {
    expect(isWaybillCostFact(line({ active: false }))).toBe(false);
    for (const t of ["customs_duty", "return_delivery", "redirect", "credit"]) expect(isWaybillCostFact(line({ chargeType: t })), t).toBe(false);
    expect(isWaybillCostFact(line({ amount: "0.00" }))).toBe(false);
    expect(isWaybillCostFact(line({ amount: "-10.00" }))).toBe(false);
    expect(isWaybillCostFact(line({ waybillKey: null }))).toBe(false);
    expect(isWaybillCostFact(line({ currency: "BHD" }))).toBe(false); // 3 знаки — не проводиться
  });
});

describe("periodSumWaybills — кандидат суми перевізника ПО НАКЛАДНІЙ (правила 3 і 10)", () => {
  const w = (key: string, carrierCode: string | null, payerRecipient = false) => ({ key, carrierCode, payerRecipient });
  const waybills = [w("shipment:a", "nova_post"), w("external:b", "nova_post"), w("shipment:c", "ukrposhta")];
  const base = { overrides: {}, lines: [{ requiresShipping: true }], waybills, costLines: [] as WaybillCostLine[] };
  it("дві накладні перевізника, одна оплачена → лише неоплачена; інший перевізник — окремо", () => {
    const cost = [line({ waybillKey: "shipment:a" })];
    expect(periodSumWaybills({ ...base, costLines: cost, carrierCode: "nova_post" }).map((x) => x.key)).toEqual(["external:b"]);
    expect(periodSumWaybills({ ...base, costLines: cost, carrierCode: "ukrposhta" }).map((x) => x.key)).toEqual(["shipment:c"]);
    expect(periodSumWaybills({ ...base, costLines: [...cost, line({ waybillKey: "external:b" })], carrierCode: "nova_post" })).toEqual([]);
    // Рядок без накладної (зберігання / «витрата замовлення») і рядок мита накладну не оплачують.
    expect(periodSumWaybills({ ...base, costLines: [line({ waybillKey: null }), line({ chargeType: "customs_duty" })], carrierCode: "nova_post" }).map((x) => x.key)).toEqual(["shipment:a", "external:b"]);
  });
  it("позначки власника «Платить отримувач» / «Без витрат на доставку», позиції без доставки, платник Recipient — не кандидат", () => {
    const mark = { at: "2026-11-01T10:00:00.000Z", by: "owner" };
    expect(periodSumWaybills({ ...base, overrides: { recipient_pays: mark }, carrierCode: "nova_post" })).toEqual([]);
    expect(periodSumWaybills({ ...base, overrides: { no_shipping_cost: mark }, carrierCode: "nova_post" })).toEqual([]);
    expect(periodSumWaybills({ ...base, lines: [{ requiresShipping: false }, { requiresShipping: false }], carrierCode: "nova_post" })).toEqual([]);
    expect(periodSumWaybills({ ...base, waybills: [w("shipment:a", "nova_post", true)], carrierCode: "nova_post" })).toEqual([]);
    // Інші позначки (комісії, упаковка) кандидатства доставки не знімають; позиції без прапорця — потребують доставки.
    expect(periodSumWaybills({ ...base, overrides: { fees_zero_confirmed: mark }, lines: [{ requiresShipping: null }], carrierCode: "nova_post" })).toHaveLength(2);
    expect(needsShipping([])).toBe(true);
  });
  it("відбиток набору накладних не залежить від порядку й регістру", () => {
    expect(waybillCoverKey(["external:B", "shipment:a"])).toBe(waybillCoverKey(["shipment:A", "external:b"]));
    expect(waybillCoverKey(["shipment:a"])).not.toBe(waybillCoverKey(["shipment:a", "external:b"]));
    expect([...invoicedWaybillKeys([line(), line({ waybillKey: "external:b", amount: "0.00" })])]).toEqual(["shipment:a"]);
    expect(uninvoicedCostWaybills(waybills, [line()]).map((x) => x.key)).toEqual(["external:b", "shipment:c"]);
  });
});

describe("shippingComponent ПО НАКЛАДНІЙ: прогноз накладної з часткою не рахується (правило 3, I16)", () => {
  const fc = (amount: string) => ({ basis: "carrier_reported" as const, amount, currency: "UAH" });
  const wb = (key: string, extra: Partial<WaybillForecastInput> = {}): WaybillForecastInput => ({ key, carrierCode: "nova_post", hasActual: false, payerRecipient: false, forecast: fc("300.00"), ...extra });
  const input = (waybills: WaybillForecastInput[], extra: Partial<ShippingInput> = {}): ShippingInput => ({
    state: "recognized",
    needsShipping: true,
    override: null,
    manual: false,
    covering: null,
    waybills,
    orderForecast: null,
    ...extra,
  });

  it("оплачена + неоплачена без суми → partial, «≈» = лише прогноз неоплаченої", () => {
    const r = shippingComponent(input([wb("shipment:a", { hasActual: true }), wb("external:b", { forecast: { basis: "owner_table", amount: "310.00", currency: "UAH" } })]));
    expect(r.value).toMatchObject({ state: "partial", reason: "no_invoice", hasForecast: true, basis: "owner_table" });
    expect(r.forecasts).toEqual([{ component: "shipping_cost", amount: "-310.00", currency: "UAH", basis: "owner_table" }]);
    expect(isForecastCounted("shipping_cost", r.value)).toBe(true);
  });
  it("оплачена + неоплачена з часткою суми перевізника → actual (allocated), жодного прогнозу, що рахується", () => {
    const r = shippingComponent(input([wb("shipment:a", { hasActual: true }), wb("external:b", { covering: "allocated", forecast: fc("310.00") })]));
    expect(r.value).toMatchObject({ state: "actual", basis: "allocated", hasForecast: false });
    expect(isForecastCounted("shipping_cost", r.value)).toBe(false);
    expect(r.forecasts.map((f) => f.amount)).toEqual(["-310.00"]);
  });
  it("два перевізники: частка X + непокрита накладна Y → partial, «≈» = лише прогноз Y (прогноз X з часткою не додається)", () => {
    const r = shippingComponent(input([wb("shipment:a", { covering: "allocated", forecast: fc("300.00") }), wb("shipment:c", { carrierCode: "ukrposhta", covering: null, forecast: fc("200.00") })]));
    expect(r.value).toMatchObject({ state: "partial", hasForecast: true });
    expect(r.forecasts).toEqual([{ component: "shipping_cost", amount: "-200.00", currency: "UAH", basis: "carrier_reported" }]);
  });
  it("будь-яка неоплачена накладна «очікує перерахунку» → увесь складник missing awaiting_reallocation (не остаточний, прогнози довідкові)", () => {
    const r = shippingComponent(input([wb("shipment:a", { covering: "allocated" }), wb("shipment:c", { carrierCode: "ukrposhta", covering: "awaiting_reallocation", forecast: fc("200.00") })]));
    expect(r.value).toMatchObject({ state: "missing", reason: "awaiting_reallocation", hasForecast: false });
    expect(isForecastCounted("shipping_cost", r.value)).toBe(false);
  });
  it("відкрите замовлення: частка не рахується до визнання; рахунок і непокрита накладна — прогноз", () => {
    const onlyShare = shippingComponent(input([wb("shipment:a", { covering: "allocated" })], { state: "open" }));
    expect(onlyShare.value).toMatchObject({ state: "forecast", basis: "allocated", hasForecast: false });
    const mixed = shippingComponent(input([wb("shipment:a", { hasActual: true, invoiced: [{ amount: "305.00", currency: "UAH" }] }), wb("external:b", { covering: "allocated" }), wb("shipment:c", { carrierCode: "ukrposhta", forecast: fc("200.00") })], { state: "open" }));
    expect(mixed.value).toMatchObject({ state: "forecast", basis: "invoice", hasForecast: true });
    // −305 (рахунок) + −200 (прогноз непокритої); частка накладної b не входить.
    expect(mixed.forecasts).toEqual([{ component: "shipping_cost", amount: "-505.00", currency: "UAH", basis: "invoice" }]);
    expect(shippingComponent(input([wb("shipment:a", { covering: "allocated" }), wb("shipment:c", { carrierCode: "ukrposhta", forecast: fc("200.00") })], { state: "open" })).forecasts.map((f) => f.amount)).toEqual(["-200.00"]);
  });
  it("непокрита накладна без прогнозу поряд із часткою → partial без прогнозу (замовлення incomplete, не 0)", () => {
    const r = shippingComponent(input([wb("shipment:a", { covering: "allocated" }), wb("shipment:c", { carrierCode: "ukrposhta", forecast: null })]));
    expect(r.value).toMatchObject({ state: "partial", reason: "no_invoice", hasForecast: false });
    expect(r.forecasts).toEqual([]);
  });
});
