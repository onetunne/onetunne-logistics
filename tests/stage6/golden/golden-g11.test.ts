/**
 * Етап 6, WP12b (крок S3): золотий G11 (§20.1) НАСКРІЗНО проти застосунку — справжні сервіси на справжній базі:
 *  - замовлення G11 (факти як WP3 / WP2 / WP5 → СПРАВЖНІЙ syncOrderFinance WP4), витрата послуг (WP6 createExpense);
 *  - підтвердження чек-листа (усі ☐, «податків за місяць немає») і закриття жовтня 05.11 (WP6 closeMonth → WP8
 *    buildReportData → знімки ядра в КОЖНІЙ валюті показу);
 *  - ручна реклама датою 20.10, введена 06.11 → відмова; повернення Shopify з happenedAt 31.10, синхронізоване 06.11 →
 *    «Пізній запис» 06.11 з fx_on 31.10; курс НБУ EUR 10.10, отриманий ПІСЛЯ закриття (storeOfficialRates);
 *  - звіт жовтня = знімок у кожній валюті показу (UAH 3 582,11; EUR 73,87, а не живі 73,89); USD, доданий до показу
 *    пізніше, — «Живий перерахунок, не знімок» (86,33); листопад наживо (EUR −40,50; UAH −1 968,30); діапазон
 *    жовтень–листопад = знімок + живий листопад (I15, 33,37); повторне відкриття → наживо 73,89; повторне закриття →
 *    знімок версії 2 (73,89), версія 1 зберігається; «Чистий прибуток» лише для закритого жовтня.
 * Очікування — G11_EXPECTED (tests/stage6/reference/golden/misc.ts: вихід незалежної моделі, самоперевірка —
 * reference-golden.test.ts) і, додатково, модель pnlReport над сирими рядками застосунку (той самий журнал).
 * PGlite; TEST_DATABASE_URL — PostgreSQL 16.
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { financeEntries, financeReportSnapshots } from "~/db/schema";
import { createExpense } from "~/modules/expenses/expenses.server";
import { loadLivePnlTotal, loadPnlRange } from "~/modules/finance-analytics/pnl.server";
import { summarizePart } from "~/modules/finance-analytics/pnl-part";
import { saveFinanceSettings } from "~/modules/finance/core/settings.server";
import { closeMonth, confirmMonthItems, reopenMonth } from "~/modules/finance/periods/periods.server";
import { storeOfficialRates } from "~/modules/fx/rates-store.server";
import * as G from "../reference/golden";
import { pnlReport } from "../reference/model";
import { appJournal, appRates, GoldenOrder, money, openGoldenEnv, pnlNumbers, prodCtx, type GoldenEnv } from "./helpers";

const X = G.G11_EXPECTED;
const OCT = { from: "2026-10-01", to: "2026-10-31" };
const NOV = { from: "2026-11-01", to: "2026-11-30" };
const AT = X.addedCurrency.at;
const CONFIRM = {
  advertising: "none_this_month",
  payment_fees: "entered",
  platform_fees: "none_this_month",
  salaries: "none_this_month",
  rent_services: "entered",
  taxes_company: "none_this_month",
  other_expenses: "none_this_month",
} as const;

let env: GoldenEnv;
let o: GoldenOrder;
let closeResult: Awaited<ReturnType<typeof closeMonth>>;
let lateAdError: unknown;
/** id записів жовтня одразу після закриття (I12: після закриття їх набір не змінюється). */
let octoberAtClose: string[] = [];
const octoberIds = async () =>
  (await env.db.select({ id: financeEntries.id, d: financeEntries.recognizedOn }).from(financeEntries))
    .filter((e) => e.d >= OCT.from && e.d <= OCT.to)
    .map((e) => e.id)
    .sort();

const ctxAt = (at: string) => prodCtx(env, at);
const profitOf = async (at: string, range: { from: string; to: string }, currency: string) => {
  const r = await loadPnlRange(ctxAt(at), { ...range, currency });
  return { r, n: pnlNumbers(r) };
};

