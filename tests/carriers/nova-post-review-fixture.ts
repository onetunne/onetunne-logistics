/**
 * Вигаданий результат «Звірки з накладними Nova Post» для тестів висновків і сторінки: goodOutcome — усе гаразд,
 * VERDICT_CASES — по одному прикладу на КОЖЕН код висновку (review-verdicts.ts).
 */
import type { NovaPostWaybillReview, ReviewSettingKey, ReviewSettingRow, ReviewVerdict } from "~/modules/carrier-review/nova-post-review";
import type { WaybillReviewOutcome } from "~/modules/carrier-review/nova-post-review.server";
import type { ReviewVerdictId } from "~/modules/carrier-review/review-verdicts";

export type ReviewOk = Extract<WaybillReviewOutcome, { ok: true }>;

const setting = (key: ReviewSettingKey, ours: string | null, sensitive = false): ReviewSettingRow => ({
  key,
  ours: sensitive ? null : ours,
  oursFilled: ours !== null,
  sensitive,
  theirs: [{ value: sensitive ? "same" : (ours ?? "—"), n: 80 }],
  verdict: "match",
});

/** 80 міжнародних накладних: усі зіставлено, відстеження працює, дані збігаються, товари заповнено. */
export function goodOutcome(): ReviewOk {
  const review: NovaPostWaybillReview = {
    shipments: { read: 92, considered: 80, deleted: 5, domestic: 7, from: "2026-10-21 10:15:00", to: "2026-12-27 16:40:00", eu: 60 },
    countries: [{ value: "DE", n: 50 }, { value: "PL", n: 10 }, { value: "GB", n: 20 }],
    statuses: [{ value: "Accepted", n: 70 }, { value: "Issued", n: 6 }, { value: "ReadyToShip", n: 4 }],
    services: [{ value: "Parcel", n: 80 }],
    settings: [
      setting("incoterm", "DDP"),
      setting("payerFeesCustoms", "Sender"),
      setting("exportReason", "Selling"),
      setting("invoiceType", "Invoice"),
      setting("payerType", "Sender"),
      setting("payerContract", "filled", true),
      setting("senderDivision", "72/17"),
      setting("senderTin", "filled", true),
      setting("senderCompany", "filled", true),
      setting("senderName", "filled", true),
      setting("senderPhone", "filled", true),
      setting("senderEmail", "filled", true),
    ],
    products: {
      lines: 95,
      hsCodes: [{ value: "8714999000", n: 95 }],
      origins: [{ value: "UA", n: 95 }],
      materials: [{ value: "Plastic", n: 60 }, { value: "Steel", n: 35 }],
      materialsLocal: [{ value: "Пластик", n: 60 }],
      producers: [{ value: "ONE TUNNE", n: 95 }],
      descriptions: 4,
      matchedLines: 90,
      variants: 79,
      matchedVariants: 12,
      missing: { hsCode: 0, countryOfOrigin: 0, customsDescription: 0, customsDescriptionLocal: 30, material: 0, weightGrams: 0 },
      fill: { hsCode: 0, countryOfOrigin: 0, customsDescription: 0, customsDescriptionLocal: 0, material: 0 },
      conflicts: { hsCode: 0, countryOfOrigin: 0, customsDescription: 0, customsDescriptionLocal: 1, material: 0 },
      hsSuggested: 0,
      single: { hsCode: "8714999000", countryOfOrigin: "UA" },
      weights: { compared: 10, differ: 1, observedForMissing: 0 },
    },
    plan: [],
    parcels: {
      count: 82,
      sizes: [{ size: "440 × 140 × 70", n: 60, box: "Коробка M" }, { size: "600 × 400 × 300", n: 22, box: null }],
      weightGrams: { min: 350, median: 900, max: 4200 },
      perShipment: [{ value: "1", n: 78 }, { value: "2", n: 2 }],
    },
    orders: {
      waybills: 80,
      matched: 80,
      by: { app_shipment: 3, tracking_number: 62, shopify_order_id: 0, order_name: 0, order_digits: 15 },
      unmatched: { no_identifier: 0, not_found: 0, ambiguous: 0, country_mismatch: 0, date_mismatch: 0, unconfirmed_format: 0 },
      older: 0,
      warnings: { country: 0, date: 0 },
      orders: 79,
      several: [],
      risk: { total: 0, orders: [] },
      unmatchedTails: [],
      shopify: { orders: 120, fulfilled: 95, withNumber: 90, withoutNumber: 5, notRead: 0, queued: 0, capped: false },
      shapes: {
        clientOrder: [{ value: "9999", n: 70 }],
        customerNumber: [],
        waybill: [{ value: "99999999999999", n: 80 }],
        shopifyTracking: [{ value: "99999999999999", n: 90 }],
        order: [{ value: "#9999", n: 120 }],
      },
      from: "2026-10-21 10:15:00",
      to: "2026-12-27 16:40:00",
    },
    legalSender: null,
    payments: {
      status: [{ value: "ContractAfterPayment", n: 78 }, { value: "NeedPay", n: 2 }],
      services: [
        { type: "MainService", name: "Parcel", payer: "Sender", n: 80 },
        { type: "AdditionalServices", name: "Insurance", payer: "ThirdPerson", n: 12 },
      ],
    },
    terms: [
      { country: "DE", incoterm: "DDP", n: 48 },
      { country: "DE", incoterm: "DAP", n: 2 },
      { country: "GB", incoterm: "DDP", n: 20 },
    ],
    tracking: { codes: [{ value: "120", n: 60 }], statuses: [{ value: "in_transit", n: 60 }, { value: "delivered", n: 20 }], undocumented: [] },
  };
  return {
    ok: true,
    review,
    fetch: { total: 92, pages: [1], complete: true, coveredSince: null },
    tracking: {
      requested: 20,
      returned: 20,
      statuses: [{ value: "in_transit", n: 15 }, { value: "delivered", n: 5 }],
      undocumented: [],
      error: null,
      requestedShapes: [{ value: "99999999999999", n: 20 }],
      documentOnly: 0,
      methods: {
        working: [{ format: "ua", source: "list", movement: true, hitAt: "2026-12-28T06:00:00.000Z" }],
        attempts: [
          { source: "full", format: "ua", requested: 20, found: 0, status: 404, reason: "not_found" },
          { source: "list", format: "ua", requested: 20, found: 20, status: 200, reason: null },
        ],
        attemptsAt: "2026-12-28T06:00:00.000Z",
      },
    },
    appOrders: { total: 120, from: "2026-10-20T08:00:00.000Z", to: "2026-12-27T21:30:00.000Z" },
    checkedAt: "2026-12-28T12:05:00.000Z",
  };
}

