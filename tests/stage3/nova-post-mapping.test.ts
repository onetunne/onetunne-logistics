import { describe, expect, it } from "vitest";
import {
  allocateItemWeights,
  amountToMinor,
  buildCreateShipmentBody,
  buildPrintQuery,
  buildTrackingDetails,
  buildTrackingSnapshots,
  clientOrderMatches,
  convertMoney,
  describeContents,
  documentFileName,
  iossApplies,
  looksLikePdf,
  mapCalculationToQuotes,
  mapNovaPostErrorField,
  mapRelatedShipments,
  mapUndeliveryReasons,
  NOVA_POST_EVENT_TYPE_MAX,
  NOVA_POST_UNDELIVERY_REASON_MAX,
  PARCEL_DESCRIPTION_MAX,
  parseNovaPostErrors,
  reportedCostFromCreated,
  type NovaPostShipmentSettings,
} from "~/integrations/carriers/nova-post/mapping";
import {
  mapNovaPostTrackingCode,
  NOVA_POST_DOCUMENTED_TRACKING_CODES,
  NOVA_POST_HANDOVER_CODES,
  NOVA_POST_HANDOVER_EVENTS,
  NOVA_POST_MARKER_CODES,
  NOVA_POST_MARKER_EVENTS,
  NOVA_POST_NON_HANDOVER_CODES,
  NOVA_POST_TRACKING_CODES,
  novaPostConfirmsHandover,
  novaPostMarker,
} from "~/integrations/carriers/nova-post/tracking-codes";
import {
  CarrierError,
  isTrackingMarker,
  isTrackingReturnReason,
  type CreateShipmentRequest,
  type TrackingStatus,
} from "~/integrations/carriers/types";

// Лише вигадані тестові дані (без реальних персональних даних).
function sampleRequest(overrides: Partial<CreateShipmentRequest> = {}): CreateShipmentRequest {
  return {
    reference: "OT-1001-1",
    orderNumber: "#1001",
    sender: {
      name: "Test Sender",
      company: "Test Shop LLC",
      phone: "+380501234567",
      email: "shop@example.test",
      address: { countryCode: "UA", city: "Kyiv", postalCode: "01001", province: null, address1: "Test street 1", address2: null },
      branchCode: "32521/1",
      taxId: "12345678",
      eori: "UA123456789",
      ioss: "IM1234567890",
    },
    recipient: {
      name: "Test Recipient",
      company: null,
      phone: "+491511234567",
      email: "recipient@example.test",
      address: {
        countryCode: "DE",
        city: "Berlin",
        postalCode: "10178",
        province: null,
        address1: "Teststrasse 5",
        address2: "Apt 3",
        street: "Teststrasse",
        building: "5",
      },
      registrationAddress: {
        countryCode: "DE",
        city: "Hamburg",
        postalCode: "20095",
        province: null,
        address1: "Testweg 7",
        address2: null,
        street: "Testweg",
        building: "7",
      },
    },
    parcels: [
      { packageCode: "mailer_m", lengthCm: 35, widthCm: 25, heightCm: 8, actualWeightGrams: 473, volumetricWeightGrams: 1400, chargeableWeightGrams: 1400 },
    ],
    customsItems: [
      {
        sku: "SKU-1",
        description: "Cotton T-shirt",
        descriptionLocal: "Футболка бавовняна",
        hsCode: "6109100010",
        countryOfOrigin: "UA",
        quantity: 2,
        unitValue: { amount: "24.90", currency: "EUR" },
        weightGrams: 150,
        material: "Cotton",
        materialLocal: "Бавовна",
        merchantProductId: "SKU-1",
        manufacturerProductId: "SKU-1",
        gtin: "4006381333931",
      },
      {
        sku: null,
        description: "Cap",
        hsCode: "6505003000",
        countryOfOrigin: "ua",
        quantity: 1,
        unitValue: { amount: "15.00", currency: "EUR" },
        weightGrams: 100,
        producerAndModel: null,
        // Без SKU — номер варіанта Shopify (вигаданий).
        merchantProductId: "44556677889900",
        manufacturerProductId: "44556677889900",
        gtin: null,
      },
    ],
    declaredValue: { amount: "64.80", currency: "EUR" },
    customs: {
      invoiceNumber: "1001",
      invoiceDate: "2026-11-26",
      invoiceType: "commercial",
      incoterm: "DAP",
      exportReason: "sale",
      totalValue: { amount: "64.80", currency: "EUR" },
    },
    ...overrides,
  };
}

const SETTINGS: NovaPostShipmentSettings = { payerType: "Sender", payerContractNumber: "", deliveryType: "" };

function rejection(fn: () => unknown): CarrierError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(CarrierError);
    return e as CarrierError;
  }
  throw new Error("expected CarrierError");
}

describe("POST /shipments body mapping", () => {
  it("maps a UA → DE shipment: units, enums, invoice, weights summing to parcel weight", () => {
    const body = buildCreateShipmentBody(sampleRequest(), SETTINGS);
    expect(body).toStrictEqual({
      status: "ReadyToShip",
      clientOrder: "OT-1001-1",
      note: "#1001",
      payerType: "Sender",
      parcels: [
        {
          rowNumber: 1,
          cargoCategory: "parcel",
          parcelDescription: "Cotton T-shirt, Cap",
          insuranceCost: 64.8,
          insuranceCurrencyCode: "EUR",
          length: 350,
          width: 250,
          height: 80,
          actualWeight: 480,
        },
      ],
      sender: {
        name: "Test Sender",
        phone: "+380501234567",
        email: "shop@example.test",
        companyName: "Test Shop LLC",
        companyTin: "12345678",
        eoriCode: "UA123456789",
        ioss: "IM1234567890",
        countryCode: "UA",
        divisionNumber: "32521/1",
      },
      recipient: {
        name: "Test Recipient",
        phone: "+491511234567",
        email: "recipient@example.test",
        countryCode: "DE",
        addressParts: { city: "Berlin", street: "Teststrasse", building: "5", postCode: "10178", note: "Apt 3" },
        registrationAddressRecipient: { city: "Hamburg", street: "Testweg", zipCode: "20095", building: "7" },
      },
      invoice: {
        customerNumber: "1001",
        customerCreatedAt: "2026-11-26T00:00:00.000000Z",
        type: "Invoice",
        incoterm: "DAP",
        exportReason: "Selling",
        cost: 64.8,
        currency: "EUR",
        payerFeesCustoms: "Recipient",
        items: [
          {
            customerId: "SKU-1",
            hsCode: "6109100010",
            name: "Футболка бавовняна",
            nameEng: "Cotton T-shirt",
            material: "Бавовна",
            materialEng: "Cotton",
            madeInCountryCode: "UA",
            actualWeight: 360,
            measurementCode: "pieces",
            amount: 2,
            cost: 24.9,
            mPid: "SKU-1",
            nsPid: "SKU-1",
            sPid: "4006381333931",
          },
          {
            hsCode: "6505003000",
            name: "Cap",
            nameEng: "Cap",
            madeInCountryCode: "UA",
            actualWeight: 120,
            measurementCode: "pieces",
            amount: 1,
            cost: 15,
            mPid: "44556677889900",
            nsPid: "44556677889900",
          },
        ],
      },
    });
    const itemsWeight = body.invoice!.items.reduce((s, i) => s + i.actualWeight, 0);
    expect(itemsWeight).toBe(body.parcels[0]!.actualWeight);
  });

  it("maps incoterm/invoice type/export reason enums", () => {
    const reasons = { sale: "Selling", personal: "ForPersonalPurposes", repair: "Repair", return: "Return", other: "Other" } as const;
    for (const [ours, theirs] of Object.entries(reasons)) {
      const req = sampleRequest();
      req.customs = { ...req.customs!, exportReason: ours as keyof typeof reasons, incoterm: "DDP", invoiceType: "proforma" };
      const inv = buildCreateShipmentBody(req, SETTINGS).invoice!;
      expect(inv.exportReason).toBe(theirs);
      expect(inv.incoterm).toBe("DDP");
      expect(inv.payerFeesCustoms).toBe("Sender");
      expect(inv.type).toBe("ProformaInvoice");
    }
  });

  it("non-EU destination, the caller decided nothing: no payerFeesCustoms and no IOSS; region from province", () => {
    const req = sampleRequest();
    req.recipient = {
      ...req.recipient,
      address: { countryCode: "US", city: "Austin", postalCode: "73301", province: "TX", address1: "1 Test Ave", address2: null, street: "Test Ave", building: "1" },
      registrationAddress: null,
    };
    const body = buildCreateShipmentBody(req, SETTINGS);
    expect(body.invoice).not.toHaveProperty("payerFeesCustoms");
    expect(body.sender).not.toHaveProperty("ioss");
    expect(body.recipient.addressParts).toStrictEqual({ city: "Austin", region: "TX", street: "Test Ave", building: "1", postCode: "73301" });
    // Не ЄС-країна з особливими вимогами → без адреси реєстрації.
    expect(body.recipient).not.toHaveProperty("registrationAddressRecipient");
  });

  it("who pays customs: the caller's decision is sent as it is, for any country; null → the field is not sent", () => {
    const to = (countryCode: "DE" | "GB", customs: Partial<NonNullable<CreateShipmentRequest["customs"]>>) => {
      const req = sampleRequest();
      if (countryCode === "GB") {
        req.recipient = { ...req.recipient, address: { ...req.recipient.address, countryCode: "GB", city: "London", postalCode: "SW1A 1AA" }, registrationAddress: null };
      }
      req.customs = { ...req.customs!, ...customs };
      const { invoice } = buildCreateShipmentBody(req, SETTINGS);
      return [invoice!.incoterm, invoice!.payerFeesCustoms, "payerFeesCustoms" in invoice!];
    };
    expect(to("GB", { incoterm: "DDP", dutiesPayer: "Sender" })).toEqual(["DDP", "Sender", true]);
    expect(to("GB", { incoterm: "DAP", dutiesPayer: "Recipient" })).toEqual(["DAP", "Recipient", true]);
    expect(to("GB", { incoterm: "DDP", dutiesPayer: null })).toEqual(["DDP", undefined, false]);
    expect(to("DE", { incoterm: "DAP", dutiesPayer: "Recipient" })).toEqual(["DAP", "Recipient", true]);
    expect(to("DE", { incoterm: "DDP", dutiesPayer: null })).toEqual(["DDP", undefined, false]);
    // Рішення не передали — правило лише для ЄС за умовою поставки.
    expect(to("DE", { incoterm: "DDP" })).toEqual(["DDP", "Sender", true]);
    expect(to("DE", { incoterm: "DAP" })).toEqual(["DAP", "Recipient", true]);
    expect(to("GB", { incoterm: "DDP" })).toEqual(["DDP", undefined, false]);
  });

  it("IOSS only for EUR value up to 150", () => {
    const over = sampleRequest();
    over.customs = { ...over.customs!, totalValue: { amount: "150.01", currency: "EUR" } };
    expect(buildCreateShipmentBody(over, SETTINGS).sender).not.toHaveProperty("ioss");
    const usd = sampleRequest();
    usd.customs = { ...usd.customs!, totalValue: { amount: "10.00", currency: "USD" } };
    usd.customsItems = usd.customsItems.map((i) => ({ ...i, unitValue: { ...i.unitValue, currency: "USD" } }));
    expect(buildCreateShipmentBody(usd, SETTINGS).sender).not.toHaveProperty("ioss");
    const exact = sampleRequest();
    exact.customs = { ...exact.customs!, totalValue: { amount: "150.00", currency: "EUR" } };
    expect(buildCreateShipmentBody(exact, SETTINGS).sender.ioss).toBe("IM1234567890");
    // Те саме правило для розрахунку вартості (adapter.server.ts quoteRates): лише ввезення до ЄС з-поза ЄС.
    const EUR = { amount: "100.00", currency: "EUR" };
    expect(iossApplies("UA", "de ", EUR)).toBe(true);
    expect([iossApplies("UA", "GB", EUR), iossApplies("PL", "DE", EUR), iossApplies("DE", "DE", EUR), iossApplies("UA", null, EUR)]).toEqual([false, false, false, false]);
    expect([iossApplies("UA", "DE", null), iossApplies("UA", "DE", { amount: "100.00", currency: "UAH" }), iossApplies("UA", "DE", { amount: "abc", currency: "EUR" })]).toEqual([
      false,
      false,
      false,
    ]);
  });

  it("sender without branch → addressParts from the sender address; empty optional fields are omitted", () => {
    const req = sampleRequest();
    req.sender = {
      ...req.sender,
      branchCode: "",
      company: null,
      taxId: null,
      eori: "",
      ioss: null,
      address: { ...req.sender.address, street: "Test street", building: "1" },
    };
    const body = buildCreateShipmentBody(req, SETTINGS);
    expect(body.sender).toStrictEqual({
      name: "Test Sender",
      phone: "+380501234567",
      email: "shop@example.test",
      countryCode: "UA",
      addressParts: { city: "Kyiv", street: "Test street", building: "1", postCode: "01001" },
    });
    expect(body).not.toHaveProperty("payerContractNumber");
    expect(body).not.toHaveProperty("deliveryType");
  });

  it("deliveryType: request serviceCode → settings → omitted; contract number passed when set", () => {
    expect(buildCreateShipmentBody(sampleRequest({ serviceCode: "express" }), { ...SETTINGS, deliveryType: "economy" }).deliveryType).toBe("express");
    expect(buildCreateShipmentBody(sampleRequest({ serviceCode: " Express " }), SETTINGS).deliveryType).toBe("express");
    expect(buildCreateShipmentBody(sampleRequest({ serviceCode: null }), { ...SETTINGS, deliveryType: "economy" }).deliveryType).toBe("economy");
    const body = buildCreateShipmentBody(sampleRequest(), { payerType: "ThirdPerson", payerContractNumber: " 12345678 ", deliveryType: "" });
    expect(body.payerType).toBe("ThirdPerson");
    expect(body.payerContractNumber).toBe("12345678");
  });

  it("multiple parcels: declared value split exactly, weights summed for the invoice", () => {
    const req = sampleRequest({ declaredValue: { amount: "10.01", currency: "EUR" } });
    req.parcels = [req.parcels[0]!, { ...req.parcels[0]!, actualWeightGrams: 1000 }, { ...req.parcels[0]!, actualWeightGrams: 15 }];
    const body = buildCreateShipmentBody(req, SETTINGS);
    expect(body.parcels.map((p) => p.insuranceCost)).toEqual([3.34, 3.34, 3.33]);
    expect(body.parcels.map((p) => p.rowNumber)).toEqual([1, 2, 3]);
    expect(body.parcels.map((p) => p.actualWeight)).toEqual([480, 1000, 20]);
    expect(body.invoice!.items.reduce((s, i) => s + i.actualWeight, 0)).toBe(1500);
  });

  it("parcel description is a generated summary of whole item names within the documented 90 characters", () => {
    const req = sampleRequest();
    req.customsItems = Array.from({ length: 30 }, (_, i) => ({ ...req.customsItems[0]!, description: `Long product description number ${i}` }));
    const body = buildCreateShipmentBody(req, SETTINGS);
    const description = body.parcels[0]!.parcelDescription;
    expect([...description].length).toBeLessThanOrEqual(PARCEL_DESCRIPTION_MAX);
    expect(PARCEL_DESCRIPTION_MAX).toBe(90);
    expect(description).toBe("Long product description number 0, Long product description number 1, etc.");
    // Вміщується повністю — без змін; одна задовга назва — обрізана до 90 символів.
    expect(describeContents([{ ...req.customsItems[0]!, description: "Phone holder" }, { ...req.customsItems[0]!, description: "Grips" }])).toBe("Phone holder, Grips");
    const single = describeContents([{ ...req.customsItems[0]!, description: "Д".repeat(120) }]);
    expect([...single].length).toBe(90);
    expect(describeContents([])).toBe("Goods");
  });
});

