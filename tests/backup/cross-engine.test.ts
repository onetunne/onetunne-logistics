/**
 * Резервна копія (пакет B): копія між різними рушіями й версіями PostgreSQL — справжній PostgreSQL (TEST_DATABASE_URL,
 * тут 16) → PGlite (PostgreSQL 17) і навпаки. Канонічні рядки (row_to_json у сесії UTC/ISO) однакові, тож перевірка
 * сум усередині транзакції відновлення проходить, а кожна таблиця збігається. Лише з TEST_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openPglite, type DatabaseHandle } from "~/db/client.server";
import { seedReferenceData } from "~/db/seed/seed.server";
import { restoreBackupFromFile } from "~/modules/backup/restore.server";
import { createTestEnv, openTestDatabase, OWNER, type TestEnv } from "../helpers";
import { backupToBuffer, snapshotTables, writeTemp } from "./helpers";

const PG = process.env.TEST_DATABASE_URL;
const now = () => new Date();

async function withoutPg<T>(fn: () => Promise<T>): Promise<T> {
  const saved = process.env.TEST_DATABASE_URL;
  delete process.env.TEST_DATABASE_URL;
  try {
    return await fn();
  } finally {
    if (saved !== undefined) process.env.TEST_DATABASE_URL = saved;
  }
}

describe.runIf(Boolean(PG))("backup between PostgreSQL and PGlite", () => {
  let pgSource: TestEnv;
  let liteSource: TestEnv;
  const targets: DatabaseHandle[] = [];

  beforeAll(async () => {
    pgSource = await createTestEnv({ seed: true });
    liteSource = await withoutPg(() => createTestEnv({ seed: true }));
  }, 600_000);

  afterAll(async () => {
    for (const t of targets) await t.close();
    await pgSource?.close();
    await liteSource?.close();
  });

  async function roundTrip(source: TestEnv, target: DatabaseHandle) {
    targets.push(target);
    await seedReferenceData(target.db);
    const before = await snapshotTables(source.handle.db);
    const { buffer, result } = await backupToBuffer({ db: source.handle.db, actor: OWNER, now });
    expect(result.ok).toBe(true);
    const outcome = await restoreBackupFromFile({ db: target.db, actor: OWNER, now, mode: "demo" }, writeTemp(buffer), { confirm: "ВІДНОВИТИ" });
    expect(outcome).toMatchObject({ ok: true });
    const after = await snapshotTables(target.db);
    expect([...before.keys()].filter((t) => t !== "audit_log" && JSON.stringify(before.get(t)) !== JSON.stringify(after.get(t)))).toEqual([]);
    expect(after.get("audit_log")!.rows).toBe(before.get("audit_log")!.rows + 1);
  }

  it("PostgreSQL → PGlite", async () => {
    await roundTrip(pgSource, await openPglite());
  }, 300_000);

  it("PGlite → PostgreSQL", async () => {
    await roundTrip(liteSource, await openTestDatabase());
  }, 300_000);
});
