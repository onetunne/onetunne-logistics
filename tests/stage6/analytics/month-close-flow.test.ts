/**
 * Етап 6, WP8: закриття місяця НАСКРІЗНО зі справжнім buildReportData (docs/stage6-design.md §3.4, §13.1, §2.7, I15):
 * сервіс WP6 closeMonth → остаточні знімки в КОЖНІЙ валюті показу (saveReportSnapshot ядра) → агрегатор WP8 читає
 * закритий місяць ЗІ ЗНІМКА (і не бачить пізніших курсів / пізніх записів) → «Чистий прибуток» лише для закритого
 * місяця з усіма підтвердженнями; повторне відкриття → наживо; повторне закриття → нова версія; валюта, додана після
 * закриття, — «Живий перерахунок, не знімок»; діапазон із частиною закритого місяця = Σ денних рядків знімка + живі
 * (I15). Дані знімка детерміновані (без generatedAt у хеші). Витрати — справжній сервіс WP6; замовлення — журнал
 * моделі (journal-fixture). PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { financeEntries, financeReportSnapshots, fxRates } from "~/db/schema";
import { fromMinor } from "~/lib/decimal";
import { addDays, eachDay } from "~/lib/periods";
import { createExpense } from "~/modules/expenses/expenses.server";
import { buildReportData } from "~/modules/finance-analytics/report-data.server";
import { summarizePart } from "~/modules/finance-analytics/pnl-part";
import { loadLivePnlTotal, loadPnlRange, parseSnapshotData } from "~/modules/finance-analytics/pnl.server";
import { postEntries } from "~/modules/finance/core/entries.server";
import { saveFinanceSettings } from "~/modules/finance/core/settings.server";
import { canonicalJson, sha256Hex } from "~/modules/finance/core/snapshots.server";
import { closeMonth, confirmMonthItems, reopenMonth } from "~/modules/finance/periods/periods.server";
import type { ReportData } from "~/modules/finance/core/contracts";
import type { TestEnv } from "../../helpers";
import { ctxAt, op, openEnv, rate } from "../expenses/helpers";
import type { RefJournal } from "../reference/model";
import { insertJournal } from "./journal-fixture";

const NOW = "2026-11-12T10:00:00Z";
const OCT = "2026-10-01";
const OCT_END = "2026-10-31";
const ALL_ENTERED_OR_NONE = {
  advertising: "entered",
  payment_fees: "none_this_month",
  platform_fees: "none_this_month",
  salaries: "none_this_month",
  rent_services: "none_this_month",
  taxes_company: "entered",
  other_expenses: "none_this_month",
} as const;

const e = (orderId: string | null, category: string, amount: string, d: string, extra: Record<string, unknown> = {}) => ({
  key: `${orderId ?? "p"}:${category}:${d}:${amount}`,
  orderId,
  category,
  amount,
  currency: "UAH",
  recognizedOn: d,
  fxOn: d,
  originalOn: d,
  isLate: false,
  isLateCompletion: false,
  reversesKey: null,
  ...extra,
});
const settled = { state: "actual" as const };
const JOURNAL = {
  entries: [
    e("F1", "sales_product", "1000.00", "2026-10-10"),
    e("F1", "cogs", "-400.00", "2026-10-10"),
    e("F1", "shipping_cost", "-100.00", "2026-10-10"),
    e("F2", "sales_product", "500.00", "2026-10-20"),
    e("F2", "cogs", "-150.00", "2026-10-20"),
    e("N1", "sales_product", "700.00", "2026-11-03"),
    e("N1", "cogs", "-300.00", "2026-11-03"),
  ],
  orders: [
    { orderId: "F1", state: "final", recognizedOn: "2026-10-10", country: "DE", components: { revenue: settled, cogs: settled, shipping_cost: settled } },
    { orderId: "F2", state: "final", recognizedOn: "2026-10-20", country: "PL", components: { revenue: settled, cogs: settled, shipping_cost: { state: "not_applicable" } } },
    { orderId: "N1", state: "preliminary", recognizedOn: "2026-11-03", country: "DE", components: { revenue: settled, cogs: settled, shipping_cost: { state: "forecast" } } },
  ],
  forecasts: [{ orderId: "N1", component: "shipping_cost", amount: "-80.00", currency: "UAH", fxOn: "2026-11-03", recognizedOn: "2026-11-03", basis: "country_average" }],
} as unknown as RefJournal;

let env: TestEnv;
const s = (v: bigint | null) => (v === null ? null : fromMinor(v));

beforeAll(async () => {
  env = await openEnv();
  const ctx = ctxAt(env, NOW);
  await saveFinanceSettings(ctx, { displayCurrencies: ["UAH", "EUR"], reportingCurrency: "UAH" }, { reason: "test" });
  for (const d of eachDay({ from: "2026-09-20", to: "2026-11-12" })) await rate(env.handle.db, "EUR", d, d < "2026-11-01" ? "48.0000" : "49.0000");
  await insertJournal(env.handle.db, JOURNAL);
  await createExpense(ctx, { operationId: op(), category: "advertising", amount: "200", currency: "UAH", dateMode: "single", expenseDate: "2026-10-15", channel: "meta" });
  await createExpense(ctx, { operationId: op(), category: "taxes_company", amount: "300", currency: "UAH", dateMode: "single", expenseDate: "2026-10-31", description: "Податок" });
});
afterAll(async () => {
  await env.close();
});

describe("month close end-to-end with the real buildReportData (§3.4, §13.1, I15)", () => {
  it("open month: live, «Прибуток після врахованих витрат»; buildReportData is deterministic (hash without generatedAt)", async () => {
    const ctx = ctxAt(env, NOW);
    const r = await loadPnlRange(ctx, { from: OCT, to: OCT_END, currency: "UAH" });
    expect(r.months[0]).toMatchObject({ source: "live", status: "open" });
    expect(r.profitLabel).toBe("profit_after_recorded_costs");
    const sum = summarizePart(r.total);
    // F1 500 + F2 350 − реклама 200 − податки 300 = 350.
    expect([s(sum.turnover), s(sum.profitFact)]).toEqual(["1500.00", "350.00"]);
    const a = await buildReportData(ctx, { kind: "month", period: { from: OCT, to: OCT_END }, reportingCurrency: "UAH" });
    const b = await buildReportData({ ...ctx, now: () => new Date("2026-11-12T18:00:00Z") }, { kind: "month", period: { from: OCT, to: OCT_END }, reportingCurrency: "UAH" });
    expect(a.data.generatedAt).not.toBe(b.data.generatedAt);
    expect(sha256Hex(canonicalJson(a.data))).toBe(sha256Hex(canonicalJson(b.data)));
    expect(a.data.daily).toHaveLength(31);
    expect(parseSnapshotData(a.data)).not.toBeNull();
    expect(a.data.metrics).toMatchObject({ turnover: "1500.00", profitFact: "350.00", grossProfit: "950.00" });
    // Курси: UAH → EUR не потрібні для звіту в UAH (rates_used порожній), а в EUR — кожен використаний рядок.
    const eur = await buildReportData(ctx, { kind: "month", period: { from: OCT, to: OCT_END }, reportingCurrency: "EUR" });
    expect(eur.ratesUsed.length).toBeGreaterThan(0);
    expect(eur.ratesUsed.every((x) => x.currency === "EUR" && x.ratePerUnit === "48")).toBe(true);
  });

  it("close → final snapshots per display currency; the closed month is read FROM the snapshot; «Чистий прибуток» only for the closed month", async () => {
    const ctx = ctxAt(env, NOW);
    await confirmMonthItems(ctx, { month: OCT, values: ALL_ENTERED_OR_NONE, reason: "Перевірено" });
    const closed = await closeMonth(ctx, { month: OCT });
    expect(closed.netProfitEligible).toBe(true);
    expect(closed.snapshots.map((x) => x.currency)).toEqual(["UAH", "EUR"]);
    const snaps = await env.handle.db.select().from(financeReportSnapshots).where(eq(financeReportSnapshots.periodFrom, OCT));
    expect(snaps).toHaveLength(2);
    for (const snap of snaps) {
      const data = snap.data as ReportData;
      expect(data.profitLabel).toBe("net_profit");
      expect(parseSnapshotData(data)).not.toBeNull();
      expect(snap.dataSha256).toBe(sha256Hex(canonicalJson(data)));
    }
    const r = await loadPnlRange(ctx, { from: OCT, to: OCT_END, currency: "UAH" });
    expect(r.months[0]).toMatchObject({ source: "snapshot", status: "closed", snapshotVersion: 1, liveNotSnapshot: false });
    expect(r.profitLabel).toBe("net_profit");
    expect(s(summarizePart(r.total).profitFact)).toBe("350.00");
    // Діапазон жовтень–листопад: листопад відкритий → без «Чистого прибутку».
    expect((await loadPnlRange(ctx, { from: OCT, to: "2026-11-11", currency: "UAH" })).profitLabel).toBe("profit_after_recorded_costs");
  });

  it("I15: a range with part of the closed month = Σ snapshot day rows + live days = live recalculation of the same range", async () => {
    const ctx = ctxAt(env, NOW);
    for (const range of [
      { from: "2026-10-12", to: "2026-11-11" },
      { from: OCT, to: "2026-11-11" },
      { from: "2026-10-20", to: "2026-10-20" },
    ]) {
      const viaSnap = summarizePart((await loadPnlRange(ctx, { ...range, currency: "EUR" })).total);
      const live = summarizePart(await loadLivePnlTotal(ctx, { ...range, currency: "EUR" }));
      for (const k of ["A", "F", "G", "M", "Q"] as const) expect(viaSnap.row(k).total, `${range.from} ${k}`).toBe(live.row(k).total);
      expect(viaSnap.factValue).toBe(live.factValue);
      expect(viaSnap.forecastValue).toBe(live.forecastValue);
    }
  });

  it("after closing: a new EUR rate for October and a late fact do NOT change the closed month; the late fact lands in November", async () => {
    const ctx = ctxAt(env, NOW);
    const before = summarizePart((await loadPnlRange(ctx, { from: OCT, to: OCT_END, currency: "EUR" })).total);
    // Курс ручної версії на 10.10 (факт, але знімок не змінює).
    await env.handle.db.insert(fxRates).values({ source: "manual", currency: "EUR", quoteCurrency: "UAH", effectiveDate: "2026-10-10", rate: "40.0000", units: 1, ratePerUnit: "40.0000", enteredBy: "test-owner", reason: "test" });
    const [order] = await env.handle.db.select({ id: financeEntries.orderId }).from(financeEntries).where(and(eq(financeEntries.category, "sales_product"), eq(financeEntries.recognizedOn, "2026-10-10")));
    const r = await env.handle.db.transaction((tx) =>
      postEntries(tx, { id: "system" }, [{ idempotencyKey: "an-late-refund:net", category: "refund_product", recognizedOn: "2026-10-10", fxOn: "2026-10-10", amount: "-50.00", currency: "UAH", orderId: order!.id, sourceType: "demo", sourceId: "an-late" }], { now: new Date(NOW) }),
    );
    expect(r.late).toBe(1);
    const after = summarizePart((await loadPnlRange(ctx, { from: OCT, to: OCT_END, currency: "EUR" })).total);
    expect(after.row("A").total).toBe(before.row("A").total);
    expect(after.factValue).toBe(before.factValue);
    // Наживо жовтень у EUR уже інший (новий курс 10.10) — отже, звіт справді взято зі знімка.
    const live = summarizePart(await loadLivePnlTotal(ctx, { from: OCT, to: OCT_END, currency: "EUR" }));
    expect(live.row("A").total).not.toBe(before.row("A").total);
    const nov = await loadPnlRange(ctx, { from: "2026-11-01", to: "2026-11-12", currency: "UAH" });
    expect(nov.total.lateEntries).toBe(1);
    expect(s(summarizePart(nov.total).row("D").total)).toBe("-50.00");
  });

  it("a display currency added after closing → «Живий перерахунок, не знімок» for the closed month", async () => {
    const ctx = ctxAt(env, NOW);
    for (const d of eachDay({ from: "2026-09-20", to: "2026-11-12" })) await rate(env.handle.db, "USD", d, "41.0000");
    await saveFinanceSettings(ctx, { displayCurrencies: ["UAH", "EUR", "USD"] }, { reason: "USD" });
    const r = await loadPnlRange(ctx, { from: OCT, to: OCT_END, currency: "USD" });
    expect(r.months[0]).toMatchObject({ source: "live", status: "closed", liveNotSnapshot: true });
    const rep = await buildReportData(ctx, { kind: "custom", period: { from: OCT, to: "2026-11-05" }, reportingCurrency: "USD" });
    expect(rep.data.limitations).toContain(`live_not_snapshot:${OCT}`);
  });

  it("reopen → live again (no «Чистий прибуток»); closing again writes version 2 which is then used", async () => {
    const ctx = ctxAt(env, NOW);
    await reopenMonth(ctx, { month: OCT, reason: "Перевірка" });
    const r = await loadPnlRange(ctx, { from: OCT, to: OCT_END, currency: "EUR" });
    expect(r.months[0]).toMatchObject({ source: "live", status: "open" });
    expect(r.profitLabel).toBe("profit_after_recorded_costs");
    const again = await closeMonth(ctx, { month: OCT });
    expect(again.snapshots.map((x) => [x.currency, x.version])).toEqual([
      ["UAH", 2],
      ["EUR", 2],
      ["USD", 1],
    ]);
    const r2 = await loadPnlRange(ctx, { from: OCT, to: OCT_END, currency: "EUR" });
    expect(r2.months[0]).toMatchObject({ source: "snapshot", snapshotVersion: 2 });
    // Нова версія — з новим курсом 10.10 (40,00): жовтень у EUR тепер дорівнює живому перерахунку.
    const live = summarizePart(await loadLivePnlTotal(ctx, { from: OCT, to: OCT_END, currency: "EUR" }));
    expect(summarizePart(r2.total).row("A").total).toBe(live.row("A").total);
  });

  it("a month closed WITHOUT every confirmation never gets «Чистий прибуток»", async () => {
    const ctx = ctxAt(env, NOW);
    const SEP = "2026-09-01";
    await createExpense(ctx, { operationId: op(), category: "advertising", amount: "10", currency: "UAH", dateMode: "single", expenseDate: "2026-09-25" });
    await confirmMonthItems(ctx, { month: SEP, values: { advertising: "entered" }, reason: "частково" });
    const closed = await closeMonth(ctx, { month: SEP });
    expect(closed.netProfitEligible).toBe(false);
    const r = await loadPnlRange(ctx, { from: SEP, to: addDays("2026-10-01", -1), currency: "UAH" });
    expect(r.months[0]!.source).toBe("snapshot");
    expect(r.profitLabel).toBe("profit_after_recorded_costs");
  });
});
