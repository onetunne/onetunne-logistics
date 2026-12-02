/**
 * Етап 7 (S7-5): розширення даних Sidekick `ot-sidekick-data` (ціль admin.app.tools.data) — крихітна «прокладка» fetch.
 *
 * Кожен інструмент з tools.json (назви — ./tool-names.ts, згенеровано з каталогу) реєструється через
 * `shopify.tools.register` і лише пересилає вхід Sidekick на наш сервер: POST JSON на `/api/sidekick/tools/<назва>`.
 * Відносна адреса: пісочниця Shopify розв'язує її від `application_url` застосунку й сама додає заголовок
 * `Authorization` з ID token (https://shopify.dev/docs/api/admin-extensions/latest.md, «App authentication»).
 * Права, перевірка входу, проєкція без персональних даних, межа розміру й журнал — на сервері
 * (app/routes/sidekick-tool.tsx → app/modules/commands/dispatch.server.ts).
 *
 * Без zod, без імпортів з app/ і без залежностей: пакет має лишатися значно меншим за 64 КБ (тест
 * tests/stage7/extensions). Відповідь з помилкою сервера — `{ error: { code, message } }` — повертається Sidekick як є
 * (лише код і короткий текст), щоб він міг пояснити відмову (напр. owner_only для фінансів працівнику).
 */
import { DATA_TOOL_NAMES } from "./tool-names";

/** Шлях інструментів даних на сервері застосунку (routes.ts: `api/sidekick/tools/:tool`). */
export const TOOL_ENDPOINT = "/api/sidekick/tools/";

type ToolResult = Record<string, unknown>;

/** Мінімальний опис глобального `shopify` пісочниці (лише те, що використовуємо; без пакета типів Shopify). */
interface SidekickToolsGlobal {
  tools: { register(name: string, handler: (input: Record<string, unknown>) => Promise<ToolResult>): unknown };
}
declare const shopify: SidekickToolsGlobal;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function errorResult(code: string, message: string): ToolResult {
  return { error: { code, message } };
}

/** Один виклик інструмента: POST JSON → тіло відповіді сервера (успіх) або `{ error: { code, message } }`. */
export async function callTool(name: string, input: unknown): Promise<ToolResult> {
  let response: Response;
  try {
    response = await fetch(`${TOOL_ENDPOINT}${name}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(isRecord(input) ? input : {}),
    });
  } catch {
    return errorResult("unavailable", "The ONE TUNNE Logistics app could not be reached. Try again later.");
  }
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (response.ok && isRecord(body)) return body;
  if (isRecord(body) && isRecord(body.error) && typeof body.error.code === "string") {
    const message = typeof body.error.message === "string" ? body.error.message.slice(0, 200) : "";
    return errorResult(body.error.code.slice(0, 40), message);
  }
  return errorResult(response.status === 401 ? "unauthenticated" : "error", `The app answered with HTTP ${response.status}.`);
}

export default () => {
  for (const name of DATA_TOOL_NAMES) shopify.tools.register(name, (input) => callTool(name, input));
};
