/**
 * Етап 6, WP8: I11 (docs/stage6-design.md §20.2, §14.2) — жодне фінансове значення не доходить до працівника: сторінки
 * «Фінанси» (панель), «Фінанси → P&L» (з розгортанням рядка до записів), «Аналітика» (усі вкладки), «Головна» (віджет).
 * Шлях — СПРАВЖНІЙ обробник запитів React Router (документи з даними гідратації, `.data` single fetch, дії):
 *  - працівник і підроблений актор (дозволи фінансів без ролі owner): «Фінанси» / P&L — 403 (loader, `.data`, POST);
 *    «Аналітика» — переадресація на «Склад → Аналітика» (з warehouse.view) або 403 (без нього); «Головна» — 200, але
 *    `finance: null` і без розмітки віджета; у жодному тілі / даних гідратації — жодної вигаданої суми журналу;
 *  - власник (контроль, щоб перевірка не була порожньою): 200, суми є.
 * Дані вигадані; зовнішніх систем немає. PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { createRequestHandler, type ServerBuild } from "react-router";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { makeActor, type Actor } from "~/domain/permissions";
import { loadFinanceDashboard, loadHomeFinanceWidget } from "~/modules/finance-analytics/dashboard.server";
import { loadPeriodOrders, loadProductRanking } from "~/modules/finance-analytics/orders.server";
import { loadPnlLineEntries, loadPnlRange } from "~/modules/finance-analytics/pnl.server";
import { buildReportData } from "~/modules/finance-analytics/report-data.server";
import { loadSalesDynamics } from "~/modules/finance-analytics/sales.server";
import type { RequestContext } from "~/server/types";
import { OWNER, STAFF, createTestEnv, type TestEnv } from "../../helpers";
import type { RefEntry, RefJournal } from "../reference/model";
import { insertJournal } from "./journal-fixture";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

// Справжній підроблений актор (S3, WP12b-1): роль staff + фінансові дозволи напряму — resolvePermissions
// відкидає owner-only grant, тому makeActor(...grant) дає звичайного працівника.
const FORGED = ((a: ReturnType<typeof makeActor>) => ({
  ...a,
  permissions: new Set([...a.permissions, "finance.view" as const, "finance.manage" as const]),
}))(
  makeActor({ id: "forged", displayName: "Forged", role: "staff", overrides: { grant: ["finance.view", "finance.manage"] } }),
);
const NO_WAREHOUSE = makeActor({ id: "no-wh", displayName: "No warehouse", role: "staff", overrides: { revoke: ["warehouse.view"] } });
const NOW = new Date("2026-11-20T09:00:00Z");
const ORIGIN = "https://logistics.example.com";
/** Вигадані суми: виручка 7 391,53; собівартість 2 846,17; прибуток 4 545,36. */
const AMOUNTS = ["7391.53", "2846.17", "4545.36"];
/** Будь-яке подання суми: «7391.53», «7391,53», «7 391,53» (пробіл / нерозривний), «7,391.53», соті (BigInt у `.data`). */
const has = (body: string) =>
  AMOUNTS.filter((a) => {
    const forms = [a, a.replace(".", ","), a.replace(/(\d)(\d{3})\./, "$1 $2,"), a.replace(/(\d)(\d{3})\./, "$1\u00a0$2,"), a.replace(/(\d)(\d{3})\./, "$1\u202f$2,"), a.replace(/(\d)(\d{3})\./, "$1,$2."), a.replace(".", "")];
    return forms.some((f) => body.includes(f));
  });

const e = (k: string, category: RefEntry["category"], amount: string): RefEntry => ({
  key: `i11-${k}`,
  orderId: "A",
  lineId: "A1",
  productId: "P1",
  category,
  amount,
  currency: "UAH",
  recognizedOn: "2026-11-10",
  fxOn: "2026-11-10",
  originalOn: "2026-11-10",
  isLate: false,
  isLateCompletion: false,
  reversesKey: null,
});
const JOURNAL: RefJournal = {
  orders: [{ orderId: "A", state: "final", recognizedOn: "2026-11-10", country: "DE", components: { revenue: { state: "actual" }, cogs: { state: "actual" }, shipping_cost: { state: "not_applicable" }, fees: { state: "not_applicable" }, packaging: { state: "not_applicable" } } }],
  entries: [e("1", "sales_product", "7391.53"), e("2", "cogs", "-2846.17")],
  forecasts: [],
};

