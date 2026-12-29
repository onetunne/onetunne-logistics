import fs from "node:fs";
import path from "node:path";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import type { PgDatabase, PgQueryResultHKT, PgTransaction } from "drizzle-orm/pg-core";
import type { ExtractTablesWithRelations } from "drizzle-orm";
import type { PoolConfig } from "pg";
import * as schema from "./schema";
import { migrateDatabase } from "./migrate.server";
import { logger, redact } from "~/lib/logger.server";

export type Schema = typeof schema;
/** Спільний тип для node-postgres (production) та PGlite (демо/тести). */
export type Db = PgDatabase<PgQueryResultHKT, Schema>;
export type Tx = PgTransaction<PgQueryResultHKT, Schema, ExtractTablesWithRelations<Schema>>;
export type DbOrTx = Db | Tx;

export interface DatabaseHandle {
  db: Db;
  driver: "pg" | "pglite";
  close(): Promise<void>;
}

/**
 * Параметри старту з'єднань застосунку (етап 6, S5, R8-29): JIT PostgreSQL вимкнено. Великі фінансові запити (список
 * «Фінанси → Замовлення», панель, експорт, набір для ШІ) мають планову вартість у мільйони через підзапити курсів, тож
 * при jit=on (типово в PostgreSQL 16 з LLVM) кожен запит компілює сотні функцій: на 20 000 замовлень список за 30 днів —
 * ≈3,9 с, з них ≈3,55 с JIT, без JIT ≈0,35 с. Параметр `options` старту з'єднання (не SET після підключення — без
 * додаткового запиту й без паралельних запитів на клієнті). PGOPTIONS середовища зберігаються (додаються спереду);
 * `options` у самому DATABASE_URL має перевагу над цим (правило pg) — тоді JIT вирішує власник рядка підключення.
 */
export const POSTGRES_JIT_OFF_OPTION = "-c jit=off";

export function postgresStartupOptions(env: { PGOPTIONS?: string | undefined } = process.env): string {
  const inherited = env.PGOPTIONS?.trim();
  return inherited ? `${inherited} ${POSTGRES_JIT_OFF_OPTION}` : POSTGRES_JIT_OFF_OPTION;
}

/** Мінімальний інтерфейс пулу pg для guardConnectionErrors (тест підставляє власний EventEmitter). */
export interface ErrorEmittingPool {
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "connect", listener: (client: { on(event: "error", listener: (error: Error) => void): unknown }) => void): unknown;
}

/**
 * Обрив з'єднання з PostgreSQL (перезапуск чи обслуговування бази на Render, зміна тарифу бази, мережа) не зупиняє
 * процес. Без слухача pg видає невловлену подію `error` (з'єднання в пулі — на пулі, видане з пулу між запитами
 * транзакції — на клієнті), і Node завершує процес разом з усіма запитами й завданнями черги (репетиція 2026-12-17:
 * pg_terminate_backend → "Unhandled 'error' event", процес зупинився). Зламаний клієнт пул прибирає сам (вільний —
 * одразу, виданий — при поверненні), наступний запит відкриває нове з'єднання; запит чи транзакція на зламаному
 * клієнті завершується звичайною помилкою. Журнал — рядок `db.connection_lost` на клієнт: лише тип і код помилки
 * (без тексту, хоста й назви бази). Слухач пулу — лише щоб подія не стала невловленою (той самий збій уже записано).
 */
export function guardConnectionErrors(pool: ErrorEmittingPool): void {
  pool.on("error", () => {});
  pool.on("connect", (client) => {
    // pg може видати кілька подій на один обрив (помилка сервера, потім «Connection terminated») — у журнал перша.
    let logged = false;
    client.on("error", (error) => {
      if (logged) return;
      logged = true;
      logger.warn("db.connection_lost", runtimeErrorLogFields(error));
    });
  });
}

/** Найбільша кількість з'єднань пулу застосунку. */
export const POSTGRES_POOL_MAX = 10;
/**
 * Тиша на з'єднанні (мс), після якої ОС починає перевіряти, чи живий сервер (TCP keepalive). Без цього з'єднання, яке
 * мережа «тихо» обірвала (без RST: перезапуск бази, обслуговування, збій мережі Render), чекає відповіді на вже
 * надісланий запит вічно — завдання черги, що його виконує, не завершується, а за ним стоять усі наступні (аудит
 * стабільності перед запуском). Перевірки йдуть лише в тиші й не заважають довгим запитам: сервер відповідає на них,
 * навіть поки рахує. Мертве з'єднання (libuv: 10 перевірок по 1 с) → помилка запиту → повтор завдання; запис у журнал
 * `db.connection_lost` (guardConnectionErrors).
 */
