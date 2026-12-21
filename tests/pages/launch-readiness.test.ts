import { eq, inArray, sql } from "drizzle-orm";
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { auditLog, countryRules, messengerLinks, orders, packagingMaterials, productVariants, products, shopInstallations, shopifySessions } from "~/db/schema";
import type { ShellData } from "~/components/shell-types";
import { makeActor, PERMISSIONS, type Actor } from "~/domain/permissions";
import { DICTIONARIES, makeT } from "~/i18n";
import { readinessText } from "~/components/launch-readiness";
import { createCarrierRegistry } from "~/integrations/carriers/registry";
import type { CarrierAdapter, CarrierCapabilities } from "~/integrations/carriers/types";
import { DemoShopifyGateway } from "~/integrations/shopify/types";
import { getEnv } from "~/lib/env.server";
import { BOX_KINDS } from "~/modules/packaging/box-selection";
import {
  loadLaunchReadiness,
  READINESS_CHECKS,
  READINESS_GROUPS,
  READINESS_REASONS,
  READINESS_STATES,
  type LaunchReadiness,
  type ReadinessItem,
} from "~/modules/launch-readiness/readiness.server";
import { loadSettings, updateSetting } from "~/modules/settings/settings.server";
import { bindShopIfFirst } from "~/modules/shopify-sync/store-binding.server";
import { webhookConfigKey, WEBHOOK_SUBSCRIPTIONS } from "~/modules/shopify-sync/webhook-subscriptions.server";
import type { RequestContext } from "~/server/types";
import { createTestEnv, OWNER, type TestEnv } from "../helpers";

/**
 * «Налаштування → Готовність до запуску»: один перелік того, що власнику залишилось заповнити. Перевіряється: тексти
 * для кожного стану (uk/en), доступ лише власника, стани за справжніми даними бази (демо й робочий режим), відсутність
 * персональних даних і секретів у відповіді. Дані вигадані; жодних запитів до Shopify, Nova Post чи Telegram.
 */
const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

const CONTRACT = "TESTCONTRACT-77";
const CAPS: CarrierCapabilities = {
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
};
const fakeNovaPost: CarrierAdapter = {
  code: "nova_post",
  displayName: "Nova Post",
  mode: "live",
  capabilities: CAPS,
  createShipment: async () => {
    throw new Error("must not be called");
  },
  findShipmentByReference: async () => ({ found: false, authoritative: false }),
  cancelShipment: async () => ({ cancelled: false }),
};
const MANAGER = makeActor({ id: "test-manager", displayName: "Manager", role: "staff", overrides: { grant: ["settings.view"] } });

function requestCtx(env: TestEnv, opts: { actor?: Actor; mode?: "demo" | "production"; carriers?: CarrierAdapter[]; sessionShop?: string } = {}): RequestContext {
  const mode = opts.mode ?? "demo";
  return {
    ...env.ctx(opts.actor ?? OWNER),
    mode,
    basePath: mode === "demo" ? "/demo" : "/app",
    locale: "uk",
    ...(opts.carriers ? { carriers: createCarrierRegistry(opts.carriers, opts.carriers[0]?.code) } : {}),
    shopify: new DemoShopifyGateway(),
    ...(opts.sessionShop ? { sessionShop: opts.sessionShop } : {}),
  };
}

/**
 * Кожен пункт, який повернув сервер (демо й робочий режим, усі стани з тестів нижче), має повний текст uk і en: без
 * сирих ключів перекладу й без незаповнених «{параметрів}» — і в заголовку, і в поясненні.
 */
function expectTextsComplete(r: LaunchReadiness) {
  for (const locale of ["uk", "en"] as const) {
    const t = makeT(locale);
    for (const item of r.items) {
      const title = t(`readiness.${item.group}.${item.item}.title`, item.params);
      const text = readinessText(t, locale, item);
      for (const s of [title, text]) {
        expect(s, `${locale} ${item.group}.${item.item}.${item.state}`).not.toMatch(/\{[a-zA-Z]+\}|readiness\.[a-zA-Z]+\.[a-zA-Z]+/);
        expect(s.trim().length, `${locale} ${item.group}.${item.item}.${item.state}`).toBeGreaterThan(0);
      }
    }
  }
}

async function loadChecked(ctx: RequestContext): Promise<LaunchReadiness> {
  const r = await loadLaunchReadiness(ctx);
  expectTextsComplete(r);
  return r;
}

