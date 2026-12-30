/**
 * Митний опис англійською для WHEELIE BAR без опису: назва товару — саме з нею Nova Post приймала накладні власника.
 * Рішення власника 30.12.2026 («перевір усю наявну інформацію», «мінімальне ручне втручання»). Лише товар, який
 * classifyWheelieBar упевнено визнає WHEELIE BAR; назва з кирилицею — ні. Як і матеріал (wheelie-bar-material.server.ts):
 * лише перевизначення застосунку, щонайбільше раз на варіант — опис, який людина змінила чи очистила, не повертається.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { auditLog, productVariants } from "~/db/schema";
import { ForbiddenError, requirePermission } from "~/domain/permissions";
import { revalidateOrdersAfterVariantEdit, writeVariantOverridesInTx } from "~/modules/orders/workflow.server";
import type { ServiceContext } from "~/server/types";
import { effectiveVariant, readOverrides } from "./customs-overrides";
import { isEnglishText } from "./product-answers";
import { classifyCatalog } from "./wheelie-bar-material.server";

const DESCRIPTION_MAX = 200;

export async function applyWheelieBarDescriptions(ctx: ServiceContext): Promise<{ filled: number }> {
  requirePermission(ctx.actor, "orders.edit");
  if (ctx.actor.role !== "owner") throw new ForbiddenError("orders.edit");
  const empty = (await classifyCatalog(ctx.db)).filter((v) => {
    const title = v.productTitle.trim();
    return v.verdict.kind === "steel" && !v.effective.customsDescription?.trim() && title !== "" && title.length <= DESCRIPTION_MAX && isEnglishText(title);
  });
  if (empty.length === 0) return { filled: 0 };
  const touched = await ctx.db
    .select({ id: auditLog.entityId })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.entityType, "variant"),
        eq(auditLog.action, "product.customs_updated"),
        inArray(auditLog.entityId, empty.map((v) => v.id)),
        sql`${auditLog.details} -> 'fields' @> '["customsDescription"]'::jsonb`,
      ),
    );
  const before = new Set(touched.map((r) => r.id));
  let filled = 0;
  const affected = new Set<string>();
  for (const v of empty) {
    if (before.has(v.id)) continue;
    const orderIds = await ctx.db.transaction(async (tx) => {
      const [row] = await tx.select().from(productVariants).where(eq(productVariants.id, v.id)).for("no key update");
      // Між читанням каталогу й блокуванням опис могла вписати людина.
      if (!row || effectiveVariant(row).customsDescription?.trim()) return null;
      const next = { ...readOverrides(row.customsOverrides), customsDescription: v.productTitle.trim() };
      return writeVariantOverridesInTx(tx, ctx, v.id, next, { fields: ["customsDescription"], via: "description_rule" });
    });
    if (!orderIds) continue;
    filled += 1;
    for (const id of orderIds) affected.add(id);
  }
  // Лише вже перевірені замовлення: зауваження «немає митного опису» закривається саме; накладні не створюються.
  if (affected.size > 0) await revalidateOrdersAfterVariantEdit(ctx, [...affected]);
  return { filled };
}
