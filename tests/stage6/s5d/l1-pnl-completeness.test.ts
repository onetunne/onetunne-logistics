/**
 * Етап 6, крок S5d (L1, запит K3 1; §8.9 «R9-37 / K3»): сторінки «Звіт P&L» (`finance-pnl.tsx`) і «Звіти»
 * (`finance-reports.tsx`, вкладка звіту) передають `PnlTable` лічильники повноти, що вже є в даних loader'а (без нових
 * запитів). Тоді маркер «немає факту» в «Разом» має N (прогноз + «Немає даних» складника рядка, як на панелі), а рядок
 * лише з «Немає даних» (без ≈ прогнозу) теж отримує маркер. Число «Разом» лишається сумою фактів (0,00 — перше число
 * клітинки, як його читає E2E). uk і en; SSR сторінок з їхнім loader.
 * Дані вигадані. PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { moneyText } from "~/components/finance/format-ui";
import { translate } from "~/i18n";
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

const norm = (s: string) => s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/<!-- -->/g, "");
const textOf = (html: string) => norm(html).replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
const money = (amount: string, locale: "uk" | "en") => moneyText(amount, "UAH", locale).replace(/\s+/g, " ");
/** Клітинка «Разом» рядка таблиці P&L (HTML). */
const totalCell = (html: string, line: string) => {
  const table = norm(html).slice(norm(html).indexOf('data-testid="pnl-table"'));
  return table.match(new RegExp(`<tr[^>]*data-line="${line}"[^>]*>[\\s\\S]*?<td data-col="total">([\\s\\S]*?)</td>`))?.[1] ?? null;
};
/** Пункт списку телефона (HTML). */
const listItem = (html: string, line: string) => {
  const list = norm(html).slice(norm(html).indexOf('data-testid="pnl-list"'));
  return list.match(new RegExp(`<li[^>]*data-line="${line}"[^>]*>([\\s\\S]*?)</li>`))?.[1] ?? null;
};
const firstNumber = (text: string) => text.match(/-?\d[\d\s,.]*/)?.[0].trim().replace(/[\s,.]+$/, "") ?? null;

/**
 * P і R — попередні: доставка лише ≈ прогнозом (G без фактів, 2 замовлення); Q — неповне: пакування «Немає даних»
 * (рядок I без фактів і без прогнозу). Мито (H) — відомий нуль.
 */
const JOURNAL: RefJournal = {
  entries: [
    je("P", "sales_product", "200.00"),
    je("P", "cogs", "-80.00"),
    je("P", "payment_fees", "-5.00"),
    je("R", "sales_product", "120.00", { recognizedOn: "2026-11-11" }),
    je("R", "cogs", "-40.00", { recognizedOn: "2026-11-11" }),
    je("R", "payment_fees", "-3.00", { recognizedOn: "2026-11-11" }),
    je("Q", "sales_product", "150.00", { recognizedOn: "2026-11-12" }),
    je("Q", "cogs", "-60.00", { recognizedOn: "2026-11-12" }),
  ],
  orders: [
    {
      orderId: "P",
      state: "preliminary",
      recognizedOn: "2026-11-10",
      country: "DE",
      components: { revenue: { state: "actual" }, cogs: { state: "actual" }, packaging: { state: "zero_confirmed" }, shipping_cost: { state: "forecast" }, fees: { state: "actual" } },
    },
    {
      orderId: "R",
      state: "preliminary",
      recognizedOn: "2026-11-11",
      country: "PL",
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
  forecasts: [
    { orderId: "P", component: "shipping_cost", amount: "-15.00", currency: "UAH", fxOn: "2026-11-10", recognizedOn: "2026-11-10", basis: "country_average" },
    { orderId: "R", component: "shipping_cost", amount: "-12.00", currency: "UAH", fxOn: "2026-11-11", recognizedOn: "2026-11-11", basis: "country_average" },
  ],
};

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv({ seed: false });
  await insertJournal(env.handle.db, JOURNAL);
});
afterAll(async () => {
  await env?.close();
});

const PAGES = [
  { name: "«Звіт P&L» (finance-pnl.tsx)", mod: () => import("~/pages/finance-pnl"), path: "finance/pnl", query: "period=custom&from=2026-11-01&to=2026-11-30&currency=UAH" },
  { name: "«Звіти» (finance-reports.tsx, report tab)", mod: () => import("~/pages/finance-reports"), path: "finance/reports", query: "kind=month&date=2026-11-15&currency=UAH" },
] as const;

describe("P&L «Total» marker on the pages: N orders and the «no data»-only line (completeness passed to PnlTable)", () => {
  for (const pg of PAGES) {
    for (const locale of ["uk", "en"] as const) {
      it(`${pg.name}, ${locale}: G (forecast only, 2 orders) and I («no data» only, 1 order) carry the counted marker; H and totals do not`, async () => {
        m.ctx = { ...env.ctx(OWNER), now: () => new Date("2026-11-20T10:00:00Z"), basePath: "/demo", locale };
        const page = (await pg.mod()) as unknown as PageModuleLike;
        const r = await renderPage(page, `http://localhost/demo/${pg.path}?${pg.query}`, { actor: OWNER, locale, path: pg.path });
        expect(r.status).toBe(200);

        const g = totalCell(r.html, "G");
        expect(g, "row G").not.toBeNull();
        const gText = textOf(g!);
        expect(gText.startsWith(money("0.00", locale))).toBe(true);
        expect(firstNumber(gText)).toMatch(/^0[.,]00$/);
        expect(g).toContain('data-nofact=""');
        expect(gText).toContain(translate(locale, "financeDashboard.pnl.noFactShippingCount", { n: 2 }));
        // Текст із числом (не загальний «лише прогноз або немає даних»).
        expect(gText).not.toContain(translate(locale, "financeDashboard.pnl.noFact"));

        // Рядок лише з «Немає даних» (без ≈ прогнозу): без лічильників сторінки маркера не було б.
        const i = totalCell(r.html, "I");
        expect(i, "row I").not.toBeNull();
        expect(textOf(i!).startsWith(money("0.00", locale))).toBe(true);
        expect(i).toContain('data-nofact=""');
        expect(textOf(i!)).toContain(translate(locale, "financeDashboard.pnl.noFactCount", { n: 1 }));

        // Відомий нуль (мито H) і підсумки — без маркера.
        expect(totalCell(r.html, "H")).toBe(moneyText("0.00", "UAH", locale));
        for (const line of ["NR", "GP"]) expect(totalCell(r.html, line) ?? "", line).not.toContain("data-nofact");

        // Список телефона — той самий маркер із N.
        const gi = listItem(r.html, "G")!;
        expect(textOf(gi)).toContain(translate(locale, "financeDashboard.pnl.noFactShippingCount", { n: 2 }));
        expect(listItem(r.html, "I")).toContain('data-nofact=""');
        expect(r.html.match(/data-nofact=""/g)?.length).toBe(4);

        if (locale === "uk") {
          expect(gText).toContain("немає факту (2 замовлення без рахунку перевізника)");
          expect(textOf(i!)).toContain("немає факту (1 замовлення лише з прогнозом або без даних)");
        } else {
          expect(gText).toContain("no actual amount (2 orders without a carrier invoice)");
          expect(textOf(i!)).toContain("no actual amount (1 order with a forecast only or no data)");
        }
      });
    }
  }
});
