/**
 * Етап 6, WP10: знімки звітів (docs/stage6-design.md §13.1) на фінансовому демо:
 * - «Зберегти звіт» — знімок ядром saveReportSnapshot (джерело manual, не остаточний), version + 1 при повторі;
 *   rates_used — рядки fx_rates (id, версія, rate_per_unit); data_sha256 — канонічний JSON БЕЗ generatedAt (той самий
 *   хеш при пізнішому збереженні тих самих даних);
 * - «Змінено після формування»: незмінено → unchanged; нова витрата в періоді → changed з Δ прибутку (факт), розділи;
 *   ручний курс на дату, використану знімком → зміна курсу «demo v1 → manual v1»; остаточний знімок закритого місяця —
 *   final_closed (звіт місяця показує саме його);
 * - валюта поза валютами показу / неповний період / майбутній період — відмова; працівник і підроблений працівник — 403;
 * - зміна валюти звітності НЕ переписує знімків закритого місяця;
 * - журнал: finance.snapshot_saved без сум; історія змін — report_snapshot.
 * Усі дані вигадані. PGlite; TEST_DATABASE_URL — PostgreSQL. Годинник файлу — 2-ге число поточного місяця (FILE_NOW).
 */
import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { demoCalendar, type DemoCalendar } from "~/db/seed/demo-finance.server";
import * as schema from "~/db/schema";
import { ForbiddenError, type Actor } from "~/domain/permissions";
import { addDays, businessDate, isoWeekStart, monthEnd, monthStart } from "~/lib/periods";
import { createExpense } from "~/modules/expenses/expenses.server";
import { canonicalJson, sha256Hex } from "~/modules/finance/core/snapshots.server";
import { getFinanceSettings, saveFinanceSettings } from "~/modules/finance/core/settings.server";
import { listFinanceHistory } from "~/modules/finance-reports/history.server";
import {
  amountDelta,
  asReportData,
  buildLiveReport,
  compareSnapshotWithLive,
  findReportSnapshot,
  getReportSnapshot,
  listReportSnapshots,
  rateChanges,
  reportDataSha256,
  saveManualSnapshot,
} from "~/modules/finance-reports/snapshots.server";
import { saveManualRate } from "~/modules/fx/manual-rates.server";
import { OWNER, STAFF, type TestEnv } from "../../helpers";
import { createFinanceDemoEnv } from "../demo/helpers";

const FORGED: Actor = { ...STAFF, id: "forged-snap", permissions: new Set([...STAFF.permissions, "finance.view", "finance.manage"]) };

/**
 * Годинник файлу (лише Date; now() PGlite іде за ним): 2-ге число поточного місяця за Києвом, 09:00 UTC. Демо-дані
 * відносні до «сьогодні»: з 6-го числа в місяці, що триває, уже є визнані демо-замовлення, усі попередні (прогноз
 * доставки й пакування), тож «Факт» прибутку місяця — «—» (§2.6) і Δ «Факт» — «—», а не −сума (R6-23 падав 6–31 числа).
 * Місяць — поточний, а не сталий: на справжньому PostgreSQL generated_at знімка — now() сервера (його не підмінити), і
 * місяць, що триває під час формування (periodRunningAt), має бути тим самим.
 */
const FILE_NOW = new Date(`${addDays(monthStart(businessDate(new Date())), 1)}T09:00:00.000Z`);

let env: TestEnv;
let cal: DemoCalendar;
beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  vi.setSystemTime(FILE_NOW);
  cal = demoCalendar(new Date());
  env = await createFinanceDemoEnv();
}, 300_000);
afterAll(async () => {
  await env?.close();
  vi.useRealTimers();
});
const db = () => env.handle.db;
const m1 = () => ({ from: cal.m1, to: monthEnd(cal.m1) });

