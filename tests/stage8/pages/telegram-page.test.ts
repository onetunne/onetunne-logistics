/**
 * Етап 8 (S8-3B): сторінка «Telegram» (/demo|/app/telegram) — loader і дії (docs/stage8-design.md §5.2, §5.6, §6, §12):
 * - власник / працівник / «підроблений» працівник (роль staff із дозволами власника): що видно й що дозволено;
 * - значення токена й секрет вебхука НІКОЛИ не потрапляють у дані сторінки чи відповіді дій;
 * - підключення / відключення / жива перевірка — лише власник; адреса: робочий режим — SHOPIFY_APP_URL, демо локально
 *   (без RENDER_EXTERNAL_URL і TRUST_PROXY) — origin запиту (http → «потрібна адреса HTTPS», Telegram не викликається);
 *   справжнім ботом у демо керують лише з DEMO_PASSWORD (A1; проксі й підроблені X-Forwarded-* —
 *   telegram-real-bot.test.ts); підроблений Bot API через глобальний fetch;
 * - політика бота з версією (конфлікт, недійсне значення, відмова працівнику);
 * - код прив'язки (лише в результаті дії, у базі — SHA-256), відмова працівнику при allowStaff = false;
 * - прив'язані облікові записи: вимкнути / ввімкнути (власник), «Відв'язати» (лише своє);
 * - мої сповіщення: типи за роллю (працівник — без типів власника), час / день звіту (власник), версія.
 * PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { messengerChannelState, messengerConfirmations, messengerJournal, messengerLinkCodes, messengerLinks, messengerOutbox, settings, settingsHistory } from "~/db/schema";
import { webhookSecretFor } from "~/integrations/telegram/secret.server";
import { resetEnvCache } from "~/lib/env.server";
import { sha256Hex } from "~/modules/commands/journal.server";
import { NOTIFICATION_TYPES } from "~/modules/messenger/constants";
import { getSetting } from "~/modules/settings/settings.server";
import type { RequestContext } from "~/server/types";
import { createTestEnv, type TestEnv } from "../../helpers";
import { RecordingTransport, linkChat, makeDeps } from "../core/helpers";
import {
  DEMO_OWNER,
  DEMO_STAFF,
  FORGED_STAFF,
  OWNER_SUB,
  SHOP_OWNER,
  SHOP_STAFF,
  TOKEN,
  TOKEN_SECRET_PART,
  fakeTelegramFetch,
  forbidRealFetch,
  formRequest,
  requestContext,
} from "./helpers";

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

const DEMO_URL = "http://localhost/demo/telegram";
const DEMO_HTTPS_URL = "https://ot-demo.example.com/demo/telegram";
const APP_URL = "https://ot-shop-test.example.com/app/telegram";
const SAVED_ENV = {
  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
  SHOPIFY_APP_URL: process.env.SHOPIFY_APP_URL,
  OWNER_SHOPIFY_USER_IDS: process.env.OWNER_SHOPIFY_USER_IDS,
  RENDER_EXTERNAL_URL: process.env.RENDER_EXTERNAL_URL,
  TRUST_PROXY: process.env.TRUST_PROXY,
  DEMO_PASSWORD: process.env.DEMO_PASSWORD,
  SESSION_SECRET: process.env.SESSION_SECRET,
};
/** Демо, закрите паролем (вигаданим): лише тоді власник демо керує справжнім ботом (A1). */
const DEMO_WITH_PASSWORD = { DEMO_PASSWORD: "fictional-demo-password", SESSION_SECRET: "s".repeat(40) };

let env: TestEnv;

function setEnv(values: Partial<Record<keyof typeof SAVED_ENV, string | undefined>>): void {
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetEnvCache();
}

function as(actor: typeof DEMO_OWNER, mode: "demo" | "production" = "demo"): void {
  m.ctx = requestContext(env, actor, { mode });
}

async function load(url = DEMO_URL) {
  return page.loader({ request: new Request(url), params: {}, context: {} } as never);
}

async function act(fields: Record<string, string>, url = DEMO_URL) {
  return page.action({ request: formRequest(url, fields), params: {}, context: {} } as never);
}

