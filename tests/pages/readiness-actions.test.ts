import { desc, eq } from "drizzle-orm";
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ShellData } from "~/components/shell-types";
import {
  auditLog,
  countryRules,
  messengerChannelState,
  messengerLinks,
  orders,
  packagingMaterials,
  products,
  productVariants,
  settingsHistory,
  shopifySessions,
  shopInstallations,
} from "~/db/schema";
import { ForbiddenError, makeActor, PERMISSIONS, SYSTEM_ACTOR, type Actor } from "~/domain/permissions";
import { DICTIONARIES } from "~/i18n";
import { createCarrierRegistry } from "~/integrations/carriers/registry";
import type { CarrierAdapter } from "~/integrations/carriers/types";
import { DemoShopifyGateway } from "~/integrations/shopify/types";
import { saveCabinetState } from "~/modules/carrier-review/cabinet-state.server";
import { REVIEW_STATE_FORMAT, type SavedWaybillReview } from "~/modules/carrier-review/review-state.server";
import { allowRegistrationAddress, confirmManufacturer } from "~/modules/launch-readiness/confirmations.server";
import { READINESS_ANSWERS, READINESS_SECTIONS, type LaunchReadiness, type ReadinessAnswer } from "~/modules/launch-readiness/readiness.server";
import { encodeExpected, PRODUCT_ANSWERS_INTENT, type ProductAnswerGroup } from "~/modules/products/product-answers";
import { writeAppState } from "~/modules/settings/app-state.server";
import { loadSettings, updateSetting } from "~/modules/settings/settings.server";
import { bindShopIfFirst } from "~/modules/shopify-sync/store-binding.server";
import { webhookConfigKey, WEBHOOK_SUBSCRIPTIONS } from "~/modules/shopify-sync/webhook-subscriptions.server";
import type { RequestContext } from "~/server/types";
import type { SettingsActionResult } from "~/pages/settings";
import { createTestEnv, OWNER, type TestEnv } from "../helpers";

/**
 * «Готовність до запуску»: відповіді власника просто на сторінці (робоча версія, порожня база з вигаданими даними; жодних
 * запитів до Shopify, Nova Post чи Telegram). Шлях — справжні loader і action «Налаштувань» та серверний показ сторінки:
 * три питання (виробник, адреса реєстрації, дані товарів) → відповіді → для власника нічого не лишилося. Тести йдуть по
 * черзі: кожен наступний продовжує стан попереднього.
 */
const m = vi.hoisted(() => ({ ctx: null as RequestContext | null, env: {} as Record<string, unknown> }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));
vi.mock("~/lib/env.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/env.server")>()),
  getEnv: () => m.env,
}));
vi.mock("~/integrations/shopify/admin-client.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/integrations/shopify/admin-client.server")>()),
  adminClientFor: async () => {
    throw new Error("no Shopify in this test");
  },
}));

const SHOP = "readiness-actions.myshopify.com";
const APP_URL = "https://logistics.example.test";
const TOKEN = "123456:not-a-real-token";
const CONTRACT = "TESTCONTRACT-88";
const PRODUCER = "ФОП Тест";
const CONFIRMATIONS = Object.keys(READINESS_ANSWERS) as ReadinessAnswer[];
const STAFF_WITH_SETTINGS = makeActor({ id: "shopify:42", displayName: "Staff", role: "staff", overrides: { grant: [...PERMISSIONS] } });

const novaPost: CarrierAdapter = {
  code: "nova_post",
  displayName: "Nova Post",
  mode: "live",
  capabilities: {
    rates: true,
    availability: false,
    createShipment: false,
    updateShipment: false,
    cancelShipment: false,
    documents: false,
    tracking: true,
    returns: false,
    findByReference: false,
    referenceLookupAuthoritative: false,
  },
  createShipment: async () => {
    throw new Error("must not be called");
  },
  findShipmentByReference: async () => ({ found: false, authoritative: false }),
  cancelShipment: async () => ({ cancelled: false }),
};

