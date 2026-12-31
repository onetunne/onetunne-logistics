import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLog, orderLineItems, packagingMaterials, productVariants, products, settings } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { boxRulesRule } from "~/modules/autoconfig/rules-boxes.server";
import { loadLineItems, loadOrderRow } from "~/modules/orders/repository.server";
import { boxRuleFor, selectOrderBox, type BoxRuleLine } from "~/modules/packaging/box-rules";
import { NO_BOX_MEMORY } from "~/modules/packaging/box-memory";
import type { Box } from "~/modules/packaging/box-selection";
import { createMaterial } from "~/modules/packaging/materials.server";
import { planParcelBox } from "~/modules/packaging/parcel.server";
import { defaultBoxFor } from "~/modules/packing/packing.server";
import { effectiveVariant } from "~/modules/products/customs-overrides";
import { applyWheelieBarDescriptions } from "~/modules/products/wheelie-bar-description.server";
import { NO_BOX_RULES } from "~/modules/settings/schema";
import { getSettings, loadSettings } from "~/modules/settings/settings.server";
import { substituteDataProblems } from "~/modules/shipments/real-data";
import { dryRunShipmentRequest } from "~/modules/shipments/waybill.server";
import { saveWarehouseSettings } from "~/modules/warehouse/settings.server";
import type { ServiceContext } from "~/server/types";
import { createTestEnv, OWNER, STAFF, type TestEnv } from "../helpers";

/** Коробка за складом замовлення (packaging/box-rules.ts): правило, автоматичне заповнення, накладна й пакування — одна відповідь. */
const BAR = "WHEELIE BAR | G2 | G4 | G4 ULTRA | G3PRO";
const line = (productTitle: string, quantity = 1, weightGrams: number | null = 1800): BoxRuleLine => ({
  quantity,
  variant: { productTitle, title: "Black", weightGrams, lengthMm: null, widthMm: null, heightMm: null },
});

describe("boxRuleFor", () => {
  it.each([
    [[line(BAR)], "bar"],
    [[line("Kenzy × ONE TUNNE Wheelie Bar — G2 | G2 Ultra")], "bar"],
    [[line(BAR), line("LEDs Lights", 1, 0), line("Metal Crash Pads", 2, 0), line("Shock Cover", 1, 50), line("Cable Protector", 1, 0), line("GRIPS", 1, 0)], "bar"],
    [[line(BAR, 2)], "bars"],
    [[line(BAR), line("WHEELIE BAR - G2PRO", 2, 1500)], "bars"],
    [[line(BAR), line("ONE TUNNE — Winter Mystery Box Plus", 1, 500)], "bars"],
    [[line(BAR), line("ONE TUNNE — Winter Mystery Box Basic", 2, 500)], "bars"],
    [[line("ONE TUNNE — Winter Mystery Box Basic", 1, 500)], "mysteryBasic"],
    [[line("ONE TUNNE — Winter Mystery Box Plus", 1, 800)], "mysteryPlus"],
    [[line("ONE TUNNE — Winter Mystery Box Premium", 1, 2300)], "mysteryPremium"],
    // Не вміщуються за розмірами власника (Plus 25×20×15 двічі, Premium 50×20×15) або невідомий набір.
    [[line(BAR), line("ONE TUNNE — Winter Mystery Box Plus", 2, 800)], null],
    [[line(BAR), line("ONE TUNNE — Winter Mystery Box Premium", 1, 2300)], null],
    [[line("ONE TUNNE — Winter Mystery Box Basic"), line("ONE TUNNE — Winter Mystery Box Plus")], null],
    [[line("ONE TUNNE — Winter Mystery Box Gold", 1, 500)], null],
    [[line("Steering Damper", 1, 0)], "damper"],
    // Прийняті накладні про це не говорять — вирішує людина.
    [[line(BAR, 4)], null],
    [[line(BAR), line("Steering Damper", 1, 0)], null],
    [[line("ONE TUNNE — Winter Mystery Box Basic", 2, 500)], null],
    [[line("Metal Crash Pads", 4, 0)], null],
    [[line(BAR), line("Scooter Bag", 1, 900)], null],
    [[line("Wheelie Bar Set")], null],
    [[], null],
  ] as const)("%#: %s → %s", (items, key) => {
    expect(boxRuleFor(items as readonly BoxRuleLine[])).toBe(key);
  });

  it("повернені одиниці й позиції без товару не враховуються", () => {
    expect(boxRuleFor([{ ...line(BAR, 3), currentQuantity: 1 }, { quantity: 1, variant: null }])).toBe("bar");
  });
});