describe("POST /shipments validation (never truncates personal data)", () => {
  it("values longer than documented limits → rejected with our field, without echoing the value", () => {
    const req = sampleRequest();
    const longName = "N".repeat(101);
    req.recipient = {
      ...req.recipient,
      name: longName,
      address: {
        ...req.recipient.address,
        address1: `${"S".repeat(101)} 5`,
        street: "S".repeat(101),
        city: "C".repeat(101),
        postalCode: "12345678901",
        address2: "A".repeat(101),
      },
    };
    const err = rejection(() => buildCreateShipmentBody(req, SETTINGS));
    expect(err.kind).toBe("rejected");
    expect(err.details.map((d) => [d.carrierCode, d.field])).toEqual([
      ["recipient.name", "order"],
      ["recipient.addressParts.city", "shipping.city"],
      ["recipient.addressParts.street", "shipping.address1"],
      ["recipient.addressParts.postCode", "shipping.postalCode"],
      ["recipient.addressParts.note", "shipping.address2"],
    ]);
    expect(err.message).not.toContain(longName);
    expect(err.message).toContain("longer than 100 characters");
  });

  it("sender limits map to shipper settings fields", () => {
    const req = sampleRequest();
    req.sender = { ...req.sender, name: "x".repeat(101), taxId: "1".repeat(21), eori: "AB", ioss: "IM12345678901" };
    const err = rejection(() => buildCreateShipmentBody(req, SETTINGS));
    expect(err.details.map((d) => d.field)).toEqual(["shipper.contactName", "shipper.taxId", "shipper.eori", "shipper.ioss"]);
  });

  it("limits valid from 14 December 2026: phone 20, sender email 150, recipient email 200 — nothing is shortened", () => {
    const email = (length: number) => `${"a".repeat(length - "@example.test".length)}@example.test`;
    const req = sampleRequest();
    req.sender = { ...req.sender, phone: "1".repeat(20), email: email(150) };
    req.recipient = { ...req.recipient, phone: "2".repeat(20), email: email(200) };
    const body = buildCreateShipmentBody(req, SETTINGS);
    expect([body.sender.phone, body.sender.email, body.recipient.phone, body.recipient.email]).toEqual(["1".repeat(20), email(150), "2".repeat(20), email(200)]);

    req.sender = { ...req.sender, phone: "1".repeat(21), email: email(151) };
    req.recipient = { ...req.recipient, phone: "2".repeat(21), email: email(201) };
    const err = rejection(() => buildCreateShipmentBody(req, SETTINGS));
    expect(err.details.map((d) => [d.carrierCode, d.field, d.message])).toEqual([
      ["sender.phone", "shipper.phone", "sender.phone: longer than 20 characters (21); shorten it"],
      ["sender.email", "shipper.email", "sender.email: longer than 150 characters (151); shorten it"],
      ["recipient.phone", "shipping.phone", "recipient.phone: longer than 20 characters (21); shorten it"],
      ["recipient.email", "email", "recipient.email: longer than 200 characters (201); shorten it"],
    ]);
  });

  it.each([
    ["<", "Test <b> Recipient", /does not accept the characters "<" and ">"/],
    [">", "Test > Recipient", /does not accept the characters "<" and ">"/],
    ["a line break", "Test\nRecipient", /line break or another invisible control character/],
    ["a tab", "Test\tRecipient", /line break or another invisible control character/],
    ["a control character", "Test\u0007Recipient", /line break or another invisible control character/],
    ["an HTML entity", "Test &amp; Recipient", /contains an HTML code/],
    ["a numeric HTML entity", "Test &#39; Recipient", /contains an HTML code/],
    ["a hexadecimal HTML entity", "Test &#x27; Recipient", /contains an HTML code/],
  ] as const)("prohibited content since 14 December 2026: %s → a clear problem before the request, never removed silently", (_name, value, message) => {
    const name = sampleRequest();
    name.recipient = { ...name.recipient, name: value };
    const err = rejection(() => buildCreateShipmentBody(name, SETTINGS));
    expect(err.details).toHaveLength(1);
    expect([err.details[0]!.carrierCode, err.details[0]!.field]).toEqual(["recipient.name", "order"]);
    expect(err.details[0]!.message).toMatch(message);
    // Саме значення (ім'я покупця) у повідомленні не повторюється.
    expect(err.message).not.toContain(value);
    // Те саме для опису товару — і в міжнародному, і у внутрішньому відправленні (parcelDescription).
    const goods = sampleRequest();
    goods.customsItems = [{ ...goods.customsItems[0]!, description: value }];
    expect(rejection(() => buildCreateShipmentBody(goods, SETTINGS)).details.map((d) => d.carrierCode)).toEqual(["invoice.items.0.nameEng"]);
    const domestic = sampleRequest({ customs: null, customsItems: goods.customsItems });
    domestic.recipient = { ...domestic.recipient, registrationAddress: null, address: { ...domestic.recipient.address, countryCode: "UA" } };
    expect(rejection(() => buildCreateShipmentBody(domestic, SETTINGS)).details.map((d) => d.carrierCode)).toEqual(["parcels.parcelDescription"]);
  });

  it("ordinary punctuation is allowed: &, quotes, apostrophes, slashes, «A&B;» without a code", () => {
    const req = sampleRequest();
    for (const name of ["Smith & Sons", "O'Neil \"Test\"", "Müller/Schmidt", "A & B; C", "№ 5 (2)"]) {
      req.recipient = { ...req.recipient, name };
      expect(buildCreateShipmentBody(req, SETTINGS).recipient.name).toBe(name);
    }
  });

  it("address line 2 that only repeats other fields is not sent (Nova Post refuses equal values); anything new is", () => {
    const note = (address2: string | null, over: Partial<CreateShipmentRequest["recipient"]["address"]> = {}) => {
      const req = sampleRequest();
      req.recipient = { ...req.recipient, address: { ...req.recipient.address, ...over, address2 } };
      return buildCreateShipmentBody(req, SETTINGS).recipient.addressParts!.note;
    };
    // Адреса: Teststrasse 5, 10178 Berlin.
    for (const repeat of ["Teststrasse 5", "teststrasse 5", "5 Teststrasse", "Teststrasse", "Berlin", "10178", "10178 Berlin", "Teststrasse 5, 10178 Berlin"]) {
      expect(note(repeat), repeat).toBeUndefined();
    }
    expect(note("Bavaria", { province: "Bavaria" })).toBeUndefined();
    // Нове — лишається повністю, навіть якщо частина повторюється.
    for (const own of ["Apt 3", "Teststrasse 5, Apt 3", "Berlin Mitte", "Hinterhof", "5a", "Teststrasse 5 5"]) expect(note(own), own).toBe(own);
    expect(note(null)).toBeUndefined();
  });

  it("address line 2 = the building number: could be the flat, so a person decides — not dropped silently", () => {
    const req = sampleRequest();
    req.recipient = { ...req.recipient, address: { ...req.recipient.address, address2: " 5 " } };
    const err = rejection(() => buildCreateShipmentBody(req, SETTINGS));
    expect(err.details.map((d) => [d.carrierCode, d.field])).toEqual([["recipient.addressParts.note", "shipping.address2"]]);
    expect(err.details[0]!.message).toContain('write it as "Flat 5"');
    // Відправник без відділення — те саме в налаштуваннях відправника.
    const sender = sampleRequest();
    sender.sender = { ...sender.sender, branchCode: null, address: { ...sender.sender.address, street: "Test street", building: "1", address2: "1" } };
    expect(rejection(() => buildCreateShipmentBody(sender, SETTINGS)).details.map((d) => d.carrierCode)).toEqual(["sender.addressParts.note"]);
  });

  describe("the flat written in address line 1 (CarrierAddress.unit)", () => {
    type Address = CreateShipmentRequest["recipient"]["address"];
    const withAddress = (over: Partial<Address>) => {
      const req = sampleRequest();
      req.recipient = { ...req.recipient, address: { ...req.recipient.address, address2: null, ...over } };
      return req;
    };
    const note = (over: Partial<Address>) => buildCreateShipmentBody(withAddress(over), SETTINGS).recipient.addressParts!.note;

    it("goes to the note, before address line 2; a repeat is not written twice", () => {
      expect(note({ unit: "Whg 3" })).toBe("Whg 3");
      expect(note({ unit: "Whg 3", address2: "c/o Muster" })).toBe("Whg 3, c/o Muster");
      for (const address2 of ["Whg 3", "whg. 3", "Teststrasse 5", "Whg 3, Teststrasse 5, Berlin"]) expect(note({ unit: "Whg 3", address2 }), address2).toBe("Whg 3");
      expect(note({ unit: "3. OG, Hinterhaus", address2: "Hinterhaus" })).toBe("3. OG, Hinterhaus");
      // Саме число може бути номером дверей на цьому поверсі — не губимо.
      expect(note({ unit: "3. OG", address2: "3" })).toBe("3. OG, 3");
      // Квартира з тим самим номером, що й будинок, — нічого не зникає.
      expect(note({ unit: "Flat 5" })).toBe("Flat 5");
      // Решта рядка 1 — лише місто чи індекс: рівні значення в різних полях перевізник відхиляє.
      for (const unit of ["Berlin", "10178 Berlin", "", null]) expect(note({ unit }), String(unit)).toBeUndefined();
      expect(note({ unit: "Berlin", address2: "Apt 3" })).toBe("Apt 3");
    });

    it("the limit of 100 characters: the flat is never cut, a person shortens address line 2", () => {
      expect(note({ unit: "Whg 3", address2: "x".repeat(93) })).toBe(`Whg 3, ${"x".repeat(93)}`);
      const err = rejection(() => buildCreateShipmentBody(withAddress({ unit: "Whg 3", address2: "x".repeat(94) }), SETTINGS));
      expect(err.details).toEqual([
        {
          field: "shipping.address2",
          carrierCode: "recipient.addressParts.note",
          message:
            "recipient.addressParts.note: the flat from address line 1 and address line 2 together are longer than 100 characters (101): shorten address line 2",
        },
      ]);
    });

    it("sender collected from an address: the same rule", () => {
      const req = sampleRequest();
      req.sender = { ...req.sender, branchCode: null, address: { ...req.sender.address, address2: null, street: "вул. Тестова", building: "1", unit: "оф. 3" } };
      expect(buildCreateShipmentBody(req, SETTINGS).sender.addressParts).toMatchObject({ street: "вул. Тестова", building: "1", note: "оф. 3" });
    });

    it("registered address: apartment only when it is a number of at most 10 characters", () => {
      const apartment = (unit: string | null) => {
        const req = sampleRequest();
        req.recipient = { ...req.recipient, registrationAddress: { ...req.recipient.registrationAddress!, unit } };
        return buildCreateShipmentBody(req, SETTINGS).recipient.registrationAddressRecipient;
      };
      const rest = { city: "Hamburg", street: "Testweg", zipCode: "20095", building: "7" };
      expect(apartment("Whg 3")).toStrictEqual({ ...rest, apartment: "Whg 3" });
      expect(apartment("II. em. 3.")).toStrictEqual({ ...rest, apartment: "II. em. 3." });
      for (const unit of ["3. OG links", "Hinterhaus", "20095 Hamburg", null]) expect(apartment(unit), String(unit)).toStrictEqual(rest);
    });
  });

  it("characters are counted as code points (Cyrillic 100 chars is fine)", () => {
    const req = sampleRequest();
    req.recipient = { ...req.recipient, name: "Ж".repeat(100) };
    expect(buildCreateShipmentBody(req, SETTINGS).recipient.name).toHaveLength(100);
  });

  it("customs data required for an international destination", () => {
    const err = rejection(() => buildCreateShipmentBody(sampleRequest({ customs: null }), SETTINGS));
    expect(err.kind).toBe("rejected");
    expect(err.message).toContain("customs data required");
    const noItems = rejection(() => buildCreateShipmentBody(sampleRequest({ customsItems: [] }), SETTINGS));
    expect(noItems.details[0]!.carrierCode).toBe("invoice.items");
  });

  it("domestic shipment (same country) has no invoice; email and registration address not required", () => {
    const req = sampleRequest({ customs: null });
    req.recipient = { ...req.recipient, email: null, registrationAddress: null, address: { ...req.recipient.address, countryCode: "UA" } };
    const body = buildCreateShipmentBody(req, SETTINGS);
    expect(body).not.toHaveProperty("invoice");
    expect(body.recipient).not.toHaveProperty("email");
    expect(body.recipient).not.toHaveProperty("registrationAddressRecipient");
  });

  it("address delivery: building must be separate (never address1 in two fields), postCode required", () => {
    const req = sampleRequest();
    req.recipient = { ...req.recipient, address: { ...req.recipient.address, street: null, building: null, postalCode: null } };
    const err = rejection(() => buildCreateShipmentBody(req, SETTINGS));
    expect(err.details.map((d) => [d.carrierCode, d.field])).toEqual([
      ["recipient.addressParts.building", "shipping.address1"],
      ["recipient.addressParts.postCode", "shipping.postalCode"],
    ]);
    expect(err.details[0]!.message).toContain("separate field");
    // Відправник з адреси (без відділення) — те саме, поле налаштувань відправника.
    const sender = sampleRequest();
    sender.sender = { ...sender.sender, branchCode: null };
    expect(rejection(() => buildCreateShipmentBody(sender, SETTINGS)).details.map((d) => [d.carrierCode, d.field])).toEqual([
      ["sender.addressParts.building", "shipper.address1"],
    ]);
    // Відділення одержувача → addressParts не потрібні взагалі.
    const branch = sampleRequest();
    branch.recipient = { ...branch.recipient, branchCode: "1234/5", address: { ...branch.recipient.address, street: null, building: null, postalCode: null } };
    const body = buildCreateShipmentBody(branch, SETTINGS);
    expect(body.recipient.divisionNumber).toBe("1234/5");
    expect(body.recipient).not.toHaveProperty("addressParts");
  });

  it("region required when sender or recipient is US/IE/CA (US: two-letter state code)", () => {
    const us = sampleRequest();
    us.recipient = {
      ...us.recipient,
      registrationAddress: null,
      address: { countryCode: "US", city: "Austin", postalCode: "73301", province: null, address1: "1 Test Ave", address2: null, street: "Test Ave", building: "1" },
    };
    expect(rejection(() => buildCreateShipmentBody(us, SETTINGS)).details.map((d) => [d.carrierCode, d.field])).toEqual([
      ["recipient.addressParts.region", "shipping.province"],
    ]);
    us.recipient.address.province = "Texas";
    expect(rejection(() => buildCreateShipmentBody(us, SETTINGS)).details[0]!.message).toContain("invalid format");
    us.recipient.address.province = "TX";
    // Відправник з адреси до США: region відправника теж обов'язковий.
    us.sender = { ...us.sender, branchCode: null, address: { ...us.sender.address, street: "Test street", building: "1" } };
    expect(rejection(() => buildCreateShipmentBody(us, SETTINGS)).details.map((d) => d.carrierCode)).toEqual(["sender.addressParts.region"]);
    // Ірландія: регіон обов'язковий, але формат не перевіряється.
    const ie = sampleRequest();
    ie.recipient = { ...ie.recipient, registrationAddress: null, address: { ...ie.recipient.address, countryCode: "IE", province: "Co. Dublin" } };
    expect(buildCreateShipmentBody(ie, SETTINGS).recipient.addressParts!.region).toBe("Co. Dublin");
    // Інші країни — region необов'язковий.
    expect(buildCreateShipmentBody(sampleRequest(), SETTINGS).recipient.addressParts).not.toHaveProperty("region");
  });

  it("email required for both parties on an international shipment", () => {
    const req = sampleRequest();
    req.recipient = { ...req.recipient, email: " " };
    req.sender = { ...req.sender, email: null };
    expect(rejection(() => buildCreateShipmentBody(req, SETTINGS)).details.map((d) => [d.carrierCode, d.field])).toEqual([
      ["sender.email", "shipper.email"],
      ["recipient.email", "email"],
    ]);
  });

  it("DE/SK/HU/FR: registration address required; never substituted with the delivery address", () => {
    for (const country of ["DE", "SK", "HU", "FR"]) {
      const req = sampleRequest();
      req.recipient = { ...req.recipient, registrationAddress: undefined, address: { ...req.recipient.address, countryCode: country } };
      const err = rejection(() => buildCreateShipmentBody(req, SETTINGS));
      expect(err.details.map((d) => d.carrierCode), country).toEqual(["recipient.registrationAddressRecipient"]);
      expect(err.details[0]!.field).toBeUndefined();
    }
    const pl = sampleRequest();
    pl.recipient = { ...pl.recipient, registrationAddress: null, address: { ...pl.recipient.address, countryCode: "PL" } };
    expect(buildCreateShipmentBody(pl, SETTINGS).recipient).not.toHaveProperty("registrationAddressRecipient");
    // Неповна адреса реєстрації → помилки полів (zipCode, не postCode).
    const partial = sampleRequest();
    partial.recipient = { ...partial.recipient, registrationAddress: { ...partial.recipient.registrationAddress!, postalCode: null, building: null } };
    expect(rejection(() => buildCreateShipmentBody(partial, SETTINGS)).details.map((d) => d.carrierCode)).toEqual([
      "recipient.registrationAddressRecipient.zipCode",
      "recipient.registrationAddressRecipient.building",
    ]);
  });

  it("deliveryType: only documented values are sent (never a calculation UUID)", () => {
    const fromSettings = rejection(() => buildCreateShipmentBody(sampleRequest(), { ...SETTINGS, deliveryType: "4f6e-uuid" }));
    expect(fromSettings.details.map((d) => [d.carrierCode, d.field])).toEqual([["deliveryType", "novaPost.deliveryType"]]);
    const fromRequest = rejection(() => buildCreateShipmentBody(sampleRequest({ serviceCode: "0b6e2c1a-1111-4222-8333-444455556666" }), SETTINGS));
    expect(fromRequest.details.map((d) => d.carrierCode)).toEqual(["serviceCode"]);
  });

  it("hsCode: digits only, 8–10 digits (exactly 10 for MD/CA), kg-only codes rejected", () => {
    const dotted = sampleRequest();
    dotted.customsItems = [{ ...dotted.customsItems[0]!, hsCode: "6109.10.00" }];
    expect(buildCreateShipmentBody(dotted, SETTINGS).invoice!.items[0]!.hsCode).toBe("61091000");

    const short = sampleRequest();
    short.customsItems = [{ ...short.customsItems[0]!, hsCode: "610910" }];
    expect(rejection(() => buildCreateShipmentBody(short, SETTINGS)).details.map((d) => [d.carrierCode, d.message])).toEqual([
      ["invoice.items.0.hsCode", "invoice.items.0.hsCode: HS code must have 8 to 10 digits (UKT ZED)"],
    ]);

    const canada = sampleRequest();
    canada.recipient = { ...canada.recipient, registrationAddress: null, address: { ...canada.recipient.address, countryCode: "CA", province: "ON" } };
    canada.customsItems = [{ ...canada.customsItems[0]!, hsCode: "61091000" }];
    expect(rejection(() => buildCreateShipmentBody(canada, SETTINGS)).details[0]!.message).toContain("exactly 10 digits");
    canada.customsItems = [{ ...canada.customsItems[0]!, hsCode: "6109100010" }];
    expect(buildCreateShipmentBody(canada, SETTINGS).invoice!.items[0]!.hsCode).toBe("6109100010");

    for (const code of ["2106909800", "6309000010"]) {
      const kg = sampleRequest();
      kg.customsItems = [{ ...kg.customsItems[0]!, hsCode: code }];
      expect(rejection(() => buildCreateShipmentBody(kg, SETTINGS)).details[0]!.message, code).toContain("kilograms");
    }
  });

  it("ThirdPerson without contract, long reference, missing phone, missing dimensions, zero value → rejected", () => {
    expect(rejection(() => buildCreateShipmentBody(sampleRequest(), { ...SETTINGS, payerType: "ThirdPerson" })).details[0]!.field).toBe(
      "novaPost.payerContractNumber",
    );
    // clientOrder: «Max 30 chars» (OpenAPI maxLength 30 на сторінці «Cross-border shipments from Ukraine»).
    expect(rejection(() => buildCreateShipmentBody(sampleRequest({ reference: "R".repeat(31) }), SETTINGS)).details[0]!.carrierCode).toBe("clientOrder");
    expect(buildCreateShipmentBody(sampleRequest({ reference: "R".repeat(30) }), SETTINGS).clientOrder).toHaveLength(30);
    const noPhone = sampleRequest();
    noPhone.recipient = { ...noPhone.recipient, phone: " " };
    expect(rejection(() => buildCreateShipmentBody(noPhone, SETTINGS)).details[0]!.field).toBe("shipping.phone");
    const noDims = sampleRequest();
    noDims.parcels = [{ ...noDims.parcels[0]!, lengthCm: null }];
    expect(rejection(() => buildCreateShipmentBody(noDims, SETTINGS)).details[0]!.carrierCode).toBe("parcels.0.length");
    expect(rejection(() => buildCreateShipmentBody(sampleRequest({ declaredValue: { amount: "0.00", currency: "EUR" } }), SETTINGS)).details[0]!.carrierCode).toBe(
      "parcels.insuranceCost",
    );
  });

  it("customs items must use the invoice currency and a valid invoice date", () => {
    const req = sampleRequest();
    req.customsItems = [{ ...req.customsItems[0]!, unitValue: { amount: "24.90", currency: "USD" } }];
    req.customs = { ...req.customs!, invoiceDate: "26.11.2026" };
    const err = rejection(() => buildCreateShipmentBody(req, SETTINGS));
    expect(err.details.map((d) => d.carrierCode)).toEqual(["invoice.items.0.cost", "invoice.customerCreatedAt"]);
  });
});