const find = (r: LaunchReadiness, key: string): ReadinessItem => {
  const [group, item] = key.split(".");
  const found = r.items.find((i) => i.group === group && i.item === item);
  if (!found) throw new Error(`readiness item ${key} not found`);
  return found;
};

describe("texts", () => {
  it("every declared item and state has a uk and an en text (reasons too); groups and states have labels", () => {
    for (const locale of ["uk", "en"] as const) {
      const dict = DICTIONARIES[locale];
      const missing: string[] = [];
      const need = (key: string) => {
        if (!(key in dict)) missing.push(key);
      };
      for (const s of READINESS_STATES) need(`readiness.state.${s}`);
      need("readiness.state.na.text");
      need("settingsTabs.readiness");
      for (const g of READINESS_GROUPS) {
        need(`readiness.group.${g}`);
        for (const [item, states] of Object.entries(READINESS_CHECKS[g])) {
          need(`readiness.${g}.${item}.title`);
          for (const s of states as readonly string[]) {
            if (s === "na") continue;
            const reasons = (READINESS_REASONS as Record<string, readonly string[]>)[`${g}.${item}.${s}`];
            if (reasons) for (const r of reasons) need(`readiness.${g}.${item}.${s}.${r}`);
            else need(`readiness.${g}.${item}.${s}`);
          }
        }
      }
      expect(missing, locale).toEqual([]);
    }
  });
});

