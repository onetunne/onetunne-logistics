import type { AdminGraphql } from "~/integrations/shopify/admin-client.server";
import type { GqlCollection, GqlOrder, GqlProduct } from "~/integrations/shopify/graphql";

/** Вигадані дані у форматі відповідей GraphQL Admin API (поля звірено зі схемою 2026-10). */
export function gqlProduct(n = 1, over: Partial<GqlProduct> = {}): GqlProduct {
  return {
    id: `gid://shopify/Product/${n}`,
    title: `Тестовий товар ${n}`,
    handle: `test-${n}`,
    status: "ACTIVE",
    updatedAt: "2026-11-20T10:00:00Z",
    featuredMedia: { preview: { image: { url: `https://cdn.example.com/p${n}.jpg` } } },
    customsDescription: { value: "Scooter accessory" },
    variants: {
      nodes: [
        {
          id: `gid://shopify/ProductVariant/${n}01`,
          title: "Black",
          sku: `SKU-${n}`,
          barcode: null,
          price: "29.9",
          inventoryQuantity: 12,
          selectedOptions: [{ name: "Color", value: "Black" }],
          image: null,
          inventoryItem: {
            id: `gid://shopify/InventoryItem/${n}01`,
            harmonizedSystemCode: "871410",
            countryCodeOfOrigin: "UA",
            measurement: { weight: { unit: "KILOGRAMS", value: 0.25 } },
          },
        },
      ],
    },
    ...over,
  };
}

export function gqlOrder(n = 5001, over: Partial<GqlOrder> = {}): GqlOrder {
  return {
    id: `gid://shopify/Order/${n}`,
    legacyResourceId: String(n),
    name: `#${n}`,
    email: "buyer@example.com",
    phone: null,
    createdAt: "2026-11-20T10:00:00Z",
    updatedAt: "2026-11-20T10:00:00Z",
    processedAt: "2026-11-20T10:00:00Z",
    cancelledAt: null,
    test: true,
    note: null,
    displayFinancialStatus: "PAID",
    displayFulfillmentStatus: "UNFULFILLED",
    currencyCode: "EUR",
    subtotalPriceSet: { shopMoney: { amount: "29.9", currencyCode: "EUR" } },
    totalPriceSet: { shopMoney: { amount: "41.9", currencyCode: "EUR" } },
    totalShippingPriceSet: { shopMoney: { amount: "12.0", currencyCode: "EUR" } },
    shippingAddress: {
      firstName: "Test",
      lastName: "Buyer",
      company: null,
      address1: "Beispielweg 1",
      address2: null,
      city: "Berlin",
      province: null,
      provinceCode: null,
      zip: "10115",
      countryCodeV2: "DE",
      phone: "+4915123456789",
    },
    billingAddress: { countryCodeV2: "DE" },
    lineItems: {
      nodes: [
        {
          id: `gid://shopify/LineItem/${n}1`,
          title: "Тестовий товар 1",
          variantTitle: "Black",
          sku: "SKU-1",
          quantity: 1,
          originalUnitPriceSet: { shopMoney: { amount: "29.9", currencyCode: "EUR" } },
          image: null,
          variant: { id: "gid://shopify/ProductVariant/101", product: { id: "gid://shopify/Product/1" } },
        },
      ],
    },
    ...over,
  };
}

/** Етап 5: вигадана колекція Shopify і GID її товарів (порядок — як у Shopify). */
export interface FakeCollection {
  collection: GqlCollection;
  products: string[];
}

export function gqlCollection(n: number, over: Partial<GqlCollection> = {}): GqlCollection {
  return { id: `gid://shopify/Collection/${n}`, title: `Тестова колекція ${n}`, handle: `test-collection-${n}`, updatedAt: "2026-11-20T10:00:00Z", ...over };
}

/** Сторінка з'єднання: курсор — позиція наступного елемента. */
function connectionPage<T>(all: readonly T[], first: unknown, after: unknown) {
  const size = Number(first ?? 50);
  const start = typeof after === "string" && after ? Number(after) : 0;
  const next = start + size;
  return { nodes: all.slice(start, next), pageInfo: { hasNextPage: next < all.length, endCursor: next < all.length ? String(next) : null } };
}

