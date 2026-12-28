/**
 * Вагу єдиної позиції дає зважена посилка — чисті функції: перевірка даних (validateOrder), друкований інвойс
 * (buildCommercialInvoice / withSentCustomsData) і підказка ваги на екрані пакування (parcel-form). Дані вигадані.
 */
import { describe, expect, it } from "vitest";
import { allocateItemWeights, ceilTo10Grams } from "~/integrations/carriers/nova-post/mapping";
import {
  buildCommercialInvoice,
  parcelWeightPerUnit,
  toCustomsDeclaration,
  toCustomsItems,
  withSentCustomsData,
  type InvoiceItemInput,
  type SentCustomsData,
} from "~/modules/customs/invoice";
import {
  goodsWithoutBoxGrams,
  initialParcelForm,
  parcelPrefillMarkers,
  prefillForBox,
  reduceParcelForm,
  resolveParcelForm,
  type ParcelFormEnv,
  type ParcelFormState,
} from "~/modules/packing/parcel-form";
import { DEFAULT_SETTINGS } from "~/modules/settings/schema";
import {
  DEFAULT_COUNTRY_RULES,
  buildCountryRuleMap,
  isKnownWeight,
  lineWeighedAsParcel,
  validateOrder,
  type LineItemInput,
  type OrderValidationInput,
} from "~/modules/validation";

const RULES = buildCountryRuleMap(DEFAULT_COUNTRY_RULES);

const line = (n: number, weightGrams: number | null, over: Partial<LineItemInput> = {}): LineItemInput => ({
  lineItemId: `li-${n}`,
  title: `Demo item ${n}`,
  quantity: 1,
  unitPrice: "24.90",
  variant: { variantId: `var-${n}`, sku: `TEST-${n}`, weightGrams, hsCode: "8714.10", countryOfOrigin: "UA", customsDescription: "Scooter part" },
  ...over,
});

const order = (items: LineItemInput[], parcelWeightGrams?: number | null): OrderValidationInput => ({
  orderId: "order-1",
  email: "buyer@example.com",
  contactPhone: "+4915123456789",
  shipping: {
    firstName: "Max",
    lastName: "Mustermann",
    company: null,
    address1: "Musterstraße 1",
    address2: null,
    city: "Berlin",
    province: null,
    postalCode: "10115",
    countryCode: "DE",
    phone: "+4915123456789",
  },
  items,
  ...(parcelWeightGrams === undefined ? {} : { parcelWeightGrams }),
});
const check = (items: LineItemInput[], parcelWeightGrams?: number | null) => {
  const r = validateOrder(order(items, parcelWeightGrams), RULES);
  return { codes: r.issues.map((i) => `${i.code}:${i.field}`), blocking: r.blocking };
};
const missing = (n: number) => `PRODUCT_WEIGHT_MISSING:variant.var-${n}.weightGrams`;

describe("validateOrder: the weighed parcel gives the weight of its only line", () => {
  it("one line without a product weight: ready with a weighed parcel, blocked without it", () => {
    expect(check([line(1, null)], 850)).toEqual({ codes: [], blocking: false });
    expect(check([line(1, null, { quantity: 3 })], 850)).toEqual({ codes: [], blocking: false });
    for (const weight of [undefined, null, 0, -5, Number.NaN]) {
      expect(check([line(1, null)], weight), String(weight)).toEqual({ codes: [missing(1)], blocking: true });
    }
  });

  it("two lines: the missing weight of one of them still blocks — nobody knows how the parcel weight splits", () => {
    expect(check([line(1, null), line(2, 120)], 850)).toEqual({ codes: [missing(1)], blocking: true });
    expect(check([line(1, null), line(2, null)], 850)).toEqual({ codes: [missing(1), missing(2)], blocking: true });
    // Той самий товар двома рядками — це теж дві позиції в накладній.
    const sameVariant = [line(1, null), { ...line(1, null), lineItemId: "li-1b" }];
    expect(check(sameVariant, 850).blocking).toBe(true);
  });

  it("only the weight is replaced: other customs data stays required", () => {
    const item = line(1, null);
    const r = check([{ ...item, variant: { ...item.variant!, hsCode: null, countryOfOrigin: null } }], 850);
    expect(r).toEqual({ codes: ["PRODUCT_HS_CODE_MISSING:variant.var-1.hsCode", "PRODUCT_ORIGIN_MISSING:variant.var-1.countryOfOrigin"], blocking: true });
    expect(check([{ ...item, variant: null }], 850).blocking).toBe(true);
  });

  it("the rule itself", () => {
    expect([1, 0.5, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, null, undefined].map((g) => isKnownWeight(g))).toEqual([true, true, false, false, false, false, false, false]);
    expect(lineWeighedAsParcel([{}], 850)).toBe(true);
    for (const [items, grams] of [[[], 850], [[{}, {}], 850], [[{}], null], [[{}], 0]] as const) expect(lineWeighedAsParcel(items, grams)).toBe(false);
  });
});

