/**
 * Етап 7 (S7-1): фінансові інструменти — ЛИШЕ власник (D1, docs/stage7-design.md §11).
 *
 * Кожна функція ПЕРШИМ рядком — requireFinance(ctx, "view") (диспетчер перевіряє це ще раніше), далі — наявна
 * фінансова команда runFinanceCommand (той самий сервіс, що бот і асистент; аудит `finance.command_*` без сум з
 * via = канал командного шару: "sidekick" для Sidekick, "telegram" для Telegram). Числа передаються БЕЗ ЗМІН у полі
 * `result` (той самий об'єкт, що `runFinanceCommand(...).data`): стан, profitLabel (profitLabelFor), період, валюта; null
 * лишається null; жодної арифметики. Єдині перетворення — назва товару в finance_top (`label`) обрізається до 80
 * символів (текст, не число), а список партнерів — до RESPONSE_LIST_LIMITS.financePartners з `total` (скільки рядків
 * повернула команда) і `truncated`.
 * `production` — проєкція ProductionStats.costs (loadProductionStats з actor: собівартість лише canFinance) без
 * обчислень. Кожна відповідь має посилання на сторінку з тими самими числами.
 *
 * F8: модуль не імпортує INTERNAL_POSTING_FUNCTIONS / внутрішні модулі фінансів (тест-сканер tests/stage7/commands).
 */
import { eq } from "drizzle-orm";
import { orders } from "~/db/schema";
import { requireFinance } from "~/modules/finance/core/access.server";
import { runFinanceCommand, type FinanceCommandName, type RunFinanceCommandOptions } from "~/modules/finance-reports/commands.server";
import { kyivDate } from "~/modules/production/calc";
import { loadProductionStats } from "~/modules/production/stats.server";
import type { ServiceContext } from "~/server/types";
import type { ToolOutput, ToolParsedInput } from "../catalog";
import type { CommandChannel } from "../types";
import { RESPONSE_LIST_LIMITS as L } from "../limits";
import { appLink, pathWithQuery } from "../projections/links";
import { clipOptional } from "../projections/text";
import { CommandToolError } from "./errors";

type SimpleFinanceTool = "ot_finance_summary" | "ot_finance_order" | "ot_finance_attention";

const NOT_FOUND = new Set(["financeCommands.error.orderNotFound", "financeCommands.error.noFinance"]);
const INVALID = new Set(["financeCommands.error.currency"]);

/** Канал командного шару → `via` аудиту фінансових команд (`finance.command_*`). */
export function financeVia(channel: CommandChannel): NonNullable<RunFinanceCommandOptions["via"]> {
  if (channel === "sidekick" || channel === "telegram") return channel;
  return "command";
}

/** Виконує фінансову команду (лише читання) і повертає `data` без змін; відмови/помилки → коди інструмента. */
export async function financeCommandData<T>(ctx: ServiceContext, name: FinanceCommandName, input: unknown, channel: CommandChannel): Promise<T> {
  requireFinance(ctx, "view");
  const outcome = await runFinanceCommand(ctx, name, input, { via: financeVia(channel) });
  switch (outcome.status) {
    case "ok":
      if (outcome.risk !== "read") throw new CommandToolError("error");
      return outcome.data as T;
    case "refused":
      throw new CommandToolError(outcome.reason === "forbidden" ? "owner_only" : outcome.reason === "invalid_input" ? "invalid_input" : "error");
    case "error":
      throw new CommandToolError(NOT_FOUND.has(outcome.code) ? "not_found" : INVALID.has(outcome.code) ? "invalid_input" : "error");
    case "confirmation_required":
      // Фінансових команд-змін через командний шар немає (D11): нічого не виконано.
      throw new CommandToolError("error");
  }
}

const pnlLink = (period: { from: string; to: string }, currency: string, compare?: string) =>
  appLink(pathWithQuery("/finance/pnl", { period: "custom", from: period.from, to: period.to, currency, compare: compare && compare !== "none" ? compare : undefined }));

