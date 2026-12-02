/**
 * Етап 6, WP11b: закритий позаминулий місяць демо (docs/stage6-design.md §19 п. 13–14, §3.4, §13.1, §2.7) —
 * СПРАВЖНЄ закриття WP6 closeMonth останнім кроком заповнення: стан closed + «Чистий прибуток», остаточні знімки в
 * КОЖНІЙ валюті показу (дані — WP8 buildReportData, data_sha256 — канонічний JSON без generatedAt), один знімок,
 * збережений вручну (ядро saveReportSnapshot); звіт закритого місяця = його знімок; закритий місяць відхиляє ручні
 * записи; працівник нічого з цього не отримує. Демо-база, заповнена ДО кроку закриття, отримує його один раз; відмова
 * закриття не зупиняє демо (журнал, позначка кроку, без повтору).
 */
import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "~/db/schema";
import {
  DEMO_FINANCE_CLOSE_STEP,
  DEMO_FINANCE_OWNER,
  DEMO_FINANCE_STEP_ACTION,
  demoCalendar,
  isDemoFinanceSeeded,
  seedDemoFinanceDetailed,
  type DemoCalendar,
} from "~/db/seed/demo-finance.server";
import { DEMO_PARTNERS } from "~/db/seed/demo-finance-data";
import { seedDemoData } from "~/db/seed/seed.server";
import { ForbiddenError, SYSTEM_ACTOR } from "~/domain/permissions";
import { addDays, eachDay, monthEnd } from "~/lib/periods";
import { createExpense } from "~/modules/expenses/expenses.server";
import { REPORT_DATA_SCHEMA_VERSION, type ReportData } from "~/modules/finance/core/contracts";
import { loadProfitLabel } from "~/modules/finance/core/profit-label.server";
import { canonicalJson, sha256Hex, type RateUsed } from "~/modules/finance/core/snapshots.server";
import { getMonthOverview } from "~/modules/finance/periods/periods.server";
import { partToRows } from "~/modules/finance-analytics/pnl-part";
import { loadPnlRange } from "~/modules/finance-analytics/pnl.server";
import { OWNER, STAFF, type TestEnv } from "../../helpers";
import { createFinanceDemoEnv } from "./helpers";

const DISPLAY = ["EUR", "GBP", "PLN", "UAH", "USD"];

let env: TestEnv;
let cal: DemoCalendar;
beforeAll(async () => {
  cal = demoCalendar(new Date());
  env = await createFinanceDemoEnv();
}, 180_000);
afterAll(async () => {
  await env?.close();
});
const db = () => env.handle.db;

async function monthSnapshots(month: string) {
  return db()
    .select()
    .from(schema.financeReportSnapshots)
    .where(and(eq(schema.financeReportSnapshots.kind, "month"), eq(schema.financeReportSnapshots.periodFrom, month)))
    .orderBy(asc(schema.financeReportSnapshots.reportingCurrency), asc(schema.financeReportSnapshots.version));
}
const finals = async (month: string) => (await monthSnapshots(month)).filter((s) => s.isFinal);
/** Десятковий рядок без хвостових нулів (numeric бази «47.9774000000» = «47.9774»). */
const trimZeros = (x: string) => (x.includes(".") ? x.replace(/0+$/, "").replace(/\.$/, "") : x);

