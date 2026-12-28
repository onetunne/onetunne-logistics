/**
 * Стабілізація перед запуском (пакет W): після розгортання, перезапуску чи збою на Render фонова робота виконується
 * рівно один раз. Оренда лідера `job-worker` (app_leases, modules/jobs/lease.server.ts) + обробник черги
 * (modules/jobs/worker.server.ts) + черга (queue.server.ts):
 * - завдання бере й ланцюжки планує лише власник оренди; втрачена оренда — захоплення одразу припиняється (перевірка
 *   оренди в тому самому запиті, що й захоплення);
 * - пауза після старту: попередній власник не звільнив оренду / рядка немає (перше розгортання з 818500a) — чекати;
 *   чисте звільнення (SIGTERM) — наступний екземпляр бере одразу;
 * - зупинка чекає поточне завдання й звільняє оренду;
 * - завдання невідомого типу лишається в черзі; dead через job.unknownType (стара версія) — відроджується один раз;
 * - покинуте завдання мертвого процесу (без пульсу) перехоплюється через 2 хв, а не 10; «зомбі» не перезапише стан;
 * - загублений ланцюжок за розкладом лідер поновлює сам (раз на 30 хв), без перезапуску сервера.
 * Годинник обробників — підставний (детерміновані паузи й строки); паралельні екземпляри (два пули з'єднань) — лише
 * PostgreSQL (TEST_DATABASE_URL). Мережевих запитів немає. Дані вигадані.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { openPostgres, type DatabaseHandle, type Db } from "~/db/client.server";
import { appLeases, auditLog, jobs, settings } from "~/db/schema";
import { DomainError } from "~/lib/errors";
import {
  acquireLease,
  JOB_WORKER_LEASE,
  LEASE_RENEW_MS,
  LEASE_TTL_MS,
  leadershipDecision,
  MISSING_LEASE_GRACE_MS,
  readLease,
  releaseLease,
  renewLease,
  UNRELEASED_LEASE_GRACE_MS,
} from "~/modules/jobs/lease.server";
import {
  claimJob,
  completeJob,
  enqueueJob,
  failJob,
  heartbeatJob,
  JOB_HEARTBEAT_MS,
  ORPHANED_JOB_MS,
  REVIVE_EVERY_MS,
  STALE_LOCK_MS,
  UNKNOWN_TYPE_ERROR,
} from "~/modules/jobs/queue.server";
import {
  createJobWorker,
  ENSURE_CHAINS_EVERY_MS,
  isRetryable,
  jobErrorMessage,
  newLeaseWorkerId,
  type JobHandlers,
  type JobWorker,
  type JobWorkerOptions,
} from "~/modules/jobs/worker.server";
import { ensureRecurringChains, scheduleRecurringJobs } from "~/server/production-runtime.server";
import { openTestDatabase } from "../helpers";

const PG = Boolean(process.env.TEST_DATABASE_URL);
const MIN = 60_000;

let handle: DatabaseHandle;
let db: Db;
let nowMs = 0;
const clock = () => new Date(nowMs);
let workers: JobWorker[] = [];

beforeAll(async () => {
  handle = await openTestDatabase();
  db = handle.db;
});
afterAll(async () => {
  await handle.close();
});
beforeEach(async () => {
  await db.delete(jobs);
  await db.delete(appLeases);
  await db.delete(auditLog);
  nowMs = Math.floor(Date.now() / 1000) * 1000;
  workers = [];
});
afterEach(() => {
  for (const w of workers) w.stop();
  vi.restoreAllMocks();
});

/** Другий пул з'єднань до тієї самої бази — другий екземпляр сервера (лише PostgreSQL). */
async function secondInstance(): Promise<DatabaseHandle> {
  const adminUrl = process.env.TEST_DATABASE_URL;
  if (!adminUrl) throw new Error("TEST_DATABASE_URL is required");
  const result = (await db.execute(sql`select current_database() as name`)) as unknown as { rows?: Array<{ name: string }> };
  const name = result.rows?.[0]?.name;
  if (!name) throw new Error("current_database() returned nothing");
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return openPostgres(url.toString(), { migrate: false });
}

/** Обробник з орендою на підставному годиннику; за замовчуванням процес стартував давно (паузи після старту минули). */
function leaseWorker(id: string, handlers: JobHandlers, opts: JobWorkerOptions = {}, on: Db = db): JobWorker {
  const w = createJobWorker(on, handlers, { workerId: id, now: clock, startedAtMs: nowMs - 60 * MIN, ...opts });
  workers.push(w);
  return w;
}

interface Run {
  type: string;
  by: string | null;
  payload: unknown;
}

function recorder(types: readonly string[]) {
  const runs: Run[] = [];
  const handlers: JobHandlers = Object.fromEntries(
    types.map((t) => [
      t,
      {
        run: async (job) => {
          runs.push({ type: job.type, by: job.lockedBy, payload: job.payload });
        },
      },
    ]),
  );
  return { runs, handlers };
}

async function enqueue(type: string, payload: Record<string, unknown> = {}, opts: { dedupeKey?: string; runAt?: Date } = {}) {
  await enqueueJob(db, type, payload, { runAt: opts.runAt ?? new Date(nowMs - 1000), dedupeKey: opts.dedupeKey });
}

