/**
 * Етап 7 (S7-2): контекст запиту інструмента Sidekick (POST/OPTIONS /api/sidekick/tools/:tool) — docs/stage7-design.md
 * §3, §4.1, §10 (D12).
 *
 * getRequestContext тут не підходить: modeFromPath повертає 404 поза /app і /demo, а isSameOrigin відхилив би origin
 * пісочниці розширень Shopify. Тому — окремий контекст, що ПОВТОРНО використовує getProductionRuntime,
 * getShopify().authenticate.admin і resolveShopifyActor (context.server.ts) без копіювання правил ролей і дозволів.
 *
 * Порядок (кожен крок — до наступного):
 * 1) Origin — точний збіг із SIDEKICK_EXTENSIONS_ORIGIN або origin SHOPIFY_APP_URL; інакше 403 ДО authenticate.admin
 *    (authenticate.admin сам поставив би `Access-Control-Allow-Origin: *` будь-якому чужому origin).
 * 2) Shopify налаштовано й робоче середовище запускається — інакше 503 `unavailable` (демо-варіанта немає).
 * 3) authenticate.admin(request) → { sessionToken, cors }; кинута Response (401, 204 OPTIONS …) передається як є + CORS.
 * 4) Непорожній sessionToken.sub — інакше 403 `unauthenticated` (НЕ «невідомий працівник» resolveShopifyActor).
 * 5) resolveShopifyActor(db, sub, OWNER_SHOPIFY_USER_IDS) → ServiceContext (mode "production", канал "sidekick").
 *
 * Рядок command_journal пише маршрут (routes/sidekick-tool.tsx): відмова повертає готову відповідь, результат для
 * журналу, базу (null — недоступна: лише лог) і актора (null — до автентифікації).
 */
import type { Db } from "~/db/client.server";
import type { Actor } from "~/domain/permissions";
import type { Locale } from "~/i18n/types";
import { getEnv } from "~/lib/env.server";
import { logger } from "~/lib/logger.server";
import { toolErrorBody } from "~/modules/commands/dispatch.server";
import type { JournalOutcome, ToolErrorCode } from "~/modules/commands/types";
import { resolveShopifyActor } from "./context.server";
import { getProductionRuntime, type ProductionRuntime } from "./production-runtime.server";
import type { ServiceContext } from "./types";

/** Origin пісочниці розширень Shopify (build-app-data.md: «Add https://extensions.shopifycdn.com to your app's CORS allowlist»). */
export const SIDEKICK_EXTENSIONS_ORIGIN = "https://extensions.shopifycdn.com";

/** Мова контексту: назви й підписи інструментів — англійською (D10); Sidekick відповідає мовою продавця сам. */
export const SIDEKICK_LOCALE: Locale = "en";

/** Методи маршруту (заголовок Allow відповіді 405). */
export const SIDEKICK_ALLOWED_METHODS = "POST, OPTIONS";

export interface SidekickContext extends ServiceContext {
  mode: "production";
  channel: "sidekick";
  locale: Locale;
}

/** Відмова до виконання інструмента: відповідь уже готова. */
export interface SidekickRefusal {
  ok: false;
  response: Response;
  /** Результат для рядка command_journal. */
  outcome: Extract<JournalOutcome, "origin_denied" | "unauthenticated" | "method_not_allowed" | "error">;
  /** База для рядка журналу; null — Shopify не налаштовано або робоче середовище недоступне (лише лог без тексту помилки). */
  db: Db | null;
  /** Актор, якщо вже відомий; null — відмова до автентифікації (§9: actor_id і actor_role обидва null). */
  actor: Pick<Actor, "id" | "role"> | null;
}

export type SidekickContextResult =
  /** cors — помічник authenticate.admin: додає заголовки CORS до відповіді інструмента. */
  | { ok: true; ctx: SidekickContext; cors: (response: Response) => Response }
  | SidekickRefusal;

/** Результат передпольотного запиту OPTIONS (204 від authenticate.admin або відмова). */
export interface SidekickPreflightResult {
  response: Response;
  outcome: Extract<JournalOutcome, "ok" | "origin_denied" | "unauthenticated" | "error">;
  db: Db | null;
}