beforeAll(async () => {
  env = await openGoldenEnv(G.G1_RATES);
  await saveFinanceSettings(ctxAt("2026-10-01T08:00:00Z"), { displayCurrencies: [...X.snapshots.displayCurrencies] }, { reason: "G11" });
  o = await new GoldenOrder(env, G.G11_ORDER, { partnerCode: "GOLDG11E" }).create();
  await o.advance("2026-10-05T12:00:00Z");
  // Витрата періоду жовтня (послуги 300,00 грн датою 10.10), введена 12.10 — до закриття.
  const svc = G.G11_SERVICES_EXPENSE.versions[0]!;
  await createExpense(ctxAt(svc.enteredAt), { operationId: randomUUID(), category: svc.category, amount: svc.amount, currency: svc.currency, dateMode: "single", expenseDate: svc.date, description: "Послуги (вигадано)" });
  await o.advance("2026-10-20T09:00:00Z");
  await o.advance("2026-11-04T00:00:00Z");
  // Чек-лист: усі ☐ (зокрема податки — «за місяць немає») і закриття 05.11.
  const closedAt = X.snapshots.closedAt;
  await confirmMonthItems(ctxAt(closedAt), { month: OCT.from, values: CONFIRM, reason: "Перевірено (G11)" });
  closeResult = await closeMonth(ctxAt(closedAt), { month: OCT.from });
  octoberAtClose = await octoberIds();
  // 06.11: ручна реклама датою 20.10 → відмова; повернення Shopify (31.10) синхронізоване 06.11 → пізній запис.
  const ad = G.G11_LATE_AD.versions[0]!;
  try {
    await createExpense(ctxAt(ad.enteredAt), { operationId: randomUUID(), category: ad.category, amount: ad.amount, currency: ad.currency, dateMode: "single", expenseDate: ad.date, channel: "meta" });
  } catch (e) {
    lateAdError = e;
  }
  await o.advance("2026-11-06T10:00:00Z");
  // Курси, отримані ПІСЛЯ закриття (НБУ): EUR 10.10 і USD — через справжнє збереження офіційних курсів.
  const later = G.G11_RATES_LATER.filter((r) => !G.G1_RATES.some((x) => x.currency === r.currency && x.date === r.date));
  await storeOfficialRates(env.db, later.map((r) => ({ currency: r.currency, effectiveDate: r.date, rate: r.rate, units: r.units ?? 1, setOn: null })), { fetchedAt: new Date("2026-11-07T09:00:00Z"), mode: "production" });
  await o.advance(AT);
}, 120_000);

afterAll(async () => {
  await env?.close();
});