async function statusOf(type: string) {
  return db
    .select({ status: jobs.status, attempts: jobs.attempts, lockedBy: jobs.lockedBy, lastError: jobs.lastError })
    .from(jobs)
    .where(eq(jobs.type, type));
}

function latch() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait: () => promise, open };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 10_000, what = "condition") {
  const until = Date.now() + timeoutMs;
  while (!(await cond())) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

describe("lease rules (pure)", () => {
  const base = { holder: "wl-me", nowMs: 1_000_000, startedAtMs: 1_000_000, graceMs: 90_000, missingGraceMs: 180_000 };

  it("timings: TTL 30 s, renewal every 10 s, grace 90 s (unreleased) and 180 s (no lease row — first deploy)", () => {
    expect(LEASE_TTL_MS).toBe(30_000);
    expect(LEASE_RENEW_MS).toBe(10_000);
    expect(UNRELEASED_LEASE_GRACE_MS).toBeGreaterThanOrEqual(90_000);
    expect(MISSING_LEASE_GRACE_MS).toBeGreaterThanOrEqual(UNRELEASED_LEASE_GRACE_MS);
    // Пульс набагато частіший за поріг «покинуте»; покинуте — коротше за старе правило 10 хв.
    expect(ORPHANED_JOB_MS).toBeGreaterThanOrEqual(10 * JOB_HEARTBEAT_MS);
    expect(ORPHANED_JOB_MS).toBeLessThan(STALE_LOCK_MS);
    expect(newLeaseWorkerId()).toMatch(/^wl-[0-9a-f-]{36}$/);
    expect(newLeaseWorkerId()).not.toBe(newLeaseWorkerId());
  });

  it("missing row: only after the missing-row grace from process start", () => {
    expect(leadershipDecision(null, { ...base, nowMs: base.startedAtMs + 179_999 })).toEqual({
      eligible: false,
      reason: "grace_missing",
      retryAtMs: base.startedAtMs + 180_000,
    });
    expect(leadershipDecision(null, { ...base, nowMs: base.startedAtMs + 180_000 })).toEqual({ eligible: true, previous: "missing" });
  });

  it("own or cleanly released lease: at once; live foreign lease: never before it expires", () => {
    const at = (holder: string, expiresMs: number) => ({ holder, expiresAt: new Date(expiresMs) });
    expect(leadershipDecision(at("wl-me", base.nowMs - 1), base)).toEqual({ eligible: true, previous: "self" });
    expect(leadershipDecision(at("released:wl-old", base.nowMs + 60_000), base)).toEqual({ eligible: true, previous: "released" });
    expect(leadershipDecision(at("wl-other", base.nowMs + 5_000), { ...base, startedAtMs: 0 })).toEqual({
      eligible: false,
      reason: "held",
      retryAtMs: base.nowMs + 5_000,
    });
  });

  it("expired foreign lease without a release: only after the grace from process start", () => {
    const expired = { holder: "w-crashed", expiresAt: new Date(base.nowMs - 10 * MIN) };
    expect(leadershipDecision(expired, { ...base, nowMs: base.startedAtMs + 89_999 })).toMatchObject({
      eligible: false,
      reason: "grace_unreleased",
    });
    expect(leadershipDecision(expired, { ...base, nowMs: base.startedAtMs + 90_000 })).toEqual({ eligible: true, previous: "expired" });
  });
});

describe("lease SQL", () => {
  it("acquire / renew / release: one holder at a time; a release frees the lease at once", async () => {
    const t0 = clock();
    const a = await acquireLease(db, JOB_WORKER_LEASE, "wl-A", t0);
    expect(a).toMatchObject({ holder: "wl-A" });
    expect(a?.expiresAt.getTime()).toBe(t0.getTime() + LEASE_TTL_MS);
    // Чужа діюча оренда: ні взяти, ні подовжити, ні звільнити.
    expect(await acquireLease(db, JOB_WORKER_LEASE, "wl-B", new Date(nowMs + 29_000))).toBeNull();
    expect(await renewLease(db, JOB_WORKER_LEASE, "wl-B", new Date(nowMs + 29_000))).toBeNull();
    expect(await releaseLease(db, JOB_WORKER_LEASE, "wl-B", new Date(nowMs + 29_000))).toBe(false);
    // Своя: подовження зберігає acquired_at.
    const renewed = await renewLease(db, JOB_WORKER_LEASE, "wl-A", new Date(nowMs + 10_000));
    expect(renewed?.expiresAt.getTime()).toBe(nowMs + 10_000 + LEASE_TTL_MS);
    const again = await acquireLease(db, JOB_WORKER_LEASE, "wl-A", new Date(nowMs + 20_000));
    expect(again?.acquiredAt.getTime()).toBe(t0.getTime());
    // Чисте звільнення → позначка released:, наступний бере одразу (до кінця колишнього строку).
    expect(await releaseLease(db, JOB_WORKER_LEASE, "wl-A", new Date(nowMs + 21_000))).toBe(true);
    expect((await readLease(db, JOB_WORKER_LEASE))?.holder).toBe("released:wl-A");
    expect(await renewLease(db, JOB_WORKER_LEASE, "wl-A", new Date(nowMs + 22_000))).toBeNull();
    const b = await acquireLease(db, JOB_WORKER_LEASE, "wl-B", new Date(nowMs + 22_000));
    expect(b).toMatchObject({ holder: "wl-B" });
    expect(b?.acquiredAt.getTime()).toBe(nowMs + 22_000);
    // Прострочена (без звільнення) — береться.
    expect(await acquireLease(db, JOB_WORKER_LEASE, "wl-C", new Date(nowMs + 22_000 + LEASE_TTL_MS))).toMatchObject({ holder: "wl-C" });
  });
});

describe("leader worker", () => {
  it("two workers on one database: only the lease holder claims; the other cannot claim even directly", async () => {
    const { runs, handlers } = recorder(["t"]);
    const a = leaseWorker("wl-A", handlers);
    const b = leaseWorker("wl-B", handlers);
    for (let i = 0; i < 5; i++) await enqueue("t", { i });
    expect(await a.step()).toBe(5);
    expect(a.isLeader()).toBe(true);
    for (let i = 0; i < 3; i++) await enqueue("t", { i: 10 + i });
    expect(await b.step()).toBe(0);
    expect(b.isLeader()).toBe(false);
    // Запит захоплення перевіряє оренду сам: процес без оренди нічого не візьме.
    expect(await claimJob(db, "wl-B", clock(), { types: ["t"], lease: JOB_WORKER_LEASE })).toBeNull();
    expect(await a.step()).toBe(3);
    expect(runs).toHaveLength(8);
    expect(new Set(runs.map((r) => r.by))).toEqual(new Set(["wl-A"]));
  });

  it("lease expiry: another instance takes over after the grace; the old leader notices and stops claiming", async () => {
    const { runs, handlers } = recorder(["t"]);
    const t0 = nowMs;
    const a = leaseWorker("wl-A", handlers);
    expect(await a.step()).toBe(0);
    expect(a.isLeader()).toBe(true);
    // A «завис» (без подовжень). B стартував щойно.
    const b = leaseWorker("wl-B", handlers, { startedAtMs: t0 - 1_000 });
    await enqueue("t", { n: 1 });
    nowMs = t0 + 20_000;
    expect(await b.step()).toBe(0); // оренда A ще діє
    nowMs = t0 + LEASE_TTL_MS + 1_000;
    expect(await b.step()).toBe(0); // прострочена, але без звільнення — пауза 90 с від старту B
    expect(b.isLeader()).toBe(false);
    expect(await statusOf("t")).toEqual([{ status: "queued", attempts: 0, lockedBy: null, lastError: null }]);
    nowMs = t0 - 1_000 + UNRELEASED_LEASE_GRACE_MS;
    expect(await b.step()).toBe(1);
    expect(b.isLeader()).toBe(true);
    expect(runs.map((r) => r.by)).toEqual(["wl-B"]);
    // A «прокинувся»: його подовження не вдається — лідерство втрачено, завдань не бере.
    await enqueue("t", { n: 2 });
    expect(await a.step()).toBe(0);
    expect(a.isLeader()).toBe(false);
    expect(await a.step()).toBe(0);
    expect(await b.step()).toBe(1);
    expect(runs.map((r) => r.by)).toEqual(["wl-B", "wl-B"]);
  });

  it("a stolen lease stops claiming at once (same query), even before the leader notices", async () => {
    const t0 = nowMs;
    const runs: number[] = [];
    const handlers: JobHandlers = {
      t: {
        run: async (job) => {
          runs.push((job.payload as { n: number }).n);
          if (runs.length === 1) {
            // Інший екземпляр забрав оренду, поки виконувалося перше завдання.
            await db
              .update(appLeases)
              .set({ holder: "wl-thief", expiresAt: new Date(t0 + 10 * MIN) })
              .where(eq(appLeases.name, JOB_WORKER_LEASE));
          }
        },
      },
    };
    const a = leaseWorker("wl-A", handlers);
    for (let n = 1; n <= 3; n++) await enqueue("t", { n }, { runAt: new Date(t0 - 10_000 + n) });
    expect(await a.step()).toBe(1);
    expect(runs).toEqual([1]);
    expect(a.isLeader()).toBe(true); // ще не помітив
    expect(await a.step()).toBe(0); // але взяти не може
    nowMs = t0 + LEASE_RENEW_MS;
    expect(await a.step()).toBe(0);
    expect(a.isLeader()).toBe(false);
    const rows = await db.select({ status: jobs.status, attempts: jobs.attempts }).from(jobs).where(eq(jobs.status, "queued"));
    expect(rows).toEqual([
      { status: "queued", attempts: 0 },
      { status: "queued", attempts: 0 },
    ]);
  });

  it("missing lease row (first deploy from a version without a lease): waits the missing-row grace", async () => {
    const { runs, handlers } = recorder(["t"]);
    const t0 = nowMs;
    const b = leaseWorker("wl-B", handlers, { startedAtMs: t0 }); // типові паузи
    await enqueue("t");
    nowMs = t0 + 1_000;
    expect(await b.step()).toBe(0);
    nowMs = t0 + MISSING_LEASE_GRACE_MS - 1;
    expect(await b.step()).toBe(0);
    expect(await readLease(db, JOB_WORKER_LEASE)).toBeNull();
    expect(runs).toHaveLength(0);
    nowMs = t0 + MISSING_LEASE_GRACE_MS;
    expect(await b.step()).toBe(1);
    expect((await readLease(db, JOB_WORKER_LEASE))?.holder).toBe("wl-B");
  });

  it("unreleased row (crash / SIGKILL): waits the grace from process start even if the lease expired long ago", async () => {
    const { runs, handlers } = recorder(["t"]);
    const t0 = nowMs;
    await db.insert(appLeases).values({ name: JOB_WORKER_LEASE, holder: "wl-crashed", expiresAt: new Date(t0 - 30 * MIN) });
    const b = leaseWorker("wl-B", handlers, { startedAtMs: t0 });
    await enqueue("t");
    nowMs = t0 + 1_000;
    expect(await b.step()).toBe(0);
    nowMs = t0 + UNRELEASED_LEASE_GRACE_MS - 1;
    expect(await b.step()).toBe(0);
    expect(runs).toHaveLength(0);
    nowMs = t0 + UNRELEASED_LEASE_GRACE_MS;
    expect(await b.step()).toBe(1);
  });

  it("clean release (SIGTERM): the next instance takes over at once, without the grace", async () => {
    const { runs, handlers } = recorder(["t"]);
    const a = leaseWorker("wl-A", handlers);
    expect(await a.step()).toBe(0);
    expect(await a.shutdown(1_000)).toEqual({ finished: true, released: true });
    expect(a.isLeader()).toBe(false);
    expect((await readLease(db, JOB_WORKER_LEASE))?.holder).toBe("released:wl-A");
    const b = leaseWorker("wl-B", handlers, { startedAtMs: nowMs }); // щойно стартував, типові паузи
    await enqueue("t");
    expect(await b.step()).toBe(1);
    expect(runs.map((r) => r.by)).toEqual(["wl-B"]);
  });

  it("unknown type (newer version's job) stays queued — never dead — on this code", async () => {
    const { runs, handlers } = recorder(["t"]);
    const a = leaseWorker("wl-A", handlers);
    await enqueue("future.type", { x: 1 });
    await enqueue("t");
    expect(await a.step()).toBe(1);
    expect(await a.step()).toBe(0);
    expect(runs.map((r) => r.type)).toEqual(["t"]);
    expect(await statusOf("future.type")).toEqual([{ status: "queued", attempts: 0, lockedBy: null, lastError: null }]);
    expect(await claimJob(db, "wl-A", clock(), { types: [] })).toBeNull();
    expect(await claimJob(db, "wl-A", clock(), { types: ["t"] })).toBeNull();
  });

  it("shutdown: stops claiming, waits for the running job, then releases the lease", async () => {
    const gate = latch();
    let entered = false;
    const done: string[] = [];
    const handlers: JobHandlers = {
      t: {
        run: async (job) => {
          entered = true;
          await gate.wait();
          done.push(job.id);
        },
      },
    };
    const a = leaseWorker("wl-A", handlers);
    await enqueue("t");
    const stepping = a.step();
    await waitFor(() => entered, 10_000, "job start");
    let stopped = false;
    const stopping = a.shutdown(10_000).then((r) => {
      stopped = true;
      return r;
    });
    await sleep(50);
    expect(stopped).toBe(false); // чекає поточне завдання
    expect((await readLease(db, JOB_WORKER_LEASE))?.holder).toBe("wl-A");
    gate.open();
    expect(await stopping).toEqual({ finished: true, released: true });
    expect(await stepping).toBe(1);
    expect(done).toHaveLength(1);
    expect(await statusOf("t")).toEqual([{ status: "succeeded", attempts: 1, lockedBy: null, lastError: null }]);
    expect((await readLease(db, JOB_WORKER_LEASE))?.holder).toBe("released:wl-A");
    // Після зупинки — нічого не бере.
    await enqueue("t2");
    expect(await a.step()).toBe(0);
    expect(await a.shutdown(10_000)).toEqual({ finished: true, released: true }); // повторний виклик — та сама зупинка
  });

  it("shutdown timeout: the lease is released anyway; the unfinished job stays running and can still complete", async () => {
    const gate = latch();
    let entered = false;
    const a = leaseWorker("wl-A", {
      t: {
        run: async () => {
          entered = true;
          await gate.wait();
        },
      },
    });
    await enqueue("t");
    const stepping = a.step();
    await waitFor(() => entered, 10_000, "job start");
    expect(await a.shutdown(30)).toEqual({ finished: false, released: true });
    expect(await statusOf("t")).toEqual([{ status: "running", attempts: 1, lockedBy: "wl-A", lastError: null }]);
    gate.open();
    expect(await stepping).toBe(1);
    expect(await statusOf("t")).toEqual([{ status: "succeeded", attempts: 1, lockedBy: null, lastError: null }]);
  });

  it("new leader schedules the recurring chains once; a follower never does; a failure is retried and logged without SQL", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    let failures = 1;
    const leadA = vi.fn(async () => {
      if (failures-- > 0) throw new Error("Failed query: insert into jobs (type) values ($1) params: secret-ish (test)");
    });
    const leadB = vi.fn(async () => {});
    const { runs, handlers } = recorder(["t"]);
    const a = leaseWorker("wl-A", handlers, { onLeadership: leadA });
    const b = leaseWorker("wl-B", handlers, { onLeadership: leadB });
    await enqueue("t");
    expect(await a.step()).toBe(1); // збій планування не зупиняє обробку
    expect(await b.step()).toBe(0);
    expect(await a.step()).toBe(0);
    expect(leadA).toHaveBeenCalledTimes(1); // повтор — не на кожному кроці, а через 5 с (далі довше, до 5 хв)
    nowMs += 5_000;
    expect(await a.step()).toBe(0);
    expect(await a.step()).toBe(0);
    expect(leadA).toHaveBeenCalledTimes(2); // вдалося — більше не викликається
    expect(leadB).not.toHaveBeenCalled();
    expect(runs).toHaveLength(1);
    const failed = lines.map((l) => JSON.parse(l) as { message: string; data?: Record<string, unknown> }).filter((l) => l.message === "job.leader_setup_failed");
    expect(failed).toEqual([expect.objectContaining({ data: { workerId: "wl-A", errorType: "Error", attempt: 1, retryInMs: 5_000 } })]);
    expect(lines.join("\n")).not.toMatch(/secret-ish|insert into/);
    // Новий лідер після звільнення — планує знову.
    await a.shutdown(1_000);
    expect(await b.step()).toBe(0);
    expect(leadB).toHaveBeenCalledTimes(1);
  });

  it("the timer loop (start) claims, renews and shuts down cleanly", async () => {
    const { runs, handlers } = recorder(["t"]);
    // Справжній годинник: цикл кроків і таймер подовження.
    const w = createJobWorker(db, handlers, { workerId: "wl-loop", startedAtMs: 0, intervalMs: 10, firstTickMs: 0, renewEveryMs: 20 });
    workers.push(w);
    await enqueueJob(db, "t", {}, { runAt: new Date(Date.now() - 1000) });
    w.start();
    await waitFor(() => runs.length === 1, 10_000, "job processed by the loop");
    const before = (await readLease(db, JOB_WORKER_LEASE))?.renewedAt.getTime() ?? 0;
    await waitFor(async () => ((await readLease(db, JOB_WORKER_LEASE))?.renewedAt.getTime() ?? 0) > before, 10_000, "lease renewal");
    expect(await w.shutdown(1_000)).toEqual({ finished: true, released: true });
    expect((await readLease(db, JOB_WORKER_LEASE))?.holder).toBe("released:wl-loop");
  });
});

