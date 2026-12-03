/**
 * Етап 8 (S8-1B): підключення бота — docs/stage8-design.md §5.1, §6, §7, §12. Лише власник (settings.manage + роль owner),
 * лише https; порядок викликів getMe → setWebhook → команди / опис; рядок messenger_channel_state; аудит без токена;
 * відключення; стан ніколи не містить токена. Клієнт підроблений (справжнього Telegram немає).
 * PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { auditLog, messengerChannelState } from "~/db/schema";
import { ForbiddenError, makeActor, SYSTEM_ACTOR, type Actor } from "~/domain/permissions";
import { DICTIONARIES, MESSAGE_MODULES } from "~/i18n";
import { TELEGRAM_LIMITS } from "~/integrations/telegram/limits";
import { webhookSecretFor } from "~/integrations/telegram/secret.server";
import type { BotCommand } from "~/integrations/telegram/types";
import { DomainError } from "~/lib/errors";
import {
  TELEGRAM_BOT_COMMANDS,
  connectTelegramBot,
  disconnectTelegramBot,
  telegramBotCommands,
  telegramStatus,
  telegramStatusMessage,
  telegramWebhookUrl,
  type TelegramSetupDeps,
} from "~/modules/telegram/setup.server";
import { createTestEnv, OWNER, STAFF, type TestEnv } from "../../helpers";
import { TOKEN, TOKEN_SECRET_PART, apiFailure, fakeClient, forbidRealFetch } from "./helpers";

const PUBLIC_URL = "https://ot-logistics.onrender.com";
const WEBHOOK = "https://ot-logistics.onrender.com/telegram/webhook";
const NOW = new Date("2026-12-02T12:00:00Z");
/** Підроблений «працівник» з дозволом власника (resolvePermissions обійдено) — роль staff однаково не пускає. */
const FORGED_STAFF: Actor = { ...STAFF, permissions: new Set([...STAFF.permissions, "settings.manage"]) };

let env: TestEnv;
const ctx = (actor: Actor = OWNER) => ({ ...env.ctx(actor), now: () => NOW });

function deps(handlers: Parameters<typeof fakeClient>[0] = {}, token: string | null = TOKEN) {
  const fake = fakeClient(handlers);
  const created: string[] = [];
  const d: TelegramSetupDeps = {
    token,
    createClient: (t) => {
      created.push(t);
      return fake.client;
    },
    sleep: async () => {},
  };
  return { d, calls: fake.calls, created };
}

async function stateRow() {
  const [row] = await env.handle.db.select().from(messengerChannelState).where(eq(messengerChannelState.channel, "telegram"));
  return row ?? null;
}

async function auditRows(action: string) {
  return env.handle.db.select().from(auditLog).where(eq(auditLog.action, action));
}

async function expectDomainError(p: Promise<unknown>, code: string, params?: Record<string, unknown>) {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(DomainError);
  expect((e as DomainError).code).toBe(code);
  if (params) expect((e as DomainError).params).toMatchObject(params);
  for (const text of [(e as Error).message, JSON.stringify(e)]) {
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(TOKEN_SECRET_PART);
  }
}

beforeAll(async () => {
  env = await createTestEnv({ seed: false });
});
afterAll(async () => {
  await env.close();
});
beforeEach(async () => {
  forbidRealFetch();
  await env.handle.db.delete(messengerChannelState);
  await env.handle.db.delete(auditLog);
});
afterEach(() => vi.unstubAllGlobals());

