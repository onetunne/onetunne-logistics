/**
 * GraphQL Admin API 2026-10: підключений магазин, порівняння кількостей і габарити товарів (лише ЧИТАННЯ Shopify).
 * Звірено з shopify.dev (.md-сторінки):
 * - queries/ordersCount (read_orders), queries/productsCount і queries/productVariantsCount (read_products):
 *   аргументи `query` і `limit` (за замовчуванням 10000; `limit: null` — без обмеження) → Count { count precision }.
 *   Без read_all_orders Shopify віддає лише замовлення за останні 60 днів (і рахує так само).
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

export const SHOP_OVERVIEW_QUERY = `#graphql
  query OtShopOverview($ordersQuery: String!, $paidQuery: String!) {
    shop { name myshopifyDomain currencyCode ianaTimezone primaryDomain { host } }
    allOrders: ordersCount(query: $ordersQuery, limit: null) { count precision }
    paidOrders: ordersCount(query: $paidQuery, limit: null) { count precision }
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

export interface GqlShopOverview {
  /** ianaTimezone — часовий пояс магазину (межа дня в пошуку Shopify «created_at:>=дата»); у старих імітаціях може бракувати. */
  shop: { name: string; myshopifyDomain: string; currencyCode: string; ianaTimezone?: string | null; primaryDomain: { host: string } | null };
  allOrders: GqlCount | null;
  paidOrders: GqlCount | null;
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