export function outcomeWith(change: (o: ReviewOk) => void): ReviewOk {
  const o = goodOutcome();
  change(o);
  return o;
}

/** Накладні інші, ніж налаштування: verdict і значення рядка. */
export function setRow(o: ReviewOk, key: ReviewSettingKey, verdict: ReviewVerdict, patch: Partial<ReviewSettingRow> = {}): void {
  const row = o.review.settings.find((r) => r.key === key)!;
  Object.assign(row, { verdict, theirs: verdict === "no_data" ? [] : row.sensitive ? [{ value: verdict === "match" ? "same" : "different", n: 80 }] : row.theirs }, patch);
}

function unmatched(o: ReviewOk, matched: number, reasons: Partial<ReviewOk["review"]["orders"]["unmatched"]>): void {
  o.review.orders.matched = matched;
  o.review.orders.orders = matched;
  o.review.orders.by = { app_shipment: 0, tracking_number: matched, shopify_order_id: 0, order_name: 0, order_digits: 0 };
  Object.assign(o.review.orders.unmatched, reasons);
  o.review.orders.unmatchedTails = ["0001", "0002"];
}

/** Рядок, код висновку й зміна «доброго» результату, яка до нього веде. */
export const VERDICT_CASES: readonly (readonly [ReviewVerdictId, string, (o: ReviewOk) => void])[] = [
  ["duplicates", "risk", (o) => void (o.review.orders.risk = { total: 2, orders: ["#1042", "#1045"] })],
  ["duplicates", "risk_partly", (o) => { unmatched(o, 20, { not_found: 60 }); o.review.orders.risk = { total: 2, orders: ["#1042", "#1045"] }; }],
  ["duplicates", "no_waybills", (o) => Object.assign(o.review.orders, { waybills: 0, matched: 0, from: null, to: null })],
  ["duplicates", "no_orders", (o) => { unmatched(o, 0, { not_found: 80 }); o.appOrders = { total: 0, from: null, to: null }; }],
  ["duplicates", "older", (o) => { unmatched(o, 0, { not_found: 80 }); o.review.orders.older = 80; }],
  ["duplicates", "reading", (o) => { unmatched(o, 0, { no_identifier: 80 }); Object.assign(o.review.orders.shopify, { withNumber: 0, notRead: 90, queued: 50 }); }],
  ["duplicates", "no_identifiers", (o) => { unmatched(o, 0, { no_identifier: 78, not_found: 2 }); o.review.orders.shapes.clientOrder = []; }],
  ["duplicates", "formats_differ", (o) => { unmatched(o, 0, { not_found: 80 }); o.review.orders.shapes.clientOrder = [{ value: "AA-999999", n: 80 }]; }],
  ["duplicates", "not_found", (o) => unmatched(o, 0, { not_found: 80 })],
  ["duplicates", "uncertain", (o) => unmatched(o, 0, { unconfirmed_format: 50, country_mismatch: 10, not_found: 20 })],
  ["duplicates", "mismatch", (o) => unmatched(o, 0, { country_mismatch: 40, date_mismatch: 15, unconfirmed_format: 10, not_found: 15 })],
  ["duplicates", "partly", (o) => unmatched(o, 60, { no_identifier: 15, not_found: 5 })],
  ["duplicates", "ok", () => undefined],
  ["tracking", "no_numbers", (o) => Object.assign(o.tracking, { requested: 0, returned: 0, statuses: [], requestedShapes: [], methods: null })],
  ["tracking", "refused", (o) => Object.assign(o.tracking, { returned: 0, statuses: [], error: "auth: Nova Post authorization failed (401)" })],
  ["tracking", "error", (o) => Object.assign(o.tracking, { returned: 0, statuses: [], error: "unavailable: Nova Post unreachable: timeout" })],
  [
    "tracking",
    "not_found",
    (o) =>
      Object.assign(o.tracking, {
        returned: 0,
        statuses: [],
        methods: {
          working: [],
          attempts: [
            { source: "full", format: "ua", requested: 20, found: 0, status: 404, reason: "not_found" },
            { source: "full_world", format: "ua", requested: 20, found: 0, status: 422, reason: "bad_format" },
            { source: "history", format: "ua", requested: 20, found: 0, status: null, reason: "unavailable" },
            { source: "history_world", format: "ua", requested: 20, found: 0, status: 400, reason: "not_owned" },
            { source: "list", format: "ua", requested: 20, found: 0, status: 200, reason: "empty" },
          ],
          attemptsAt: "2026-12-28T12:05:00.000Z",
        },
      }),
  ],
  ["tracking", "no_status", (o) => Object.assign(o.tracking, { statuses: [{ value: "unknown", n: 20 }] })],
  ["tracking", "document_only", (o) => Object.assign(o.tracking, { documentOnly: 20, statuses: [{ value: "created", n: 20 }] })],
  ["tracking", "partly", (o) => Object.assign(o.tracking, { returned: 17, statuses: [{ value: "in_transit", n: 12 }, { value: "delivered", n: 5 }] })],
  ["tracking", "ok", () => undefined],
  ["sender", "no_data", (o) => { for (const k of ["senderDivision", "senderTin", "senderCompany", "senderName", "senderPhone", "senderEmail"] as const) setRow(o, k, "no_data"); }],
  [
    "sender",
    "differs",
    (o) => {
      setRow(o, "senderTin", "differs", { shown: { ours: "••••2653", theirs: [{ value: "••••1122", n: 80 }], distinct: 1 } });
      setRow(o, "senderDivision", "differs", { theirs: [{ value: "id 15", n: 80 }] });
      setRow(o, "senderEmail", "differs");
    },
  ],
  ["sender", "company", (o) => setRow(o, "senderCompany", "differs", { shown: { ours: "ФОП Застосунок Тест", theirs: [{ value: "ФОП Кабінет Тест", n: 80 }], distinct: 1 } })],
  ["sender", "contact", (o) => { setRow(o, "senderName", "differs"); setRow(o, "senderPhone", "differs"); }],
  ["sender", "ok", () => undefined],
  ["terms", "no_data", (o) => { for (const k of ["incoterm", "payerFeesCustoms", "exportReason", "invoiceType", "payerType", "payerContract"] as const) setRow(o, k, "no_data"); }],
  ["terms", "contract_missing", (o) => setRow(o, "payerContract", "no_data", { oursFilled: false })],
  ["terms", "contract_differs", (o) => setRow(o, "payerContract", "differs", { shown: { ours: "••••ET42", theirs: [{ value: "••••5444", n: 60 }], distinct: 1 }, otherPayer: 20 })],
  [
    "terms",
    "history",
    (o) => {
      setRow(o, "incoterm", "mixed", { theirs: [{ value: "DAP", n: 45 }, { value: "DDP", n: 35 }] });
      setRow(o, "payerType", "differs", { theirs: [{ value: "ThirdPerson", n: 80 }] });
      setRow(o, "payerContract", "no_data", { otherPayer: 80 });
    },
  ],
  ["terms", "ok", () => undefined],
  ["products", "no_products", (o) => void (o.review.products.variants = 0)],
  [
    "products",
    "fillable",
    (o) => {
      o.review.plan = [
        { shopifyVariantId: "gid://shopify/ProductVariant/1", label: "Крило", countryOfOrigin: "UA", customsDescription: "Rear fender" },
        { shopifyVariantId: "gid://shopify/ProductVariant/2", label: "Тримач / Чорний", material: "Aluminium" },
      ];
      o.review.products.missing = { hsCode: 4, countryOfOrigin: 1, customsDescription: 3, customsDescriptionLocal: 30, material: 1, weightGrams: 0 };
      o.review.products.fill = { hsCode: 0, countryOfOrigin: 1, customsDescription: 1, customsDescriptionLocal: 0, material: 1 };
    },
  ],
  ["products", "missing", (o) => void (o.review.products.missing = { hsCode: 12, countryOfOrigin: 0, customsDescription: 0, customsDescriptionLocal: 30, material: 3, weightGrams: 5 })],
  ["products", "ok", () => undefined],
];
