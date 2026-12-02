/**
 * Етап 6, крок S4b (F3): текст «Рентабельність періоду: — (…)» на панелі «Фінанси» (§2.6). Раніше в демо (M1: єдине
 * остаточне замовлення має чисту виручку −1 907,23 через chargeback) панель показувала «прибуток відомий для -4 %
 * виручки, потрібно ≥ 90 %» — від'ємна (або > 100 %) частка нічого не каже власнику. Тепер: частка 0–89 % — з відсотком;
 * NR остаточних < 0 або > NR усіх — «прибуток відомий не для всієї виручки, потрібно ≥ 90 %» (без відсотка); NR усіх ≤ 0 —
 * «немає додатної чистої виручки»; округлення 89,5–89,99 % не дає «90 %» поряд із «потрібно ≥ 90 %». Правило ≥ 90 % і
 * суми не змінено: factCoveragePct у даних (знімки, експорт) — як було (−4).
 * Журнал вигаданий (journal-fixture), «зараз» — 12.11.2026. PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resolvePreset } from "~/lib/periods";
import { loadFinanceDashboard } from "~/modules/finance-analytics/dashboard.server";
import { coveragePercent, periodMarginGap, periodMarginGapOf } from "~/modules/finance-analytics/pnl-part";
import type { RequestContext } from "~/server/types";
import { OWNER, type TestEnv } from "../../helpers";
import { ctxAt, openEnv } from "../expenses/helpers";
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

const NOW = "2026-11-12T10:00:00Z";
const e = (orderId: string, category: string, amount: string, d: string) => ({
  key: `${orderId}:${category}:${d}:${amount}`,
  orderId,
  category,
  amount,
  currency: "UAH",
  recognizedOn: d,
  fxOn: d,
  originalOn: d,
  isLate: false,
  isLateCompletion: false,
  reversesKey: null,
});
const settled = { state: "actual" as const };
const order = (orderId: string, state: "final" | "preliminary", recognizedOn: string) => ({ orderId, state, recognizedOn, country: "DE", components: { revenue: settled, cogs: settled } });
const JOURNAL = {
  entries: [
    // Листопад: остаточне — NR −200 (повернення більше за продаж), попереднє — NR 5 000 → частка −4 %.
    e("N-F", "sales_product", "100.00", "2026-11-03"),
    e("N-F", "refund_product", "-300.00", "2026-11-05"),
    e("N-P", "sales_product", "5000.00", "2026-11-04"),
    // Жовтень: 100 / 1 000 → 10 %.
    e("O-F", "sales_product", "100.00", "2026-10-03"),
    e("O-P", "sales_product", "900.00", "2026-10-04"),
    // Вересень: 8 955 / 10 000 = 89,55 % — округлення дало б «90 %», а поріг не досягнуто.
    e("S-F", "sales_product", "8955.00", "2026-09-03"),
    e("S-P", "sales_product", "1045.00", "2026-09-04"),
  ],
  orders: [
    order("N-F", "final", "2026-11-03"),
    order("N-P", "preliminary", "2026-11-04"),
    order("O-F", "final", "2026-10-03"),
    order("O-P", "preliminary", "2026-10-04"),
    order("S-F", "final", "2026-09-03"),
    order("S-P", "preliminary", "2026-09-04"),
  ],
  forecasts: [],
} as unknown as RefJournal;

const text = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z]+;|&#\d+;/g, " ")
    .replace(/\s+/g, " ");

describe("period margin «—» reason (pure)", () => {
  it("share 0–89 %; part < 0 or > all — no percent; all ≤ 0 — no revenue; threshold reached — null", () => {
    expect(periodMarginGap(-190_723n, 4_768_075n)).toEqual({ kind: "partial" });
    expect(periodMarginGap(-1n, 1000n)).toEqual({ kind: "partial" });
    expect(periodMarginGap(1001n, 1000n)).toEqual({ kind: "partial" });
    expect(periodMarginGap(0n, 0n)).toEqual({ kind: "no_revenue" });
    expect(periodMarginGap(-5n, -10n)).toEqual({ kind: "no_revenue" });
    expect(periodMarginGap(0n, 1000n)).toEqual({ kind: "share", pct: 0 });
    expect(periodMarginGap(100n, 1000n)).toEqual({ kind: "share", pct: 10 });
    expect(periodMarginGap(8955n, 10_000n)).toEqual({ kind: "share", pct: 89 });
    expect(periodMarginGap(900n, 1000n)).toBeNull();
    expect(periodMarginGap(1000n, 1000n)).toBeNull();
    // Дані (знімки, експорт) не змінено: відсоток покриття — як був.
    expect(coveragePercent(-190_723n, 4_768_075n)).toBe(-4);
    expect(coveragePercent(8955n, 10_000n)).toBe(90);
  });

  it("periodMarginGapOf: null while the margin is shown; never a negative percent", () => {
    const totals = (fin: bigint, pre: bigint) => ({ final: { NR: fin }, preliminary: { NR: pre }, incomplete: { NR: 0n } }) as never;
    expect(periodMarginGapOf({ periodMargin: { fact: "12.5", factCoveragePct: 95, forecast: null, forecastCoveragePct: null }, totals: totals(950n, 50n) })).toBeNull();
    expect(periodMarginGapOf({ periodMargin: { fact: null, factCoveragePct: -4, forecast: null, forecastCoveragePct: null }, totals: totals(-200n, 5000n) })).toEqual({ kind: "partial" });
  });
});

describe("dashboard «Period margin: —» text (uk / en)", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await openEnv();
    await insertJournal(env.handle.db, JOURNAL);
  });
  afterAll(async () => {
    await env.close();
  });

  async function render(query: string, locale: "uk" | "en") {
    const page = (await import("~/pages/finance")) as unknown as PageModuleLike;
    m.ctx = { ...env.ctx(OWNER), now: () => new Date(NOW), basePath: "/demo", locale };
    const r = await renderPage(page, `http://localhost/demo?${query}`, { actor: OWNER, locale });
    expect(r.status).toBe(200);
    return text(r.html);
  }

  it("negative share of final orders (the M1 demo case): no «-4 %», a text without the percent; the data value is unchanged", async () => {
    const d = await loadFinanceDashboard(ctxAt(env, NOW), { period: { preset: "thisMonth", range: resolvePreset("thisMonth", "2026-11-12"), granularity: "day", compare: "none", compareRange: null } });
    expect(d.figures.periodMargin).toMatchObject({ fact: null, factCoveragePct: -4 });
    expect(d.figures.netRevenue).toBe("4800.00");
    expect(d.periodMarginGap).toEqual({ kind: "partial" });
    const uk = await render("period=thisMonth", "uk");
    expect(uk).toContain("Рентабельність періоду: — (прибуток відомий не для всієї виручки, потрібно ≥ 90 %)");
    expect(uk).not.toMatch(/-\s?4\s?%/);
    expect(uk).not.toContain("відомий для -");
    const en = await render("period=thisMonth", "en");
    expect(en).toContain("Period margin: — (profit is not known for all revenue, ≥ 90 % needed)");
    expect(en).not.toContain("known for -");
  });

  it("a share of 10 % keeps the percent; 89,55 % is «89 %», never «90 %» next to «≥ 90 % needed»", async () => {
    expect(await render("period=lastMonth", "uk")).toContain("Рентабельність періоду: — (прибуток відомий для 10 % виручки, потрібно ≥ 90 %)");
    expect(await render("period=lastMonth", "en")).toContain("Period margin: — (profit is known for 10 % of revenue, ≥ 90 % needed)");
    const sep = await render("period=custom&from=2026-09-01&to=2026-09-30", "uk");
    expect(sep).toContain("прибуток відомий для 89 % виручки, потрібно ≥ 90 %");
    expect(sep).not.toContain("відомий для 90 %");
  });

  it("no recognized orders (no net revenue) — «no positive net revenue», not «known for — %»", async () => {
    const uk = await render("period=custom&from=2026-08-01&to=2026-08-31", "uk");
    expect(uk).toContain("Рентабельність періоду: — (немає додатної чистої виручки)");
    expect(uk).not.toContain("відомий для — %");
    expect(await render("period=custom&from=2026-08-01&to=2026-08-31", "en")).toContain("Period margin: — (no positive net revenue)");
  });
});
