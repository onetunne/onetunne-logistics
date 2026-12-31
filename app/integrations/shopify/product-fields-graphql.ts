/**
 * GraphQL Admin API 2026-10: у яких полях магазин ЩЕ зберігає дані товарів — метаполя й HS-коди за країнами. Лише читання.
 * Штатні HS-код, країну походження й вагу щодня читає синхронізація каталогу (graphql.ts), тут їх немає.
 *
 * Документація shopify.dev/docs/api/admin-graphql/2026-10/<назва>.md (перевірено 2026-12-28):
 * - queries/metafieldDefinitions(ownerType: MetafieldOwnerType!, first, after): «Returns a list of metafield definitions.»;
 *   enums/MetafieldOwnerType: PRODUCT, PRODUCTVARIANT; objects/MetafieldDefinition: namespace, key, type { name }, name —
 *   «The human-readable name of the metafield definition.», metafieldsCount: Int! — «The count of the metafields that belong
 *   to the metafield definition.»
 * - objects/Product, objects/ProductVariant: metafields(first, after, namespace) — «The metafield namespace to filter by. If
 *   omitted, all metafields are returned.»; objects/Metafield: value: String! — «Always stored as a string, regardless of the
 *   metafield's type.»
 * - queries/products, фільтр status — «Filter by a comma-separated list of statuses.» (`status:active,draft`);
 *   queries/productVariants, фільтр product_status — «Filter by a comma-separated list of product statuses.»
 *   (`product_status:ACTIVE,DRAFT`).
 * - queries/node — «Returns a specific node (any object that implements the Node interface) by ID»; interfaces/HasMetafields —
 *   metafields товару й варіанта.
 * - objects/InventoryItem: countryHarmonizedSystemCodes — «A list of country specific harmonized system codes.»;
 *   objects/CountryHarmonizedSystemCode: harmonizedSystemCode — «The country-specific harmonized system code. These are
 *   usually longer than 6 digits.»
 * - Доступ — наявний: Product і ProductVariant — «Requires `read_products` access scope.»; InventoryItem і
 *   CountryHarmonizedSystemCode — «Requires `read_inventory` access scope or `read_products` access scope.»; Metafield —
 *   «Requires access to protected customer data». Метаполя, закриті іншим застосунком, Shopify не показує.
 *
 * Кожна частина — окремий запит: помилка доступу до одного поля відхиляє всю відповідь GraphQL.
 * Вартість (об'єкт — 1, з'єднання — 2 + first; ліміт запиту — 1000): рядки SIZES у tests/stage5/shopify-query-cost.test.ts.
 */
import type { PageInfo } from "./graphql";

export const FIELD_DEFINITIONS_PAGE_SIZE = 100;
/** Товарів на сторінку × метаполів кожного (решта метаполів товару — MORE_METAFIELDS_QUERY). */
export const METAFIELD_PRODUCTS_PAGE_SIZE = 8;
export const PRODUCT_METAFIELDS_FIRST = 50;
/** Варіантів на сторінку × метаполів кожного. */
export const METAFIELD_VARIANTS_PAGE_SIZE = 16;
export const VARIANT_METAFIELDS_FIRST = 25;
export const MORE_METAFIELDS_PAGE_SIZE = 250;
export const COUNTRY_HS_VARIANTS_PAGE_SIZE = 50;
export const COUNTRY_HS_CODES_FIRST = 10;

export const PRODUCT_FIELD_DEFINITIONS_QUERY = `#graphql
  query OtProductFieldDefinitions($ownerType: MetafieldOwnerType!, $first: Int!, $after: String) {
    metafieldDefinitions(ownerType: $ownerType, first: $first, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { namespace key name type { name } metafieldsCount }
    }
  }`;

export const ACTIVE_PRODUCT_METAFIELDS_QUERY = `#graphql
  query OtActiveProductMetafields($first: Int!, $after: String, $metafields: Int!) {
    owners: products(first: $first, after: $after, query: "status:active") {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        metafields(first: $metafields) {
          pageInfo { hasNextPage endCursor }
          nodes { namespace key type value }
        }
      }
    }
  }`;

export const PRODUCT_TEXTS_PAGE_SIZE = 50;
/** Описи товарів (наповнення й матеріали) — лише для перевірки даних (/ops/check). */
export const PRODUCT_TEXTS_QUERY = `#graphql
  query OtProductTexts($first: Int!, $after: String) {
    products(first: $first, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { title status descriptionHtml }
    }
  }`;

export const ACTIVE_VARIANT_METAFIELDS_QUERY = `#graphql
  query OtActiveVariantMetafields($first: Int!, $after: String, $metafields: Int!) {
    owners: productVariants(first: $first, after: $after, query: "product_status:ACTIVE") {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        metafields(first: $metafields) {
          pageInfo { hasNextPage endCursor }
          nodes { namespace key type value }
        }
      }
    }
  }`;

/** Наступні метаполя одного товару чи варіанта, які не вмістилися на сторінку переліку. */
export const MORE_METAFIELDS_QUERY = `#graphql
  query OtMoreMetafields($id: ID!, $first: Int!, $after: String) {
    node(id: $id) {
      ... on HasMetafields {
        metafields(first: $first, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes { namespace key type value }
        }
      }
    }
  }`;

export const VARIANT_COUNTRY_HS_CODES_QUERY = `#graphql
  query OtVariantCountryHsCodes($first: Int!, $after: String, $codes: Int!) {
    productVariants(first: $first, after: $after, query: "product_status:ACTIVE") {
      pageInfo { hasNextPage endCursor }
      nodes {
        inventoryItem {
          countryHarmonizedSystemCodes(first: $codes) { nodes { countryCode harmonizedSystemCode } }
        }
      }
    }
  }`;

export interface GqlPage<T> {
  pageInfo: PageInfo;
  nodes: T[];
}

export interface GqlFieldDefinition {
  namespace: string;
  key: string;
  name: string;
  type: { name: string };
  metafieldsCount: number;
}

export interface GqlMetafield {
  namespace: string;
  key: string;
  type: string;
  value: string;
}

export interface GqlFieldDefinitionsPage {
  metafieldDefinitions: GqlPage<GqlFieldDefinition>;
}

export interface GqlMetafieldOwnersPage {
  owners: GqlPage<{ id: string; metafields: GqlPage<GqlMetafield> }>;
}

export interface GqlMoreMetafields {
  /** null — товар або варіант щойно видалено. */
  node: { metafields: GqlPage<GqlMetafield> } | null;
}

export interface GqlVariantCountryHsCodesPage {
  productVariants: GqlPage<{
    inventoryItem: { countryHarmonizedSystemCodes: { nodes: Array<{ countryCode: string; harmonizedSystemCode: string }> } } | null;
  }>;
}

/** Додаткові поля замовлень (лише назви й типи, без значень): діагностика /ops/check «registration». */
export const ORDER_EXTRA_FIELDS_LIMIT = 20;
export interface OrderExtraFields {
  metafields?: { nodes: Array<{ namespace: string; key: string; type: string }> };
  customAttributes?: Array<{ key: string }>;
}
export const ORDER_EXTRA_FIELDS_QUERY = `#graphql
  query OtOrderExtraFields($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Order {
        metafields(first: 15) { nodes { namespace key type } }
        customAttributes { key }
      }
    }
  }`;