async function resetTelegramTables(): Promise<void> {
  const db = env.handle.db;
  await db.delete(messengerOutbox);
  await db.delete(messengerLinkCodes);
  await db.delete(messengerJournal);
  await db.delete(messengerConfirmations);
  await db.delete(messengerLinks);
  await db.delete(messengerChannelState);
  await db.delete(settings).where(eq(settings.key, "telegram"));
  await db.delete(settingsHistory).where(eq(settingsHistory.key, "telegram"));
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
  // Локальна розробка: без RENDER_EXTERNAL_URL, без TRUST_PROXY і без пароля демо.
  setEnv({
    TELEGRAM_BOT_TOKEN: undefined,
    SHOPIFY_APP_URL: undefined,
    OWNER_SHOPIFY_USER_IDS: OWNER_SUB,
    RENDER_EXTERNAL_URL: undefined,
    TRUST_PROXY: undefined,
    DEMO_PASSWORD: undefined,
    SESSION_SECRET: undefined,
  });
  await resetTelegramTables();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("loader: what each role sees", () => {
  it("owner (demo): bot card with connect preview, policy with version, links list, simulator link; nothing linked yet", async () => {
    as(DEMO_OWNER);
    const data = await load();
    expect(data).toMatchObject({
      mode: "demo",
      role: "owner",
      owner: true,
      manageLinks: true,
      status: { tokenConfigured: false, connected: false, botUsername: null, webhookUrl: null, lastError: null },
      connect: { webhookUrl: null }, // http://localhost → лише https (T146)
      policy: { enabled: true, personalData: "on_request", allowStaff: true },
      policyVersion: 0,
      myLink: null,
      linkingBlock: null,
      links: [],
      notifications: null,
      simulatorHref: "/demo/telegram/simulator",
    });
  });

  it("owner on an https demo address (local development: no RENDER_EXTERNAL_URL, no TRUST_PROXY): the preview is <origin>/telegram/webhook", async () => {
    as(DEMO_OWNER);
    expect((await load(DEMO_HTTPS_URL)).connect).toEqual({ webhookUrl: "https://ot-demo.example.com/telegram/webhook", urlUnknown: false, block: null });
  });

  it("staff and a forged staff actor (owner permissions, role staff) see the same reduced page: no policy, no links, no webhook", async () => {
    for (const actor of [DEMO_STAFF, FORGED_STAFF]) {
      as(actor);
      const data = await load();
      expect(data, actor.id).toMatchObject({
        owner: false,
        manageLinks: false,
        connect: null,
        policyVersion: null,
        links: [],
        status: { webhookUrl: null, checkedAt: null, lastError: null },
        linkingBlock: null,
        simulatorHref: "/demo/telegram/simulator",
      });
    }
    as(DEMO_STAFF);
    const staff = await load();
    as(FORGED_STAFF);
    expect(await load()).toEqual(staff);
  });

  it("production: no simulator link; the owner preview uses SHOPIFY_APP_URL, not the request origin", async () => {
    setEnv({ SHOPIFY_APP_URL: "https://ot-shop-test.onrender.com" });
    as(SHOP_OWNER, "production");
    const data = await load("https://evil.example.com/app/telegram");
    expect(data.simulatorHref).toBeNull();
    expect(data.connect).toEqual({ webhookUrl: "https://ot-shop-test.onrender.com/telegram/webhook", urlUnknown: false, block: null });
  });

  it("the token value and the webhook secret never reach the page data (token set, bot connected)", async () => {
    setEnv({ TELEGRAM_BOT_TOKEN: TOKEN, SHOPIFY_APP_URL: "https://ot-shop-test.onrender.com" });
    fakeTelegramFetch();
    as(SHOP_OWNER, "production");
    const connected = await act({ intent: "connect" }, APP_URL);
    expect(connected.ok).toBe(true);
    for (const actor of [SHOP_OWNER, SHOP_STAFF]) {
      as(actor, "production");
      const data = await load(APP_URL);
      expect(data.status.tokenConfigured).toBe(true);
      const json = JSON.stringify(data);
      for (const secret of [TOKEN, TOKEN_SECRET_PART, webhookSecretFor(TOKEN)]) expect(json, actor.id).not.toContain(secret);
    }
    const json = JSON.stringify(connected);
    for (const secret of [TOKEN, TOKEN_SECRET_PART, webhookSecretFor(TOKEN)]) expect(json).not.toContain(secret);
  });
});

describe("connect / disconnect / live check — owner only", () => {
  it("staff and a forged staff actor are refused before any Telegram call", async () => {
    setEnv({ TELEGRAM_BOT_TOKEN: TOKEN });
    const fake = fakeTelegramFetch();
    for (const actor of [DEMO_STAFF, FORGED_STAFF]) {
      as(actor);
      for (const intent of ["connect", "disconnect", "check"]) {
        expect(await act({ intent }, DEMO_HTTPS_URL), `${actor.id} ${intent}`).toMatchObject({ ok: false, intent, error: "error.forbidden" });
      }
    }
    expect(fake.calls).toEqual([]);
  });

  it("without a token: «token not set» (no Telegram call); on an http demo address: «HTTPS required»", async () => {
    const fake = fakeTelegramFetch();
    as(DEMO_OWNER);
    expect(await act({ intent: "connect" }, DEMO_HTTPS_URL)).toMatchObject({ ok: false, error: "bot.telegram.setup.noToken" });
    expect(await act({ intent: "check" }, DEMO_HTTPS_URL)).toMatchObject({ ok: false, error: "bot.telegram.setup.noToken" });
    setEnv({ TELEGRAM_BOT_TOKEN: TOKEN, ...DEMO_WITH_PASSWORD });
    expect(await act({ intent: "connect" }, DEMO_URL)).toMatchObject({ ok: false, error: "bot.telegram.setup.httpsRequired" });
    expect(fake.calls).toEqual([]);
  });

  it("demo owner on https (password-protected demo, local development): getMe → setWebhook(<origin>/telegram/webhook, secret) → commands; warning when the bot can join groups", async () => {
    setEnv({ TELEGRAM_BOT_TOKEN: TOKEN, ...DEMO_WITH_PASSWORD });
    const fake = fakeTelegramFetch({ canJoinGroups: true });
    as(DEMO_OWNER);
    const r = await act({ intent: "connect" }, DEMO_HTTPS_URL);
    expect(r).toMatchObject({
      ok: true,
      intent: "connect",
      message: "telegramPage.bot.connected",
      params: { bot: "@OneTunneTestBot" },
      tone: "warning",
      connect: { botUsername: "OneTunneTestBot", webhookUrl: "https://ot-demo.example.com/telegram/webhook", canJoinGroups: true, warnings: [] },
    });
    expect(fake.calls.map((c) => c.method).slice(0, 2)).toEqual(["getMe", "setWebhook"]);
    const setWebhook = fake.calls.find((c) => c.method === "setWebhook")!;
    expect(setWebhook.body).toMatchObject({ url: "https://ot-demo.example.com/telegram/webhook", secret_token: webhookSecretFor(TOKEN), drop_pending_updates: true });
    expect(fake.calls.some((c) => c.method === "setMyCommands")).toBe(true);
    const data = await load(DEMO_HTTPS_URL);
    expect(data.status).toMatchObject({ connected: true, botUsername: "OneTunneTestBot", webhookUrl: "https://ot-demo.example.com/telegram/webhook" });
  });

  it("production owner: the webhook address comes from SHOPIFY_APP_URL whatever the request origin; live check; disconnect", async () => {
    setEnv({ TELEGRAM_BOT_TOKEN: TOKEN, SHOPIFY_APP_URL: "https://ot-shop-test.onrender.com" });
    const fake = fakeTelegramFetch();
    as(SHOP_OWNER, "production");
    const r = await act({ intent: "connect" }, "https://attacker.example.net/app/telegram");
    expect(r).toMatchObject({ ok: true, tone: "success", connect: { webhookUrl: "https://ot-shop-test.onrender.com/telegram/webhook", canJoinGroups: false } });

    const check = await act({ intent: "check" }, APP_URL);
    expect(check).toMatchObject({ ok: true, intent: "check", message: "telegramPage.bot.checkOk", live: { webhookSet: true, webhookMatches: true, pendingUpdateCount: 2 } });

    const off = await act({ intent: "disconnect" }, APP_URL);
    expect(off).toMatchObject({ ok: true, message: "telegramPage.bot.disconnected", extra: [] });
    expect(fake.calls.at(-1)?.method).toBe("deleteWebhook");
    expect((await load(APP_URL)).status).toMatchObject({ connected: false, botUsername: null });

    // Після відключення Telegram не має адреси вебхука → жива перевірка повідомляє «не встановлено».
    const after = await act({ intent: "check" }, APP_URL);
    expect(after).toMatchObject({ ok: true, tone: "warning", message: "bot.telegram.status.webhook_not_set", live: { webhookSet: false } });
  });
});

describe("bot policy (owner, settings.manage + role owner) with optimistic locking", () => {
  it("saves enabled / personalData / allowStaff; a stale version is a conflict; an invalid value is a validation error", async () => {
    as(DEMO_OWNER);
    const { policyVersion } = await load();
    const ok = await act({ intent: "savePolicy", expectedVersion: String(policyVersion), personalData: "off", allowStaff: "on" });
    expect(ok).toMatchObject({ ok: true, message: "telegramPage.policy.saved" });
    expect(await getSetting(env.handle.db, "telegram")).toEqual({ enabled: false, personalData: "off", allowStaff: true });

    const stale = await act({ intent: "savePolicy", expectedVersion: String(policyVersion), enabled: "on", personalData: "on_request" });
    expect(stale).toMatchObject({ ok: false, intent: "savePolicy", error: "error.conflict" });

    const { policyVersion: v2 } = await load();
    const bad = await act({ intent: "savePolicy", expectedVersion: String(v2), enabled: "on", personalData: "always" });
    expect(bad).toMatchObject({ ok: false, error: "error.validation" });
    expect(bad.ok ? {} : bad.fieldErrors).toHaveProperty("personalData");
    expect(await act({ intent: "savePolicy", expectedVersion: "x", personalData: "off" })).toMatchObject({ ok: false, error: "error.validation" });
    expect(await getSetting(env.handle.db, "telegram")).toEqual({ enabled: false, personalData: "off", allowStaff: true });
  });

  it("staff and a forged staff actor cannot change the policy", async () => {
    for (const actor of [DEMO_STAFF, FORGED_STAFF]) {
      as(actor);
      expect(await act({ intent: "savePolicy", expectedVersion: "0", personalData: "off" }), actor.id).toMatchObject({ ok: false, error: "error.forbidden" });
    }
    expect(await getSetting(env.handle.db, "telegram")).toEqual({ enabled: true, personalData: "on_request", allowStaff: true });
  });

  it("unknown intent → generic error", async () => {
    as(DEMO_OWNER);
    expect(await act({ intent: "dropBot" })).toEqual({ ok: false, intent: "", error: "error.generic" });
  });
});

describe("linking code", () => {
  it("is returned once in the action result (22 chars, 10 min, SHA-256 in the database), never in the loader; deep link when the bot is known", async () => {
    as(DEMO_OWNER);
    const before = Date.now();
    const r = await act({ intent: "createCode" });
    expect(r).toMatchObject({ ok: true, intent: "createCode", message: "telegramPage.code.created", code: { deepLink: null, botUsername: null } });
    const code = r.ok ? r.code! : null;
    expect(code?.code).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const ttl = code!.expiresAt.getTime() - before;
    expect(ttl).toBeGreaterThan(9 * 60_000);
    expect(ttl).toBeLessThanOrEqual(10 * 60_000 + 5_000);
    const rows = await env.handle.db.select().from(messengerLinkCodes);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.codeSha256).toBe(sha256Hex(code!.code));
    expect(JSON.stringify(rows)).not.toContain(code!.code);
    expect(JSON.stringify(await load())).not.toContain(code!.code);

    // Бот підключено → посилання t.me з кодом (T110–T112). Справжнім ботом у демо керують лише з паролем демо (A1).
    setEnv({ TELEGRAM_BOT_TOKEN: TOKEN, ...DEMO_WITH_PASSWORD });
    fakeTelegramFetch();
    expect((await act({ intent: "connect" }, DEMO_HTTPS_URL)).ok).toBe(true);
    const second = await act({ intent: "createCode" });
    const c2 = second.ok ? second.code! : null;
    expect(c2?.deepLink).toBe(`https://t.me/OneTunneTestBot?start=${c2?.code}`);
    expect(c2?.botUsername).toBe("OneTunneTestBot");
    // Новий код відкликав попередній.
    const all = await env.handle.db.select().from(messengerLinkCodes);
    expect(all.filter((x) => x.revokedAt === null && x.usedAt === null)).toHaveLength(1);
  });

  it("staff: allowed by default; refused (and the page explains why) when the owner turns staff off; bot turned off → refused for everyone", async () => {
    as(DEMO_STAFF);
    expect((await act({ intent: "createCode" })).ok).toBe(true);

    as(DEMO_OWNER);
    const { policyVersion } = await load();
    expect((await act({ intent: "savePolicy", expectedVersion: String(policyVersion), enabled: "on", personalData: "on_request" })).ok).toBe(true);
    for (const actor of [DEMO_STAFF, FORGED_STAFF]) {
      as(actor);
      expect((await load()).linkingBlock, actor.id).toBe("staff_not_allowed");
      expect(await act({ intent: "createCode" }), actor.id).toMatchObject({ ok: false, error: "telegramPage.my.blocked.staff_not_allowed" });
    }
    as(DEMO_OWNER);
    expect((await act({ intent: "createCode" })).ok).toBe(true);
    const { policyVersion: v2 } = await load();
    expect((await act({ intent: "savePolicy", expectedVersion: String(v2), personalData: "on_request", allowStaff: "on" })).ok).toBe(true);
    expect((await load()).linkingBlock).toBe("bot_disabled");
    expect(await act({ intent: "createCode" })).toMatchObject({ ok: false, error: "telegramPage.my.blocked.bot_disabled" });
  });
});

