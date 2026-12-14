/**
 * Дії центру проблем (сторінка «Проблеми» і бот — ті самі сервіси): «Вирішено» (з необов'язковою приміткою), «Приховати»,
 * «Коментар», «Перевірити зараз». Кожна дія пише рядок історії (issue_events) і журнал (audit_log, без примітки й
 * персональних даних).
 *
 * Дозволи (сервер): зміни в розділі «Проблеми» — orders.edit (як наявні дії сторінки); проблема інтеграції
 * (INTEGRATION_ERROR) — додатково settings.manage (власник); «Перевірити зараз» — settings.manage.
 * «Вирішено» — лише коди, які застосунок сам не закриває за даними: контроль доставки й інтеграцій і повідомлення
 * комплектації (RESOLVABLE_ISSUE_CODES); решта закривається виправленням даних або сервісом, що її створив.
 * Приховати: проблеми контролю й комплектації — будь-якого рівня; інші — правило dismissIssue (лише попередження й
 * MANUALLY_CLOSABLE_ISSUE_CODES).
 * Прихована / вирішена людиною проблема контролю не відкривається знову для тієї самої умови без погіршення
 * (detector.server.ts).
 */
import { and, eq } from "drizzle-orm";
import { issues } from "~/db/schema";
import { requirePermission, SYSTEM_ACTOR } from "~/domain/permissions";
import { DomainError, NotFoundError } from "~/lib/errors";
import { writeAudit } from "~/modules/audit/audit.server";
import { isResolvableCode } from "~/modules/monitoring/codes";
import { runMonitoringDetector, type DetectSummary } from "~/modules/monitoring/detector.server";
import { dismissIssue } from "~/modules/orders/workflow.server";
import type { ServiceContext } from "~/server/types";
import { addIssueEvents, cleanIssueNote } from "./history.server";

export type ProblemActionStatus = "done" | "already_closed";

export interface ProblemActionResult {
  status: ProblemActionStatus;
  issueId: string;
  orderId: string | null;
  code: string;
}

/** Рядок проблеми для дії (лише поля, потрібні правилам дій). */
export interface ProblemActionTarget {
  id: string;
  code: string;
  status: "open" | "resolved" | "dismissed";
  orderId: string | null;
  level: number;
}

async function loadTarget(ctx: ServiceContext, issueId: string): Promise<ProblemActionTarget> {
  const [row] = await ctx.db
    .select({ id: issues.id, code: issues.code, status: issues.status, orderId: issues.orderId, level: issues.level })
    .from(issues)
    .where(eq(issues.id, issueId));
  if (!row) throw new NotFoundError("issue");
  return row;
}

function requireIssuePermission(ctx: ServiceContext, code: string): void {
  requirePermission(ctx.actor, "orders.edit");
  if (code === "INTEGRATION_ERROR") requirePermission(ctx.actor, "settings.manage");
}

/** Чи може актор закрити / приховати проблему цього коду (для кнопок сторінки й бота; сервер перевіряє однаково). */
export function canCloseProblem(actor: ServiceContext["actor"], code: string): boolean {
  if (!actor.permissions.has("orders.edit")) return false;
  return code !== "INTEGRATION_ERROR" || actor.permissions.has("settings.manage");
}