describe("the printed invoice of a weighed single-line parcel", () => {
  const settings = {
    shipper: { ...DEFAULT_SETTINGS.shipper, companyName: "Test Shop LLC", contactName: "Test Manager" },
    customs: { ...DEFAULT_SETTINGS.customs, incoterm: "DAP" as const },
  };
  const item = (n: number, weightGrams: number | null, quantity = 1): InvoiceItemInput => ({
    title: `Demo item ${n}`,
    sku: `TEST-${n}`,
    quantity,
    unitPrice: "20.00",
    currency: "EUR",
    variant: { sku: `TEST-${n}`, weightGrams, hsCode: "8714100000", countryOfOrigin: "UA", customsDescription: "Scooter part", material: "Steel" },
  });
  const invoice = (items: InvoiceItemInput[], parcelWeightGrams: number | null) =>
    buildCommercialInvoice({
      order: {
        orderNumber: "#1042",
        currency: "EUR",
        shippingPaid: "0",
        email: null,
        shipFirstName: "Max",
        shipLastName: "Mustermann",
        shipCompany: null,
        shipAddress1: null,
        shipAddress2: null,
        shipCity: null,
        shipProvince: null,
        shipPostalCode: null,
        shipCountryCode: "DE",
        shipPhone: null,
        parcelWeightGrams,
      },
      items,
      settings,
      issuedAt: new Date("2026-12-28T10:00:00Z"),
    });
  const weights = (i: ReturnType<typeof invoice>) => [i.lines.map((l) => [l.unitWeightGrams, l.lineWeightGrams]), i.totalWeightGrams, i.weightIncludesPackaging ?? false];
  const missingWeights = (i: ReturnType<typeof invoice>) => i.missing.filter((m) => m.field === "weight");
  /** Знімок запиту, з яким створено накладну (shipments.request_snapshot). */
  const snapshot = (i: ReturnType<typeof invoice>, parcel: number, parcelWeightSource: "manual" | "computed"): SentCustomsData => ({
    customs: toCustomsDeclaration(i),
    customsItems: toCustomsItems(i),
    parcels: [{ actualWeightGrams: parcel }],
    parcelWeightSource,
  });

  it("shows the parcel weight instead of an empty cell or 0, and does not call it a net weight", () => {
    const one = invoice([item(1, null)], 850);
    expect(weights(one)).toEqual([[[850, 850]], 850, true]);
    expect(missingWeights(one)).toEqual([]);
    // Кілька одиниць: вага позиції — рівно вага посилки, хоч на три вона й не ділиться.
    const three = invoice([item(1, null, 3)], 1000);
    expect(weights(three)).toEqual([[[333, 1000]], 1000, true]);
    // Дуже легкі товари: ніколи не 0.
    expect(weights(invoice([item(1, null, 5)], 2))).toEqual([[[1, 2]], 2, true]);
  });

  it("a known product weight stays; without weighing or with two lines the gap is named", () => {
    expect(weights(invoice([item(1, 300, 2)], 850))).toEqual([[[300, 600]], 600, false]);
    const unweighed = invoice([item(1, null)], null);
    expect(weights(unweighed)).toEqual([[[null, null]], 0, false]);
    expect(missingWeights(unweighed)).toEqual([{ position: 1, field: "weight" }]);
    const two = invoice([item(1, null), item(2, 120)], 850);
    expect(weights(two)).toEqual([[[null, null], [120, 120]], 120, false]);
    expect(missingWeights(two)).toEqual([{ position: 1, field: "weight" }]);
  });

  it("a fully refunded second line does not count: the parcel holds one line", () => {
    const refunded = { ...item(2, null), currentQuantity: 0 };
    expect(weights(invoice([item(1, null), refunded], 850))).toEqual([[[850, 850]], 850, true]);
  });

  it("carrier request: the customs line gets the whole parcel weight (sum of the goods = weight of the parcel)", () => {
    for (const [parcel, quantity] of [[850, 1], [1000, 3], [1001, 2], [2, 5]] as const) {
      const [customsItem] = toCustomsItems(invoice([item(1, null, quantity)], parcel));
      expect(customsItem!.weightGrams).toBe(parcelWeightPerUnit(parcel, quantity));
      expect(customsItem!.weightGrams).toBeGreaterThan(0);
      const total = ceilTo10Grams(parcel);
      expect(allocateItemWeights(total, [customsItem!.weightGrams * quantity])).toEqual([total]);
    }
  });

  it("after the waybill the sent weight is printed, even when the order was weighed again later", () => {
    const sent = invoice([item(1, null, 3)], 1000);
    const later = invoice([item(1, null, 3)], 1400);
    const printed = withSentCustomsData(later, snapshot(sent, 1000, "manual"));
    expect(weights(printed)).toEqual([[[333, 1000]], 1000, true]);
    // Вага товару була відома, посилку теж зважили: у інвойсі — вага товарів (нетто), як її надіслано.
    const known = invoice([item(1, 300, 2)], 850);
    const net = withSentCustomsData(known, snapshot(known, 850, "manual"));
    expect(weights(net)).toEqual([[[300, 600]], 600, false]);
    // Накладна з вагою товару; потім вагу товару прибрали, а посилку зважили — друкується надіслане, без «брутто».
    const now = invoice([item(1, null, 2)], 850);
    const old = withSentCustomsData(now, snapshot(known, 700, "computed"));
    expect(weights(old)).toEqual([[[300, 600]], 600, false]);
    // Вагу посилки розраховано (коробка 0 г), тож вона дорівнює вазі товарів: це вага нетто, посилку не зважували.
    expect(weights(withSentCustomsData(known, snapshot(known, 600, "computed")))).toEqual([[[300, 600]], 600, false]);
  });
});

