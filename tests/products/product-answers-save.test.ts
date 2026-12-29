/**
 * «Одна відповідь на товар»: питання за справжніми даними бази й запис відповіді власника — лише порожні поля лише тих
 * товарів, які він бачив; журнал, повторна перевірка замовлень, відмова працівнику. Дані вигадані.
 */
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditLog, issues, orderLineItems, orders, products, productVariants } from "~/db/schema";
import { seedReferenceData } from "~/db/seed/seed.server";
import { ForbiddenError, makeActor, SYSTEM_ACTOR } from "~/domain/permissions";
import type { SavedWaybillReview } from "~/modules/carrier-review/review-state.server";
import { validateOrderById } from "~/modules/orders/workflow.server";
import { effectiveVariant } from "~/modules/products/customs-overrides";
import { encodeExpected, HS_CODE_OTHER, HS_CODE_SKIP, WHEELIE_BAR_GROUP, type ProductAnswerGroup } from "~/modules/products/product-answers";
import { loadProductAnswerGroups, saveProductAnswers } from "~/modules/products/product-answers.server";
import { applyWheelieBarMaterial } from "~/modules/products/wheelie-bar-material.server";
import { goodOutcome } from "../carriers/nova-post-review-fixture";
import { createTestEnv, OWNER, STAFF, type TestEnv } from "../helpers";
import { disableHsRule } from "../helpers/hs-rule";

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv({ seed: false });
  await disableHsRule(env.handle.db); // запитання про HS-код WHEELIE BAR — коли правила за країною немає
});
afterAll(() => env.close());
beforeEach(async () => {
  const db = env.handle.db;
  await db.delete(issues);
  await db.delete(orderLineItems);
  await db.delete(orders);
  await db.delete(auditLog);
  await db.delete(productVariants);
  await db.delete(products);
});

type VariantRow = typeof productVariants.$inferSelect;
type VariantOver = Partial<typeof productVariants.$inferInsert>;
const FULL = { hsCode: "8714100000", countryOfOrigin: "UA", customsDescription: "Motorcycle part", material: "Steel", weightGrams: 1800 };

async function add(title: string, variants: VariantOver[], over: Partial<typeof products.$inferInsert> = {}): Promise<{ id: string; variants: string[] }> {
  const [p] = await env.handle.db.insert(products).values({ title, status: "ACTIVE", ...over }).returning();
  const rows = await env.handle.db
    .insert(productVariants)
    .values(variants.map((v, i) => ({ productId: p!.id, title: `Model ${i + 1}`, price: "120.00", currency: "EUR", ...v })))
    .returning();
  return { id: p!.id, variants: rows.map((r) => r.id) };
}
const load = (saved: SavedWaybillReview | null = null) => loadProductAnswerGroups(env.ctx(OWNER), saved);
const groupFor = async (key: string): Promise<ProductAnswerGroup> => {
  const g = (await load()).find((x) => x.key === key);
  if (!g) throw new Error(`no group ${key}`);
  return g;
};
/** Форма, яку надсилає сторінка для групи (components/product-answers.tsx). */
function formFor(group: Pick<ProductAnswerGroup, "key" | "productIds" | "missing">, values: Record<string, string>): FormData {
  const form = new FormData();
  form.set("intent", "saveProductAnswers");
  form.set("group", group.key);
  form.set("products", group.productIds.join(","));
  form.set("expected", encodeExpected(group.missing));
  for (const [k, v] of Object.entries(values)) form.set(k, v);
  return form;
}
const save = (form: FormData, actor = OWNER) => saveProductAnswers(env.ctx(actor), form);
const variant = async (id: string): Promise<VariantRow> => (await env.handle.db.select().from(productVariants).where(eq(productVariants.id, id)))[0]!;
const effective = async (id: string) => {
  const { hsCode, customsDescription, material, countryOfOrigin, weightGrams } = effectiveVariant(await variant(id));
  return { hsCode, customsDescription, material, countryOfOrigin, weightGrams };
};
const auditOf = (id: string) =>
  env.handle.db.select().from(auditLog).where(and(eq(auditLog.entityId, id), eq(auditLog.action, "product.customs_updated"))).orderBy(asc(auditLog.createdAt));
const snapshot = async () => ({
  variants: (await env.handle.db.select({ id: productVariants.id, o: productVariants.customsOverrides }).from(productVariants).orderBy(asc(productVariants.id))),
  audit: (await env.handle.db.select().from(auditLog)).length,
});

