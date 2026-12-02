/**
 * Етап 6, WP10: ліміт експорту (docs/stage6-design.md §13.2) — набір більший за FINANCE_EXPORT_MAX_ROWS (50 000) не
 * обривається мовчки: у файлі рівно 50 000 рядків даних, `X-Export-Truncated: 1`, у «Поясненні» — чесне повідомлення,
 * журнал `finance.exported` з `truncated: true`; XLSX — не більше FINANCE_EXPORT_XLSX_MAX_ROWS рядків на книгу (S5 R6-22:
 * більше → відмова xlsxTooLarge з порадою взяти CSV; експорти процесу — по одному). Запис без курсу — порожня сума у
 * валюті показу й стан `no_rate` (ніколи 0). Записи вигадані (вставка SQL для
 * обсягу; не через WP4). PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { postEntries } from "~/modules/finance/core/entries.server";
import { makeEntryInput } from "~/modules/finance/core/fakes";
import { translate } from "~/i18n";
import { DomainError } from "~/lib/errors";
import { exportFinanceDataset, withExportSlot } from "~/modules/finance-reports/export.server";
import {
  FINANCE_EXPORT_HEADERS,
  FINANCE_EXPORT_MAX_ROWS,
  FINANCE_EXPORT_XLSX_MAX_ROWS,
  financeExportOutcome,
  parseFinanceExportParams,
} from "~/modules/finance-reports/export-contract";
import { OWNER, createTestEnv, type TestEnv } from "../../helpers";
import { csvObjects, readXlsx } from "./helpers";

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv({ seed: false });
  // 50 001 запис витрат за жовтень 2026 (UAH — курс не потрібен).
  await env.handle.db.execute(sql`
    insert into finance_entries (idempotency_key, category, recognized_on, original_on, fx_on, amount, currency, source_type, source_id, posted_by)
    select 'limit:' || g, 'advertising', date '2026-10-01' + (g % 31), date '2026-10-01' + (g % 31), date '2026-10-01' + (g % 31),
           -(1 + (g % 97))::numeric(14,2), 'UAH', 'expense', 'limit-' || g, 'system'
    from generate_series(1, ${FINANCE_EXPORT_MAX_ROWS + 1}) as g`);
}, 300_000);
afterAll(async () => {
  await env?.close();
});

async function exportAudits(): Promise<number> {
  const res = (await env.handle.db.execute(sql`select count(*)::int as n from audit_log where action = 'finance.exported'`)) as unknown as { rows: Array<{ n: number }> };
  return res.rows[0]!.n;
}

describe("export row limit", () => {
  it(`entries: ${FINANCE_EXPORT_MAX_ROWS + 1} rows → CSV with exactly ${FINANCE_EXPORT_MAX_ROWS} data rows, truncated, audited`, async () => {
    const params = parseFinanceExportParams(new URLSearchParams("dataset=entries&format=csv&from=2026-10-01&to=2026-10-31"), "2026-12-01");
    expect(params.ok).toBe(true);
    if (!params.ok) return;
    const file = await exportFinanceDataset(env.ctx(OWNER), params.params, { locale: "uk" });
    expect([file.rows, file.truncated]).toEqual([FINANCE_EXPORT_MAX_ROWS, true]);
    // CSV — лише рядки даних (машинний формат); про обрізання — заголовок X-Export-Truncated і попередження сторінки.
    const rows = csvObjects(file.body as string, params.params.separator === "comma" ? "," : ";");
    expect(rows.length).toBe(FINANCE_EXPORT_MAX_ROWS);
    expect(new Set(rows.map((r) => r.idempotency_key ?? r.source_id ?? JSON.stringify(r))).size).toBe(FINANCE_EXPORT_MAX_ROWS);
    const res = (await env.handle.db.execute(sql`select details from audit_log where action = 'finance.exported' order by created_at desc limit 1`)) as unknown as { rows: Array<{ details: Record<string, unknown> }> };
    const [audit] = res.rows;
    expect(audit!.details).toMatchObject({ dataset: "entries", format: "csv", rows: FINANCE_EXPORT_MAX_ROWS, truncated: true });
  }, 300_000);

  // S5 R6-22: раніше тут очікувалася книга XLSX на 50 000 рядків (обрізана) — саме вона кладе процес із
  // --max-old-space-size=192 (V8 OOM). Тепер XLSX — не більше FINANCE_EXPORT_XLSX_MAX_ROWS рядків на книгу, більше —
  // відмова з порадою взяти CSV (файл не будується, набір читається лише до ліміту XLSX + 1).
  it(`entries XLSX over ${FINANCE_EXPORT_XLSX_MAX_ROWS} rows → refused (xlsxTooLarge, advises CSV); no file is built`, async () => {
    const params = parseFinanceExportParams(new URLSearchParams("dataset=entries&format=xlsx&from=2026-10-01&to=2026-10-31"), "2026-12-01");
    if (!params.ok) throw new Error("params");
    const before = await exportAudits();
    const err = await exportFinanceDataset(env.ctx(OWNER), params.params, { locale: "en" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DomainError);
    expect(err).toMatchObject({ code: "financeReports.export.error.xlsxTooLarge", status: 400, params: { max: FINANCE_EXPORT_XLSX_MAX_ROWS, csvMax: FINANCE_EXPORT_MAX_ROWS } });
    expect(await exportAudits()).toBe(before);
    // Текст для людини — з лімітом і порадою взяти CSV.
    expect(translate("uk", "financeReports.export.error.xlsxTooLarge", err instanceof DomainError ? err.params : {})).toMatch(/CSV/);
  }, 300_000);

  it(`accounting XLSX (four sheets) is refused the same way; exactly ${FINANCE_EXPORT_XLSX_MAX_ROWS} rows → a full workbook; one more → refused`, async () => {
    const acc = parseFinanceExportParams(new URLSearchParams("dataset=accounting&format=xlsx&from=2026-10-01&to=2026-10-31"), "2026-12-01");
    if (!acc.ok) throw new Error("params");
    await expect(exportFinanceDataset(env.ctx(OWNER), acc.params, { locale: "uk" })).rejects.toMatchObject({ code: "financeReports.export.error.xlsxTooLarge" });
    await env.handle.db.execute(sql`
      insert into finance_entries (idempotency_key, category, recognized_on, original_on, fx_on, amount, currency, source_type, source_id, posted_by)
      select 'xlsx-limit:' || g, 'advertising', date '2026-08-01' + (g % 31), date '2026-08-01' + (g % 31), date '2026-08-01' + (g % 31),
             -(1 + (g % 97))::numeric(14,2), 'UAH', 'expense', 'xlsx-limit-' || g, 'system'
      from generate_series(1, ${FINANCE_EXPORT_XLSX_MAX_ROWS}) as g`);
    const at = parseFinanceExportParams(new URLSearchParams("dataset=entries&format=xlsx&from=2026-08-01&to=2026-08-31"), "2026-12-01");
    if (!at.ok) throw new Error("params");
    const file = await exportFinanceDataset(env.ctx(OWNER), at.params, { locale: "en" });
    expect([file.rows, file.truncated]).toEqual([FINANCE_EXPORT_XLSX_MAX_ROWS, false]);
    const book = readXlsx(file.body as Uint8Array);
    expect(book.rows[book.sheets[0]!]!.length - 1).toBe(FINANCE_EXPORT_XLSX_MAX_ROWS);
    await env.handle.db.execute(sql`
      insert into finance_entries (idempotency_key, category, recognized_on, original_on, fx_on, amount, currency, source_type, source_id, posted_by)
      values ('xlsx-limit:extra', 'advertising', date '2026-08-15', date '2026-08-15', date '2026-08-15', -5.00, 'UAH', 'expense', 'xlsx-limit-extra', 'system')`);
    await expect(exportFinanceDataset(env.ctx(OWNER), at.params, { locale: "en" })).rejects.toMatchObject({ code: "financeReports.export.error.xlsxTooLarge" });
    // CSV того самого періоду — усі рядки (ліміт CSV — FINANCE_EXPORT_MAX_ROWS).
    const csv = parseFinanceExportParams(new URLSearchParams("dataset=entries&format=csv&from=2026-08-01&to=2026-08-31"), "2026-12-01");
    if (!csv.ok) throw new Error("params");
    const csvFile = await exportFinanceDataset(env.ctx(OWNER), csv.params, { locale: "en" });
    expect([csvFile.rows, csvFile.truncated]).toEqual([FINANCE_EXPORT_XLSX_MAX_ROWS + 1, false]);
  }, 300_000);

  it("route: xlsxTooLarge → 400 with the key in X-Export-Error; the page maps it to that key", () => {
    const res = new Response("x", { status: 400, headers: { [FINANCE_EXPORT_HEADERS.error]: "financeReports.export.error.xlsxTooLarge" } });
    expect(financeExportOutcome(res)).toEqual({ ok: false, error: "financeReports.export.error.xlsxTooLarge" });
  });
});

describe("export queue (R6-22): one export at a time per process", () => {
  it("withExportSlot runs jobs one after another, also after a failure", async () => {
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];
    const job = (name: string, fail = false) => async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      order.push(`start:${name}`);
      await new Promise((r) => setTimeout(r, 5));
      order.push(`end:${name}`);
      active--;
      if (fail) throw new Error(name);
      return name;
    };
    const results = await Promise.allSettled([withExportSlot(job("a")), withExportSlot(job("b", true)), withExportSlot(job("c"))]);
    expect(maxActive).toBe(1);
    expect(order).toEqual(["start:a", "end:a", "start:b", "end:b", "start:c", "end:c"]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
  });
});

describe("missing rate is never 0", () => {
  it("an entry in a currency without a rate → empty converted amount and state no_rate (CSV and XLSX); the UAH entry is converted", async () => {
    await env.handle.db.transaction(async (tx) => {
      await postEntries(tx, { id: "w" }, [
        makeEntryInput({ idempotencyKey: "norate:uah", category: "advertising", amount: "-120.50", currency: "UAH", recognizedOn: "2026-09-10", fxOn: "2026-09-10", sourceType: "expense", sourceId: "norate-1" }),
        makeEntryInput({ idempotencyKey: "norate:chf", category: "advertising", amount: "-40.00", currency: "CHF", recognizedOn: "2026-09-11", fxOn: "2026-09-11", sourceType: "expense", sourceId: "norate-2" }),
      ], { now: new Date("2026-09-11T12:00:00Z") });
    });
    const csvParams = parseFinanceExportParams(new URLSearchParams("dataset=entries&format=csv&sep=comma&from=2026-09-01&to=2026-09-30"), "2026-12-01");
    if (!csvParams.ok) throw new Error("params");
    const csv = await exportFinanceDataset(env.ctx(OWNER), csvParams.params, { locale: "uk" });
    const rows = csvObjects(csv.body as string, ",");
    expect(rows).toHaveLength(2);
    const chf = rows.find((r) => r.currency === "CHF")!;
    const uah = rows.find((r) => r.currency === "UAH")!;
    expect([chf.converted_amount, chf.state]).toEqual(["", "no_rate"]);
    expect([uah.converted_amount, uah.state]).toEqual(["-120.50", "converted"]);
    const xParams = parseFinanceExportParams(new URLSearchParams("dataset=entries&format=xlsx&from=2026-09-01&to=2026-09-30"), "2026-12-01");
    if (!xParams.ok) throw new Error("params");
    const book = readXlsx((await exportFinanceDataset(env.ctx(OWNER), xParams.params, { locale: "en" })).body as Uint8Array);
    const sheet = book.rows[book.sheets[0]!]!;
    const header = sheet[0]!.map((c) => c.value);
    const col = (name: string) => header.indexOf(name);
    const cell = (row: (typeof sheet)[number], name: string) => row.find((c) => c.ref.replace(/\d+$/, "") === sheet[0]![col(name)]!.ref.replace(/\d+$/, ""));
    const chfRow = sheet.slice(1).find((r) => cell(r, "currency")?.value === "CHF")!;
    expect(cell(chfRow, "converted_amount")).toBeUndefined();
    expect(cell(chfRow, "state")?.value).toBe("no_rate");
  });
});
