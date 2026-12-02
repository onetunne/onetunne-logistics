/**
 * Етап 7 (S7-2): POST /api/sidekick/tools/:tool — інструменти даних Sidekick (docs/stage7-design.md §4.1, §9, D12).
 *
 * Розширення ot-sidekick-data (ціль admin.app.tools.data) викликає fetch із пісочниці https://extensions.shopifycdn.com;
 * токен сесії Shopify (ID token) у заголовку Authorization додає сам Shopify. Ресурсний маршрут (без компонента) поза
 * макетами /app і /demo: перевірка Origin React Router (CSRF) на ресурсні маршрути не поширюється, тож origin пісочниці
 * не відхиляється нею — список дозволених origin перевіряє server/sidekick-context.server.ts ДО authenticate.admin.
 * Демо-аналога немає (у демо немає Shopify, App Bridge і Sidekick).
 *
 * React Router передає OPTIONS і GET/HEAD у loader, POST/PUT/PATCH/DELETE — в action:
 * - OPTIONS: Origin → authenticate.admin відповідає 204 з CORS;
 * - GET/HEAD/PUT/PATCH/DELETE → 405 (Allow: POST, OPTIONS);
 * - POST: контекст (Origin → authenticate.admin → непорожній sub → resolveShopifyActor) → назва інструмента (не дані
 *   каталогу → 404, тіло не читається) → тіло ≤ 8 КБ (413) і JSON (400) → executeCommand (канал sidekick; доступ,
 *   вхід, читання, суворий вихід, ПД, межа 8 000 символів) → cors(json).
 *
 * Рядок command_journal — на КОЖЕН результат (§9): executeCommand пише сам; результати до нього (OPTIONS, 405,
 * origin_denied, unauthenticated, 413, недійсний JSON, внутрішня помилка) пише цей маршрут. Сирий вхід, текст запиту
 * й тексти помилок у журнал і відповідь не потрапляють (лише SHA-256 входу; помилки — код і короткий англійський текст).
 */
import { createHash } from "node:crypto";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import type { Db } from "~/db/client.server";
import type { Actor } from "~/domain/permissions";
import { logger } from "~/lib/logger.server";
import { executableTool, executeCommand, toolErrorBody, type ExecuteCommandResult } from "~/modules/commands/dispatch.server";
import { inputSha256, writeCommandJournal } from "~/modules/commands/journal.server";
import { SIDEKICK_BUDGETS } from "~/modules/commands/limits";
import type { JournalOutcome } from "~/modules/commands/types";
import {
  SIDEKICK_ALLOWED_METHODS,
  allowedOriginCors,
  getSidekickContext,
  respondToSidekickPreflight,
  sidekickError,
  sidekickJournalDb,
  sidekickJson,
  type SidekickContext,
} from "~/server/sidekick-context.server";

const CHANNEL = "sidekick" as const;

/** Межа тіла запиту (SIDEKICK_BUDGETS.requestBodyMaxBytes = 8 КБ): більше → 413 незалежно від Content-Length. */
export const SIDEKICK_REQUEST_BODY_MAX_BYTES = SIDEKICK_BUDGETS.requestBodyMaxBytes;

/** Тіло 413: той самий код `too_large`, але текст про запит (а не про завелику відповідь інструмента). */
const REQUEST_TOO_LARGE_BODY = { error: { code: "too_large", message: "Request body is too large (max 8 KB)." } } as const;

interface JournalArgs {
  db: Db | null;
  tool: string;
  actor: Pick<Actor, "id" | "role"> | null;
  outcome: JournalOutcome;
  startedAt: number;
  responseChars: number | null;
  inputSha256?: string | null;
}

/** Рядок журналу для результату до executeCommand. Збій запису не зриває відповідь (writeCommandJournal лише логує). */
async function journal(a: JournalArgs): Promise<void> {
  if (!a.db) return;
  await writeCommandJournal(a.db, {
    channel: CHANNEL,
    tool: a.tool,
    actor: a.actor,
    outcome: a.outcome,
    durationMs: Date.now() - a.startedAt,
    responseChars: a.responseChars,
    inputSha256: a.inputSha256 ?? null,
  });
}

/** Довжина тіла відповіді для журналу (null — тіла немає). Тіло не споживається (clone). */
async function responseChars(response: Response): Promise<number | null> {
  if (response.body === null) return null;
  try {
    return (await response.clone().text()).length;
  } catch {
    return null;
  }
}

/** 405 для будь-якого методу, крім POST і OPTIONS (журнал method_not_allowed, актор невідомий). */
async function methodNotAllowed(request: Request, tool: string, startedAt: number): Promise<Response> {
  const response = allowedOriginCors(request)(sidekickError("method_not_allowed", 405, { Allow: SIDEKICK_ALLOWED_METHODS }));
  await journal({ db: await sidekickJournalDb(), tool, actor: null, outcome: "method_not_allowed", startedAt, responseChars: await responseChars(response) });
  return response;
}