describe("loadProductAnswerGroups", () => {
  it("one question per active product with gaps, one for all steel WHEELIE BARs; overrides count as filled; complete, archived, draft and removed are skipped", async () => {
    const barA = await add("ONE TUNNE WHEELIE BAR A", [
      { ...FULL, hsCode: null },
      { ...FULL, hsCode: null, weightGrams: 2100 },
      { ...FULL, hsCode: null, weightGrams: null, title: "Model X" },
      { title: "Gone", removedAt: new Date() },
    ]);
    const barB = await add("ONE TUNNE WHEELIE BAR B", [{ ...FULL, hsCode: null, title: "Default Title" }]);
    const rollers = await add("WHEELIE BAR ROLLERS", [{ ...FULL, material: null }]);
    const box = await add("Storage box", [{ countryOfOrigin: "UA", customsOverrides: { hsCode: "4202920000", customsDescription: "Storage box, fabric" } }, { countryOfOrigin: "UA" }]);
    await add("Complete", [FULL]);
    await add("Complete by the app", [{ customsOverrides: FULL }]);
    await add("ONE TUNNE WHEELIE BAR old", [{}], { status: "ARCHIVED" });
    await add("Not published", [{}], { status: "DRAFT" });

    const groups = await load();
    expect(groups.map((g) => g.key)).toEqual([WHEELIE_BAR_GROUP, box.id, rollers.id]);
    expect(groups[0]).toEqual({
      key: WHEELIE_BAR_GROUP,
      kind: "wheelie_bar",
      titles: ["ONE TUNNE WHEELIE BAR A", "ONE TUNNE WHEELIE BAR B"],
      productIds: [barA.id, barB.id],
      variants: 4,
      missing: { hsCode: 4, weightGrams: 1 },
      hints: {},
      knownWeights: [1800, 2100],
      withoutWeight: ["ONE TUNNE WHEELIE BAR A — Model X"],
      withoutWeightMore: 0,
      materialAsk: null,
    });
    expect(groups[1]).toMatchObject({
      kind: "product",
      titles: ["Storage box"],
      variants: 2,
      missing: { hsCode: 1, customsDescription: 1, material: 2, weightGrams: 2 },
      withoutWeight: ["Model 1", "Model 2"],
      materialAsk: null,
    });
    expect(groups[2]).toMatchObject({ titles: ["WHEELIE BAR ROLLERS"], missing: { material: 1 }, materialAsk: "accessory" });
  });

  it("hints come from the saved review by product id; nothing is written by reading", async () => {
    const hoodie = await add("Hoodie", [{ countryOfOrigin: "UA", weightGrams: 500 }]);
    const cap = await add("Cap", [{ countryOfOrigin: "UA", weightGrams: 100 }]);
    const outcome = goodOutcome();
    outcome.review.products.hsCodes = [{ value: "8714100000", n: 95 }];
    outcome.review.products.byProduct = [
      { productId: hoodie.id, hsCode: [{ value: "6110200000", n: 3 }], customsDescription: [{ value: "Cotton hoodie", n: 3 }], material: [{ value: "Cotton", n: 3 }] },
    ];
    const before = await snapshot();
    const groups = await load({ last: outcome, failure: null });
    expect(groups.find((g) => g.key === hoodie.id)!.hints).toEqual({
      hsCode: [{ value: "6110200000", n: 3, own: true }],
      customsDescription: [{ value: "Cotton hoodie", n: 3, own: true }],
      material: [{ value: "Cotton", n: 3, own: true }],
    });
    expect(groups.find((g) => g.key === cap.id)!.hints).toEqual({ hsCode: [{ value: "8714100000", n: 95, own: false }] });
    // Звірки ще не було або вона жодного разу не вдалася — питання без підказок.
    for (const saved of [null, { last: null, failure: { at: "2026-12-28T10:00:00.000Z", status: 503, error: "unavailable" } }]) {
      expect((await load(saved)).every((g) => Object.keys(g.hints).length === 0)).toBe(true);
    }
    expect(await snapshot()).toEqual(before);
  });
});

