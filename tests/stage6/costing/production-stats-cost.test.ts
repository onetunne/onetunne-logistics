/**
 * S4b F4: «Собівартість отриманого» у статистиці виробництва (етап 5, сторінка «Виробництво») — те саме джерело, що
 * «Фінанси → Собівартість → Партії» (етап 6, docs/stage6-design.md §6.7): поточна вартість кожного надходження партії
 * (ціль переоцінки batchReceiptTargets = batchCostSummary().lines[].producedValue, поділена між надходженнями позиції за
 * кількістю), а НЕ unit_cost руху на момент надходження (він не перераховується). Після зміни ціни / додаткових витрат
 * (updateBatchCosts) і закриття партії з недовиготовленим залишком статистика = сторінка собівартості; частина
 * надходжень партії в періоді — їхня частка цілі; без ціни — «без собівартості» / «Немає даних», ніколи не 0;
 * працівник сум не отримує.
 *
 * Кожен сценарій — окремий вигаданий «сьогодні» далеко в минулому (T − N днів, різниця > 365), щоб у період потрапляли
 * лише його надходження. Вигадані товари, без персональних даних.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { productionBatchLines, productionBatches } from "~/db/schema";
import type { Actor } from "~/domain/permissions";
import { makeT } from "~/i18n";
import { batchCosts } from "~/modules/costing/queries.server";
import { closeBatch, createBatch, receiveProduction, startProduction, updateBatchCosts, type BatchInput } from "~/modules/production/batches.server";
import { formatCost } from "~/modules/production/calc";
import { addIsoDays } from "~/modules/production/stats";
import { loadProductionStats } from "~/modules/production/stats.server";
import { businessDate, businessDayStart } from "~/modules/warehouse/dates";
import type { RequestContext } from "~/server/types";
import { OWNER, STAFF } from "../../helpers";
import { esc, renderPage } from "../../pages/insights-render";
import { insertProduct } from "../../stage5/helpers";
import { openCostEnv, type CostEnv } from "./db-helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

let env: CostEnv;
let page: typeof import("~/pages/production");
let today: string;
const at = (offset: number) => new Date(businessDayStart(addIsoDays(today, offset)).getTime() + 12 * 3600 * 1000);

/** Сторінка «Виробництво» для актора з «сьогодні» = T + offset. */
function setContext(actor: Actor, offset: number, locale: "uk" | "en" = "uk") {
  m.ctx = { ...env.ctx(actor, { now: at(offset) }), basePath: "/demo", locale };
}
const load = (search = "") =>
  page.loader({ request: new Request(`http://localhost/demo/production${search}`), params: {}, context: {} } as never) as Promise<{
    stats: Awaited<ReturnType<typeof loadProductionStats>>;
  }>;

async function variants(n: number): Promise<string[]> {
  const tag = randomUUID().slice(0, 8);
  const { variantIds } = await insertProduct(
    env.db,
    `Stats cost ${tag}`,
    Array.from({ length: n }, (_, i) => ({ sku: `SC-${tag}-${i}`, color: `C${i}`, model: "SC" })),
  );
  return variantIds;
}

async function batch(input: Omit<BatchInput, "title">) {
  const { batchId } = await createBatch(env.ctx(OWNER), { title: "Статистика й собівартість", ...input });
  await startProduction(env.ctx(OWNER), batchId, await version(batchId));
  const lines = await env.db.select().from(productionBatchLines).where(eq(productionBatchLines.batchId, batchId));
  return { batchId, line: (variantId: string) => lines.find((l) => l.variantId === variantId)!.id };
}
async function version(batchId: string) {
  return (await env.db.select().from(productionBatches).where(eq(productionBatches.id, batchId)))[0]!.version;
}
/** Надходження «сьогодні + offset» (receivedAt = ctx.now()), працівник складу. */
async function receive(offset: number, batchId: string, lines: Array<{ batchLineId: string; good: number; defective?: number }>) {
  await receiveProduction(env.ctx(STAFF, { now: at(offset) }), batchId, {
    idempotencyKey: randomUUID(),
    lines: lines.map((l) => ({ batchLineId: l.batchLineId, good: l.good, defective: l.defective ?? 0, defectReason: l.defective ? "подряпина" : null })),
  });
}
/** Рядок партії на сторінці «Фінанси → Собівартість → Партії» (сервіс batchCosts). */
async function financeRow(batchId: string) {
  const row = (await batchCosts(env.ctx(OWNER), { limit: 200 })).find((r) => r.batchId === batchId);
  expect(row, batchId).toBeDefined();
  return row!;
}
const stats = (offset: number, period: "30" | "90" | "365") => loadProductionStats(env.db, { today: addIsoDays(today, offset), period, includeCosts: true });

