/**
 * Етап 7 (S7-3): стан масової операції — для сторінки прогресу (/operations/:operationId), сторінки /bulk/:kind і
 * інструмента ot_operation_status (S7-1 викликає getBulkOperationStatus з dispatch). docs/stage7-design.md §7.6.
 *
 * Працівник бачить лише власні операції, власник — усі; чужа операція працівника — як «не знайдено» (null).
 * Без персональних даних: номери замовлень, коди, лічильники, дати. Лічильники — живі (агрегат елементів), а не
 * збережені: скасування або відмова прав закриває елементи без участі обробника. Перегляд, строк якого минув, а
 * щоденне очищення ще не позначило, показується як expired (підтвердити його однаково не можна).
 */
import { and, asc, desc, eq, isNotNull, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { bulkOperationItems, bulkOperations, orders } from "~/db/schema";
import { can, requirePermission, type Actor } from "~/domain/permissions";
import type { ToolOutput } from "~/modules/commands/catalog";
import { RESPONSE_LIST_LIMITS } from "~/modules/commands/limits";
import { BULK_KINDS, BULK_TRANSITIONS, type BulkItemStatus, type BulkKind, type BulkStatus } from "~/modules/commands/types";
import type { ServiceContext } from "~/server/types";
import { isOperationId, itemCounts, type BulkOperationRow } from "./operations.server";

export type BulkOperationStatusView = NonNullable<ToolOutput<"ot_operation_status">["operation"]>;

function visibleTo(actor: Actor): SQL | undefined {
  return actor.role === "owner" ? undefined : eq(bulkOperations.actorId, actor.id);
}

/** Стан для показу: прострочений перегляд — expired. */
export function effectiveStatus(op: Pick<BulkOperationRow, "status" | "expiresAt">, now: Date): BulkStatus {
  return op.status === "previewed" && op.expiresAt.getTime() <= now.getTime() ? "expired" : op.status;
}

/**
 * Операція за id (будь-якого стану, у межах видимості) або «остання» (без id; за видом або взагалі). «Остання» — лише
 * ПІДТВЕРДЖЕНА людиною (confirmed_at не null: queued / running / кінцеві після підтвердження), найновіша за часом
 * підтвердження. Перевірки «previewed» / «expired» і скасовані до підтвердження не є операціями, які хтось запускав:
 * сторінка /bulk/:kind створює їх автоматично під час кожного відкриття (ConfirmPanel), тож без цього правила «остання»
 * майже завжди була б щойно створена перевірка, а не те, що людина справді запустила.
 */
async function findOperation(ctx: ServiceContext, query: { operationId?: string; kind?: BulkKind }): Promise<BulkOperationRow | null> {
  const conditions: SQL[] = [];
  const visibility = visibleTo(ctx.actor);
  if (visibility) conditions.push(visibility);
  const byId = query.operationId !== undefined;
  if (query.operationId !== undefined) {
    if (!isOperationId(query.operationId)) return null;
    conditions.push(eq(bulkOperations.id, query.operationId.toLowerCase()));
  } else {
    conditions.push(isNotNull(bulkOperations.confirmedAt));
  }
  if (query.kind !== undefined) {
    if (!(BULK_KINDS as readonly string[]).includes(query.kind)) return null;
    conditions.push(eq(bulkOperations.kind, query.kind));
  }
  const [row] = await ctx.db
    .select()
    .from(bulkOperations)
    .where(and(...conditions))
    .orderBy(...(byId ? [desc(bulkOperations.createdAt)] : [desc(bulkOperations.confirmedAt)]), desc(bulkOperations.id))
    .limit(1);
  return row ?? null;
}

async function toView(db: DbOrTx, op: BulkOperationRow, now: Date): Promise<BulkOperationStatusView> {
  const counts = await itemCounts(db, op.id);
  const skipped = await db
    .select({ code: bulkOperationItems.resultCode, n: sql<number>`count(*)::int` })
    .from(bulkOperationItems)
    .where(and(eq(bulkOperationItems.operationId, op.id), eq(bulkOperationItems.status, "skipped")))
    .groupBy(bulkOperationItems.resultCode)
    .orderBy(desc(sql`count(*)`), asc(bulkOperationItems.resultCode))
    .limit(RESPONSE_LIST_LIMITS.reasonGroups);
  const failed = await db
    .select({ orderNumber: orders.orderNumber })
    .from(bulkOperationItems)
    .innerJoin(orders, eq(orders.id, bulkOperationItems.orderId))
    .where(and(eq(bulkOperationItems.operationId, op.id), eq(bulkOperationItems.status, "failed")))
    .orderBy(asc(bulkOperationItems.seq))
    .limit(RESPONSE_LIST_LIMITS.sampleOrderNumbers);
  const status = effectiveStatus(op, now);
  return {
    operationId: op.id,
    kind: op.kind,
    status,
    startedBy: op.actorRole,
    itemCount: op.itemCount,
    counts,
    createdAt: op.createdAt.toISOString(),
    startedAt: op.startedAt?.toISOString() ?? null,
    finishedAt: op.finishedAt?.toISOString() ?? null,
    expiresAt: status === "previewed" ? op.expiresAt.toISOString() : null,
    errorCode: op.errorCode,
    skippedByReason: skipped.filter((s) => s.code !== null).map((s) => ({ code: s.code!, count: Number(s.n) })),
    failedSampleOrderNumbers: failed.map((f) => f.orderNumber),
  };
}

/**
 * Стан операції за id (будь-якого стану, і неперевірену перевірку теж), за видом (остання ПІДТВЕРДЖЕНА цього виду) або
 * остання підтверджена взагалі — у межах видимості актора (findOperation). Потрібен orders.view (ForbiddenError). null —
 * немає, чужа (працівник) або (без id) жодної підтвердженої.
 */
export async function getBulkOperationStatus(
  ctx: ServiceContext,
  query: { operationId?: string; kind?: BulkKind },
): Promise<ToolOutput<"ot_operation_status">["operation"]> {
  requirePermission(ctx.actor, "orders.view");
  const op = await findOperation(ctx, query);
  return op ? toView(ctx.db, op, ctx.now()) : null;
}

export interface BulkOperationItemView {
  seq: number;
  orderId: string;
  orderNumber: string;
  status: BulkItemStatus;
  code: string | null;
}

export interface BulkOperationDetail {
  operation: BulkOperationStatusView;
  /** Збережений фільтр перегляду (без персональних даних: статуси, країна, номери, дати). */
  filter: Record<string, unknown>;
  /** Поля перегляду: заблоковані за причинами й готові понад межу. */
  preview: { blocked: number; blockedByReason: Array<{ code: string; count: number }>; overflow: number };
  items: BulkOperationItemView[];
  /** Чи може поточний актор скасувати (той самий актор або власник, стан дозволяє). */
  canCancel: boolean;
  /** Чи операція ще може змінюватися (сторінка опитує прогрес). */
  live: boolean;
}

/** Повний стан для сторінки прогресу: лічильники + кожен елемент (номер замовлення й код). */
export async function getBulkOperationDetail(ctx: ServiceContext, operationId: string): Promise<BulkOperationDetail | null> {
  requirePermission(ctx.actor, "orders.view");
  const op = await findOperation(ctx, { operationId });
  if (!op) return null;
  const now = ctx.now();
  const operation = await toView(ctx.db, op, now);
  const items = await ctx.db
    .select({
      seq: bulkOperationItems.seq,
      orderId: bulkOperationItems.orderId,
      orderNumber: orders.orderNumber,
      status: bulkOperationItems.status,
      code: bulkOperationItems.resultCode,
    })
    .from(bulkOperationItems)
    .innerJoin(orders, eq(orders.id, bulkOperationItems.orderId))
    .where(eq(bulkOperationItems.operationId, op.id))
    .orderBy(asc(bulkOperationItems.seq));
  const counts = op.counts;
  return {
    operation,
    filter: op.filter,
    preview: {
      blocked: counts.blocked ?? 0,
      blockedByReason: (counts.blockedByReason ?? []).map((r) => ({ code: r.code, count: r.count })),
      overflow: counts.overflow ?? 0,
    },
    items,
    canCancel:
      BULK_TRANSITIONS[operation.status].includes("cancelled") &&
      (op.actorId === ctx.actor.id || ctx.actor.role === "owner") &&
      can(ctx.actor, "orders.view"),
    live: operation.status === "queued" || operation.status === "running",
  };
}

/**
 * `?operation=<id>` сторінки /bulk/:kind: id лише видимої актору ПІДТВЕРДЖЕНОЇ операції цього виду, інакше null. Перевірка,
 * яку не підтверджено (previewed / expired / скасована до підтвердження), не показується як «прогрес» — сторінка лишає
 * звичайну перевірку з підтвердженням і «Перевірити ще раз». Потрібен orders.view (ForbiddenError). Один запит.
 */
export async function confirmedOperationIdOfKind(ctx: ServiceContext, operationId: string, kind: BulkKind): Promise<string | null> {
  requirePermission(ctx.actor, "orders.view");
  const op = await findOperation(ctx, { operationId, kind });
  return op && op.confirmedAt !== null ? op.id : null;
}

/** Операція виду, яка зараз у черзі або виконується (для сторінки /bulk/:kind; чужу працівник бачить лише як «зайнято»). */
export async function activeOperationForKind(ctx: ServiceContext, kind: BulkKind): Promise<{ operationId: string | null; mine: boolean; status: BulkStatus } | null> {
  const [row] = await ctx.db
    .select({ id: bulkOperations.id, actorId: bulkOperations.actorId, status: bulkOperations.status })
    .from(bulkOperations)
    .where(and(eq(bulkOperations.kind, kind), sql`${bulkOperations.status} in ('queued', 'running')`))
    .limit(1);
  if (!row) return null;
  const visible = row.actorId === ctx.actor.id || ctx.actor.role === "owner";
  return { operationId: visible ? row.id : null, mine: row.actorId === ctx.actor.id, status: row.status };
}
