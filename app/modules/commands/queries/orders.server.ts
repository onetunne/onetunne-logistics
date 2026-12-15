/**
 * Етап 7 (S7-1): `ot_orders_find` — список замовлень за фільтрами (docs/stage7-design.md §5.1 №1).
 *
 * Семантика фільтрів — як в інструменті асистента `find_orders` (modules/assistant/tools.server.ts): активна
 * накладна — creating/created/unknown; noWaybill=false — з активною накладною; hasProblems — відкриті проблеми;
 * сортування — найновіші першими (placed_at ↓, номер ↓). Відмінність (фінальний огляд етапу 7, №1): noWaybill=true —
 * лише замовлення, яким ЩЕ ПОТРІБНА накладна: статус до передачі перевізнику (PRE_HANDOVER_STATUSES) і без активної
 * накладної. Передані / доставлені / скасовані (зокрема імпортовані з Shopify як виконані — handed_to_carrier без
 * накладної, «Відправлено поза застосунком», демо-історія продажів) сюди не потрапляють.
 * Фільтри, спільні з масовими операціями (статуси, країна, категорія проблеми, дати, пріоритет, затримка), —
 * bulkFilterConditions (bulk-operations/filter.server.ts). Тож «замовлення без накладної в DE» тут і на сторінці
 * /bulk/waybills.create (типові статуси VALIDATABLE_STATUSES) — ті самі, крім двох рідкісних станів: замовлення черги
 * пакування, чию накладну скасували (тут є — накладна потрібна, вкладка «Потрібна накладна»; на сторінці — ні,
 * createWaybill вимагає awaiting_review), і перевірене замовлення з накладною creating/unknown (тут немає; на сторінці —
 * заблоковане «активна накладна»). Два запити: кількість + рядки.
 *
 * Вихід — лише номер, статус, ISO-код країни, дата (Київ), пріоритет, стан накладної, лічильник і коди проблем, затримка.
 * Персональних полів запит не вибирає взагалі.
 */
import { sql, type SQL } from "drizzle-orm";
import type { OrderStatus } from "~/domain/order-status";
import { businessDate } from "~/modules/warehouse/dates";
import type { ServiceContext } from "~/server/types";
import { bulkFilterToQuery, type BulkFilter, type ToolOutput, type ToolParsedInput } from "../catalog";
import { RESPONSE_LIST_LIMITS } from "../limits";
import { appLink, pathWithQuery } from "../projections/links";
import type { DelayKind } from "../types";
import { waybillScopeFilter } from "~/modules/bulk-operations/candidates.server";
import { bulkFilterConditions } from "~/modules/bulk-operations/filter.server";
import { loadTrackingOutage, type TrackingOutage } from "~/modules/monitoring/tracking-outage.server";
import { VALIDATABLE_STATUSES } from "~/modules/orders/workflow.server";
import { PACKING_QUEUE_STATUSES } from "~/modules/packing/constants";
import { ACTIVE_WAYBILL_EXISTS, andAll, delayKindSql, hasOpenIssueCode, OPEN_ISSUE_CODES, OPEN_ISSUES_COUNT, priorityCode, sqlList, WAYBILL_STATE } from "./order-sql.server";

type Input = ToolParsedInput<"ot_orders_find">;
type Output = ToolOutput<"ot_orders_find">;

/**
 * Статуси до передачі перевізнику — замовленню в них ще потрібна накладна, якщо активної немає: перевірка даних
 * (VALIDATABLE_STATUSES: paid, awaiting_review, needs_correction) + черга пакування (PACKING_QUEUE_STATUSES:
 * waybill_created, awaiting_picking, packed — накладну скасували). Той самий набір, що типовий для orders.resync
 * (bulk-operations/candidates.server.ts).
 */
export const PRE_HANDOVER_STATUSES: readonly OrderStatus[] = [...VALIDATABLE_STATUSES, ...PACKING_QUEUE_STATUSES];

/** Поля входу, що збігаються з фільтром масових операцій (та сама семантика — bulkFilterConditions S7-3). */
export function bulkFilterOf(input: Input): BulkFilter {
  return {
    ...(input.status?.length ? { status: input.status } : {}),
    ...(input.country ? { country: input.country } : {}),
    ...(input.problemCategory ? { problemCategory: input.problemCategory } : {}),
    ...(input.placedFrom ? { placedFrom: input.placedFrom } : {}),
    ...(input.placedTo ? { placedTo: input.placedTo } : {}),
    ...(input.priority ? { priority: input.priority } : {}),
    ...(input.delay ? { delay: input.delay } : {}),
  };
}

