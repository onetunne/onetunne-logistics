/**
 * Зовнішній світ застосунку на рівні мережі: Shopify (Admin GraphQL), Nova Post і НБУ (HTTP). Усе вигадане; відповіді — у
 * задокументованій формі, вартість кожного запиту Shopify перевіряється (≤ 1000 балів). Кожен виклик записується:
 * запит не на читання, невідома операція чи чужа адреса — помилка й запис у `violations`.
 */
import type { AdminGraphql } from "~/integrations/shopify/admin-client.server";
import type { GqlOrder, GqlProduct } from "~/integrations/shopify/graphql";
import type { GqlFieldDefinition, GqlMetafield } from "~/integrations/shopify/product-fields-graphql";
import { addDays, eachDay } from "~/lib/periods";
import { costCheckedAdmin, operationName } from "../../helpers/shopify-query-cost";
import { fakeAdmin, gqlOrder, gqlProduct } from "../../stage2/fixtures";
import { fakeInventoryAdmin } from "../../stage5/inventory-sync-fixtures";
import { agreement, bag, fakeFinanceAdmin, financeNode, sale, transaction, type FinanceOrderFixture } from "../../stage6/fixtures/shopify-finance";

export const SHOP = "first-day.myshopify.com";
export const NP_BASE = "https://np.example.test/v.1.0";
export const LEGAL_NAME = "Testova Kompaniia FOP";
export const TIN = "1234567890";
const NP_HOSTS = { "np.example.test": "ua", "api.novapost.com": "world" } as const;

export const orderGid = (n: number) => `gid://shopify/Order/${n}`;
const lineGid = (n: number) => `gid://shopify/LineItem/${n}1`;
export const waybillNumber = (n: number) => `2045${String(n * 7919).padStart(10, "0")}`;

interface OrderSpec {
  n: number;
  placedAt: string;
  country: string;
  zip: string;
  city: string;
  product?: number;
  /** Номер накладної, яку інший застосунок записав у Shopify. */
  tracking?: string;
  address1?: string;
}

const definition = (path: string, name: string, type: string): GqlFieldDefinition => {
  const [namespace, key] = path.split(".") as [string, string];
  return { namespace, key, name, type: { name: type }, metafieldsCount: 2 };
};
const dimension = (key: string, value: number): GqlMetafield => ({ namespace: "custom", key, type: "dimension", value: JSON.stringify({ value, unit: "cm" }) });

function page<T>(all: readonly T[], first: unknown, after: unknown) {
  const start = after ? Number(after) : 0;
  const next = start + Number(first);
  return { nodes: all.slice(start, next), pageInfo: { hasNextPage: next < all.length, endCursor: next < all.length ? String(next) : null } };
}

