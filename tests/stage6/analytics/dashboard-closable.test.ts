/**
 * Етап 6, крок S4 (E2): «Потребує уваги» на панелі «Фінанси» НІКОЛИ не каже «{місяць} можна закрити», коли чек-лист
 * місяця блокує закриття (■). «Можна закрити» — лише для місяця, перевіреного тим самим правилом, що сторінка
 * «Фінанси → Місяці» і closeMonth: факти чек-листа (computeChecklistFacts) → evaluateChecklist(...).canClose; панель
 * перевіряє CLOSABILITY_CHECKS (S4b: 2) найновіших відкритих минулих місяців (обмежена кількість запитів), інші відкриті
 * минулі місяці з даними — «{місяць} не закрито — перевірте чек-лист» (не зникають мовчки й не видаються за «можна
 * закрити»). Команда Telegram finance_attention (S4b) — УСІ відкриті минулі місяці (і «можна закрити», і «не закрито»).
 * Раніше: будь-який відкритий повністю минулий місяць із даними показувався як «можна закрити» (демо — «11.2026 можна
 * закрити», хоча сторінка місяця — «Закрити не можна»).
 * Журнал вигаданий (journal-fixture), «зараз» — 12.11.2026: жовтень — замовлення остаточне, курси є (можна закрити);
 * вересень — попереднє замовлення (■ orders_final); серпень — немає курсу EUR (■ rates_for_display_currencies).
 * PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { formatMonth } from "~/components/finance/format-ui";
import { orderFinance } from "~/db/schema";
import { resolvePreset } from "~/lib/periods";
import { CLOSABILITY_CHECKS, loadFinanceDashboard } from "~/modules/finance-analytics/dashboard.server";
import { saveFinanceSettings } from "~/modules/finance/core/settings.server";
import { formatIsoDate } from "~/lib/format";
import { formatFinanceCommandOutcome, runFinanceCommand, type FinanceAttentionResult } from "~/modules/finance-reports/commands.server";
import { closeMonth, getMonthOverview, reopenMonth } from "~/modules/finance/periods/periods.server";
import type { RequestContext } from "~/server/types";
import { OWNER, STAFF, type TestEnv } from "../../helpers";
import { ctxAt, openEnv, rate } from "../expenses/helpers";
import type { RefJournal } from "../reference/model";
import { insertJournal, type JournalIds } from "./journal-fixture";
import { renderPage, type PageModuleLike } from "./render";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));
// Справжні функції сторінки «Місяці»; computeChecklistFacts — зі спостереженням викликів (скільки місяців перевіряє панель).
const facts = vi.hoisted(() => ({ months: [] as string[] }));
vi.mock("~/modules/finance/periods/periods.server", async (importOriginal) => {
  const orig = await importOriginal<typeof import("~/modules/finance/periods/periods.server")>();
  return {
    ...orig,
    computeChecklistFacts: (...args: Parameters<typeof orig.computeChecklistFacts>) => {
      facts.months.push(args[1]);
      return orig.computeChecklistFacts(...args);
    },
  };
});

const NOW = "2026-11-12T10:00:00Z";
const AUG = "2026-08-01";
const SEP = "2026-09-01";
const OCT = "2026-10-01";

const e = (orderId: string, category: string, amount: string, d: string) => ({
  key: `${orderId}:${category}:${d}:${amount}`,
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
});
const settled = { state: "actual" as const };
const JOURNAL = {
  entries: [
    e("A1", "sales_product", "800.00", "2026-08-10"),
    e("A1", "cogs", "-300.00", "2026-08-10"),
    e("S1", "sales_product", "600.00", "2026-09-25"),
    e("S1", "cogs", "-250.00", "2026-09-25"),
    e("F1", "sales_product", "1000.00", "2026-10-10"),
    e("F1", "cogs", "-400.00", "2026-10-10"),
    e("N1", "sales_product", "700.00", "2026-11-03"),
  ],
  orders: [
    { orderId: "A1", state: "final", recognizedOn: "2026-08-10", country: "DE", components: { revenue: settled, cogs: settled } },
    { orderId: "S1", state: "preliminary", recognizedOn: "2026-09-25", country: "PL", components: { revenue: settled, cogs: settled } },
    { orderId: "F1", state: "final", recognizedOn: "2026-10-10", country: "DE", components: { revenue: settled, cogs: settled } },
    { orderId: "N1", state: "preliminary", recognizedOn: "2026-11-03", country: "DE", components: { revenue: settled } },
  ],
  forecasts: [],
} as unknown as RefJournal;

let env: TestEnv;
let ids: JournalIds;
const period = () => ({ preset: "thisMonth" as const, range: resolvePreset("thisMonth", "2026-11-12"), granularity: "day" as const, compare: "none" as const, compareRange: null });
const text = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z]+;|&#\d+;/g, " ")
    .replace(/\s+/g, " ");

/** Панель + «правда» сторінки місяця (getMonthOverview → checklist.canClose) для кожного згаданого місяця. */
async function attention() {
  const ctx = ctxAt(env, NOW);
  const d = await loadFinanceDashboard(ctx, { period: period() });
  const truth: Record<string, boolean> = {};
  for (const month of [...d.attention.closableMonths, ...d.attention.unclosedMonths]) truth[month] = (await getMonthOverview(ctx, month)).checklist.canClose;
  return { closable: d.attention.closableMonths, unclosed: d.attention.unclosedMonths, truth };
}

