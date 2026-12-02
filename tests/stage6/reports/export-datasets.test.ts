/**
 * Етап 6, WP10: експорт КОЖНОГО набору FINANCE_EXPORT_DATASETS на фінансовому демо (закритий позаминулий місяць M2 зі
 * знімками, відкриті M1 і M0) — docs/stage6-design.md §13.2:
 * - кожен набір експортується в кожному своєму форматі (CSV — buildCsv, XLSX — без формул, аркуш «Пояснення»);
 * - суми з файлу (перераховані тут незалежно, BigInt) = сервісам P&L / аналітики за той самий період: записи журналу по
 *   рядках P&L = живий P&L; набір P&L = loadPnlRange (зокрема закритий місяць зі знімка); замовлення = список WP4;
 *   товари, країни, динаміка, доставка, вартість запасів, партнери, курси, витрати — = своїм сервісам / таблицям;
 * - стовпці курсів записів: курс X і курс валюти звітності, id і версії рядків fx_rates; відсутнє — порожньо + state;
 * - маршрут: працівник і підроблений працівник → 403; власник → no-store, nosniff, attachment, X-Export-*;
 *   книга для бухгалтерії — лише XLSX (CSV → 400); журнал експорту — без сум і без персональних даних.
 * Усі дані вигадані. PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { and, count, eq, gte, lte } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { demoCalendar, type DemoCalendar } from "~/db/seed/demo-finance.server";
import { DEMO_PARTNERS } from "~/db/seed/demo-finance-data";
import * as schema from "~/db/schema";
import { FINANCE_CATEGORY_DEFS, FINANCE_EXPORT_DATASET_NAMES, isFinanceCategory, PNL_LINES } from "~/domain/finance";
import { ForbiddenError, type Actor } from "~/domain/permissions";
import { addDays, monthEnd } from "~/lib/periods";
import { inventoryValueAt } from "~/modules/costing/queries.server";
import { loadPeriodOrders, loadProductRanking } from "~/modules/finance-analytics/orders.server";
import { partToRows } from "~/modules/finance-analytics/pnl-part";
import { loadLivePnlTotal, loadPnlRange } from "~/modules/finance-analytics/pnl.server";
import { loadSalesDynamics } from "~/modules/finance-analytics/sales.server";
import { DATASET_FORMATS, FINANCE_EXPORT_HEADERS, XLSX_CONTENT_TYPE, type FinanceExportParams } from "~/modules/finance-reports/export-contract";
import { IMPLEMENTED_FINANCE_DATASETS } from "~/modules/finance-reports/export-datasets.server";
import { exportFinanceDataset } from "~/modules/finance-reports/export.server";
import { listOrderFinance } from "~/modules/order-finance/list.server";
import { listPartners } from "~/modules/partners/partners.server";
import { loadShippingStatistics } from "~/modules/shipping-costs/stats.server";
import type { RequestContext } from "~/server/types";
import { OWNER, STAFF, type TestEnv } from "../../helpers";
import { createFinanceDemoEnv } from "../demo/helpers";
import { csvMinor, csvObjects, decToMinor, readXlsx, sheetObjects } from "./helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

const FORGED: Actor = { ...STAFF, id: "forged-export", permissions: new Set([...STAFF.permissions, "finance.view", "finance.manage"]) };

let env: TestEnv;
let cal: DemoCalendar;
beforeAll(async () => {
  cal = demoCalendar(new Date());
  env = await createFinanceDemoEnv();
}, 300_000);
afterAll(async () => {
  await env?.close();
});

const open = () => ({ from: cal.m1, to: cal.today });
const withM2 = () => ({ from: cal.m2, to: monthEnd(cal.m1) });
const params = (dataset: FinanceExportParams["dataset"], format: FinanceExportParams["format"], period: { from: string; to: string }, extra: Partial<FinanceExportParams> = {}): FinanceExportParams => ({
  dataset,
  format,
  period,
  currency: "UAH",
  separator: "comma",
  granularity: "month",
  compare: "previous",
  ...extra,
});
const csvOf = async (dataset: FinanceExportParams["dataset"], period: { from: string; to: string }, extra: Partial<FinanceExportParams> = {}) => {
  const f = await exportFinanceDataset(env.ctx(OWNER), params(dataset, "csv", period, extra), { locale: "uk" });
  expect(typeof f.body).toBe("string");
  return { file: f, rows: csvObjects(f.body as string, ",") };
};
const sum = (rows: ReadonlyArray<Record<string, string>>, key: string, pred: (r: Record<string, string>) => boolean = () => true) =>
  rows.filter(pred).reduce((a, r) => a + (csvMinor(r[key]) ?? 0n), 0n);

describe("every dataset is exportable in each of its formats", () => {
  it("registry covers FINANCE_EXPORT_DATASETS exactly; CSV and XLSX files open; XLSX has no formulas and a notes sheet", async () => {
    expect([...IMPLEMENTED_FINANCE_DATASETS].sort()).toEqual([...FINANCE_EXPORT_DATASET_NAMES].sort());
    for (const d of FINANCE_EXPORT_DATASET_NAMES) {
      for (const format of DATASET_FORMATS[d]) {
        const f = await exportFinanceDataset(env.ctx(OWNER), params(d, format, withM2(), { granularity: "month" }), { locale: d === "pnl" ? "en" : "uk" });
        expect(f.dataset).toBe(d);
        expect(f.truncated, d).toBe(false);
        if (format === "csv") {
          const rows = csvObjects(f.body as string, ",");
          expect(rows.length, d).toBe(f.rows);
        } else {
          const book = readXlsx(f.body as Uint8Array);
          expect(book.sheets.at(-1), d).toBe(d === "pnl" ? "Notes" : "Пояснення");
          for (const xml of Object.values(book.rawSheets)) expect(xml, d).not.toMatch(/<f[\s>]/);
          const dataSheets = book.sheets.slice(0, -1);
          expect(dataSheets.reduce((a, s) => a + (book.rows[s]!.length - 1), 0), d).toBe(f.rows);
          if (d === "accounting") expect(dataSheets).toEqual(["pnl", "entries", "expenses", "fx_rates"]);
        }
      }
    }
    // Демо має дані в кожному наборі з рядками (порожній експорт не перевіряв би нічого).
    for (const d of ["pnl", "entries", "orders", "shipping", "invoice_lines", "expenses", "partners", "partner_performance", "fx_rates", "returns", "products", "countries", "sales_dynamics", "logistics", "automation", "forecast", "comparison", "inventory_valuation"] as const) {
      const f = await exportFinanceDataset(env.ctx(OWNER), params(d, "csv", withM2()), { locale: "uk" });
      expect(f.rows, d).toBeGreaterThan(0);
    }
  }, 300_000);

  it("the accounting workbook is XLSX only (CSV → 400 financeReports.export.error.format)", async () => {
    await expect(exportFinanceDataset(env.ctx(OWNER), params("accounting", "csv", open()), { locale: "uk" })).rejects.toMatchObject({ code: "financeReports.export.error.format", status: 400 });
  });

  it("staff and a forged staff actor with finance permissions are refused by the service (ForbiddenError)", async () => {
    for (const actor of [STAFF, FORGED]) {
      await expect(exportFinanceDataset(env.ctx(actor), params("entries", "csv", open()), { locale: "uk" })).rejects.toBeInstanceOf(ForbiddenError);
    }
  });
});

describe("file sums equal the P&L / analytics services for the same period (independent recomputation from the CSV)", () => {
  it("entries: Σ converted_amount per P&L line = the live P&L of the period; no-rate entries are counted, never 0; rate columns carry fx_rates ids and versions", async () => {
    const { rows } = await csvOf("entries", open());
    const live = partToRows(await loadLivePnlTotal(env.ctx(OWNER), { ...open(), currency: "UAH" }));
    const byLine = new Map(live.map((r) => [r.line, r]));
    for (const line of PNL_LINES) {
      const fromFile = sum(rows, "converted_amount", (r) => r.pnl_line === line);
      expect(fromFile, `line ${line}`).toBe(decToMinor(byLine.get(line)!.columns!.total));
    }
    // Кожен рядок: валюта звітності, стан, курси.
    const dbRates = new Map((await env.handle.db.select().from(schema.fxRates)).map((r) => [r.id, r]));
    let foreign = 0;
    for (const r of rows) {
      expect(r.reporting_currency).toBe("UAH");
      expect(["converted", "no_rate"]).toContain(r.state);
      if (r.state === "no_rate") expect(r.converted_amount).toBe("");
      expect(isFinanceCategory(r.category ?? "") && FINANCE_CATEGORY_DEFS[r.category as keyof typeof FINANCE_CATEGORY_DEFS].line).toBe(r.pnl_line);
      if (r.currency !== "UAH" && r.state === "converted") {
        foreign += 1;
        const row = dbRates.get(r.rate_x_id!)!;
        expect(row, r.entry_id).toBeTruthy();
        expect(String(row.version)).toBe(r.rate_x_version);
        expect(row.currency.trim()).toBe(r.currency);
        expect(r.rate_x).toMatch(/^\d+(\.\d+)?$/);
        // Курс валюти звітності UAH — 1 (база), без рядка fx_rates.
        expect([r.rate_reporting, r.rate_reporting_source, r.rate_reporting_id]).toEqual(["1", "base", ""]);
      }
    }
    expect(foreign).toBeGreaterThan(0);
    // Записи в EUR — за курсами EUR той самий результат (UAH-сума через крос-курс, одне округлення на запис).
    const eur = await csvOf("entries", open(), { currency: "EUR" });
    const liveEur = partToRows(await loadLivePnlTotal(env.ctx(OWNER), { ...open(), currency: "EUR" }));
    for (const line of PNL_LINES) {
      expect(sum(eur.rows, "converted_amount", (r) => r.pnl_line === line), `EUR line ${line}`).toBe(decToMinor(liveEur.find((x) => x.line === line)!.columns!.total));
    }
  });

  it("pnl: the «total» column of each line = loadPnlRange (the closed month comes from its final snapshot); bucket columns add up to the total", async () => {
    const { rows } = await csvOf("pnl", withM2(), { granularity: "month" });
    const pnl = await loadPnlRange(env.ctx(OWNER), { ...withM2(), currency: "UAH", granularity: "month" });
    expect(pnl.months.find((x) => x.month === cal.m2)?.source).toBe("snapshot");
    const ref = new Map(partToRows(pnl.total).map((r) => [r.line, r]));
    const buckets = Object.keys(rows[0]!).filter((k) => k.startsWith("bucket_"));
    expect(buckets).toEqual([`bucket_${cal.m2.slice(0, 7)}`, `bucket_${cal.m1.slice(0, 7)}`]);
    for (const r of rows) {
      const e = ref.get(r.line!)!;
      if (r.line === "PR") {
        expect([decToMinor(r.actual || null), decToMinor(r.forecast || null)]).toEqual([decToMinor(e.actual), decToMinor(e.forecast)]);
        continue;
      }
      expect(decToMinor(r.total || null), r.line).toBe(decToMinor(e.columns!.total));
      if (PNL_LINES.includes(r.line as never)) expect(buckets.reduce((a, b) => a + (csvMinor(r[b]) ?? 0n), 0n), r.line).toBe(decToMinor(r.total));
    }
  });

  it("orders: every row = the WP4 «Finance → Orders» list (profit, net revenue, cost columns, states)", async () => {
    const { rows } = await csvOf("orders", open());
    const list: Awaited<ReturnType<typeof listOrderFinance>>["rows"] = [];
    for (let page = 1; ; page++) {
      const r = await listOrderFinance(env.ctx(OWNER), { from: open().from, to: open().to, currency: "UAH", page, sort: "recognized_asc" });
      list.push(...r.rows);
      if (list.length >= r.total) break;
    }
    expect(rows).toHaveLength(list.length);
    const byNumber = new Map(rows.map((r) => [r.order_number!, r]));
    for (const o of list) {
      const r = byNumber.get(o.orderNumber)!;
      expect(r, o.orderNumber).toBeTruthy();
      const cmp = (a: string | undefined, b: string | null) => expect(decToMinor(a || null), `${o.orderNumber}`).toBe(decToMinor(b));
      cmp(r.net_revenue, o.netRevenue);
      cmp(r.cogs, o.cogs);
      cmp(r.shipping, o.shipping);
      cmp(r.fees, o.fees);
      cmp(r.partner, o.partner);
      cmp(r.profit, o.profit);
      expect(r.profit_kind).toBe(o.profitKind);
      expect(r.profit_state).toBe(o.profitState);
      expect(r.margin_pct || null).toBe(o.margin);
    }
    // Прибуток без значення — порожньо зі станом, ніколи не 0.
    for (const r of rows.filter((x) => x.profit_kind === "hidden" || x.profit_kind === "not_applicable")) expect([r.profit, r.state === "actual"]).toEqual(["", false]);
  });

  it("products, countries, sales dynamics: = loadProductRanking / loadPeriodOrders / loadSalesDynamics", async () => {
    const products = await csvOf("products", open());
    const ranking = await loadProductRanking(env.ctx(OWNER), { ...open(), currency: "UAH", top: 50_000, showIncomplete: true, withAllocation: true });
    // showIncomplete: true — неповні товари вже в rows; `hidden` лише перелічує їх (S5 R6-21: раніше тест додавав hidden
    // ще раз і так перевіряв подвійний облік сам із собою). Кожен товар — рівно раз.
    const all = [...ranking.rows, ...(ranking.others ? [ranking.others] : [])];
    expect(new Set(products.rows.map((r) => r.variant_key)).size).toBe(products.rows.length);
    expect(sum(products.rows, "gross_profit")).toBe(all.reduce((a, r) => a + r.gross, 0n));
    expect(sum(products.rows, "net_revenue")).toBe(all.reduce((a, r) => a + r.netRevenue, 0n));
    const countries = await csvOf("countries", open());
    const po = await loadPeriodOrders(env.ctx(OWNER), { ...open(), currency: "UAH" });
    expect(countries.rows.map((r) => r.country)).toEqual(po.countries.map((c) => c.country));
    expect(sum(countries.rows, "profit_fact")).toBe(po.countries.reduce((a, c) => a + (c.profitFact ?? 0n), 0n));
    const dyn = await csvOf("sales_dynamics", open(), { granularity: "day" });
    const sales = await loadSalesDynamics(env.ctx(OWNER), { ...open(), granularity: "day", currency: "UAH" });
    expect(sum(dyn.rows, "net_sales")).toBe(sales.totals.netSales);
    expect(dyn.rows.reduce((a, r) => a + Number(r.orders), 0)).toBe(sales.totals.orders);
  });

  it("shipping: waybills, waybills with an actual cost and Σ actual cost = the WP5 shipping statistics", async () => {
    const { rows } = await csvOf("shipping", withM2());
    const stats = await loadShippingStatistics(env.ctx(OWNER), { ...withM2(), currency: "UAH" });
    expect(rows).toHaveLength(stats.stats.waybills);
    expect(rows.filter((r) => r.actual_cost !== "").length).toBe(stats.stats.withActual);
    expect(sum(rows, "actual_cost")).toBe(decToMinor(stats.stats.totalCost));
    expect(rows.some((r) => r.forecast_basis !== "" && r.forecast_converted !== "")).toBe(true);
  });

  it("inventory valuation: Σ known value by kind = inventoryValueAt; partners: balances = listPartners; expenses and fx rates = their tables", async () => {
    const inv = await csvOf("inventory_valuation", open());
    const value = await inventoryValueAt(env.ctx(OWNER), { date: cal.today });
    expect(sum(inv.rows, "known_value", (r) => r.kind === "product")).toBe(decToMinor(value.products.value));
    expect(sum(inv.rows, "known_value", (r) => r.kind === "material")).toBe(decToMinor(value.materials.value));
    const partners = await csvOf("partners", withM2());
    const listed = await listPartners(env.ctx(OWNER), { range: withM2(), includeArchived: true });
    for (const p of listed.partners) {
      for (const l of p.ledger) {
        const row = partners.rows.find((r) => r.partner_id === p.id && r.currency === l.currency)!;
        expect([row.balance, row.payable, row.paid].map((x) => decToMinor(x || null)), p.displayName).toEqual([l.balance, l.payable, l.paid].map(decToMinor));
      }
    }
    // Ім'я партнера — лише в наборах партнерів (власний контрагент); у записах журналу — ні.
    expect(partners.rows.map((r) => r.partner_name).sort()).toEqual(DEMO_PARTNERS.map((p) => p.displayName).sort());
    const entries = await exportFinanceDataset(env.ctx(OWNER), params("entries", "csv", withM2()), { locale: "uk" });
    for (const p of DEMO_PARTNERS) expect(entries.body as string).not.toContain(p.displayName);
    const fx = await csvOf("fx_rates", withM2());
    const [n] = await env.handle.db.select({ n: count() }).from(schema.fxRates).where(and(gte(schema.fxRates.effectiveDate, withM2().from), lte(schema.fxRates.effectiveDate, withM2().to)));
    expect(fx.rows).toHaveLength(Number(n!.n));
    expect(fx.rows.every((r) => r.source !== "nbu" || (r.reference ?? "").startsWith("https://bank.gov.ua/"))).toBe(true);
  });

  it("comparison: «current» = the P&L of the period, «base» = the P&L of the previous period of the same length", async () => {
    const { rows } = await csvOf("comparison", open(), { compare: "previous" });
    const cur = new Map(partToRows((await loadPnlRange(env.ctx(OWNER), { ...open(), currency: "UAH" })).total).map((r) => [r.line, r]));
    const baseFrom = rows[0]!.base_from!;
    const baseTo = rows[0]!.base_to!;
    expect(baseTo).toBe(addDays(open().from, -1));
    const base = new Map(partToRows((await loadPnlRange(env.ctx(OWNER), { from: baseFrom, to: baseTo, currency: "UAH" })).total).map((r) => [r.line, r]));
    for (const line of PNL_LINES) {
      const r = rows.find((x) => x.line === line)!;
      expect(decToMinor(r.current || null), line).toBe(decToMinor(cur.get(line)!.columns!.total));
      expect(decToMinor(r.base || null), line).toBe(decToMinor(base.get(line)!.columns!.total));
    }
  });
});

describe("resource route …/finance/export", () => {
  const page = async () => (await import("~/pages/finance-export")) as unknown as { loader: (a: never) => Promise<Response> };
  const call = async (actor: Actor, query: string) => {
    m.ctx = { ...env.ctx(actor), basePath: "/demo", locale: "uk" };
    return (await page()).loader({ request: new Request(`http://localhost/demo/finance/export?${query}`), params: {}, context: {} } as never);
  };

  it("staff and a forged staff actor → 403 (no-store, nothing financial in the body); the owner gets the file with no-store, nosniff, attachment and X-Export-* headers", async () => {
    for (const actor of [STAFF, FORGED]) {
      const r = await call(actor, `dataset=pnl&format=csv&from=${cal.m1}&to=${cal.today}`);
      expect(r.status).toBe(403);
      expect(r.headers.get("Cache-Control")).toBe("private, no-store");
      expect(await r.text()).not.toMatch(/\d{3,}/);
    }
    const csv = await call(OWNER, `dataset=entries&format=csv&from=${cal.m1}&to=${cal.today}&sep=semicolon`);
    expect(csv.status).toBe(200);
    expect(csv.headers.get("Cache-Control")).toBe("private, no-store");
    expect(csv.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(csv.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
    expect(csv.headers.get("Content-Disposition")).toBe(`attachment; filename="finance-entries-${cal.m1}-${cal.today}.csv"`);
    expect(csv.headers.get(FINANCE_EXPORT_HEADERS.truncated)).toBe("0");
    expect(csv.headers.get(FINANCE_EXPORT_HEADERS.dataset)).toBe("entries");
    const text = await csv.text();
    expect(Number(csv.headers.get(FINANCE_EXPORT_HEADERS.rows))).toBe(csvObjects(text, ";").length);
    const xlsx = await call(OWNER, `dataset=accounting&format=xlsx&from=${cal.m1}&to=${cal.today}`);
    expect([xlsx.status, xlsx.headers.get("Content-Type")]).toEqual([200, XLSX_CONTENT_TYPE]);
    const book = readXlsx(new Uint8Array(await xlsx.arrayBuffer()));
    expect(book.sheets).toEqual(["pnl", "entries", "expenses", "fx_rates", "Пояснення"]);
    expect(sheetObjects(book, "entries").length).toBeGreaterThan(0);
    // Помилки — 400 з ключем i18n, без файлу.
    for (const [q, key] of [
      ["dataset=bogus", "financeReports.export.error.dataset"],
      ["dataset=accounting&format=csv", "financeReports.export.error.format"],
      ["dataset=pnl&from=2026-12-31&to=2026-01-01", "financeReports.export.error.period"],
    ] as const) {
      const r = await call(OWNER, q);
      expect([r.status, r.headers.get(FINANCE_EXPORT_HEADERS.error)]).toEqual([400, key]);
    }
  });

  it("every export is audited as finance.exported {dataset, format, rows, truncated, fromDay, toDay} — no amounts, no personal data", async () => {
    const before = await env.handle.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "finance.exported"));
    await exportFinanceDataset(env.ctx(OWNER), params("orders", "xlsx", open()), { locale: "uk" });
    const after = await env.handle.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "finance.exported"));
    expect(after.length).toBe(before.length + 1);
    const last = after.find((a) => !before.some((b) => b.id === a.id))!;
    expect(last.actorId).toBe(OWNER.id);
    expect(Object.keys(last.details as Record<string, unknown>).sort()).toEqual(["dataset", "format", "fromDay", "rows", "toDay", "truncated"]);
    expect(last.details).toMatchObject({ dataset: "orders", format: "xlsx", fromDay: Number(cal.m1.replace(/-/g, "")), toDay: Number(cal.today.replace(/-/g, "")) });
    expect(JSON.stringify(last.details)).not.toMatch(/\d+\.\d{2}/);
  });
});
