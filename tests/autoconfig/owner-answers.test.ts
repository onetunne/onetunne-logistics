/** Відповіді власника (rules-owner.server.ts): записуються один раз; змінене людиною не повертається. Дані вигадані. */
import { and, eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLog, orderLineItems, orders, packagingMaterials, productVariants, products } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { ownerAnswersRule } from "~/modules/autoconfig/rules-owner.server";
import { loadLineItems, loadOrderRow } from "~/modules/orders/repository.server";
import { effectiveVariant } from "~/modules/products/customs-overrides";
import { mysteryTier } from "~/modules/products/mystery-box";
import { DEFAULT_WHEELIE_BAR_HS } from "~/modules/settings/schema";
import { getSettings, loadSettings, updateSetting } from "~/modules/settings/settings.server";
import { dryRunShipmentRequest } from "~/modules/shipments/waybill.server";
import { saveWarehouseSettings } from "~/modules/warehouse/settings.server";
import { createTestEnv, OWNER, type TestEnv } from "../helpers";

const REVERSED = { defaultCode: "9503009900", countries: [{ country: "US", hsCode: "8714999000" }] };
const TITLE = (t: string) => `ONE TUNNE — Winter Mystery Box ${t}`;

describe("owner's answers", () => {
  let env: TestEnv;
  const ids: Record<string, string> = {};
  const tokens = new Set<string>();
  const run = (memory = tokens) =>
    ownerAnswersRule({ svc: { ...env.ctx(SYSTEM_ACTOR), mode: "production" }, memory: { has: (t) => memory.has(t), add: (...l) => l.forEach((t) => memory.add(t)) }, shop: "a.myshopify.com", admin: null });
  const customs = async () => (await loadSettings(env.handle.db)).values.customs;
  const variant = async (t: string) => effectiveVariant((await env.handle.db.select().from(productVariants).where(eq(productVariants.id, ids[t]!)))[0]!);
  const setCustoms = async (patch: object) => {
    const { values, versions } = await loadSettings(env.handle.db);
    expect((await updateSetting(env.handle.db, OWNER, "customs", { ...values.customs, ...patch }, versions.customs)).ok).toBe(true);
  };

  beforeAll(async () => {
    env = await createTestEnv();
    for (const [t, grams] of [["Basic", 500], ["Plus", 500], ["Premium", null], ["Gold", 400]] as const) {
      const [p] = await env.handle.db.insert(products).values({ title: TITLE(t), status: "ACTIVE" }).returning();
      const [v] = await env.handle.db.insert(productVariants).values({ productId: p!.id, title: "Black", price: "20.00", currency: "EUR", weightGrams: grams, countryOfOrigin: "UA", customsOverrides: t === "Basic" ? { hsCode: "8714999000" } : null }).returning();
      ids[t] = v!.id;
    }
    // Коди, вписані в окремі варіанти: два коди правила прибираються лише з WHEELIE BAR і Mystery Box, інший код людини лишається.
    for (const [key, title, hsCode] of [["bar", "WHEELIE BAR | G2", "9503009900"], ["own", "WHEELIE BAR | G2", "8711900000"], ["grips", "GRIPS | G2", "8714999000"]] as const) {
      const [p] = await env.handle.db.insert(products).values({ title, status: "ACTIVE" }).returning();
      const [v] = await env.handle.db.insert(productVariants).values({ productId: p!.id, title: key, price: "20.00", currency: "EUR", weightGrams: 1800, customsOverrides: { hsCode, material: "steel" } }).returning();
      ids[key] = v!.id;
    }
    await setCustoms({ wheelieBarHs: REVERSED });
  });
  afterAll(() => env.close());

  it("the tier is read from the full product name only", () => {
    expect(["Basic", "Plus", "Premium", "Gold", "Premium refill"].map((t) => mysteryTier(TITLE(t)))).toEqual(["basic", "plus", "premium", null, null]);
  });

  it("saves the manufacturer, the codes, the registered address, three boxes and the product data", async () => {
    expect(await run()).toEqual({ state: "applied", params: { filled: 6, variants: 5 } });
    expect(await customs()).toMatchObject({ manufacturerConfirmed: true, wheelieBarHs: DEFAULT_WHEELIE_BAR_HS, recipientRegistrationAddress: "shipping", recipientRegistrationAddressConfirmed: true });
    const boxes = await env.handle.db.select().from(packagingMaterials).where(like(packagingMaterials.code, "box-mystery-%"));
    expect(Object.fromEntries(boxes.map((b) => [b.code, [b.innerLengthMm, b.innerWidthMm, b.innerHeightMm]]))).toEqual({
      "box-mystery-basic": [200, 150, 120], "box-mystery-plus": [250, 200, 150], "box-mystery-premium": [500, 200, 150],
    });
    expect(await variant("Basic")).toMatchObject({ weightGrams: 500, hsCode: null, material: "plastic, metal, rubber", customsDescription: expect.stringContaining("Winter Box Basic") });
    expect(await variant("Plus")).toMatchObject({ weightGrams: 800, hsCode: null, material: "steel, plastic, rubber, fabric" });
    expect(await variant("Premium")).toMatchObject({ weightGrams: 2300, hsCode: null, material: "steel, plastic, rubber, fabric" });
    expect(await variant("Gold")).toMatchObject({ weightGrams: 400, hsCode: null, material: null });
    expect(await variant("bar")).toMatchObject({ hsCode: null, material: "steel" });
    expect(await variant("own")).toMatchObject({ hsCode: "8711900000" });
    expect(await variant("grips")).toMatchObject({ hsCode: "8714999000" });
    expect(await run()).toEqual({ state: "done" });
  });

  it("a Mystery Box order gets its own box, the owner's weight and the code of the destination", async () => {
    const db = env.handle.db;
    const orderId = await env.orderId("#1002");
    const [first, ...rest] = await loadLineItems(db, orderId);
    for (const r of rest) await db.update(orderLineItems).set({ currentQuantity: 0 }).where(eq(orderLineItems.id, r.id));
    for (const [t, cm, grams] of [["Basic", [20, 15, 12], 500], ["Plus", [25, 20, 15], 800], ["Premium", [50, 20, 15], 2300]] as const) {
      await db.update(orderLineItems).set({ variantId: ids[t]!, quantity: 1, currentQuantity: null }).where(eq(orderLineItems.id, first!.id));
      for (const [i, country] of ["US", "AT"].entries()) {
        await db.update(orders).set({ shipCountryCode: country }).where(eq(orders.id, orderId));
        const built = await dryRunShipmentRequest(db, await loadOrderRow(db, orderId), await loadLineItems(db, orderId), await getSettings(db), new Date());
        expect(built.parcels[0]).toMatchObject({ lengthCm: cm[0], widthCm: cm[1], heightCm: cm[2], actualWeightGrams: grams });
        expect(built.customsItems.map((c) => c.hsCode)).toEqual([["9503009900", "8714999000"][i]]);
      }
    }
  });

  it("what a person changes afterwards is never put back", async () => {
    const db = env.handle.db;
    await setCustoms({ manufacturerConfirmed: false, wheelieBarHs: REVERSED, recipientRegistrationAddress: "none", recipientRegistrationAddressConfirmed: false });
    const { values, versions } = await loadSettings(db);
    await saveWarehouseSettings(env.ctx(OWNER), { boxRules: { ...values.warehouse.boxRules, mysteryPlus: "" } }, versions.warehouse);
    await db.update(productVariants).set({ customsOverrides: { weightGrams: 900 } }).where(eq(productVariants.id, ids.Plus!));
    await db.update(productVariants).set({ customsOverrides: { hsCode: "9503009900" } }).where(eq(productVariants.id, ids.bar!));
    expect(await run()).toEqual({ state: "done" });
    expect(await customs()).toMatchObject({ manufacturerConfirmed: false, wheelieBarHs: REVERSED, recipientRegistrationAddress: "none", recipientRegistrationAddressConfirmed: false });
    expect((await loadSettings(db)).values.warehouse.boxRules).toMatchObject({ mysteryPlus: "", mysteryBasic: "box-mystery-basic" });
    expect(await variant("Plus")).toMatchObject({ weightGrams: 900, material: null });
    expect(await variant("bar")).toMatchObject({ hsCode: "9503009900" });
    const audit = await db.select().from(auditLog).where(and(eq(auditLog.entityId, ids.Plus!), eq(auditLog.action, "product.customs_updated")));
    expect(audit).toHaveLength(1);
  });

  it("codes a person typed in instead of the reversed ones are kept", async () => {
    const own = { defaultCode: "8711900000", countries: [] };
    await setCustoms({ wheelieBarHs: own });
    await run(new Set());
    expect((await customs()).wheelieBarHs).toEqual(own);
  });
});