let env: TestEnv;
let handler: (request: Request) => Promise<Response>;
const documents: Array<{ url: string; status: number; data: string }> = [];

function setContext(actor: Actor, locale: "uk" | "en" = "uk") {
  m.ctx = { ...env.ctx(actor), mode: "demo", now: () => NOW, basePath: "/demo", locale };
}

beforeAll(async () => {
  env = await createTestEnv({ seed: false });
  await insertJournal(env.handle.db, JOURNAL, { lines: [{ orderId: "A", lineId: "A1", productId: "P1", cogsSettled: true }] });
  const module = async (name: string) => import(`~/pages/${name}.tsx`);
  const build = {
    routes: {
      root: { id: "root", path: "", module: { default: () => null } },
      demo: { id: "demo", parentId: "root", path: "demo", module: { default: () => null } },
      "demo-dashboard": { id: "demo-dashboard", parentId: "demo", index: true, module: await module("dashboard") },
      "demo-finance": { id: "demo-finance", parentId: "demo", path: "finance", module: await module("finance") },
      "demo-finance-pnl": { id: "demo-finance-pnl", parentId: "demo", path: "finance/pnl", module: await module("finance-pnl") },
      "demo-analytics": { id: "demo-analytics", parentId: "demo", path: "analytics", module: await module("analytics") },
    },
    entry: {
      module: {
        default: (request: Request, status: number, headers: Headers, context: { staticHandlerContext: { loaderData: unknown; actionData: unknown; errors: unknown } }) => {
          const s = context.staticHandlerContext;
          const data = JSON.stringify({ loaderData: s.loaderData, actionData: s.actionData, errors: s.errors });
          documents.push({ url: request.url, status, data });
          return new Response(data, { status, headers });
        },
        handleError: () => {},
      },
    },
    assets: { routes: {}, version: "test", entry: { module: "", imports: [] }, url: "" },
    basename: "/",
    publicPath: "/",
    assetsBuildDirectory: "",
    future: {},
    ssr: true,
    isSpaMode: false,
    prerender: [],
    routeDiscovery: { mode: "initial", manifestPath: "/__manifest" },
  } as unknown as ServerBuild;
  handler = createRequestHandler(build, "test");
});
afterAll(async () => env.close());

const get = (path: string) => handler(new Request(`${ORIGIN}${path}`));
const post = (path: string) => handler(new Request(`${ORIGIN}${path}`, { method: "POST", body: new URLSearchParams({ intent: "close" }), headers: { Origin: ORIGIN } }));
const P = "?period=thisMonth&currency=UAH";
const TABS = ["profit", "products", "countries", "sales", "returns", "delivery", "forecast", "compare"];

