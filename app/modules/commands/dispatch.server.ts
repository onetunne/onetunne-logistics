/**
 * Етап 7 (S7-1): виконавець командного шару — `executeCommand(ctx, { channel, name, input })` (docs/stage7-design.md
 * §5.0). Спільний для всіх каналів: Sidekick (етап 7, маршрут S7-2), Telegram/WhatsApp (наступні етапи).
 *
 * Порядок (кожен крок — на сервері, від імені ctx.actor):
 * 1. Інструмент є в каталозі, канал дозволений, вид `data` і ризик `read` (інструменти дій лише готують форму на
 *    сторінці наміру й на сервері НЕ виконуються) — інакше `unknown_tool`.
 * 2. Доступ: фінанси (`ownerOnly`) — ПЕРШИМ `requireFinance(ctx, "view")` (роль owner + finance.view; працівник і
 *    підроблений працівник із finance.view → `owner_only` 403); `permission: null` — актор має хоча б один дозвіл
 *    (вимкнений працівник — `forbidden`); інакше `can(actor, permission)`.
 * 3. Вхід — суворою zod-схемою каталогу (`invalid_input`; у відповіді лише шляхи полів, без значень).
 * 4. Виконання — лише запити читання (queries/*) поверх наявних сервісів (runAssistantTool-семантика, queryProblems,
 *    runWarehouseCommand — ЛИШЕ команди читання, runFinanceCommand — ЛИШЕ читання, listPackingQueue …). Жодного
 *    `confirmed: true`, жодного запису, крім рядка журналу.
 * 5. Вихід — суворою схемою каталогу (зайве поле = помилка програміста → `error`, лог лише коду) + захисна перевірка
 *    ключів персональних даних (§8).
 * 6. Розмір JSON ≤ SIDEKICK_BUDGETS.responseMaxChars: вкорочуються лише списки з ознакою `truncated` / приклади;
 *    інакше `too_large`.
 * 7. Рядок command_journal на КОЖЕН результат (за замовчуванням; маршрут може вимкнути й писати сам).
 *
 * Помилки — коди TOOL_ERROR_CODES без тексту SQL, параметрів чи даних покупця (`toolErrorBody`).
 */
import { z } from "zod";
import { can, ForbiddenError } from "~/domain/permissions";
import { DomainError } from "~/lib/errors";
import { logger } from "~/lib/logger.server";
import { canFinance, requireFinance } from "~/modules/finance/core/access.server";
import type { ServiceContext } from "~/server/types";
import { commandToolByName, type AnyCommandTool, type CommandToolName, type ToolOutput, type ToolParsedInput } from "./catalog";
import { inputSha256 as hashInput, journalOutcomeFor, writeCommandJournal } from "./journal.server";
import { SIDEKICK_BUDGETS } from "./limits";
import { fitToBudget, piiKeyViolations } from "./projections/budget";
import { loadBulkCandidates } from "./queries/bulk-candidates.server";
import { runFinanceBreakdown, runFinanceTool } from "./queries/finance.server";
import { loadFormLink } from "./queries/form-links.server";
import { searchHelp } from "./queries/help.server";
import { loadOperationStatus } from "./queries/operation-status.server";
import { loadOrderStatus } from "./queries/order-status.server";
import { findOrdersForCommand } from "./queries/orders.server";
import { loadPackingQueueSummary } from "./queries/packing.server";
import { loadProblemsSummary } from "./queries/problems.server";
import { loadShipmentsOverview } from "./queries/shipments.server";
import { loadProductionStatus, loadRestockRecommendations, loadStock } from "./queries/warehouse.server";
import { CommandToolError } from "./queries/errors";
import type { CommandChannel, ToolErrorCode } from "./types";

// ---------------------------------------------------------------------------------------------------------------
// Обробники інструментів даних (лише читання)
// ---------------------------------------------------------------------------------------------------------------

