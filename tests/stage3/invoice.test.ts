/** Етап 3: комерційний інвойс / митні позиції (чистий модуль, без вигадування даних). */
import { describe, expect, it } from "vitest";
import {
  buildCommercialInvoice,
  gtinOf,
  invoiceNumberFor,
  kyivDate,
  materialLocalOf,
  shopifyVariantNumber,
  toCustomsDeclaration,
  toCustomsItems,
  transactionUnitValues,
  withSentCustomsData,
} from "~/modules/customs/invoice";
import { DEFAULT_SETTINGS } from "~/modules/settings/schema";

const order = {
  orderNumber: "#1042",
  currency: "EUR",
  shippingPaid: "12.50",
  email: "buyer@example.com",
  shipFirstName: "Anna",
  shipLastName: "Test",
  shipCompany: null,
  shipAddress1: "Hauptstr. 1",
  shipAddress2: null,
  shipCity: "Berlin",
  shipProvince: null,
  shipPostalCode: "10115",
  shipCountryCode: "DE",
  shipPhone: "+4915112345678",
};

const settings = {
  shipper: { ...DEFAULT_SETTINGS.shipper, companyName: "ONE TUNNE", contactName: "Owner", taxId: "12345678", eori: "UA123456", ioss: "IM1234567890" },
  customs: { ...DEFAULT_SETTINGS.customs, incoterm: "DAP" as const, exportReason: "sale" as const, invoiceType: "commercial" as const, recipientRegistrationAddress: "none" as const, recipientRegistrationAddressConfirmed: false },
};

