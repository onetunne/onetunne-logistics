/**
 * Дані наборів Mystery Box (mystery-box.ts) → варіанти: вага, матеріал, митний опис, HS-код. Лише перевизначення застосунку,
 * Shopify не змінюється. Кожне поле — щонайбільше раз на варіант: змінене чи очищене людиною не повертається.
 * Опис, матеріал і код заповнюються лише порожні; вага — завжди (власник назвав її замість ваги з Shopify).
 */
import { and, eq, inArray } from "drizzle-orm";
import { auditLog, productVariants, products } from "~/db/schema";
import { ForbiddenError, requirePermission } from "~/domain/permissions";
import { revalidateOrdersAfterVariantEdit, writeVariantOverridesInTx } from "~/modules/orders/workflow.server";
import type { ServiceContext } from "~/server/types";
import { effectiveVariant, readOverrides, type CustomsOverrides } from "./customs-overrides";
import { MYSTERY_BOXES, mysteryTier } from "./mystery-box";

const FIELDS = ["weightGrams", "material", "customsDescription", "hsCode"] as const;

export async function applyMysteryBoxData(ctx: ServiceContext): Promise<{ filled: number }> {
  requirePermission(ctx.actor, "orders.edit");
  if (ctx.actor.role !== "owner") throw new ForbiddenError("orders.edit");
  const rows = (
    await ctx.db.select({ id: productVariants.id, title: products.title }).from(productVariants).innerJoin(products, eq(products.id, productVariants.productId))
  ).flatMap((r) => {
    const tier = mysteryTier(r.title);
    return tier ? [{ id: r.id, data: MYSTERY_BOXES[tier] }] : [];
  });
  if (rows.length === 0) return { filled: 0 };
  const history = await ctx.db
    .select({ id: auditLog.entityId, details: auditLog.details })
    .from(auditLog)
    .where(and(eq(auditLog.entityType, "variant"), eq(auditLog.action, "product.customs_updated"), inArray(auditLog.entityId, rows.map((r) => r.id))));
  const touched = new Set(history.flatMap((h) => ((h.details as { fields?: string[] } | null)?.fields ?? []).map((f) => `${h.id}:${f}`)));

  let filled = 0;
  const affected = new Set<string>();
  for (const { id, data } of rows.sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const orderIds = await ctx.db.transaction(async (tx) => {
      const [row] = await tx.select().from(productVariants).where(eq(productVariants.id, id)).for("no key update");
      if (!row) return null;
      const now = effectiveVariant(row);
      const overrides = readOverrides(row.customsOverrides);
      const patch: CustomsOverrides = {};
      for (const f of FIELDS) {
        const value = data[f];
        if (value === null || touched.has(`${id}:${f}`) || overrides[f] !== undefined) continue;
        if (f === "weightGrams" ? now.weightGrams === value : String(now[f] ?? "").trim() !== "") continue;
        Object.assign(patch, { [f]: value });
      }
      const fields = Object.keys(patch);
      return fields.length === 0 ? null : writeVariantOverridesInTx(tx, ctx, id, { ...overrides, ...patch }, { fields, via: "mystery_box_rule" });
    });
    if (!orderIds) continue;
    filled += 1;
    for (const orderId of orderIds) affected.add(orderId);
  }
  if (affected.size > 0) await revalidateOrdersAfterVariantEdit(ctx, [...affected]);
  return { filled };
}
