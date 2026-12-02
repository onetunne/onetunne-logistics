/**
 * Етап 6, крок S5c (K3, R9-37 / §8.6 перший рядок docs/stage6-minor-findings.md): у звіті P&L «Разом» рядка витрати,
 * відомої лише ≈ прогнозом (напр. «Доставка» без рахунку перевізника) або з «Немає даних», лишається СУМОЮ ФАКТІВ
 * (0,00 — рядки складаються в GP і PR, E2E перераховує стовпці: перше число клітинки — 0,00), але поруч — той самий маркер,
 * що на панелі: значок «Немає даних» і «немає факту (N замовлень …)». 0,00 ніколи не подається як відомий нуль.
 * - компонент (`PnlTable` з `pnlRows` частини, без маршрутизатора): прогноз → маркер (без лічильників — без N);
 *   `completeness` → N і «без рахунку перевізника» для доставки; «Немає даних» без прогнозу → маркер лише з лічильниками;
 *   відомий нуль (немає ні прогнозу, ні «Немає даних») і ненульовий факт — без маркера; PR/T/NR/GP не змінено;
 *   у списку телефона — той самий маркер; uk і en;
 * - сторінка «Звіт P&L» (SSR з loader-ом): рядок G «Разом» = «0,00 грн» + маркер, атрибути data-line / data-col ті самі;
 *   з `completeness` сторінки (запит K3 до власника сторінки) — N і рядок I «Немає даних».
 * Дані вигадані. PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { moneyText } from "~/components/finance/format-ui";
import { PnlTable, noFactOf, type PnlNoFactCounts } from "~/components/finance-analytics/pnl-table";
import { DICTIONARIES, makeT, translate } from "~/i18n";
import { addEntry, emptyPart } from "~/modules/finance-analytics/pnl-part";
import { pnlRows } from "~/modules/finance-analytics/views";
import type { ReportPnlRow } from "~/modules/finance/core/contracts";
import type { RequestContext } from "~/server/types";
import { OWNER, createTestEnv, type TestEnv } from "../../helpers";
import { insertJournal } from "../analytics/journal-fixture";
import { renderPage, type PageModuleLike } from "../analytics/render";
import { je } from "../reference/golden/journals";
import type { RefJournal } from "../reference/model";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

/** Сума тексту клітинки (нерозривні пробіли → пробіл, як у textOf). */
const money = (amount: string, locale: "uk" | "en") => moneyText(amount, "UAH", locale).replace(/\s+/g, " ");
const norm = (s: string) => s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/<!-- -->/g, "");
const textOf = (html: string) => norm(html).replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
/** Клітинка «Разом» рядка таблиці (HTML). */
const totalCell = (html: string, line: string) => norm(html).match(new RegExp(`<tr[^>]*data-line="${line}"[^>]*>[\\s\\S]*?<td data-col="total">([\\s\\S]*?)</td>`))?.[1] ?? null;
/** Пункт списку телефона (HTML). */
const listItem = (html: string, line: string) => {
  const list = html.slice(html.indexOf('data-testid="pnl-list"'));
  return norm(list).match(new RegExp(`<li[^>]*data-line="${line}"[^>]*>([\\s\\S]*?)</li>`))?.[1] ?? null;
};
/** Перше число тексту — так, як його читає scripts/e2e-stage6.mjs (moneyText: перший збіг цифр). */
const firstNumber = (text: string) => text.match(/-?\d[\d\s,.]*/)?.[0].trim().replace(/[\s,.]+$/, "") ?? null;

/** Частина: остаточне замовлення з фактами + попереднє з ≈ прогнозом доставки (G) — фактичної доставки немає. */
function part() {
  const p = emptyPart();
  addEntry(p, "final", "sales_product", 100000n);
  addEntry(p, "final", "cogs", -30000n);
  addEntry(p, "final", "payment_fees", -2000n);
  addEntry(p, "preliminary", "sales_product", 20000n);
  addEntry(p, "preliminary", "payment_fees", -500n);
  p.forecast.G = -1500n;
  p.forecast.J = -100n;
  p.forecastRows = 2;
  p.coverage = { orders: 2, final: 1, preliminary: 1, incomplete: 0 };
  return p;
}
const COUNTS: PnlNoFactCounts = { forecastByComponent: { shipping_cost: 1, fees: 1 }, missingByComponent: { packaging: 2 } };
const render = (locale: "uk" | "en", completeness?: PnlNoFactCounts) =>
  renderToString(h(PnlTable, { rows: pnlRows(part()), currency: "UAH", profitLabel: "profit_after_recorded_costs", t: makeT(locale), locale, ...(completeness ? { completeness } : {}) }));