describe("EU customs product identifiers (Nova Post checklist, from 1 Nov 2026)", () => {
  const usRecipient = (req: CreateShipmentRequest) => ({
    ...req.recipient,
    address: { countryCode: "US", city: "Austin", postalCode: "73301", province: "TX", address1: "1 Test Ave", address2: null, street: "Test Ave", building: "1" },
    registrationAddress: null,
  });

  it("every EU country: mPid/nsPid on each item, sPid only for a real GTIN", () => {
    for (const country of ["DE", "PL", "IT", "FR", "AT", "IE"]) {
      const req = sampleRequest();
      req.recipient = { ...req.recipient, address: { ...req.recipient.address, countryCode: country, province: country === "IE" ? "D" : null } };
      const items = buildCreateShipmentBody(req, SETTINGS).invoice!.items;
      expect(items.map((i) => [i.mPid, i.nsPid, i.sPid]), country).toEqual([
        ["SKU-1", "SKU-1", "4006381333931"],
        ["44556677889900", "44556677889900", undefined],
      ]);
      expect(items[1]).not.toHaveProperty("sPid");
    }
  });

  it("missing identifier for a company sender (B2C) → rejected before any request, with a clear field and hint", () => {
    const req = sampleRequest();
    req.customsItems = [req.customsItems[0]!, { ...req.customsItems[1]!, merchantProductId: null, manufacturerProductId: "  " }];
    const err = rejection(() => buildCreateShipmentBody(req, SETTINGS));
    expect(err.details.map((d) => d.carrierCode)).toEqual(["invoice.items.1.mPid", "invoice.items.1.nsPid"]);
    expect(err.details[0]!.message).toContain("SKU");
    // Приватна особа (C2C) з причиною «Selling» — так само обов'язково.
    const c2cSale = sampleRequest();
    c2cSale.sender = { ...c2cSale.sender, company: null, taxId: null };
    c2cSale.customsItems = [{ ...c2cSale.customsItems[0]!, merchantProductId: null, manufacturerProductId: null }];
    expect(rejection(() => buildCreateShipmentBody(c2cSale, SETTINGS)).details.map((d) => d.carrierCode)).toEqual([
      "invoice.items.0.mPid",
      "invoice.items.0.nsPid",
    ]);
    // C2C з іншою причиною — поля необов'язкові: без них запит будується, порожні поля не надсилаються.
    const c2cGift = sampleRequest();
    c2cGift.sender = { ...c2cGift.sender, company: null, taxId: null };
    c2cGift.customs = { ...c2cGift.customs!, exportReason: "personal" };
    c2cGift.customsItems = [{ ...c2cGift.customsItems[0]!, merchantProductId: null, manufacturerProductId: null, gtin: null }];
    const gift = buildCreateShipmentBody(c2cGift, SETTINGS).invoice!.items[0]!;
    expect(gift).not.toHaveProperty("mPid");
    expect(gift).not.toHaveProperty("nsPid");
    expect(gift).not.toHaveProperty("sPid");
  });

  it("outside the EU (USA, UK) and EU → EU: identifiers are not sent and not required", () => {
    for (const build of [
      (r: CreateShipmentRequest) => ({ ...r, recipient: usRecipient(r) }),
      (r: CreateShipmentRequest) => ({ ...r, recipient: { ...r.recipient, address: { ...r.recipient.address, countryCode: "GB" }, registrationAddress: null } }),
      (r: CreateShipmentRequest) => ({ ...r, sender: { ...r.sender, address: { ...r.sender.address, countryCode: "PL" } } }),
    ]) {
      const req = build(sampleRequest());
      req.customsItems = [req.customsItems[0]!, { ...req.customsItems[1]!, merchantProductId: null, manufacturerProductId: null }];
      const items = buildCreateShipmentBody(req, SETTINGS).invoice!.items;
      for (const item of items) {
        expect(item).not.toHaveProperty("mPid");
        expect(item).not.toHaveProperty("nsPid");
        expect(item).not.toHaveProperty("sPid");
      }
    }
  });

  it("documented lengths: mPid/nsPid ≤ 50, sPid ≤ 30 → rejected (never truncated)", () => {
    const req = sampleRequest();
    req.customsItems = [{ ...req.customsItems[0]!, merchantProductId: "A".repeat(51), manufacturerProductId: "B".repeat(50), gtin: "1".repeat(31) }];
    const err = rejection(() => buildCreateShipmentBody(req, SETTINGS));
    expect(err.details.map((d) => d.carrierCode)).toEqual(["invoice.items.0.mPid", "invoice.items.0.sPid"]);
    expect(err.details.map((d) => d.message).join(" ")).not.toContain("AAAA");
  });
});

