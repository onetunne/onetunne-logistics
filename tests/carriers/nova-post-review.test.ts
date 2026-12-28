/**
 * «Звірка з накладними Nova Post» — чисті функції: розбір GET /shipments (лише дозволені поля, без персональних даних
 * одержувача) і аналіз (налаштування, митні дані товарів, план заповнення лише порожніх полів, ризик дублів).
 * Усі дані — вигадані (не дані власника й не реальні накладні).
 */
import { describe, expect, it } from "vitest";
import { readListedShipment, readListedShipmentsPage, type ListedShipment } from "~/integrations/carriers/nova-post/shipment-list";
import { mapNovaPostTrackingCode } from "~/integrations/carriers/nova-post/tracking-codes";
import {
  analyzeNovaPostWaybills,
  clientOrderTokens,
  maskSensitive,
  orderMatchDiagnosis,
  REVIEW_AUTO_FILL_FIELDS,
  reviewHsCode,
  trackingDiagnosis,
  valueShape,
  type ReviewInput,
  type ReviewOrder,
  type ReviewSettings,
  type ReviewVariant,
} from "~/modules/carrier-review/nova-post-review";

// Вигадані значення, яких НЕ має бути в результаті звірки (персональні дані одержувача й реквізити відправника).
const PII = {
  recipientName: "Zxqvan Testerson",
  recipientPhone: "+48555000111",
  recipientEmail: "zxq.recipient@example.invalid",
  recipientStreet: "Ulica Testowa",
  note: "leave at the door 7731",
  parcelDescription: "secret parcel text 4412",
  senderName: "Sendy Testovych",
  senderPhone: "+380500000999",
  senderEmail: "owner.sender@example.invalid",
  senderTin: "1234509876",
  senderCompany: "FOP Testovych S.",
  contract: "CN-TEST-5521",
};

function rawShipment(over: Record<string, unknown> = {}, invoiceOver: Record<string, unknown> = {}) {
  return {
    id: "uuid-1",
    number: "20450000000011",
    status: "Created",
    createdAt: "2026-12-10T10:00:00.000000Z",
    deletedAt: null,
    clientOrder: "#1001",
    note: PII.note,
    payerType: "Sender",
    payerContractNumber: PII.contract,
    sender: {
      countryCode: "UA",
      divisionId: "div-77",
      companyTin: PII.senderTin,
      companyName: PII.senderCompany,
      name: PII.senderName,
      phone: PII.senderPhone,
      email: PII.senderEmail,
    },
    recipient: {
      countryCode: "pl",
      name: PII.recipientName,
      phone: PII.recipientPhone,
      email: PII.recipientEmail,
      addressParts: { street: PII.recipientStreet, building: "5" },
    },
    parcels: [{ length: 300, width: 200, height: 100, actual_weight: 450, parcel_description: PII.parcelDescription }],
    services: [
      { service_type: "MainService", service_name: "Parcel" },
      { service_type: "AdditionalService", service_name: "Insurance" },
    ],
    onlineTracking: { tracking_status_code: "1" },
    tracking: [{ settlementName: "Warszawa", note: PII.note }],
    invoice: {
      type: "Invoice",
      incoterm: "ddp",
      exportReason: "Selling",
      payerFeesCustoms: "Sender",
      currency: "eur",
      items: [
        {
          customerId: "OT-FK-S",
          hsCode: "8714.10.90.00",
          name: "Крило заднє",
          nameEng: "Rear fender for electric scooter",
          material: "пластик",
          materialEng: "Plastic",
          madeInCountryCode: "ua",
          producerAndModel: "ONE TUNNE Model S",
          actualWeight: 700,
          amount: 2,
          measurementCode: "pcs",
          cost: 70,
        },
      ],
      ...invoiceOver,
    },
    ...over,
  };
}

const ship = (over: Record<string, unknown> = {}, invoiceOver: Record<string, unknown> = {}): ListedShipment => readListedShipment(rawShipment(over, invoiceOver))!;

function variant(over: Partial<ReviewVariant> & { id: string; productId: string }): ReviewVariant {
  return {
    gid: `gid://shopify/ProductVariant/${over.id.replace(/\D/g, "") || "1"}`,
    sku: null,
    shopifyProductId: `gid://shopify/Product/${over.productId.replace(/\D/g, "") || "1"}`,
    productTitle: "Product",
    variantTitle: "Default Title",
    hsCode: null,
    countryOfOrigin: null,
    customsDescription: null,
    customsDescriptionLocal: null,
    material: null,
    weightGrams: null,
    ...over,
  };
}

