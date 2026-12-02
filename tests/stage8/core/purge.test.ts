/**
 * Етап 8 (S8-1A): щоденне очищення таблиць бота (docs/stage8-design.md §5.5) і ланцюжок завдання messenger.purge —
 * PGlite (і PostgreSQL з TEST_DATABASE_URL): журнал 180 днів; прострочені pending → expired; «завислі» executing (> 24 год)
 * → failed; payload завершених → {} через 24 год; черга sent / skipped / failed — 30 днів; коди прив'язки (використані /
 * відкликані / прострочені) — 7 днів. Дані вигадані.
 */
import { createHash } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { jobs, messengerConfirmations, messengerJournal, messengerLinkCodes, messengerLinks, messengerOutbox } from "~/db/schema";
import type { JobRow } from "~/modules/jobs/queue.server";
import { createMessengerJobHandlers, MESSENGER_JOB, scheduleMessengerPurge } from "~/modules/messenger/jobs.server";
import { purgeMessenger } from "~/modules/messenger/journal.server";
import { createSyncHandlers } from "~/modules/shopify-sync/handlers.server";
import { createTestEnv, OWNER, type TestEnv } from "../../helpers";

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

describe("messenger purge", () => {
  let env: TestEnv;
  let linkId = "";
  const NOW = new Date("2026-12-02T12:00:00Z");
  const ago = (ms: number) => new Date(NOW.getTime() - ms);

  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
    const [link] = await env.handle.db
      .insert(messengerLinks)
      .values({ channel: "telegram", actorId: "demo-owner", actorRole: "owner", address: "700004001", linkedAt: ago(400 * DAY), createdAt: ago(400 * DAY) })
      .returning();
    linkId = link!.id;
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });

  it("applies every retention rule and keeps what is still within its window", async () => {
    const db = env.handle.db;
    await db.insert(messengerJournal).values([
      { at: ago(181 * DAY), channel: "telegram", kind: "text", outcome: "ok", action: "old.row" },
      { at: ago(179 * DAY), channel: "telegram", kind: "text", outcome: "ok", action: "kept.row" },
    ]);
    const conf = (status: "pending" | "executing" | "done", createdAgo: number, finishedAgo: number | null, payload: Record<string, unknown>) => ({
      linkId,
      actorId: "demo-owner",
      action: "test.write",
      payload,
      payloadSha256: sha(JSON.stringify(payload)),
      status,
      createdAt: ago(createdAgo),
      expiresAt: new Date(ago(createdAgo).getTime() + 10 * 60 * 1000),
      finishedAt: finishedAgo === null ? null : ago(finishedAgo),
      ...(status === "done" ? { resultCode: "ok" } : {}),
    });
    const confs = await db
      .insert(messengerConfirmations)
      .values([
        conf("pending", 2 * HOUR, null, { n: 1 }), // прострочене → expired
        conf("pending", 60 * 1000, null, { n: 2 }), // ще чинне
        conf("executing", 25 * HOUR, null, { n: 3 }), // завислe → failed stale
        conf("executing", HOUR, null, { n: 4 }), // ще виконується
        conf("done", 30 * HOUR, 25 * HOUR, { n: 5 }), // payload → {}
        conf("done", 2 * HOUR, HOUR, { n: 6 }), // payload лишається
      ])
      .returning({ id: messengerConfirmations.id });
    await db.insert(messengerOutbox).values([
      { channel: "telegram", linkId, kind: "new_order", dedupeKey: "o:1", status: "sent", sentAt: ago(31 * DAY), createdAt: ago(31 * DAY) },
      { channel: "telegram", linkId, kind: "new_order", dedupeKey: "o:2", status: "skipped", createdAt: ago(31 * DAY) },
      { channel: "telegram", linkId, kind: "new_order", dedupeKey: "o:3", status: "failed", createdAt: ago(31 * DAY), errorCode: "blocked" },
      { channel: "telegram", linkId, kind: "new_order", dedupeKey: "o:4", status: "pending", createdAt: ago(31 * DAY) },
      { channel: "telegram", linkId, kind: "new_order", dedupeKey: "o:5", status: "sent", sentAt: ago(29 * DAY), createdAt: ago(29 * DAY) },
    ]);
    const code = (i: number, createdAgo: number, extra: Partial<typeof messengerLinkCodes.$inferInsert>) => ({
      channel: "telegram" as const,
      actorId: i % 2 === 0 ? "demo-owner" : "demo-staff",
      actorRole: "owner" as const,
      codeSha256: sha(`code-${i}`),
      createdAt: ago(createdAgo),
      expiresAt: new Date(ago(createdAgo).getTime() + 10 * 60 * 1000),
      ...extra,
    });
    await db.insert(messengerLinkCodes).values([
      code(1, 9 * DAY, { usedAt: ago(8 * DAY), linkId }), // використаний 8 днів тому → видалити
      code(2, 9 * DAY, { revokedAt: ago(8 * DAY) }), // відкликаний → видалити
      code(3, 9 * DAY, { revokedAt: ago(9 * DAY) }), // прострочений + відкликаний
      code(5, 6 * DAY, { usedAt: ago(6 * DAY), linkId }), // 6 днів — лишити
      code(7, 60 * 1000, {}), // чинний — лишити
    ]);

    const r = await purgeMessenger(db, NOW);
    expect(r).toEqual({ journal: 1, confirmationsExpired: 1, confirmationsStale: 1, payloadsCleared: 1, outbox: 3, linkCodes: 3 });

    expect((await db.select({ a: messengerJournal.action }).from(messengerJournal)).map((x) => x.a)).toEqual(["kept.row"]);
    const rows = await db.select().from(messengerConfirmations).where(inArray(messengerConfirmations.id, confs.map((c) => c.id)));
    const byN = new Map(rows.map((c) => [(c.payload as { n?: number }).n ?? -1, c]));
    expect(rows.find((c) => c.id === confs[0]!.id)).toMatchObject({ status: "expired", resultCode: "expired" });
    expect(byN.get(2)).toMatchObject({ status: "pending" });
    expect(rows.find((c) => c.id === confs[2]!.id)).toMatchObject({ status: "failed", resultCode: "stale" });
    expect(byN.get(4)).toMatchObject({ status: "executing" });
    expect(rows.find((c) => c.id === confs[4]!.id)?.payload).toEqual({});
    expect(byN.get(6)).toMatchObject({ status: "done", payload: { n: 6 } });
    expect((await db.select({ k: messengerOutbox.dedupeKey }).from(messengerOutbox)).map((x) => x.k).sort()).toEqual(["o:4", "o:5"]);
    expect((await db.select({ s: messengerLinkCodes.codeSha256 }).from(messengerLinkCodes)).map((x) => x.s).sort()).toEqual([sha("code-5"), sha("code-7")].sort());

    // Повторний прохід — нічого нового.
    expect(await purgeMessenger(db, NOW)).toEqual({ journal: 0, confirmationsExpired: 0, confirmationsStale: 0, payloadsCleared: 0, outbox: 0, linkCodes: 0 });
  });

  it("messenger.purge is a daily chain: one queued job (dedupe), the handler schedules the next run first", async () => {
    const db = env.handle.db;
    await db.delete(jobs);
    expect(await scheduleMessengerPurge(db, { now: NOW, delayMs: 1000 })).toBe(true);
    expect(await scheduleMessengerPurge(db, { now: NOW })).toBe(false);
    const queued = await db.select().from(jobs).where(eq(jobs.type, MESSENGER_JOB.purge));
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ dedupeKey: "messenger.purge", status: "queued", maxAttempts: 3 });
    await db.delete(jobs);
    const handlers = createMessengerJobHandlers({ db, baseCtx: () => env.ctx(OWNER), transport: () => null });
    await handlers[MESSENGER_JOB.purge]!.run({ payload: {} } as unknown as JobRow);
    const next = await db.select().from(jobs).where(eq(jobs.type, MESSENGER_JOB.purge));
    expect(next).toHaveLength(1);
    expect(next[0]!.runAt.getTime() - Date.now()).toBeGreaterThan(23 * HOUR);
  });

  it("the job worker registry includes the bot jobs (one line in createSyncHandlers)", () => {
    const handlers = createSyncHandlers({ db: env.handle.db, serviceContext: () => env.ctx(OWNER), admin: async () => ({}) as never });
    expect(Object.keys(handlers)).toEqual(expect.arrayContaining(["messenger.action", "messenger.purge"]));
  });
});
