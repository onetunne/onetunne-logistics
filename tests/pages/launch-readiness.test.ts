import { disableHsRule } from "../helpers/hs-rule";
import { and, count, eq, inArray, isNull, sql } from "drizzle-orm";
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  auditLog,
  countryRules,
  inventoryBalances,
  jobs,
  messengerChannelState,
  messengerLinks,
  orders,
  packagingMaterials,
  productVariants,
  products,
  shopInstallations,
  shopifySessions,
  staffMembers,
} from "~/db/schema";
import type { ShellData } from "~/components/shell-types";
import { makeActor, PERMISSIONS, type Actor } from "~/domain/permissions";
import { DICTIONARIES, makeT } from "~/i18n";
import { readinessText } from "~/components/launch-readiness";
import { buildCreateShipmentBody } from "~/integrations/carriers/nova-post/mapping";
import { createCarrierRegistry } from "~/integrations/carriers/registry";
import { CarrierError, type CarrierAdapter, type CarrierCapabilities, type CreateShipmentRequest } from "~/integrations/carriers/types";
import { DemoShopifyGateway } from "~/integrations/shopify/types";
import { getEnv, resetEnvCache } from "~/lib/env.server";
import { saveCabinetState, type CabinetState } from "~/modules/carrier-review/cabinet-state.server";
import type { SavedWaybillReview } from "~/modules/carrier-review/review-state.server";
import { COUNTRY_CODES } from "~/modules/messenger/interpreter/countries";
import { BOX_KINDS } from "~/modules/packaging/box-selection";
import {
  HS_TEN_DIGIT_COUNTRIES,
  loadLaunchReadiness,
  NOVA_POST_MAX_HS_DIGITS,
  NOVA_POST_MIN_HS_DIGITS,
  READINESS_ANSWERS,
  READINESS_CHECKS,
  READINESS_GROUPS,
  READINESS_NOTES,
  READINESS_REASONS,
  READINESS_SECTIONS,
  READINESS_STATES,
  readinessSection,
  type LaunchReadiness,
  type ReadinessItem,
} from "~/modules/launch-readiness/readiness.server";
import { loadProductAnswerGroups } from "~/modules/products/product-answers.server";
import { missingCustomsCondition } from "~/modules/products/repository.server";
import { writeAppState, type AppStateKey } from "~/modules/settings/app-state.server";
import type { BoxRules } from "~/modules/settings/schema";
import { loadSettings, updateSetting } from "~/modules/settings/settings.server";
import { bindShopIfFirst } from "~/modules/shopify-sync/store-binding.server";
import { webhookConfigKey, WEBHOOK_SUBSCRIPTIONS } from "~/modules/shopify-sync/webhook-subscriptions.server";
import type { RequestContext } from "~/server/types";
import { createTestEnv, OWNER, type TestEnv } from "../helpers";

/**
 * «Налаштування → Готовність до запуску»: один короткий перелік того, що може вирішити лише власник. Перевіряється: тексти
 * для кожного стану, причини й додаткового речення (uk/en), доступ лише власника, стани за справжніми даними бази (демо й
 * робочий режим), необов'язкове ніколи не «потрібне», відсутність персональних даних і секретів у відповіді. Відповіді на
 * самій сторінці — tests/pages/readiness-actions.test.ts. Дані вигадані; жодних запитів до Shopify, Nova Post чи Telegram.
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
      const title = t(`readiness.${item.group}.${item.item}.title`);
      const text = readinessText(t, locale, item);
      for (const s of [title, text]) {
        expect(s, `${locale} ${item.group}.${item.item}.${item.state}`).not.toMatch(/\{[a-zA-Z]+|\b(readiness|settings|productAnswers)\.[a-zA-Z]/);
        expect(s.trim().length, `${locale} ${item.group}.${item.item}.${item.state}`).toBeGreaterThan(0);
      }
    }
  }
}

async function loadChecked(ctx: RequestContext, saved: SavedWaybillReview | null = null): Promise<LaunchReadiness> {
  const r = await loadLaunchReadiness(ctx, saved);
  expectTextsComplete(r);
  return r;
}

/** Збережена звірка накладних: лише поля, які читає перелік (дані вигадані). */
function savedReview(over: { checkedAt?: Date; failure?: SavedWaybillReview["failure"]; otherPayer?: number } = {}): SavedWaybillReview {
  return {
    last: {
      ok: true,
      checkedAt: (over.checkedAt ?? new Date()).toISOString(),
      review: {
        shipments: { considered: 98 },
        countries: [{ value: "PL", n: 40 }, { value: "DE", n: 20 }, { value: "FR", n: 3 }],
        settings: [{ key: "payerType" }, { key: "payerContract", otherPayer: over.otherPayer ?? 0 }],
        products: { lines: 83, producers: [{ value: "ФОП Тест", n: 80 }, { value: "Test Factory", n: 3 }] },
      },
    },
    failure: over.failure ?? null,
  } as unknown as SavedWaybillReview;
}

const saveState = (env: TestEnv, key: AppStateKey, data: unknown) => writeAppState(env.handle.db, { key, format: 1, shop: null }, data, { now: new Date(), actorId: "test" });

const find = (r: LaunchReadiness, key: string): ReadinessItem => {
  const [group, item] = key.split(".");
  const found = r.items.find((i) => i.group === group && i.item === item);
  if (!found) throw new Error(`readiness item ${key} not found`);
  return found;
};