const SETTINGS: ReviewSettings = {
  incoterm: "DDP",
  exportReason: "Selling",
  invoiceType: "Invoice",
  payerType: "Sender",
  payerContractNumber: PII.contract,
  senderDivision: { id: "div-77", number: "72/17" },
  shipper: { companyTin: PII.senderTin, companyName: PII.senderCompany, contactName: PII.senderName, phone: PII.senderPhone, email: PII.senderEmail },
};

const input = (over: Partial<ReviewInput>): ReviewInput => ({ shipments: [], settings: SETTINGS, variants: [], orders: [], boxes: [], ...over });

describe("GET /shipments parsing (whitelist)", () => {
  it("keeps only the fields needed for the review", () => {
    const s = ship();
    expect(s).toMatchObject({
      id: "uuid-1",
      number: "20450000000011",
      deleted: false,
      recipientCountry: "PL",
      clientOrder: "#1001",
      invoice: { type: "Invoice", incoterm: "DDP", exportReason: "Selling", payerFeesCustoms: "Sender", currency: "EUR" },
      parcels: [{ lengthMm: 300, widthMm: 200, heightMm: 100, weightGrams: 450 }],
      mainServices: ["Parcel"],
      trackingCode: "1",
    });
    expect(s.items[0]).toEqual({
      customerId: "OT-FK-S",
      hsCode: "8714.10.90.00",
      name: "Крило заднє",
      nameEng: "Rear fender for electric scooter",
      material: "пластик",
      materialEng: "Plastic",
      madeInCountryCode: "UA",
      producerAndModel: "ONE TUNNE Model S",
      actualWeight: 700,
      amount: 2,
      measurementCode: "pcs",
    });
    // Персональні дані одержувача, примітки, стрічка подій і опис посилки не читаються взагалі.
    const text = JSON.stringify(s);
    for (const v of [PII.recipientName, PII.recipientPhone, PII.recipientEmail, PII.recipientStreet, PII.note, PII.parcelDescription]) expect(text).not.toContain(v);
    expect(text).not.toContain('"cost"');
  });

  it("deleted, broken and paged responses", () => {
    expect(ship({ deletedAt: "2026-12-11T00:00:00Z" }).deleted).toBe(true);
    expect(readListedShipment(null)).toBeNull();
    expect(readListedShipment([1])).toBeNull();
    const page = readListedShipmentsPage({ current_page: 2, last_page: "4", total: 160, items: [rawShipment(), "bad", null, { id: 7 }] });
    expect(page).toMatchObject({ currentPage: 2, lastPage: 4, total: 160 });
    expect(page.items.map((i) => i.id)).toEqual(["uuid-1", "7"]);
    expect(readListedShipmentsPage("oops")).toEqual({ currentPage: null, lastPage: null, total: null, items: [] });
    // Країна — лише 2 літери; інше — null.
    expect(ship({ recipient: { countryCode: "Poland" } }).recipientCountry).toBeNull();
  });
});

describe("helpers", () => {
  it("HS code: 8–10 digits only", () => {
    expect(reviewHsCode("8714.10.90.00")).toBe("8714109000");
    expect(reviewHsCode("871410")).toBeNull();
    expect(reviewHsCode("87141090001")).toBeNull();
    expect(reviewHsCode("8714 10 90")).toBe("87141090");
    expect(reviewHsCode(null)).toBeNull();
  });

  it("clientOrder tokens", () => {
    expect(clientOrderTokens("#1001, #1002")).toEqual(["#1001", "#1002"]);
    expect(clientOrderTokens("  ")).toEqual([]);
    expect(clientOrderTokens(null)).toEqual([]);
  });
});

