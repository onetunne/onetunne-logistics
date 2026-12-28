/**
 * Офіційний курс у розрахунку доставки: курс власника (checkoutRates.fxRates) завжди має перевагу; якщо його немає —
 * курс із «Фінанси → Курси» (НБУ) за правилом rateFor; застарілий понад fx.fallbackDays або відсутній → no_fx_rate, як і
 * раніше. Збережені налаштування не змінюються, демо-курси не використовуються, створення накладної курсів не торкається.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { fxRates, settings, settingsHistory } from "~/db/schema";
import { convertMoney } from "~/integrations/carriers/nova-post/mapping";
import { NovaPostAdapter, type NovaPostAdapterSettings } from "~/integrations/carriers/nova-post/adapter.server";
import { NovaPostClient } from "~/integrations/carriers/nova-post/client.server";
import { createCarrierRegistry } from "~/integrations/carriers/registry";
import { CarrierError, type CarrierAdapter, type RateRequest } from "~/integrations/carriers/types";
import { DemoShopifyGateway } from "~/integrations/shopify/types";
import { addDays } from "~/lib/periods";
import { clearCheckoutRatesCache, computeCheckoutRates, parseRateRequest, previewCheckoutRates } from "~/modules/rates/checkout-rates.server";
import { loadOfficialRates, withOfficialCheckoutRates } from "~/modules/rates/official-fx.server";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { writeAppState } from "~/modules/settings/app-state.server";
import { DEFAULT_SETTINGS, type AllSettings } from "~/modules/settings/schema";
import { getSettings, updateSetting } from "~/modules/settings/settings.server";
import type { ServiceContext } from "~/server/types";
import { OWNER, openTestDatabase } from "../helpers";

let handle: DatabaseHandle;
const NOW = new Date("2026-12-28T10:00:00Z");
const TODAY = "2026-12-28";
beforeAll(async () => {
  handle = await openTestDatabase();
});
afterAll(() => handle.close());
beforeEach(async () => {
  clearCheckoutRatesCache();
  vi.restoreAllMocks();
  await handle.db.delete(settingsHistory);
  await handle.db.delete(settings);
  await handle.db.delete(fxRates);
});

/** Рядок НБУ: гривень за `units` одиниць валюти. */
const nbu = (currency: string, rate: string, units = 1, effectiveDate = TODAY, source: "nbu" | "demo" = "nbu") => ({
  source, currency, effectiveDate, rate, units, ratePerUnit: (Number(rate) / units).toFixed(10), fetchedAt: NOW,
});
async function setCheckout(over: Partial<AllSettings["checkoutRates"]>) {
  const r = await updateSetting(handle.db, OWNER, "checkoutRates", { ...DEFAULT_SETTINGS.checkoutRates, ...over });
  if (!r.ok) throw new Error(JSON.stringify(r.fieldErrors));
}
const seedNbu = () => handle.db.insert(fxRates).values([nbu("EUR", "47.9354"), nbu("USD", "44.8204"), nbu("HUF", "13.0501", 100)]);

describe("loadOfficialRates", () => {
  it("NBU rates against the tariff currency, ≤ 6 decimals; the owner's currencies are skipped", async () => {
    await seedNbu();
    expect(await loadOfficialRates(handle.db, { base: "UAH", date: TODAY })).toEqual([
      { currency: "EUR", rate: "47.9354", rateDate: TODAY },
      { currency: "HUF", rate: "0.130501", rateDate: TODAY },
      { currency: "USD", rate: "44.8204", rateDate: TODAY },
    ]);
    expect((await loadOfficialRates(handle.db, { base: "UAH", date: TODAY, skip: new Set(["EUR"]) })).map((r) => r.currency)).toEqual(["HUF", "USD"]);
    // База — не гривня: крос-курс через гривню, зокрема сама гривня.
    const eur = await loadOfficialRates(handle.db, { base: "EUR", date: TODAY });
    expect(eur.find((r) => r.currency === "UAH")!.rate).toBe("0.020861");
    expect(eur.find((r) => r.currency === "USD")!.rate).toBe("0.935017");
    expect(eur.some((r) => r.currency === "EUR")).toBe(false);
    for (const r of [...eur]) expect(r.rate).toMatch(/^\d{1,6}(\.\d{1,6})?$/);
  });

  it("nothing is invented: no rows, only demo rows, or rates older than fallbackDays → empty", async () => {
    expect(await loadOfficialRates(handle.db, { base: "UAH", date: TODAY })).toEqual([]);
    await handle.db.insert(fxRates).values([nbu("EUR", "48", 1, TODAY, "demo")]);
    expect(await loadOfficialRates(handle.db, { base: "UAH", date: TODAY })).toEqual([]);
    await handle.db.delete(fxRates);
    await seedNbu();
    expect((await loadOfficialRates(handle.db, { base: "UAH", date: addDays(TODAY, 7) })).map((r) => r.rateDate)).toEqual([TODAY, TODAY, TODAY]);
    expect(await loadOfficialRates(handle.db, { base: "UAH", date: addDays(TODAY, 8) })).toEqual([]);
    // Валюта тарифу без курсу → крос-курсу немає.
    expect(await loadOfficialRates(handle.db, { base: "PLN", date: TODAY })).toEqual([]);
  });

  it("the merged table keeps the owner's rate first and does not touch the saved settings", async () => {
    await seedNbu();
    await setCheckout({ fxRates: [{ currency: "EUR", rate: "50" }] });
    const saved = await getSettings(handle.db);
    const merged = await withOfficialCheckoutRates(handle.db, saved, NOW);
    expect(merged.checkoutRates.fxRates).toEqual([{ currency: "EUR", rate: "50" }, { currency: "HUF", rate: "0.130501" }, { currency: "USD", rate: "44.8204" }]);
    expect((await getSettings(handle.db)).checkoutRates.fxRates).toEqual([{ currency: "EUR", rate: "50" }]);
    // Без офіційних курсів — той самий об'єкт (жодної зміни поведінки).
    await handle.db.delete(fxRates);
    expect(await withOfficialCheckoutRates(handle.db, saved, NOW)).toBe(saved);
  });
});