describe("invoice item weights", () => {
  it("allocates the parcel weight proportionally in 10 g steps, at least 10 g per item, exact sum", () => {
    expect(allocateItemWeights(480, [300, 100])).toEqual([360, 120]);
    expect(allocateItemWeights(1000, [0, 0, 0])).toEqual([340, 330, 330]);
    expect(allocateItemWeights(20, [5000, 1])).toEqual([10, 10]);
    expect(allocateItemWeights(10, [1, 1])).toBeNull();
    const w = allocateItemWeights(12340, [123, 4567, 89, 1]);
    expect(w!.reduce((a, b) => a + b, 0)).toBe(12340);
    expect(w!.every((x) => x >= 10 && x % 10 === 0)).toBe(true);
  });
});

describe("Nova Post error bodies", () => {
  it("parses the documented {errors: {field: message}} map and maps fields", () => {
    const details = parseNovaPostErrors({
      errors: {
        "recipient.phone": "Phone number must include the country code",
        "recipient.addressParts.city": "validation.condition.recipient_settlement_not_defined",
        "sender.divisionNumber": "validation.exists",
        "parcels.0.insuranceCost": "The parcels.0.insurance cost field must be greater than 0.",
      },
    });
    expect(details).toEqual([
      { field: "shipping.phone", carrierCode: "recipient.phone", message: "Phone number must include the country code" },
      { field: "shipping.city", carrierCode: "recipient.addressParts.city", message: "validation.condition.recipient_settlement_not_defined" },
      { field: "shipper.carrierBranch", carrierCode: "sender.divisionNumber", message: "validation.exists" },
      { carrierCode: "parcels.0.insuranceCost", message: "The parcels.0.insurance cost field must be greater than 0." },
    ]);
  });

  it("parses arrays, generic messages, {message} bodies and raw text defensively", () => {
    expect(parseNovaPostErrors({ errors: { "recipient.name": ["too long", "required"] } }).map((d) => d.field)).toEqual(["order", "order"]);
    expect(parseNovaPostErrors({ errors: [{ field: "sender.ioss", message: "bad" }, "plain"] })).toEqual([
      { field: "shipper.ioss", carrierCode: "sender.ioss", message: "bad" },
      { message: "plain" },
    ]);
    expect(parseNovaPostErrors({ errors: { errorMessage: "shipment_was_deleted" } })).toEqual([{ carrierCode: "errorMessage", message: "shipment_was_deleted" }]);
    expect(parseNovaPostErrors({ errors: { "": "x" } })).toEqual([{ message: "x" }]);
    expect(parseNovaPostErrors({ message: "Invalid request parameters" })).toEqual([{ message: "Invalid request parameters" }]);
    expect(parseNovaPostErrors(null, "Bad Gateway")).toEqual([{ message: "Bad Gateway" }]);
    expect(parseNovaPostErrors(null, null)).toEqual([]);
  });

  it("field mapping covers the documented recipient/sender paths", () => {
    expect(mapNovaPostErrorField("recipient.addressParts.postCode")).toBe("shipping.postalCode");
    expect(mapNovaPostErrorField("recipient.addressParts.street")).toBe("shipping.address1");
    expect(mapNovaPostErrorField("recipient.addressParts.region")).toBe("shipping.province");
    expect(mapNovaPostErrorField("recipient.countryCode")).toBe("shipping.countryCode");
    expect(mapNovaPostErrorField("sender.phone")).toBe("shipper.phone");
    expect(mapNovaPostErrorField("sender.name")).toBe("shipper.contactName");
    expect(mapNovaPostErrorField("sender.companyTin")).toBe("shipper.taxId");
    expect(mapNovaPostErrorField("sender.eoriCode")).toBe("shipper.eori");
    expect(mapNovaPostErrorField("sender.divisionID")).toBe("shipper.carrierBranch");
    expect(mapNovaPostErrorField("invoice.items.0.hsCode")).toBeUndefined();
  });
});