describe("packing form: a box whose own weight is unknown", () => {
  const env: ParcelFormEnv = {
    boxes: [
      { id: "known", innerDimsMm: [200, 150, 80], tareWeightGrams: 120 },
      { id: "unknown", innerDimsMm: [400, 300, 200], tareWeightGrams: null },
      { id: "zero", innerDimsMm: null, tareWeightGrams: 0 },
    ],
    goodsWeightGrams: 210,
    defaultTareGrams: 100,
  };
  const submittedWeight = (s: ParcelFormState) =>
    resolveParcelForm({ weightGrams: s.weight, lengthMm: s.dims[0], widthMm: s.dims[1], heightMm: s.dims[2], ...parcelPrefillMarkers(env, s) }).weightGrams;

  it("no estimate (it would count the box as 0 g): the field stays empty and the hint names the weight of the items", () => {
    expect(prefillForBox(env, "unknown")).toEqual({ weightGrams: null, dimsMm: [400, 300, 200] });
    expect(goodsWithoutBoxGrams(env, "unknown")).toBe(210);
    const state = initialParcelForm(env, { boxId: "unknown", weightGrams: null, dimsMm: null });
    expect(state).toMatchObject({ weight: "", weightManual: false });
    // Не зважили — вага не збережеться (порожнє поле); зважену вагу збережено як введено.
    expect(submittedWeight(state)).toBe("");
    expect(submittedWeight(reduceParcelForm(env, state, { type: "weight", value: "640" }))).toBe("640");
  });

  it("changing from a weighed box type clears the estimate; a known box weight (0 g too) gives it back", () => {
    const start = initialParcelForm(env, { boxId: "known", weightGrams: null, dimsMm: null });
    expect(start.weight).toBe("330");
    const moved = reduceParcelForm(env, start, { type: "box", boxId: "unknown" });
    expect(moved.weight).toBe("");
    expect(reduceParcelForm(env, moved, { type: "box", boxId: "zero" }).weight).toBe("210");
    expect([goodsWithoutBoxGrams(env, "known"), goodsWithoutBoxGrams(env, "zero"), goodsWithoutBoxGrams(env, null)]).toEqual([null, null, null]);
    expect(goodsWithoutBoxGrams({ ...env, goodsWeightGrams: 0 }, "unknown")).toBeNull();
  });
});