describe("commercial invoice", () => {
  it("builds lines, totals and customs declaration with exact money", () => {
    const inv = buildCommercialInvoice({
      order,
      settings,
      issuedAt: new Date("2026-11-25T23:30:00Z"), // у Києві вже 26.11
      items: [
        {
          title: "Scooter mirror",
          sku: "M-1",
          quantity: 3,
          unitPrice: "19.99",
          currency: "EUR",
          variant: { sku: "M-1", weightGrams: 120, hsCode: "8714.10", countryOfOrigin: "ua", customsDescription: "Scooter mirror", customsDescriptionLocal: "Дзеркало для самоката", material: "Plastic" },
        },
        {
          title: "Phone holder",
          sku: null,
          quantity: 1,
          unitPrice: "0.10",
          currency: "EUR",
          variant: { sku: null, weightGrams: null, hsCode: null, countryOfOrigin: null, customsDescription: null },
        },
      ],
    });
    expect(inv.number).toBe("INV-1042");
    expect(inv.date).toBe("2026-11-26");
    expect(inv.goodsTotal).toBe("60.07");
    expect(inv.shippingCharge).toBe("12.50");
    expect(inv.total).toBe("72.57");
    expect(inv.totalWeightGrams).toBe(360);
    expect(inv.lines[0]).toMatchObject({ hsCode: "871410", countryOfOrigin: "UA", lineValue: "59.97", lineWeightGrams: 360 });
    expect(inv.seller).toMatchObject({ taxId: "12345678", eori: "UA123456", ioss: "IM1234567890" });
    expect(inv.buyer.ioss).toBeNull();
    // Відсутні дані не вигадуються — позначаються.
    expect(inv.missing).toEqual([
      { position: 2, field: "hsCode" },
      { position: 2, field: "countryOfOrigin" },
      { position: 2, field: "customsDescription" },
      { position: 2, field: "weight" },
    ]);
    expect(toCustomsDeclaration(inv)).toEqual({
      invoiceNumber: "INV-1042",
      invoiceDate: "2026-11-26",
      invoiceType: "commercial",
      incoterm: "DAP",
      exportReason: "sale",
      totalValue: { amount: "60.07", currency: "EUR" },
    });
    const items = toCustomsItems(inv);
    expect(items[0]).toMatchObject({ description: "Scooter mirror", descriptionLocal: "Дзеркало для самоката", weightGrams: 120, quantity: 3, material: "Plastic" });
    expect(items[1]).toMatchObject({ hsCode: "", countryOfOrigin: "", weightGrams: 0 });
  });

  it("material in Ukrainian: only exact pairs from accepted waybills; anything else stays without a translation", () => {
    expect(materialLocalOf("Steel")).toBe("сталь");
    expect(materialLocalOf(" plastic,  Metal, rubber ")).toBe("пластик, метал, гума");
    for (const m of ["Stainless steel", "plastic", "сталь", "", null]) expect(materialLocalOf(m), String(m)).toBeNull();
  });

  it("helpers", () => {
    expect(invoiceNumberFor("#10 42/Б")).toBe("INV-1042");
    expect(kyivDate(new Date("2026-06-30T21:30:00Z"))).toBe("2026-07-01");
  });

  it("declares the transaction value after discounts (order subtotal), not the pre-discount price", () => {
    const variant = { sku: "B-1", weightGrams: 250, hsCode: "420292", countryOfOrigin: "UA", customsDescription: "Textile bag" };
    // €160 товарів зі знижкою 20 % → клієнт сплатив €128 (subtotalPriceSet).
    const inv = buildCommercialInvoice({
      order: { ...order, subtotal: "128.00" },
      settings,
      issuedAt: new Date("2026-11-25T10:00:00Z"),
      items: [
        { title: "Bag", sku: "B-1", quantity: 2, unitPrice: "50.00", currency: "EUR", variant },
        { title: "Light", sku: "L-1", quantity: 1, unitPrice: "60.00", currency: "EUR", variant: { ...variant, sku: "L-1" } },
      ],
    });
    expect(inv.lines.map((l) => [l.unitValue, l.lineValue])).toEqual([
      ["40.00", "80.00"],
      ["48.00", "48.00"],
    ]);
    expect(inv.goodsTotal).toBe("128.00");
    expect(toCustomsDeclaration(inv).totalValue).toEqual({ amount: "128.00", currency: "EUR" });
    expect(toCustomsItems(inv)[0]!.unitValue).toEqual({ amount: "40.00", currency: "EUR" });
    // Без знижки (subtotal = сума позицій) або без subtotal — ціни без змін.
    const plain = buildCommercialInvoice({ order: { ...order, subtotal: "60.07" }, settings, issuedAt: new Date(), items: [
      { title: "Mirror", sku: null, quantity: 3, unitPrice: "19.99", currency: "EUR", variant },
      { title: "Holder", sku: null, quantity: 1, unitPrice: "0.10", currency: "EUR", variant },
    ] });
    expect(plain.goodsTotal).toBe("60.07");
  });

  it("allocates an uneven discount exactly (largest remainder) and rounds unit values to cents", () => {
    // Σ = 3 × 10.00 + 1 × 5.00 = 35.00; сплачено 25.00 → знижка 10.00 (8.57 + 1.43).
    expect(transactionUnitValues([{ unitPrice: "10.00", quantity: 3 }, { unitPrice: "5.00", quantity: 1 }], "25.00")).toEqual(["7.14", "3.57"]);
    expect(transactionUnitValues([{ unitPrice: "10.00", quantity: 1 }], null)).toEqual(["10.00"]);
    expect(transactionUnitValues([{ unitPrice: "10.00", quantity: 1 }], "12.00")).toEqual(["10.00"]); // subtotal більший — не знижка
    expect(transactionUnitValues([{ unitPrice: "10.00", quantity: 1 }], "0.00")).toEqual(["0.00"]); // 100 % знижка
    const three = transactionUnitValues([{ unitPrice: "1.00", quantity: 1 }, { unitPrice: "1.00", quantity: 1 }, { unitPrice: "1.00", quantity: 1 }], "2.00");
    expect(three.reduce((a, v) => a + Math.round(Number(v) * 100), 0)).toBe(200);
  });

  it("print copy follows the data sent to the carrier (date, incoterm, HS, values)", () => {
    const items = [
      {
        title: "Scooter mirror",
        sku: "M-1",
        quantity: 2,
        unitPrice: "19.99",
        currency: "EUR",
        variant: { sku: "M-1", weightGrams: 120, hsCode: "871410", countryOfOrigin: "UA", customsDescription: "Scooter mirror" },
      },
    ];
    const current = buildCommercialInvoice({ order, items, settings: { ...settings, customs: { ...settings.customs, incoterm: "DDP" as const } }, issuedAt: new Date("2026-11-25T10:00:00Z") });
    const sentInvoice = buildCommercialInvoice({ order, items, settings, issuedAt: new Date("2026-11-27T10:00:00Z") });
    const sent = { customs: toCustomsDeclaration(sentInvoice), customsItems: toCustomsItems(sentInvoice).map((i) => ({ ...i, hsCode: "87141000" })) };
    const printed = withSentCustomsData(current, sent);
    expect(printed.date).toBe("2026-11-27");
    expect(printed.incoterm).toBe("DAP");
    expect(printed.lines[0]).toMatchObject({ hsCode: "87141000", unitValue: "19.99", lineValue: "39.98", title: "Scooter mirror" });
    expect(printed.goodsTotal).toBe("39.98");
    expect(printed.total).toBe("52.48");
    // Немає знімка (накладної ще немає / старий формат) — поточні дані.
    expect(withSentCustomsData(current, null)).toBe(current);
    expect(withSentCustomsData(current, { customs: null })).toBe(current);
  });

  it("EU customs product identifiers (from 1 Nov 2026): SKU → Shopify variant number → none; GTIN only when valid", () => {
    const base = { quantity: 1, unitPrice: "10.00", currency: "EUR" };
    const variant = { weightGrams: 100, hsCode: "61091000", countryOfOrigin: "UA", customsDescription: "T-shirt" };
    const inv = buildCommercialInvoice({
      order,
      settings,
      issuedAt: new Date("2026-12-17T10:00:00Z"),
      items: [
        // SKU варіанта має пріоритет; коректний EAN-13 → GTIN.
        { ...base, title: "A", sku: "LINE-A", variant: { ...variant, sku: "VAR-A", barcode: " 4006381333931 ", shopifyVariantId: "gid://shopify/ProductVariant/111" } },
        // Без SKU варіанта — SKU позиції; штрихкод із неправильною контрольною цифрою → без GTIN.
        { ...base, title: "B", sku: "LINE-B", variant: { ...variant, sku: null, barcode: "4006381333932", shopifyVariantId: "gid://shopify/ProductVariant/222" } },
        // Без SKU взагалі — номер варіанта Shopify (його теж призначає магазин); внутрішній код складу — не GTIN.
        { ...base, title: "C", sku: null, variant: { ...variant, sku: "  ", barcode: "BOX-17", shopifyVariantId: "gid://shopify/ProductVariant/44556677889900" } },
        // Нічого немає (позиція без варіанта) — null, перевізник для ЄС відмовить до запиту.
        { ...base, title: "D", sku: null, variant: null },
      ],
    });
    expect(inv.lines.map((l) => [l.productId, l.productIdSource, l.gtin])).toEqual([
      ["VAR-A", "sku", "4006381333931"],
      ["LINE-B", "sku", null],
      ["44556677889900", "shopify_variant", null],
      [null, null, null],
    ]);
    // Номер виробника (NS-PID) не вигадується: без підтвердження власника «товари виробляємо самі» — null.
    expect(toCustomsItems(inv).map((i) => [i.merchantProductId, i.manufacturerProductId, i.gtin])).toEqual([
      ["VAR-A", null, "4006381333931"],
      ["LINE-B", null, null],
      ["44556677889900", null, null],
      [null, null, null],
    ]);
    const confirmed = buildCommercialInvoice({
      order,
      settings: { ...settings, customs: { ...settings.customs, manufacturerConfirmed: true } },
      issuedAt: new Date("2026-12-17T10:00:00Z"),
      items: [{ ...base, title: "A", sku: "LINE-A", variant: { ...variant, sku: "VAR-A", shopifyVariantId: "gid://shopify/ProductVariant/111" } }],
    });
    expect(toCustomsItems(confirmed).map((i) => [i.merchantProductId, i.manufacturerProductId])).toEqual([["VAR-A", "VAR-A"]]);
  });

  it("GTIN check digit (GS1) and Shopify variant number helpers", () => {
    // Вигадані/навчальні коди з правильною контрольною цифрою: EAN-13, UPC-A (12), EAN-8, GTIN-14.
    for (const valid of ["4006381333931", "036000291452", "73513537", "04006381333931", "9780747558194"]) expect(gtinOf(valid)).toBe(valid);
    for (const invalid of ["4006381333932", "036000291453", "73513536", "12345", "400638133393A", "0000000000000", "", null, undefined, "978-0747558194"]) {
      expect(gtinOf(invalid)).toBeNull();
    }
    expect(shopifyVariantNumber("gid://shopify/ProductVariant/44556677889900")).toBe("44556677889900");
    expect(shopifyVariantNumber("44556677889900")).toBe("44556677889900");
    expect(shopifyVariantNumber("gid://shopify/Product/1")).toBeNull();
    expect(shopifyVariantNumber(null)).toBeNull();
  });

  it("print copy keeps the identifiers that were sent; old snapshots without them use the current product data", () => {
    const items = [
      {
        title: "Scooter mirror",
        sku: null,
        quantity: 1,
        unitPrice: "19.99",
        currency: "EUR",
        variant: { sku: null, weightGrams: 120, hsCode: "871410", countryOfOrigin: "UA", customsDescription: "Scooter mirror", barcode: "4006381333931", shopifyVariantId: "gid://shopify/ProductVariant/5" },
      },
    ];
    const current = buildCommercialInvoice({ order, items, settings, issuedAt: new Date("2026-12-17T10:00:00Z") });
    const sentItems = toCustomsItems(current).map((i) => ({ ...i, merchantProductId: "OLD-SKU", manufacturerProductId: "OLD-SKU", sku: "OLD-SKU", gtin: null }));
    const printed = withSentCustomsData(current, { customs: toCustomsDeclaration(current), customsItems: sentItems });
    expect(printed.lines[0]).toMatchObject({ productId: "OLD-SKU", productIdSource: "sku", gtin: null });
    // Знімок до цієї зміни — без ключів ідентифікаторів.
    const legacy = toCustomsItems(current).map(({ merchantProductId: _m, manufacturerProductId: _n, gtin: _g, ...rest }) => rest);
    const fromLegacy = withSentCustomsData(current, { customs: toCustomsDeclaration(current), customsItems: legacy });
    expect(fromLegacy.lines[0]).toMatchObject({ productId: "5", productIdSource: "shopify_variant", gtin: "4006381333931" });
  });
});
