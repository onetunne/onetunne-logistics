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
  countShapes,
  LEGAL_SENDER_MIN_WAYBILLS,
  maskSensitive,
  REVIEW_AUTO_FILL_FIELDS,
  REVIEW_LIST_LIMIT,
  REVIEW_ORDERS_LIMIT,
  REVIEW_TAILS_LIMIT,
  reviewHsCode,
  type ReviewInput,
  type ReviewOrder,
  type ReviewSettings,
  type ReviewShopifyOrders,
  type ReviewVariant,
} from "~/modules/carrier-review/nova-post-review";
import type { WaybillMatch } from "~/modules/carrier-review/waybill-order-match";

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
/** Текст, який людина могла вписати в номер замовлення: ім'я. У результат звірки не потрапляє ні clientOrder, ні customerNumber. */
const TYPED = { clientOrder: "Qwerty Clientovych 1001", customerNumber: "Asdfgh Customerenko" };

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
    paymentStatus: "NeedPay",
    parcels: [{ number: "20450000000011", length: 300, width: 200, height: 100, actual_weight: 450, parcel_description: PII.parcelDescription }],
    services: [
      { service_type: "MainService", service_name: "Parcel", payer_type: "Sender", payment_status: "NeedPay", cost: 777.55 },
      { service_type: "AdditionalServices", service_name: "Insurance", payer_type: "Recipient", payment_status: "FreeOfCharge" },
      { service_name: "without a type" },
    ],
    onlineTracking: { tracking_status_code: "1" },
    tracking: [{ settlementName: "Warszawa", note: PII.note }],
    invoice: {
      type: "Invoice",
      customerNumber: "INV-1001",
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

const SHOPIFY: ReviewShopifyOrders = { orders: 0, fulfilled: 0, withNumber: 0, withoutNumber: 0, notRead: 0, queued: 0, capped: false };
const input = (over: Partial<ReviewInput>): ReviewInput => ({
  shipments: [],
  settings: SETTINGS,
  variants: [],
  orders: [],
  matches: new Map(),
  shopify: SHOPIFY,
  shapes: { shopifyTracking: [], order: [] },
  boxes: [],
  ...over,
});
/** Результат зіставлення накладної (його рахує waybill-order-match.ts — окремі тести). */
const matched = (...orderIds: string[]): WaybillMatch => ({ kind: "matched", by: "tracking_number", orderIds, warnings: [], possible: [] });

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
      parcels: [{ number: "20450000000011", lengthMm: 300, widthMm: 200, heightMm: 100, weightGrams: 450 }],
      mainServices: ["Parcel"],
      trackingCode: "1",
      customerNumber: "INV-1001",
      paymentStatus: "NeedPay",
      services: [
        { type: "MainService", name: "Parcel", payerType: "Sender", paymentStatus: "NeedPay" },
        { type: "AdditionalServices", name: "Insurance", payerType: "Recipient", paymentStatus: "FreeOfCharge" },
      ],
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
    expect(text).not.toContain("777.55");
  });

  it("deleted, broken and paged responses", () => {
    // deletedAt при іншому статусі — незрозуміло (так позначають і чинну накладну): не видалена, а «спитати людину».
    expect(ship({ deletedAt: "2026-12-11T00:00:00Z" })).toMatchObject({ deleted: false, deletionUnclear: true });
    expect(ship({ status: undefined, deletedAt: "2026-12-11T00:00:00Z" })).toMatchObject({ deleted: true, deletionUnclear: false });
    // Документація називає статус Deleted: без deletedAt накладна теж видалена (як у пошуку за reference, mapping.ts).
    expect(ship({ status: "Deleted" }).deleted).toBe(true);
    expect(ship({ status: "Draft" }).deleted).toBe(false);
    expect(readListedShipment(null)).toBeNull();
    expect(readListedShipment([1])).toBeNull();
    const page = readListedShipmentsPage({ current_page: 2, last_page: "4", total: 160, items: [rawShipment(), "bad", null, { id: 7 }] })!;
    expect(page).toMatchObject({ currentPage: 2, lastPage: 4, total: 160 });
    expect(page.items.map((i) => i.id)).toEqual(["uuid-1", "7"]);
    // Відповідь без списку — це не «накладних немає».
    expect(readListedShipmentsPage("oops")).toBeNull();
    expect(readListedShipmentsPage({ errors: ["x"] })).toBeNull();
    expect(readListedShipmentsPage({ currentPage: 1, lastPage: 3, total: 5, items: [] })).toMatchObject({ currentPage: 1, lastPage: 3, total: 5, rows: 0 });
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

  it("shapes are counted without the values; empty ones are skipped", () => {
    expect(countShapes(["#1001", " #1002", "AB-7", "", "  ", null, undefined])).toEqual([
      { value: "#9999", n: 2 },
      { value: "AA-9", n: 1 },
    ]);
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
          ship({ payerContractNumber: "ДОГ-000123", sender: other }),
          ship({ id: "u2", number: "2", payerContractNumber: "дог-000123", sender: other }),
          ship({ id: "u3", number: "3", payerContractNumber: "ДОГ-000123", sender: { ...other, companyName: "фоп  інший відправник" } }),
        ],
      }),
    );
    const row = (k: string) => r.settings.find((x) => x.key === k)!;
    expect(row("payerContract")).toMatchObject({ verdict: "differs", theirs: [{ value: "different", n: 3 }] });
    expect(row("payerContract")).not.toHaveProperty("otherPayer");
    expect(row("payerContract").shown).toEqual({ ours: "••••5521", theirs: [{ value: "••••0123", n: 3 }], distinct: 1 });
    // Регістр і пробіли не роблять значення «іншим»: одне значення (найчастіше написання) на 3 накладні.
    expect(row("senderCompany").shown).toEqual({ ours: PII.senderCompany, theirs: [{ value: "ФОП Інший Відправник", n: 3 }], distinct: 1 });
    expect(row("senderName").shown).toEqual({ ours: PII.senderName, theirs: [{ value: "Інша Особа", n: 3 }], distinct: 1 });
    expect(JSON.stringify(r)).not.toContain("000123");
  });

  it("the contract is compared only in waybills with our payer: a third party's contract is neither ours nor shown", () => {
    const third = { payerType: "ThirdPerson", payerContractNumber: "THIRD-PARTY-8899" };
    const r = analyzeNovaPostWaybills(
      input({
        shipments: [ship(), ship({ id: "u2", number: "2", ...third }), ship({ id: "u3", number: "3", ...third }), ship({ id: "u4", number: "4", payerType: null, payerContractNumber: "UNKNOWN-7766" })],
      }),
    );
    const row = (k: string) => r.settings.find((x) => x.key === k)!;
    // Свій договір збігається: накладні, які оплатив хтось інший, розбіжності не створюють — вони лише пораховані.
    expect(row("payerContract")).toMatchObject({ verdict: "match", theirs: [{ value: "same", n: 1 }], otherPayer: 2 });
    expect(row("payerContract").shown).toBeUndefined();
    expect(row("payerType")).toMatchObject({ verdict: "mixed" });
    // Усі накладні оплачує інша компанія: про наш договір вони нічого не кажуть.
    const others = analyzeNovaPostWaybills(input({ shipments: [ship(third)] })).settings.find((x) => x.key === "payerContract")!;
    expect(others).toMatchObject({ verdict: "no_data", theirs: [], otherPayer: 1 });
    for (const text of [JSON.stringify(r), JSON.stringify(others)]) expect(text).not.toMatch(/8899|7766/);
  });

  it("masks: tail for contract / company code / phone, first letter and domain for email", () => {
    expect(maskSensitive("CN-TEST-5521", "tail")).toBe("••••5521");
    expect(maskSensitive("+380 50 000 0999", "tail")).toBe("••••0999");
    expect(maskSensitive("123", "tail")).toBe("••••");
    expect(maskSensitive("Owner.Sender@Example.invalid", "email")).toBe("O•••@example.invalid");
    expect(maskSensitive("not-an-email", "email")).toBe("•••");
    expect(maskSensitive("  ФОП Тест  ", "none")).toBe("ФОП Тест");
  });

  it("domestic and deleted waybills are skipped; duty payer is compared for every country", () => {
    const r = analyzeNovaPostWaybills(
      input({
        shipments: [
          ship({ id: "gb", recipient: { countryCode: "GB" } }, { payerFeesCustoms: "Recipient" }),
          ship({ id: "ua", recipient: { countryCode: "UA" } }),
          ship({ id: "del", status: "Deleted", deletedAt: "2026-12-12T00:00:00Z" }),
        ],
      }),
    );
    expect(r.shipments).toMatchObject({ read: 3, considered: 1, deleted: 1, domestic: 1 });
    expect(r.settings.find((x) => x.key === "payerFeesCustoms")).toMatchObject({ theirs: [{ value: "Recipient", n: 1 }] });
    expect(r.countries).toEqual([{ value: "GB", n: 1 }]);
  });
});