/** Інструменти даних каталогу (kind "data"); рівність із DATA_TOOLS перевіряє тест. */
export const DATA_TOOL_NAMES = [
  "ot_orders_find",
  "ot_order_status",
  "ot_problems_summary",
  "ot_bulk_candidates",
  "ot_shipments_overview",
  "ot_operation_status",
  "ot_packing_queue",
  "ot_stock",
  "ot_production_status",
  "ot_restock_recommendations",
  "ot_form_link",
  "ot_finance_summary",
  "ot_finance_order",
  "ot_finance_breakdown",
  "ot_finance_attention",
  "ot_help",
] as const satisfies readonly CommandToolName[];
export type DataToolName = (typeof DATA_TOOL_NAMES)[number];

/** Відомості про виклик для обробника (канал — напр. `via` аудиту фінансових команд). */
export interface HandlerCall {
  channel: CommandChannel;
}

type Handler<N extends DataToolName> = (ctx: ServiceContext, input: ToolParsedInput<N>, call: HandlerCall) => Promise<ToolOutput<N>>;

const HANDLERS: { readonly [N in DataToolName]: Handler<N> } = {
  ot_orders_find: findOrdersForCommand,
  ot_order_status: loadOrderStatus,
  ot_problems_summary: loadProblemsSummary,
  ot_bulk_candidates: loadBulkCandidates,
  ot_shipments_overview: loadShipmentsOverview,
  ot_operation_status: loadOperationStatus,
  ot_packing_queue: loadPackingQueueSummary,
  ot_stock: loadStock,
  ot_production_status: loadProductionStatus,
  ot_restock_recommendations: loadRestockRecommendations,
  ot_form_link: loadFormLink,
  ot_finance_summary: (ctx, input, call) => runFinanceTool(ctx, "ot_finance_summary", input, call.channel),
  ot_finance_order: (ctx, input, call) => runFinanceTool(ctx, "ot_finance_order", input, call.channel),
  ot_finance_breakdown: (ctx, input, call) => runFinanceBreakdown(ctx, input, call.channel),
  ot_finance_attention: (ctx, input, call) => runFinanceTool(ctx, "ot_finance_attention", input, call.channel),
  ot_help: searchHelp,
};

function isDataToolName(name: string): name is DataToolName {
  return (DATA_TOOL_NAMES as readonly string[]).includes(name);
}

// ---------------------------------------------------------------------------------------------------------------
// Контракт
// ---------------------------------------------------------------------------------------------------------------

export interface ExecuteCommandRequest {
  channel: CommandChannel;
  /** Назва з запиту (точний збіг із каталогом; не нормалізується). */
  name: string;
  /** Розібраний JSON входу; undefined — тіла не було. */
  input: unknown;
}

export interface ExecuteCommandOptions {
  /** Мітка часу приходу запиту (Date.now()) — для duration_ms журналу; типово — початок виклику. */
  startedAt?: number;
  /** false — рядок журналу пише викликач сам (напр. маршрут, якому потрібна інша довжина тіла). Типово true. */
  journal?: boolean;
  /** Готовий відбиток входу (маршрут: SHA-256 сирого тіла, якщо воно не JSON). Типово — SHA-256 канонічного input. */
  inputSha256?: string | null;
}

interface ResultBase {
  /** Назва з каталогу або null (невідома). */
  tool: CommandToolName | null;
  durationMs: number;
  /** Довжина тіла відповіді (JSON виходу або toolErrorBody). */
  responseChars: number;
  operationId: string | null;
  /** Чи записано рядок журналу (false — вимкнено опцією або збій запису, див. лог). */
  journaled: boolean;
}

interface OkFields {
  ok: true;
  output: unknown;
  chars: number;
  httpStatus: 200;
  trimmed: boolean;
  responseChars: number;
}
interface FailFields {
  ok: false;
  code: ToolErrorCode;
  httpStatus: number;
  issuePaths?: string[];
  responseChars: number;
}

export type ExecuteCommandResult = (ResultBase & OkFields) | (ResultBase & FailFields);

/**
 * HTTP-статус коду помилки (docs/stage7-design.md §4.1): too_large тут — відповідь понад бюджет (500); тіло запиту
 * понад 8 КБ маршрут повертає сам як 413. unauthenticated — порожній sessionToken.sub (403); 401 від authenticate.admin
 * маршрут передає як є.
 */
