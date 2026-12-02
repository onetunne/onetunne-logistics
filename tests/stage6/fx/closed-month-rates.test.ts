/**
 * Етап 6, S5 (R1-00): ручний курс на дату в ЗАКРИТОМУ місяці, потрібний записам ВІДКРИТОГО місяця.
 * Виручка й комісії датуються курсом дня оплати (R1/D-25), пізні записи й сторно — справжньою датою, тож запис грудня може
 * мати fx_on у закритому листопаді. Чек-лист грудня (■ «Є курси для всіх валют показу») вимагає курс на цю дату, а НБУ
 * типово вимкнено (D-4). Раніше saveManualRate відхиляв будь-яку дату закритого місяця → грудень не закрити без повторного
 * відкриття листопада. Тепер:
 * - курс можна ДОДАТИ на дату закритого місяця, де курсу немає зовсім (ні на дату, ні запасного), лише з причиною;
 * - знімки листопада, записи листопада й інші курси не змінюються (новий курс лише заповнює прогалини); історія змін і
 *   аудит (позначка closedMonth) пишуться;
 * - замінити (ручний чи автоматичний на дату, або дата з запасним курсом) чи анулювати курс закритого місяця — відмова;
 * - чинний обмін валюти на дату (захисна перевірка) — відмова (перерахунок провів би записи закритого місяця);
 * - повторне надсилання тієї самої форми — «без змін»;
 * - після додавання грудень закривається; перелік «Курси, потрібні записам відкритих місяців» показує дату й місяць.
 */
import { randomUUID } from "node:crypto";
import { and, asc, count, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLog, financeChangeLog, financeEntries, financeReportSnapshots, fxConversions, fxRates } from "~/db/schema";
import { ForbiddenError, SYSTEM_ACTOR } from "~/domain/permissions";
import { postEntries } from "~/modules/finance/core/entries.server";
import { makeEntryInput } from "~/modules/finance/core/fakes";
import { saveFinanceSettings } from "~/modules/finance/core/settings.server";
import { closeMonth, getMonthOverview } from "~/modules/finance/periods/periods.server";
import { saveManualRate, voidManualRate } from "~/modules/fx/manual-rates.server";
import { getRateDateMonth, listRatesNeededByOpenMonths } from "~/modules/fx/queries.server";
import { rateFor } from "~/modules/fx/rate-for.server";
import { storeOfficialRates } from "~/modules/fx/rates-store.server";
import { createTestEnv, OWNER, STAFF, type TestEnv } from "../../helpers";
import { prodCtx } from "./helpers";

let env: TestEnv;
const P = { mode: "production" as const };
const NOV = "2026-11-01";
const DEC = "2026-12-01";
/** Листопад закривають 03.12, грудень — 05.01. */
const atDec3 = () => prodCtx(env, OWNER, new Date("2026-12-03T10:00:00Z"));
const atJan5 = () => prodCtx(env, OWNER, new Date("2027-01-05T10:00:00Z"));

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
}

const novSnapshots = () =>
  env.handle.db
    .select({ id: financeReportSnapshots.id, version: financeReportSnapshots.version, sha: financeReportSnapshots.dataSha256, isFinal: financeReportSnapshots.isFinal, data: financeReportSnapshots.data })
    .from(financeReportSnapshots)
    .where(eq(financeReportSnapshots.periodFrom, NOV))
    .orderBy(asc(financeReportSnapshots.reportingCurrency), asc(financeReportSnapshots.version));
const allEntries = () =>
  env.handle.db
    .select({ id: financeEntries.id, amount: financeEntries.amount, currency: financeEntries.currency, recognizedOn: financeEntries.recognizedOn, fxOn: financeEntries.fxOn })
    .from(financeEntries)
    .orderBy(asc(financeEntries.id));
const manualRows = (currency: string, date: string) =>
  env.handle.db
    .select()
    .from(fxRates)
    .where(and(eq(fxRates.source, "manual"), eq(fxRates.currency, currency), eq(fxRates.effectiveDate, date)))
    .orderBy(fxRates.version);
const ratesItem = async () => (await getMonthOverview(atJan5(), DEC)).checklist.items.find((i) => i.item === "rates_for_display_currencies")!;