/** Умови фільтра (спільні для кількості й рядків); outage — поточні збої опитування перевізників (затримки відстеження). */
export function ordersFindConditions(input: Input, now: Date, outage?: TrackingOutage): SQL[] {
  const conds: SQL[] = [...bulkFilterConditions(bulkFilterOf(input), now, outage)];
  if (input.problemCode) conds.push(hasOpenIssueCode(input.problemCode));
  if (input.hasProblems === true) conds.push(sql`${OPEN_ISSUES_COUNT} > 0`);
  if (input.hasProblems === false) conds.push(sql`${OPEN_ISSUES_COUNT} = 0`);
  // Без накладної = накладна ще потрібна: до передачі перевізнику (не передані / доставлені / скасовані) і без активної.
  if (input.noWaybill === true) conds.push(sql`not ${ACTIVE_WAYBILL_EXISTS}`, sql`"orders"."status" in ${sqlList(PRE_HANDOVER_STATUSES)}`);
  if (input.noWaybill === false) conds.push(ACTIVE_WAYBILL_EXISTS);
  return conds;
}

interface Row extends Record<string, unknown> {
  order_number: string;
  status: OrderStatus;
  country: string | null;
  placed_at: Date | string;
  priority: number;
  waybill: "none" | "in_progress" | "active" | "needs_review";
  open_problems: number;
  problem_codes: string[] | null;
  delay: DelayKind | null;
}

const rowsOf = <T>(r: unknown): T[] => ((r as { rows?: T[] }).rows ?? (r as T[]));

export async function findOrdersForCommand(ctx: ServiceContext, input: Input): Promise<Output> {
  const now = ctx.now();
  // Збій опитування перевізника: «статус без змін» / «не передано» — станом на початок збою (як детектор і бот).
  const outage = await loadTrackingOutage(ctx);
  const where = andAll(ordersFindConditions(input, now, outage));
  const limit = Math.min(input.limit ?? RESPONSE_LIST_LIMITS.orders, RESPONSE_LIST_LIMITS.orders);
  const [totalRes] = rowsOf<{ c: number }>(await ctx.db.execute(sql`select count(*)::int as c from "orders" where ${where}`));
  const rows = rowsOf<Row>(
    await ctx.db.execute(sql`select "orders"."order_number" as order_number, "orders"."status" as status,
      "orders"."ship_country_code" as country, "orders"."placed_at" as placed_at, "orders"."priority" as priority,
      ${WAYBILL_STATE} as waybill, ${OPEN_ISSUES_COUNT} as open_problems, ${OPEN_ISSUE_CODES} as problem_codes,
      ${delayKindSql(now, outage)} as delay
      from "orders" where ${where}
      order by "orders"."placed_at" desc, "orders"."order_number" desc limit ${limit}`),
  );
  const total = Number(totalRes?.c ?? 0);
  return {
    total,
    returned: rows.length,
    truncated: total > rows.length,
    orders: rows.map((r) => ({
      orderNumber: r.order_number,
      status: r.status,
      countryCode: r.country?.trim().toUpperCase() || null,
      placedOn: businessDate(new Date(r.placed_at)),
      priority: priorityCode(Number(r.priority)),
      waybill: r.waybill,
      openProblems: Number(r.open_problems),
      problemCodes: (r.problem_codes ?? []).filter((c) => /^[A-Z][A-Z0-9_]{2,63}$/.test(c)).slice(0, RESPONSE_LIST_LIMITS.orderRowProblemCodes),
      delay: r.delay,
    })),
    results: ordersLinks(input),
  };
}

/**
 * Посилання: список замовлень (фільтри сторінки «Замовлення»); без накладної — масове створення з тим самим фільтром,
 * але без статусів типового набору виду (waybillScopeFilter — як посилання ot_bulk_candidates; фінальний огляд).
 */
function ordersLinks(input: Input): Output["results"] {
  const links: Output["results"] = [
    appLink(
      pathWithQuery("/orders", {
        status: input.status?.length === 1 ? input.status[0] : undefined,
        country: input.country,
        problems: input.hasProblems === true,
      }),
    ),
  ];
  if (input.problemCategory || input.problemCode) {
    links.push(appLink(pathWithQuery("/problems", { category: input.problemCategory, country: input.country })));
  }
  if (input.noWaybill === true) {
    const filter = waybillScopeFilter(bulkFilterOf(input));
    const q = bulkFilterToQuery(filter);
    links.push(appLink(q ? `/bulk/waybills.create?${q}` : "/bulk/waybills.create"));
  }
  return links;
}