export const TOOL_ERROR_HTTP_STATUS: Readonly<Record<ToolErrorCode, number>> = {
  invalid_input: 400,
  forbidden: 403,
  owner_only: 403,
  not_found: 404,
  unknown_tool: 404,
  too_large: 500,
  origin_denied: 403,
  unauthenticated: 403,
  method_not_allowed: 405,
  unavailable: 503,
  error: 500,
};

const ERROR_MESSAGES: Readonly<Record<ToolErrorCode, string>> = {
  invalid_input: "Invalid input.",
  forbidden: "You do not have permission for this.",
  owner_only: "Only the shop owner can see finance data.",
  not_found: "Not found.",
  unknown_tool: "Unknown tool.",
  too_large: "The answer is too large; open the app link instead.",
  origin_denied: "Origin not allowed.",
  unauthenticated: "Not authenticated.",
  method_not_allowed: "Method not allowed.",
  unavailable: "Service unavailable.",
  error: "Something went wrong. Please try again later.",
};

/** Тіло відповіді з помилкою `{ error: { code, message } }` — короткий англійський текст без деталей (toolErrorSchema). */
export function toolErrorBody(code: ToolErrorCode, issuePaths: readonly string[] = []): { error: { code: ToolErrorCode; message: string } } {
  let message = ERROR_MESSAGES[code];
  if (code === "invalid_input" && issuePaths.length > 0) {
    // Лише шляхи полів схеми (ключі каталогу), ніколи не значення.
    const fields = issuePaths.filter((p) => /^[A-Za-z0-9_.[\]]{1,64}$/.test(p)).slice(0, 5).join(", ");
    if (fields) message = `Invalid input: ${fields}.`.slice(0, 200);
  }
  return { error: { code, message } };
}

// ---------------------------------------------------------------------------------------------------------------
// Перевірки
// ---------------------------------------------------------------------------------------------------------------

/** Крок 1: інструмент, доступний для виконання на сервері в цьому каналі (лише дані, лише читання). */
export function executableTool(channel: CommandChannel, name: string): AnyCommandTool | null {
  const tool = commandToolByName(name);
  if (!tool) return null;
  if (!(tool.channels as readonly CommandChannel[]).includes(channel)) return null;
  // Інструменти дій (stage) — лише клієнтські на сторінці наміру; записувальних інструментів у каталозі немає, а якщо
  // з'являться — серверний виконавець їх не запускає (D11: записи лише кнопкою людини на нашій сторінці).
  if (tool.kind !== "data" || tool.risk !== "read") return null;
  if (!isDataToolName(tool.name)) return null;
  return tool;
}

/** Крок 2: доступ. null — дозволено; інакше код відмови. Фінанси — requireFinance ПЕРШИМ. */
export function accessRefusal(ctx: Pick<ServiceContext, "actor">, tool: Pick<AnyCommandTool, "ownerOnly" | "permission">): Extract<ToolErrorCode, "forbidden" | "owner_only"> | null {
  if (tool.ownerOnly) {
    try {
      requireFinance(ctx, "view");
    } catch (e) {
      if (e instanceof ForbiddenError) return "owner_only";
      throw e;
    }
    // Додатково — дозвіл інструмента (для фінансових це finance.view; requireFinance його вже перевірив).
    if (tool.permission && !can(ctx.actor, tool.permission)) return "owner_only";
    return null;
  }
  if (tool.permission === null) return ctx.actor.permissions.size > 0 ? null : "forbidden";
  // Захист: дозвіл лише власника (фінанси) у не-ownerOnly інструменті — так само лише для власника.
  if (tool.permission === "finance.view" || tool.permission === "finance.manage") return canFinance(ctx.actor, "view") ? null : "owner_only";
  return can(ctx.actor, tool.permission) ? null : "forbidden";
}

/** Помилка обробника → код (без тексту). */
function errorCodeOf(e: unknown): ToolErrorCode {
  if (e instanceof CommandToolError) return e.code;
  if (e instanceof ForbiddenError) return "forbidden";
  if (e instanceof DomainError) {
    if (e.status === 404) return "not_found";
    if (e.status === 403) return "forbidden";
    if (e.status === 400 || e.status === 422) return "invalid_input";
    return "error";
  }
  return "error";
}