describe("texts", () => {
  /** Усі тексти пунктів, які може показати сторінка: заголовки, стани (з причинами) і додаткові речення. */
  const itemKeys = (): string[] => {
    const reasonsOf = READINESS_REASONS as Record<string, readonly string[]>;
    const notesOf = READINESS_NOTES as Record<string, readonly string[]>;
    return READINESS_GROUPS.flatMap((g) =>
      Object.entries(READINESS_CHECKS[g]).flatMap(([item, states]) => {
        const base = `readiness.${g}.${item}`;
        return [
          `${base}.title`,
          ...(states as readonly string[])
            .filter((s) => s !== "na")
            .flatMap((s) => reasonsOf[`${g}.${item}.${s}`]?.map((r) => `${base}.${s}.${r}`) ?? [`${base}.${s}`]),
          ...(notesOf[`${g}.${item}`] ?? []).map((n) => `${base}.note.${n}`),
        ];
      }),
    );
  };

  it("every declared item, state, reason and note has a uk and an en text; sections, groups and answers have labels", () => {
    const shared = [
      "settingsTabs.readiness",
      "readiness.state.info",
      "readiness.state.na.text",
      ...READINESS_GROUPS.map((g) => `readiness.group.${g}`),
      ...READINESS_SECTIONS.map((s) => `readiness.section.${s}`),
      ...["todo", "api", "later", "optional", "done"].map((s) => `readiness.summary.${s}`),
      ...Object.keys(READINESS_ANSWERS).flatMap((a) => [`readiness.answer.${a}`, `readiness.answer.${a}.saved`, `readiness.answer.${a}.already`]),
    ];
    for (const locale of ["uk", "en"] as const) {
      const missing = [...itemKeys(), ...shared].filter((key) => !(key in DICTIONARIES[locale]));
      expect(missing, locale).toEqual([]);
    }
  });

  it("uk and en texts use the same parameters", () => {
    const names = (text: string) => [...new Set([...text.matchAll(/\{([a-zA-Z]+)/g)].map((x) => x[1]!))].sort();
    const differ = Object.keys(DICTIONARIES.uk).filter((k) => k.startsWith("readiness.") && names(DICTIONARIES.uk[k]!).join() !== names(DICTIONARIES.en[k] ?? "").join());
    expect(differ).toEqual([]);
  });

  it("no leftover texts of items, states or reasons that the page cannot show", () => {
    const known = new Set(itemKeys());
    for (const locale of ["uk", "en"] as const) {
      const extra = Object.keys(DICTIONARIES[locale]).filter((k) => READINESS_GROUPS.some((g) => k.startsWith(`readiness.${g}.`)) && !known.has(k));
      expect(extra, locale).toEqual([]);
    }
  });

  it("only 'todo' asks the owner; waiting for Nova Post, the last step and optional things have their own sections", () => {
    expect(READINESS_STATES.filter((s) => readinessSection(s) === "decision")).toEqual(["todo"]);
    expect(Object.fromEntries(READINESS_STATES.map((s) => [s, readinessSection(s)]))).toEqual({
      todo: "decision",
      api: "waiting",
      later: "last",
      optional: "optional",
      ok: "done",
      info: "done",
      na: "done",
    });
    // Про копію бази нагадувань немає (рішення власника); без обліку складу, габаритів і Telegram працівників накладні є.
    for (const [group, item] of [["operations", "backup"], ["warehouse", "inventory"], ["products", "dimensions"], ["telegram", "staff"]] as const) {
      expect((READINESS_CHECKS as Record<string, Record<string, readonly string[]>>)[group]![item], `${group}.${item}`).not.toContain("todo");
    }
  });
});

describe("the same rules as the Nova Post request (mapping.ts)", () => {
  const address = (countryCode: string) => ({ countryCode, city: "Test", postalCode: "10178", province: null, address1: "Test 1", address2: null, street: "Test", building: "1" });
  /** Причини, з яких запит на накладну не пішов би до Nova Post (решта полів — достатні чи неважливі для правила). */
  const refusals = (over: { country?: string; hsCode?: string; senderEmail?: string }): string => {
    try {
      buildCreateShipmentBody(
        {
          reference: "OT-1001-1",
          orderNumber: "#1001",
          sender: { name: "Test Sender", company: null, phone: "+380501234567", email: over.senderEmail ?? "shop@example.test", address: address("UA") },
          recipient: { name: "Test Recipient", company: null, phone: "+491511234567", email: "buyer@example.test", address: address(over.country ?? "DE") },
          parcels: [{ packageCode: "box", lengthCm: 30, widthCm: 20, heightCm: 10, actualWeightGrams: 500, volumetricWeightGrams: 1200, chargeableWeightGrams: 1200 }],
          customsItems: [
            { sku: "SKU-1", description: "Test item", hsCode: over.hsCode ?? "6109100010", countryOfOrigin: "UA", quantity: 1, unitValue: { amount: "10.00", currency: "EUR" }, weightGrams: 100, material: "Cotton", merchantProductId: "SKU-1" },
          ],
          customs: { invoiceNumber: "#1001", invoiceDate: "2026-12-28", incoterm: "DAP", exportReason: "sale", invoiceType: "commercial", totalValue: { amount: "10.00", currency: "EUR" } },
          declaredValue: { amount: "10.00", currency: "EUR" },
        } as unknown as CreateShipmentRequest,
        { payerType: "Recipient", payerContractNumber: "", deliveryType: "" },
      );
      return "";
    } catch (e) {
      if (!(e instanceof CarrierError)) throw e;
      return e.details.map((d) => d.message).join("; ");
    }
  };

  it("HS code: 8–10 digits everywhere, exactly 10 for the listed countries only", () => {
    const allowed = Array.from({ length: 12 }, (_, i) => i + 1).filter((n) => !refusals({ hsCode: "6109100010123".slice(0, n) }).includes("HS code"));
    expect([Math.min(...allowed), Math.max(...allowed)]).toEqual([NOVA_POST_MIN_HS_DIGITS, NOVA_POST_MAX_HS_DIGITS]);
    expect(allowed).toHaveLength(NOVA_POST_MAX_HS_DIGITS - NOVA_POST_MIN_HS_DIGITS + 1);
    const tenOnly = [...COUNTRY_CODES].filter((country) => refusals({ country, hsCode: "61091000" }).includes("HS code"));
    expect(new Set(tenOnly)).toEqual(HS_TEN_DIGIT_COUNTRIES);
  });

  it("the sender's e-mail is required", () => {
    expect(refusals({ senderEmail: "" })).toContain("email is required");
    expect(refusals({})).not.toContain("email");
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

  it("server render (uk and en): one short list in sections, links under /demo, no raw translation keys", async () => {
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
      expect(html).toContain('data-testid="readiness-summary"');
      const data = context.loaderData["demo-settings"] as { readiness: LaunchReadiness };
      const sections = [...html.matchAll(/data-readiness-section="(\w+)"/g)].map((x) => x[1]!);
      // Порядок сталий, порожніх розділів немає; «Уже готово» й «Потрібна ваша відповідь» — завжди.
      expect(sections).toEqual(READINESS_SECTIONS.filter((x) => ["decision", "done"].includes(x) || data.readiness.items.some((i) => i.state !== "na" && readinessSection(i.state) === x)));
      const sectionHtml = (section: string) => {
        const from = html.indexOf(`data-readiness-section="${section}"`);
        const next = html.indexOf("data-readiness-section=", from + 30);
        return html.slice(from, next === -1 ? undefined : next);
      };
      // Кожен пункт — рівно один раз і у своєму розділі; те, що не стосується демо, — одним реченням.
      for (const i of data.readiness.items) {
        const key = `data-readiness="${i.group}.${i.item}"`;
        expect(html.split(key).length - 1, key).toBe(i.state === "na" ? 0 : 1);
        if (i.state !== "na") expect(sectionHtml(readinessSection(i.state)), key).toContain(key);
      }
      // Необов'язкове й готове — згорнуто; потрібне — ні.
      expect(sectionHtml("done")).toMatch(/<details[^>]*>/);
      expect(sectionHtml("done")).not.toMatch(/<details[^>]* open/);
      expect(sectionHtml("optional")).not.toMatch(/<details[^>]* open/);
      expect(sectionHtml("done")).toContain(DICTIONARIES[locale]["readiness.group.telegram"]!);
      // Посилання «Відкрити» — лише там, де є що зробити, і завжди під /demo.
      expect(sectionHtml("optional")).toMatch(/href="\/demo\/[a-z]/);
      expect(html).not.toMatch(/href="(settings|warehouse|products|telegram|shopify|staff|orders)/);
      expect(html).not.toMatch(/\b(readiness|settings|productAnswers|autoconfig)\.[a-zA-Z]+\.[a-zA-Z]+/);
      expect(html).not.toMatch(/\{[a-zA-Z]+\}/);
    }
  });

  it("demo: Shopify and real waybill creation are 'not in demo'; counts add up; every item has a known state", async () => {
    const r = await loadChecked(requestCtx(env));
    for (const item of Object.keys(READINESS_CHECKS.shopify)) expect(find(r, `shopify.${item}`).state).toBe("na");
    expect(find(r, "carrier.shipments").state).toBe("na");
    const { values } = await loadSettings(env.handle.db);
    expect(find(r, "customs.terms")).toMatchObject({ state: "info", params: { reason: values.customs.incoterm === "DAP" ? "dap" : "pending" } });
    for (const i of r.items) {
      expect((READINESS_CHECKS as Record<string, Record<string, readonly string[]>>)[i.group]?.[i.item]).toContain(i.state);
    }
    expect(Object.values(r.counts).reduce((a, b) => a + b, 0)).toBe(r.items.length);
  });

  it("boxes: at least one with inner dimensions is needed; the weight of the empty box is optional", async () => {
    const db = env.handle.db;
    const boxes = await db
      .select()
      .from(packagingMaterials)
      .where(inArray(packagingMaterials.kind, [...BOX_KINDS]));
    expect(boxes.length).toBeGreaterThan(1);
    const backup = boxes.map((b) => ({ id: b.id, tare: b.tareWeightGrams, l: b.innerLengthMm, w: b.innerWidthMm, h: b.innerHeightMm, active: b.active }));
    const setRules = async (rules: Partial<BoxRules>) => {
      const { values, versions } = await loadSettings(db);
      const r = await updateSetting(db, OWNER, "warehouse", { ...values.warehouse, boxRules: { ...values.warehouse.boxRules, ...rules } }, versions.warehouse);
      expect(r.ok).toBe(true);
    };
    try {
      await setRules({ bar: boxes[0]!.code });
      for (const b of boxes) {
        await db
          .update(packagingMaterials)
          .set({ tareWeightGrams: 120, innerLengthMm: 300, innerWidthMm: 200, innerHeightMm: 100, active: true })
          .where(eq(packagingMaterials.id, b.id));
      }
      expect(find(await loadChecked(requestCtx(env)), "packaging.boxes")).toMatchObject({ state: "ok", params: { total: boxes.length } });
      // Розмірів немає в однієї коробки: решти досить, застосунок лише не пропонує її сам.
      await db.update(packagingMaterials).set({ innerLengthMm: null }).where(eq(packagingMaterials.id, boxes[1]!.id));
      expect(find(await loadChecked(requestCtx(env)), "packaging.boxes")).toMatchObject({ state: "optional", params: { reason: "size", total: boxes.length, complete: boxes.length - 1 } });
      // Правила «яка коробка для якого замовлення»: без основного — обирати вручну; Mystery Box — лише коли він продається.
      await setRules({ bar: "" });
      expect(find(await loadChecked(requestCtx(env)), "packaging.boxes")).toMatchObject({ state: "optional", params: { reason: "rule" } });
      await setRules({ bar: boxes[0]!.code });
      const [mystery] = await db.insert(products).values({ title: "ONE TUNNE — Winter Mystery Box Plus", status: "ACTIVE" }).returning();
      expect(find(await loadChecked(requestCtx(env)), "packaging.boxes")).toMatchObject({ state: "optional", params: { reason: "mystery" } });
      await db.delete(products).where(eq(products.id, mystery!.id));
      // Жодної коробки з розмірами — у накладну нема чого записати.
      await db.update(packagingMaterials).set({ innerHeightMm: null }).where(inArray(packagingMaterials.id, boxes.map((b) => b.id)));
      expect(find(await loadChecked(requestCtx(env)), "packaging.boxes")).toMatchObject({ state: "todo", params: { complete: 0 } });
    } finally {
      for (const b of backup) {
        await db
          .update(packagingMaterials)
          .set({ tareWeightGrams: b.tare, innerLengthMm: b.l, innerWidthMm: b.w, innerHeightMm: b.h, active: b.active })
          .where(eq(packagingMaterials.id, b.id));
      }
    }
  });

  it("products: missing customs data per field; HS code length; weight alone and dimensions are optional; active variants only", async () => {
    const db = env.handle.db;
    // Канада й Молдова вимагають 10 цифр HS-коду — окремий випадок нижче.
    await db.update(orders).set({ shipCountryCode: "DE" }).where(inArray(orders.shipCountryCode, [...HS_TEN_DIGIT_COUNTRIES]));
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
    /** Скільки варіантів показав би перелік «Без митних даних» сторінки «Товари» (те саме правило, та сама межа). */
    const onProductsPage = async () => {
      const [row] = await db
        .select({ n: count() })
        .from(productVariants)
        .innerJoin(products, eq(products.id, productVariants.productId))
        .where(and(missingCustomsCondition([]), sql`coalesce(${products.status}, 'ACTIVE') = 'ACTIVE'`, isNull(productVariants.removedAt)));
      return Number(row!.n);
    };
    let r = await loadChecked(requestCtx(env));
    expect(find(r, "products.customs")).toMatchObject({ state: "ok", params: { total: variants.length } });
    expect(find(r, "products.hsLength")).toMatchObject({ state: "ok", params: { withHs: variants.length, total: variants.length } });
    expect(await onProductsPage()).toBe(0);

    // Жодного HS-коду: питання одне («Дані товарів для митниці»), рядка про довжину кодів немає — ні «готово», ні завдання.
    await db.update(productVariants).set({ hsCode: null }).where(inArray(productVariants.id, variants.map((v) => v.id)));
    r = await loadChecked(requestCtx(env));
    expect(r.items.some((i) => i.item === "hsLength")).toBe(false);
    expect(find(r, "products.customs")).toMatchObject({ state: "todo", params: { count: variants.length, lacking: `hsCode:${variants.length}` }, notes: [] });
    await db.update(productVariants).set({ hsCode: "61091000" }).where(inArray(productVariants.id, variants.map((v) => v.id)));

    // Бракує лише ваги — «за бажанням»; разом з обов'язковим полем — примітка, що вага не обов'язкова.
    await db.update(productVariants).set({ weightGrams: null }).where(eq(productVariants.id, variants[1]!.id));
    expect(find(await loadChecked(requestCtx(env)), "products.customs")).toMatchObject({ state: "optional", params: { count: 1, total: variants.length } });
    expect(await onProductsPage()).toBe(1);
    await db.update(productVariants).set({ material: " " }).where(eq(productVariants.id, variants[1]!.id));
    const asked = find(await loadChecked(requestCtx(env)), "products.customs");
    expect(asked).toMatchObject({ state: "todo", params: { count: 1, lacking: "material:1,weightGrams:1" }, notes: ["weight"] });
    expect(readinessText(makeT("uk"), "uk", asked)).toContain("матеріал — 1, вага — 1");
    await db.update(productVariants).set({ weightGrams: 200, material: "Cotton" }).where(eq(productVariants.id, variants[1]!.id));

    // Замовлення до Канади: 8 цифр уже мало; із 10-значним кодом — готово. Для решти країн вистачає восьми.
    const [toCanada] = await db.select({ id: orders.id, code: orders.shipCountryCode, placedAt: orders.placedAt }).from(orders).where(eq(orders.shopifyTest, false)).limit(1);
    await db.update(orders).set({ shipCountryCode: "ca", placedAt: new Date(Date.now() - 86_400_000) }).where(eq(orders.id, toCanada!.id));
    const ten = find(await loadChecked(requestCtx(env)), "products.hsLength");
    expect(ten).toMatchObject({ state: "todo", params: { reason: "ten", ten: variants.length, orders: 1, countries: "CA" } });
    expect(readinessText(makeT("uk"), "uk", ten)).toContain("Канада");
    // Закороткий для всіх код — головне; про 10 цифр для Канади — додатковим реченням.
    await db.update(productVariants).set({ hsCode: "610910" }).where(eq(productVariants.id, variants[0]!.id));
    expect(find(await loadChecked(requestCtx(env)), "products.hsLength")).toMatchObject({ state: "todo", params: { reason: "length", count: 1, ten: variants.length - 1 }, notes: ["ten"] });
    await db.update(productVariants).set({ hsCode: "6109100010" }).where(inArray(productVariants.id, variants.map((v) => v.id)));
    expect(find(await loadChecked(requestCtx(env)), "products.hsLength").state).toBe("ok");
    await db.update(productVariants).set({ hsCode: "61091000" }).where(inArray(productVariants.id, variants.map((v) => v.id)));
    await db.update(orders).set({ shipCountryCode: toCanada!.code, placedAt: toCanada!.placedAt }).where(eq(orders.id, toCanada!.id));

    await db.update(productVariants).set({ hsCode: "610910" }).where(eq(productVariants.id, variants[0]!.id));
    await db.update(productVariants).set({ customsDescription: null }).where(eq(productVariants.id, variants[1]!.id));
    // Перевизначення в застосунку має пріоритет над Shopify: 10 цифр → не коротший.
    await db
      .update(productVariants)
      .set({ hsCode: "6109", customsOverrides: { hsCode: "6109100000" } })
      .where(eq(productVariants.id, variants[2]!.id));
    r = await loadChecked(requestCtx(env));
    expect(find(r, "products.hsLength")).toMatchObject({ state: "todo", params: { reason: "length", count: 1 }, notes: [] });
    expect(find(r, "products.customs")).toMatchObject({ state: "todo", params: { count: 1, total: variants.length, lacking: "customsDescription:1" } });
    expect(find(r, "products.customs").href).toBe("products?missing=1");
    expect(await onProductsPage()).toBe(1);

    // Матеріал — теж обов'язковий (без нього Nova Post підставила б власне значення); перевизначення застосунку достатньо.
    const before = Number(find(r, "products.customs").params.count);
    await db.update(productVariants).set({ material: null }).where(eq(productVariants.id, variants[0]!.id));
    r = await loadChecked(requestCtx(env));
    expect(find(r, "products.customs").params.count).toBe(before + 1);
    await db.update(productVariants).set({ customsOverrides: { material: "Steel" } }).where(eq(productVariants.id, variants[0]!.id));
    r = await loadChecked(requestCtx(env));
    expect(find(r, "products.customs").params.count).toBe(before);
    await db.update(productVariants).set({ material: "Cotton", customsOverrides: {} }).where(eq(productVariants.id, variants[0]!.id));

    // Габарити: діє перевизначення застосунку, а не лише Shopify.
    await db.update(productVariants).set({ lengthMm: 440, widthMm: 140, heightMm: 70 }).where(inArray(productVariants.id, variants.map((v) => v.id)));
    await db.update(productVariants).set({ lengthMm: null, widthMm: null, heightMm: null }).where(eq(productVariants.id, variants[0]!.id));
    expect(find(await loadChecked(requestCtx(env)), "products.dimensions")).toMatchObject({ state: "optional", params: { count: 1 } });
    await db.update(productVariants).set({ customsOverrides: { lengthMm: 440, widthMm: 140, heightMm: 70 } }).where(eq(productVariants.id, variants[0]!.id));
    expect(find(await loadChecked(requestCtx(env)), "products.dimensions")).toMatchObject({ state: "ok" });
    await db.update(productVariants).set({ customsOverrides: {} }).where(eq(productVariants.id, variants[0]!.id));

    // Архівний товар Shopify не продається — його варіанти (і їхні пропуски) не рахуються.
    const archivedProduct = variants[1]!.productId;
    const archivedCount = variants.filter((v) => v.productId === archivedProduct).length;
    await db.update(products).set({ status: "ARCHIVED" }).where(eq(products.id, archivedProduct));
    r = await loadChecked(requestCtx(env));
    expect(find(r, "products.customs")).toMatchObject({ state: "ok", params: { total: variants.length - archivedCount } });
    await db.update(products).set({ status: null }).where(eq(products.id, archivedProduct));
  });

  it("material of steel WHEELIE BARs that the app will fill in itself is not a question for the owner", async () => {
    const db = env.handle.db;
    await disableHsRule(db);
    const full = { hsCode: "6109100000", countryOfOrigin: "UA", customsDescription: "Test part", material: "Cotton", weightGrams: 3000, customsOverrides: {} };
    await db.update(productVariants).set(full);
    const [bar] = await db.insert(products).values({ title: "WHEELIE BAR Test", status: "ACTIVE" }).returning();
    const variant = { ...full, productId: bar!.id, price: "100.00", currency: "EUR" };
    const [first, second] = await db.insert(productVariants).values([{ ...variant, title: "Black", sku: "T-1", material: null }, { ...variant, title: "Red", sku: "T-2", material: null }]).returning();
    /** Що перелічує рядок і про що справді питають блоки під ним — одне й те саме. */
    const check = async (expected: Partial<ReadinessItem>, asked: Record<string, number>) => {
      const r = await loadChecked(requestCtx(env));
      expect(find(r, "products.customs")).toMatchObject(expected);
      const groups = await loadProductAnswerGroups(requestCtx(env), null);
      const sum: Record<string, number> = {};
      for (const g of groups) for (const [field, n] of Object.entries(g.missing)) sum[field] = (sum[field] ?? 0) + n;
      expect(sum).toEqual(asked);
      return readinessText(makeT("uk"), "uk", find(r, "products.customs"));
    };
    expect(await check({ state: "info", params: expect.objectContaining({ reason: "auto", auto: 2 }) }, {})).toContain("запише сам");
    // Ще бракує ваги — вона «за бажанням»; HS-коду — питання, але вже без матеріалу.
    await db.update(productVariants).set({ weightGrams: null }).where(eq(productVariants.id, first!.id));
    await check({ state: "optional", notes: ["auto"] }, { weightGrams: 1 });
    await db.update(productVariants).set({ hsCode: null }).where(eq(productVariants.id, first!.id));
    const text = await check({ state: "todo", params: expect.objectContaining({ count: 1, lacking: "hsCode:1,weightGrams:1" }), notes: ["weight", "auto"] }, { hsCode: 1, weightGrams: 1 });
    expect(text).not.toContain("матеріал —");
    // Правило вже записувало матеріал, а власник його очистив — тоді це знову питання.
    await db.update(productVariants).set({ hsCode: "6109100000", weightGrams: 3000 }).where(eq(productVariants.id, first!.id));
    await db.insert(auditLog).values(
      [first!, second!].map((v) => ({ actorType: "system" as const, actorId: "system", action: "product.customs_updated", entityType: "variant", entityId: v.id, details: { via: "material_rule" } })),
    );
    await check({ state: "todo", params: expect.objectContaining({ count: 2, lacking: "material:2" }), notes: [] }, { material: 2 });
    await db.delete(products).where(eq(products.id, bar!.id));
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
    expect(find(r, "customs.manufacturer")).toMatchObject({ state: "todo", notes: ["risk"] });
    expect(Number(find(r, "customs.manufacturer").params.count)).toBeGreaterThanOrEqual(1);
    expect(find(r, "customs.registrationAddress")).toMatchObject({ state: "todo", notes: ["risk"] });
    expect(find(r, "customs.registrationAddress").params.countries).toContain("DE");
    // Без збереженої звірки накладних доказів немає; назви виробників — окремо від параметрів пункту.
    expect(r.evidence).toBeNull();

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

  it("order countries: a country without a rule blocks; adding the rule clears it; shipping switched off is not a task", async () => {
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
    // Доставку вимкнула людина — це її рішення: показуємо, але не просимо «виправити».
    await db.update(countryRules).set({ shippingEnabled: false }).where(eq(countryRules.countryCode, "XK"));
    item = find(await loadChecked(requestCtx(env)), "customs.countries");
    expect(String(item.params.disabled).split(",")).toContain("XK");
    expect(item.state).toBe(item.params.blocked === "" ? "info" : "todo");
    // Код у нижньому регістрі — та сама країна (один рядок, сума замовлень).
    const [second] = await db.select({ id: orders.id }).from(orders).where(sql`${orders.id} <> ${order!.id}`).limit(1);
    await db.update(orders).set({ shipCountryCode: "xk", placedAt: new Date(Date.now() - 86_400_000), shopifyTest: false }).where(eq(orders.id, second!.id));
    item = find(await loadChecked(requestCtx(env)), "customs.countries");
    const parts = String(item.params.countries).split(",");
    expect(parts.filter((p) => p.startsWith("XK:"))).toEqual(["XK:2"]);
    // Для всіх країн замовлень є правила й доставка — готово, назви країн словами.
    await db.update(orders).set({ shipCountryCode: "DE" });
    item = find(await loadChecked(requestCtx(env)), "customs.countries");
    expect(item).toMatchObject({ state: "ok", params: { count: 1 } });
    expect(readinessText(makeT("uk"), "uk", item)).toMatch(/1 країна: Німеччина \(\d+\)\. Правила є для всіх\./);
    await db.delete(countryRules).where(eq(countryRules.countryCode, "XK"));
  });

  it("Nova Post connection: the newest proof decides — a logged check, a read account or a refused key; the payer needs a contract", async () => {
    const db = env.handle.db;
    const ctx = requestCtx(env, { carriers: [fakeNovaPost] });
    let r = await loadChecked(ctx);
    expect(find(r, "carrier.apiKey").state).toBe("ok");
    expect(find(r, "carrier.connection")).toMatchObject({ state: "api", params: { reason: "unknown" } });
    // Кабінет нещодавно прочитано — ключ точно діє; давніше за тиждень — уже не доказ.
    const DAY = 86_400_000;
    const read = new Date(Date.now() - 2 * DAY);
    expect(find(await loadChecked(ctx, savedReview({ checkedAt: read })), "carrier.connection")).toMatchObject({ state: "ok", params: { at: read.toISOString() } });
    expect(find(await loadChecked(ctx, savedReview({ checkedAt: new Date(Date.now() - 8 * DAY) })), "carrier.connection").state).toBe("api");
    // Після читання Nova Post відхилила ключ; тимчасовий збій (503) — ще не відмова за ключем.
    const refused = { at: new Date(Date.now() - DAY).toISOString(), status: 401, error: "unauthorized" };
    expect(find(await loadChecked(ctx, savedReview({ checkedAt: read, failure: refused })), "carrier.connection")).toMatchObject({ state: "todo", params: { reason: "refused", at: refused.at } });
    // Адаптер без HTTP-статусу («auth: …») — та сама відмова ключа.
    const byAuth = { ...refused, status: null, error: "auth: token rejected" };
    expect(find(await loadChecked(ctx, savedReview({ checkedAt: read, failure: byAuth })), "carrier.connection")).toMatchObject({ state: "todo", params: { reason: "refused" } });
    expect(find(await loadChecked(ctx, savedReview({ checkedAt: read, failure: { ...refused, status: 503 } })), "carrier.connection").state).toBe("ok");

    await db.insert(auditLog).values({
      actorType: "user",
      actorId: OWNER.id,
      action: "nova_post.connection_check",
      entityType: "carrier",
      entityId: "nova_post",
      details: { authorized: false },
    });
    expect(find(await loadChecked(ctx), "carrier.connection")).toMatchObject({ state: "api", params: { reason: "failed" } });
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
    expect(find(r, "carrier.payer")).toMatchObject({ state: "todo", params: { reason: "third" } });
    const second = await loadSettings(db);
    await updateSetting(db, OWNER, "novaPost", { ...second.values.novaPost, payerType: "Sender" }, second.versions.novaPost);
    expect(find(await loadChecked(ctx), "carrier.payer")).toMatchObject({ state: "todo", params: { reason: "sender" } });
    // Платить одержувач — договір не потрібен.
    const third = await loadSettings(db);
    await updateSetting(db, OWNER, "novaPost", { ...third.values.novaPost, payerType: "Recipient" }, third.versions.novaPost);
    expect(find(await loadChecked(ctx), "carrier.payer").state).toBe("ok");

    const again = await loadSettings(db);
    await updateSetting(db, OWNER, "novaPost", { ...again.values.novaPost, payerType: "Sender", payerContractNumber: CONTRACT }, again.versions.novaPost);
    // Чужий платник у накладних кабінету — довідка, а не помилка налаштувань; від звірки кількість ваших справ не залежить.
    const compared = await loadChecked(ctx, savedReview({ otherPayer: 12 }));
    expect(find(compared, "carrier.payer")).toMatchObject({ state: "ok", params: { otherPayer: 12, considered: 98 }, notes: ["otherPayer"] });
    r = await loadChecked(ctx);
    expect(find(r, "carrier.payer")).toMatchObject({ state: "ok", notes: [] });
    expect(compared.counts.todo).toBe(r.counts.todo);
    // Номер договору й дані відправника ніколи не потрапляють у перелік.
    const json = JSON.stringify(r);
    expect(json).not.toContain(CONTRACT);
    const shipper = (await loadSettings(db)).values.shipper;
    for (const v of [shipper.phone, shipper.email, shipper.contactName]) if (v.trim()) expect(json).not.toContain(v);
  });

  it("tracking: off → todo; no answer or nothing found → waiting; only the document → info; parcels found → ok", async () => {
    const db = env.handle.db;
    const ctx = requestCtx(env, { carriers: [fakeNovaPost] });
    const tracking = async () => find(await loadChecked(ctx), "carrier.tracking");
    const at = new Date().toISOString();
    const report = (found: number, movement: boolean) => ({
      working: found > 0 ? [{ format: "99999999999999", source: "test", movement }] : [],
      attempts: [],
      last: { at, requested: 20, found, origin: "check" },
    });
    expect(await tracking()).toMatchObject({ state: "api", params: { reason: "never" } });
    await saveState(env, "state.nova_post_tracking", report(0, false));
    expect(await tracking()).toMatchObject({ state: "api", params: { reason: "not_found", requested: 20, at } });
    await saveState(env, "state.nova_post_tracking", report(18, false));
    expect(await tracking()).toMatchObject({ state: "info", params: { found: 18, requested: 20 } });
    await saveState(env, "state.nova_post_tracking", report(18, true));
    expect(await tracking()).toMatchObject({ state: "ok", params: { found: 18, requested: 20 } });

    const { values, versions } = await loadSettings(db);
    await updateSetting(db, OWNER, "tracking", { ...values.tracking, enabled: false }, versions.tracking);
    expect((await tracking()).state).toBe("todo");
    const now = await loadSettings(db);
    await updateSetting(db, OWNER, "tracking", { ...now.values.tracking, enabled: true }, now.versions.tracking);
  });

  it("customs duty: DAP → the buyer; DDP → by the Nova Post directory, with countries in words", async () => {
    const db = env.handle.db;
    const terms = async () => find(await loadChecked(requestCtx(env)), "customs.terms");
    const setIncoterm = async (incoterm: "DAP" | "DDP") => {
      const { values, versions } = await loadSettings(db);
      expect((await updateSetting(db, OWNER, "customs", { ...values.customs, incoterm }, versions.customs)).ok).toBe(true);
    };
    await setIncoterm("DAP");
    expect(await terms()).toMatchObject({ state: "info", params: { reason: "dap" }, notes: ["invoice"] });
    await setIncoterm("DDP");
    expect(await terms()).toMatchObject({ params: { reason: "pending" }, notes: ["invoice"] });

    const at = new Date().toISOString();
    await saveState(env, "state.nova_post_customs_fees", {
      endpoint: "ua",
      countries: {
        DE: { status: "ok", active: true, min: "0.00", max: "10000.00", at },
        FR: { status: "ok", active: true, min: "0.00", max: null, at },
        PL: { status: "ok", active: false, min: null, max: null, at },
        // Країна відправника в перелік не потрапляє.
        UA: { status: "ok", active: true, min: null, max: null, at },
      },
    });
    const item = await terms();
    expect(item).toMatchObject({ state: "info", params: { reason: "ddp", senderCount: 2, recipientCount: 1, recipient: "PL" }, notes: ["sender", "recipient", "unknown", "limit", "invoice"] });
    expect(String(item.params.sender).split(",").sort()).toEqual(["DE", "FR"]);
    const uk = readinessText(makeT("uk"), "uk", item);
    expect(uk).toContain("Може платити лише покупець (1): Польща.");
    expect(uk).toContain("та ще ");
    expect(readinessText(makeT("en"), "en", item)).toContain("Only the buyer can pay (1): Poland.");
  });

  it("the saved review gives evidence for the owner's two statements — apart from the texts and the home page", async () => {
    const r = await loadChecked(requestCtx(env), savedReview());
    expect(r.evidence).toEqual({
      producers: [{ value: "ФОП Тест", n: 80 }, { value: "Test Factory", n: 3 }],
      lines: 83,
      // Лише країни, які вимагають адресу реєстрації.
      registrationCountries: [{ value: "DE", n: 20 }, { value: "FR", n: 3 }],
    });
    expect(JSON.stringify(r.items)).not.toContain("ФОП Тест");
  });

  it("operations: backup, owner Telegram link and monitoring follow the database", async () => {
    const db = env.handle.db;
    let r = await loadChecked(requestCtx(env));
    expect(find(r, "operations.backup")).toMatchObject({ state: "optional", params: { reason: "never" } });
    expect(find(r, "telegram.owner").state).toBe("todo");
    expect(find(r, "operations.monitoring").state).toBe("ok");

    await db.insert(auditLog).values({ actorType: "user", actorId: OWNER.id, action: "backup.downloaded", entityType: "backup", details: {} });
    await db.insert(messengerLinks).values({ channel: "telegram", actorId: "demo-owner", actorRole: "owner", address: "sim-readiness-owner" });
    const { values, versions } = await loadSettings(db);
    await updateSetting(db, OWNER, "monitoring", { ...values.monitoring, enabled: false }, versions.monitoring);
    r = await loadChecked(requestCtx(env));
    expect(find(r, "operations.backup").state).toBe("ok");
    expect(find(r, "telegram.owner").state).toBe("ok");
    // Вимкнений контроль накладним не заважає — власника про нього не «питають».
    expect(find(r, "operations.monitoring").state).toBe("optional");
    // Стара копія — теж лише «за бажанням».
    await db.update(auditLog).set({ createdAt: new Date(Date.now() - 30 * 86_400_000) }).where(eq(auditLog.action, "backup.downloaded"));
    expect(find(await loadChecked(requestCtx(env)), "operations.backup")).toMatchObject({ state: "optional", params: { reason: "stale" } });
  });

  it("stock tracking is optional: all items open → ok, some not → how many are left", async () => {
    const db = env.handle.db;
    // Позиції, яких не відкрито, Shopify у демо не веде — лишаються тільки відкриті.
    await db
      .update(productVariants)
      .set({ inventoryAvailable: null })
      .where(sql`not exists (select 1 from stock_items si join inventory_balances b on b.stock_item_id = si.id where si.variant_id = ${productVariants.id} and b.opened_at is not null)`);
    const all = find(await loadChecked(requestCtx(env)), "warehouse.inventory");
    expect(all.state).toBe("ok");
    const opened = Number(all.params.opened);
    expect(opened).toBeGreaterThan(1);
    const [one] = await db.select().from(inventoryBalances).where(sql`${inventoryBalances.openedAt} is not null and ${inventoryBalances.stockItemId} in (select id from stock_items where variant_id is not null)`).limit(1);
    await db.update(inventoryBalances).set({ openedAt: null, openingSnapshotAt: null }).where(eq(inventoryBalances.stockItemId, one!.stockItemId));
    expect(find(await loadChecked(requestCtx(env)), "warehouse.inventory")).toMatchObject({ state: "optional", params: { reason: "partial", count: 1, opened: opened - 1 } });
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
    const { counts } = await loadLaunchReadiness(requestCtx(env, { mode: "production", carriers: [], sessionShop: SHOP }));
    expect(counts.todo).toBeGreaterThan(0);
    // Лише власні відповіді власника: чого чекаємо від Nova Post, на головній не рахується.
    expect(owner.readinessReminder).toEqual({ todo: counts.todo });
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
    // Порожня база: замовлень немає — заяви для митниці поки не потрібні, товарів немає — питань про них теж.
    expect(find(r, "customs.manufacturer").state).toBe("info");
    expect(find(r, "customs.registrationAddress").state).toBe("info");
    expect(find(r, "customs.countries")).toMatchObject({ state: "info", params: { reason: "none" } });
    expect(find(r, "products.customs").state).toBe("info");
    // Без ключа Nova Post email відправника не вимагається.
    expect(String(find(r, "sender.fields").params.fields).split(",")).not.toContain("email");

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

  it("with a Nova Post key: the sender's e-mail and branch are needed; protection from duplicates follows the last read of the account", async () => {
    const ctx = requestCtx(env, { mode: "production", carriers: [fakeNovaPost], sessionShop: SHOP });
    let r = await loadChecked(ctx);
    expect(String(find(r, "sender.fields").params.fields).split(",")).toContain("email");
    // Форма «Дані відправника» й лічильник вкладки рахують ті самі поля.
    m.ctx = ctx;
    const page = await import("~/pages/settings");
    const form = await page.loader({ request: new Request("http://localhost/app/settings?tab=sender"), params: {}, context: {} } as never);
    expect(form.shipper.missing.join(",")).toBe(find(r, "sender.fields").params.fields);
    expect(form.options.requiredShipperFields).toEqual(expect.arrayContaining(form.shipper.missing));
    expect(find(r, "sender.division").state).toBe("todo");
    expect(find(r, "carrier.shipments").state).toBe("later");
    // Номер відділення у форматі Nova Post, уписаний вручну, теж підходить.
    const { values, versions } = await loadSettings(env.handle.db);
    expect((await updateSetting(env.handle.db, OWNER, "shipper", { ...values.shipper, carrierBranch: "32521/1" }, versions.shipper)).ok).toBe(true);
    expect(find(await loadChecked(ctx), "sender.division")).toMatchObject({ state: "ok", params: { number: "32521/1" } });

    const duplicates = async (hoursAgo: number) => {
      const state: CabinetState = { readAt: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(), complete: true, coveredSince: null, matches: [], deleted: [] };
      await saveCabinetState(ctx, state);
      return find(await loadChecked(ctx), "carrier.duplicates");
    };
    expect(find(r, "carrier.duplicates")).toMatchObject({ state: "api", params: { reason: "never" } });
    expect((await duplicates(1)).state).toBe("ok");
    expect(await duplicates(27)).toMatchObject({ state: "api", params: { reason: "stale" } });

    // Створення ввімкнено — останній крок зроблено.
    const live: CarrierAdapter = { ...fakeNovaPost, capabilities: { ...CAPS, createShipment: true } };
    r = await loadChecked(requestCtx(env, { mode: "production", carriers: [live], sessionShop: SHOP }));
    expect(find(r, "carrier.shipments").state).toBe("ok");
  });

  it("Shopify: sync failures, customer addresses, tracking numbers switched off", async () => {
    const db = env.handle.db;
    const ctx = requestCtx(env, { mode: "production", carriers: [], sessionShop: SHOP });
    await db
      .update(shopInstallations)
      .set({ scopes: "write_orders,read_all_orders,read_products,read_inventory,write_merchant_managed_fulfillment_orders", webhooksConfigKey: "older" })
      .where(eq(shopInstallations.shop, SHOP));
    const [dead] = await db.insert(jobs).values({ type: "shopify.sync_order", status: "dead" }).returning({ id: jobs.id });
    const { values, versions } = await loadSettings(db);
    await updateSetting(db, OWNER, "tracking", { ...values.tracking, pushToShopify: false }, versions.tracking);
    await db.insert(orders).values([1, 2, 3].map((n) => ({ source: "shopify" as const, orderNumber: `#100${n}`, currency: "EUR", subtotal: "10.00", total: "10.00", placedAt: new Date() })));
    let r = await loadChecked(ctx);
    expect(find(r, "shopify.scopes").state).toBe("ok");
    expect(find(r, "shopify.webhooks").state).toBe("todo");
    expect(find(r, "shopify.sync")).toMatchObject({ state: "todo", params: { count: 1 } });
    expect(find(r, "shopify.trackingPush").state).toBe("info");
    // Три замовлення й жодної адреси — Shopify не передає дані покупців.
    expect(find(r, "shopify.customerData")).toMatchObject({ state: "todo", params: { count: 3 } });

    await db.delete(jobs).where(eq(jobs.id, dead!.id));
    await db.update(orders).set({ shipAddress1: "Test 1" }).where(eq(orders.orderNumber, "#1001"));
    r = await loadChecked(ctx);
    expect(find(r, "shopify.sync").state).toBe("ok");
    expect(find(r, "shopify.customerData")).toMatchObject({ state: "ok", params: { count: 3, withAddress: 1 } });
  });

  it("Telegram: token, connection and the switch; staff links are optional; paused automation is said aloud", async () => {
    const db = env.handle.db;
    const ctx = requestCtx(env, { mode: "production", carriers: [], sessionShop: SHOP });
    process.env.TELEGRAM_BOT_TOKEN = "123456:not-a-real-token";
    resetEnvCache();
    try {
      let r = await loadChecked(ctx);
      expect(find(r, "telegram.bot")).toMatchObject({ state: "todo", params: { reason: "not_connected" } });
      expect(find(r, "telegram.staff").state).toBe("info");
      expect(find(r, "operations.automation").notes).toEqual([]);

      await db.insert(messengerChannelState).values({ channel: "telegram", botUsername: "readiness_test_bot", webhookUrl: "https://example.test/telegram/webhook", connectedAt: new Date() });
      await db.insert(staffMembers).values({ displayName: "Test Staff", role: "staff" });
      const { values, versions } = await loadSettings(db);
      await updateSetting(db, OWNER, "automation", { ...values.automation, globalPause: true }, versions.automation);
      r = await loadChecked(ctx);
      expect(find(r, "telegram.bot")).toMatchObject({ state: "ok", params: { bot: "@readiness_test_bot" } });
      expect(find(r, "telegram.staff")).toMatchObject({ state: "optional", params: { staff: 1 } });
      expect(find(r, "operations.automation")).toMatchObject({ state: "info", notes: ["paused"] });
      expect(JSON.stringify(r)).not.toContain("not-a-real-token");

      await db.insert(messengerLinks).values({ channel: "telegram", actorId: "shopify:42", actorRole: "staff", address: "sim-readiness-staff" });
      const telegram = await loadSettings(db);
      await updateSetting(db, OWNER, "telegram", { ...telegram.values.telegram, enabled: false }, telegram.versions.telegram);
      r = await loadChecked(ctx);
      expect(find(r, "telegram.staff")).toMatchObject({ state: "ok", params: { count: 1 } });
      expect(find(r, "telegram.bot")).toMatchObject({ state: "todo", params: { reason: "disabled" } });
    } finally {
      delete process.env.TELEGRAM_BOT_TOKEN;
      resetEnvCache();
    }
  });
});