export async function runFinanceTool<N extends SimpleFinanceTool>(ctx: ServiceContext, tool: N, input: ToolParsedInput<N>, channel: CommandChannel): Promise<ToolOutput<N>> {
  requireFinance(ctx, "view");
  switch (tool) {
    case "ot_finance_summary": {
      const i = input as ToolParsedInput<"ot_finance_summary">;
      const result = await financeCommandData<ToolOutput<"ot_finance_summary">["result"]>(ctx, "finance_summary", i, channel);
      return { result, results: [pnlLink(result.period, result.currency, i.compare)] } as ToolOutput<N>;
    }
    case "ot_finance_order": {
      const i = input as ToolParsedInput<"ot_finance_order">;
      const result = await financeCommandData<ToolOutput<"ot_finance_order">["result"]>(ctx, "finance_order", i, channel);
      // Фінансова картка — на картці замовлення (той самий loadOrderFinanceCard, що й команда).
      const [ref] = await ctx.db.select({ id: orders.id }).from(orders).where(eq(orders.orderNumber, result.orderNumber)).limit(1);
      const link = ref ? appLink(`/orders/${ref.id}`) : appLink(pathWithQuery("/finance/orders", { q: result.orderNumber }));
      return { result, results: [link] } as ToolOutput<N>;
    }
    case "ot_finance_attention": {
      const result = await financeCommandData<ToolOutput<"ot_finance_attention">["result"]>(ctx, "finance_attention", {}, channel);
      return { result, results: [appLink("/finance")] } as ToolOutput<N>;
    }
  }
  throw new CommandToolError("error");
}

type Breakdown = ToolOutput<"ot_finance_breakdown">;
type PartnersResult = Extract<Breakdown["result"], { kind: "finance_partners" }>;

/**
 * Список партнерів команди finance_partners → відповідь інструмента: не більше `limit` рядків (у порядку команди), `total`
 * — скільки рядків повернула команда, `truncated` — чи обрізано. Рядки й решта полів — без змін.
 */
export function capPartners(r: Omit<PartnersResult, "total" | "truncated">, limit: number = L.financePartners): PartnersResult {
  const partners = r.partners.slice(0, limit);
  return { ...r, total: r.partners.length, truncated: partners.length < r.partners.length, partners };
}

export async function runFinanceBreakdown(ctx: ServiceContext, input: ToolParsedInput<"ot_finance_breakdown">, channel: CommandChannel): Promise<Breakdown> {
  requireFinance(ctx, "view");
  const period = input.period ?? "thisMonth";
  const currency = input.currency;
  switch (input.dimension) {
    case "top_products":
    case "top_countries": {
      type Top = Extract<Breakdown["result"], { kind: "finance_top" }>;
      const r = await financeCommandData<Top>(ctx, "finance_top", { dimension: input.dimension === "top_products" ? "products" : "countries", period, currency }, channel);
      const result: Top = { ...r, rows: r.rows.map((row) => ({ ...row, label: clipOptional(row.label) })) };
      return {
        dimension: input.dimension,
        result,
        results: [appLink(pathWithQuery("/analytics", { period: "custom", from: r.period.from, to: r.period.to, currency: r.currency }))],
      };
    }
    case "partners": {
      const r = await financeCommandData<Omit<PartnersResult, "total" | "truncated">>(ctx, "finance_partners", { period, currency }, channel);
      return {
        dimension: "partners",
        result: capPartners(r),
        results: [appLink("/finance/partners")],
      };
    }
    case "shipping": {
      type Shipping = Extract<Breakdown["result"], { kind: "finance_shipping" }>;
      const r = await financeCommandData<Shipping>(ctx, "finance_shipping", { period, currency }, channel);
      return {
        dimension: "shipping",
        result: r,
        results: [appLink(pathWithQuery("/finance/shipping", { period: "custom", from: r.period.from, to: r.period.to, currency: r.currency }))],
      };
    }
    case "production": {
      const days = input.productionPeriod ?? "90";
      const stats = await loadProductionStats(ctx.db, { today: kyivDate(ctx.now()), period: days, actor: ctx.actor });
      // Собівартість — лише canFinance (рішення сервісу); власник після requireFinance її завжди отримує.
      if (!stats.costs) throw new CommandToolError("owner_only");
      return {
        dimension: "production",
        result: {
          kind: "production_costs",
          periodDays: days,
          period: { from: stats.period.from, to: stats.period.to },
          produced: stats.totals.produced,
          good: stats.totals.good,
          defective: stats.totals.defective,
          totals: stats.costs.totals.map((t) => ({ currency: t.currency, amount: t.amount, goodUnits: t.goodUnits, perGoodUnit: t.perGoodUnit })),
          unitsWithoutCost: stats.costs.unitsWithoutCost,
        },
        results: [appLink(pathWithQuery("/production", { stats: days }))],
      };
    }
  }
}
