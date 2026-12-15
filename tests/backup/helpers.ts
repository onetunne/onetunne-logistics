/**
 * Резервна копія (пакет B): спільні допоміжні функції тестів — копія в буфер, незалежний знімок усіх таблиць,
 * тимчасові файли, перепакування gzip.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { sql } from "drizzle-orm";
import { afterAll } from "vitest";
import type { DbOrTx } from "~/db/client.server";
import { loadBackupCatalog, quoteIdent, rowsOf, tableRef } from "~/modules/backup/catalog.server";
import { startBackupDownload, type BackupDownloadOptions, type BackupDownloadResult } from "~/modules/backup/export.server";
import type { ServiceContext } from "~/server/types";

export async function readAll(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/** Повна копія в пам'ять (лише для тестів; маршрут віддає потоком). */
export async function backupToBuffer(
  ctx: Pick<ServiceContext, "db" | "actor" | "now">,
  opts: BackupDownloadOptions = {},
): Promise<{ buffer: Buffer; fileName: string; result: BackupDownloadResult }> {
  const download = startBackupDownload(ctx, { appCommit: null, ...opts });
  await download.ready;
  const buffer = await readAll(download.body);
  const result = await download.done;
  return { buffer, fileName: download.fileName, result };
}

/** Рядки файлу копії (розпакований текст). */
export function backupLines(buffer: Buffer): string[] {
  const text = zlib.gunzipSync(buffer).toString("utf8");
  return text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
}

export function gzipLines(lines: string[]): Buffer {
  return zlib.gzipSync(Buffer.from(`${lines.join("\n")}\n`, "utf8"));
}

export async function* chunksOf(buffer: Buffer, size = 64 * 1024): AsyncGenerator<Uint8Array> {
  for (let i = 0; i < buffer.length; i += size) yield buffer.subarray(i, i + size);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ot-backup-test-"));
// Хук кореневого набору файлу тесту, що імпортує ці помічники: тимчасові файли копій прибираються після файлу.
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
let fileCounter = 0;
export function writeTemp(buffer: Buffer): string {
  const file = path.join(TMP, `backup-${process.pid}-${fileCounter++}.jsonl.gz`);
  fs.writeFileSync(file, buffer);
  return file;
}

/**
 * Незалежний знімок таблиць копії: кількість рядків і md5 текстового подання рядків (`t::text`, не row_to_json) у
 * порядку первинного ключа. Текст запису розрізняє SQL NULL і JSON null у jsonb, точність numeric і мікросекунди часу.
 */
export async function snapshotTables(db: DbOrTx): Promise<Map<string, { rows: number; md5: string }>> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('TimeZone', 'UTC', true), set_config('DateStyle', 'ISO, YMD', true)`);
    const catalog = await loadBackupCatalog(tx);
    const out = new Map<string, { rows: number; md5: string }>();
    for (const t of catalog.tables) {
      const order = t.primaryKey.map((k) => `t.${quoteIdent(k.name)}${k.collatable ? ' collate "C"' : ""}`).join(", ") || "t::text";
      const [row] = rowsOf(
        await tx.execute(
          sql.raw(`select count(*)::int as n, coalesce(md5(string_agg(t::text, E'\\n' order by ${order})), '') as h from ${tableRef(t.name)} as t`),
        ),
      );
      out.set(t.name, { rows: Number(row?.n ?? 0), md5: String(row?.h ?? "") });
    }
    return out;
  });
}

/** Наступні значення всіх послідовностей схеми public (за назвою послідовності). */
export async function sequenceStates(db: DbOrTx): Promise<Record<string, string>> {
  const seqs = rowsOf(await db.execute(sql`select c.oid::regclass::text as seq from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind = 'S' and n.nspname = 'public' order by 1`));
  const out: Record<string, string> = {};
  for (const s of seqs) {
    const name = String(s.seq);
    const [r] = rowsOf(await db.execute(sql.raw(`select (last_value + case when is_called then 1 else 0 end)::text as next from ${name}`)));
    out[name] = String(r?.next);
  }
  return out;
}

export async function countRows(db: DbOrTx, table: string): Promise<number> {
  const [r] = rowsOf(await db.execute(sql.raw(`select count(*)::int as n from ${tableRef(table)}`)));
  return Number(r?.n ?? 0);
}

/** Перерахувати підсумок файлу (кількості й SHA-256 кожної таблиці) за рядками — для «правдоподібно» зміненого файлу. */
export function refooter(lines: string[]): string[] {
  const out: string[] = [];
  const tables: Array<{ name: string; rows: number; sha256: string }> = [];
  let current: { name: string; rows: number; hash: import("node:crypto").Hash } | null = null;
  const finish = () => {
    if (current) tables.push({ name: current.name, rows: current.rows, sha256: current.hash.digest("hex") });
    current = null;
  };
  for (const [i, line] of lines.entries()) {
    if (i === 0 || !line.startsWith("[")) {
      if (i > 0 && current) {
        current.hash.update(`${line}\n`, "utf8");
        current.rows += 1;
      }
      out.push(line);
      continue;
    }
    const control = JSON.parse(line) as [string, unknown];
    if (control[0] === "table") {
      finish();
      current = { name: String(control[1]), rows: 0, hash: createHash("sha256") };
      out.push(line);
    } else if (control[0] === "end") {
      finish();
      out.push(JSON.stringify(["end", { tables, rows: tables.reduce((s, t) => s + t.rows, 0) }]));
    } else out.push(line);
  }
  return out;
}

/** Змінити розпакований файл копії: `edit` отримує рядки (без "\n") і повертає нові; `footer: "recompute"` — новий підсумок. */
export function editBackup(buffer: Buffer, edit: (lines: string[]) => string[], opts: { footer?: "keep" | "recompute" } = {}): Buffer {
  const lines = edit(backupLines(buffer));
  return gzipLines(opts.footer === "recompute" ? refooter(lines) : lines);
}

/** Індекси рядків таблиці у файлі (між ["table", name] і наступним керівним рядком). */
export function tableRowIndexes(lines: string[], table: string): number[] {
  const start = lines.indexOf(JSON.stringify(["table", table]));
  if (start < 0) throw new Error(`table ${table} is not in the file`);
  const out: number[] = [];
  for (let i = start + 1; i < lines.length && lines[i]!.startsWith("{"); i++) out.push(i);
  return out;
}