/** OPTIONS (передпольотний) і GET/HEAD → 405. */
export async function loader({ request, params }: LoaderFunctionArgs) {
  const startedAt = Date.now();
  const tool = params.tool ?? "";
  if (request.method !== "OPTIONS") return methodNotAllowed(request, tool, startedAt);
  try {
    const { response, outcome, db } = await respondToSidekickPreflight(request);
    await journal({ db, tool, actor: null, outcome, startedAt, responseChars: await responseChars(response) });
    return response;
  } catch (e) {
    logger.error("sidekick.preflight_route_failed", { error: e });
    return allowedOriginCors(request)(sidekickError("error", 500));
  }
}

type BodyResult =
  | { kind: "ok"; input: unknown; sha: string | null }
  | { kind: "too_large" }
  | { kind: "invalid"; sha: string | null };

/** Читання тіла з межею (незалежно від Content-Length; потік обривається на першому байті понад межу). null — завелике. */
async function readBodyLimited(request: Request, limit: number): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

const sha256OfBytes = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * Тіло запиту → вхід інструмента. Порожнє тіло — вхід не задано (журнал: input_sha256 null). Не JSON / не UTF-8 →
 * invalid (журнал: SHA-256 сирого тіла, §9). JSON → SHA-256 канонічного JSON (inputSha256 S7-1).
 */
async function readToolInput(request: Request): Promise<BodyResult> {
  const length = request.headers.get("Content-Length");
  if (length !== null) {
    if (!/^\d{1,12}$/.test(length.trim())) return { kind: "invalid", sha: null };
    if (Number(length) > SIDEKICK_REQUEST_BODY_MAX_BYTES) return { kind: "too_large" };
  }
  const raw = await readBodyLimited(request, SIDEKICK_REQUEST_BODY_MAX_BYTES);
  if (raw === null) return { kind: "too_large" };
  if (raw.byteLength === 0) return { kind: "ok", input: undefined, sha: null };
  let input: unknown;
  try {
    input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    return { kind: "invalid", sha: sha256OfBytes(raw) };
  }
  return { kind: "ok", input, sha: inputSha256(input) };
}

/** Відповідь виконавця: вихід інструмента або `{ error: { code, message } }`; статус — з executeCommand. */
function commandResponse(result: ExecuteCommandResult): Response {
  return sidekickJson(result.ok ? result.output : toolErrorBody(result.code, result.issuePaths), result.httpStatus);
}

/** Виконання після автентифікації. `journaled` — чи вже є рядок журналу (щоб збій після нього не дав другого). */
async function runTool(ctx: SidekickContext, request: Request, tool: string, startedAt: number, state: { journaled: boolean }): Promise<Response> {
  // Назва — до читання тіла: не дані каталогу (невідома, інструмент дії) → 404, executeCommand пише журнал (`unknown`).
  if (!executableTool(CHANNEL, tool)) {
    const result = await executeCommand(ctx, { channel: CHANNEL, name: tool, input: undefined }, { startedAt, inputSha256: null });
    state.journaled = true;
    return commandResponse(result);
  }
  const body = await readToolInput(request);
  if (body.kind === "too_large") {
    const response = sidekickJson(REQUEST_TOO_LARGE_BODY, 413);
    await journal({ db: ctx.db, tool, actor: ctx.actor, outcome: "too_large", startedAt, responseChars: JSON.stringify(REQUEST_TOO_LARGE_BODY).length });
    state.journaled = true;
    return response;
  }
  if (body.kind === "invalid") {
    const errorBody = toolErrorBody("invalid_input");
    await journal({ db: ctx.db, tool, actor: ctx.actor, outcome: "invalid", startedAt, responseChars: JSON.stringify(errorBody).length, inputSha256: body.sha });
    state.journaled = true;
    return sidekickJson(errorBody, 400);
  }
  const result = await executeCommand(ctx, { channel: CHANNEL, name: tool, input: body.input }, { startedAt, inputSha256: body.sha });
  state.journaled = true;
  return commandResponse(result);
}

export async function action({ request, params }: ActionFunctionArgs) {
  const startedAt = Date.now();
  const tool = params.tool ?? "";
  if (request.method !== "POST") return methodNotAllowed(request, tool, startedAt);

  let auth: Awaited<ReturnType<typeof getSidekickContext>>;
  try {
    auth = await getSidekickContext(request);
  } catch (e) {
    logger.error("sidekick.context_failed", { error: e });
    const response = allowedOriginCors(request)(sidekickError("error", 500));
    await journal({ db: await sidekickJournalDb(), tool, actor: null, outcome: "error", startedAt, responseChars: await responseChars(response) });
    return response;
  }
  if (!auth.ok) {
    await journal({ db: auth.db, tool, actor: auth.actor, outcome: auth.outcome, startedAt, responseChars: await responseChars(auth.response) });
    return auth.response;
  }

  const { ctx, cors } = auth;
  const state = { journaled: false };
  try {
    return cors(await runTool(ctx, request, tool, startedAt, state));
  } catch (e) {
    // Неочікуваний збій поза обробником інструмента: лише тип/код (logger.redact — без тексту SQL і параметрів).
    logger.error("sidekick.tool_route_failed", { error: e });
    const errorBody = toolErrorBody("error");
    if (!state.journaled) {
      await journal({ db: ctx.db, tool, actor: ctx.actor, outcome: "error", startedAt, responseChars: JSON.stringify(errorBody).length });
    }
    return cors(sidekickJson(errorBody, 500));
  }
}
