/**
 * Етап 8, фінальний огляд — A1: справжнім ботом із демо не керує «будь-хто», а вебхук не йде на адресу, яку підставив клієнт.
 * - Доказ загрози: справжній Express із TRUST_PROXY=1 (render.yaml, правило server.mjs) і справжній @react-router/express
 *   будують адресу запиту з підроблених X-Forwarded-Host / X-Forwarded-Proto (https://attacker.example/…).
 * - Адреса вебхука в демо — RENDER_EXTERNAL_URL (Render задає сам, R6), а не адреса запиту; за проксі без неї «Підключити
 *   бота» відмовляє без жодного запиту до Telegram; адреса запиту — лише локально (немає ні RENDER_EXTERNAL_URL, ні
 *   TRUST_PROXY); робочий режим — SHOPIFY_APP_URL за будь-яких заголовків.
 * - Демо з токеном, але без DEMO_PASSWORD: «Підключити бота», «Відключити», «Перевірити зараз» — відмова сервера ДО
 *   звернення до Telegram (стан бота не змінюється), дані сторінки позначають блокування; з паролем — дозволено; робочий
 *   режим пароля демо не потребує; симулятор чату працює.
 * Справжній api.telegram.org не викликається (підроблений Bot API через глобальний fetch); PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  messengerChannelState,
  messengerConfirmations,
  messengerJournal,
  messengerLinkCodes,
  messengerLinks,
  messengerOutbox,
  messengerSimMessages,
  settings,
  settingsHistory,
} from "~/db/schema";
import { webhookSecretFor } from "~/integrations/telegram/secret.server";
import { resetEnvCache } from "~/lib/env.server";
import type { RequestContext } from "~/server/types";
import { createTestEnv, type TestEnv } from "../../helpers";
import { DEMO_OWNER, DEMO_STAFF, FORGED_STAFF, OWNER_SUB, SHOP_OWNER, TOKEN, fakeTelegramFetch, forbidRealFetch, formRequest, requestContext } from "./helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/server/context.server")>();
  return {
    ...actual,
    getRequestContext: async () => {
      if (!m.ctx) throw new Error("test context is not set");
      return m.ctx;
    },
  };
});

const page = await import("~/pages/telegram");
const simulator = await import("~/pages/telegram-simulator");

/** Адреса демо-сервісу, яку задав би Render (R6) — вигадана. */
const RENDER_URL = "https://ot-demo-fictional.onrender.com";
const RENDER_WEBHOOK = `${RENDER_URL}/telegram/webhook`;
/** Підроблені заголовки відвідувача (Host — справжній сервіс, X-Forwarded-* — адреса нападника). */
const FORGED_HEADERS = { Host: "ot-demo-fictional.onrender.com", "X-Forwarded-Host": "attacker.example", "X-Forwarded-Proto": "https" };
const DEMO_WITH_PASSWORD = { DEMO_PASSWORD: "fictional-demo-password", SESSION_SECRET: "s".repeat(40) };

const ENV_KEYS = [
  "TELEGRAM_BOT_TOKEN",
  "SHOPIFY_APP_URL",
  "OWNER_SHOPIFY_USER_IDS",
  "RENDER_EXTERNAL_URL",
  "TRUST_PROXY",
  "DEMO_PASSWORD",
  "SESSION_SECRET",
] as const;
type EnvKey = (typeof ENV_KEYS)[number];
const SAVED_ENV = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]])) as Record<EnvKey, string | undefined>;

let env: TestEnv;

function setEnv(values: Partial<Record<EnvKey, string | undefined>>): void {
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetEnvCache();
}

function as(actor: typeof DEMO_OWNER, mode: "demo" | "production" = "demo"): void {
  m.ctx = requestContext(env, actor, { mode });
}

/** Запит, який отримала б сторінка: адреса й заголовки X-Forwarded-* (тіло — форма тесту). */
interface SeenRequest {
  url: string;
  forwarded: Record<string, string>;
}

async function load(at: SeenRequest | string) {
  const r = typeof at === "string" ? new Request(at) : new Request(at.url, { headers: at.forwarded });
  return page.loader({ request: r, params: {}, context: {} } as never);
}

async function act(fields: Record<string, string>, at: SeenRequest | string) {
  const r = typeof at === "string" ? formRequest(at, fields) : formRequest(at.url, fields, at.forwarded);
  return page.action({ request: r, params: {}, context: {} } as never);
}

// ---------------------------------------------------------------- справжній Express + @react-router/express

const nodeRequire = createRequire(import.meta.url);

