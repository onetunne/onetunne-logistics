/**
 * Дані товару змінилися в Shopify (HS-код, походження, вага, описи, матеріал, габарити) → відкриті замовлення з цим
 * товаром перевіряються знову, і проблема на зразок «немає HS-коду» закривається сама. Без цього так працювали лише зміни
 * в застосунку, а заповнене в Shopify лишало проблему відкритою, доки замовлення не перевірить людина.
 *
 * - Завдання ставиться в ТІЙ САМІЙ транзакції, що й дані товару: збій одразу після неї не губить перевірку (наступна
 *   синхронізація різниці вже не побачила б).
 * - Порівнюються ефективні значення: поле, змінене в застосунку, має пріоритет — зміна під ним у Shopify нічого не запускає.
 * - Лише замовлення, які вже перевіряли й для яких немає накладної: нове замовлення ручного режиму перевірить людина або
 *   створення накладної (як і після змін у застосунку — writeVariantOverridesInTx).
 * - Перевіряє revalidateOrdersAfterVariantEdit: лише дані й «Проблеми», накладних не створює.
 */
import { and, asc, eq, gt, inArray, isNotNull, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "~/db/client.server";
import { issues, orderLineItems, orders, productVariants, products, shipments } from "~/db/schema";
import { logger } from "~/lib/logger.server";
import { enqueueJob } from "~/modules/jobs/queue.server";
import { VALIDATABLE_STATUSES, revalidateOrdersAfterVariantEdit } from "~/modules/orders/workflow.server";
import { effectiveVariant, OVERRIDE_FIELDS, type VariantCustomsFields } from "~/modules/products/customs-overrides";
import { withHsRule } from "~/modules/products/hs-rule";
import { loadHsRule } from "~/modules/products/hs-rule.server";
import { validateProducts } from "~/modules/validation/products";
import type { ServiceContext } from "~/server/types";
import { JOB } from "./jobs";
import { boundShop } from "./store-binding.server";

/** Замовлень за одне завдання; решта — наступним: довга перевірка не тримає чергу. */
export const REVALIDATION_BATCH = 50;

/** Чи змінилося щось із того, що йде в накладну, на вагу чи на підбір коробки (з урахуванням перевизначень застосунку). */
export function customsDataChanged(before: VariantCustomsFields, after: VariantCustomsFields): boolean {
  const [a, b] = [effectiveVariant(before), effectiveVariant(after)];
  return OVERRIDE_FIELDS.some((f) => a[f] !== b[f]);
}

/** Замовлення, яких стосується зміна товару: уже перевірене, до накладної. */
const isOpenOrder = () =>
  and(
    inArray(orders.status, [...VALIDATABLE_STATUSES]),
    isNotNull(orders.lastValidatedAt),
    sql`not exists (select 1 from ${shipments} where ${shipments.orderId} = ${orders.id} and ${shipments.status} in ('creating', 'created', 'unknown'))`,
  );

async function openOrderIds(db: DbOrTx, productGid: string, after: string | null, limit: number): Promise<string[]> {
  const rows = await db
    .selectDistinct({ id: orders.id })
    .from(orders)
    .innerJoin(orderLineItems, eq(orderLineItems.orderId, orders.id))
    .innerJoin(productVariants, eq(productVariants.id, orderLineItems.variantId))
    .innerJoin(products, eq(products.id, productVariants.productId))
    .where(and(eq(products.shopifyProductId, productGid), isOpenOrder(), after ? gt(orders.id, after) : undefined))
    .orderBy(asc(orders.id))
    .limit(limit);
  return rows.map((r) => r.id);
}

/**
 * Відкрита проблема товару, яку теперішні дані вже не підтверджують: поле заповнили до появи цієї перевірки (або її
 * завдання не виконалося). Різниці синхронізація вже не побачить — без цього така проблема висіла б і далі.
 */
async function hasOutdatedProblem(db: DbOrTx, productGid: string): Promise<boolean> {
  const rows = await db
    .select({ variant: productVariants, title: products.title, handle: products.handle })
    .from(productVariants)
    .innerJoin(products, eq(products.id, productVariants.productId))
    .where(eq(products.shopifyProductId, productGid));
  if (rows.length === 0) return false;
  const rule = await loadHsRule(db);
  const variants = rows.map((r) => withHsRule(effectiveVariant(r.variant), r, null, rule));
  const actual = validateProducts(
    variants.map((v) => ({ lineItemId: v.id, title: v.title, quantity: 1, unitPrice: "1", variant: { ...v, variantId: v.id } })),
  );
  const confirmed = new Set(actual.map((i) => `${i.field}:${i.code}`));
  const open = await db
    .selectDistinct({ code: issues.code, field: issues.field })
    .from(issues)
    .innerJoin(orders, eq(orders.id, issues.orderId))
    .where(
      and(
        eq(issues.status, "open"),
        sql`split_part(${issues.field}, '.', 1) = 'variant'`,
        inArray(sql`split_part(${issues.field}, '.', 2)`, variants.map((v) => v.id)),
        isOpenOrder(),
      ),
    );
  return open.some((i) => !confirmed.has(`${i.field}:${i.code}`));
}

/**
 * Продовження оновлення товару, тому й тип завдання той самий. Магазин у payload — щоб попередня версія застосунку
 * (коли обидві працюють під час розгортання або після відкату) виконала звичайне оновлення товару, а не збій.
 */
async function enqueueBatch(db: DbOrTx, productGid: string, after: string | null): Promise<void> {
  await enqueueJob(db, JOB.syncProduct, { shop: await boundShop(db), productGid, revalidateOrders: true, after }, {
    dedupeKey: `product-orders:${productGid}${after ? `:${after}` : ""}`,
  });
}

/** Після запису даних товару, у тій самій транзакції. changed — customsDataChanged хоча б одного варіанта. */
export async function queueOrderRevalidation(tx: Tx, productGid: string, changed: boolean): Promise<void> {
  const needed = changed ? (await openOrderIds(tx, productGid, null, 1)).length > 0 : await hasOutdatedProblem(tx, productGid);
  if (needed) await enqueueBatch(tx, productGid, null);
}

/** Завдання: чергова частина замовлень із товаром (after — id останнього перевіреного). */
export async function revalidateProductOrders(ctx: ServiceContext, productGid: string, after: string | null): Promise<void> {
  const ids = await openOrderIds(ctx.db, productGid, after, REVALIDATION_BATCH);
  const revalidated = await revalidateOrdersAfterVariantEdit(ctx, ids);
  if (ids.length === REVALIDATION_BATCH) await enqueueBatch(ctx.db, productGid, ids.at(-1)!);
  logger.info("shopify.product_orders_revalidated", { orders: revalidated });
}