// --- розрахунок ---------------------------------------------------------------------------------------------------

function fakeCarrier() {
  const calls: RateRequest[] = [];
  const adapter = {
    code: "fake_post", displayName: "Fake Post", mode: "test",
    capabilities: { rates: true, availability: false, createShipment: false, updateShipment: false, cancelShipment: false, documents: false, tracking: false, returns: false, findByReference: false, referenceLookupAuthoritative: false, documentKinds: [] },
    quoteRates: async (req: RateRequest) => {
      calls.push(req);
      return [{ serviceCode: "standard", serviceName: "Standard", price: { amount: "958.71", currency: "UAH" }, minDeliveryDays: null, maxDeliveryDays: null }];
    },
  } as unknown as CarrierAdapter;
  return { calls, registry: createCarrierRegistry([adapter], "fake_post") };
}
const ctx = (registry: ReturnType<typeof fakeCarrier>["registry"], mode: "production" | "demo" = "production"): ServiceContext => ({
  mode, db: handle.db, actor: OWNER, carriers: registry, shopify: new DemoShopifyGateway(), now: () => NOW,
});
const INPUT = { countryCode: "DE", city: "Berlin", postalCode: "10115", weightGrams: 800, value: "60.00", currency: "EUR" };

describe("calculation with an empty owner table", () => {
  it("preview: before — no_fx_rate and the carrier is not asked; with an NBU rate — priced; a manual rate still wins", async () => {
    const c = fakeCarrier();
    expect(await previewCheckoutRates(ctx(c.registry), INPUT)).toMatchObject({ reason: "no_fx_rate", quotes: [] });
    expect(c.calls).toHaveLength(0);
    await seedNbu();
    const r = await previewCheckoutRates(ctx(c.registry), INPUT);
    expect(r.reason).toBeNull();
    // 958.71 UAH ÷ 47.9354 = 20.00004… → 20.01 (округлення вгору — не занижуємо).
    expect(r.quotes[0]).toMatchObject({ convertedPrice: { amount: "20.01", currency: "EUR" }, failure: null });
    await setCheckout({ fxRates: [{ currency: "EUR", rate: "50" }] });
    expect((await previewCheckoutRates(ctx(c.registry), INPUT)).quotes[0]).toMatchObject({ convertedPrice: { amount: "19.18", currency: "EUR" } });
    // У демо офіційних курсів немає — поведінка не змінюється.
    await setCheckout({ fxRates: [] });
    expect(await previewCheckoutRates(ctx(c.registry, "demo"), INPUT)).toMatchObject({ reason: "no_fx_rate" });
  });

  it("Checkout callback: enabled + NBU rate → a price; a new official rate changes the price (cache key); no rate → no tariff", async () => {
    await seedNbu();
    await setCheckout({ enabled: true, markupPercent: 0, markupFixed: "0.00", rounding: "none" });
    const c = fakeCarrier();
    const parsed = parseRateRequest({
      rate: {
        origin: { country: "UA", postal_code: "01001", city: "Kyiv", province: null },
        destination: { country: "DE", postal_code: "10115", city: "Berlin", province: null },
        items: [{ name: "Item", sku: "S", quantity: 1, grams: 500, price: 6000, vendor: "x", requires_shipping: true, taxable: true, product_id: 1, variant_id: 1 }],
        currency: "EUR",
        order_totals: { subtotal_price: 6000, total_price: 6000, discount_amount: 0 },
      },
    });
    if (!parsed.ok) throw new Error(parsed.issues.join(", "));
    const deps = { db: handle.db, carriers: c.registry, now: () => NOW };
    const first = await computeCheckoutRates(deps, parsed.request);
    expect(first.body.rates.map((r) => [r.total_price, r.currency])).toEqual([["2001", "EUR"]]);
    await handle.db.delete(fxRates);
    await handle.db.insert(fxRates).values([nbu("EUR", "40.0000")]);
    expect((await computeCheckoutRates(deps, parsed.request)).body.rates.map((r) => r.total_price)).toEqual(["2397"]);
    // Курсів немає зовсім → як і раніше, тарифів немає (ціна не вигадується).
    await handle.db.delete(fxRates);
    expect((await computeCheckoutRates(deps, parsed.request)).body.rates).toEqual([]);
  });
});

