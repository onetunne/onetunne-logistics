/**
 * Етап 6, крок S4b (F2): «Фінанси → Налаштування» — тестові замовлення й синхронізація з Shopify (docs/stage6-design.md
 * §2.5, §16.3–§16.4):
 * - збереження зміни «Враховувати тестові замовлення» одразу перераховує тестові замовлення (resyncTestOrders WP4):
 *   увімкнено — записи проведено, вимкнено — сторно (F2), знову увімкнено — нове покоління ключа (`:g2`); банер із кількістю;
 * - збій перерахунку після збереження: налаштування збережено, банер-попередження з причиною й кнопкою повтору; повтор
 *   «Перерахувати тестові замовлення» доводить записи до бажаного стану без задвоєння;
 * - картка стану синхронізації (лише лічильники й дати) і «Перечитати фінанси з Shopify»: demo / not_installed / queued /
 *   already_queued; без read_all_orders — «Недоступно: потрібен дозвіл Shopify read_all_orders»;
 * - працівник і підроблений працівник (роль staff + фінансові дозволи) — 403 на loader і кожну дію, нічого не записано;
 * - тексти uk/en без сирих ключів.
 * Записи журналу — лише через справжні сервіси (GoldenOrder → syncOrderFinance), без ручних рядків finance_entries.
 * Дані вигадані. PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { and, eq, inArray } from "drizzle-orm";
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ShellData } from "~/components/shell-types";
import { auditLog, financeEntries, jobs, orderShopifyFinance, shopInstallations } from "~/db/schema";
import type { Actor } from "~/domain/permissions";
import { DICTIONARIES } from "~/i18n";
import { DomainError } from "~/lib/errors";
import { formatMonthYear } from "~/lib/format";
import { FINANCE_JOB } from "~/modules/finance/jobs";
import { getFinanceSettings } from "~/modules/finance/core/settings.server";
import type { FinanceSettings } from "~/modules/settings/schema";
import type { RequestContext } from "~/server/types";
import * as G from "../reference/golden";
import { OWNER, STAFF } from "../../helpers";
import { renderPage, type PageModuleLike } from "../analytics/render";
import { GoldenOrder, openGoldenEnv, prodCtx, type GoldenEnv } from "../order-finance/golden-helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null, failResync: null as Error | null, resyncCalls: 0 }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));
// Справжній resyncTestOrders; m.failResync — імітація збою перерахунку (після збереження налаштувань).
vi.mock("~/modules/order-finance/actions.server", async (importOriginal) => {
  const real = await importOriginal<typeof import("~/modules/order-finance/actions.server")>();
  return {
    ...real,
    resyncTestOrders: async (ctx: Parameters<typeof real.resyncTestOrders>[0]) => {
      m.resyncCalls++;
      if (m.failResync) throw m.failResync;
      return real.resyncTestOrders(ctx);
    },
  };
});

const FORGED: Actor = { ...STAFF, id: "forged-settings", permissions: new Set([...STAFF.permissions, "finance.view", "finance.manage"]) };
const NOW = "2026-10-10T10:00:00Z";
const SHOP = "ot-finance-settings.myshopify.com";
const URL_ = "http://localhost/demo/finance/settings";
const PNL = ["sales_product", "sales_shipping", "cogs", "payment_fees", "partner_commission"];
const CYRILLIC = /[А-Яа-яІіЇїЄєҐґ]/;

type ActionData = { ok: boolean; tone?: string; message?: string; error?: string; params?: Record<string, string | number>; extra?: string[] };
type SettingsPage = Omit<PageModuleLike, "action"> & { action: (a: never) => Promise<ActionData> };
let env: GoldenEnv;
let page: SettingsPage;

beforeAll(async () => {
  env = await openGoldenEnv(G.G1_RATES);
  page = (await import("~/pages/finance-settings")) as unknown as SettingsPage;
}, 120_000);
afterAll(async () => {
  await env?.close();
});

function use(actor: Actor = OWNER, opts: { mode?: "demo" | "production"; locale?: "uk" | "en" } = {}) {
  const base = opts.mode === "demo" ? env.ctx(actor, NOW) : prodCtx(env, NOW, actor);
  m.ctx = { ...base, basePath: "/demo", locale: opts.locale ?? "uk" } as RequestContext;
}
const post = (fields: Array<[string, string]>) => {
  const body = new FormData();
  for (const [k, v] of fields) body.append(k, v);
  return { request: new Request(URL_, { method: "POST", body }), params: {}, context: {} } as never;
};
const status = async (p: unknown) => {
  try {
    await p;
    return 200;
  } catch (e) {
    if (e instanceof Response) return e.status;
    throw e;
  }
};
const visible = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&[a-z]+;|&#\d+;/g, " ")
    .replace(/\s+/g, " ");
const tr = (locale: "uk" | "en", key: string) => DICTIONARIES[locale][key]!;
/** Текст перекладу до першого параметра {…} (для перевірки в HTML). */
const head = (locale: "uk" | "en", key: string) => tr(locale, key).split("{")[0]!.trim();

