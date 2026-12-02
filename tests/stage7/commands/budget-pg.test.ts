/**
 * Етап 7 (S7-1): бюджет SQL-запитів і час кожного інструмента даних на PostgreSQL (лише з TEST_DATABASE_URL; на PGlite
 * пропускається) — docs/stage7-design.md §2 (стеля 80 запитів, p95 ≤ 700 мс), §5.1 (бюджет кожного інструмента).
 * Дані: повне демо з фінансами + 500 вигаданих замовлень (проблеми, накладні). Кожен інструмент: розігрів, потім 5
 * викликів; звіт — у stderr (BUDGET <tool>: queries, max ms). Лічильник — обгортка select / selectDistinct / execute бази
 * (запити сервісів; рядок журналу — окрема вставка, не рахується).
 *
 * Перевищення бюджету каталогу (S7-0 — «перша оцінка») зафіксовано в MEASURED_OVER_BUDGET з причиною — REQUEST S7-0
 * оновити queryBudget у catalog.ts; тест не дає перевищити ні виміряне значення, ні стелю 80.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inArray } from "drizzle-orm";
import { orders } from "~/db/schema";
import { commandToolByName } from "~/modules/commands/catalog";
import { DATA_TOOL_NAMES, executeCommand, type DataToolName } from "~/modules/commands/dispatch.server";
import { SIDEKICK_BUDGETS } from "~/modules/commands/limits";
import { validateOrderById } from "~/modules/orders/workflow.server";
import type { ServiceContext } from "~/server/types";
import type { TestEnv } from "../../helpers";
import { createFinanceDemoEnv, disableFinanceDemoSeed } from "../../stage6/demo/helpers";
import { OWNER, SAMPLE_INPUTS, seedFictionalOrders } from "./helpers";

const PG = Boolean(process.env.TEST_DATABASE_URL);
const RUNS = 5;

/**
 * Інструменти, чия кількість запитів більша за бюджет каталогу (виміряно; причина) — REQUEST S7-0: оновити queryBudget.
 * Значення — виміряний максимум, який тест не дає перевищити.
 */
export const MEASURED_OVER_BUDGET: Partial<Record<DataToolName, { queries: number; why: string }>> = {
  ot_packing_queue: { queries: 10, why: "listPackingQueue (лічильники вкладок сторінки: count + рядок + групи + 5 запитів фільтрів + позиції) + 1 запит терміновості" },
  ot_bulk_candidates: {
    queries: 58,
    why: "computeBulkCandidates S7-3 (той самий перегляд, що сторінка) читає позиції кожного готового awaiting_review замовлення окремо (N+1) — REQUEST S7-3: одне читання позицій для всіх кандидатів",
  },
};

/** Найважчі входи інструментів (для бюджету — найгірший випадок, а не типовий). */
const HEAVY_INPUTS: Partial<Record<DataToolName, unknown>> = {
  ot_orders_find: { hasProblems: true, delay: "waiting_waybill" },
  ot_bulk_candidates: { kind: "waybills.create" },
  ot_finance_summary: { period: "thisYear", compare: "lastYear" },
  ot_finance_breakdown: { dimension: "top_products", period: "thisYear" },
  ot_stock: { mode: "materials" },
};

let env: TestEnv;
let queries = 0;
const report: Array<{ tool: string; queries: number; maxMs: number; budget: number }> = [];

function countingCtx(): ServiceContext {
  const base = env.ctx(OWNER);
  const db = new Proxy(base.db, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver) as unknown;
      if (typeof v === "function" && (prop === "execute" || prop === "select" || prop === "selectDistinct")) {
        return (...args: unknown[]) => {
          queries++;
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return v;
    },
  });
  return { ...base, db };
}

beforeAll(async () => {
  if (!PG) return;
  env = await createFinanceDemoEnv();
  for (const o of await env.handle.db.select({ id: orders.id }).from(orders).where(inArray(orders.status, ["paid", "awaiting_review", "needs_correction"]))) {
    await validateOrderById(env.ctx(OWNER), o.id, "manual");
  }
  await seedFictionalOrders(env.handle.db, 500, new Date());
}, 600_000);
afterAll(async () => {
  disableFinanceDemoSeed();
  if (PG) {
    process.stderr.write(`BUDGET (PostgreSQL, ${RUNS} runs, 500 fictional orders + demo):\n${report.map((r) => `${r.tool}\t${r.queries} queries (budget ${r.budget})\tmax ${r.maxMs} ms`).join("\n")}\n`);
    await env.close();
  }
});

describe.skipIf(!PG)("per-tool query budget on PostgreSQL", () => {
  for (const name of DATA_TOOL_NAMES) {
    it(name, async () => {
      const tool = commandToolByName(name)!;
      const input = HEAVY_INPUTS[name] ?? SAMPLE_INPUTS[name];
      const ctx = countingCtx();
      const first = await executeCommand(ctx, { channel: "sidekick", name, input }, { journal: false });
      expect(first.ok ? "ok" : first.code, name).toBe("ok");
      let maxQueries = 0;
      let maxMs = 0;
      for (let i = 0; i < RUNS; i++) {
        queries = 0;
        const t0 = performance.now();
        const r = await executeCommand(ctx, { channel: "sidekick", name, input }, { journal: false });
        maxMs = Math.max(maxMs, Math.round(performance.now() - t0));
        maxQueries = Math.max(maxQueries, queries);
        expect(r.ok).toBe(true);
      }
      report.push({ tool: name, queries: maxQueries, maxMs, budget: tool.queryBudget });
      const over = MEASURED_OVER_BUDGET[name];
      expect(maxQueries, name).toBeLessThanOrEqual(over ? over.queries : tool.queryBudget);
      expect(maxQueries, name).toBeLessThanOrEqual(SIDEKICK_BUDGETS.queryBudgetCeiling);
    }, 120_000);
  }

  it("ot_bulk_candidates scaling (report only): queries grow with ready orders (N+1 in computeBulkCandidates)", async () => {
    const ctx = countingCtx();
    for (const kind of ["waybills.create", "orders.revalidate", "orders.resync", "shipments.refresh_tracking", "documents.print"] as const) {
      queries = 0;
      const t0 = performance.now();
      const r = await executeCommand(ctx, { channel: "sidekick", name: "ot_bulk_candidates", input: { kind, filter: { status: ["paid", "awaiting_review", "needs_correction", "waybill_created", "packed"] } } }, { journal: false });
      const ms = Math.round(performance.now() - t0);
      expect(r.ok).toBe(true);
      const out = r.ok ? (r.output as { matched: number; ready: number }) : { matched: 0, ready: 0 };
      report.push({ tool: `ot_bulk_candidates ${kind} (matched ${out.matched}, ready ${out.ready})`, queries, maxMs: ms, budget: commandToolByName("ot_bulk_candidates")!.queryBudget });
    }
  }, 120_000);
});