interface ExpressApp {
  set(name: string, value: unknown): unknown;
  use(...handlers: unknown[]): unknown;
  listen(port: number, host: string, callback: () => void): http.Server;
}
type ErrorMiddleware = (err: unknown, req: unknown, res: { status(code: number): { end(): void } }, next: unknown) => void;

/** Те саме правило, що trustProxySetting у server.mjs (перевірено нижче: server.mjs досі так налаштовує Express). */
function trustProxySetting(value: string | undefined): unknown {
  if (value === undefined || value === "") return false;
  if (/^\d+$/.test(value)) return Number(value);
  if (value === "true") return true;
  if (value === "false") return false;
  return value;
}

/**
 * POST /demo/telegram через справжній Express (trust proxy — як server.mjs) і справжній @react-router/express: адреса й
 * заголовки Request, який отримала б сторінка. Збірка застосунку не потрібна: getLoadContext зупиняє обробку одразу після
 * того, як адаптер створив Request (його перехоплює тимчасово підмінений глобальний конструктор).
 */
async function requestAsSeenByApp(trustProxy: string | undefined, headers: Record<string, string>): Promise<SeenRequest> {
  const express = nodeRequire("express") as () => ExpressApp;
  const { createRequestHandler } = nodeRequire("@react-router/express") as {
    createRequestHandler: (options: { build: () => Promise<never>; getLoadContext: () => never }) => unknown;
  };
  const RealRequest = globalThis.Request;
  const seen: Request[] = [];
  globalThis.Request = class extends RealRequest {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      super(input, init);
      seen.push(this);
    }
  } as typeof Request;
  const stop = new Error("request captured");
  let server: http.Server | null = null;
  try {
    const app = express();
    app.set("trust proxy", trustProxySetting(trustProxy));
    app.use(
      createRequestHandler({
        build: async () => {
          throw stop;
        },
        getLoadContext: () => {
          throw stop;
        },
      }),
    );
    const onError: ErrorMiddleware = (err, _req, res, _next) => res.status(err === stop ? 204 : 500).end();
    app.use(onError);
    server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const { port } = server.address() as AddressInfo;
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, path: "/demo/telegram", method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers } },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.end("intent=connect");
    });
    expect(status, "the adapter built the Request and stopped").toBe(204);
  } finally {
    globalThis.Request = RealRequest;
    const s = server;
    if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  const request = seen.at(-1);
  if (!request) throw new Error("the adapter created no Request");
  const forwarded: Record<string, string> = {};
  for (const name of ["x-forwarded-host", "x-forwarded-proto"]) {
    const value = request.headers.get(name);
    if (value !== null) forwarded[name] = value;
  }
  return { url: request.url, forwarded };
}

// ---------------------------------------------------------------- підготовка

async function resetTables(): Promise<void> {
  const db = env.handle.db;
  await db.delete(messengerSimMessages);
  await db.delete(messengerOutbox);
  await db.delete(messengerLinkCodes);
  await db.delete(messengerJournal);
  await db.delete(messengerConfirmations);
  await db.delete(messengerLinks);
  await db.delete(messengerChannelState);
  await db.delete(settings).where(eq(settings.key, "telegram"));
  await db.delete(settingsHistory).where(eq(settingsHistory.key, "telegram"));
}

/** Стан «бот підключено» (як після попереднього «Підключити бота») — без звернення до Telegram. */
async function seedConnectedBot(webhookUrl = RENDER_WEBHOOK): Promise<void> {
  await env.handle.db
    .insert(messengerChannelState)
    .values({ channel: "telegram", botUsername: "OneTunneTestBot", webhookUrl, connectedAt: new Date("2026-11-30T10:00:00Z"), connectedBy: "demo-owner" });
}

beforeAll(async () => {
  env = await createTestEnv({ seed: false });
}, 120_000);

afterAll(async () => {
  setEnv(SAVED_ENV);
  vi.unstubAllGlobals();
  await env?.close();
});

