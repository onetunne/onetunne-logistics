/**
 * Етап 6, крок S5d (L1; §8.9 «— / K3 (давнє)»): «Фінанси → Налаштування» → «Таблиця прогнозу доставки за країнами» на
 * телефоні. Раніше кожен рядок (`.ot-fs-row`) завжди мав три колонки 1 : 1,4 : 1, і на 320 px вибір валюти стискався до
 * «U.». Тепер (стилі сторінки `<style data-ot-fs>`):
 * - без медіазапиту — дві колонки: країна на всю ширину (перший елемент), під нею сума й валюта; порядок полів той самий,
 *   що в DOM (країна → сума → валюта), тож клавіатура й екранний диктор ідуть тим самим порядком;
 * - три колонки — лише від 480 px (`@media (min-width:480px)`), де вибору валюти вистачає місця;
 * - на телефоні рядки розділено лінією.
 * Ширини в браузері (Playwright, 320 / 1280, uk / en) — у звіті кроку S5d (L1). SSR сторінки з її loader; дані вигадані.
 * PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { saveFinanceSettings } from "~/modules/finance/core/settings.server";
import type { RequestContext } from "~/server/types";
import { OWNER, createTestEnv, type TestEnv } from "../../helpers";
import { renderPage, type PageModuleLike } from "../analytics/render";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv({ seed: false });
  const r = await saveFinanceSettings(
    env.ctx(OWNER),
    { shippingForecast: { historyDays: 90, minSamples: 5, byCountry: [{ country: "DE", amount: "250.00", currency: "EUR" }] } },
    { reason: "S5d L1" },
  );
  expect(r.ok).toBe(true);
}, 120_000);
afterAll(async () => {
  await env?.close();
});

/** Правила CSS (селектор → тіло) верхнього рівня й усередині @media, з умовою медіазапиту. */
function rules(css: string): Array<{ media: string | null; selector: string; body: string }> {
  const out: Array<{ media: string | null; selector: string; body: string }> = [];
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  let i = 0;
  while (i < clean.length) {
    const open = clean.indexOf("{", i);
    if (open < 0) break;
    const head = clean.slice(i, open).trim();
    if (head.startsWith("@media")) {
      // Тіло медіазапиту до парної дужки.
      let depth = 1;
      let j = open + 1;
      while (j < clean.length && depth > 0) {
        if (clean[j] === "{") depth++;
        else if (clean[j] === "}") depth--;
        j++;
      }
      for (const r of rules(clean.slice(open + 1, j - 1))) out.push({ ...r, media: head });
      i = j;
    } else {
      const close = clean.indexOf("}", open);
      out.push({ media: null, selector: head, body: clean.slice(open + 1, close) });
      i = close + 1;
    }
  }
  return out;
}
const columns = (body: string) => /grid-template-columns:\s*([^;]+)/.exec(body)?.[1]?.trim() ?? null;

describe("country shipping forecast rows stack on narrow screens (S5d)", () => {
  for (const locale of ["uk", "en"] as const) {
    it(`${locale}: base rule — 2 columns, country spans the row; 3 columns only from 480 px; DOM order country → amount → currency`, async () => {
      m.ctx = { ...env.ctx(OWNER), basePath: "/demo", locale };
      const page = (await import("~/pages/finance-settings")) as unknown as PageModuleLike;
      const r = await renderPage(page, "http://localhost/demo/finance/settings", { actor: OWNER, locale, path: "finance/settings" });
      expect(r.status).toBe(200);
      const css = /<style data-ot-fs="">([\s\S]*?)<\/style>/.exec(r.html)?.[1];
      expect(css, "page CSS").toBeTruthy();
      const all = rules(css!.replace(/&gt;/g, ">"));
      const row = all.filter((x) => x.selector.split(",").some((s) => s.trim().startsWith(".ot-fs-row")));

      // Без медіазапиту (телефон): дві рівні колонки, перший елемент (країна) — на всю ширину.
      const base = row.find((x) => x.media === null && x.selector === ".ot-fs-row")!;
      expect(columns(base.body)).toBe("repeat(2,minmax(0,1fr))");
      expect(row.find((x) => x.media === null && x.selector === ".ot-fs-row > :first-child")?.body).toMatch(/grid-column:\s*1\s*\/\s*-1/);
      expect(row.find((x) => x.media === null && x.selector === ".ot-fs-row > *")?.body).toMatch(/min-width:\s*0/);
      // Жодного правила з трьома колонками без медіазапиту ≥ 480 px.
      const three = row.filter((x) => (columns(x.body) ?? "").split(/\s+(?![^(]*\))/).length === 3);
      expect(three.length).toBeGreaterThan(0);
      for (const x of three) expect(x.media, x.selector).toMatch(/min-width:\s*480px/);
      // Від 480 px країна знову займає одну колонку.
      expect(row.find((x) => x.media?.includes("min-width:480px") && x.selector === ".ot-fs-row > :first-child")?.body).toMatch(/grid-column:\s*auto/);
      // Роздільник рядків — лише на телефоні.
      expect(row.find((x) => x.media?.includes("max-width:479.98px"))?.body).toMatch(/border-bottom:/);

      // Розмітка: кожен рядок — країна, сума, валюта (у такому порядку).
      const table = r.html.slice(r.html.indexOf('data-testid="settings-by-country"'));
      const firstRow = table.slice(table.indexOf('class="ot-fs-row"'), table.indexOf('class="ot-fs-row"', table.indexOf('class="ot-fs-row"') + 1));
      const order = ["byCountry.0.country", "byCountry.0.amount", "byCountry.0.currency"].map((n) => firstRow.indexOf(`name="${n}"`));
      expect(order.every((p) => p > 0)).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
    });
  }
});
