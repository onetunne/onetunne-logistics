/**
 * Матеріал WHEELIE BAR на справжньому PostgreSQL: фонове правило, синхронізація товарів і власник змінюють ті самі варіанти
 * одночасно (PGlite має одне з'єднання й виконує транзакції послідовно). Без TEST_DATABASE_URL файл пропускається. Дані вигадані.
 */
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { auditLog, products, productVariants } from "~/db/schema";
import { SYSTEM_ACTOR, type Actor } from "~/domain/permissions";
import { createDemoCarriers } from "~/server/demo-runtime.server";
import { DemoShopifyGateway } from "~/integrations/shopify/types";
import { updateVariantCustomsData } from "~/modules/orders/workflow.server";
import { effectiveVariant } from "~/modules/products/customs-overrides";
import { applyWheelieBarMaterial } from "~/modules/products/wheelie-bar-material.server";
import { mapProduct } from "~/modules/shopify-sync/mappers";
import { upsertProduct } from "~/modules/shopify-sync/sync.server";
import type { ServiceContext } from "~/server/types";
import { openTestDatabase, OWNER } from "../helpers";
import { gqlProduct } from "../stage2/fixtures";

describe.skipIf(!process.env.TEST_DATABASE_URL)("WHEELIE BAR material on PostgreSQL", () => {
  let h: DatabaseHandle;
  beforeAll(async () => {
    h = await openTestDatabase();
  }, 120_000);
  afterAll(() => h?.close());

  const ctx = (actor: Actor): ServiceContext => ({ mode: "demo", db: h.db, actor, carriers: createDemoCarriers(h.db), shopify: new DemoShopifyGateway(), now: () => new Date() });
  const rule = () => applyWheelieBarMaterial(ctx(SYSTEM_ACTOR));
  /** Товар Shopify з `count` варіантами без матеріалу; `stamp` — час зміни в Shopify (новіша версія того самого товару). */
  const bar = (n: number, count: number, stamp = 0) => {
    const base = gqlProduct(n);
    const [v] = base.variants.nodes;
    return mapProduct({
      ...base,
      title: "ONE TUNNE WHEELIE BAR",
      updatedAt: new Date(Date.UTC(2026, 11, 28, 10, 0, stamp)).toISOString(),
      variants: {
        nodes: Array.from({ length: count }, (_, i) => ({
          ...v!,
          id: `gid://shopify/ProductVariant/${n}${String(i + 1).padStart(2, "0")}`,
          sku: `WB-${n}-${i + 1}`,
          price: "120.0",
          inventoryItem: { ...v!.inventoryItem!, id: `gid://shopify/InventoryItem/${n}${String(i + 1).padStart(2, "0")}`, measurement: { weight: { unit: "KILOGRAMS", value: 1.8 } } },
        })),
      },
    });
  };
  const variantsOf = async (n: number) => {
    const rows = await h.db.select({ v: productVariants }).from(productVariants).innerJoin(products, eq(products.id, productVariants.productId)).where(eq(products.shopifyProductId, `gid://shopify/Product/${n}`));
    return rows.map((r) => r.v);
  };
  const materialRows = (ids: string[]) => h.db.select({ id: auditLog.entityId }).from(auditLog).where(and(inArray(auditLog.entityId, ids), eq(auditLog.action, "product.customs_updated")));

  it("several runs of the rule and catalogue syncs at once: no deadlock, every variant is filled exactly once", async () => {
    for (let n = 1; n <= 6; n++) {
      await upsertProduct(h.db, bar(n, 12), "EUR");
      await Promise.all([rule(), upsertProduct(h.db, bar(n, 12, 1), "EUR"), rule(), upsertProduct(h.db, bar(n, 12, 2), "EUR"), rule()]);
      const variants = await variantsOf(n);
      expect(variants.map((v) => effectiveVariant(v).material)).toEqual(Array(12).fill("Steel"));
      const rows = await materialRows(variants.map((v) => v.id));
      expect([rows.length, new Set(rows.map((r) => r.id)).size]).toEqual([12, 12]);
    }
    expect(await rule()).toMatchObject({ filled: 0, alreadySet: 72, cleared: 0 });
  });

  it("the owner saves another material at the same moment: the owner's value stays", async () => {
    for (let n = 11; n <= 16; n++) {
      await upsertProduct(h.db, bar(n, 3), "EUR");
      const [first] = await variantsOf(n);
      await Promise.all([rule(), updateVariantCustomsData(ctx(OWNER), first!.id, { material: "Aluminium" }), rule()]);
      const after = await variantsOf(n);
      expect(effectiveVariant(after.find((v) => v.id === first!.id)!).material).toBe("Aluminium");
      expect(after.filter((v) => v.id !== first!.id).map((v) => effectiveVariant(v).material)).toEqual(["Steel", "Steel"]);
    }
  });
});
