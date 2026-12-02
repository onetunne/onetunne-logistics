/**
 * Етап 6, WP10: знімки за розкладом (docs/stage6-design.md §13.1) — `finance.snapshot_scheduled` щогодини →
 * `finance.snapshot {kind, from}` для кожного завершеного періоду без знімка (учора й кілька днів назад, минулий
 * ISO-тиждень, минулий місяць — після 06:00 Києва), у валюті звітності, джерело scheduled, не остаточний:
 * - чисті правила періодів (межі 06:00, тиждень, місяць, перехід часу);
 * - ланцюжок ідемпотентний: повторна ланка й повторна постановка не створюють дублікатів (dedupe), вимкнений перемикач —
 *   нічого не ставить, але ланцюжок триває; уже наявний знімок (будь-якого джерела) — період пропускається;
 * - обробник знімка ідемпотентний: повтор — «exists», без нової версії; до 06:00 — «not_ready»; некоректне
 *   навантаження — помилка без повтору;
 * - модуль завдань реєструє рівно свої два обробники (FINANCE_JOB_OWNER).
 * PGlite; TEST_DATABASE_URL — PostgreSQL (гонка версій — snapshots-race-pg.test.ts).
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { FINANCE_JOB, FINANCE_JOB_OWNER, financeJobDedupe } from "~/modules/finance/jobs";
import { getFinanceSettings, saveFinanceSettings } from "~/modules/finance/core/settings.server";
import { ensureSchedules, handlers, runScheduledSnapshot, runSnapshotScheduled, SNAPSHOT_FIRST_DELAY_MS } from "~/modules/finance-reports/jobs.server";
import { duePeriods, reportPeriodOf, scheduledReadyAt, shiftReportPeriod, SCHEDULED_DAY_CATCHUP, customReportPeriod, isCanonicalPeriod, reportPeriodKey } from "~/modules/finance-reports/periods";
import { businessDayStart } from "~/modules/warehouse/dates";
import { OWNER, createTestEnv, type TestEnv } from "../../helpers";

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv();
});
afterAll(async () => {
  await env?.close();
});
const db = () => env.handle.db;
/** Момент: дата Києва + година Києва. */
const at = (date: string, hour: number, minute = 0) => new Date(businessDayStart(date).getTime() + (hour * 60 + minute) * 60_000);