beforeAll(async () => {
  env = await openCostEnv();
  page = await import("~/pages/production");
  today = businessDate(new Date());
});
afterAll(async () => {
  await env.close();
});
beforeEach(() => {
  m.ctx = null;
});

describe("production statistics cost = the batch cost of the finance costs page (S4b F4)", () => {
  it("price and extra cost changed after receipt (updateBatchCosts): statistics follow the batch cost, not the receipt-time unit_cost", async () => {
    const T = -1000;
    const [a, b] = await variants(2);
    // A 10 × 10.00, B 3 × 7.00, додаткові 1.00 → на момент надходження unit_cost руху 10.08 / 7.08 (округлення
    // 1.00 / 13 до копійки): 10 × 10.08 + 3 × 7.08 = 122.04, а вартість партії — 100.00 + 21.00 + 1.00 = 122.00.
    const p = await batch({ costCurrency: "UAH", extraCost: "1.00", lines: [{ variantId: a!, quantity: 10, unitCost: "10.00" }, { variantId: b!, quantity: 3, unitCost: "7.00" }] });
    await receive(T, p.batchId, [{ batchLineId: p.line(a!), good: 9, defective: 1 }, { batchLineId: p.line(b!), good: 3 }]);
    let row = await financeRow(p.batchId);
    expect([row.producedTotal, row.costPerGoodUnit]).toEqual(["122.00", "10.17"]);
    expect((await stats(T, "30")).costs).toEqual({ totals: [{ currency: "UAH", amount: "122.00", goodUnits: 12, perGoodUnit: "10.17" }], unitsWithoutCost: 0 });

    // Власник уточнив рахунок: A → 12.00, додаткові → 5.00. Партія: 120.00 + 21.00 + 5.00 = 146.00, 146.00 / 12 = 12.17.
    await updateBatchCosts(env.ctx(OWNER), p.batchId, await version(p.batchId), { extraCost: "5.00", costCurrency: "UAH", lines: [{ batchLineId: p.line(a!), unitCost: "12.00" }] });
    row = await financeRow(p.batchId);
    expect([row.plannedTotal, row.producedTotal, row.costPerGoodUnit, row.currency]).toEqual(["146.00", "146.00", "12.17", "UAH"]);
    const s = await stats(T, "30");
    expect(s.costs).toEqual({ totals: [{ currency: "UAH", amount: row.producedTotal, goodUnits: 12, perGoodUnit: row.costPerGoodUnit }], unitsWithoutCost: 0 });
    // Сторінка «Виробництво» (власник) — те саме число; працівник — без сум.
    setContext(OWNER, T);
    expect((await load("?stats=30")).stats.costs?.totals).toEqual([{ currency: "UAH", amount: "146.00", goodUnits: 12, perGoodUnit: "12.17" }]);
    setContext(STAFF, T);
    const staff = await load("?stats=30");
    expect(staff.stats.totals.good).toBe(12);
    expect(staff.stats.costs).toBeNull();
    expect(JSON.stringify(staff.stats)).not.toMatch(/146\.00|12\.17|UAH/);
  });

  it("only part of the batch receipts in the period: their share of the line value (split by quantity, as the revaluation)", async () => {
    const T = -1500;
    const [c] = await variants(1);
    // 20 × 5.00 + 3.00; надходження T−40: 5 якісних, T−10: 13 + 2 брак. Потім ціна → 6.00: рядок 20 × 6.00 + 3.00 =
    // 123.00 → частки за кількістю 5 : 15 = 30.75 + 92.25.
    const p = await batch({ costCurrency: "UAH", extraCost: "3.00", lines: [{ variantId: c!, quantity: 20, unitCost: "5.00" }] });
    await receive(T - 40, p.batchId, [{ batchLineId: p.line(c!), good: 5 }]);
    await receive(T - 10, p.batchId, [{ batchLineId: p.line(c!), good: 13, defective: 2 }]);
    await updateBatchCosts(env.ctx(OWNER), p.batchId, await version(p.batchId), { extraCost: "3.00", costCurrency: "UAH", lines: [{ batchLineId: p.line(c!), unitCost: "6.00" }] });
    const row = await financeRow(p.batchId);
    expect([row.producedTotal, row.costPerGoodUnit]).toEqual(["123.00", "6.83"]);
    // 30 днів — лише друге надходження: 92.25 за 13 якісних (7.10); 90 днів — уся партія, як на сторінці собівартості.
    expect((await stats(T, "30")).costs?.totals).toEqual([{ currency: "UAH", amount: "92.25", goodUnits: 13, perGoodUnit: "7.10" }]);
    expect((await stats(T, "90")).costs?.totals).toEqual([{ currency: "UAH", amount: row.producedTotal, goodUnits: 18, perGoodUnit: row.costPerGoodUnit }]);
  });

  it("closed with an unproduced remainder: the whole extra cost goes to the produced units (closeBatch → revaluation)", async () => {
    const T = -2000;
    const [d] = await variants(1);
    // 10 × 10.00 + 10.00; отримано 5, партію закрито: оплачується лише виготовлене → 50.00 + 10.00 = 60.00 (на момент
    // надходження unit_cost руху 11.00 → 55.00).
    const p = await batch({ costCurrency: "UAH", extraCost: "10.00", lines: [{ variantId: d!, quantity: 10, unitCost: "10.00" }] });
    await receive(T, p.batchId, [{ batchLineId: p.line(d!), good: 5 }]);
    await closeBatch(env.ctx(OWNER), p.batchId, await version(p.batchId));
    const row = await financeRow(p.batchId);
    expect([row.status, row.plannedTotal, row.producedTotal, row.costPerGoodUnit]).toEqual(["closed", "60.00", "60.00", "12.00"]);
    expect((await stats(T, "30")).costs?.totals).toEqual([{ currency: "UAH", amount: "60.00", goodUnits: 5, perGoodUnit: "12.00" }]);
  });

  it("missing cost never becomes 0: a line without a price → units without cost; nothing priced → «Немає даних» on the page", async () => {
    const mixedT = -2500;
    const [e, f] = await variants(2);
    // E 4 × 8.00 (UAH), F 2 без ціни: сума — лише E (32.00 за 4 якісні), F — 2 одиниці «без собівартості».
    const mixed = await batch({ costCurrency: "UAH", lines: [{ variantId: e!, quantity: 4, unitCost: "8.00" }, { variantId: f!, quantity: 2 }] });
    await receive(mixedT, mixed.batchId, [{ batchLineId: mixed.line(e!), good: 4 }, { batchLineId: mixed.line(f!), good: 2 }]);
    expect((await stats(mixedT, "30")).costs).toEqual({ totals: [{ currency: "UAH", amount: "32.00", goodUnits: 4, perGoodUnit: "8.00" }], unitsWithoutCost: 2 });

    const noneT = -3000;
    const [g] = await variants(1);
    const none = await batch({ lines: [{ variantId: g!, quantity: 3 }] });
    await receive(noneT, none.batchId, [{ batchLineId: none.line(g!), good: 3 }]);
    expect((await stats(noneT, "30")).costs).toEqual({ totals: [], unitsWithoutCost: 3 });

    const route = { path: "production", loader: page.loader, action: page.action, Component: page.default };
    const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/[  ]/g, " ").replace(/\s+/g, " ");
    for (const locale of ["uk", "en"] as const) {
      const t = makeT(locale);
      setContext(OWNER, noneT, locale);
      const owner = text(await renderPage(route as never, "/demo/production?stats=30", OWNER, locale));
      // Рядок собівартості: «Немає даних» замість порожньої суми, кількість одиниць без собівартості, звідки число.
      expect(owner).toContain(`${esc(t("production.stats.cost"))} ${esc(t("common.noData"))}`);
      expect(owner).toContain(esc(t("production.stats.costMissing", { units: "3" })));
      expect(owner).toContain(esc(t("production.stats.costSource")));
      const costBlock = owner.slice(owner.indexOf(esc(t("production.stats.cost"))), owner.indexOf(esc(t("production.stats.costSource"))));
      expect(costBlock).not.toMatch(/\d[,.]\d\d/);
      setContext(OWNER, mixedT, locale);
      const priced = text(await renderPage(route as never, "/demo/production?stats=30", OWNER, locale));
      expect(priced).toContain(formatCost("32.00", "UAH", locale).replace(/[  ]/g, " "));
      expect(priced).toContain(esc(t("production.stats.costSource")));
      setContext(STAFF, noneT, locale);
      const staff = text(await renderPage(route as never, "/demo/production?stats=30", STAFF, locale));
      expect(staff).not.toContain(esc(t("production.stats.cost")));
      expect(staff).not.toContain(esc(t("production.stats.costSource")));
    }
  });
});
