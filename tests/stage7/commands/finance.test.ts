/**
 * Етап 7 (S7-1): фінанси через командний шар (D1, docs/stage7-design.md §11) на повних фінансових демо-даних:
 * - `result` КОЖНОГО фінансового інструмента дорівнює `runFinanceCommand(...).data` (той самий об'єкт, без арифметики):
 *   null лишається null, стани й profitLabel присутні; єдине перетворення — обрізання текстової назви товару (≤ 80);
 * - production — ProductionStats.costs без обчислень;
 * - працівник / підроблений працівник — owner_only, і фінансовий сервіс навіть не викликається (жодного аудиту
 *   finance.command_* від їхнього імені — requireFinance першим);
 * - кожна відповідь має посилання на сторінку з тими самими числами (`results`: `{ url: "app://app/…" }`);
 * - аудит фінансових команд, викликаних командним шаром, має via = канал ("sidekick" / "telegram"), не "assistant";
 * - партнери: `total` / `truncated` поруч зі списком (обрізання до RESPONSE_LIST_LIMITS.financePartners).
 */
import { and, eq, gt, like, max } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLog } from "~/db/schema";
import { demoCalendar } from "~/db/seed/demo-finance.server";
import { PROFIT_LABELS } from "~/domain/finance";
import { monthEnd } from "~/lib/periods";
import { executeCommand } from "~/modules/commands/dispatch.server";
import { RESPONSE_LIST_LIMITS } from "~/modules/commands/limits";
import { capPartners, financeVia } from "~/modules/commands/queries/finance.server";
import { clipOptional } from "~/modules/commands/projections/text";
import { runFinanceCommand } from "~/modules/finance-reports/commands.server";
import { kyivDate } from "~/modules/production/calc";
import { loadProductionStats } from "~/modules/production/stats.server";
import type { TestEnv } from "../../helpers";
import { createFinanceDemoEnv, disableFinanceDemoSeed } from "../../stage6/demo/helpers";
import { FORGED, OWNER, STAFF } from "./helpers";

let env: TestEnv;
beforeAll(async () => {
  env = await createFinanceDemoEnv();
}, 300_000);
afterAll(async () => {
  disableFinanceDemoSeed();
  await env?.close();
});

async function tool(name: string, input: unknown, actor = OWNER) {
  const r = await executeCommand(env.ctx(actor), { channel: "sidekick", name, input });
  return r;
}

async function direct(name: string, input: unknown): Promise<unknown> {
  const o = await runFinanceCommand(env.ctx(OWNER), name, input, { via: "assistant" });
  expect(o.status, `${name} ${JSON.stringify(input)}`).toBe("ok");
  return o.status === "ok" ? o.data : null;
}

/** Шляхи всіх null у значенні (щоб перевірити, що null-и справді є і лишаються null). */
function nullPaths(v: unknown, p = ""): string[] {
  if (v === null) return [p];
  if (Array.isArray(v)) return v.flatMap((x, i) => nullPaths(x, `${p}[${i}]`));
  if (v && typeof v === "object") return Object.entries(v).flatMap(([k, x]) => nullPaths(x, `${p}.${k}`));
  return [];
}