describe("closed demo month: the real WP6 close as the last seed step", () => {
  it("M2 closed by the demo owner with «Чистий прибуток»; change log and audit written; no other month closed", async () => {
    const periods = await db().select().from(schema.financePeriods).orderBy(asc(schema.financePeriods.month));
    const m2 = periods.find((p) => p.month === cal.m2)!;
    expect([m2.status, m2.netProfitEligible, m2.closedBy]).toEqual(["closed", true, DEMO_FINANCE_OWNER.id]);
    expect(m2.closedAt).not.toBeNull();
    expect(periods.filter((p) => p.status === "closed").map((p) => p.month)).toEqual([cal.m2]);
    // Чек-лист на момент закриття збережено; головний знімок — у валюті звітності.
    expect((m2.checklist as { closing?: Record<string, unknown> }).closing).toBeTruthy();
    const uah = (await finals(cal.m2)).find((s) => s.reportingCurrency.trim() === "UAH")!;
    expect(m2.snapshotId).toBe(uah.id);
    const log = await db()
      .select()
      .from(schema.financeChangeLog)
      .where(and(eq(schema.financeChangeLog.entityType, "period"), eq(schema.financeChangeLog.entityId, cal.m2), eq(schema.financeChangeLog.action, "close")));
    expect(log.map((l) => [l.actorId, (l.after as { netProfitEligible: boolean }).netProfitEligible, (l.after as { snapshots: number }).snapshots])).toEqual([[DEMO_FINANCE_OWNER.id, true, DISPLAY.length]]);
    expect(await db().select().from(schema.auditLog).where(eq(schema.auditLog.action, "finance.period_closed"))).toHaveLength(1);
    // «Чистий прибуток» — лише для закритого місяця з усіма витратами (§2.7).
    expect(await loadProfitLabel(db(), { from: cal.m2, to: monthEnd(cal.m2) })).toBe("net_profit");
    expect(await loadProfitLabel(db(), { from: addDays(cal.m2, 9), to: addDays(cal.m2, 15) })).toBe("net_profit");
    for (const range of [
      { from: cal.m1, to: monthEnd(cal.m1) },
      { from: cal.m3, to: monthEnd(cal.m3) },
      { from: cal.m3, to: monthEnd(cal.m2) },
      { from: cal.m2, to: monthEnd(cal.m1) },
    ]) {
      expect(await loadProfitLabel(db(), range)).toBe("profit_after_recorded_costs");
    }
  });

  it("final snapshots: exactly one per display currency (version 1, source close), data hash = canonical JSON, daily rows, rates used", async () => {
    const rows = await finals(cal.m2);
    expect(rows.map((s) => [s.reportingCurrency.trim(), s.version, s.source, s.generatedBy])).toEqual(DISPLAY.map((c) => [c, 1, "close", DEMO_FINANCE_OWNER.id]));
    for (const s of rows) {
      const data = s.data as ReportData;
      const c = s.reportingCurrency.trim();
      expect([data.schemaVersion, s.schemaVersion, data.kind, data.period, data.reportingCurrency]).toEqual([REPORT_DATA_SCHEMA_VERSION, REPORT_DATA_SCHEMA_VERSION, "month", { from: cal.m2, to: monthEnd(cal.m2) }, c]);
      expect([data.profitLabel, data.completeness.netProfitEligible, data.completeness.closedMonths]).toEqual(["net_profit", true, [cal.m2]]);
      expect(s.dataSha256).toBe(sha256Hex(canonicalJson(data)));
      expect(data.pnl.length).toBeGreaterThan(0);
      expect(data.daily.map((d) => d.date)).toEqual(eachDay({ from: cal.m2, to: monthEnd(cal.m2) }));
      // Факт прибутку — число (відсутні гроші не стають 0 і не ховаються: усі замовлення місяця final, курси є).
      expect(typeof data.metrics.profitFact).toBe("string");
      expect(data.limitations).not.toContain("unconverted_entries");
      expect(data.limitations).not.toContain("fallback_rates");
      // Курси: кожен рядок — існуючий рядок fx_rates (id, версія, rate_per_unit); у валюті ≠ UAH — є курс цієї валюти.
      const used = s.ratesUsed as RateUsed[];
      expect(used.length).toBeGreaterThan(0);
      for (const r of used) {
        const [fx] = await db().select().from(schema.fxRates).where(eq(schema.fxRates.id, r.id));
        expect([fx?.currency.trim(), fx?.version, trimZeros(fx?.ratePerUnit ?? ""), fx?.effectiveDate]).toEqual([r.currency, r.version, trimZeros(r.ratePerUnit), r.effectiveDate]);
      }
      if (c !== "UAH") expect(used.some((r) => r.currency === c)).toBe(true);
    }
    // Ті самі гроші в різних валютах: кількість замовлень однакова, суми — різні.
    const orders = new Set(rows.map((s) => JSON.stringify((s.data as ReportData).completeness.orders ?? null)));
    expect(orders.size).toBe(1);
    expect(new Set(rows.map((s) => s.dataSha256)).size).toBe(DISPLAY.length);
  });

  it("the closed month's report IS its final snapshot in every display currency (aggregator reads the snapshot, «Чистий прибуток»)", async () => {
    const rows = await finals(cal.m2);
    for (const s of rows) {
      const c = s.reportingCurrency.trim();
      const range = await loadPnlRange(env.ctx(OWNER), { from: cal.m2, to: monthEnd(cal.m2), currency: c });
      expect([range.currency, range.profitLabel, range.months.map((m) => [m.month, m.source, m.snapshotVersion])]).toEqual([c, "net_profit", [[cal.m2, "snapshot", 1]]]);
      expect(partToRows(range.total)).toEqual((s.data as ReportData).pnl);
    }
  });

  it("one snapshot saved manually: reporting currency, not final, the next version after the close, same P&L as the final one", async () => {
    const all = await monthSnapshots(cal.m2);
    const manual = all.filter((s) => s.source === "manual");
    expect(manual.map((s) => [s.reportingCurrency.trim(), s.isFinal, s.version, s.generatedBy, s.periodTo])).toEqual([["UAH", false, 2, DEMO_FINANCE_OWNER.id, monthEnd(cal.m2)]]);
    expect(await db().select().from(schema.financeReportSnapshots).where(sql`${schema.financeReportSnapshots.periodFrom} <> ${cal.m2}`)).toEqual([]);
    const data = manual[0]!.data as ReportData;
    const finalUah = all.find((s) => s.isFinal && s.reportingCurrency.trim() === "UAH")!;
    expect(manual[0]!.dataSha256).toBe(sha256Hex(canonicalJson(data)));
    expect(data.profitLabel).toBe("net_profit");
    expect(data.pnl).toEqual((finalUah.data as ReportData).pnl);
    expect(data.daily).toEqual((finalUah.data as ReportData).daily);
    const created = await db()
      .select()
      .from(schema.financeChangeLog)
      .where(and(eq(schema.financeChangeLog.entityType, "report_snapshot"), eq(schema.financeChangeLog.entityId, manual[0]!.id)));
    expect(created.map((c) => [c.action, (c.after as { source: string; isFinal: boolean }).source, (c.after as { isFinal: boolean }).isFinal])).toEqual([["create", "manual", false]]);
    // Огляд місяця: усі версії, остаточні — у кожній валюті показу (немає «Живий перерахунок, не знімок»).
    const o = await getMonthOverview(env.ctx(OWNER), cal.m2);
    expect(o.snapshots).toHaveLength(DISPLAY.length + 1);
    expect(o.liveCurrencies).toEqual([]);
  });

  it("snapshots hold aggregates only: no buyer data, no partner names", async () => {
    for (const s of await monthSnapshots(cal.m2)) {
      const text = JSON.stringify(s.data);
      expect(text).not.toMatch(/@|example\.|\+\d{9,}/);
      for (const p of DEMO_PARTNERS) expect(text).not.toContain(p.displayName);
    }
  });

  it("the closed month refuses manual records dated in it; staff gets nothing (403)", async () => {
    await expect(
      createExpense(env.ctx(OWNER), {
        operationId: "00000000-0000-4000-8000-0000000b1001",
        category: "services",
        amount: "100,00",
        currency: "UAH",
        dateMode: "single",
        expenseDate: addDays(cal.m2, 3),
        description: "(демо) перевірка закритого місяця",
      }),
    ).rejects.toMatchObject({ code: "finance.error.monthClosed" });
    await expect(getMonthOverview(env.ctx(STAFF), cal.m2)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(loadPnlRange(env.ctx(STAFF), { from: cal.m2, to: monthEnd(cal.m2) })).rejects.toBeInstanceOf(ForbiddenError);
  });
});

/** Стан демо-бази, заповненої ДО кроку закриття (WP11a): підтвердження є, закриття, знімків і позначки кроку немає. */
async function undoClose(month: string): Promise<void> {
  const d = db();
  await d.delete(schema.financeReportSnapshots);
  await d.delete(schema.financeChangeLog).where(eq(schema.financeChangeLog.entityType, "report_snapshot"));
  await d.delete(schema.financeChangeLog).where(and(eq(schema.financeChangeLog.entityType, "period"), eq(schema.financeChangeLog.action, "close")));
  const [row] = await d.select().from(schema.financePeriods).where(eq(schema.financePeriods.month, month));
  const confirm = (row!.checklist as { confirm: Record<string, string> }).confirm;
  await d
    .update(schema.financePeriods)
    .set({ status: "open", netProfitEligible: false, closedAt: null, closedBy: null, snapshotId: null, checklist: { confirm }, version: row!.version - 1 })
    .where(eq(schema.financePeriods.month, month));
  await d.delete(schema.auditLog).where(and(eq(schema.auditLog.action, DEMO_FINANCE_STEP_ACTION), sql`${schema.auditLog.details}->>'step' = ${DEMO_FINANCE_CLOSE_STEP}`));
  await d.delete(schema.auditLog).where(eq(schema.auditLog.action, "finance.period_closed"));
}

const closeMarks = async () =>
  db().select().from(schema.auditLog).where(and(eq(schema.auditLog.action, DEMO_FINANCE_STEP_ACTION), sql`${schema.auditLog.details}->>'step' = ${DEMO_FINANCE_CLOSE_STEP}`));

describe("a demo database seeded before the close step (WP11a)", () => {
  it("receives the close of ITS month-before-last once on the next start (even a month later) — the same snapshots (hashes) as a fresh seed; later starts add nothing", async () => {
    const before = (await monthSnapshots(cal.m2)).map((s) => [s.reportingCurrency.trim(), s.source, s.isFinal, s.version, s.dataSha256]);
    await undoClose(cal.m2);
    expect(await isDemoFinanceSeeded(db())).toBe(true);
    expect(await monthSnapshots(cal.m2)).toEqual([]);
    // Наступний запуск — через 35 днів (уже інший «позаминулий» місяць): закривається місяць, підготовлений заповненням.
    const later = new Date(`${addDays(cal.today, 35)}T10:00:00.000Z`);
    expect(demoCalendar(later).m2).not.toBe(cal.m2);
    await seedDemoData({ ...env.ctx(SYSTEM_ACTOR), now: () => later });
    expect((await db().select().from(schema.financePeriods).where(eq(schema.financePeriods.status, "closed"))).map((p) => p.month)).toEqual([cal.m2]);
    const after = (await monthSnapshots(cal.m2)).map((s) => [s.reportingCurrency.trim(), s.source, s.isFinal, s.version, s.dataSha256]);
    expect(after).toEqual(before);
    const [row] = await db().select().from(schema.financePeriods).where(eq(schema.financePeriods.month, cal.m2));
    expect([row!.status, row!.netProfitEligible]).toEqual(["closed", true]);
    expect((await closeMarks()).map((m) => m.details)).toEqual([{ step: DEMO_FINANCE_CLOSE_STEP, closed: true, refusal: null }]);
    await seedDemoData(env.ctx(SYSTEM_ACTOR));
    expect((await monthSnapshots(cal.m2)).map((s) => [s.reportingCurrency.trim(), s.source, s.isFinal, s.version, s.dataSha256])).toEqual(before);
    expect(await closeMarks()).toHaveLength(1);
  }, 240_000);

  it("a refused close (e.g. the month is not over for that start) does not stop the demo: logged, step marked, never retried", async () => {
    await undoClose(cal.m2);
    const inside = new Date(`${addDays(cal.m2, 10)}T10:00:00.000Z`);
    const res = await seedDemoFinanceDetailed({ ...env.ctx(SYSTEM_ACTOR), now: () => inside });
    expect(res.seeded).toBe(false);
    expect(res.close).toMatchObject({ month: cal.m2, closedNow: false, status: "open", netProfitEligible: false, finalSnapshots: 0, manualSnapshotNow: false, refusal: "financeExpenses.error.monthNotPast" });
    expect((await closeMarks()).map((m) => m.details)).toEqual([{ step: DEMO_FINANCE_CLOSE_STEP, closed: false, refusal: "financeExpenses.error.monthNotPast" }]);
    const again = await seedDemoFinanceDetailed(env.ctx(SYSTEM_ACTOR));
    expect(again.close).toBeNull();
    const [row] = await db().select().from(schema.financePeriods).where(eq(schema.financePeriods.month, cal.m2));
    expect(row!.status).toBe("open");
    expect(await monthSnapshots(cal.m2)).toEqual([]);
  }, 240_000);
});
