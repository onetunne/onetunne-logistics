/**
 * Матеріал «Steel» для сталевих WHEELIE BAR без матеріалу (правило власника, wheelie-bar.ts). Викликають фонові завдання:
 * автоматичне заповнення налаштувань і синхронізація товарів (нові варіанти).
 *
 * - лише перевизначення застосунку (customs_overrides.material): Shopify не змінюється, наявне значення (з Shopify чи з
 *   застосунку, у будь-якому написанні) не замінюється;
 * - кожен варіант — щонайбільше раз: запис журналу `product.customs_updated` з via = material_rule; матеріал, який
 *   власник після цього очистив, не повертається;
 * - замовлення повторно НЕ перевіряються: матеріал не є входом перевірки даних (validation/products.ts), накладна читає
 *   його в момент створення (shipments/real-data.ts). Масова перевірка перевела б сотні нових замовлень у «Проблеми».
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { auditLog, products, productVariants } from "~/db/schema";
import { ForbiddenError, requirePermission } from "~/domain/permissions";
import { writeVariantOverridesInTx } from "~/modules/orders/workflow.server";
import type { ServiceContext } from "~/server/types";
import { withHsRule } from "./hs-rule";
import { loadHsRule } from "./hs-rule.server";
import { effectiveVariant, readOverrides, type VariantCustomsFields } from "./customs-overrides";
import { applyPriceGuard, classifyWheelieBar, WHEELIE_BAR_MATERIAL, type WheelieBarAskReason, type WheelieBarVerdict } from "./wheelie-bar";

export const MATERIAL_RULE_VIA = "material_rule";

export interface ClassifiedVariant {
  id: string;
  productId: string;
  productTitle: string;
  variantTitle: string;
  /** Активний товар Shopify і невидалений варіант (лише про такі є сенс запитувати). */
  live: boolean;
  hasMaterial: boolean;
  /** Правило вже заповнювало цей варіант (власник міг потім очистити). */
  filledBefore: boolean;
  price: string | null;
  verdict: WheelieBarVerdict;
  /** Перевизначення застосунку → інакше Shopify. */
  effective: VariantCustomsFields;
}

/** Увесь каталог із вердиктом (спільне для правила «Steel» і питань власнику — product-answers.server.ts). */
const STEEL_WORDS = /steel|сталь|сталев/i;

export async function classifyCatalog(db: DbOrTx): Promise<ClassifiedVariant[]> {
  const rows = await db
    .select({
      variant: productVariants,
      productTitle: products.title,
      handle: products.handle,
      status: products.status,
      filledBefore: sql<boolean>`exists (select 1 from ${auditLog} where ${auditLog.entityType} = 'variant' and ${auditLog.entityId} = ${productVariants.id}::text
        and ${auditLog.action} = 'product.customs_updated'
        and (${auditLog.details} ->> 'via' = ${MATERIAL_RULE_VIA}::text or ${auditLog.details} -> 'fields' @> '["material"]'::jsonb))`.mapWith(Boolean),
    })
    .from(productVariants)
    .innerJoin(products, eq(products.id, productVariants.productId))
    .orderBy(asc(products.title), asc(productVariants.id));
  const rule = await loadHsRule(db);
  const classified = applyPriceGuard(
    rows.map((r) => {
      // HS-код WHEELIE BAR дає правило за країною: про нього не питаємо.
      const eff = withHsRule(effectiveVariant(r.variant), { title: r.productTitle, handle: r.handle }, null, rule);
      return {
        id: r.variant.id,
        productId: r.variant.productId,
        productTitle: r.productTitle,
        variantTitle: r.variant.title,
        live: (r.status ?? "ACTIVE") === "ACTIVE" && r.variant.removedAt === null,
        hasMaterial: Boolean(eff.material?.trim()),
        filledBefore: r.filledBefore,
        price: r.variant.price,
        verdict: classifyWheelieBar({ productTitle: r.productTitle, variantTitle: r.variant.title, handle: r.handle, weightGrams: eff.weightGrams }),
        effective: eff,
      };
    }),
  );
  // Інший матеріал у сусіднього варіанта того самого товару (його записала людина чи Shopify) — про решту треба спитати.
  const foreign = new Map<string, string>();
  for (const v of classified) {
    const material = v.effective.material?.trim();
    if (material && !STEEL_WORDS.test(material)) foreign.set(v.productId, material.slice(0, 40));
  }
  return classified.map((v) =>
    v.verdict.kind === "steel" && !v.hasMaterial && foreign.has(v.productId) ? { ...v, verdict: { kind: "ask" as const, reason: "other_material" as const, word: foreign.get(v.productId)! } } : v,
  );
}

