/**
 * Репетиція відкату 2026-12-17: обрив з'єднань PostgreSQL (pg_terminate_backend — так само, як при перезапуску,
 * обслуговуванні чи зміні тарифу бази на Render) зупиняв процес: "Unhandled 'error' event" на пулі pg. Тепер
 * guardConnectionErrors (db/client.server.ts) ловить подію на пулі й на кожному клієнті: процес працює далі, запит на
 * зламаному з'єднанні завершується звичайною помилкою, наступний — на новому з'єднанні; журнал — лише тип і код.
 * Частина з PostgreSQL — лише з TEST_DATABASE_URL (окрема тимчасова база; обриваються лише її з'єднання).
 */
import { EventEmitter } from "node:events";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { guardConnectionErrors } from "~/db/client.server";
import { logger } from "~/lib/logger.server";
import { openTestDatabase } from "../helpers";
import { rowsOf } from "./duplicates/helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

/** Подія `error` без слухача на EventEmitter — виняток (у pg — невловлений, процес зупиняється). */
function emitError(target: EventEmitter, error: Error): void {
  target.emit("error", error);
}

describe("guardConnectionErrors — без бази", () => {
  it("без захисту подія error на пулі — виняток (так зупинявся процес)", () => {
    const pool = new EventEmitter();
    expect(() => emitError(pool, new Error("terminating connection due to administrator command"))).toThrow();
  });

  it("подія error на пулі й на клієнті не стає винятком; у журнал — один рядок на клієнт, без тексту помилки", () => {
    const warn = vi.spyOn(logger, "warn");
    const pool = new EventEmitter();
    guardConnectionErrors(pool as never);
    const client = new EventEmitter();
    pool.emit("connect", client);

    const lost = Object.assign(new Error("terminating connection due to administrator command (host dpg-secret-a)"), { code: "57P01" });
    expect(() => emitError(client, lost)).not.toThrow();
    expect(() => emitError(client, new Error("Connection terminated unexpectedly"))).not.toThrow();
    expect(() => emitError(pool, lost)).not.toThrow();

    const lines = warn.mock.calls.filter(([event]) => event === "db.connection_lost");
    expect(lines).toHaveLength(1);
    expect(lines[0]![1]).toEqual({ errorType: "Error", errorCode: "57P01" });
    expect(JSON.stringify(lines)).not.toContain("dpg-secret");

    // Другий клієнт — свій рядок.
    const second = new EventEmitter();
    pool.emit("connect", second);
    expect(() => emitError(second, new Error("read ECONNRESET"))).not.toThrow();
    expect(warn.mock.calls.filter(([event]) => event === "db.connection_lost")).toHaveLength(2);
  });
});

describe.skipIf(!process.env.TEST_DATABASE_URL)("обрив з'єднань справжнього PostgreSQL", () => {
  async function terminateConnections(database: string): Promise<number> {
    const { Client } = await import("pg");
    const admin = new Client({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.connect();
    try {
      const res = await admin.query(
        "select count(*)::int as n from (select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()) t",
        [database],
      );
      return (res.rows[0] as { n: number }).n;
    } finally {
      await admin.end();
    }
  }
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("вільне з'єднання в пулі: процес не зупиняється, наступний запит — на новому з'єднанні", async () => {
    const warn = vi.spyOn(logger, "warn");
    const handle = await openTestDatabase();
    try {
      const [row] = rowsOf<{ name: string }>(await handle.db.execute(sql`select current_database() as name`));
      const database = row!.name;
      expect(await terminateConnections(database)).toBeGreaterThan(0);
      await pause(300);
      const after = rowsOf<{ ok: number }>(await handle.db.execute(sql`select 1 as ok`));
      expect(after[0]!.ok).toBe(1);
      const lines = warn.mock.calls.filter(([event]) => event === "db.connection_lost");
      expect(lines.length).toBeGreaterThan(0);
      for (const [, fields] of lines) expect(Object.keys(fields as object).sort()).toEqual(["errorCode", "errorType"]);
      expect(lines[0]![1]).toEqual({ errorType: "error", errorCode: "57P01" });
    } finally {
      await handle.close();
    }
  });

  it("з'єднання транзакції між запитами: транзакція завершується помилкою, процес працює, база доступна далі", async () => {
    const handle = await openTestDatabase();
    try {
      const [row] = rowsOf<{ name: string }>(await handle.db.execute(sql`select current_database() as name`));
      const database = row!.name;
      const outcome = await handle.db
        .transaction(async (tx) => {
          await tx.execute(sql`select 1`);
          await terminateConnections(database);
          await pause(300);
          await tx.execute(sql`select 2`);
          return "committed";
        })
        .then(
          (value) => value,
          () => "failed",
        );
      expect(outcome).toBe("failed");
      const after = rowsOf<{ ok: number }>(await handle.db.execute(sql`select 3 as ok`));
      expect(after[0]!.ok).toBe(3);
    } finally {
      await handle.close();
    }
  });
});
