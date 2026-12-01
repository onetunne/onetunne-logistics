/**
 * Етап 6, WP5: розбір завантаженого файлу рахунку (docs/stage6-design.md §7.3 крок 1). Порядок: розмір ≤ 10 МБ →
 * «магічні» байти (старий .xls — відмова) → SHA-256 → XLSX: захист ZIP за фактичними байтами → Worker; CSV (файл або
 * вставлений текст) — теж у Worker-і (UTF-8 fatal, запасний Windows-1251, BOM, роздільник `;` `,` TAB, явний
 * max_record_size). Сервер файл НЕ зберігає: браузер надсилає його на кожному кроці, збереження перевіряє SHA-256.
 */
import { createHash } from "node:crypto";
import type { ImportFileKind } from "./types";
import { detectFileKind, megabytes } from "./file-kind";
import { IMPORT_MAX_FILE_BYTES } from "./limits";
import { parseInWorker, type ParsedSheet, type WorkerParseCode } from "./xlsx.server";
import { guardZip, type ZipGuardCode } from "./zip-guard.server";

export type UploadInput = { kind: "file"; bytes: Uint8Array } | { kind: "text"; text: string };

export interface ParsedUpload {
  fileKind: ImportFileKind;
  sha256: string;
  size: number;
  encoding: string | null;
  delimiter: string | null;
  sheets: ParsedSheet[];
}

export type ParseRefusal =
  | { code: "file_empty" }
  | { code: "file_too_large"; size: string; max: string }
  | { code: "legacy_xls" }
  | { code: ZipGuardCode }
  | { code: WorkerParseCode };

export type ParseUploadResult = { ok: true; parsed: ParsedUpload } | ({ ok: false } & ParseRefusal);

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export interface ParseUploadOptions {
  csvDelimiter?: ";" | "," | "\t" | null;
  /** Лише тести: тайм-аут Worker-а. */
  timeoutMs?: number;
}

export async function parseUpload(input: UploadInput, opts: ParseUploadOptions = {}): Promise<ParseUploadResult> {
  const bytes = input.kind === "file" ? input.bytes : new TextEncoder().encode(input.text);
  if (bytes.length === 0 || (input.kind === "text" && input.text.trim() === "")) return { ok: false, code: "file_empty" };
  if (bytes.length > IMPORT_MAX_FILE_BYTES) return { ok: false, code: "file_too_large", size: megabytes(bytes.length), max: megabytes(IMPORT_MAX_FILE_BYTES) };
  const detected = input.kind === "text" ? "csv" : detectFileKind(bytes);
  if (detected === "xls_legacy") return { ok: false, code: "legacy_xls" };
  const sha256 = sha256Hex(bytes);
  const fileKind: ImportFileKind = input.kind === "text" ? "csv_text" : detected;
  if (detected === "xlsx") {
    const guard = await guardZip(bytes);
    if (!guard.ok) return { ok: false, code: guard.code };
  }
  const parsed = await parseInWorker(bytes, { kind: detected === "xlsx" ? "xlsx" : "csv", csvDelimiter: opts.csvDelimiter ?? null, timeoutMs: opts.timeoutMs });
  if (!parsed.ok) return { ok: false, code: parsed.code };
  return { ok: true, parsed: { fileKind, sha256, size: bytes.length, encoding: parsed.encoding, delimiter: parsed.delimiter, sheets: parsed.sheets } };
}
