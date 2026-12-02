/**
 * Етап 6, WP10: сторінки «Звіти» (`/finance/reports`: звіт, знімки, експорт, історія) і «Налаштування фінансів»
 * (`/finance/settings`) — SSR з їхнім loader / action на фінансовому демо (закритий місяць M2), uk / en:
 * - власник: ключові блоки (стабільні data-testid для E2E), текст для бота, знімок закритого місяця з порівнянням
 *   «остаточний знімок закритого місяця»; дані звіту без денних рядків; «Зберегти звіт» → нова версія;
 * - працівник і підроблений працівник із фінансовими дозволами — 403 на кожній вкладці, в action і в налаштуваннях;
 * - налаштування: повна форма зберігає нову версію з історією; помилки полів; застаріла версія — відмова; вимикач НБУ у
 *   демо — відмова; зміна валюти звітності НЕ переписує знімки закритого місяця.
 * Дані вигадані. PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "~/db/schema";
import { demoCalendar, type DemoCalendar } from "~/db/seed/demo-finance.server";
import type { Actor } from "~/domain/permissions";
import { DICTIONARIES } from "~/i18n";
import { monthEnd } from "~/lib/periods";
import { getFinanceSettings } from "~/modules/finance/core/settings.server";
import { FINANCE_EXPORT_DATASETS, DATASET_FORMATS, FINANCE_EXPORT_FORMATS } from "~/modules/finance-reports/export-contract";
import type { FinanceSettings } from "~/modules/settings/schema";
import type { RequestContext } from "~/server/types";
import { OWNER, STAFF, type TestEnv } from "../../helpers";
import { renderPage, type PageModuleLike } from "../analytics/render";
import { createFinanceDemoEnv } from "../demo/helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

const FORGED: Actor = { ...STAFF, id: "forged-pages", permissions: new Set([...STAFF.permissions, "finance.view", "finance.manage"]) };
const CYRILLIC = /[А-Яа-яІіЇїЄєҐґ]/;
const text = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z]+;|&#\d+;/g, " ");

let env: TestEnv;
let cal: DemoCalendar;
const pages = async () => ({
  reports: (await import("~/pages/finance-reports")) as unknown as PageModuleLike & { action: (a: never) => Promise<unknown> },
  settings: (await import("~/pages/finance-settings")) as unknown as PageModuleLike & { action: (a: never) => Promise<unknown> },
});
beforeAll(async () => {
  cal = demoCalendar(new Date());
  env = await createFinanceDemoEnv();
}, 300_000);
afterAll(async () => {
  await env?.close();
});

function use(actor: Actor, locale: "uk" | "en" = "uk") {
  m.ctx = { ...env.ctx(actor), basePath: "/demo", locale } as RequestContext;
}
const post = (url: string, fields: Array<[string, string]>) => {
  const body = new FormData();
  for (const [k, v] of fields) body.append(k, v);
  return { request: new Request(url, { method: "POST", body }), params: {}, context: {} } as never;
};
const status = async (p: unknown) => {
  try {
    await p;
    return 200;
  } catch (e) {
    if (e instanceof Response) return e.status;
    throw e;
  }
};
const M2_URL = () => `http://localhost/demo/finance/reports?kind=month&date=${cal.m2}&currency=UAH`;

describe("finance reports page", () => {
  for (const locale of ["uk", "en"] as const) {
    it(`${locale}: the report of the closed month renders KPIs, top lists, limitations and the bot text; no daily rows in the loader data`, async () => {
      use(OWNER, locale);
      const { reports } = await pages();
      const r = await renderPage(reports, M2_URL(), { actor: OWNER, locale, path: "finance/reports" });
      expect(r.status).toBe(200);
      for (const id of ["report-period", "report-save", "report-view", "report-kpis", "report-top", "report-limitations", "report-bot-text"]) {
        expect(r.html, id).toContain(`data-testid="${id}"`);
      }
      for (const id of ["report-turnover", "report-net-revenue", "report-gross", "report-profit"]) expect(r.html, id).toContain(`data-kpi="${id}"`);
      const data = r.loaderData as { report: { kind: string; period: { from: string; to: string }; data: Record<string, unknown>; snapshots: Array<{ isFinal: boolean }>; botText: Record<string, string> } };
      expect(data.report.period).toEqual({ from: cal.m2, to: monthEnd(cal.m2) });
      expect("daily" in data.report.data).toBe(false);
      expect(data.report.data.profitLabel).toBe("net_profit");
      expect(data.report.snapshots.some((s) => s.isFinal)).toBe(true);
      expect(data.report.botText.uk).toContain("Чистий прибуток");
      expect(data.report.botText.en).toContain("Net profit");
      const d = DICTIONARIES[locale];
      expect(r.html).toContain(d["financeReports.bot.title"]!);
      if (locale === "en") {
        // Англійська: без кирилиці, крім назв товарів магазину (дані магазину, не переклад).
        const titles = [
          ...(await env.handle.db.select({ t: schema.products.title }).from(schema.products)).map((x) => x.t),
          ...(await env.handle.db.select({ t: schema.productVariants.title }).from(schema.productVariants)).map((x) => x.t),
        ].filter((x): x is string => Boolean(x) && CYRILLIC.test(x!));
        // Текст для бота показується обома мовами (картка «Текст українською та англійською») — український блок пропускаємо.
        let visible = text(r.html.replace(/<pre[^>]*lang="uk"[^>]*>[\s\S]*?<\/pre>/g, " "));
        for (const title of titles.sort((a, b) => b.length - a.length)) visible = visible.split(title).join(" ");
        const at = visible.search(CYRILLIC);
        expect(at, visible.slice(Math.max(0, at - 80), at + 80)).toBe(-1);
      }
    });
  }

  it("R9-41: the report labels its open-discrepancy count as «for the period» (the dashboard counts all open ones)", async () => {
    for (const locale of ["uk", "en"] as const) {
      use(OWNER, locale);
      const { reports } = await pages();
      const r = await renderPage(reports, `http://localhost/demo/finance/reports?kind=month&date=${cal.m0}&currency=UAH`, { actor: OWNER, locale, path: "finance/reports" });
      expect(r.status).toBe(200);
      const n = (r.loaderData as { report: { data: { completeness: { openDiscrepancies: number } } } }).report.data.completeness.openDiscrepancies;
      // Демо: у поточному місяці є відкрита розбіжність (передумова сценарію рецензента).
      expect(n).toBeGreaterThan(0);
      expect(r.html).toContain('data-testid="report-discrepancy-scope"');
      const label = DICTIONARIES[locale]["financeReports.report.discrepancyScope"]!.replace("{n}", String(n)).split(" — ")[0]!;
      expect(text(r.html)).toContain(label);
      expect(label).toMatch(locale === "uk" ? /за період/ : /for the period/);
    }
  });

  it("the final snapshot of the closed month opens with the «final snapshot of a closed month» comparison; an unknown id → 404", async () => {
    use(OWNER);
    const { reports } = await pages();
    const [snap] = await env.handle.db
      .select({ id: schema.financeReportSnapshots.id })
      .from(schema.financeReportSnapshots)
      .where(and(eq(schema.financeReportSnapshots.kind, "month"), eq(schema.financeReportSnapshots.periodFrom, cal.m2), eq(schema.financeReportSnapshots.isFinal, true), eq(schema.financeReportSnapshots.reportingCurrency, "UAH")))
      .orderBy(asc(schema.financeReportSnapshots.version));
    const r = await renderPage(reports, `http://localhost/demo/finance/reports?snapshot=${snap!.id}`, { actor: OWNER, path: "finance/reports" });
    expect(r.status).toBe(200);
    for (const id of ["snapshot-view", "snapshot-title", "snapshot-compare"]) expect(r.html, id).toContain(`data-testid="${id}"`);
    expect(r.html).toMatch(/data-testid="snapshot-compare" data-status="(final_closed|superseded)"/);
    const notFound = await renderPage(reports, "http://localhost/demo/finance/reports?snapshot=00000000-0000-4000-8000-000000000000", { actor: OWNER, path: "finance/reports" });
    expect(notFound.status).toBe(404);
  });

  it("snapshots, export and history tabs: list, every dataset × allowed format button, history list", async () => {
    use(OWNER, "en");
    const { reports } = await pages();
    const snaps = await renderPage(reports, "http://localhost/demo/finance/reports?tab=snapshots", { actor: OWNER, locale: "en", path: "finance/reports" });
    expect(snaps.html).toContain('data-testid="snapshots-list"');
    expect(snaps.html).toContain('data-testid="snapshot-link"');
    expect((snaps.loaderData as { snapshots: { total: number } }).snapshots.total).toBeGreaterThanOrEqual(6);
    const exp = await renderPage(reports, "http://localhost/demo/finance/reports?tab=export", { actor: OWNER, locale: "en", path: "finance/reports" });
    for (const g of ["reports", "operations", "analytics", "reference"]) expect(exp.html).toContain(`data-testid="export-group-${g}"`);
    for (const ds of FINANCE_EXPORT_DATASETS) {
      for (const f of FINANCE_EXPORT_FORMATS) {
        const has = exp.html.includes(`data-testid="export-${ds}-${f}"`);
        expect(has, `${ds}-${f}`).toBe((DATASET_FORMATS[ds] as readonly string[]).includes(f));
      }
    }
    const hist = await renderPage(reports, "http://localhost/demo/finance/reports?tab=history", { actor: OWNER, locale: "en", path: "finance/reports" });
    expect(hist.html).toContain('data-testid="history-list"');
  });

  it("«Save report» (owner) → a new manual version; invalid kind / period → refused; staff and forged staff → 403 on every tab and on the action", async () => {
    use(OWNER);
    const { reports } = await pages();
    const url = M2_URL();
    const before = await env.handle.db.select().from(schema.financeReportSnapshots).where(and(eq(schema.financeReportSnapshots.kind, "month"), eq(schema.financeReportSnapshots.periodFrom, cal.m1)));
    const res = (await reports.action(post(url, [["intent", "save"], ["kind", "month"], ["from", cal.m1], ["to", monthEnd(cal.m1)], ["currency", "EUR"]]))) as { ok: boolean; message: string; params: { version: number }; snapshotId: string };
    expect(res).toMatchObject({ ok: true, message: "financeReports.result.saved" });
    const after = await env.handle.db.select().from(schema.financeReportSnapshots).where(eq(schema.financeReportSnapshots.id, res.snapshotId));
    expect(after.map((r) => [r.source, r.isFinal, r.reportingCurrency.trim(), r.periodFrom, r.version])).toEqual([["manual", false, "EUR", cal.m1, res.params.version]]);
    expect(res.params.version).toBe(before.filter((b) => b.reportingCurrency.trim() === "EUR").length + 1);
    expect(await reports.action(post(url, [["intent", "save"], ["kind", "quarter"], ["from", cal.m1], ["to", cal.m1], ["currency", "UAH"]]))).toMatchObject({ ok: false, error: "financeReports.error.kind" });
    expect(await reports.action(post(url, [["intent", "save"], ["kind", "month"], ["from", cal.m1], ["to", cal.m1], ["currency", "UAH"]]))).toMatchObject({ ok: false, error: "financeReports.error.period" });
    expect(await reports.action(post(url, [["intent", "save"], ["kind", "month"], ["from", cal.m1], ["to", monthEnd(cal.m1)], ["currency", "CHF"]]))).toMatchObject({ ok: false, error: "financeReports.error.currency" });
    for (const actor of [STAFF, FORGED]) {
      use(actor);
      for (const tab of ["report", "snapshots", "export", "history"]) {
        expect(await status(reports.loader({ request: new Request(`http://localhost/demo/finance/reports?tab=${tab}`), params: {}, context: {} } as never)), `${actor.id} ${tab}`).toBe(403);
      }
      expect(await status(reports.action(post(url, [["intent", "save"], ["kind", "month"], ["from", cal.m1], ["to", monthEnd(cal.m1)], ["currency", "UAH"]]))), actor.id).toBe(403);
    }
  });
});

/** Повна форма налаштувань, як її надсилає сторінка (усі поля, прапорці — лише коли увімкнено). */
function settingsForm(s: FinanceSettings, version: number, patch: Array<[string, string]> = [], drop: string[] = []): Array<[string, string]> {
  const f: Array<[string, string]> = [
    ["intent", "save"],
    ["expectedVersion", String(version)],
    ["reportingCurrency", s.reportingCurrency],
    ["valuationCurrency", s.valuationCurrency],
    ...s.displayCurrencies.map((c): [string, string] => ["displayCurrencies", c]),
    ["displayCurrenciesExtra", ""],
    ["fx.fallbackDays", String(s.fx.fallbackDays)],
    ["fx.rateDatePolicy", s.fx.rateDatePolicy],
    ["shippingVariance.percent", String(s.shippingVariance.percent)],
    ["shippingVariance.minAmount", s.shippingVariance.minAmount],
    ["shippingVariance.currency", s.shippingVariance.currency],
    ["shippingVariance.weightPercent", String(s.shippingVariance.weightPercent)],
    ["shippingVariance.weightMinGrams", String(s.shippingVariance.weightMinGrams)],
    ["shippingVariance.lossMinAmount", s.shippingVariance.lossMinAmount],
    ["shippingForecast.historyDays", String(s.shippingForecast.historyDays)],
    ["shippingForecast.minSamples", String(s.shippingForecast.minSamples)],
    ...s.shippingForecast.byCountry.flatMap((r, i): Array<[string, string]> => [
      [`byCountry.${i}.country`, r.country],
      [`byCountry.${i}.amount`, r.amount],
      [`byCountry.${i}.currency`, r.currency],
    ]),
    ["partners.defaultRateBp", String(s.partners.defaultRateBp)],
    ["partners.holdDays", String(s.partners.holdDays)],
    ["reason", "перевірка"],
  ];
  if (s.fx.nbuEnabled) f.push(["fx.nbuEnabled", "on"]);
  if (s.fx.autoFetch) f.push(["fx.autoFetch", "on"]);
  if (s.vatPayer) f.push(["vatPayer", "on"]);
  if (s.includeTestOrders) f.push(["includeTestOrders", "on"]);
  if (s.reports.scheduledSnapshots) f.push(["reports.scheduledSnapshots", "on"]);
  const out = f.filter(([k]) => !drop.includes(k));
  for (const [k, v] of patch) {
    const i = out.findIndex(([key]) => key === k);
    if (i >= 0) out[i] = [k, v];
    else out.push([k, v]);
  }
  return out;
}

