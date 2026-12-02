import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Етап 6, крок S4 (E2E): невдале заповнення демо (seedDemoData кидає) повторюється наступним запитом
 * (getDemoRuntime, /healthz кожні кілька секунд). Відкрита база PGlite мусить закриватися — інакше кожна спроба
 * лишала б ще один екземпляр PGlite (сотні МБ): на зібраному демо RSS зростав ≈ 200 МБ/с до вичерпання пам'яті.
 * Крок S4b (F1): після збою — затримка повторної спроби (5 с, удвічі більша, до 5 хв); запити у вікні затримки
 * одразу отримують ту саму помилку без нового відкриття бази; один рядок журналу demo.runtime_failed на спробу.
 */
const h = vi.hoisted(() => ({ seedFails: true }));
const close = vi.fn(async () => {});
const openPglite = vi.fn(async () => ({ db: {} as never, driver: "pglite" as const, close }));
const seedDemoData = vi.fn(async () => {
  if (h.seedFails) throw new Error("seed failed (test): Olena Testova +380501112233");
});

vi.mock("~/db/client.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/db/client.server")>()),
  openPglite,
}));
vi.mock("~/db/seed/seed.server", () => ({ seedDemoData }));
vi.mock("~/lib/env.server", () => ({ getEnv: () => ({ DEMO_MODE: true, DEMO_DATA_DIR: "memory" }) }));

const g = globalThis as unknown as { __otDemoRuntimeInit?: unknown };
const T0 = new Date("2026-12-02T10:00:00Z").getTime();

function failureLog(lines: string[]) {
  return lines
    .map((l) => JSON.parse(l) as { message: string; data?: Record<string, unknown> })
    .filter((l) => l.message === "demo.runtime_failed");
}

describe("getDemoRuntime: failed start", () => {
  let lines: string[];
  beforeEach(() => {
    g.__otDemoRuntimeInit = undefined;
    h.seedFails = true;
    close.mockClear();
    openPglite.mockClear();
    seedDemoData.mockClear();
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
    g.__otDemoRuntimeInit = undefined;
  });

  it("closes the opened PGlite handle on every failed attempt and retries only after the backoff window", async () => {
    const { getDemoRuntime } = await import("~/server/demo-runtime.server");
    await expect(getDemoRuntime()).rejects.toThrow("seed failed (test)");
    expect(openPglite).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    vi.setSystemTime(T0 + 5_000);
    await expect(getDemoRuntime()).rejects.toThrow("seed failed (test)");
    expect(openPglite).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("keeps the original error when closing fails too", async () => {
    close.mockRejectedValueOnce(new Error("close failed"));
    const { getDemoRuntime } = await import("~/server/demo-runtime.server");
    await expect(getDemoRuntime()).rejects.toThrow("seed failed (test)");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("S4 incident: /healthz polling during the backoff window opens no new database and rethrows the original error", async () => {
    const { getDemoRuntime } = await import("~/server/demo-runtime.server");
    const first = await getDemoRuntime().catch((e: unknown) => e);
    expect(first).toBeInstanceOf(Error);
    // 40 запитів за 4,9 с (≈ кожні 120 мс) — у межах першого вікна (5 с).
    for (let i = 1; i <= 40; i++) {
      vi.setSystemTime(T0 + i * 120);
      await expect(getDemoRuntime()).rejects.toBe(first);
    }
    expect(openPglite).toHaveBeenCalledTimes(1);
    expect(seedDemoData).toHaveBeenCalledTimes(1); // заповнення не запускалося знову
    expect(failureLog(lines)).toHaveLength(1);

    // Після вікна — рівно одна нова спроба; далі вікно 10 с.
    vi.setSystemTime(T0 + 5_000);
    await expect(getDemoRuntime()).rejects.toThrow("seed failed (test)");
    await expect(getDemoRuntime()).rejects.toThrow("seed failed (test)");
    expect(openPglite).toHaveBeenCalledTimes(2);
    vi.setSystemTime(T0 + 5_000 + 9_999);
    await expect(getDemoRuntime()).rejects.toThrow("seed failed (test)");
    expect(openPglite).toHaveBeenCalledTimes(2);
    vi.setSystemTime(T0 + 15_000);
    await expect(getDemoRuntime()).rejects.toThrow("seed failed (test)");
    expect(openPglite).toHaveBeenCalledTimes(3);
    expect(close).toHaveBeenCalledTimes(3);

    // Журнал: один рядок на спробу, лише тип помилки, крок запуску, номер спроби й затримка — без тексту помилки.
    const log = failureLog(lines);
    expect(log.map((l) => l.data)).toEqual([
      { errorType: "Error", step: "seed", attempt: 1, retryInMs: 5_000 },
      { errorType: "Error", step: "seed", attempt: 2, retryInMs: 10_000 },
      { errorType: "Error", step: "seed", attempt: 3, retryInMs: 20_000 },
    ]);
    for (const line of lines) {
      expect(line).not.toContain("seed failed");
      expect(line).not.toContain("Olena");
      expect(line).not.toContain("380501112233");
    }
  });

  it("success after a failure: runtime ready, later calls reuse it, failure forgotten", async () => {
    const { getDemoRuntime } = await import("~/server/demo-runtime.server");
    await expect(getDemoRuntime()).rejects.toThrow("seed failed (test)");
    h.seedFails = false;
    vi.setSystemTime(T0 + 5_000);
    const runtime = await getDemoRuntime();
    expect(runtime.handle.driver).toBe("pglite");
    for (let i = 0; i < 5; i++) expect(await getDemoRuntime()).toBe(runtime);
    expect(openPglite).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1); // закрито лише невдалу спробу
    expect((g.__otDemoRuntimeInit as { failure?: unknown }).failure).toBeUndefined();
  });
});
