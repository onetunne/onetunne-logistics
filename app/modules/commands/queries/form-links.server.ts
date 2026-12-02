/**
 * Етап 7 (S7-1): `ot_form_link` — посилання на НАШУ форму складу/виробництва замість зміни (docs/stage7-design.md
 * §5.1 №11, D11). Нічого не змінює: перевіряє дозвіл форми (той самий, що перевірить дія сторінки) і посилання
 * (SKU / штрихкод / код матеріалу / номер партії), повертає посилання на сторінку з формою. Підтвердження — наявний
 * потік preview → confirmed на сторінці (receive_production лишається «критичною»: людина підтверджує завжди).
 *
 * Дозволи форм — з наявних сервісів: OPERATION_PERMISSIONS (warehouse/operations.server.ts) для надходження, браку й
 * інвентаризації; materialStockPermission("receive") для матеріалів; production.manage для нової партії;
 * warehouse.receive для надходження з партії (команда receive_production). Пошук товару — точний SKU (без регістру)
 * або штрихкод, як команди складу; кілька збігів — ambiguous (людина уточнює).
 *
 * Заповнення форми параметрами (`?op=…&sku=…&qty=…`) визначає S7-4 за погодженням власника — доти prefilled: false,
 * посилання просто відкриває форму потрібного товару/партії.
 */
import { eq, sql } from "drizzle-orm";
import { packagingMaterials, productionBatches } from "~/db/schema";
import { can, type Permission } from "~/domain/permissions";
import { materialStockPermission } from "~/modules/packaging/materials.server";
import { displayVariantTitle } from "~/modules/warehouse/constants";
import { OPERATION_PERMISSIONS } from "~/modules/warehouse/operations.server";
import type { ServiceContext } from "~/server/types";
import type { FORM_KINDS, ToolOutput, ToolParsedInput } from "../catalog";
import { appLink } from "../projections/links";
import { clipOptional, clipText } from "../projections/text";

type FormKind = (typeof FORM_KINDS)[number];
type Output = ToolOutput<"ot_form_link">;

/** Дозвіл, який перевірить дія сторінки форми. */
export const FORM_PERMISSIONS: Readonly<Record<FormKind, Permission>> = {
  receive_stock: OPERATION_PERMISSIONS.receiveStock,
  mark_defective: OPERATION_PERMISSIONS.markDefective,
  stock_count: OPERATION_PERMISSIONS.adjustToCount,
  material_receive: materialStockPermission("receive"),
  production_batch: "production.manage",
  production_receipt: "warehouse.receive",
};

const VARIANT_FORMS: readonly FormKind[] = ["receive_stock", "mark_defective", "stock_count", "production_batch"];

const rowsOf = <T>(r: unknown): T[] => ((r as { rows?: T[] }).rows ?? (r as T[]));

interface VariantHit extends Record<string, unknown> {
  variant_id: string;
  stock_item_id: string | null;
  sku: string | null;
  title: string;
  variant_title: string | null;
}

/** Варіант за точним SKU (без регістру) або штрихкодом — як findVariants команд складу (до 2 — щоб знати про неоднозначність). */
async function findVariant(ctx: ServiceContext, ref: { sku?: string; barcode?: string }): Promise<VariantHit[]> {
  const where = ref.sku ? sql`lower(v."sku") = lower(${ref.sku})` : sql`v."barcode" = ${ref.barcode ?? ""}`;
  return rowsOf<VariantHit>(
    await ctx.db.execute(sql`select v."id" as variant_id, si."id" as stock_item_id, v."sku" as sku, p."title" as title, v."title" as variant_title
      from "product_variants" v join "products" p on p."id" = v."product_id"
      left join "stock_items" si on si."variant_id" = v."id"
      where ${where} order by p."title", v."title", v."id" limit 2`),
  );
}

export async function loadFormLink(ctx: ServiceContext, input: ToolParsedInput<"ot_form_link">): Promise<Output> {
  const permission = FORM_PERMISSIONS[input.form];
  const base: Output = {
    form: input.form,
    outcome: "ready",
    item: null,
    batchNumber: null,
    quantity: input.quantity ?? null,
    prefilled: false,
    missingPermission: null,
    links: [],
  };
  if (!can(ctx.actor, permission)) {
    return { ...base, outcome: "forbidden", missingPermission: permission, links: [appLink(input.form.startsWith("production") ? "/production" : "/warehouse", "Warehouse")] };
  }

  if (VARIANT_FORMS.includes(input.form)) {
    const hasRef = Boolean(input.sku || input.barcode);
    if (!hasRef) {
      if (input.form === "production_batch") return { ...base, links: [appLink("/production/new", "New production batch")] };
      return { ...base, outcome: "needs_reference", links: [appLink("/warehouse", "Warehouse")] };
    }
    const hits = await findVariant(ctx, input.sku ? { sku: input.sku } : { barcode: input.barcode });
    if (hits.length === 0) return { ...base, outcome: "not_found", links: [appLink("/warehouse", "Warehouse")] };
    if (hits.length > 1) return { ...base, outcome: "ambiguous", links: [appLink("/warehouse", "Warehouse")] };
    const v = hits[0]!;
    const item = { sku: v.sku ? v.sku.slice(0, 100) : null, title: clipText(v.title), variant: clipOptional(displayVariantTitle(v.variant_title)) };
    if (input.form === "production_batch") return { ...base, item, links: [appLink("/production/new", "New production batch")] };
    // Картка позиції приймає id позиції обліку або варіанта без руху (warehouse-item.tsx).
    return { ...base, item, links: [appLink(`/warehouse/items/${v.stock_item_id ?? v.variant_id}`, "Stock item form")] };
  }

  if (input.form === "material_receive") {
    if (!input.sku) return { ...base, links: [appLink("/warehouse/materials", "Packaging materials")] };
    const [m] = await ctx.db
      .select({ code: packagingMaterials.code, name: packagingMaterials.name })
      .from(packagingMaterials)
      .where(sql`lower(${packagingMaterials.code}) = lower(${input.sku})`)
      .limit(1);
    if (!m) return { ...base, outcome: "not_found", links: [appLink("/warehouse/materials", "Packaging materials")] };
    return { ...base, item: { sku: m.code.slice(0, 100), title: clipText(m.name), variant: null }, links: [appLink("/warehouse/materials", "Packaging materials")] };
  }

  // production_receipt — партія за номером.
  if (!input.batchNumber) return { ...base, outcome: "needs_reference", links: [appLink("/production", "Production")] };
  const [b] = await ctx.db
    .select({ id: productionBatches.id, number: productionBatches.number })
    .from(productionBatches)
    .where(eq(productionBatches.number, input.batchNumber))
    .limit(1);
  if (!b) return { ...base, outcome: "not_found", links: [appLink("/production", "Production")] };
  return { ...base, batchNumber: b.number, links: [appLink(`/production/${b.id}`, "Production batch")] };
}