describe("connectTelegramBot", () => {
  it("owner only: staff and a forged staff with settings.manage are refused before any Telegram call", async () => {
    for (const actor of [STAFF, FORGED_STAFF, makeActor({ id: "viewer", displayName: "V", role: "staff", overrides: { grant: ["settings.view"] } })]) {
      const { d, calls, created } = deps();
      await expect(connectTelegramBot(ctx(actor), { publicUrl: PUBLIC_URL }, d)).rejects.toBeInstanceOf(ForbiddenError);
      expect(calls).toHaveLength(0);
      expect(created).toHaveLength(0);
    }
    expect(await stateRow()).toBeNull();
  });

  it("https only: http, a path, parameters, credentials or an unsupported port are refused without calls", async () => {
    for (const publicUrl of ["http://ot-logistics.onrender.com", "https://x.example/app", "https://x.example/?a=1", "https://x.example/#f", "https://u:p@x.example", "https://x.example:8080", "not a url"]) {
      const { d, calls } = deps();
      await expectDomainError(connectTelegramBot(ctx(), { publicUrl }, d), "bot.telegram.setup.httpsRequired");
      expect(calls).toHaveLength(0);
    }
    expect(telegramWebhookUrl("https://x.example/")).toBe("https://x.example/telegram/webhook");
    expect(telegramWebhookUrl(" https://x.example:8443 ")).toBe("https://x.example:8443/telegram/webhook");
    expect(telegramWebhookUrl("https://x.example:443")).toBe("https://x.example/telegram/webhook");
  });

  it("no token → noToken without calls", async () => {
    const { d, calls } = deps({}, null);
    await expectDomainError(connectTelegramBot(ctx(), { publicUrl: PUBLIC_URL }, d), "bot.telegram.setup.noToken");
    expect(calls).toHaveLength(0);
  });

  it("calls getMe → setWebhook → commands / descriptions (uk, ru → uk, en, default → en) and records the state", async () => {
    const { d, calls, created } = deps();
    const result = await connectTelegramBot(ctx(), { publicUrl: `${PUBLIC_URL}/` }, d);
    expect(result).toEqual({ botUsername: "OneTunneTestBot", webhookUrl: WEBHOOK, canJoinGroups: false, warnings: [] });
    expect(created).toEqual([TOKEN]);

    expect(calls.slice(0, 2).map((c) => c.method)).toEqual(["getMe", "setWebhook"]);
    expect(calls[1]!.params).toEqual({
      url: WEBHOOK,
      secret_token: webhookSecretFor(TOKEN),
      allowed_updates: ["message", "callback_query"],
      max_connections: 4,
      drop_pending_updates: true,
    });
    const rest = calls.slice(2);
    expect(rest.map((c) => c.method)).toEqual(
      Array.from({ length: 4 }, () => ["setMyCommands", "setMyDescription", "setMyShortDescription"]).flat(),
    );
    const commandCalls = rest.filter((c) => c.method === "setMyCommands").map((c) => c.params as { commands: BotCommand[]; scope: unknown; language_code?: string });
    expect(commandCalls.map((c) => c.language_code)).toEqual(["uk", "ru", "en", undefined]);
    for (const c of commandCalls) {
      expect(c.scope).toEqual({ type: "all_private_chats" });
      expect(c.commands.map((x) => x.command)).toEqual([...TELEGRAM_BOT_COMMANDS]);
    }
    expect(commandCalls[0]!.commands).toEqual(telegramBotCommands("uk"));
    expect(commandCalls[1]!.commands).toEqual(telegramBotCommands("uk"));
    expect(commandCalls[2]!.commands).toEqual(telegramBotCommands("en"));
    expect(commandCalls[3]!.commands).toEqual(telegramBotCommands("en"));
    const descriptions = rest.filter((c) => c.method === "setMyDescription").map((c) => c.params as { description: string; language_code?: string });
    expect(descriptions[0]).toEqual({ description: DICTIONARIES.uk["bot.telegram.description"], language_code: "uk" });
    expect(descriptions[3]).toEqual({ description: DICTIONARIES.en["bot.telegram.description"] });
    const shorts = rest.filter((c) => c.method === "setMyShortDescription").map((c) => c.params as { short_description: string });
    expect(shorts[2]!.short_description).toBe(DICTIONARIES.en["bot.telegram.shortDescription"]);

    const row = await stateRow();
    expect(row).toMatchObject({ channel: "telegram", botUsername: "OneTunneTestBot", webhookUrl: WEBHOOK, connectedBy: OWNER.id, lastErrorCode: null });
    expect(row!.connectedAt?.toISOString()).toBe(NOW.toISOString());
    expect(row!.lastCheckAt?.toISOString()).toBe(NOW.toISOString());

    const audit = await auditRows("telegram.connected");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorId: OWNER.id, entityType: "messenger_channel", entityId: "telegram" });
    expect(audit[0]!.details).toEqual({ bot: "OneTunneTestBot", webhookHost: "ot-logistics.onrender.com", warnings: [] });
    const everything = JSON.stringify({ row, audit });
    for (const secret of [TOKEN, TOKEN_SECRET_PART, webhookSecretFor(TOKEN)]) expect(everything).not.toContain(secret);
  });

  it("the system actor (owner role, all permissions) may connect; reconnecting updates the same row", async () => {
    await connectTelegramBot(ctx(SYSTEM_ACTOR), { publicUrl: PUBLIC_URL }, deps().d);
    await connectTelegramBot(ctx(), { publicUrl: "https://ot-new.onrender.com" }, deps().d);
    const rows = await env.handle.db.select().from(messengerChannelState);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ webhookUrl: "https://ot-new.onrender.com/telegram/webhook", connectedBy: OWNER.id });
  });

  it("drop_pending_updates only on the first connect, after a disconnect or when the webhook URL changes — not on a reconnect (D10)", async () => {
    const connect = async (publicUrl: string, handlers: Parameters<typeof fakeClient>[0] = {}) => {
      const { d, calls } = deps(handlers);
      await connectTelegramBot(ctx(), { publicUrl }, d);
      return (calls.find((c) => c.method === "setWebhook")!.params as { drop_pending_updates: boolean }).drop_pending_updates;
    };
    expect(await connect(PUBLIC_URL)).toBe(true); // перше підключення
    expect(await connect(PUBLIC_URL)).toBe(false); // «Підключити ще раз» (напр., після заміни токена) — оновлення не втрачаються
    expect(await connect(`${PUBLIC_URL}/`)).toBe(false); // та сама адреса вебхука
    expect(await connect("https://ot-new.onrender.com")).toBe(true); // нова адреса
    expect(await connect("https://ot-new.onrender.com")).toBe(false);
    await disconnectTelegramBot(ctx(), deps().d);
    expect(await connect("https://ot-new.onrender.com")).toBe(true); // після відключення — як перше підключення
    // Невдалий setWebhook не змінює збереженої адреси: наступна спроба на ту саму адресу — без скидання.
    const failed = deps({ setWebhook: () => { throw apiFailure("api_400", "Bad Request: bad webhook"); } });
    await expect(connectTelegramBot(ctx(), { publicUrl: PUBLIC_URL }, failed.d)).rejects.toBeInstanceOf(DomainError);
    expect((failed.calls.find((c) => c.method === "setWebhook")!.params as { drop_pending_updates: boolean }).drop_pending_updates).toBe(true);
    expect(await connect("https://ot-new.onrender.com")).toBe(false);
  });

  it("getMe rejected → tokenRejected with the code only; the failure code is recorded; no webhook call", async () => {
    const { d, calls } = deps({ getMe: () => { throw apiFailure("api_401", `Unauthorized ${TOKEN}`); } });
    await expectDomainError(connectTelegramBot(ctx(), { publicUrl: PUBLIC_URL }, d), "bot.telegram.setup.tokenRejected", { code: "api_401" });
    expect(calls.map((c) => c.method)).toEqual(["getMe"]);
    expect(await stateRow()).toMatchObject({ lastErrorCode: "api_401", connectedAt: null, webhookUrl: null });
    expect(await auditRows("telegram.connected")).toHaveLength(0);
  });

  it("network / 5xx → unreachable; 429 with a long wait → rateLimited; setWebhook rejected → webhookFailed", async () => {
    await expectDomainError(connectTelegramBot(ctx(), { publicUrl: PUBLIC_URL }, deps({ getMe: () => { throw apiFailure("timeout"); } }).d), "bot.telegram.setup.unreachable", { code: "timeout" });
    await expectDomainError(
      connectTelegramBot(ctx(), { publicUrl: PUBLIC_URL }, deps({ setWebhook: () => { throw apiFailure("api_429", "Too Many Requests", 60); } }).d),
      "bot.telegram.setup.rateLimited",
      { seconds: 60 },
    );
    const { d, calls } = deps({ setWebhook: () => { throw apiFailure("api_400", "Bad Request: bad webhook: HTTPS url must be provided for webhook"); } });
    await expectDomainError(connectTelegramBot(ctx(), { publicUrl: PUBLIC_URL }, d), "bot.telegram.setup.webhookFailed", { code: "api_400" });
    expect(calls.map((c) => c.method)).toEqual(["getMe", "setWebhook"]);
    expect(await stateRow()).toMatchObject({ lastErrorCode: "api_400", connectedAt: null });
  });

  it("getMe without a username → noUsername", async () => {
    const { d } = deps({ getMe: () => ({ id: 1, is_bot: true, first_name: "No username" }) });
    await expectDomainError(connectTelegramBot(ctx(), { publicUrl: PUBLIC_URL }, d), "bot.telegram.setup.noUsername");
    expect(await stateRow()).toMatchObject({ lastErrorCode: "no_username" });
  });

  it("commands / description failures do not undo the connection: warnings + last error code", async () => {
    const { d, calls } = deps({ setMyCommands: () => { throw apiFailure("api_400", "Bad Request: BOT_COMMAND_INVALID"); } });
    const result = await connectTelegramBot(ctx(), { publicUrl: PUBLIC_URL }, d);
    expect(result.warnings).toEqual([{ step: "commands", key: "bot.telegram.setup.warning.commands", code: "api_400" }]);
    // Після першої відмови команди для інших мов не повторюються.
    expect(calls.filter((c) => c.method === "setMyCommands")).toHaveLength(1);
    expect(await stateRow()).toMatchObject({ webhookUrl: WEBHOOK, lastErrorCode: "api_400" });
    expect((await auditRows("telegram.connected"))[0]!.details).toMatchObject({ warnings: ["commands"] });
  });
});

