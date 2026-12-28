/**
 * Етап 6, крок S4b (F1): /healthz під час невдалого запуску середовища.
 * Інцидент S4: тека запуску без drizzle/ → openPglite кидав на міграціях; хостинг опитував /healthz кожні кілька секунд,
 * кожне опитування запускало ініціалізацію знову й відкривало нову базу PGlite — RSS до 12 ГБ, процес убито.
 * Тепер: формат відповіді незмінний (checks demoDb/db: ok|error|disabled, 200/503), у вікні затримки — без нових
 * відкриттів бази; після вікна — одна спроба; успіх → 200.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  env: {} as Record<string, unknown>,
  openFails: true,
}));
const execute = vi.fn(async () => ({ rows: [{ "?column?": 1 }] }));
const close = vi.fn(async () => {});
const migrationsMissing = () => Object.assign(new Error("ENOENT: no such file or directory, open '/srv/run/drizzle/meta/_journal.json'"), { code: "ENOENT" });
const openPglite = vi.fn(async () => {
  if (h.openFails) throw migrationsMissing();
  return { db: { execute } as never, driver: "pglite" as const, close };
});
const openPostgres = vi.fn(async () => {
  if (h.openFails) throw Object.assign(new Error("connect ECONNREFUSED 10.0.0.9:5432"), { code: "ECONNREFUSED" });
  return { db: { execute } as never, driver: "pg" as const, close };
});

vi.mock("~/db/client.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/db/client.server")>()),
  openPglite,
  openPostgres,
}));
vi.mock("~/db/seed/seed.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/db/seed/seed.server")>()),
  seedDemoData: vi.fn(async () => {}),
  seedReferenceData: vi.fn(async () => {}),
}));
vi.mock("~/lib/env.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/env.server")>()),
  getEnv: () => h.env,
}));

import { loader } from "~/routes/healthz";

const g = globalThis as unknown as { __otDemoRuntimeInit?: unknown; __otProdRuntimeInit?: unknown };
const T0 = new Date("2026-12-02T10:00:00Z").getTime();

/**
 * Відповідь без позначки екземпляра (етап 8: `instance` — окремий тест нижче) і без фонової роботи: тут вона завжди null
 * (демо, збій бази, база-заглушка без транзакцій) і на стан не впливає; решта — tests/ops/healthz-background.test.ts.
 */
async function poll(): Promise<{ status: number; body: unknown }> {
  const res = await loader();
  const { instance: _instance, background, ...body } = (await res.json()) as Record<string, unknown>;
  expect(background).toBeNull();
  return { status: res.status, body };
}

