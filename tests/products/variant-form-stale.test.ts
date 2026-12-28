/** Форма товару, відкрита до автоматичного заповнення, не стирає заповненого: міняються лише поля, які змінила людина. */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { products, productVariants } from "~/db/schema";
import { updateVariantCustomsData } from "~/modules/orders/workflow.server";
import { readOverrides } from "~/modules/products/customs-overrides";
import { createTestEnv, OWNER, type TestEnv } from "../helpers";

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv();
});
afterAll(() => env.close());

it("keeps a value written after the form was shown and applies what the person changed", async () => {
  const db = env.handle.db;
  const [p] = await db.insert(products).values({ title: "Test product", status: "ACTIVE" }).returning();
  const [v] = await db.insert(productVariants).values({ productId: p!.id, title: "V", price: "10.00", currency: "EUR" }).returning();
  const ctx = env.ctx(OWNER);
  const read = async () => readOverrides((await db.select().from(productVariants).where(eq(productVariants.id, v!.id)))[0]!.customsOverrides);

  // Форму показано з порожніми полями; потім матеріал заповнено деінде.
  await updateVariantCustomsData(ctx, v!.id, { material: "Steel" });
  await updateVariantCustomsData(ctx, v!.id, { material: "", hsCode: "871410" }, { shown: "{}" });
  expect(await read()).toMatchObject({ material: "Steel", hsCode: "871410" });

  // Людина бачила значення й сама його очистила.
  await updateVariantCustomsData(ctx, v!.id, { material: "", hsCode: "871410" }, { shown: JSON.stringify(await read()) });
  expect((await read()).material).toBeUndefined();
  expect((await read()).hsCode).toBe("871410");
});