describe("abandoned jobs: heartbeat, faster takeover, fencing", () => {
  async function insertRunning(type: string, lockedBy: string, lockedAgoMs: number) {
    await db.insert(jobs).values({
      type,
      status: "running",
      attempts: 1,
      lockedBy,
      lockedAt: new Date(nowMs - lockedAgoMs),
      runAt: new Date(nowMs - lockedAgoMs - 1000),
    });
  }

  it("a lease worker's job without heartbeat for 2 min is taken over; live or legacy ones are not (legacy: 10 min)", async () => {
    await insertRunning("dead", "wl-dead", ORPHANED_JOB_MS + 1_000);
    await insertRunning("alive", "wl-alive", 30_000);
    await insertRunning("legacy", "w-123-abcd", ORPHANED_JOB_MS + 1_000);
    await insertRunning("mine", "wl-B", ORPHANED_JOB_MS + 1_000);
    const claim = (type: string) => claimJob(db, "wl-B", clock(), { types: [type] });
    expect(await claim("dead")).toMatchObject({ type: "dead", lockedBy: "wl-B", attempts: 2 });
    expect(await claim("alive")).toBeNull();
    expect(await claim("legacy")).toBeNull();
    expect(await claim("mine")).toBeNull();
    nowMs += STALE_LOCK_MS; // старе правило для обробника без пульсу (818500a)
    expect(await claim("legacy")).toMatchObject({ type: "legacy", lockedBy: "wl-B", attempts: 2 });
  });

  it("the running job's heartbeat keeps it from being taken over while the handler works", async () => {
    const gate = latch();
    let entered = false;
    const a = leaseWorker("wl-A", {
      slow: {
        run: async () => {
          entered = true;
          await gate.wait();
        },
      },
    }, { heartbeatMs: 10 });
    await enqueue("slow");
    const t0 = nowMs;
    const stepping = a.step();
    await waitFor(() => entered, 10_000, "job start");
    nowMs = t0 + 90_000;
    await waitFor(
      async () => (await db.select({ at: jobs.lockedAt }).from(jobs).where(eq(jobs.type, "slow")))[0]?.at?.getTime() === t0 + 90_000,
      10_000,
      "heartbeat",
    );
    // Без пульсу (locked_at = t0) завдання вважалося б покинутим через 2 хв.
    expect(await claimJob(db, "wl-B", new Date(t0 + 90_000 + ORPHANED_JOB_MS - 1), { types: ["slow"] })).toBeNull();
    gate.open();
    expect(await stepping).toBe(1);
    expect(await statusOf("slow")).toEqual([{ status: "succeeded", attempts: 1, lockedBy: null, lastError: null }]);
  });

  it("a zombie (the old holder of a taken-over job) cannot complete, fail or heartbeat it", async () => {
    await enqueue("t");
    const old = await claimJob(db, "wl-A", clock(), { types: ["t"] });
    expect(old).not.toBeNull();
    nowMs += ORPHANED_JOB_MS + 1_000;
    const taken = await claimJob(db, "wl-B", clock(), { types: ["t"] });
    expect(taken).toMatchObject({ lockedBy: "wl-B", attempts: 2 });
    expect(await completeJob(db, old!)).toBe(false);
    expect(await failJob(db, old!, "boom", true)).toBe("lost");
    expect(await failJob(db, old!, "boom", false)).toBe("lost");
    expect(await heartbeatJob(db, old!, clock())).toBe(false);
    expect(await statusOf("t")).toEqual([{ status: "running", attempts: 2, lockedBy: "wl-B", lastError: null }]);
    expect(await completeJob(db, taken!)).toBe(true);
    expect(await statusOf("t")).toEqual([{ status: "succeeded", attempts: 2, lockedBy: null, lastError: null }]);
  });
});