/** Повна форма налаштувань, як її надсилає сторінка (прапорці — лише коли увімкнено). */
function settingsForm(s: FinanceSettings, version: number, patch: Array<[string, string]> = [], drop: string[] = []): Array<[string, string]> {
  const f: Array<[string, string]> = [
    ["intent", "save"],
    ["expectedVersion", String(version)],
    ["reportingCurrency", s.reportingCurrency],
    ["valuationCurrency", s.valuationCurrency],
    ...s.displayCurrencies.map((c): [string, string] => ["displayCurrencies", c]),
    ["displayCurrenciesExtra", ""],
    ["fx.fallbackDays", String(s.fx.fallbackDays)],
    ["fx.rateDatePolicy", s.fx.rateDatePolicy],
    ["shippingVariance.percent", String(s.shippingVariance.percent)],
    ["shippingVariance.minAmount", s.shippingVariance.minAmount],
    ["shippingVariance.currency", s.shippingVariance.currency],
    ["shippingVariance.weightPercent", String(s.shippingVariance.weightPercent)],
    ["shippingVariance.weightMinGrams", String(s.shippingVariance.weightMinGrams)],
    ["shippingVariance.lossMinAmount", s.shippingVariance.lossMinAmount],
    ["shippingForecast.historyDays", String(s.shippingForecast.historyDays)],
    ["shippingForecast.minSamples", String(s.shippingForecast.minSamples)],
    ...s.shippingForecast.byCountry.flatMap((r, i): Array<[string, string]> => [
      [`byCountry.${i}.country`, r.country],
      [`byCountry.${i}.amount`, r.amount],
      [`byCountry.${i}.currency`, r.currency],
    ]),
    ["partners.defaultRateBp", String(s.partners.defaultRateBp)],
    ["partners.holdDays", String(s.partners.holdDays)],
    ["reason", "перевірка тестових замовлень"],
  ];
  if (s.fx.nbuEnabled) f.push(["fx.nbuEnabled", "on"]);
  if (s.fx.autoFetch) f.push(["fx.autoFetch", "on"]);
  if (s.vatPayer) f.push(["vatPayer", "on"]);
  if (s.includeTestOrders) f.push(["includeTestOrders", "on"]);
  if (s.reports.scheduledSnapshots) f.push(["reports.scheduledSnapshots", "on"]);
  const out = f.filter(([k]) => !drop.includes(k));
  for (const [k, v] of patch) {
    const i = out.findIndex(([key]) => key === k);
    if (i >= 0) out[i] = [k, v];
    else out.push([k, v]);
  }
  return out;
}

/** Форма з перемкнутим «Враховувати тестові замовлення» (поточна версія налаштувань). */
async function toggleTestOrders(on: boolean) {
  const { value, version } = await getFinanceSettings(env.ctx(OWNER, NOW));
  expect(value.includeTestOrders).toBe(!on);
  return on ? settingsForm(value, version, [["includeTestOrders", "on"]]) : settingsForm(value, version, [], ["includeTestOrders"]);
}

/** SSR відповіді на POST (дія → loader → сторінка з банером дії) у демо-оболонці. */
async function renderPost(fields: Array<[string, string]>, actor: Actor, locale: "uk" | "en" = "uk"): Promise<string> {
  const shell: ShellData = {
    mode: "demo",
    basePath: "/demo",
    actor: { id: actor.id, displayName: actor.displayName, role: actor.role, permissions: [...actor.permissions] },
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
          children: [{ id: "page", path: "finance/settings", loader: page.loader, action: page.action, Component: page.default }],
        },
      ],
    },
  ];
  const handler = createStaticHandler(routes as never);
  const body = new FormData();
  for (const [k, v] of fields) body.append(k, v);
  const context = await handler.query(new Request(URL_, { method: "POST", body }));
  if (context instanceof Response) throw new Error(`unexpected response ${context.status}`);
  expect(context.errors).toBeNull();
  return renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context }));
}