beforeEach(async () => {
  forbidRealFetch();
  setEnv({
    TELEGRAM_BOT_TOKEN: undefined,
    SHOPIFY_APP_URL: undefined,
    OWNER_SHOPIFY_USER_IDS: OWNER_SUB,
    RENDER_EXTERNAL_URL: undefined,
    TRUST_PROXY: undefined,
    DEMO_PASSWORD: undefined,
    SESSION_SECRET: undefined,
  });
  await resetTables();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------- A1 (a): публічна адреса

describe("A1 (a): the webhook address never comes from client-controlled headers", () => {
  it("the threat: behind TRUST_PROXY=1 (render.yaml) the app's request URL is built from forged X-Forwarded-Host / -Proto; without it — from the socket and Host", async () => {
    const serverSource = fs.readFileSync(path.resolve("server.mjs"), "utf8");
    expect(serverSource).toContain('app.set("trust proxy", trustProxySetting(process.env.TRUST_PROXY));');
    expect(fs.readFileSync(path.resolve("render.yaml"), "utf8")).toMatch(/key: TRUST_PROXY\s+value: "1"/);

    const behindProxy = await requestAsSeenByApp("1", FORGED_HEADERS);
    expect(new URL(behindProxy.url).origin).toBe("https://attacker.example");
    expect(behindProxy.forwarded).toEqual({ "x-forwarded-host": "attacker.example", "x-forwarded-proto": "https" });
    const local = await requestAsSeenByApp(undefined, FORGED_HEADERS);
    expect(new URL(local.url).origin).toBe("http://ot-demo-fictional.onrender.com");
  });

  it("trustsProxy matches server.mjs: whenever Express honours the forged headers, the page treats the proxy as trusted", async () => {
    for (const value of [undefined, "", "0", "false"]) {
      expect(page.trustsProxy(value), String(value)).toBe(false);
      expect(new URL((await requestAsSeenByApp(value, FORGED_HEADERS)).url).hostname, String(value)).toBe("ot-demo-fictional.onrender.com");
    }
    for (const value of ["1", "2", "true", "loopback", "10.0.0.1"]) {
      expect(page.trustsProxy(value), value).toBe(true);
      // Express довіряє не кожному значенню (10.0.0.1 — не наш клієнт); сторінка — обережніша: будь-яке «так» = довіряє.
      const honoured = new URL((await requestAsSeenByApp(value, FORGED_HEADERS)).url).hostname === "attacker.example";
      if (honoured) expect(page.trustsProxy(value), value).toBe(true);
    }
  });

  it("choosePublicUrl: production → SHOPIFY_APP_URL; demo → RENDER_EXTERNAL_URL; request origin only without both RENDER_EXTERNAL_URL and TRUST_PROXY", () => {
    const requestUrl = "https://attacker.example/demo/telegram";
    expect(page.choosePublicUrl({ mode: "production", requestUrl, shopifyAppUrl: " https://ot-shop-test.onrender.com ", renderExternalUrl: RENDER_URL, trustProxy: "1" })).toEqual({
      url: "https://ot-shop-test.onrender.com",
      source: "shopify_app_url",
    });
    expect(page.choosePublicUrl({ mode: "demo", requestUrl, renderExternalUrl: RENDER_URL, trustProxy: "1" })).toEqual({ url: RENDER_URL, source: "render_external_url" });
    expect(page.choosePublicUrl({ mode: "demo", requestUrl, renderExternalUrl: RENDER_URL })).toEqual({ url: RENDER_URL, source: "render_external_url" });
    expect(page.choosePublicUrl({ mode: "demo", requestUrl, renderExternalUrl: " ", trustProxy: "1" })).toEqual({ url: null, source: "none" });
    expect(page.choosePublicUrl({ mode: "demo", requestUrl, trustProxy: "true" })).toEqual({ url: null, source: "none" });
    expect(page.choosePublicUrl({ mode: "demo", requestUrl, trustProxy: "0" })).toEqual({ url: "https://attacker.example", source: "request" });
    expect(page.choosePublicUrl({ mode: "demo", requestUrl })).toEqual({ url: "https://attacker.example", source: "request" });
  });

  it("demo behind the proxy with RENDER_EXTERNAL_URL: the forged request connects the bot to RENDER_EXTERNAL_URL, never to the forged host", async () => {
    setEnv({ TELEGRAM_BOT_TOKEN: TOKEN, TRUST_PROXY: "1", RENDER_EXTERNAL_URL: RENDER_URL, ...DEMO_WITH_PASSWORD });
    const forged = await requestAsSeenByApp("1", FORGED_HEADERS);
    const fake = fakeTelegramFetch();
    as(DEMO_OWNER);
    expect((await load(forged)).connect).toEqual({ webhookUrl: RENDER_WEBHOOK, urlUnknown: false, block: null });

    const r = await act({ intent: "connect" }, forged);
    expect(r).toMatchObject({ ok: true, intent: "connect", connect: { webhookUrl: RENDER_WEBHOOK } });
    const setWebhook = fake.calls.find((c) => c.method === "setWebhook");
    expect(setWebhook?.body).toMatchObject({ url: RENDER_WEBHOOK, secret_token: webhookSecretFor(TOKEN) });
    expect(fake.webhookUrl).toBe(RENDER_WEBHOOK);
    expect(JSON.stringify(fake.calls)).not.toContain("attacker.example");
    expect((await load(forged)).status.webhookUrl).toBe(RENDER_WEBHOOK);
  });

  it("demo behind the proxy WITHOUT RENDER_EXTERNAL_URL: no address at all — the page explains, «Connect» refuses before any Telegram call", async () => {
    setEnv({ TELEGRAM_BOT_TOKEN: TOKEN, TRUST_PROXY: "1", ...DEMO_WITH_PASSWORD });
    const forged = await requestAsSeenByApp("1", FORGED_HEADERS);
    const fake = fakeTelegramFetch();
    as(DEMO_OWNER);
    expect((await load(forged)).connect).toEqual({ webhookUrl: null, urlUnknown: true, block: null });
    expect(await act({ intent: "connect" }, forged)).toMatchObject({ ok: false, intent: "connect", error: "telegramPage.bot.publicUrlUnknownDemo" });
    // Без токена — спершу «токен не задано» (той самий порядок, що в сервісі підключення).
    setEnv({ TELEGRAM_BOT_TOKEN: undefined });
    expect(await act({ intent: "connect" }, forged)).toMatchObject({ ok: false, error: "bot.telegram.setup.noToken" });
    expect(fake.calls).toEqual([]);
    expect(await env.handle.db.select().from(messengerChannelState)).toEqual([]);
  });

  it("local development (no RENDER_EXTERNAL_URL, no TRUST_PROXY): the request origin is used — http stays «HTTPS required»", async () => {
    setEnv({ TELEGRAM_BOT_TOKEN: TOKEN, ...DEMO_WITH_PASSWORD });
    const local = await requestAsSeenByApp(undefined, { Host: "localhost:3000" });
    expect(local.url).toBe("http://localhost:3000/demo/telegram");
    const fake = fakeTelegramFetch();
    as(DEMO_OWNER);
    expect((await load(local)).connect).toEqual({ webhookUrl: null, urlUnknown: false, block: null });
    expect(await act({ intent: "connect" }, local)).toMatchObject({ ok: false, error: "bot.telegram.setup.httpsRequired" });
    expect(fake.calls).toEqual([]);
  });

  it("production: SHOPIFY_APP_URL whatever RENDER_EXTERNAL_URL, TRUST_PROXY and the forged headers say", async () => {
    setEnv({ TELEGRAM_BOT_TOKEN: TOKEN, TRUST_PROXY: "1", RENDER_EXTERNAL_URL: RENDER_URL, SHOPIFY_APP_URL: "https://ot-shop-test.onrender.com" });
    const fake = fakeTelegramFetch();
    as(SHOP_OWNER, "production");
    const forged = { url: "https://attacker.example/app/telegram", forwarded: { "x-forwarded-host": "attacker.example", "x-forwarded-proto": "https" } };
    expect((await load(forged)).connect).toEqual({ webhookUrl: "https://ot-shop-test.onrender.com/telegram/webhook", urlUnknown: false, block: null });
    expect(await act({ intent: "connect" }, forged)).toMatchObject({ ok: true, connect: { webhookUrl: "https://ot-shop-test.onrender.com/telegram/webhook" } });
    expect(fake.webhookUrl).toBe("https://ot-shop-test.onrender.com/telegram/webhook");
    expect(JSON.stringify(fake.calls)).not.toContain("attacker.example");
  });
});

// ---------------------------------------------------------------- A1 (b): демо з токеном без пароля

describe("A1 (b): a demo with a real bot token but no DEMO_PASSWORD cannot manage the real bot", () => {
  it("connect / disconnect / check are refused on the server before any Telegram call; the bot state is untouched; the page marks the block", async () => {
    setEnv({ TELEGRAM_BOT_TOKEN: TOKEN, TRUST_PROXY: "1", RENDER_EXTERNAL_URL: RENDER_URL });
    await seedConnectedBot();
    const before = await env.handle.db.select().from(messengerChannelState);
    const fake = fakeTelegramFetch();
    as(DEMO_OWNER);
    const at = `${RENDER_URL}/demo/telegram`;
    for (const intent of ["connect", "disconnect", "check"]) {
      expect(await act({ intent }, at), intent).toMatchObject({ ok: false, intent, error: "telegramPage.bot.demoPasswordRequired" });
    }
    expect(fake.calls).toEqual([]);
    expect(await env.handle.db.select().from(messengerChannelState)).toEqual(before);
    const data = await load(at);
    expect(data.connect).toEqual({ webhookUrl: RENDER_WEBHOOK, urlUnknown: false, block: "demo_password" });
    expect(data.status).toMatchObject({ tokenConfigured: true, connected: true, botUsername: "OneTunneTestBot" });
  });

  it("staff and a forged staff actor still get «forbidden» first", async () => {
    setEnv({ TELEGRAM_BOT_TOKEN: TOKEN, RENDER_EXTERNAL_URL: RENDER_URL });
    const fake = fakeTelegramFetch();
    for (const actor of [DEMO_STAFF, FORGED_STAFF]) {
      as(actor);
      for (const intent of ["connect", "disconnect", "check"]) {
        expect(await act({ intent }, `${RENDER_URL}/demo/telegram`), `${actor.id} ${intent}`).toMatchObject({ ok: false, error: "error.forbidden" });
      }
      expect((await load(`${RENDER_URL}/demo/telegram`)).connect, actor.id).toBeNull();
    }
    expect(fake.calls).toEqual([]);
  });

  it("with DEMO_PASSWORD the demo owner manages the bot (connect → check → disconnect)", async () => {
    setEnv({ TELEGRAM_BOT_TOKEN: TOKEN, TRUST_PROXY: "1", RENDER_EXTERNAL_URL: RENDER_URL, ...DEMO_WITH_PASSWORD });
    const fake = fakeTelegramFetch();
    as(DEMO_OWNER);
    const at = `${RENDER_URL}/demo/telegram`;
    expect((await load(at)).connect).toMatchObject({ block: null });
    expect(await act({ intent: "connect" }, at)).toMatchObject({ ok: true, intent: "connect" });
    expect(await act({ intent: "check" }, at)).toMatchObject({ ok: true, intent: "check", message: "telegramPage.bot.checkOk" });
    expect(await act({ intent: "disconnect" }, at)).toMatchObject({ ok: true, intent: "disconnect", extra: [] });
    expect(fake.calls.map((c) => c.method)).toEqual(expect.arrayContaining(["getMe", "setWebhook", "getWebhookInfo", "deleteWebhook"]));
  });

  it("no block without a token (nothing reaches Telegram anyway) and never in production (DEMO_PASSWORD is a demo setting)", async () => {
    setEnv({ RENDER_EXTERNAL_URL: RENDER_URL });
    as(DEMO_OWNER);
    expect((await load(`${RENDER_URL}/demo/telegram`)).connect).toMatchObject({ block: null });
    expect(await act({ intent: "connect" }, `${RENDER_URL}/demo/telegram`)).toMatchObject({ ok: false, error: "bot.telegram.setup.noToken" });

    setEnv({ TELEGRAM_BOT_TOKEN: TOKEN, SHOPIFY_APP_URL: "https://ot-shop-test.onrender.com" });
    const fake = fakeTelegramFetch();
    as(SHOP_OWNER, "production");
    expect((await load("https://ot-shop-test.onrender.com/app/telegram")).connect).toMatchObject({ block: null });
    expect(await act({ intent: "connect" }, "https://ot-shop-test.onrender.com/app/telegram")).toMatchObject({ ok: true });
    expect(fake.calls.some((c) => c.method === "setWebhook")).toBe(true);
  });

  it("the chat simulator keeps working: «Link this chat» → linked, the menu answers; no Telegram call", async () => {
    setEnv({ TELEGRAM_BOT_TOKEN: TOKEN, TRUST_PROXY: "1", RENDER_EXTERNAL_URL: RENDER_URL });
    const fake = fakeTelegramFetch();
    as(DEMO_OWNER);
    const simUrl = `${RENDER_URL}/demo/telegram/simulator`;
    const simAct = (fields: Record<string, string>) => simulator.action({ request: formRequest(simUrl, fields), params: {}, context: {} } as never);
    expect(await simAct({ intent: "link" })).toEqual({ ok: true, intent: "link" });
    expect(await simAct({ intent: "send", text: "/menu" })).toEqual({ ok: true, intent: "send" });
    const view = await simulator.loader({ request: new Request(simUrl), params: {}, context: {} } as never);
    expect(view.link).toBe("self");
    const texts = view.messages.flatMap((x) => (x.dir === "out" && x.kind === "message" ? [simulator.simNodesText(x.nodes)] : []));
    expect(texts.some((t) => /Telegram прив'язано/.test(t))).toBe(true);
    expect(texts.length).toBeGreaterThanOrEqual(2);
    expect(fake.calls).toEqual([]);
  });
});
