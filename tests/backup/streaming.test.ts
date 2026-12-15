/**
 * Резервна копія (пакет B): потік і обмежена пам'ять.
 *  - відповідь починається (заголовок файлу готовий) ДО читання першої таблиці;
 *  - сторінки рядків обмежені (firstRows / maxRows / targetChars), файл з малими сторінками — той самий файл;
 *  - зворотний тиск: поки клієнт не читає, база далі не читається (≈ 5 МБ даних, клієнт прочитав один шматок);
 *  - клієнт скасував / пішов (AbortSignal) / не читає довше stallMs → копія переривається, журнал не пишеться, слот
 *    звільняється; поки копія триває — друга операція «зайнято» (409);
 *  - тимчасовий файл завантаження: межа розміру, порожній файл, права 0600, прибирання старих тек.
 * PGlite; з TEST_DATABASE_URL — PostgreSQL.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedReferenceData } from "~/db/seed/seed.server";
import type { DatabaseHandle } from "~/db/client.server";
import { DomainError } from "~/lib/errors";
import { activeBackupOperation, tryAcquireBackupSlot } from "~/modules/backup/access.server";
import { rowsOf } from "~/modules/backup/catalog.server";
import { startBackupDownload } from "~/modules/backup/export.server";
import { BackupFormatError, readBackupStream } from "~/modules/backup/reader.server";
import { spoolUpload } from "~/modules/backup/upload.server";
import { openTestDatabase, OWNER } from "../helpers";
import { backupLines, backupToBuffer, chunksOf, readAll } from "./helpers";

const BULK_ROWS = 4000;
const now = () => new Date();
let db: DatabaseHandle;

async function downloads(): Promise<number> {
  const [r] = rowsOf(await db.db.execute(sql`select count(*)::int as n from audit_log where action = 'backup.downloaded'`));
  return Number(r?.n ?? 0);
}

beforeAll(async () => {
  db = await openTestDatabase();
  await seedReferenceData(db.db);
  // ≈ 5 МБ погано стисних даних (md5): 4000 рядків історії по ≈ 1,3 КБ.
  await db.db.execute(sql`insert into audit_log (actor_type, actor_id, action, entity_type, details)
    select 'system', 'system', 'test.bulk', 'test',
      jsonb_build_object('blob', (select string_agg(md5(random()::text || g::text || i::text), '') from generate_series(1, 40) as i))
    from generate_series(1, ${BULK_ROWS}) as g`);
}, 300_000);

afterAll(async () => db?.close());

describe("download stream", () => {
  it("the header is ready before any table is read; pages are bounded; small pages give the same file", async () => {
    const pages: Array<{ table: string; rows: number }> = [];
    const download = startBackupDownload({ db: db.db, actor: OWNER, now }, { appCommit: null, firstRows: 10, maxRows: 50, targetChars: 10_000, onPage: (p) => pages.push(p) });
    await download.ready;
    expect(pages).toEqual([]);
    const small = await readAll(download.body);
    expect(await download.done).toMatchObject({ ok: true });
    expect(Math.max(...pages.map((p) => p.rows))).toBeLessThanOrEqual(50);
    const audit = pages.filter((p) => p.table === "audit_log");
    expect(audit[0]!.rows).toBeLessThanOrEqual(10);
    // ≈ 1,3 КБ рядок, targetChars 10 000 → сторінки по ≤ 8 рядків.
    expect(Math.max(...audit.slice(1).map((p) => p.rows))).toBeLessThanOrEqual(8);
    expect(audit.reduce((s, p) => s + p.rows, 0)).toBeGreaterThanOrEqual(BULK_ROWS);
    expect((await readBackupStream(chunksOf(small))).ok).toBe(true);
    // Той самий вміст, що й зі звичайними сторінками: суми кожної таблиці однакові (audit_log — плюс рядок
    // backup.downloaded першої копії).
    const normal = await backupToBuffer({ db: db.db, actor: OWNER, now });
    type Footer = { tables: Array<{ name: string; rows: number; sha256: string }> };
    const footerOf = (buf: Buffer) => (JSON.parse(backupLines(buf).at(-1)!) as [string, Footer])[1].tables;
    const fa = footerOf(small);
    const fb = footerOf(normal.buffer);
    expect(fa.filter((t) => t.name !== "audit_log")).toEqual(fb.filter((t) => t.name !== "audit_log"));
    expect(fb.find((t) => t.name === "audit_log")!.rows).toBe(fa.find((t) => t.name === "audit_log")!.rows + 1);
  });

  it("backpressure: while the client does not read, the database is not read further; cancel → aborted, no history row, slot free", async () => {
    const before = await downloads();
    const pages: Array<{ table: string; rows: number }> = [];
    const download = startBackupDownload({ db: db.db, actor: OWNER, now }, { appCommit: null, maxRows: 50, gzipLevel: 1, onPage: (p) => pages.push(p) });
    await download.ready;
    const reader = download.body.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    // Без зворотного тиску вся копія читається ≈ за 0,7 с; з ним після 1,5 с прочитано лише кілька сторінок (≈ 150 рядків).
    await new Promise((r) => setTimeout(r, 1500));
    const auditRows = pages.filter((p) => p.table === "audit_log").reduce((s, p) => s + p.rows, 0);
    expect(auditRows).toBeLessThan(BULK_ROWS / 4);
    expect(activeBackupOperation()).toBe("download");
    // Поки копія триває — друга операція «зайнято».
    let busy: unknown;
    try {
      startBackupDownload({ db: db.db, actor: OWNER, now });
    } catch (e) {
      busy = e;
    }
    expect(busy).toBeInstanceOf(DomainError);
    expect(busy).toMatchObject({ code: "backup.error.busy", status: 409 });
    expect(tryAcquireBackupSlot("verify")).toBeNull();
    await reader.cancel();
    expect(await download.done).toEqual({ ok: false, reason: "aborted" });
    expect(activeBackupOperation()).toBeNull();
    expect(await downloads()).toBe(before);
  });

  it("the request is aborted (client gone) → aborted; a client that stops reading → stalled", async () => {
    const before = await downloads();
    const controller = new AbortController();
    const aborted = startBackupDownload({ db: db.db, actor: OWNER, now }, { appCommit: null, signal: controller.signal });
    await aborted.ready;
    await aborted.body.getReader().read();
    controller.abort();
    expect(await aborted.done).toEqual({ ok: false, reason: "aborted" });
    const stalled = startBackupDownload({ db: db.db, actor: OWNER, now }, { appCommit: null, stallMs: 200, gzipLevel: 1 });
    await stalled.ready;
    expect(await stalled.done).toEqual({ ok: false, reason: "stalled" });
    expect(activeBackupOperation()).toBeNull();
    expect(await downloads()).toBe(before);
    // Після перерваних копій база працює: повна копія вдається й пише журнал.
    expect((await backupToBuffer({ db: db.db, actor: OWNER, now })).result.ok).toBe(true);
    expect(await downloads()).toBe(before + 1);
  });
});

describe("upload spooling (restore reads the file from disk, not memory)", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ot-backup-spool-"));
  afterAll(() => fs.rmSync(base, { recursive: true, force: true }));
  async function* bytes(n: number, chunk = 64 * 1024): AsyncGenerator<Uint8Array> {
    for (let i = 0; i < n; i += chunk) yield Buffer.alloc(Math.min(chunk, n - i), 7);
  }

  it("writes the body to a private temporary file and removes it", async () => {
    const up = await spoolUpload(bytes(300_000), { maxBytes: 1_000_000, tmpDir: base });
    expect(up.bytes).toBe(300_000);
    expect(fs.statSync(up.path).size).toBe(300_000);
    expect(fs.statSync(up.path).mode & 0o777).toBe(0o600);
    await up.cleanup();
    expect(fs.existsSync(path.dirname(up.path))).toBe(false);
  });

  it("over the limit → too_large, empty → empty; nothing is left behind; old forgotten folders are swept", async () => {
    const old = path.join(base, "ot-restore-forgotten");
    fs.mkdirSync(old);
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(old, twoHoursAgo, twoHoursAgo);
    await expect(spoolUpload(bytes(2_000_000), { maxBytes: 1_000_000, tmpDir: base })).rejects.toMatchObject({ problem: "too_large" });
    await expect(spoolUpload(bytes(0), { maxBytes: 1_000_000, tmpDir: base })).rejects.toBeInstanceOf(BackupFormatError);
    await expect(spoolUpload(null, { maxBytes: 1_000_000, tmpDir: base })).rejects.toMatchObject({ problem: "empty" });
    expect(fs.readdirSync(base).filter((n) => n.startsWith("ot-restore-"))).toEqual([]);
  });
});
