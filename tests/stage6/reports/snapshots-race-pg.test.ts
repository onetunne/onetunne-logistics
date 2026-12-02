/**
 * Етап 6, WP10: гонка знімків на справжньому PostgreSQL 16 (docs/stage6-design.md §20.3; TEST_DATABASE_URL, інакше
 * пропускається):
 * - кілька паралельних «Зберегти звіт» того самого (вид, початок, валюта) → унікальні версії 1…N без пропусків
 *   (FIOP-блокування `snapshot|…` ядра + унікальний індекс);
 * - кілька паралельних знімків за розкладом одного періоду → рівно один збережений, решта «exists»; разом із ручним
 *   знімком — версії унікальні;
 * - знімок паралельно з довгою транзакцією, що проводить запис періоду: знімок бачить лише зафіксоване (повтор
 *   «змінено після формування» перерахунком показує новий запис після фіксації — не за seq).
 */
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { postEntries } from "~/modules/finance/core/entries.server";
import { makeEntryInput } from "~/modules/finance/core/fakes";
import { runScheduledSnapshot } from "~/modules/finance-reports/jobs.server";
import { compareSnapshotWithLive, saveManualSnapshot } from "~/modules/finance-reports/snapshots.server";
import { businessDayStart } from "~/modules/warehouse/dates";
import { OWNER, createTestEnv, type TestEnv } from "../../helpers";

describe.skipIf(!process.env.TEST_DATABASE_URL)("PostgreSQL: report snapshot races", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await createTestEnv();
  });
  afterAll(async () => {
    await env.close();
  });
  const versions = async (kind: "day" | "month", from: string) =>
    (
      await env.handle.db
        .select({ v: schema.financeReportSnapshots.version, source: schema.financeReportSnapshots.source })
        .from(schema.financeReportSnapshots)
        .where(and(eq(schema.financeReportSnapshots.kind, kind), eq(schema.financeReportSnapshots.periodFrom, from)))
        .orderBy(asc(schema.financeReportSnapshots.version))
    );

  it("6 concurrent manual saves of the same (kind, from, currency) → versions 1..6, unique, no gaps", async () => {
    const results = await Promise.all(Array.from({ length: 6 }, () => saveManualSnapshot(env.ctx(OWNER), { kind: "month", period: { from: "2026-10-01", to: "2026-10-31" }, currency: "UAH" })));
    expect(results.map((r) => r.version).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
    expect((await versions("month", "2026-10-01")).map((r) => r.v)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("4 concurrent scheduled snapshots of one day → exactly one saved; a concurrent manual save gets its own version", async () => {
    const ctx = { ...env.ctx(SYSTEM_ACTOR), now: () => new Date(businessDayStart("2026-11-16").getTime() + 8 * 3600_000) };
    const [s1, s2, s3, s4, manual] = await Promise.all([
      runScheduledSnapshot(ctx, { kind: "day", from: "2026-11-15" }),
      runScheduledSnapshot(ctx, { kind: "day", from: "2026-11-15" }),
      runScheduledSnapshot(ctx, { kind: "day", from: "2026-11-15" }),
      runScheduledSnapshot(ctx, { kind: "day", from: "2026-11-15" }),
      saveManualSnapshot(env.ctx(OWNER), { kind: "day", period: { from: "2026-11-15", to: "2026-11-15" }, currency: "UAH" }),
    ]);
    const statuses = [s1, s2, s3, s4].map((s) => s.status);
    const rows = await versions("day", "2026-11-15");
    // Розклад не дублює: рівно один «saved», якщо він встиг до ручного; інакше всі «exists» (знімок уже є).
    expect(statuses.filter((s) => s === "saved").length).toBeLessThanOrEqual(1);
    expect(statuses.every((s) => s === "saved" || s === "exists")).toBe(true);
    expect(rows.filter((r) => r.source === "scheduled").length).toBe(statuses.filter((s) => s === "saved").length);
    expect(rows.map((r) => r.v)).toEqual(Array.from({ length: rows.length }, (_v, i) => i + 1));
    expect(rows.some((r) => r.v === manual.version && r.source === "manual")).toBe(true);
  });

  it("a snapshot taken while a long transaction posts into the period sees only committed data; after the commit the recomputation reports the change", async () => {
    const db = env.handle.db;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let posted!: () => void;
    const postedP = new Promise<void>((r) => (posted = r));
    const longTx = db.transaction(async (tx) => {
      await postEntries(tx, { id: "w" }, [makeEntryInput({ idempotencyKey: "pg:snap:long:1", category: "advertising", amount: "-500.00", currency: "UAH", recognizedOn: "2026-09-10", fxOn: "2026-09-10" })], {
        now: new Date("2026-09-10T12:00:00Z"),
      });
      posted();
      await held;
    });
    await postedP;
    const snap = await saveManualSnapshot(env.ctx(OWNER), { kind: "month", period: { from: "2026-09-01", to: "2026-09-30" }, currency: "UAH" });
    release();
    await longTx;
    const c = await compareSnapshotWithLive(env.ctx(OWNER), snap.id);
    expect(c?.status).toBe("changed");
    if (c?.status === "changed") expect(c.sections).toContain("pnl");
  });
});
