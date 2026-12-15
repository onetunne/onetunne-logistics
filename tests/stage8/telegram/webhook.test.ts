/**
 * Етап 8 (S8-1B): обробник вебхука — docs/stage8-design.md §5.1 (лише POST, тіло ≤ 64 КБ, секрет ДО розбору, 401 без
 * запису в базу, 404 для вимкненого бота) і §3 (після запуску ядра — завжди 200). Ядро підроблене (processInbound
 * S8-1A); база — справжня тестова (PGlite / PostgreSQL з TEST_DATABASE_URL), щоб довести «нуль записів» на 401.
 */
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { webhookSecretFor } from "~/integrations/telegram/secret.server";
import { logger } from "~/lib/logger.server";
import type { CoreDeps } from "~/modules/messenger/core.server";
import { InboundNotRecordedError } from "~/modules/messenger/errors.server";
import type { InboundEnvelope, InboundResult, MessengerTransport } from "~/modules/messenger/types";
import { TELEGRAM_CAPABILITIES } from "~/integrations/telegram/limits";
import { TELEGRAM_WEBHOOK_MAX_BODY_BYTES, handleTelegramWebhook, type TelegramWebhookDeps } from "~/modules/telegram/webhook.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import { TOKEN, TOKEN_SECRET_PART, forbidRealFetch } from "./helpers";

const URL_ = "https://app.example.com/telegram/webhook";
const SECRET = webhookSecretFor(TOKEN);
const AT = new Date("2026-12-02T10:00:00Z");
const UPDATE = {
  update_id: 900001,
  message: { message_id: 3, from: { id: 111, is_bot: false, first_name: "Тест" }, chat: { id: 111, type: "private" }, date: 1_764_700_000, text: "/menu" },
};

/** Таблиці, у які вебхук міг би щось записати (ядро бота, журнали, черга). */
const WATCHED_TABLES = [
  "messenger_journal",
  "messenger_links",
  "messenger_link_codes",
  "messenger_confirmations",
  "messenger_outbox",
  "messenger_cursors",
  "messenger_channel_state",
  "messenger_sim_messages",
  "audit_log",
  "command_journal",
  "jobs",
  "webhook_events",
];

let env: TestEnv;

async function rowCounts(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of WATCHED_TABLES) {
    const result: unknown = await env.handle.db.execute(sql.raw(`select count(*)::int as n from ${table}`));
    const rows = (Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? [])) as Array<{ n: number }>;
    out[table] = Number(rows[0]?.n ?? -1);
  }
  return out;
}

const transport: MessengerTransport = { channel: "telegram", caps: TELEGRAM_CAPABILITIES, deliver: async (_a, actions) => actions.map(() => null) };

function harness(overrides: Partial<TelegramWebhookDeps> = {}) {
  const coreDeps: CoreDeps = { ctx: env.ctx(), transport, ownerIds: new Set(["owner-sub"]) };
  const loadDeps = vi.fn(async () => coreDeps);
  const processInbound = vi.fn(async (_d: CoreDeps, _e: InboundEnvelope): Promise<InboundResult> => ({ actions: [], outcome: "ok", journalKind: "command" }));
  const deps: TelegramWebhookDeps = { token: TOKEN, loadDeps, processInbound, now: () => AT, ...overrides };
  return { deps, loadDeps, processInbound, coreDeps };
}

function post(body: BodyInit | null, headers: Record<string, string> = {}, init: RequestInit = {}): Request {
  return new Request(URL_, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body, ...init });
}

const withSecret = (extra: Record<string, string> = {}) => ({ "X-Telegram-Bot-Api-Secret-Token": SECRET, ...extra });

/** Потік тіла, що рахує, скільки разів його читали (401 не має читати тіло взагалі). */
function countingStream(totalBytes: number) {
  const state = { pulls: 0 };
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      state.pulls += 1;
      if (sent >= totalBytes) {
        controller.close();
        return;
      }
      const n = Math.min(8 * 1024, totalBytes - sent);
      sent += n;
      controller.enqueue(new Uint8Array(n).fill(0x20));
    },
  });
  return { stream, state };
}