beforeAll(async () => {
  env = await createTestEnv({ seed: false });
  await saveFinanceSettings(atDec3(), { displayCurrencies: ["UAH", "EUR"], reportingCurrency: "UAH" }, { reason: "test" });
  // Власник вводив EUR лише 12.11 і 19.11 (НБУ вимкнено); USD — рядок НБУ 10.11 (для перевірки «автоматичний на дату»).
  await saveManualRate(atDec3(), { currency: "EUR", effectiveDate: "2026-11-12", rate: "49" });
  await saveManualRate(atDec3(), { currency: "EUR", effectiveDate: "2026-11-19", rate: "49.2" });
  await storeOfficialRates(env.handle.db, [{ currency: "USD", effectiveDate: "2026-11-10", rate: "45", units: 1, setOn: null }], { fetchedAt: new Date(), mode: "production" });
  await env.handle.db.transaction((tx) =>
    postEntries(tx, SYSTEM_ACTOR, [
      makeEntryInput({ idempotencyKey: "cm:n1", category: "sales_product", amount: "1000.00", currency: "UAH", recognizedOn: "2026-11-12", fxOn: "2026-11-12" }),
      makeEntryInput({ idempotencyKey: "cm:n2", category: "sales_product", amount: "500.00", currency: "UAH", recognizedOn: "2026-11-20", fxOn: "2026-11-20" }),
    ]),
  );
  await closeMonth(atDec3(), { month: NOV });
  // Замовлення оплачено 28.11, відвантажено 02.12: запис грудня з датою курсу 28.11 (у закритому листопаді).
  await env.handle.db.transaction((tx) =>
    postEntries(tx, SYSTEM_ACTOR, [
      makeEntryInput({ idempotencyKey: "cm:d1", category: "sales_product", amount: "1000.00", currency: "UAH", recognizedOn: "2026-12-02", fxOn: "2026-11-28" }),
      makeEntryInput({ idempotencyKey: "cm:d2", category: "sales_product", amount: "20.00", currency: "EUR", recognizedOn: "2026-12-02", fxOn: "2026-11-28" }),
    ]),
  );
});
afterAll(async () => {
  await env.close();
});

