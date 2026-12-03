/**
 * Етап 8 (S8-3B): спільне для тестів сторінок «Telegram» і симулятора. Контекст запиту підмінено (vi.mock у кожному
 * файлі тестів — `mockRequestContext()`), база — createTestEnv (PGlite; TEST_DATABASE_URL — PostgreSQL). Справжній
 * api.telegram.org НІКОЛИ не викликається: глобальний fetch замінено підробкою Bot API (`fakeTelegramFetch`) або заглушкою,
 * що падає. Дані вигадані.
 */
import { vi } from "vitest";
import { makeActor, type Actor } from "~/domain/permissions";
import type { Locale } from "~/i18n/types";
import type { RequestContext } from "~/server/types";
import type { TestEnv } from "../../helpers";

/** Вигаданий токен у форматі T7 — не справжній. */
export const TOKEN = "7000000001:AAFakePagesTokenOnly-not_real_0123456789";
export const TOKEN_SECRET_PART = TOKEN.split(":")[1]!;

export const DEMO_OWNER = makeActor({ id: "demo-owner", displayName: "Demo Owner", role: "owner" });
export const DEMO_STAFF = makeActor({ id: "demo-staff", displayName: "Demo Staff", role: "staff" });
export const OWNER_SUB = "9100000011";
export const STAFF_SUB = "9100000012";
export const SHOP_OWNER = makeActor({ id: `shopify:${OWNER_SUB}`, displayName: "Owner", role: "owner" });
export const SHOP_STAFF = makeActor({ id: `shopify:${STAFF_SUB}`, displayName: "Staff", role: "staff" });
/** «Підроблений» працівник: роль staff, але з дозволами власника (resolvePermissions обійдено). */
export const FORGED_STAFF: Actor = {
  ...DEMO_STAFF,
  permissions: new Set([...DEMO_STAFF.permissions, "settings.manage", "staff.manage", "finance.view", "finance.manage"]),
};

export interface CtxHolder {
  ctx: RequestContext | null;
}

/** Контекст запиту для підміненого getRequestContext. */
export function requestContext(
  env: TestEnv,
  actor: Actor,
  opts: { mode?: "demo" | "production"; locale?: Locale; now?: () => Date } = {},
): RequestContext {
  const mode = opts.mode ?? "demo";
  return {
    ...env.ctx(actor),
    mode,
    basePath: mode === "demo" ? "/demo" : "/app",
    locale: opts.locale ?? "uk",
    ...(opts.now ? { now: opts.now } : {}),
  };
}

export function formRequest(url: string, fields: Record<string, string>, headers: Record<string, string> = {}): Request {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  return new Request(url, { method: "POST", body, headers });
}

/** Будь-який виклик справжньої мережі — помилка. */
export function forbidRealFetch(): void {
  vi.stubGlobal("fetch", async () => {
    throw new Error("real network is forbidden in tests");
  });
}

export interface FakeTelegram {
  calls: Array<{ method: string; body: Record<string, unknown> | null; url: string }>;
  /** Адреса вебхука, яку «запам'ятав» підроблений Telegram (setWebhook / deleteWebhook). */
  webhookUrl: string;
}

/**
 * Підроблений Bot API через глобальний fetch: getMe (canJoinGroups), setWebhook / deleteWebhook (запам'ятовує адресу),
 * setMyCommands / setMyDescription / setMyShortDescription → true, getWebhookInfo (pending 2). Інші адреси — помилка.
 */
export function fakeTelegramFetch(opts: { canJoinGroups?: boolean; username?: string } = {}): FakeTelegram {
  const state: FakeTelegram = { calls: [], webhookUrl: "" };
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith("https://api.telegram.org/bot")) throw new Error(`unexpected network request: ${url.slice(0, 40)}`);
    const method = url.split("/").pop() ?? "";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    state.calls.push({ method, body, url });
    let result: unknown = true;
    if (method === "getMe") {
      result = { id: 7000000001, is_bot: true, first_name: "OT Test", username: opts.username ?? "OneTunneTestBot", can_join_groups: opts.canJoinGroups ?? false };
    } else if (method === "setWebhook") {
      state.webhookUrl = String(body?.url ?? "");
    } else if (method === "deleteWebhook") {
      state.webhookUrl = "";
    } else if (method === "getWebhookInfo") {
      result = { url: state.webhookUrl, has_custom_certificate: false, pending_update_count: 2 };
    }
    return new Response(JSON.stringify({ ok: true, result }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  return state;
}
