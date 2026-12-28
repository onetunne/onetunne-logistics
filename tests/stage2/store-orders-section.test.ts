/**
 * «Магазин Shopify» → звірка замовлень (components/shopify-store-section.tsx), uk / en: коли застосунок перевіряв
 * замовлення сам, скільки бракувало, що він завантажив, що не вдалося і чому; причини в «Порівняти з Shopify»; дата за
 * замовчуванням. Кожен стан — людський текст, без ключів і незаповнених параметрів.
 */
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { ShopifyStoreSection } from "~/components/shopify-store-section";
import { DEFAULT_SETTINGS, SHOPIFY_DIMENSION_UNITS } from "~/modules/settings/schema";
import type { MissingOrder, OrdersCheck, OrdersCheckStatus } from "~/modules/shopify-sync/completeness.server";
import type { CountComparison, StoreStatus } from "~/modules/shopify-sync/store-binding.server";

const SHOP = "ot-orders.myshopify.com";
type Locale = "uk" | "en";

const check = (over: Partial<OrdersCheck> = {}): OrdersCheck => ({
  at: "2026-12-28T07:00:00.000Z",
  since: "2026-10-20",
  from: "2026-10-19T21:00:00.000Z",
  timeZone: "Europe/Kyiv",
  complete: true,
  shopify: { total: 12, paid: 10, unpaid: 2, cancelled: 0, test: 0 },
  inApp: 10,
  missingCount: 0,
  missing: [],
  beforeImportCount: 0,
  extraCount: 0,
  extra: [],
  behind: 0,
  requeued: 0,
  requeuedNew: 0,
  ...over,
});
const status = (over: Partial<OrdersCheckStatus> = {}): OrdersCheckStatus => ({
  check: check(),
  nextAt: "2026-12-29T07:00:00.000Z",
  imported: 0,
  pending: 0,
  failed: [],
  outstanding: 0,
  recovered: { days: 30, count: 0, names: [] },
  ...over,
});
const store = (over: Partial<StoreStatus> = {}, importState: Record<string, unknown> | null = null): StoreStatus => ({
  sessionShop: SHOP,
  boundShop: SHOP,
  needsSwitch: false,
  switchReason: "none",
  foreignShop: null,
  installations: [
    {
      shop: SHOP,
      installedAt: "2026-10-20T08:00:00.000Z",
      uninstalledAt: null,
      scopes: "read_orders",
      productsSyncedAt: null,
      collectionsSyncedAt: null,
      importState,
      webhooksRegisteredAt: null,
      offlineSession: true,
      offlineExpires: null,
      refreshTokenExpires: null,
    },
  ],
  local: { orders: 10, products: 1, variants: 1, variantsWithDimensions: 0 },
  scopes: { readAllOrders: true, readProducts: true, readOrders: true, readInventory: true },
  jobs: { queued: 0, running: 0, dead: 0 },
  lastWebhookAt: null,
  lastFullSyncAt: null,
  lastSwitch: null,
  lastDimensions: null,
  archives: [],
  ordersCheck: status(),
  importStart: { since: "2026-10-20", chosen: true },
  importFailed: [],
  ...over,
});
const missing = (name: string, reason: MissingOrder["reason"]): MissingOrder => ({
  gid: `gid://shopify/Order/${name.slice(1)}`,
  name,
  createdAt: "2026-12-20T10:00:00Z",
  financialStatus: "paid",
  fulfillmentStatus: null,
  reason,
  error: null,
});
const comparison = (over: Partial<OrdersCheck> = {}): CountComparison => {
  const c = check(over);
  return {
    shop: { name: "Main", domain: SHOP, primaryDomain: null, currency: "EUR" },
    since: c.since,
    shopify: { orders: c.shopify.total, paidOrders: c.shopify.paid, products: 1, variants: 1, precise: true },
    local: { orders: c.inApp, products: 1, variants: 1 },
    check: c,
    importStart: { since: "2026-10-20", chosen: true },
    grantedScopes: null,
  };
};