describe("revival of jobs an older version marked dead as job.unknownType", () => {
  /** Точно як версія без оренди (818500a, runJobsOnce): невідомий тип → DomainError → jobErrorMessage → failJob → dead. */
  async function legacyKill(type: string) {
    await enqueue(type, { legacy: true });
    const job = await claimJob(db, "w-1-legacy", clock());
    expect(job?.type).toBe(type);
    const error = new DomainError("job.unknownType", 500, { type });
    expect(await failJob(db, job!, jobErrorMessage(error), isRetryable(error), clock())).toBe("dead");
  }

  async function insertDead(type: string, lastError: string, opts: { ageMs?: number; dedupeKey?: string } = {}) {
    await db.insert(jobs).values({
      type,
      status: "dead",
      attempts: 1,
      lastError,
      dedupeKey: opts.dedupeKey ?? null,
      runAt: new Date(nowMs - (opts.ageMs ?? MIN) - 1000),
      updatedAt: new Date(nowMs - (opts.ageMs ?? MIN)),
    });
  }

  const revivedAudits = () => db.select().from(auditLog).where(eq(auditLog.action, "jobs.unknown_type_revived"));

  it("the stored error of the old version is exactly job.unknownType", () => {
    expect(jobErrorMessage(new DomainError("job.unknownType", 500, { type: "monitoring.detect" }))).toBe(UNKNOWN_TYPE_ERROR);
  });

  it("the new leader requeues them once (attempts reset, one audit row); other dead jobs are left alone", async () => {
    await legacyKill("t");
    expect(await statusOf("t")).toEqual([{ status: "dead", attempts: 1, lockedBy: null, lastError: "job.unknownType" }]);
    await insertDead("t", "Shopify API error [500]"); // інша причина — рішення власника
    await insertDead("unknown.later", UNKNOWN_TYPE_ERROR); // досі невідомий тип
    await insertDead("t", UNKNOWN_TYPE_ERROR, { ageMs: 25 * 60 * MIN }); // старше доби
    await insertDead("t2", UNKNOWN_TYPE_ERROR, { dedupeKey: "chain-t2" }); // у черзі вже є таке саме
    await enqueue("t2", {}, { dedupeKey: "chain-t2", runAt: new Date(nowMs + 60 * MIN) });

    const { runs, handlers } = recorder(["t", "t2"]);
    const a = leaseWorker("wl-A", handlers);
    expect(await a.step()).toBe(1);
    expect(runs).toEqual([{ type: "t", by: "wl-A", payload: { legacy: true } }]);
    const t = await db.select({ status: jobs.status, attempts: jobs.attempts, lastError: jobs.lastError }).from(jobs).where(eq(jobs.type, "t"));
    expect(t).toEqual(
      expect.arrayContaining([
        { status: "succeeded", attempts: 1, lastError: null },
        { status: "dead", attempts: 1, lastError: "Shopify API error [500]" },
        { status: "dead", attempts: 1, lastError: UNKNOWN_TYPE_ERROR },
      ]),
    );
    expect(await db.select({ status: jobs.status }).from(jobs).where(eq(jobs.type, "unknown.later"))).toEqual([{ status: "dead" }]);
    const t2 = await db.select({ status: jobs.status }).from(jobs).where(eq(jobs.type, "t2"));
    expect(t2.map((r) => r.status).sort()).toEqual(["failed", "queued"]);
    const audits = await revivedAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorType: "system", entityType: "jobs", details: { revived: 1, superseded: 1, types: ["t", "t2"] } });

    // Повторні проходи нічого не змінюють.
    nowMs += REVIVE_EVERY_MS;
    expect(await a.step()).toBe(0);
    expect(await revivedAudits()).toHaveLength(1);
  });

  it("jobs the old version kills after the new leader started are revived on the next periodic pass", async () => {
    const { runs, handlers } = recorder(["t"]);
    const a = leaseWorker("wl-A", handlers);
    expect(await a.step()).toBe(0);
    await legacyKill("t"); // стара версія ще працює (до SIGKILL)
    expect(await a.step()).toBe(0);
    expect(await statusOf("t")).toMatchObject([{ status: "dead" }]);
    nowMs += REVIVE_EVERY_MS;
    expect(await a.step()).toBe(1);
    expect(runs).toHaveLength(1);
    expect(await statusOf("t")).toEqual([{ status: "succeeded", attempts: 1, lockedBy: null, lastError: null }]);
    expect(await revivedAudits()).toHaveLength(1);
  });

  it("a follower never revives", async () => {
    await db.insert(appLeases).values({ name: JOB_WORKER_LEASE, holder: "wl-other", expiresAt: new Date(nowMs + 60_000) });
    await legacyKill("t");
    const { handlers } = recorder(["t"]);
    const b = leaseWorker("wl-B", handlers);
    expect(await b.step()).toBe(0);
    expect(await statusOf("t")).toMatchObject([{ status: "dead" }]);
    expect(await revivedAudits()).toHaveLength(0);
  });
});