describe("Nova Post calculation: declared value in the sender-country currency", () => {
  const CALC = { services: [{ cost: 100, serviceName: "standard" }] };
  function setup(over: { manual?: Array<{ currency: string; rate: string }>; official?: () => Promise<Array<{ currency: string; rate: string }>> }) {
    const bodies: Array<Record<string, unknown>> = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (new URL(url).pathname.endsWith("/clients/authorization")) return new Response(JSON.stringify({ jwt: "h.e30.s" }), { status: 200 });
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify(CALC), { status: 200, headers: { "content-type": "application/json" } });
    });
    const s: NovaPostAdapterSettings = {
      novaPost: { payerType: "Sender", payerContractNumber: "", deliveryType: "", tariffCurrency: "UAH" },
      customs: { incoterm: "DDP", exportReason: "sale", invoiceType: "commercial" },
      shipper: { carrierBranch: "32521/1" },
      checkoutRates: { fxRates: over.manual ?? [] },
    };
    const official = over.official ? vi.fn(over.official) : undefined;
    const adapter = new NovaPostAdapter({
      client: new NovaPostClient({ apiKey: "k", baseUrl: "https://api.example.test/v.1.0", fetch: fetch as never }),
      settings: async () => s, allowShipmentCreation: false, now: () => NOW, ...(official ? { officialRates: official } : {}),
    });
    return { adapter, bodies, fetch, official };
  }
  const req = (currency = "EUR"): RateRequest => ({
    origin: { countryCode: "UA", city: "Kyiv", postalCode: "01001", province: null, address1: "", address2: null },
    destination: { countryCode: "DE", city: "Berlin", postalCode: "10115", province: null, address1: "", address2: null },
    parcels: [{ packageCode: "m", lengthCm: 40, widthCm: 24, heightCm: 21, actualWeightGrams: 900, volumetricWeightGrams: 4000, chargeableWeightGrams: 4000 }],
    declaredValue: { amount: "60.00", currency }, currency,
  }) as unknown as RateRequest;
  const insurance = (b: Record<string, unknown>) => (b.parcels as Array<{ insuranceCost: number }>)[0]!.insuranceCost;

  it("official rate only when the owner has none; UAH needs no rate; reading fails → unavailable without a request", async () => {
    const a = setup({ official: async () => [{ currency: "EUR", rate: "47.9354" }] });
    await a.adapter.quoteRates(req()).catch(() => undefined);
    expect(insurance(a.bodies[0]!)).toBe(2876.13);
    const b = setup({ manual: [{ currency: "EUR", rate: "50" }], official: async () => [{ currency: "EUR", rate: "47.9354" }] });
    await b.adapter.quoteRates(req()).catch(() => undefined);
    expect(insurance(b.bodies[0]!)).toBe(3000);
    expect(b.official).not.toHaveBeenCalled();
    await b.adapter.quoteRates(req("UAH")).catch(() => undefined);
    expect(insurance(b.bodies[1]!)).toBe(60);
    expect(b.official).not.toHaveBeenCalled();
    const c = setup({ official: async () => [] });
    await expect(c.adapter.quoteRates(req())).rejects.toMatchObject({ kind: "not_configured" });
    expect(c.fetch).not.toHaveBeenCalled();
    const d = setup({ official: async () => { throw new Error("db"); } });
    const e = await d.adapter.quoteRates(req()).then(() => null, (x: unknown) => x);
    expect(e).toBeInstanceOf(CarrierError);
    expect((e as CarrierError).kind).toBe("unavailable");
    expect(d.fetch).not.toHaveBeenCalled();
  });

  it("the official string always fits convertMoney (a longer fraction would silently give «no rate»)", async () => {
    await seedNbu();
    const rows = await loadOfficialRates(handle.db, { base: "UAH", date: TODAY });
    expect(convertMoney({ amount: "60.00", currency: "EUR" }, "UAH", rows)).toEqual({ amount: "2876.13", currency: "UAH" });
    expect(convertMoney({ amount: "1000.00", currency: "HUF" }, "UAH", rows)).toEqual({ amount: "130.51", currency: "UAH" });
    expect(convertMoney({ amount: "60.00", currency: "EUR" }, "UAH", [{ currency: "EUR", rate: "47.9354000000" }])).toBeNull();
  });
});