describe("analysis: settings", () => {
  it("compares settings; sensitive values are shown (masked) only when they differ", () => {
    const r = analyzeNovaPostWaybills(
      input({
        shipments: [
          ship(),
          ship({ id: "u2", number: "2", sender: { countryCode: "UA", divisionId: "div-99", companyTin: "999", name: "Other Person", phone: "+380 50 000 0999", email: "OWNER.sender@example.invalid" } }, { incoterm: "DAP", payerFeesCustoms: "Recipient" }),
        ],
      }),
    );
    const row = (k: string) => r.settings.find((x) => x.key === k)!;
    expect(row("incoterm")).toMatchObject({ ours: "DDP", verdict: "mixed", theirs: [{ value: "DAP", n: 1 }, { value: "DDP", n: 1 }] });
    expect(row("payerFeesCustoms")).toMatchObject({ ours: "Sender", verdict: "mixed" });
    expect(row("exportReason")).toMatchObject({ verdict: "match" });
    expect(row("invoiceType")).toMatchObject({ verdict: "match" });
    expect(row("payerType")).toMatchObject({ verdict: "match" });
    expect(row("senderDivision")).toMatchObject({ ours: "72/17", verdict: "mixed", theirs: [{ value: "72/17", n: 1 }, { value: "id div-99", n: 1 }] });
    // Телефон і email порівнюються нормалізовано (той самий номер / регістр), інше — «different».
    expect(row("senderPhone")).toMatchObject({ sensitive: true, ours: null, oursFilled: true, verdict: "match", theirs: [{ value: "same", n: 2 }] });
    expect(row("senderEmail")).toMatchObject({ verdict: "match" });
    expect(row("senderName")).toMatchObject({ verdict: "mixed", theirs: [{ value: "different", n: 1 }, { value: "same", n: 1 }] });
    expect(row("senderTin")).toMatchObject({ verdict: "mixed" });
    expect(row("payerContract")).toMatchObject({ verdict: "match", ours: null });
    // Збіг — значень немає; розбіжність — значення для власника: назва й контакт як є, ЄДРПОУ — лише хвіст.
    for (const k of ["senderPhone", "senderEmail", "payerContract", "senderCompany"]) expect(row(k).shown).toBeUndefined();
    expect(row("senderName").shown).toEqual({
      ours: PII.senderName,
      theirs: [
        { value: "Other Person", n: 1 },
        { value: PII.senderName, n: 1 },
      ],
      distinct: 2,
    });
    expect(row("senderTin").shown).toEqual({ ours: "••••9876", theirs: [{ value: "••••", n: 1 }, { value: "••••9876", n: 1 }], distinct: 2 });

    // Повних реквізитів, контактів, договору й даних одержувача в результаті немає.
    const text = JSON.stringify(r);
    for (const v of [PII.recipientName, PII.recipientPhone, PII.recipientEmail, PII.recipientStreet, PII.note, PII.parcelDescription, PII.senderPhone, PII.senderEmail, PII.senderTin, PII.contract, PII.senderCompany]) {
      expect(text).not.toContain(v);
    }
  });

  it("a differing contract is shown masked; one cabinet value → candidate for «take from waybills»", () => {
    const other = { countryCode: "UA", divisionId: "div-77", companyTin: PII.senderTin, companyName: "ФОП Інший Відправник", name: "Інша Особа", phone: PII.senderPhone, email: PII.senderEmail };
    const r = analyzeNovaPostWaybills(
      input({
        shipments: [
          ship({ payerType: "ThirdPerson", payerContractNumber: "ДОГ-000123", sender: other }),
          ship({ id: "u2", number: "2", payerType: "ThirdPerson", payerContractNumber: "дог-000123", sender: other }),
          ship({ id: "u3", number: "3", payerType: "ThirdPerson", payerContractNumber: "ДОГ-000123", sender: { ...other, companyName: "фоп  інший відправник" } }),
        ],
      }),
    );
    const row = (k: string) => r.settings.find((x) => x.key === k)!;
    expect(row("payerType")).toMatchObject({ ours: "Sender", verdict: "differs", theirs: [{ value: "ThirdPerson", n: 3 }] });
    expect(row("payerContract").shown).toEqual({ ours: "••••5521", theirs: [{ value: "••••0123", n: 3 }], distinct: 1 });
    // Регістр і пробіли не роблять значення «іншим»: одне значення (найчастіше написання) на 3 накладні.
    expect(row("senderCompany").shown).toEqual({ ours: PII.senderCompany, theirs: [{ value: "ФОП Інший Відправник", n: 3 }], distinct: 1 });
    expect(row("senderName").shown).toEqual({ ours: PII.senderName, theirs: [{ value: "Інша Особа", n: 3 }], distinct: 1 });
    expect(JSON.stringify(r)).not.toContain("000123");
  });

  it("masks: tail for contract / company code / phone, first letter and domain for email", () => {
    expect(maskSensitive("CN-TEST-5521", "tail")).toBe("••••5521");
    expect(maskSensitive("+380 50 000 0999", "tail")).toBe("••••0999");
    expect(maskSensitive("123", "tail")).toBe("••••");
    expect(maskSensitive("Owner.Sender@Example.invalid", "email")).toBe("O•••@example.invalid");
    expect(maskSensitive("not-an-email", "email")).toBe("•••");
    expect(maskSensitive("  ФОП Тест  ", "none")).toBe("ФОП Тест");
  });

  it("payerFeesCustoms is compared only for EU recipients; domestic and deleted waybills are skipped", () => {
    const r = analyzeNovaPostWaybills(
      input({
        shipments: [
          ship({ id: "gb", recipient: { countryCode: "GB" } }, { payerFeesCustoms: "Recipient" }),
          ship({ id: "ua", recipient: { countryCode: "UA" } }),
          ship({ id: "del", deletedAt: "2026-12-12T00:00:00Z" }),
        ],
      }),
    );
    expect(r.shipments).toMatchObject({ read: 3, considered: 1, deleted: 1, domestic: 1 });
    expect(r.settings.find((x) => x.key === "payerFeesCustoms")).toMatchObject({ verdict: "no_data", theirs: [] });
    expect(r.countries).toEqual([{ value: "GB", n: 1 }]);
  });
});