describe("saveProductAnswers", () => {
  it("one answer fills the empty fields of every WHEELIE BAR variant; existing values, other overrides and Shopify columns stay", async () => {
    const a = await add("ONE TUNNE WHEELIE BAR A", [
      { countryOfOrigin: "UA", customsOverrides: { lengthMm: 700, customsDescriptionLocal: "Опора" } },
      { countryOfOrigin: "UA", hsCode: "8714999000" }, // код із Shopify
      { countryOfOrigin: "UA", customsOverrides: { hsCode: "87149990", weightGrams: 2500 } }, // записано в застосунку
    ]);
    const b = await add("ONE TUNNE WHEELIE BAR B", [{ countryOfOrigin: "UA", weightGrams: 1900 }]);
    const other = await add("Hoodie", [{}]);
    await applyWheelieBarMaterial(env.ctx(SYSTEM_ACTOR));
    const group = await groupFor(WHEELIE_BAR_GROUP);
    expect(group.missing).toEqual({ hsCode: 2, customsDescription: 4, weightGrams: 2 });

    const result = await save(formFor(group, { hsCode: HS_CODE_OTHER, hsCodeOther: "8714.10.00 00", customsDescription: "  Metal wheelie bar ", weightGrams: "1 800" }));
    expect(result).toEqual({ ok: true, key: WHEELIE_BAR_GROUP, filled: { hsCode: 2, customsDescription: 4, weightGrams: 2 }, revalidated: 0 });

    const common = { customsDescription: "Metal wheelie bar", material: "Steel", countryOfOrigin: "UA" };
    expect(await Promise.all([...a.variants, ...b.variants].map(effective))).toEqual([
      { ...common, hsCode: "8714100000", weightGrams: 1800 },
      { ...common, hsCode: "8714999000", weightGrams: 1800 },
      { ...common, hsCode: "87149990", weightGrams: 2500 },
      { ...common, hsCode: "8714100000", weightGrams: 1900 },
    ]);
    const first = await variant(a.variants[0]!);
    expect(first.customsOverrides).toEqual({ lengthMm: 700, customsDescriptionLocal: "Опора", material: "Steel", hsCode: "8714100000", customsDescription: "Metal wheelie bar", weightGrams: 1800 });
    expect([first.hsCode, first.customsDescription, first.weightGrams]).toEqual([null, null, null]);
    expect(await effective(other.variants[0]!)).toEqual({ hsCode: null, customsDescription: null, material: null, countryOfOrigin: null, weightGrams: null });

    // Журнал: хто, через що й які поля — без значень.
    const audit = (await auditOf(a.variants[1]!)).filter((r) => (r.details as { via?: string }).via === "owner_answer");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorType: "user", actorId: OWNER.id, entityType: "variant", details: { fields: ["customsDescription", "weightGrams"], via: "owner_answer" } });
    expect((await load()).map((g) => g.key)).toEqual([other.id]);
  });

  it("a product answer: hint, material and country; the button works again for the rest of the fields", async () => {
    const hoodie = await add("Hoodie", [{ title: "S" }, { title: "M" }]);
    const group = await groupFor(hoodie.id);
    expect(await save(formFor(group, { hsCode: "6110200000", hsCodeOther: "123", material: "Cotton", countryOfOrigin: "ua" }))).toEqual({
      ok: true,
      key: hoodie.id,
      filled: { hsCode: 2, material: 2, countryOfOrigin: 2 },
      revalidated: 0,
    });
    const next = await groupFor(hoodie.id);
    expect(next.missing).toEqual({ customsDescription: 2, weightGrams: 2 });
    // «Поки не знаю» — без відповіді, навіть якщо поруч залишився вписаний код.
    expect(await save(formFor(next, { hsCode: HS_CODE_SKIP, hsCodeOther: "123", customsDescription: "Cotton hoodie" }))).toMatchObject({ ok: true, filled: { customsDescription: 2 } });
    expect(await effective(hoodie.variants[1]!)).toEqual({ hsCode: "6110200000", customsDescription: "Cotton hoodie", material: "Cotton", countryOfOrigin: "UA", weightGrams: null });
  });

  it("only the products the owner saw: ids of another product, of a removed one and garbage are ignored", async () => {
    const a = await add("ONE TUNNE WHEELIE BAR A", [{}]);
    const seen = await groupFor(WHEELIE_BAR_GROUP);
    // З'явився після показу сторінки: у формі його немає — відповідь його не стосується.
    const added = await add("ONE TUNNE WHEELIE BAR B", [{}]);
    const hoodie = await add("Hoodie", [{}]);
    const old = await add("ONE TUNNE WHEELIE BAR old", [{}], { status: "ARCHIVED" });
    const form = formFor({ ...seen, productIds: [a.id, hoodie.id, old.id, randomUUID(), "x", "1; drop table"] }, { hsCode: "8714100000" });
    expect(await save(form)).toMatchObject({ ok: true, filled: { hsCode: 1 } });
    expect((await Promise.all([a, added, hoodie, old].map((p) => variant(p.variants[0]!)))).map((v) => v.customsOverrides)).toEqual([{ hsCode: "8714100000" }, null, null, null]);

    // Група одного товару приймає лише себе.
    const cap = await add("Cap", [{}]);
    expect(await save(formFor({ key: hoodie.id, productIds: [hoodie.id, cap.id], missing: { hsCode: 5 } }, { hsCode: "6110200000" }))).toMatchObject({ ok: true, filled: { hsCode: 1 } });
    expect((await variant(cap.variants[0]!)).customsOverrides).toBeNull();
    expect(await save(formFor({ key: hoodie.id, productIds: [cap.id], missing: { hsCode: 5 } }, { hsCode: "6110200000" }))).toEqual({ ok: false, key: hoodie.id, reason: "changed" });
  });

  it("the catalogue changed between the page and the button: nothing is written", async () => {
    const bar = await add("ONE TUNNE WHEELIE BAR A", [{}]);
    const hoodie = await add("Hoodie", [{}]);
    const [barGroup, hoodieGroup] = await load();
    // Новий варіант: на сторінці його не було, тож відповідь «для 1 варіанта» не має поширитися на два.
    await env.handle.db.insert(productVariants).values({ productId: bar.id, title: "New model", price: "120.00", currency: "EUR" });
    // Товар перейменовано: це вже аксесуар, а не сам WHEELIE BAR.
    let before = await snapshot();
    expect(await save(formFor(barGroup!, { hsCode: "8714100000" }))).toEqual({ ok: false, key: WHEELIE_BAR_GROUP, reason: "changed" });
    expect(await snapshot()).toEqual(before);
    await env.handle.db.update(products).set({ title: "WHEELIE BAR ROLLERS" }).where(eq(products.id, bar.id));
    expect(await save(formFor({ ...barGroup!, missing: { hsCode: 9 } }, { hsCode: "8714100000" }))).toEqual({ ok: false, key: WHEELIE_BAR_GROUP, reason: "changed" });
    // Товар сховано в Shopify.
    await env.handle.db.update(products).set({ status: "ARCHIVED" }).where(eq(products.id, hoodie.id));
    before = await snapshot();
    expect(await save(formFor(hoodieGroup!, { hsCode: "6110200000" }))).toEqual({ ok: false, key: hoodie.id, reason: "changed" });
    expect(await snapshot()).toEqual(before);
  });

  it("without the number of gaps in the form the answer still applies; a field that was complete on the page is not filled behind the owner's back", async () => {
    const hoodie = await add("Hoodie", [{}]);
    const form = formFor(await groupFor(hoodie.id), { hsCode: "6110200000" });
    form.delete("expected");
    expect(await save(form)).toMatchObject({ ok: true, filled: { hsCode: 1 } });
    const next = await groupFor(hoodie.id);
    await env.handle.db.update(productVariants).set({ customsOverrides: null }).where(eq(productVariants.id, hoodie.variants[0]!));
    expect(await save(formFor(next, { hsCode: "6110200000" }))).toMatchObject({ ok: false, reason: "changed" });
  });

  it("filled by somebody else meanwhile, a double tap: nothing is overwritten and nothing is written twice", async () => {
    const hoodie = await add("Hoodie", [{}, {}]);
    const group = await groupFor(hoodie.id);
    const results = await Promise.all([1, 2].map(() => save(formFor(group, { hsCode: "6110200000" }))));
    expect(results.map((r) => (r.ok ? r.filled : r.reason)).sort((x) => (typeof x === "string" ? 1 : -1))).toEqual([{ hsCode: 2 }, "nothing_to_fill"]);
    expect(await save(formFor(group, { hsCode: "6201400000" }))).toEqual({ ok: false, key: hoodie.id, reason: "nothing_to_fill" });
    for (const id of hoodie.variants) {
      expect((await variant(id)).customsOverrides).toEqual({ hsCode: "6110200000" });
      expect(await auditOf(id)).toHaveLength(1);
    }
  });

  it("the material of a steel WHEELIE BAR is left to the automatic rule; only the cleared one takes the answer", async () => {
    const bar = await add("ONE TUNNE WHEELIE BAR A", [FULL, FULL].map((f) => ({ ...f, material: null })));
    await applyWheelieBarMaterial(env.ctx(SYSTEM_ACTOR));
    await env.handle.db.update(productVariants).set({ customsOverrides: null }).where(eq(productVariants.id, bar.variants[0]!));
    await env.handle.db.insert(productVariants).values({ ...FULL, material: null, productId: bar.id, title: "New", price: "120.00", currency: "EUR" });
    const group = await groupFor(WHEELIE_BAR_GROUP);
    expect(group).toMatchObject({ missing: { material: 1 }, materialAsk: "cleared" });
    expect(await save(formFor(group, { material: "Stainless steel" }))).toMatchObject({ ok: true, filled: { material: 1 } });
    expect((await effective(bar.variants[0]!)).material).toBe("Stainless steel");
    expect((await effective(bar.variants[1]!)).material).toBe("Steel");
    expect(await applyWheelieBarMaterial(env.ctx(SYSTEM_ACTOR))).toMatchObject({ filled: 1 });
  });

  it("wrong or missing values: nothing is written, the field is named", async () => {
    const hoodie = await add("Hoodie", [{}]);
    const group = await groupFor(hoodie.id);
    const before = await snapshot();
    const cases: [Record<string, string>, string][] = [
      [{ hsCode: HS_CODE_OTHER, hsCodeOther: "871410" }, "hsCode"], // 6 цифр: Nova Post не прийме
      [{ hsCode: HS_CODE_OTHER, hsCodeOther: "8714abc" }, "hsCode"],
      [{ hsCode: HS_CODE_OTHER }, "hsCode"],
      [{ hsCodeOther: "87141000000" }, "hsCode"],
      [{ customsDescription: "Худі" }, "customsDescription"],
      [{ customsDescription: "x".repeat(201) }, "customsDescription"],
      [{ material: "Бавовна" }, "material"],
      [{ material: "x".repeat(51) }, "material"],
      [{ countryOfOrigin: "Ukraine" }, "countryOfOrigin"],
      [{ countryOfOrigin: "UK" }, "countryOfOrigin"], // такого коду країни немає: Україна — UA, Британія — GB
      [{ weightGrams: "1,8" }, "weightGrams"],
      [{ weightGrams: "0" }, "weightGrams"],
      [{ weightGrams: "100001" }, "weightGrams"],
      [{ hsCode: "6110200000", weightGrams: "-5" }, "weightGrams"], // одне поле хибне → не записано й решти
    ];
    for (const [values, field] of cases) {
      expect(await save(formFor(group, values)), JSON.stringify(values)).toEqual({ ok: false, key: hoodie.id, reason: "invalid", field });
    }
    const empty: Record<string, string>[] = [{}, { hsCode: "", hsCodeOther: " ", material: "  ", weightGrams: "" }, { hsCode: HS_CODE_SKIP }];
    for (const values of empty) {
      expect(await save(formFor(group, values))).toEqual({ ok: false, key: hoodie.id, reason: "nothing_entered" });
    }
    for (const key of ["", "all", "not-a-uuid"]) {
      expect(await save(formFor({ ...group, key }, { hsCode: "6110200000" }))).toEqual({ ok: false, key: null, reason: "changed" });
    }
    expect(await save(formFor({ ...group, productIds: [] }, { hsCode: "6110200000" }))).toMatchObject({ ok: false, reason: "changed" });
    expect(await snapshot()).toEqual(before);
  });

  it("kilograms typed instead of grams do not spread over the WHEELIE BARs; a light product keeps its small weight", async () => {
    const bar = await add("ONE TUNNE WHEELIE BAR A", [{ ...FULL, weightGrams: null }]);
    const sticker = await add("Sticker", [{ ...FULL, weightGrams: null }]);
    const bars = await groupFor(WHEELIE_BAR_GROUP);
    for (const weightGrams of ["2", "18", "499"]) {
      expect(await save(formFor(bars, { weightGrams }))).toEqual({ ok: false, key: WHEELIE_BAR_GROUP, reason: "invalid", field: "weightGrams" });
    }
    expect((await variant(bar.variants[0]!)).customsOverrides).toBeNull();
    expect(await save(formFor(bars, { weightGrams: "500" }))).toMatchObject({ ok: true, filled: { weightGrams: 1 } });
    expect(await save(formFor(await groupFor(sticker.id), { weightGrams: "2" }))).toMatchObject({ ok: true, filled: { weightGrams: 1 } });
  });

  it("8 and 9 digits are accepted", async () => {
    const hoodie = await add("Hoodie", [{}]);
    expect(await save(formFor(await groupFor(hoodie.id), { hsCodeOther: "61102000" }))).toMatchObject({ ok: true, filled: { hsCode: 1 } });
    expect((await effective(hoodie.variants[0]!)).hsCode).toBe("61102000");
  });

  it("only the owner in person: staff, staff with every permission and the background actor are refused", async () => {
    const hoodie = await add("Hoodie", [{}]);
    const form = formFor(await groupFor(hoodie.id), { hsCode: "6110200000" });
    const manager = makeActor({ id: "test-manager", displayName: "Manager", role: "staff", overrides: { grant: ["orders.edit", "settings.view", "settings.manage"] } });
    for (const actor of [STAFF, manager, SYSTEM_ACTOR]) await expect(save(form, actor)).rejects.toBeInstanceOf(ForbiddenError);
    expect((await variant(hoodie.variants[0]!)).customsOverrides).toBeNull();
  });
});