describe("manual snapshot («Зберегти звіт»)", () => {
  it("saves through the core: version 1 then 2 for the same (kind, from, currency); rates_used are real fx_rates rows; data_sha256 excludes generatedAt", async () => {
    const a = await saveManualSnapshot(env.ctx(OWNER), { kind: "month", period: m1(), currency: "UAH" });
    const later = { ...env.ctx(OWNER), now: () => new Date(Date.now() + 60_000) };
    const b = await saveManualSnapshot(later, { kind: "month", period: m1(), currency: "UAH" });
    expect([a.version, b.version]).toEqual([1, 2]);
    const rows = await db().select().from(schema.financeReportSnapshots).where(and(eq(schema.financeReportSnapshots.kind, "month"), eq(schema.financeReportSnapshots.periodFrom, cal.m1))).orderBy(asc(schema.financeReportSnapshots.version));
    expect(rows.map((r) => [r.source, r.isFinal, r.version])).toEqual([
      ["manual", false, 1],
      ["manual", false, 2],
    ]);
    // generatedAt різні, хеш однаковий (той самий стан бази) і = канонічний JSON без generatedAt.
    const [d1, d2] = rows.map((r) => r.data as { generatedAt: string });
    expect(d1!.generatedAt).not.toBe(d2!.generatedAt);
    expect(rows[0]!.dataSha256).toBe(rows[1]!.dataSha256);
    expect(rows[0]!.dataSha256).toBe(sha256Hex(canonicalJson(rows[0]!.data)));
    const { generatedAt: _g, ...withoutGenerated } = rows[0]!.data as Record<string, unknown>;
    expect(sha256Hex(canonicalJson({ ...withoutGenerated, generatedAt: "1999-01-01T00:00:00Z" }))).toBe(rows[0]!.dataSha256);
    // rates_used — справжні рядки (id, версія, rate_per_unit).
    const used = rows[0]!.ratesUsed as Array<{ id: string; version: number; ratePerUnit: string; currency: string; effectiveDate: string }>;
    expect(used.length).toBeGreaterThan(0);
    const fx = new Map((await db().select().from(schema.fxRates)).map((r) => [r.id, r]));
    for (const r of used) {
      const row = fx.get(r.id)!;
      expect(row, r.id).toBeTruthy();
      expect([row.version, row.currency.trim(), row.effectiveDate]).toEqual([r.version, r.currency, r.effectiveDate]);
      expect(Number(row.ratePerUnit)).toBe(Number(r.ratePerUnit));
    }
    // Журнал: дія з id, видом, версією й джерелом — без сум.
    const audit = await db().select().from(schema.auditLog).where(eq(schema.auditLog.action, "finance.snapshot_saved"));
    expect(audit.length).toBeGreaterThanOrEqual(2);
    for (const x of audit) expect(Object.keys(x.details as object).sort()).toEqual(["kind", "source", "version"]);
    // Історія змін: report_snapshot create.
    const hist = await listFinanceHistory(env.ctx(OWNER), { entityType: "report_snapshot", action: "create" });
    expect(hist.rows.some((h) => h.entityId === a.id)).toBe(true);
  });

  it("refuses a currency outside the display currencies, an incomplete calendar period and a period that has not started", async () => {
    await expect(saveManualSnapshot(env.ctx(OWNER), { kind: "month", period: m1(), currency: "CHF" })).rejects.toMatchObject({ code: "financeReports.error.currency" });
    await expect(saveManualSnapshot(env.ctx(OWNER), { kind: "month", period: { from: cal.m1, to: addDays(cal.m1, 14) }, currency: "UAH" })).rejects.toMatchObject({ code: "financeReports.error.period" });
    // 7 днів з вівторка (у минулому місяці) — ніколи не ISO-тиждень; {m1, m1 + 6} був ним, коли m1 — понеділок (напр. 2027-02-01).
    const tuesday = addDays(isoWeekStart(cal.m1), 8);
    await expect(saveManualSnapshot(env.ctx(OWNER), { kind: "week", period: { from: tuesday, to: addDays(tuesday, 6) }, currency: "UAH" })).rejects.toMatchObject({ code: expect.stringMatching(/financeReports\.error\.(period|futurePeriod)/) });
    const next = { from: addDays(cal.today, 1), to: addDays(cal.today, 1) };
    await expect(saveManualSnapshot(env.ctx(OWNER), { kind: "day", period: next, currency: "UAH" })).rejects.toMatchObject({ code: "financeReports.error.futurePeriod" });
  });

  it("staff and a forged staff actor with finance permissions get 403 for every snapshot service", async () => {
    const any = (await listReportSnapshots(env.ctx(OWNER), {})).items[0]!;
    for (const actor of [STAFF, FORGED]) {
      const ctx = env.ctx(actor);
      await expect(saveManualSnapshot(ctx, { kind: "month", period: m1(), currency: "UAH" })).rejects.toBeInstanceOf(ForbiddenError);
      await expect(listReportSnapshots(ctx, {})).rejects.toBeInstanceOf(ForbiddenError);
      await expect(getReportSnapshot(ctx, any.id)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(compareSnapshotWithLive(ctx, any.id)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(buildLiveReport(ctx, { kind: "month", period: m1(), currency: "UAH" })).rejects.toBeInstanceOf(ForbiddenError);
      await expect(findReportSnapshot(ctx, { kind: "month", from: cal.m2, currency: "UAH" })).rejects.toBeInstanceOf(ForbiddenError);
      await expect(listFinanceHistory(ctx, {})).rejects.toBeInstanceOf(ForbiddenError);
    }
  });
});

describe("«Змінено після формування» — recomputation and rate versions, not seq", () => {
  it("the final snapshot of the closed demo month is final_closed; the report of the closed month shows exactly it", async () => {
    const finalUah = await findReportSnapshot(env.ctx(OWNER), { kind: "month", from: cal.m2, currency: "UAH" });
    expect(finalUah?.isFinal).toBe(true);
    expect(await compareSnapshotWithLive(env.ctx(OWNER), finalUah!.id)).toEqual({ status: "final_closed" });
    const live = await buildLiveReport(env.ctx(OWNER), { kind: "month", period: { from: cal.m2, to: monthEnd(cal.m2) }, currency: "UAH" });
    // P&L живого звіту закритого місяця = рядки P&L остаточного знімка; назва — «Чистий прибуток».
    expect(live.data.pnl).toEqual(finalUah!.data!.pnl);
    expect(live.data.profitLabel).toBe("net_profit");
  });

  it("unchanged right after saving; a new expense in the period → changed: Δ profit (actual) = −amount, P&L sections listed", async () => {
    const saved = await saveManualSnapshot(env.ctx(OWNER), { kind: "month", period: m1(), currency: "UAH" });
    const first = await compareSnapshotWithLive(env.ctx(OWNER), saved.id);
    expect(first).toMatchObject({ status: "unchanged", liveSha256: saved.dataSha256 });
    // Минулий місяць — детермінований: порівнюється все, без позначки «станом на сьогодні» (R6-23).
    expect(first && "asOfToday" in first).toBe(false);
    await createExpense(env.ctx(OWNER), { operationId: randomUUID(), category: "advertising", amount: "1234.56", currency: "UAH", dateMode: "single", expenseDate: addDays(cal.m1, 9), channel: "meta" });
    const after = await compareSnapshotWithLive(env.ctx(OWNER), saved.id);
    expect(after?.status).toBe("changed");
    if (after?.status !== "changed") return;
    expect(after.sections).toEqual(expect.arrayContaining(["pnl", "metrics"]));
    expect(after.profitFact.delta).toBe("-1234.56");
    expect(after.liveSha256).not.toBe(saved.dataSha256);
    // Збережені дані знімка не змінилися (знімок незмінний).
    const snap = await getReportSnapshot(env.ctx(OWNER), saved.id);
    expect(reportDataSha256(snap!.data)).toBe(saved.dataSha256);
  });

  it("R6-23: a running period (this month) saved today, nothing posted → tomorrow still «unchanged» (forecast and stock value are as of the viewing day, not compared)", async () => {
    // Сьогодні й завтра 09:00 UTC — 2-ге і 3-тє число (FILE_NOW): місяць «триває під час формування».
    const noon = (d: string) => new Date(`${d}T09:00:00Z`);
    const today = { ...env.ctx(OWNER), now: () => noon(cal.today) };
    const tomorrow = { ...env.ctx(OWNER), now: () => noon(addDays(cal.today, 1)) };
    const period = { from: cal.m0, to: monthEnd(cal.m0) };
    const saved = await saveManualSnapshot(today, { kind: "month", period, currency: "UAH" });
    const snap = await getReportSnapshot(today, saved.id);
    // Передумова Δ «Факт» = −сума: у місяці ще немає визнаних замовлень (з попередніми «Факт» — «—», §2.6).
    expect(snap!.data!.completeness.orders).toBe(0);
    const liveTomorrow = await buildLiveReport(tomorrow, { kind: "month", period, currency: "UAH" });
    // Передумова сценарію рецензента: «станом на сьогодні» справді інше (інакше тест нічого не перевіряв би).
    expect(reportDataSha256(liveTomorrow.data)).not.toBe(saved.dataSha256);
    expect(liveTomorrow.data.forecast?.asOf).not.toBe(snap!.data!.forecast?.asOf);
    const c = await compareSnapshotWithLive(tomorrow, saved.id);
    expect(c).toMatchObject({ status: "unchanged", asOfToday: true });
    // Справжня зміна в періоді, що триває, — і далі «змінено»; прогнозу в розділах немає, Δ прибутку = −сума.
    await createExpense(tomorrow, { operationId: randomUUID(), category: "advertising", amount: "77.70", currency: "UAH", dateMode: "single", expenseDate: cal.m0, channel: "meta" });
    const after = await compareSnapshotWithLive(tomorrow, saved.id);
    expect(after).toMatchObject({ status: "changed", asOfToday: true });
    if (after?.status !== "changed") return;
    expect(after.sections).not.toContain("forecast");
    expect(after.sections).toEqual(expect.arrayContaining(["pnl", "metrics"]));
    expect(after.profitFact.delta).toBe("-77.70");
  });

  it("a manual rate on a date the snapshot used → the rate change is shown with versions (demo v1 → manual v1)", async () => {
    const saved = await saveManualSnapshot(env.ctx(OWNER), { kind: "month", period: m1(), currency: "UAH" });
    const snap = await getReportSnapshot(env.ctx(OWNER), saved.id);
    // Етап 8 (фінальний прогін): курс — з ВІДКРИТОГО місяця m1. Демо-замовлення датовані відносно «сьогодні», тож серед
    // курсів знімка m1 буває й курс закритого m2 (пізні записи за датою оплати); ручний курс на дату закритого місяця, де
    // курс уже є, — відмова за правилом S5 (financeFx.error.closedMonthRateExists), і тест залежав від дати запуску.
    const eur = snap!.ratesUsed.find((r) => r.currency === "EUR" && r.source === "demo" && r.effectiveDate >= cal.m1)!;
    expect(eur).toBeTruthy();
    await saveManualRate(env.ctx(OWNER), { currency: "EUR", effectiveDate: eur.effectiveDate, rate: "60.0000", reason: "(тест) ручний курс" });
    const c = await compareSnapshotWithLive(env.ctx(OWNER), saved.id);
    expect(c?.status).toBe("changed");
    if (c?.status !== "changed") return;
    const change = c.rates.find((r) => r.currency === "EUR" && r.effectiveDate === eur.effectiveDate)!;
    expect(change.before).toMatchObject({ id: eur.id, source: "demo", version: eur.version });
    expect(change.after).toMatchObject({ source: "manual", version: 1 });
  });

  it("pure helpers: amountDelta never invents a zero; rateChanges lists only rows whose current row differs; asReportData refuses damaged data", () => {
    expect(amountDelta("100.00", "40.50")).toEqual({ before: "100.00", after: "40.50", delta: "-59.50" });
    expect(amountDelta(null, "40.50")).toEqual({ before: null, after: "40.50", delta: null });
    const used = [
      { id: "a", source: "nbu", currency: "EUR", effectiveDate: "2026-11-20", version: 1, ratePerUnit: "48.5" },
      { id: "b", source: "nbu", currency: "USD", effectiveDate: "2026-11-20", version: 1, ratePerUnit: "41.2" },
    ];
    const current = new Map([
      ["EUR|2026-11-20", { id: "a", source: "nbu", version: 1, ratePerUnit: "48.5" }],
      ["USD|2026-11-20", { id: "c", source: "manual", version: 3, ratePerUnit: "41.3" }],
    ]);
    expect(rateChanges(used, current)).toEqual([{ currency: "USD", effectiveDate: "2026-11-20", before: { id: "b", source: "nbu", version: 1, ratePerUnit: "41.2" }, after: { id: "c", source: "manual", version: 3, ratePerUnit: "41.3" } }]);
    expect(rateChanges(used, new Map())).toHaveLength(2);
    expect(asReportData({ schemaVersion: 1 })).toBeNull();
    expect(asReportData("not json")).toBeNull();
  });
});

describe("reporting currency change does not rewrite closed-month snapshots", () => {
  it("switching the reporting currency to EUR leaves every snapshot row of the closed month byte-identical; the closed month still reads from its EUR final snapshot", async () => {
    const before = await db().select().from(schema.financeReportSnapshots).where(eq(schema.financeReportSnapshots.periodFrom, cal.m2)).orderBy(asc(schema.financeReportSnapshots.id));
    expect(before.filter((s) => s.isFinal).length).toBeGreaterThanOrEqual(5);
    const { value, version } = await getFinanceSettings(env.ctx(OWNER));
    const r = await saveFinanceSettings(env.ctx(OWNER), { ...value, reportingCurrency: "EUR" }, { expectedVersion: version, reason: "(тест) валюта звітності" });
    expect(r.ok).toBe(true);
    const after = await db().select().from(schema.financeReportSnapshots).where(eq(schema.financeReportSnapshots.periodFrom, cal.m2)).orderBy(asc(schema.financeReportSnapshots.id));
    expect(after.map((s) => [s.id, s.version, s.dataSha256, s.reportingCurrency, s.isFinal])).toEqual(before.map((s) => [s.id, s.version, s.dataSha256, s.reportingCurrency, s.isFinal]));
    const live = await buildLiveReport(env.ctx(OWNER), { kind: "month", period: { from: cal.m2, to: monthEnd(cal.m2) }, currency: "EUR" });
    const finalEur = await findReportSnapshot(env.ctx(OWNER), { kind: "month", from: cal.m2, currency: "EUR" });
    expect(live.data.pnl).toEqual(finalEur!.data!.pnl);
    // Повернути валюту звітності (інші тести файлу — у гривнях).
    const back = await getFinanceSettings(env.ctx(OWNER));
    await saveFinanceSettings(env.ctx(OWNER), { ...back.value, reportingCurrency: "UAH" }, { expectedVersion: back.version });
  });

  it("listReportSnapshots filters by kind, source and currency", async () => {
    const closes = await listReportSnapshots(env.ctx(OWNER), { source: "close" });
    expect(closes.items.every((s) => s.source === "close" && s.isFinal)).toBe(true);
    expect(closes.total).toBeGreaterThanOrEqual(5);
    const eur = await listReportSnapshots(env.ctx(OWNER), { currency: "EUR", kind: "month" });
    expect(eur.items.every((s) => s.reportingCurrency === "EUR" && s.kind === "month")).toBe(true);
    const overlapping = await listReportSnapshots(env.ctx(OWNER), { from: cal.m1, to: cal.m1 });
    expect(overlapping.items.every((s) => s.periodFrom <= cal.m1 && s.periodTo >= cal.m1)).toBe(true);
  });
});
