/**
 * Помилки інтеграцій (INTEGRATION_ERROR: shopify / carrier / telegram) і фонове завдання monitoring.detect — PGlite
 * (PostgreSQL з TEST_DATABASE_URL), чиста база, явний момент проходу:
 * - збої за останні 6 год: невдалі спроби фонових завдань інтеграції (dead / queued з помилкою), накладні з невідомим
 *   результатом і «перевізник недоступний», надсилання черги сповіщень, що не вдалося через канал; відкриття — від 3 збоїв,
 *   рівень — 6 / 9; не інтеграційні завдання й старі збої не рахуються; відкрита лишається, поки у вікні є збій, потім
 *   закривається автоматично;
 * - ланцюжок monitoring.detect: у черзі щонайбільше одне очікуване завдання; обробник ставить наступне й робить прохід.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { issues, jobs, messengerLinks, messengerOutbox, orders } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { claimJob, enqueueJob, failJob, JOB_SUPERSEDED_ERROR_PREFIX } from "~/modules/jobs/queue.server";
import { runJobsOnce } from "~/modules/jobs/worker.server";
import { INTEGRATION_FAILURE_THRESHOLD, INTEGRATION_WINDOW_HOURS, loadIntegrationHealth } from "~/modules/monitoring/detector.server";
import { MONITORING_DETECT_INTERVAL_MS, MONITORING_JOB } from "~/modules/monitoring/jobs";
import { createMonitoringJobHandlers, scheduleMonitoringDetect } from "~/modules/monitoring/jobs.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import { HOUR, addJob, addOrder, addShipment, at, clean, detect, eventsOf, integrationIssue, issueById, resetMonitoring } from "./helpers";

const NOW = new Date("2026-11-25T12:00:00Z");
const MIN = 60 * 1000;

describe("integration errors", () => {
  let env: TestEnv;
  let linkId = "";

  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
    const [link] = await env.handle.db
      .insert(messengerLinks)
      .values({ channel: "telegram", actorId: "demo-owner", actorRole: "owner", address: "sim-monitoring-health" })
      .returning({ id: messengerLinks.id });
    linkId = link!.id;
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(async () => {
    await clean(env);
    await resetMonitoring(env);
  });

  it("Shopify: failed attempts of integration jobs in the window open the issue from 3; non-integration and old failures do not count", async () => {
    expect(INTEGRATION_WINDOW_HOURS).toBe(6);
    expect(INTEGRATION_FAILURE_THRESHOLD).toBe(3);
    await addJob(env, { type: "shopify.sync_order", status: "queued", attempts: 1, at: at(NOW, -1 * HOUR) });
    await addJob(env, { type: "bulk.run", status: "dead", attempts: 6, at: at(NOW, -1 * HOUR) });
    await addJob(env, { type: "monitoring.detect", status: "dead", attempts: 3, at: at(NOW, -1 * HOUR) });
    await addJob(env, { type: "tracking.poll", status: "dead", attempts: 6, at: at(NOW, -7 * HOUR) });
    await addJob(env, { type: "shopify.sync_product", status: "succeeded", attempts: 2, at: at(NOW, -1 * HOUR) });
    await addJob(env, { type: "shopify.sync_product", status: "queued", attempts: 0, lastError: null, at: at(NOW, -1 * HOUR) });
    expect((await detect(env, NOW)).opened).toBe(0);
    expect(await integrationIssue(env, "shopify")).toBeNull();
    expect(await integrationIssue(env, "carrier")).toBeNull();

    await addJob(env, { type: "inventory.push", status: "dead", attempts: 2, at: at(NOW, -2 * HOUR) });
    expect((await detect(env, NOW)).opened).toBe(1);
    const issue = (await integrationIssue(env, "shopify"))!;
    expect(issue).toMatchObject({
      code: "INTEGRATION_ERROR",
      orderId: null,
      severity: "error",
      priority: 3,
      level: 1,
      params: { count: 3, hours: 6, threshold: 3, lastAt: at(NOW, -1 * HOUR).toISOString() },
    });
    const [opened] = await eventsOf(env, issue.id);
    expect(opened).toMatchObject({ type: "opened", orderId: null, params: { level: 1, value: 3, threshold: 3, unit: "count" } });

    // Ще одне завдання вичерпало спроби → 9 збоїв → рівень 3.
    await addJob(env, { type: "shopify.sync_order", status: "dead", attempts: 6, at: at(NOW, -30 * MIN) });
    expect((await detect(env, NOW)).worsened).toBe(1);
    expect(await issueById(env, issue.id)).toMatchObject({ level: 3, priority: 3, params: { count: 9 } });

    // +5 год: збої «-1 год» і «-30 хв» ще у вікні (7) → покращилось, відкрита.
    expect((await detect(env, at(NOW, 5 * HOUR))).improved).toBe(1);
    expect(await issueById(env, issue.id)).toMatchObject({ status: "open", level: 2, params: { count: 7 } });
    // Новий збій (+5 год 30 хв, 1 спроба); +5 год 45 хв у вікні лише він — менше порогу, але відкрита проблема не
    // «мерехтить» біля порогу.
    await addJob(env, { type: "shopify.sync_order", status: "queued", attempts: 1, at: at(NOW, 5 * HOUR + 30 * MIN) });
    await detect(env, at(NOW, 5 * HOUR + 45 * MIN));
    expect(await issueById(env, issue.id)).toMatchObject({ status: "open", level: 1, params: { count: 1 } });
    // +11 год 31 хв: у вікні збоїв немає → закрито автоматично.
    expect((await detect(env, at(NOW, 11 * HOUR + 31 * MIN))).resolved).toBe(1);
    expect(await issueById(env, issue.id)).toMatchObject({ status: "resolved", resolvedBy: "system", resolution: "auto_resolved" });
  });

  it("carrier: unknown-outcome waybills and «carrier unavailable» in the window", async () => {
    for (let i = 0; i < 2; i++) {
      const o = await addOrder(env, { placedAt: at(NOW, -3 * HOUR), status: "awaiting_review" });
      await addShipment(env, o.id, { createdAt: at(NOW, -2 * HOUR), status: "unknown", updatedAt: at(NOW, -2 * HOUR) });
    }
    await detect(env, NOW);
    expect(await integrationIssue(env, "carrier")).toBeNull();
    const o = await addOrder(env, { placedAt: at(NOW, -3 * HOUR), status: "awaiting_review" });
    await env.handle.db.insert(issues).values({
      orderId: o.id,
      code: "CARRIER_UNAVAILABLE",
      severity: "warning",
      params: { carrier: "Test" },
      fingerprint: `${o.id}:CARRIER_UNAVAILABLE:t`,
      createdAt: at(NOW, -1 * HOUR),
      updatedAt: at(NOW, -1 * HOUR),
    });
    await detect(env, NOW);
    expect(await integrationIssue(env, "carrier")).toMatchObject({ level: 1, priority: 3, params: { count: 3 } });
    expect(await integrationIssue(env, "shopify")).toBeNull();
    expect(await integrationIssue(env, "telegram")).toBeNull();
  });

  it("telegram: channel send failures count; internal errors (invalid payload / render) and rate limits do not", async () => {
    const row = (n: number, status: "failed" | "pending", errorCode: string, attempts = 1) => ({
      channel: "telegram" as const,
      linkId,
      kind: "new_order" as const,
      dedupeKey: `health:${status}:${errorCode}:${n}`,
      payload: {},
      status,
      attempts,
      nextAttemptAt: at(NOW, -1 * HOUR),
      createdAt: at(NOW, -1 * HOUR),
      errorCode,
    });
    await env.handle.db.insert(messengerOutbox).values([
      ...[1, 2, 3, 4, 5].map((n) => row(n, "failed", "invalid_payload")),
      row(6, "failed", "render_failed"),
      row(7, "pending", "rate_limited"),
      row(8, "failed", "network"),
      row(9, "pending", "network", 2),
    ]);
    await detect(env, NOW);
    expect(await integrationIssue(env, "telegram")).toBeNull();
    await env.handle.db.insert(messengerOutbox).values(row(10, "failed", "forbidden"));
    await detect(env, NOW);
    expect(await integrationIssue(env, "telegram")).toMatchObject({ level: 1, params: { count: 3 } });
    const health = await loadIntegrationHealth(env.handle.db, NOW);
    expect(health.find((h) => h.integration === "telegram")?.count).toBe(3);
  });

  it("a recurring Shopify job that fails every run (its next run already queued) opens the issue; retired failed rows do not", async () => {
    // Періодичне завдання спершу ставить наступний запуск, тож його збій завершується як «замінене» (failed), а не
    // dead / queued. Раніше такі збої не рахувались — завдання могло падати щогодини без жодної тривоги.
    const type = "shopify.fulfillment_refresh";
    for (const hoursAgo of [5, 3, 1]) {
      const when = at(NOW, -hoursAgo * HOUR);
      await enqueueJob(env.handle.db, type, {}, { dedupeKey: type, runAt: when });
      const job = (await claimJob(env.handle.db, "w", when))!;
      expect(job.type).toBe(type);
      await enqueueJob(env.handle.db, type, {}, { dedupeKey: type, runAt: at(when, HOUR) });
      expect(await failJob(env.handle.db, job, "ShopifyApiError: Shopify request failed (503)", true, when)).toBe("superseded");
      const [row] = await env.handle.db.select().from(jobs).where(eq(jobs.id, job.id));
      expect(row).toMatchObject({ status: "failed", lastError: `${JOB_SUPERSEDED_ERROR_PREFIX}ShopifyApiError: Shopify request failed (503)` });
      // Наступний запуск (у черзі) «виконується» далі в циклі — прибираємо, щоб наступна ітерація поставила свій.
      await env.handle.db.delete(jobs).where(and(eq(jobs.type, type), eq(jobs.status, "queued")));
    }
    // Рядки failed, що не є збоєм (повтор «мертвих» власником, відновлення копії): не рахуються.
    await addJob(env, { type: "shopify.sync_order", status: "failed", lastError: "Error: fictional failure", at: at(NOW, -1 * HOUR) });
    await addJob(env, { type: "inventory.push", status: "failed", lastError: "backup.restored", at: at(NOW, -1 * HOUR) });
    expect((await loadIntegrationHealth(env.handle.db, NOW)).find((h) => h.integration === "shopify")?.count).toBe(3);
    expect((await detect(env, NOW)).opened).toBe(1);
    expect(await integrationIssue(env, "shopify")).toMatchObject({ code: "INTEGRATION_ERROR", level: 1, params: { count: 3 } });
  });
});

describe("monitoring.detect job (dedupe chain)", () => {
  let env: TestEnv;

  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });

  const queued = () =>
    env.handle.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.type, MONITORING_JOB.detect), eq(jobs.status, "queued")));

  it("at most one queued pass; the handler schedules the next one first and then runs the detector as the system", async () => {
    const now = new Date();
    expect(await scheduleMonitoringDetect(env.handle.db, { now, delayMs: 0 })).toBe(true);
    expect(await scheduleMonitoringDetect(env.handle.db, { now, delayMs: 0 })).toBe(false);
    const rows = await queued();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ dedupeKey: MONITORING_JOB.detect, maxAttempts: 3 });

    // Замовлення без накладної понад поріг → прохід обробника відкриває проблему.
    const o = await addOrder(env, { placedAt: new Date(now.getTime() - 30 * HOUR) });
    const handlers = createMonitoringJobHandlers({ db: env.handle.db, serviceContext: () => env.ctx(SYSTEM_ACTOR) });
    expect(await runJobsOnce(env.handle.db, handlers, { limit: 1 })).toBe(1);
    const [done] = await env.handle.db.select().from(jobs).where(eq(jobs.id, rows[0]!.id));
    expect(done!.status).toBe("succeeded");
    const next = await queued();
    expect(next).toHaveLength(1);
    expect(next[0]!.id).not.toBe(rows[0]!.id);
    expect(next[0]!.runAt.getTime()).toBeGreaterThanOrEqual(now.getTime() + MONITORING_DETECT_INTERVAL_MS - 5_000);
    const [issue] = await env.handle.db.select().from(issues).where(and(eq(issues.orderId, o.id), eq(issues.code, "MONITOR_NO_WAYBILL")));
    expect(issue).toMatchObject({ status: "open", level: 1 });
    // Наступний ще не настав — обробник нічого не бере.
    expect(await runJobsOnce(env.handle.db, handlers, { limit: 1 })).toBe(0);
    await env.handle.db.delete(orders);
  });
});