/** Базовий ключ і покоління (`<базовий>:g<n>`, без суфікса — 1; app/modules/finance/core/keys.ts). */
function keyGeneration(key: string): { base: string; generation: number } {
  const m2 = /^(.*):g([1-9]\d*)$/.exec(key);
  return m2 ? { base: m2[1]!, generation: Number(m2[2]) } : { base: key, generation: 1 };
}

/** Рядки журналу замовлення в категоріях P&L: усі (з сторно) і діючі (без сторно й не сторновані). */
async function ledger(orderId: string) {
  const rows = await env.db.select().from(financeEntries).where(and(eq(financeEntries.orderId, orderId), inArray(financeEntries.category, PNL)));
  const reversed = new Set(rows.filter((r) => r.reversesEntryId).map((r) => r.reversesEntryId));
  const active = rows.filter((r) => !r.reversesEntryId && !reversed.has(r.id));
  return { rows, reversals: rows.filter((r) => r.reversesEntryId), active };
}

describe("test orders: saving the switch recalculates them (§2.5, F2)", () => {
  let o: GoldenOrder;
  beforeAll(async () => {
    o = await new GoldenOrder(env, { ...G.G2_ORDER, id: "ord-fs-test", test: true }).create();
    await o.advance("2026-10-05T12:00:00Z");
  });

  it("on → entries posted; off → reversed; on again → reposted with a new key generation; the banner shows the count", async () => {
    expect((await o.finance()).state).toBe("excluded");
    expect((await ledger(o.orderId)).rows).toEqual([]);
    use(OWNER);

    // Увімкнено: записи тестового замовлення проведено (собівартість — наступним поколінням ключа після сторно
    // inventory_loss «тестове замовлення», яким вихід зі складу був проведений до увімкнення).
    const on = await page.action(post(await toggleTestOrders(true)));
    expect(on).toMatchObject({ ok: true, message: "financeReports.settings.saved", params: { n: 1, testOrders: 1 } });
    expect(on.tone).toBeUndefined();
    expect(on.extra).toEqual(["financeReports.settings.testOrders.included", "financeReports.settings.testOrders.backfillHint"]);
    expect((await getFinanceSettings(env.ctx(OWNER, NOW))).value.includeTestOrders).toBe(true);
    expect((await o.finance()).state).toBe("recognized");
    const first = await ledger(o.orderId);
    expect(first.active.map((e) => e.category)).toEqual(expect.arrayContaining(["sales_product", "sales_shipping"]));
    expect(first.reversals).toEqual([]);

    // Вимкнено: кожен запис сторновано рівно один раз (ключ `<ключ>:rev`, reverses_entry_id), діючих не лишилося.
    const off = await page.action(post(await toggleTestOrders(false)));
    expect(off).toMatchObject({ ok: true, params: { n: 1, testOrders: 1 }, extra: ["financeReports.settings.testOrders.excluded"] });
    expect((await o.finance()).state).toBe("excluded");
    const second = await ledger(o.orderId);
    expect(second.active).toEqual([]);
    expect(second.reversals.map((r) => r.reversesEntryId).sort()).toEqual(first.active.map((e) => e.id).sort());
    for (const r of second.reversals) {
      const orig = first.active.find((e) => e.id === r.reversesEntryId)!;
      expect(r.idempotencyKey).toBe(`${orig.idempotencyKey}:rev`);
      expect(BigInt(r.amount.replace(".", "")) + BigInt(orig.amount.replace(".", ""))).toBe(0n);
    }

    // Знову увімкнено: повторне проведення наступним поколінням ключа (`:g<n+1>`), старі пари запис/сторно не змінено.
    const again = await page.action(post(await toggleTestOrders(true)));
    expect(again).toMatchObject({ ok: true, params: { testOrders: 1 } });
    const third = await ledger(o.orderId);
    expect(third.active.length).toBe(first.active.length);
    const firstGen = new Map(first.active.map((e) => [keyGeneration(e.idempotencyKey).base, keyGeneration(e.idempotencyKey).generation]));
    for (const e of third.active) {
      const k = keyGeneration(e.idempotencyKey);
      expect(firstGen.get(k.base), e.idempotencyKey).toBeDefined();
      // Новіше покоління (собівартість ділить базовий ключ із inventory_loss «тестове замовлення», тож крок може бути > 1).
      expect(k.generation, e.idempotencyKey).toBeGreaterThan(firstGen.get(k.base)!);
    }
    const byId = (rows: typeof second.rows) => [...rows].sort((x, y) => x.id.localeCompare(y.id));
    expect(byId(third.rows.filter((r) => second.rows.some((s) => s.id === r.id)))).toEqual(byId(second.rows));
    // Аудит перерахунку — лише кількість (без сум).
    const audits = await env.db.select().from(auditLog).where(eq(auditLog.action, "finance.test_orders_resynced"));
    expect(audits.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(audits.map((a) => a.details))).not.toMatch(/\d+\.\d{2}/);
  });

  it("a recalculation failure after the save: settings saved, a warning with the reason and the retry; the retry reverses once", async () => {
    use(OWNER);
    const before = await ledger(o.orderId);
    expect(before.active.length).toBeGreaterThan(0);
    m.failResync = new Error("simulated failure");
    const failed = await page.action(post(await toggleTestOrders(false)));
    m.failResync = null;
    expect(failed).toMatchObject({ ok: true, tone: "warning", message: "financeReports.settings.saved", params: { n: 1 } });
    expect(failed.extra).toEqual(["financeReports.settings.testOrders.resyncFailed", "error.generic"]);
    // Налаштування збережено; записи ще за попереднім станом — це й показує попередження.
    expect((await getFinanceSettings(env.ctx(OWNER, NOW))).value.includeTestOrders).toBe(false);
    expect((await ledger(o.orderId)).active.length).toBe(before.active.length);

    // Повтор окремою дією: сторно один раз; ще один повтор нічого не додає (бажаний стан).
    expect(await page.action(post([["intent", "resyncTestOrders"]]))).toMatchObject({ ok: true, message: "financeReports.settings.testOrders.done", params: { testOrders: 1 } });
    const after = await ledger(o.orderId);
    expect(after.active).toEqual([]);
    expect((await o.finance()).state).toBe("excluded");
    expect(await page.action(post([["intent", "resyncTestOrders"]]))).toMatchObject({ ok: true, params: { testOrders: 1 } });
    expect((await ledger(o.orderId)).rows.length).toBe(after.rows.length);
  });

  it("a domain error keeps its own text and parameters; the saved count stays; the banner renders uk/en without raw keys", async () => {
    use(OWNER);
    m.failResync = new DomainError("finance.error.monthClosed", 409, { month: "2026-10-01", n: 99 });
    const fields = await toggleTestOrders(true);
    const res = await page.action(post(fields));
    expect(res).toMatchObject({ ok: true, tone: "warning", params: { n: 1, month: "2026-10-01" } });
    expect(res.extra).toEqual(["financeReports.settings.testOrders.resyncFailed", "finance.error.monthClosed"]);
    // Банер на сторінці: «збережено», «не вдався … повторити» і причина (місяць — назвою), кнопка повтору поруч.
    for (const locale of ["uk", "en"] as const) {
      use(OWNER, { locale });
      const current = (await getFinanceSettings(env.ctx(OWNER, NOW))).value.includeTestOrders;
      const html = await renderPost(await toggleTestOrders(!current), OWNER, locale);
      const text = visible(html);
      expect(text).toContain(tr(locale, "financeReports.settings.saved").replace("{n}", "1"));
      expect(text).toContain(tr(locale, "financeReports.settings.testOrders.resyncFailed"));
      expect(text).toContain(formatMonthYear("2026-10-01", locale));
      expect(text).not.toContain("2026-10-01");
      expect(html).toContain('data-testid="finance-test-orders-resync"');
      expect(text).toContain(tr(locale, "financeReports.settings.testOrders.button"));
      expect(text).not.toMatch(/financeReports\.|finance\.error\./);
    }
    m.failResync = null;
    use(OWNER);
    expect(await page.action(post([["intent", "resyncTestOrders"]]))).toMatchObject({ ok: true });
    expect(m.resyncCalls).toBeGreaterThan(0);
  });

  it("demo: the switch recalculates as well; no «re-read from Shopify» hint (there is no Shopify in the demo)", async () => {
    use(OWNER, { mode: "demo" });
    expect((await getFinanceSettings(env.ctx(OWNER, NOW))).value.includeTestOrders).toBe(true);
    const off = await page.action(post(await toggleTestOrders(false)));
    expect(off).toMatchObject({ ok: true, params: { n: 1, testOrders: 1 }, extra: ["financeReports.settings.testOrders.excluded"] });
    expect((await ledger(o.orderId)).active).toEqual([]);
    const on = await page.action(post(await toggleTestOrders(true)));
    expect(on).toMatchObject({ ok: true, params: { n: 1, testOrders: 1 } });
    expect(on.tone).toBeUndefined();
    expect(on.extra).toEqual(["financeReports.settings.testOrders.included"]);
    expect((await ledger(o.orderId)).active.length).toBeGreaterThan(0);
    expect((await o.finance()).state).toBe("recognized");
  });
});