describe("I11: finance pages through React Router's request handler", () => {
  it("control: the owner gets 200 and the amounts (finance, P&L with entries, every analytics tab, home widget)", async () => {
    setContext(OWNER);
    const paths = [`/demo/finance${P}`, `/demo/finance.data${P}`, `/demo/finance/pnl${P}&line=A`, `/demo/finance/pnl.data${P}&line=F`, `/demo/analytics.data${P}&tab=profit`, `/demo/analytics.data${P}&tab=products`, "/demo/_root.data"];
    for (const path of paths.slice(0, 6)) {
      const r = await get(path);
      expect(r.status, path).toBe(200);
      const body = path.includes(".data") ? await r.text() : documents.at(-1)!.data;
      expect(has(body).length, path).toBeGreaterThan(0);
    }
    for (const tab of TABS) expect((await get(`/demo/analytics.data${P}&tab=${tab}`)).status, tab).toBe(200);
    const home = await get("/demo");
    expect(home.status).toBe(200);
    expect(documents.at(-1)!.data).toContain('"finance":{');
    expect(has(documents.at(-1)!.data)).toContain("7391.53");
  });

  for (const actor of [STAFF, FORGED]) {
    it(`${actor.id}: finance / P&L → 403 (documents, .data, actions); analytics → redirect to warehouse analytics; home → finance: null; no amount anywhere`, async () => {
      setContext(actor);
      const before = documents.length;
      for (const path of [`/demo/finance${P}`, `/demo/finance.data${P}`, `/demo/finance.data?_routes=demo-finance`, `/demo/finance/pnl${P}&line=A`, `/demo/finance/pnl.data${P}&line=A`, `/demo/finance/pnl.data${P}&line=F&_routes=demo-finance-pnl`]) {
        const r = await get(path);
        expect(r.status, path).toBe(403);
        expect(has(await r.text()), path).toEqual([]);
      }
      for (const path of [`/demo/finance.data${P}`, `/demo/finance${P}`, `/demo/finance/pnl.data${P}`, `/demo/finance/pnl${P}`]) {
        const r = await post(path);
        expect(r.status, path).toBe(403);
        expect(has(await r.text()), path).toEqual([]);
      }
      for (const tab of TABS) {
        const doc = await get(`/demo/analytics${P}&tab=${tab}`);
        expect(doc.status, tab).toBe(302);
        expect(doc.headers.get("Location"), tab).toBe("/demo/warehouse/analytics");
        const data = await get(`/demo/analytics.data${P}&tab=${tab}`);
        expect([200, 202, 204, 302], tab).toContain(data.status);
        const body = await data.text();
        expect(body, tab).toContain("/demo/warehouse/analytics");
        expect(has(body), tab).toEqual([]);
      }
      const home = await get("/demo");
      expect(home.status).toBe(200);
      const homeData = documents.at(-1)!.data;
      expect(homeData).toContain('"finance":null');
      const homeDotData = await get("/demo/_index.data?_routes=demo-dashboard");
      expect(has(await homeDotData.text())).toEqual([]);
      for (const d of documents.slice(before)) {
        expect(has(d.data), d.url).toEqual([]);
        expect(d.data, d.url).not.toMatch(/"(?:figures|pnl|kpis|breakdown|profitFact|turnover)"\s*:/);
      }
    });
  }

  it("staff without warehouse.view: analytics → 403 (document and .data), no amounts", async () => {
    setContext(NO_WAREHOUSE);
    for (const path of [`/demo/analytics${P}&tab=profit`, `/demo/analytics.data${P}&tab=products`]) {
      const r = await get(path);
      expect(r.status, path).toBe(403);
      expect(has(await r.text()), path).toEqual([]);
    }
  });
});

describe("I11: every WP8 owner service refuses staff before any query (requireFinance first)", () => {
  it("staff and forged actors get 403 from each service", async () => {
    for (const actor of [STAFF, FORGED]) {
      const ctx = { ...env.ctx(actor), now: () => NOW };
      const range = { from: "2026-11-01", to: "2026-11-30", currency: "UAH" };
      const calls: Array<[string, () => Promise<unknown>]> = [
        ["loadPnlRange", () => loadPnlRange(ctx, range)],
        ["loadPnlLineEntries", () => loadPnlLineEntries(ctx, { ...range, line: "A" })],
        ["loadPeriodOrders", () => loadPeriodOrders(ctx, range)],
        ["loadProductRanking", () => loadProductRanking(ctx, range)],
        ["loadSalesDynamics", () => loadSalesDynamics(ctx, { ...range, granularity: "day" })],
        ["loadFinanceDashboard", () => loadFinanceDashboard(ctx, { period: { preset: "thisMonth", range: { from: range.from, to: range.to }, granularity: "day", compare: "none", compareRange: null } as never, currency: "UAH" })],
        ["loadHomeFinanceWidget", () => loadHomeFinanceWidget(ctx)],
        ["buildReportData", () => buildReportData(ctx, { kind: "month", period: { from: range.from, to: range.to }, reportingCurrency: "UAH" })],
      ];
      for (const [name, call] of calls) await expect(call(), `${actor.id} ${name}`).rejects.toMatchObject({ status: 403 });
    }
  });
});
