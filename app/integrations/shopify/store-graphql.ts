/**
 * GraphQL Admin API 2026-10: підключений магазин, порівняння кількостей і габарити товарів (лише ЧИТАННЯ Shopify).
 * Звірено з shopify.dev (.md-сторінки):
 * - queries/productsCount і queries/productVariantsCount (read_products): аргументи `query` і `limit` (за замовчуванням
 *   10000; `limit: null` — без обмеження) → Count { count precision }.
 * - queries/orders (read_orders): `created_at` — «Filter by the date and time when the order was created in Shopify's
 *   system.»; `reverse` — «Reverse the order of the underlying list.»; OrderSortKeys.CREATED_AT — «Sorts by the date and
 *   time the order was created.» Сторінка — «up to a maximum of 250 resources» (usage/pagination-graphql). Дата в пошуку —
 *   «must be a string surrounded by quotes» (usage/search-syntax).
 *   Без read_all_orders Shopify віддає лише замовлення за останні 60 днів.
 * - queries/metafieldDefinitions(ownerType: MetafieldOwnerType!, first) → namespace, key, name, type { name }.
 * - objects/InventoryItemMeasurement — лише `weight`: окремих полів габаритів (довжина/ширина/висота) у Shopify НЕМАЄ.
 *   Габарити можуть бути лише в метаполях (тип `dimension` — JSON {"value", "unit"} — або число з одиницею з
 *   налаштування). Метаполя, що належать іншому застосунку (простір `app--…`), іншим застосункам недоступні.
 *
 * Вартість (об'єкт — 1, з'єднання — 2 + first; ліміт запиту — 1000): рядок у SIZES tests/stage5/shopify-query-cost.test.ts.
 */

/** Варіантів на сторінку читання габаритів (кожен — 3 метаполя варіанта + 3 метаполя товару). */
export const DIMENSIONS_PAGE_SIZE = 50;
/** Визначень метаполів на тип власника (діагностика габаритів). */
export const METAFIELD_DEFINITIONS_FIRST = 100;

/**
 * Замовлень на сторінку переліку (найбільше, що дозволяє Shopify). У переліку — лише номер, час і статуси: без адрес і
 * контактів покупців.
 */
export const ORDERS_INDEX_PAGE_SIZE = 250;

/**
 * Перелік замовлень для перевірки «чи всі є в застосунку» (completeness.server.ts). Від найновіших: якщо замовлень більше,
 * ніж застосунок читає за раз, без перевірки лишаються найдавніші, а не сьогоднішні.
 */
export const ORDERS_INDEX_QUERY = `#graphql
  query OtOrdersIndex($first: Int!, $after: String, $query: String!) {
    orders(first: $first, after: $after, sortKey: CREATED_AT, reverse: true, query: $query) {
      pageInfo { hasNextPage endCursor }
      nodes { id name createdAt updatedAt cancelledAt test displayFinancialStatus displayFulfillmentStatus }
    }
  }`;

/**
 * Пошук Shopify «створено не раніше ніж» — повний момент часу в UTC. Дата без часу залежала б від часового поясу, який
 * Shopify у пошуку не документує: через це кількості розходились на замовлення, оформлені біля опівночі.
 */
export function ordersCreatedSinceQuery(from: Date): string {
  return `created_at:>='${from.toISOString().replace(/\.\d{3}Z$/, "Z")}'`;
}

export const SHOP_OVERVIEW_QUERY = `#graphql
  query OtShopOverview {
    shop { name myshopifyDomain currencyCode ianaTimezone primaryDomain { host } }
    products: productsCount(limit: null) { count precision }
    variants: productVariantsCount(limit: null) { count precision }
    currentAppInstallation { accessScopes { handle } }
  }`;

export const METAFIELD_DEFINITIONS_QUERY = `#graphql
  query OtMetafieldDefinitions($first: Int!) {
    variant: metafieldDefinitions(ownerType: PRODUCTVARIANT, first: $first) { nodes { namespace key name type { name } } }
    product: metafieldDefinitions(ownerType: PRODUCT, first: $first) { nodes { namespace key name type { name } } }
  }`;

export const VARIANT_DIMENSIONS_PAGE_QUERY = `#graphql
  query OtVariantDimensions($first: Int!, $after: String, $namespace: String!, $lengthKey: String!, $widthKey: String!, $heightKey: String!) {
    productVariants(first: $first, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        length: metafield(namespace: $namespace, key: $lengthKey) { value type }
        width: metafield(namespace: $namespace, key: $widthKey) { value type }
        height: metafield(namespace: $namespace, key: $heightKey) { value type }
        product {
          id
          length: metafield(namespace: $namespace, key: $lengthKey) { value type }
          width: metafield(namespace: $namespace, key: $widthKey) { value type }
          height: metafield(namespace: $namespace, key: $heightKey) { value type }
        }
      }
    }
  }`;

export interface GqlCount {
  count: number;
  precision: string;
}

/** Замовлення в переліку (OtOrdersIndex). */
export interface GqlOrderIndexNode {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  cancelledAt: string | null;
  test: boolean;
  displayFinancialStatus: string | null;
  displayFulfillmentStatus: string | null;
}

export interface GqlOrdersIndex {
  orders: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: GqlOrderIndexNode[] };
}

export interface GqlShopOverview {
  /** ianaTimezone — часовий пояс магазину (початок дня для дати, вибраної власником); у старих імітаціях може бракувати. */
  shop: { name: string; myshopifyDomain: string; currencyCode: string; ianaTimezone?: string | null; primaryDomain: { host: string } | null };
  products: GqlCount | null;
  variants: GqlCount | null;
  /** Дозволи, фактично надані цьому встановленню (джерело правди для read_all_orders). */
  currentAppInstallation: { accessScopes: Array<{ handle: string }> } | null;
}

export interface GqlMetafieldDefinition {
  namespace: string;
  key: string;
  name: string;
  type: { name: string };
}

export interface GqlMetafieldDefinitions {
  variant: { nodes: GqlMetafieldDefinition[] };
  product: { nodes: GqlMetafieldDefinition[] };
}

export interface GqlMetafieldValue {
  value: string;
  type: string;
}

interface DimensionFields {
  length: GqlMetafieldValue | null;
  width: GqlMetafieldValue | null;
  height: GqlMetafieldValue | null;
}

export interface GqlVariantDimensionsPage {
  productVariants: {
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    nodes: Array<DimensionFields & { id: string; product: DimensionFields & { id: string } }>;
  };
}