describe("analysis: product customs data", () => {
  const fender = (id: string, title: string, sku: string, over: Partial<ReviewVariant> = {}) =>
    variant({ id, productId: "p1", productTitle: "Крило заднє", variantTitle: title, sku, ...over });
  const holder = (id: string, title: string, over: Partial<ReviewVariant> = {}) =>
    variant({ id, productId: "p2", productTitle: "Тримач телефону Pro", variantTitle: title, sku: `OT-PH-${title}`, ...over });

  it("values are taken only from waybill lines of the same product (SKU, title); a value common to all waybills is only shown", () => {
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
    // Model S (SKU): усе з його рядка. Model X у накладних немає (артикул вказує саме на Model S): нічого, навіть значення,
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
    expect(plan.get("gid://shopify/ProductVariant/2")).toBeUndefined();
    // Тримач (за назвою товару, обидва варіанти): матеріал наявний у WHT не змінюється.
    expect(plan.get("gid://shopify/ProductVariant/3")).toMatchObject({ material: "Aluminium", customsDescription: "Phone holder" });
    expect(plan.get("gid://shopify/ProductVariant/4")).not.toHaveProperty("material");
    // Покришки немає в накладних: нічого не заповнюється (країна, опис і матеріал іншого товару невідомі).
    expect(plan.get("gid://shopify/ProductVariant/5")).toBeUndefined();
    expect(r.products.matchedVariants).toBe(3);
  });

  it("a material or description seen on lines of different products is the other app's default for all lines: nobody gets it", () => {
    const bar = (sku: string) => ({ customerId: sku, hsCode: "8714999000", name: "Тюнинг", nameEng: "Tuning part", material: "сталь", materialEng: "steel", madeInCountryCode: "UA", actualWeight: 1800, amount: 1 });
    const r = analyzeNovaPostWaybills(
      input({
        shipments: [ship({ id: "a", number: "11" }, { items: [bar("BAR-A")] }), ship({ id: "b", number: "12" }, { items: [bar("BAR-B")] })],
        variants: [
          variant({ id: "1", productId: "p1", productTitle: "WHEELIE BAR A", sku: "BAR-A" }),
          variant({ id: "2", productId: "p2", productTitle: "WHEELIE BAR B", sku: "BAR-B" }),
          variant({ id: "3", productId: "p3", productTitle: "WINTER BOX", sku: "BOX" }),
          variant({ id: "4", productId: "p4", productTitle: "Футболка", sku: "TEE" }),
        ],
      }),
    );
    // «steel» і «Tuning part» стоять у рядках двох різних товарів — це значення «для всіх», а не дані товару. Сталь
    // WHEELIE BAR ставить окреме правило (products/wheelie-bar-material.server.ts), решту вирішує власник.
    expect(r.plan.map(({ label: _label, ...p }) => p)).toEqual([
      { shopifyVariantId: "gid://shopify/ProductVariant/1", countryOfOrigin: "UA" },
      { shopifyVariantId: "gid://shopify/ProductVariant/2", countryOfOrigin: "UA" },
    ]);
    expect(r.products.fill).toMatchObject({ material: 0, customsDescription: 0, customsDescriptionLocal: 0, countryOfOrigin: 2 });
    expect(r.products.single).toEqual({ hsCode: "8714999000", countryOfOrigin: "UA" });
  });

  it("a non-steel product shipped with the other app's default material does not become «steel»; its own different value is taken", () => {
    const line = (customerId: string, nameEng: string, materialEng: string) => ({ customerId, nameEng, materialEng, amount: 1, actualWeight: 500 });
    const r = analyzeNovaPostWaybills(
      input({
        shipments: [
          ship({ id: "a", number: "11" }, { items: [line("BAR", "Anti-tip support bar", "steel")] }),
          ship({ id: "b", number: "12" }, { items: [line("DAMPER", "Steering stabiliser", "Steel")] }),
          ship({ id: "c", number: "13" }, { items: [line("BOX", "Storage box", "plastic, metal, rubber")] }),
        ],
        variants: [
          variant({ id: "1", productId: "p1", productTitle: "WHEELIE BAR", sku: "BAR" }),
          variant({ id: "2", productId: "p2", productTitle: "Steering damper", sku: "DAMPER" }),
          variant({ id: "3", productId: "p3", productTitle: "WINTER BOX", sku: "BOX" }),
        ],
      }),
    );
    expect(r.plan.map((p) => [p.shopifyVariantId, p.material, p.customsDescription])).toEqual([
      ["gid://shopify/ProductVariant/1", undefined, "Anti-tip support bar"],
      ["gid://shopify/ProductVariant/2", undefined, "Steering stabiliser"],
      ["gid://shopify/ProductVariant/3", "plastic, metal, rubber", "Storage box"],
    ]);
  });

  it("the product title in a waybill is not taken as the customs description (the app never substitutes the title)", () => {
    const r = analyzeNovaPostWaybills(
      input({
        shipments: [
          ship({ id: "a", number: "11", clientOrder: null }, { items: [{ customerId: null, name: "Сталева опора", nameEng: "WHEELIE BAR PLUS", madeInCountryCode: "UA" }] }),
          ship({ id: "b", number: "12", clientOrder: null }, { items: [{ customerId: "BOX-R", nameEng: "WINTER BOX - Red", materialEng: "Plastic" }] }),
        ],
        variants: [
          variant({ id: "1", productId: "p1", productTitle: "WHEELIE BAR PLUS", sku: "BAR" }),
          variant({ id: "2", productId: "p2", productTitle: "WINTER BOX", variantTitle: "Red", sku: "BOX-R" }),
        ],
      }),
    );
    expect(r.plan.map(({ label: _label, ...p }) => p)).toEqual([
      { shopifyVariantId: "gid://shopify/ProductVariant/1", countryOfOrigin: "UA", customsDescriptionLocal: "Сталева опора" },
      { shopifyVariantId: "gid://shopify/ProductVariant/2", material: "Plastic" },
    ]);
    expect(r.products.missing.customsDescription).toBe(2);
    expect(r.products.fill.customsDescription).toBe(0);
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
    const orders: ReviewOrder[] = [{ id: "o1", orderNumber: "#1001", hasAppWaybill: false, needsWaybill: false, lines: [{ variantId: "3", title: "Bag", variantTitle: "Black", sku: null }] }];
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
        matches: new Map([["uuid-1", matched("o1")]]),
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
  });

  it("the order shows what is in the parcel only if it is the single order of the waybill and there is no warning", () => {
    const lines = [{ variantId: "3", title: "Bag", variantTitle: null, sku: null }];
    const orders: ReviewOrder[] = ["o1", "o2"].map((id, i) => ({ id, orderNumber: `#100${i}`, hasAppWaybill: false, needsWaybill: false, lines }));
    const run = (m: WaybillMatch | null) =>
      analyzeNovaPostWaybills(
        input({
          shipments: [ship({}, { items: [{ customerId: null, nameEng: "Handlebar bag", materialEng: "Polyester" }] })],
          variants: [variant({ id: "3", productId: "p3" })],
          orders,
          matches: new Map(m ? [["uuid-1", m]] : []),
        }),
      ).products.matchedLines;
    expect(run(matched("o1"))).toBe(1);
    expect(run(matched("o1", "o2"))).toBe(0);
    expect(run({ kind: "matched", by: "tracking_number", orderIds: ["o1"], warnings: ["country"], possible: [] })).toBe(0);
    expect(run({ kind: "unmatched", reason: "unconfirmed_format", possible: ["o1"] })).toBe(0);
    expect(run(null)).toBe(0);
  });
});