describe("launch readiness (demo database)", () => {
  let env: TestEnv;
  let page: typeof import("~/pages/settings");

  beforeAll(async () => {
    env = await createTestEnv();
    page = await import("~/pages/settings");
  });
  afterAll(async () => {
    await env.close();
  });

  async function loadPage(actor: Actor, tab: string) {
    m.ctx = requestCtx(env, { actor });
    return page.loader({ request: new Request(`http://localhost/demo/settings?tab=${tab}`), params: {}, context: {} } as never);
  }

  it("only the owner gets the tab and the data", async () => {
    const owner = await loadPage(OWNER, "readiness");
    expect(owner.tabs).toContain("readiness");
    expect(owner.tab).toBe("readiness");
    expect(owner.readiness?.items.length).toBeGreaterThan(10);

    const manager = await loadPage(MANAGER, "readiness");
    expect(manager.tabs).not.toContain("readiness");
    expect(manager.tab).not.toBe("readiness");
    expect(manager.readiness).toBeNull();
    // Інші вкладки власника перелік не рахують (лише читання вкладки «Готовність»).
    expect((await loadPage(OWNER, "sender")).readiness).toBeNull();
  });

  it("server render (uk and en): titles, states, links under /demo, no raw translation keys", async () => {
    for (const locale of ["uk", "en"] as const) {
      m.ctx = { ...requestCtx(env), locale };
      const shell: ShellData = {
        mode: "demo",
        basePath: "/demo",
        actor: { id: "demo-owner", displayName: "Demo Owner", role: "owner", permissions: [...PERMISSIONS] },
        nav: [],
        automation: { mode: "semi", globalPause: false },
        openProblems: 0,
        demo: null,
      };
      const routes = [
        {
          id: "root",
          path: "/",
          loader: () => ({ locale }),
          Component: Outlet,
          children: [
            {
              id: "routes/demo-layout",
              path: "demo",
              loader: () => shell,
              Component: Outlet,
              children: [{ id: "demo-settings", path: "settings", loader: page.loader, action: page.action, Component: page.default }],
            },
          ],
        },
      ];
      const handler = createStaticHandler(routes);
      const context = await handler.query(new Request("http://localhost/demo/settings?tab=readiness"));
      if (context instanceof Response) throw new Error(`unexpected response ${context.status}`);
      const html = renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context }));
      expect(html).toContain(DICTIONARIES[locale]["readiness.title"]!);
      expect(html).toContain(DICTIONARIES[locale]["readiness.group.packaging"]!);
      expect(html).toContain('data-testid="readiness-summary"');
      // Посилання «Відкрити» — лише в пунктах, що потребують дії, і завжди під /demo.
      expect(html).toMatch(/data-state="(todo|api|info)"[^]*?href="\/demo\/[a-z]/);
      expect(html).not.toMatch(/href="(settings|warehouse|products|telegram|shopify|staff|orders)/);
      expect(html).not.toMatch(/readiness\.[a-zA-Z]+\.[a-zA-Z]+/);
      expect(html).not.toMatch(/\{[a-zA-Z]+\}/);
    }
  });

  it("demo: Shopify and real waybill creation are 'not in demo'; counts add up; every item has a known state", async () => {
    const r = await loadChecked(requestCtx(env));
    for (const item of Object.keys(READINESS_CHECKS.shopify)) expect(find(r, `shopify.${item}`).state).toBe("na");
    expect(find(r, "carrier.shipments").state).toBe("na");
    expect(find(r, "customs.terms").state).toBe("info");
    const { values } = await loadSettings(env.handle.db);
    expect(find(r, "customs.terms").params.incoterm).toBe(values.customs.incoterm);
    for (const i of r.items) {
      expect((READINESS_CHECKS as Record<string, Record<string, readonly string[]>>)[i.group]?.[i.item]).toContain(i.state);
    }
    expect(Object.values(r.counts).reduce((a, b) => a + b, 0)).toBe(r.items.length);
  });

  it("boxes: a box without tare weight is a todo item; complete boxes are ok", async () => {
    const db = env.handle.db;
    const boxes = await db
      .select()
      .from(packagingMaterials)
      .where(inArray(packagingMaterials.kind, [...BOX_KINDS]));
    expect(boxes.length).toBeGreaterThan(1);
    const backup = boxes.map((b) => ({ id: b.id, tare: b.tareWeightGrams, l: b.innerLengthMm, w: b.innerWidthMm, h: b.innerHeightMm, active: b.active }));
    try {
      for (const b of boxes) {
        await db
          .update(packagingMaterials)
          .set({ tareWeightGrams: 120, innerLengthMm: 300, innerWidthMm: 200, innerHeightMm: 100, active: true })
          .where(eq(packagingMaterials.id, b.id));
      }
      expect(find(await loadChecked(requestCtx(env)), "packaging.boxes")).toMatchObject({ state: "ok", params: { total: boxes.length } });
      await db.update(packagingMaterials).set({ tareWeightGrams: null }).where(eq(packagingMaterials.id, boxes[0]!.id));
      expect(find(await loadChecked(requestCtx(env)), "packaging.boxes")).toMatchObject({
        state: "todo",
        params: { total: boxes.length, complete: boxes.length - 1, incomplete: 1 },
      });
    } finally {
      for (const b of backup) {
        await db
          .update(packagingMaterials)
          .set({ tareWeightGrams: b.tare, innerLengthMm: b.l, innerWidthMm: b.w, innerHeightMm: b.h, active: b.active })
          .where(eq(packagingMaterials.id, b.id));
      }
    }
  });

  it("products: missing customs data and HS codes shorter than 8 digits are counted on active variants only", async () => {
    const db = env.handle.db;
    const variants = await db
      .select({ id: productVariants.id, productId: productVariants.productId })
      .from(productVariants)
      .innerJoin(products, eq(products.id, productVariants.productId))
      .where(sql`coalesce(${products.status}, 'ACTIVE') = 'ACTIVE'`);
    expect(variants.length).toBeGreaterThan(2);
    await db
      .update(productVariants)
      .set({ hsCode: "61091000", countryOfOrigin: "UA", customsDescription: "Cotton T-shirt", material: "Cotton", weightGrams: 200, customsOverrides: {}, removedAt: null })
      .where(inArray(productVariants.id, variants.map((v) => v.id)));
    let r = await loadChecked(requestCtx(env));
    expect(find(r, "products.customs")).toMatchObject({ state: "ok", params: { count: 0, total: variants.length } });
    expect(find(r, "products.hsLength")).toMatchObject({ state: "ok", params: { withHs: variants.length, total: variants.length } });

    // Жодного HS-коду — не «Готово», а пояснення (коди рахує пункт «Митні дані товарів»).
    await db.update(productVariants).set({ hsCode: null }).where(inArray(productVariants.id, variants.map((v) => v.id)));
    r = await loadChecked(requestCtx(env));
    expect(find(r, "products.hsLength")).toMatchObject({ state: "info", params: { withHs: 0, count: 0 } });
    expect(find(r, "products.customs")).toMatchObject({ state: "todo", params: { count: variants.length } });
    await db.update(productVariants).set({ hsCode: "61091000" }).where(inArray(productVariants.id, variants.map((v) => v.id)));

    await db.update(productVariants).set({ hsCode: "610910" }).where(eq(productVariants.id, variants[0]!.id));
    await db.update(productVariants).set({ customsDescription: null }).where(eq(productVariants.id, variants[1]!.id));
    // Перевизначення в застосунку має пріоритет над Shopify: 10 цифр → не коротший.
    await db
      .update(productVariants)
      .set({ hsCode: "6109", customsOverrides: { hsCode: "6109100000" } })
      .where(eq(productVariants.id, variants[2]!.id));
    r = await loadChecked(requestCtx(env));
    expect(find(r, "products.hsLength")).toMatchObject({ state: "todo", params: { count: 1, digits: 8 } });
    expect(find(r, "products.customs")).toMatchObject({ state: "todo", params: { count: 1, total: variants.length } });
    expect(find(r, "products.customs").href).toBe("products?missing=1");

    // Матеріал — теж обов'язковий (без нього Nova Post підставила б власне значення); перевизначення застосунку достатньо.
    const before = Number(find(r, "products.customs").params.count);
    await db.update(productVariants).set({ material: null }).where(eq(productVariants.id, variants[0]!.id));
    r = await loadChecked(requestCtx(env));
    expect(find(r, "products.customs").params.count).toBe(before + 1);
    await db.update(productVariants).set({ customsOverrides: { material: "Steel" } }).where(eq(productVariants.id, variants[0]!.id));
    r = await loadChecked(requestCtx(env));
    expect(find(r, "products.customs").params.count).toBe(before);
    await db.update(productVariants).set({ material: "Cotton", customsOverrides: {} }).where(eq(productVariants.id, variants[0]!.id));

    // Архівний товар Shopify не продається — його варіанти (і їхні пропуски) не рахуються.
    const archivedProduct = variants[1]!.productId;
    const archivedCount = variants.filter((v) => v.productId === archivedProduct).length;
    await db.update(products).set({ status: "ARCHIVED" }).where(eq(products.id, archivedProduct));
    r = await loadChecked(requestCtx(env));
    expect(find(r, "products.customs").params.total).toBe(variants.length - archivedCount);
    expect(find(r, "products.customs").params.count).toBe(0);
    await db.update(products).set({ status: null }).where(eq(products.id, archivedProduct));
  });

  it("customs: orders to the EU / registration-address countries make the confirmations todo; confirmed → ok", async () => {
    const db = env.handle.db;
    const [order] = await db.select({ id: orders.id }).from(orders).limit(1);
    await db.update(orders).set({ shipCountryCode: "DE", placedAt: new Date(Date.now() - 2 * 86_400_000), shopifyTest: false }).where(eq(orders.id, order!.id));
    const { values, versions } = await loadSettings(db);
    const reset = await updateSetting(
      db,
      OWNER,
      "customs",
      { ...values.customs, manufacturerConfirmed: false, recipientRegistrationAddress: "none", recipientRegistrationAddressConfirmed: false },
      versions.customs,
    );
    expect(reset.ok).toBe(true);
    let r = await loadChecked(requestCtx(env));
    expect(find(r, "customs.manufacturer").state).toBe("todo");
    expect(Number(find(r, "customs.manufacturer").params.count)).toBeGreaterThanOrEqual(1);
    expect(find(r, "customs.registrationAddress").state).toBe("todo");
    expect(find(r, "customs.registrationAddress").params.countries).toContain("DE");

    const now = await loadSettings(db);
    const ok = await updateSetting(
      db,
      OWNER,
      "customs",
      { ...now.values.customs, manufacturerConfirmed: true, recipientRegistrationAddress: "shipping", recipientRegistrationAddressConfirmed: true },
      now.versions.customs,
    );
    expect(ok.ok).toBe(true);
    r = await loadChecked(requestCtx(env));
    expect(find(r, "customs.manufacturer").state).toBe("ok");
    expect(find(r, "customs.registrationAddress").state).toBe("ok");
  });

  it("order countries: a country without a rule blocks; adding the rule clears it", async () => {
    const db = env.handle.db;
    const [order] = await db.select({ id: orders.id }).from(orders).limit(1);
    await db.update(orders).set({ shipCountryCode: "XK", placedAt: new Date(Date.now() - 86_400_000), shopifyTest: false }).where(eq(orders.id, order!.id));
    let item = find(await loadChecked(requestCtx(env)), "customs.countries");
    expect(item.state).toBe("todo");
    expect(String(item.params.blocked).split(",")).toContain("XK");
    expect(String(item.params.countries).split(",")).toContain("XK:1");
    expect(item.href).toBe("country-rules");
    await db.insert(countryRules).values({ countryCode: "XK", nameEn: "Kosovo", nameUk: "Косово" });
    item = find(await loadChecked(requestCtx(env)), "customs.countries");
    expect(String(item.params.blocked).split(",")).not.toContain("XK");
    // Код у нижньому регістрі — та сама країна (один рядок, сума замовлень).
    const [second] = await db.select({ id: orders.id }).from(orders).where(sql`${orders.id} <> ${order!.id}`).limit(1);
    await db.update(orders).set({ shipCountryCode: "xk", placedAt: new Date(Date.now() - 86_400_000), shopifyTest: false }).where(eq(orders.id, second!.id));
    item = find(await loadChecked(requestCtx(env)), "customs.countries");
    const parts = String(item.params.countries).split(",");
    expect(parts.filter((p) => p.startsWith("XK:"))).toEqual(["XK:2"]);
    await db.delete(countryRules).where(eq(countryRules.countryCode, "XK"));
  });

  it("Nova Post registered: key ok, connection waits for the API until a successful check is logged; payer without contract → todo", async () => {
    const db = env.handle.db;
    const ctx = requestCtx(env, { carriers: [fakeNovaPost] });
    let r = await loadChecked(ctx);
    expect(find(r, "carrier.apiKey").state).toBe("ok");
    expect(find(r, "carrier.connection").state).toBe("api");

    await db.insert(auditLog).values({
      actorType: "user",
      actorId: OWNER.id,
      action: "nova_post.connection_check",
      entityType: "carrier",
      entityId: "nova_post",
      details: { authorized: false },
    });
    expect(find(await loadChecked(ctx), "carrier.connection").state).toBe("api");
    await db.insert(auditLog).values({
      actorType: "user",
      actorId: OWNER.id,
      action: "nova_post.connection_check",
      entityType: "carrier",
      entityId: "nova_post",
      details: { authorized: true },
    });
    expect(find(await loadChecked(ctx), "carrier.connection").state).toBe("ok");

    const { values, versions } = await loadSettings(db);
    const saved = await updateSetting(db, OWNER, "novaPost", { ...values.novaPost, payerType: "ThirdPerson", payerContractNumber: "" }, versions.novaPost);
    expect(saved.ok).toBe(true);
    r = await loadChecked(ctx);
    expect(find(r, "carrier.payer")).toMatchObject({ state: "todo", params: { payer: "ThirdPerson" } });

    const again = await loadSettings(db);
    await updateSetting(db, OWNER, "novaPost", { ...again.values.novaPost, payerContractNumber: CONTRACT }, again.versions.novaPost);
    r = await loadChecked(ctx);
    expect(find(r, "carrier.payer").state).toBe("ok");
    // Номер договору й дані відправника ніколи не потрапляють у перелік.
    const json = JSON.stringify(r);
    expect(json).not.toContain(CONTRACT);
    const shipper = (await loadSettings(db)).values.shipper;
    for (const v of [shipper.phone, shipper.email, shipper.contactName]) if (v.trim()) expect(json).not.toContain(v);
  });

  it("operations: backup, owner Telegram link and monitoring follow the database", async () => {
    const db = env.handle.db;
    let r = await loadChecked(requestCtx(env));
    expect(find(r, "operations.backup")).toMatchObject({ state: "todo", params: { reason: "never" } });
    expect(find(r, "telegram.owner").state).toBe("todo");
    expect(find(r, "operations.monitoring").state).toBe("ok");

    await db.insert(auditLog).values({ actorType: "user", actorId: OWNER.id, action: "backup.downloaded", entityType: "backup", details: {} });
    await db.insert(messengerLinks).values({ channel: "telegram", actorId: "demo-owner", actorRole: "owner", address: "sim-readiness-owner" });
    const { values, versions } = await loadSettings(db);
    await updateSetting(db, OWNER, "monitoring", { ...values.monitoring, enabled: false }, versions.monitoring);
    r = await loadChecked(requestCtx(env));
    expect(find(r, "operations.backup").state).toBe("ok");
    expect(find(r, "telegram.owner").state).toBe("ok");
    expect(find(r, "operations.monitoring").state).toBe("todo");
  });
});

