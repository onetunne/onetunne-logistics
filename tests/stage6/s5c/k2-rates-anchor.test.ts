/**
 * Етап 6, крок S5c (K2, запит I1 4; §8.4 docs/stage6-minor-findings.md): посилання з чек-листа «Фінанси → Місяці»
 * (■ «Є курси для всіх валют показу») веде ПРЯМО на картку «Курси, потрібні записам відкритих місяців» сторінки «Курси»:
 * href = <монтування>/finance/rates#needed-rates, і на сторінці «Курси» рівно один елемент з id="needed-rates" — саме
 * ця картка (section.ot-card із заголовком; так її шукає й scripts/e2e-stage6.mjs), українською й англійською, у демо й
 * у вбудованому застосунку. Дані вигадані. PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createExpense } from "~/modules/expenses/expenses.server";
import type { RequestContext } from "~/server/types";
import { createTestEnv, OWNER, type TestEnv } from "../../helpers";
import { renderPage, type PageModuleLike } from "../analytics/render";
import { op } from "../expenses/helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

const NOW = new Date("2026-11-28T10:00:00Z");
const TITLE = { uk: "Курси, потрібні записам відкритих місяців", en: "Rates needed by entries of open months" } as const;
let env: TestEnv;

function use(mount: "demo" | "app", locale: "uk" | "en") {
  m.ctx = { ...env.ctx(OWNER), mode: mount === "demo" ? "demo" : "production", now: () => NOW, basePath: `/${mount}`, locale };
}

/** Елемент з id і весь його вміст до відповідного закривального тегу (лише для section). */
function sectionById(html: string, id: string): { open: string; body: string } | null {
  const re = new RegExp(`<section\\b[^>]*\\bid="${id}"[^>]*>`, "g");
  const hit = re.exec(html);
  if (!hit) return null;
  const tag = /<\/?section\b[^>]*>/g;
  tag.lastIndex = hit.index + hit[0].length;
  let depth = 1;
  for (let t = tag.exec(html); t; t = tag.exec(html)) {
    depth += t[0].startsWith("</") ? -1 : 1;
    if (depth === 0) return { open: hit[0], body: html.slice(hit.index + hit[0].length, t.index) };
  }
  return null;
}

beforeAll(async () => {
  env = await createTestEnv({ seed: false });
  // Вересень: запис у UAH без курсів валют показу → пункт ■ «Є курси…» блокує, картка «Курси, потрібні…» має рядки.
  use("demo", "uk");
  await createExpense(m.ctx!, { operationId: op(), category: "rent", amount: "100", currency: "UAH", dateMode: "single", expenseDate: "2026-09-10" });
});
afterAll(async () => {
  await env.close();
});

describe("periods checklist link → the «rates needed» card on the rates page (anchor #needed-rates)", () => {
  for (const mount of ["demo", "app"] as const) {
    for (const locale of ["uk", "en"] as const) {
      it(`${mount}, ${locale}: the link's hash names exactly one element on the rates page — the card with its title`, async () => {
        const periods = (await import("~/pages/finance-periods")) as unknown as PageModuleLike;
        const rates = (await import("~/pages/finance-rates")) as unknown as PageModuleLike;
        use(mount, locale);
        const p = await renderPage(periods, `http://localhost/${mount}/finance/periods?month=2026-09-01`, { actor: OWNER, locale, basePath: `/${mount}`, path: "finance/periods" });
        expect(p.status).toBe(200);
        const hrefs = [...p.html.matchAll(/<a [^>]*href="([^"]+)"[^>]*data-checklist-link="rates"/g)].map((x) => x[1]!);
        expect(hrefs).toEqual([`/${mount}/finance/rates#needed-rates`]);
        const [path, hash] = hrefs[0]!.split("#") as [string, string];

        use(mount, locale);
        const r = await renderPage(rates, `http://localhost${path}`, { actor: OWNER, locale, basePath: `/${mount}`, path: "finance/rates" });
        expect(r.status).toBe(200);
        expect((r.loaderData as { needed: { rows: unknown[] } }).needed.rows.length).toBeGreaterThan(0);
        expect(r.html.match(new RegExp(`\\bid="${hash}"`, "g")) ?? []).toHaveLength(1);
        const card = sectionById(r.html, hash);
        expect(card, "section#needed-rates").not.toBeNull();
        expect(card!.open).toMatch(/class="[^"]*\bot-card\b/);
        expect(card!.body).toMatch(new RegExp(`class="[^"]*\\bot-card__title\\b[^"]*"[^>]*>${TITLE[locale]}<`));
        expect(card!.body).toContain("2026");
      });
    }
  }
});
