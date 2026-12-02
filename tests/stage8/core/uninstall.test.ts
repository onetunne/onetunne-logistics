/**
 * Етап 8, фінальний огляд (A3): після Shopify app/uninstalled Telegram-бот більше не обслуговує прив'язані чати —
 * telegram.enabled = false (через сервіс налаштувань, SYSTEM_ACTOR), рядок аудиту без персональних даних, ідемпотентно.
 * PGlite (PostgreSQL — з TEST_DATABASE_URL), робочий режим ядра з вигаданими користувачами Shopify; маршрут
 * webhooks.app.uninstalled — з підробленою бібліотекою Shopify (HMAC перевіряє вона) і тестовою базою замість робочої.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionFunctionArgs } from "react-router";
import { auditLog, settings, webhookEvents } from "~/db/schema";
import { processInbound, type CoreDeps } from "~/modules/messenger/core.server";
import { BOT_DISABLED_ON_UNINSTALL_AUDIT, disableBotOnUninstall, loadBotPolicy } from "~/modules/messenger/policy.server";
import { getSetting } from "~/modules/settings/settings.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import {
  OWNER_IDS,
  OWNER_SUB,
  RecordingTransport,
  SHOP_OWNER,
  SHOP_STAFF,
  STAFF_SUB,
  addStaff,
  clock,
  envelope,
  ev,
  joined,
  linkChat,
  makeDeps,
  setPolicy,
} from "./helpers";

const h = vi.hoisted(() => ({
  env: {} as Record<string, unknown>,
  db: null as unknown,
  webhook: { shop: "fictional-shop.myshopify.com", topic: "APP_UNINSTALLED", webhookId: "wh-uninstall-1" },
}));

vi.mock("~/lib/env.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/env.server")>()),
  getEnv: () => h.env,
}));
vi.mock("~/shopify.server", () => ({
  getShopify: async () => ({ authenticate: { webhook: async () => ({ ...h.webhook }) } }),
}));
vi.mock("~/server/production-runtime.server", () => ({
  getProductionRuntime: async () => ({ handle: { db: h.db } }),
}));

const P = "700006001"; // власник (робочий режим)
const PS = "700006002"; // працівник (робочий режим)

describe("Shopify app/uninstalled turns the Telegram bot off (A3)", () => {
  let env: TestEnv;
  let prod: CoreDeps;
  const time = clock();
  beforeEach(() => time.advance(61 * 60 * 1000)); // після години — нове сповіщення «вимкнено»

  beforeAll(async () => {
    env = await createTestEnv();
    h.db = env.handle.db;
    h.env = { NODE_ENV: "test", DEMO_MODE: false, shopifyConfigured: true, ownerShopifyUserIds: OWNER_IDS };
    prod = makeDeps(env, { mode: "production", transport: new RecordingTransport(), now: time.now, ownerIds: OWNER_IDS });
    await addStaff(env, STAFF_SUB);
    await linkChat(prod, SHOP_OWNER, P);
    await linkChat(prod, SHOP_STAFF, PS);
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });

  const telegramVersion = async () => (await env.handle.db.select({ v: settings.version }).from(settings).where(eq(settings.key, "telegram")))[0]?.v ?? 0;
  const disabledAudits = () => env.handle.db.select().from(auditLog).where(eq(auditLog.action, BOT_DISABLED_ON_UNINSTALL_AUDIT));

  it("disableBotOnUninstall: enabled → false, the other rules kept; one version + audit without personal data; idempotent", async () => {
    await setPolicy(env, { enabled: true, personalData: "off", allowStaff: false });
    const before = await telegramVersion();
    expect(await disableBotOnUninstall(env.handle.db)).toBe(true);
    expect(await getSetting(env.handle.db, "telegram")).toEqual({ enabled: false, personalData: "off", allowStaff: false });
    expect(await telegramVersion()).toBe(before + 1);
    const audits = await disabledAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorType: "system", actorId: "system", entityType: "settings", entityId: "telegram", details: { reason: "app_uninstalled", version: before + 1 } });
    const [update] = await env.handle.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "settings.update"), eq(auditLog.entityId, "telegram"), eq(auditLog.actorId, "system")));
    expect(update?.details).toEqual({ version: before + 1 });
    const dump = JSON.stringify(audits);
    for (const v of [P, PS, OWNER_SUB, STAFF_SUB, "fictional_user", "fictional-shop"]) expect(dump).not.toContain(v);
    // Повторно — нічого (версія й аудит ті самі).
    expect(await disableBotOnUninstall(env.handle.db)).toBe(false);
    expect(await telegramVersion()).toBe(before + 1);
    expect(await disabledAudits()).toHaveLength(1);
    await env.handle.db.delete(auditLog).where(eq(auditLog.action, BOT_DISABLED_ON_UNINSTALL_AUDIT));
  });

  it("the uninstall webhook turns the bot off: linked owner and staff chats are no longer served; a redelivery changes nothing; the owner re-enables it", async () => {
    await setPolicy(env, { enabled: true, personalData: "on_request", allowStaff: true });
    // До видалення: працівник бачить замовлення, власник — картку замовлення.
    expect((await processInbound(prod, envelope(PS, ev.command("orders")))).outcome).toBe("ok");
    expect((await processInbound(prod, envelope(P, ev.text("1001")))).outcome).toBe("ok");

    const route = await import("~/routes/webhooks.app.uninstalled");
    const call = () => route.action({ request: new Request("https://app.example/webhooks/app/uninstalled", { method: "POST" }), params: {}, context: {} } as unknown as ActionFunctionArgs);
    const res = await call();
    expect(res.status).toBe(200);
    expect((await loadBotPolicy(env.handle.db)).enabled).toBe(false);
    expect(await disabledAudits()).toHaveLength(1);
    const [event] = await env.handle.db.select().from(webhookEvents).where(eq(webhookEvents.webhookId, h.webhook.webhookId));
    expect(event?.status).toBe("processed");

    // Після видалення: «Бот вимкнено власником.» — ні замовлень, ні картки, ні даних доставки.
    for (const [chat, e] of [[PS, ev.command("orders")], [P, ev.text("1001")]] as const) {
      const r = await processInbound(prod, envelope(chat, e));
      expect(r.outcome).toBe("refused");
      expect(joined(r.actions)).toBe("Бот вимкнено власником.");
    }

    // Повторна доставка того самого вебхука — нічого; інша доставка (новий id) — бот уже вимкнено, нового запису немає.
    const version = await telegramVersion();
    expect((await call()).status).toBe(200);
    h.webhook = { ...h.webhook, webhookId: "wh-uninstall-2" };
    expect((await call()).status).toBe(200);
    expect(await telegramVersion()).toBe(version);
    expect(await disabledAudits()).toHaveLength(1);

    // Після повторного встановлення власник вмикає бота на сторінці «Telegram» — чати знову обслуговуються.
    await setPolicy(env, { enabled: true });
    expect((await processInbound(prod, envelope(PS, ev.command("orders")))).outcome).toBe("ok");
  });
});