describe("a missing rate dated in a closed month, needed by an open month (R1-00)", () => {
  it("December cannot be closed: its entries dated 28.11 have no EUR rate; the rates page lists the date as a closed-month date", async () => {
    // UAH-запис бракує курсу EUR (валюта показу); EUR-запис — і для гривні (немає курсу самої валюти), і для EUR.
    expect(await ratesItem()).toMatchObject({ status: "blocked", details: { UAH: 1, EUR: 2, entries: 2 } });
    expect((await getMonthOverview(atJan5(), DEC)).checklist.canClose).toBe(false);
    expect(await listRatesNeededByOpenMonths(atJan5())).toEqual({ rows: [{ currency: "EUR", date: "2026-11-28", entries: 2, monthClosed: true }], total: 1 });
    expect(await getRateDateMonth(atJan5(), "2026-11-28")).toEqual({ month: NOV, closed: true });
    expect(await getRateDateMonth(atJan5(), "2026-12-28")).toEqual({ month: DEC, closed: false });
    // Курс 01.12 не допомагає: майбутні курси ніколи не припускаються.
    expect(await rateFor(env.handle.db, "EUR", "2026-11-28", P)).toMatchObject({ ok: false });
  });

  it("the reason is required; staff is refused; nothing is written", async () => {
    expect(await code(saveManualRate(atJan5(), { currency: "EUR", effectiveDate: "2026-11-28", rate: "49.5" }))).toBe("financeFx.error.reasonRequired");
    await expect(saveManualRate(prodCtx(env, STAFF, new Date("2027-01-05T10:00:00Z")), { currency: "EUR", effectiveDate: "2026-11-28", rate: "49.5", reason: "x" })).rejects.toBeInstanceOf(ForbiddenError);
    expect(await manualRows("EUR", "2026-11-28")).toHaveLength(0);
  });

  it("the owner adds the rate; November's snapshots and entries do not change; history and audit are written; December closes", async () => {
    const snapsBefore = await novSnapshots();
    expect(snapsBefore.length).toBeGreaterThanOrEqual(2);
    expect(snapsBefore.every((s) => s.isFinal)).toBe(true);
    const entriesBefore = await allEntries();
    const r = await saveManualRate(atJan5(), { currency: "EUR", effectiveDate: "2026-11-28", rate: "49,5", reason: "Курс для виручки грудня, оплаченої 28.11", expectedVersion: 0 });
    // Зачеплено EUR-запис грудня (20,00 EUR × 49,5 = 990,00 грн тепер у підсумках); записи листопада — ні.
    expect(r).toMatchObject({ duplicate: false, version: 1, affectedEntries: 1, deltaReporting: "990.00", reportingCurrency: "UAH", completedLayers: 0, repricedConversions: 0 });
    expect(await novSnapshots()).toEqual(snapsBefore);
    expect(await allEntries()).toEqual(entriesBefore);
    const log = await env.handle.db
      .select()
      .from(financeChangeLog)
      .where(and(eq(financeChangeLog.entityType, "fx_rate"), eq(financeChangeLog.entityId, "EUR:2026-11-28")));
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ action: "create", reason: "Курс для виручки грудня, оплаченої 28.11", after: { source: "manual", rateVersion: 1, affectedEntries: 1 } });
    const [audit] = await env.handle.db.select().from(auditLog).where(and(eq(auditLog.action, "finance.fx_rate_saved"), eq(auditLog.entityId, (r as { id: string }).id)));
    expect(audit?.details).toMatchObject({ closedMonth: true, version: 1 });
    expect(await rateFor(env.handle.db, "EUR", "2026-11-28", P)).toMatchObject({ ok: true, source: "manual", ratePerUnit: "49.5", fallback: false });
    expect(await ratesItem()).toMatchObject({ status: "ok" });
    expect(await listRatesNeededByOpenMonths(atJan5())).toEqual({ rows: [], total: 0 });
    // Двічі надіслана та сама форма — «без змін», не відмова й не нова версія.
    expect(await saveManualRate(atJan5(), { currency: "EUR", effectiveDate: "2026-11-28", rate: "49.5", reason: "повтор", expectedVersion: 0 })).toMatchObject({ duplicate: true, version: 1 });
    expect(await manualRows("EUR", "2026-11-28")).toHaveLength(1);
    const closed = await closeMonth(atJan5(), { month: DEC });
    expect(closed.month).toBe(DEC);
    expect(await novSnapshots()).toEqual(snapsBefore);
  });

  it("an existing rate of a closed month is never replaced or voided (manual on the date, automatic on the date, fallback)", async () => {
    const ctx = atJan5();
    const before = await env.handle.db.select({ c: count() }).from(fxRates);
    // Ручний курс на дату (щойно доданий 28.11 і давній 19.11).
    expect(await code(saveManualRate(ctx, { currency: "EUR", effectiveDate: "2026-11-28", rate: "49.6", reason: "виправлення", expectedVersion: 1 }))).toBe("financeFx.error.closedMonthRateExists");
    expect(await code(saveManualRate(ctx, { currency: "EUR", effectiveDate: "2026-11-19", rate: "49.3", reason: "виправлення", expectedVersion: 1 }))).toBe("financeFx.error.closedMonthRateExists");
    // Запасний курс (19.11 для 20.11): новий курс 20.11 змінив би перераховані суми листопада.
    await expect(saveManualRate(ctx, { currency: "EUR", effectiveDate: "2026-11-20", rate: "49.4", reason: "x" })).rejects.toMatchObject({
      code: "financeFx.error.closedMonthRateExists",
      params: { month: NOV, currency: "EUR", date: "2026-11-20", rateDate: "2026-11-19" },
    });
    // Автоматичний (НБУ) курс на дату.
    expect(await code(saveManualRate(ctx, { currency: "USD", effectiveDate: "2026-11-10", rate: "45.5", reason: "x" }))).toBe("financeFx.error.closedMonthRateExists");
    // Анулювання — відмова завжди.
    expect(await code(voidManualRate(ctx, { currency: "EUR", effectiveDate: "2026-11-28", reason: "помилка", expectedVersion: 1 }))).toBe("finance.error.monthClosed");
    expect(await code(voidManualRate(ctx, { currency: "EUR", effectiveDate: "2026-11-12", reason: "помилка", expectedVersion: 1 }))).toBe("finance.error.monthClosed");
    expect((await manualRows("EUR", "2026-11-28")).map((x) => [x.version, x.isCurrent, x.ratePerUnit])).toEqual([[1, true, "49.5000000000"]]);
    expect(await env.handle.db.select({ c: count() }).from(fxRates)).toEqual(before);
  });

  it("a new rate in a closed month only fills gaps: no date that had a rate gets a different one", async () => {
    // 05.11: курсу немає (12.11 — пізніше, 29.10–04.11 порожньо). Дати 06–11.11 теж без курсу; 12.11 і далі — свої курси.
    const dates = ["2026-11-05", "2026-11-06", "2026-11-11", "2026-11-12", "2026-11-13", "2026-11-19", "2026-11-26"];
    const before = await Promise.all(dates.map((d) => rateFor(env.handle.db, "EUR", d, P)));
    await saveManualRate(atJan5(), { currency: "EUR", effectiveDate: "2026-11-05", rate: "48.8", reason: "заповнити прогалину" });
    const after = await Promise.all(dates.map((d) => rateFor(env.handle.db, "EUR", d, P)));
    dates.forEach((d, i) => {
      if (before[i]!.ok) expect(after[i]).toEqual(before[i]);
      else expect(after[i]).toMatchObject({ ok: true, rateDate: "2026-11-05" });
    });
    expect(before.filter((b) => !b.ok)).toHaveLength(3);
  });

  it("an active currency exchange on the date (defensive) is refused: its re-pricing would post into the closed month", async () => {
    await env.handle.db.insert(fxConversions).values({
      occurredOn: "2026-11-25",
      soldAmount: "10.00",
      soldCurrency: "GBP",
      boughtAmount: "560.00",
      boughtCurrency: "UAH",
      operationId: randomUUID(),
      createdBy: "test",
    });
    const entries = await allEntries();
    await expect(saveManualRate(atJan5(), { currency: "GBP", effectiveDate: "2026-11-25", rate: "56", reason: "x" })).rejects.toMatchObject({
      code: "finance.error.monthClosed",
      params: { month: NOV },
    });
    expect(await manualRows("GBP", "2026-11-25")).toHaveLength(0);
    expect(await allEntries()).toEqual(entries);
  });
});
