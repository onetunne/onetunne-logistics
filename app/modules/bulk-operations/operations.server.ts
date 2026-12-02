/**
 * Етап 7 (S7-3): масові операції — перегляд → одне підтвердження → фонова обробка частинами → прогрес
 * (docs/stage7-design.md §7; D4, D6, D11).
 *
 * - previewBulkOperation: дозволи виду → кандидати з ПОТОЧНОГО стану (candidates.server.ts) → перші ≤ BULK_MAX_ITEMS
 *   готових стають елементами «pending» → рядок bulk_operations «previewed», прив'язаний до актора, виду, фільтра,
 *   SHA-256 відсортованих id (digest.server.ts) і expires_at = now + 15 хв. 0 готових → рядка немає.
 * - confirmBulkOperation: у транзакції з FOR UPDATE — той самий актор → previewed → не прострочено → version →
 *   відбиток (надісланий = збережений = відбиток елементів) → дозволи виду → (накладні) перевізник уміє створювати →
 *   немає іншої queued/running того самого виду → CAS previewed → queued → завдання bulk.operation (робочий режим;
 *   у демо — «насос», demo-pump.server.ts) → audit bulk.confirmed. Список не перераховується.
 * - processBulkOperationChunk: queued → running (CAS), ЗБЕРЕЖЕНИЙ актор з поточними правами перед кожною частиною
 *   (actor.server.ts), елементи по одному в порядку seq наявним сервісом (execute.server.ts), перевірка скасування
 *   перед кожним елементом, запис результату лише з pending (або поверх позначки скасування для елемента, що вже
 *   оброблявся), кінцевий стан, коли pending не лишилося.
 * - cancelBulkOperation: той самий актор або власник; ще не оброблені елементи → skipped «cancelled».
 * - purgeBulkOperations: прострочені перегляди → expired; кінцеві операції старші за 180 днів — видалення.
 * Кожен перехід операції — UPDATE … WHERE id AND status AND version (BULK_TRANSITIONS). Без персональних даних.
 */