/** Імітація Admin GraphQL: відповідає за назвою операції, записує виклики. */
export function fakeAdmin(store: {
  orders: Map<string, GqlOrder>;
  products: Map<string, GqlProduct>;
  collections?: Map<string, FakeCollection>;
  /** Магазин у відповіді OtShopOverview. */
  shop?: { domain?: string; timeZone?: string; scopes?: string[] };
  /** Найбільше замовлень на сторінці OtOrdersIndex (менше за запитане — щоб перевірити перегортання). */
  ordersIndexPage?: number;
}) {
  const collectionsOf = (productGid: string) =>
    [...(store.collections?.values() ?? [])].filter((c) => c.products.includes(productGid)).map((c) => c.collection);
  const calls: Array<{ op: string; variables?: Record<string, unknown> }> = [];
  let updateErrors: Array<{ field: string[] | null; message: string }> = [];
  let shipsTo: string[] = ["DE", "UA", "PT", "US", "FR", "PL"];
  let keepCountry: string | null = null;
  let rejectWhen: ((input: Record<string, any>) => Array<{ field: string[] | null; message: string }>) | null = null;
  const admin: AdminGraphql = async <T,>(query: string, variables?: Record<string, unknown>) => {
    const op = /(query|mutation)\s+(\w+)/.exec(query)?.[2] ?? "unknown";
    calls.push({ op, variables });
    let data: unknown;
    switch (op) {
      case "OtShop":
        data = { shop: { currencyCode: "EUR" } };
        break;
      case "OtProduct":
        data = { product: store.products.get(String(variables?.id)) ?? null };
        break;
      case "OtOrder":
        data = { order: store.orders.get(String(variables?.id)) ?? null };
        break;
      case "OtProducts": {
        const all = [...store.products.values()];
        const start = variables?.after ? Number(variables.after) : 0;
        const page = all.slice(start, start + 1);
        data = { products: { nodes: page, pageInfo: { hasNextPage: start + 1 < all.length, endCursor: String(start + 1) } } };
        break;
      }
      case "OtOrders": {
        const all = [...store.orders.values()];
        const start = variables?.after ? Number(variables.after) : 0;
        const page = all.slice(start, start + 2);
        data = { orders: { nodes: page, pageInfo: { hasNextPage: start + 2 < all.length, endCursor: String(start + 2) } } };
        break;
      }
      // Перелік замовлень (store-graphql.ts): лише створені від межі, від найновіших.
      case "OtOrdersIndex": {
        const from = /^created_at:>='([^']+)'$/.exec(String(variables?.query))?.[1];
        if (!from) throw new Error(`unexpected orders query ${String(variables?.query)}`);
        const list = [...store.orders.values()]
          .filter((o) => Date.parse(o.createdAt) >= Date.parse(from))
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
        data = { orders: connectionPage(list, Math.min(Number(variables?.first), store.ordersIndexPage ?? Infinity), variables?.after) };
        break;
      }
      case "OtShopOverview": {
        const exact = (count: number) => ({ count, precision: "EXACT" });
        data = {
          shop: {
            name: "Main",
            myshopifyDomain: store.shop?.domain ?? "fake.myshopify.com",
            currencyCode: "EUR",
            ianaTimezone: store.shop?.timeZone ?? "Europe/Kyiv",
            primaryDomain: { host: "example.com" },
          },
          products: exact(store.products.size),
          variants: exact([...store.products.values()].reduce((s, p) => s + p.variants.nodes.length, 0)),
          currentAppInstallation: {
            accessScopes: (store.shop?.scopes ?? ["write_orders", "read_products", "read_inventory", "read_all_orders"]).map((handle) => ({ handle })),
          },
        };
        break;
      }
      case "OtInventoryItem":
        data = { inventoryItem: { id: variables?.id, variant: { id: "v", product: { id: "gid://shopify/Product/1" } } } };
        break;
      case "OtProductCollections": {
        const id = String(variables?.id);
        data = { product: store.products.has(id) ? { id, collections: connectionPage(collectionsOf(id), variables?.first, variables?.after) } : null };
        break;
      }
      case "OtCollections":
        data = { collections: connectionPage([...(store.collections?.values() ?? [])].map((c) => c.collection), variables?.first, variables?.after) };
        break;
      case "OtCollection": {
        const c = store.collections?.get(String(variables?.id));
        data = {
          collection: c ? { ...c.collection, products: connectionPage(c.products.map((id) => ({ id })), variables?.first, variables?.after) } : null,
        };
        break;
      }
      case "OtProductMemberships": {
        const page = connectionPage([...store.products.keys()], variables?.first, variables?.after);
        data = {
          products: {
            pageInfo: page.pageInfo,
            nodes: page.nodes.map((id) => ({ id, collections: connectionPage(collectionsOf(id), variables?.collectionsFirst, null) })),
          },
        };
        break;
      }
      case "OtShopShipping":
        data = { shop: { shipsToCountries: shipsTo, countriesInShippingZones: { countryCodes: shipsTo, includeRestOfWorld: false } } };
        break;
      case "OtOrderAddressState": {
        const o = store.orders.get(String(variables?.id));
        data = {
          order: o
            ? {
                id: o.id,
                presentmentCurrencyCode: "EUR",
                shippingAddress: o.shippingAddress
                  ? { countryCodeV2: o.shippingAddress.countryCodeV2, provinceCode: o.shippingAddress.provinceCode, zip: o.shippingAddress.zip, phone: o.shippingAddress.phone }
                  : null,
                shippingLine: { title: "Standard", source: "shopify", code: "Standard", carrierIdentifier: null, deliveryCategory: null },
              }
            : null,
        };
        break;
      }
      case "OtOrderUpdate": {
        const addr = (variables?.input as { shippingAddress?: { countryCode?: string; zip?: string } }).shippingAddress;
        const custom = rejectWhen ? rejectWhen(variables?.input as Record<string, any>) : [];
        if (custom.length) {
          data = { orderUpdate: { order: null, userErrors: custom } };
          break;
        }
        data = {
          orderUpdate: {
            order: updateErrors.length
              ? null
              : { id: "x", updatedAt: new Date().toISOString(), shippingAddress: { countryCodeV2: keepCountry ?? addr?.countryCode ?? null, zip: addr?.zip ?? null } },
            userErrors: updateErrors,
          },
        };
        break;
      }
      default:
        throw new Error(`unexpected op ${op}`);
    }
    return data as T;
  };
  return {
    admin,
    calls,
    failUpdatesWith: (e: typeof updateErrors) => (updateErrors = e),
    setShipsTo: (c: string[]) => (shipsTo = c),
    /** Імітація: Shopify відповідає без помилок, але лишає стару країну. */
    keepCountryAs: (c: string | null) => (keepCountry = c),
    rejectWhen: (fn: typeof rejectWhen) => (rejectWhen = fn),
  };
}