beforeAll(async () => {
  env = await openEnv();
  const ctx = ctxAt(env, NOW);
  await saveFinanceSettings(ctx, { displayCurrencies: ["UAH", "EUR"], reportingCurrency: "UAH" }, { reason: "test" });
  // EUR — лише з 20.09: серпневі записи без курсу валюти показу (■), вересень і жовтень — з курсом.
  for (let d = new Date("2026-09-20T00:00:00Z"); d <= new Date("2026-11-12T00:00:00Z"); d = new Date(d.getTime() + 86_400_000)) {
    await rate(env.handle.db, "EUR", d.toISOString().slice(0, 10), "48.0000");
  }
  ids = await insertJournal(env.handle.db, JOURNAL);
});
afterAll(async () => {
  await env.close();
});

describe("dashboard «Needs attention»: «can be closed» only for a month the periods checklist allows closing", () => {
  it("two months are checked (the newest); the rest are «not closed — check the checklist», never «can be closed»", () => {
    expect(CLOSABILITY_CHECKS).toBe(2);
  });

  it("A: October (newest, closable by the checklist) → «can be closed»; September and August → «not closed»", async () => {
    const a = await attention();
    expect(a.closable).toEqual([OCT]);
    expect(a.unclosed).toEqual([SEP, AUG]);
    expect(a.truth[OCT]).toBe(true);
    // The current month is never offered (not fully past).
    expect([...a.closable, ...a.unclosed]).not.toContain("2026-11-01");
  });

  it("A (page, uk / en): «можна закрити» only for October; September and August — «не закрито — перевірте чек-лист»; links to the month", async () => {
    const page = (await import("~/pages/finance")) as unknown as PageModuleLike;
    for (const locale of ["uk", "en"] as const) {
      m.ctx = { ...env.ctx(OWNER), now: () => new Date(NOW), basePath: "/demo", locale };
      const r = await renderPage(page, "http://localhost/demo", { actor: OWNER, locale });
      expect(r.status).toBe(200);
      const t = text(r.html);
      const closable = (mm: string) => (locale === "uk" ? `${formatMonth(mm, locale)} можна закрити` : `${formatMonth(mm, locale)} can be closed`);
      const notClosed = (mm: string) =>
        locale === "uk" ? `${formatMonth(mm, locale)} не закрито — перевірте чек-лист` : `${formatMonth(mm, locale)} is not closed — check the checklist`;
      expect(t).toContain(closable(OCT));
      expect(t).not.toContain(closable(SEP));
      expect(t).not.toContain(closable(AUG));
      expect(t).toContain(notClosed(SEP));
      expect(t).toContain(notClosed(AUG));
      expect(t).not.toContain(notClosed(OCT));
      expect(r.html).toContain(`href="/demo/finance/periods?month=${OCT}"`);
      expect(r.html).toContain(`href="/demo/finance/periods?month=${SEP}"`);
    }
  });

  it("the checklist is evaluated for the two newest months only, however many open past months there are (bounded queries)", async () => {
    facts.months.length = 0;
    const d = await loadFinanceDashboard(ctxAt(env, NOW), { period: period() });
    expect(d.attention.closableMonths.length + d.attention.unclosedMonths.length).toBe(3);
    expect(facts.months).toEqual([OCT, SEP]);
  });

  it("A (Telegram finance_attention): ALL open past months — «can be closed» and «not closed» — oldest first; never the current month", async () => {
    const r = await runFinanceCommand(ctxAt(env, NOW), "finance_attention", {});
    expect(r.status).toBe("ok");
    const d = (r as { data: FinanceAttentionResult }).data;
    // Раніше — лише «можна закрити» ([OCT]): вересень і серпень, не закриті, зникали з команди.
    expect(d.openPastMonths).toEqual([AUG, SEP, OCT]);
    const mm = (x: string, locale: "uk" | "en") => formatIsoDate(x, locale).slice(3);
    expect(formatFinanceCommandOutcome(r, "uk")).toContain(`минулі місяці не закрито: ${[AUG, SEP, OCT].map((x) => mm(x, "uk")).join(", ")}`);
    expect(formatFinanceCommandOutcome(r, "en")).toContain(`past months not closed: ${[AUG, SEP, OCT].map((x) => mm(x, "en")).join(", ")}`);
  });

  it("B: October closed → September is the newest: checked, blocked by «orders not final» → «not closed»; nothing «can be closed»", async () => {
    await closeMonth(ctxAt(env, NOW), { month: OCT });
    const a = await attention();
    expect(a.closable).toEqual([]);
    expect(a.unclosed).toEqual([SEP, AUG]);
    expect(a.truth[SEP]).toBe(false);
    expect((await getMonthOverview(ctxAt(env, NOW), SEP)).checklist.items.find((i) => i.item === "orders_final")?.status).toBe("blocked");
  });

  it("C: September's order becomes final → September «can be closed» (the periods page agrees); August still «not closed»", async () => {
    await env.handle.db.update(orderFinance).set({ profitState: "final" }).where(eq(orderFinance.orderId, ids.orders.get("S1")!));
    const a = await attention();
    expect(a.closable).toEqual([SEP]);
    expect(a.unclosed).toEqual([AUG]);
    expect(a.truth[SEP]).toBe(true);
  });

  it("D: September closed → August is checked: blocked by a missing EUR rate → «not closed»; staff never gets the dashboard", async () => {
    await closeMonth(ctxAt(env, NOW), { month: SEP });
    const a = await attention();
    expect(a.closable).toEqual([]);
    expect(a.unclosed).toEqual([AUG]);
    expect(a.truth[AUG]).toBe(false);
    expect((await getMonthOverview(ctxAt(env, NOW), AUG)).checklist.items.find((i) => i.item === "rates_for_display_currencies")?.status).toBe("blocked");
    expect(((await runFinanceCommand(ctxAt(env, NOW), "finance_attention", {})) as { data: FinanceAttentionResult }).data.openPastMonths).toEqual([AUG]);
    await expect(loadFinanceDashboard(ctxAt(env, NOW, STAFF), { period: period() })).rejects.toThrow();
    await expect(runFinanceCommand(ctxAt(env, NOW, STAFF), "finance_attention", {})).rejects.toThrow();
  });

  it("E: three closable open months (October and September reopened, August rates added) → the two newest «can be closed», August unchecked → «not closed»", async () => {
    for (let d = new Date("2026-08-01T00:00:00Z"); d < new Date("2026-09-20T00:00:00Z"); d = new Date(d.getTime() + 86_400_000)) {
      await rate(env.handle.db, "EUR", d.toISOString().slice(0, 10), "47.0000");
    }
    await reopenMonth(ctxAt(env, NOW), { month: OCT, reason: "test" });
    await reopenMonth(ctxAt(env, NOW), { month: SEP, reason: "test" });
    facts.months.length = 0;
    const a = await attention();
    expect(a.closable).toEqual([OCT, SEP]);
    expect(a.unclosed).toEqual([AUG]);
    // Неперевірений серпень справді можна закрити, але панель про це не стверджує — лише «не закрито — перевірте чек-лист».
    expect([a.truth[OCT], a.truth[SEP], a.truth[AUG]]).toEqual([true, true, true]);
    expect(facts.months).toEqual([OCT, SEP]);
    expect(((await runFinanceCommand(ctxAt(env, NOW), "finance_attention", {})) as { data: FinanceAttentionResult }).data.openPastMonths).toEqual([AUG, SEP, OCT]);
  });
});