export const POSTGRES_KEEPALIVE_INITIAL_DELAY_MS = 30_000;
/**
 * Найдовше очікування (мс) нового з'єднання з базою або вільного з'єднання пулу. Без нього недоступна база (пакети
 * губляться) чи пул, зайнятий завислими запитами, тримають запит сторінки чи завдання без кінця; з ним — звичайна
 * помилка через 30 с (сторінка показує помилку, завдання повторюється; /healthz → 503, і Render перезапускає екземпляр).
 */
export const POSTGRES_CONNECTION_TIMEOUT_MS = 30_000;

/** Параметри пулу робочої бази (окремо — щоб тест перевірив саме їх, а не власну копію). */
export function postgresPoolOptions(
  connectionString: string,
  overrides: { connectionTimeoutMs?: number } = {},
  env: { PGOPTIONS?: string | undefined } = process.env,
): PoolConfig {
  return {
    connectionString,
    max: POSTGRES_POOL_MAX,
    options: postgresStartupOptions(env),
    keepAlive: true,
    keepAliveInitialDelayMillis: POSTGRES_KEEPALIVE_INITIAL_DELAY_MS,
    connectionTimeoutMillis: overrides.connectionTimeoutMs ?? POSTGRES_CONNECTION_TIMEOUT_MS,
  };
}

/** Робоча база PostgreSQL (DATABASE_URL). */
export async function openPostgres(connectionString: string, opts: { migrate?: boolean } = {}): Promise<DatabaseHandle> {
  const { Pool } = await import("pg");
  const pool = new Pool(postgresPoolOptions(connectionString));
  guardConnectionErrors(pool);
  const db = drizzlePg(pool, { schema }) as unknown as Db;
  if (opts.migrate !== false) {
    try {
      await migrateDatabase(db, "pg");
    } catch (e) {
      // Невдалий запуск повторюється — пул закривається, інакше кожна спроба тримала б ще до 10 з'єднань PostgreSQL.
      await pool.end().catch(() => {});
      throw e;
    }
  }
  return { db, driver: "pg", close: () => pool.end() };
}

/** Заборона запису на рівні PostgreSQL: будь-який INSERT / UPDATE / DELETE / DDL на з'єднанні — помилка 25006. */
export const POSTGRES_READ_ONLY_OPTION = "-c default_transaction_read_only=on";

/** Окремий малий пул лише для читання (перевірка сервера, modules/ops). Без міграцій; вільні з'єднання закриваються. */
export async function openPostgresReadOnly(connectionString: string): Promise<DatabaseHandle> {
  const { Pool } = await import("pg");
  const base = postgresPoolOptions(connectionString);
  const pool = new Pool({ ...base, max: 2, idleTimeoutMillis: 10_000, options: `${base.options} ${POSTGRES_READ_ONLY_OPTION}`, statement_timeout: 30_000 });
  guardConnectionErrors(pool);
  return { db: drizzlePg(pool, { schema }) as unknown as Db, driver: "pg", close: () => pool.end() };
}

/**
 * shared_buffers ФАЙЛОВОЇ демо-бази PGlite (типово в PGlite — 128MB). Демо працює на хостингу з 512 МБ пам'яті:
 * менший буфер сторінок зменшує пік пам'яті процесу при першому заповненні демо. Бази тестів у пам'яті й робочий
 * PostgreSQL це не змінює. Параметри старту PGlite замінюють типові повністю — тому PGlite.defaultStartParams + наш.
 * Вимір (етап 6, крок S4; зібране демо, нова тека даних, NODE_OPTIONS=--max-old-space-size=192, по 3 запуски; VmHWM):
 * 128MB — пік першого запуску (заповнення) 474–491 МіБ, повторного 392–412 МіБ; 32MB — 333–348 МіБ і 308–311 МіБ.
 * Час до /healthz 200 не змінився (≈13 с перший запуск, ≈1,3 с повторний). Тека, заповнена зі 128MB, відкривається.
 */
export const DEMO_PGLITE_SHARED_BUFFERS = "32MB";