describe("print parameters", () => {
  it("maps document kinds and enforces one number per marking request", () => {
    expect(buildPrintQuery("label", ["20450000000001"])).toEqual({ "numbers[]": ["20450000000001"], type: "marking", printSizeType: "size_100_100" });
    expect(buildPrintQuery("invoice", ["1", "2"])).toEqual({ "numbers[]": ["1", "2"], type: "invoice", printSizeType: "size_A4" });
    expect(buildPrintQuery("customs_declaration", ["1"])).toMatchObject({ type: "international", printSizeType: "size_A4" });
    expect(() => buildPrintQuery("label", ["1", "2"])).toThrow(/exactly one/);
    expect(() => buildPrintQuery("label", [" "])).toThrow(CarrierError);
    expect(documentFileName("customs_declaration", "2045 0000/01")).toBe("customs-declaration-2045000001.pdf");
    expect(looksLikePdf(null, new Uint8Array([0x25, 0x50, 0x44, 0x46]))).toBe(true);
    expect(looksLikePdf("application/json", new TextEncoder().encode("{}"))).toBe(false);
  });
});

describe("tracking status codes", () => {
  const EXPECTED: Record<TrackingStatus, string[]> = {
    created: ["1"],
    cancelled: ["2"],
    accepted: ["4"],
    in_transit: ["5", "6", "13", "16", "17", "19", "31", "80", "81", "120", "121"],
    out_for_delivery: ["7", "8", "101", "107", "110", "135", "149"],
    delivered: ["9", "10", "11", "106"],
    customs: ["30", "114", "115", "119", "122", "125", "126", "127", "128", "134", "197", "198", "199"],
    failed_attempt: ["111", "112"],
    lost: ["117"],
    exception: ["99", "102", "103", "104", "105", "113", "116", "118", "123", "130", "131", "132", "133", "138", "141", "144", "155"],
    returning: [],
    returned: [],
    unknown: ["70", "999"],
  };
  /**
   * Переліки кодів з офіційної документації (api-portal.novapost.com, грудень 2026): FullTracking `currentStatus.statusCode`
   * (= `historyOnlineTracking.code`) і таблиця «Tracking status codes» вебхуків (без 80/81, але з 70 і 107).
   */
  const DOC_FULL_TRACKING = [
    "1", "2", "4", "5", "6", "7", "8", "9", "10", "11", "13", "16", "17", "19", "30", "31", "80", "81", "99", "101", "102",
    "103", "104", "105", "106", "110", "111", "112", "113", "114", "115", "116", "117", "118", "119", "120", "121", "122",
    "123", "125", "126", "127", "128", "130", "131", "132", "133", "134", "135", "138", "141", "144", "149", "155", "197",
    "198", "199", "999",
  ];
  const DOC_WEBHOOKS = [...DOC_FULL_TRACKING.filter((c) => c !== "80" && c !== "81"), "70", "107"];

  it("maps every documented code (FullTracking 58 + webhooks 70/107 = 60) exactly once", () => {
    expect(DOC_FULL_TRACKING).toHaveLength(58);
    expect(DOC_WEBHOOKS).toHaveLength(58);
    const documented = [...new Set([...DOC_FULL_TRACKING, ...DOC_WEBHOOKS])].sort();
    const all = Object.values(EXPECTED).flat();
    expect(all).toHaveLength(60);
    expect(new Set(all).size).toBe(60);
    expect([...all].sort()).toEqual(documented);
    expect([...NOVA_POST_DOCUMENTED_TRACKING_CODES].sort()).toEqual(documented);
    for (const [status, codes] of Object.entries(EXPECTED)) {
      for (const code of codes) {
        expect(mapNovaPostTrackingCode(code), `code ${code}`).toBe(status);
        expect(NOVA_POST_TRACKING_CODES[code]).toBe(status);
      }
    }
  });

  it("customs means clearance in progress; issued (Light Return: 9, 10, 11, 106) means delivered; stage-6 return signals stay exceptions", () => {
    // «Departed from customs terminal», «Customs clearance completed», «Sent to destination city after customs» — вже не митниця.
    for (const code of ["31", "120", "121"]) expect(mapNovaPostTrackingCode(code), code).toBe("in_transit");
    for (const code of ["30", "114", "115", "119", "198"]) expect(mapNovaPostTrackingCode(code), code).toBe("customs");
    for (const code of ["9", "10", "11", "106"]) expect(mapNovaPostTrackingCode(code), code).toBe("delivered");
    // Відмова / повернення — не фінальний стан (DELIVERY_REFUSED / PARCEL_RETURNING за кодом), утилізація — проблема.
    for (const code of ["102", "103", "131", "132", "105", "155"]) expect(mapNovaPostTrackingCode(code), code).toBe("exception");
    // Втрата — лише коли перевізник її підтвердив (117).
    expect(Object.entries(NOVA_POST_TRACKING_CODES).filter(([, s]) => s === "lost").map(([c]) => c)).toEqual(["117"]);
  });

  it("accepts numeric codes and maps unknown/empty codes to unknown", () => {
    expect(mapNovaPostTrackingCode(9)).toBe("delivered");
    expect(mapNovaPostTrackingCode(" 4 ")).toBe("accepted");
    for (const c of ["3", "12", "1000", "", "abc", null, undefined, "toString", "__proto__"]) expect(mapNovaPostTrackingCode(c)).toBe("unknown");
  });

  it("builds snapshots: Future events dropped, ascending order, location, unknown numbers skipped", () => {
    const snaps = buildTrackingSnapshots(
      {
        currentStatus: [{ number: "20450000000001", statusCode: "7", status: "Arrived (at the Division)", statusDate: "2026-11-25T08:00:00Z" }],
        historyOnlineTracking: [
          // countryCode у записі — країна ВІДПРАВНИКА (документація), тому в місце події не потрапляє.
          { number: "20450000000001", date: "2026-11-25T08:00:00Z", code: "7", event: "ArrivalRecipientWarehouse", eventStatus: "Now", settlementName: "Berlin", divisionName: "Test branch 1", countryCode: "UA" },
          { number: "20450000000001", date: "2026-11-20 10:00:00", code: "1", event: "CreateID", eventStatus: "Passed", settlementName: "Kyiv", countryCode: "UA" },
          { number: "20450000000001", date: "2026-11-27T10:00:00Z", code: "9", event: "ReceivedWarehouseFuture", eventStatus: "Future" },
          { number: "20450000000001", date: null, code: "4", eventStatus: "Passed" },
        ],
      },
      ["20450000000001", "20450000000099"],
    );
    expect(snaps).toHaveLength(1);
    expect(snaps[0]).toMatchObject({ waybillNumber: "20450000000001", status: "out_for_delivery", carrierStatusCode: "7", carrierStatusText: "Arrived (at the Division)" });
    expect(snaps[0]!.events.map((e) => [e.code, e.status, e.location, e.description])).toEqual([
      ["1", "created", "Kyiv", "CreateID"],
      ["7", "out_for_delivery", "Berlin, Test branch 1", "ArrivalRecipientWarehouse"],
    ]);
    // Дата без зони трактується як UTC (документація: ISO 8601, UTC).
    expect(snaps[0]!.events[0]!.occurredAt.toISOString()).toBe("2026-11-20T10:00:00.000Z");
  });
});

