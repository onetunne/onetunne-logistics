/**
 * Ресурсний маршрут резервної копії бази (лише власник): …/settings/backup/:op у /demo і /app.
 *  - GET  status   — JSON стану блоку (остання копія, нагадування, чи можна відновлювати, межі);
 *  - GET  download — файл onetunne-backup-YYYYMMDD-HHMM.jsonl.gz потоком (modules/backup/export.server.ts);
 *  - POST verify   — тіло запиту = файл копії; перевірка без запису (JSON-звіт);
 *  - POST restore?confirm=ВІДНОВИТИ — тіло = файл; відновлення в порожню базу (restore.server.ts).
 * Працівник (і підроблений працівник із дозволом) — 403 на КОЖНУ дію до будь-якої роботи. POST — лише з того самого
 * походження (Origin / Sec-Fetch-Site; React Router перевіряє Origin лише для сторінок). Тіло — сирі байти файлу
 * (сторінка надсилає File через fetch): без multipart і без буферизації. Копія ніколи не надсилається іншим сервісам.
 * Відповіді з помилкою — JSON `{ ok: false, error: <ключ i18n> … }` (Cache-Control: private, no-store).
 */
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { ForbiddenError } from "~/domain/permissions";
import { DomainError } from "~/lib/errors";
import { logger } from "~/lib/logger.server";
import { canManageBackups, backupBusyError, tryAcquireBackupSlot } from "~/modules/backup/access.server";
import { startBackupDownload } from "~/modules/backup/export.server";
import { BACKUP_CONTENT_TYPE, BACKUP_MAX_UPLOAD_BYTES, isRestoreConfirmation } from "~/modules/backup/format";
import { BackupFormatError, verifyBackupFile } from "~/modules/backup/reader.server";
import { findRestoreBlockers, restoreBackupFromFile } from "~/modules/backup/restore.server";
import { loadBackupPageState } from "~/modules/backup/status.server";
import { bodySource, spoolUpload } from "~/modules/backup/upload.server";
import { getRequestContext } from "~/server/context.server";
import { isSameOrigin } from "~/server/http.server";
import type { RequestContext } from "~/server/types";

const NO_STORE = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } as const;

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...NO_STORE, "Content-Type": "application/json; charset=utf-8", ...headers } });
}

const forbidden = () => json({ ok: false, error: "backup.error.forbidden" }, 403);
const notFound = () => json({ ok: false, error: "backup.error.notFound" }, 404);
const busy = () => json({ ok: false, error: "backup.error.busy" }, 409);

/** Запит з чужого сайту (Origin іншого хоста або Sec-Fetch-Site не same-origin / none). */
function crossSite(request: Request): boolean {
  const site = request.headers.get("Sec-Fetch-Site");
  if (site && site !== "same-origin" && site !== "none") return true;
  return !isSameOrigin(request);
}

function declaredLength(request: Request): number | null {
  const raw = request.headers.get("Content-Length");
  if (!raw || !/^\d{1,16}$/.test(raw)) return null;
  return Number(raw);
}

function errorResponse(e: unknown, op: string): Response {
  if (e instanceof Response) throw e;
  if (e instanceof ForbiddenError) return forbidden();
  if (e instanceof BackupFormatError) return json({ ok: false, error: "backup.error.file", problem: e.problem }, e.problem === "too_large" ? 413 : 422);
  if (e instanceof DomainError) return json({ ok: false, error: e.code }, e.status >= 400 && e.status < 600 ? e.status : 409);
  logger.error(`backup.${op}_failed`, { error: e });
  return json({ ok: false, error: "backup.error.generic" }, 500);
}

async function ownerContext(request: Request): Promise<RequestContext | Response> {
  const ctx = await getRequestContext(request);
  return canManageBackups(ctx.actor) ? ctx : forbidden();
}

export async function loader({ request, params }: LoaderFunctionArgs) {
  const ctx = await ownerContext(request);
  if (ctx instanceof Response) return ctx;
  const op = params.op;
  if (op !== "status" && op !== "download") return notFound();
  if (crossSite(request)) return forbidden();
  try {
    if (op === "status") return json({ ok: true, ...(await loadBackupPageState(ctx.db, { now: ctx.now() })) });
    const download = startBackupDownload(ctx, { signal: request.signal });
    void download.done;
    await download.ready;
    return new Response(download.body, {
      status: 200,
      headers: {
        ...NO_STORE,
        "Content-Type": BACKUP_CONTENT_TYPE,
        "Content-Disposition": `attachment; filename="${download.fileName}"`,
        "X-Backup-File": download.fileName,
      },
    });
  } catch (e) {
    return errorResponse(e, op);
  }
}

export async function action({ request, params }: ActionFunctionArgs) {
  const ctx = await ownerContext(request);
  if (ctx instanceof Response) return ctx;
  const op = params.op;
  if (op !== "verify" && op !== "restore") return op === "status" || op === "download" ? json({ ok: false, error: "backup.error.method" }, 405, { Allow: "GET" }) : notFound();
  if (request.method !== "POST") return json({ ok: false, error: "backup.error.method" }, 405, { Allow: "POST" });
  if (crossSite(request)) return forbidden();
  const length = declaredLength(request);
  if (length !== null && length > BACKUP_MAX_UPLOAD_BYTES) return json({ ok: false, error: "backup.error.file", problem: "too_large" }, 413);
  if (length === 0 || !request.body) return json({ ok: false, error: "backup.error.file", problem: "empty" }, 422);
  const confirm = new URL(request.url).searchParams.get("confirm") ?? "";
  if (op === "restore" && !isRestoreConfirmation(confirm)) return json({ ok: false, refusal: "confirmation", error: "backup.refusal.confirmation" }, 400);

  const release = tryAcquireBackupSlot(op);
  if (!release) return busy();
  try {
    if (op === "verify") {
      const report = await verifyBackupFile(ctx.db, bodySource(request.body));
      return json(report, report.ok ? 200 : report.problem === "too_large" ? 413 : 422);
    }
    // Відновлення: спершу — чи порожня база (щоб не завантажувати файл даремно), потім файл на диск і відновлення.
    const blockers = await findRestoreBlockers(ctx.db);
    if (!blockers.empty) return json({ ok: false, refusal: "not_empty", blockers }, 409);
    const upload = await spoolUpload(request.body, { maxBytes: BACKUP_MAX_UPLOAD_BYTES });
    try {
      const outcome = await restoreBackupFromFile(ctx, upload.path, { confirm, sessionShop: ctx.sessionShop ?? null });
      if (outcome.ok && ctx.mode === "production") {
        // Повторювані фонові завдання — як на старті (ідемпотентно; у копії вони вже є, але могли бути виконані).
        try {
          const { scheduleRecurringJobs } = await import("~/server/production-runtime.server");
          await scheduleRecurringJobs(ctx.db);
        } catch (e) {
          logger.error("backup.restore_reschedule_failed", { error: e });
        }
      }
      if (outcome.ok) return json(outcome);
      const status = outcome.refusal === "file" ? 422 : outcome.refusal === "confirmation" ? 400 : 409;
      return json(outcome, status);
    } finally {
      await upload.cleanup();
    }
  } catch (e) {
    if (e instanceof DomainError && e.code === backupBusyError().code) return busy();
    return errorResponse(e, op);
  } finally {
    release();
  }
}