async function render(locale: Locale, s: StoreStatus, compare?: CountComparison): Promise<string> {
  const section = () =>
    h(ShopifyStoreSection, {
      store: s,
      dimensions: DEFAULT_SETTINGS.warehouse.shopifyDimensions,
      warehouseVersion: 1,
      units: SHOPIFY_DIMENSION_UNITS,
      resultFor: (intent) => (compare && intent === "storeCompare" ? { ok: true, intent, message: "shopifyStore.result.compared", compare } : undefined),
      pendingIntent: null,
    });
  const handler = createStaticHandler([{ id: "root", path: "/", loader: () => ({ locale }), Component: Outlet, children: [{ id: "page", path: "x", Component: section }] }] as never);
  const context = await handler.query(new Request("http://localhost/x"));
  if (context instanceof Response) throw new Error("unexpected response");
  const html = renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context })).replace(/<!-- -->/g, "");
  // Жодного ключа чи незаповненого параметра в жодному стані.
  expect(html).not.toMatch(/shopifyStore\.|shopify\.(import|jobs)\./);
  expect(html).not.toMatch(/\{[a-zA-Z]+\}/);
  return html;
}
/** Поле дати за id: значення за замовчуванням. */
const dateOf = (html: string, id: string) => {
  const input = new RegExp(`<input[^>]*id="${id}"[^>]*>`).exec(html)?.[0] ?? "";
  expect(input, id).toContain('type="date"');
  return /value="([^"]*)"/.exec(input)?.[1] ?? null;
};

describe("«Магазин Shopify»: автоматична звірка замовлень", () => {
  it("ще не було: коли буде перша", async () => {
    expect(await render("uk", store({ ordersCheck: status({ check: null, nextAt: null }) }))).toContain("Перша почнеться сама приблизно за 15 хвилин після запуску сервера.");
    expect(await render("uk", store({ ordersCheck: status({ check: null }) }))).toMatch(/ще не було\. Перша — 29\.12\.2026,? 09:00\./);
    expect(await render("en", store({ ordersCheck: status({ check: null, nextAt: null }) }))).toContain("The first one starts by itself about 15 minutes after the server starts.");
  });

  it("усе на місці: коли перевірено, скільки замовлень, наступна звірка", async () => {
    const uk = await render("uk", store());
    expect(uk).toMatch(/Остання автоматична звірка: 28\.12\.2026,? 09:00\. Наступна: 29\.12\.2026,? 09:00\./);
    expect(uk).toContain("Оплачених замовлень з 20.10.2026: у Shopify 10, у застосунку 10.");
    expect(uk).toContain("усі замовлення є");
    expect(uk).not.toMatch(/бракує:|Не вдалося завантажити|сам дозавантажив/);
    expect(await render("en", store())).toContain("all orders are here");
  });

  it("бракувало: скільки, скільки застосунок уже завантажив сам, що чекає, що не вдалося й чому", async () => {
    const ordersCheck = status({
      check: check({ inApp: 4, missingCount: 7, beforeImportCount: 1 }),
      imported: 2,
      pending: 1,
      failed: [
        { name: "#1003", error: "Shopify request failed (502)" },
        { name: "#1004", error: "Shopify request failed (502)" },
      ],
      outstanding: 4,
      recovered: { days: 30, count: 12, names: ["#1001", "#1002"] },
    });
    const uk = await render("uk", store({ ordersCheck }));
    // Уже завантажене враховано: у застосунку 4 + 2.
    expect(uk).toContain("у Shopify 10, у застосунку 6.");
    expect(uk).toContain("бракує: 4");
    expect(uk).not.toContain("усі замовлення є");
    expect(uk).toContain("Під час звірки бракувало 6: застосунок уже сам завантажив 2, чекають у черзі 1.");
    expect(uk).toContain("Не вдалося завантажити: #1003, #1004. Застосунок спробує ще раз під час наступної звірки.");
    expect(uk).toContain("Технічна причина: Shopify request failed (502)<");
    expect(uk).toContain("Ще 1 застосунок завантажить під час наступної звірки.");
    expect(uk).toContain("За останні 30 днів застосунок сам дозавантажив замовлень: 12 (#1001, #1002 (+10)).");
    const en = await render("en", store({ ordersCheck }));
    expect(en).toContain("Could not load: #1003, #1004.");
    expect(en).toContain("Orders the app loaded by itself in the last 30 days: 12");
  });

  it("усе пропущене вже завантажується — без тривоги", async () => {
    const html = await render("uk", store({ ordersCheck: status({ check: check({ inApp: 8, missingCount: 2 }), pending: 2, outstanding: 2 }) }));
    expect(html).toContain("завантажується: 2");
    expect(html).not.toContain("бракує:");
  });

  it("видалені в Shopify — для довідки; занадто багато замовлень — чесно скільки перевірено", async () => {
    const html = await render("uk", store({ ordersCheck: status({ check: check({ complete: false, extraCount: 3, extra: ["#0900"], shopify: { total: 5000, paid: 10, unpaid: 0, cancelled: 0, test: 0 } }) }) }));
    expect(html).toContain("Є в застосунку, але вже немає в Shopify: #0900 (+2). У застосунку нічого не видалено.");
    expect(html).toContain("звірено 5000 найновіших");
    // Не все прочитано — отже, «усі замовлення є» стверджувати не можна.
    expect(html).not.toContain("усі замовлення є");
  });

  it("обірваний імпорт і замовлення, які він не завантажив", async () => {
    const state = { status: "failed", since: "2026-10-20", imported: 5, updated: 1, skipped: 2, updatedAt: "2026-12-27T08:00:00.000Z" };
    const uk = await render("uk", store({ importFailed: ["#1007", "#1008"] }, state));
    expect(uk).toMatch(/не завершено, з 20\.10\.2026: нових 5, оновлено 1, неоплачених не завантажено 2/);
    expect(uk).toContain("Імпорт обірвався. Решту замовлень завантажить автоматична звірка.");
    expect(uk).toContain("Імпорт не зміг завантажити: #1007, #1008. Це зробить автоматична звірка.");
    const en = await render("en", store({ importFailed: ["#1007"] }, state));
    expect(en).toContain("not finished, since");
    expect(en).toContain("The import could not load: #1007.");
    const done = await render("uk", store({}, { ...state, status: "done" }));
    expect(done).not.toMatch(/Імпорт обірвався|Імпорт не зміг/);
  });
});