const JSON_HEADERS: Readonly<Record<string, string>> = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

/** JSON-відповідь маршруту: application/json, без кешування. */
export function sidekickJson(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...headers } });
}

/** Відповідь з помилкою `{ error: { code, message } }` (toolErrorSchema; текст без деталей, SQL чи параметрів). */
export function sidekickError(code: ToolErrorCode, status: number, headers: Record<string, string> = {}): Response {
  return sidekickJson(toolErrorBody(code), status, headers);
}

/** Origin застосунку з SHOPIFY_APP_URL (схема + хост + порт); null — адреса не задана або не http(s). */
export function appOriginOf(appUrl: string | null | undefined): string | null {
  if (!appUrl) return null;
  try {
    const url = new URL(appUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Чи дозволений Origin: точний збіг рядка заголовка з SIDEKICK_EXTENSIONS_ORIGIN або з origin SHOPIFY_APP_URL (схема,
 * хост і порт). Немає заголовка, "null", інший хост/схема/порт, шлях чи скісна риска в кінці — не дозволено.
 */
export function isAllowedSidekickOrigin(origin: string | null, appUrl: string): boolean {
  if (!origin) return false;
  if (origin === SIDEKICK_EXTENSIONS_ORIGIN) return true;
  const app = appOriginOf(appUrl);
  return app !== null && origin === app;
}

/**
 * CORS для відповідей ДО authenticate.admin (405, 503, 500) — лише дозволеному origin пісочниці, щоб розширення
 * прочитало код помилки; для чужого origin заголовків немає. Той самий `*`, що ставить authenticate.admin (токен у
 * заголовку, не cookie). Незмінні заголовки (Response.redirect) не чіпаємо.
 */
export function allowedOriginCors(request: Request): (response: Response) => Response {
  const origin = request.headers.get("Origin");
  return (response) => {
    if (origin === SIDEKICK_EXTENSIONS_ORIGIN && !response.headers.has("Access-Control-Allow-Origin")) {
      try {
        response.headers.set("Access-Control-Allow-Origin", "*");
      } catch {
        // незмінні заголовки — відповідь передається як є
      }
    }
    return response;
  };
}

/** Робоче середовище, якщо Shopify налаштовано; інакше / при збої — null (журнал тоді лише в лог, без тексту помилки). */
async function productionRuntimeOrNull(): Promise<ProductionRuntime | null> {
  if (!getEnv().shopifyConfigured) return null;
  try {
    return await getProductionRuntime();
  } catch (e) {
    // Подробиці (тип/код/крок) уже записав initRuntimeWithBackoff (production.runtime_failed).
    logger.error("sidekick.runtime_unavailable", { kind: e instanceof Error ? e.name : typeof e });
    return null;
  }
}

/** База для рядка журналу відмови до автентифікації (405, origin_denied); null — недоступна. */
export async function sidekickJournalDb(): Promise<Db | null> {
  return (await productionRuntimeOrNull())?.handle.db ?? null;
}

type ShopifyApp = Awaited<ReturnType<typeof import("~/shopify.server").getShopify>>;

/** Shopify-застосунок (лінива ініціалізація як у getRequestContext); null — збій (503). */
async function shopifyOrNull(): Promise<ShopifyApp | null> {
  try {
    const { getShopify } = await import("~/shopify.server");
    return await getShopify();
  } catch (e) {
    logger.error("sidekick.shopify_unavailable", { error: e });
    return null;
  }
}

/** Кроки 1–2 (спільні для POST і OPTIONS): Origin, налаштування, середовище, Shopify. */
async function prepare(
  request: Request,
): Promise<{ ok: true; runtime: ProductionRuntime; shopify: ShopifyApp } | (SidekickRefusal & { outcome: "origin_denied" | "error" })> {
  const env = getEnv();
  const preAuth = allowedOriginCors(request);
  // 1) Origin — ДО authenticate.admin (той відповів би будь-якому origin з `Access-Control-Allow-Origin: *`).
  if (!isAllowedSidekickOrigin(request.headers.get("Origin"), env.SHOPIFY_APP_URL ?? "")) {
    return { ok: false, response: sidekickError("origin_denied", 403), outcome: "origin_denied", db: await sidekickJournalDb(), actor: null };
  }
  // 2) Лише робоче середовище (демо-варіанта цього маршруту немає).
  const runtime = await productionRuntimeOrNull();
  if (!runtime) return { ok: false, response: preAuth(sidekickError("unavailable", 503)), outcome: "error", db: null, actor: null };
  const shopify = await shopifyOrNull();
  if (!shopify) return { ok: false, response: preAuth(sidekickError("unavailable", 503)), outcome: "error", db: runtime.handle.db, actor: null };
  return { ok: true, runtime, shopify };
}

/** Відповідь, кинута authenticate.admin (401, 410 боту, 204 OPTIONS …): та сама + CORS дозволеному origin. */
function passThrough(request: Request, response: Response): Response {
  return allowedOriginCors(request)(response);
}

/**
 * Контекст POST-запиту інструмента. Не читає тіла запиту (межу 8 КБ і JSON перевіряє маршрут ПІСЛЯ автентифікації).
 */
export async function getSidekickContext(request: Request): Promise<SidekickContextResult> {
  const prepared = await prepare(request);
  if (!prepared.ok) return prepared;
  const { runtime, shopify } = prepared;
  const db = runtime.handle.db;
  const env = getEnv();

  // 3) authenticate.admin: ID token із заголовка Authorization (додає Shopify у fetch розширення).
  let auth: Awaited<ReturnType<ShopifyApp["authenticate"]["admin"]>>;
  try {
    auth = await shopify.authenticate.admin(request);
  } catch (e) {
    if (e instanceof Response) return { ok: false, response: passThrough(request, e), outcome: "unauthenticated", db, actor: null };
    logger.error("sidekick.authenticate_failed", { error: e });
    return { ok: false, response: allowedOriginCors(request)(sidekickError("error", 500)), outcome: "error", db, actor: null };
  }
  const cors = (response: Response) => auth.cors(response);

  // 4) Непорожній sub: без нього resolveShopifyActor дав би «невідомого працівника» з типовими правами.
  const sub = (auth as { sessionToken?: { sub?: unknown } }).sessionToken?.sub;
  if (typeof sub !== "string" || sub.trim() === "") {
    return { ok: false, response: cors(sidekickError("unauthenticated", 403)), outcome: "unauthenticated", db, actor: null };
  }

  // 5) Актор — ті самі правила, що для /app (власник — OWNER_SHOPIFY_USER_IDS або роль owner; вимкнений — без прав).
  let actor: Actor;
  try {
    actor = await resolveShopifyActor(db, sub, env.ownerShopifyUserIds);
  } catch (e) {
    logger.error("sidekick.actor_failed", { error: e });
    return { ok: false, response: cors(sidekickError("error", 500)), outcome: "error", db, actor: null };
  }

  const ctx: SidekickContext = {
    mode: "production",
    channel: "sidekick",
    locale: SIDEKICK_LOCALE,
    db,
    actor,
    carriers: runtime.carriers,
    shopify: runtime.shopify,
    now: () => new Date(),
  };
  return { ok: true, ctx, cors };
}

/**
 * Передпольотний OPTIONS: Origin (403 до authenticate.admin) → authenticate.admin, що сам відповідає 204 з CORS
 * (respond-to-options-request.mjs). Якщо бібліотека раптом не кинула відповідь — власна 204 через її cors.
 */
export async function respondToSidekickPreflight(request: Request): Promise<SidekickPreflightResult> {
  const prepared = await prepare(request);
  if (!prepared.ok) return { response: prepared.response, outcome: prepared.outcome, db: prepared.db };
  const db = prepared.runtime.handle.db;
  try {
    const auth = await prepared.shopify.authenticate.admin(request);
    return { response: auth.cors(new Response(null, { status: 204, headers: { "Access-Control-Max-Age": "7200" } })), outcome: "ok", db };
  } catch (e) {
    if (e instanceof Response) {
      const response = passThrough(request, e);
      return { response, outcome: response.status < 400 ? "ok" : "unauthenticated", db };
    }
    logger.error("sidekick.preflight_failed", { error: e });
    return { response: allowedOriginCors(request)(sidekickError("error", 500)), outcome: "error", db };
  }
}
