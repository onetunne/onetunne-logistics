/**
 * S4b F4 на повному демо (етапи 1–5 + фінансові демо-дані): спостереження S4 — статистика виробництва показувала для
 * демо-партії в EUR «29,00 EUR · 5,80 за якісну од.» (unit_cost руху на момент надходження), а «Фінанси → Собівартість →
 * Партії» — 31,50 EUR і 6,30 (ціну змінено після надходження, updateBatchCosts). Тепер обидві сторінки показують
 * поточну собівартість партій; UAH — Σ виготовленого двох партій історії (20 695,00 грн). Працівник сум не бачить.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { productionBatches } from "~/db/schema";
import { DEMO_EUR_BATCH } from "~/db/seed/demo-finance-data";
import { DEMO_PRODUCTION_HISTORY } from "~/db/seed/demo-history.server";
import type { Actor } from "~/domain/permissions";
import { makeT } from "~/i18n";
import { fromMinor, toMinor } from "~/lib/money";
import { batchCosts } from "~/modules/costing/queries.server";
import { formatCost } from "~/modules/production/calc";
import { loadProductionStats } from "~/modules/production/stats.server";
import { businessDate } from "~/modules/warehouse/dates";
import type { RequestContext } from "~/server/types";
import { OWNER, STAFF, type TestEnv } from "../../helpers";
import { esc, renderPage } from "../../pages/insights-render";
import { createFinanceDemoEnv, disableFinanceDemoSeed } from "../demo/helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

let env: TestEnv;
let page: typeof import("~/pages/production");
function setContext(actor: Actor, locale: "uk" | "en" = "uk") {
  m.ctx = { ...env.ctx(actor), basePath: "/demo", locale };
}

beforeAll(async () => {
  env = await createFinanceDemoEnv();
  page = await import("~/pages/production");
}, 300_000);
afterAll(async () => {
  disableFinanceDemoSeed();
  await env?.close();
});
beforeEach(() => setContext(OWNER));

describe("demo: production statistics cost = «Собівартість → Партії» (S4b F4)", () => {
  it("EUR batch with the price revised after receipt: 31.50 EUR, 6.30 per good unit on both pages; UAH — the history batches", async () => {
    const [eur] = await env.handle.db.select().from(productionBatches).where(eq(productionBatches.notes, DEMO_EUR_BATCH.note));
    expect(eur).toBeDefined();
    const rows = await batchCosts(env.ctx(OWNER), { limit: 200 });
    const eurRow = rows.find((r) => r.batchId === eur!.id)!;
    // 5 × 5.90 + 2.00 = 31.50 EUR, 31.50 / 5 = 6.30 (на момент надходження: 5 × (5.40 + 0.40) = 29.00, 5.80).
    expect([eurRow.currency, eurRow.plannedTotal, eurRow.producedTotal, eurRow.costPerGoodUnit]).toEqual(["EUR", "31.50", "31.50", "6.30"]);
    const history = rows.filter((r) => DEMO_PRODUCTION_HISTORY.some((h) => h.title === r.title));
    expect(history).toHaveLength(2);
    const uah = fromMinor(history.reduce((s, r) => s + toMinor(r.producedTotal!), 0n));
    expect(uah).toBe("20695.00");

    const s = await loadProductionStats(env.handle.db, { today: businessDate(new Date()), period: "90", includeCosts: true });
    expect(s.costs).toEqual({
      totals: [
        { currency: "EUR", amount: eurRow.producedTotal, goodUnits: DEMO_EUR_BATCH.quantity, perGoodUnit: eurRow.costPerGoodUnit },
        { currency: "UAH", amount: uah, goodUnits: 114, perGoodUnit: "181.54" },
      ],
      unitsWithoutCost: 0,
    });
  });

  it("page (uk + en): the owner sees the current EUR batch cost, staff sees no cost", async () => {
    const route = { path: "production", loader: page.loader, action: page.action, Component: page.default };
    const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/[  ]/g, " ").replace(/\s+/g, " ");
    const plain = (s: string) => s.replace(/[  ]/g, " ");
    for (const locale of ["uk", "en"] as const) {
      const t = makeT(locale);
      setContext(OWNER, locale);
      const owner = text(await renderPage(route as never, "/demo/production", OWNER, locale));
      const statsCard = owner.slice(owner.indexOf(esc(t("production.stats.cost"))), owner.indexOf(esc(t("production.stats.costSource"))));
      expect(statsCard).toContain(plain(formatCost("31.50", "EUR", locale)));
      expect(statsCard).toContain(esc(t("production.list.perGoodUnit", { amount: plain(formatCost("6.30", "EUR", locale)) })));
      expect(statsCard).not.toContain(plain(formatCost("29.00", "EUR", locale)));
      setContext(STAFF, locale);
      const staff = text(await renderPage(route as never, "/demo/production", STAFF, locale));
      expect(staff).not.toContain(esc(t("production.stats.cost")));
      expect(staff).not.toContain(plain(formatCost("31.50", "EUR", locale)));
    }
  });
});
