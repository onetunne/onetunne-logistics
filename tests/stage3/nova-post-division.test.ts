/**
 * Відділення відправника Nova Post з довідника: розбір відповідей GET /settlements і GET /divisions, вигаданий демо-
 * довідник, відображення в накладну (divisionId → divisionNumber → адреса) і правила обов'язкових полів відправника.
 * Лише вигадані дані; мережа не використовується.
 */
import { describe, expect, it } from "vitest";
import {
  DEMO_DIVISIONS,
  demoDivisions,
  demoSettlements,
  normalizeSettlementQuery,
  parseDivisions,
  parseSettlements,
  sortDivisions,
  SETTLEMENT_RESULTS_LIMIT,
  type NovaPostDivision,
} from "~/integrations/carriers/nova-post/directory";
import {
  DIVISION_FROM_DIRECTORY,
  NOVA_POST_DIVISION_NUMBER_PATTERN,
  buildCreateShipmentBody,
  mapNovaPostErrorField,
  parseNovaPostErrors,
  type NovaPostShipmentSettings,
} from "~/integrations/carriers/nova-post/mapping";
import { CarrierError, type CreateShipmentRequest } from "~/integrations/carriers/types";
import { DEFAULT_SETTINGS, missingRequiredShipperFields, requiredShipperFields, shipperSchema } from "~/modules/settings/schema";

const SETTINGS: NovaPostShipmentSettings = { payerType: "Sender", payerContractNumber: "", deliveryType: "" };

function request(sender: Partial<CreateShipmentRequest["sender"]>): CreateShipmentRequest {
  return {
    reference: "OT-1001-1",
    orderNumber: "#1001",
    sender: {
      name: "Test Sender",
      company: "Test Shop LLC",
      phone: "+380501234567",
      email: "shop@example.test",
      address: { countryCode: "UA", city: "Kyiv", postalCode: "01001", province: null, address1: "Test street 1", address2: null },
      branchCode: null,
      taxId: "12345678",
      ...sender,
    },
    recipient: {
      name: "Test Recipient",
      company: null,
      phone: "+48501234567",
      email: "recipient@example.test",
      // Польща: адреса реєстрації одержувача не потрібна (на відміну від DE/SK/HU/FR).
      address: { countryCode: "PL", city: "Warszawa", postalCode: "00-001", province: null, address1: "Testowa 5", address2: null, street: "Testowa", building: "5" },
    },
    parcels: [{ packageCode: "box", lengthCm: 30, widthCm: 20, heightCm: 10, actualWeightGrams: 500, volumetricWeightGrams: 1000, chargeableWeightGrams: 1000 }],
    customsItems: [
      { sku: "S-1", description: "Mirror cover", hsCode: "87089997", countryOfOrigin: "UA", quantity: 1, unitValue: { amount: "20.00", currency: "EUR" }, weightGrams: 400, merchantProductId: "S-1", manufacturerProductId: "S-1" },
    ],
    declaredValue: { amount: "20.00", currency: "EUR" },
    customs: { invoiceNumber: "1001", invoiceDate: "2026-11-26", invoiceType: "commercial", incoterm: "DAP", exportReason: "sale", totalValue: { amount: "20.00", currency: "EUR" } },
  };
}

function rejection(fn: () => unknown): CarrierError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(CarrierError);
    return e as CarrierError;
  }
  throw new Error("expected CarrierError");
}

