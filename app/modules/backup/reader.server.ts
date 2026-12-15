/**
 * Резервна копія: потокове читання файлу (format.ts) — перевірка цілісності gzip, заголовка, структури, кількостей і
 * SHA-256 кожної таблиці. Файл не буферизується повністю: розпакування й розбір рядків — потоком, у пам'яті лише
 * поточний рядок (≤ BACKUP_MAX_LINE_BYTES). Перевірка нічого не пише в базу; відновлення (restore.server.ts) читає той
 * самий файл тим самим кодом і вставляє рядки через `onRow`.
 */
import { isUtf8 } from "node:buffer";
import { createHash, type Hash } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import type { DbOrTx } from "~/db/client.server";
import { currentMigration, loadBackupCatalog, type BackupCatalog, type MigrationInfo } from "./catalog.server";
import {
  BACKUP_FORMAT,
  BACKUP_MAX_DECOMPRESSED_BYTES,
  BACKUP_MAX_LINE_BYTES,
  BACKUP_MAX_UPLOAD_BYTES,
  BACKUP_VERSION,
  CONTROL_END,
  CONTROL_TABLE,
  backupFooterSchema,
  backupHeaderSchema,
  type BackupFooter,
  type BackupHeader,
  type BackupProblem,
} from "./format";

export class BackupFormatError extends Error {
  constructor(
    readonly problem: BackupProblem,
    readonly table?: string,
  ) {
    super(`backup file: ${problem}`);
    this.name = "BackupFormatError";
  }
}

export interface BackupReadLimits {
  maxCompressedBytes: number;
  maxDecompressedBytes: number;
  maxLineBytes: number;
}

export const DEFAULT_READ_LIMITS: BackupReadLimits = {
  maxCompressedBytes: BACKUP_MAX_UPLOAD_BYTES,
  maxDecompressedBytes: BACKUP_MAX_DECOMPRESSED_BYTES,
  maxLineBytes: BACKUP_MAX_LINE_BYTES,
};

export interface BackupReadVisitor {
  onHeader?(header: BackupHeader): Promise<void> | void;
  onTableStart?(table: string): Promise<void> | void;
  /** Рядок таблиці — байти UTF-8 без "\n" (перевірені: UTF-8, об'єкт JSON за першим і останнім символом). */
  onRow?(table: string, line: Buffer): Promise<void> | void;
  onTableEnd?(table: string, rows: number): Promise<void> | void;
  /** Підсумок файлу збігся з даними (кількості й суми) — перед перевіркою кінця файлу. */
  onFooter?(footer: BackupFooter): Promise<void> | void;
}

export type BackupReadResult =
  | { ok: true; header: BackupHeader; footer: BackupFooter; compressedBytes: number; decompressedBytes: number }
  | { ok: false; problem: BackupProblem; table?: string; header?: BackupHeader; compressedBytes: number; decompressedBytes: number };

const NL = Buffer.from("\n");

/** Скасування потоку (наслідок іншої помилки), а не її причина. */
function isAbortLike(e: unknown): boolean {
  const x = e as { name?: unknown; code?: unknown } | null;
  return x?.name === "AbortError" || x?.code === "ABORT_ERR" || x?.code === "ERR_STREAM_PREMATURE_CLOSE";
}

/** Помилку джерела — запам'ятати як першу (див. readBackupStream). */
async function* noted<T>(source: AsyncGenerator<T>, note: (e: unknown) => void): AsyncGenerator<T> {
  try {
    yield* source;
  } catch (e) {
    note(e);
    throw e;
  }
}

/** Байти джерела з перевіркою підпису gzip і межі розміру. */
async function* checkedSource(source: AsyncIterable<Uint8Array>, limits: BackupReadLimits, stats: { compressed: number }): AsyncGenerator<Buffer> {
  let head = Buffer.alloc(0);
  let checked = false;
  for await (const raw of source) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    if (chunk.length === 0) continue;
    stats.compressed += chunk.length;
    if (stats.compressed > limits.maxCompressedBytes) throw new BackupFormatError("too_large");
    if (!checked) {
      head = Buffer.concat([head, chunk]);
      if (head.length < 2) continue;
      if (head[0] !== 0x1f || head[1] !== 0x8b) throw new BackupFormatError("not_gzip");
      checked = true;
      yield head;
      continue;
    }
    yield chunk;
  }
  if (!checked) throw new BackupFormatError(head.length === 0 ? "empty" : "not_gzip");
}