describe("who pays customs in the calculation — the same decision as in the waybill", () => {
  /** Дані про мито в запиті розрахунку; null — інвойсу немає, тобто ціна без мита (його платить одержувач). */
  async function invoiceSent(country: string, value = "60.00"): Promise<Record<string, unknown> | null> {
    const bodies: Array<{ invoice?: Record<string, unknown> }> = [];
    const adapter = new NovaPostAdapter({
      client: new NovaPostClient({
        apiKey: "k",
        baseUrl: "https://api.example.test/v.1.0",
        fetch: (async (url: string, init?: RequestInit) => {
          if (new URL(url).pathname.endsWith("/clients/authorization")) return new Response(JSON.stringify({ jwt: "h.e30.s" }), { status: 200 });
          bodies.push(JSON.parse(String(init?.body)) as { invoice?: Record<string, unknown> });
          return new Response(JSON.stringify({ services: [{ cost: 100, serviceName: "standard" }] }), { status: 200, headers: { "content-type": "application/json" } });
        }) as never,
      }),
      settings: () => getSettings(handle.db),
      allowShipmentCreation: false,
      now: () => NOW,
    });
    const registry = createCarrierRegistry([adapter], adapter.code);
    await previewCheckoutRates(ctx(registry), { countryCode: country, city: "City", postalCode: "10115", weightGrams: 800, value, currency: "EUR" });
    expect(bodies).toHaveLength(1);
    const invoice = bodies[0]!.invoice;
    return invoice ? { incoterm: invoice.incoterm, payerFeesCustoms: invoice.payerFeesCustoms, exportReason: invoice.exportReason } : null;
  }
  const setIncoterm = async (incoterm: "DDP" | "DAP") => {
    const { version } = await currentCustoms();
    const r = await updateSetting(handle.db, OWNER, "customs", { ...DEFAULT_SETTINGS.customs, incoterm }, version);
    if (!r.ok) throw new Error(JSON.stringify(r.fieldErrors));
  };
  const currentCustoms = async () => ({ version: (await handle.db.select().from(settings)).find((r) => r.key === "customs")?.version ?? 0 });

  it("the directory decides: allowed → DDP + Sender, not allowed or above the limit → no duty in the price, unknown country → no field", async () => {
    await setIncoterm("DDP");
    await setCheckout({ fxRates: [{ currency: "EUR", rate: "48" }] });
    await handle.db.insert(fxRates).values([nbu("EUR", "48"), nbu("GBP", "56")]);
    const at = NOW.toISOString();
    const countries = {
      DE: { status: "ok", active: true, min: null, max: "150.00", at },
      HU: { status: "ok", active: false, min: null, max: null, at },
      GB: { status: "ok", active: true, min: null, max: "135.00", at },
      CA: { status: "no_setting", at },
    };
    await writeAppState(handle.db, { key: "state.nova_post_customs_fees", format: 1, shop: null }, { endpoint: "ua", countries }, { now: NOW, actorId: SYSTEM_ACTOR.id });

    expect(await invoiceSent("DE")).toEqual({ incoterm: "DDP", payerFeesCustoms: "Sender", exportReason: "Selling" });
    expect(await invoiceSent("DE", "150.01")).toBeNull();
    expect(await invoiceSent("HU")).toBeNull();
    // 157.50 EUR × 48 ÷ 56 = 135.00 GBP — рівно межа; на цент більше — вже вище за неї.
    expect(await invoiceSent("GB", "157.50")).toMatchObject({ incoterm: "DDP", payerFeesCustoms: "Sender" });
    expect(await invoiceSent("GB", "157.51")).toBeNull();
    // Довідник країни не знає: умова власника, а поле не надсилається.
    expect(await invoiceSent("CA")).toEqual({ incoterm: "DDP", payerFeesCustoms: undefined, exportReason: "Selling" });
    // DAP власника не змінюється на DDP.
    await setIncoterm("DAP");
    expect(await invoiceSent("DE")).toBeNull();
  });
});
