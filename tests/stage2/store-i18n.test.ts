/** Переклади розділу «Магазин Shopify»: однакові ключі й підстановки uk/en, кожен ключ із коду є в словнику. */
import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { DICTIONARIES } from "~/i18n";
import mod from "~/i18n/messages/shopify-store";

const FILES = [
  "app/components/shopify-store-section.tsx",
  "app/components/layout.tsx",
  "app/modules/shopify-sync/store-actions.server.ts",
  "app/modules/shopify-sync/store-binding.server.ts",
];

describe("shopify-store messages", () => {
  it("identical key sets and placeholders in uk and en, no empty strings", () => {
    expect(Object.keys(mod.en).sort()).toEqual(Object.keys(mod.uk).sort());
    const ph = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((x) => x[1]).sort();
    for (const [k, v] of Object.entries(mod.uk)) {
      expect(v.trim().length, k).toBeGreaterThan(0);
      expect(ph(mod.en[k]!), k).toEqual(ph(v));
    }
  });

  it("every key used in the code exists in both dictionaries", () => {
    const used = new Set<string>();
    for (const f of FILES) {
      for (const m of fs.readFileSync(f, "utf8").matchAll(/["`](shopifyStore\.[A-Za-z0-9_.]+)["`]/g)) used.add(m[1]!);
    }
    for (const owner of ["variant", "product"]) used.add(`shopifyStore.dimensions.owner.${owner}`);
    expect(used.size).toBeGreaterThan(60);
    for (const k of used) {
      expect(DICTIONARIES.uk[k], `uk ${k}`).toBeTruthy();
      expect(DICTIONARIES.en[k], `en ${k}`).toBeTruthy();
    }
  });

  it("new background jobs have labels on the Shopify sync page", async () => {
    const { jobTypeKey } = await import("~/pages/shopify-sync");
    for (const type of ["shopify.dimensions_page", "shopify.catalog_scheduled"]) {
      const key = jobTypeKey(type);
      expect(key, type).not.toBeNull();
      expect(DICTIONARIES.uk[`shopify.jobs.type.${key}`], type).toBeTruthy();
    }
  });
});