const issuePathsOf = (e: z.ZodError) => [...new Set(e.issues.map((i) => i.path.map(String).join(".") || "_"))].slice(0, 20);

// ---------------------------------------------------------------------------------------------------------------
// Виконавець
// ---------------------------------------------------------------------------------------------------------------

export async function executeCommand(ctx: ServiceContext, req: ExecuteCommandRequest, opts: ExecuteCommandOptions = {}): Promise<ExecuteCommandResult> {
  const startedAt = opts.startedAt ?? Date.now();
  const sha = opts.inputSha256 !== undefined ? opts.inputSha256 : hashInput(req.input);
  const tool = executableTool(req.channel, req.name);

  const finish = async (r: (OkFields | FailFields) & { operationId?: string | null }): Promise<ExecuteCommandResult> => {
    const durationMs = Math.max(0, Date.now() - startedAt);
    const operationId = r.operationId ?? null;
    let journaled = false;
    if (opts.journal !== false) {
      journaled = await writeCommandJournal(ctx.db, {
        channel: req.channel,
        tool: tool?.name ?? null,
        actor: ctx.actor,
        outcome: journalOutcomeFor(r.ok ? "ok" : r.code),
        durationMs,
        responseChars: r.responseChars,
        inputSha256: sha,
        operationId,
      });
    }
    return { ...r, tool: tool?.name ?? null, durationMs, operationId, journaled } as ExecuteCommandResult;
  };
  const fail = (code: ToolErrorCode, issuePaths?: string[]) =>
    finish({
      ok: false,
      code,
      httpStatus: TOOL_ERROR_HTTP_STATUS[code],
      responseChars: JSON.stringify(toolErrorBody(code, issuePaths)).length,
      ...(issuePaths ? { issuePaths } : {}),
    });

  // 1) Інструмент.
  if (!tool) return fail("unknown_tool");
  // 2) Доступ (фінанси — requireFinance першим).
  const refusal = accessRefusal(ctx, tool);
  if (refusal) return fail(refusal);
  // 3) Вхід.
  const parsed = tool.input.safeParse(req.input ?? {});
  if (!parsed.success) return fail("invalid_input", issuePathsOf(parsed.error));
  // 4) Виконання (лише читання).
  let raw: unknown;
  try {
    const handler = HANDLERS[tool.name as DataToolName] as unknown as (c: ServiceContext, i: unknown, call: HandlerCall) => Promise<unknown>;
    raw = await handler(ctx, parsed.data, { channel: req.channel });
  } catch (e) {
    const code = errorCodeOf(e);
    if (code === "error") logger.error("commands.tool_failed", { tool: tool.name, kind: e instanceof Error ? e.name : typeof e, code: e instanceof DomainError ? e.code : null });
    return fail(code);
  }
  // 5) Вихід — суворо за схемою + захисна перевірка ключів персональних даних.
  const out = tool.output.safeParse(raw);
  if (!out.success) {
    logger.error("commands.output_invalid", { tool: tool.name, paths: issuePathsOf(out.error).join(",") });
    return fail("error");
  }
  const pii = piiKeyViolations(out.data);
  if (pii.length > 0) {
    logger.error("commands.output_pii_key", { tool: tool.name, count: pii.length });
    return fail("error");
  }
  // 6) Межа розміру.
  const fit = fitToBudget(out.data, SIDEKICK_BUDGETS.responseMaxChars);
  if (!fit) return fail("too_large");
  const operationId = tool.name === "ot_operation_status" ? operationIdOf(fit.output) : null;
  return finish({ ok: true, output: fit.output, chars: fit.chars, httpStatus: 200, trimmed: fit.trimmed, responseChars: fit.chars, operationId });
}

function operationIdOf(output: unknown): string | null {
  const op = (output as { operation?: { operationId?: unknown } | null } | null)?.operation;
  return op && typeof op.operationId === "string" ? op.operationId : null;
}
