/**
 * Етап 6, S5 (пакет P4b): регресії остаточного огляду для панелі «Фінанси», звіту P&L і вкладки «Порівняння» —
 *  - R9-33: «Порівняння» без шаблону НЕ порівнює період сам із собою (типово попередній період; «Без порівняння» →
 *    EmptyState; панель періоду з «Порівняти з»);
 *  - R9-34: стислий P&L панелі й таблиця «Порівняння» — «Валовий прибуток» = рядок звіту P&L GP = NR + F (G14: валовий
 *    показник плитки 300,00 «за 2 з 3» ≠ рядок 450,00 — у стислому P&L під NR / F лише рядок звіту);
 *  - R9-36: «Разом» рядка прибутку — значення для «Чистого прибутку» без попередніх, інакше «Факт X / ≈ Y» (не «—»);
 *  - R9-37: доставка лише з ≈ прогнозом — «—» з «немає факту (N … без рахунку перевізника)» і значком, не «0,00».
 * Дані вигадані. PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { moneyText } from "~/components/finance/format-ui";
import { PnlTable } from "~/components/finance-analytics/pnl-table";
import { DICTIONARIES, makeT, translate } from "~/i18n";
import { addEntry, emptyPart } from "~/modules/finance-analytics/pnl-part";
import { pnlRows } from "~/modules/finance-analytics/views";
import type { RequestContext } from "~/server/types";
import { OWNER, createTestEnv, type TestEnv } from "../../helpers";
import { G14_JOURNAL, je } from "../reference/golden/journals";
import type { RefJournal } from "../reference/model";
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
const NOV = "period=custom&from=2026-11-01&to=2026-11-30&currency=UAH";

/** Лише попереднє замовлення P: доставка — лише ≈ прогноз (рахунку перевізника немає), фактичної доставки немає. */
const FORECAST_ONLY_SHIPPING: RefJournal = {
  entries: [je("P", "sales_product", "200.00"), je("P", "cogs", "-80.00"), je("P", "packaging", "-10.00"), je("P", "payment_fees", "-5.00")],
  orders: [
    {
      orderId: "P",
      state: "preliminary",
      recognizedOn: "2026-11-10",
      country: "DE",
      components: { revenue: { state: "actual" }, cogs: { state: "actual" }, packaging: { state: "actual" }, shipping_cost: { state: "forecast" }, fees: { state: "actual" } },
    },
  ],
  forecasts: [{ orderId: "P", component: "shipping_cost", amount: "-15.00", currency: "UAH", fxOn: "2026-11-10", recognizedOn: "2026-11-10", basis: "country_average" }],
};

let g14: TestEnv;
let ship: TestEnv;
const pages = async () => ({
  finance: (await import("~/pages/finance")) as unknown as PageModuleLike,
  analytics: (await import("~/pages/analytics")) as unknown as PageModuleLike,
});

beforeAll(async () => {
  g14 = await createTestEnv({ seed: false });
  await insertJournal(g14.handle.db, G14_JOURNAL);
  ship = await createTestEnv({ seed: false });
  await insertJournal(ship.handle.db, FORECAST_ONLY_SHIPPING);
});
afterAll(async () => {
  await g14.close();
  await ship.close();
});

function use(env: TestEnv, locale: "uk" | "en" = "uk") {
  m.ctx = { ...env.ctx(OWNER), now: () => NOW, basePath: "/demo", locale };
}

const norm = (s: string) => s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/<!-- -->/g, "");

type CompareData = {
  template: string;
  compare: {
    current: { from: string; to: string };
    base: { from: string; to: string } | null;
    noBase: boolean;
    rows: Array<{ key: string; current: string | null; base: string | null; delta: string | null }>;
  };
};

