/**
 * Резервна копія (пакет B): перевірка файлу й відмови відновлення.
 *  - перевірка нічого не пише (знімок усіх таблиць, журнал і послідовності — ті самі);
 *  - кожне пошкодження має свою причину: порожній, не gzip, не копія, інша версія формату, зіпсований заголовок,
 *    обрізаний (gzip і рядки), пошкоджений (CRC gzip, не UTF-8, байт усередині), контрольна сума, кількість, будова,
 *    зайві дані, задовгий рядок, завеликий файл; кілька членів gzip — це той самий файл;
 *  - відновлення відмовляє: слово підтвердження, пошкоджений файл, інша міграція (старіша / новіша), інші таблиці,
 *    інший магазин (робочий режим), непорожня база, помилка даних у транзакції, розбіжність після вставки
 *    (повторна перевірка в транзакції) — і після КОЖНОЇ відмови база-ціль та сама; працівник — ForbiddenError;
 *  - PostgreSQL: таблиця зайнята іншою транзакцією — «спробуйте ще раз» після lock_timeout;
 *  - наприкінці те саме відновлення малими частинами (7 рядків / 3000 символів) успішне й дає ті самі таблиці.
 * Джерело — базове демо (seedDemoData: замовлення, накладні, склад, історія). PGlite; з TEST_DATABASE_URL — PostgreSQL.
 */
import zlib from "node:zlib";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { seedReferenceData } from "~/db/seed/seed.server";
import { ForbiddenError } from "~/domain/permissions";
import { startBackupDownload } from "~/modules/backup/export.server";
import { BACKUP_PROBLEMS, type BackupProblem } from "~/modules/backup/format";
import { verifyBackupFile, type BackupReadLimits, DEFAULT_READ_LIMITS } from "~/modules/backup/reader.server";
import { restoreBackupFromFile, type RestoreOutcome } from "~/modules/backup/restore.server";
import { createTestEnv, openTestDatabase, OWNER, STAFF, type TestEnv } from "../helpers";
import { backupLines, backupToBuffer, chunksOf, editBackup, gzipLines, sequenceStates, snapshotTables, tableRowIndexes, writeTemp } from "./helpers";

const SHOP = "src-shop.myshopify.com";
const now = () => new Date();

let env: TestEnv;
let target: DatabaseHandle;
let buffer: Buffer;
/** Таблиці джерела в момент копії (= вміст файлу) і після неї (+ рядок журналу backup.downloaded). */
let sourceSnapshot: Map<string, { rows: number; md5: string }>;
let sourceAfter: Map<string, { rows: number; md5: string }>;
let targetBefore: { tables: Map<string, { rows: number; md5: string }>; sequences: Record<string, string> };

const ctxOf = (db: DatabaseHandle["db"], extra: { mode?: "demo" | "production" } = {}) => ({ db, actor: OWNER, now, mode: extra.mode ?? ("demo" as const) });
const restore = (file: Buffer, opts: { confirm?: string; sessionShop?: string | null; mode?: "demo" | "production"; lockTimeout?: string; db?: DatabaseHandle["db"] } = {}) =>
  restoreBackupFromFile(ctxOf(opts.db ?? target.db, { mode: opts.mode }), writeTemp(file), {
    confirm: opts.confirm ?? "ВІДНОВИТИ",
    ...(opts.sessionShop !== undefined ? { sessionShop: opts.sessionShop } : {}),
    ...(opts.lockTimeout ? { lockTimeout: opts.lockTimeout } : {}),
  });
const verify = (file: Buffer, limits?: Partial<BackupReadLimits>) => verifyBackupFile(target.db, chunksOf(file, 4096), { limits: { ...DEFAULT_READ_LIMITS, ...limits } });

const withHeader = (edit: (h: Record<string, unknown> & { migration: { idx: number; tag: string; hash: string }; tables: Array<{ name: string; columns: string[] }> }) => void) =>
  editBackup(buffer, (lines) => {
    const h = JSON.parse(lines[0]!);
    edit(h);
    return [JSON.stringify(h), ...lines.slice(1)];
  });

