/**
 * Етап 6, крок S5d (L1):
 * - запит K2 1 / §8.9 «R1-00 / K2, R9-39»: «Звіти» → «Історія змін» (`changeText`) показує спершу позначки й поля впливу
 *   (`closedMonth`, `rateVersion`, `affectedEntries`, `deltaReporting`, `reportingCurrency` …), далі змінені й незмінені поля
 *   за абеткою — незалежно від порядку ключів jsonb (PostgreSQL упорядковує ключі за довжиною); до 10 полів, решта —
 *   «… (+N)». Перевірено чистою функцією (перестановки ключів) і справжнім рядком `finance_change_log` (порядок ключів —
 *   як повертає база) на сторінці uk / en;
 * - запит K2 3 / §8.9 «R1-00 / K2»: картка «Версії ручних курсів» (сторінка «Курси») показує значок «Закритий місяць» для
 *   версії, доданої на дату закритого місяця (`after.closedMonth` з того самого читання історії — без нових запитів);
 *   звичайна версія — без значка. uk / en.
 * Дані вигадані. PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { financeChangeLog } from "~/db/schema";
import { SYSTEM_ACTOR, type Actor } from "~/domain/permissions";
import { DICTIONARIES } from "~/i18n";
import { postEntries } from "~/modules/finance/core/entries.server";
import { makeEntryInput } from "~/modules/finance/core/fakes";
import { saveFinanceSettings } from "~/modules/finance/core/settings.server";
import { closeMonth } from "~/modules/finance/periods/periods.server";
import { saveManualRate } from "~/modules/fx/manual-rates.server";
import { listManualRateVersions } from "~/modules/fx/queries.server";
import { CHANGE_TEXT_MAX_KEYS, changeText } from "~/pages/finance-reports";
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

const CYRILLIC = /[А-Яа-яІіЇїЄєҐґ]/;
const visible = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<!-- -->/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z]+;|&#\d+;|&#x[0-9a-f]+;/gi, " ")
    .replace(/\s+/g, " ");
/** Порядок ключів jsonb PostgreSQL: коротші першими, однакової довжини — побайтово. */
const jsonbOrder = (o: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0)));
const shuffled = (o: Record<string, unknown>, seed: number) => {
  const e = Object.entries(o);
  for (let i = e.length - 1; i > 0; i--) {
    seed = (seed * 9301 + 49297) % 233280;
    const j = Math.floor((seed / 233280) * (i + 1));
    [e[i], e[j]] = [e[j]!, e[i]!];
  }
  return Object.fromEntries(e);
};
/** Назви полів у тексті `changeText` (по порядку). */
const fieldsOf = (text: string) => [...text.matchAll(/(?:^|; )([A-Za-z]+): /g)].map((x) => x[1]!);

/** after рядка `fx_rate` для курсу, доданого в закритому місяці (як пише saveManualRate). */
const FX_AFTER = {
  currency: "EUR",
  quoteCurrency: "UAH",
  effectiveDate: "2026-11-28",
  rate: "49.5",
  units: 1,
  ratePerUnit: "49.5",
  source: "manual",
  rateVersion: 1,
  affectedEntries: 1,
  deltaReporting: "990.00",
  reportingCurrency: "UAH",
  closedMonth: true,
};