describe("linked accounts and unlinking", () => {
  it("owner lists links with role, label, dates and status; disables and enables; staff sees only their own link", async () => {
    const deps = makeDeps(env, { mode: "demo", transport: new RecordingTransport() });
    const ownerLink = await linkChat(deps, DEMO_OWNER, "800000001");
    const staffLink = await linkChat(deps, DEMO_STAFF, "800000002", { externalId: "800000002", label: "@fictional_staff", languageCode: "en" });

    as(DEMO_OWNER);
    const owner = await load();
    expect(owner.links.map((l) => [l.role, l.label, l.status, l.me])).toEqual(
      expect.arrayContaining([
        ["owner", "@fictional_user", "active", true],
        ["staff", "@fictional_staff", "active", false],
      ]),
    );
    expect(owner.myLink).toMatchObject({ id: ownerLink, status: "active" });
    expect(JSON.stringify(owner)).not.toContain("800000002"); // адреса чату — ніколи

    as(DEMO_STAFF);
    const staff = await load();
    expect(staff.links).toEqual([]);
    expect(staff.myLink).toMatchObject({ id: staffLink, status: "active", label: "@fictional_staff" });
    // Працівник не може вимкнути чужу (і свою) прив'язку.
    expect(await act({ intent: "disableLink", linkId: ownerLink })).toMatchObject({ ok: false, error: "error.forbidden" });
    as(FORGED_STAFF);
    expect(await act({ intent: "disableLink", linkId: ownerLink })).toMatchObject({ ok: false, error: "error.forbidden" });

    as(DEMO_OWNER);
    expect(await act({ intent: "disableLink", linkId: staffLink })).toMatchObject({ ok: true, message: "telegramPage.links.disabledDone" });
    expect((await load()).links.find((l) => l.id === staffLink)?.status).toBe("disabled");
    as(DEMO_STAFF);
    const disabled = await load();
    expect(disabled.myLink?.status).toBe("disabled");
    expect(disabled.linkingBlock).toBe("link_disabled");
    expect(disabled.notifications).toBeNull();
    expect(await act({ intent: "createCode" })).toMatchObject({ ok: false, error: "telegramPage.my.blocked.link_disabled" });
    // Вимкнену власником прив'язку сам користувач не відв'яже (обхід вимкнення).
    expect(await act({ intent: "unlink", linkId: staffLink })).toMatchObject({ ok: false, error: "telegramPage.error.linkNotFound" });

    as(DEMO_OWNER);
    expect(await act({ intent: "enableLink", linkId: staffLink })).toMatchObject({ ok: true, message: "telegramPage.links.enabledDone" });
    expect(await act({ intent: "enableLink", linkId: staffLink })).toMatchObject({ ok: false, error: "telegramPage.error.linkNotFound" });
    expect(await act({ intent: "disableLink", linkId: "not-a-uuid" })).toMatchObject({ ok: false, error: "telegramPage.error.linkNotFound" });
  });

  it("E22: the owner cannot turn off their own access (server refuses; the row is marked «you»); a disabled own link can be turned on again", async () => {
    const deps = makeDeps(env, { mode: "demo", transport: new RecordingTransport() });
    const ownerLink = await linkChat(deps, DEMO_OWNER, "800000051");
    const staffLink = await linkChat(deps, DEMO_STAFF, "800000052");
    as(DEMO_OWNER);
    expect(await act({ intent: "disableLink", linkId: ownerLink })).toMatchObject({ ok: false, intent: "disableLink", error: "telegramPage.links.ownDisableRefused" });
    const [row] = await env.handle.db.select().from(messengerLinks).where(eq(messengerLinks.id, ownerLink));
    expect(row?.status).toBe("active");
    expect((await load()).links.find((l) => l.id === ownerLink)).toMatchObject({ me: true, status: "active" });
    // Чужий рядок — як і раніше.
    expect(await act({ intent: "disableLink", linkId: staffLink })).toMatchObject({ ok: true, message: "telegramPage.links.disabledDone" });

    // Власну прив'язку вимкнуло щось інше (інший власник / сервіс) — сторінка дає «Увімкнути».
    await env.handle.db.update(messengerLinks).set({ status: "disabled", disabledAt: new Date() }).where(eq(messengerLinks.id, ownerLink));
    expect((await load()).links.find((l) => l.id === ownerLink)).toMatchObject({ me: true, status: "disabled" });
    expect(await act({ intent: "enableLink", linkId: ownerLink })).toMatchObject({ ok: true, message: "telegramPage.links.enabledDone" });
    expect((await load()).myLink).toMatchObject({ id: ownerLink, status: "active" });
  });

  it("«Unlink» removes only the actor's own active link", async () => {
    const deps = makeDeps(env, { mode: "demo", transport: new RecordingTransport() });
    const ownerLink = await linkChat(deps, DEMO_OWNER, "800000011");
    const staffLink = await linkChat(deps, DEMO_STAFF, "800000012");
    as(DEMO_STAFF);
    expect(await act({ intent: "unlink", linkId: ownerLink })).toMatchObject({ ok: false, error: "telegramPage.error.linkNotFound" });
    expect(await act({ intent: "unlink", linkId: staffLink })).toMatchObject({ ok: true, message: "telegramPage.my.unlinked" });
    const [row] = await env.handle.db.select().from(messengerLinks).where(eq(messengerLinks.id, staffLink));
    expect(row?.status).toBe("unlinked");
    expect((await load()).myLink).toBeNull();
    const [owner] = await env.handle.db.select().from(messengerLinks).where(eq(messengerLinks.id, ownerLink));
    expect(owner?.status).toBe("active");
  });
});