/** Змінити рядок таблиці (перший) функцією над текстом рядка. */
const withRow = (table: string, change: (line: string) => string, footer: "keep" | "recompute") =>
  editBackup(
    buffer,
    (lines) => {
      const [i] = tableRowIndexes(lines, table);
      const out = lines.slice();
      out[i!] = change(out[i!]!);
      return out;
    },
    { footer },
  );

async function expectTargetUnchanged() {
  expect(await snapshotTables(target.db)).toEqual(targetBefore.tables);
  expect(await sequenceStates(target.db)).toEqual(targetBefore.sequences);
}

beforeAll(async () => {
  env = await createTestEnv({ seed: true });
  await env.handle.db.execute(sql`update stores set shop_domain = ${SHOP} where id = 'default'`);
  sourceSnapshot = await snapshotTables(env.handle.db);
  const res = await backupToBuffer({ db: env.handle.db, actor: OWNER, now });
  expect(res.result.ok).toBe(true);
  buffer = res.buffer;
  sourceAfter = await snapshotTables(env.handle.db);
  expect(sourceAfter.get("audit_log")!.rows).toBe(sourceSnapshot.get("audit_log")!.rows + 1);
  target = await openTestDatabase();
  await seedReferenceData(target.db);
  targetBefore = { tables: await snapshotTables(target.db), sequences: await sequenceStates(target.db) };
}, 600_000);

afterAll(async () => {
  await target?.close();
  await env?.close();
});

