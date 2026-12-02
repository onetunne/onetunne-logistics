/**
 * Етап 6, S5 (R9-38): стовпець `state` набору експорту `pnl` (і `pnl[].state` набору для ШІ) відображає повноту — НІКОЛИ
 * «actual» для рядка з прогнозом або з сумами незавершених замовлень. Дані — золотий G14 (§20.1): F (final), P
 * (preliminary, доставка — прогноз −15,00), I (incomplete, собівартість невідома), реклама −40 (витрата періоду). Контроль —
 * той самий журнал лише з F і рекламою: усі рядки «actual». Усі дані вигадані. PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { buildFinanceAnalystDataset } from "~/modules/finance-reports/analyst.server";
import { pnlLineState } from "~/modules/finance-reports/export-datasets.server";
import { exportFinanceDataset } from "~/modules/finance-reports/export.server";
import type { ServiceContext } from "~/server/types";
import { OWNER, openTestDatabase } from "../../helpers";
import { insertJournal } from "../analytics/journal-fixture";
import { G14_JOURNAL } from "../reference/golden/journals";
import type { RefJournal } from "../reference/model";
import { csvObjects } from "./helpers";

const NOV = { from: "2026-11-01", to: "2026-11-30" };
const FINAL_ONLY: RefJournal = {
  entries: G14_JOURNAL.entries.filter((e) => e.orderId === "F" || e.orderId === null),
  orders: G14_JOURNAL.orders.filter((o) => o.orderId === "F"),
  forecasts: [],
};

async function open(j: RefJournal): Promise<{ hd: DatabaseHandle; ctx: ServiceContext }> {
  const hd = await openTestDatabase();
  const ctx: ServiceContext = { mode: "production", db: hd.db, actor: OWNER, carriers: undefined as never, shopify: undefined as never, now: () => new Date("2026-12-01T10:00:00Z") };
  await insertJournal(hd.db, j);
  return { hd, ctx };
}

const pnlCsv = async (ctx: ServiceContext) =>
  csvObjects(
    (await exportFinanceDataset(ctx, { dataset: "pnl", format: "csv", period: NOV, currency: "UAH", separator: "comma", granularity: "month", compare: "previous" }, { locale: "uk" })).body as string,
    ",",
  );

describe("R9-38: pnl export state reflects completeness", () => {
  let g14: { hd: DatabaseHandle; ctx: ServiceContext };
  let fin: { hd: DatabaseHandle; ctx: ServiceContext };
  beforeAll(async () => {
    g14 = await open(G14_JOURNAL);
    fin = await open(FINAL_ONLY);
  });
  afterAll(async () => {
    await g14?.hd.close();
    await fin?.hd.close();
  });

  it("G14 (1 final, 1 preliminary with a shipping forecast, 1 incomplete): no line with a forecast or order amounts is «actual»", async () => {
    const rows = await pnlCsv(g14.ctx);
    const byLine = new Map(rows.map((r) => [r.line, r]));
    // Доставка (фактична): прогноз −15,00 попереднього замовлення → не «actual» (саме сценарій рецензента).
    const g = byLine.get("G")!;
    expect(g.forecast).toBe("-15.00");
    expect(g.state).toBe("partial");
    // Продаж товарів (A) і собівартість (F) містять суми незавершених замовлень → partial; прибуток (Факт 1 з 3) → partial.
    expect(byLine.get("A")!.state).toBe("partial");
    expect(byLine.get("F")!.state).toBe("partial");
    expect(byLine.get("PR")!.state).toBe("partial");
    for (const r of rows) {
      if (r.forecast && /[1-9]/.test(r.forecast)) expect(r.state, r.line).not.toBe("actual");
      // У періоді є незавершені замовлення: «actual» лише для рядків без сум замовлень (напр. реклама — витрата періоду).
      if (r.state === "actual") expect([r.final_orders, r.preliminary_orders, r.incomplete_orders].filter((v) => v && /[1-9]/.test(v)), r.line).toEqual([]);
    }
    // Набір для ШІ — те саме правило.
    const ds = await buildFinanceAnalystDataset(g14.ctx, NOV);
    const states = new Map(ds.pnl.map((r) => [r.key, r.state]));
    for (const r of rows) expect(states.get(r.line ?? ""), r.line).toBe(r.state);
  });

  it("only final orders + a period expense → every line with a value is «actual»", async () => {
    const rows = await pnlCsv(fin.ctx);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect([r.line, r.state]).toEqual([r.line, r.total === "" && r.actual === "" ? "missing" : "actual"]);
  });

  it("pure rule: value missing → forecast / missing; zero forecast does not make a line partial", () => {
    const cov0 = { preliminary: 0, incomplete: 0 };
    const cols = (final: string | null) => ({ final, preliminary: null, incomplete: null, total: final });
    expect(pnlLineState({ line: "G", actual: null, forecast: "-15.00", columns: undefined }, cov0)).toBe("forecast");
    expect(pnlLineState({ line: "G", actual: null, forecast: null, columns: undefined }, cov0)).toBe("missing");
    expect(pnlLineState({ line: "G", actual: "0.00", forecast: "0.00", columns: cols("0.00") }, cov0)).toBe("actual");
    expect(pnlLineState({ line: "G", actual: "0.00", forecast: "-3028.00", columns: cols("0.00") }, cov0)).toBe("partial");
    // Витрата періоду при незавершених замовленнях — факт (сум замовлень у рядку немає).
    expect(pnlLineState({ line: "K", actual: "-40.00", forecast: null, columns: { final: "0.00", preliminary: "0.00", incomplete: "0.00", total: "-40.00" } }, { preliminary: 1, incomplete: 1 })).toBe("actual");
    expect(pnlLineState({ line: "PR", actual: null, forecast: "150.00", columns: undefined }, { preliminary: 1, incomplete: 0 })).toBe("forecast");
  });
});