describe("Nova Post directory parsing", () => {
  it("normalizes the settlement query: 2..60 characters, collapsed spaces", () => {
    expect(normalizeSettlementQuery("  Чер  нівці ")).toBe("Чер нівці");
    expect(normalizeSettlementQuery("Ч")).toBeNull();
    expect(normalizeSettlementQuery("   ")).toBeNull();
    expect(normalizeSettlementQuery("x".repeat(61))).toBeNull();
    expect(normalizeSettlementQuery("x".repeat(60))).toBe("x".repeat(60));
  });

  it("parses settlements of the sender country and skips foreign, prohibited, duplicate and malformed rows", () => {
    const body = {
      items: [
        { id: 11, name: "Тестоград", country: { code: "UA" }, region: { name: "Тестовий район", parent: { name: "Тестова область" } } },
        { id: 11, name: "Тестоград (дубль)", country: { code: "UA" } },
        { id: 12, name: "Testburg", country: { code: "PL" } },
        { id: 13, name: "Закрите", country: { code: "UA" }, prohibitedSending: true },
        { id: "14", name: "Рядок з текстовим id" },
        { name: "Без id" },
        { id: 15, name: "Без країни", region: { name: "Район", parent: { name: "Район" } } },
        null,
      ],
    };
    expect(parseSettlements(body, "ua")).toEqual([
      { id: 11, name: "Тестоград", region: "Тестовий район, Тестова область", countryCode: "UA" },
      { id: 15, name: "Без країни", region: "Район", countryCode: null },
    ]);
    expect(parseSettlements({ nope: true }, "UA")).toEqual([]);
    expect(parseSettlements(null, "UA")).toEqual([]);
    const many = { items: Array.from({ length: 30 }, (_, i) => ({ id: i + 1, name: `Місто ${i + 1}`, country: { code: "UA" } })) };
    expect(parseSettlements(many, "UA")).toHaveLength(SETTLEMENT_RESULTS_LIMIT);
  });

  it("parses divisions: id required, deleted and prohibited skipped, address and weight extracted", () => {
    const page = parseDivisions({
      last_page: 3,
      items: [
        {
          id: 501,
          number: "1234/7",
          name: "Відділення №7 (до 30 кг)",
          shortName: "Відділення №7",
          fullAddress: { street: "вул. Тестова", building: "5" },
          settlement: { id: 11, name: "Тестоград" },
          countryCode: "ua",
          divisionCategory: "PostBranch",
          status: "Working",
          maxWeightPlaceSender: 30000,
        },
        { id: 502, number: "1234/18", name: "Відділення №18", address: "просп. Прикладний, 1", deletedAt: "2026-01-01" },
        { id: 503, number: "1234/19", name: "Відділення №19", prohibitedSending: true },
        { number: "1234/20", name: "Без id" },
        { id: 504, name: "Мінімальне" },
      ],
    });
    expect(page.lastPage).toBe(3);
    expect(page.items).toEqual([
      {
        id: 501,
        number: "1234/7",
        name: "Відділення №7",
        address: "вул. Тестова, 5",
        settlementId: 11,
        settlement: "Тестоград",
        countryCode: "UA",
        category: "PostBranch",
        status: "Working",
        maxWeightGrams: 30000,
      },
      {
        id: 504,
        number: "",
        name: "Мінімальне",
        address: "",
        settlementId: null,
        settlement: "",
        countryCode: "",
        category: "",
        status: "",
        maxWeightGrams: null,
      },
    ]);
  });

  it("sorts divisions by the branch number in the name, then by the number suffix", () => {
    const d = (id: number, name: string, number = ""): NovaPostDivision => ({
      id,
      number,
      name,
      address: "",
      settlementId: 1,
      settlement: "",
      countryCode: "UA",
      category: "PostBranch",
      status: "Working",
      maxWeightGrams: null,
    });
    const sorted = sortDivisions([d(1, "Відділення №7"), d(2, "Відділення №2"), d(3, "Вантажне", "77/5"), d(4, "Без номера")]);
    expect(sorted.map((x) => x.id)).toEqual([2, 3, 1, 4]);
  });

  it("demo directory is fictional and filtered by settlement", () => {
    expect(demoSettlements("Демо").map((s) => s.id)).toEqual([900001]);
    // Немає збігів — увесь вигаданий список (демо завжди можна пройти до кінця).
    expect(demoSettlements("Львів").length).toBeGreaterThan(1);
    expect(demoDivisions(900001).map((d) => d.id)).toEqual([990001, 990002]);
    expect(demoDivisions(1)).toEqual([]);
    for (const d of DEMO_DIVISIONS) expect(d.name).toMatch(/Демо/);
  });
});