describe("finance settings page", () => {
  const URL_ = "http://localhost/demo/finance/settings";
  for (const locale of ["uk", "en"] as const) {
    it(`${locale}: owner sees every section and the history; staff and forged staff → 403`, async () => {
      use(OWNER, locale);
      const { settings } = await pages();
      const r = await renderPage(settings, URL_, { actor: OWNER, locale, path: "finance/settings" });
      expect(r.status).toBe(200);
      for (const id of ["finance-settings-form", "finance-settings-save", "settings-by-country", "finance-settings-history"]) expect(r.html, id).toContain(`data-testid="${id}"`);
      for (const name of ["reportingCurrency", "valuationCurrency", "displayCurrencies", "fx.nbuEnabled", "fx.autoFetch", "fx.fallbackDays", "fx.rateDatePolicy", "vatPayer", "includeTestOrders", "shippingVariance.percent", "shippingVariance.minAmount", "shippingVariance.currency", "shippingVariance.weightPercent", "shippingVariance.weightMinGrams", "shippingVariance.lossMinAmount", "shippingForecast.historyDays", "shippingForecast.minSamples", "partners.defaultRateBp", "partners.holdDays", "reports.scheduledSnapshots", "reason", "expectedVersion"]) {
        expect(r.html, name).toContain(`name="${name}"`);
      }
      if (locale === "en") {
        // Причини змін в історії — текст власника (дані), не інтерфейс.
        const reasons = (r.loaderData as { history: Array<{ reason: string | null }> }).history.map((h) => h.reason ?? "");
        let visible = text(r.html);
        for (const reason of reasons) if (reason) visible = visible.split(reason).join(" ");
        const at = visible.search(CYRILLIC);
        expect(at, visible.slice(Math.max(0, at - 80), at + 80)).toBe(-1);
      }
      for (const actor of [STAFF, FORGED]) {
        use(actor, locale);
        expect(await status(settings.loader({ request: new Request(URL_), params: {}, context: {} } as never))).toBe(403);
        expect(await status(settings.action(post(URL_, [["intent", "save"]])))).toBe(403);
      }
    });
  }

  it("saving: unchanged → info; a change → new version + history; field errors; stale version refused; NBU switch refused in the demo", async () => {
    use(OWNER);
    const { settings } = await pages();
    let { value, version } = await getFinanceSettings(env.ctx(OWNER));
    expect(await settings.action(post(URL_, settingsForm(value, version)))).toMatchObject({ ok: true, message: "financeReports.settings.unchanged" });
    const saved = await settings.action(post(URL_, settingsForm(value, version, [["partners.holdDays", "45"], ["shippingVariance.minAmount", "60,50"]])));
    expect(saved).toMatchObject({ ok: true, message: "financeReports.settings.saved", params: { n: 2 } });
    ({ value, version } = await getFinanceSettings(env.ctx(OWNER)));
    expect([value.partners.holdDays, value.shippingVariance.minAmount]).toEqual([45, "60.50"]);
    const r = await renderPage(settings, URL_, { actor: OWNER, path: "finance/settings" });
    expect((r.loaderData as { history: unknown[]; version: number }).version).toBe(version);
    expect((r.loaderData as { history: unknown[] }).history.length).toBeGreaterThan(0);
    // Помилки полів (стан не змінено).
    const bad = (await settings.action(post(URL_, settingsForm(value, version, [["shippingVariance.minAmount", "abc"], ["byCountry.0.country", "Germany"], ["byCountry.0.amount", "10"], ["byCountry.0.currency", "EUR"]])))) as { ok: boolean; fieldErrors: Record<string, string> };
    expect(bad.ok).toBe(false);
    expect(bad.fieldErrors["shippingVariance.minAmount"]).toBe("financeReports.settings.error.amount");
    expect(bad.fieldErrors["byCountry.0.country"]).toBe("financeReports.settings.error.country");
    expect((await getFinanceSettings(env.ctx(OWNER))).version).toBe(version);
    // Застаріла версія — відмова без перезапису.
    const stale = (await settings.action(post(URL_, settingsForm(value, version - 1, [["partners.holdDays", "10"]])))) as { ok: boolean };
    expect(stale.ok).toBe(false);
    expect((await getFinanceSettings(env.ctx(OWNER))).value.partners.holdDays).toBe(45);
    // Вимикач НБУ в демо — відмова (жодного мережевого запиту).
    const nbu = (await settings.action(post(URL_, settingsForm(value, version, [["fx.nbuEnabled", "on"]])))) as { ok: boolean; error: string };
    expect(nbu.ok).toBe(false);
    expect((await getFinanceSettings(env.ctx(OWNER))).value.fx.nbuEnabled).toBe(false);
  });

  it("R9-40: country «xx» (not ISO 3166-1) and a negative amount → precise field errors, nothing saved; rows map to the form row", async () => {
    use(OWNER);
    const { settings } = await pages();
    const { value, version } = await getFinanceSettings(env.ctx(OWNER));
    const n = value.shippingForecast.byCountry.length;
    // Рядок форми n (перший порожній після збережених) — «xx»; рядок n+1 порожній; рядок n+2 — від'ємна сума.
    const bad = (await settings.action(
      post(
        URL_,
        settingsForm(value, version, [
          [`byCountry.${n}.country`, "xx"],
          [`byCountry.${n}.amount`, "120"],
          [`byCountry.${n}.currency`, "EUR"],
          [`byCountry.${n + 1}.country`, ""],
          [`byCountry.${n + 1}.amount`, ""],
          [`byCountry.${n + 2}.country`, "PL"],
          [`byCountry.${n + 2}.amount`, "-5"],
          [`byCountry.${n + 2}.currency`, "EUR"],
          ["shippingVariance.lossMinAmount", "-1,00"],
        ]),
      ),
    )) as { ok: boolean; error: string; fieldErrors: Record<string, string> };
    expect(bad.ok).toBe(false);
    expect(bad.error).toBe("financeReports.settings.error.fields");
    expect(bad.fieldErrors).toEqual({
      [`byCountry.${n}.country`]: "financeReports.settings.error.countryUnknown",
      [`byCountry.${n + 2}.amount`]: "financeReports.settings.error.amountNegative",
      "shippingVariance.lossMinAmount": "financeReports.settings.error.amountNegative",
    });
    expect((await getFinanceSettings(env.ctx(OWNER))).version).toBe(version);
    for (const locale of ["uk", "en"] as const) {
      expect(DICTIONARIES[locale]["financeReports.settings.error.countryUnknown"]).toMatch(/ISO 3166-1/);
      expect(DICTIONARIES[locale]["financeReports.settings.error.amountNegative"]).toBeTruthy();
    }
    // Схема: рядок після порожнього рядка форми — помилка на своєму рядку форми (не на індексі масиву).
    const shifted = (await settings.action(
      post(URL_, settingsForm(value, version, [[`byCountry.${n + 1}.country`, ""], [`byCountry.${n + 2}.country`, "Germany"], [`byCountry.${n + 2}.amount`, "10"], [`byCountry.${n + 2}.currency`, "EUR"]])),
    )) as { ok: boolean; fieldErrors: Record<string, string> };
    expect(shifted.fieldErrors).toEqual({ [`byCountry.${n + 2}.country`]: "financeReports.settings.error.country" });
    // Справжня країна ISO, якої немає в телефонних планах (Антарктида), — приймається.
    const aq = (await settings.action(post(URL_, settingsForm(value, version, [[`byCountry.${n}.country`, "aq"], [`byCountry.${n}.amount`, "99,50"], [`byCountry.${n}.currency`, "EUR"]])))) as { ok: boolean };
    expect(aq.ok).toBe(true);
    const after = await getFinanceSettings(env.ctx(OWNER));
    expect(after.value.shippingForecast.byCountry.find((r) => r.country === "AQ")).toMatchObject({ amount: "99.50", currency: "EUR" });
    // Повернути як було (наступні тести читають налаштування).
    expect(await settings.action(post(URL_, settingsForm(after.value, after.version, [], [`byCountry.${n}.country`, `byCountry.${n}.amount`, `byCountry.${n}.currency`])))).toMatchObject({ ok: true });
    expect((await getFinanceSettings(env.ctx(OWNER))).value.shippingForecast.byCountry).toEqual(value.shippingForecast.byCountry);
  });

  it("changing the reporting currency does not rewrite the closed month's snapshots", async () => {
    use(OWNER);
    const { settings } = await pages();
    const snapRows = async () =>
      (await env.handle.db.select().from(schema.financeReportSnapshots).where(eq(schema.financeReportSnapshots.periodFrom, cal.m2))).map((r) => [r.id, r.version, r.reportingCurrency, r.dataSha256, r.isFinal]).sort();
    const before = await snapRows();
    expect(before.length).toBeGreaterThanOrEqual(5);
    const { value, version } = await getFinanceSettings(env.ctx(OWNER));
    const res = (await settings.action(post(URL_, settingsForm(value, version, [["reportingCurrency", "EUR"]])))) as { ok: boolean; extra?: string[] };
    expect(res).toMatchObject({ ok: true });
    expect(res.extra).toContain("financeReports.settings.reportingChanged");
    expect((await getFinanceSettings(env.ctx(OWNER))).value.reportingCurrency).toBe("EUR");
    expect(await snapRows()).toEqual(before);
    // Звіт закритого місяця в UAH — і далі з остаточного знімка в UAH (валюта показу).
    const { reports } = await pages();
    const r = await renderPage(reports, M2_URL(), { actor: OWNER, path: "finance/reports" });
    expect((r.loaderData as { currency: string; report: { data: { profitLabel: string } } }).currency).toBe("UAH");
    expect((r.loaderData as { report: { data: { profitLabel: string } } }).report.data.profitLabel).toBe("net_profit");
  });
});
