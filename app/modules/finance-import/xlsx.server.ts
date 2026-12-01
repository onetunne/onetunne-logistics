/**
 * Етап 6, WP5: запуск розбору файлу у worker_threads Worker (docs/stage6-design.md §7.3): шлях — ЗАВЖДИ
 * `path.join(process.cwd(), "workers/xlsx-parse.mjs")` (серверний код у збірці працює з build/server/index.js, у Vitest і
 * `vite dev` — з app/, тож шлях від поточного модуля був би різним), `resourceLimits.maxOldGenerationSizeMb = 256`,
 * жорсткий тайм-аут 15 с → `terminate()`. Байти передаються (transferList), файл ніде не зберігається.
 * Наявність файлу Worker-а перевіряється при завантаженні модуля (старт сервера: збірка завантажує всі маршрути) —
 * помилка лише в журналі, імпорт тоді відповідає «Розбір файлів недоступний».
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { logger } from "~/lib/logger.server";
import { CSV_MAX_RECORD_SIZE, IMPORT_MAX_CELL_CHARS, IMPORT_MAX_COLUMNS, IMPORT_MAX_ROWS, WORKER_MAX_OLD_GENERATION_MB, WORKER_TIMEOUT_MS } from "./limits";

/** Клітинка після розбору (див. workers/xlsx-parse.mjs). */
export type ParsedCell = null | string | boolean | { n: string } | { d: string };

export interface ParsedSheet {
  name: string;
  rows: ParsedCell[][];
}

export type WorkerParseCode =
  | "timeout"
  | "worker_unavailable"
  | "worker_failed"
  | "too_many_rows"
  | "too_many_columns"
  | "too_many_sheets"
  | "cell_too_long"
  | "record_too_long"
  | "no_sheets"
  | "xlsx_invalid"
  | "csv_invalid";

export type WorkerParseResult =
  | { ok: true; sheets: ParsedSheet[]; encoding: string | null; delimiter: string | null }
  | { ok: false; code: WorkerParseCode };

export function xlsxWorkerPath(): string {
  return path.join(process.cwd(), "workers/xlsx-parse.mjs");
}

/** Перевірка при старті (і для сторінки): чи є файл Worker-а. */
export function isParseWorkerAvailable(): boolean {
  return existsSync(xlsxWorkerPath());
}

if (!isParseWorkerAvailable()) logger.error("finance_import.worker_missing", { path: "workers/xlsx-parse.mjs" });

export interface ParseInWorkerOptions {
  kind: "xlsx" | "csv";
  /** Роздільник CSV, обраний власником (інакше — за рядком заголовка). */
  csvDelimiter?: ";" | "," | "\t" | null;
  /** Лише для тестів: менший тайм-аут (типово 15 с). */
  timeoutMs?: number;
}

const WORKER_CODES = new Set<WorkerParseCode>([
  "too_many_rows",
  "too_many_columns",
  "too_many_sheets",
  "cell_too_long",
  "record_too_long",
  "no_sheets",
  "xlsx_invalid",
  "csv_invalid",
]);

/** Розбирає байти у Worker-і. Ніколи не кидає виняток (окрім помилок програміста). */
export function parseInWorker(bytes: Uint8Array, opts: ParseInWorkerOptions): Promise<WorkerParseResult> {
  const file = xlsxWorkerPath();
  if (!existsSync(file)) return Promise.resolve({ ok: false, code: "worker_unavailable" });
  // Окремий ArrayBuffer (передається Worker-у, у викликача лишається його власна копія).
  const copy = bytes.slice().buffer as ArrayBuffer;
  return new Promise((resolve) => {
    let settled = false;
    let worker: Worker;
    const finish = (r: WorkerParseResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate().catch(() => undefined);
      resolve(r);
    };
    try {
      worker = new Worker(file, {
        workerData: {
          kind: opts.kind,
          bytes: copy,
          limits: { maxRows: IMPORT_MAX_ROWS, maxColumns: IMPORT_MAX_COLUMNS, maxCellChars: IMPORT_MAX_CELL_CHARS, maxRecordSize: CSV_MAX_RECORD_SIZE },
          csv: { delimiter: opts.csvDelimiter ?? null },
        },
        transferList: [copy],
        resourceLimits: { maxOldGenerationSizeMb: WORKER_MAX_OLD_GENERATION_MB },
        stdout: true,
        stderr: true,
      });
    } catch {
      resolve({ ok: false, code: "worker_unavailable" });
      return;
    }
    const timer = setTimeout(() => finish({ ok: false, code: "timeout" }), opts.timeoutMs ?? WORKER_TIMEOUT_MS);
    worker.on("message", (msg: unknown) => {
      const m = msg as { ok?: boolean; code?: string; sheets?: ParsedSheet[]; encoding?: string; delimiter?: string };
      if (m && m.ok === true && Array.isArray(m.sheets)) {
        finish({ ok: true, sheets: m.sheets, encoding: typeof m.encoding === "string" ? m.encoding : null, delimiter: typeof m.delimiter === "string" ? m.delimiter : null });
      } else {
        const code = typeof m?.code === "string" && WORKER_CODES.has(m.code as WorkerParseCode) ? (m.code as WorkerParseCode) : "worker_failed";
        finish({ ok: false, code });
      }
    });
    // Ліміт купи (ERR_WORKER_OUT_OF_MEMORY) або інша помилка Worker-а — без деталей (можуть містити дані файла).
    worker.on("error", () => finish({ ok: false, code: "worker_failed" }));
    worker.on("exit", () => finish({ ok: false, code: "worker_failed" }));
  });
}
