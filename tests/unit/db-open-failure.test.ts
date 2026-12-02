/**
 * Етап 6, крок S4b (F1): збій міграцій під час відкриття бази закриває відкритий клієнт.
 * Інцидент S4: тека запуску без drizzle/ → migrateDatabase кидав усередині openPglite, екземпляр PGlite (сотні МБ)
 * лишався відкритим; кожна повторна спроба додавала ще один. Для PostgreSQL — пул з'єднань (до 10) лишався б відкритим.
 */
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";

// Підміна міграцій запам'ятовує клієнт, який відкрив openPglite/openPostgres (drizzle: db.$client).
const h = vi.hoisted(() => ({
  migrateError: null as Error | null,
  clients: [] as unknown[],
  beforeThrow: null as ((db: unknown) => Promise<void>) | null,
}));
vi.mock("~/db/migrate.server", () => ({
  migrateDatabase: vi.fn(async (db: { $client: unknown }) => {
    h.clients.push(db.$client);
    if (h.beforeThrow) await h.beforeThrow(db);
    if (h.migrateError) throw h.migrateError;
  }),
}));

import { openPglite, openPostgres } from "~/db/client.server";
import { migrateDatabase } from "~/db/migrate.server";

afterEach(() => {
  h.migrateError = null;
  h.clients = [];
  h.beforeThrow = null;
  vi.restoreAllMocks();
  vi.mocked(migrateDatabase).mockClear();
});

describe("openPglite: migrations fail", () => {
  it("closes the PGlite client and rethrows the original error", async () => {
    const original = new Error("Can't find meta/_journal.json file (test)");
    h.migrateError = original;
    await expect(openPglite()).rejects.toBe(original);
    expect(migrateDatabase).toHaveBeenCalledTimes(1);
    const client = h.clients[0] as PGlite;
    expect(client).toBeInstanceOf(PGlite);
    expect(client.closed).toBe(true);
  }, 120000);

  it("closing failure does not hide the original error", async () => {
    const original = new Error("migrate failed (test)");
    h.migrateError = original;
    const close = vi.spyOn(PGlite.prototype, "close").mockRejectedValue(new Error("close failed (test)"));
    await expect(openPglite()).rejects.toBe(original);
    expect(close.mock.contexts).toContain(h.clients[0]);
    close.mockRestore();
    await (h.clients[0] as PGlite).close(); // прибирання після тесту
  }, 120000);

  it("success is unchanged: the client stays open until handle.close()", async () => {
    const handle = await openPglite();
    const client = h.clients[0] as PGlite;
    try {
      expect(client.closed).toBe(false);
      await handle.db.execute(sql`select 1`);
    } finally {
      await handle.close();
    }
    expect(client.closed).toBe(true);
  }, 120000);
});

describe("openPostgres: migrations fail", () => {
  // Пул не підключається до бази без запиту (міграції підмінено) — мережевих з'єднань немає.
  const FAKE_URL = "postgres://ot_test:not-a-secret@127.0.0.1:1/ot_none";

  it("ends the pool and rethrows the original error", async () => {
    const original = Object.assign(new Error("connect ECONNREFUSED (test)"), { code: "ECONNREFUSED" });
    h.migrateError = original;
    await expect(openPostgres(FAKE_URL)).rejects.toBe(original);
    expect(migrateDatabase).toHaveBeenCalledTimes(1);
    const pool = h.clients[0] as pg.Pool;
    expect(pool).toBeInstanceOf(pg.Pool);
    expect(pool.ended).toBe(true);
  });

  it("success / migrate:false is unchanged: the pool stays open until handle.close()", async () => {
    const end = vi.spyOn(pg.Pool.prototype, "end");
    const migrated = await openPostgres(FAKE_URL);
    const skipped = await openPostgres(FAKE_URL, { migrate: false });
    expect(migrateDatabase).toHaveBeenCalledTimes(1);
    expect((h.clients[0] as pg.Pool).ended).toBe(false);
    expect(end).not.toHaveBeenCalled();
    await migrated.close();
    await skipped.close();
    expect(end).toHaveBeenCalledTimes(2);
    expect((h.clients[0] as pg.Pool).ended).toBe(true);
  });
});

// Справжній PostgreSQL (TEST_DATABASE_URL): міграція встигла відкрити з'єднання й упала — після збою з'єднань цього
// пулу в pg_stat_activity не лишається (без виправлення — лишалося б простоююче з'єднання на кожну спробу).
describe.runIf(Boolean(process.env.TEST_DATABASE_URL))("openPostgres on PostgreSQL: no connections left after a failed migration", () => {
  it("pg_stat_activity has no connections of the failed pool", async () => {
    const appName = `ot_f1_probe_${process.pid}`;
    const url = new URL(process.env.TEST_DATABASE_URL!);
    url.searchParams.set("application_name", appName);
    const count = async () => {
      const probe = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
      await probe.connect();
      try {
        const res = await probe.query<{ n: string }>("select count(*)::text as n from pg_stat_activity where application_name = $1", [appName]);
        return Number(res.rows[0]?.n);
      } finally {
        await probe.end();
      }
    };
    h.beforeThrow = async (db) => {
      await (db as { execute: (q: unknown) => Promise<unknown> }).execute(sql`select 1`);
      expect(await count()).toBe(1); // з'єднання пулу відкрите
    };
    h.migrateError = new Error("migration failed (test)");
    await expect(openPostgres(url.toString())).rejects.toBe(h.migrateError);
    // Сервер прибирає процес з'єднання асинхронно — чекаємо до 3 с.
    let left = await count();
    for (let i = 0; i < 30 && left > 0; i++) {
      await new Promise((r) => setTimeout(r, 100));
      left = await count();
    }
    expect(left).toBe(0);
  });
});