describe("analysis: orders", () => {
  const order = (n: number, over: Partial<ReviewOrder> = {}): ReviewOrder => ({ id: `o${n}`, orderNumber: `#${n}`, hasAppWaybill: false, needsWaybill: true, lines: [], ...over });
  const ships = (n: number, over: (i: number) => Record<string, unknown> = () => ({})) =>
    Array.from({ length: n }, (_, i) => ship({ id: `s${i}`, number: `2045000000${String(i).padStart(4, "0")}`, createdAt: new Date(Date.UTC(2026, 11, 1) + i * 3_600_000).toISOString(), ...over(i) }));

  it("orders that already have a cabinet waybill but would get one in the app → duplicate risk", () => {
    const orders = [order(1001), order(1002, { hasAppWaybill: true }), order(1003), order(1004, { needsWaybill: false })];
    const matches = new Map([
      ["s0", matched("o1001")],
      ["s1", matched("o1002")],
      ["s2", matched("o1003")],
      ["s3", matched("o1003")],
      ["s4", matched("o1004")],
      ["s5", { kind: "unmatched", reason: "unconfirmed_format", possible: ["o1001"] } satisfies WaybillMatch],
      ["s6", { kind: "unmatched", reason: "not_found", possible: [] } satisfies WaybillMatch],
    ]);
    const shopify = { ...SHOPIFY, orders: 40, fulfilled: 30, withNumber: 25, withoutNumber: 3, notRead: 2, queued: 2 };
    const r = analyzeNovaPostWaybills(input({ shipments: ships(8), orders, matches, shopify, shapes: { shopifyTracking: [{ value: "99999999999999", n: 25 }], order: [{ value: "#9999", n: 40 }] } }));
    // Накладні й замовлення — різні числа: на #1003 дві накладні. #1002 має накладну застосунку, #1004 її вже не потребує.
    expect(r.orders).toMatchObject({
      waybills: 8,
      matched: 5,
      by: { tracking_number: 5, app_shipment: 0, shopify_order_id: 0, order_name: 0, order_digits: 0 },
      // Накладна без результату зіставлення (s7) — «немає номера».
      unmatched: { unconfirmed_format: 1, not_found: 1, no_identifier: 1 },
      orders: 4,
      several: ["#1003"],
      risk: { total: 2, orders: ["#1001", "#1003"] },
      // Останні 4 цифри незіставлених, найновіші перші.
      unmatchedTails: ["0007", "0006", "0005"],
      shopify,
      from: "2026-12-01T00:00:00.000Z",
      to: "2026-12-01T07:00:00.000Z",
    });
    expect(r.orders.shapes).toMatchObject({ waybill: [{ value: "99999999999999", n: 8 }], shopifyTracking: [{ value: "99999999999999", n: 25 }], order: [{ value: "#9999", n: 40 }] });
  });

  it("the text a person typed as the order number never reaches the result: only its shape", () => {
    const r = analyzeNovaPostWaybills(input({ shipments: [ship({ clientOrder: TYPED.clientOrder }, { customerNumber: TYPED.customerNumber }), ship({ id: "u2", number: "2" })] }));
    const text = JSON.stringify(r);
    for (const v of [...TYPED.clientOrder.split(" "), ...TYPED.customerNumber.split(" "), "#1001", "INV-1001"]) expect(text).not.toContain(v);
    expect(r.orders.shapes.clientOrder).toEqual([
      { value: "#9999", n: 1 },
      { value: "AAAAAA·AAAAAAAAAAA·9999", n: 1 },
    ]);
    expect(r.orders.shapes.customerNumber).toEqual([
      { value: "AAA-9999", n: 1 },
      { value: "AAAAAA·AAAAAAAAAAAA", n: 1 },
    ]);
  });

  it("lists are limited, totals are not", () => {
    const orders = Array.from({ length: 60 }, (_, i) => order(2000 + i));
    const matches = new Map(orders.map((o, i) => [`s${i}`, matched(o.id)]));
    const r = analyzeNovaPostWaybills(input({ shipments: ships(120), orders, matches }));
    expect(r.orders).toMatchObject({ waybills: 120, matched: 60, orders: 60 });
    expect(r.orders.risk.total).toBe(60);
    expect(r.orders.risk.orders).toHaveLength(REVIEW_ORDERS_LIMIT);
    expect(r.orders.risk.orders[0]).toBe("#2000");
    expect(r.orders.unmatchedTails).toHaveLength(REVIEW_TAILS_LIMIT);
  });

  it("unmatched waybills created before the app's first order are counted apart: they cannot have a pair", () => {
    // Накладні 01.12 00:00, 01:00, … 05:00; s1 зіставлено.
    const shipments = [...ships(6), ...ships(1, () => ({ id: "s6", createdAt: null }))];
    const orders = [order(1001)];
    const matches = new Map([["s1", matched("o1001")]]);
    const older = (firstOrderAt?: string | null) => analyzeNovaPostWaybills(input({ shipments, orders, matches, firstOrderAt })).orders.older;
    // Допуск зіставлення — доба: накладна може бути створена за день до замовлення.
    expect(older("2026-12-02T03:00:00.000Z")).toBe(2); // s0, s2 (s1 зіставлено, s3 — рівно за добу, вона ще могла б підійти)
    expect(older("2026-12-20T00:00:00.000Z")).toBe(5);
    expect(older("2026-12-01T00:00:00.000Z")).toBe(0);
    // Дата першого замовлення невідома — нічого не стверджуємо.
    expect(older(null)).toBeUndefined();
    expect(older()).toBeUndefined();
  });

  it("domestic, inbound and deleted waybills do not count", () => {
    const shipments = ships(4, (i) => [{}, { recipient: { countryCode: "UA" } }, { sender: { countryCode: "DE" }, recipient: { countryCode: "UA" } }, { status: "Deleted" }][i]!);
    const matches = new Map(shipments.map((s) => [s.id!, matched("o1001")]));
    expect(analyzeNovaPostWaybills(input({ shipments, matches, orders: [order(1001)] })).orders).toMatchObject({ waybills: 1, matched: 1, orders: 1, several: [] });
  });
});