beforeAll(async () => {
  env = await createTestEnv({ seed: false });
});
afterAll(async () => {
  await env.close();
});
beforeEach(() => forbidRealFetch());
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("handleTelegramWebhook: method and size", () => {
  it("405 for anything but POST, without touching the core", async () => {
    const h = harness();
    for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
      const res = await handleTelegramWebhook(new Request(URL_, { method, headers: withSecret(), ...(method === "GET" ? {} : { body: "{}" }) }), h.deps);
      expect(res.status, method).toBe(405);
      expect(res.headers.get("Allow")).toBe("POST");
    }
    expect(h.loadDeps).not.toHaveBeenCalled();
    expect(h.processInbound).not.toHaveBeenCalled();
  });

  it("413 by Content-Length (before the secret check) and 400 for a malformed Content-Length", async () => {
    const h = harness();
    expect((await handleTelegramWebhook(post("{}", { "Content-Length": String(TELEGRAM_WEBHOOK_MAX_BODY_BYTES + 1) }), h.deps)).status).toBe(413);
    expect((await handleTelegramWebhook(post("{}", withSecret({ "Content-Length": "999999999" })), h.deps)).status).toBe(413);
    expect((await handleTelegramWebhook(post("{}", withSecret({ "Content-Length": "12abc" })), h.deps)).status).toBe(400);
    expect(TELEGRAM_WEBHOOK_MAX_BODY_BYTES).toBe(64 * 1024);
    expect(h.processInbound).not.toHaveBeenCalled();
  });

  it("413 by the streamed body when Content-Length is absent", async () => {
    const h = harness();
    const { stream } = countingStream(TELEGRAM_WEBHOOK_MAX_BODY_BYTES + 10);
    const res = await handleTelegramWebhook(post(stream, withSecret(), { duplex: "half" } as RequestInit), h.deps);
    expect(res.status).toBe(413);
    expect(h.loadDeps).not.toHaveBeenCalled();
    expect(h.processInbound).not.toHaveBeenCalled();
  });
});

describe("handleTelegramWebhook: secret (T24, T25)", () => {
  it("401 for a missing, wrong, other-token or other-length secret: body not read, no deps, no core, ZERO DB writes", async () => {
    const h = harness();
    const before = await rowCounts();
    expect(Object.values(before).every((n) => n >= 0), "row counts are readable").toBe(true);
    const warn = vi.spyOn(logger, "warn");
    const headerSets: Array<Record<string, string>> = [
      {},
      { "X-Telegram-Bot-Api-Secret-Token": "" },
      { "X-Telegram-Bot-Api-Secret-Token": `${SECRET.slice(0, -1)}${SECRET.endsWith("A") ? "B" : "A"}` },
      { "X-Telegram-Bot-Api-Secret-Token": webhookSecretFor("7000000002:AnotherFakeToken") },
      { "X-Telegram-Bot-Api-Secret-Token": SECRET.slice(0, 20) },
      { "X-Telegram-Bot-Api-Secret-Token": TOKEN },
    ];
    for (const headers of headerSets) {
      const { stream, state } = countingStream(1024);
      const res = await handleTelegramWebhook(post(stream, headers, { duplex: "half" } as RequestInit), h.deps);
      expect(res.status).toBe(401);
      expect(await res.text()).toBe("");
      await new Promise((r) => setTimeout(r, 5));
      expect(state.pulls, "body is not read").toBeLessThanOrEqual(1); // ReadableStream може підготувати 1 шматок сам
    }
    // З валідним JSON-оновленням — так само.
    expect((await handleTelegramWebhook(post(JSON.stringify(UPDATE)), h.deps)).status).toBe(401);
    expect(h.loadDeps).not.toHaveBeenCalled();
    expect(h.processInbound).not.toHaveBeenCalled();
    expect(await rowCounts()).toEqual(before);
    // Лічильник у журналі — без даних запиту.
    for (const call of warn.mock.calls) {
      expect(call[0]).toBe("telegram.webhook_unauthorized");
      expect(Object.keys(call[1] ?? {})).toEqual(["total"]);
    }
  });

  it("a correct secret passes (the core runs)", async () => {
    const h = harness();
    expect((await handleTelegramWebhook(post(JSON.stringify(UPDATE), withSecret()), h.deps)).status).toBe(200);
    expect(h.processInbound).toHaveBeenCalledTimes(1);
  });
});

