/**
 * Етап 6, WP10: «Історія змін» фінансів (docs/stage6-design.md §14.4, §18.2 `finance/reports?tab=history`) — СЕРВІС
 * ВЛАСНИКА (requireFinance("view") першим рядком). Читає `finance_change_log`: фільтри — тип сутності, дія, період
 * (дата Києва створення запису), сторінки. before/after — те, що записали сервіси (zod-обмежені ключі: десяткові рядки,
 * коди, дати, id — без персональних даних покупців і імен партнерів); причина — уже маскована при записі.
 */
import { and, count, desc, eq, gte, lt, type SQL } from "drizzle-orm";
import { financeChangeLog } from "~/db/schema";
import { FINANCE_CHANGE_ACTIONS, FINANCE_CHANGE_ENTITY_TYPES, type FinanceChangeAction, type FinanceChangeEntityType } from "~/domain/finance";
import { addDays, parseIsoDate } from "~/lib/periods";
import { requireFinance } from "~/modules/finance/core/access.server";
import { DEFAULT_STORE_ID } from "~/modules/finance/core/store.server";
import { businessDayStart } from "~/modules/warehouse/dates";
import type { ServiceContext } from "~/server/types";

export const HISTORY_PAGE_SIZE = 50;

export interface FinanceHistoryFilter {
  entityType?: string | null;
  action?: string | null;
  /** Дата Києва (включно). */
  from?: string | null;
  to?: string | null;
  page?: number;
}

export interface FinanceHistoryRow {
  id: string;
  entityType: FinanceChangeEntityType;
  entityId: string;
  action: FinanceChangeAction;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  reason: string | null;
  actorId: string;
  actorRole: string;
  createdAt: string;
}

export function isChangeEntityType(v: unknown): v is FinanceChangeEntityType {
  return typeof v === "string" && (FINANCE_CHANGE_ENTITY_TYPES as readonly string[]).includes(v);
}

export function isChangeAction(v: unknown): v is FinanceChangeAction {
  return typeof v === "string" && (FINANCE_CHANGE_ACTIONS as readonly string[]).includes(v);
}

/** Записи історії змін (новіші першими) з фільтрами й сторінками. */
export async function listFinanceHistory(
  ctx: Pick<ServiceContext, "db" | "actor">,
  filter: FinanceHistoryFilter = {},
): Promise<{ rows: FinanceHistoryRow[]; total: number; page: number; pageSize: number }> {
  requireFinance(ctx, "view");
  const conds: SQL[] = [eq(financeChangeLog.storeId, DEFAULT_STORE_ID)];
  if (isChangeEntityType(filter.entityType)) conds.push(eq(financeChangeLog.entityType, filter.entityType));
  if (isChangeAction(filter.action)) conds.push(eq(financeChangeLog.action, filter.action));
  const from = parseIsoDate(filter.from ?? null);
  const to = parseIsoDate(filter.to ?? null);
  if (from) conds.push(gte(financeChangeLog.createdAt, businessDayStart(from)));
  if (to) conds.push(lt(financeChangeLog.createdAt, businessDayStart(addDays(to, 1))));
  const where = and(...conds);
  const page = Math.max(1, Math.min(Math.trunc(filter.page ?? 1) || 1, 100_000));
  const [rows, [total]] = await Promise.all([
    ctx.db
      .select()
      .from(financeChangeLog)
      .where(where)
      .orderBy(desc(financeChangeLog.createdAt), desc(financeChangeLog.id))
      .limit(HISTORY_PAGE_SIZE)
      .offset((page - 1) * HISTORY_PAGE_SIZE),
    ctx.db.select({ n: count() }).from(financeChangeLog).where(where),
  ]);
  return {
    page,
    pageSize: HISTORY_PAGE_SIZE,
    total: Number(total?.n ?? 0),
    rows: rows.map((r) => ({
      id: String(r.id),
      entityType: r.entityType as FinanceChangeEntityType,
      entityId: r.entityId,
      action: r.action as FinanceChangeAction,
      before: (r.before as Record<string, unknown> | null) ?? null,
      after: (r.after as Record<string, unknown> | null) ?? null,
      reason: r.reason ?? null,
      actorId: r.actorId,
      actorRole: r.actorRole,
      createdAt: r.createdAt.toISOString(),
    })),
  };
}
