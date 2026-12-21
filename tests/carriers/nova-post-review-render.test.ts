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

function sampleOutcome(): WaybillReviewOutcome {
  const s = (i: number, country: string, item: Record<string, unknown>) =>
    readListedShipment({
      id: `u${i}`,
      number: `2045${i}`,
      status: "Delivered",
      createdAt: `2026-12-1${i}T10:00:00Z`,
      clientOrder: i === 1 ? "#1001" : null,
      payerType: "Sender",
      payerContractNumber: SECRET.contract,
      sender: { countryCode: "UA", divisionId: "d1", phone: SECRET.phone, companyTin: SECRET.tin },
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
      shipper: { companyTin: SECRET.tin, companyName: "", contactName: "", phone: "+380 50 000 0777", email: "" },
    },
    variants: [
      { id: "1", gid: "gid://shopify/ProductVariant/1", sku: "SKU-A", shopifyProductId: "gid://shopify/Product/1", productId: "p1", productTitle: "Крило", variantTitle: "Default Title", hsCode: null, countryOfOrigin: null, customsDescription: null, customsDescriptionLocal: null, material: null, weightGrams: 340 },
      { id: "2", gid: "gid://shopify/ProductVariant/2", sku: "SKU-B", shopifyProductId: "gid://shopify/Product/2", productId: "p2", productTitle: "Тримач", variantTitle: "Чорний", hsCode: null, countryOfOrigin: "UA", customsDescription: null, customsDescriptionLocal: null, material: null, weightGrams: null },
    ],
    orders: [{ orderNumber: "#1001", shopifyOrderId: null, status: "paid", hasAppWaybill: false, needsWaybill: true, lines: [] }],
    boxes: [{ name: "Коробка M", lengthMm: 300, widthMm: 200, heightMm: 100 }],
  });
  return {
    ok: true,
    review,
    fetch: { total: 2, lastPage: 1, pages: [1] },
    tracking: { requested: 2, returned: 2, statuses: [{ value: "delivered", n: 2 }], undocumented: ["4242"], error: null },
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

  it("not configured / staff without manage rights: no fill button", async () => {
    const notConfigured = await render("uk", { ok: false, error: "npReview.notConfigured", waybillReview: { ok: false, reason: "not_configured" } } as NovaPostReviewActionData);
    expect(notConfigured).toContain("ключ Nova Post не задано");
    const readOnly = await render("uk", { ok: true, message: "npReview.done", waybillReview: sampleOutcome() } as NovaPostReviewActionData, false);
    expect(readOnly).not.toContain('value="applyNovaPostReview"');
    expect(readOnly).not.toContain('value="reviewNovaPost"');
  });
});