describe("noFactOf (pure)", () => {
  const row = (line: string, total: string, forecast: string | null): ReportPnlRow => ({ line, actual: total, forecast, columns: { final: total, preliminary: "0.00", incomplete: "0.00", period: "0.00", total } });
  it("fact 0,00 + forecast → marker (N only with counts); shipping flagged", () => {
    expect(noFactOf(row("G", "0.00", "-15.00"))).toEqual({ orders: null, shipping: true });
    expect(noFactOf(row("G", "0.00", "-15.00"), COUNTS)).toEqual({ orders: 1, shipping: true });
  });
  it("fact 0,00 + «Немає даних» of the line's component → marker only when counts are given", () => {
    expect(noFactOf(row("I", "0.00", null))).toBeNull();
    expect(noFactOf(row("I", "0.00", null), COUNTS)).toEqual({ orders: 2, shipping: false });
  });
  it("known zero, non-zero fact, zero forecast, totals and profit → no marker", () => {
    expect(noFactOf(row("H", "0.00", null), COUNTS)).toBeNull();
    expect(noFactOf(row("H", "0.00", "0.00"), COUNTS)).toBeNull();
    expect(noFactOf(row("J", "-25.00", "-1.00"), COUNTS)).toBeNull();
    for (const line of ["T", "NR", "GP"]) expect(noFactOf(row(line, "0.00", null), COUNTS)).toBeNull();
    expect(noFactOf({ line: "PR", actual: "0.00", forecast: "-15.00", columns: { final: "0.00", preliminary: "0.00", incomplete: null, period: "0.00", total: null } }, COUNTS)).toBeNull();
  });
});

describe("P&L «Total» of a cost line without a fact: the number stays the sum of facts, the marker says «no actual»", () => {
  for (const locale of ["uk", "en"] as const) {
    const t = makeT(locale);
    const label = DICTIONARIES[locale]["finance.state.missing"]!;

    it(`${locale}: forecast-only shipping — «0,00» first (E2E recomputation), then «${label}» and the note`, () => {
      const html = render(locale);
      const cell = totalCell(html, "G")!;
      expect(cell).not.toBeNull();
      const text = textOf(cell);
      expect(text.startsWith(money("0.00", locale))).toBe(true);
      expect(firstNumber(text)).toMatch(/^0[.,]00$/);
      expect(cell).toContain('data-nofact=""');
      expect(cell).toContain('data-state="missing"');
      expect(text).toContain(label);
      expect(text).toContain(t("financeDashboard.pnl.noFact"));
      // «≈ прогноз» лишається в стовпці «Попередні», а «Разом» — без «≈».
      expect(text).not.toContain("≈");
    });

    it(`${locale}: with the page's completeness counts — N orders, «without a carrier invoice» for shipping; «no data» line I gets it too`, () => {
      const html = render(locale, COUNTS);
      expect(textOf(totalCell(html, "G")!)).toContain(translate(locale, "financeDashboard.pnl.noFactShippingCount", { n: 1 }));
      const i = textOf(totalCell(html, "I")!);
      expect(i.startsWith(money("0.00", locale))).toBe(true);
      expect(i).toContain(translate(locale, "financeDashboard.pnl.noFactCount", { n: 2 }));
      // Відомий нуль (мито H: ні прогнозу, ні «Немає даних») і ненульовий факт (комісії J) — без маркера.
      expect(totalCell(html, "H")).toBe(moneyText("0.00", "UAH", locale));
      expect(totalCell(html, "J")).toBe(moneyText("-25.00", "UAH", locale));
      // Підсумки — без маркера, числа ті самі.
      expect(totalCell(html, "NR")).toBe(moneyText("1200.00", "UAH", locale));
      expect(totalCell(html, "GP")).toBe(moneyText("900.00", "UAH", locale));
      expect(html.match(/data-nofact=""/g)?.length).toBe(4); // G, I — таблиця й список телефона
    });

    it(`${locale}: the phone list shows the same marker under «0,00»`, () => {
      const g = listItem(render(locale, COUNTS), "G")!;
      expect(textOf(g)).toContain(money("0.00", locale));
      expect(g).toContain('data-nofact=""');
      expect(textOf(g)).toContain(translate(locale, "financeDashboard.pnl.noFactShippingCount", { n: 1 }));
      expect(listItem(render(locale, COUNTS), "H")).not.toContain("data-nofact");
    });
  }

  it("en texts have no Cyrillic; uk/en keys exist", () => {
    for (const k of ["financeDashboard.pnl.noFact", "financeDashboard.pnl.noFactCount", "financeDashboard.pnl.noFactShippingCount"]) {
      expect(DICTIONARIES.uk[k], k).toBeTruthy();
      expect(DICTIONARIES.en[k], k).toBeTruthy();
      expect(DICTIONARIES.en[k], k).not.toMatch(/[А-Яа-яІіЇїЄєҐґ]/);
    }
  });
});