let env: TestEnv;
let settings: typeof import("~/pages/settings");
let dashboard: typeof import("~/pages/dashboard");

function requestCtx(opts: { actor?: Actor; locale?: "uk" | "en" } = {}): RequestContext {
  return {
    ...env.ctx(opts.actor ?? OWNER),
    mode: "production",
    basePath: "/app",
    locale: opts.locale ?? "uk",
    carriers: createCarrierRegistry([novaPost], novaPost.code),
    shopify: new DemoShopifyGateway(),
    sessionShop: SHOP,
  };
}

/** Збережена звірка накладних: лише поля, які читає ця сторінка. */
const REVIEW = {
  last: {
    ok: true,
    checkedAt: new Date().toISOString(),
    review: {
      shipments: { considered: 98 },
      countries: [{ value: "PL", n: 40 }, { value: "DE", n: 20 }],
      settings: [{ key: "payerContract", otherPayer: 12 }],
      products: { lines: 83, producers: [{ value: PRODUCER, n: 80 }, { value: "Test Factory", n: 3 }], hsCodes: [{ value: "87141090", n: 83 }], byProduct: [] },
    },
  },
  failure: null,
} as unknown as SavedWaybillReview;

beforeAll(async () => {
  m.env = { NODE_ENV: "test", SHOPIFY_APP_URL: APP_URL, TELEGRAM_BOT_TOKEN: TOKEN };
  env = await createTestEnv({ seed: false });
  settings = await import("~/pages/settings");
  dashboard = await import("~/pages/dashboard");
  const db = env.handle.db;

  await db.insert(shopInstallations).values({
    shop: SHOP,
    scopes: "write_orders,read_all_orders,read_products,read_inventory,write_merchant_managed_fulfillment_orders",
    webhookTopics: WEBHOOK_SUBSCRIPTIONS.map((s) => s.topic).join(","),
    webhooksConfigKey: webhookConfigKey(APP_URL),
    webhooksRegisteredAt: new Date(),
  });
  await db.insert(shopifySessions).values({ id: `offline_${SHOP}`, shop: SHOP, state: "x", isOnline: false, accessToken: "test-token-not-real" });
  await bindShopIfFirst(db, SHOP);

  const { values, versions } = await loadSettings(db);
  const sender = { companyName: PRODUCER, contactName: "Тест Тест", phone: "+380501234567", email: "shop@example.test", city: "Тест", postalCode: "79000", address1: "Тестова 1", carrierBranch: "32521/1", taxId: "1234567890" };
  for (const saved of [
    await updateSetting(db, OWNER, "shipper", { ...values.shipper, ...sender }, versions.shipper),
    await updateSetting(db, OWNER, "novaPost", { ...values.novaPost, payerType: "Sender", payerContractNumber: CONTRACT }, versions.novaPost),
    await updateSetting(db, OWNER, "customs", { ...values.customs, incoterm: "DDP", exportReason: "sale", wheelieBarHs: { defaultCode: "", countries: [], brokerConfirmed: "" } }, versions.customs),
  ]) {
    expect(saved.ok).toBe(true);
  }

  await db.insert(countryRules).values({ countryCode: "DE", nameEn: "Germany", nameUk: "Німеччина" });
  await db.insert(orders).values(
    [1, 2, 3].map((n) => ({
      source: "shopify" as const,
      orderNumber: `#100${n}`,
      currency: "EUR",
      subtotal: "100.00",
      total: "100.00",
      placedAt: new Date(Date.now() - n * 3_600_000),
      shipCountryCode: "DE",
      shipAddress1: "Test 1",
    })),
  );
  const [bar, stand] = await db.insert(products).values([{ title: "WHEELIE BAR Test", status: "ACTIVE" }, { title: "Test stand", status: "ACTIVE" }]).returning();
  const variant = { price: "100.00", currency: "EUR", weightGrams: 3000, lengthMm: 300, widthMm: 200, heightMm: 100, countryOfOrigin: "UA", material: "Steel" };
  await db.insert(productVariants).values([
    { ...variant, productId: bar!.id, title: "A", sku: "TEST-A" },
    { ...variant, productId: bar!.id, title: "B", sku: "TEST-B" },
    { ...variant, productId: stand!.id, title: "Default Title", sku: "TEST-C", customsDescription: "Test stand made of steel" },
  ]);
  await db.insert(packagingMaterials).values({ code: "box_test", name: "Test box", kind: "box", innerLengthMm: 400, innerWidthMm: 300, innerHeightMm: 200, tareWeightGrams: 250 });
  await db.insert(messengerChannelState).values({ channel: "telegram", botUsername: "readiness_test_bot", webhookUrl: `${APP_URL}/telegram/webhook`, connectedAt: new Date() });
  await db.insert(messengerLinks).values({ channel: "telegram", actorId: "shopify:1", actorRole: "owner", address: "sim-readiness-actions" });

  const now = new Date();
  await writeAppState(db, { key: "state.nova_post_review", format: REVIEW_STATE_FORMAT, shop: SHOP }, REVIEW, { now, actorId: "test" });
  await saveCabinetState(requestCtx(), { readAt: now.toISOString(), complete: true, coveredSince: null, matches: [], deleted: [] });
});
afterAll(async () => {
  await env.close();
});

