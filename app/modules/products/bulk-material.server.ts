/**
 * Матеріал для групи варіантів (сторінка «Товари», лише власник).
 *
 * Навіщо: матеріал обов'язковий для накладної справжнього перевізника (shipments/real-data.ts:
 * customs_material_missing), а варіантів багато (моделі × кольори одного товару). Власник знаходить їх пошуком
 * (наприклад, «WHEELIE») і одним підтвердженням задає матеріал усім знайденим.
 *
 * Правила:
 * - той самий фільтр, що й список сторінки (variantListWhere): пошук обов'язковий; «бракує даних» — як на сторінці;
 * - лише поле material — перевизначення застосунку (Shopify не змінюється), інші перевизначення варіанта зберігаються;
 * - за замовчуванням лише там, де матеріалу немає (ні з Shopify, ні перевизначення); наявні значення — лише якщо власник
 *   зняв «Лише порожні»;
 * - перевірка кількості: якщо між переглядом і підтвердженням список змінився (expected ≠ знайдено), нічого не записано;
 * - одна транзакція (FOR UPDATE варіантів у порядку id), журнал на кожен варіант (`product.customs_updated`, via
 *   bulk_material), після коміту — повторна перевірка замовлень із цими товарами.
 */
import { asc, eq } from "drizzle-orm";
import { products, productVariants } from "~/db/schema";
import { ForbiddenError, requirePermission } from "~/domain/permissions";
import { revalidateOrdersAfterVariantEdit, writeVariantOverridesInTx } from "~/modules/orders/workflow.server";
import type { ServiceContext } from "~/server/types";
import { customsOverridesInputSchema, effectiveVariant, readOverrides } from "./customs-overrides";
import { variantListWhere } from "./repository.server";

/** Найбільше варіантів за одну масову зміну. */
export const BULK_MATERIAL_MAX_VARIANTS = 500;

export interface BulkMaterialInput {
  q: string;
  missing: boolean;
  material: string;
  onlyEmpty: boolean;
  /** Скільки варіантів показала сторінка (захист від зміни списку між переглядом і підтвердженням). */
  expected: number;
}

export type BulkMaterialOutcome =
  | { ok: true; updated: number; skipped: number; revalidated: number }
  | { ok: false; reason: "query_required" | "invalid_material" | "count_changed" | "too_many" | "nothing_found"; found?: number };

/** Масову зміну робить лише власник (роль owner + orders.edit): це зміна митних даних багатьох товарів одразу. */
export function canBulkEditMaterial(actor: ServiceContext["actor"]): boolean {
  return actor.role === "owner" && actor.permissions.has("orders.edit");
}

export async function setMaterialForVariants(ctx: ServiceContext, input: BulkMaterialInput): Promise<BulkMaterialOutcome> {
  requirePermission(ctx.actor, "orders.edit");
  if (ctx.actor.role !== "owner") throw new ForbiddenError("orders.edit");
  const q = input.q.trim();
  if (q === "") return { ok: false, reason: "query_required" };
  const parsed = customsOverridesInputSchema.pick({ material: true }).safeParse({ material: input.material });
  const material = parsed.success ? parsed.data.material : undefined;
  if (!material) return { ok: false, reason: "invalid_material" };

  const result = await ctx.db.transaction(async (tx) => {
    const rows = await tx
      .select({
        id: productVariants.id,
        hsCode: productVariants.hsCode,
        countryOfOrigin: productVariants.countryOfOrigin,
        customsDescription: productVariants.customsDescription,
        customsDescriptionLocal: productVariants.customsDescriptionLocal,
        material: productVariants.material,
        weightGrams: productVariants.weightGrams,
        lengthMm: productVariants.lengthMm,
        widthMm: productVariants.widthMm,
        heightMm: productVariants.heightMm,
        customsOverrides: productVariants.customsOverrides,
      })
      .from(productVariants)
      .innerJoin(products, eq(products.id, productVariants.productId))
      .where(variantListWhere({ q, missing: input.missing }))
      .orderBy(asc(productVariants.id))
      .limit(BULK_MATERIAL_MAX_VARIANTS + 1)
      .for("update", { of: productVariants });
    if (rows.length > BULK_MATERIAL_MAX_VARIANTS) return { kind: "too_many" as const, found: rows.length };
    if (rows.length === 0) return { kind: "nothing_found" as const, found: 0 };
    if (rows.length !== input.expected) return { kind: "count_changed" as const, found: rows.length };
    const orderIds = new Set<string>();
    let updated = 0;
    let skipped = 0;
    for (const row of rows) {
      const current = effectiveVariant(row).material?.trim() ?? "";
      if ((input.onlyEmpty && current !== "") || current === material) {
        skipped += 1;
        continue;
      }
      const overrides = { ...readOverrides(row.customsOverrides), material };
      for (const id of await writeVariantOverridesInTx(tx, ctx, row.id, overrides, { fields: ["material"], via: "bulk_material" })) orderIds.add(id);
      updated += 1;
    }
    return { kind: "done" as const, updated, skipped, orderIds: [...orderIds] };
  });
  if (result.kind !== "done") return { ok: false, reason: result.kind, found: result.found };
  const revalidated = result.orderIds.length > 0 ? await revalidateOrdersAfterVariantEdit(ctx, result.orderIds) : 0;
  return { ok: true, updated: result.updated, skipped: result.skipped, revalidated };
}