describe("R9-33: the «Comparison» tab never compares a period with itself", () => {
  it("the tab link (no template) compares with the previous period by default and shows «Compare with»", async () => {
    use(g14);
    const p = await pages();
    const r = await renderPage(p.analytics, `http://localhost/demo/analytics?tab=compare&${NOV}`, { actor: OWNER, path: "analytics" });
    expect(r.status).toBe(200);
    const d = r.loaderData as CompareData;
    expect(d.template).toBe("custom");
    expect(d.compare.current).toEqual({ from: "2026-11-01", to: "2026-11-30" });
    // Попередні 30 днів, а не той самий період (раніше base = current, усі Δ = 0).
    expect(d.compare.base).toEqual({ from: "2026-10-02", to: "2026-10-31" });
    expect(d.compare.noBase).toBe(false);
    const turnover = d.compare.rows.find((x) => x.key === "turnover")!;
    expect(turnover.current).toBe("650.00");
    expect(turnover.base).toBe("0.00");
    expect(turnover.delta).toBe("650.00");
    // Панель періоду з «Порівняти з» на цій вкладці (§12.1).
    expect(r.html).toContain('name="compare"');
    expect(r.html).toContain(DICTIONARIES.uk["financeUi.period.compare"]!);
    expect(norm(r.html)).toContain(translate("uk", "analytics.compare.ranges", { current: "01–30.11.2026", base: "02–31.10.2026" }));
  });

  it("the default tab link (period=last30) also gets a distinct base", async () => {
    use(g14);
    const p = await pages();
    const r = await renderPage(p.analytics, "http://localhost/demo/analytics?tab=compare&period=last30&currency=UAH", { actor: OWNER, path: "analytics" });
    const d = r.loaderData as CompareData;
    expect(d.compare.base).not.toBeNull();
    expect(d.compare.base).not.toEqual(d.compare.current);
  });

  for (const locale of ["uk", "en"] as const) {
    it(`${locale}: «No comparison» → EmptyState, never a table of zero deltas`, async () => {
      use(g14, locale);
      const p = await pages();
      const r = await renderPage(p.analytics, `http://localhost/demo/analytics?tab=compare&${NOV}&compare=none`, { actor: OWNER, locale, path: "analytics" });
      expect(r.status).toBe(200);
      const d = r.loaderData as CompareData;
      expect(d.compare.base).toBeNull();
      expect(d.compare.noBase).toBe(true);
      expect(d.compare.rows).toEqual([]);
      expect(r.html).toContain('data-testid="analytics-compare-no-base"');
      expect(norm(r.html)).toContain(DICTIONARIES[locale]["analytics.compare.noBase"]!);
      expect(r.html).not.toContain(DICTIONARIES[locale]["analytics.compare.metric"]!);
    });
  }

  it("a template keeps its own ranges (and hides the period bar that would not apply)", async () => {
    use(g14);
    const p = await pages();
    const r = await renderPage(p.analytics, "http://localhost/demo/analytics?tab=compare&template=monthVsPrevious&currency=UAH", { actor: OWNER, path: "analytics" });
    const d = r.loaderData as CompareData;
    expect(d.template).toBe("monthVsPrevious");
    expect(d.compare.current).toEqual({ from: "2026-11-01", to: "2026-11-20" });
    expect(d.compare.base).toEqual({ from: "2026-10-01", to: "2026-10-20" });
    expect(r.html).not.toContain('name="compare"');
  });
});