/** Попереднє P: доставка — лише ≈ прогноз; неповне Q: пакування «Немає даних» (рядок I без фактів). */
const JOURNAL: RefJournal = {
  entries: [je("P", "sales_product", "200.00"), je("P", "cogs", "-80.00"), je("P", "payment_fees", "-5.00"), je("Q", "sales_product", "150.00"), je("Q", "cogs", "-60.00")],
  orders: [
    {
      orderId: "P",
      state: "preliminary",
      recognizedOn: "2026-11-10",
      country: "DE",
      components: { revenue: { state: "actual" }, cogs: { state: "actual" }, packaging: { state: "zero_confirmed" }, shipping_cost: { state: "forecast" }, fees: { state: "actual" } },
    },
    {
      orderId: "Q",
      state: "incomplete",
      recognizedOn: "2026-11-12",
      country: "PL",
      components: { revenue: { state: "actual" }, cogs: { state: "actual" }, packaging: { state: "missing" }, shipping_cost: { state: "not_applicable" }, fees: { state: "zero_confirmed" } },
      missing: ["packaging"],
    },
  ],
  forecasts: [{ orderId: "P", component: "shipping_cost", amount: "-15.00", currency: "UAH", fxOn: "2026-11-10", recognizedOn: "2026-11-10", basis: "country_average" }],
};

describe("«Звіт P&L» page: G «Total» = 0,00 + «no actual» marker", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
    await insertJournal(env.handle.db, JOURNAL);
  });
  afterAll(async () => {
    await env?.close();
  });

  for (const locale of ["uk", "en"] as const) {
    it(`${locale}: forecast-only shipping on the page; with the page's completeness — N and the «no data» packaging line`, async () => {
      m.ctx = { ...env.ctx(OWNER), now: () => new Date("2026-11-20T10:00:00Z"), basePath: "/demo", locale };
      const page = (await import("~/pages/finance-pnl")) as unknown as PageModuleLike;
      const r = await renderPage(page, "http://localhost/demo/finance/pnl?period=custom&from=2026-11-01&to=2026-11-30&currency=UAH", { actor: OWNER, locale, path: "finance/pnl" });
      expect(r.status).toBe(200);
      const g = totalCell(r.html, "G")!;
      expect(textOf(g).startsWith(money("0.00", locale))).toBe(true);
      expect(g).toContain('data-nofact=""');
      expect(r.html).toMatch(/<tr[^>]*data-line="G"[^>]*>/);
      // Дані сторінки вже мають лічильники повноти: передані в PnlTable, вони дають N і рядок I «Немає даних».
      const d = r.loaderData as { rows: ReportPnlRow[]; completeness: PnlNoFactCounts };
      expect(d.completeness.forecastByComponent.shipping_cost).toBe(1);
      expect(d.completeness.missingByComponent.packaging).toBe(1);
      const html = renderToString(h(PnlTable, { rows: d.rows, currency: "UAH", profitLabel: "profit_after_recorded_costs", t: makeT(locale), locale, completeness: d.completeness }));
      expect(textOf(totalCell(html, "G")!)).toContain(translate(locale, "financeDashboard.pnl.noFactShippingCount", { n: 1 }));
      expect(textOf(totalCell(html, "I")!)).toContain(translate(locale, "financeDashboard.pnl.noFactCount", { n: 1 }));
    });
  }
});