/**
 * Вбудований PostgreSQL (PGlite) — для автономного демо та тестів.
 * dataDir = undefined → у пам'яті; інакше файлове сховище (зберігається між перезапусками) з shared_buffers
 * DEMO_PGLITE_SHARED_BUFFERS.
 */
export async function openPglite(dataDir?: string): Promise<DatabaseHandle> {
  const { PGlite } = await import("@electric-sql/pglite");
  if (dataDir) fs.mkdirSync(path.dirname(path.resolve(dataDir)), { recursive: true });
  const client = dataDir
    ? new PGlite(path.resolve(dataDir), { startParams: [...PGlite.defaultStartParams, "-c", `shared_buffers=${DEMO_PGLITE_SHARED_BUFFERS}`] })
    : new PGlite();
  const db = drizzlePglite(client, { schema }) as unknown as Db;
  try {
    await migrateDatabase(db, "pglite");
  } catch (e) {
    // Етап 6, S4: без закриття кожна повторна спроба (запит, /healthz) лишала б ще один екземпляр PGlite (сотні МБ).
    await client.close().catch(() => {});
    throw e;
  }
  return { db, driver: "pglite", close: () => client.close() };
}

/** Затримка повторного запуску середовища після збою: 5 с, далі щоразу вдвічі більша, не більше 5 хв. */
export const RUNTIME_RETRY_BASE_MS = 5_000;
export const RUNTIME_RETRY_MAX_MS = 5 * 60_000;

export function runtimeRetryDelayMs(attempt: number): number {
  return Math.min(RUNTIME_RETRY_MAX_MS, RUNTIME_RETRY_BASE_MS * 2 ** Math.min(Math.max(0, attempt - 1), 16));
}

/** Крок запуску середовища для журналу збою (лише назва кроку — без тексту помилки). */
export type RuntimeInitStep = "config" | "prepare" | "open" | "seed" | "setup";

/** Стан запуску середовища (у globalThis — переживає перезавантаження модулів під час розробки). */
export interface RuntimeInitState<T> {
  promise?: Promise<T>;
  failure?: { error: unknown; attempt: number; retryAt: number };
}

/** Безпечні поля помилки для журналу: лише тип і код (SQLSTATE / системний), без тексту, SQL і рядка підключення. */
export function runtimeErrorLogFields(error: unknown): { errorType: string; errorCode?: string } {
  if (!(error instanceof Error)) return { errorType: typeof error };
  const { code } = redact(error) as { code?: string };
  const errorType = /^[A-Za-z][A-Za-z0-9_.]{0,63}$/.test(error.name) ? error.name : "Error";
  return code ? { errorType, errorCode: code } : { errorType };
}

/**
 * Спільний запуск середовища (демо / робоче). Паралельні запити чекають одну спробу; після збою до кінця затримки
 * (runtimeRetryDelayMs) кожен запит одразу отримує ту саму помилку — без нової спроби й нового відкриття бази
 * (етап 6, S4: інакше кожен запит, зокрема /healthz, відкривав би нову базу, і процес вичерпував пам'ять).
 * Збій — один рядок журналу `<event>` на спробу (тип/код помилки, крок запуску `step`, номер спроби, затримка);
 * успіх скидає лічильник спроб. На успішний запуск не впливає.
 */
export function initRuntimeWithBackoff<T>(
  state: RuntimeInitState<T>,
  init: (step: (name: RuntimeInitStep) => void) => Promise<T>,
  opts: { event: string; now?: () => number },
): Promise<T> {
  if (state.promise) return state.promise;
  const now = opts.now ?? Date.now;
  const failure = state.failure;
  if (failure && now() < failure.retryAt) return Promise.reject(failure.error);
  const attempt = (failure?.attempt ?? 0) + 1;
  let step: RuntimeInitStep | undefined;
  const promise = (async () =>
    init((name) => {
      step = name;
    }))().then(
    (value) => {
      state.failure = undefined;
      return value;
    },
    (error: unknown) => {
      const retryInMs = runtimeRetryDelayMs(attempt);
      state.failure = { error, attempt, retryAt: now() + retryInMs };
      state.promise = undefined;
      try {
        logger.error(opts.event, { ...runtimeErrorLogFields(error), ...(step ? { step } : {}), attempt, retryInMs });
      } catch {
        // журнал не підміняє початкову помилку
      }
      throw error;
    },
  );
  state.promise = promise;
  return promise;
}