describe("Shopify finance sync status card and «Перечитати фінанси з Shopify» (§16.3–§16.4)", () => {
  const backfillJobs = () => env.db.select().from(jobs).where(eq(jobs.type, FINANCE_JOB.backfillOrders));

  it("demo → «unavailable in the demo», the button is disabled and the action changes nothing", async () => {
    use(OWNER, { mode: "demo" });
    const r = await renderPage(page, URL_, { actor: OWNER, path: "finance/settings" });
    expect(r.status).toBe(200);
    const text = visible(r.html);
    expect(r.html).toContain('data-testid="finance-sync-status"');
    expect(text).toContain(tr("uk", "financeReports.settings.sync.demo"));
    expect(text).not.toContain(head("uk", "financeReports.settings.sync.scopeMissingTitle"));
    expect(r.html).toMatch(/data-testid="finance-sync-backfill"[\s\S]*?<button[^>]*disabled/);
    expect(await page.action(post([["intent", "financeBackfill"]]))).toEqual({ ok: true, tone: "info", message: "financeReports.settings.sync.result.demo" });
    expect(await backfillJobs()).toEqual([]);
  });

  it("production without a shop → «not connected» and not_installed; with a shop → queued, then already_queued (audited, no money)", async () => {
    use(OWNER);
    let r = await renderPage(page, URL_, { actor: OWNER, path: "finance/settings" });
    expect(visible(r.html)).toContain(tr("uk", "financeReports.settings.sync.notInstalled"));
    expect(await page.action(post([["intent", "financeBackfill"]]))).toEqual({ ok: true, tone: "warning", message: "financeReports.settings.sync.result.not_installed" });
    expect(await backfillJobs()).toEqual([]);

    await env.db.insert(shopInstallations).values({ shop: SHOP, scopes: "write_orders,read_products" });
    expect(await page.action(post([["intent", "financeBackfill"]]))).toEqual({ ok: true, tone: "success", message: "financeReports.settings.sync.result.queued" });
    expect((await backfillJobs()).filter((j) => j.status === "queued")).toHaveLength(1);
    expect(await page.action(post([["intent", "financeBackfill"]]))).toEqual({ ok: true, tone: "info", message: "financeReports.settings.sync.result.already_queued" });
    expect((await backfillJobs()).filter((j) => j.status === "queued")).toHaveLength(1);
    const audits = await env.db.select().from(auditLog).where(eq(auditLog.action, "finance.shopify_backfill_requested"));
    expect(audits).toHaveLength(2);
    expect(JSON.stringify(audits.map((a) => a.details))).not.toMatch(/\d+\.\d{2}/);

    // Стан у картці: магазин підключено, read_all_orders немає → «Недоступно: потрібен дозвіл Shopify read_all_orders».
    r = await renderPage(page, URL_, { actor: OWNER, path: "finance/settings" });
    const sync = (r.loaderData as { sync: Record<string, unknown> }).sync;
    expect(sync).toMatchObject({ installed: true, allOrdersScope: false, backfillRunning: false, ordersUnreadable: 0 });
    expect(Object.values(sync).filter((v) => typeof v === "string" && /^\d+\.\d{2}$/.test(v))).toEqual([]);
    const text = visible(r.html);
    expect(r.html).toContain('data-testid="finance-sync-scope-missing"');
    expect(text).toContain(tr("uk", "financeReports.settings.sync.scopeMissingTitle").replace("{scope}", "read_all_orders"));
    expect(text).toContain("docs/shopify-test-server.md");
    expect(r.html).not.toMatch(/data-testid="finance-sync-backfill"[\s\S]*?<button[^>]*disabled/);
  });

  it("with read_all_orders and orders marked unreadable → the hint to re-read them; counters; uk/en without raw keys", async () => {
    use(OWNER);
    await env.db.update(shopInstallations).set({ scopes: "write_orders,read_products,read_all_orders" }).where(eq(shopInstallations.shop, SHOP));
    // Два збережені замовлення без фактів Shopify; одне з них Shopify раніше не віддав (order_unreadable).
    // (Збережене до етапу 6 — рядка фактів немає; недоступне — факти без продажів із позначкою, як після markOrderUnreadable.)
    const a = await new GoldenOrder(env, { ...G.G2_ORDER, id: "ord-fs-nofacts" }).create();
    const b = await new GoldenOrder(env, { ...G.G2_ORDER, id: "ord-fs-unreadable" }).create();
    await env.db.delete(orderShopifyFinance).where(eq(orderShopifyFinance.orderId, a.orderId));
    await env.db.update(orderShopifyFinance).set({ flags: ["order_unreadable"], snapshot: { status: { sales: "not_read" } } }).where(eq(orderShopifyFinance.orderId, b.orderId));
    for (const locale of ["uk", "en"] as const) {
      use(OWNER, { locale });
      const r = await renderPage(page, URL_, { actor: OWNER, locale, path: "finance/settings" });
      const sync = (r.loaderData as { sync: { ordersWithoutFacts: number; ordersUnreadable: number; allOrdersScope: boolean } }).sync;
      expect(sync).toMatchObject({ allOrdersScope: true, ordersUnreadable: 1 });
      expect(sync.ordersWithoutFacts).toBeGreaterThanOrEqual(2);
      const text = visible(r.html);
      expect(r.html).not.toContain('data-testid="finance-sync-scope-missing"');
      expect(text).toContain(locale === "uk" ? "1 замовлення ще позначене як недоступне" : "1 order is still marked as unreadable");
      for (const key of ["title", "withoutFacts", "unreadable", "needsReview", "allOrders", "granted", "backfill", "reconcile", "backfillButton", "backfillHelp"]) {
        expect(text, key).toContain(head(locale, `financeReports.settings.sync.${key}`));
      }
      expect(text).toContain(tr(locale, "financeReports.settings.testOrders.button"));
      expect(text).not.toMatch(/financeReports\.|shopify\.jobs\./);
      if (locale === "en") {
        // Причини змін в історії налаштувань — текст власника (дані), не інтерфейс.
        let rest = text;
        for (const hRow of (r.loaderData as { history: Array<{ reason: string | null }> }).history) if (hRow.reason) rest = rest.split(hRow.reason).join(" ");
        const at = rest.search(CYRILLIC);
        expect(at, rest.slice(Math.max(0, at - 80), at + 80)).toBe(-1);
      }
    }
    expect(a.orderId).not.toBe(b.orderId);
  });

  it("every backfill status has a text in uk and en", () => {
    for (const s of ["queued", "already_queued", "demo", "not_installed"]) {
      for (const locale of ["uk", "en"] as const) expect(DICTIONARIES[locale][`financeReports.settings.sync.result.${s}`], `${locale} ${s}`).toBeTruthy();
    }
  });
});

