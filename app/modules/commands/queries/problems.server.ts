/**
 * Етап 7 (S7-1): `ot_problems_summary` — відкриті проблеми, згруповані за кодом (docs/stage7-design.md §5.1 №3).
 *
 * Класифікація — ті самі чисті функції, що й розділ «Проблеми» (queryProblems): problemCategory / problemSource
 * (problems/categories.ts); «відкрита» — issues.status = 'open'; країна — країна доставки замовлення; «є пропозиція» —
 * непорожній suggestion.candidates (як фільтр hasSuggestion). queryProblems групує за замовленням і робить 5 запитів, тож
 * зведення за кодом — один згрупований запит (код × серйозність) + один запит кількості різних замовлень. Кодів —
 * десятки, тож категорія/джерело фільтруються в коді тими самими функціями.
 *
 * Вихід — коди, лічильники, до 3 номерів замовлень на групу. Значень полів (адреса, телефон) немає.
 */
import { sql, type SQL } from "drizzle-orm";
import { PROBLEM_CATEGORIES, problemCategory, problemSource, type ProblemCategory } from "~/modules/problems/categories";
import type { ServiceContext } from "~/server/types";
import type { ToolOutput, ToolParsedInput } from "../catalog";
import { RESPONSE_LIST_LIMITS as L } from "../limits";
import { appLink, pathWithQuery } from "../projections/links";
import { andAll, sqlList } from "./order-sql.server";

type Input = ToolParsedInput<"ot_problems_summary">;
type Output = ToolOutput<"ot_problems_summary">;

const PROBLEM_CODE_RE = /^[A-Z][A-Z0-9_]{2,63}$/;

interface GroupRow extends Record<string, unknown> {
  code: string;
  severity: "error" | "warning";
  issues: number;
  orders: number;
  with_suggestion: number;
  samples: string[] | null;
  first_at: Date | string;
}

const rowsOf = <T>(r: unknown): T[] => ((r as { rows?: T[] }).rows ?? (r as T[]));

export async function loadProblemsSummary(ctx: ServiceContext, input: Input): Promise<Output> {
  const base: SQL[] = [sql`i."status" = 'open'`];
  if (input.country) base.push(sql`o."ship_country_code" = ${input.country}`);
  if (input.severity) base.push(sql`i."severity" = ${input.severity}`);
  const rows = rowsOf<GroupRow>(
    await ctx.db.execute(sql`select i."code" as code, i."severity" as severity, count(*)::int as issues,
        count(distinct i."order_id")::int as orders,
        count(*) filter (where (case when jsonb_typeof(i."suggestion" -> 'candidates') = 'array' then jsonb_array_length(i."suggestion" -> 'candidates') else 0 end) > 0)::int as with_suggestion,
        (array_agg(o."order_number" order by o."placed_at" asc, o."order_number" asc) filter (where o."order_number" is not null))[1:${sql.raw(String(L.groupSamples))}] as samples,
        min(i."created_at") as first_at
      from "issues" i left join "orders" o on o."id" = i."order_id"
      where ${andAll(base)}
      group by i."code", i."severity"`),
  );
  const matchesSource = (code: string) => !input.source || problemSource(code) === input.source;
  const matchesCategory = (code: string) => !input.category || problemCategory(code) === input.category;
  // byCategory — з усіма фільтрами, крім категорії (як фасети сторінки «Проблеми»).
  const byCategoryMap = new Map<ProblemCategory, number>();
  for (const r of rows) {
    if (!matchesSource(r.code)) continue;
    const cat = problemCategory(r.code);
    byCategoryMap.set(cat, (byCategoryMap.get(cat) ?? 0) + Number(r.issues));
  }
  const matched = rows.filter((r) => matchesSource(r.code) && matchesCategory(r.code));
  const codes = [...new Set(matched.map((r) => r.code))];
  let orderCount = 0;
  if (codes.length > 0) {
    const [c] = rowsOf<{ n: number }>(
      await ctx.db.execute(sql`select count(distinct i."order_id")::int as n from "issues" i left join "orders" o on o."id" = i."order_id"
        where ${andAll([...base, sql`i."code" in ${sqlList(codes)}`])}`),
    );
    orderCount = Number(c?.n ?? 0);
  }
  // Спершу помилки, далі — більше проблем, далі — найстаріші (як порядок «Проблем»: помилки й старші першими).
  const sorted = [...matched].sort(
    (a, b) =>
      Number(b.severity === "error") - Number(a.severity === "error") ||
      Number(b.issues) - Number(a.issues) ||
      new Date(a.first_at).getTime() - new Date(b.first_at).getTime() ||
      (a.code < b.code ? -1 : 1),
  );
  const limit = Math.min(input.limit ?? L.problemGroups, L.problemGroups);
  const groups = sorted
    .filter((r) => PROBLEM_CODE_RE.test(r.code))
    .slice(0, limit)
    .map((r) => ({
      code: r.code,
      category: problemCategory(r.code),
      source: problemSource(r.code),
      severity: r.severity,
      count: Number(r.issues),
      orders: Number(r.orders),
      withSuggestion: Number(r.with_suggestion),
      sampleOrderNumbers: (r.samples ?? []).filter((n): n is string => typeof n === "string").slice(0, L.groupSamples),
    }));
  return {
    totalOpen: matched.reduce((s, r) => s + Number(r.issues), 0),
    orders: orderCount,
    byCategory: PROBLEM_CATEGORIES.filter((c) => (byCategoryMap.get(c) ?? 0) > 0).map((c) => ({ category: c, count: byCategoryMap.get(c)! })),
    groups,
    truncated: sorted.length > groups.length,
    links: [
      appLink(pathWithQuery("/problems", { category: input.category, source: input.source, severity: input.severity, country: input.country }), "Problems"),
    ],
  };
}
