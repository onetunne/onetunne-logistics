/**
 * Етап 6, WP5: читання форми імпорту з ЛІМІТОМ ДО розбору multipart (docs/stage6-design.md §7.3 крок 1, §20.4):
 * `Content-Length` понад ліміт → 413 одразу; потік тіла рахується лічильником байтів і обривається, щойно перевищено
 * ліміт (10 МБ файлу + запас на поля форми); лише потім тіло розбирається як multipart. Файл повертається байтами в
 * пам'яті цього запиту — на диск і в базу не пишеться.
 */
import { IMPORT_MAX_FILE_BYTES, IMPORT_MULTIPART_OVERHEAD_BYTES } from "./limits";
import { megabytes } from "./file-kind";

export type UploadFormResult =
  | { ok: true; form: FormData; bytes: number }
  | { ok: false; status: 413; size: string; max: string }
  | { ok: false; status: 400 };

export const IMPORT_MAX_BODY_BYTES = IMPORT_MAX_FILE_BYTES + IMPORT_MULTIPART_OVERHEAD_BYTES;

export async function readLimitedForm(request: Request, limit = IMPORT_MAX_BODY_BYTES): Promise<UploadFormResult> {
  const max = megabytes(IMPORT_MAX_FILE_BYTES);
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > limit) return { ok: false, status: 413, size: megabytes(declared), max };
  const contentType = request.headers.get("content-type") ?? "";
  if (!request.body) return { ok: false, status: 400 };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, status: 413, size: megabytes(total), max };
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    body.set(c, offset);
    offset += c.byteLength;
  }
  try {
    const form = await new Response(body, { headers: { "content-type": contentType } }).formData();
    return { ok: true, form, bytes: total };
  } catch {
    return { ok: false, status: 400 };
  }
}

/** Файл форми → байти (ліміт — той самий 10 МБ; браузер не може обійти перевірку розміру). */
export async function formFileBytes(form: FormData, name = "file"): Promise<Uint8Array | null> {
  const f = form.get(name);
  if (!f || typeof f === "string") return null;
  const buf = await f.arrayBuffer();
  return new Uint8Array(buf);
}