describe("my notifications", () => {
  it("owner: every type + report time and day; saving stores exactly the form (unchecked = off) with the link version", async () => {
    const deps = makeDeps(env, { mode: "demo", transport: new RecordingTransport() });
    await linkChat(deps, DEMO_OWNER, "800000021");
    as(DEMO_OWNER);
    const data = await load();
    const n = data.notifications!;
    expect(n.types.map((x) => x.type)).toEqual([...NOTIFICATION_TYPES]);
    // Власнику типово все, крім карток комплектації (їх отримують працівники складу) і затримок (власнику — зведення
    // проблем problem_alert з його порогами).
    expect(n.types.filter((x) => !x.enabled).map((x) => x.type).sort()).toEqual(["delivery_delay", "picking_card"]);
    expect(n.report).toEqual({ time: "21:00", day: "today" });

    const fields: Record<string, string> = { intent: "savePrefs", linkId: n.linkId, expectedVersion: String(n.version), dailyReportTime: "08:30", dailyReportDay: "yesterday" };
    for (const type of NOTIFICATION_TYPES) if (type !== "new_order" && type !== "low_stock") fields[`notify.${type}`] = "on";
    expect(await act(fields)).toMatchObject({ ok: true, message: "telegramPage.notify.saved" });
    const after = (await load()).notifications!;
    expect(after.types.filter((x) => !x.enabled).map((x) => x.type)).toEqual(["new_order", "low_stock"]);
    expect(after.report).toEqual({ time: "08:30", day: "yesterday" });
    expect(after.version).toBe(n.version + 1);

    // Стара версія — конфлікт; недійсний час — помилка поля.
    expect(await act(fields)).toMatchObject({ ok: false, error: "error.conflict" });
    const bad = await act({ ...fields, expectedVersion: String(after.version), dailyReportTime: "25:00" });
    expect(bad).toMatchObject({ ok: false, error: "error.validation" });
    expect(bad.ok ? {} : bad.fieldErrors).toHaveProperty("dailyReportTime");
  });

  it("staff (and a forged staff actor) see no owner-only types; posting them or a report time changes nothing", async () => {
    const deps = makeDeps(env, { mode: "demo", transport: new RecordingTransport() });
    const staffLink = await linkChat(deps, DEMO_STAFF, "800000031");
    as(DEMO_STAFF);
    const n = (await load()).notifications!;
    const types = n.types.map((x) => x.type);
    expect(types).not.toEqual(expect.arrayContaining(["refund"]));
    for (const ownerOnly of ["refund", "daily_finance_report", "system_error", "problem_alert", "daily_ops_report"]) expect(types).not.toContain(ownerOnly);
    expect(types).toEqual(["new_order", "address_problem", "waybill_error", "delivery_delay", "parcel_returned", "low_stock", "production_ready", "picking_card"]);
    expect(n.report).toBeNull();
    as(FORGED_STAFF);
    expect((await load()).notifications?.types.map((x) => x.type)).toEqual(types);

    as(DEMO_STAFF);
    const r = await act({
      intent: "savePrefs",
      linkId: staffLink,
      expectedVersion: String(n.version),
      "notify.refund": "on",
      "notify.new_order": "on",
      dailyReportTime: "03:00",
    });
    expect(r.ok).toBe(true);
    const [row] = await env.handle.db.select().from(messengerLinks).where(eq(messengerLinks.id, staffLink));
    const prefs = row!.notificationPrefs as Record<string, boolean>;
    expect(prefs.refund).toBeUndefined();
    expect(prefs.new_order).toBe(true);
    expect(prefs.low_stock).toBe(false);
    expect(row!.dailyReportTime).toBe("21:00");
  });

  it("someone else's link → not found (the owner cannot edit staff notifications from the page)", async () => {
    const deps = makeDeps(env, { mode: "demo", transport: new RecordingTransport() });
    const staffLink = await linkChat(deps, DEMO_STAFF, "800000041");
    as(DEMO_OWNER);
    const [row] = await env.handle.db.select().from(messengerLinks).where(eq(messengerLinks.id, staffLink));
    expect(await act({ intent: "savePrefs", linkId: staffLink, expectedVersion: String(row!.version), "notify.new_order": "on" })).toMatchObject({
      ok: false,
      error: "telegramPage.error.linkNotFound",
    });
  });
});
