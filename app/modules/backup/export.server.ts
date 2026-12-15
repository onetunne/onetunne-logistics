/**
 * Резервна копія: потокове формування файлу (gzip JSON Lines, format.ts) з обмеженою пам'яттю. Усі таблиці читаються
 * в ОДНІЙ транзакції REPEATABLE READ READ ONLY (узгоджений знімок бази: зовнішні ключі копії цілісні), сторінками
 * серверного курсору (lines.server.ts); кожна сторінка стискається й віддається клієнту з урахуванням зворотного тиску
 * (write → drain): поки клієнт не читає, база не читається далі. Клієнт пішов або не читає довше за stallMs —
 * транзакція відкочується, файл обривається (неповний gzip перевірка розпізнає як «обрізаний»).
 * Журнал `backup.downloaded` (без персональних даних: лише кількості й тег міграції) — коли файл повністю віддано.
 * Копія НІКОЛИ не надсилається в Telegram, ШІ чи інші сервіси: лише відповідь на запит власника.
 */
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import zlib from "node:zlib";
import { sql } from "drizzle-orm";
import { logger } from "~/lib/logger.server";
import { DomainError } from "~/lib/errors";
import { writeAudit } from "~/modules/audit/audit.server";
import type { ServiceContext } from "~/server/types";
import type { DbOrTx } from "~/db/client.server";
import { assertBackupOwner, backupBusyError, tryAcquireBackupSlot } from "./access.server";
import { currentMigration, loadBackupCatalog, quoteLiteral, rowsOf, type BackupCatalog, type MigrationInfo } from "./catalog.server";
import { BACKUP_FORMAT, BACKUP_VERSION, CONTROL_END, CONTROL_TABLE, backupFileName, type BackupFooter, type BackupHeader } from "./format";
import { readTableLines, useCanonicalSession, type PageOptions } from "./lines.server";

/** Клієнт не читає відповідь довше — копія переривається (транзакцію не тримаємо безкінечно). */
export const BACKUP_STALL_MS = 120_000;

export interface BackupDownloadSummary {
  fileName: string;
  tables: number;
  rows: number;
  /** Байтів стиснутого файлу, переданих клієнту. */
  bytes: number;
  migration: MigrationInfo;
}

export type BackupDownloadResult = { ok: true; summary: BackupDownloadSummary } | { ok: false; reason: "aborted" | "stalled" | "failed" };

export interface BackupDownload {
  fileName: string;
  /** Тіло відповіді (gzip). */
  body: ReadableStream<Uint8Array>;
  /** Заголовок файлу сформовано (до цього помилка — звичайна відповідь з помилкою, а не обірваний файл). */
  ready: Promise<void>;
  /** Кінець: файл віддано й записано журнал або причина переривання (ніколи не відхиляється). */
  done: Promise<BackupDownloadResult>;
}

export interface BackupDownloadOptions extends PageOptions {
  /** Скасування запиту (клієнт пішов). */
  signal?: AbortSignal;
  appCommit?: string | null;
  stallMs?: number;
  gzipLevel?: number;
  /** Для тестів: кожна записана сторінка рядків. */
  onPage?: (page: { table: string; rows: number }) => void;
}

/** Коміт збірки (Render: RENDER_GIT_COMMIT), лише шістнадцяткові 7–40 знаків. */
export function appCommitFromEnv(env: { RENDER_GIT_COMMIT?: string | undefined } = process.env): string | null {
  const commit = env.RENDER_GIT_COMMIT?.trim().toLowerCase() ?? "";
  return /^[0-9a-f]{7,40}$/.test(commit) ? commit : null;
}

/** Наступні значення послідовностей (serial / identity) — читаються ПІСЛЯ початку знімка, тож не менші за id у копії. */
export async function readSequenceStates(tx: DbOrTx, catalog: BackupCatalog): Promise<BackupHeader["sequences"]> {
  const out: BackupHeader["sequences"] = [];
  for (const s of catalog.sequences) {
    const [row] = rowsOf(
      await tx.execute(
        sql.raw(
          `select (s.last_value::numeric + case when s.is_called then q.seqincrement else 0 end)::text as next ` +
            `from ${s.sequence} as s, pg_sequence as q where q.seqrelid = ${quoteLiteral(s.sequence)}::regclass`,
        ),
      ),
    );
    out.push({ table: s.table, column: s.column, next: String(row?.next ?? "1") });
  }
  return out;
}

class DownloadAbort extends Error {
  constructor(readonly reason: "aborted" | "stalled") {
    super(`backup download ${reason}`);
    this.name = "DownloadAbort";
  }
}

/**
 * Почати копію: перевірка власника й вільного слота — одразу (ForbiddenError / DomainError backup.error.busy), далі
 * читання бази паралельно з віддачею файлу. Маршрут чекає `ready` і повертає `body`.
 */