describe("verification", () => {
  it("a good file: complete, same migration, same tables; shop and counts are reported", async () => {
    const report = await verify(buffer);
    expect(report.ok).toBe(true);
    expect(report.compatibility).toMatchObject({ migration: "same", schema: true });
    expect(report.file?.shop).toBe(SHOP);
    expect(report.file?.tables).toBe(sourceSnapshot.size);
    expect(report.file?.rows).toBe([...sourceSnapshot.values()].reduce((s, t) => s + t.rows, 0));
    expect(report.file?.highlights.find((h) => h.table === "orders")?.rows).toBe(sourceSnapshot.get("orders")!.rows);
    expect(report.compressedBytes).toBe(buffer.length);
  });

  it("several gzip members (a re-packed file) are the same file", async () => {
    const text = zlib.gunzipSync(buffer);
    const cut = text.indexOf(0x0a, Math.floor(text.length / 2)) + 1;
    const twoMembers = Buffer.concat([zlib.gzipSync(text.subarray(0, cut)), zlib.gzipSync(text.subarray(cut))]);
    expect((await verify(twoMembers)).ok).toBe(true);
  });

  it("every kind of damage has its own reason", async () => {
    const raw = zlib.gunzipSync(buffer);
    const lines = backupLines(buffer);
    const orderRow = tableRowIndexes(lines, "orders")[0]!;
    const notUtf8 = Buffer.from(raw);
    notUtf8[Buffer.byteLength(`${lines.slice(0, orderRow).join("\n")}\n`) + 3] = 0xff;
    const crc = Buffer.from(buffer);
    crc[crc.length - 8] = crc[crc.length - 8]! ^ 0xff;
    const cases: Array<[string, Buffer, BackupProblem, string?, Partial<BackupReadLimits>?]> = [
      ["empty", Buffer.alloc(0), "empty"],
      ["plain text", Buffer.from("hello, this is not a backup"), "not_gzip"],
      ["another gzip JSON", gzipLines(['{"hello": 1}']), "not_backup"],
      ["gzip text", gzipLines(["just text"]), "not_backup"],
      ["format version 2", withHeader((h) => (h.version = 2)), "unsupported_version"],
      ["header without tables", withHeader((h) => delete (h as { tables?: unknown }).tables), "bad_header"],
      ["header with a duplicated table", withHeader((h) => h.tables.push(h.tables[0]!)), "bad_header"],
      ["gzip cut in the middle", buffer.subarray(0, Math.floor(buffer.length / 2)), "truncated"],
      ["lines cut before the summary", gzipLines(lines.slice(0, -1)), "truncated"],
      ["last line without a newline", zlib.gzipSync(Buffer.from(lines.join("\n"), "utf8")), "truncated"],
      ["gzip checksum (CRC32) damaged", crc, "corrupted"],
      ["a row is not UTF-8", zlib.gzipSync(notUtf8), "corrupted", "orders"],
      ["a row changed", withRow("orders", (l) => l.replace(/"order_number":"([^"]*)"/, '"order_number":"$1-x"'), "keep"), "checksum_mismatch", "orders"],
      ["a row removed", editBackup(buffer, (ls) => ls.filter((_, i) => i !== orderRow)), "count_mismatch", "orders"],
      ["a table marker removed", editBackup(buffer, (ls) => ls.filter((l) => l !== JSON.stringify(["table", "orders"]))), "bad_structure"],
      ["garbage after the file", Buffer.concat([buffer, Buffer.from("garbage")]), "trailing_data"],
      ["a row after the summary", gzipLines([...lines, '{"x":1}']), "trailing_data"],
      ["a line longer than the limit", buffer, "line_too_long", undefined, { maxLineBytes: 64 }],
      ["compressed size over the limit", buffer, "too_large", undefined, { maxCompressedBytes: 1000 }],
      ["decompressed size over the limit", buffer, "too_large", undefined, { maxDecompressedBytes: 4000 }],
    ];
    const seen = new Set<BackupProblem>();
    for (const [name, file, problem, table, limits] of cases) {
      const report = await verify(file, limits);
      expect({ name, ok: report.ok, problem: report.problem, ...(table ? { table: report.table } : {}) }).toEqual({ name, ok: false, problem, ...(table ? { table } : {}) });
      seen.add(problem);
    }
    expect([...seen].sort()).toEqual([...BACKUP_PROBLEMS].sort());
    // Байт усередині стиснутих даних: причина залежить від місця, але файл не приймається.
    const middle = Buffer.from(buffer);
    middle[Math.floor(middle.length / 2)] = middle[Math.floor(middle.length / 2)]! ^ 0x5a;
    expect((await verify(middle)).ok).toBe(false);
  });

  it("verification writes nothing (all tables, history and sequences are the same)", async () => {
    await verify(buffer);
    await verify(buffer.subarray(0, 100));
    await verifyBackupFile(env.handle.db, chunksOf(buffer));
    await expectTargetUnchanged();
    expect(await snapshotTables(env.handle.db)).toEqual(sourceAfter);
  });
});

describe("restore refusals (the target database stays the same)", () => {
  it("staff cannot download or restore (the route answers 403 before this)", async () => {
    expect(() => startBackupDownload({ db: env.handle.db, actor: STAFF, now })).toThrow(ForbiddenError);
    await expect(restoreBackupFromFile({ db: target.db, actor: STAFF, now, mode: "demo" }, writeTemp(buffer), { confirm: "ВІДНОВИТИ" })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("the confirmation word is required", async () => {
    expect(await restore(buffer, { confirm: "так" })).toEqual({ ok: false, refusal: "confirmation" });
    expect(await restore(buffer, { confirm: "" })).toEqual({ ok: false, refusal: "confirmation" });
  });

  it("a damaged file is refused with the reason", async () => {
    expect(await restore(buffer.subarray(0, Math.floor(buffer.length * 0.8)))).toMatchObject({ ok: false, refusal: "file", problem: "truncated" });
    expect(await restore(withRow("orders", (l) => l.replace('"currency":"', '"currency":"X'), "keep"))).toEqual({
      ok: false,
      refusal: "file",
      problem: "checksum_mismatch",
      table: "orders",
    });
  });

  it("another migration (older / newer) is refused; verification explains it", async () => {
    for (const [delta, relation] of [
      [-1, "older"],
      [1, "newer"],
    ] as const) {
      const file = withHeader((h) => {
        h.migration = { idx: h.migration.idx + delta, tag: `00${h.migration.idx + delta}_other`, hash: "0".repeat(64) };
      });
      const report = await verify(file);
      expect(report.ok).toBe(true);
      expect(report.compatibility?.migration).toBe(relation);
      const outcome = (await restore(file)) as Extract<RestoreOutcome, { compatibility: unknown }>;
      expect(outcome.refusal).toBe("migration");
      expect(outcome.compatibility.migration).toBe(relation);
    }
    // Той самий номер, інший вміст міграції (хеш) — теж інша версія.
    const sameIdx = withHeader((h) => (h.migration.hash = "f".repeat(64)));
    expect(await restore(sameIdx)).toMatchObject({ ok: false, refusal: "migration", compatibility: { migration: "different" } });
  });

  it("different tables / columns are refused", async () => {
    const file = withHeader((h) => {
      const t = h.tables.find((x) => x.name === "warehouses")!;
      t.columns[1] = "renamed_column";
    });
    expect((await verify(file)).compatibility?.schema).toBe(false);
    expect(await restore(file)).toMatchObject({ ok: false, refusal: "schema", compatibility: { migration: "same", schema: false } });
  });

  it("production: a backup of another Shopify store is refused (the same store passes this check)", async () => {
    expect(await restore(buffer, { mode: "production", sessionShop: "other-shop.myshopify.com", confirm: "RESTORE" })).toEqual({ ok: false, refusal: "shop" });
  });

  it("a database with work in it is refused and the blockers are named", async () => {
    const outcome = (await restore(buffer, { db: env.handle.db })) as Extract<RestoreOutcome, { refusal: "not_empty" }>;
    expect(outcome.refusal).toBe("not_empty");
    const tables = outcome.blockers.blocking.map((b) => b.table);
    expect(tables).toEqual(expect.arrayContaining(["shipments", "inventory_movements", "production_batches"]));
    expect(outcome.blockers.blocking.find((b) => b.table === "shipments")?.group).toBe("shipments");
    expect(await snapshotTables(env.handle.db)).toEqual(sourceAfter);
  });

  it("a value the database rejects (NOT NULL) → «damaged file», everything rolled back", async () => {
    const file = withRow("orders", (l) => l.replace(/"currency":"[A-Z]{3}"/, '"currency":null'), "recompute");
    expect((await verify(file)).ok).toBe(true);
    expect(await restore(file)).toEqual({ ok: false, refusal: "file", problem: "corrupted" });
    await expectTargetUnchanged();
  });

  it("re-verification inside the transaction: restored rows differ from the file → mismatch, everything rolled back", async () => {
    // Ключі рядка у зворотному порядку: значення ті самі, але канонічний рядок бази інший — сума таблиці не збігається.
    const file = withRow("warehouses", (l) => JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(l) as Record<string, unknown>).reverse())), "recompute");
    expect((await verify(file)).ok).toBe(true);
    expect(await restore(file)).toEqual({ ok: false, refusal: "mismatch", table: "warehouses" });
    await expectTargetUnchanged();
  });

  it.runIf(Boolean(process.env.TEST_DATABASE_URL))("PostgreSQL: a table held by another transaction → «locked» after lock_timeout, nothing changes", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let markLocked!: () => void;
    const locked = new Promise<void>((r) => (markLocked = r));
    const holder = target.db.transaction(async (tx) => {
      await tx.execute(sql`lock table orders in access share mode`);
      markLocked();
      await held;
    });
    await locked;
    const outcome = await restore(buffer, { lockTimeout: "300ms" });
    release();
    await holder;
    expect(outcome).toEqual({ ok: false, refusal: "locked" });
    await expectTargetUnchanged();
  });

  it("after all refusals the target is untouched; the same restore in small batches succeeds and every table equals the source", async () => {
    await expectTargetUnchanged();
    const outcome = await restoreBackupFromFile(ctxOf(target.db), writeTemp(buffer), { confirm: "RESTORE", batchRows: 7, batchChars: 3000 });
    expect(outcome).toMatchObject({ ok: true, tables: sourceSnapshot.size, replaced: [] });
    const restored = await snapshotTables(target.db);
    expect([...sourceSnapshot.keys()].filter((t) => t !== "audit_log" && JSON.stringify(restored.get(t)) !== JSON.stringify(sourceSnapshot.get(t)))).toEqual([]);
    expect(restored.get("audit_log")!.rows).toBe(sourceSnapshot.get("audit_log")!.rows + 1);
  });
});