/** Відкрити «Готовність до запуску» (form — надіслати форму цієї сторінки): справжні loader, action і показ. */
async function visit(ctx: RequestContext, form?: Record<string, string>) {
  m.ctx = ctx;
  const shell: ShellData = {
    mode: "production",
    basePath: "/app",
    actor: { id: ctx.actor.id, displayName: "Test", role: ctx.actor.role, permissions: [...PERMISSIONS] },
    nav: [],
    automation: { mode: "semi", globalPause: false },
    openProblems: 0,
    demo: null,
  };
  const page = { id: "app-settings", path: "settings", loader: settings.loader, action: settings.action, Component: settings.default };
  const layout = { id: "routes/app-layout", path: "app", loader: () => shell, Component: Outlet, children: [page] };
  const handler = createStaticHandler([{ id: "root", path: "/", loader: () => ({ locale: ctx.locale }), Component: Outlet, children: [layout] }]);
  const url = "http://localhost/app/settings?tab=readiness";
  const context = await handler.query(new Request(url, form ? { method: "POST", body: new URLSearchParams(form) } : undefined));
  if (context instanceof Response) throw new Error(`unexpected response ${context.status}`);
  if (context.errors) throw Object.values(context.errors)[0];
  const html = renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context, hydrate: false }));
  const data = context.loaderData["app-settings"] as { readiness: (LaunchReadiness & { productAnswers: ProductAnswerGroup[] }) | null; customs: { version: number } };
  return { html, data, readiness: data.readiness!, result: context.actionData?.["app-settings"] as SettingsActionResult | undefined };
}

/** Текст так, як він стоїть у розмітці. */
const shown = (key: string, locale: "uk" | "en" = "uk") =>
  DICTIONARIES[locale][key]!.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
const part = (html: string, from: string, to: string) => {
  const start = html.indexOf(from);
  if (start === -1) return "";
  const end = html.indexOf(to, start + from.length);
  return html.slice(start, end === -1 ? undefined : end);
};
const sectionHtml = (html: string, section: string) => part(html, `data-readiness-section="${section}"`, "data-readiness-section=");
/** Рядок пункту (питання): від його позначки до наступної. */
const rowHtml = (html: string, key: string) => part(html, `data-readiness="${key}"`, "data-readiness");
/** Місце питання, на яке щойно відповіли. */
const answeredHtml = (html: string, key: string) => part(html, `data-readiness-answered="${key}"`, "data-readiness");