/** «Вирішено»: лише RESOLVABLE_ISSUE_CODES; уже закрита — already_closed (без змін). */
export async function resolveProblem(ctx: ServiceContext, issueId: string, note?: string | null): Promise<ProblemActionResult> {
  requirePermission(ctx.actor, "orders.edit");
  const target = await loadTarget(ctx, issueId);
  requireIssuePermission(ctx, target.code);
  if (!isResolvableCode(target.code)) throw new DomainError("problems.error.notResolvable", 409);
  const now = ctx.now();
  return ctx.db.transaction(async (tx) => {
    const [row] = await tx
      .update(issues)
      .set({ status: "resolved", resolvedAt: now, resolvedBy: ctx.actor.id, resolution: "resolved_manually", updatedAt: now })
      .where(and(eq(issues.id, target.id), eq(issues.status, "open")))
      .returning({ id: issues.id, level: issues.level });
    if (!row) return { status: "already_closed" as const, issueId: target.id, orderId: target.orderId, code: target.code };
    await addIssueEvents(tx, [{ issueId: target.id, orderId: target.orderId, type: "resolved", actor: ctx.actor, params: { level: row.level }, note, at: now }]);
    await writeAudit(tx, ctx.actor, "issue.resolved", { type: "issue", id: target.id }, { code: target.code });
    return { status: "done" as const, issueId: target.id, orderId: target.orderId, code: target.code };
  });
}

/** «Приховати»: контроль і комплектація — сам центр; інші коди — dismissIssue (правила перевірки даних). */
export async function dismissProblem(ctx: ServiceContext, issueId: string, note?: string | null): Promise<ProblemActionResult> {
  requirePermission(ctx.actor, "orders.edit");
  const target = await loadTarget(ctx, issueId);
  requireIssuePermission(ctx, target.code);
  const now = ctx.now();
  if (!isResolvableCode(target.code)) {
    if (target.status !== "open") return { status: "already_closed", issueId: target.id, orderId: target.orderId, code: target.code };
    await dismissIssue(ctx, target.id);
    await addIssueEvents(ctx.db, [{ issueId: target.id, orderId: target.orderId, type: "dismissed", actor: ctx.actor, note, at: now }]);
    return { status: "done", issueId: target.id, orderId: target.orderId, code: target.code };
  }
  return ctx.db.transaction(async (tx) => {
    const [row] = await tx
      .update(issues)
      .set({ status: "dismissed", resolvedAt: now, resolvedBy: ctx.actor.id, resolution: "dismissed", updatedAt: now })
      .where(and(eq(issues.id, target.id), eq(issues.status, "open")))
      .returning({ id: issues.id, level: issues.level });
    if (!row) return { status: "already_closed" as const, issueId: target.id, orderId: target.orderId, code: target.code };
    await addIssueEvents(tx, [{ issueId: target.id, orderId: target.orderId, type: "dismissed", actor: ctx.actor, params: { level: row.level }, note, at: now }]);
    await writeAudit(tx, ctx.actor, "issue.dismissed", { type: "issue", id: target.id }, { code: target.code });
    return { status: "done" as const, issueId: target.id, orderId: target.orderId, code: target.code };
  });
}

/** «Коментар» до проблеми (будь-якого стану): лише текст працівника (маскований, ≤ 500 символів). */
export async function commentProblem(ctx: ServiceContext, issueId: string, note: string): Promise<ProblemActionResult> {
  requirePermission(ctx.actor, "orders.edit");
  const clean = cleanIssueNote(note);
  if (!clean) throw new DomainError("problems.error.noteRequired", 400);
  const target = await loadTarget(ctx, issueId);
  requireIssuePermission(ctx, target.code);
  await addIssueEvents(ctx.db, [{ issueId: target.id, orderId: target.orderId, type: "comment", actor: ctx.actor, note: clean, at: ctx.now() }]);
  return { status: "done", issueId: target.id, orderId: target.orderId, code: target.code };
}

/** «Перевірити зараз» (власник): один прохід детектора без обмеження частоти. */
export async function runMonitoringNow(ctx: ServiceContext): Promise<DetectSummary> {
  requirePermission(ctx.actor, "settings.manage");
  const summary = await runMonitoringDetector({ ...ctx, actor: SYSTEM_ACTOR });
  await writeAudit(ctx.db, ctx.actor, "monitoring.detect_requested", { type: "monitoring" }, {
    skipped: summary.skipped ?? "no",
    opened: summary.opened + summary.reopened,
    resolved: summary.resolved,
  });
  return summary;
}
