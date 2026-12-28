/**
 * «Звірка з накладними Nova Post» — серверний рендер блоку (uk / en): усі тексти перекладено (без ключів і
 * незаповнених {параметрів}), приховані налаштування — лише «збігається / інше», кнопка заповнення — лише з планом.
 * Дані — вигадані.
 */
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { NovaPostReviewSection, type NovaPostReviewActionData } from "~/components/nova-post-review";
import { readListedShipment } from "~/integrations/carriers/nova-post/shipment-list";
import { analyzeNovaPostWaybills } from "~/modules/carrier-review/nova-post-review";
import type { WaybillReviewOutcome } from "~/modules/carrier-review/nova-post-review.server";

const SECRET = { phone: "+380500000777", contract: "CN-SECRET-42", tin: "3141592653" };

function sampleOutcome(opts: { orders?: boolean; probes?: boolean; sender?: boolean } = {}): WaybillReviewOutcome {
  const withOrders = opts.orders ?? true;
  // Розбіжність даних відправника (вигадані): інша назва, контакт і договір у кабінеті.
  const cabinetSender = opts.sender ? { companyName: "ФОП Кабінет Тест", name: "Контакт Кабінет" } : {};
  const s = (i: number, country: string, item: Record<string, unknown>) =>
    readListedShipment({
      id: `u${i}`,
      number: `2045${i}`,
      status: "Delivered",
      createdAt: `2026-12-1${i}T10:00:00Z`,
      clientOrder: i === 1 ? "#1001" : null,
      payerType: "Sender",
      payerContractNumber: opts.sender ? "ДОГ-555444" : SECRET.contract,
      sender: { countryCode: "UA", divisionId: "d1", phone: SECRET.phone, companyTin: SECRET.tin, ...cabinetSender },
      recipient: { countryCode: country },
      parcels: [{ length: 300, width: 200, height: 100, actual_weight: 450 + i }],
      services: [{ service_type: "MainService", service_name: "Parcel" }],
      onlineTracking: { tracking_status_code: i === 2 ? "4242" : "1" },
      invoice: { type: "Invoice", incoterm: "DDP", exportReason: "Selling", payerFeesCustoms: "Sender", items: [item] },
    })!;
  const review = analyzeNovaPostWaybills({
    shipments: [
      s(1, "DE", { customerId: "SKU-A", hsCode: "8714109000", nameEng: "Rear fender", name: "Крило", materialEng: "Plastic", madeInCountryCode: "UA", actualWeight: 350, amount: 1 }),
      s(2, "GB", { customerId: "SKU-B", hsCode: "8714109000", nameEng: "Phone holder", materialEng: "Aluminium", madeInCountryCode: "UA" }),
    ],
    settings: {
      incoterm: "DDP",
      exportReason: "Selling",
      invoiceType: "Invoice",
      payerType: "Sender",
      payerContractNumber: SECRET.contract,
      senderDivision: { id: "d1", number: "72/17" },
      shipper: {
        companyTin: SECRET.tin,
        companyName: opts.sender ? "ONE TUNNE APP" : "",
        contactName: opts.sender ? "Контакт Застосунок" : "",
        phone: "+380 50 000 0777",
        email: "",
      },
    },
    variants: [
      { id: "1", gid: "gid://shopify/ProductVariant/1", sku: "SKU-A", shopifyProductId: "gid://shopify/Product/1", productId: "p1", productTitle: "Крило", variantTitle: "Default Title", hsCode: null, countryOfOrigin: null, customsDescription: null, customsDescriptionLocal: null, material: null, weightGrams: 340 },
      { id: "2", gid: "gid://shopify/ProductVariant/2", sku: "SKU-B", shopifyProductId: "gid://shopify/Product/2", productId: "p2", productTitle: "Тримач", variantTitle: "Чорний", hsCode: null, countryOfOrigin: "UA", customsDescription: null, customsDescriptionLocal: null, material: null, weightGrams: null },
    ],
    orders: withOrders ? [{ orderNumber: "#1001", shopifyOrderId: null, status: "paid", hasAppWaybill: false, needsWaybill: true, lines: [] }] : [],
    boxes: [{ name: "Коробка M", lengthMm: 300, widthMm: 200, heightMm: 100 }],
  });
  return {
    ok: true,
    review,
    fetch: { total: 2, lastPage: 1, pages: [1] },
    tracking: opts.probes
      ? {
          requested: 2,
          returned: 0,
          statuses: [],
          undocumented: [],
          error: null,
          requestedShapes: [{ value: "99999", n: 2 }],
          probes: [
            { kind: "tracking_numbers", status: 404, requested: 2, found: 0, keys: [], shapes: [], error: "Shipments not found" },
            { kind: "tracking_ids", status: 200, requested: 2, found: 2, keys: ["currentStatus", "detailsTracking"], shapes: [{ value: "99999", n: 2 }], error: null },
            { kind: "tracking_history", status: null, requested: 2, found: 0, keys: [], shapes: [], error: "unavailable: timeout" },
            { kind: "list_numbers", status: 200, requested: 2, found: 2, keys: ["items", "total"], shapes: [{ value: "99999", n: 2 }], error: null },
          ],
        }
      : { requested: 2, returned: 2, statuses: [{ value: "delivered", n: 2 }], undocumented: ["4242"], error: null, requestedShapes: [{ value: "99999", n: 2 }], probes: [] },
    appOrders: { total: 3, from: "2026-10-20T08:00:00.000Z", to: "2026-12-20T08:00:00.000Z", shapes: [{ value: "#9999", n: 3 }] },
    checkedAt: "2026-12-21T12:00:00.000Z",
  };
}