describe("recurring chains are not doubled", () => {
  async function queuedChains() {
    return db
      .select({ key: jobs.dedupeKey, type: jobs.type, n: sql<number>`count(*)::int` })
      .from(jobs)
      .where(eq(jobs.status, "queued"))
      .groupBy(jobs.dedupeKey, jobs.type);
  }

  it("scheduling twice keeps one queued job per chain, including the stuck «creating» check", async () => {
    await scheduleRecurringJobs(db);
    const first = await queuedChains();
    await scheduleRecurringJobs(db);
    const second = await queuedChains();
    expect(second).toEqual(expect.arrayContaining(first));
    expect(second).toHaveLength(first.length);
    for (const chain of second) {
      expect(chain.key, `${chain.type} has a dedupe key`).not.toBeNull();
      expect(chain.n, chain.type).toBe(1);
    }
    expect(second.map((c) => c.type)).toContain("shipments.reconcile_stuck");
  });

  /** Ланки в черзі: ключ → коли запуск (ключів не більше одного — частковий унікальний індекс). */
  async function links() {
    const rows = await db.select({ key: jobs.dedupeKey, runAt: jobs.runAt }).from(jobs).where(eq(jobs.status, "queued"));
    return new Map(rows.map((r) => [String(r.key), r.runAt.getTime()]));
  }

  it("the same leader restores a removed or dead chain within 30 min; waiting links are not moved and nothing is doubled", async () => {
    expect(ENSURE_CHAINS_EVERY_MS).toBe(30 * MIN);
    const { handlers } = recorder(["t"]);
    const onLeadership = vi.fn(() => scheduleRecurringJobs(db));
    const a = leaseWorker("wl-A", handlers, { onLeadership, onEnsure: () => ensureRecurringChains(db) });
    await a.step();
    const before = await links();
    expect(before.size).toBeGreaterThan(10);
    // Одна ланка зникла, друга стала «не виконано» — сам ланцюжок уже не відновиться.
    await db.delete(jobs).where(eq(jobs.type, "monitoring.detect"));
    await db.update(jobs).set({ status: "dead", lastError: "boom" }).where(eq(jobs.type, "finance.reconcile_scheduled"));

    nowMs += ENSURE_CHAINS_EVERY_MS - 1_000;
    await a.step();
    expect((await links()).size).toBe(before.size - 2);
    nowMs += 1_000;
    await a.step();
    const after = await links();
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
    const restored = ["monitoring.detect", "finance.reconcile_scheduled"];
    const restoredKeys = (await db.select({ key: jobs.dedupeKey, type: jobs.type, status: jobs.status }).from(jobs))
      .filter((r) => restored.includes(r.type) && r.status === "queued")
      .map((r) => String(r.key));
    expect(restoredKeys).toHaveLength(2);
    for (const [key, runAt] of after) if (!restoredKeys.includes(key)) expect(runAt, key).toBe(before.get(key));
    // Це той самий лідер, а не повторне планування після вступу.
    expect(onLeadership).toHaveBeenCalledTimes(1);

    // Далі — теж раз на 30 хв; повторні поновлення рядків не додають.
    const rows = async () => (await db.select({ id: jobs.id }).from(jobs)).length;
    const count = await rows();
    for (let i = 0; i < 3; i++) {
      nowMs += ENSURE_CHAINS_EVERY_MS;
      await a.step();
    }
    expect(await rows()).toBe(count);
  });

  it("the stock push sweep is a chain only while the push to Shopify is switched on", async () => {
    await db.delete(settings);
    await ensureRecurringChains(db);
    expect((await queuedChains()).map((c) => c.type)).not.toContain("inventory.push");
    await db.insert(settings).values({ key: "warehouse", value: { shopifyPush: "deltas" }, updatedBy: "test" });
    try {
      await ensureRecurringChains(db);
      expect((await queuedChains()).filter((c) => c.type === "inventory.push")).toMatchObject([{ n: 1 }]);
    } finally {
      await db.delete(settings);
    }
  });

  it("a failed renewal does not stop the jobs: it is logged without SQL and repeated in 30 min; only the leader renews", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const renewA = vi.fn(async () => {
      throw new Error("Failed query: insert into jobs (type) values ($1) params: secret-ish (test)");
    });
    const renewB = vi.fn(async () => {});
    let ready = false;
    const { runs, handlers } = recorder(["t"]);
    const a = leaseWorker("wl-A", handlers, {
      onLeadership: async () => {
        if (!ready) throw new Error("not yet (test)");
      },
      onEnsure: renewA,
    });
    const b = leaseWorker("wl-B", handlers, { onEnsure: renewB });
    // Поки планування після вступу не вдалося, діє його власний (частіший) повтор — поновлення ще не потрібне.
    await a.step();
    nowMs += ENSURE_CHAINS_EVERY_MS - 1_000;
    await a.step();
    expect(renewA).not.toHaveBeenCalled();
    ready = true;
    nowMs += 5 * MIN;
    await a.step();
    expect(renewA).not.toHaveBeenCalled();

    nowMs += ENSURE_CHAINS_EVERY_MS;
    await enqueue("t");
    expect(await a.step()).toBe(1);
    expect(renewA).toHaveBeenCalledTimes(1);
    expect(await a.step()).toBe(0); // не на кожному кроці
    expect(renewA).toHaveBeenCalledTimes(1);
    nowMs += ENSURE_CHAINS_EVERY_MS;
    await enqueue("t");
    expect(await a.step()).toBe(1);
    expect(renewA).toHaveBeenCalledTimes(2);
    expect(runs).toHaveLength(2);
    expect(await b.step()).toBe(0);
    expect(renewB).not.toHaveBeenCalled();
    const failed = lines.map((l) => JSON.parse(l) as { message: string; data?: Record<string, unknown> }).filter((l) => l.message === "job.ensure_failed");
    expect(failed.map((l) => l.data)).toEqual([
      { workerId: "wl-A", errorType: "Error" },
      { workerId: "wl-A", errorType: "Error" },
    ]);
    expect(lines.join("\n")).not.toMatch(/secret-ish|insert into/);
  });
});

