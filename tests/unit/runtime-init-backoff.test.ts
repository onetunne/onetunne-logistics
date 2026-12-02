/**
 * Етап 6, крок S4b (F1): спільний запуск середовища з затримкою повторних спроб (initRuntimeWithBackoff).
 * Інцидент S4: після невдалого запуску демо кожен запит (/healthz кожні кілька секунд) запускав ініціалізацію знову й
 * відкривав нову базу — пам'ять росла до вичерпання. Тепер у вікні затримки — та сама помилка без нової спроби.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  initRuntimeWithBackoff,
  runtimeErrorLogFields,
  runtimeRetryDelayMs,
  RUNTIME_RETRY_BASE_MS,
  RUNTIME_RETRY_MAX_MS,
  type RuntimeInitState,
  type RuntimeInitStep,
} from "~/db/client.server";

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

/** Рядки журналу помилок (logger.error пише JSON у console.error). */
function captureErrorLog() {
  const lines: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  return { lines, spy, events: (event: string) => lines.map((l) => JSON.parse(l) as { message: string; data?: Record<string, unknown> }).filter((l) => l.message === event) };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("runtimeRetryDelayMs", () => {
  it("5 s, doubling, capped at 5 min", () => {
    expect(RUNTIME_RETRY_BASE_MS).toBe(5_000);
    expect(RUNTIME_RETRY_MAX_MS).toBe(300_000);
    expect([1, 2, 3, 4, 5, 6, 7, 8, 50, 10_000].map(runtimeRetryDelayMs)).toEqual([
      5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000, 300_000,
    ]);
  });
});

describe("initRuntimeWithBackoff", () => {
  it("concurrent callers share one in-flight attempt", async () => {
    const c = clock();
    const state: RuntimeInitState<string> = {};
    let release!: (v: string) => void;
    const init = vi.fn(() => new Promise<string>((r) => (release = r)));
    const a = initRuntimeWithBackoff(state, init, { event: "t.failed", now: c.now });
    const b = initRuntimeWithBackoff(state, init, { event: "t.failed", now: c.now });
    expect(a).toBe(b);
    release("rt");
    await expect(a).resolves.toBe("rt");
    expect(init).toHaveBeenCalledTimes(1);
  });

  it("during the backoff window every call gets the original error without a new attempt; one attempt after the window", async () => {
    const log = captureErrorLog();
    const c = clock();
    const state: RuntimeInitState<string> = {};
    const original = new Error("migrations folder missing (test)");
    const init = vi.fn(async (): Promise<string> => {
      throw original;
    });
    const opts = { event: "t.failed", now: c.now };

    await expect(initRuntimeWithBackoff(state, init, opts)).rejects.toBe(original);
    for (let i = 0; i < 25; i++) {
      c.advance(100); // 2,5 с — у межах першого вікна (5 с)
      await expect(initRuntimeWithBackoff(state, init, opts)).rejects.toBe(original);
    }
    expect(init).toHaveBeenCalledTimes(1);
    expect(log.events("t.failed")).toHaveLength(1);

    c.advance(5_000 - 2_500 - 1); // 1 мс до кінця вікна
    await expect(initRuntimeWithBackoff(state, init, opts)).rejects.toBe(original);
    expect(init).toHaveBeenCalledTimes(1);

    c.advance(1); // вікно скінчилося → рівно одна нова спроба
    await expect(initRuntimeWithBackoff(state, init, opts)).rejects.toBe(original);
    expect(init).toHaveBeenCalledTimes(2);

    // Друге вікно — 10 с від моменту збою.
    c.advance(9_999);
    await expect(initRuntimeWithBackoff(state, init, opts)).rejects.toBe(original);
    expect(init).toHaveBeenCalledTimes(2);
    c.advance(1);
    await expect(initRuntimeWithBackoff(state, init, opts)).rejects.toBe(original);
    expect(init).toHaveBeenCalledTimes(3);

    const events = log.events("t.failed");
    expect(events.map((e) => [e.data?.attempt, e.data?.retryInMs])).toEqual([
      [1, 5_000],
      [2, 10_000],
      [3, 20_000],
    ]);
  });

  it("the window starts when the attempt fails, not when it started", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const c = clock();
    const state: RuntimeInitState<string> = {};
    const init = vi.fn(async (): Promise<string> => {
      c.advance(13_000); // довге заповнення демо
      throw new Error("seed failed (test)");
    });
    await expect(initRuntimeWithBackoff(state, init, { event: "t.failed", now: c.now })).rejects.toThrow();
    c.advance(4_999);
    await expect(initRuntimeWithBackoff(state, init, { event: "t.failed", now: c.now })).rejects.toThrow();
    expect(init).toHaveBeenCalledTimes(1);
  });

  it("success after failures: value cached, failure forgotten, a later failure starts again at 5 s", async () => {
    const log = captureErrorLog();
    const c = clock();
    const state: RuntimeInitState<{ id: number }> = {};
    let fail = true;
    const init = vi.fn(async () => {
      if (fail) throw new Error("down (test)");
      return { id: init.mock.calls.length };
    });
    const opts = { event: "t.failed", now: c.now };
    await expect(initRuntimeWithBackoff(state, init, opts)).rejects.toThrow("down (test)");
    c.advance(5_000);
    await expect(initRuntimeWithBackoff(state, init, opts)).rejects.toThrow("down (test)");
    c.advance(10_000);
    fail = false;
    const rt = await initRuntimeWithBackoff(state, init, opts);
    expect(state.failure).toBeUndefined();
    // Успіх не змінено: той самий екземпляр, без нових спроб.
    for (let i = 0; i < 5; i++) expect(await initRuntimeWithBackoff(state, init, opts)).toBe(rt);
    expect(init).toHaveBeenCalledTimes(3);

    // Лічильник скинуто: наступний збій (напр. середовище відкривається наново) — знову спроба 1, 5 с.
    state.promise = undefined;
    fail = true;
    await expect(initRuntimeWithBackoff(state, init, opts)).rejects.toThrow("down (test)");
    expect(state.failure?.attempt).toBe(1);
    expect(log.events("t.failed").map((e) => e.data?.retryInMs)).toEqual([5_000, 10_000, 5_000]);
  });

  it("uses the real clock (Date.now) by default", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-02T10:00:00Z"));
      const state: RuntimeInitState<string> = {};
      const init = vi.fn(async (): Promise<string> => {
        throw new Error("x");
      });
      await expect(initRuntimeWithBackoff(state, init, { event: "t.failed" })).rejects.toThrow();
      vi.setSystemTime(new Date("2026-12-02T10:00:04.999Z"));
      await expect(initRuntimeWithBackoff(state, init, { event: "t.failed" })).rejects.toThrow();
      expect(init).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date("2026-12-02T10:00:05Z"));
      await expect(initRuntimeWithBackoff(state, init, { event: "t.failed" })).rejects.toThrow();
      expect(init).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("log line: only error type/code, attempt and delay — no message text, SQL, parameters or connection string", async () => {
    const log = captureErrorLog();
    const state: RuntimeInitState<string> = {};
    const pgError = Object.assign(
      new Error('Failed query: insert into "settings" values ($1)\nparams: Olena Testova,+380501112233 postgres://ot_user:not-a-secret@db.example.invalid/ot'),
      { name: "DatabaseError", code: "28P01" },
    );
    await expect(initRuntimeWithBackoff(state, async () => Promise.reject(pgError), { event: "t.failed", now: () => 0 })).rejects.toBe(pgError);
    expect(log.lines).toHaveLength(1);
    const line = log.lines[0]!;
    for (const fragment of ["Failed query", "insert", "settings", "params", "Olena", "380501112233", "ot_user", "not-a-secret", "example", "postgres://"]) {
      expect(line).not.toContain(fragment);
    }
    const parsed = JSON.parse(line) as { level: string; message: string; data: Record<string, unknown> };
    expect(parsed.level).toBe("error");
    expect(parsed.message).toBe("t.failed");
    expect(parsed.data).toEqual({ errorType: "DatabaseError", errorCode: "28P01", attempt: 1, retryInMs: 5_000 });
  });

  it("log line names the last start-up step the attempt reached (fixed names only); no step → no field", async () => {
    const log = captureErrorLog();
    const c = clock();
    const state: RuntimeInitState<string> = {};
    let failAt: "open" | "seed" = "open";
    const init = vi.fn(async (step: (name: RuntimeInitStep) => void): Promise<string> => {
      step("config");
      step("open");
      if (failAt === "open") throw new Error("Can't find meta/_journal.json file (test)");
      step("seed");
      throw new Error("seed failed (test)");
    });
    const opts = { event: "t.failed", now: c.now };
    await expect(initRuntimeWithBackoff(state, init, opts)).rejects.toThrow();
    c.advance(5_000);
    failAt = "seed";
    await expect(initRuntimeWithBackoff(state, init, opts)).rejects.toThrow();
    expect(log.events("t.failed").map((e) => e.data)).toEqual([
      { errorType: "Error", step: "open", attempt: 1, retryInMs: 5_000 },
      { errorType: "Error", step: "seed", attempt: 2, retryInMs: 10_000 },
    ]);
    expect(log.lines.join("\n")).not.toContain("_journal");
  });

  it("runtimeErrorLogFields: code from cause, odd names and non-Error values carry no text", () => {
    const withCause = new Error("connect ECONNREFUSED 10.0.0.1:5432", { cause: { code: "ECONNREFUSED" } });
    expect(runtimeErrorLogFields(withCause)).toEqual({ errorType: "Error", errorCode: "ECONNREFUSED" });
    const odd = Object.assign(new Error("x"), { name: "olena@example.invalid failed" });
    expect(runtimeErrorLogFields(odd)).toEqual({ errorType: "Error" });
    expect(runtimeErrorLogFields(Object.assign(new Error("x"), { code: "not a code; drop table" }))).toEqual({ errorType: "Error" });
    expect(runtimeErrorLogFields("postgres://u:p@h/db")).toEqual({ errorType: "string" });
    expect(runtimeErrorLogFields(undefined)).toEqual({ errorType: "undefined" });
  });
});
