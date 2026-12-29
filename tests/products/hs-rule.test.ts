/**
 * HS-код WHEELIE BAR за країною одержувача (рішення власника 29.12.2026): США — 9503009900, решта — 8714999000; ручний код
 * товару важливіший; до звірки з митним брокером справжні накладні автоматично не створюються. Дані вигадані.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLog, issues, orderLineItems, orders, productVariants, products, shipments } from "~/db/schema";
import { ForbiddenError, SYSTEM_ACTOR } from "~/domain/permissions";
import type { CarrierAdapter } from "~/integrations/carriers/types";
import { createCarrierRegistry } from "~/integrations/carriers";
import { buildCommercialInvoice, toCustomsItems } from "~/modules/customs/invoice";
import { loadLineItemsByOrder } from "~/modules/bulk-operations/candidates.server";
import { loadLineItems, loadOrderRow } from "~/modules/orders/repository.server";
import { updateVariantCustomsData, validateOrderById } from "~/modules/orders/workflow.server";
import { hsBrokerCheckPending, hsRuleCode, hsRuleFingerprint, withHsRule } from "~/modules/products/hs-rule";
import { confirmHsRuleWithBroker, saveHsRule } from "~/modules/products/hs-rule-settings.server";
import { autoWaybillsWaitForBroker } from "~/modules/products/hs-rule.server";
import { listVariants } from "~/modules/products/repository.server";
import { customsSchema, DEFAULT_SETTINGS, DEFAULT_WHEELIE_BAR_HS as RULE } from "~/modules/settings/schema";
import { loadSettings, updateSetting } from "~/modules/settings/settings.server";
import { createWaybill, processPaidOrder } from "~/modules/shipments/waybill.server";
import { createTestEnv, OWNER, STAFF, type TestEnv } from "../helpers";
import { readCabinet } from "../helpers/real-waybill-data";

const US = "9503009900";
const REST = "8714999000";
const variant = { title: "Black", hsCode: null as string | null, weightGrams: 1800, overriddenFields: [] as never[] };

describe("the rule (pure)", () => {
  it("US gets its own code, every other country the common one", () => {
    expect(["US", "us", "CA", "GB", "DE", "AT", "PL"].map((c) => hsRuleCode(RULE, c))).toEqual([US, US, REST, REST, REST, REST, REST]);
    expect(hsRuleCode(RULE, null)).toBe(REST);
    expect(hsRuleCode({ ...RULE, defaultCode: "" }, "CA")).toBeNull();
  });
  it("manual code > rule > Shopify; only a genuine WHEELIE BAR", () => {
    const bar = { title: "WHEELIE BAR | G2 | G4" };
    expect(withHsRule({ ...variant, hsCode: US }, bar, "CA", RULE)).toMatchObject({ hsCode: REST, hsCodeSource: "country_rule" });
    expect(withHsRule({ ...variant, hsCode: "8711900000", overriddenFields: ["hsCode"] }, bar, "US", RULE)).toMatchObject({ hsCode: "8711900000", hsCodeSource: "manual" });
    for (const title of ["WHEELIE BAR ROLLERS", "WHEELIE BAR KIT", "T-shirt"]) {
      expect(withHsRule(variant, { title }, "US", RULE), title).toMatchObject({ hsCode: null, hsCodeSource: "none" });
      expect(withHsRule({ ...variant, hsCode: "61091000" }, { title }, "US", RULE), title).toMatchObject({ hsCode: "61091000", hsCodeSource: "shopify" });
    }
    expect(withHsRule(variant, bar, "CA", { ...RULE, defaultCode: "" })).toMatchObject({ hsCode: null });
  });
  it("settings saved before the rule existed get the owner's codes; the broker's mark covers exactly those codes", () => {
    const { wheelieBarHs: _drop, ...old } = DEFAULT_SETTINGS.customs;
    const parsed = customsSchema.parse(old).wheelieBarHs;
    expect(parsed).toEqual({ defaultCode: REST, countries: [{ country: "US", hsCode: US }], brokerConfirmed: "" });
    expect(hsBrokerCheckPending(parsed)).toBe(true);
    const ok = { ...parsed, brokerConfirmed: hsRuleFingerprint(parsed) };
    expect(hsBrokerCheckPending(ok)).toBe(false);
    expect(hsBrokerCheckPending({ ...ok, defaultCode: "8714109000" })).toBe(true);
    expect(hsBrokerCheckPending({ defaultCode: "", countries: [], brokerConfirmed: "" })).toBe(false);
  });
});

describe("orders, settings and automatic waybills", () => {
  let env: TestEnv;
  let bar: string;
  const db = () => env.handle.db;
  const order: Record<"US" | "CA", string> = { US: "", CA: "" };
  const version = async () => (await loadSettings(db())).versions.customs;
  const rule = async () => (await loadSettings(db())).values.customs.wheelieBarHs;
  const codeOf = async (id: string) => (await loadLineItems(db(), id))[0]!.variant!.hsCode;
  const hsIssues = async (id: string) =>
    (await db().select({ code: issues.code }).from(issues).where(and(eq(issues.orderId, id), eq(issues.status, "open")))).map((i) => i.code).filter((c) => c.startsWith("PRODUCT_HS_CODE"));

  beforeAll(async () => {
    env = await createTestEnv();
    const [p] = await db().insert(products).values({ title: "WHEELIE BAR | G2 | G4", status: "ACTIVE" }).returning();
    const [v] = await db()
      .insert(productVariants)
      .values({ productId: p!.id, title: "Black", sku: "WB-1", price: "87.00", currency: "EUR", weightGrams: 1800, countryOfOrigin: "UA", customsDescription: "Wheelie bar", material: "Steel" })
      .returning();
    bar = v!.id;
    for (const country of ["US", "CA"] as const) {
      const us = country === "US";
      const [o] = await db()
        .insert(orders)
        .values({
          source: "shopify", shopifyOrderId: `gid://shopify/Order/9${country}`, orderNumber: `#9${country}`, status: "paid", currency: "EUR", subtotal: "87.00", total: "87.00",
          email: "buyer@example.com", shipFirstName: "Test", shipLastName: "Buyer", shipAddress1: "1 Example Street", shipCity: us ? "Austin" : "Toronto",
          shipProvince: us ? "TX" : "ON", shipPostalCode: us ? "73301" : "M5V 2T6", shipCountryCode: country, shipPhone: us ? "+15125550123" : "+14165550123",
        } as never)
        .returning();
      order[country] = o!.id;
      await db().insert(orderLineItems).values({ orderId: o!.id, variantId: bar, title: "WHEELIE BAR", quantity: 1, unitPrice: "87.00", currency: "EUR" });
    }
  });
  afterAll(() => env.close());

  it("the order, the bulk check and the invoice / waybill lines use the code of the destination", async () => {
    const { values } = await loadSettings(db());
    const many = await loadLineItemsByOrder(db(), [order.US, order.CA]);
    for (const [country, code] of [["US", US], ["CA", REST]] as const) {
      const id = order[country];
      const items = await loadLineItems(db(), id);
      expect(items[0]!.variant).toMatchObject({ hsCode: code, hsCodeSource: "country_rule" });
      expect(many.get(id)![0]!.variant!.hsCode).toBe(code);
      const invoice = buildCommercialInvoice({ order: await loadOrderRow(db(), id), items, settings: values, issuedAt: new Date() } as never);
      expect(toCustomsItems(invoice).map((i) => i.hsCode)).toEqual([code]);
      await validateOrderById(env.ctx(OWNER), id);
      expect(await hsIssues(id)).toEqual([]);
    }
  });

  it("the product list does not call the code missing and shows both codes", async () => {
    const all = await listVariants(db(), { q: "WB-1" });
    expect(all.rows[0]).toMatchObject({ id: bar, hsRule: { defaultCode: REST, countries: [{ country: "US", hsCode: US }] } });
    expect((await listVariants(db(), { q: "WB-1", missing: true })).total).toBe(0);
  });

  it("a code typed in for the product wins in every country; clearing it brings the rule back", async () => {
    await updateVariantCustomsData(env.ctx(OWNER), bar, { hsCode: "8711900000" });
    expect([await codeOf(order.US), await codeOf(order.CA)]).toEqual(["8711900000", "8711900000"]);
    expect((await listVariants(db(), { q: "WB-1" })).rows[0]!.hsRule).toBeNull();
    await updateVariantCustomsData(env.ctx(OWNER), bar, {});
    expect([await codeOf(order.US), await codeOf(order.CA)]).toEqual([US, REST]);
  });

  it("the owner edits the codes; bad input changes nothing; staff and background jobs may not", async () => {
    const before = await rule();
    for (const [defaultCode, rows] of [["871499", []], [REST, [{ country: "USA", hsCode: US }]], [REST, [{ country: "US", hsCode: "" }]], [REST, [{ country: "US", hsCode: US }, { country: "us", hsCode: REST }]]] as const) {
      expect((await saveHsRule(env.ctx(OWNER), { defaultCode, rows }, await version())).ok).toBe(false);
    }
    expect(await rule()).toEqual(before);
    for (const actor of [STAFF, SYSTEM_ACTOR]) {
      await expect(saveHsRule(env.ctx(actor), { defaultCode: REST, rows: [] }, await version())).rejects.toBeInstanceOf(ForbiddenError);
      await expect(confirmHsRuleWithBroker(env.ctx(actor), hsRuleFingerprint(before), await version())).rejects.toBeInstanceOf(ForbiddenError);
    }
    // Без коду «для решти» код канадського замовлення зникає — воно одразу перевіряється й потрапляє в «Проблеми».
    expect(await saveHsRule(env.ctx(OWNER), { defaultCode: "", rows: [{ country: "us", hsCode: "9503 00 99 00" }] }, await version())).toMatchObject({ ok: true });
    expect([await codeOf(order.US), await codeOf(order.CA)]).toEqual([US, null]);
    expect([await hsIssues(order.US), await hsIssues(order.CA)]).toEqual([[], ["PRODUCT_HS_CODE_MISSING"]]);
    expect(await saveHsRule(env.ctx(OWNER), { defaultCode: REST, rows: [{ country: "US", hsCode: US }, { country: "", hsCode: "" }] }, await version())).toMatchObject({ ok: true });
    expect(await hsIssues(order.CA)).toEqual([]);
    expect((await db().select().from(auditLog).where(eq(auditLog.actorId, OWNER.id))).length).toBeGreaterThan(0);
  });

  it("automation creates no real waybill until the owner marks the codes as checked by the broker; a new code resets the mark", async () => {
    const calls: string[] = [];
    const live = {
      code: "live_hs", displayName: "Live", mode: "live",
      capabilities: { rates: false, availability: false, createShipment: true, updateShipment: false, cancelShipment: false, documents: false, tracking: false, returns: false, findByReference: false, referenceLookupAuthoritative: false },
      createShipment: async () => { calls.push("create"); throw new Error("must not be called"); },
    } as unknown as CarrierAdapter;
    const ctx = { ...env.ctx(SYSTEM_ACTOR), carriers: createCarrierRegistry([live], live.code) };
    await readCabinet(ctx);
    const { values, versions } = await loadSettings(db());
    await updateSetting(db(), OWNER, "automation", { ...values.automation, mode: "auto", globalPause: false }, versions.automation);

    expect(await autoWaybillsWaitForBroker(db(), live)).toBe(true);
    expect(await autoWaybillsWaitForBroker(db(), { mode: "test" })).toBe(false);
    expect(await processPaidOrder(ctx, order.US)).toMatchObject({ validated: true, waybill: null });
    expect(await createWaybill(ctx, order.US, { source: "automation" })).toMatchObject({ kind: "blocked", reason: "automation_paused" });
    expect(await db().select().from(shipments).where(eq(shipments.orderId, order.US))).toEqual([]);
    expect(calls).toEqual([]);

    const seen = hsRuleFingerprint(await rule());
    expect(await confirmHsRuleWithBroker(env.ctx(OWNER), "stale", await version())).toMatchObject({ ok: false });
    expect(await confirmHsRuleWithBroker(env.ctx(OWNER), seen, await version())).toMatchObject({ ok: true });
    expect(await autoWaybillsWaitForBroker(db(), live)).toBe(false);
    await saveHsRule(env.ctx(OWNER), { defaultCode: "8714109000", rows: [{ country: "US", hsCode: US }] }, await version());
    expect(await autoWaybillsWaitForBroker(db(), live)).toBe(true);
  });
});