describe("analysis: product customs data", () => {
  const fender = (id: string, title: string, sku: string, over: Partial<ReviewVariant> = {}) =>
    variant({ id, productId: "p1", productTitle: "Крило заднє", variantTitle: title, sku, ...over });
  const holder = (id: string, title: string, over: Partial<ReviewVariant> = {}) =>
    variant({ id, productId: "p2", productTitle: "Тримач телефону Pro", variantTitle: title, sku: `OT-PH-${title}`, ...over });

  it("one HS code across two products → filled for every variant without one; per-product values by SKU and title", () => {
    const shipments = [
      ship(),
      ship(
        { id: "u2", number: "3", clientOrder: null },
        {
          items: [
            { customerId: null, hsCode: "8714109000", name: "Тримач телефону Pro", nameEng: "Phone holder", materialEng: "Aluminium", madeInCountryCode: "UA", actualWeight: 120, amount: 1 },
          ],
        },
      ),
    ];
    const variants = [
      fender("1", "Model S", "OT-FK-S"),
      fender("2", "Model X", "OT-FK-X", { hsCode: "8714100000" }), // наявне значення не змінюється
      holder("3", "BLK"),
      holder("4", "WHT", { material: "Steel" }),
      variant({ id: "5", productId: "p3", productTitle: "Покришка", sku: "OT-TR" }),
    ];
    const r = analyzeNovaPostWaybills(input({ shipments, variants }));
    expect(r.products.single).toEqual({ hsCode: "8714109000", countryOfOrigin: "UA" });
    expect(r.products.missing).toMatchObject({ hsCode: 4, material: 4, customsDescription: 5, weightGrams: 5 });

    const plan = new Map(r.plan.map((p) => [p.shopifyVariantId, p]));
    // Model S (SKU): усе з його рядка. Model X у накладних немає (артикул вказує саме на Model S): лише значення,
    // однакові для всіх товарів (країна); HS не змінюється (уже є), опис і матеріал Model S на нього не переносяться.
    // HS-код НІКОЛИ не потрапляє в план (підтверджує власник) — лише лічильник підказок.
    expect(r.plan.some((p) => "hsCode" in p)).toBe(false);
    expect(r.products.fill.hsCode).toBe(0);
    expect(r.products.hsSuggested).toBe(4);
    expect(plan.get("gid://shopify/ProductVariant/1")).toEqual({
      shopifyVariantId: "gid://shopify/ProductVariant/1",
      label: "Крило заднє / Model S",
      countryOfOrigin: "UA",
      customsDescription: "Rear fender for electric scooter",
      customsDescriptionLocal: "Крило заднє",
      material: "Plastic",
    });
    expect(plan.get("gid://shopify/ProductVariant/2")).toEqual({ shopifyVariantId: "gid://shopify/ProductVariant/2", label: "Крило заднє / Model X", countryOfOrigin: "UA" });
    // Тримач (за назвою товару, обидва варіанти): матеріал наявний у WHT не змінюється.
    expect(plan.get("gid://shopify/ProductVariant/3")).toMatchObject({ material: "Aluminium", customsDescription: "Phone holder" });
    expect(plan.get("gid://shopify/ProductVariant/4")).not.toHaveProperty("material");
    // Покришки немає в накладних: лише значення, однакові для всіх товарів (країна; HS — лише підказка) — опис і матеріал
    // не вигадуються.
    expect(plan.get("gid://shopify/ProductVariant/5")).toEqual({ shopifyVariantId: "gid://shopify/ProductVariant/5", label: "Покришка", countryOfOrigin: "UA" });
    expect(r.products.matchedVariants).toBe(3);
  });

  it("values seen for a single product only are not spread to the catalog", () => {
    const r = analyzeNovaPostWaybills(
      input({
        shipments: [ship(), ship({ id: "u2", number: "4" })],
        variants: [variant({ id: "1", productId: "p1", sku: "OT-FK-S" }), variant({ id: "2", productId: "p9", sku: "OTHER" })],
      }),
    );
    expect(r.products.single).toEqual({});
    expect(r.plan.map((p) => p.shopifyVariantId)).toEqual(["gid://shopify/ProductVariant/1"]);
  });

  it("different values for the same variant → conflict, not filled", () => {
    const r = analyzeNovaPostWaybills(
      input({
        shipments: [
          ship(),
          ship({ id: "u2", number: "5" }, { items: [{ customerId: "OT-FK-S", hsCode: "8714100000", nameEng: "Rear fender for electric scooter", materialEng: "PLASTIC" }] }),
          ship({ id: "u3", number: "51" }),
        ],
        variants: [variant({ id: "1", productId: "p1", sku: "OT-FK-S" })],
      }),
    );
    expect(r.products.conflicts.hsCode).toBe(1);
    // Регістр і пробіли не роблять значення «іншим»; береться найчастіше написання (Plastic ×2, PLASTIC ×1).
    expect(r.products.conflicts.material).toBe(0);
    expect(r.plan[0]).not.toHaveProperty("hsCode");
    expect(r.plan[0]).toMatchObject({ material: "Plastic", customsDescription: "Rear fender for electric scooter" });
  });

  it("material only from materialEng; description longer than the app limit is skipped; no gid → no plan row", () => {
    const r = analyzeNovaPostWaybills(
      input({
        shipments: [ship({}, { items: [{ customerId: "OT-FK-S", name: "Крило", nameEng: "x".repeat(201), material: "пластик", madeInCountryCode: "UA" }] })],
        variants: [variant({ id: "1", productId: "p1", sku: "OT-FK-S" }), variant({ id: "2", productId: "p1", sku: "NOGID", gid: null })],
      }),
    );
    expect(r.plan).toEqual([{ shopifyVariantId: "gid://shopify/ProductVariant/1", label: "Product", countryOfOrigin: "UA", customsDescriptionLocal: "Крило" }]);
    expect(r.products.materialsLocal).toEqual([{ value: "пластик", n: 1 }]);
    expect(r.products.materials).toEqual([]);
  });

  it("matches by Shopify variant / product number in customerId and by the only line of the order", () => {
    const orders: ReviewOrder[] = [
      { orderNumber: "#1001", shopifyOrderId: "gid://shopify/Order/501", status: "delivered", hasAppWaybill: false, needsWaybill: false, lines: [{ variantId: "3", title: "Bag", variantTitle: "Black", sku: null }] },
    ];
    const r = analyzeNovaPostWaybills(
      input({
        shipments: [
          ship({}, { items: [{ customerId: null, hsCode: "4202920000", nameEng: "Handlebar bag", materialEng: "Polyester", amount: 1, actualWeight: 260 }] }),
          ship({ id: "u2", number: "6", clientOrder: null }, { items: [{ customerId: "77", nameEng: "Light set", materialEng: "Plastic" }] }),
          ship({ id: "u3", number: "7", clientOrder: null }, { items: [{ customerId: "gid://shopify/Product/88", nameEng: "Tyre", materialEng: "Rubber" }] }),
        ],
        variants: [
          variant({ id: "3", productId: "p3", productTitle: "Bag", variantTitle: "Black", weightGrams: 250 }),
          variant({ id: "77", productId: "p7" }),
          variant({ id: "81", productId: "p88" }),
          variant({ id: "82", productId: "p88" }),
        ],
        orders,
      }),
    );
    const plan = new Map(r.plan.map((p) => [p.shopifyVariantId, p]));
    expect(plan.get("gid://shopify/ProductVariant/3")).toMatchObject({ material: "Polyester" });
    expect(plan.get("gid://shopify/ProductVariant/3")).not.toHaveProperty("hsCode");
    expect(r.products.hsSuggested).toBe(1);
    expect(plan.get("gid://shopify/ProductVariant/77")).toMatchObject({ material: "Plastic", customsDescription: "Light set" });
    expect(plan.get("gid://shopify/ProductVariant/81")).toMatchObject({ material: "Rubber" });
    expect(plan.get("gid://shopify/ProductVariant/82")).toMatchObject({ material: "Rubber" });
    // Вага лише порівнюється: 260 vs 250 — у межах 30 %.
    expect(r.products.weights).toEqual({ compared: 1, differ: 0, observedForMissing: 0 });
    expect(r.orders).toMatchObject({ withClientOrder: 1, matched: 1, duplicateRisk: 0 });
  });
});

