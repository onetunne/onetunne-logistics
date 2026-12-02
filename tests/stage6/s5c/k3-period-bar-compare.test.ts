/**
 * Етап 6, крок S5c (K3, запит P4b 3; §8.6 docs/stage6-minor-findings.md, R9-33): PeriodBar отримав необов'язковий проп
 * `compareModes` — які режими пропонує «Порівняти з». Вкладка «Аналітика → Порівняння» без шаблону НЕ пропонує
 * «Без порівняння» (порівняння без бази — порожній стан), а застаріле посилання з compare=none не ламає сторінку:
 * порожній стан «Немає періоду порівняння», у списку вибрано саме «Без порівняння» (панель називає те, що показано), поруч —
 * режими з базою. Інші користувачі PeriodBar (вкладки «Прибуток» / «Продажі», панель «Фінанси», «Звіт P&L») — без змін:
 * усі три режими. Дані вигадані. PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { createElement as h } from "react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PeriodBar, compareModeOptions } from "~/components/finance/period-bar";
import { DICTIONARIES } from "~/i18n";
import { COMPARE_MODES } from "~/lib/periods";
import type { RequestContext } from "~/server/types";
import { OWNER, createTestEnv, type TestEnv } from "../../helpers";
import { insertJournal } from "../analytics/journal-fixture";
import { renderPage, type PageModuleLike } from "../analytics/render";
import { G14_JOURNAL } from "../reference/golden/journals";
import { renderUi } from "../ui/render";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

const NOW = new Date("2026-11-20T10:00:00Z");
const NOV = "period=custom&from=2026-11-01&to=2026-11-30&currency=UAH";
const RANGE = { from: "2026-11-01", to: "2026-11-30" };

/** Варіанти й вибраний варіант <select name="compare"> (null — поля немає). */
function compareSelect(html: string): { options: string[]; selected: string | null } | null {
  const sel = /<select\b[^>]*\bname="compare"[^>]*>([\s\S]*?)<\/select>/.exec(html);
  if (!sel) return null;
  const options = [...sel[1]!.matchAll(/<option\b([^>]*)>/g)].map((o) => ({ value: /value="([^"]*)"/.exec(o[1]!)?.[1] ?? "", selected: /\sselected=""/.test(o[1]!) }));
  return { options: options.map((o) => o.value), selected: options.find((o) => o.selected)?.value ?? null };
}

let env: TestEnv;
const pages = async () => ({
  analytics: (await import("~/pages/analytics")) as unknown as PageModuleLike,
  finance: (await import("~/pages/finance")) as unknown as PageModuleLike,
  pnl: (await import("~/pages/finance-pnl")) as unknown as PageModuleLike,
});

beforeAll(async () => {
  env = await createTestEnv({ seed: false });
  await insertJournal(env.handle.db, G14_JOURNAL);
});
afterAll(async () => {
  await env.close();
});

function use(locale: "uk" | "en" = "uk") {
  m.ctx = { ...env.ctx(OWNER), now: () => NOW, basePath: "/demo", locale };
}

describe("compareModeOptions (pure)", () => {
  it("default — all modes in COMPARE_MODES order", () => {
    expect(compareModeOptions("previous")).toEqual([...COMPARE_MODES]);
    expect(compareModeOptions("none")).toEqual([...COMPARE_MODES]);
  });
  it("a restricted list keeps the canonical order and drops what is not allowed", () => {
    expect(compareModeOptions("previous", ["lastYear", "previous"])).toEqual(["previous", "lastYear"]);
    expect(compareModeOptions("lastYear", ["previous", "lastYear"])).toEqual(["previous", "lastYear"]);
  });
  it("an applied mode outside the list (stale URL) stays first, so the select names what is shown", () => {
    expect(compareModeOptions("none", ["previous", "lastYear"])).toEqual(["none", "previous", "lastYear"]);
  });
});

describe("PeriodBar compareModes", () => {
  const base = { preset: "custom" as const, range: RANGE, granularity: "day" as const, allowCustom: true, showCompare: true };

  it("without the prop — unchanged: all three modes («Без порівняння» included)", async () => {
    const html = await renderUi(() => h(PeriodBar, { ...base, compare: "previous" }));
    expect(compareSelect(html)).toEqual({ options: ["none", "previous", "lastYear"], selected: "previous" });
  });

  it("compareModes without «none» — «Без порівняння» is not offered (uk, en)", async () => {
    for (const locale of ["uk", "en"] as const) {
      const html = await renderUi(() => h(PeriodBar, { ...base, compare: "previous", compareModes: ["previous", "lastYear"] }), { locale });
      expect(compareSelect(html)).toEqual({ options: ["previous", "lastYear"], selected: "previous" });
      expect(html).not.toContain(`>${DICTIONARIES[locale]["finance.compare.none"]!}<`);
    }
  });

  it("stale compare=none with a restricted list: «none» stays selected (no blank select), the others follow", async () => {
    const html = await renderUi(() => h(PeriodBar, { ...base, compare: "none", compareModes: ["previous", "lastYear"] }));
    expect(compareSelect(html)).toEqual({ options: ["none", "previous", "lastYear"], selected: "none" });
  });
});

describe("analytics «Порівняння» tab: «Порівняти з» without «Без порівняння»", () => {
  for (const locale of ["uk", "en"] as const) {
    it(`${locale}: the tab link (no template) offers only modes that give a base`, async () => {
      use(locale);
      const p = await pages();
      const r = await renderPage(p.analytics, `http://localhost/demo/analytics?tab=compare&${NOV}`, { actor: OWNER, locale, path: "analytics" });
      expect(r.status).toBe(200);
      expect(compareSelect(r.html)).toEqual({ options: ["previous", "lastYear"], selected: "previous" });
      const lastYear = await renderPage(p.analytics, `http://localhost/demo/analytics?tab=compare&${NOV}&compare=lastYear`, { actor: OWNER, locale, path: "analytics" });
      expect(compareSelect(lastYear.html)).toEqual({ options: ["previous", "lastYear"], selected: "lastYear" });
    });

    it(`${locale}: a stale compare=none URL still renders the «Немає періоду порівняння» empty state (no crash)`, async () => {
      use(locale);
      const p = await pages();
      const r = await renderPage(p.analytics, `http://localhost/demo/analytics?tab=compare&${NOV}&compare=none`, { actor: OWNER, locale, path: "analytics" });
      expect(r.status).toBe(200);
      expect((r.loaderData as { compare: { noBase: boolean } }).compare.noBase).toBe(true);
      expect(r.html).toContain('data-testid="analytics-compare-no-base"');
      expect(r.html).toContain(DICTIONARIES[locale]["analytics.compare.noBase"]!);
      expect(compareSelect(r.html)).toEqual({ options: ["none", "previous", "lastYear"], selected: "none" });
    });
  }

  it("other PeriodBar users keep all three modes (analytics «Прибуток» / «Продажі», «Фінанси», «Звіт P&L»)", async () => {
    use();
    const p = await pages();
    for (const [page, url, path] of [
      [p.analytics, `http://localhost/demo/analytics?tab=profit&${NOV}`, "analytics"],
      [p.analytics, `http://localhost/demo/analytics?tab=sales&${NOV}`, "analytics"],
      [p.finance, `http://localhost/demo/finance?${NOV}&compare=previous`, "finance"],
      [p.pnl, `http://localhost/demo/finance/pnl?${NOV}&compare=lastYear`, "finance/pnl"],
    ] as const) {
      const r = await renderPage(page, url, { actor: OWNER, path });
      expect(r.status, url).toBe(200);
      expect(compareSelect(r.html)?.options, url).toEqual(["none", "previous", "lastYear"]);
    }
  });
});
