/**
 * Картка «Заповнено автоматично» (uk / en): кожен стан кожного правила має людський текст — без ключів, незаповнених
 * параметрів і кодів; працівник без прав керування кнопки не бачить; у демо списку немає.
 */
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { AutoConfigCard, type AutoConfigView } from "~/components/autoconfig-card";
import { AUTO_RULES, type AutoParams, type AutoRuleId, type AutoRuleState } from "~/modules/autoconfig/types";

async function render(locale: "uk" | "en", view: AutoConfigView, canManage = true): Promise<string> {
  const routes = [
    { id: "root", path: "/", loader: () => ({ locale }), Component: Outlet, children: [{ id: "page", path: "x", Component: () => h(AutoConfigCard, { view, canManage, pending: false }) }] },
  ];
  const handler = createStaticHandler(routes as never);
  const context = await handler.query(new Request("http://localhost/x"));
  if (context instanceof Response) throw new Error("unexpected response");
  return renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context })).replace(/<!-- -->/g, "");
}

const AT = "2026-12-28T10:00:00.000Z";
/** Параметри, які справді повертають правила (rules-*.server.ts). */
const PARAMS: Record<AutoRuleId, AutoParams> = {
  ownerAnswers: { filled: 5, variants: 65 },
  trackingLink: {},
  currencyRates: { date: "2026-12-29" },
  countryRules: { countries: 44, orders: 9 },
  boxRules: { filled: 3 },
  wheelieBarMaterial: { filled: 21, ask: 3, others: 5 },
  novaPostCabinet: { products: 4, sender: 1, waybills: 98 },
  customsPayer: { senderPays: 36, recipientPays: 3, unknown: 2 },
  shopifyCatalog: { fields: 6, dimensions: 1, location: "ambiguous" },
};
const REASONS: Partial<Record<AutoRuleId, readonly string[]>> = {
  novaPostCabinet: ["not_configured", "fetch_failed"],
  customsPayer: ["not_configured", "partial"],
  currencyRates: ["stale"],
};
const view = (state: AutoRuleState, reason?: string): AutoConfigView => ({
  demo: false,
  finishedAt: AT,
  results: AUTO_RULES.map((id) => ({ id, at: AT, build: null, state, params: { ...PARAMS[id], ...(reason && REASONS[id]?.includes(reason) ? { reason } : {}) } })),
  changes: [{ rule: "wheelieBarMaterial", at: AT, params: PARAMS.wheelieBarMaterial }],
});

describe("картка «Заповнено автоматично»", () => {
  for (const locale of ["uk", "en"] as const) {
    it(`усі стани всіх правил мають текст (${locale})`, async () => {
      const pages = await Promise.all([
        render(locale, { demo: false, finishedAt: null, results: [], changes: [] }),
        ...(["applied", "done", "owner", "waiting", "failed"] as const).map((s) => render(locale, view(s))),
        ...["not_configured", "fetch_failed", "stale", "partial"].map((r) => render(locale, view("waiting", r))),
      ]);
      for (const html of pages) {
        expect(html).not.toMatch(/autoconfig\.(rule|state|title|intro)/);
        expect(html).not.toMatch(/\{[a-zA-Z]+/);
        for (const id of AUTO_RULES) expect(html).toContain(`data-autoconfig="${id}"`);
      }
    });
  }

  it("кількості й пояснення — словами; кнопка лише для власника; у демо переліку немає", async () => {
    const html = await render("uk", view("applied"));
    expect(html).toContain("«Steel» записано для 21 варіанта WHEELIE BAR.");
    expect(html).toContain("вирішіть самі: 3.");
    expect(html).toContain("У магазині кілька локацій");
    expect(html).toContain('value="runAutoConfig"');
    expect(await render("uk", view("done"), false)).not.toContain('value="runAutoConfig"');
    const demo = await render("uk", { demo: true, finishedAt: null, results: [], changes: [] });
    expect(demo).toContain("У демо зовнішніх джерел немає");
    expect(demo).not.toContain("data-autoconfig");
    // Дата курсу — як дата, а не код.
    expect(await render("uk", view("done"))).toContain("Найновіший — на 29.12.2026.");
    // Довідник читається частинами: уже відоме показується, а не «ще не відповів».
    expect(await render("uk", view("waiting", "partial"))).toContain("Перевірено ще не всі країни. Ви можете платити мито: країн — 36.");
  });

  it("нульові додатки не показуються", async () => {
    const results = AUTO_RULES.map((id) => ({ id, at: AT, build: null, state: "done" as const, params: { ...PARAMS[id], ask: 0, others: 0, sender: 0, unknown: 0, dimensions: 0, location: "ready" } }));
    const html = await render("uk", { demo: false, finishedAt: AT, results, changes: [] });
    for (const text of ["вирішіть самі", "Інших товарів без матеріалу", "Без відповіді Nova Post", "Габарити товарів беруться", "кілька локацій", "Назву відправника"]) expect(html).not.toContain(text);
  });
});