describe("analysis: orders, parcels, tracking", () => {
  it("orders that already have a cabinet waybill but would get one in the app → duplicate risk", () => {
    const orders: ReviewOrder[] = [
      { orderNumber: "#1001", shopifyOrderId: null, status: "paid", hasAppWaybill: false, needsWaybill: true, lines: [] },
      { orderNumber: "#1002", shopifyOrderId: null, status: "paid", hasAppWaybill: true, needsWaybill: true, lines: [] },
      { orderNumber: "#1003", shopifyOrderId: "gid://shopify/Order/9003", status: "awaiting_review", hasAppWaybill: false, needsWaybill: true, lines: [] },
    ];
    const r = analyzeNovaPostWaybills(
      input({
        shipments: [ship(), ship({ id: "2", number: "8", clientOrder: "1002" }), ship({ id: "3", number: "9", clientOrder: "9003" }), ship({ id: "4", number: "10", clientOrder: "#7777" })],
        orders,
      }),
    );
    expect(r.orders).toMatchObject({ withClientOrder: 4, matched: 3, duplicateRisk: 2, duplicateRiskOrders: ["#1001", "#1003"] });
    // Формат номерів замовлень у накладних (без самих номерів) і період накладних із номером.
    expect(r.orders.shapes).toEqual([
      { value: "#9999", n: 2 },
      { value: "9999", n: 2 },
    ]);
    expect(r.orders.from).toBe("2026-12-10T10:00:00.000000Z");
    expect(JSON.stringify(r.orders.shapes)).not.toMatch(/1001|7777/);
  });

  it("an app order number with a prefix (#OT1234) matches a cabinet clientOrder with digits only", () => {
    const r = analyzeNovaPostWaybills(
      input({
        shipments: [ship({ clientOrder: "1234" })],
        orders: [{ orderNumber: "#OT1234", shopifyOrderId: null, status: "paid", hasAppWaybill: false, needsWaybill: true, lines: [] }],
      }),
    );
    expect(r.orders).toMatchObject({ matched: 1, duplicateRisk: 1, duplicateRiskOrders: ["#OT1234"] });
  });

  it("value shapes hide the value; list statuses map to app statuses; EU waybills are counted", () => {
    expect(valueShape("#1234")).toBe("#9999");
    expect(valueShape("NPLV0123456789")).toBe("AAAA9999999999");
    expect(valueShape(" ОТ-12/3 ")).toBe("AA-99/9");
    expect(valueShape("a b")).toBe("A·A");
    expect(valueShape("1".repeat(30))).toBe(`${"9".repeat(24)}…`);
    const r = analyzeNovaPostWaybills(
      input({
        shipments: [
          ship(),
          ship({ id: "2", number: "12", recipient: { countryCode: "US" }, onlineTracking: { tracking_status_code: "4242" } }),
          ship({ id: "3", number: "13", onlineTracking: null }),
        ],
      }),
    );
    expect(r.shipments.eu).toBe(2);
    // Накладна без onlineTracking не враховується; коди → статуси застосунку тим самим відображенням, що й відстеження.
    expect(r.tracking.codes).toEqual([
      { value: "1", n: 1 },
      { value: "4242", n: 1 },
    ]);
    const expected = [mapNovaPostTrackingCode("1"), mapNovaPostTrackingCode("4242")];
    expect(r.tracking.statuses.map((c) => c.value).sort()).toEqual([...new Set(expected)].sort());
    expect(r.tracking.statuses.reduce((sum, c) => sum + c.n, 0)).toBe(2);
  });

  it("parcel sizes (any orientation) are matched to boxes; weights and tracking codes are summarized", () => {
    const r = analyzeNovaPostWaybills(
      input({
        shipments: [
          ship(),
          ship({ id: "2", number: "11", parcels: [{ length: 100, width: 300, height: 200, actual_weight: 650 }, { length: 0, width: 1, height: 1 }], onlineTracking: { tracking_status_code: "4242" } }),
        ],
        boxes: [{ name: "Box M", lengthMm: 200, widthMm: 100, heightMm: 300 }],
      }),
    );
    expect(r.parcels.sizes).toEqual([{ size: "300×200×100", n: 2, box: "Box M" }]);
    expect(r.parcels.weightGrams).toEqual({ min: 450, median: 550, max: 650 });
    expect(r.parcels.perShipment).toEqual([{ value: "1", n: 1 }, { value: "2", n: 1 }]);
    expect(r.tracking.undocumented).toEqual(["4242"]);
    expect(r.services).toEqual([{ value: "Parcel", n: 2 }]);
  });
});

