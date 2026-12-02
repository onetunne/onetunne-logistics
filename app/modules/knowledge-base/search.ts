/**
 * Етап 7 (S7-1): пошук у базі знань ONE TUNNE (D14, docs/stage7-design.md §13) — простий детермінований пошук за
 * ключовими словами й темами, без зовнішніх сервісів і без запису запиту (текст питання нікуди не зберігається).
 *
 * - Токени: літери/цифри (Unicode), нижній регістр, «ʼ'’» прибираються; слова < 2 символів і службові — пропускаються.
 * - Збіг: префікс основи (перші ≤ 5 символів слова запиту ↔ ключове слово/слово заголовка/підсумку), щоб українські
 *   відмінки («накладну», «накладних») знаходили «накладн».
 * - Бали: ключове слово 3, заголовок 2, підсумок 1; тема з входу — фільтр; однакові бали — за slug.
 * - Мова: бажана (або визначена за письмом запиту: кирилиця → uk); кожна стаття — один раз (бажана мова, інакше інша).
 * - Аудиторія: статті `owner` — лише коли викликач дозволив (власник із доступом до фінансів).
 *
 * CuratedKnowledgeBase — реалізація контракту KnowledgeBase (integrations/knowledge/types.ts) замість NullKnowledgeBase
 * для майбутнього помічника підтримки (етап 10): лише статті `all`, текст — підсумок статті.
 */
import type { KnowledgeBase, KnowledgeSearchOptions, KnowledgeSearchResult } from "~/integrations/knowledge/types";
import { EN_ARTICLES } from "./articles/en";
import { UK_ARTICLES } from "./articles/uk";
import type { HelpArticle, HelpLanguage, HelpTopic } from "./types";

export const HELP_ARTICLES: readonly HelpArticle[] = [...UK_ARTICLES, ...EN_ARTICLES];
export const HELP_SOURCE_ID = "onetunne-help";
const MAX_QUERY_CHARS = 200;
const STEM_CHARS = 5;

const STOPWORDS = new Set([
  // uk
  "як", "що", "де", "чи", "це", "та", "і", "й", "в", "у", "на", "до", "з", "із", "зі", "для", "по", "про", "мені", "мій", "моя",
  "моє", "мої", "яка", "який", "яке", "які", "коли", "чому", "можна", "треба", "потрібно", "зробити", "мене", "ми", "нам",
  // en
  "how", "what", "where", "when", "why", "the", "a", "an", "to", "of", "in", "on", "for", "do", "does", "can", "i", "my", "is",
  "are", "and", "or", "with", "me", "we", "our", "it", "this", "that", "be", "should", "need",
]);

export function tokenize(text: string): string[] {
  return text
    .slice(0, MAX_QUERY_CHARS)
    .toLowerCase()
    .replace(/[ʼ'’`]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

const stem = (t: string) => t.slice(0, STEM_CHARS);

/** Збіг слова запиту зі словом статті: однакова основа (обидва префікси ≤ 5 символів) або одне — префікс іншого. */
function matches(queryToken: string, word: string): boolean {
  if (word.length < 2) return false;
  const q = stem(queryToken);
  return word.startsWith(q) || (word.length >= 3 && queryToken.startsWith(word));
}

function wordsOf(text: string): string[] {
  return text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

interface Indexed {
  article: HelpArticle;
  keywords: string[];
  title: string[];
  summary: string[];
}

const INDEX: readonly Indexed[] = HELP_ARTICLES.map((a) => ({
  article: a,
  keywords: a.keywords.flatMap((k) => wordsOf(k)),
  title: wordsOf(a.title),
  summary: wordsOf(a.summary),
}));

export function scoreArticle(entry: Pick<Indexed, "keywords" | "title" | "summary">, tokens: readonly string[]): number {
  let score = 0;
  for (const t of tokens) {
    if (entry.keywords.some((w) => matches(t, w))) score += 3;
    if (entry.title.some((w) => matches(t, w))) score += 2;
    if (entry.summary.some((w) => matches(t, w))) score += 1;
  }
  return score;
}

/** Мова за письмом запиту: є кирилиця → uk, інакше en. */
export function detectLanguage(query: string): HelpLanguage {
  return /[Ѐ-ӿ]/.test(query) ? "uk" : "en";
}

export interface HelpSearchOptions {
  language?: HelpLanguage;
  topic?: HelpTopic;
  /** true — включати статті для власника (фінанси); викликач перевіряє canFinance. */
  includeOwnerArticles: boolean;
  limit: number;
}

export interface HelpSearchHit {
  article: HelpArticle;
  score: number;
}

/** Пошук статей: ≤ limit, кожен slug — один раз (бажана мова), найкращі першими. */
export function searchArticles(query: string, opts: HelpSearchOptions): { total: number; hits: HelpSearchHit[] } {
  const tokens = tokenize(query);
  const language = opts.language ?? detectLanguage(query);
  const best = new Map<string, HelpSearchHit>();
  for (const entry of INDEX) {
    const a = entry.article;
    if (a.audience === "owner" && !opts.includeOwnerArticles) continue;
    if (opts.topic && a.topic !== opts.topic) continue;
    const score = tokens.length ? scoreArticle(entry, tokens) : 0;
    // Без слів запиту, але з темою — усі статті теми (найкорисніше, що можна показати).
    if (score === 0 && !(tokens.length === 0 && opts.topic)) continue;
    const prev = best.get(a.slug);
    const better = !prev || score > prev.score || (score === prev.score && a.language === language && prev.article.language !== language);
    if (better) best.set(a.slug, { article: a, score });
  }
  // Для кожного slug — стаття бажаною мовою, якщо є (бали однакові для перекладів з рівноцінними словами не гарантовано).
  const hits = [...best.values()].map((h) => {
    if (h.article.language === language) return h;
    const translated = HELP_ARTICLES.find((x) => x.slug === h.article.slug && x.language === language);
    return translated ? { article: translated, score: h.score } : h;
  });
  hits.sort((x, y) => y.score - x.score || (x.article.slug < y.article.slug ? -1 : 1));
  return { total: hits.length, hits: hits.slice(0, Math.max(0, opts.limit)) };
}

/** Реалізація KnowledgeBase (для помічника підтримки, етап 10): лише статті для всіх, без статей власника. */
export class CuratedKnowledgeBase implements KnowledgeBase {
  async search(query: string, options: KnowledgeSearchOptions): Promise<KnowledgeSearchResult[]> {
    const language = options.language === "uk" || options.language === "en" ? options.language : undefined;
    const { hits } = searchArticles(query, { language, includeOwnerArticles: false, limit: Math.min(Math.max(options.limit, 0), 10) });
    const max = hits.reduce((m, h) => Math.max(m, h.score), 0) || 1;
    return hits
      .filter((h) => !options.tags?.length || options.tags.some((t) => t === h.article.topic || h.article.keywords.includes(t)))
      .map((h) => ({
        document: {
          id: `${h.article.slug}:${h.article.language}`,
          sourceId: HELP_SOURCE_ID,
          language: h.article.language,
          title: h.article.title,
          content: h.article.summary,
          tags: [h.article.topic, ...h.article.keywords],
        },
        score: Math.round((h.score / max) * 1000) / 1000,
      }));
  }
}
