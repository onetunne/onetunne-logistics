/**
 * Правила, джерело яких — Shopify (лише читання Admin API): єдина локація складу, поля габаритів і огляд полів товарів, у яких
 * магазин зберігає митні дані. Значення товарів звідси не записуються — лише знайдені поля показуються власнику.
 */
import { ShopifyApiError } from "~/integrations/shopify/admin-client.server";
import { ensureDefaultWarehouse } from "~/modules/inventory/warehouse.server";
import { ensureWarehouseLocation } from "~/modules/inventory-sync/location.server";
import { applyWheelieBarDescriptions } from "~/modules/products/wheelie-bar-description.server";
import { applyWheelieBarMaterial } from "~/modules/products/wheelie-bar-material.server";
import { dimensionsMappingConfigured } from "~/modules/settings/schema";
import { loadSettings } from "~/modules/settings/settings.server";
import { startDimensionsSync } from "~/modules/shopify-sync/dimensions.server";
import { dimensionsMappingFrom, scanShopifyProductFields } from "~/modules/shopify-sync/product-fields.server";
import { saveWarehouseSettings } from "~/modules/warehouse/settings.server";
import type { AutoRule } from "./engine.server";
import { clearedByPerson } from "./rules-settings.server";

/** Матеріал і митний опис сталевих WHEELIE BAR (доручення власника 28.12 і 30.12.2026); усе сумнівне лишається власнику. */
export const wheelieBarMaterialRule: AutoRule = async ({ svc }) => {
  const r = await applyWheelieBarMaterial(svc);
  const { filled: described } = await applyWheelieBarDescriptions(svc);
  const params = { filled: r.filled, already: r.alreadySet, ask: r.ask.length, others: r.others.length, described };
  if (r.filled > 0 || described > 0) return { state: "applied", params };
  // Каталог ще не завантажено — спробувати згодом.
  return r.alreadySet === 0 && r.ask.length === 0 && r.others.length === 0 ? { state: "waiting", params } : { state: "done", params };
};

export const shopifyCatalogRule: AutoRule = async ({ svc, shop, admin, memory }) => {
  if (!admin || !shop) return { state: "waiting", params: { reason: "no_shop" } };
  const api = await admin();

  const warehouse = await ensureDefaultWarehouse(svc.db);
  // Перелік локацій потребує окремого дозволу Shopify (read_locations). Без нього решта правила (габарити) працює далі:
  // локація потрібна лише звірці складу, накладним — ні.
  const location = await ensureWarehouseLocation(svc.db, api, warehouse).catch((e: unknown) => {
    if (e instanceof ShopifyApiError && e.code === "ACCESS_DENIED") return { status: "denied" as const };
    throw e;
  });
  let applied = location.status === "ready" && location.source === "auto" ? 1 : 0;

  const scan = await scanShopifyProductFields(svc.db, api, svc.now());
  let dimensions = 0;
  const { values, versions } = await loadSettings(svc.db);
  if (dimensionsMappingConfigured(values.warehouse.shopifyDimensions)) memory.add("dimensions");
  else {
    // Поля прочитано не повністю → серед непрочитаних може бути другий набір габаритів: вибору немає.
    const partial = scan.errors.some((e) => e.part === "productMetafields" || e.part === "variantMetafields");
    const mapping = partial ? null : dimensionsMappingFrom(scan.fields);
    const cleared = memory.has("dimensions") || (await clearedByPerson(svc.db, "warehouse", (v) => dimensionsMappingConfigured(v.shopifyDimensions)));
    if (mapping && !cleared) {
      const { result } = await saveWarehouseSettings(svc, { shopifyDimensions: mapping }, versions.warehouse);
      if (!result.ok) return { state: "failed" };
      memory.add("dimensions");
      await startDimensionsSync(svc.db, shop);
      dimensions = 1;
      applied += 1;
    }
  }
  const params = { location: location.status, dimensions, fields: scan.fields.filter((f) => f.filled > 0).length };
  return { state: applied > 0 ? "applied" : "done", params };
};