export function startBackupDownload(ctx: Pick<ServiceContext, "db" | "actor" | "now">, opts: BackupDownloadOptions = {}): BackupDownload {
  assertBackupOwner(ctx.actor);
  const release = tryAcquireBackupSlot("download");
  if (!release) throw backupBusyError();

  const startedAt = ctx.now();
  const fileName = backupFileName(startedAt);
  const stallMs = opts.stallMs ?? BACKUP_STALL_MS;
  const gzip = zlib.createGzip({ level: opts.gzipLevel ?? 6 });
  let bytes = 0;
  let abortReason: "aborted" | "stalled" | null = null;
  let gzipClosed = false;
  gzip.on("close", () => {
    gzipClosed = true;
  });
  // Помилка потоку (скасування клієнтом) обробляється через abortReason — без «необробленої» помилки EventEmitter.
  gzip.on("error", () => undefined);

  const body = Readable.toWeb(gzip) as unknown as ReadableStream<Uint8Array>;
  // Лічильник байтів — після toWeb (той керує паузою потоку; додатковий слухач 'data' режиму не змінює).
  gzip.on("data", (chunk: Buffer) => {
    bytes += chunk.length;
  });

  const abort = (reason: "aborted" | "stalled") => {
    if (abortReason) return;
    abortReason = reason;
    gzip.destroy(new DownloadAbort(reason));
  };
  const onSignal = () => abort("aborted");
  if (opts.signal) {
    if (opts.signal.aborted) abortReason = "aborted";
    else opts.signal.addEventListener("abort", onSignal, { once: true });
  }

  /** Записати текст у gzip; чекати drain (з обмеженням часу). `afterWrite` — одразу після write, до очікування. */
  const write = async (text: string, afterWrite?: () => void): Promise<void> => {
    if (abortReason) throw new DownloadAbort(abortReason);
    if (gzipClosed) throw new DownloadAbort("aborted");
    const ok = gzip.write(text);
    afterWrite?.();
    if (ok) return;
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        gzip.off("drain", onDrain);
        gzip.off("close", onClose);
      };
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onClose = () => {
        cleanup();
        reject(new DownloadAbort(abortReason ?? "aborted"));
      };
      const timer = setTimeout(() => {
        cleanup();
        abort("stalled");
        reject(new DownloadAbort("stalled"));
      }, stallMs);
      gzip.on("drain", onDrain);
      gzip.on("close", onClose);
    });
  };

  let markReady!: () => void;
  let failReady!: (e: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    markReady = resolve;
    failReady = reject;
  });
  let isReady = false;
  // Відмову `ready` обробляє маршрут; тут — лише щоб вона не вважалася необробленою, якщо маршрут уже не чекає.
  ready.catch(() => undefined);

  const run = async (): Promise<BackupDownloadSummary> => {
    let migration: MigrationInfo | null = null;
    const footer: BackupFooter = { tables: [], rows: 0 };
    await ctx.db.transaction(
      async (tx) => {
        await useCanonicalSession(tx);
        const catalog = await loadBackupCatalog(tx);
        migration = await currentMigration(tx);
        if (!migration) throw new DomainError("backup.error.noMigration", 500);
        const header: BackupHeader = {
          format: BACKUP_FORMAT,
          version: BACKUP_VERSION,
          createdAt: startedAt.toISOString(),
          appCommit: opts.appCommit === undefined ? appCommitFromEnv() : opts.appCommit,
          migration,
          tables: catalog.tables.map((t) => ({ name: t.name, columns: t.columns.map((c) => c.name) })),
          sequences: await readSequenceStates(tx, catalog),
        };
        await write(`${JSON.stringify(header)}\n`, () => {
          isReady = true;
          markReady();
        });
        for (const table of catalog.tables) {
          await write(`${JSON.stringify([CONTROL_TABLE, table.name])}\n`);
          const hash = createHash("sha256");
          let rows = 0;
          for await (const lines of readTableLines(tx, table, opts)) {
            const chunk = `${lines.join("\n")}\n`;
            hash.update(chunk, "utf8");
            rows += lines.length;
            await write(chunk);
            opts.onPage?.({ table: table.name, rows: lines.length });
          }
          footer.tables.push({ name: table.name, rows, sha256: hash.digest("hex") });
          footer.rows += rows;
        }
        await write(`${JSON.stringify([CONTROL_END, footer])}\n`);
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
    // Кінець файлу: чекаємо, доки клієнт прочитає все (gzip 'end'), або обриву / зупинки.
    await new Promise<void>((resolve, reject) => {
      if (abortReason) return reject(new DownloadAbort(abortReason));
      const timer = setTimeout(() => {
        abort("stalled");
      }, stallMs);
      const finish = (error?: unknown) => {
        clearTimeout(timer);
        gzip.off("end", onEnd);
        gzip.off("close", onClose);
        if (error) reject(error);
        else resolve();
      };
      const onEnd = () => finish();
      const onClose = () => {
        // 'close' після 'end' — нормальне завершення; без 'end' — обрив.
        if (!gzip.readableEnded) finish(new DownloadAbort(abortReason ?? "aborted"));
      };
      gzip.on("end", onEnd);
      gzip.on("close", onClose);
      gzip.end();
    });
    const m = migration as MigrationInfo | null;
    if (!m) throw new DomainError("backup.error.noMigration", 500);
    return { fileName, tables: footer.tables.length, rows: footer.rows, bytes, migration: m };
  };

  const done: Promise<BackupDownloadResult> = run().then(
    async (summary) => {
      try {
        await writeAudit(ctx.db, ctx.actor, "backup.downloaded", { type: "backup" }, {
          tables: summary.tables,
          rows: summary.rows,
          bytes: summary.bytes,
          migrationIdx: summary.migration.idx,
          migrationTag: summary.migration.tag,
        });
      } catch (e) {
        logger.error("backup.download_audit_failed", { error: e });
      }
      return { ok: true as const, summary };
    },
    (error: unknown) => {
      if (!isReady) failReady(error);
      if (!gzipClosed) gzip.destroy(error instanceof Error ? error : new Error("backup failed"));
      if (error instanceof DownloadAbort) {
        logger.warn("backup.download_interrupted", { reason: error.reason });
        return { ok: false as const, reason: error.reason };
      }
      logger.error("backup.download_failed", { error });
      return { ok: false as const, reason: "failed" as const };
    },
  ).finally(() => {
    opts.signal?.removeEventListener("abort", onSignal);
    release();
  });

  return { fileName, body, ready, done };
}