describe("«Порівняти з Shopify»", () => {
  it("дата за замовчуванням — початок імпорту; для повної синхронізації — лише коли її вибрав власник", async () => {
    const chosen = await render("uk", store());
    expect(dateOf(chosen, "store-compare-since")).toBe("2026-10-20");
    expect(dateOf(chosen, "store-sync-since")).toBe("2026-10-20");
    const installedOnly = await render("uk", store({ importStart: { since: "2026-10-20", chosen: false } }));
    expect(dateOf(installedOnly, "store-compare-since")).toBe("2026-10-20");
    expect(dateOf(installedOnly, "store-sync-since")).toBeNull();
  });

  it("усе збігається — без зайвих попереджень", async () => {
    const html = await render("uk", store(), comparison());
    expect(html).toContain("Оплачені замовлення з 20.10.2026");
    expect(html.match(/збігається/g)).toHaveLength(3);
    expect(html).not.toContain("Бракує в застосунку");
    expect(html).toContain("Усього замовлень у Shopify за цей період: 12, із них неоплачених: 2");
  });

  it("бракує: номери за причинами, що далі, і скільки оформлено до початку імпорту", async () => {
    const compare = comparison({
      inApp: 4,
      missingCount: 6,
      beforeImportCount: 1,
      missing: [missing("#1003", "failed"), missing("#1005", "was_unpaid"), missing("#1001", "never_received"), missing("#1002", "never_received"), missing("#1006", "queued")],
    });
    const uk = await render("uk", store(), compare);
    expect(uk).toContain("різниця -6");
    expect(uk).toContain("Бракує в застосунку: 5");
    expect(uk).toContain("#1003 — завантажити не вдалося");
    expect(uk).toContain("#1005 — без оплати, коли застосунок читав замовлення востаннє");
    expect(uk).toContain("#1001, #1002 — без повідомлення від Shopify");
    expect(uk).toContain("#1006 — завантаження вже в черзі");
    expect(uk).toContain("Застосунок уже завантажує пропущене сам.");
    expect(uk).toContain("Ще 1 оформлено до 20.10.2026, тобто до початку імпорту");
    const en = await render("en", store(), compare);
    expect(en).toContain("Missing in the app: 5");
    expect(en).toContain("#1001, #1002 — no notice came from Shopify");
  });
});