describe("changeText: flags and impact fields first, independent of jsonb key order (pure)", () => {
  it("fx_rate created in a closed month: closedMonth, rateVersion, affectedEntries, deltaReporting, reportingCurrency first; the same text for any key order", () => {
    const text = changeText(null, jsonbOrder(FX_AFTER));
    expect(fieldsOf(text).slice(0, 5)).toEqual(["closedMonth", "rateVersion", "affectedEntries", "deltaReporting", "reportingCurrency"]);
    expect(text.startsWith("closedMonth: true; rateVersion: 1; affectedEntries: 1; deltaReporting: 990.00; reportingCurrency: UAH; ")).toBe(true);
    // Решта — за абеткою; 12 полів → 10 показано й «… (+2)».
    expect(fieldsOf(text)).toEqual(["closedMonth", "rateVersion", "affectedEntries", "deltaReporting", "reportingCurrency", "currency", "effectiveDate", "quoteCurrency", "rate", "ratePerUnit"]);
    expect(CHANGE_TEXT_MAX_KEYS).toBe(10);
    expect(text.endsWith("; … (+2)")).toBe(true);
    for (let seed = 1; seed <= 20; seed++) expect(changeText(null, shuffled(FX_AFTER, seed)), `seed ${seed}`).toBe(text);
  });

  it("an update shows priority fields, then changed, then unchanged fields; deletions keep «before → —»", () => {
    const before = jsonbOrder({ version: 1, status: "active", amount: "10.00", currency: "UAH", category: "rent" });
    const after = jsonbOrder({ version: 2, status: "active", amount: "12.00", currency: "UAH", category: "rent" });
    expect(changeText(before, after)).toBe("status: active → active; amount: 10.00 → 12.00; version: 1 → 2; category: rent → rent; currency: UAH → UAH");
    expect(changeText(before, null)).toBe("status: active → —; amount: 10.00 → —; category: rent → —; currency: UAH → —; version: 1 → —");
    expect(changeText(null, null)).toBe("");
  });
});

let env: TestEnv;
const atDec3 = () => prodCtx(env, OWNER, new Date("2026-12-03T10:00:00Z"));
const atJan5 = () => prodCtx(env, OWNER, new Date("2027-01-05T10:00:00Z"));

beforeAll(async () => {
  env = await createTestEnv({ seed: false });
  await saveFinanceSettings(atDec3(), { displayCurrencies: ["UAH", "EUR"], reportingCurrency: "UAH" }, { reason: "test" });
  await saveManualRate(atDec3(), { currency: "EUR", effectiveDate: "2026-11-12", rate: "49" });
  await env.handle.db.transaction((tx) =>
    postEntries(tx, SYSTEM_ACTOR, [makeEntryInput({ idempotencyKey: "l1:n1", category: "sales_product", amount: "1000.00", currency: "UAH", recognizedOn: "2026-11-12", fxOn: "2026-11-12" })]),
  );
  await closeMonth(atDec3(), { month: "2026-11-01" });
  // Запис грудня з датою курсу 28.11 (оплата в закритому листопаді) — курс на 28.11 потрібен.
  await env.handle.db.transaction((tx) =>
    postEntries(tx, SYSTEM_ACTOR, [makeEntryInput({ idempotencyKey: "l1:d1", category: "sales_product", amount: "20.00", currency: "EUR", recognizedOn: "2026-12-02", fxOn: "2026-11-28" })]),
  );
  await saveManualRate(atJan5(), { currency: "EUR", effectiveDate: "2026-11-28", rate: "49,5", reason: "rate for December revenue paid 28.11", expectedVersion: 0 });
  await saveManualRate(atJan5(), { currency: "EUR", effectiveDate: "2026-12-10", rate: "50", reason: "open month rate" });
});
afterAll(async () => {
  await env?.close();
});

