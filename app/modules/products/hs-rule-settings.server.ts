/**
 * Зміна правила «HS-код WHEELIE BAR за країною». Лише власник-людина: за код відповідає відправник. Історія й аудит —
 * updateSetting.
 */
import { and, inArray, isNotNull, eq } from "drizzle-orm";
import type { ActionResult } from "~/components/action-banner";
import { orderLineItems, orders, productVariants, products } from "~/db/schema";
import { ForbiddenError, requirePermission } from "~/domain/permissions";
import { VALIDATABLE_STATUSES, revalidateOrdersAfterVariantEdit, writeVariantOverridesInTx } from "~/modules/orders/workflow.server";
import { wheelieBarHsSchema, type WheelieBarHs } from "~/modules/settings/schema";
import { getSetting, updateSetting } from "~/modules/settings/settings.server";
import type { ServiceContext } from "~/server/types";
import { effectiveVariant, readOverrides } from "./customs-overrides";
import { hsRuleApplies, hsRuleFingerprint } from "./hs-rule";
import { hsRuleVariantIds } from "./hs-rule.server";

function assertOwner(ctx: ServiceContext): void {
  requirePermission(ctx.actor, "settings.manage");
  if (ctx.actor.kind !== "user" || ctx.actor.role !== "owner") throw new ForbiddenError("settings.manage");
}

const digits = (v: string) => v.replace(/[\s.]/g, "");

/** rows — рядки форми; повністю порожній рядок пропускається. */
export async function saveHsRule(
  ctx: ServiceContext,
  input: { defaultCode: string; rows: readonly { country: string; hsCode: string }[] },
  version: number,
): Promise<ActionResult> {
  assertOwner(ctx);
  const current = await getSetting(ctx.db, "customs");
  const parsed = wheelieBarHsSchema.safeParse({
    ...current.wheelieBarHs,
    defaultCode: digits(input.defaultCode),
    countries: input.rows
      .map((r) => ({ country: r.country.trim().toUpperCase(), hsCode: digits(r.hsCode) }))
      .filter((r) => r.country !== "" || r.hsCode !== ""),
  });
  if (!parsed.success) return { ok: false, error: "settings.hsRule.invalid" };
  const before = [current.wheelieBarHs, parsed.data] as const;
  const saved = await updateSetting(ctx.db, ctx.actor, "customs", { ...current, wheelieBarHs: parsed.data }, version);
  if (!saved.ok) return { ok: false, error: "error.validation", fieldErrors: saved.fieldErrors };
  if (hsRuleFingerprint(before[0]) !== hsRuleFingerprint(before[1])) await revalidateHsOrders(ctx, before);
  return { ok: true, message: "settings.hsRule.saved" };
}

/** Уже перевірені відкриті замовлення з WHEELIE BAR перевіряються з новими кодами (накладні не створюються). */
/**
 * Рішення власника 30.12.2026 — код за країною для ВСІХ WHEELIE BAR. Один із двох кодів правила, раніше вписаний у варіант,
 * перебивав би правило (посилка до США пішла б із кодом «для решти»), тож прибирається. Інший код людини лишається.
 */
export async function clearRuleCodesFromVariants(ctx: ServiceContext, rule: WheelieBarHs): Promise<number> {
  requirePermission(ctx.actor, "settings.manage");
  const codes = new Set([rule.defaultCode, ...rule.countries.map((c) => c.hsCode)]);
  const rows = await ctx.db
    .select({ id: productVariants.id, title: products.title, handle: products.handle })
    .from(productVariants)
    .innerJoin(products, eq(products.id, productVariants.productId))
    .orderBy(productVariants.id);
  const affected = new Set<string>();
  let cleared = 0;
  for (const product of rows) {
    const orderIds = await ctx.db.transaction(async (tx) => {
      const [row] = await tx.select().from(productVariants).where(eq(productVariants.id, product.id)).for("no key update");
      if (!row) return null;
      const { hsCode, ...rest } = readOverrides(row.customsOverrides);
      if (!hsCode || !codes.has(hsCode)) return null;
      if (!hsRuleApplies(effectiveVariant({ ...row, customsOverrides: rest }), product)) return null;
      return writeVariantOverridesInTx(tx, ctx, row.id, rest, { fields: ["hsCode"], via: "owner_answer" });
    });
    if (!orderIds) continue;
    cleared += 1;
    for (const id of orderIds) affected.add(id);
  }
  if (affected.size > 0) await revalidateOrdersAfterVariantEdit(ctx, [...affected]);
  return cleared;
}

export async function revalidateHsOrders(ctx: ServiceContext, rules: readonly WheelieBarHs[]): Promise<void> {
  const variants = new Set<string>();
  for (const rule of rules) for (const id of await hsRuleVariantIds(ctx.db, rule)) variants.add(id);
  if (variants.size === 0) return;
  const rows = await ctx.db
    .selectDistinct({ id: orders.id })
    .from(orderLineItems)
    .innerJoin(orders, eq(orderLineItems.orderId, orders.id))
    .where(and(inArray(orderLineItems.variantId, [...variants]), inArray(orders.status, [...VALIDATABLE_STATUSES]), isNotNull(orders.lastValidatedAt)));
  await revalidateOrdersAfterVariantEdit(ctx, rows.map((r) => r.id));
}