describe("R9-34: «Gross profit» next to P&L totals is the P&L line GP = NR + F", () => {
  it("dashboard compact P&L (G14: NR 650,00, COGS -200,00 → GP 450,00; tile metric 300,00 for 2 of 3 orders)", async () => {
    use(g14);
    const p = await pages();
    const r = await renderPage(p.finance, `http://localhost/demo/finance?${NOV}&compare=none`, { actor: OWNER, path: "finance" });
    expect(r.status).toBe(200);
    const f = (r.loaderData as { data: { figures: { netRevenue: string; cogs: string; grossProfit: { value: string; orders: number }; grossProfitLine: { value: string } } } }).data.figures;
    expect(f.netRevenue).toBe("650.00");
    expect(f.cogs).toBe("-200.00");
    expect(f.grossProfitLine.value).toBe("450.00");
    // Показник плитки лишається плитковим («за 2 з 3») — і НЕ потрапляє в стислий P&L.
    expect(f.grossProfit.value).toBe("300.00");
    expect(f.grossProfit.orders).toBe(2);
    const list = r.html.slice(r.html.indexOf('data-testid="dashboard-pnl"'));
    const gp = list.match(/data-line="GP"[\s\S]*?ot-fa-pnl-list__value">([^<]+)</)?.[1];
    expect(gp).toBe(moneyText("450.00", "UAH", "uk"));
  });

  it("Comparison table: «Gross profit» = NR + F of each period, margin = GP / NR", async () => {
    use(g14);
    const p = await pages();
    const r = await renderPage(p.analytics, `http://localhost/demo/analytics?tab=compare&${NOV}`, { actor: OWNER, path: "analytics" });
    const rows = (r.loaderData as CompareData).compare.rows as Array<{ key: string; current: string | null }>;
    expect(rows.find((x) => x.key === "netRevenue")!.current).toBe("650.00");
    expect(rows.find((x) => x.key === "cogs")!.current).toBe("-200.00");
    expect(rows.find((x) => x.key === "grossProfit")!.current).toBe("450.00");
    expect(rows.find((x) => x.key === "grossMargin")!.current).toBe("69.2");
  });
});

describe("R9-36: P&L «Total» of the profit row is never a bare «—»", () => {
  const t = makeT("uk");
  const totalCell = (html: string) => norm(html).match(/data-line="PR"[\s\S]*?data-col="total">([\s\S]*?)<\/td>/)?.[1] ?? null;
  const part = (withPreliminary: boolean) => {
    const p = emptyPart();
    addEntry(p, "final", "sales_product", 100000n);
    addEntry(p, "final", "cogs", -30000n);
    addEntry(p, "period", "advertising", -10000n);
    p.coverage = { orders: 1, final: 1, preliminary: 0, incomplete: 0 };
    if (withPreliminary) {
      addEntry(p, "preliminary", "sales_product", 20000n);
      p.forecast.G = -1500n;
      p.forecastRows = 1;
      p.coverage = { orders: 2, final: 1, preliminary: 1, incomplete: 0 };
    }
    return p;
  };
  const render = (profitLabel: "net_profit" | "profit_after_recorded_costs", withPreliminary: boolean) =>
    renderToString(h(PnlTable, { rows: pnlRows(part(withPreliminary)), currency: "UAH", profitLabel, t, locale: "uk" }));

  it("closed complete month («Net profit», fact = forecast): «Total» shows the net profit value", () => {
    const cell = totalCell(render("net_profit", false));
    expect(cell).toBe(moneyText("600.00", "UAH", "uk"));
  });

  it("open month: «Total» shows «Actual X / ≈ Y»", () => {
    const cell = totalCell(render("profit_after_recorded_costs", true));
    expect(cell).toBe(t("financeDashboard.pnl.profitTotalSplit", { fact: moneyText("600.00", "UAH", "uk"), forecast: `≈ ${moneyText("785.00", "UAH", "uk")}` }));
  });

  it("«Net profit» with a differing forecast still shows both (never only one number)", () => {
    const cell = totalCell(render("net_profit", true));
    expect(cell).toContain("≈");
    expect(cell).toContain(moneyText("600.00", "UAH", "uk"));
  });
});

describe("R9-37: forecast-only shipping is not a known 0,00 on the dashboard", () => {
  for (const locale of ["uk", "en"] as const) {
    it(`${locale}: «Shipping — no actual amount (1 order without a carrier invoice)», «—», badge; ≈ row separate`, async () => {
      use(ship, locale);
      const p = await pages();
      const r = await renderPage(p.finance, `http://localhost/demo/finance?${NOV}&compare=none`, { actor: OWNER, locale, path: "finance" });
      expect(r.status).toBe(200);
      const b = (r.loaderData as { data: { breakdown: Array<{ key: string; actual: string; forecast: string | null; forecastOrders: number }> } }).data.breakdown.find((x) => x.key === "shipping")!;
      expect(b).toMatchObject({ actual: "0.00", forecast: "15.00", forecastOrders: 1 });
      const html = norm(r.html);
      const row = html.match(/<li[^>]*data-key="shipping"[^>]*>[\s\S]*?<\/li>/)?.[0] ?? "";
      expect(row).toContain('data-value=""');
      expect(row).not.toMatch(/0[,.]00/);
      const label = translate(locale, "financeDashboard.breakdown.noFactShipping", { label: translate(locale, "financeDashboard.breakdown.shipping"), n: 1 });
      expect(row).toContain(label);
      expect(row).toContain("ot-breakdown__state");
      const fc = html.match(/<li[^>]*data-key="shipping-forecast"[^>]*>/)?.[0] ?? "";
      expect(fc).toContain('data-value="15.00"');
    });
  }
});