describe("selectOrderBox", () => {
  const box = (code: string, over: Partial<Box> = {}): Box => ({ id: code, code, kind: "box", active: true, innerLengthMm: 440, innerWidthMm: 140, innerHeightMm: 70, maxWeightGrams: null, tareWeightGrams: null, ...over });
  const rules = { ...NO_BOX_RULES, bar: "main" };
  it("коробка правила має існувати, бути активною, з габаритами й витримувати вагу; інакше — звичайний підбір", () => {
    const small = box("small", { innerLengthMm: 100 });
    expect(selectOrderBox([line(BAR)], [small, box("main")], rules, NO_BOX_MEMORY)).toMatchObject({ reason: "rule", box: { code: "main" } });
    for (const broken of [box("other"), box("main", { active: false }), box("main", { innerHeightMm: null }), box("main", { maxWeightGrams: 1000 })])
      expect(selectOrderBox([line(BAR)], [small, broken], rules, NO_BOX_MEMORY)).toMatchObject({ reason: "weight_only", box: { code: "small" } });
    expect(selectOrderBox([line(BAR)], [small, box("main")], NO_BOX_RULES, NO_BOX_MEMORY)).toMatchObject({ reason: "weight_only" });
  });
});

describe("правила в застосунку", () => {
  let env: TestEnv;
  let orderId: string;
  let variantId: string;
  const svc = (): ServiceContext => ({ ...env.ctx(SYSTEM_ACTOR), mode: "production" });
  const tokens = new Set<string>();
  const run = () => boxRulesRule({ svc: svc(), memory: { has: (t) => tokens.has(t), add: (...l) => l.forEach((t) => tokens.add(t)) }, shop: "a.myshopify.com", admin: null });
  const rules = async () => (await loadSettings(env.handle.db)).values.warehouse.boxRules;

  beforeAll(async () => {
    env = await createTestEnv();
    const db = env.handle.db;
    orderId = await env.orderId("#1002");
    const [item] = await loadLineItems(db, orderId);
    variantId = item!.variantId!;
    await db.update(products).set({ title: BAR, handle: "wheelie-bar-g2-g4-g3pro" }).where(eq(products.id, item!.variant!.productId));
    await db
      .update(productVariants)
      .set({ title: "Black", weightGrams: 1800, material: "Steel", hsCode: "9503009900", countryOfOrigin: "UA", customsDescription: null, customsOverrides: null, lengthMm: null, widthMm: null, heightMm: null })
      .where(eq(productVariants.id, variantId));
  });
  afterAll(() => env.close());

  const request = async () => {
    const db = env.handle.db;
    return dryRunShipmentRequest(db, await loadOrderRow(db, orderId), await loadLineItems(db, orderId), await getSettings(db), new Date());
  };

  it("без коробки 440×140×70 нічого не заповнюється й не створюється", async () => {
    const before = await env.handle.db.$count(packagingMaterials);
    expect(await run()).toEqual({ state: "waiting" });
    expect(await rules()).toEqual(NO_BOX_RULES);
    expect(await env.handle.db.$count(packagingMaterials)).toBe(before);
  });

  it("заповнює порожні правила, додає велику коробку один раз; накладна й пакування беруть ту саму коробку", async () => {
    const db = env.handle.db;
    const main = await createMaterial(env.ctx(OWNER), { code: "my-main", name: "Основна", kind: "box", innerLengthMm: 440, innerWidthMm: 140, innerHeightMm: 70 });
    expect(await run()).toEqual({ state: "applied", params: { filled: 2 } });
    expect(await rules()).toEqual({ bar: "my-main", bars: "box-large", mysteryBasic: "", mysteryPlus: "", mysteryPremium: "", damper: "" });
    const [large] = await db.select().from(packagingMaterials).where(eq(packagingMaterials.code, "box-large"));
    expect(large).toMatchObject({ kind: "box", innerLengthMm: 400, innerWidthMm: 240, innerHeightMm: 210, tareWeightGrams: null });
    expect(await run()).toEqual({ state: "done" });

    const order = await loadOrderRow(db, orderId);
    await db.update(orderLineItems).set({ quantity: 1, currentQuantity: null }).where(eq(orderLineItems.orderId, orderId));
    expect(await planParcelBox(db, order)).toMatchObject({ autoReason: "rule", box: { source: "auto_box", code: "my-main" } });
    expect(await defaultBoxFor(db, order, null)).toBe(main.id);
    const built = await request();
    expect(built.parcels[0]).toMatchObject({ packageCode: "my-main", lengthCm: 44, widthCm: 14, heightCm: 7, actualWeightGrams: 1800 });
    const problems = substituteDataProblems(built);
    expect(problems.filter((p) => p.startsWith("parcel"))).toEqual([]);
    expect(problems).toContain("customs_description_missing");

    await db.update(orderLineItems).set({ quantity: 2 }).where(eq(orderLineItems.orderId, orderId));
    expect((await request()).parcels[0]).toMatchObject({ packageCode: "box-large", lengthCm: 40, widthCm: 24, heightCm: 21, actualWeightGrams: 3600 });
    await db.update(orderLineItems).set({ quantity: 1 }).where(eq(orderLineItems.orderId, orderId));
  });

  it("правило, яке власник очистив, не повертається; інші лишаються", async () => {
    const { versions } = await loadSettings(env.handle.db);
    const saved = await saveWarehouseSettings(env.ctx(OWNER), { boxRules: { ...(await rules()), bars: "" } }, versions.warehouse);
    expect(saved.result.ok).toBe(true);
    expect(await run()).toEqual({ state: "done" });
    expect((await rules()).bars).toBe("");
    expect((await rules()).bar).toBe("my-main");
  });

  it("налаштування, збережені до появи правил, читаються", async () => {
    const db = env.handle.db;
    const [row] = await db.select().from(settings).where(eq(settings.key, "warehouse"));
    const { boxRules: _, ...old } = row!.value as Record<string, unknown>;
    await db.update(settings).set({ value: old }).where(eq(settings.key, "warehouse"));
    expect(await rules()).toEqual(NO_BOX_RULES);
    await db.update(settings).set({ value: row!.value }).where(eq(settings.key, "warehouse"));
  });

  it("митний опис WHEELIE BAR — назва товару, один раз; опис, який власник очистив, не повертається", async () => {
    const db = env.handle.db;
    const description = async () => effectiveVariant((await db.select().from(productVariants).where(eq(productVariants.id, variantId)))[0]!).customsDescription;
    await expect(applyWheelieBarDescriptions(env.ctx(STAFF))).rejects.toThrow();
    expect((await applyWheelieBarDescriptions(svc())).filled).toBeGreaterThan(0);
    expect(await description()).toBe(BAR);
    expect(substituteDataProblems(await request())).not.toContain("customs_description_missing");
    const audit = await db.select().from(auditLog).where(and(eq(auditLog.entityId, variantId), eq(auditLog.action, "product.customs_updated")));
    expect(audit.map((a) => a.details)).toEqual([{ fields: ["customsDescription"], via: "description_rule" }]);
    await db.update(productVariants).set({ customsOverrides: null }).where(eq(productVariants.id, variantId));
    expect(await applyWheelieBarDescriptions(svc())).toEqual({ filled: 0 });
    expect(await description()).toBeNull();
  });
});