describe("disconnectTelegramBot", () => {
  it("owner only; deleteWebhook(drop_pending_updates false) → state cleared → audit", async () => {
    await connectTelegramBot(ctx(), { publicUrl: PUBLIC_URL }, deps().d);
    const forbidden = deps();
    await expect(disconnectTelegramBot(ctx(STAFF), forbidden.d)).rejects.toBeInstanceOf(ForbiddenError);
    expect(forbidden.calls).toHaveLength(0);

    const { d, calls } = deps();
    expect(await disconnectTelegramBot(ctx(), d)).toEqual({ webhookRemoved: true });
    expect(calls).toEqual([{ method: "deleteWebhook", params: { drop_pending_updates: false } }]);
    expect(await stateRow()).toMatchObject({ botUsername: null, webhookUrl: null, connectedAt: null, connectedBy: null, lastErrorCode: null });
    const audit = await auditRows("telegram.disconnected");
    expect(audit).toHaveLength(1);
    expect(audit[0]!.details).toEqual({ webhookRemoved: true });
  });

  it("without a token only the state is cleared; a Telegram failure → disconnectFailed and the state is kept", async () => {
    await connectTelegramBot(ctx(), { publicUrl: PUBLIC_URL }, deps().d);
    const failing = deps({ deleteWebhook: () => { throw apiFailure("api_404", "Not Found"); } });
    await expectDomainError(disconnectTelegramBot(ctx(), failing.d), "bot.telegram.setup.disconnectFailed", { code: "api_404" });
    expect(await stateRow()).toMatchObject({ webhookUrl: WEBHOOK, lastErrorCode: "api_404" });

    const noToken = deps({}, null);
    expect(await disconnectTelegramBot(ctx(), noToken.d)).toEqual({ webhookRemoved: false });
    expect(noToken.calls).toHaveLength(0);
    expect(await stateRow()).toMatchObject({ webhookUrl: null });
  });
});

