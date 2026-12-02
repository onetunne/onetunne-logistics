/**
 * Етап 7 (S7-1): база знань ONE TUNNE (D14, docs/stage7-design.md §13) і інструмент ot_help:
 * - 10–20 статей кожною мовою, ті самі slug і теми uk/en, підсумок ≤ 600, заголовок ≤ 80, посилання — наявні сторінки;
 * - без персональних даних (email, телефони, «Shopify user …», реальні імена з демо);
 * - пошук: українські відмінки, англійська, тема, бажана мова, детермінованість, ≤ 3 результати;
 * - статті власника (фінанси) — лише власнику; CuratedKnowledgeBase (контракт KnowledgeBase) їх не віддає ніколи.
 */
import fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HELP_TOPICS } from "~/modules/commands/catalog";
import { executeCommand } from "~/modules/commands/dispatch.server";
import { EN_ARTICLES } from "~/modules/knowledge-base/articles/en";
import { UK_ARTICLES } from "~/modules/knowledge-base/articles/uk";
import { CuratedKnowledgeBase, detectLanguage, HELP_ARTICLES, searchArticles, tokenize } from "~/modules/knowledge-base/search";
import { createTestEnv, OWNER, STAFF, type TestEnv } from "../../helpers";

describe("articles", () => {
  it("10–20 per language, same slugs / topics / audience in uk and en", () => {
    for (const list of [UK_ARTICLES, EN_ARTICLES]) {
      expect(list.length).toBeGreaterThanOrEqual(10);
      expect(list.length).toBeLessThanOrEqual(20);
    }
    const key = (a: (typeof UK_ARTICLES)[number]) => `${a.slug}|${a.topic}|${a.audience}`;
    expect(UK_ARTICLES.map(key).sort()).toEqual(EN_ARTICLES.map(key).sort());
    expect(new Set(UK_ARTICLES.map((a) => a.slug)).size).toBe(UK_ARTICLES.length);
  });

  it("limits, topics, links to existing routes", () => {
    const routes = fs.readFileSync("app/routes.ts", "utf8");
    for (const a of HELP_ARTICLES) {
      expect(a.slug).toMatch(/^[a-z0-9][a-z0-9-]{1,63}$/);
      expect([...a.title].length, a.slug).toBeLessThanOrEqual(80);
      expect([...a.summary].length, a.slug).toBeLessThanOrEqual(600);
      expect(HELP_TOPICS).toContain(a.topic);
      expect(a.keywords.length).toBeGreaterThan(2);
      expect(a.links.length).toBeGreaterThan(0);
      expect(a.links.length).toBeLessThanOrEqual(2);
      for (const l of a.links) {
        const first = l.path.split("?")[0]!.split("/").filter(Boolean)[0];
        if (first && first !== "bulk") expect(routes, `${a.slug} → ${l.path}`).toContain(`"${first}`);
        expect(l.name).toMatch(/^[A-Za-z0-9 #:/().,'_-]+$/);
      }
    }
    expect(HELP_ARTICLES.filter((a) => a.topic === "finance").every((a) => a.audience === "owner")).toBe(true);
  });

  it("no personal data in the texts", () => {
    const text = JSON.stringify(HELP_ARTICLES);
    expect(text).not.toMatch(/@[a-z0-9-]+\.[a-z]{2,}/i);
    expect(text).not.toMatch(/\+\d[\d\s-]{6,}/);
    expect(text).not.toMatch(/Hoffmann|Nowak|Musterstra|Shopify user \d/);
  });
});

describe("search", () => {
  it("Ukrainian inflections and English queries find the right article first", () => {
    const cases: Array<[string, string]> = [
      ["як створити накладну", "create-waybill"],
      ["скасувати накладну", "cancel-reissue-waybill"],
      ["масово створити накладні для сотні замовлень", "bulk-waybills"],
      ["виправити індекс і телефон", "fix-address-phone"],
      ["how do I cancel a waybill", "cancel-reissue-waybill"],
      ["print labels", "print-documents"],
      ["production batch receipt", "production-batches"],
      ["what can sidekick do", "sidekick-usage"],
    ];
    for (const [q, slug] of cases) {
      const { hits } = searchArticles(q, { includeOwnerArticles: false, limit: 3 });
      expect(hits[0]?.article.slug, q).toBe(slug);
      expect(hits[0]!.article.language).toBe(detectLanguage(q));
    }
  });

  it("topic filter, preferred language, ≤ limit, deterministic, stopwords only → nothing", () => {
    const a = searchArticles("waybill", { includeOwnerArticles: false, limit: 3, language: "uk" });
    expect(a.hits.every((h) => h.article.language === "uk")).toBe(true);
    expect(a.hits.length).toBeLessThanOrEqual(3);
    expect(searchArticles("waybill", { includeOwnerArticles: false, limit: 3, language: "uk" })).toEqual(a);
    const topic = searchArticles("status", { includeOwnerArticles: false, limit: 5, topic: "orders" });
    expect(topic.hits.every((h) => h.article.topic === "orders")).toBe(true);
    expect(searchArticles("як що де", { includeOwnerArticles: false, limit: 3 }).hits).toEqual([]);
    expect(tokenize("Як СТВОРИТИ накладну?")).toEqual(["створити", "накладну"]);
  });

  it("owner-only articles need includeOwnerArticles; CuratedKnowledgeBase never returns them", async () => {
    expect(searchArticles("прибуток фінанси", { includeOwnerArticles: false, limit: 3 }).hits.every((h) => h.article.audience === "all")).toBe(true);
    expect(searchArticles("прибуток фінанси", { includeOwnerArticles: true, limit: 3 }).hits[0]?.article.slug).toBe("finance-access");
    const kb = new CuratedKnowledgeBase();
    const res = await kb.search("finance profit close month", { language: "en", limit: 10 });
    for (const r of res) expect(HELP_ARTICLES.find((a) => `${a.slug}:${a.language}` === r.document.id)?.audience).toBe("all");
    const wb = await kb.search("скасувати накладну", { language: "uk", limit: 2 });
    expect(wb[0]?.document.id).toBe("cancel-reissue-waybill:uk");
    expect(wb[0]?.score).toBe(1);
  });
});

describe("ot_help through the dispatcher", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
  });
  afterAll(async () => {
    await env.close();
  });

  it("≤ 3 snippets with app links; finance articles only for the owner", async () => {
    const r = await executeCommand(env.ctx(STAFF), { channel: "sidekick", name: "ot_help", input: { query: "накладна статус фінанси прибуток" } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const out = r.output as { articles: Array<{ slug: string; topic: string }>; results: Array<Record<string, string>> };
    expect(out.articles.length).toBeGreaterThan(0);
    expect(out.articles.length).toBeLessThanOrEqual(3);
    expect(out.articles.some((a) => a.topic === "finance")).toBe(false);
    // Посилання на сторінки — форма «embedded app link» (лише url з app://app/…), без повторів.
    expect(out.results.length).toBeGreaterThan(0);
    for (const l of out.results) {
      expect(Object.keys(l)).toEqual(["url"]);
      expect(l.url).toMatch(/^app:\/\/app\//);
    }
    expect(new Set(out.results.map((l) => l.url)).size).toBe(out.results.length);
    const o = await executeCommand(env.ctx(OWNER), { channel: "sidekick", name: "ot_help", input: { query: "фінанси прибуток", topic: "finance" } });
    expect(o.ok && (o.output as { articles: Array<{ topic: string }> }).articles.every((a) => a.topic === "finance")).toBe(true);
    expect(o.ok && (o.output as { articles: unknown[] }).articles.length).toBeGreaterThan(0);
  });
});