import { and, asc, eq, inArray, lte, ne, or, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "~/db/client.server";
import { bulkOperationItems, bulkOperations, orders } from "~/db/schema";
import { can, ForbiddenError, type Actor } from "~/domain/permissions";
import { getEnv } from "~/lib/env.server";
import { logger } from "~/lib/logger.server";
import { writeAudit } from "~/modules/audit/audit.server";
import { normalizeOrderNumber, type BulkFilter } from "~/modules/commands/catalog";
import { BULK_MAX_EXCLUDED, BULK_MAX_ITEMS, BULK_RETENTION_DAYS, PREVIEW_TTL_MS, RESPONSE_LIST_LIMITS } from "~/modules/commands/limits";
import {
  BULK_ACTIVE_STATUSES,
  BULK_KIND_PERMISSIONS,
  BULK_TERMINAL_STATUSES,
  BULK_TRANSITIONS,
  type BulkCounts,
  type BulkKind,
  type BulkPageKind,
  type BulkStatus,
} from "~/modules/commands/types";
import { enqueueJob } from "~/modules/jobs/queue.server";
import { JOB } from "~/modules/shopify-sync/jobs";
import type { ServiceContext } from "~/server/types";
import { resolveStoredActor } from "./actor.server";
import { computeBulkCandidates, groupBlocked, type BulkBlockedCandidate, type BulkCandidates } from "./candidates.server";
import { finalStatusFor, type BulkItemOutcome } from "./codes";
import { bulkIdsSha256 } from "./digest.server";
import { executeBulkItem } from "./execute.server";

export type BulkOperationRow = typeof bulkOperations.$inferSelect;

/** dedupeKey завдання обробки операції (одне очікуване завдання на операцію). */
export function bulkJobDedupeKey(operationId: string): string {
  return `bulk:${operationId}`;
}

/** Найбільше заблокованих замовлень, які перегляд повертає сторінці поіменно (номер + причина); решта — лічильники. */
export const PREVIEW_BLOCKED_LIST_LIMIT = 200;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;

export function isOperationId(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

/** Дозволи, яких актору бракує для виду (порожньо — дозволено). */
export function missingKindPermissions(actor: Actor, kind: BulkPageKind): string[] {
  return BULK_KIND_PERMISSIONS[kind].filter((p) => !can(actor, p));
}

/** Кидає ForbiddenError, якщо актору бракує дозволу виду (сторінка перетворює на 403). */
export function requireKindPermissions(actor: Actor, kind: BulkPageKind): void {
  for (const p of BULK_KIND_PERMISSIONS[kind]) if (!can(actor, p)) throw new ForbiddenError(p);
}

function assertTransition(from: BulkStatus, to: BulkStatus): void {
  if (!BULK_TRANSITIONS[from].includes(to)) throw new Error(`invalid bulk transition ${from} → ${to}`);
}

function isTerminal(status: BulkStatus): boolean {
  return (BULK_TERMINAL_STATUSES as readonly BulkStatus[]).includes(status);
}

/**
 * CAS-перехід операції: UPDATE … WHERE id AND status = from AND version = v (version + 1). Кінцевий стан ставить
 * finished_at (CHECK у базі). Повертає оновлений рядок або null (стан змінився паралельно).
 */
async function transition(
  db: DbOrTx,
  op: Pick<BulkOperationRow, "id" | "status" | "version">,
  to: BulkStatus,
  now: Date,
  extra: Partial<typeof bulkOperations.$inferInsert> = {},
): Promise<BulkOperationRow | null> {
  assertTransition(op.status, to);
  const [row] = await db
    .update(bulkOperations)
    .set({ ...extra, status: to, version: op.version + 1, ...(isTerminal(to) ? { finishedAt: now } : {}) })
    .where(and(eq(bulkOperations.id, op.id), eq(bulkOperations.status, op.status), eq(bulkOperations.version, op.version)))
    .returning();
  return row ?? null;
}

/** Ще не оброблені елементи → кінцевий стан з кодом (скасування, прострочення, відмова прав). */
async function closePendingItems(db: DbOrTx, operationIds: readonly string[], status: "skipped", code: string, now: Date): Promise<number> {
  if (operationIds.length === 0) return 0;
  const rows = await db
    .update(bulkOperationItems)
    .set({ status, resultCode: code, updatedAt: now })
    .where(and(inArray(bulkOperationItems.operationId, [...operationIds]), eq(bulkOperationItems.status, "pending")))
    .returning({ orderId: bulkOperationItems.orderId });
  return rows.length;
}

export interface ItemCounts {
  pending: number;
  done: number;
  skipped: number;
  failed: number;
  alreadyExists: number;
}

/** Лічильники елементів операції (один агрегатний запит). */
export async function itemCounts(db: DbOrTx, operationId: string): Promise<ItemCounts> {
  const rows = await db
    .select({ status: bulkOperationItems.status, n: sql<number>`count(*)::int` })
    .from(bulkOperationItems)
    .where(eq(bulkOperationItems.operationId, operationId))
    .groupBy(bulkOperationItems.status);
  const out: ItemCounts = { pending: 0, done: 0, skipped: 0, failed: 0, alreadyExists: 0 };
  for (const r of rows) {
    const n = Number(r.n);
    if (r.status === "already_exists") out.alreadyExists += n;
    else out[r.status] += n;
  }
  return out;
}

/** Оновлює bulk_operations.counts поточними лічильниками елементів (поля перегляду лишаються). */
async function refreshCounts(db: DbOrTx, op: Pick<BulkOperationRow, "id" | "counts">): Promise<ItemCounts> {
  const counts = await itemCounts(db, op.id);
  await db
    .update(bulkOperations)
    .set({ counts: { ...op.counts, ...counts } })
    .where(eq(bulkOperations.id, op.id));
  return counts;
}

async function loadOperation(db: DbOrTx, operationId: string, opts: { forUpdate?: boolean } = {}): Promise<BulkOperationRow | null> {
  const query = db.select().from(bulkOperations).where(eq(bulkOperations.id, operationId));
  const [row] = opts.forUpdate ? await query.for("update") : await query;
  return row ?? null;
}

// ---------------------------------------------------------------------------------------------------------------
// Перегляд
// ---------------------------------------------------------------------------------------------------------------

export interface BulkPreviewInput {
  kind: BulkKind;
  filter: BulkFilter;
  /** Номери замовлень, які людина виключила (≤ BULK_MAX_EXCLUDED). */
  excludeOrderNumbers?: readonly string[];
}

export interface BulkPreviewProblem {
  orderId: string;
  orderNumber: string;
  status: BulkBlockedCandidate["status"];
  code: BulkBlockedCandidate["code"];
}

export interface BulkPreview {
  /** null — готових немає (рядок не створюється; сторінка показує лише причини). */
  operationId: string | null;
  kind: BulkKind;
  idsSha256: string | null;
  itemCount: number;
  counts: BulkCounts;
  expiresAt: Date | null;
  version: number | null;
  matched: number;
  excluded: number;
  scanTruncated: boolean;
  forecast: BulkCandidates["forecast"];
  sampleReadyOrderNumbers: string[];
  /**
   * УСІ замовлення, прив'язані до цієї перевірки (= елементи операції, ≤ BULK_MAX_ITEMS, у порядку seq) — саме той список,
   * який покриває відбиток idsSha256 і який підтверджує людина (сторінка показує його повністю, з «Не включати»). Без
   * персональних даних: id, номер, статус.
   */
  readyOrders: BulkPreviewOrder[];
  /** Заблоковані поіменно (≤ PREVIEW_BLOCKED_LIST_LIMIT, у порядку дати оформлення). */
  blocked: BulkPreviewProblem[];
}

export interface BulkPreviewOrder {
  orderId: string;
  orderNumber: string;
  status: BulkBlockedCandidate["status"];
}

/** Нормалізований фільтр перегляду (номери "#…", без порожніх полів) і виключення — для збереження в рядку. */
export function normalizeBulkInput(filter: BulkFilter, exclude: readonly string[] | undefined): { filter: BulkFilter; exclude: string[] } {
  const clean = Object.fromEntries(Object.entries(filter).filter(([, v]) => v !== undefined && !(Array.isArray(v) && v.length === 0))) as BulkFilter;
  if (clean.orderNumbers) clean.orderNumbers = [...new Set(clean.orderNumbers.map(normalizeOrderNumber))];
  return { filter: clean, exclude: [...new Set((exclude ?? []).map(normalizeOrderNumber))].slice(0, BULK_MAX_EXCLUDED) };
}

export async function previewBulkOperation(ctx: ServiceContext, input: BulkPreviewInput): Promise<BulkPreview> {
  requireKindPermissions(ctx.actor, input.kind);
  const { filter, exclude } = normalizeBulkInput(input.filter, input.excludeOrderNumbers);
  const candidates = await computeBulkCandidates(ctx, input.kind, filter, { excludeOrderNumbers: exclude });
  const items = candidates.ready.slice(0, BULK_MAX_ITEMS);
  const counts: BulkCounts = {
    ready: items.length,
    blocked: candidates.blocked.length,
    blockedByReason: groupBlocked(candidates.blocked, 0).map(({ code, count }) => ({ code, count })),
    overflow: candidates.ready.length - items.length,
    pending: items.length,
    done: 0,
    skipped: 0,
    failed: 0,
    alreadyExists: 0,
  };
  const base = {
    kind: input.kind,
    itemCount: items.length,
    counts,
    matched: candidates.matched,
    excluded: candidates.excluded,
    scanTruncated: candidates.scanTruncated,
    forecast: candidates.forecast,
    sampleReadyOrderNumbers: items.slice(0, RESPONSE_LIST_LIMITS.sampleOrderNumbers).map((i) => i.orderNumber),
    readyOrders: items.map(({ orderId, orderNumber, status }) => ({ orderId, orderNumber, status })),
    blocked: candidates.blocked.slice(0, PREVIEW_BLOCKED_LIST_LIMIT).map(({ orderId, orderNumber, status, code }) => ({ orderId, orderNumber, status, code })),
  };
  if (items.length === 0) return { ...base, operationId: null, idsSha256: null, expiresAt: null, version: null };

  const idsSha256 = bulkIdsSha256(items.map((i) => i.orderId));
  const now = ctx.now();
  const expiresAt = new Date(now.getTime() + PREVIEW_TTL_MS);
  const operationId = await ctx.db.transaction(async (tx) => {
    const [op] = await tx
      .insert(bulkOperations)
      .values({
        kind: input.kind,
        status: "previewed",
        actorId: ctx.actor.id,
        actorRole: ctx.actor.role,
        filter: { ...filter, ...(exclude.length > 0 ? { exclude } : {}) },
        idsSha256,
        itemCount: items.length,
        counts,
        createdAt: now,
        expiresAt,
        version: 1,
      })
      .returning({ id: bulkOperations.id });
    const id = op!.id;
    for (let i = 0; i < items.length; i += 250) {
      await tx.insert(bulkOperationItems).values(
        items.slice(i, i + 250).map((item, j) => ({
          operationId: id,
          orderId: item.orderId,
          seq: i + j + 1,
          status: "pending" as const,
          shipmentId: input.kind === "shipments.refresh_tracking" ? item.shipmentId : null,
          updatedAt: now,
        })),
      );
    }
    return id;
  });
  return { ...base, operationId, idsSha256, expiresAt, version: 1 };
}

// ---------------------------------------------------------------------------------------------------------------
// Підтвердження
// ---------------------------------------------------------------------------------------------------------------

export interface BulkConfirmInput {
  operationId: string;
  /** Відбиток, який бачила людина (прихованим полем форми). */
  idsSha256: string;
  version: number;
  /** Вид сторінки, з якої підтверджують: інший вид операції → «не знайдено» (не можна підтвердити чужий вид). */
  expectedKind?: BulkKind;
}

export const BULK_CONFIRM_REFUSALS = [
  "not_found",
  "other_actor",
  "not_previewed",
  "expired",
  "stale",
  "digest_mismatch",
  "forbidden",
  "carrier_not_configured",
  "busy",
] as const;
export type BulkConfirmRefusal = (typeof BULK_CONFIRM_REFUSALS)[number];

export type BulkConfirmResult = { ok: true; status: Extract<BulkStatus, "queued">; operationId: string; kind: BulkKind } | { ok: false; reason: BulkConfirmRefusal };

function isUniqueViolation(e: unknown): boolean {
  const err = e as { code?: unknown; cause?: { code?: unknown } } | null;
  return (err?.code ?? err?.cause?.code) === "23505";
}

async function confirmInTx(ctx: ServiceContext, tx: Tx, input: BulkConfirmInput): Promise<BulkConfirmResult> {
  const op = await loadOperation(tx, input.operationId, { forUpdate: true });
  if (!op || (input.expectedKind !== undefined && op.kind !== input.expectedKind)) return { ok: false, reason: "not_found" };
  if (op.actorId !== ctx.actor.id) return { ok: false, reason: "other_actor" };
  if (op.status === "expired") return { ok: false, reason: "expired" };
  if (op.status !== "previewed") return { ok: false, reason: "not_previewed" };
  const now = ctx.now();
  if (op.expiresAt.getTime() <= now.getTime()) {
    if (await transition(tx, op, "expired", now)) await closePendingItems(tx, [op.id], "skipped", "expired", now);
    return { ok: false, reason: "expired" };
  }
  if (op.version !== input.version) return { ok: false, reason: "stale" };
  const items = await tx.select({ orderId: bulkOperationItems.orderId }).from(bulkOperationItems).where(eq(bulkOperationItems.operationId, op.id));
  if (input.idsSha256 !== op.idsSha256 || bulkIdsSha256(items.map((i) => i.orderId)) !== op.idsSha256 || items.length !== op.itemCount) {
    return { ok: false, reason: "digest_mismatch" };
  }
  if (missingKindPermissions(ctx.actor, op.kind).length > 0) return { ok: false, reason: "forbidden" };
  if (op.kind === "waybills.create" && !ctx.carriers.getDefault()?.capabilities.createShipment) return { ok: false, reason: "carrier_not_configured" };
  const [busy] = await tx
    .select({ id: bulkOperations.id })
    .from(bulkOperations)
    .where(and(eq(bulkOperations.kind, op.kind), inArray(bulkOperations.status, [...BULK_ACTIVE_STATUSES]), ne(bulkOperations.id, op.id)))
    .limit(1);
  if (busy) return { ok: false, reason: "busy" };
  // Частковий унікальний індекс bulk_operations_one_active_per_kind_uq ловить паралельне підтвердження іншого перегляду.
  const queued = await transition(tx, op, "queued", now, { confirmedAt: now });
  if (!queued) return { ok: false, reason: "stale" };
  if (ctx.mode === "production") {
    await enqueueJob(tx, JOB.bulkOperation, { operationId: op.id }, { dedupeKey: bulkJobDedupeKey(op.id) });
  }
  await writeAudit(tx, ctx.actor, "bulk.confirmed", { type: "bulk_operation", id: op.id }, { kind: op.kind, itemCount: op.itemCount });
  return { ok: true, status: "queued", operationId: op.id, kind: op.kind };
}

export async function confirmBulkOperation(ctx: ServiceContext, input: BulkConfirmInput): Promise<BulkConfirmResult> {
  if (!isOperationId(input.operationId)) return { ok: false, reason: "not_found" };
  if (!SHA256_RE.test(input.idsSha256)) return { ok: false, reason: "digest_mismatch" };
  if (!Number.isInteger(input.version) || input.version < 1) return { ok: false, reason: "stale" };
  try {
    return await ctx.db.transaction((tx) => confirmInTx(ctx, tx, input));
  } catch (e) {
    if (isUniqueViolation(e)) return { ok: false, reason: "busy" };
    throw e;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Скасування
// ---------------------------------------------------------------------------------------------------------------

export type BulkCancelResult =
  | { ok: true; status: Extract<BulkStatus, "cancelled">; from: BulkStatus }
  | { ok: false; reason: "not_found" | "not_cancellable"; status?: BulkStatus };

/**
 * Скасування (той самий актор або власник; працівник не бачить чужих операцій — «не знайдено»):
 * previewed / queued / running → cancelled; ще не оброблені елементи → skipped «cancelled» у тій самій транзакції.
 * Елемент, що саме обробляється, завершується й записує свій справжній результат поверх позначки скасування.
 */
export async function cancelBulkOperation(ctx: ServiceContext, operationId: string): Promise<BulkCancelResult> {
  if (!can(ctx.actor, "orders.view") || !isOperationId(operationId)) return { ok: false, reason: "not_found" };
  return ctx.db.transaction(async (tx): Promise<BulkCancelResult> => {
    const op = await loadOperation(tx, operationId, { forUpdate: true });
    if (!op || (op.actorId !== ctx.actor.id && ctx.actor.role !== "owner")) return { ok: false, reason: "not_found" };
    if (!BULK_TRANSITIONS[op.status].includes("cancelled")) return { ok: false, reason: "not_cancellable", status: op.status };
    const now = ctx.now();
    const row = await transition(tx, op, "cancelled", now);
    if (!row) return { ok: false, reason: "not_cancellable", status: op.status };
    await closePendingItems(tx, [op.id], "skipped", "cancelled", now);
    await refreshCounts(tx, row);
    await writeAudit(tx, ctx.actor, "bulk.cancelled", { type: "bulk_operation", id: op.id }, { kind: op.kind, from: op.status });
    return { ok: true, status: "cancelled", from: op.status };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Обробка
// ---------------------------------------------------------------------------------------------------------------

export interface ProcessOptions {
  maxItems: number;
  /** Мітка часу (Date.now()), після якої новий елемент не починається. */
  deadlineAt: number;
  /** OWNER_SHOPIFY_USER_IDS (за замовчуванням — з середовища). */
  ownerIds?: ReadonlySet<string>;
}

export interface ProcessResult {
  processed: number;
  remaining: number;
  /** null — операції немає (видалена). */
  status: BulkStatus | null;
  /** Частину пропущено: цю операцію вже обробляє інший виклик у цьому процесі. */
  busy?: boolean;
}

/** Операції, які зараз обробляються в цьому процесі (паралельні опитування демо, повтор завдання). */
const inFlight = new Set<string>();

async function recordOutcome(db: DbOrTx, operationId: string, orderId: string, outcome: BulkItemOutcome, now: Date): Promise<boolean> {
  const rows = await db
    .update(bulkOperationItems)
    .set({
      status: outcome.status,
      resultCode: outcome.code,
      ...(outcome.shipmentId !== undefined ? { shipmentId: outcome.shipmentId } : {}),
      updatedAt: now,
    })
    .where(
      and(
        eq(bulkOperationItems.operationId, operationId),
        eq(bulkOperationItems.orderId, orderId),
        // Лише ще не оброблений елемент; або елемент, який скасування позначило, поки він оброблявся (справжній
        // результат замість «cancelled»).
        or(
          eq(bulkOperationItems.status, "pending"),
          and(eq(bulkOperationItems.status, "skipped"), eq(bulkOperationItems.resultCode, "cancelled")),
        ),
      ),
    )
    .returning({ orderId: bulkOperationItems.orderId });
  return rows.length > 0;
}

async function failForbidden(ctx: ServiceContext, op: BulkOperationRow): Promise<BulkOperationRow | null> {
  const now = ctx.now();
  return ctx.db.transaction(async (tx) => {
    const row = await transition(tx, op, "failed", now, { errorCode: "actor_forbidden" });
    if (!row) return null;
    await closePendingItems(tx, [op.id], "skipped", "forbidden", now);
    await refreshCounts(tx, row);
    return row;
  });
}

async function processChunk(ctx: ServiceContext, operationId: string, opts: ProcessOptions): Promise<ProcessResult> {
  let op = await loadOperation(ctx.db, operationId);
  if (!op) return { processed: 0, remaining: 0, status: null };
  if (op.status === "previewed" || op.status === "expired") return { processed: 0, remaining: op.itemCount, status: op.status };
  if (isTerminal(op.status)) {
    // Після скасування / відмови прав у наступній перевірці — жодного pending (страховка, якщо скасування не закрило).
    if (op.status === "cancelled") await closePendingItems(ctx.db, [op.id], "skipped", "cancelled", ctx.now());
    return { processed: 0, remaining: 0, status: op.status };
  }
  if (op.status === "queued") {
    const now = ctx.now();
    const started = await transition(ctx.db, op, "running", now, { startedAt: now });
    if (!started) return processChunk(ctx, operationId, opts);
    op = started;
  }

  // Збережений актор з ПОТОЧНИМИ правами — перед кожною частиною (не SYSTEM_ACTOR).
  const actor = await resolveStoredActor(ctx.db, op.actorId, { mode: ctx.mode, ownerIds: opts.ownerIds ?? getEnv().ownerShopifyUserIds });
  if (!actor || missingKindPermissions(actor, op.kind).length > 0) {
    const failed = await failForbidden(ctx, op);
    logger.warn("bulk.actor_forbidden", { operationId: op.id, kind: op.kind });
    return { processed: 0, remaining: 0, status: failed?.status ?? (await loadOperation(ctx.db, op.id))?.status ?? null };
  }
  const actorCtx: ServiceContext = { ...ctx, actor };

  let processed = 0;
  while (processed < opts.maxItems && Date.now() < opts.deadlineAt) {
    const [current] = await ctx.db.select({ status: bulkOperations.status }).from(bulkOperations).where(eq(bulkOperations.id, op.id));
    if (current?.status !== "running") break;
    const [item] = await ctx.db
      .select({ orderId: bulkOperationItems.orderId })
      .from(bulkOperationItems)
      .where(and(eq(bulkOperationItems.operationId, op.id), eq(bulkOperationItems.status, "pending")))
      .orderBy(asc(bulkOperationItems.seq))
      .limit(1);
    if (!item) break;
    const outcome = await executeBulkItem(actorCtx, op.kind, item.orderId);
    await recordOutcome(ctx.db, op.id, item.orderId, outcome, ctx.now());
    processed++;
  }

  const fresh = (await loadOperation(ctx.db, op.id)) ?? op;
  if (fresh.status === "cancelled") await closePendingItems(ctx.db, [op.id], "skipped", "cancelled", ctx.now());
  const counts = await refreshCounts(ctx.db, fresh);
  if (fresh.status === "running" && counts.pending === 0) {
    const finished = await transition(ctx.db, fresh, finalStatusFor(counts), ctx.now());
    if (finished) {
      await writeAudit(ctx.db, actor, "bulk.finished", { type: "bulk_operation", id: op.id }, { kind: op.kind, status: finished.status, ...counts });
      return { processed, remaining: 0, status: finished.status };
    }
  }
  const after = (await loadOperation(ctx.db, op.id)) ?? fresh;
  return { processed, remaining: counts.pending, status: after.status };
}

/**
 * Одна частина: ≤ maxItems елементів, новий не починається після deadlineAt. Повертає, скільки оброблено, скільки
 * лишилося pending і стан операції. Паралельний виклик для тієї самої операції в цьому процесі нічого не обробляє (busy).
 */
export async function processBulkOperationChunk(ctx: ServiceContext, operationId: string, opts: ProcessOptions): Promise<ProcessResult> {
  if (!isOperationId(operationId)) return { processed: 0, remaining: 0, status: null };
  if (inFlight.has(operationId)) {
    const op = await loadOperation(ctx.db, operationId);
    return { processed: 0, remaining: op ? (await itemCounts(ctx.db, operationId)).pending : 0, status: op?.status ?? null, busy: true };
  }
  inFlight.add(operationId);
  try {
    return await processChunk(ctx, operationId, opts);
  } finally {
    inFlight.delete(operationId);
  }
}

/** Завдання остаточно не вдалося (dead): операція → failed «job_dead», решта pending → skipped «error». */
export async function failBulkOperation(ctx: ServiceContext, operationId: string, errorCode: "job_dead"): Promise<boolean> {
  if (!isOperationId(operationId)) return false;
  return ctx.db.transaction(async (tx) => {
    const op = await loadOperation(tx, operationId, { forUpdate: true });
    if (!op || !BULK_TRANSITIONS[op.status].includes("failed")) return false;
    const now = ctx.now();
    const row = await transition(tx, op, "failed", now, { errorCode });
    if (!row) return false;
    await closePendingItems(tx, [op.id], "skipped", "error", now);
    await refreshCounts(tx, row);
    return true;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Зберігання
// ---------------------------------------------------------------------------------------------------------------

/** Видаляє кінцеві операції (з елементами — каскад) старші за BULK_RETENTION_DAYS; позначає expired прострочені перегляди. */
export async function purgeBulkOperations(db: DbOrTx, now: Date): Promise<{ deleted: number; expired: number }> {
  const stale = await db
    .select({ id: bulkOperations.id, status: bulkOperations.status, version: bulkOperations.version })
    .from(bulkOperations)
    .where(and(eq(bulkOperations.status, "previewed"), lte(bulkOperations.expiresAt, now)))
    .limit(1000);
  let expired = 0;
  for (const op of stale) {
    const row = await transition(db, op, "expired", now);
    if (!row) continue;
    expired++;
    await closePendingItems(db, [op.id], "skipped", "expired", now);
  }
  const cutoff = new Date(now.getTime() - BULK_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const deleted = await db
    .delete(bulkOperations)
    .where(and(inArray(bulkOperations.status, [...BULK_TERMINAL_STATUSES]), lte(bulkOperations.finishedAt, cutoff)))
    .returning({ id: bulkOperations.id });
  return { deleted: deleted.length, expired };
}

/** Номери замовлень елементів (для сторінки прогресу; без персональних даних). */
export async function operationItemsWithNumbers(db: DbOrTx, operationId: string) {
  return db
    .select({
      seq: bulkOperationItems.seq,
      orderId: bulkOperationItems.orderId,
      orderNumber: orders.orderNumber,
      status: bulkOperationItems.status,
      resultCode: bulkOperationItems.resultCode,
    })
    .from(bulkOperationItems)
    .innerJoin(orders, eq(orders.id, bulkOperationItems.orderId))
    .where(eq(bulkOperationItems.operationId, operationId))
    .orderBy(asc(bulkOperationItems.seq));
}