describe("analysis: legal sender, payments, terms", () => {
  const TIN = PII.senderTin;
  const NAME = "ФОП Тестовий Відправник";
  const sent = (n: number, sender: (i: number) => Record<string, unknown>) =>
    Array.from({ length: n }, (_, i) => ship({ id: `s${i}`, number: `1${i}`, sender: { countryCode: "UA", companyTin: TIN, companyName: NAME, ...sender(i) } }));
  const legal = (shipments: ListedShipment[], tin = TIN) =>
    analyzeNovaPostWaybills(input({ shipments, settings: { ...SETTINGS, shipper: { ...SETTINGS.shipper, companyTin: tin } } })).legalSender;

  it("one name in enough waybills with our tax id → the most frequent spelling", () => {
    // Регістр, лапки й зайві пробіли не роблять назву іншою; ІПН порівнюється за цифрами.
    const spelling = (i: number) => (i === 0 ? { companyName: "фоп  тестовий відправник" } : i === 1 ? { companyTin: `${TIN.slice(0, 4)} ${TIN.slice(4)}` } : {});
    expect(legal(sent(5, spelling))).toEqual({ name: NAME, waybills: 5 });
    // Накладні іншого відправника (інший ІПН) не заважають і не рахуються.
    expect(legal([...sent(5, () => ({})), ...sent(3, () => ({ companyTin: "9999999999", companyName: "ТОВ Інше" })).map((x, i) => ({ ...x, id: `x${i}` }))])).toEqual({ name: NAME, waybills: 5 });
  });

  it("two names, another tax id, too few waybills, a name longer than Nova Post accepts, a private sender → nothing", () => {
    expect(legal(sent(9, (i) => (i === 4 ? { companyName: "ФОП Інший Відправник" } : {})))).toBeNull();
    expect(legal(sent(9, () => ({ companyTin: "9999999999" })))).toBeNull();
    expect(legal(sent(LEGAL_SENDER_MIN_WAYBILLS - 1, () => ({})))).toBeNull();
    expect(legal(sent(9, () => ({ companyName: "Т".repeat(101) })))).toBeNull();
    expect(legal(sent(9, () => ({ companyName: "Т".repeat(100) })))).toEqual({ name: "Т".repeat(100), waybills: 9 });
    expect(legal(sent(9, () => ({ companyName: "  " })))).toBeNull();
    // Відправник у налаштуваннях — не організація: ЄДРПОУ/ІПН для порівняння немає.
    expect(legal(sent(9, () => ({})), "")).toBeNull();
    // Видалені й внутрішні накладні назву не доводять.
    expect(legal(sent(9, () => ({})).map((x) => ({ ...x, recipientCountry: "UA" })))).toBeNull();
  });

  it("who pays which service and which payment status: counts only", () => {
    const service = (service_type: string, service_name: string | null, payer_type: string | null) => ({ service_type, service_name, payer_type, payment_status: "NeedPay" });
    const r = analyzeNovaPostWaybills(
      input({
        shipments: [
          // Два місця — та сама послуга двічі: накладна рахується один раз.
          ship({ services: [service("MainService", "Parcel", "ThirdPerson"), service("MainService", "Parcel", "ThirdPerson"), service("InternationalServices", "Customs", "Recipient")] }),
          ship({ id: "u2", number: "2", paymentStatus: "Paid", services: [service("MainService", "Parcel", "ThirdPerson"), service("InternationalServices", null, null)] }),
          ship({ id: "u3", number: "3", paymentStatus: null, services: [] }),
        ],
      }),
    );
    expect(r.payments).toEqual({
      status: [
        { value: "NeedPay", n: 1 },
        { value: "Paid", n: 1 },
      ],
      services: [
        { type: "MainService", name: "Parcel", payer: "ThirdPerson", n: 2 },
        { type: "InternationalServices", name: null, payer: null, n: 1 },
        { type: "InternationalServices", name: "Customs", payer: "Recipient", n: 1 },
      ],
    });
    const many = analyzeNovaPostWaybills(input({ shipments: [ship({ services: Array.from({ length: 40 }, (_, i) => service("AdditionalServices", `S${i}`, null)) })] }));
    expect(many.payments.services).toHaveLength(REVIEW_LIST_LIMIT);
  });

  it("which delivery term Nova Post accepted for which country", () => {
    const term = (i: number, countryCode: string, incoterm: string | null) => ship({ id: `t${i}`, number: `3${i}`, recipient: { countryCode } }, { incoterm });
    const r = analyzeNovaPostWaybills(input({ shipments: [term(1, "US", "DDP"), term(2, "DE", "DAP"), term(3, "DE", "DDP"), term(4, "DE", "DDP"), term(5, "GB", null)] }));
    expect(r.terms).toEqual([
      { country: "DE", incoterm: "DDP", n: 2 },
      { country: "DE", incoterm: "DAP", n: 1 },
      { country: "US", incoterm: "DDP", n: 1 },
    ]);
  });
});

describe("analysis: parcels, tracking", () => {
  it("list statuses map to app statuses; EU waybills are counted", () => {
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

describe("auto-fill fields", () => {
  it("HS code is not an auto-fill field", () => {
    expect(REVIEW_AUTO_FILL_FIELDS).not.toContain("hsCode");
  });
});