describe("periods (pure)", () => {
  it("report periods: day, ISO week Mon–Sun, month, year; custom ≤ 5 years; canonical check; navigation", () => {
    expect(reportPeriodOf("day", "2026-11-27")).toEqual({ from: "2026-11-27", to: "2026-11-27" });
    expect(reportPeriodOf("week", "2026-11-27")).toEqual({ from: "2026-11-23", to: "2026-11-29" });
    expect(reportPeriodOf("week", "2027-01-01")).toEqual({ from: "2026-12-28", to: "2027-01-03" });
    expect(reportPeriodOf("month", "2026-02-15")).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(reportPeriodOf("year", "2026-06-30")).toEqual({ from: "2026-01-01", to: "2026-12-31" });
    expect(customReportPeriod("2026-11-30", "2026-11-01")).toBeNull();
    expect(customReportPeriod("2020-01-01", "2026-11-01")).toBeNull();
    expect(customReportPeriod("2026-10-05", "2026-11-04")).toEqual({ from: "2026-10-05", to: "2026-11-04" });
    expect(isCanonicalPeriod("month", { from: "2026-11-01", to: "2026-11-30" })).toBe(true);
    expect(isCanonicalPeriod("month", { from: "2026-11-01", to: "2026-11-29" })).toBe(false);
    expect(isCanonicalPeriod("week", { from: "2026-11-24", to: "2026-11-30" })).toBe(false);
    expect(shiftReportPeriod("month", { from: "2026-01-01", to: "2026-01-31" }, -1)).toEqual({ from: "2025-12-01", to: "2025-12-31" });
    expect(shiftReportPeriod("custom", { from: "2026-11-01", to: "2026-11-10" }, 1)).toEqual({ from: "2026-11-11", to: "2026-11-20" });
    expect(reportPeriodKey("week", { from: "2026-11-23", to: "2026-11-29" })).toBe("week:2026-W48");
  });

  it("due periods become ready at 06:00 Kyiv of the next day / Monday / the 1st (also across the DST change)", () => {
    // Понеділок 30.11.2026 05:59 — ще ні тиждень, ні учора; 06:00 — обидва.
    // (Жовтень — минулий місяць — готовий ще з 01.11 06:00.)
    expect(duePeriods(at("2026-11-30", 5, 59))).toEqual([
      { kind: "day", from: "2026-11-28", to: "2026-11-28" },
      { kind: "day", from: "2026-11-27", to: "2026-11-27" },
      { kind: "month", from: "2026-10-01", to: "2026-10-31" },
    ]);
    const mon = duePeriods(at("2026-11-30", 6, 0));
    expect(mon.map((p) => `${p.kind}:${p.from}`)).toEqual(["day:2026-11-29", "day:2026-11-28", "day:2026-11-27", "week:2026-11-23", "month:2026-10-01"]);
    // 1-ше число: минулий місяць — після 06:00.
    expect(duePeriods(at("2026-12-01", 5, 0)).some((p) => p.kind === "month")).toBe(false);
    expect(duePeriods(at("2026-12-01", 6, 30)).filter((p) => p.kind !== "day")).toEqual([
      { kind: "week", from: "2026-11-23", to: "2026-11-29" },
      { kind: "month", from: "2026-11-01", to: "2026-11-30" },
    ]);
    expect(duePeriods(at("2026-12-01", 6, 30)).filter((p) => p.kind === "day")).toHaveLength(SCHEDULED_DAY_CATCHUP);
    // Перехід на зимовий час 25.10.2026: готовність 26.10 06:00 Києва (UTC+2).
    expect(scheduledReadyAt({ from: "2026-10-25", to: "2026-10-25" }).toISOString()).toBe("2026-10-26T04:00:00.000Z");
    expect(scheduledReadyAt({ from: "2026-07-01", to: "2026-07-01" }).toISOString()).toBe("2026-07-02T03:00:00.000Z");
  });
});