describe("G11 — month close end to end (real WP4 / WP6 / WP8 / core)", () => {
  it("October closed 05.11 with every confirmation: one final snapshot per display currency (UAH, EUR), «Чистий прибуток» allowed", async () => {
    expect(closeResult.netProfitEligible).toBe(true);
    expect(closeResult.snapshots.map((s) => [s.currency, s.version])).toEqual([
      ["UAH", X.snapshots.UAH.version],
      ["EUR", X.snapshots.EUR.version],
    ]);
    const snaps = await env.db.select().from(financeReportSnapshots).where(eq(financeReportSnapshots.periodFrom, OCT.from));
    expect(snaps.map((s) => [s.reportingCurrency.trim(), s.version, s.isFinal]).sort()).toEqual([
      ["EUR", 1, true],
      ["UAH", 1, true],
    ]);
    expect((await o.finance()).profitState).toBe("final");
  });

  it("a manual ad dated 20.10 entered 06.11 → refused (month closed); nothing posted into October after the close", async () => {
    expect(lateAdError).toMatchObject({ code: "finance.error.monthClosed" });
    const ads = await env.db.select().from(financeEntries).where(eq(financeEntries.category, "advertising"));
    expect(ads).toEqual([]);
    // I12: після закриття (пізнє повернення, курси, повторні синхронізації) жоден запис не з'явився в жовтні.
    expect(octoberAtClose.length).toBeGreaterThan(5);
    expect(await octoberIds()).toEqual(octoberAtClose);
  });

  it("the Shopify return of 31.10 synced 06.11 → «Пізній запис» 06.11, original_on and fx_on 31.10 (rate of the real date); partner adjustment the same", async () => {
    const es = await o.entries();
    const ret = es.find((e) => e.category === "refund_product")!;
    expect({ recognizedOn: ret.recognizedOn, originalOn: ret.originalOn, fxOn: ret.fxOn, isLate: ret.isLate }).toEqual(X.lateRefund);
    const adj = es.filter((e) => e.category === "partner_commission" && e.recognizedOn === "2026-11-06");
    expect(adj.map((e) => [e.amount, e.fxOn, e.isLate])).toEqual([["4.50", "2026-10-31", true]]);
  });

  it("the October report = its snapshot in every display currency (UAH 3 582,11 / EUR 73,87; turnover 6 256,50 / 129,00), not the live 73,89", async () => {
    for (const cur of ["UAH", "EUR"] as const) {
      const { r, n } = await profitOf(AT, OCT, cur);
      const x = X.snapshots[cur];
      expect(r.months[0], cur).toMatchObject({ source: "snapshot", status: "closed", snapshotVersion: x.version, liveNotSnapshot: false, netProfitEligible: true });
      expect([n.profitFact, n.turnover], cur).toEqual([x.profit, x.turnover]);
      expect(r.profitLabel, cur).toBe("net_profit");
    }
    // Живий перерахунок EUR уже інший (курс 10.10 = 48,60 отримано після закриття) — звіт справді зі знімка.
    const liveEur = summarizePart(await loadLivePnlTotal(ctxAt(AT), { ...OCT, currency: "EUR" }));
    expect(money(liveEur.profitFact)).toBe(X.snapshots.EUR.liveWouldBe);
    // Пізнє повернення — у листопаді: жовтень наживо в UAH не змінився.
    const liveUah = summarizePart(await loadLivePnlTotal(ctxAt(AT), { ...OCT, currency: "UAH" }));
    expect(money(liveUah.profitFact)).toBe(X.snapshots.UAH.profit);
  });

  it("the reference model on the app's own rows (journal + rates) gives the same live numbers (UAH / EUR, October and November)", async () => {
    const journal = await appJournal(env.db);
    const rates = await appRates(env.db);
    for (const [range, cur] of [
      [OCT, "UAH"],
      [OCT, "EUR"],
      [NOV, "UAH"],
      [NOV, "EUR"],
    ] as const) {
      const ref = pnlReport(journal, { ...range, currency: cur, ctx: { rates } });
      const live = summarizePart(await loadLivePnlTotal(ctxAt(AT), { ...range, currency: cur }));
      expect([money(live.profitFact), money(live.profitForecast), money(live.turnover)], `${range.from} ${cur}`).toEqual([ref.profit.fact, ref.profit.forecast, ref.turnover]);
    }
  });

  it("USD added to the display currencies after the close → «Живий перерахунок, не знімок» 86,33 for October", async () => {
    await saveFinanceSettings(ctxAt("2026-11-20T09:00:00Z"), { displayCurrencies: ["UAH", "EUR", X.addedCurrency.currency] }, { reason: "USD" });
    const { r, n } = await profitOf(AT, OCT, X.addedCurrency.currency);
    expect(r.months[0]).toMatchObject({ source: "live", status: "closed", liveNotSnapshot: true });
    expect(n.profitFact).toBe(X.addedCurrency.profit);
  });

  it("November (open) is live: EUR −40,50, UAH −1 968,30 (late return −45,00 and partner +4,50 at the 31.10 rate); profit label «after recorded costs»", async () => {
    for (const cur of ["EUR", "UAH"] as const) {
      const { r, n } = await profitOf(AT, NOV, cur);
      expect(r.months[0], cur).toMatchObject({ source: "live", status: "open", liveNotSnapshot: false });
      expect(n.profitFact, cur).toBe(X.november[cur]);
      expect(r.profitLabel, cur).toBe("profit_after_recorded_costs");
      expect(r.total.lateEntries, cur).toBeGreaterThanOrEqual(2);
    }
  });

  it("I15: October–November in EUR = October snapshot + live November (33,37); 05.10–06.11 the same; 06.10–31.10 = −6,19 from the snapshot day rows", async () => {
    const full = await profitOf(AT, { from: OCT.from, to: NOV.to }, "EUR");
    expect(full.r.months.map((m) => [m.month, m.source, m.liveNotSnapshot])).toEqual([
      ["2026-10-01", "snapshot", false],
      ["2026-11-01", "live", false],
    ]);
    expect(full.n.profitFact).toBe(X.octNovEur);
    expect(full.r.profitLabel).toBe("profit_after_recorded_costs");
    expect((await profitOf(AT, { from: "2026-10-05", to: "2026-11-06" }, "EUR")).n.profitFact).toBe(X.octNovEur);
    expect((await profitOf(AT, { from: "2026-10-06", to: OCT.to }, "EUR")).n.profitFact).toBe("-6.19");
    expect((await profitOf(AT, { from: OCT.from, to: NOV.to }, "USD")).r.months.map((m) => m.liveNotSnapshot)).toEqual([true, false]);
  });

  it("reopen (with a reason) → live 73,89 and no «Чистий прибуток»; closing again → snapshot version 2 (73,89) and version 1 kept", async () => {
    const ro = X.reopen;
    await reopenMonth(ctxAt(ro.reopenedAt), { month: OCT.from, reason: "Курс НБУ за 10.10 отримано пізніше (G11)" });
    const between = await profitOf("2026-11-12T00:00:00Z", OCT, "EUR");
    expect(between.r.months[0]).toMatchObject({ source: "live", status: "open" });
    expect(between.n.profitFact).toBe(ro.liveEur);
    expect(between.r.profitLabel).toBe("profit_after_recorded_costs");
    const again = await closeMonth(ctxAt(ro.reclosedAt), { month: OCT.from });
    expect(again.snapshots.find((s) => s.currency === "EUR")?.version).toBe(ro.versionEur);
    const after = await profitOf(AT, OCT, "EUR");
    expect(after.r.months[0]).toMatchObject({ source: "snapshot", snapshotVersion: ro.versionEur });
    expect(after.n.profitFact).toBe(ro.profitEurV2);
    const eur = await env.db
      .select({ version: financeReportSnapshots.version })
      .from(financeReportSnapshots)
      .where(and(eq(financeReportSnapshots.periodFrom, OCT.from), eq(financeReportSnapshots.reportingCurrency, "EUR")));
    expect(eur.map((s) => s.version).sort()).toEqual([1, 2]);
  });
});
