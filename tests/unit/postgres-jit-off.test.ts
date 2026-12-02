/**
 * Етап 6, S5 (R8-29): JIT PostgreSQL вимкнено для всіх з'єднань пулу застосунку (openPostgres). Великі фінансові
 * запити (список «Фінанси → Замовлення», панель, експорт, набір для ШІ) інакше щоразу компілюють сотні функцій JIT
 * (≈3,5 с на 20 000 замовлень при ≈0,35 с самого виконання). Перевірка на справжньому PostgreSQL (TEST_DATABASE_URL):
 * сервер типово має jit=on, а кожне з'єднання пулу (паралельні запити — різні клієнти; транзакція) — jit=off.
 * PGlite не змінюється.
 */
import pg from "pg";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openPostgres, postgresStartupOptions, POSTGRES_JIT_OFF_OPTION, type DatabaseHandle } from "~/db/client.server";

const URL_ = process.env.TEST_DATABASE_URL;
let hd: DatabaseHandle | null = null;

beforeAll(async () => {
  if (URL_) hd = await openPostgres(URL_, { migrate: false });
});
afterAll(async () => {
  await hd?.close();
});

const jitOf = async (run: (q: ReturnType<typeof sql>) => Promise<unknown>): Promise<string> => {
  const r = (await run(sql`show jit`)) as { rows: Array<{ jit: string }> };
  return r.rows[0]!.jit;
};

describe("postgresStartupOptions", () => {
  it("always disables JIT and keeps PGOPTIONS from the environment", () => {
    expect(postgresStartupOptions({})).toBe("-c jit=off");
    expect(POSTGRES_JIT_OFF_OPTION).toBe("-c jit=off");
    expect(postgresStartupOptions({ PGOPTIONS: "  -c statement_timeout=60000 " })).toBe("-c statement_timeout=60000 -c jit=off");
  });
});

describe.skipIf(!URL_)("R8-29: application pool connections run with jit = off (PostgreSQL)", () => {
  it("a raw connection reports the server default (here on), the application pool connections have it off", async () => {
    const raw = new pg.Client({ connectionString: URL_ });
    await raw.connect();
    try {
      const r = await raw.query<{ jit: string }>("show jit");
      // Без нашого параметра — типове значення сервера (PostgreSQL 16 з LLVM: on). Якщо сервер уже має off — тест
      // нижче все одно перевіряє наше з'єднання.
      expect(["on", "off"]).toContain(r.rows[0]!.jit);
    } finally {
      await raw.end();
    }
    const db = hd!.db;
    // Кілька одночасних запитів пулу — різні з'єднання (до max 10); кожне стартує з -c jit=off.
    const many = await Promise.all(Array.from({ length: 6 }, () => jitOf((q) => db.execute(q))));
    expect(many).toEqual(Array(6).fill("off"));
    expect(await db.transaction((tx) => jitOf((q) => tx.execute(q)))).toBe("off");
  });
});
