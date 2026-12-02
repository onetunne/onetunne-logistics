/**
 * Етап 6, WP10: ліміт експорту (docs/stage6-design.md §13.2) — набір більший за FINANCE_EXPORT_MAX_ROWS (50 000) не
 * обривається мовчки: у файлі рівно 50 000 рядків даних, `X-Export-Truncated: 1`, у «Поясненні» — чесне повідомлення,
 * журнал `finance.exported` з `truncated: true`; XLSX — той самий ліміт на аркуші. Запис без курсу — порожня сума у
 * валюті показу й стан `no_rate` (ніколи 0). Записи вигадані (вставка SQL для
 * обсягу; не через WP4). PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { postEntries } from "~/modules/finance/core/entries.server";
import { makeEntryInput } from "~/modules/finance/core/fakes";
import { exportFinanceDataset } from "~/modules/finance-reports/export.server";
import { FINANCE_EXPORT_MAX_ROWS, parseFinanceExportParams } from "~/modules/finance-reports/export-contract";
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

  it(`entries XLSX: the sheet holds ${FINANCE_EXPORT_MAX_ROWS} data rows; the notes sheet says the file is cut`, async () => {
    const params = parseFinanceExportParams(new URLSearchParams("dataset=entries&format=xlsx&from=2026-10-01&to=2026-10-31"), "2026-12-01");
    if (!params.ok) throw new Error("params");
    const file = await exportFinanceDataset(env.ctx(OWNER), params.params, { locale: "en" });
    expect(file.truncated).toBe(true);
    const book = readXlsx(file.body as Uint8Array);
    const [first, ...others] = book.sheets;
    expect(book.rows[first!]!.length - 1).toBe(FINANCE_EXPORT_MAX_ROWS);
    const notes = book.rows[others[others.length - 1]!]!.flat().map((c) => c.value).join(" ");
    expect(notes).toContain("Truncated");
    expect(notes).toMatch(/50[ , ]?000/);
  }, 300_000);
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