describe("access: staff and a forged staff actor (role staff + finance permissions)", () => {
  it("loader and every intent → 403; nothing is written", async () => {
    const before = {
      entries: (await env.db.select().from(financeEntries)).length,
      jobs: (await env.db.select().from(jobs)).length,
      audit: (await env.db.select().from(auditLog)).length,
      settings: await getFinanceSettings(env.ctx(OWNER, NOW)),
    };
    const calls = m.resyncCalls;
    for (const actor of [STAFF, FORGED]) {
      for (const mode of ["demo", "production"] as const) {
        use(actor, { mode });
        expect(await status(page.loader({ request: new Request(URL_), params: {}, context: {} } as never)), `${actor.id} loader`).toBe(403);
        const { value, version } = before.settings;
        const toggled = value.includeTestOrders ? settingsForm(value, version, [], ["includeTestOrders"]) : settingsForm(value, version, [["includeTestOrders", "on"]]);
        for (const fields of [toggled, [["intent", "resyncTestOrders"]], [["intent", "financeBackfill"]]] as Array<Array<[string, string]>>) {
          expect(await status(page.action(post(fields))), `${actor.id} ${fields[0]![1]}`).toBe(403);
        }
      }
    }
    expect(m.resyncCalls).toBe(calls);
    expect((await env.db.select().from(financeEntries)).length).toBe(before.entries);
    expect((await env.db.select().from(jobs)).length).toBe(before.jobs);
    expect((await env.db.select().from(auditLog)).length).toBe(before.audit);
    expect((await getFinanceSettings(env.ctx(OWNER, NOW))).version).toBe(before.settings.version);
  });
});
