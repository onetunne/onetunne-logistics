/**
 * Резервна копія: тимчасове збереження завантаженого файлу для відновлення. Файл пишеться потоком на диск (не в
 * пам'ять) у власну теку os.tmpdir()/ot-restore-* з правами 0600 і видаляється одразу після відновлення (а забуті
 * теки старші за годину — під час наступного завантаження). Межа — BACKUP_MAX_UPLOAD_BYTES.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { BackupFormatError } from "./reader.server";

const PREFIX = "ot-restore-";
const STALE_MS = 60 * 60 * 1000;

export interface SpooledUpload {
  path: string;
  bytes: number;
  cleanup(): Promise<void>;
}

async function sweepStale(dir: string, now: number): Promise<void> {
  try {
    for (const name of await fs.promises.readdir(dir)) {
      if (!name.startsWith(PREFIX)) continue;
      const full = path.join(dir, name);
      try {
        const stat = await fs.promises.stat(full);
        if (now - stat.mtimeMs > STALE_MS) await fs.promises.rm(full, { recursive: true, force: true });
      } catch {
        // інший процес уже прибрав
      }
    }
  } catch {
    // тека недоступна — не заважає новому завантаженню
  }
}

/** Тіло запиту (web ReadableStream) як потік Node для читання копії без буферизації. */
export function bodySource(body: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  return Readable.fromWeb(body as import("node:stream/web").ReadableStream<Uint8Array>);
}

/** Зберегти тіло запиту у тимчасовий файл; більше за maxBytes → BackupFormatError("too_large"), порожнє → "empty". */
export async function spoolUpload(
  body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | null,
  opts: { maxBytes: number; tmpDir?: string; now?: number },
): Promise<SpooledUpload> {
  if (!body) throw new BackupFormatError("empty");
  const base = opts.tmpDir ?? os.tmpdir();
  await sweepStale(base, opts.now ?? Date.now());
  const dir = await fs.promises.mkdtemp(path.join(base, PREFIX));
  const file = path.join(dir, "backup.jsonl.gz");
  const cleanup = () => fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  let bytes = 0;
  try {
    const source =
      typeof (body as ReadableStream<Uint8Array>).getReader === "function"
        ? Readable.from(bodySource(body as ReadableStream<Uint8Array>))
        : Readable.from(body as AsyncIterable<Uint8Array>);
    const limit = new Transform({
      transform(chunk: Buffer, _enc, callback) {
        bytes += chunk.length;
        if (bytes > opts.maxBytes) callback(new BackupFormatError("too_large"));
        else callback(null, chunk);
      },
    });
    await pipeline(source, limit, fs.createWriteStream(file, { flags: "wx", mode: 0o600 }));
  } catch (e) {
    await cleanup();
    throw e;
  }
  if (bytes === 0) {
    await cleanup();
    throw new BackupFormatError("empty");
  }
  return { path: file, bytes, cleanup };
}