describe("launch readiness (live mode, Shopify checks from the database only)", () => {
  let env: TestEnv;
  const SHOP = "readiness-test.myshopify.com";

  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
  });
  afterAll(async () => {
    await env.close();
  });

  it("home page: the owner sees how many items are left; staff and demo do not", async () => {
    const dashboard = await import("~/pages/dashboard");
    const load = async (ctx: RequestContext) => {
      m.ctx = ctx;
      return dashboard.loader({ request: new Request("http://localhost/app"), params: {}, context: {} } as never);
    };
    const owner = await load(requestCtx(env, { mode: "production", carriers: [], sessionShop: SHOP }));
    expect(owner.readinessReminder).not.toBeNull();
    expect(owner.readinessReminder!.todo).toBeGreaterThan(0);
    const staff = await load(requestCtx(env, { mode: "production", carriers: [], sessionShop: SHOP, actor: makeActor({ id: "shopify:42", displayName: "Staff", role: "staff" }) }));
    expect(staff.readinessReminder).toBeNull();
    expect((await load(requestCtx(env))).readinessReminder).toBeNull();
    // Збій підрахунку готовності не ламає «Головну»: нагадування просто немає.
    const broken = requestCtx(env, { mode: "production", carriers: [], sessionShop: SHOP });
    Object.defineProperty(broken, "sessionShop", {
      get() {
        throw new Error("readiness failure for the test");
      },
    });
    await expect(loadLaunchReadiness(broken)).rejects.toThrow("readiness failure for the test");
    expect((await load(broken)).readinessReminder).toBeNull();
  });

  it("store, access token, permissions and webhooks; no Nova Post key → todo; real waybills → final step", async () => {
    const db = env.handle.db;
    let r = await loadChecked(requestCtx(env, { mode: "production", carriers: [], sessionShop: SHOP }));
    expect(find(r, "shopify.access").state).toBe("todo");
    expect(find(r, "carrier.apiKey").state).toBe("todo");
    expect(find(r, "carrier.shipments").state).toBe("later");
    expect(find(r, "sender.division").state).toBe("api");
    expect(find(r, "telegram.bot")).toMatchObject({ state: "todo", params: { reason: "no_token" } });
    expect(find(r, "shopify.customerData").state).toBe("info");

    await db.insert(shopInstallations).values({
      shop: SHOP,
      scopes: "write_orders,read_products,read_inventory,write_merchant_managed_fulfillment_orders",
      webhookTopics: WEBHOOK_SUBSCRIPTIONS.map((s) => s.topic).join(","),
      webhooksConfigKey: webhookConfigKey(getEnv().SHOPIFY_APP_URL ?? ""),
      webhooksRegisteredAt: new Date(),
    });
    await db.insert(shopifySessions).values({ id: `offline_${SHOP}`, shop: SHOP, state: "x", isOnline: false, accessToken: "test-token-not-real" });
    expect(await bindShopIfFirst(db, SHOP)).toBe(true);
    r = await loadChecked(requestCtx(env, { mode: "production", carriers: [], sessionShop: SHOP }));
    expect(find(r, "shopify.store")).toMatchObject({ state: "ok", params: { shop: SHOP } });
    expect(find(r, "shopify.access").state).toBe("ok");
    expect(find(r, "shopify.scopes")).toMatchObject({ state: "todo", params: { scopes: "read_all_orders" } });
    expect(find(r, "shopify.webhooks").state).toBe("ok");
    expect(find(r, "shopify.trackingPush").state).toBe("ok");
    expect(JSON.stringify(r)).not.toContain("test-token-not-real");

    await db.update(shopInstallations).set({ scopes: "write_orders,read_all_orders,read_products,read_inventory" }).where(eq(shopInstallations.shop, SHOP));
    r = await loadChecked(requestCtx(env, { mode: "production", carriers: [], sessionShop: SHOP }));
    expect(find(r, "shopify.scopes")).toMatchObject({ state: "todo", params: { scopes: "write_merchant_managed_fulfillment_orders" } });
    expect(find(r, "shopify.trackingPush").state).toBe("todo");

    // Застосунок відкрито в ІНШОМУ магазині — потрібен перехід.
    r = await loadChecked(requestCtx(env, { mode: "production", carriers: [], sessionShop: "other-shop.myshopify.com" }));
    expect(find(r, "shopify.store").state).toBe("todo");
  });
});
