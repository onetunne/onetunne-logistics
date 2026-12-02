/**
 * Етап 7 (S7-2): маршрут /api/sidekick/tools/:tool зі СПРАВЖНІМ @shopify/shopify-app-react-router (без підміни
 * ~/shopify.server) — перевіряє припущення docs/stage7-design.md §3/§4.1 про бібліотеку: OPTIONS → 204 з CORS,
 * недійсний ID token → 401 з CORS, `sessionToken.sub` береться з корисного навантаження токена.
 *
 * Без мережі й реальних даних: ключі, магазин і токени вигадані; ID token підписано вигаданим секретом (HS256, як у
 * Shopify); офлайн-сесію магазину збережено заздалегідь, тож обмін токена (token exchange) не викликається.
 */
import { createHmac } from "node:crypto";
import { Session } from "@shopify/shopify-api";
import { count, desc } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { commandJournal } from "~/db/schema";
import { DemoShopifyGateway } from "~/integrations/shopify/types";
import { createDemoCarriers } from "~/server/demo-runtime.server";
import { SIDEKICK_EXTENSIONS_ORIGIN } from "~/server/sidekick-context.server";
import { createTestEnv, type TestEnv } from "../../helpers";

const APP_URL = "https://logistics.example.com";
const API_KEY = "test-api-key-not-real";
const API_SECRET = "test-api-secret-not-real-0123456789";
const SHOP = "ot-sidekick-test.myshopify.com";
const OWNER_SUB = "9100001";

const h = vi.hoisted(() => ({ env: null as unknown, runtime: null as unknown }));
vi.mock("~/lib/env.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/env.server")>()),
  getEnv: () => h.env,
}));
vi.mock("~/server/production-runtime.server", () => ({ getProductionRuntime: async () => h.runtime }));

let env: TestEnv;
let route: typeof import("~/routes/sidekick-tool");

const b64url = (v: string | Buffer) => Buffer.from(v).toString("base64url");
/** ID token Shopify (HS256, секрет застосунку) з вигаданими значеннями. */
function idToken(payload: Record<string, unknown>, secret = API_SECRET): string {
  const now = Math.floor(Date.now() / 1000);
  const body = {
    iss: `https://${SHOP}/admin`,
    dest: `https://${SHOP}`,
    aud: API_KEY,
    exp: now + 60,
    nbf: now - 5,
    iat: now - 5,
    jti: "00000000-0000-4000-8000-000000000001",
    sid: "test-sid",
    ...payload,
  };
  const head = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const data = `${head}.${b64url(JSON.stringify(body))}`;
  return `${data}.${createHmac("sha256", secret).update(data).digest("base64url")}`;
}

function call(method: string, opts: { token?: string; origin?: string; tool?: string; body?: string } = {}): Promise<Response> {
  const tool = opts.tool ?? "ot_help";
  const headers: Record<string, string> = { Origin: opts.origin ?? SIDEKICK_EXTENSIONS_ORIGIN };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const request = new Request(`${APP_URL}/api/sidekick/tools/${tool}`, { method, headers, ...(opts.body !== undefined ? { body: opts.body } : {}) });
  const args = { request, params: { tool }, context: {} } as never;
  return method === "OPTIONS" || method === "GET" ? route.loader(args) : route.action(args);
}

async function lastJournal() {
  const [r] = await env.handle.db.select().from(commandJournal).orderBy(desc(commandJournal.id)).limit(1);
  return r!;
}
async function journalCount() {
  const [r] = await env.handle.db.select({ c: count() }).from(commandJournal);
  return Number(r?.c ?? 0);
}

beforeAll(async () => {
  env = await createTestEnv();
  const { readEnv } = await vi.importActual<typeof import("~/lib/env.server")>("~/lib/env.server");
  h.env = readEnv({ NODE_ENV: "test", SHOPIFY_API_KEY: API_KEY, SHOPIFY_API_SECRET: API_SECRET, SHOPIFY_APP_URL: APP_URL, OWNER_SHOPIFY_USER_IDS: OWNER_SUB });
  h.runtime = { handle: env.handle, carriers: createDemoCarriers(env.handle.db), shopify: new DemoShopifyGateway() };
  // Шум бібліотеки (info-журнал автентифікації) — не потрібен у виводі тестів.
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  const { getShopify } = await import("~/shopify.server");
  const shopify = await getShopify();
  await shopify.sessionStorage!.storeSession(
    new Session({ id: `offline_${SHOP}`, shop: SHOP, state: "test", isOnline: false, accessToken: "shpat_test_not_real", scope: "" }),
  );
  route = await import("~/routes/sidekick-tool");
}, 120_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await env?.close();
});

describe("real @shopify/shopify-app-react-router", () => {
  it("OPTIONS from the sandbox → 204 with Access-Control-Allow-Origin *, Authorization allowed, Max-Age (respond-to-options-request)", async () => {
    const before = await journalCount();
    const res = await call("OPTIONS");
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Access-Control-Allow-Headers")).toContain("Authorization");
    expect(res.headers.get("Access-Control-Max-Age")).toBe("7200");
    expect(await journalCount()).toBe(before + 1);
    expect(await lastJournal()).toMatchObject({ outcome: "ok", actorId: null, responseChars: null });
  });

  it("a token signed with another secret → the library's 401 passes through with CORS; journal unauthenticated", async () => {
    const res = await call("POST", { token: idToken({ sub: OWNER_SUB }, "another-secret-not-real-0123456789"), body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await lastJournal()).toMatchObject({ outcome: "unauthenticated", actorId: null });
  });

  it("valid token with sub → the tool runs as that user (owner by OWNER_SHOPIFY_USER_IDS); 200 with CORS", async () => {
    const res = await call("POST", { token: idToken({ sub: OWNER_SUB }), body: JSON.stringify({ query: "накладна" }) });
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await lastJournal()).toMatchObject({ outcome: "ok", tool: "ot_help", actorId: `shopify:${OWNER_SUB}`, actorRole: "owner" });
  });

  it("valid token with empty or missing sub → 403 unauthenticated (the library accepts such a token; our check refuses it)", async () => {
    for (const payload of [{ sub: "" }, {}]) {
      const res = await call("POST", { token: idToken(payload), body: "{}" });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("unauthenticated");
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(await lastJournal()).toMatchObject({ outcome: "unauthenticated", actorId: null });
    }
  });

  it("staff (valid token, not an owner) asking for finance → 403 owner_only JSON with CORS", async () => {
    const res = await call("POST", { token: idToken({ sub: "9100002" }), tool: "ot_finance_summary", body: JSON.stringify({ period: "thisMonth" }) });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("owner_only");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it("a valid token from a foreign origin is still refused before authentication (403, no CORS)", async () => {
    const res = await call("POST", { token: idToken({ sub: OWNER_SUB }), origin: "https://evil.test", body: "{}" });
    expect(res.status).toBe(403);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });
});
