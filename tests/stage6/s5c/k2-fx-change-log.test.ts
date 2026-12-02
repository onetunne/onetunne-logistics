/**
 * Етап 6, крок S5c (K2, запит P3b 2; §8.4 docs/stage6-minor-findings.md): ручний курс, доданий на дату ЗАКРИТОГО місяця,
 * позначений у самій історії змін (`finance_change_log`, `fx_rate`, after.closedMonth = true), а не лише в audit_log:
 * - поле `closedMonth` дозволене лише для fx_rate і лише булеве (перелік полів історії — без персональних даних);
 * - курс відкритого місяця — без позначки (ключа немає);
 * - «Історія змін» (Фінанси → Звіти, вкладка «Історія») показує позначку (ключ і значення, як усі поля історії) українською
 *   й англійською без сирих ключів перекладу; сторінка «Курси» (версії ручних курсів) працює як раніше.
 * Дані вигадані. PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { auditLog, financeChangeLog } from "~/db/schema";
import { SYSTEM_ACTOR, type Actor } from "~/domain/permissions";
import { assertChangeValues, CHANGE_LOG_FIELDS } from "~/modules/finance/core/change-log.server";
import { postEntries } from "~/modules/finance/core/entries.server";
import { makeEntryInput } from "~/modules/finance/core/fakes";
import { saveFinanceSettings } from "~/modules/finance/core/settings.server";
import { listFinanceHistory } from "~/modules/finance-reports/history.server";
import { closeMonth } from "~/modules/finance/periods/periods.server";
import { saveManualRate } from "~/modules/fx/manual-rates.server";
import { listManualRateVersions } from "~/modules/fx/queries.server";
import type { RequestContext } from "~/server/types";
import { createTestEnv, OWNER, type TestEnv } from "../../helpers";
import { renderPage, type PageModuleLike } from "../analytics/render";
import { prodCtx } from "../fx/helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

let env: TestEnv;
const atDec3 = () => prodCtx(env, OWNER, new Date("2026-12-03T10:00:00Z"));
const atJan5 = () => prodCtx(env, OWNER, new Date("2027-01-05T10:00:00Z"));
const changes = (entityId: string) =>
  env.handle.db.select().from(financeChangeLog).where(and(eq(financeChangeLog.entityType, "fx_rate"), eq(financeChangeLog.entityId, entityId))).orderBy(financeChangeLog.id);

beforeAll(async () => {
  env = await createTestEnv({ seed: false });
  await saveFinanceSettings(atDec3(), { displayCurrencies: ["UAH", "EUR"], reportingCurrency: "UAH" }, { reason: "test" });
  await saveManualRate(atDec3(), { currency: "EUR", effectiveDate: "2026-11-12", rate: "49" });
  await env.handle.db.transaction((tx) =>
    postEntries(tx, SYSTEM_ACTOR, [makeEntryInput({ idempotencyKey: "k2:n1", category: "sales_product", amount: "1000.00", currency: "UAH", recognizedOn: "2026-11-12", fxOn: "2026-11-12" })]),
  );
  await closeMonth(atDec3(), { month: "2026-11-01" });
  // Запис грудня з датою курсу 28.11 (оплата в закритому листопаді) — курс на 28.11 потрібен.
  await env.handle.db.transaction((tx) =>
    postEntries(tx, SYSTEM_ACTOR, [makeEntryInput({ idempotencyKey: "k2:d1", category: "sales_product", amount: "20.00", currency: "EUR", recognizedOn: "2026-12-02", fxOn: "2026-11-28" })]),
  );
});
afterAll(async () => {
  await env.close();
});

describe("fx_rate change log: closedMonth marks a rate added in a closed month (S5c)", () => {
  it("the whitelist allows a boolean closedMonth for fx_rate only", () => {
    expect(CHANGE_LOG_FIELDS.fx_rate).toContain("closedMonth");
    expect(assertChangeValues("fx_rate", { currency: "EUR", effectiveDate: "2026-11-28", closedMonth: true })).toEqual({ currency: "EUR", effectiveDate: "2026-11-28", closedMonth: true });
    expect(() => assertChangeValues("fx_rate", { closedMonth: "true" })).toThrow(/closedMonth/);
    expect(() => assertChangeValues("expense", { closedMonth: true })).toThrow(/closedMonth/);
    expect(() => assertChangeValues("period", { closedMonth: true })).toThrow(/closedMonth/);
  });

  it("closed-month addition → after.closedMonth = true (and the audit flag); an open-month rate → no closedMonth key", async () => {
    const r = await saveManualRate(atJan5(), { currency: "EUR", effectiveDate: "2026-11-28", rate: "49,5", reason: "rate for December revenue paid 28.11", expectedVersion: 0 });
    expect(r).toMatchObject({ duplicate: false, version: 1, affectedEntries: 1 });
    const [closed] = await changes("EUR:2026-11-28");
    expect(closed).toMatchObject({ action: "create", after: { source: "manual", rateVersion: 1, closedMonth: true } });
    const [audit] = await env.handle.db.select().from(auditLog).where(and(eq(auditLog.action, "finance.fx_rate_saved"), eq(auditLog.entityId, (r as { id: string }).id)));
    expect(audit?.details).toMatchObject({ closedMonth: true });
    // Курс відкритого грудня — звичайне створення, без позначки.
    await saveManualRate(atJan5(), { currency: "EUR", effectiveDate: "2026-12-10", rate: "50", reason: "open month" });
    const [open] = await changes("EUR:2026-12-10");
    expect(open!.after).not.toHaveProperty("closedMonth");
    const [nov12] = await changes("EUR:2026-11-12");
    expect(nov12!.after).not.toHaveProperty("closedMonth");
    // Сторінка «Курси» (версії ручних курсів читають історію змін) — вплив як раніше.
    const versions = await listManualRateVersions(atJan5(), { currency: "EUR" });
    expect(versions.find((v) => v.effectiveDate === "2026-11-28")).toMatchObject({ version: 1, affectedEntries: 1, reportingCurrency: "UAH" });
  });

  it("«Історія змін» shows the closed-month flag of that row (uk + en), no raw translation keys", async () => {
    const hist = await listFinanceHistory(atJan5(), { entityType: "fx_rate" });
    expect(hist.rows.find((h) => h.entityId === "EUR:2026-11-28")?.after).toMatchObject({ closedMonth: true });
    expect(hist.rows.find((h) => h.entityId === "EUR:2026-12-10")?.after).not.toHaveProperty("closedMonth");
    const reports = (await import("~/pages/finance-reports")) as unknown as PageModuleLike;
    for (const locale of ["uk", "en"] as const) {
      m.ctx = { ...atJan5(), basePath: "/demo", locale } as RequestContext;
      const page = await renderPage(reports, "http://localhost/demo/finance/reports?tab=history&entity=fx_rate", { actor: OWNER as Actor, locale, path: "finance/reports" });
      expect(page.status).toBe(200);
      const text = page.html
        .replace(/<script[\s\S]*?<\/script>/g, " ")
        .replace(/<style[\s\S]*?<\/style>/g, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/&[a-z]+;|&#\d+;/g, " ");
      // Рядок курсу 28.11: позначка видима поруч із датою курсу.
      const at = text.indexOf("EUR:2026-11-28");
      expect(at, locale).toBeGreaterThan(-1);
      const row = text.slice(at, text.indexOf("rate for December revenue", at));
      expect(row, locale).toMatch(/closedMonth: true/);
      // Рядок відкритого місяця — без позначки.
      const openAt = text.indexOf("EUR:2026-12-10");
      expect(text.slice(openAt, text.indexOf("open month", openAt)), locale).not.toMatch(/closedMonth/);
      expect(text, locale).not.toMatch(/financeReports\.|financeUi\.|finance\.change/);
      if (locale === "en") expect(text).not.toMatch(/[А-Яа-яІіЇїЄєҐґ]/);
    }
  });
});