describe("telegramStatus", () => {
  it("never exposes the token; reports token presence, connection and the bot name", async () => {
    const empty = await telegramStatus(ctx(STAFF), {}, { token: null });
    expect(empty).toEqual({ tokenConfigured: false, connected: false, botUsername: null, webhookUrl: null, connectedAt: null, lastErrorCode: null, checkedAt: null, live: null });

    await connectTelegramBot(ctx(), { publicUrl: PUBLIC_URL }, deps().d);
    const { d, calls } = deps();
    const status = await telegramStatus(ctx(STAFF), {}, d);
    expect(status).toMatchObject({ tokenConfigured: true, connected: true, botUsername: "OneTunneTestBot", webhookUrl: WEBHOOK, live: null });
    expect(calls).toHaveLength(0); // без live — жодного запиту до Telegram
    const text = JSON.stringify(status);
    for (const secret of [TOKEN, TOKEN_SECRET_PART, webhookSecretFor(TOKEN)]) expect(text).not.toContain(secret);
  });

  it("live check (owner only): match / mismatch / recent delivery error → code only, saved as the last check", async () => {
    await connectTelegramBot(ctx(), { publicUrl: PUBLIC_URL }, deps().d);
    await expect(telegramStatus(ctx(STAFF), { live: true }, deps().d)).rejects.toBeInstanceOf(ForbiddenError);

    const ok = await telegramStatus(ctx(), { live: true }, deps({ getWebhookInfo: () => ({ url: WEBHOOK, has_custom_certificate: false, pending_update_count: 2 }) }).d);
    expect(ok.live).toEqual({ webhookSet: true, webhookMatches: true, pendingUpdateCount: 2, lastDeliveryErrorAt: null, code: null });

    const errorAt = Math.floor(NOW.getTime() / 1000) - 600;
    const failing = await telegramStatus(
      ctx(),
      { live: true },
      deps({ getWebhookInfo: () => ({ url: WEBHOOK, has_custom_certificate: false, pending_update_count: 5, last_error_date: errorAt, last_error_message: "Wrong response from the webhook: 401 Unauthorized" }) }).d,
    );
    expect(failing.live).toMatchObject({ code: "webhook_delivery_failed", pendingUpdateCount: 5 });
    expect(failing.live!.lastDeliveryErrorAt!.getTime()).toBe(errorAt * 1000);
    expect(JSON.stringify(failing)).not.toContain("Wrong response");
    expect(await stateRow()).toMatchObject({ lastErrorCode: "webhook_delivery_failed" });

    const old = await telegramStatus(ctx(), { live: true }, deps({ getWebhookInfo: () => ({ url: WEBHOOK, has_custom_certificate: false, pending_update_count: 0, last_error_date: errorAt - 3 * 86400 }) }).d);
    expect(old.live!.code).toBeNull();

    const mismatch = await telegramStatus(ctx(), { live: true }, deps({ getWebhookInfo: () => ({ url: "https://elsewhere.example/hook", has_custom_certificate: false, pending_update_count: 0 }) }).d);
    expect(mismatch.live!.code).toBe("webhook_mismatch");
    const unset = await telegramStatus(ctx(), { live: true }, deps().d);
    expect(unset.live!.code).toBe("webhook_not_set");
    const down = await telegramStatus(ctx(), { live: true }, deps({ getWebhookInfo: () => { throw apiFailure("network"); } }).d);
    expect(down.live!.code).toBe("network");
    expect(down.lastErrorCode).toBe("network");
  });

  it("status codes map to i18n keys that exist in both languages", () => {
    for (const code of ["webhook_not_set", "webhook_mismatch", "webhook_delivery_failed", "no_username", "api_401", "timeout"]) {
      const { key } = telegramStatusMessage(code);
      expect(DICTIONARIES.uk[key], key).toBeTruthy();
      expect(DICTIONARIES.en[key], key).toBeTruthy();
    }
  });
});

