/**
 * Етап 8 (S8-1A): щоденне очищення таблиць бота (docs/stage8-design.md §5.5) і ланцюжок завдання messenger.purge —
 * PGlite (і PostgreSQL з TEST_DATABASE_URL): журнал 180 днів; прострочені pending → expired; «завислі» executing (> 24 год)
 * → failed (payload з персональними даними — order.update_field — очищується в тій самій інструкції, B7); payload і
 * SHA-256 завершених → {} / sha256("{}") через 24 год; черга sent / skipped / failed — 30 днів; коди прив'язки
 * (використані / відкликані / прострочені) — 7 днів; відв'язані прив'язки — 180 днів (B6); завершені завдання
 * messenger.* — 7 днів (D8). Дані вигадані.
 */
import { createHash } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { jobs, messengerConfirmations, messengerJournal, messengerLinkCodes, messengerLinks, messengerOutbox } from "~/db/schema";
import type { JobRow } from "~/modules/jobs/queue.server";
import { createMessengerJobHandlers, MESSENGER_JOB, scheduleMessengerPurge } from "~/modules/messenger/jobs.server";
import { CLEARED_PAYLOAD_SHA256, purgeMessenger } from "~/modules/messenger/journal.server";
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
    const conf = (
      status: "pending" | "executing" | "done",
      createdAgo: number,
      finishedAgo: number | null,
      payload: Record<string, unknown>,
      action = "test.write",
    ) => ({
      linkId,
      actorId: "demo-owner",
      action,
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
        // Прострочене → expired; нове значення поля доставки (персональні дані) → payload очищено в тій самій інструкції.
        conf("pending", 2 * HOUR, null, { n: 1, value: "10115" }, "order.update_field"),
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
    expect(r).toEqual({ journal: 1, confirmationsExpired: 1, confirmationsStale: 1, payloadsCleared: 1, outbox: 3, linkCodes: 3, links: 0, jobs: 0 });

    expect((await db.select({ a: messengerJournal.action }).from(messengerJournal)).map((x) => x.a)).toEqual(["kept.row"]);
    const rows = await db.select().from(messengerConfirmations).where(inArray(messengerConfirmations.id, confs.map((c) => c.id)));
    const byN = new Map(rows.map((c) => [(c.payload as { n?: number }).n ?? -1, c]));
    // B7: перехід у завершений стан очищує payload з персональними даними і його SHA-256 у тій самій інструкції;
    // payload інших дій (лише числа / id) лишається до 24-годинного очищення (повтор того самого підтвердження).
    const cleared = { payload: {}, payloadSha256: sha("{}") };
    expect(CLEARED_PAYLOAD_SHA256).toBe(sha("{}"));
    expect(rows.find((c) => c.id === confs[0]!.id)).toMatchObject({ status: "expired", resultCode: "expired", action: "order.update_field", ...cleared });
    expect(byN.get(2)).toMatchObject({ status: "pending", payloadSha256: sha(JSON.stringify({ n: 2 })) });
    expect(rows.find((c) => c.id === confs[2]!.id)).toMatchObject({ status: "failed", resultCode: "stale", payload: { n: 3 }, payloadSha256: sha(JSON.stringify({ n: 3 })) });
    expect(byN.get(4)).toMatchObject({ status: "executing" });
    // Страховка для рядків, завершених раніше: і payload, і хеш.
    expect(rows.find((c) => c.id === confs[4]!.id)).toMatchObject(cleared);
    expect(byN.get(6)).toMatchObject({ status: "done", payload: { n: 6 } });
    expect((await db.select({ k: messengerOutbox.dedupeKey }).from(messengerOutbox)).map((x) => x.k).sort()).toEqual(["o:4", "o:5"]);
    expect((await db.select({ s: messengerLinkCodes.codeSha256 }).from(messengerLinkCodes)).map((x) => x.s).sort()).toEqual([sha("code-5"), sha("code-7")].sort());

    // Повторний прохід — нічого нового.
    expect(await purgeMessenger(db, NOW)).toEqual({ journal: 0, confirmationsExpired: 0, confirmationsStale: 0, payloadsCleared: 0, outbox: 0, linkCodes: 0, links: 0, jobs: 0 });
  });

  it("the safety net also resets the SHA-256 of an old row whose payload an earlier purge cleared (B7)", async () => {
    const db = env.handle.db;
    const [row] = await db
      .insert(messengerConfirmations)
      .values({
        linkId,
        actorId: "demo-owner",
        action: "test.write",
        payload: {},
        payloadSha256: sha(JSON.stringify({ value: "10115" })),
        status: "cancelled",
        resultCode: "cancelled",
        createdAt: ago(3 * DAY),
        expiresAt: new Date(ago(3 * DAY).getTime() + 10 * 60 * 1000),
        finishedAt: ago(3 * DAY),
      })
      .returning({ id: messengerConfirmations.id });
    expect((await purgeMessenger(db, NOW)).payloadsCleared).toBe(1);
    const [after] = await db.select().from(messengerConfirmations).where(eq(messengerConfirmations.id, row!.id));
    expect(after).toMatchObject({ payload: {}, payloadSha256: CLEARED_PAYLOAD_SHA256 });
  });

  it("unlinked links go 180 days after unlinking with their confirmations and queue rows (journal kept, link_id → null); B6", async () => {
    const db = env.handle.db;
    const mk = (address: string, status: "active" | "disabled" | "unlinked", changedAgo: number) => ({
      channel: "telegram" as const,
      actorId: "demo-staff",
      actorRole: "staff" as const,
      address,
      status,
      label: status === "unlinked" ? null : "@fictional",
      linkedAt: ago(400 * DAY),
      createdAt: ago(400 * DAY),
      ...(status === "unlinked" ? { unlinkedAt: ago(changedAgo) } : {}),
      ...(status === "disabled" ? { disabledAt: ago(changedAgo), disabledBy: "demo-owner" } : {}),
    });
    const [old, recent, disabled] = await db
      .insert(messengerLinks)
      .values([mk("700004101", "unlinked", 181 * DAY), mk("700004102", "unlinked", 179 * DAY), mk("700004103", "disabled", 300 * DAY)])
      .returning({ id: messengerLinks.id });
    const [conf] = await db
      .insert(messengerConfirmations)
      .values({ linkId: old!.id, actorId: "demo-staff", action: "test.write", payloadSha256: sha("{}"), status: "expired", resultCode: "expired", createdAt: ago(182 * DAY), expiresAt: ago(182 * DAY - 600_000), finishedAt: ago(182 * DAY) })
      .returning({ id: messengerConfirmations.id });
    await db.insert(messengerOutbox).values({ channel: "telegram", linkId: old!.id, kind: "new_order", dedupeKey: "old-link:1", status: "pending", createdAt: ago(182 * DAY) });
    const [journalRow] = await db
      .insert(messengerJournal)
      .values({ at: ago(170 * DAY), channel: "telegram", kind: "text", outcome: "ok", action: "old.link", linkId: old!.id })
      .returning({ id: messengerJournal.id });
    // Використаний код, що досі посилається на стару прив'язку (CHECK link_id): видаляється разом із нею, а не ламає очищення.
    await db.insert(messengerLinkCodes).values({ channel: "telegram", actorId: "demo-staff", actorRole: "staff", codeSha256: sha("code-old-link"), createdAt: ago(DAY), expiresAt: ago(DAY - 600_000), usedAt: ago(DAY), linkId: old!.id });

    const r = await purgeMessenger(db, NOW);
    expect(r).toMatchObject({ links: 1, linkCodes: 1 });
    const left = await db.select({ id: messengerLinks.id }).from(messengerLinks).where(inArray(messengerLinks.id, [old!.id, recent!.id, disabled!.id]));
    expect(left.map((x) => x.id).sort()).toEqual([recent!.id, disabled!.id].sort());
    expect(await db.select().from(messengerConfirmations).where(eq(messengerConfirmations.id, conf!.id))).toHaveLength(0);
    expect(await db.select().from(messengerOutbox).where(eq(messengerOutbox.dedupeKey, "old-link:1"))).toHaveLength(0);
    const [kept] = await db.select().from(messengerJournal).where(eq(messengerJournal.id, journalRow!.id));
    expect(kept).toMatchObject({ action: "old.link", linkId: null });
    expect(await db.select().from(messengerLinkCodes).where(eq(messengerLinkCodes.codeSha256, sha("code-old-link")))).toHaveLength(0);
    // Активна прив'язка тестів — недоторкана.
    expect(await db.select().from(messengerLinks).where(eq(messengerLinks.id, linkId))).toHaveLength(1);
  });

  it("finished messenger.* jobs (succeeded / failed / dead) go after 7 days; queued, running and other job types stay (D8)", async () => {
    const db = env.handle.db;
    await db.delete(jobs);
    const job = (type: string, status: "queued" | "running" | "succeeded" | "failed" | "dead", updatedAgo: number) => ({
      type,
      payload: {},
      status,
      runAt: ago(updatedAgo),
      createdAt: ago(updatedAgo),
      updatedAt: ago(updatedAgo),
    });
    await db.insert(jobs).values([
      job("messenger.notify", "succeeded", 8 * DAY), // видалити
      job("messenger.action", "dead", 8 * DAY), // видалити
      job("messenger.outbox", "failed", 8 * DAY), // видалити
      job("messenger.notify", "succeeded", 6 * DAY), // лишити (тиждень не минув)
      job("messenger.action", "queued", 30 * DAY), // лишити (у черзі)
      job("messenger.purge", "running", 30 * DAY), // лишити (виконується)
      job("shopify.order", "succeeded", 30 * DAY), // лишити (не завдання бота)
    ]);
    expect((await purgeMessenger(db, NOW)).jobs).toBe(3);
    const left = await db.select({ type: jobs.type, status: jobs.status }).from(jobs);
    expect(left.map((j) => `${j.type}:${j.status}`).sort()).toEqual(["messenger.action:queued", "messenger.notify:succeeded", "messenger.purge:running", "shopify.order:succeeded"]);
    expect((await purgeMessenger(db, NOW)).jobs).toBe(0);
    await db.delete(jobs);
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
