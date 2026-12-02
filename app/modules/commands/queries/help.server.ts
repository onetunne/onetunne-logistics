/**
 * Етап 7 (S7-1): `ot_help` — довідка ONE TUNNE (docs/stage7-design.md §5.1 №16, §13). До 3 статей (підсумок + посилання на
 * сторінки), бажаною мовою; статті про фінанси — лише власнику (canFinance). Текст запиту нікуди не записується
 * (журнал зберігає лише SHA-256 входу).
 */
import { canFinance } from "~/modules/finance/core/access.server";
import { searchArticles } from "~/modules/knowledge-base/search";
import type { ServiceContext } from "~/server/types";
import type { ToolOutput, ToolParsedInput } from "../catalog";
import { RESPONSE_LIST_LIMITS } from "../limits";
import { appLink } from "../projections/links";

type Output = ToolOutput<"ot_help">;

/** Скільки статей повертає ot_help (≤ RESPONSE_LIST_LIMITS.helpArticles у схемі; доручення S7-1 — 3). */
export const HELP_RESULT_LIMIT = Math.min(3, RESPONSE_LIST_LIMITS.helpArticles);

export async function searchHelp(ctx: ServiceContext, input: ToolParsedInput<"ot_help">): Promise<Output> {
  const { total, hits } = searchArticles(input.query, {
    ...(input.language ? { language: input.language } : {}),
    ...(input.topic ? { topic: input.topic } : {}),
    includeOwnerArticles: canFinance(ctx.actor, "view"),
    limit: HELP_RESULT_LIMIT,
  });
  const results: Output["results"] = [];
  const seen = new Set<string>();
  for (const h of hits) {
    for (const l of h.article.links) {
      if (results.length >= RESPONSE_LIST_LIMITS.links || seen.has(l.path)) continue;
      seen.add(l.path);
      results.push(appLink(l.path));
    }
  }
  if (results.length === 0) results.push(appLink("/"));
  return {
    total,
    articles: hits.map((h) => ({ slug: h.article.slug, title: h.article.title, summary: h.article.summary, language: h.article.language, topic: h.article.topic })),
    results,
  };
}
