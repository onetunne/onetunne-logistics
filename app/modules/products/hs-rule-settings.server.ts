/**
 * Зміна правила «HS-код WHEELIE BAR за країною» і позначка «брокер звірив». Лише власник-людина: за код відповідає
 * відправник. Історія й аудит — updateSetting. Зміна кодів скасовує позначку сама (відбиток не збігається).
 */
import { and, inArray, isNotNull, eq } from "drizzle-orm";
import type { ActionResult } from "~/components/action-banner";
import { orderLineItems, orders } from "~/db/schema";
import { ForbiddenError, requirePermission } from "~/domain/permissions";
import { VALIDATABLE_STATUSES, revalidateOrdersAfterVariantEdit } from "~/modules/orders/workflow.server";
import { wheelieBarHsSchema, type WheelieBarHs } from "~/modules/settings/schema";
import { getSetting, updateSetting } from "~/modules/settings/settings.server";
import type { ServiceContext } from "~/server/types";
import { hsRuleActive, hsRuleFingerprint } from "./hs-rule";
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
  if (hsRuleFingerprint(before[0]) !== hsRuleFingerprint(before[1])) await revalidateOrders(ctx, before);
  return { ok: true, message: "settings.hsRule.saved" };
}

/** Уже перевірені відкриті замовлення з WHEELIE BAR перевіряються з новими кодами (накладні не створюються). */
async function revalidateOrders(ctx: ServiceContext, rules: readonly WheelieBarHs[]): Promise<void> {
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

/** fingerprint — коди, які власник бачив на сторінці: підтвердити змінені тим часом коди не можна. */
export async function confirmHsRuleWithBroker(ctx: ServiceContext, fingerprint: string, version: number): Promise<ActionResult> {
  assertOwner(ctx);
  const current = await getSetting(ctx.db, "customs");
  const actual = hsRuleFingerprint(current.wheelieBarHs);
  if (!hsRuleActive(current.wheelieBarHs) || fingerprint !== actual) return { ok: false, error: "settings.hsRule.changed" };
  if (current.wheelieBarHs.brokerConfirmed === actual) return { ok: true, message: "settings.hsRule.confirmed", tone: "info" };
  const saved = await updateSetting(ctx.db, ctx.actor, "customs", { ...current, wheelieBarHs: { ...current.wheelieBarHs, brokerConfirmed: actual } }, version);
  return saved.ok ? { ok: true, message: "settings.hsRule.confirmed" } : { ok: false, error: "error.validation", fieldErrors: saved.fieldErrors };
}