describe("bot texts within Telegram limits (T56, T87, T89)", () => {
  it("commands: ≤ 100, lowercase [a-z0-9_]{1,32}, descriptions 1–256 in both languages", () => {
    expect(TELEGRAM_BOT_COMMANDS.length).toBeLessThanOrEqual(TELEGRAM_LIMITS.commandsMax);
    expect(new Set(TELEGRAM_BOT_COMMANDS).size).toBe(TELEGRAM_BOT_COMMANDS.length);
    for (const locale of ["uk", "en"] as const) {
      for (const { command, description } of telegramBotCommands(locale)) {
        expect(command).toMatch(TELEGRAM_LIMITS.commandRe);
        expect(description.length, `${locale}:${command}`).toBeGreaterThanOrEqual(1);
        expect(description.length, `${locale}:${command}`).toBeLessThanOrEqual(TELEGRAM_LIMITS.commandDescriptionMax);
        expect(description).not.toMatch(/^bot\.telegram\./); // ключ існує
      }
    }
  });

  it("design §7 commands are all present (start, menu, …, logout); /start, /help, /settings are global (T103)", () => {
    expect([...TELEGRAM_BOT_COMMANDS]).toEqual(["start", "menu", "orders", "find", "problems", "waybills", "stock", "production", "finance", "notifications", "settings", "lang", "help", "cancel", "logout"]);
  });

  it("description ≤ 512 and short description ≤ 120 characters in both languages; no empty texts", () => {
    for (const locale of ["uk", "en"] as const) {
      const d = DICTIONARIES[locale]["bot.telegram.description"]!;
      const s = DICTIONARIES[locale]["bot.telegram.shortDescription"]!;
      expect(d.length).toBeGreaterThan(0);
      expect(d.length).toBeLessThanOrEqual(TELEGRAM_LIMITS.descriptionMax);
      expect(s.length).toBeGreaterThan(0);
      expect(s.length).toBeLessThanOrEqual(TELEGRAM_LIMITS.shortDescriptionMax);
    }
    const mod = MESSAGE_MODULES.botTelegram!;
    expect(Object.keys(mod.uk).sort()).toEqual(Object.keys(mod.en).sort());
    expect(Object.keys(mod.uk).every((k) => k.startsWith("bot.telegram."))).toBe(true);
  });
});