async function render(locale: "uk" | "en", result: NovaPostReviewActionData, editable = true): Promise<string> {
  const routes = [
    {
      id: "root",
      path: "/",
      loader: () => ({ locale }),
      Component: Outlet,
      children: [
        {
          id: "page",
          path: "x",
          Component: () => h(NovaPostReviewSection, { editable, review: { result, pending: false }, apply: { result: undefined, pending: false } }),
        },
      ],
    },
  ];
  const handler = createStaticHandler(routes as never);
  const context = await handler.query(new Request("http://localhost/x"));
  if (context instanceof Response) throw new Error("unexpected response");
  return renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context }));
}

describe("Nova Post review block (render)", () => {
  for (const locale of ["uk", "en"] as const) {
    it(`renders the result in ${locale} without raw keys, placeholders or hidden values`, async () => {
      const html = await render(locale, { ok: true, message: "npReview.done", waybillReview: sampleOutcome() } as NovaPostReviewActionData);
      expect(html).not.toMatch(/npReview\./);
      expect(html).not.toMatch(/\{[a-zA-Z]+\}/);
      for (const v of Object.values(SECRET)) expect(html).not.toContain(v);
      // План: 2 варіанти, кнопка заповнення; ризик дубля для #1001; невідомий код відстеження.
      expect(html).toContain('name="intent" value="applyNovaPostReview"');
      expect(html).toContain("#1001");
      expect(html).toContain("4242");
      expect(html).toContain("8714109000");
      expect(html).toContain("Коробка M");
      expect(html).toContain(locale === "uk" ? "Заповнити порожні поля (2)" : "Fill empty fields (2)");
    });
  }

  for (const locale of ["uk", "en"] as const) {
    it(`no order matched and tracking found nothing (${locale}): warning instead of «no duplicates», probes shown without numbers`, async () => {
      const html = await render(locale, { ok: true, message: "npReview.done", waybillReview: sampleOutcome({ orders: false, probes: true }) } as NovaPostReviewActionData);
      expect(html).not.toMatch(/npReview\./);
      expect(html).not.toMatch(/\{[a-zA-Z]+\}/);
      for (const v of Object.values(SECRET)) expect(html).not.toContain(v);
      // Немає зіставлень → попередження, а не «дублів немає».
      expect(html).toContain(locale === "uk" ? "Жодну накладну не зіставлено" : "No waybill was matched");
      expect(html).not.toContain(locale === "uk" ? "Замовлень, для яких застосунок створив би дубль, немає" : "No order would get a duplicate waybill");
      // Формат номерів, без самих номерів.
      expect(html).toContain("#9999");
      expect(html).not.toContain("#1001");
      expect(html).not.toContain("20451");
      // Пробні запити: статус, знайдено, поля, помилка; підказка надіслати знімок.
      expect(html).toContain("HTTP 404");
      expect(html).toContain("Shipments not found");
      expect(html).toContain("currentStatus, detailsTracking");
      expect(html).toContain(locale === "uk" ? "немає відповіді" : "no response");
      expect(html).toContain(locale === "uk" ? "Відстеження не повернуло жодної накладної" : "Tracking returned no waybills");
      // Мито ЄС: одна накладна в DE з полем → показується значення, а не «немає даних».
      expect(html).toContain("Sender (1)");
    });
  }

  for (const locale of ["uk", "en"] as const) {
    it(`sender mismatch (${locale}): both values for the owner, contract masked, «take from waybills»; conclusions in plain words`, async () => {
      const html = await render(locale, { ok: true, message: "npReview.done", waybillReview: sampleOutcome({ sender: true, probes: true }) } as NovaPostReviewActionData);
      expect(html).not.toMatch(/npReview\./);
      expect(html).not.toMatch(/\{[a-zA-Z]+\}/);
      expect(html).toContain("ФОП Кабінет Тест");
      expect(html).toContain("ONE TUNNE APP");
      expect(html).toContain("Контакт Кабінет");
      expect(html).toContain("••••5444");
      expect(html).not.toContain("ДОГ-555444");
      expect(html).not.toContain(SECRET.contract);
      expect(html).toContain('name="intent" value="applyNovaPostSender"');
      expect(html).toContain('name="value_senderCompany" value="ФОП Кабінет Тест"');
      expect(html).toContain('name="apply_senderName"');
      expect(html).toContain(locale === "uk" ? "Взяти з накладних" : "Take from waybills");
      // Висновки: відстеження за id працює; номери замовлень сумісні, але не знайдені; HS-код не заповнюється.
      expect(html).toContain(locale === "uk" ? "знаходить ваші накладні за id" : "finds your waybills by id");
      expect(html).toContain(locale === "uk" ? "не заповнюємо автоматично" : "not filled automatically");
    });
  }

  it("not configured / staff without manage rights: no fill button", async () => {
    const notConfigured = await render("uk", { ok: false, error: "npReview.notConfigured", waybillReview: { ok: false, reason: "not_configured" } } as NovaPostReviewActionData);
    expect(notConfigured).toContain("ключ Nova Post не задано");
    const readOnly = await render("uk", { ok: true, message: "npReview.done", waybillReview: sampleOutcome() } as NovaPostReviewActionData, false);
    expect(readOnly).not.toContain('value="applyNovaPostReview"');
    expect(readOnly).not.toContain('value="reviewNovaPost"');
    const readOnlySender = await render("uk", { ok: true, message: "npReview.done", waybillReview: sampleOutcome({ sender: true }) } as NovaPostReviewActionData, false);
    expect(readOnlySender).not.toContain('value="applyNovaPostSender"');
  });
});