function parseJson(line: Buffer): unknown {
  if (!isUtf8(line)) return undefined;
  try {
    return JSON.parse(line.toString("utf8"));
  } catch {
    return undefined;
  }
}

function validateHeader(value: unknown): BackupHeader {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new BackupFormatError("not_backup");
  const v = value as { format?: unknown; version?: unknown };
  if (v.format !== BACKUP_FORMAT) throw new BackupFormatError("not_backup");
  if (v.version !== BACKUP_VERSION) throw new BackupFormatError("unsupported_version");
  const parsed = backupHeaderSchema.safeParse(value);
  if (!parsed.success) throw new BackupFormatError("bad_header");
  const header = parsed.data;
  const names = new Set<string>();
  for (const t of header.tables) {
    if (names.has(t.name) || new Set(t.columns).size !== t.columns.length) throw new BackupFormatError("bad_header");
    names.add(t.name);
  }
  for (const s of header.sequences) {
    const t = header.tables.find((x) => x.name === s.table);
    if (!t || !t.columns.includes(s.column)) throw new BackupFormatError("bad_header");
  }
  return header;
}

/**
 * Прочитати файл копії потоком і перевірити його повністю. Помилка формату → `{ ok: false, problem }`; помилки
 * джерела (обрив завантаження) і відвідувача (база) передаються далі.
 */