export function createWorld() {
  const store = { orders: new Map<string, GqlOrder>(), products: new Map<string, GqlProduct>(), shop: { domain: SHOP } };
  const finance = new Map<string, FinanceOrderFixture>();
  const violations: string[] = [];
  const shopifyOps: string[] = [];
  const novaPost: { method: string; host: "ua" | "world"; path: string; query: string }[] = [];
  const nbu: string[] = [];
  /** Перемикачі відмов. */
  const down = { shopify: false, novaPost: false, nbu: false };
  /** Накладні кабінету Nova Post, від найновіших. */
  const cabinet: Record<string, unknown>[] = [];

  // --- Shopify ---
  const catalog = fakeAdmin(store);
  const inventory = fakeInventoryAdmin();
  const other: AdminGraphql = async <T,>(query: string, variables: Record<string, unknown> = {}) => {
    const op = operationName(query)!;
    switch (op) {
      case "OtLocations":
      case "OtInventoryLevels":
        return inventory.admin<T>(query, variables);
      case "OtProductFieldDefinitions": {
        const list = variables.ownerType === "PRODUCT" ? [] : [definition("custom.length", "Length", "dimension"), definition("custom.width", "Width", "dimension"), definition("custom.height", "Height", "dimension")];
        return { metafieldDefinitions: page(list, variables.first, variables.after) } as T;
      }
      case "OtActiveProductMetafields":
        return { owners: page([...store.products.values()].filter((p) => p.status === "ACTIVE").map((p) => ({ id: p.id, metafields: page([], 50, null) })), variables.first, variables.after) } as T;
      case "OtActiveVariantMetafields": {
        const variants = [...store.products.values()].filter((p) => p.status === "ACTIVE").flatMap((p) => p.variants.nodes);
        const metafields = [dimension("length", 44), dimension("width", 14), dimension("height", 7)];
        return { owners: page(variants.map((v) => ({ id: v.id, metafields: page(metafields, variables.metafields, null) })), variables.first, variables.after) } as T;
      }
      case "OtVariantCountryHsCodes":
        return { productVariants: page([], variables.first, variables.after) } as T;
      case "OtVariantDimensions": {
        const cm = (v: number) => ({ type: "dimension", value: JSON.stringify({ value: v, unit: "cm" }) });
        const none = { length: null, width: null, height: null };
        const nodes = [...store.products.values()].flatMap((p) => p.variants.nodes.map((v) => ({ id: v.id, length: cm(44), width: cm(14), height: cm(7), product: { id: p.id, ...none } })));
        return { productVariants: page(nodes, variables.first, variables.after) } as T;
      }
      default:
        return catalog.admin<T>(query, variables);
    }
  };
  const reading = fakeFinanceAdmin(finance, other);
  const admin = costCheckedAdmin((async (query: string, variables?: Record<string, unknown>) => {
    const op = operationName(query) ?? "unknown";
    shopifyOps.push(op);
    if (/^\s*(?:#graphql\s*)?mutation/.test(query)) {
      violations.push(`shopify mutation ${op}`);
      throw new Error(`mutation ${op}`);
    }
    if (down.shopify) throw new Error("fetch failed");
    try {
      return await reading.admin(query, variables);
    } catch (e) {
      if (/unexpected op/.test(String(e))) violations.push(`shopify unknown ${op}`);
      throw e;
    }
  }) as AdminGraphql);

  function addProduct(n: number, title: string, variants: string[], over: Partial<GqlProduct> = {}) {
    const base = gqlProduct(n);
    const [v] = base.variants.nodes;
    store.products.set(base.id, {
      ...base,
      title,
      customsDescription: null,
      variants: {
        nodes: variants.map((sku, i) => ({
          ...v!,
          id: `gid://shopify/ProductVariant/${n}0${i + 1}`,
          sku,
          title: `Variant ${i + 1}`,
          price: "120.0",
          inventoryItem: { ...v!.inventoryItem!, id: `gid://shopify/InventoryItem/${n}0${i + 1}`, harmonizedSystemCode: null, countryCodeOfOrigin: null, measurement: { weight: { unit: "KILOGRAMS", value: 0 } } },
        })),
      },
      ...over,
    });
  }

  function addOrder(o: OrderSpec) {
    const base = gqlOrder(o.n);
    const product = o.product ?? 1;
    const [line] = base.lineItems.nodes;
    const at = o.placedAt;
    store.orders.set(orderGid(o.n), {
      ...base,
      test: false,
      createdAt: at,
      updatedAt: at,
      processedAt: at,
      displayFulfillmentStatus: o.tracking ? "FULFILLED" : "UNFULFILLED",
      subtotalPriceSet: { shopMoney: { amount: "120.0", currencyCode: "EUR" } },
      totalPriceSet: { shopMoney: { amount: "132.0", currencyCode: "EUR" } },
      shippingAddress: { ...base.shippingAddress!, countryCodeV2: o.country, zip: o.zip, city: o.city, address1: o.address1 ?? "Beispielweg 1", phone: o.country === "DE" ? "+4915123456789" : null },
      billingAddress: { countryCodeV2: o.country },
      lineItems: {
        nodes: [
          {
            ...line!,
            id: lineGid(o.n),
            title: store.products.get(`gid://shopify/Product/${product}`)!.title,
            sku: `SKU-${product}`,
            originalUnitPriceSet: { shopMoney: { amount: "120.0", currencyCode: "EUR" } },
            variant: { id: `gid://shopify/ProductVariant/${product}01`, product: { id: `gid://shopify/Product/${product}` } },
          },
        ],
      },
    });
    finance.set(orderGid(o.n), {
      finance: financeNode(orderGid(o.n), {
        updatedAt: at,
        transactions: [transaction({ amount: "132.00" })],
        totals: { currentTotalPriceSet: bag("132.00"), netPaymentSet: bag("132.00") },
        fulfillments: o.tracking ? [{ trackingInfo: [{ number: o.tracking, company: "Other" }] }] : [],
      }),
      agreements: [agreement("OrderAgreement", at, [sale({ total: "132.00", lineItem: lineGid(o.n) })])],
      refunds: [],
    });
  }

  /** Накладна, зроблена поза застосунком: у списку кабінету — від найновішої. */
  function addWaybill(w: { number: string; country: string; createdAt: string; clientOrder?: string; sku?: string; title: string }) {
    cabinet.unshift({
      id: `np-${w.number}`,
      number: w.number,
      status: "Accepted",
      createdAt: w.createdAt,
      deletedAt: null,
      clientOrder: w.clientOrder ?? null,
      payerType: "ThirdPerson",
      sender: { countryCode: "UA", companyName: LEGAL_NAME, companyTin: TIN, name: "Test Kontakt", settlementId: 1, divisionId: 2 },
      recipient: { countryCode: w.country, name: "Zxqvan Testerson", phone: "+48555000111" },
      parcels: [{ number: `${w.number}-1`, width: 240, length: 400, height: 210, actual_weight: 1800 }],
      services: [],
      invoice: {
        type: "Invoice",
        incoterm: "DAP",
        exportReason: "Selling",
        currency: "EUR",
        items: [
          { customerId: w.sku ?? null, name: w.title, nameEng: w.title, hsCode: "9503009900", madeInCountryCode: "UA", material: "сталь", materialEng: "steel", actualWeight: 1800, amount: 1, measurementCode: "piece" },
        ],
      },
    });
  }

  // --- HTTP: Nova Post і НБУ ---
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const RATES: Record<string, number> = { EUR: 48, USD: 44, GBP: 56, PLN: 11, CZK: 1.9, CAD: 31, CHF: 51, SEK: 4.3, RON: 9.4, HUF: 0.12, AUD: 29 };

  function nbuResponse(u: URL): Response {
    nbu.push(u.search);
    if (down.nbu) return json(503, {});
    const iso = (v: string) => `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}`;
    const [from, to] = [iso(u.searchParams.get("start")!), iso(u.searchParams.get("end")!)];
    const one = u.searchParams.get("valcode");
    const published = addDays(new Date().toISOString().slice(0, 10), 1);
    const rows = eachDay({ from, to })
      .filter((d) => d <= published)
      .flatMap((d) =>
        Object.entries(RATES)
          .filter(([cc]) => !one || cc === one)
          .map(([cc, rate]) => {
            const dmy = d.split("-").reverse().join(".");
            return { exchangedate: dmy, r030: 1, cc, txt: cc, enname: cc, rate, units: 1, rate_per_unit: rate, group: "1", calcdate: dmy, special: null };
          }),
      );
    return json(200, rows);
  }

  function novaPostResponse(u: URL, host: "ua" | "world", method: string): Response {
    const path = u.pathname.replace(/^\/v\.1\.0/, "");
    novaPost.push({ method, host, path, query: [...u.searchParams.keys()].join(",") });
    if (method !== "GET") {
      violations.push(`nova post ${method} ${path}`);
      return json(500, {});
    }
    if (down.novaPost) return json(503, { errors: { "": "temporarily unavailable" } });
    if (path === "/clients/authorization") return json(200, { jwt: "eyJa.eyJb.sig" });
    const fees = /^\/dictionary\/customs-fees\/([A-Z]{2})$/.exec(path)?.[1];
    // Метод описано лише для api.novapost.com; у Швейцарії платить одержувач, для Канади налаштування немає.
    if (fees) {
      if (host === "ua") return json(404, { errors: { "": "Not found" } });
      if (fees === "CA") return json(422, { errors: { countryCode: ["No customs fee setting for this country."] } });
      return json(200, { customsFeesActive: fees !== "CH", minDeclaredCost: 0, maxDeclaredCost: 5000 });
    }
    if (path === "/shipments" && !u.searchParams.has("numbers[]")) {
      const [limit, n] = [Number(u.searchParams.get("limit")), Number(u.searchParams.get("page") ?? "1")];
      return json(200, { current_page: n, last_page: Math.max(1, Math.ceil(cabinet.length / limit)), per_page: limit, total: cabinet.length, items: cabinet.slice((n - 1) * limit, n * limit) });
    }
    return json(404, { errors: { errorMessage: "Shipments not found" } });
  }

  const fetchFn = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(input instanceof Request ? input.url : input));
    const method = (init?.method ?? "GET").toUpperCase();
    if (u.host === "bank.gov.ua" && method === "GET") return nbuResponse(u);
    const host = NP_HOSTS[u.host as keyof typeof NP_HOSTS];
    if (host) return novaPostResponse(u, host, method);
    violations.push(`http ${method} ${u.host}`);
    throw new TypeError("fetch failed");
  };

  return { store, finance, admin, fetchFn, addProduct, addOrder, addWaybill, cabinet, down, violations, shopifyOps, novaPost, nbu };
}
export type World = ReturnType<typeof createWorld>;
