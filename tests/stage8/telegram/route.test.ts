/**
 * Етап 8 (S8-1B): маршрут POST /telegram/webhook — docs/stage8-design.md §5.1: без TELEGRAM_BOT_TOKEN → 404 до будь-якої
 * обробки (і GET, і POST — A2); з токеном GET → 405; робоче середовище без DATABASE_URL → 404 (telegram.enabled = false
 * обробляє ядро); DEMO_MODE → демо-база; ядро не записало оновлення → 503 (D9); ядро (processInbound S8-1A) підмінене.
 * Справжнього Telegram і мережі немає.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionFunctionArgs } from "react-router";
import routesConfig from "~/routes";
import { webhookSecretFor } from "~/integrations/telegram/secret.server";
import { InboundNotRecordedError } from "~/modules/messenger/errors.server";
import { updateSetting } from "~/modules/settings/settings.server";
import { TelegramTransport } from "~/modules/telegram/transport.server";
import { createTestEnv, OWNER, type TestEnv } from "../../helpers";
import { TOKEN, forbidRealFetch } from "./helpers";

const h = vi.hoisted(() => ({
  env: {} as Record<string, unknown>,
  runtime: null as unknown,
  processInbound: null as unknown as ReturnType<typeof vi.fn>,
  productionRuntimeCalls: 0,
}));

vi.mock("~/lib/env.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/env.server")>()),
  getEnv: () => h.env,
}));
vi.mock("~/modules/messenger/core.server", () => ({
  processInbound: (...args: unknown[]) => (h.processInbound as (...a: unknown[]) => unknown)(...args),
  runConfirmedAction: async () => {},
}));
vi.mock("~/server/demo-runtime.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/demo-runtime.server")>()),
  getDemoRuntime: async () => h.runtime,
  demoServiceContext: (runtime: { ctx: () => unknown }) => runtime.ctx(),
}));
vi.mock("~/server/production-runtime.server", () => ({
  getProductionRuntime: async () => {
    h.productionRuntimeCalls += 1;
    throw new Error("production runtime must not start in this test");
  },
  productionServiceContext: () => {
    throw new Error("not used");
  },
}));

const UPDATE = {
  update_id: 77001,
  message: { message_id: 1, from: { id: 5150, is_bot: false, first_name: "Тест", language_code: "en" }, chat: { id: 5150, type: "private" }, date: 1_764_700_000, text: "/help" },
};

let testEnv: TestEnv;
let route: typeof import("~/routes/telegram-webhook");
let webhook: typeof import("~/modules/telegram/webhook.server");

const args = (request: Request) => ({ request, params: {}, context: {} }) as unknown as ActionFunctionArgs;
const post = (headers: Record<string, string> = {}, body = JSON.stringify(UPDATE)) =>
  new Request("https://ot-logistics.onrender.com/telegram/webhook", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });
const secret = { "X-Telegram-Bot-Api-Secret-Token": webhookSecretFor(TOKEN) };

beforeAll(async () => {
  testEnv = await createTestEnv({ seed: false });
  h.runtime = { ctx: () => testEnv.ctx() };
  route = await import("~/routes/telegram-webhook");
  webhook = await import("~/modules/telegram/webhook.server");
});
afterAll(async () => {
  await testEnv.close();
});
beforeEach(async () => {
  forbidRealFetch();
  h.processInbound = vi.fn(async () => ({ actions: [], outcome: "ok", journalKind: "command" }));
  h.productionRuntimeCalls = 0;
  h.env = { NODE_ENV: "test", DEMO_MODE: false, ownerShopifyUserIds: new Set(["owner-sub-1"]), shopifyConfigured: false };
  await updateSetting(testEnv.handle.db, OWNER, "telegram", { enabled: true, personalData: "on_request", allowStaff: true });
});
afterEach(() => vi.unstubAllGlobals());

describe("route registration", () => {
  it("telegram/webhook is a top-level resource route (outside /app and /demo)", () => {
    const top = routesConfig as unknown as Array<{ path?: string; file: string }>;
    expect(top.find((r) => r.path === "telegram/webhook")?.file).toBe("routes/telegram-webhook.tsx");
  });
});

describe("POST /telegram/webhook", () => {
  it("GET without TELEGRAM_BOT_TOKEN (or blank) → 404, the same as POST (A2); with a token → 405 (POST only)", () => {
    for (const token of [undefined, "", "   "]) {
      h.env = { ...h.env, DEMO_MODE: true, TELEGRAM_BOT_TOKEN: token };
      const res = route.loader();
      expect(res.status, JSON.stringify(token)).toBe(404);
      expect(res.headers.get("Allow")).toBeNull();
    }
    h.env = { ...h.env, DEMO_MODE: true, TELEGRAM_BOT_TOKEN: TOKEN };
    const res = route.loader();
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
    expect(h.processInbound).not.toHaveBeenCalled();
  });

  it("no TELEGRAM_BOT_TOKEN (or blank) → 404 before any processing, even with a 'valid-looking' secret", async () => {
    for (const token of [undefined, "", "   "]) {
      h.env = { ...h.env, DEMO_MODE: true, TELEGRAM_BOT_TOKEN: token };
      const res = await route.action(args(post(secret)));
      expect((res as Response).status).toBe(404);
    }
    expect(h.processInbound).not.toHaveBeenCalled();
  });

  it("with a token: wrong secret → 401 and nothing loaded", async () => {
    h.env = { ...h.env, DEMO_MODE: true, TELEGRAM_BOT_TOKEN: TOKEN };
    expect(((await route.action(args(post({ "X-Telegram-Bot-Api-Secret-Token": "wrong" })))) as Response).status).toBe(401);
    expect(h.processInbound).not.toHaveBeenCalled();
  });

  it("production mode without DATABASE_URL → 404 (the production runtime is not started)", async () => {
    h.env = { ...h.env, DEMO_MODE: false, TELEGRAM_BOT_TOKEN: TOKEN, DATABASE_URL: undefined };
    expect(((await route.action(args(post(secret)))) as Response).status).toBe(404);
    expect(h.productionRuntimeCalls).toBe(0);
    expect(h.processInbound).not.toHaveBeenCalled();
  });

  it("DEMO_MODE + token + correct secret → the core runs on the demo context with the Telegram transport; 200", async () => {
    h.env = { ...h.env, DEMO_MODE: true, TELEGRAM_BOT_TOKEN: `  ${TOKEN}\n` }; // пробіли змінної середовища обрізаються
    const res = (await route.action(args(post(secret)))) as Response;
    expect(res.status).toBe(200);
    expect(h.processInbound).toHaveBeenCalledTimes(1);
    const [deps, envelope] = h.processInbound.mock.calls[0]! as [
      { ctx: { mode: string; db: unknown }; transport: unknown; ownerIds: ReadonlySet<string> },
      { event: unknown; address: string },
    ];
    expect(deps.ctx.mode).toBe("demo");
    expect(deps.ctx.db).toBe(testEnv.handle.db);
    expect(deps.transport).toBeInstanceOf(TelegramTransport);
    expect([...deps.ownerIds]).toEqual(["owner-sub-1"]);
    expect(envelope).toMatchObject({ address: "5150", event: { kind: "command", command: "help", args: "" } });
  });

  // Рішення ведучого (§5.1): вимкнений бот — не 404 (Telegram повторював би оновлення), а ядро відповідає прив'язаним
  // чатам «вимкнено власником»; маршрут лише передає оновлення ядру.
  it("telegram.enabled = false (owner policy) → 200, the core decides (no 404, no Telegram retries)", async () => {
    await updateSetting(testEnv.handle.db, OWNER, "telegram", { enabled: false, personalData: "on_request", allowStaff: true });
    h.env = { ...h.env, DEMO_MODE: true, TELEGRAM_BOT_TOKEN: TOKEN };
    expect(((await route.action(args(post(secret)))) as Response).status).toBe(200);
    expect(await webhook.loadTelegramCoreDeps(TOKEN)).not.toBeNull();
    expect(h.processInbound).toHaveBeenCalledTimes(1);
  });

  it("the core could not record the update → 503 (Telegram retries; a later duplicate is deduplicated) — D9", async () => {
    h.env = { ...h.env, DEMO_MODE: true, TELEGRAM_BOT_TOKEN: TOKEN };
    h.processInbound = vi.fn(async () => {
      throw new InboundNotRecordedError(new Error("connection terminated"));
    });
    const { logger } = await import("~/lib/logger.server");
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});
    expect(((await route.action(args(post(secret)))) as Response).status).toBe(503);
    expect(error).toHaveBeenCalledWith("telegram.webhook_not_recorded", expect.objectContaining({ event: "command" }));
    error.mockRestore();
  });

  it("the core throwing still yields 200 (Telegram must not retry forever)", async () => {
    h.env = { ...h.env, DEMO_MODE: true, TELEGRAM_BOT_TOKEN: TOKEN };
    h.processInbound = vi.fn(async () => {
      throw new Error("messenger core: not implemented (S8-1A)");
    });
    const { logger } = await import("~/lib/logger.server");
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});
    expect(((await route.action(args(post(secret)))) as Response).status).toBe(200);
    expect(error).toHaveBeenCalledWith("telegram.webhook_core_failed", expect.anything());
    error.mockRestore();
  });
});