describe("conclusions for the owner", () => {
  const shapes = (...v: string[]) => v.map((value) => ({ value, n: 1 }));
  const probe = (kind: string, status: number | null, found: number, sh: string[] = []) => ({ kind, status, found, shapes: shapes(...sh) });
  const base = { requested: 5, returned: 0, error: null, requestedShapes: shapes("99999999999999"), probes: [] as ReturnType<typeof probe>[] };

  it("HS code is not an auto-fill field", () => {
    expect(REVIEW_AUTO_FILL_FIELDS).not.toContain("hsCode");
  });

  it("tracking conclusion from the check and probes", () => {
    expect(trackingDiagnosis({ ...base, requested: 0 })).toBe("no_numbers");
    expect(trackingDiagnosis({ ...base, returned: 3 })).toBe("ok");
    expect(trackingDiagnosis({ ...base, error: "unavailable: timeout" })).toBe("error");
    const notFound = [probe("tracking_numbers", 404, 0), probe("tracking_history", 404, 0), probe("list_numbers", 200, 5, ["99999999999999"])];
    expect(trackingDiagnosis({ ...base, probes: [...notFound, probe("tracking_ids", 200, 5)] })).toBe("ids_work");
    expect(trackingDiagnosis({ ...base, probes: [...notFound, probe("tracking_world", 200, 5)] })).toBe("world_works");
    expect(trackingDiagnosis({ ...base, probes: [probe("tracking_numbers", 404, 0), probe("tracking_history", 200, 5)] })).toBe("history_works");
    // 200 з номерами іншого формату (AAAA + 10 цифр замість 14 цифр).
    expect(trackingDiagnosis({ ...base, probes: [probe("tracking_numbers", 200, 0, ["AAAA9999999999"]), probe("list_numbers", 200, 5)] })).toBe("format_mismatch");
    expect(trackingDiagnosis({ ...base, probes: notFound })).toBe("list_only");
    expect(trackingDiagnosis({ ...base, probes: [probe("tracking_numbers", 404, 0), probe("list_numbers", 200, 0)] })).toBe("not_found");
  });

  it("order match conclusion: older waybills, different formats, compatible but not found", () => {
    const app = { total: 120, from: "2026-10-20T08:00:00.000Z", to: "2026-12-27T10:00:00.000Z", shapes: shapes("#9999") };
    const o = { withClientOrder: 80, matched: 0, shapes: shapes("#9999"), from: "2026-03-01 10:00:00", to: "2026-12-20 10:00:00" };
    expect(orderMatchDiagnosis({ ...o, withClientOrder: 0 }, app)).toBe("no_client_order");
    expect(orderMatchDiagnosis({ ...o, matched: 3 }, app)).toBe("matched");
    expect(orderMatchDiagnosis(o, { ...app, total: 0 })).toBe("no_app_orders");
    expect(orderMatchDiagnosis({ ...o, to: "2026-10-19 23:00:00" }, app)).toBe("older_than_app_orders");
    // Інша довжина номера (6 цифр проти 4) → формати різні; id замовлення Shopify (13 цифр) — сумісний.
    expect(orderMatchDiagnosis({ ...o, shapes: shapes("999999") }, app)).toBe("formats_differ");
    expect(orderMatchDiagnosis({ ...o, shapes: shapes("9999999999999") }, app)).toBe("not_found");
    expect(orderMatchDiagnosis({ ...o, shapes: shapes("9999") }, app)).toBe("not_found");
  });
});