describe.skipIf(!PG)("two instances at once (PostgreSQL)", () => {
  let other: DatabaseHandle;
  beforeAll(async () => {
    other = await secondInstance();
  });
  afterAll(async () => {
    await other.close();
  });

  it("simultaneous acquisition: exactly one instance gets the lease (free row, expired row)", async () => {
    for (let i = 0; i < 15; i++) {
      const name = `race-${i}`;
      if (i % 2 === 1) await db.insert(appLeases).values({ name, holder: "wl-old", expiresAt: new Date(nowMs - 1_000) });
      const [x, y] = await Promise.all([acquireLease(db, name, "wl-1", clock()), acquireLease(other.db, name, "wl-2", clock())]);
      expect([x, y].filter(Boolean)).toHaveLength(1);
      const row = await readLease(db, name);
      expect([x?.holder, y?.holder]).toContain(row?.holder);
    }
  });

  it("two running worker loops: every job runs exactly once, one at a time, all by the leader", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const by: string[] = [];
    const handlers: JobHandlers = {
      t: {
        run: async (job) => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await sleep(2);
          by.push(job.lockedBy ?? "");
          inFlight--;
        },
      },
    };
    const opts = { startedAtMs: 0, intervalMs: 5, firstTickMs: 0, limit: 3 };
    const w1 = createJobWorker(db, handlers, { workerId: "wl-one", ...opts });
    const w2 = createJobWorker(other.db, handlers, { workerId: "wl-two", ...opts });
    workers.push(w1, w2);
    for (let i = 0; i < 30; i++) await enqueueJob(db, "t", { i }, { runAt: new Date(Date.now() - 1000) });
    w1.start();
    w2.start();
    await waitFor(
      async () => (await db.select({ n: sql<number>`count(*)::int` }).from(jobs).where(eq(jobs.status, "succeeded")))[0]?.n === 30,
      20_000,
      "all jobs done",
    );
    expect([w1.isLeader(), w2.isLeader()].filter(Boolean)).toHaveLength(1);
    const [leader, follower] = w1.isLeader() ? [w1, w2] : [w2, w1];
    // Спершу послідовник (інакше він міг би взяти щойно звільнену оренду до власної зупинки).
    expect(await follower.shutdown(2_000)).toEqual({ finished: true, released: false });
    expect(await leader.shutdown(2_000)).toEqual({ finished: true, released: true });
    expect(by).toHaveLength(30);
    expect(new Set(by)).toEqual(new Set([leader.workerId]));
    expect(maxInFlight).toBe(1);
    const attempts = await db.select({ attempts: jobs.attempts }).from(jobs).where(eq(jobs.type, "t"));
    expect(attempts.every((r) => r.attempts === 1)).toBe(true);
  });

  it("both instances schedule the recurring chains at the same moment: still one queued job per chain", async () => {
    await Promise.all([scheduleRecurringJobs(db), scheduleRecurringJobs(other.db)]);
    const rows = await db
      .select({ key: jobs.dedupeKey, n: sql<number>`count(*)::int` })
      .from(jobs)
      .where(eq(jobs.status, "queued"))
      .groupBy(jobs.dedupeKey);
    expect(rows.length).toBeGreaterThan(5);
    for (const r of rows) expect(r.n, String(r.key)).toBe(1);
    const stuck = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(jobs)
      .where(and(eq(jobs.type, "shipments.reconcile_stuck"), eq(jobs.status, "queued")));
    expect(stuck[0]?.n).toBe(1);
  });
});
