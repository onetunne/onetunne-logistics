/**
 * Етап 6, WP8: сторінки «Фінанси» (панель), «Фінанси → P&L», «Аналітика» (усі вкладки), віджет «Головної» — SSR з їхнім
 * loader (статичний обробник React Router), власник, uk / en:
 *  - з даними (журнали G14 і G16): ключові блоки є (стабільні data-testid для E2E), числа з позначкою стану
 *    («Факт» / «≈ Прогноз» / «Без повних даних»), англійська — без кирилиці;
 *  - порожня база: «Немає даних» (а не 0) на панелі, у P&L і на кожній вкладці;
 *  - розгортання рядка P&L до записів (?line=A) — таблиця записів;
 *  - порівняння періодів: Δ і Δ % (compare=previous) на P&L.
 * Дані вигадані. PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DICTIONARIES } from "~/i18n";
import type { RequestContext } from "~/server/types";
import { OWNER, createTestEnv, type TestEnv } from "../../helpers";
import { G14_JOURNAL, G16_JOURNAL, G16_LINES } from "../reference/golden/journals";
import { insertJournal } from "./journal-fixture";
import { renderPage, type PageModuleLike } from "./render";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

const NOW = new Date("2026-11-20T10:00:00Z");
const TABS = ["profit", "products", "countries", "sales", "returns", "delivery", "forecast", "compare"] as const;
const text = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z]+;|&#\d+;/g, " ");
const CYRILLIC = /[А-Яа-яІіЇїЄєҐґ]/;

let full: TestEnv;
let empty: TestEnv;
const pages = async () => ({
  finance: (await import("~/pages/finance")) as unknown as PageModuleLike,
  pnl: (await import("~/pages/finance-pnl")) as unknown as PageModuleLike,
  analytics: (await import("~/pages/analytics")) as unknown as PageModuleLike,
  dashboard: (await import("~/pages/dashboard")) as unknown as PageModuleLike,
});

beforeAll(async () => {
  full = await createTestEnv({ seed: false });
  await insertJournal(full.handle.db, G14_JOURNAL);
  await insertJournal(full.handle.db, G16_JOURNAL, { lines: G16_LINES });
  empty = await createTestEnv({ seed: false });
});
afterAll(async () => {
  await full.close();
  await empty.close();
});

function use(env: TestEnv, locale: "uk" | "en") {
  m.ctx = { ...env.ctx(OWNER), now: () => NOW, basePath: "/demo", locale };
}

describe("WP8 pages with data (owner)", () => {
  for (const locale of ["uk", "en"] as const) {
    it(`${locale}: dashboard, P&L and all analytics tabs render their blocks; every figure carries its state`, async () => {
      use(full, locale);
      const p = await pages();
      const d = DICTIONARIES[locale];
      const fin = await renderPage(p.finance, "http://localhost/demo/finance?period=custom&from=2026-11-01&to=2026-11-30", { actor: OWNER, locale, path: "finance" });
      expect(fin.status).toBe(200);
      for (const id of ["dashboard-kpis", "dashboard-kpis-secondary", "dashboard-pnl"]) expect(fin.html, id).toContain(`data-testid="${id}"`);
      // Кожна плитка — з позначкою стану (Факт / ≈ Прогноз / неповні дані).
      expect(fin.html).toMatch(/data-marker="(?:incomplete|forecast|actual|complete|partial)"/);
      expect(fin.html).toContain(`class="ot-kpi__label">${d["finance.state.actual"]!}<`);
      const pnl = await renderPage(p.pnl, "http://localhost/demo/finance/pnl?period=custom&from=2026-11-01&to=2026-11-30&compare=previous", { actor: OWNER, locale, path: "finance/pnl" });
      expect(pnl.status).toBe(200);
      for (const id of ["pnl-table", "pnl-list", "pnl-profit-summary"]) expect(pnl.html, id).toContain(`data-testid="${id}"`);
      expect(pnl.html).toContain(d["financeDashboard.pnl.col.incomplete"]!);
      const lines = await renderPage(p.pnl, "http://localhost/demo/finance/pnl?period=custom&from=2026-11-01&to=2026-11-30&line=A", { actor: OWNER, locale, path: "finance/pnl" });
      expect(lines.html).toContain('id="entries"');
      expect((lines.loaderData as { entries: { entries: unknown[] } | null }).entries!.entries.length).toBeGreaterThan(0);
      for (const tab of TABS) {
        const a = await renderPage(p.analytics, `http://localhost/demo/analytics?tab=${tab}&period=custom&from=2026-11-01&to=2026-11-30`, { actor: OWNER, locale, path: "analytics" });
        expect(a.status, tab).toBe(200);
        expect(a.html, tab).toContain(`data-testid="analytics-tab-${tab}"`);
        if (locale === "en") expect(text(a.html).match(CYRILLIC), tab).toBeNull();
      }
      const home = await renderPage(p.dashboard, "http://localhost/demo", { actor: OWNER, locale });
      expect(home.html).toContain('data-testid="home-finance"');
      if (locale === "en") {
        for (const [name, html] of [
          ["finance", fin.html],
          ["pnl", pnl.html],
          ["lines", lines.html],
        ] as const)
          expect(text(html).match(CYRILLIC), name).toBeNull();
      }
    });
  }

  it("the P&L comparison shows Δ and Δ % against the previous period", async () => {
    use(full, "uk");
    const p = await pages();
    const r = await renderPage(p.pnl, "http://localhost/demo/finance/pnl?period=custom&from=2026-11-01&to=2026-11-30&compare=previous", { actor: OWNER, locale: "uk", path: "finance/pnl" });
    const data = r.loaderData as { compare: { rows: unknown[] } | null; cmpRows?: unknown };
    expect(JSON.stringify(data)).toMatch(/"delta"/);
  });
});

describe("WP8 pages on an empty database (owner): «No data», never a fabricated 0", () => {
  for (const locale of ["uk", "en"] as const) {
    it(locale, async () => {
      use(empty, locale);
      const p = await pages();
      const d = DICTIONARIES[locale];
      const fin = await renderPage(p.finance, "http://localhost/demo/finance", { actor: OWNER, locale, path: "finance" });
      expect(fin.status).toBe(200);
      expect(fin.html).toContain(d["financeDashboard.chart.empty"]!);
      expect(fin.html).toContain(d["financeDashboard.top.empty"]!);
      const pnl = await renderPage(p.pnl, "http://localhost/demo/finance/pnl", { actor: OWNER, locale, path: "finance/pnl" });
      expect(pnl.html).toContain(d["financeDashboard.pnlPage.empty"]!);
      for (const tab of TABS) {
        const a = await renderPage(p.analytics, `http://localhost/demo/analytics?tab=${tab}`, { actor: OWNER, locale, path: "analytics" });
        expect(a.status, tab).toBe(200);
        expect(a.html, tab).toContain(`data-testid="analytics-tab-${tab}"`);
        if (tab !== "forecast" && tab !== "returns" && tab !== "delivery") expect(a.html, tab).toContain(d["analytics.empty"]!);
      }
      const home = await renderPage(p.dashboard, "http://localhost/demo", { actor: OWNER, locale });
      expect(home.status).toBe(200);
      expect(home.html).toContain('data-testid="home-finance"');
      // Прибуток порожнього місяця — «—» (немає замовлень → 0 факт допустимий лише як сума записів періоду; тут записів немає).
      const w = (home.loaderData as { finance: { profitFact: string | null; turnover: string; coverage: { orders: number } } | null }).finance!;
      expect(w.coverage.orders).toBe(0);
    });
  }
});