export interface MaterialQuestion {
  title: string;
  variants: number;
  /** Чому не заповнено автоматично; null — товар не WHEELIE BAR. */
  reason: WheelieBarAskReason | "cleared" | null;
  /** Слово, через яке виник сумнів. */
  word: string | null;
}

export interface MaterialQuestions {
  /** У назві є «wheelie bar», але це може бути аксесуар, набір, мерч… або власник очистив матеріал. */
  ask: MaterialQuestion[];
  /** Інші активні товари без матеріалу. */
  others: MaterialQuestion[];
}

export interface WheelieBarMaterialResult extends MaterialQuestions {
  filled: number;
  /** Варіантів WHEELIE BAR, у яких матеріал уже був. */
  alreadySet: number;
  /** Варіантів WHEELIE BAR, матеріал яких власник очистив після заповнення (не повертається). */
  cleared: number;
}

/** Активні товари без матеріалу, про які треба запитати власника (назви товарів — не персональні дані). */
function questionsOf(catalog: readonly ClassifiedVariant[]): MaterialQuestions {
  const ask = new Map<string, MaterialQuestion>();
  const others = new Map<string, MaterialQuestion>();
  for (const v of catalog) {
    if (!v.live || v.hasMaterial) continue;
    // Ще не заповнений «steel» — не запитання: правило заповнить його само.
    if (v.verdict.kind === "steel" && !v.filledBefore) continue;
    const reason = v.verdict.kind === "ask" ? v.verdict.reason : v.verdict.kind === "steel" ? ("cleared" as const) : null;
    const word = v.verdict.kind === "ask" ? v.verdict.word : null;
    const list = reason === null ? others : ask;
    const key = `${v.productId}|${reason}|${word}`;
    const q = list.get(key);
    if (q) q.variants += 1;
    else list.set(key, { title: v.productTitle, variants: 1, reason, word });
  }
  return { ask: [...ask.values()], others: [...others.values()] };
}

/** Те саме для сторінки «Готовність до запуску» (лише читання). */
export async function loadMaterialQuestions(db: DbOrTx): Promise<MaterialQuestions> {
  return questionsOf(await classifyCatalog(db));
}

/** Заповнює порожній матеріал WHEELIE BAR. Лише від імені власника або системи (фонове завдання). */
export async function applyWheelieBarMaterial(ctx: ServiceContext): Promise<WheelieBarMaterialResult> {
  requirePermission(ctx.actor, "orders.edit");
  if (ctx.actor.role !== "owner") throw new ForbiddenError("orders.edit");

  const catalog = await classifyCatalog(ctx.db);
  const steel = catalog.filter((v) => v.verdict.kind === "steel");
  const result: WheelieBarMaterialResult = {
    filled: 0,
    alreadySet: steel.filter((v) => v.hasMaterial).length,
    cleared: steel.filter((v) => !v.hasMaterial && v.filledBefore).length,
    ...questionsOf(catalog),
  };

  const byProduct = new Map<string, string[]>();
  for (const v of steel) if (!v.hasMaterial && !v.filledBefore) byProduct.set(v.productId, [...(byProduct.get(v.productId) ?? []), v.id]);
  // Коротка транзакція на товар; спершу рядок товару — той самий порядок блокувань, що й у upsertProduct (sync.server.ts).
  for (const [productId, ids] of [...byProduct].sort(([a], [b]) => (a < b ? -1 : 1))) {
    result.filled += await ctx.db.transaction(async (tx) => {
      const [product] = await tx.select({ title: products.title, handle: products.handle }).from(products).where(eq(products.id, productId)).for("no key update");
      if (!product) return 0;
      const variants = await tx
        .select()
        .from(productVariants)
        .where(and(eq(productVariants.productId, productId), inArray(productVariants.id, ids)))
        .orderBy(asc(productVariants.id))
        .for("no key update");
      let filled = 0;
      for (const v of variants) {
        // Між читанням каталогу й блокуванням назва або матеріал могли змінитися.
        const eff = effectiveVariant(v);
        if (eff.material?.trim()) continue;
        if (classifyWheelieBar({ productTitle: product.title, variantTitle: v.title, handle: product.handle, weightGrams: eff.weightGrams }).kind !== "steel") continue;
        await writeVariantOverridesInTx(tx, ctx, v.id, { ...readOverrides(v.customsOverrides), material: WHEELIE_BAR_MATERIAL }, { fields: ["material"], via: MATERIAL_RULE_VIA });
        filled += 1;
      }
      return filled;
    });
  }
  return result;
}