describe("scheduled snapshot jobs", () => {
  const jobsOf = async (type: string) => db().select().from(schema.jobs).where(and(eq(schema.jobs.type, type), eq(schema.jobs.status, "queued")));

  it("the module registers exactly its two handlers; ensureSchedules queues the chain once (no throw)", async () => {
    const h = handlers({ db: db(), serviceContext: () => env.ctx(SYSTEM_ACTOR), admin: async () => (async () => ({})) as never });
    expect(Object.keys(h).sort()).toEqual([FINANCE_JOB.snapshot, FINANCE_JOB.snapshotScheduled].sort());
    for (const name of Object.keys(h)) expect(FINANCE_JOB_OWNER[name as keyof typeof FINANCE_JOB_OWNER]).toBe("finance-reports");
    const before = Date.now();
    await ensureSchedules(db());
    await ensureSchedules(db());
    const chain = await jobsOf(FINANCE_JOB.snapshotScheduled);
    expect(chain).toHaveLength(1);
    expect(chain[0]!.dedupeKey).toBe(financeJobDedupe.snapshotScheduled());
    expect(chain[0]!.runAt.getTime()).toBeGreaterThanOrEqual(before + SNAPSHOT_FIRST_DELAY_MS - 1000);
  });

  it("a chain link queues one finance.snapshot per due period without a snapshot (dedupe; re-run adds nothing) and the next link", async () => {
    await db().delete(schema.jobs);
    const now = at("2026-12-01", 7);
    const r1 = await runSnapshotScheduled(db(), now);
    expect(r1).toEqual({ status: "checked", enqueued: SCHEDULED_DAY_CATCHUP + 2, existing: 0 });
    const r2 = await runSnapshotScheduled(db(), now);
    expect(r2).toEqual({ status: "checked", enqueued: 0, existing: 0 });
    const queued = await jobsOf(FINANCE_JOB.snapshot);
    expect(queued.map((j) => j.dedupeKey).sort()).toEqual(
      [
        financeJobDedupe.snapshot("day", "2026-11-30"),
        financeJobDedupe.snapshot("day", "2026-11-29"),
        financeJobDedupe.snapshot("day", "2026-11-28"),
        financeJobDedupe.snapshot("week", "2026-11-23"),
        financeJobDedupe.snapshot("month", "2026-11-01"),
      ].sort(),
    );
    for (const j of queued) expect(Object.keys(j.payload as object).sort()).toEqual(["from", "kind"]);
    expect(await jobsOf(FINANCE_JOB.snapshotScheduled)).toHaveLength(1);
  });

  it("the snapshot handler saves once (scheduled, not final, reporting currency); a repeat is «exists»; before 06:00 — «not_ready»; a bad payload fails without a retry", async () => {
    const ctx = { ...env.ctx(SYSTEM_ACTOR), now: () => at("2026-12-01", 7) };
    const first = await runScheduledSnapshot(ctx, { kind: "month", from: "2026-11-01" });
    expect(first).toMatchObject({ status: "saved", version: 1 });
    expect(await runScheduledSnapshot(ctx, { kind: "month", from: "2026-11-01" })).toEqual({ status: "exists" });
    const rows = await db().select().from(schema.financeReportSnapshots).where(and(eq(schema.financeReportSnapshots.kind, "month"), eq(schema.financeReportSnapshots.periodFrom, "2026-11-01")));
    expect(rows.map((r) => [r.source, r.isFinal, r.version, r.reportingCurrency.trim(), r.periodTo, r.generatedBy])).toEqual([["scheduled", false, 1, "UAH", "2026-11-30", "system"]]);
    expect(await runScheduledSnapshot({ ...ctx, now: () => at("2026-11-30", 23) }, { kind: "day", from: "2026-11-30" })).toEqual({ status: "not_ready" });
    await expect(runScheduledSnapshot(ctx, { kind: "week", from: "2026-11-24" })).rejects.toMatchObject({ code: "job.invalidPayload" });
    const h = handlers({ db: db(), serviceContext: () => ctx, admin: async () => (async () => ({})) as never });
    await expect(h[FINANCE_JOB.snapshot]!.run({ payload: { kind: "year", from: "2026-01-01" } } as never)).rejects.toMatchObject({ code: "job.invalidPayload" });
    // Наступна ланка ланцюжка пропускає період, що вже має знімок.
    const r = await runSnapshotScheduled(db(), at("2026-12-01", 8));
    expect(r.existing).toBe(1);
  });

  it("with scheduled snapshots switched off the chain continues but queues nothing and the handler saves nothing", async () => {
    await db().delete(schema.jobs);
    const { value, version } = await getFinanceSettings(env.ctx(OWNER));
    await saveFinanceSettings(env.ctx(OWNER), { ...value, reports: { scheduledSnapshots: false } }, { expectedVersion: version });
    expect(await runSnapshotScheduled(db(), at("2026-12-01", 9))).toEqual({ status: "disabled", enqueued: 0, existing: 0 });
    expect(await jobsOf(FINANCE_JOB.snapshot)).toHaveLength(0);
    expect(await jobsOf(FINANCE_JOB.snapshotScheduled)).toHaveLength(1);
    expect(await runScheduledSnapshot({ ...env.ctx(SYSTEM_ACTOR), now: () => at("2026-12-01", 9) }, { kind: "day", from: "2026-11-30" })).toEqual({ status: "disabled" });
  });
});
