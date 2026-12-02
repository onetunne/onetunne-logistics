/**
 * Етап 6, крок S4b (F1): невдалий запуск робочого середовища (PostgreSQL).
 * - Збій після openPostgres (seedReferenceData тощо) закриває пул — інакше кожна повторна спроба тримала б ще до
 *   10 з'єднань і вичерпала б ліміт з'єднань бази хостингу.
 * - Затримка повторних спроб (5 с, удвічі більша, до 5 хв): запити у вікні отримують ту саму помилку без нового пулу.
 * - Журнал production.runtime_failed — лише тип/код помилки, крок запуску, номер спроби, затримка; без тексту й рядка
 *   підключення.
 * Мережевих запитів немає: openPostgres і seedReferenceData підмінено.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  seedError: null as Error | null,
  env: {} as Record<string, unknown>,
}));
const close = vi.fn(async () => {});
const openPostgres = vi.fn(async () => ({ db: {} as never, driver: "pg" as const, close }));
const seedReferenceData = vi.fn(async () => {
  if (h.seedError) throw h.seedError;
});

vi.mock("~/db/client.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/db/client.server")>()),
  openPostgres,
}));
vi.mock("~/db/seed/seed.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/db/seed/seed.server")>()),
  seedReferenceData,
}));
vi.mock("~/lib/env.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/env.server")>()),
  getEnv: () => h.env,
}));

const FAKE_URL = "postgres://ot_user:not-a-secret@db.example.invalid:5432/ot_prod";
const g = globalThis as unknown as { __otProdRuntimeInit?: unknown };
const T0 = new Date("2026-12-02T10:00:00Z").getTime();

describe("getProductionRuntime: failed start", () => {
  let lines: string[];
  const failureLog = () =>
    lines
      .map((l) => JSON.parse(l) as { message: string; data?: Record<string, unknown> })
      .filter((l) => l.message === "production.runtime_failed");

  beforeEach(() => {
    g.__otProdRuntimeInit = undefined;
    h.env = { DATABASE_URL: FAKE_URL, AUTO_MIGRATE: "false" };
    h.seedError = Object.assign(new Error(`connection to ${FAKE_URL} failed: password authentication failed for user "ot_user"`), {
      code: "28P01",
    });
    close.mockClear();
    openPostgres.mockClear();
    seedReferenceData.mockClear();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    lines = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  afterAll(() => {
    g.__otProdRuntimeInit = undefined;
  });

  it("closes the pool when seeding fails and rethrows the original error", async () => {
    const { getProductionRuntime } = await import("~/server/production-runtime.server");
    const original = h.seedError;
    await expect(getProductionRuntime()).rejects.toBe(original);
    expect(openPostgres).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("closing failure does not hide the original error", async () => {
    close.mockRejectedValueOnce(new Error("pool end failed (test)"));
    const { getProductionRuntime } = await import("~/server/production-runtime.server");
    await expect(getProductionRuntime()).rejects.toBe(h.seedError);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("requests during the backoff window open no new pool; one attempt after the window", async () => {
    const { getProductionRuntime } = await import("~/server/production-runtime.server");
    const original = h.seedError;
    await expect(getProductionRuntime()).rejects.toBe(original);
    for (let i = 1; i <= 30; i++) {
      vi.setSystemTime(T0 + i * 160); // 4,8 с
      await expect(getProductionRuntime()).rejects.toBe(original);
    }
    expect(openPostgres).toHaveBeenCalledTimes(1);
    expect(seedReferenceData).toHaveBeenCalledTimes(1);

    vi.setSystemTime(T0 + 5_000);
    await expect(getProductionRuntime()).rejects.toBe(original);
    expect(openPostgres).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);

    expect(failureLog().map((l) => l.data)).toEqual([
      { errorType: "Error", errorCode: "28P01", step: "seed", attempt: 1, retryInMs: 5_000 },
      { errorType: "Error", errorCode: "28P01", step: "seed", attempt: 2, retryInMs: 10_000 },
    ]);
    for (const line of lines) {
      for (const fragment of ["password", "ot_user", "not-a-secret", "example.invalid", "postgres://", "connection to"]) {
        expect(line).not.toContain(fragment);
      }
    }
  });

  it("success after a failure: runtime ready and reused, failure forgotten", async () => {
    const { getProductionRuntime } = await import("~/server/production-runtime.server");
    await expect(getProductionRuntime()).rejects.toThrow();
    h.seedError = null;
    vi.setSystemTime(T0 + 5_000);
    const runtime = await getProductionRuntime();
    expect(runtime.handle.driver).toBe("pg");
    expect(runtime.carriers).toBeDefined();
    for (let i = 0; i < 5; i++) expect(await getProductionRuntime()).toBe(runtime);
    expect(openPostgres).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1); // закрито лише невдалу спробу
    expect((g.__otProdRuntimeInit as { failure?: unknown }).failure).toBeUndefined();
  });

  it("missing DATABASE_URL: no pool, logged with a code only", async () => {
    h.env = {};
    const { getProductionRuntime } = await import("~/server/production-runtime.server");
    await expect(getProductionRuntime()).rejects.toThrow("DATABASE_URL is not set");
    await expect(getProductionRuntime()).rejects.toThrow("DATABASE_URL is not set");
    expect(openPostgres).not.toHaveBeenCalled();
    expect(failureLog().map((l) => l.data)).toEqual([
      { errorType: "Error", errorCode: "DATABASE_URL_MISSING", step: "config", attempt: 1, retryInMs: 5_000 },
    ]);
  });
});