describe("finance tools pass runFinanceCommand data through unchanged", () => {
  const nulls: string[] = [];

  it("ot_finance_summary (presets, custom range, compare, closed month)", async () => {
    const cal = demoCalendar(new Date());
    const cases: unknown[] = [
      { period: "thisMonth" },
      { period: "lastMonth", compare: "previous" },
      { period: "thisYear", compare: "lastYear" },
      { period: { from: cal.m2, to: monthEnd(cal.m2) } },
    ];
    for (const input of cases) {
      const r = await tool("ot_finance_summary", input);
      expect(r.ok, JSON.stringify(input)).toBe(true);
      if (!r.ok) continue;
      const out = r.output as { result: { profitLabel: string }; results: Array<{ url: string }> };
      const data = await direct("finance_summary", input);
      expect(out.result).toEqual(data);
      expect(PROFIT_LABELS).toContain(out.result.profitLabel);
      expect(out.results[0]!.url).toMatch(/^app:\/\/app\/finance\/pnl\?/);
      nulls.push(...nullPaths(out.result));
    }
  }, 120_000);

  it("ot_finance_order (several demo orders; an order without finance → not_found)", async () => {
    let checked = 0;
    for (const n of ["1001", "1002", "1003", "1004", "1005", "1006", "1007", "1008"]) {
      const r = await tool("ot_finance_order", { orderNumber: n });
      const d = await runFinanceCommand(env.ctx(OWNER), "finance_order", { orderNumber: n }, { via: "assistant" });
      if (d.status !== "ok") {
        expect(r.ok ? "ok" : r.code, n).toBe("not_found");
        continue;
      }
      expect(r.ok, n).toBe(true);
      if (!r.ok) continue;
      const out = r.output as { result: Record<string, unknown>; results: Array<{ url: string }> };
      expect(out.result).toEqual(d.data);
      expect(out.result).toHaveProperty("state");
      expect(out.result).toHaveProperty("profitState");
      expect(out.result).toHaveProperty("profitKind");
      expect(out.results).toEqual([{ url: expect.stringMatching(/^app:\/\/app\/orders\/[0-9a-f-]{36}$/) }]);
      nulls.push(...nullPaths(out.result));
      checked++;
    }
    expect(checked).toBeGreaterThan(0);
  }, 120_000);

  it("ot_finance_breakdown: top_products / top_countries / partners / shipping equal the finance commands", async () => {
    const map = [
      ["top_products", "finance_top", { dimension: "products", period: "thisYear" }],
      ["top_countries", "finance_top", { dimension: "countries", period: "thisYear" }],
      ["partners", "finance_partners", { period: "thisYear" }],
      ["shipping", "finance_shipping", { period: "thisYear" }],
    ] as const;
    for (const [dimension, command, cmdInput] of map) {
      const r = await tool("ot_finance_breakdown", { dimension, period: "thisYear" });
      expect(r.ok, dimension).toBe(true);
      if (!r.ok) continue;
      const out = r.output as { dimension: string; result: Record<string, unknown> };
      const data = (await direct(command, cmdInput)) as Record<string, unknown>;
      // Єдині перетворення — текстова назва товару ≤ 80 символів (числа без змін); партнери — total/truncated + обрізання.
      const partners = (data.partners as unknown[] | undefined) ?? [];
      const expected =
        command === "finance_top"
          ? { ...data, rows: (data.rows as Array<Record<string, unknown>>).map((x) => ({ ...x, label: clipOptional(x.label as string | null) })) }
          : command === "finance_partners"
            ? { ...data, total: partners.length, truncated: partners.length > RESPONSE_LIST_LIMITS.financePartners, partners: partners.slice(0, RESPONSE_LIST_LIMITS.financePartners) }
            : data;
      expect(out.dimension).toBe(dimension);
      expect(out.result).toEqual(expected);
      nulls.push(...nullPaths(out.result));
    }
  }, 120_000);

  it("ot_finance_breakdown production = ProductionStats.costs (no arithmetic)", async () => {
    const r = await tool("ot_finance_breakdown", { dimension: "production", productionPeriod: "365" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const out = r.output as { result: Record<string, unknown> };
    const stats = await loadProductionStats(env.handle.db, { today: kyivDate(new Date()), period: "365", actor: OWNER });
    expect(out.result).toEqual({
      kind: "production_costs",
      periodDays: "365",
      period: { from: stats.period.from, to: stats.period.to },
      produced: stats.totals.produced,
      good: stats.totals.good,
      defective: stats.totals.defective,
      totals: stats.costs!.totals,
      unitsWithoutCost: stats.costs!.unitsWithoutCost,
    });
  }, 120_000);

  it("ot_finance_attention = finance_attention", async () => {
    const r = await tool("ot_finance_attention", {});
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect((r.output as { result: unknown }).result).toEqual(await direct("finance_attention", {}));
  }, 120_000);

  it("missing values stay null somewhere in the demo (the equality checks above are not vacuous)", () => {
    expect(nulls.length).toBeGreaterThan(0);
  });
});

describe("finance access through the command layer", () => {
  it("staff and forged staff get owner_only and never reach the finance service (no finance audit in their name)", async () => {
    for (const actor of [STAFF, FORGED]) {
      for (const [name, input] of [
        ["ot_finance_summary", { period: "thisMonth" }],
        ["ot_finance_order", { orderNumber: "1001" }],
        ["ot_finance_breakdown", { dimension: "production" }],
        ["ot_finance_attention", {}],
      ] as const) {
        const r = await tool(name, input, actor);
        expect(r.ok ? "ok" : r.code, `${actor.id} ${name}`).toBe("owner_only");
      }
      const rows = await env.handle.db.select().from(auditLog).where(and(eq(auditLog.actorId, actor.id), like(auditLog.action, "finance.%")));
      expect(rows, actor.id).toEqual([]);
    }
  });

  it("audit rows of command-layer finance calls carry via = channel (sidekick / telegram), never assistant", async () => {
    expect([financeVia("sidekick"), financeVia("telegram"), financeVia("whatsapp")]).toEqual(["sidekick", "telegram", "command"]);
    const calls = [
      ["ot_finance_attention", {}, "finance_attention"],
      ["ot_finance_summary", { period: "thisMonth" }, "finance_summary"],
      ["ot_finance_breakdown", { dimension: "partners", period: "thisYear" }, "finance_partners"],
    ] as const;
    for (const channel of ["sidekick", "telegram"] as const) {
      for (const [name, input, command] of calls) {
        const [last] = await env.handle.db.select({ id: max(auditLog.id) }).from(auditLog);
        const r = await executeCommand(env.ctx(OWNER), { channel, name, input });
        expect(r.ok, `${channel} ${name}`).toBe(true);
        const rows = await env.handle.db
          .select({ action: auditLog.action, details: auditLog.details })
          .from(auditLog)
          .where(and(gt(auditLog.id, last?.id ?? 0), like(auditLog.action, "finance.command_%")));
        expect(rows, `${channel} ${name}`).toEqual([{ action: "finance.command_executed", details: { command, via: channel } }]);
      }
    }
  }, 120_000);

  it("partners: total and truncated sit next to the list (cut to the response limit, never silently)", async () => {
    const r = await tool("ot_finance_breakdown", { dimension: "partners", period: "thisYear" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const res = (r.output as { result: { total: number; truncated: boolean; partners: unknown[] } }).result;
    expect(res.partners.length).toBeLessThanOrEqual(RESPONSE_LIST_LIMITS.financePartners);
    expect(res.total).toBeGreaterThanOrEqual(res.partners.length);
    expect(res.truncated).toBe(res.total > res.partners.length);
    // Проєкція на довгому списку (демо має менше за межу партнерів): 45 → 30 рядків, total 45, truncated true; числа без змін.
    const row = (i: number) => ({ code: `P${i}`, orders: i, finalOrders: i, profitFact: `${i}.00`, margin: null, unconvertedOrders: 0 });
    const base = { kind: "finance_partners" as const, period: { from: "2026-01-01", to: "2026-12-31" }, currency: "UAH" };
    const long = capPartners({ ...base, partners: Array.from({ length: 45 }, (_, i) => row(i)) });
    expect(long).toEqual({ ...base, total: 45, truncated: true, partners: Array.from({ length: RESPONSE_LIST_LIMITS.financePartners }, (_, i) => row(i)) });
    const exact = capPartners({ ...base, partners: Array.from({ length: RESPONSE_LIST_LIMITS.financePartners }, (_, i) => row(i)) });
    expect([exact.total, exact.truncated, exact.partners.length]).toEqual([RESPONSE_LIST_LIMITS.financePartners, false, RESPONSE_LIST_LIMITS.financePartners]);
    expect(capPartners({ ...base, partners: [] })).toEqual({ ...base, total: 0, truncated: false, partners: [] });
  }, 120_000);

  it("owner's finance calls are audited by the finance runner (no amounts in the audit details)", async () => {
    const rows = await env.handle.db.select().from(auditLog).where(and(eq(auditLog.actorId, OWNER.id), eq(auditLog.action, "finance.command_executed")));
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(JSON.stringify(r.details)).not.toMatch(/\d+\.\d{2}/);
  });
});