describe("sender division in the shipment body", () => {
  it("division id from the directory is sent as divisionId (no divisionNumber, no addressParts)", () => {
    const body = buildCreateShipmentBody(request({ branchId: 501, branchCode: "1234/7" }), SETTINGS);
    expect(body.sender.divisionId).toBe(501);
    expect(body.sender).not.toHaveProperty("divisionNumber");
    expect(body.sender).not.toHaveProperty("addressParts");
  });

  it("a branch number in the documented format is sent as divisionNumber", () => {
    expect(NOVA_POST_DIVISION_NUMBER_PATTERN.test("32521/1")).toBe(true);
    const body = buildCreateShipmentBody(request({ branchCode: " 32521/1 " }), SETTINGS);
    expect(body.sender.divisionNumber).toBe("32521/1");
    expect(body.sender).not.toHaveProperty("divisionId");
    expect(body.sender).not.toHaveProperty("addressParts");
  });

  it("free text like «Відділення №7» is rejected before any request, pointing to the sender branch setting", () => {
    for (const text of ["Відділення №7", "17", "1234/", "№ 1234/7"]) {
      expect(NOVA_POST_DIVISION_NUMBER_PATTERN.test(text), text).toBe(false);
      const e = rejection(() => buildCreateShipmentBody(request({ branchCode: text }), SETTINGS));
      expect(e.kind).toBe("rejected");
      const detail = e.details.find((x) => x.carrierCode === "sender.divisionNumber");
      expect(detail?.field, text).toBe("shipper.carrierBranch");
      expect(detail?.message, text).toContain(DIVISION_FROM_DIRECTORY);
    }
  });

  it("invalid ids are ignored (fall back to the number); no branch at all → address of the sender", () => {
    const body = buildCreateShipmentBody(request({ branchId: 0, branchCode: "32521/1" }), SETTINGS);
    expect(body.sender).not.toHaveProperty("divisionId");
    expect(body.sender.divisionNumber).toBe("32521/1");
    const byAddress = buildCreateShipmentBody(request({ branchCode: null, address: { countryCode: "UA", city: "Kyiv", postalCode: "01001", province: null, address1: "Test street 1", address2: null, street: "Test street", building: "1" } }), SETTINGS);
    expect(byAddress.sender.addressParts).toMatchObject({ city: "Kyiv", street: "Test street", building: "1" });
  });

  it("documented contract error key maps to the contract number setting", () => {
    const details = parseNovaPostErrors({ errors: { "App\\Dictionary\\Domain\\Contract\\ContractEntity.number": "validation.exists" } }, null);
    expect(details).toEqual([
      { field: "novaPost.payerContractNumber", carrierCode: "App\\Dictionary\\Domain\\Contract\\ContractEntity.number", message: "validation.exists" },
    ]);
    expect(mapNovaPostErrorField("sender.divisionId")).toBe("shipper.carrierBranch");
  });
});

describe("required sender fields with a carrier branch", () => {
  const base = shipperSchema.parse({ ...DEFAULT_SETTINGS.shipper, companyName: "Example LLC", contactName: "Owner", phone: "+380501234567", countryCode: "UA", city: "Тестоград" });

  it("address is required only without a branch (directory or text)", () => {
    expect(requiredShipperFields({ ...base, carrierBranch: "" })).toContain("address1");
    expect(missingRequiredShipperFields({ ...base, carrierBranch: "", address1: "" })).toEqual(["address1"]);
    expect(requiredShipperFields({ ...base, carrierBranch: "32521/1" })).not.toContain("address1");
    const division = {
      id: 501,
      number: "1234/7",
      name: "Відділення №7",
      address: "вул. Тестова, 5",
      settlement: "Тестоград",
      settlementId: 11,
      countryCode: "UA",
      category: "PostBranch",
      maxWeightGrams: 30000,
      selectedAt: "2026-12-01T10:00:00.000Z",
    };
    expect(missingRequiredShipperFields({ ...base, carrierBranch: "", address1: "", senderDivision: division })).toEqual([]);
  });

  it("stored settings without the new field read as «no division»", () => {
    const { senderDivision: _d, ...old } = base;
    expect(shipperSchema.parse(old).senderDivision).toBeNull();
  });
});