/**
 * Відповіді FullTracking у формі документації (усі поля — рядки; currentStatus — записи detailsTracking з eventStatus
 * Now, historyOnlineTracking — без Future). Номери, місця й відділення вигадані. Назви подій (`event`) — з документованого
 * переліку, але їхня відповідність кодам не документована: логіка застосунку читає лише `code` / `statusCode`.
 */
describe("documented FullTracking payloads", () => {
  type Rec = [code: string, event: string, eventName: string, date: string, eventStatus: "Passed" | "Now" | "Future", settlementName: string];
  function payload(number: string, current: { statusCode: string; status: string; statusDate: string }, history: Rec[]) {
    return {
      currentStatus: [
        {
          number,
          createdDate: "2026-11-20T08:00:00Z",
          scheduledDate: "2026-11-30T00:00:00Z",
          scheduledDateOriginal: "2026-11-30T00:00:00Z",
          adjustedDate: "",
          closingDate: "",
          statusCode: current.statusCode,
          status: current.status,
          statusDate: current.statusDate,
          deliveryType: "",
          deliveryCountry: "DE",
        },
      ],
      historyOnlineTracking: history.map(([code, event, eventName, date, eventStatus, settlementName]) => ({
        number,
        date,
        event,
        eventStatus,
        countryCode: "UA",
        code,
        divisionName: "Test division 1",
        postCode: "",
        settlementName,
        eventName,
        postCode1: "",
        postCode2: "",
      })),
    };
  }
  const N = "20450000000101";
  const ACCEPTED: Rec[] = [
    ["1", "CreateID", "Shipment ID created", "2026-11-20T08:00:00Z", "Passed", "Kyiv"],
    ["4", "ArrivalSenderWarehouse", "Arrival at sender's warehouse", "2026-11-20T15:00:00Z", "Passed", "Kyiv"],
    ["5", "DepartureSenderWarehouse", "Shipment dispatched from sender's warehouse", "2026-11-21T06:00:00Z", "Passed", "Kyiv"],
  ];

  it("customs clearance completed (120) ends the customs episode: in_transit, customs events kept with carrier times", () => {
    const [s] = buildTrackingSnapshots(
      payload(N, { statusCode: "120", status: "Customs clearance completed", statusDate: "2026-11-24T15:30:00Z" }, [
        ...ACCEPTED,
        ["30", "ArrivalCustomTerminal", "Arrived at customs terminal", "2026-11-22T09:00:00Z", "Passed", "Leipzig"],
        ["119", "DeclarationCustomsClearanceInitiated", "Customs clearance in progress", "2026-11-23T10:00:00Z", "Passed", "Leipzig"],
        ["120", "DeclarationCustomClearanceIsCompleted", "Customs clearance completed", "2026-11-24T15:30:00Z", "Now", "Leipzig"],
        ["121", "SentToDestinationCountry", "Sent to destination city after customs", "2026-11-25T08:00:00Z", "Future", "Leipzig"],
      ]),
      [N],
    );
    expect(s).toMatchObject({ status: "in_transit", carrierStatusCode: "120", carrierStatusText: "Customs clearance completed", statusAt: new Date("2026-11-24T15:30:00Z") });
    expect(s!.events.map((e) => [e.code, e.status, e.occurredAt.toISOString()])).toEqual([
      ["1", "created", "2026-11-20T08:00:00.000Z"],
      ["4", "accepted", "2026-11-20T15:00:00.000Z"],
      ["5", "in_transit", "2026-11-21T06:00:00.000Z"],
      ["30", "customs", "2026-11-22T09:00:00.000Z"],
      ["119", "customs", "2026-11-23T10:00:00.000Z"],
      ["120", "in_transit", "2026-11-24T15:30:00.000Z"],
    ]);
  });

  it("clearance in progress (119) and departed from the customs terminal (31)", () => {
    const customs = buildTrackingSnapshots(
      payload(N, { statusCode: "119", status: "Customs clearance in progress", statusDate: "2026-11-23T10:00:00Z" }, [
        ...ACCEPTED,
        ["30", "ArrivalCustomTerminal", "Arrived at customs terminal", "2026-11-22T09:00:00Z", "Passed", "Leipzig"],
        ["119", "DeclarationCustomsClearanceInitiated", "Customs clearance in progress", "2026-11-23T10:00:00Z", "Now", "Leipzig"],
      ]),
      [N],
    );
    expect(customs[0]).toMatchObject({ status: "customs", carrierStatusCode: "119" });
    const departed = buildTrackingSnapshots(
      payload(N, { statusCode: "31", status: "Departed from customs terminal", statusDate: "2026-11-24T18:00:00Z" }, [
        ["30", "ArrivalCustomTerminal", "Arrived at customs terminal", "2026-11-22T09:00:00Z", "Passed", "Leipzig"],
        ["31", "DepartureTerminal", "Dispatch from terminal", "2026-11-24T18:00:00Z", "Now", "Leipzig"],
      ]),
      [N],
    );
    expect(departed[0]).toMatchObject({ status: "in_transit", carrierStatusCode: "31" });
    expect(departed[0]!.events.map((e) => e.status)).toEqual(["customs", "in_transit"]);
  });

  it("106 (issued, return of documents created) is delivered; 107 (at pickup point) awaits the recipient", () => {
    const issued = buildTrackingSnapshots(
      payload(N, { statusCode: "106", status: "Received and created return shipment of Documents/Document Subtypes", statusDate: "2026-11-28T12:00:00Z" }, [
        ...ACCEPTED,
        ["106", "ReceivedWarehouse", "Received at warehouse", "2026-11-28T12:00:00Z", "Now", "Berlin"],
      ]),
      [N],
    );
    expect(issued[0]).toMatchObject({ status: "delivered", carrierStatusCode: "106", statusAt: new Date("2026-11-28T12:00:00Z") });
    const pickup = buildTrackingSnapshots(
      payload(N, { statusCode: "107", status: "At pickup point", statusDate: "2026-11-27T09:00:00Z" }, [
        ...ACCEPTED,
        ["107", "MovingPoint", "At pickup point", "2026-11-27T09:00:00Z", "Now", "Berlin"],
      ]),
      [N],
    );
    expect(pickup[0]).toMatchObject({ status: "out_for_delivery", carrierStatusCode: "107" });
  });

  it("added to manifest (70) before acceptance is neither a handover nor a movement", () => {
    const [s] = buildTrackingSnapshots(
      payload(N, { statusCode: "70", status: "Added to manifest", statusDate: "2026-11-20T10:00:00Z" }, [
        ["1", "CreateID", "Shipment ID created", "2026-11-20T08:00:00Z", "Passed", "Kyiv"],
        ["70", "DeclarationAddedToManifest", "Added to the manifest", "2026-11-20T10:00:00Z", "Now", "Kyiv"],
      ]),
      [N],
    );
    expect(s).toMatchObject({ status: "unknown", carrierStatusCode: "70" });
    expect(s!.events.map((e) => e.status)).toEqual(["created", "unknown"]);
    expect(s!.confirmsHandover).toBe(false);
    expect(s!.events.some((e) => e.confirmsHandover)).toBe(false);
  });

  it("customs pre-processing before acceptance proves no physical handover; acceptance (4) later does", () => {
    // Попередня митна обробка декларації може прийти раніше за приймання посилки (назви подій — з документованого переліку).
    const pre: Rec[] = [
      ["1", "CreateID", "Shipment ID created", "2026-11-20T08:00:00Z", "Passed", "Kyiv"],
      ["199", "DeclarationRequireCustomsClearance", "Customs clearance required", "2026-11-20T08:30:00Z", "Passed", "Kyiv"],
      ["127", "DeclarationInvalidCustomerData", "Verifying declaration data", "2026-11-20T09:00:00Z", "Passed", "Kyiv"],
      ["197", "DeclarationAwaitingCustomsRelease", "Processing customs documents", "2026-11-20T09:30:00Z", "Now", "Kyiv"],
    ];
    const [early] = buildTrackingSnapshots(payload(N, { statusCode: "197", status: "Processing customs documents", statusDate: "2026-11-20T09:30:00Z" }, pre), [N]);
    expect(early).toMatchObject({ status: "customs", carrierStatusCode: "197", confirmsHandover: false, marker: null });
    expect(early!.events.map((e) => [e.code, e.eventType, e.confirmsHandover])).toEqual([
      ["1", "CreateID", false],
      ["199", "DeclarationRequireCustomsClearance", false],
      ["127", "DeclarationInvalidCustomerData", false],
      ["197", "DeclarationAwaitingCustomsRelease", false],
    ]);

    const [accepted] = buildTrackingSnapshots(
      payload(N, { statusCode: "4", status: "Accepted for sending", statusDate: "2026-11-21T07:00:00Z" }, [
        ...pre.map((r): Rec => [r[0], r[1], r[2], r[3], "Passed", r[5]]),
        ["4", "ArrivalSenderWarehouse", "Arrival at sender's warehouse", "2026-11-21T07:00:00Z", "Now", "Kyiv"],
      ]),
      [N],
    );
    expect(accepted).toMatchObject({ status: "accepted", confirmsHandover: true });
    expect(accepted!.events.filter((e) => e.confirmsHandover).map((e) => [e.code, e.occurredAt.toISOString()])).toEqual([["4", "2026-11-21T07:00:00.000Z"]]);
  });

  it("handover events prove possession even with a non-proving code; planned (Future) and pick-up requests do not", () => {
    const [s] = buildTrackingSnapshots(
      payload(N, { statusCode: "1", status: "Ready to send", statusDate: "2026-11-20T08:00:00Z" }, [
        ["1", "CreateID", "Shipment ID created", "2026-11-20T08:00:00Z", "Passed", "Kyiv"],
        ["1", "PickUpCreated", "Pick-up created", "2026-11-20T08:10:00Z", "Passed", "Kyiv"],
        ["1", "PickUpReceivedByCourier", "Shipment received by courier", "2026-11-20T12:00:00Z", "Now", "Kyiv"],
        ["4", "ArrivalSenderWarehouse", "Arrival at sender's warehouse", "2026-11-21T07:00:00Z", "Future", "Kyiv"],
      ]),
      [N],
    );
    expect(s!.confirmsHandover).toBe(false); // поточний код 1 сам по собі — ні
    expect(s!.events.map((e) => [e.eventType, e.confirmsHandover])).toEqual([
      ["CreateID", false],
      ["PickUpCreated", false],
      ["PickUpReceivedByCourier", true],
    ]);
  });

  it("eventType is the raw event identifier only (trimmed, ≤ 100 characters); free text is never stored there", () => {
    const long = `A${"b".repeat(NOVA_POST_EVENT_TYPE_MAX)}`;
    const [s] = buildTrackingSnapshots(
      {
        currentStatus: [{ number: N, statusCode: "5", status: "Sent", statusDate: "2026-11-21T06:00:00Z" }],
        historyOnlineTracking: [
          { number: N, date: "2026-11-20T08:00:00Z", code: "1", event: "  CreateID  ", eventStatus: "Passed" },
          { number: N, date: "2026-11-20T09:00:00Z", code: "4", event: "Arrival at warehouse, Kyiv", eventStatus: "Passed" },
          { number: N, date: "2026-11-20T10:00:00Z", code: "4", event: long, eventStatus: "Passed" },
          { number: N, date: "2026-11-21T06:00:00Z", code: "5", event: null, eventName: "Dispatched", eventStatus: "Now" },
        ],
      },
      [N],
    );
    expect(s!.events.map((e) => e.eventType)).toEqual(["CreateID", null, null, null]);
    expect(`A${"b".repeat(NOVA_POST_EVENT_TYPE_MAX - 1)}`.length).toBe(NOVA_POST_EVENT_TYPE_MAX);
    const [ok] = buildTrackingSnapshots(
      { historyOnlineTracking: [{ number: N, date: "2026-11-20T08:00:00Z", code: "4", event: `A${"b".repeat(NOVA_POST_EVENT_TYPE_MAX - 1)}`, eventStatus: "Now" }] },
      [N],
    );
    expect(ok!.events[0]!.eventType).toHaveLength(NOVA_POST_EVENT_TYPE_MAX);
  });

  it("refusal → return: markers from codes and events; detailsTracking keeps records collapsed in historyOnlineTracking", () => {
    const R = "20450000000177";
    const response = {
      ...payload(N, { statusCode: "103", status: "Refusal of shipment", statusDate: "2026-11-26T10:00:00Z" }, [
        ...ACCEPTED,
        ["103", "UndeliveryReasonsClient", "Not delivered (recipient refused the shipment)", "2026-11-26T10:00:00Z", "Now", "Berlin"],
      ]),
      // Той самий код 103 двічі поспіль: historyOnlineTracking лишає перший, detailsTracking — обидва.
      detailsTracking: [
        { number: N, date: "2026-11-26T10:00:00Z", event: "UndeliveryReasonsClient", eventName: "Not delivered (recipient refused the shipment)", eventStatus: "Passed", code: "103", settlementName: "Berlin" },
        { number: N, date: "2026-11-26T12:00:00Z", event: "OrderCargoReturn", eventName: "Return requested", eventStatus: "Now", code: "103", settlementName: "Berlin" },
        // Рух зворотного відправлення (свій номер) — не подія цього номера.
        { number: R, date: "2026-11-27T09:00:00Z", event: "CreateID", eventName: "Shipment ID created", eventStatus: "Passed", code: "1", settlementName: "Berlin" },
        { number: N, date: "2026-11-30T09:00:00Z", event: "ReceivedWarehouseFuture", eventStatus: "Future", code: "9" },
      ],
      undeliveryReasons: [
        { reasonName: "Refusal", reasonDate: "2026-11-26T10:00:00Z", reasonId: "r-1", subtypeOfReasonId: "s-1", subtypeOfReasonName: "Did not order" },
      ],
      createdOnTheBasis: [{ number: R, type: "Return", createdDate: "2026-11-27T09:00:00Z" }],
    };
    const [batch] = buildTrackingSnapshots(response, [N]);
    expect(batch).toMatchObject({ status: "exception", carrierStatusCode: "103", confirmsHandover: true, marker: "refused" });
    expect(batch!.events.map((e) => [e.code, e.eventType, e.marker])).toEqual([
      ["1", "CreateID", null],
      ["4", "ArrivalSenderWarehouse", null],
      ["5", "DepartureSenderWarehouse", null],
      ["103", "UndeliveryReasonsClient", "refused"],
      // Назва події уточнює код того самого виду (повернення): «Return requested».
      ["103", "OrderCargoReturn", "return_ordered"],
    ]);
    // Пакетний знімок пов'язаних відправлень і причин не має (ці блоки — лише в деталях одного номера).
    expect(batch!.related).toBeUndefined();
    const details = buildTrackingDetails(response, N)!;
    expect(details.related).toEqual([{ number: R, type: "Return", createdAt: new Date("2026-11-27T09:00:00Z") }]);
    expect(details.undeliveryReasons).toEqual([{ reason: "Refusal — Did not order", at: new Date("2026-11-26T10:00:00Z") }]);
    expect(buildTrackingDetails(response, "20450000000999")).toBeNull();
  });
});

