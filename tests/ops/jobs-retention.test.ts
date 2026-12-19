/**
 * Аудит стабільності (грудень 2026): історія черги й вебхуків не росте безмежно (база 256 МБ), а завдання, яке вбиває
 * процес, не перезапускається безкінечно.
 * - purgeFinishedJobs / purgeProcessedWebhooks (jobs/retention.server.ts, щоденне commands.purge): старші за 30 днів
 *   завершені рядки видаляються, НАЙНОВІШИЙ рядок кожного типу й ключа (теми й магазину) лишається — з нього сторінки
 *   показують «востаннє»; очікувані / виконувані завдання, messenger.* і необроблені події не чіпаються.
 * - runJobsOnce: повторно захоплене покинуте завдання з вичерпаними спробами → dead (JOB_ABANDONED_ERROR) без запуску
 *   обробника, onDead викликається; завдання довше JOB_LONG_RUNNING_MS — рядок журналу `job.long_running` (тип, хвилини).
 * PGlite (PostgreSQL — TEST_DATABASE_URL). Дані вигадані, мережі немає.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { DatabaseHandle, Db } from "~/db/client.server";
import { jobs, webhookEvents } from "~/db/schema";
import { LEASE_WORKER_PREFIX, ORPHANED_JOB_MS } from "~/modules/jobs/queue.server";
import { JOB_RETENTION_DAYS, purgeFinishedJobs, purgeProcessedWebhooks } from "~/modules/jobs/retention.server";
import { JOB_ABANDONED_ERROR, JOB_LONG_RUNNING_MS, runJobsOnce, type JobHandlers } from "~/modules/jobs/worker.server";
import { enqueueJob } from "~/modules/jobs/queue.server";
import { logger } from "~/lib/logger.server";
import { openTestDatabase } from "../helpers";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-19T12:00:00Z");
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

let handle: DatabaseHandle;
let db: Db;
beforeAll(async () => {
  handle = await openTestDatabase();
  db = handle.db;
}, 120_000);
afterAll(async () => {
  await handle?.close();
});

async function job(type: string, status: "queued" | "running" | "succeeded" | "failed" | "dead", days: number, dedupeKey: string | null = null) {
  const [row] = await db
    .insert(jobs)
    .values({ type, status, dedupeKey, payload: {}, runAt: ago(days), updatedAt: ago(days), createdAt: ago(days) })
    .returning({ id: jobs.id });
  return row!.id;
}
async function exists(id: string) {
  return (await db.select({ id: jobs.id }).from(jobs).where(eq(jobs.id, id))).length === 1;
}

describe("purgeFinishedJobs", () => {
  it("deletes finished jobs older than 30 days but keeps the newest per type and key, pending work and bot jobs", async () => {
    const orderOld1 = await job("shopify.sync_order", "succeeded", 40, "order:fict-1");
    const orderOld2 = await job("shopify.sync_order", "failed", 35, "order:fict-1");
    const orderLatest = await job("shopify.sync_order", "succeeded", 31, "order:fict-1"); // найновіше для ключа — лишається
    const otherKeyOnly = await job("shopify.sync_order", "succeeded", 60, "order:fict-2"); // єдиний для ключа — лишається
    const unkeyedOld = await job("fict.unkeyed", "failed", 45);
    const unkeyedNew = await job("fict.unkeyed", "succeeded", 1);
    const recentOlder = await job("fict.recent", "succeeded", 10, "k");
    const recentNewer = await job("fict.recent", "succeeded", 2, "k");
    const deadSuperseded = await job("fict.dead", "dead", 50, "d");
    const deadLatest = await job("fict.dead", "succeeded", 40, "d");
    const queuedOld = await job("fict.pending", "queued", 50, "p");
    const runningOld = await job("fict.pending", "running", 45, "p-run");
    const queuedNewer = await job("fict.pending", "succeeded", 1, "p");
    const botOld = await job("messenger.notify", "succeeded", 50, "m");
    await job("messenger.notify", "succeeded", 1, "m");

    const deleted = await purgeFinishedJobs(db, NOW);
    expect(deleted).toBe(4);
    for (const id of [orderOld1, orderOld2, unkeyedOld, deadSuperseded]) expect(await exists(id)).toBe(false);
    for (const id of [orderLatest, otherKeyOnly, unkeyedNew, recentOlder, recentNewer, deadLatest, queuedOld, runningOld, queuedNewer, botOld]) {
      expect(await exists(id)).toBe(true);
    }
    // Повтор нічого не змінює.
    expect(await purgeFinishedJobs(db, NOW)).toBe(0);
    expect(JOB_RETENTION_DAYS).toBe(30);
  });
});

describe("purgeProcessedWebhooks", () => {
  it("deletes processed events older than 30 days, keeps the newest per shop and topic and every unprocessed one", async () => {
    const ev = async (id: string, shop: string, topic: string, status: string, days: number) => {
      await db.insert(webhookEvents).values({ webhookId: id, shop, topic, status, receivedAt: ago(days), processedAt: ago(days) });
    };
    await ev("fict-1", "fict-a.myshopify.com", "orders/create", "processed", 40);
    await ev("fict-2", "fict-a.myshopify.com", "orders/create", "processed", 35); // найновіша для теми — лишається
    await ev("fict-3", "fict-a.myshopify.com", "orders/create", "failed", 45);
    await ev("fict-4", "fict-a.myshopify.com", "orders/updated", "processed", 50); // єдина для теми — лишається
    await ev("fict-5", "fict-a.myshopify.com", "orders/updated", "received", 70);
    await ev("fict-6", "fict-b.myshopify.com", "orders/create", "processed", 90); // інший магазин — лишається
    await ev("fict-7", "fict-a.myshopify.com", "orders/paid", "processed", 5);
    await ev("fict-8", "fict-a.myshopify.com", "orders/paid", "processed", 3);

    expect(await purgeProcessedWebhooks(db, NOW)).toBe(1);
    const left = (await db.select({ id: webhookEvents.webhookId }).from(webhookEvents)).map((r) => r.id).sort();
    expect(left).toEqual(["fict-2", "fict-3", "fict-4", "fict-5", "fict-6", "fict-7", "fict-8"]);
  });
});

describe("abandoned job with exhausted attempts", () => {
  it("is marked dead without running the handler again; onDead is called once", async () => {
    const [row] = await db
      .insert(jobs)
      .values({
        type: "fict.crashes",
        status: "running",
        payload: {},
        attempts: 3,
        maxAttempts: 3,
        lockedBy: `${LEASE_WORKER_PREFIX}dead-process`,
        lockedAt: new Date(Date.now() - ORPHANED_JOB_MS - 60_000),
      })
      .returning({ id: jobs.id });
    const calls: string[] = [];
    const handlers: JobHandlers = {
      "fict.crashes": {
        run: async () => {
          calls.push("run");
        },
        onDead: async (_job, message) => {
          calls.push(`dead:${message}`);
        },
      },
    };
    expect(await runJobsOnce(db, handlers, { workerId: `${LEASE_WORKER_PREFIX}live-process` })).toBe(1);
    expect(calls).toEqual([`dead:${JOB_ABANDONED_ERROR}`]);
    const [after] = await db.select().from(jobs).where(eq(jobs.id, row!.id));
    expect(after).toMatchObject({ status: "dead", lastError: JOB_ABANDONED_ERROR, lockedBy: null });

    // Покинуте завдання з невичерпаними спробами виконується знову (як і раніше).
    const [retry] = await db
      .insert(jobs)
      .values({
        type: "fict.crashes",
        status: "running",
        payload: {},
        attempts: 1,
        maxAttempts: 3,
        lockedBy: `${LEASE_WORKER_PREFIX}dead-process`,
        lockedAt: new Date(Date.now() - ORPHANED_JOB_MS - 60_000),
      })
      .returning({ id: jobs.id });
    calls.length = 0;
    await runJobsOnce(db, handlers, { workerId: `${LEASE_WORKER_PREFIX}live-process` });
    expect(calls).toEqual(["run"]);
    expect((await db.select().from(jobs).where(eq(jobs.id, retry!.id)))[0]).toMatchObject({ status: "succeeded", attempts: 2 });
  });
});

describe("long-running job diagnostics", () => {
  it("a job running longer than JOB_LONG_RUNNING_MS is logged as job.long_running (type and minutes only)", async () => {
    expect(JOB_LONG_RUNNING_MS).toBe(15 * 60_000);
    await db.delete(jobs);
    await enqueueJob(db, "t.slow", { secret: "payload-must-not-be-logged" }, { runAt: new Date(Date.now() - 1000) });
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    let clockMs = Date.now();
    try {
      const handlers: JobHandlers = {
        "t.slow": {
          run: async () => {
            // Годинник «стрибає» на 16 хв, пульс (кожні 5 мс) помічає довге виконання.
            clockMs += JOB_LONG_RUNNING_MS + 60_000;
            await new Promise((r) => setTimeout(r, 60));
          },
        },
      };
      expect(await runJobsOnce(db, handlers, { heartbeatMs: 5, now: () => new Date(clockMs) })).toBe(1);
      const calls = warn.mock.calls.filter(([event]) => event === "job.long_running");
      expect(calls).toHaveLength(1);
      expect(calls[0]![1]).toEqual({ type: "t.slow", minutes: 16 });
      expect(JSON.stringify(calls)).not.toContain("payload-must-not-be-logged");
      const [row] = await db.select().from(jobs).where(eq(jobs.type, "t.slow"));
      expect(row!.status).toBe("succeeded");
    } finally {
      warn.mockRestore();
    }
  });
});