describe("«Історія змін» with a real change-log row (key order as the database returns it)", () => {
  it("the stored row's keys come back in jsonb order; the page shows the flag and every impact field (uk + en)", async () => {
    const [row] = await env.handle.db
      .select()
      .from(financeChangeLog)
      .where(and(eq(financeChangeLog.entityType, "fx_rate"), eq(financeChangeLog.entityId, "EUR:2026-11-28")));
    const after = row!.after as Record<string, unknown>;
    expect(after).toMatchObject({ closedMonth: true, rateVersion: 1, affectedEntries: 1, reportingCurrency: "UAH" });
    expect(typeof after.deltaReporting).toBe("string");
    // Передумова: порядок ключів бази — jsonb (за довжиною), тож перші 8 ключів без сортування не містять полів впливу.
    expect(Object.keys(after)).toEqual(Object.keys(jsonbOrder(after)));
    expect(Object.keys(after).slice(0, 8)).not.toContain("affectedEntries");
    expect(Object.keys(after).slice(0, 8)).not.toContain("deltaReporting");

    const reports = (await import("~/pages/finance-reports")) as unknown as PageModuleLike;
    for (const locale of ["uk", "en"] as const) {
      m.ctx = { ...atJan5(), basePath: "/demo", locale } as RequestContext;
      const page = await renderPage(reports, "http://localhost/demo/finance/reports?tab=history&entity=fx_rate", { actor: OWNER as Actor, locale, path: "finance/reports" });
      expect(page.status).toBe(200);
      const text = visible(page.html);
      const at = text.indexOf("EUR:2026-11-28");
      expect(at, locale).toBeGreaterThan(-1);
      const rowText = text.slice(at, text.indexOf("rate for December revenue", at));
      const fields = fieldsOf(rowText.slice(rowText.indexOf("closedMonth")));
      expect(fields.slice(0, 5), locale).toEqual(["closedMonth", "rateVersion", "affectedEntries", "deltaReporting", "reportingCurrency"]);
      expect(rowText, locale).toContain("closedMonth: true");
      expect(rowText, locale).toContain("rateVersion: 1");
      expect(rowText, locale).toContain("affectedEntries: 1");
      expect(rowText, locale).toContain(`deltaReporting: ${String(after.deltaReporting)}`);
      // Курс відкритого місяця — без позначки, але з полями впливу.
      const openAt = text.indexOf("EUR:2026-12-10");
      const openRow = text.slice(openAt, text.indexOf("open month rate", openAt));
      expect(openRow, locale).not.toMatch(/closedMonth/);
      expect(fieldsOf(openRow.slice(openRow.indexOf("rateVersion"))).slice(0, 4), locale).toEqual(["rateVersion", "affectedEntries", "deltaReporting", "reportingCurrency"]);
      if (locale === "en") expect(text).not.toMatch(CYRILLIC);
    }
  });
});

describe("«Версії ручних курсів»: «Закритий місяць» badge for a version added in a closed month", () => {
  it("listManualRateVersions carries closedMonth from the same change-log read", async () => {
    const versions = await listManualRateVersions(atJan5(), { currency: "EUR" });
    expect(versions.find((v) => v.effectiveDate === "2026-11-28")).toMatchObject({ version: 1, closedMonth: true, affectedEntries: 1 });
    expect(versions.find((v) => v.effectiveDate === "2026-12-10")).toMatchObject({ closedMonth: false });
    expect(versions.find((v) => v.effectiveDate === "2026-11-12")).toMatchObject({ closedMonth: false });
  });

  for (const locale of ["uk", "en"] as const) {
    it(`${locale}: the rates page shows the badge on the 28.11 version only`, async () => {
      m.ctx = { ...atJan5(), basePath: "/demo", locale } as RequestContext;
      const page = (await import("~/pages/finance-rates")) as unknown as PageModuleLike;
      const r = await renderPage(page, "http://localhost/demo/finance/rates", { actor: OWNER as Actor, locale, path: "finance/rates" });
      expect(r.status).toBe(200);
      const label = DICTIONARIES[locale]["financeFx.versions.closedMonth"]!;
      const help = DICTIONARIES[locale]["financeFx.versions.closedMonthHelp"]!;
      expect(label).toBeTruthy();
      expect(r.html.match(/data-closed-month=""/g)?.length, locale).toBe(1);
      // Значок — у рядку версії 28.11 (рядок таблиці від дати до наступного рядка).
      const html = r.html.replace(/<!-- -->/g, "");
      const rows = html.split(/<tr[\s>]/).filter((x) => x.includes("data-closed-month"));
      expect(rows.length, locale).toBe(1);
      expect(visible(rows[0]!), locale).toMatch(/28[./]11|11\/28|28 Nov|Nov 28/);
      expect(visible(rows[0]!), locale).toContain(label);
      expect(rows[0], locale).toContain(`title="${help.replace(/'/g, "&#x27;")}"`);
      if (locale === "en") {
        expect(label).not.toMatch(CYRILLIC);
        expect(help).not.toMatch(CYRILLIC);
      }
    });
  }
});
