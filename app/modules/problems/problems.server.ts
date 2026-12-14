import { and, asc, desc, eq, ilike, inArray, isNotNull, isNull, like, notInArray, notLike, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { issues, orders, shipments } from "~/db/schema";
import type { OrderStatus } from "~/domain/order-status";
import { requirePermission } from "~/domain/permissions";
import { DomainError } from "~/lib/errors";
import { ISSUE_PRIORITIES, MONITORING_ISSUE_CODES, PICKING_ALERT_CODES, integrationOfFingerprint, type IssuePriority, type MonitoredIntegration } from "~/modules/monitoring/codes";
import type { ServiceContext } from "~/server/types";
import { dismissProblem } from "./actions.server";
import { effectivePriority, HIGH_PRIORITY_CODES, PICKING_MIN_PRIORITY } from "./priority";
import {
  PROBLEM_CATEGORIES,
  TRACKING_CODES,
  WAREHOUSE_CODES,
  categoryCodeFilter,
  problemCategory,
  problemSource,
  type ProblemCategory,
  type ProblemSource,
} from "./categories";
import { MAX_BULK_ORDERS, MAX_PROBLEM_QUERY_LENGTH, PROBLEM_PAGE_SIZE } from "./limits";

export { MAX_BULK_ORDERS, MAX_PROBLEM_QUERY_LENGTH, PROBLEM_PAGE_SIZE };

/**
 * Запити розділу «Проблеми»: проблеми, згруповані за замовленням, з фільтрами, лічильниками для
 * швидких фільтрів і посторінковим виведенням (за замовленнями). Кількість запитів не залежить від
 * кількості замовлень на сторінці (без N+1).
 */

export type ProblemTab = "open" | "closed";
export type ProblemSeverity = "error" | "warning";

export interface ProblemFilter {
  /** open — відкриті; closed — вирішені або приховані. */
  tab?: ProblemTab;
  category?: ProblemCategory | null;
  severity?: ProblemSeverity | null;
  /** Країна доставки замовлення (ISO 3166-1 alpha-2). */
  country?: string | null;
  source?: ProblemSource | null;
  /** Лише проблеми із запропонованими варіантами виправлення. */
  hasSuggestion?: boolean;
  /** Пошук за номером замовлення (частковий збіг). */
  q?: string | null;
  /** Центр проблем: пріоритет (effectivePriority), перевізник накладної замовлення, код причини. */
  priority?: IssuePriority | null;
  carrier?: string | null;
  code?: string | null;
  page?: number;
  pageSize?: number;
}

export interface ProblemIssue {
  id: string;
  code: string;
  category: ProblemCategory;
  source: ProblemSource;
  severity: ProblemSeverity;
  /** Пріоритет центру проблем (priority.ts effectivePriority). */
  priority: IssuePriority;
  /** Рівень погіршення умови контролю (0 — не застосовується). */
  level: number;
  field: string | null;
  params: Record<string, string | number>;
  suggestion: { field: string; candidates: string[] } | null;
  /** INTEGRATION_ERROR: інтеграція (з fingerprint). */
  integration: MonitoredIntegration | null;
  /** Перевізник накладної проблеми (код), якщо проблема прив'язана до накладної. */
  carrier: string | null;
  createdAt: Date;
  /** Коли детектор востаннє підтвердив умову (контроль доставки й інтеграцій). */
  lastSeenAt: Date | null;
  resolvedAt: Date | null;
  resolvedBy: string | null;
  resolution: string | null;
}

export interface ProblemGroup {
  orderId: string | null;
  orderNumber: string | null;
  orderStatus: OrderStatus | null;
  countryCode: string | null;
  errorCount: number;
  warningCount: number;
  /** Найвищий пріоритет проблем групи (за фільтрами). */
  priority: IssuePriority;
  issues: ProblemIssue[];
}

export interface ProblemFacets {
  /** Кількість проблем за категоріями (з урахуванням усіх фільтрів, крім категорії). */
  categories: Record<ProblemCategory, number>;
  /** Кількість проблем за серйозністю (з урахуванням усіх фільтрів, крім серйозності). */
  severities: Record<ProblemSeverity, number>;
  /** Кількість проблем за пріоритетом (з урахуванням усіх фільтрів, крім пріоритету). */
  priorities: Record<IssuePriority, number>;
}

export interface ProblemQueryResult {
  groups: ProblemGroup[];
  /** Кількість замовлень (груп) і проблем, що відповідають усім фільтрам. */
  totalGroups: number;
  totalIssues: number;
  page: number;
  pages: number;
  pageSize: number;
  facets: ProblemFacets;
  /** Країни доставки замовлень із проблемами на цій вкладці (для списку фільтра). */
  countries: string[];
  /** Перевізники накладних замовлень із проблемами на цій вкладці (коди, для списку фільтра). */
  carriers: string[];
  /** Коди причин на цій вкладці (для списку фільтра). */
  codes: string[];
}


function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

const sqlList = (values: readonly string[]): SQL => sql`(${sql.join(values.map((v) => sql`${v}`), sql`, `)})`;

/**
 * Пріоритет центру проблем у SQL — той самий розрахунок, що effectivePriority (priority.ts; тест перевіряє збіг):
 * контроль — збережений; комплектація — щонайменше «Високий»; коди HIGH_PRIORITY_CODES — «Високий»; решта — за
 * серйозністю (помилка — «Звичайний», попередження — «Низький»).
 */
export const effectivePrioritySql: SQL<number> = sql<number>`(case
  when ${issues.code} in ${sqlList(MONITORING_ISSUE_CODES)} then ${issues.priority}
  when ${issues.code} in ${sqlList(PICKING_ALERT_CODES)} then greatest(${issues.priority}, ${sql.raw(String(PICKING_MIN_PRIORITY))})
  when ${issues.code} in ${sqlList(HIGH_PRIORITY_CODES)} then 2
  when ${issues.severity} = 'error' then 1
  else 0 end)::int`;

/** Перевізник накладної замовлення (будь-якої, крім невдалих) — фільтр «Перевізник». */
function carrierCondition(carrier: string): SQL {
  return sql`exists (select 1 from ${shipments} s where s.order_id = ${issues.orderId} and s.carrier_code = ${carrier} and s.status <> 'failed')`;
}

const hasCandidates = sql`(case when jsonb_typeof(${issues.suggestion} -> 'candidates') = 'array' then jsonb_array_length(${issues.suggestion} -> 'candidates') else 0 end) > 0`;

function categoryCondition(category: ProblemCategory): SQL {
  const f = categoryCodeFilter(category);
  if ("include" in f) return f.include.length > 0 ? inArray(issues.code, f.include) : sql`false`;
  return f.exclude.length > 0 ? notInArray(issues.code, f.exclude) : sql`true`;
}

/** Те саме розбиття, що й problemSource (categories.ts): коди без префікса (відстеження, склад) — переліком. */
function sourceCondition(source: ProblemSource): SQL {
  const tracking = [...TRACKING_CODES];
  const warehouse = [...WAREHOUSE_CODES];
  const monitoring = [...MONITORING_ISSUE_CODES];
  switch (source) {
    case "monitoring":
      return inArray(issues.code, monitoring);
    case "tracking":
      return inArray(issues.code, tracking);
    case "warehouse":
      return warehouse.length > 0 ? inArray(issues.code, warehouse) : sql`false`;
    case "carrier":
      return and(like(issues.code, "CARRIER\\_%"), notInArray(issues.code, tracking))!;
    case "shopify":
      return like(issues.code, "SHOPIFY\\_%");
    case "validation":
      return and(
        notLike(issues.code, "CARRIER\\_%"),
        notLike(issues.code, "SHOPIFY\\_%"),
        notInArray(issues.code, [...tracking, ...warehouse, ...monitoring]),
      )!;
  }
}

/** Умови без категорії та серйозності (вони застосовуються окремо — для лічильників фасетів). */
function baseConditions(filter: ProblemFilter): SQL[] {
  const conditions: SQL[] = [
    filter.tab === "closed" ? inArray(issues.status, ["resolved", "dismissed"]) : eq(issues.status, "open"),
  ];
  if (filter.country) conditions.push(eq(orders.shipCountryCode, filter.country.toUpperCase()));
  if (filter.source) conditions.push(sourceCondition(filter.source));
  if (filter.hasSuggestion) conditions.push(hasCandidates);
  const q = filter.q?.trim().slice(0, MAX_PROBLEM_QUERY_LENGTH);
  if (q) conditions.push(ilike(orders.orderNumber, `%${escapeLike(q)}%`));
  if (filter.carrier) conditions.push(carrierCondition(filter.carrier));
  if (filter.code) conditions.push(eq(issues.code, filter.code));
  return conditions;
}

function emptyFacets(): ProblemFacets {
  return {
    categories: Object.fromEntries(PROBLEM_CATEGORIES.map((c) => [c, 0])) as Record<ProblemCategory, number>,
    severities: { error: 0, warning: 0 },
    priorities: { 0: 0, 1: 0, 2: 0, 3: 0 },
  };
}

function toPriority(value: unknown): IssuePriority {
  const n = Math.max(0, Math.min(3, Math.trunc(Number(value) || 0)));
  return (ISSUE_PRIORITIES as readonly number[]).includes(n) ? (n as IssuePriority) : 0;
}

async function loadFacets(db: DbOrTx, filter: ProblemFilter, base: SQL[]): Promise<ProblemFacets> {
  // Групування за сирими колонками (вираз пріоритету з параметрами PostgreSQL у GROUP BY не зіставляє) —
  // пріоритет рахується тим самим правилом у JS (effectivePriority).
  const rows = await db
    .select({ code: issues.code, severity: issues.severity, stored: issues.priority, value: sql<number>`count(*)::int` })
    .from(issues)
    .leftJoin(orders, eq(issues.orderId, orders.id))
    .where(and(...base))
    .groupBy(issues.code, issues.severity, issues.priority);
  const facets = emptyFacets();
  for (const r of rows) {
    const category = problemCategory(r.code);
    const priority = effectivePriority({ code: r.code, severity: r.severity, priority: r.stored });
    const n = Number(r.value);
    const okSeverity = !filter.severity || r.severity === filter.severity;
    const okCategory = !filter.category || category === filter.category;
    const okPriority = filter.priority === null || filter.priority === undefined || priority === filter.priority;
    if (okSeverity && okPriority) facets.categories[category] += n;
    if (okCategory && okPriority) facets.severities[r.severity] += n;
    if (okSeverity && okCategory) facets.priorities[priority] += n;
  }
  return facets;
}

const tabCondition = (tab: ProblemTab): SQL => (tab === "closed" ? inArray(issues.status, ["resolved", "dismissed"]) : eq(issues.status, "open"));

async function loadCountries(db: DbOrTx, tab: ProblemTab): Promise<string[]> {
  const rows = await db
    .selectDistinct({ code: orders.shipCountryCode })
    .from(issues)
    .innerJoin(orders, eq(issues.orderId, orders.id))
    .where(and(tabCondition(tab), isNotNull(orders.shipCountryCode)))
    .orderBy(asc(orders.shipCountryCode));
  return rows.map((r) => r.code).filter((c): c is string => Boolean(c));
}

/** Перевізники (коди) накладних замовлень із проблемами вкладки й коди причин — для списків фільтрів (один запит кожен). */
async function loadFilterLists(db: DbOrTx, tab: ProblemTab): Promise<{ carriers: string[]; codes: string[] }> {
  const [carrierRows, codeRows] = await Promise.all([
    db
      .selectDistinct({ carrier: shipments.carrierCode })
      .from(issues)
      .innerJoin(shipments, eq(shipments.orderId, issues.orderId))
      .where(and(tabCondition(tab), sql`${shipments.status} <> 'failed'`))
      .orderBy(asc(shipments.carrierCode)),
    db.selectDistinct({ code: issues.code }).from(issues).where(tabCondition(tab)).orderBy(asc(issues.code)),
  ]);
  return { carriers: carrierRows.map((r) => r.carrier), codes: codeRows.map((r) => r.code) };
}

export async function queryProblems(db: DbOrTx, filter: ProblemFilter = {}): Promise<ProblemQueryResult> {
  const tab: ProblemTab = filter.tab === "closed" ? "closed" : "open";
  const pageSize = Math.min(Math.max(filter.pageSize ?? PROBLEM_PAGE_SIZE, 1), 100);
  const base = baseConditions({ ...filter, tab });
  const conditions = [...base];
  if (filter.category) conditions.push(categoryCondition(filter.category));
  if (filter.severity) conditions.push(eq(issues.severity, filter.severity));
  if (filter.priority !== null && filter.priority !== undefined) conditions.push(sql`${effectivePrioritySql} = ${filter.priority}`);
  const where = and(...conditions);

  const [facets, countries, lists, [totals]] = await Promise.all([
    loadFacets(db, filter, base),
    loadCountries(db, tab),
    loadFilterLists(db, tab),
    db
      .select({
        groups: sql<number>`count(distinct coalesce(${issues.orderId}::text, ''))::int`,
        issues: sql<number>`count(*)::int`,
      })
      .from(issues)
      .leftJoin(orders, eq(issues.orderId, orders.id))
      .where(where),
  ]);
  const totalGroups = Number(totals?.groups ?? 0);
  const totalIssues = Number(totals?.issues ?? 0);
  const pages = Math.max(1, Math.ceil(totalGroups / pageSize));
  // Застаріле посилання на сторінку за межами списку → остання наявна сторінка.
  const page = Math.min(Math.max(filter.page ?? 1, 1), pages);

  // Відкриті: спершу найвищий пріоритет, далі замовлення з помилками, далі — з найстарішою проблемою.
  // Вирішені — найновіші першими.
  const hasErrors = sql<boolean>`bool_or(${issues.severity} = 'error')`;
  const maxPriority = sql<number>`max(${effectivePrioritySql})::int`;
  const groupRows = await db
    .select({
      orderId: issues.orderId,
      orderNumber: orders.orderNumber,
      orderStatus: orders.status,
      countryCode: orders.shipCountryCode,
      errorCount: sql<number>`count(*) filter (where ${issues.severity} = 'error')::int`,
      warningCount: sql<number>`count(*) filter (where ${issues.severity} = 'warning')::int`,
      priority: maxPriority,
    })
    .from(issues)
    .leftJoin(orders, eq(issues.orderId, orders.id))
    .where(where)
    .groupBy(issues.orderId, orders.orderNumber, orders.status, orders.shipCountryCode)
    .orderBy(
      ...(tab === "open"
        ? [desc(maxPriority), desc(hasErrors), asc(sql`min(${issues.createdAt})`)]
        : [sql`max(${issues.resolvedAt}) desc nulls last`]),
      asc(orders.orderNumber),
      asc(issues.orderId),
    )
    .limit(pageSize)
    .offset((page - 1) * pageSize);

  const orderIds = groupRows.map((g) => g.orderId).filter((id): id is string => id !== null);
  const includesNoOrder = groupRows.some((g) => g.orderId === null);
  const scope = [
    ...(orderIds.length > 0 ? [inArray(issues.orderId, orderIds)] : []),
    ...(includesNoOrder ? [isNull(issues.orderId)] : []),
  ];
  const issueRows =
    scope.length === 0
      ? []
      : await db
          .select({
            issue: issues,
            priority: effectivePrioritySql,
            carrier: sql<string | null>`(select s.carrier_code from ${shipments} s where s.id = ${issues.shipmentId})`,
          })
          .from(issues)
          .leftJoin(orders, eq(issues.orderId, orders.id))
          .where(and(where, or(...scope)))
          .orderBy(
            ...(tab === "open"
              ? [desc(effectivePrioritySql), sql`(${issues.severity} = 'error') desc`, asc(issues.createdAt)]
              : [sql`${issues.resolvedAt} desc nulls last`]),
            asc(issues.id),
          );

  const byOrder = new Map<string, ProblemGroup>();
  const groups: ProblemGroup[] = groupRows.map((g) => {
    const group: ProblemGroup = {
      orderId: g.orderId,
      orderNumber: g.orderNumber,
      orderStatus: g.orderStatus,
      countryCode: g.countryCode,
      errorCount: Number(g.errorCount),
      warningCount: Number(g.warningCount),
      priority: toPriority(g.priority),
      issues: [],
    };
    byOrder.set(g.orderId ?? "", group);
    return group;
  });
  for (const { issue, priority, carrier } of issueRows) {
    byOrder.get(issue.orderId ?? "")?.issues.push({
      id: issue.id,
      code: issue.code,
      category: problemCategory(issue.code),
      source: problemSource(issue.code),
      severity: issue.severity,
      priority: toPriority(priority),
      level: issue.level,
      field: issue.field,
      params: issue.params,
      suggestion: issue.suggestion ?? null,
      integration: issue.code === "INTEGRATION_ERROR" ? integrationOfFingerprint(issue.fingerprint) : null,
      carrier: carrier ?? null,
      createdAt: issue.createdAt,
      lastSeenAt: issue.lastSeenAt,
      resolvedAt: issue.resolvedAt,
      resolvedBy: issue.resolvedBy,
      resolution: issue.resolution,
    });
  }

  return { groups, totalGroups, totalIssues, page, pages, pageSize, facets, countries, carriers: lists.carriers, codes: lists.codes };
}

export interface OpenPriorityCounts {
  /** Відкриті проблеми за пріоритетом (усі коди, без фільтрів). */
  priorities: Record<IssuePriority, number>;
  /** Відкриті помилки інтеграцій (INTEGRATION_ERROR). */
  integrationErrors: number;
}

/** Лічильники відкритих проблем за пріоритетом (сторінка «Проблеми», щоденний звіт) — один запит. */
export async function countOpenByPriority(db: DbOrTx): Promise<OpenPriorityCounts> {
  const rows = await db
    .select({ code: issues.code, severity: issues.severity, stored: issues.priority, value: sql<number>`count(*)::int` })
    .from(issues)
    .where(eq(issues.status, "open"))
    .groupBy(issues.code, issues.severity, issues.priority);
  const out: OpenPriorityCounts = { priorities: { 0: 0, 1: 0, 2: 0, 3: 0 }, integrationErrors: 0 };
  for (const r of rows) {
    const n = Number(r.value);
    out.priorities[effectivePriority({ code: r.code, severity: r.severity, priority: r.stored })] += n;
    if (r.code === "INTEGRATION_ERROR") out.integrationErrors += n;
  }
  return out;
}

/** Проблема окремим рядком (бот: перелік за пріоритетом, картка проблеми). Лише номер, країна й статус замовлення. */
export interface ProblemRow {
  id: string;
  code: string;
  status: "open" | "resolved" | "dismissed";
  severity: ProblemSeverity;
  priority: IssuePriority;
  level: number;
  params: Record<string, string | number>;
  integration: MonitoredIntegration | null;
  carrier: string | null;
  orderId: string | null;
  orderNumber: string | null;
  countryCode: string | null;
  orderStatus: OrderStatus | null;
  createdAt: Date;
  lastSeenAt: Date | null;
  resolvedAt: Date | null;
  resolution: string | null;
}

const problemRowSelect = {
  issue: issues,
  priority: effectivePrioritySql,
  orderNumber: orders.orderNumber,
  countryCode: orders.shipCountryCode,
  orderStatus: orders.status,
  carrier: sql<string | null>`(select s.carrier_code from ${shipments} s where s.id = ${issues.shipmentId})`,
};

function toProblemRow(r: {
  issue: typeof issues.$inferSelect;
  priority: number;
  orderNumber: string | null;
  countryCode: string | null;
  orderStatus: OrderStatus | null;
  carrier: string | null;
}): ProblemRow {
  const i = r.issue;
  return {
    id: i.id,
    code: i.code,
    status: i.status,
    severity: i.severity,
    priority: toPriority(r.priority),
    level: i.level,
    params: i.params,
    integration: i.code === "INTEGRATION_ERROR" ? integrationOfFingerprint(i.fingerprint) : null,
    carrier: r.carrier ?? null,
    orderId: i.orderId,
    orderNumber: r.orderNumber,
    countryCode: r.countryCode,
    orderStatus: r.orderStatus,
    createdAt: i.createdAt,
    lastSeenAt: i.lastSeenAt,
    resolvedAt: i.resolvedAt,
    resolution: i.resolution,
  };
}

/** Відкриті проблеми окремими рядками: спершу найвищий пріоритет, далі найстаріші (сторінка з 0). Два запити. */
export async function listOpenProblems(
  db: DbOrTx,
  opts: { priority?: IssuePriority | null; page?: number; pageSize?: number } = {},
): Promise<{ rows: ProblemRow[]; total: number; page: number; pages: number }> {
  const pageSize = Math.min(Math.max(opts.pageSize ?? 10, 1), 50);
  const where = and(
    eq(issues.status, "open"),
    opts.priority === null || opts.priority === undefined ? undefined : sql`${effectivePrioritySql} = ${opts.priority}`,
  );
  const [count] = await db.select({ n: sql<number>`count(*)::int` }).from(issues).where(where);
  const total = Number(count?.n ?? 0);
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(0, Math.trunc(opts.page ?? 0)), pages - 1);
  const rows = await db
    .select(problemRowSelect)
    .from(issues)
    .leftJoin(orders, eq(issues.orderId, orders.id))
    .where(where)
    .orderBy(desc(effectivePrioritySql), asc(issues.createdAt), asc(issues.id))
    .limit(pageSize)
    .offset(page * pageSize);
  return { rows: rows.map(toProblemRow), total, page, pages };
}