describe("orders after the answer", () => {
  // Правила країн і налаштування — ті самі, що й у робочому режимі (перевірка замовлення їх потребує).
  beforeAll(() => seedReferenceData(env.handle.db));

  async function addOrders(variantId: string, n: number): Promise<string[]> {
    const values = Array.from({ length: n }, (_, i) => ({
      id: randomUUID(), source: "shopify" as const, shopifyOrderId: `gid://shopify/Order/77${i}`, orderNumber: `#100${i}`, status: "paid" as const,
      currency: "EUR", subtotal: "10.00", total: "10.00", email: "buyer@example.com", shipFirstName: "Test", shipLastName: "Buyer",
      shipAddress1: "Beispielweg 1", shipCity: "Berlin", shipPostalCode: "10115", shipCountryCode: "DE", shipPhone: "+4915123456789",
    }));
    await env.handle.db.insert(orders).values(values);
    await env.handle.db.insert(orderLineItems).values(values.map((o, i) => ({ orderId: o.id, variantId, shopifyLineItemId: `L${i}`, title: "x", quantity: 1, unitPrice: "10.00", currency: "EUR" })));
    return values.map((o) => o.id);
  }
  const openIssues = async (id: string) =>
    (await env.handle.db.select({ code: issues.code }).from(issues).where(and(eq(issues.orderId, id), eq(issues.status, "open")))).map((i) => i.code).sort();

  it("an already checked order is re-checked, a new one stays untouched; a material alone re-checks nothing", async () => {
    const hoodie = await add("Hoodie", [{ countryOfOrigin: "UA" }]);
    const [fresh, checked] = await addOrders(hoodie.variants[0]!, 2);
    await validateOrderById(env.ctx(OWNER), checked!);
    expect(await openIssues(checked!)).toContain("PRODUCT_HS_CODE_MISSING");
    const rows = () => env.handle.db.select({ id: orders.id, status: orders.status, version: orders.version, at: orders.lastValidatedAt }).from(orders).where(inArray(orders.id, [fresh!, checked!])).orderBy(asc(orders.orderNumber));
    const before = await rows();

    expect(await save(formFor(await groupFor(hoodie.id), { material: "Cotton" }))).toEqual({ ok: true, key: hoodie.id, filled: { material: 1 }, revalidated: 0 });
    expect(await rows()).toEqual(before);

    expect(await save(formFor(await groupFor(hoodie.id), { hsCode: "6110200000", customsDescription: "Cotton hoodie", weightGrams: "500" }))).toMatchObject({ ok: true, revalidated: 1 });
    expect(await openIssues(checked!)).toEqual([]);
    const after = await rows();
    expect(after[0]).toEqual(before[0]);
    expect(after[0]).toMatchObject({ status: "paid", version: 1, at: null });
    expect(after[1]!.status).toBe("awaiting_review");
  });
});