const stateOf = (r: LaunchReadiness, key: string) => r.items.find((i) => `${i.group}.${i.item}` === key)?.state;
const todoOf = (r: LaunchReadiness) => r.items.filter((i) => i.state === "todo").map((i) => `${i.group}.${i.item}`);
const customsNow = async () => {
  const { values, versions } = await loadSettings(env.handle.db);
  return { value: values.customs, version: versions.customs };
};
const customsHistory = () => env.handle.db.select().from(settingsHistory).where(eq(settingsHistory.key, "customs")).orderBy(desc(settingsHistory.version));
const homeReminder = async () => {
  m.ctx = requestCtx();
  return (await dashboard.loader({ request: new Request("http://localhost/app"), params: {}, context: {} } as never)).readinessReminder;
};

describe("answers on «Готовність до запуску»", () => {
  it("only what a person must decide is asked: three questions, and the home page counts the same three", async () => {
    const { html, readiness } = await visit(requestCtx());
    expect(todoOf(readiness)).toEqual(["customs.manufacturer", "customs.registrationAddress", "products.customs"]);
    const decision = sectionHtml(html, "decision");
    for (const key of todoOf(readiness)) expect(decision).toContain(`data-readiness="${key}"`);
    // Кожне питання має свою форму просто в рядку.
    for (const answer of CONFIRMATIONS) {
      const row = rowHtml(html, `customs.${answer}`);
      expect(row).toContain(`name="intent" value="${READINESS_ANSWERS[answer]}"`);
      expect(row).toContain(shown(`readiness.answer.${answer}`));
      expect(row).toContain(shown(`readiness.customs.${answer}.note.risk`));
    }
    expect(rowHtml(html, "products.customs")).toContain(`name="intent" value="${PRODUCT_ANSWERS_INTENT}"`);
    expect(html).not.toContain(shown("readiness.section.decision.none"));
    expect(await homeReminder()).toEqual({ todo: 3 });
  });

  it("only the owner in person: a staff member with every permission and background jobs are refused, nothing is written", async () => {
    const before = await customsNow();
    const history = (await customsHistory()).length;
    for (const answer of [confirmManufacturer, allowRegistrationAddress]) {
      // Фонове завдання має роль owner — саме тому перевіряється, що відповідає людина.
      await expect(answer({ ...requestCtx(), actor: SYSTEM_ACTOR }, before.version)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(answer({ ...requestCtx(), actor: STAFF_WITH_SETTINGS }, before.version)).rejects.toBeInstanceOf(ForbiddenError);
    }
    for (const intent of [...Object.values(READINESS_ANSWERS), PRODUCT_ANSWERS_INTENT]) {
      const { result, data, html } = await visit(requestCtx({ actor: STAFF_WITH_SETTINGS }), { intent, expectedVersion: String(before.version) });
      expect(result, intent).toMatchObject({ ok: false, error: "error.forbidden" });
      // Ні переліку, ні назв виробників із накладних працівник не отримує.
      expect(data.readiness).toBeNull();
      expect(JSON.stringify(data) + html).not.toContain("Test Factory");
    }
    expect(await customsNow()).toEqual(before);
    expect(await customsHistory()).toHaveLength(history);
  });

  it("evidence from the shop's own waybills stands next to the question it belongs to", async () => {
    const { html } = await visit(requestCtx());
    const manufacturer = rowHtml(html, "customs.manufacturer");
    expect(manufacturer).toContain(`${PRODUCER} (80), Test Factory (3)`);
    expect(manufacturer).toContain("83 позиції");
    // Лише країни, для яких потрібна адреса реєстрації.
    const registration = rowHtml(html, "customs.registrationAddress");
    expect(registration).toContain("Німеччина (20)");
    expect(registration).not.toContain("Польща");
    expect(html.split("Test Factory")).toHaveLength(2);
  });

  it("a stale page or a damaged form changes nothing; the refusal stands next to the button", async () => {
    const before = await customsNow();
    const stale = await visit(requestCtx(), { intent: READINESS_ANSWERS.manufacturer, expectedVersion: String(before.version - 1) });
    expect(stale.result).toMatchObject({ ok: false, error: "error.conflict" });
    const row = rowHtml(stale.html, "customs.manufacturer");
    expect(row).toContain(shown("error.conflict"));
    expect(row).toContain(shown("readiness.answer.manufacturer"));
    // Чужий рядок цієї відмови не показує.
    expect(rowHtml(stale.html, "customs.registrationAddress")).not.toContain(shown("error.conflict"));
    const damaged = await visit(requestCtx(), { intent: READINESS_ANSWERS.registrationAddress, expectedVersion: "x" });
    expect(damaged.result).toMatchObject({ ok: false, error: "error.generic" });
    expect(await customsNow()).toEqual(before);
  });

  it("one tap writes only the owner's own statement, once; the answer stays where the question was", async () => {
    const expected = {
      manufacturer: { manufacturerConfirmed: true },
      registrationAddress: { recipientRegistrationAddress: "shipping", recipientRegistrationAddressConfirmed: true },
    } as const;
    for (const answer of CONFIRMATIONS) {
      const key = `customs.${answer}`;
      const before = await customsNow();
      const { html, readiness, result } = await visit(requestCtx(), { intent: READINESS_ANSWERS[answer], expectedVersion: String(before.version) });
      expect(result).toMatchObject({ ok: true, message: `readiness.answer.${answer}.saved` });
      // Решта полів розділу — як була; нова версія в історії від імені власника.
      const after = await customsNow();
      expect(after).toEqual({ value: { ...before.value, ...expected[answer] }, version: before.version + 1 });
      expect((await customsHistory())[0]).toMatchObject({ version: after.version, changedBy: OWNER.id, value: after.value });
      const [audit] = await env.handle.db.select().from(auditLog).orderBy(desc(auditLog.createdAt)).limit(1);
      expect(audit).toMatchObject({ actorId: OWNER.id, entityType: "settings", entityId: "customs" });

      expect(stateOf(readiness, key)).toBe("ok");
      const decision = sectionHtml(html, "decision");
      expect(answeredHtml(decision, key)).toContain(shown(`readiness.answer.${answer}.saved`));
      expect(decision).not.toContain(`value="${READINESS_ANSWERS[answer]}"`);
      expect(sectionHtml(html, "done")).toContain(`data-readiness="${key}"`);

      // Повторний дотик (стара сторінка на іншому пристрої) — нічого не пише й не лякає помилкою.
      const again = await visit(requestCtx(), { intent: READINESS_ANSWERS[answer], expectedVersion: String(before.version) });
      expect(again.result).toMatchObject({ ok: true, message: `readiness.answer.${answer}.already`, tone: "info" });
      expect(answeredHtml(again.html, key)).toContain(shown(`readiness.answer.${answer}.already`));
      expect((await customsNow()).version).toBe(after.version);
    }
    // Після оновлення сторінки повідомлень уже немає.
    expect((await visit(requestCtx())).html).not.toContain("data-readiness-answered");
    expect(await homeReminder()).toEqual({ todo: 1 });
  });

  it("product questions: a refusal stands in its own form, an answered product disappears, the last answer stays in place", async () => {
    const answerFor = (group: ProductAnswerGroup, over: Record<string, string>) => ({
      intent: PRODUCT_ANSWERS_INTENT,
      group: group.key,
      products: group.productIds.join(","),
      expected: encodeExpected(group.missing),
      ...over,
    });
    const first = await visit(requestCtx());
    expect(first.readiness.productAnswers.map((g) => [g.kind, g.missing])).toEqual([
      ["wheelie_bar", { hsCode: 2, customsDescription: 2 }],
      ["product", { hsCode: 1 }],
    ]);
    const [bars, stand] = first.readiness.productAnswers;
    // HS-код із накладних — лише підказка: нічого не вибрано наперед.
    expect(rowHtml(first.html, "products.customs")).toContain("87141090");
    expect(rowHtml(first.html, "products.customs")).not.toContain("checked");
    // Відповіді — тут же, тож окремого «Відкрити» під ними немає (в інших пунктах воно є).
    expect(rowHtml(first.html, "products.customs")).not.toContain("products?missing=1");
    expect(sectionHtml(first.html, "optional")).toContain(`>${shown("readiness.open")}<`);

    const refused = await visit(requestCtx(), answerFor(stand!, { hsCode: "other", hsCodeOther: "8714" }));
    expect(refused.result).toMatchObject({ ok: false, productAnswers: { ok: false, key: stand!.key, reason: "invalid", field: "hsCode" } });
    expect(part(refused.html, `data-product-answer="${stand!.key}"`, "data-readiness")).toContain(shown("productAnswers.invalid.hsCode"));
    expect(part(refused.html, `data-product-answer="${bars!.key}"`, "data-product-answer")).not.toContain(shown("productAnswers.invalid.hsCode"));
    expect(refused.readiness.productAnswers).toHaveLength(2);

    // Один товар готовий: його блок зникає, відповідь — у тому самому рядку, питання про решту лишається.
    const one = await visit(requestCtx(), answerFor(stand!, { hsCode: "87141090" }));
    expect(one.result).toMatchObject({ ok: true, productAnswers: { ok: true, key: stand!.key, filled: { hsCode: 1 } } });
    expect(one.readiness.productAnswers.map((g) => g.key)).toEqual([bars!.key]);
    expect(todoOf(one.readiness)).toEqual(["products.customs"]);
    const saved = shown("productAnswers.saved").split("{")[0]!;
    expect(saved.length).toBeGreaterThan(3);
    expect(rowHtml(one.html, "products.customs")).toContain(saved);
    expect(one.html).not.toContain("data-readiness-answered");

    // Остання відповідь: питання більше немає, на його місці — що саме записано.
    const last = await visit(requestCtx(), answerFor(bars!, { hsCode: "87141090", customsDescription: "Steel wheelie bar for test scooter" }));
    expect(last.result).toMatchObject({ ok: true, productAnswers: { ok: true, filled: { hsCode: 2, customsDescription: 2 } } });
    expect(stateOf(last.readiness, "products.customs")).toBe("ok");
    expect(last.readiness.productAnswers).toEqual([]);
    expect(answeredHtml(sectionHtml(last.html, "decision"), "products.customs")).toContain(saved);
    expect(sectionHtml(last.html, "done")).not.toContain(saved);
  });

  it("nothing is left for the owner: one friendly sentence, no reminder on the home page, every section in both languages", async () => {
    for (const locale of ["uk", "en"] as const) {
      const { html, readiness } = await visit(requestCtx({ locale }));
      expect(todoOf(readiness)).toEqual([]);
      const decision = sectionHtml(html, "decision");
      expect(decision).toContain(shown("readiness.section.decision.none", locale));
      expect(decision).not.toContain("data-readiness=");
      // Те, чого чекаємо від Nova Post, і останній крок власникові не рахуються, але видні без розгортання.
      expect([...html.matchAll(/data-readiness-section="(\w+)"/g)].map((x) => x[1])).toEqual([...READINESS_SECTIONS]);
      expect(rowHtml(sectionHtml(html, "waiting"), "carrier.tracking")).not.toBe("");
      expect(rowHtml(sectionHtml(html, "last"), "carrier.shipments")).toContain("NOVA_POST_SHIPMENTS_ENABLED");
      for (const section of ["waiting", "last"]) expect(sectionHtml(html, section)).not.toContain("<details");
      for (const section of ["optional", "done"]) expect(sectionHtml(html, section)).not.toMatch(/<details[^>]* open/);

      expect(html).not.toMatch(/\b(readiness|settings|settingsTabs|productAnswers|autoconfig)\.[a-zA-Z]+\.[a-zA-Z]/);
      expect(html).not.toMatch(/\{[a-zA-Z]+[,}]/);
      for (const secret of [TOKEN, CONTRACT, "test-token-not-real", "+380501234567", "shop@example.test", "1234567890"]) {
        expect(JSON.stringify(readiness), secret).not.toContain(secret);
        expect(html, secret).not.toContain(secret);
      }
    }
    expect(await homeReminder()).toBeNull();
  });
});