export async function readBackupStream(
  source: AsyncIterable<Uint8Array>,
  visitor: BackupReadVisitor = {},
  limits: BackupReadLimits = DEFAULT_READ_LIMITS,
): Promise<BackupReadResult> {
  const stats = { compressed: 0, decompressed: 0 };
  let header: BackupHeader | undefined;
  let footer: BackupFooter | undefined;
  let state: "header" | "tables" | "ended" = "header";
  let tableIndex = -1;
  let current: { name: string; rows: number; hash: Hash } | null = null;
  const seen: Array<{ name: string; rows: number; sha256: string }> = [];

  const finishTable = async () => {
    if (!current) return;
    seen.push({ name: current.name, rows: current.rows, sha256: current.hash.digest("hex") });
    await visitor.onTableEnd?.(current.name, current.rows);
    current = null;
  };

  const handleLine = async (line: Buffer) => {
    if (state === "ended") throw new BackupFormatError("trailing_data");
    if (state === "header") {
      header = validateHeader(parseJson(line));
      state = "tables";
      await visitor.onHeader?.(header);
      return;
    }
    const first = line[0];
    if (first === 0x7b) {
      // Рядок таблиці: {…}
      if (!current) throw new BackupFormatError("bad_structure");
      if (line[line.length - 1] !== 0x7d) throw new BackupFormatError("bad_structure", current.name);
      if (!isUtf8(line)) throw new BackupFormatError("corrupted", current.name);
      current.hash.update(line);
      current.hash.update(NL);
      current.rows += 1;
      await visitor.onRow?.(current.name, line);
      return;
    }
    if (first !== 0x5b) throw new BackupFormatError("bad_structure", current?.name);
    const control = parseJson(line);
    if (!Array.isArray(control) || control.length !== 2) throw new BackupFormatError("bad_structure", current?.name);
    const h = header!;
    if (control[0] === CONTROL_TABLE) {
      await finishTable();
      tableIndex += 1;
      const expected = h.tables[tableIndex];
      if (!expected || control[1] !== expected.name) throw new BackupFormatError("bad_structure");
      current = { name: expected.name, rows: 0, hash: createHash("sha256") };
      await visitor.onTableStart?.(expected.name);
      return;
    }
    if (control[0] === CONTROL_END) {
      await finishTable();
      if (tableIndex !== h.tables.length - 1) throw new BackupFormatError("bad_structure");
      const parsed = backupFooterSchema.safeParse(control[1]);
      if (!parsed.success || parsed.data.tables.length !== h.tables.length) throw new BackupFormatError("bad_structure");
      let total = 0;
      for (let i = 0; i < h.tables.length; i++) {
        const want = parsed.data.tables[i]!;
        const got = seen[i]!;
        if (want.name !== got.name) throw new BackupFormatError("bad_structure");
        if (want.rows !== got.rows) throw new BackupFormatError("count_mismatch", got.name);
        if (want.sha256 !== got.sha256) throw new BackupFormatError("checksum_mismatch", got.name);
        total += got.rows;
      }
      if (parsed.data.rows !== total) throw new BackupFormatError("count_mismatch");
      footer = parsed.data;
      state = "ended";
      await visitor.onFooter?.(footer);
      return;
    }
    throw new BackupFormatError("bad_structure", current?.name);
  };

  // Перша справжня помилка (джерело, розпакування, розбір, відвідувач). pipeline, коли кінцева функція падає під час
  // роботи gunzip, відхиляється з AbortError замість неї — тож причина береться звідси.
  let firstError: unknown;
  const note = (e: unknown) => {
    if (firstError === undefined && !isAbortLike(e)) firstError = e;
  };

  const consume = async (gunzipped: AsyncIterable<Buffer>) => {
    try {
      await consumeLines(gunzipped);
    } catch (e) {
      note(e);
      throw e;
    }
  };

  const consumeLines = async (gunzipped: AsyncIterable<Buffer>) => {
    let parts: Buffer[] = [];
    let partsLength = 0;
    for await (const chunk of gunzipped) {
      stats.decompressed += chunk.length;
      if (stats.decompressed > limits.maxDecompressedBytes) throw new BackupFormatError("too_large");
      let start = 0;
      for (;;) {
        const nl = chunk.indexOf(0x0a, start);
        if (nl === -1) {
          if (start < chunk.length) {
            const rest = chunk.subarray(start);
            parts.push(rest);
            partsLength += rest.length;
            if (partsLength > limits.maxLineBytes) throw new BackupFormatError("line_too_long", current?.name);
          }
          break;
        }
        const piece = chunk.subarray(start, nl);
        let line: Buffer;
        if (partsLength > 0) {
          parts.push(piece);
          line = Buffer.concat(parts, partsLength + piece.length);
          parts = [];
          partsLength = 0;
        } else line = piece;
        if (line.length > limits.maxLineBytes) throw new BackupFormatError("line_too_long", current?.name);
        if (line.length === 0) throw new BackupFormatError(state === "header" ? "not_backup" : "bad_structure", current?.name);
        await handleLine(line);
        start = nl + 1;
      }
    }
    // Останній рядок без "\n" — файл обірвано (запис завжди закінчує рядок).
    if (partsLength > 0) throw new BackupFormatError(state === "header" ? "not_backup" : "truncated", current?.name);
    if (state !== "ended") throw new BackupFormatError(state === "header" ? "not_backup" : "truncated", current?.name);
  };

  const fail = (problem: BackupProblem, table?: string): BackupReadResult => ({
    ok: false,
    problem,
    ...(table ? { table } : {}),
    ...(header ? { header } : {}),
    compressedBytes: stats.compressed,
    decompressedBytes: stats.decompressed,
  });

  try {
    await pipeline(Readable.from(noted(checkedSource(source, limits, stats), note), { objectMode: false }), zlib.createGunzip(), consume);
  } catch (raw) {
    const e = firstError ?? raw;
    if (e instanceof BackupFormatError) return fail(e.problem, e.table);
    const code = (e as { code?: unknown } | null)?.code;
    if (code === "Z_BUF_ERROR") return fail("truncated", (current as { name: string } | null)?.name);
    if (typeof code === "string" && code.startsWith("Z_")) {
      // Після кінця члена gzip байти читаються як новий член архіву: не-gzip сміття → помилка заголовка («incorrect
      // header check») — «зайві дані» (перший член уже розпаковувався; заголовок першого перевіряє checkedSource).
      // Невірна контрольна сума CRC32 / довжина, зіпсовані стиснуті дані — файл пошкоджено. (Розпаковане разом із
      // помилкою gzip може не дійти до розбору — тож ознака не «підсумок прочитано», а «дані вже розпаковувалися».)
      const message = e instanceof Error ? e.message : "";
      const trailing = ((state as string) === "ended" || stats.decompressed > 0) && /header check|unknown compression method/i.test(message);
      return fail(trailing ? "trailing_data" : "corrupted", (current as { name: string } | null)?.name);
    }
    throw e;
  }
  return { ok: true, header: header!, footer: footer!, compressedBytes: stats.compressed, decompressedBytes: stats.decompressed };
}

// ---------------------------------------------------------------------------
// Сумісність файлу з цією базою
// ---------------------------------------------------------------------------

export type MigrationRelation = "same" | "older" | "newer" | "different";

export interface BackupCompatibility {
  migration: MigrationRelation;
  /** Таблиці й колонки (назви й порядок) збігаються з цією базою. */
  schema: boolean;
  current: MigrationInfo | null;
  /** Міграція, якою зроблено копію. */
  file: MigrationInfo;
}

