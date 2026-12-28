/**
 * Габарити варіантів із метаполів Shopify (лише ЧИТАННЯ Shopify). У Shopify немає полів довжини/ширини/висоти
 * (InventoryItemMeasurement — лише вага), тож джерело — метаполя, вказані власником у налаштуваннях складу
 * (warehouse.shopifyDimensions). Записуються колонки product_variants.length_mm/width_mm/height_mm («дані Shopify»);
 * габарити, змінені в застосунку (customs_overrides), мають пріоритет і не змінюються. Відсутнє / неповне значення
 * в Shopify НЕ стирає наявних габаритів.
 */
import { eq } from "drizzle-orm";
import type { Db, DbOrTx } from "~/db/client.server";
import { productVariants } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import type { AdminGraphql } from "~/integrations/shopify/admin-client.server";
import {
  DIMENSIONS_PAGE_SIZE,
  METAFIELD_DEFINITIONS_FIRST,
  METAFIELD_DEFINITIONS_QUERY,
  VARIANT_DIMENSIONS_PAGE_QUERY,
  type GqlMetafieldDefinitions,
  type GqlVariantDimensionsPage,
} from "~/integrations/shopify/store-graphql";
import { writeAudit } from "~/modules/audit/audit.server";
import { enqueueJob } from "~/modules/jobs/queue.server";
import { dimensionsMappingConfigured } from "~/modules/settings/schema";
import { getSetting } from "~/modules/settings/settings.server";
import { looksLikeDimensionDefinition, resolveDimensions } from "./dimensions";
import { JOB } from "./jobs";
import { customsDataChanged, queueOrderRevalidation } from "./product-revalidation.server";

export interface DimensionsProgress {
  scanned: number;
  updated: number;
  unchanged: number;
  partial: number;
  missing: number;
  unknownVariant: number;
}

const ZERO: DimensionsProgress = { scanned: 0, updated: 0, unchanged: 0, partial: 0, missing: 0, unknownVariant: 0 };

/** Початок читання габаритів (лише коли відповідність налаштовано). false — не налаштовано. */
export async function startDimensionsSync(db: DbOrTx, shop: string): Promise<boolean> {
  const mapping = (await getSetting(db, "warehouse")).shopifyDimensions;
  if (!dimensionsMappingConfigured(mapping)) return false;
  await enqueueJob(db, JOB.dimensionsPage, { shop, after: null, progress: ZERO }, { dedupeKey: "dimensions:start" });
  return true;
}

function progressOf(raw: unknown): DimensionsProgress {
  const p = (raw ?? {}) as Partial<Record<keyof DimensionsProgress, unknown>>;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return {
    scanned: n(p.scanned),
    updated: n(p.updated),
    unchanged: n(p.unchanged),
    partial: n(p.partial),
    missing: n(p.missing),
    unknownVariant: n(p.unknownVariant),
  };
}

/** Сторінка варіантів: габарити з метаполів → колонки варіанта. Наступна сторінка — окреме завдання. */
export async function syncDimensionsPage(
  db: Db,
  admin: AdminGraphql,
  shop: string,
  after: string | null,
  rawProgress?: unknown,
): Promise<DimensionsProgress & { done: boolean }> {
  const mapping = (await getSetting(db, "warehouse")).shopifyDimensions;
  const progress = progressOf(rawProgress);
  if (!dimensionsMappingConfigured(mapping)) return { ...progress, done: true };
  const data = await admin<GqlVariantDimensionsPage>(VARIANT_DIMENSIONS_PAGE_QUERY, {
    first: DIMENSIONS_PAGE_SIZE,
    after,
    namespace: mapping.namespace,
    lengthKey: mapping.lengthKey,
    widthKey: mapping.widthKey,
    heightKey: mapping.heightKey,
  });
  for (const node of data.productVariants.nodes) {
    progress.scanned++;
    const r = resolveDimensions(node, node.product, mapping.unit);
    if (r.kind === "partial") progress.partial++;
    if (r.kind !== "complete") {
      if (r.kind === "missing") progress.missing++;
      continue;
    }
    const [row] = await db.select().from(productVariants).where(eq(productVariants.shopifyVariantId, node.id));
    if (!row) {
      progress.unknownVariant++;
      continue;
    }
    if (row.lengthMm === r.lengthMm && row.widthMm === r.widthMm && row.heightMm === r.heightMm) {
      progress.unchanged++;
      continue;
    }
    const dims = { lengthMm: r.lengthMm, widthMm: r.widthMm, heightMm: r.heightMm };
    await db.transaction(async (tx) => {
      await tx.update(productVariants).set({ ...dims, updatedAt: new Date() }).where(eq(productVariants.id, row.id));
      if (customsDataChanged(row, { ...row, ...dims })) await queueOrderRevalidation(tx, node.product.id, true);
    });
    progress.updated++;
  }
  const { hasNextPage, endCursor } = data.productVariants.pageInfo;
  if (hasNextPage && endCursor) {
    await enqueueJob(db, JOB.dimensionsPage, { shop, after: endCursor, progress }, { dedupeKey: `dimensions:${endCursor}` });
    return { ...progress, done: false };
  }
  // Підсумок — у журнал дій (лише кількості): показується на сторінці «Магазин Shopify».
  await writeAudit(db, SYSTEM_ACTOR, "shopify.dimensions_synced", { type: "shop", id: shop }, { ...progress });
  return { ...progress, done: true };
}

export interface DimensionDefinitionView {
  owner: "variant" | "product";
  namespace: string;
  key: string;
  name: string;
  type: string;
  likelyDimension: boolean;
}

/** Діагностика: визначення метаполів варіантів і товарів (без значень), схожі на габарити — першими. */
export async function listDimensionDefinitions(admin: AdminGraphql): Promise<DimensionDefinitionView[]> {
  const data = await admin<GqlMetafieldDefinitions>(METAFIELD_DEFINITIONS_QUERY, { first: METAFIELD_DEFINITIONS_FIRST });
  const rows: DimensionDefinitionView[] = [
    ...data.variant.nodes.map((d) => ({ owner: "variant" as const, d })),
    ...data.product.nodes.map((d) => ({ owner: "product" as const, d })),
  ].map(({ owner, d }) => ({
    owner,
    namespace: d.namespace,
    key: d.key,
    name: d.name,
    type: d.type.name,
    likelyDimension: looksLikeDimensionDefinition(d),
  }));
  return rows.sort((a, b) => Number(b.likelyDimension) - Number(a.likelyDimension));
}
