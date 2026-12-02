/**
 * Етап 7 (S7-4): підготовчі інструменти Sidekick на сторінках намірів — `shopify.tools.register` (Tools API) для двох
 * інструментів дій каталогу: `ot_bulk_stage_filter` (сторінка /bulk/:kind) і `ot_shipment_stage_action` (сторінка
 * /sidekick/shipment/:id). docs/stage7-design.md §5.1 №17–18, §10 п. 1.
 *
 * Обробники ЛИШЕ готують стан сторінки на клієнті: фільтр — переходом GET на ТОЙ САМИЙ шлях із новим рядком запиту
 * (replace), дія відправлення — підсвіченням наявної кнопки. НІКОЛИ: fetch/POST, надсилання форм, клік по кнопці
 * підтвердження, зміна шляху сторінки (тест: tests/stage7/client/staging-tools.test.ts). Підтверджує людина.
 *
 * Вхід і вихід перевіряються суворими схемами каталогу (modules/commands/catalog.ts): зайве поле у відповіді —
 * помилка, тож обробник не може повернути Sidekick нічого понад контракт.
 */
import { useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router";
import type { Permission } from "~/domain/permissions";
import { appBridgeReady, getTools, type ToolHandlerLike, type ToolsApiLike } from "~/lib/app-bridge.client";
import {
  BULK_FILTER_QUERY_KEYS,
  bulkFilterFromQuery,
  bulkFilterSchema,
  bulkFilterToQuery,
  commandToolByName,
  normalizeOrderNumber,
  orderNumberInput,
  type BulkFilter,
  type SHIPMENT_STAGE_ACTIONS,
  type ToolOutput,
  type ToolParsedInput,
} from "~/modules/commands/catalog";
import { BULK_MAX_EXCLUDED } from "~/modules/commands/limits";
import type { BulkPageKind } from "~/modules/commands/types";

/** Інструменти дій каталогу (kind "action", ризик "stage"). */
export const STAGING_TOOL_NAMES = ["ot_bulk_stage_filter", "ot_shipment_stage_action"] as const;
export type StagingToolName = (typeof STAGING_TOOL_NAMES)[number];

export type StagingHandler<N extends StagingToolName> = (input: ToolParsedInput<N>) => ToolOutput<N> | Promise<ToolOutput<N>>;
export type StagingHandlers = { [N in StagingToolName]?: StagingHandler<N> };

/** Помилки обробника для Sidekick — лише коди (без тексту введення). */
export const STAGING_ERRORS = { invalidInput: "invalid_input", failed: "staging_failed" } as const;

/**
 * Обгортка обробника: вхід — суворою схемою каталогу (помилка → invalid_input), вихід — суворою схемою (зайве поле чи
 * помилка обробника → staging_failed). Нічого не надсилає сама.
 */
export function wrapStagingHandler<N extends StagingToolName>(name: N, getHandler: () => StagingHandler<N> | undefined): ToolHandlerLike {
  const tool = commandToolByName(name);
  if (!tool || tool.kind !== "action") throw new Error(`not a staging tool: ${name}`);
  return async (raw) => {
    const parsed = tool.input.safeParse(raw);
    if (!parsed.success) throw new Error(STAGING_ERRORS.invalidInput);
    const handler = getHandler();
    if (!handler) throw new Error(STAGING_ERRORS.failed);
    let result: unknown;
    try {
      result = await handler(parsed.data as ToolParsedInput<N>);
    } catch {
      throw new Error(STAGING_ERRORS.failed);
    }
    const out = tool.output.safeParse(result);
    if (!out.success) throw new Error(STAGING_ERRORS.failed);
    return out.data as Record<string, unknown>;
  };
}

/**
 * Реєстрація обробників у `shopify.tools` → функція скасування (викликає повернуту App Bridge функцію або
 * `tools.unregister(name)`). Лише назви інструментів дій каталогу.
 */
export function registerStagingTools(
  tools: ToolsApiLike,
  names: readonly StagingToolName[],
  getHandler: <N extends StagingToolName>(name: N) => StagingHandler<N> | undefined,
): () => void {
  const offs: Array<() => void> = [];
  for (const name of names) {
    if (!(STAGING_TOOL_NAMES as readonly string[]).includes(name)) continue;
    const off = tools.register(
      name,
      wrapStagingHandler(name, () => getHandler(name)),
    );
    offs.push(typeof off === "function" ? off : () => tools.unregister?.(name));
  }
  return () => {
    for (const off of offs.splice(0)) {
      try {
        off();
      } catch {
        // Сторінку закрито — App Bridge уже прибрав інструмент.
      }
    }
  };
}

/**
 * Реєструє підготовчі інструменти, поки сторінка відкрита (скасування — при закритті сторінки). Обробники читаються з
 * поточного рендера (ref), повторна реєстрація — лише коли змінюється набір інструментів.
 */
export function useStagingTools(handlers: StagingHandlers): void {
  const ref = useRef(handlers);
  ref.current = handlers;
  const names = STAGING_TOOL_NAMES.filter((n) => Boolean(handlers[n])).join(",");
  useEffect(() => {
    if (!names) return;
    let cancelled = false;
    let cleanup: (() => void) | null = null;
    void appBridgeReady().then(() => {
      if (cancelled) return;
      const tools = getTools();
      if (!tools) return;
      cleanup = registerStagingTools(tools, names.split(",") as StagingToolName[], (n) => ref.current[n] as never);
    });
    return () => {
      cancelled = true;
      cleanup?.();
      cleanup = null;
    };
  }, [names]);
}

// ---------------------------------------------------------------------------------------------------------------
// ot_bulk_stage_filter — сторінка /bulk/:kind
// ---------------------------------------------------------------------------------------------------------------

/** Ключ виключених номерів на сторінці /bulk/:kind (`?exclude=1850,1851`, pages/bulk-operation.tsx). */
export const BULK_EXCLUDE_QUERY_KEY = "exclude";
const FILTER_KEYS = Object.keys(BULK_FILTER_QUERY_KEYS) as Array<keyof BulkFilter>;

export interface BulkStageContext {
  /** Вид сторінки (null — інструмент викликано не на сторінці масової операції). */
  kind: BulkPageKind | null;
  /** Поточний рядок запиту сторінки (location.search). */
  search: string;
  /** Операцію вже підтверджено (сторінка показує прогрес) — фільтр не змінюється. */
  operationStarted: boolean;
  /** Готових на поточному перегляді (якщо відомо). */
  readyCount: number | null;
}

function excludedFrom(params: URLSearchParams): string[] {
  const out: string[] = [];
  for (const part of (params.get(BULK_EXCLUDE_QUERY_KEY) ?? "").split(",")) {
    const parsed = orderNumberInput.safeParse(part);
    if (parsed.success) {
      const n = normalizeOrderNumber(parsed.data);
      if (!out.includes(n)) out.push(n);
    }
  }
  return out;
}

/**
 * Чиста підготовка фільтра: новий рядок запиту для ТОГО САМОГО шляху (null — нічого не змінювати) і відповідь
 * інструмента. `clear` — скинути фільтр і виключення перед застосуванням полів; виключення додаються до наявних
 * (≤ BULK_MAX_EXCLUDED). Інші параметри сторінки (intent, docs) зберігаються. Недійсний результат або недійсний поточний
 * фільтр без `clear` — invalid_for_kind.
 */
export function stageBulkFilter(
  input: ToolParsedInput<"ot_bulk_stage_filter">,
  ctx: BulkStageContext,
): { output: ToolOutput<"ot_bulk_stage_filter">; search: string | null } {
  const reply = (outcome: ToolOutput<"ot_bulk_stage_filter">["outcome"], staged = false) => ({
    staged,
    outcome,
    kind: ctx.kind,
    readyCount: staged ? null : ctx.readyCount,
  });
  if (!ctx.kind) return { output: { staged: false, outcome: "not_on_page", kind: null, readyCount: null }, search: null };
  if (ctx.operationStarted) return { output: reply("operation_started"), search: null };

  const params = new URLSearchParams(ctx.search.startsWith("?") ? ctx.search.slice(1) : ctx.search);
  const current = bulkFilterFromQuery(params);
  // Недійсний поточний фільтр не «розширюється» мовчки до всіх замовлень — лише явним clear.
  if (!current.ok && !input.clear) return { output: reply("invalid_for_kind"), search: null };
  const base: Record<string, unknown> = input.clear || !current.ok ? {} : { ...current.filter };
  for (const key of FILTER_KEYS) {
    const value = input[key];
    if (value !== undefined) base[key] = value;
  }
  const merged = bulkFilterSchema.safeParse(base);
  if (!merged.success) return { output: reply("invalid_for_kind"), search: null };

  const exclude = input.clear ? [] : excludedFrom(params);
  for (const n of input.excludeOrderNumbers ?? []) {
    const normalized = normalizeOrderNumber(n);
    if (!exclude.includes(normalized)) exclude.push(normalized);
  }
  if (exclude.length > BULK_MAX_EXCLUDED) return { output: reply("invalid_for_kind"), search: null };

  const next = new URLSearchParams();
  const own = new Set<string>([...Object.values(BULK_FILTER_QUERY_KEYS), BULK_EXCLUDE_QUERY_KEY, "operation"]);
  for (const [k, v] of params) if (!own.has(k)) next.append(k, v);
  for (const [k, v] of new URLSearchParams(bulkFilterToQuery(merged.data))) next.append(k, v);
  if (exclude.length > 0) next.set(BULK_EXCLUDE_QUERY_KEY, exclude.map((n) => n.replace(/^#/, "")).join(","));
  const query = next.toString().replace(/%2C/gi, ",");
  return { output: reply("staged", true), search: query ? `?${query}` : "" };
}

export interface BulkStageFilterOptions {
  kind: BulkPageKind | null;
  operationStarted: boolean;
  readyCount: number | null;
}

/**
 * Інструмент `ot_bulk_stage_filter` для сторінки масової операції: перехід GET на той самий шлях із новим фільтром
 * (replace, без прокрутки) — далі сторінка сама показує новий перегляд, підтверджує людина.
 */
export function useBulkStageFilterTool(opts: BulkStageFilterOptions): void {
  const location = useLocation();
  const navigate = useNavigate();
  const state = useRef({ ...opts, pathname: location.pathname, search: location.search, navigate });
  state.current = { ...opts, pathname: location.pathname, search: location.search, navigate };
  useStagingTools({
    ot_bulk_stage_filter: (input) => {
      const s = state.current;
      const { output, search } = stageBulkFilter(input, s);
      if (search !== null) void s.navigate({ pathname: s.pathname, search }, { replace: true, preventScrollReset: true });
      return output;
    },
  });
}

// ---------------------------------------------------------------------------------------------------------------
// ot_shipment_stage_action — сторінка /sidekick/shipment/:shipmentId
// ---------------------------------------------------------------------------------------------------------------

export type ShipmentStageAction = (typeof SHIPMENT_STAGE_ACTIONS)[number];

/**
 * Дія → наявна форма картки замовлення (поле intent дії pages/order-detail.tsx) і дозволи, які перевіряє сервер.
 * Кнопку показує сам компонент картки за власними умовами — підготовчий інструмент їх не дублює, лише шукає кнопку.
 */
export const SHIPMENT_STAGE_TARGETS: Readonly<Record<ShipmentStageAction, { intent: string; permissions: readonly Permission[] }>> = {
  cancel: { intent: "cancelWaybill", permissions: ["waybills.manage"] },
  reissue: { intent: "reissueWaybill", permissions: ["waybills.manage", "waybills.create"] },
  reconcile: { intent: "reconcile", permissions: ["waybills.create"] },
  refresh_tracking: { intent: "refreshTracking", permissions: ["waybills.create"] },
};

export interface ShipmentStageContext {
  onPage: boolean;
  can: (permission: Permission) => boolean;
  /** Чи є на сторінці кнопка цієї дії (умови показу — компонента картки). */
  available: (action: ShipmentStageAction) => boolean;
}

/** Чиста перевірка: not_on_page / forbidden / not_available / staged. Нічого не натискає. */
export function stageShipmentAction(input: ToolParsedInput<"ot_shipment_stage_action">, ctx: ShipmentStageContext): ToolOutput<"ot_shipment_stage_action"> {
  const { action } = input;
  if (!ctx.onPage) return { staged: false, outcome: "not_on_page", action };
  if (!SHIPMENT_STAGE_TARGETS[action].permissions.every((p) => ctx.can(p))) return { staged: false, outcome: "forbidden", action };
  if (!ctx.available(action)) return { staged: false, outcome: "not_available", action };
  return { staged: true, outcome: "staged", action };
}

export interface ShipmentStageActionOptions {
  can: (permission: Permission) => boolean;
  available: (action: ShipmentStageAction) => boolean;
  /** Сторінка підсвічує кнопку дії (людина натискає сама). */
  onStage: (action: ShipmentStageAction) => void;
}

/** Інструмент `ot_shipment_stage_action` для сторінки відправлення. */
export function useShipmentStageActionTool(opts: ShipmentStageActionOptions): void {
  const state = useRef(opts);
  state.current = opts;
  useStagingTools({
    ot_shipment_stage_action: (input) => {
      const s = state.current;
      const out = stageShipmentAction(input, { onPage: true, can: s.can, available: s.available });
      if (out.staged) s.onStage(input.action);
      return out;
    },
  });
}
