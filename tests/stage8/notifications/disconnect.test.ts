/**
 * Етап 8, фінальний огляд — E2: «Відключити» на сторінці «Telegram» ЗУПИНЯЄ сповіщення в Telegram. Доставність адреси
 * Telegram = токен (транспорт) І підключений бот (messenger_channel_state — telegramStatus(ctx).connected). PGlite і
 * PostgreSQL (TEST_DATABASE_URL). Дані вигадані; справжній Telegram не викликається (транспорт — запис у пам'ять або
 * підроблений клієнт Bot API; глобальний fetch — заглушка, що падає).
 *
 * Перевіряється (робочий режим — завдання messenger.notify / messenger.outbox; демо — прохід і «насос»):
 *  - підключений бот: подія → черга → надіслано;
 *  - після «Відключити»: нових рядків для Telegram немає, курсори переводяться на «зараз» (події цього періоду не
 *    надходять і після повторного підключення), рядки, що вже чекали, — skipped «bot_disconnected» (транспорт не
 *    викликається);
 *  - симулятор демо від підключення не залежить; справжній чат у демо (токен на демо-сервісі) — лише з підключеним ботом.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { jobs, messengerChannelState, messengerCursors, messengerLinks, messengerOutbox } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { resetEnvCache } from "~/lib/env.server";
import type { JobRow } from "~/modules/jobs/queue.server";
import { createMessengerJobHandlers, MESSENGER_JOB } from "~/modules/messenger/jobs.server";
import { runNotifyPass } from "~/modules/messenger/notifications/notify.server";
import { notifyPumpStep } from "~/modules/messenger/notifications/pump.server";
import { readCursor } from "~/modules/messenger/notifications/sources.server";
import { disconnectTelegramBot, telegramStatus } from "~/modules/telegram/setup.server";
import { TelegramTransport } from "~/modules/telegram/transport.server";
import type { ServiceContext } from "~/server/types";
import { createTestEnv, OWNER, type TestEnv } from "../../helpers";
import { OWNER_IDS, RecordingTransport } from "../core/helpers";
import { fakeClient, forbidRealFetch, TOKEN } from "../telegram/helpers";
import { insertOrder, outbox, sentHtml } from "./helpers";

const job = { payload: {} } as unknown as JobRow;
const TG_OWNER_CHAT = "700500001";
const TG_DEMO_STAFF_CHAT = "700500002";
const SIM_DEMO_OWNER_CHAT = "sim-e2-owner-1";
const LONG_AGO = new Date("2020-01-01T00:00:00Z");

describe("E2: «Відключити» stops Telegram notifications", () => {
  let env: TestEnv;
  let tgOwnerLink = "";
  let tgDemoStaffLink = "";
  let simDemoOwnerLink = "";
  const savedToken = process.env.TELEGRAM_BOT_TOKEN;

  beforeAll(async () => {
    forbidRealFetch();
    env = await createTestEnv({ seed: false });
    const insert = async (actorId: string, actorRole: "owner" | "staff", address: string) => {
      const [row] = await env.handle.db.insert(messengerLinks).values({ channel: "telegram", actorId, actorRole, address, linkedAt: LONG_AGO }).returning();
      return row!.id;
    };
    tgOwnerLink = await insert("shopify:9100000001", "owner", TG_OWNER_CHAT);
    tgDemoStaffLink = await insert("demo-staff", "staff", TG_DEMO_STAFF_CHAT);
    simDemoOwnerLink = await insert("demo-owner", "owner", SIM_DEMO_OWNER_CHAT);
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(async () => {
    await env.handle.db.delete(messengerOutbox);
    await env.handle.db.delete(messengerCursors);
    await env.handle.db.delete(jobs);
  });
  afterEach(() => {
    if (savedToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = savedToken;
    resetEnvCache();
  });

  const productionCtx = (): ServiceContext => ({ ...env.ctx(OWNER), mode: "production" });
  const demoCtx = (now: Date): ServiceContext => ({ ...env.ctx(SYSTEM_ACTOR), mode: "demo", now: () => now });

  /** Стан «бот підключено» — так, як його лишає connectTelegramBot (ім'я бота, адреса вебхука, хто й коли). */
  async function markConnected(): Promise<void> {
    const now = new Date();
    const values = { botUsername: "OneTunneTestBot", webhookUrl: "https://ot-test.example.invalid/telegram/webhook", connectedAt: now, connectedBy: OWNER.id, lastErrorCode: null };
    await env.handle.db
      .insert(messengerChannelState)
      .values({ channel: "telegram", ...values })
      .onConflictDoUpdate({ target: messengerChannelState.channel, set: values });
    expect((await telegramStatus(productionCtx())).connected).toBe(true);
  }

  /** Справжнє «Відключити» сторінки (без токена — лише стан і журнал аудиту, без мережі). */
  async function disconnect(): Promise<void> {
    await disconnectTelegramBot(productionCtx(), { token: null });
    expect((await telegramStatus(productionCtx())).connected).toBe(false);
  }

  const keysFor = async (linkId: string) => (await outbox(env, { linkId, kind: "new_order" })).map((r) => r.dedupeKey);

  it("production: connected → notified; after «Відключити» nothing new is queued, waiting rows are skipped «bot_disconnected» (transport untouched), events of that period never arrive after reconnecting", async () => {
    const transport = new RecordingTransport();
    const handlers = createMessengerJobHandlers({ db: env.handle.db, baseCtx: productionCtx, transport: () => transport, ownerIds: () => OWNER_IDS });
    const notify = () => handlers[MESSENGER_JOB.notify]!.run(job);
    const send = () => handlers[MESSENGER_JOB.outbox]!.run(job);

    await markConnected();
    await notify(); // перший прохід — лише курсори
    const a = await insertOrder(env, { createdAt: new Date() });
    await notify();
    expect(await keysFor(tgOwnerLink)).toEqual([`new_order:${a.id}`]);
    await send();
    expect(sentHtml(transport, TG_OWNER_CHAT).join("\n")).toContain(a.number);

    // Подія стала в чергу, але ще не надіслана — і власник натиснув «Відключити».
    const b = await insertOrder(env, { createdAt: new Date() });
    await notify();
    expect(await keysFor(tgOwnerLink)).toContain(`new_order:${b.id}`);
    await disconnect();
    transport.reset();
    await send();
    expect(transport.deliveries).toHaveLength(0);
    const [waiting] = await env.handle.db.select().from(messengerOutbox).where(and(eq(messengerOutbox.linkId, tgOwnerLink), eq(messengerOutbox.dedupeKey, `new_order:${b.id}`)));
    expect(waiting).toMatchObject({ status: "skipped", errorCode: "bot_disconnected" });

    // Відключено: нова подія не стає в чергу, курсор — «зараз».
    const cAt = new Date();
    const c = await insertOrder(env, { createdAt: cAt });
    await notify();
    expect(await keysFor(tgOwnerLink)).not.toContain(`new_order:${c.id}`);
    expect((await readCursor(env.handle.db, "orders"))!.getTime()).toBeGreaterThanOrEqual(cAt.getTime());
    // Подія між останнім проходом «відключено» і повторним підключенням (курсор її ще не минув).
    await new Promise((r) => setTimeout(r, 5));
    const e = await insertOrder(env, { createdAt: new Date() });
    await new Promise((r) => setTimeout(r, 5));

    // Повторне підключення: події періоду відключення не надходять; нова — так.
    await markConnected();
    await notify();
    expect(await keysFor(tgOwnerLink)).not.toContain(`new_order:${c.id}`);
    expect(await keysFor(tgOwnerLink)).not.toContain(`new_order:${e.id}`);
    await new Promise((r) => setTimeout(r, 5));
    const d = await insertOrder(env, { createdAt: new Date() });
    await notify();
    expect(await keysFor(tgOwnerLink)).toContain(`new_order:${d.id}`);
    await send();
    const html = sentHtml(transport, TG_OWNER_CHAT).join("\n");
    expect(html).toContain(d.number);
    for (const missed of [b, c, e]) expect(html).not.toContain(missed.number);
  });

  it("production: token present but the bot was never connected → nothing is queued for Telegram", async () => {
    await disconnect();
    const transport = new RecordingTransport();
    const handlers = createMessengerJobHandlers({ db: env.handle.db, baseCtx: productionCtx, transport: () => transport, ownerIds: () => OWNER_IDS });
    await handlers[MESSENGER_JOB.notify]!.run(job);
    const o = await insertOrder(env, { createdAt: new Date() });
    await handlers[MESSENGER_JOB.notify]!.run(job);
    expect(await keysFor(tgOwnerLink)).not.toContain(`new_order:${o.id}`);
    expect(await outbox(env)).toHaveLength(0);
  });

  it("demo with a bot token: the simulator chat is notified whether or not the bot is connected; a real Telegram chat only while it is connected (and nothing from before the connection, although the simulator keeps the source scanned)", async () => {
    process.env.TELEGRAM_BOT_TOKEN = TOKEN;
    resetEnvCache();
    await disconnect();
    const t0 = new Date(Date.now() - 60_000);
    const pass = (now: Date) => runNotifyPass({ ctx: demoCtx(now), ownerIds: OWNER_IDS, now, dailyReports: false });
    await pass(t0);
    const first = await insertOrder(env, { createdAt: new Date(t0.getTime() + 1_000) });
    await pass(new Date(t0.getTime() + 2_000));
    // (Замовлення попередніх тестів цього файлу теж у вікні — чат симулятора їх отримує, справжній чат — ні.)
    expect(await keysFor(simDemoOwnerLink)).toContain(`new_order:${first.id}`);
    expect(await keysFor(tgDemoStaffLink)).toEqual([]);

    await markConnected();
    const connectedAt = Date.now();
    const second = await insertOrder(env, { createdAt: new Date(connectedAt + 1_000) });
    // Прохід перечитує 10 хв перекриття (джерело сканується заради чату симулятора) — first теж у вибірці.
    await pass(new Date(connectedAt + 2_000));
    expect(await keysFor(simDemoOwnerLink)).toContain(`new_order:${second.id}`);
    expect(await keysFor(tgDemoStaffLink)).toEqual([`new_order:${second.id}`]);
  });

  it("demo pump: rows of a real Telegram chat are skipped «bot_disconnected» while the bot is disconnected (no Bot API call); simulator rows are sent", async () => {
    process.env.TELEGRAM_BOT_TOKEN = TOKEN;
    resetEnvCache();
    await disconnect();
    const now = new Date();
    const fake = fakeClient();
    const queue = (linkId: string, n: number) =>
      env.handle.db.insert(messengerOutbox).values({
        channel: "telegram",
        linkId,
        kind: "new_order",
        dedupeKey: `new_order:${crypto.randomUUID()}`,
        payload: { orderId: crypto.randomUUID(), orderNumber: `#E2-${n}`, country: "DE", items: 1, test: false },
        status: "pending",
        nextAttemptAt: new Date(now.getTime() - 1_000),
        createdAt: new Date(now.getTime() - 1_000),
      });
    await queue(tgDemoStaffLink, 1);
    await queue(simDemoOwnerLink, 2);
    // Прохід джерел не потрібен: курсор «щойно сканували» (насос — лише відправник).
    await env.handle.db.insert(messengerCursors).values({ source: "orders", cursorAt: now, updatedAt: now });
    const deps = { ctx: demoCtx(now), transport: new TelegramTransport(fake.client), ownerIds: OWNER_IDS };
    await notifyPumpStep(deps);
    const rows = new Map((await outbox(env)).map((r) => [r.linkId, r]));
    expect(rows.get(tgDemoStaffLink)).toMatchObject({ status: "skipped", errorCode: "bot_disconnected" });
    expect(rows.get(simDemoOwnerLink)).toMatchObject({ status: "sent" });
    expect(fake.calls).toHaveLength(0);

    // Підключено: рядок справжнього чату йде через транспорт Telegram (тут — підроблений клієнт).
    await markConnected();
    await queue(tgDemoStaffLink, 3);
    await notifyPumpStep({ ...deps, ctx: demoCtx(new Date()) });
    expect(fake.calls.map((c) => c.method)).toEqual(["sendMessage"]);
    expect(JSON.stringify(fake.calls[0]!.params)).toContain("#E2-3");
  });
});
