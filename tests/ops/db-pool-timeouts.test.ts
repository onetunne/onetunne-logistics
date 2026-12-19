/**
 * Аудит стабільності перед запуском: «тихо» обірване з'єднання з базою чи база, що не відповідає, не тримають запит
 * сторінки чи завдання черги без кінця. Пул робочої бази вмикає TCP keepalive (мертве з'єднання → помилка запиту →
 * повтор завдання) і має межу очікування з'єднання. Перевірка — проти «мовчазного» TCP-сервера: приймає з'єднання й
 * нічого не відповідає (як база, що зависла або мережа, яка губить пакети). Справжній PostgreSQL не потрібен.
 */
import net from "node:net";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  POSTGRES_CONNECTION_TIMEOUT_MS,
  POSTGRES_JIT_OFF_OPTION,
  POSTGRES_KEEPALIVE_INITIAL_DELAY_MS,
  POSTGRES_POOL_MAX,
  postgresPoolOptions,
} from "~/db/client.server";

let server: net.Server;
let url = "";
const sockets = new Set<net.Socket>();

beforeAll(async () => {
  server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    // Нічого не відповідаємо: pg надіслав повідомлення старту й чекає на автентифікацію.
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  url = `postgres://user:pass@127.0.0.1:${port}/db`;
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  for (const s of sockets) s.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("postgresPoolOptions", () => {
  it("enables TCP keepalive, bounds the connection wait and keeps JIT off", () => {
    const o = postgresPoolOptions("postgres://x", {}, {});
    expect(o).toMatchObject({
      connectionString: "postgres://x",
      max: POSTGRES_POOL_MAX,
      options: POSTGRES_JIT_OFF_OPTION,
      keepAlive: true,
      keepAliveInitialDelayMillis: POSTGRES_KEEPALIVE_INITIAL_DELAY_MS,
      connectionTimeoutMillis: POSTGRES_CONNECTION_TIMEOUT_MS,
    });
    expect(POSTGRES_POOL_MAX).toBe(10);
    // Межі розумні: не мить (повільний старт бази) і не хвилини (Render перезапускає за 60 с збоїв /healthz).
    expect(POSTGRES_CONNECTION_TIMEOUT_MS).toBe(30_000);
    expect(POSTGRES_KEEPALIVE_INITIAL_DELAY_MS).toBe(30_000);
  });
});

describe("a database that accepts TCP and never answers", () => {
  it("the pool socket gets keepalive and the query fails after the connection timeout instead of hanging", async () => {
    const keepAlive = vi.spyOn(net.Socket.prototype, "setKeepAlive");
    const pool = new pg.Pool(postgresPoolOptions(url, { connectionTimeoutMs: 400 }, {}));
    pool.on("error", () => {});
    const started = Date.now();
    await expect(pool.query("select 1")).rejects.toThrow(/timeout/i);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(350);
    expect(elapsed).toBeLessThan(5_000);
    // pg вмикає keepalive на сокеті одразу після TCP-з'єднання — з нашою затримкою.
    expect(keepAlive).toHaveBeenCalledWith(true, POSTGRES_KEEPALIVE_INITIAL_DELAY_MS);
    await pool.end();
  });

  it("a caller waiting for a free pool client also gets an error instead of waiting forever", async () => {
    const pool = new pg.Pool({ ...postgresPoolOptions(url, { connectionTimeoutMs: 400 }, {}), max: 1 });
    pool.on("error", () => {});
    const first = pool.query("select 1").catch((e: Error) => e);
    const second = pool.query("select 1").catch((e: Error) => e);
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBeInstanceOf(Error);
    expect(b).toBeInstanceOf(Error);
    expect(String((b as Error).message)).toMatch(/timeout/i);
    await pool.end();
  });
});