export function migrationRelation(file: MigrationInfo, current: MigrationInfo | null): MigrationRelation {
  if (!current) return "different";
  if (file.idx === current.idx) return file.hash === current.hash && file.tag === current.tag ? "same" : "different";
  return file.idx < current.idx ? "older" : "newer";
}

export function schemaMatches(header: BackupHeader, catalog: BackupCatalog): boolean {
  if (header.tables.length !== catalog.tables.length) return false;
  for (let i = 0; i < header.tables.length; i++) {
    const a = header.tables[i]!;
    const b = catalog.tables[i]!;
    if (a.name !== b.name || a.columns.length !== b.columns.length) return false;
    for (let j = 0; j < a.columns.length; j++) if (a.columns[j] !== b.columns[j]!.name) return false;
  }
  const seqA = header.sequences.map((s) => `${s.table}.${s.column}`).sort();
  const seqB = catalog.sequences.map((s) => `${s.table}.${s.column}`).sort();
  return seqA.length === seqB.length && seqA.every((s, i) => s === seqB[i]);
}

export async function checkCompatibility(db: DbOrTx, header: BackupHeader): Promise<BackupCompatibility> {
  const [current, catalog] = [await currentMigration(db), await loadBackupCatalog(db)];
  return { migration: migrationRelation(header.migration, current), schema: schemaMatches(header, catalog), current, file: header.migration };
}

// ---------------------------------------------------------------------------
// Перевірка файлу для сторінки (без запису в базу)
// ---------------------------------------------------------------------------

/** Таблиці, кількість рядків яких показується власнику після перевірки. */
export const BACKUP_HIGHLIGHT_TABLES = ["orders", "shipments", "product_variants", "inventory_movements", "finance_entries", "audit_log"] as const;

export interface BackupFileSummary {
  createdAt: string;
  appCommit: string | null;
  migration: MigrationInfo;
  tables: number;
  rows: number;
  /** Магазин, до якого прив'язано дані копії (stores.shop_domain рядка default). */
  shop: string | null;
  highlights: Array<{ table: string; rows: number }>;
}

export interface BackupVerifyReport {
  ok: boolean;
  problem?: BackupProblem;
  table?: string;
  file?: BackupFileSummary;
  compatibility?: BackupCompatibility;
  compressedBytes: number;
  decompressedBytes: number;
}

/** Рядок `stores` (id = default) → shop_domain. */
function storeShopOf(line: Buffer): { isDefault: boolean; shop: string | null } {
  const value = parseJson(line) as { id?: unknown; shop_domain?: unknown } | undefined;
  if (!value || value.id !== "default") return { isDefault: false, shop: null };
  return { isDefault: true, shop: typeof value.shop_domain === "string" ? value.shop_domain : null };
}

/** Відвідувач, що запам'ятовує магазин копії (для перевірки й відновлення). */
export function shopCollector(): { visitor: Pick<BackupReadVisitor, "onRow">; shop: () => string | null } {
  let shop: string | null = null;
  return {
    visitor: {
      onRow(table, line) {
        if (table !== "stores") return;
        const r = storeShopOf(line);
        if (r.isDefault) shop = r.shop;
      },
    },
    shop: () => shop,
  };
}

/** Повна перевірка файлу (цілісність, структура, суми, сумісність). Нічого не пише. */
export async function verifyBackupFile(
  db: DbOrTx,
  source: AsyncIterable<Uint8Array>,
  opts: { limits?: BackupReadLimits } = {},
): Promise<BackupVerifyReport> {
  const shop = shopCollector();
  const result = await readBackupStream(source, shop.visitor, opts.limits ?? DEFAULT_READ_LIMITS);
  if (!result.ok) {
    return {
      ok: false,
      problem: result.problem,
      ...(result.table ? { table: result.table } : {}),
      compressedBytes: result.compressedBytes,
      decompressedBytes: result.decompressedBytes,
    };
  }
  const { header, footer } = result;
  const rowsOfTable = new Map(footer.tables.map((t) => [t.name, t.rows]));
  return {
    ok: true,
    file: {
      createdAt: header.createdAt,
      appCommit: header.appCommit,
      migration: header.migration,
      tables: header.tables.length,
      rows: footer.rows,
      shop: shop.shop(),
      highlights: BACKUP_HIGHLIGHT_TABLES.filter((t) => rowsOfTable.has(t)).map((t) => ({ table: t, rows: rowsOfTable.get(t) ?? 0 })),
    },
    compatibility: await checkCompatibility(db, header),
    compressedBytes: result.compressedBytes,
    decompressedBytes: result.decompressedBytes,
  };
}