describe("/healthz during a failed start", () => {
  let lines: string[];
  const failureData = (event: string) =>
    lines.map((l) => JSON.parse(l) as { message: string; data?: unknown }).filter((l) => l.message === event).map((l) => l.data);
  beforeEach(() => {
    g.__otDemoRuntimeInit = undefined;
    g.__otProdRuntimeInit = undefined;
    h.openFails = true;
    openPglite.mockClear();
    openPostgres.mockClear();
    execute.mockClear();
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
    g.__otProdRuntimeInit = undefined;
  });

  it("demo: 503 with the same shape on every poll, one database open per backoff window, 200 after recovery", async () => {
    h.env = { DEMO_MODE: true, DEMO_DATA_DIR: "memory" };
    for (let i = 0; i < 30; i++) {
      vi.setSystemTime(T0 + i * 150); // 4,35 с — у межах першого вікна
      expect(await poll()).toEqual({ status: 503, body: { status: "degraded", checks: { demoDb: "error", db: "disabled" } } });
    }
    expect(openPglite).toHaveBeenCalledTimes(1);
    expect(lines.filter((l) => l.includes("demo.runtime_failed"))).toHaveLength(1);
    expect(failureData("demo.runtime_failed")).toEqual([{ errorType: "Error", errorCode: "ENOENT", step: "open", attempt: 1, retryInMs: 5_000 }]);
    expect(lines.join("\n")).not.toContain("_journal.json");
    expect(lines.join("\n")).not.toContain("/srv/run");

    vi.setSystemTime(T0 + 5_000);
    h.openFails = false;
    expect(await poll()).toEqual({ status: 200, body: { status: "ok", checks: { demoDb: "ok", db: "disabled" } } });
    expect(await poll()).toEqual({ status: 200, body: { status: "ok", checks: { demoDb: "ok", db: "disabled" } } });
    expect(openPglite).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("production: 503 with db=error, one pool per backoff window, 200 after recovery", async () => {
    h.env = { DATABASE_URL: "postgres://ot_user:not-a-secret@db.example.invalid/ot", AUTO_MIGRATE: "false" };
    for (let i = 0; i < 30; i++) {
      vi.setSystemTime(T0 + i * 150);
      expect(await poll()).toEqual({ status: 503, body: { status: "degraded", checks: { demoDb: "disabled", db: "error" } } });
    }
    expect(openPostgres).toHaveBeenCalledTimes(1);
    expect(lines.filter((l) => l.includes("production.runtime_failed"))).toHaveLength(1);
    expect(failureData("production.runtime_failed")).toEqual([
      { errorType: "Error", errorCode: "ECONNREFUSED", step: "open", attempt: 1, retryInMs: 5_000 },
    ]);
    expect(lines.join("\n")).not.toContain("10.0.0.9");

    vi.setSystemTime(T0 + 5_000);
    h.openFails = false;
    expect(await poll()).toEqual({ status: 200, body: { status: "ok", checks: { demoDb: "disabled", db: "ok" } } });
    expect(openPostgres).toHaveBeenCalledTimes(2);
  });

  it("instance marker (stage 8): which process answers, whether it sees TELEGRAM_BOT_TOKEN — never the value; also on 503", async () => {
    const token = "123456789:AAExampleTokenValueNotReal_abcdefghij";
    h.env = { DATABASE_URL: "postgres://ot_user:not-a-secret@db.example.invalid/ot", AUTO_MIGRATE: "false", TELEGRAM_BOT_TOKEN: token, RENDER_GIT_COMMIT: "0DFA11F0123456789abcdef0123456789abcdef0" };
    h.openFails = false;
    const ok = await loader();
    const text = await ok.text();
    expect(ok.status).toBe(200);
    expect(text).not.toContain(token);
    expect(text).not.toContain("AAExample");
    const body = JSON.parse(text) as { instance: { commit: string | null; startedAt: string; telegramToken: boolean } };
    expect(body.instance).toEqual({ commit: "0dfa11f", startedAt: expect.any(String), telegramToken: true });
    expect(new Date(body.instance.startedAt).toISOString()).toBe(body.instance.startedAt);
    // Стала протягом життя процесу (не час запиту): наступна відповідь — той самий startedAt.
    vi.setSystemTime(T0 + 60_000);
    expect(((await (await loader()).json()) as { instance: { startedAt: string } }).instance.startedAt).toBe(body.instance.startedAt);

    // Порожній / з пробілів токен = не задано (як telegramBotToken); нешістнадцятковий коміт не показується.
    for (const t of [undefined, "", "   "]) {
      h.env = { ...h.env, TELEGRAM_BOT_TOKEN: t, RENDER_GIT_COMMIT: "main; rm -rf" };
      const b = (await (await loader()).json()) as { instance: { commit: string | null; telegramToken: boolean } };
      expect(b.instance.telegramToken).toBe(false);
      expect(b.instance.commit).toBeNull();
    }

    // Збій бази: позначка є й у 503 (видно, що відповідає саме цей екземпляр).
    g.__otProdRuntimeInit = undefined;
    h.openFails = true;
    const bad = await loader();
    expect(bad.status).toBe(503);
    expect(((await bad.json()) as { instance: { startedAt: string } }).instance.startedAt).toBe(body.instance.startedAt);
  });
});