describe("handleTelegramWebhook: body and routing", () => {
  it("400 for invalid JSON or invalid UTF-8 (after the secret), core not called", async () => {
    const h = harness();
    expect((await handleTelegramWebhook(post("{not json", withSecret()), h.deps)).status).toBe(400);
    expect((await handleTelegramWebhook(post(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]), withSecret()), h.deps)).status).toBe(400);
    expect(h.processInbound).not.toHaveBeenCalled();
  });

  it("200 with an empty body for ignored or unrecognized updates (edited_message, unknown types), without deps or core", async () => {
    const h = harness();
    for (const body of [
      { update_id: 1, edited_message: { message_id: 1, chat: { id: 1, type: "private" }, date: 1, text: "x" } },
      { update_id: 2, my_chat_member: {} },
      { foo: "bar" },
    ]) {
      const res = await handleTelegramWebhook(post(JSON.stringify(body), withSecret()), h.deps);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("");
    }
    expect(h.loadDeps).not.toHaveBeenCalled();
    expect(h.processInbound).not.toHaveBeenCalled();
  });

  it("the core receives the parsed envelope and the loaded deps", async () => {
    const h = harness();
    const res = await handleTelegramWebhook(post(JSON.stringify(UPDATE), withSecret()), h.deps);
    expect(res.status).toBe(200);
    expect(h.processInbound).toHaveBeenCalledTimes(1);
    const [deps, envelope] = h.processInbound.mock.calls[0]!;
    expect(deps).toBe(h.coreDeps);
    expect(envelope).toEqual({
      channel: "telegram",
      updateId: 900001,
      address: "111",
      chatType: "private",
      sender: { externalId: "111", label: "Тест", languageCode: null },
      event: { kind: "command", command: "menu", args: "" },
      receivedAt: AT,
    });
  });

  it("404 when the bot is disabled by the owner (loadDeps → null): the core never runs", async () => {
    const h = harness({ loadDeps: vi.fn(async () => null) });
    const res = await handleTelegramWebhook(post(JSON.stringify(UPDATE), withSecret()), h.deps);
    expect(res.status).toBe(404);
    expect(h.processInbound).not.toHaveBeenCalled();
  });

  it("503 when the environment cannot start (Telegram retries later); the core never runs", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => {});
    const h = harness({ loadDeps: vi.fn(async () => { throw new Error("database unavailable"); }) });
    expect((await handleTelegramWebhook(post(JSON.stringify(UPDATE), withSecret()), h.deps)).status).toBe(503);
    expect(h.processInbound).not.toHaveBeenCalled();
  });

  it("503 when the core could not record the update (InboundNotRecordedError — nothing processed): Telegram retries (D9)", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});
    const cause = Object.assign(new Error(`insert into messenger_journal failed for chat 111 bot${TOKEN}`), { code: "57P01" });
    const failing = vi.fn(async (): Promise<InboundResult> => {
      throw new InboundNotRecordedError(cause);
    });
    const h = harness({ processInbound: failing });
    const res = await handleTelegramWebhook(post(JSON.stringify(UPDATE), withSecret()), h.deps);
    expect(res.status).toBe(503);
    expect(await res.text()).toBe("");
    expect(failing).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith("telegram.webhook_not_recorded", { event: "command", errorType: "Error", errorCode: "57P01" });
    const logged = JSON.stringify(error.mock.calls);
    for (const v of ["/menu", "111", TOKEN, TOKEN_SECRET_PART, "messenger_journal"]) expect(logged).not.toContain(v);
  });

  it("503 while the same update is still being handled (or its handling crashed < 60 s ago): the core asks Telegram to retry later; a plain duplicate is 200", async () => {
    const busy = harness({ processInbound: vi.fn(async (): Promise<InboundResult> => ({ actions: [], outcome: "duplicate", journalKind: "command", retryLater: true })) });
    const res = await handleTelegramWebhook(post(JSON.stringify(UPDATE), withSecret()), busy.deps);
    expect(res.status).toBe(503);
    expect(await res.text()).toBe("");
    const dup = harness({ processInbound: vi.fn(async (): Promise<InboundResult> => ({ actions: [], outcome: "duplicate", journalKind: "command" })) });
    expect((await handleTelegramWebhook(post(JSON.stringify(UPDATE), withSecret()), dup.deps)).status).toBe(200);
  });

  it("ALWAYS 200 after the core ran, even if it threw (logged without request data or token)", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});
    const h = harness({
      processInbound: vi.fn(async () => {
        throw new Error(`core exploded for bot${TOKEN}`);
      }),
    });
    const res = await handleTelegramWebhook(post(JSON.stringify(UPDATE), withSecret()), h.deps);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
    expect(error).toHaveBeenCalledWith("telegram.webhook_core_failed", expect.objectContaining({ event: "command" }));
    const logged = JSON.stringify(error.mock.calls[0]![1]);
    expect(logged).not.toContain("/menu");
    expect(logged).not.toContain("111");
  });
});

describe("token hygiene", () => {
  it("responses never contain the token or the secret", async () => {
    const h = harness();
    for (const req of [post(JSON.stringify(UPDATE)), post(JSON.stringify(UPDATE), withSecret()), post("{", withSecret())]) {
      const res = await handleTelegramWebhook(req, h.deps);
      const text = await res.text();
      for (const v of [TOKEN, TOKEN_SECRET_PART, SECRET]) expect(text).not.toContain(v);
      for (const [, value] of res.headers) for (const v of [TOKEN, TOKEN_SECRET_PART, SECRET]) expect(value).not.toContain(v);
    }
  });
});
