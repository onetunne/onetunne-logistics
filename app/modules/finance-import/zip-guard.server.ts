/**
 * Етап 6, WP5: захист ZIP перед розбором XLSX (docs/stage6-design.md §7.3, §20.5). Потоковий `Unzip` fflate рахує
 * ФАКТИЧНО розпаковані байти (а не заявлені в заголовках): ≤ 200 записів, ≤ 10 МБ на запис (аркуш, спільні рядки),
 * ≤ 30 МБ разом; заявлений розмір понад ліміт — відмова одразу. Стиснені дані подаються порціями по 1 КБ (≤ ~1 МБ
 * виходу за крок) з поверненням керування циклу подій кожні ~8 мс — «zip-бомба» чи неправдиві розміри не блокують
 * сервер. Той самий потоковий порядок локальних заголовків читає read-excel-file (unzipper), тож захист бачить ті
 * самі записи, що й розбір. Друга лінія захисту — Worker з лімітом купи й тайм-аутом 15 с (xlsx.server.ts).
 */
import { Unzip, UnzipInflate, type UnzipFile } from "fflate";
import { WORKER_TIMEOUT_MS, ZIP_GUARD_CHUNK_BYTES, ZIP_MAX_ENTRIES, ZIP_MAX_ENTRY_BYTES, ZIP_MAX_TOTAL_BYTES } from "./limits";

export type ZipGuardCode = "zip_too_many_entries" | "zip_entry_too_large" | "zip_total_too_large" | "zip_invalid" | "zip_timeout";

export type ZipGuardResult = { ok: true; entries: number; totalBytes: number } | { ok: false; code: ZipGuardCode };

export interface ZipGuardLimits {
  maxEntries: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
  chunkBytes: number;
  timeoutMs: number;
}

export const DEFAULT_ZIP_GUARD_LIMITS: ZipGuardLimits = {
  maxEntries: ZIP_MAX_ENTRIES,
  maxEntryBytes: ZIP_MAX_ENTRY_BYTES,
  maxTotalBytes: ZIP_MAX_TOTAL_BYTES,
  chunkBytes: ZIP_GUARD_CHUNK_BYTES,
  timeoutMs: WORKER_TIMEOUT_MS,
};

const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

export async function guardZip(bytes: Uint8Array, limits: ZipGuardLimits = DEFAULT_ZIP_GUARD_LIMITS): Promise<ZipGuardResult> {
  let failure: ZipGuardCode | null = null;
  let entries = 0;
  let total = 0;
  let declaredTotal = 0;
  const open: UnzipFile[] = [];
  const fail = (code: ZipGuardCode) => {
    failure ??= code;
    for (const f of open) {
      try {
        f.terminate();
      } catch {
        // ігнорувати: потік уже завершено
      }
    }
  };
  const unzip = new Unzip((file) => {
    if (failure) return;
    entries++;
    if (entries > limits.maxEntries) return fail("zip_too_many_entries");
    const declared = typeof file.originalSize === "number" && Number.isFinite(file.originalSize) ? file.originalSize : 0;
    if (declared > limits.maxEntryBytes) return fail("zip_entry_too_large");
    declaredTotal += declared;
    if (declaredTotal > limits.maxTotalBytes) return fail("zip_total_too_large");
    let own = 0;
    file.ondata = (err, data) => {
      if (failure) return;
      if (err) return fail("zip_invalid");
      own += data.length;
      total += data.length;
      if (own > limits.maxEntryBytes) return fail("zip_entry_too_large");
      if (total > limits.maxTotalBytes) return fail("zip_total_too_large");
    };
    open.push(file);
    try {
      file.start();
    } catch {
      fail("zip_invalid");
    }
  });
  unzip.register(UnzipInflate);
  const started = Date.now();
  let sliceStarted = Date.now();
  try {
    for (let offset = 0; offset < bytes.length && !failure; offset += limits.chunkBytes) {
      const end = Math.min(bytes.length, offset + limits.chunkBytes);
      unzip.push(bytes.subarray(offset, end), end >= bytes.length);
      if (Date.now() - sliceStarted >= 8) {
        await yieldToLoop();
        sliceStarted = Date.now();
        if (Date.now() - started > limits.timeoutMs) fail("zip_timeout");
      }
    }
  } catch {
    fail("zip_invalid");
  }
  if (failure) return { ok: false, code: failure };
  if (entries === 0) return { ok: false, code: "zip_invalid" };
  return { ok: true, entries, totalBytes: total };
}