describe("handover proof and return markers (tracking-codes.ts)", () => {
  const N = "20450000000101";
  it("every documented code is classified exactly once: proves physical possession or not", () => {
    const all = [...NOVA_POST_HANDOVER_CODES, ...NOVA_POST_NON_HANDOVER_CODES];
    expect(new Set(all).size).toBe(all.length);
    expect([...all].sort()).toEqual([...NOVA_POST_DOCUMENTED_TRACKING_CODES].sort());
    for (const code of NOVA_POST_HANDOVER_CODES) expect(novaPostConfirmsHandover(code), code).toBe(true);
    for (const code of NOVA_POST_NON_HANDOVER_CODES) expect(novaPostConfirmsHandover(code), code).toBe(false);
  });

  it("customs / document processing, manifest, creation and redirect codes never prove a handover on their own", () => {
    for (const code of ["1", "2", "70", "104", "114", "116", "118", "119", "120", "122", "123", "125", "126", "127", "128", "130", "132", "133", "134", "138", "197", "199", "999"]) {
      expect(novaPostConfirmsHandover(code), code).toBe(false);
    }
    for (const code of ["4", "5", "6", "7", "8", "9", "10", "11", "30", "31", "101", "102", "103", "106", "107", "111", "112", "113", "115", "121", "131", "141", "144", "198"]) {
      expect(novaPostConfirmsHandover(code), code).toBe(true);
    }
    // Незалежно від статусу таблиці: «customs» може бути і доказом (30, 115, 198), і ні (114, 119, …).
    expect(NOVA_POST_TRACKING_CODES["30"]).toBe("customs");
    expect(NOVA_POST_TRACKING_CODES["114"]).toBe("customs");
    expect(novaPostConfirmsHandover(null)).toBe(false);
    expect(novaPostConfirmsHandover("", "")).toBe(false);
    expect(novaPostConfirmsHandover(4)).toBe(true);
  });

  it("handover events: the six documented sender-side events; pick-up requests and failed pick-ups do not count", () => {
    expect([...NOVA_POST_HANDOVER_EVENTS].sort()).toEqual(
      ["ArrivalSenderDoors", "ArrivalSenderPostomat", "ArrivalSenderWarehouse", "DepartureSenderWarehouse", "PickUpDone", "PickUpReceivedByCourier"].sort(),
    );
    for (const e of NOVA_POST_HANDOVER_EVENTS) expect(novaPostConfirmsHandover("1", e), e).toBe(true);
    for (const e of ["CreateID", "PickUpCreated", "PickUpAppointedCourier", "PickUpInProgress", "PickUpNotPacked", "PickUpNotCompleted", "DepartureSenderWarehouseFullfilment", "ArrivalSenderWarehouseFuture"]) {
      expect(novaPostConfirmsHandover("1", e), e).toBe(false);
    }
  });

  it("return markers (102, 103, 131, 132 and return events) and diversion markers (104, 105, 155, redirect / disposal events)", () => {
    expect(NOVA_POST_MARKER_CODES).toEqual({
      "102": "return_ordered",
      "103": "refused",
      "131": "uncleared",
      "132": "preparing",
      "104": "redirect",
      "105": "utilization",
      "155": "utilization",
    });
    for (const [code, marker] of Object.entries(NOVA_POST_MARKER_CODES)) {
      expect(NOVA_POST_DOCUMENTED_TRACKING_CODES, code).toContain(code);
      expect(novaPostMarker(code), code).toBe(marker);
      expect(isTrackingMarker(marker)).toBe(true);
      // Таблиця статусів для них — exception: «returning» / «returned» визначає модуль відстеження.
      expect(NOVA_POST_TRACKING_CODES[code], code).toBe("exception");
    }
    expect(Object.entries(NOVA_POST_MARKER_CODES).filter(([, m]) => isTrackingReturnReason(m)).map(([c]) => c).sort()).toEqual(["102", "103", "131", "132"]);
    expect(NOVA_POST_MARKER_EVENTS).toEqual({
      UndeliveryReasonsClient: "refused",
      OrderCargoReturn: "return_ordered",
      EWCargoAutoReturnRecipient: "auto_return",
      OrderRedirecting: "redirect",
      Utilization: "utilization",
      DeclarationUtilization: "utilization",
      ReturnTransferPoint: "transfer_point",
    });
    // Подія уточнює код того самого виду; зміна маршруту не «перекриває» повернення за кодом.
    expect(novaPostMarker("102", "EWCargoAutoReturnRecipient")).toBe("auto_return");
    expect(novaPostMarker("103", "OrderRedirecting")).toBe("refused");
    expect(novaPostMarker("104", "OrderCargoReturn")).toBe("return_ordered");
    expect(novaPostMarker("7", "UndeliveryReasonsClient")).toBe("refused");
    // Не ознаки: строк зберігання минув (113 / 141 / 144, переміщення до відділення), повторна доставка, немає зв'язку.
    for (const [code, event] of [
      ["113", "ShelfLifeHasExpiredReturn"],
      ["141", "ShelfLifeHasExpired"],
      ["144", null],
      ["111", "UndeliveryReasonsNoConnection"],
      ["7", "EWRedeliveryAddress"],
      ["7", "EWRedeliveryDivision"],
      ["9", "ReceivedWarehouse"],
      [null, null],
    ] as const) {
      expect(novaPostMarker(code, event), `${code} ${event}`).toBeNull();
    }
    expect(novaPostMarker("__proto__", "toString")).toBeNull();
  });

  it("createdOnTheBasis → related shipments: documented types only, safe numbers, own number skipped, sorted", () => {
    expect(
      mapRelatedShipments(
        [
          { number: "20450000000300", type: "Utilization", createdDate: "2026-11-29T09:00:00Z" },
          { number: "20450000000200", type: "Return", createdDate: "2026-11-27T09:00:00Z" },
          { number: "20450000000200", type: "Return", createdDate: "2026-11-27T09:00:00Z" },
          { number: "20450000000101", type: "Return", createdDate: "2026-11-26T09:00:00Z" },
          { number: "20450000000400", type: "Exchange", createdDate: "2026-11-26T09:00:00Z" },
          { number: "2045 0000 0005", type: "Redirecting", createdDate: "2026-11-26T09:00:00Z" },
          { number: "", type: "Return" },
          { number: "20450000000500", type: "Redelivery", createdDate: null },
          "garbage",
          null,
        ],
        "20450000000101",
      ),
    ).toEqual([
      { number: "20450000000500", type: "Redelivery", createdAt: null },
      { number: "20450000000200", type: "Return", createdAt: new Date("2026-11-27T09:00:00Z") },
      { number: "20450000000300", type: "Utilization", createdAt: new Date("2026-11-29T09:00:00Z") },
    ]);
    expect(mapRelatedShipments(null, N)).toEqual([]);
    expect(mapRelatedShipments({ number: "x" }, N)).toEqual([]);
  });

  it("undeliveryReasons → reason text (name — subtype, whitespace collapsed, ≤ 200) and date, sorted", () => {
    const reasons = mapUndeliveryReasons([
      { reasonName: "Storage period expired", reasonDate: "2026-11-28T10:00:00Z", reasonId: "r-2", subtypeOfReasonId: "", subtypeOfReasonName: "" },
      { reasonName: "Refusal", reasonDate: "2026-11-26T10:00:00Z", reasonId: "r-1", subtypeOfReasonId: "s-1", subtypeOfReasonName: "Did   not\norder" },
      { reasonName: "X".repeat(300), reasonDate: "2026-11-29T10:00:00Z" },
      { reasonName: "", reasonDate: "" },
      { reasonName: "Refusal", subtypeOfReasonName: "Refusal", reasonDate: "2026-11-30T10:00:00Z" },
      42,
    ]);
    expect(reasons.map((r) => [r.reason, r.at?.toISOString() ?? null])).toEqual([
      ["Refusal — Did not order", "2026-11-26T10:00:00.000Z"],
      ["Storage period expired", "2026-11-28T10:00:00.000Z"],
      ["X".repeat(NOVA_POST_UNDELIVERY_REASON_MAX), "2026-11-29T10:00:00.000Z"],
      ["Refusal", "2026-11-30T10:00:00.000Z"],
    ]);
    expect(mapUndeliveryReasons(undefined)).toEqual([]);
  });
});