/** Одна проблема (будь-якого стану) або null. */
export async function loadProblem(db: DbOrTx, issueId: string): Promise<ProblemRow | null> {
  const [row] = await db.select(problemRowSelect).from(issues).leftJoin(orders, eq(issues.orderId, orders.id)).where(eq(issues.id, issueId));
  return row ? toProblemRow(row) : null;
}

// ---------------------------------------------------------------------------
// Масові дії
// ---------------------------------------------------------------------------

const MAX_BULK_ISSUES = 1000;

export interface BulkDismissResult {
  dismissed: number;
  orders: number;
  failed: number;
}

/**
 * Приховує відкриті ПОПЕРЕДЖЕННЯ вибраних замовлень, що відповідають поточним фільтрам (тим, які бачить менеджер).
 * Помилки не змінюються. Кожне попередження — окремою транзакцією з записом у журнал та історію проблеми
 * (dismissProblem → dismissIssue для перевірки даних).
 */
export async function dismissWarnings(
  ctx: ServiceContext,
  orderIds: string[],
  filter: Omit<ProblemFilter, "tab" | "page" | "pageSize"> = {},
): Promise<BulkDismissResult> {
  requirePermission(ctx.actor, "orders.edit");
  const ids = [...new Set(orderIds)].slice(0, MAX_BULK_ORDERS);
  // Фільтр «лише помилки» — менеджер не бачить попереджень, тож нічого не приховуємо.
  if (ids.length === 0 || filter.severity === "error") return { dismissed: 0, orders: 0, failed: 0 };
  const conditions = [...baseConditions({ ...filter, tab: "open" }), eq(issues.severity, "warning"), inArray(issues.orderId, ids)];
  if (filter.category) conditions.push(categoryCondition(filter.category));
  if (filter.priority !== null && filter.priority !== undefined) conditions.push(sql`${effectivePrioritySql} = ${filter.priority}`);
  const rows = await ctx.db
    .select({ id: issues.id, orderId: issues.orderId })
    .from(issues)
    .leftJoin(orders, eq(issues.orderId, orders.id))
    .where(and(...conditions))
    .orderBy(asc(issues.createdAt))
    .limit(MAX_BULK_ISSUES);

  const touched = new Set<string>();
  let dismissed = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      if ((await dismissProblem(ctx, row.id)).status !== "done") continue;
      dismissed += 1;
      if (row.orderId) touched.add(row.orderId);
    } catch (e) {
      if (!(e instanceof DomainError)) throw e;
      failed += 1;
    }
  }
  return { dismissed, orders: touched.size, failed };
}
