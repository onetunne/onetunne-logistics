/**
 * Етап 8 (S8-3A): фонові завдання сповіщень (робочий режим; docs/stage8-design.md §10) — PGlite (і PostgreSQL з
 * TEST_DATABASE_URL). messenger.notify — ланцюжок кожні 2 хв (СПЕРШУ планує наступний запуск), прохід джерел, за наявності
 * рядків pending — завдання відправника на «зараз»; messenger.outbox — відправник, поки є рядки pending — наступний
 * прохід через 30 с, порожня черга — без планування; ensureOutboxJob лише переносить очікуване завдання раніше;
 * реєстр обробника черги містить обидва завдання; без транспорту рядки підключеного бота — failed «transport_unavailable»,
 * бот не підключений — skipped «bot_disconnected» (огляд E2).
 * Дані вигадані; Telegram не викликається.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { jobs, messengerChannelState, messengerLinks, messengerOutbox, messengerSimMessages } from "~/db/schema";
import { DICTIONARIES } from "~/i18n";
import type { JobRow } from "~/modules/jobs/queue.server";
import {
  createMessengerJobHandlers,
  ensureOutboxJob,
  MESSENGER_JOB,
  MESSENGER_NOTIFY_INTERVAL_MS,
  MESSENGER_OUTBOX_INTERVAL_MS,
  scheduleMessengerNotify,
} from "~/modules/messenger/jobs.server";
import { createSyncHandlers } from "~/modules/shopify-sync/handlers.server";
import { createTestEnv, OWNER, type TestEnv } from "../../helpers";
import { OWNER_IDS } from "../core/helpers";

const SEC = 1000;
const job = { payload: {} } as unknown as JobRow;

describe("notification jobs", () => {
  let env: TestEnv;
  let simLink = "";
  let tgLink = "";

  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
    const [a] = await env.handle.db
      .insert(messengerLinks)
      .values({ channel: "telegram", actorId: "demo-owner", actorRole: "owner", address: "sim-jobs-owner-1" })
      .returning();
    simLink = a!.id;
    const [b] = await env.handle.db
      .insert(messengerLinks)
      .values({ channel: "telegram", actorId: "shopify:9100000001", actorRole: "owner", address: "700400001" })
      .returning();
    tgLink = b!.id;
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(async () => {
    await env.handle.db.delete(jobs);
    await env.handle.db.delete(messengerOutbox);
  });

  const queued = (type: string) => env.handle.db.select().from(jobs).where(and(eq(jobs.type, type), eq(jobs.status, "queued")));
  const queue = (linkId: string, nextAttemptAt: Date) =>
    env.handle.db.insert(messengerOutbox).values({
      channel: "telegram",
      linkId,
      kind: "link_event",
      dedupeKey: `link:${crypto.randomUUID()}`,
      payload: { linkId: simLink, role: "staff", event: "linked" },
      status: "pending",
      nextAttemptAt,
    });
  const demoHandlers = () => createMessengerJobHandlers({ db: env.handle.db, baseCtx: () => env.ctx(OWNER), transport: () => null, ownerIds: () => OWNER_IDS });

  it("messenger.notify: one queued job (dedupe); the handler schedules its next run FIRST (+2 min), then a pass; pending rows → the sender now", async () => {
    const now = new Date();
    expect(await scheduleMessengerNotify(env.handle.db, { now, delayMs: SEC })).toBe(true);
    expect(await scheduleMessengerNotify(env.handle.db, { now })).toBe(false);
    const [first] = await queued(MESSENGER_JOB.notify);
    expect(first).toMatchObject({ dedupeKey: "messenger.notify", maxAttempts: 3 });
    expect(first!.runAt.getTime()).toBe(now.getTime() + SEC);

    await env.handle.db.delete(jobs);
    await queue(simLink, new Date(Date.now() - SEC));
    const started = Date.now();
    await demoHandlers()[MESSENGER_JOB.notify]!.run(job);
    const [next] = await queued(MESSENGER_JOB.notify);
    expect(next!.runAt.getTime()).toBeGreaterThanOrEqual(started + MESSENGER_NOTIFY_INTERVAL_MS);
    const [outbox] = await queued(MESSENGER_JOB.outbox);
    expect(outbox).toMatchObject({ dedupeKey: "messenger.outbox", maxAttempts: 3 });
    expect(outbox!.runAt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("messenger.outbox: sends due rows (simulator in demo) and stays idle when the queue is empty; rows still pending → next pass in 30 s", async () => {
    await queue(simLink, new Date(Date.now() - SEC));
    await demoHandlers()[MESSENGER_JOB.outbox]!.run(job);
    expect((await env.handle.db.select().from(messengerOutbox)).map((r) => r.status)).toEqual(["sent"]);
    expect((await env.handle.db.select().from(messengerSimMessages).where(eq(messengerSimMessages.address, "sim-jobs-owner-1"))).length).toBe(1);
    expect(await queued(MESSENGER_JOB.outbox)).toHaveLength(0);

    await queue(simLink, new Date(Date.now() + 60 * 60 * SEC));
    const before = Date.now();
    await demoHandlers()[MESSENGER_JOB.outbox]!.run(job);
    const [chained] = await queued(MESSENGER_JOB.outbox);
    expect(chained!.runAt.getTime()).toBeGreaterThanOrEqual(before + MESSENGER_OUTBOX_INTERVAL_MS);
    expect(chained!.runAt.getTime()).toBeLessThan(before + 2 * MESSENGER_OUTBOX_INTERVAL_MS);
  });

  it("ensureOutboxJob: a queued later sender job is pulled earlier, never pushed later", async () => {
    const db = env.handle.db;
    const later = new Date(Date.now() + 10 * 60 * SEC);
    await ensureOutboxJob(db, later);
    const soon = new Date(Date.now() + 5 * SEC);
    await ensureOutboxJob(db, soon);
    let rows = await queued(MESSENGER_JOB.outbox);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.runAt.getTime()).toBe(soon.getTime());
    await ensureOutboxJob(db, later);
    rows = await queued(MESSENGER_JOB.outbox);
    expect(rows[0]!.runAt.getTime()).toBe(soon.getTime());
  });

  it("production without TELEGRAM_BOT_TOKEN (no transport): rows of a connected bot fail «transport_unavailable», of a never-connected bot — skipped «bot_disconnected»; simulator rows are never sent in production", async () => {
    const handlers = createMessengerJobHandlers({
      db: env.handle.db,
      baseCtx: () => ({ ...env.ctx(OWNER), mode: "production" }),
      transport: () => null,
      ownerIds: () => OWNER_IDS,
    });
    const byLink = async () => new Map((await env.handle.db.select().from(messengerOutbox)).map((r) => [r.linkId, r]));

    // Бот не підключений (стану немає): рядок Telegram пропущено, транспорт не потрібен.
    await queue(tgLink, new Date(Date.now() - SEC));
    await handlers[MESSENGER_JOB.outbox]!.run(job);
    expect((await byLink()).get(tgLink)).toMatchObject({ status: "skipped", errorCode: "bot_disconnected" });

    // Бот підключений, а токен потім прибрали: рядок — failed «transport_unavailable».
    await env.handle.db.delete(messengerOutbox);
    await env.handle.db
      .insert(messengerChannelState)
      .values({ channel: "telegram", botUsername: "OneTunneTestBot", webhookUrl: "https://ot-test.example.invalid/telegram/webhook", connectedAt: new Date(), connectedBy: OWNER.id })
      .onConflictDoNothing();
    await queue(tgLink, new Date(Date.now() - SEC));
    await queue(simLink, new Date(Date.now() - SEC));
    await handlers[MESSENGER_JOB.outbox]!.run(job);
    const rows = await byLink();
    expect(rows.get(tgLink)).toMatchObject({ status: "failed", errorCode: "transport_unavailable" });
    // Демо-актор у робочому режимі не відновлюється — рядок пропущено.
    expect(rows.get(simLink)).toMatchObject({ status: "skipped", errorCode: "actor_inactive" });
    await env.handle.db.delete(messengerChannelState);
  });

  it("the worker registry includes messenger.notify and messenger.outbox; their names on «Shopify sync» are labelled in uk and en", () => {
    const handlers = createSyncHandlers({ db: env.handle.db, serviceContext: () => env.ctx(OWNER), admin: async () => ({}) as never });
    expect(Object.keys(handlers)).toEqual(expect.arrayContaining(["messenger.notify", "messenger.outbox"]));
    for (const key of ["notify", "outbox"]) {
      const uk = DICTIONARIES.uk[`shopify.jobs.type.messenger.${key}`];
      const en = DICTIONARIES.en[`shopify.jobs.type.messenger.${key}`];
      expect(uk && en && uk !== en, key).toBe(true);
    }
  });
});
