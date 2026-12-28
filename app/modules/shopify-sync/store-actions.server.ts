/**
 * Дії розділу «Магазин Shopify» у «Налаштуваннях» (лише власник; лише робочий режим). Сервіси — store-binding.server.ts
 * і dimensions.server.ts; тут — розбір форми, дозволи й журнал дій.
 */
import { requirePermission } from "~/domain/permissions";
import { DomainError } from "~/lib/errors";
import { formString } from "~/server/http.server";
import type { RequestContext } from "~/server/types";
import type { ActionResult } from "~/components/action-banner";
import { writeAudit } from "~/modules/audit/audit.server";
import { shopifyDimensionsSchema } from "~/modules/settings/schema";
import { saveWarehouseSettings } from "~/modules/warehouse/settings.server";
import { ordersImportStart } from "./completeness.server";
import { listDimensionDefinitions, startDimensionsSync, type DimensionDefinitionView } from "./dimensions.server";
import { boundShop, compareWithShopify, defaultImportSince, startFullSync, switchToShop, type CountComparison } from "./store-binding.server";
import { currentShop } from "./sync.server";

export const STORE_INTENTS = ["storeSwitch", "storeFullSync", "storeCompare", "storeDimensions", "saveShopifyDimensions"] as const;
export type StoreIntent = (typeof STORE_INTENTS)[number];

export type StoreActionResult = ActionResult & { compare?: CountComparison; definitions?: DimensionDefinitionView[] };

/** Перехід/повторні ланцюжки після очищення черги — лише в робочому середовищі (демо не має Shopify). */
async function rescheduleRecurring(ctx: RequestContext) {
  const { scheduleRecurringJobs } = await import("~/server/production-runtime.server");
  await scheduleRecurringJobs(ctx.db);
}

async function adminFor(shop: string) {
  const { adminClientFor } = await import("~/integrations/shopify/admin-client.server");
  return adminClientFor(shop);
}

function ownerOnly(ctx: RequestContext) {
  requirePermission(ctx.actor, "settings.manage");
  if (ctx.actor.role !== "owner") throw new DomainError("error.forbidden", 403);
}

export async function runStoreIntent(ctx: RequestContext, intent: StoreIntent, form: FormData): Promise<StoreActionResult> {
  ownerOnly(ctx);
  if (ctx.mode !== "production") throw new DomainError("shopify.demoUnavailable", 409);
  switch (intent) {
    case "storeSwitch": {
      // Лише на магазин, у якому власник зараз відкрив застосунок (не довільний рядок із форми).
      const target = ctx.sessionShop;
      if (!target || formString(form, "shop") !== target) throw new DomainError("shopifyStore.error.badShop", 400);
      const r = await switchToShop(ctx.db, ctx.actor, target, ctx.now(), { force: form.get("force") === "1" });
      await rescheduleRecurring(ctx);
      const install = await currentShop(ctx.db);
      const { since } = await startFullSync(ctx.db, ctx.actor, target, { since: defaultImportSince(install?.scopes), now: ctx.now() });
      return {
        ok: true,
        message: "shopifyStore.result.switched",
        params: { archive: r.archive, orders: r.purged.orders, products: r.purged.products, since },
      };
    }
    case "storeFullSync": {
      const shop = await boundShop(ctx.db);
      if (!shop || (ctx.sessionShop && ctx.sessionShop !== shop)) throw new DomainError("shopifyStore.error.notBound", 409);
      const { since } = await startFullSync(ctx.db, ctx.actor, shop, { since: formString(form, "since"), now: ctx.now() });
      return { ok: true, message: "shopifyStore.result.fullSyncQueued", params: { since } };
    }
    case "storeCompare": {
      // Лише читання з Shopify: прив'язаний магазин, а поки прив'язки немає — магазин поточного входу.
      const shop = (await boundShop(ctx.db)) ?? ctx.sessionShop;
      if (!shop) throw new DomainError("shopifyStore.error.notBound", 409);
      // Порожня дата — від початку імпорту: раніших замовлень у застосунку й не має бути, різниця нічого б не означала.
      const since = formString(form, "since") || (await ordersImportStart(ctx.db))?.since || defaultImportSince(null, ctx.now());
      const compare = await compareWithShopify(ctx.db, await adminFor(shop), since, ctx.now());
      await writeAudit(ctx.db, ctx.actor, "shopify.counts_compared", { type: "shop", id: shop }, {
        since,
        shopifyPaidOrders: compare.shopify.paidOrders,
        localOrders: compare.local.orders,
        missingOrders: compare.check.missingCount,
        shopifyProducts: compare.shopify.products,
        localProducts: compare.local.products,
      });
      return { ok: true, message: "shopifyStore.result.compared", compare };
    }
    case "storeDimensions": {
      const shop = await boundShop(ctx.db);
      if (!shop) throw new DomainError("shopifyStore.error.notBound", 409);
      const definitions = await listDimensionDefinitions(await adminFor(shop));
      return { ok: true, message: definitions.length ? "shopifyStore.result.definitions" : "shopifyStore.result.noDefinitions", definitions };
    }
    case "saveShopifyDimensions": {
      const version = Number(formString(form, "expectedVersion"));
      if (!Number.isInteger(version)) return { ok: false, error: "error.generic" };
      const parsed = shopifyDimensionsSchema.safeParse({
        namespace: formString(form, "dimNamespace"),
        lengthKey: formString(form, "dimLengthKey"),
        widthKey: formString(form, "dimWidthKey"),
        heightKey: formString(form, "dimHeightKey"),
        unit: formString(form, "dimUnit") || "cm",
      });
      if (!parsed.success) return { ok: false, error: "shopifyStore.error.badMetafield" };
      const { result } = await saveWarehouseSettings(ctx, { shopifyDimensions: parsed.data }, version);
      if (!result.ok) return { ok: false, error: "shopifyStore.error.badMetafield" };
      const shop = await boundShop(ctx.db);
      const queued = shop ? await startDimensionsSync(ctx.db, shop) : false;
      return { ok: true, message: queued ? "shopifyStore.result.dimensionsQueued" : "result.settings.saved" };
    }
  }
}