describe("rates mapping", () => {
  it("one quote per tariff: sums cost rows, uses documented tariff name as service code, settings currency", () => {
    const quotes = mapCalculationToQuotes(
      {
        scheduledDeliveryDate: "2026-12-03T00:00:00.000000Z",
        services: [
          { deliveryType: "uuid-standard", deliveryTypeName: "standard", serviceName: "Delivery", cost: 410.5, price: 450, recipientPayerFeesCustomsCost: 12.3 },
          { deliveryType: "uuid-standard", deliveryTypeName: "standard", serviceName: "Insurance", cost: 0.1, recipientPayerFeesCustomsCost: 12.3 },
          { deliveryType: "uuid-express", deliveryTypeName: "express", cost: "799.995" },
          { deliveryType: "uuid-other", deliveryTypeName: "special", cost: null },
        ],
      },
      { tariffCurrency: "UAH", incoterm: "DAP", invoiceSent: true },
    );
    expect(quotes).toEqual([
      {
        serviceCode: "standard",
        serviceName: "standard",
        price: { amount: "410.60", currency: "UAH" },
        minDeliveryDays: null,
        maxDeliveryDays: null,
        estimatedDeliveryDate: "2026-12-03",
        dutiesEstimate: { amount: "12.30", currency: "UAH" },
      },
      {
        serviceCode: "express",
        serviceName: "express",
        price: { amount: "800.00", currency: "UAH" },
        minDeliveryDays: null,
        maxDeliveryDays: null,
        estimatedDeliveryDate: "2026-12-03",
        dutiesEstimate: null,
      },
    ]);
  });

  it("tariffs without a documented deliveryTypeName are skipped (a UUID is never a service code)", () => {
    const res = {
      services: [
        { deliveryType: "uuid-x", deliveryTypeName: "special", cost: 5 },
        { deliveryType: "uuid-y", cost: 6 },
        { deliveryType: "uuid-e", deliveryTypeName: "Economy", cost: 5, senderPayerFeesCustomsCost: 7, recipientPayerFeesCustomsCost: 1 },
      ],
    };
    const quotes = mapCalculationToQuotes(res, { tariffCurrency: "UAH", incoterm: "DDP", invoiceSent: true });
    expect(quotes).toHaveLength(1);
    expect(quotes[0]).toMatchObject({ serviceCode: "economy", dutiesEstimate: { amount: "7.00", currency: "UAH" }, estimatedDeliveryDate: null });
    expect(mapCalculationToQuotes(res, { tariffCurrency: "UAH", incoterm: "DAP", invoiceSent: false })[0]!.dutiesEstimate).toBeNull();
    expect(mapCalculationToQuotes({ services: [{ deliveryType: "uuid-y", cost: 6 }] }, { tariffCurrency: "UAH", incoterm: "DAP", invoiceSent: false })).toEqual([]);
    expect(mapCalculationToQuotes(null, { tariffCurrency: "UAH", incoterm: "DAP", invoiceSent: false })).toEqual([]);
  });

  it("the currency of the response (services[].currencyCode) wins; the setting is only a fallback", () => {
    const opts = { tariffCurrency: "EUR", incoterm: "DDP", invoiceSent: true } as const;
    const quote = (...services: Record<string, unknown>[]) =>
      mapCalculationToQuotes({ services: services.map((s) => ({ deliveryTypeName: "standard", ...s })) }, opts).map((q) => [q.price, q.dutiesEstimate]);
    // Гривні не показуються як євро, навіть якщо в налаштуваннях EUR.
    expect(quote({ cost: 410.5, senderPayerFeesCustomsCost: 7, currencyCode: "UAH" }, { cost: 0.1, currencyCode: "UAH" })).toEqual([
      [{ amount: "410.60", currency: "UAH" }, { amount: "7.00", currency: "UAH" }],
    ]);
    // Немає коду або це не код ISO → валюта з налаштувань.
    for (const currencyCode of [undefined, null, "", "uah", "₴", "UAHX", 980]) {
      expect(quote({ cost: 5, currencyCode }), String(currencyCode)).toEqual([[{ amount: "5.00", currency: "EUR" }, null]]);
    }
    expect(quote({ cost: 5, currencyCode: "UAH" }, { cost: 1 })).toEqual([[{ amount: "6.00", currency: "UAH" }, null]]);
    // Рядки одного тарифу в різних валютах не додаються.
    expect(quote({ cost: 5, currencyCode: "UAH" }, { cost: 1, currencyCode: "EUR" })).toEqual([]);
  });

  it("exact money helpers", () => {
    expect(amountToMinor(1.005)).toBe(101n);
    expect(amountToMinor(0.1)).toBe(10n);
    expect(amountToMinor("349.00")).toBe(34900n);
    expect(amountToMinor(-1)).toBeNull();
    expect(amountToMinor("abc")).toBeNull();
    expect(convertMoney({ amount: "10.00", currency: "EUR" }, "UAH", [{ currency: "EUR", rate: "45.123456" }])).toEqual({ amount: "451.24", currency: "UAH" });
    expect(convertMoney({ amount: "10.5", currency: "UAH" }, "UAH")).toEqual({ amount: "10.50", currency: "UAH" });
    expect(convertMoney({ amount: "10.00", currency: "USD" }, "UAH", [{ currency: "EUR", rate: "45" }])).toBeNull();
  });
});

describe("reference matching", () => {
  it("matches exact value or a separated token only", () => {
    expect(clientOrderMatches("OT-1001-1", "OT-1001-1")).toBe(true);
    expect(clientOrderMatches("#1001, OT-1001-1", "OT-1001-1")).toBe(true);
    expect(clientOrderMatches("OT-1001-12", "OT-1001-1")).toBe(false);
    expect(clientOrderMatches(null, "OT-1001-1")).toBe(false);
  });
});

// Етап 6 (WP5, docs/stage6-design.md §7.1): `cost` відповіді створення → «Розрахунок перевізника, не рахунок».
describe("reportedCostFromCreated (stage 6, WP5)", () => {
  it("parses the documented cost with the existing amountToMinor; currency is assumed from settings", () => {
    expect(reportedCostFromCreated({ cost: 410 }, { tariffCurrency: "UAH", deliveryType: undefined, payerType: "Sender" })).toEqual({
      amount: "410.00",
      currency: "UAH",
      currencyAssumed: true,
      serviceCode: null,
      payer: "Sender",
    });
    expect(reportedCostFromCreated({ cost: "99.995" }, { tariffCurrency: " uah ", deliveryType: "express", payerType: "Recipient" })).toEqual({
      amount: "100.00",
      currency: "UAH",
      currencyAssumed: true,
      serviceCode: "express",
      payer: "Recipient",
    });
    expect(reportedCostFromCreated({ cost: 0 }, { tariffCurrency: "UAH" })?.amount).toBe("0.00");
  });

  it("missing, negative, non-numeric or absurd values → null (never an exception)", () => {
    for (const body of [null, undefined, "x", 5, {}, { cost: null }, { cost: -1 }, { cost: "1,5" }, { cost: "abc" }, { cost: [1] }, { cost: { v: 1 } }, { cost: 1e15 }, { cost: Number.NaN }]) {
      expect(reportedCostFromCreated(body, { tariffCurrency: "UAH" })).toBeNull();
    }
    expect(reportedCostFromCreated({ cost: 10 }, { tariffCurrency: "UA" })).toBeNull();
    const hostile = { get cost(): number { throw new Error("boom"); } };
    expect(reportedCostFromCreated(hostile, { tariffCurrency: "UAH" })).toBeNull();
  });
});
