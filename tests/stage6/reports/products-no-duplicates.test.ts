/**
 * Етап 6, S5 (R6-21): набір експорту `products` і набір для ШІ `products[]` перелічують КОЖЕН товар рівно раз — зокрема
 * неповний (собівартість невідома). Дані — золотий G16 (tests/stage6/reference/golden/journals.ts): X (final) P1 600/−200,
 * P2 400/−150; Y (incomplete) P1 300/−100, P3 200 без собівартості. Очікування — незалежні числа §20.1:
 * 3 товари, Σ чистої виручки = 900 + 400 + 200 = 1 500,00, Σ валового = 600 + 250 + 200 = 1 050,00 (P3 — стан partial).
 * Раніше `[...rows, ...hidden]` давав P3 двічі (4 рядки, 1 700,00 / 1 250,00). Усі дані вигадані. PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { buildFinanceAnalystDataset } from "~/modules/finance-reports/analyst.server";
import type { FinanceExportParams } from "~/modules/finance-reports/export-contract";
import { exportFinanceDataset } from "~/modules/finance-reports/export.server";
import type { ServiceContext } from "~/server/types";
import { OWNER, openTestDatabase } from "../../helpers";
import { insertJournal, type JournalIds } from "../analytics/journal-fixture";
import { G16_JOURNAL, G16_LINES } from "../reference/golden/journals";
import { csvMinor, csvObjects, decToMinor, readXlsx, sheetObjects } from "./helpers";

const NOV = { from: "2026-11-01", to: "2026-11-30" };
let hd: DatabaseHandle;
let ctx: ServiceContext;
let ids: JournalIds;

beforeAll(async () => {
  hd = await openTestDatabase();
  ctx = { mode: "production", db: hd.db, actor: OWNER, carriers: undefined as never, shopify: undefined as never, now: () => new Date("2026-12-01T10:00:00Z") };
  ids = await insertJournal(hd.db, G16_JOURNAL, { lines: G16_LINES });
});
afterAll(async () => hd?.close());

const params = (format: FinanceExportParams["format"]): FinanceExportParams => ({
  dataset: "products",
  format,
  period: NOV,
  currency: "UAH",
  separator: "comma",
  granularity: "month",
  compare: "previous",
});

describe("R6-21: every product exactly once (incomplete ones included)", () => {
  it("CSV: 3 distinct variants, Σ net revenue 1 500.00, Σ gross 1 050.00; P3 is partial", async () => {
    const f = await exportFinanceDataset(ctx, params("csv"), { locale: "uk" });
    const rows = csvObjects(f.body as string, ",");
    const keys = rows.map((r) => r.variant_key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(rows).toHaveLength(3);
    expect(f.rows).toBe(3);
    expect(rows.reduce((a, r) => a + (csvMinor(r.net_revenue) ?? 0n), 0n)).toBe(150000n);
    expect(rows.reduce((a, r) => a + (csvMinor(r.gross_profit) ?? 0n), 0n)).toBe(105000n);
    const p3 = rows.find((r) => r.variant_key === ids.variants.get("P3"));
    expect(p3?.state).toBe("partial");
  });

  it("XLSX: the same 3 rows", async () => {
    const f = await exportFinanceDataset(ctx, params("xlsx"), { locale: "uk" });
    const book = readXlsx(f.body as Uint8Array);
    const rows = sheetObjects(book, "products");
    const keys = rows.map((r) => r.variant_key?.value);
    expect(new Set(keys).size).toBe(keys.length);
    expect(rows).toHaveLength(3);
    expect(rows.reduce((a, r) => a + (decToMinor(r.net_revenue?.value || null) ?? 0n), 0n)).toBe(150000n);
  });

  it("AI dataset products[]: 3 distinct SKUs, Σ net revenue 1 500.00, Σ gross 1 050.00", async () => {
    const ds = await buildFinanceAnalystDataset(ctx, NOV);
    const skus = ds.products.map((p) => p.sku);
    expect(new Set(skus).size).toBe(skus.length);
    expect(ds.products).toHaveLength(3);
    expect(ds.products.reduce((a, p) => a + decToMinor(p.netRevenue)!, 0n)).toBe(150000n);
    expect(ds.products.reduce((a, p) => a + decToMinor(p.grossProfit)!, 0n)).toBe(105000n);
  });
});
