/**
 * Етап 6, крок S4b (F2): «Фінанси → Налаштування» на повних фінансових демо-даних (тестове замовлення #0989, закритий
 * місяць M2) — те, що власник перевіряє в демо (docs/stage6-testing.md, 1.16):
 * - картка «Синхронізація фінансів із Shopify»: «Недоступно в демо», кнопка вимкнена, дія нічого не ставить у чергу;
 * - «Враховувати тестові замовлення»: увімкнено → перераховано 1 тестове замовлення (записи проведено), вимкнено → сторно;
 *   повтор «Перерахувати тестові замовлення» не задвоює записів; закритий місяць не зачеплено (записи — у відкритих місяцях).
 * Дані вигадані (демо). PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "~/db/schema";
import { DICTIONARIES } from "~/i18n";
import { getFinanceSettings } from "~/modules/finance/core/settings.server";
import { FINANCE_JOB } from "~/modules/finance/jobs";
import type { RequestContext } from "~/server/types";
import { OWNER, type TestEnv } from "../../helpers";
import { renderPage, type PageModuleLike } from "../analytics/render";
import { createFinanceDemoEnv, disableFinanceDemoSeed } from "../demo/helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

const URL_ = "http://localhost/demo/finance/settings";
const PNL = ["sales_product", "sales_shipping", "cogs", "payment_fees", "partner_commission"];

type ActionData = { ok: boolean; tone?: string; message?: string; params?: Record<string, string | number>; extra?: string[] };
type SettingsPage = Omit<PageModuleLike, "action"> & { action: (a: never) => Promise<ActionData> };
let env: TestEnv;
let page: SettingsPage;
let testOrderId: string;

beforeAll(async () => {
  env = await createFinanceDemoEnv();
  page = (await import("~/pages/finance-settings")) as unknown as SettingsPage;
  const [o] = await env.handle.db.select({ id: schema.orders.id }).from(schema.orders).where(eq(schema.orders.orderNumber, "#0989"));
  testOrderId = o!.id;
  m.ctx = { ...env.ctx(OWNER), basePath: "/demo", locale: "uk" } as RequestContext;
}, 240_000);
afterAll(async () => {
  disableFinanceDemoSeed();
  await env?.close();
});

const db = () => env.handle.db;
const post = (fields: Array<[string, string]>) => {
  const body = new FormData();
  for (const [k, v] of fields) body.append(k, v);
  return { request: new Request(URL_, { method: "POST", body }), params: {}, context: {} } as never;
};
const visible = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

/** Форма налаштувань із сторінки (loader) з перемкнутим «Враховувати тестові замовлення». */
async function toggleForm(on: boolean): Promise<Array<[string, string]>> {
  const { value: s, version } = await getFinanceSettings(env.ctx(OWNER));
  expect(s.includeTestOrders).toBe(!on);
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
    ["reason", "демо: перевірка тестових замовлень"],
  ];
  if (s.fx.nbuEnabled) f.push(["fx.nbuEnabled", "on"]);
  if (s.fx.autoFetch) f.push(["fx.autoFetch", "on"]);
  if (s.vatPayer) f.push(["vatPayer", "on"]);
  if (on) f.push(["includeTestOrders", "on"]);
  if (s.reports.scheduledSnapshots) f.push(["reports.scheduledSnapshots", "on"]);
  return f;
}

async function ledger() {
  const rows = await db().select().from(schema.financeEntries).where(and(eq(schema.financeEntries.orderId, testOrderId), inArray(schema.financeEntries.category, PNL)));
  const reversed = new Set(rows.filter((r) => r.reversesEntryId).map((r) => r.reversesEntryId));
  return { rows, active: rows.filter((r) => !r.reversesEntryId && !reversed.has(r.id)) };
}
const state = async () => (await db().select({ s: schema.orderFinance.state }).from(schema.orderFinance).where(eq(schema.orderFinance.orderId, testOrderId)))[0]?.s;
const closedMonths = async () => (await db().select({ month: schema.financePeriods.month }).from(schema.financePeriods).where(eq(schema.financePeriods.status, "closed"))).map((r) => r.month);

describe("finance settings on the full demo data (#0989 test order, closed M2)", () => {
  it("sync card: unavailable in the demo, the button is disabled, the action queues nothing", async () => {
    const r = await renderPage(page, URL_, { actor: OWNER, path: "finance/settings" });
    expect(r.status).toBe(200);
    const text = visible(r.html);
    expect(text).toContain(DICTIONARIES.uk["financeReports.settings.sync.demo"]!);
    expect(text).toContain(DICTIONARIES.uk["financeReports.settings.sync.backfillDemo"]!);
    expect(r.html).toMatch(/data-testid="finance-sync-backfill"[\s\S]*?<button[^>]*disabled/);
    expect(r.html).not.toContain('data-testid="finance-sync-scope-missing"');
    expect(await page.action(post([["intent", "financeBackfill"]]))).toEqual({ ok: true, tone: "info", message: "financeReports.settings.sync.result.demo" });
    expect(await db().select().from(schema.jobs).where(eq(schema.jobs.type, FINANCE_JOB.backfillOrders))).toEqual([]);
  });

  it("include test orders → #0989 posted; exclude → reversed; the retry does not duplicate; closed months untouched", async () => {
    expect(await state()).toBe("excluded");
    expect((await ledger()).active).toEqual([]);
    const closed = await closedMonths();
    expect(closed.length).toBeGreaterThan(0);

    const on = await page.action(post(await toggleForm(true)));
    expect(on).toMatchObject({ ok: true, message: "financeReports.settings.saved", params: { n: 1, testOrders: 1 }, extra: ["financeReports.settings.testOrders.included"] });
    expect(await state()).not.toBe("excluded");
    const posted = await ledger();
    expect(posted.active.map((e) => e.category)).toContain("sales_product");
    // Записи тестового замовлення — лише у відкритих місяцях (закритий M2 не змінюється).
    for (const e of posted.rows) expect(closed, e.idempotencyKey).not.toContain(`${e.recognizedOn.slice(0, 7)}-01`);

    const off = await page.action(post(await toggleForm(false)));
    expect(off).toMatchObject({ ok: true, params: { n: 1, testOrders: 1 }, extra: ["financeReports.settings.testOrders.excluded"] });
    expect(await state()).toBe("excluded");
    const reversed = await ledger();
    expect(reversed.active).toEqual([]);

    expect(await page.action(post([["intent", "resyncTestOrders"]]))).toMatchObject({ ok: true, message: "financeReports.settings.testOrders.done", params: { testOrders: 1 } });
    expect((await ledger()).rows.length).toBe(reversed.rows.length);
    expect((await getFinanceSettings(env.ctx(OWNER))).value.includeTestOrders).toBe(false);
  });
});
