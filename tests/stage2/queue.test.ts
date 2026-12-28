import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import type { DatabaseHandle } from "~/db/client.server";
import { openTestDatabase } from "../helpers";
import { jobs } from "~/db/schema";
import { DomainError } from "~/lib/errors";
import { FINANCE_JOB } from "~/modules/finance/jobs";
import { INVENTORY_SYNC_JOB } from "~/modules/inventory-sync/jobs";
import {
  CHAIN_FAILURE_WINDOW_MS,
  claimJob,
  enqueueJob,
  failJob,
  JOB_PROBLEMS_LIMIT,
  JOB_SUPERSEDED_ERROR_PREFIX,
  jobStats,
  retryDeadJobs,
  STALE_LOCK_MS,
} from "~/modules/jobs/queue.server";
import { runJobsOnce } from "~/modules/jobs/worker.server";
import { ShopifyApiError } from "~/integrations/shopify/admin-client.server";

let h: DatabaseHandle;
beforeAll(async () => {
  h = await openTestDatabase();
});
afterAll(async () => {
  await h.close();
});

describe("job queue", () => {
  it("dedupes queued jobs by key but allows a new one after it ran", async () => {
    expect(await enqueueJob(h.db, "t.a", { n: 1 }, { dedupeKey: "k1" })).toBe(true);
    expect(await enqueueJob(h.db, "t.a", { n: 2 }, { dedupeKey: "k1" })).toBe(false);
    const done: unknown[] = [];
    await runJobsOnce(h.db, { "t.a": { run: async (j) => void done.push(j.payload) } });
    expect(done).toEqual([{ n: 1 }]);
    expect(await enqueueJob(h.db, "t.a", { n: 3 }, { dedupeKey: "k1" })).toBe(true);
    await runJobsOnce(h.db, { "t.a": { run: async () => undefined } });
  });

  it("retries retryable errors with backoff and goes dead after max attempts", async () => {
    await enqueueJob(h.db, "t.flaky", {}, { maxAttempts: 2 });
    let calls = 0;
    const handlers = {
      "t.flaky": {
        run: async () => {
          calls++;
          throw new ShopifyApiError("throttled", true, "THROTTLED");
        },
      },
    };
    await runJobsOnce(h.db, handlers);
    const [after1] = await h.db.select().from(jobs).where(eq(jobs.type, "t.flaky"));
    expect(after1?.status).toBe("queued");
    expect(after1!.runAt.getTime()).toBeGreaterThan(Date.now());
    // Наступна спроба — після паузи: імітуємо, що час настав.
    await h.db.update(jobs).set({ runAt: new Date(0) }).where(eq(jobs.id, after1!.id));
    let deadCalled = false;
    await runJobsOnce(h.db, { "t.flaky": { ...handlers["t.flaky"], onDead: async () => void (deadCalled = true) } });
    const [after2] = await h.db.select().from(jobs).where(eq(jobs.id, after1!.id));
    expect(after2?.status).toBe("dead");
    expect(calls).toBe(2);
    expect(deadCalled).toBe(true);
    expect(await retryDeadJobs(h.db)).toBe(1);
  });

  it("non-retryable errors go dead immediately", async () => {
    await enqueueJob(h.db, "t.bad", {});
    await runJobsOnce(h.db, {
      "t.bad": {
        run: async () => {
          throw new DomainError("shopify.updateRejected", 422);
        },
      },
    });
    const [row] = await h.db.select().from(jobs).where(eq(jobs.type, "t.bad"));
    expect(row?.status).toBe("dead");
  });

  it("recovers a job stuck in running after a crash", async () => {
    await h.db.delete(jobs);
    await enqueueJob(h.db, "t.crash", {});
    const job = await claimJob(h.db, "dead-worker");
    expect(job?.status).toBe("running");
    expect(await claimJob(h.db, "other")).toBeNull();
    const later = new Date(Date.now() + STALE_LOCK_MS + 1000);
    const reclaimed = await claimJob(h.db, "other", later);
    expect(reclaimed?.id).toBe(job?.id);
    expect(reclaimed?.attempts).toBe(2);
  });

  it("a failed job is superseded when a newer one with the same key is queued", async () => {
    await h.db.delete(jobs);
    await enqueueJob(h.db, "t.sup", {}, { dedupeKey: "s1" });
    const job = (await claimJob(h.db, "w"))!;
    await enqueueJob(h.db, "t.sup", { newer: true }, { dedupeKey: "s1" });
    expect(await failJob(h.db, job, "boom", true)).toBe("superseded");
  });

  it("a twin queued between the check and the return to the queue: the job is superseded, not left «running»", async () => {
    await h.db.delete(jobs);
    await enqueueJob(h.db, "t.race", {}, { dedupeKey: "r1" });
    const job = (await claimJob(h.db, "w"))!;
    await enqueueJob(h.db, "t.race", { newer: true }, { dedupeKey: "r1" });
    // Перевірка ще не бачить нового завдання (воно з'явилося одразу після неї) — повернення в чергу ламає унікальний індекс.
    const unseen = { from: () => ({ where: () => ({ limit: async () => [] }) }) };
    const spy = vi.spyOn(h.db, "select").mockReturnValueOnce(unseen as never);
    try {
      expect(await failJob(h.db, job, "boom", true)).toBe("superseded");
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
    const rows = await h.db.select().from(jobs).where(eq(jobs.type, "t.race")).orderBy(asc(jobs.createdAt));
    expect(rows.map((r) => [r.status, r.payload, r.lockedBy])).toEqual([
      ["failed", {}, null],
      ["queued", { newer: true }, null],
    ]);
  });

  it("any other database error is not a twin: the job is not given up", async () => {
    await h.db.delete(jobs);
    await enqueueJob(h.db, "t.race", {}, { dedupeKey: "r2" });
    const job = (await claimJob(h.db, "w"))!;
    const spy = vi.spyOn(h.db, "update").mockImplementationOnce(() => {
      throw Object.assign(new Error("Connection terminated"), { code: "57P01" });
    });
    try {
      await expect(failJob(h.db, job, "boom", true)).rejects.toThrow("Connection terminated");
    } finally {
      spy.mockRestore();
    }
    // «Виконується» — його поверне в чергу звичайний добір покинутих завдань.
    expect(await h.db.select({ status: jobs.status }).from(jobs)).toEqual([{ status: "running" }]);
  });
});

/**
 * Збій завдання за розкладом: обробник уже поставив наступний запуск (через 6 годин чи добу), тож без перенесення короткий
 * збій бази коштував би цілого проміжку.
 */
describe("a failed run of a scheduled chain", () => {
  const TYPE = FINANCE_JOB.reconcileScheduled;
  const HOUR = 60 * 60_000;
  const T0 = new Date("2026-12-28T10:00:00.000Z");
  const at = (ms: number) => new Date(T0.getTime() + ms);
  beforeEach(async () => {
    await h.db.delete(jobs);
  });

  /** Один запуск ланцюжка о `when`: наступний ставиться першим (через `nextInMs`), далі — збій. */
  async function failedRun(when: Date, nextInMs: number, opts: { type?: string; retryable?: boolean } = {}) {
    const type = opts.type ?? TYPE;
    await enqueueJob(h.db, type, {}, { dedupeKey: type, runAt: when });
    const job = (await claimJob(h.db, "w", when))!;
    expect(job).toMatchObject({ type, status: "running" });
    await enqueueJob(h.db, type, {}, { dedupeKey: type, runAt: new Date(when.getTime() + nextInMs) });
    return failJob(h.db, job, "Connection terminated", opts.retryable ?? true, when);
  }
  const next = async (type: string = TYPE) => {
    const rows = await h.db.select().from(jobs).where(and(eq(jobs.type, type), eq(jobs.status, "queued")));
    expect(rows).toHaveLength(1);
    return rows[0]!;
  };

  it("the queued next run is pulled forward to the normal back-off and is a fresh job (its attempts and error stay clean)", async () => {
    expect(await failedRun(T0, 6 * HOUR)).toBe("superseded");
    expect(await next()).toMatchObject({ runAt: at(30_000), attempts: 0, lastError: null });
    const failed = await h.db.select().from(jobs).where(eq(jobs.status, "failed"));
    expect(failed.map((j) => j.lastError)).toEqual([`${JOB_SUPERSEDED_ERROR_PREFIX}Connection terminated`]);
  });

  it("repeated failures slow down (30 s, 1 min, 2 min, … up to 1 h); failures older than 6 h are forgotten", async () => {
    const pauses: number[] = [];
    let when = T0;
    for (let i = 0; i < 9; i++) {
      expect(await failedRun(when, 24 * HOUR)).toBe("superseded");
      const { runAt } = await next();
      pauses.push((runAt.getTime() - when.getTime()) / 1000);
      when = runAt;
    }
    expect(pauses).toEqual([30, 60, 120, 240, 480, 960, 1920, 3600, 3600]);
    // Старі збої забуваються: через 6 годин без збоїв пауза знову мінімальна.
    await h.db.delete(jobs).where(eq(jobs.status, "queued"));
    const later = new Date(when.getTime() + CHAIN_FAILURE_WINDOW_MS + HOUR);
    await failedRun(later, 24 * HOUR);
    expect((await next()).runAt).toEqual(new Date(later.getTime() + 30_000));
  });

  it("an earlier next run is never postponed", async () => {
    expect(await failedRun(T0, 10_000)).toBe("superseded");
    expect((await next()).runAt).toEqual(at(10_000));
  });

  it("a permanent error is not repeated earlier: dead, the next run keeps its time", async () => {
    expect(await failedRun(T0, 6 * HOUR, { retryable: false })).toBe("dead");
    expect((await next()).runAt).toEqual(at(6 * HOUR));
  });

  it("other jobs with the same key keep their time: they are postponed on purpose", async () => {
    expect(await failedRun(T0, 10 * 60_000, { type: INVENTORY_SYNC_JOB.reconcile })).toBe("superseded");
    expect((await next(INVENTORY_SYNC_JOB.reconcile)).runAt).toEqual(at(10 * 60_000));
  });

  it("through the worker: a database error of a chain is repeated in half a minute, a DomainError is not", async () => {
    const run = async (error: Error) => {
      await h.db.delete(jobs);
      await enqueueJob(h.db, TYPE, {}, { dedupeKey: TYPE, runAt: new Date(0) });
      const before = Date.now();
      await runJobsOnce(h.db, {
        [TYPE]: {
          run: async () => {
            await enqueueJob(h.db, TYPE, {}, { dedupeKey: TYPE, runAt: new Date(before + 6 * HOUR) });
            throw error;
          },
        },
      });
      return ((await next()).runAt.getTime() - before) / 1000;
    };
    const pause = await run(new Error("Connection terminated unexpectedly"));
    expect(pause).toBeGreaterThanOrEqual(30);
    expect(pause).toBeLessThan(60);
    expect(await run(new DomainError("shopify.updateRejected", 422))).toBe((6 * HOUR) / 1000);
  });
});

describe("jobStats: errors for the sync page", () => {
  beforeEach(async () => {
    await h.db.delete(jobs);
  });

  it("a job that was not completed is always listed first, also with many fresher queued jobs", async () => {
    const old = new Date("2026-12-01T10:00:00.000Z");
    await h.db.insert(jobs).values({ type: "t.dead", status: "dead", attempts: 6, lastError: "boom", updatedAt: old });
    await h.db
      .insert(jobs)
      .values(Array.from({ length: JOB_PROBLEMS_LIMIT + 5 }, (_, i) => ({ type: "t.fresh", status: "queued" as const, payload: { i }, runAt: new Date() })));
    await h.db.insert(jobs).values({ type: "t.retry", status: "queued", attempts: 1, lastError: "timeout", updatedAt: new Date() });
    const { stats, problems } = await jobStats(h.db);
    expect(stats).toMatchObject({ dead: 1, queued: JOB_PROBLEMS_LIMIT + 6 });
    // Звичайні завдання в черзі — не помилки; невиконане — перше, далі — ті, що чекають повтору.
    expect(problems.map((p) => [p.type, p.status, p.lastError])).toEqual([
      ["t.dead", "dead", "boom"],
      ["t.retry", "queued", "timeout"],
    ]);
  });

  it("the list is limited; not completed jobs take the places first", async () => {
    const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);
    await h.db
      .insert(jobs)
      .values(Array.from({ length: JOB_PROBLEMS_LIMIT - 1 }, (_, i) => ({ type: `t.dead_${i}`, status: "dead" as const, lastError: "boom", updatedAt: minutesAgo(60 + i) })));
    await h.db
      .insert(jobs)
      .values(Array.from({ length: 3 }, (_, i) => ({ type: `t.retry_${i}`, status: "queued" as const, lastError: "timeout", updatedAt: minutesAgo(i) })));
    const { problems } = await jobStats(h.db);
    expect(problems).toHaveLength(JOB_PROBLEMS_LIMIT);
    expect(problems.slice(0, -1).every((p) => p.status === "dead")).toBe(true);
    expect(problems.at(-1)).toMatchObject({ type: "t.retry_0" });
  });
});
