/**
 * Етап 7 (S7-2): POST/OPTIONS /api/sidekick/tools/:tool (app/routes/sidekick-tool.tsx, app/server/sidekick-context.server.ts)
 * — docs/stage7-design.md §4.1, §9, §10, D12.
 *
 * `~/shopify.server` підмінено: authenticate.admin відтворює поведінку бібліотеки (@shopify/shopify-app-react-router 4.x:
 * OPTIONS → кинута 204 з CORS; без/з неправильним токеном → кинута 401 з CORS; інакше { sessionToken: { sub }, cors },
 * де cors ставить `Access-Control-Allow-Origin: *` для origin ≠ appUrl). Робоче середовище — PGlite (або PostgreSQL з
 * TEST_DATABASE_URL) з демо-даними. Усі токени й id — вигадані.
 */
import { createHash } from "node:crypto";
import { count, desc, eq, sql } from "drizzle-orm";
import { createRequestHandler, matchRoutes, type RouteObject, type ServerBuild } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { commandJournal, staffMembers } from "~/db/schema";
import { DemoShopifyGateway } from "~/integrations/shopify/types";
import { commandToolByName, toolErrorSchema } from "~/modules/commands/catalog";
import { inputSha256 } from "~/modules/commands/journal.server";
import { createDemoCarriers } from "~/server/demo-runtime.server";
import { SIDEKICK_EXTENSIONS_ORIGIN, appOriginOf, isAllowedSidekickOrigin } from "~/server/sidekick-context.server";
import routesConfig from "~/routes";
import { createTestEnv, type TestEnv } from "../../helpers";

const APP_URL = "https://logistics.example.com";
const EXT = SIDEKICK_EXTENSIONS_ORIGIN;
const OWNER_SUB = "9000001";
const STAFF_SUB = "9000002";
const DISABLED_SUB = "9000003";
const GRANTED_SUB = "9000004";

const h = vi.hoisted(() => ({
  env: null as unknown,
  runtime: null as unknown,
  runtimeError: null as Error | null,
  shopifyError: null as Error | null,
  /** Токен (вигаданий) → sub; відсутній токен → 401. */
  tokens: new Map<string, unknown>(),
  /** Кинути 401 без CORS (перевірка, що маршрут додає ACAO сам). */
  bare401: false,
  /** Кинути не-Response помилку з authenticate.admin. */
  authThrows: null as Error | null,
  calls: 0,
}));

vi.mock("~/lib/env.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/env.server")>()),
  getEnv: () => h.env,
}));
vi.mock("~/server/production-runtime.server", () => ({
  getProductionRuntime: async () => {
    if (h.runtimeError) throw h.runtimeError;
    return h.runtime;
  },
}));
vi.mock("~/shopify.server", () => ({
  getShopify: async () => {
    if (h.shopifyError) throw h.shopifyError;
    return {
      authenticate: {
        admin: async (request: Request) => {
          h.calls++;
          const origin = request.headers.get("Origin");
          // ensure-cors-headers.mjs: `*` для будь-якого origin ≠ appUrl.
          const cors = (r: Response) => {
            if (origin && origin !== APP_URL) {
              r.headers.set("Access-Control-Allow-Origin", "*");
              r.headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
              r.headers.set("Access-Control-Expose-Headers", "X-Shopify-API-Request-Failure-Reauthorize-Url");
            }
            return r;
          };
          if (h.authThrows) throw h.authThrows;
          // respond-to-options-request.mjs
          if (request.method === "OPTIONS") throw cors(new Response(null, { status: 204, headers: { "Access-Control-Max-Age": "7200" } }));
          const token = /^Bearer (.+)$/.exec(request.headers.get("Authorization") ?? "")?.[1];
          if (!token || !h.tokens.has(token)) {
            const r = new Response(undefined, { status: 401, headers: { "X-Shopify-Retry-Invalid-Session-Request": "1" } });
            throw h.bare401 ? r : cors(r);
          }
          return { sessionToken: { sub: h.tokens.get(token), dest: "https://ot-test.myshopify.com" }, cors };
        },
      },
    };
  },
}));

let env: TestEnv;
let route: typeof import("~/routes/sidekick-tool");
let readEnv: typeof import("~/lib/env.server").readEnv;

const CONFIGURED = () =>
  readEnv({
    NODE_ENV: "test",
    SHOPIFY_API_KEY: "test-api-key-not-real",
    SHOPIFY_API_SECRET: "test-api-secret-not-real",
    SHOPIFY_APP_URL: APP_URL,
    OWNER_SHOPIFY_USER_IDS: OWNER_SUB,
  });

beforeAll(async () => {
  env = await createTestEnv();
  readEnv = (await vi.importActual<typeof import("~/lib/env.server")>("~/lib/env.server")).readEnv;
  h.runtime = { handle: env.handle, carriers: createDemoCarriers(env.handle.db), shopify: new DemoShopifyGateway() };
  h.tokens.set("tok-owner", OWNER_SUB);
  h.tokens.set("tok-staff", STAFF_SUB);
  h.tokens.set("tok-disabled", DISABLED_SUB);
  h.tokens.set("tok-granted", GRANTED_SUB);
  h.tokens.set("tok-empty", "");
  h.tokens.set("tok-blank", "   ");
  h.tokens.set("tok-nosub", undefined);
  h.tokens.set("tok-numeric", 42);
  const db = env.handle.db;
  await db.insert(staffMembers).values([
    { shopifyUserId: DISABLED_SUB, displayName: "Disabled staff", role: "staff", active: false },
    // Спроба видати працівнику фінанси: resolvePermissions їх відкидає (лише власник).
    { shopifyUserId: GRANTED_SUB, displayName: "Granted staff", role: "staff", permissionOverrides: { grant: ["finance.view", "finance.manage"] } },
  ]);
  route = await import("~/routes/sidekick-tool");
}, 120_000);

afterAll(async () => {
  await env?.close();
});

beforeEach(() => {
  h.env = CONFIGURED();
  h.runtimeError = null;
  h.shopifyError = null;
  h.bare401 = false;
  h.authThrows = null;
  h.calls = 0;
});

// ---------------------------------------------------------------------------------------------------------------
// Виклики
// ---------------------------------------------------------------------------------------------------------------

interface CallOptions {
  method?: string;
  tool?: string;
  origin?: string | null;
  token?: string | null;
  body?: string | Uint8Array<ArrayBuffer> | null;
  headers?: Record<string, string>;
}

function request({ method = "POST", tool = "ot_help", origin = EXT, token = "tok-owner", body, headers = {} }: CallOptions = {}): Request {
  const h2: Record<string, string> = { ...headers };
  if (origin !== null) h2.Origin = origin;
  if (token !== null) h2.Authorization = `Bearer ${token}`;
  if (body !== undefined && body !== null) h2["Content-Type"] ??= "application/json";
  const withBody = method !== "GET" && method !== "HEAD" && method !== "OPTIONS" && body !== undefined && body !== null;
  return new Request(`${APP_URL}/api/sidekick/tools/${tool}`, { method, headers: h2, ...(withBody ? { body } : {}) });
}

async function call(opts: CallOptions = {}): Promise<Response> {
  const req = request(opts);
  const args = { request: req, params: { tool: opts.tool ?? "ot_help" }, context: {} } as never;
  const m = req.method;
  return m === "GET" || m === "HEAD" || m === "OPTIONS" ? route.loader(args) : route.action(args);
}

const post = (tool: string, input: unknown, opts: CallOptions = {}) => call({ tool, body: JSON.stringify(input), ...opts });

async function journalCount(): Promise<number> {
  const [r] = await env.handle.db.select({ c: count() }).from(commandJournal);
  return Number(r?.c ?? 0);
}
async function lastJournal() {
  const [r] = await env.handle.db.select().from(commandJournal).orderBy(desc(commandJournal.id)).limit(1);
  return r!;
}
/** Виконує виклик і перевіряє, що з'явився РІВНО один рядок журналу; повертає відповідь і рядок. */
async function journaled(p: () => Promise<Response>) {
  const before = await journalCount();
  const res = await p();
  expect(await journalCount(), "exactly one journal row per outcome").toBe(before + 1);
  return { res, row: await lastJournal() };
}
async function errorCode(res: Response): Promise<string> {
  const body = toolErrorSchema.parse(await res.json());
  return body.error.code;
}
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

// ---------------------------------------------------------------------------------------------------------------
// Origin
// ---------------------------------------------------------------------------------------------------------------

describe("origin allowlist (pure)", () => {
  it("exact scheme + host + port of the extensions sandbox or SHOPIFY_APP_URL; everything else refused", () => {
    expect(isAllowedSidekickOrigin(EXT, APP_URL)).toBe(true);
    expect(isAllowedSidekickOrigin(APP_URL, APP_URL)).toBe(true);
    expect(isAllowedSidekickOrigin(APP_URL, `${APP_URL}/`)).toBe(true);
    expect(isAllowedSidekickOrigin("https://app.example.com:8443", "https://app.example.com:8443/path")).toBe(true);
    for (const o of [
      null,
      "",
      "null",
      "http://extensions.shopifycdn.com",
      "https://extensions.shopifycdn.com:444",
      "https://extensions.shopifycdn.com/",
      "https://extensions.shopifycdn.com.evil.test",
      "https://evil.extensions.shopifycdn.com",
      "https://EXTENSIONS.SHOPIFYCDN.COM",
      "https://admin.shopify.com",
      "http://logistics.example.com",
      "https://logistics.example.com:8443",
      `${APP_URL}/`,
      "https://evil.test",
    ]) {
      expect(isAllowedSidekickOrigin(o, APP_URL), String(o)).toBe(false);
    }
    // Без SHOPIFY_APP_URL — лише пісочниця.
    expect(isAllowedSidekickOrigin(EXT, "")).toBe(true);
    expect(isAllowedSidekickOrigin("null", "")).toBe(false);
    expect(appOriginOf("ftp://x.test")).toBeNull();
    expect(appOriginOf("not a url")).toBeNull();
  });
});

describe("OPTIONS (preflight)", () => {
  it("from https://extensions.shopifycdn.com → 204 with CORS (authenticate.admin answers); journal ok, actor null, no body", async () => {
    const { res, row } = await journaled(() => call({ method: "OPTIONS", token: null }));
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Access-Control-Allow-Headers")).toContain("Authorization");
    expect(res.headers.get("Access-Control-Max-Age")).toBe("7200");
    expect(h.calls).toBe(1);
    expect(row).toMatchObject({ channel: "sidekick", tool: "ot_help", outcome: "ok", actorId: null, actorRole: null, responseChars: null, inputSha256: null });
  });

  it("from the app origin → 204 (same origin: no CORS needed)", async () => {
    const { res } = await journaled(() => call({ method: "OPTIONS", origin: APP_URL, token: null }));
    expect(res.status).toBe(204);
    expect(h.calls).toBe(1);
  });
});

describe("foreign / missing Origin → 403 BEFORE authenticate.admin", () => {
  const BAD = [null, "null", "https://evil.test", "http://extensions.shopifycdn.com", "https://extensions.shopifycdn.com.evil.test", "https://admin.shopify.com"];
  for (const method of ["OPTIONS", "POST"] as const) {
    for (const origin of BAD) {
      it(`${method} from ${origin ?? "(no Origin)"} → 403 origin_denied, no CORS, authenticate not called; journal origin_denied, actor null`, async () => {
        const { res, row } = await journaled(() => call({ method, origin, body: method === "POST" ? "{}" : null }));
        expect(res.status).toBe(403);
        expect(await errorCode(res)).toBe("origin_denied");
        expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
        expect(h.calls).toBe(0);
        expect(row).toMatchObject({ outcome: "origin_denied", actorId: null, actorRole: null, tool: "ot_help", inputSha256: null });
      });
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Автентифікація
// ---------------------------------------------------------------------------------------------------------------

describe("authentication", () => {
  it("401 from authenticate.admin passes through unchanged with CORS; journal unauthenticated, actor null", async () => {
    for (const token of [null, "tok-unknown"]) {
      const { res, row } = await journaled(() => post("ot_help", { query: "waybill" }, { token }));
      expect(res.status).toBe(401);
      expect(res.headers.get("X-Shopify-Retry-Invalid-Session-Request")).toBe("1");
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(row).toMatchObject({ outcome: "unauthenticated", actorId: null, actorRole: null });
    }
  });

  it("a 401 thrown without CORS headers still gets Access-Control-Allow-Origin for the sandbox origin", async () => {
    h.bare401 = true;
    const res = await post("ot_help", { query: "waybill" }, { token: "tok-unknown" });
    expect(res.status).toBe(401);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it("empty / blank / missing / non-string sessionToken.sub → 403 unauthenticated (not the 'unknown staff' actor); no staff row registered", async () => {
    const staffBefore = await env.handle.db.select({ c: count() }).from(staffMembers);
    for (const token of ["tok-empty", "tok-blank", "tok-nosub", "tok-numeric"]) {
      const { res, row } = await journaled(() => post("ot_orders_find", {}, { token }));
      expect(res.status, token).toBe(403);
      expect(await errorCode(res)).toBe("unauthenticated");
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(row).toMatchObject({ outcome: "unauthenticated", actorId: null, actorRole: null, tool: "ot_orders_find" });
    }
    const staffAfter = await env.handle.db.select({ c: count() }).from(staffMembers);
    expect(staffAfter).toEqual(staffBefore);
    const unknown = await env.handle.db.select().from(staffMembers).where(eq(staffMembers.shopifyUserId, ""));
    expect(unknown).toHaveLength(0);
  });

  it("a non-Response error from authenticate.admin → 500 error without its text; journal error", async () => {
    h.authThrows = new Error("Failed query: select secret from shopify_sessions params: ot-test.myshopify.com");
    const { res, row } = await journaled(() => post("ot_help", { query: "x" }));
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(toolErrorSchema.parse(JSON.parse(text)).error.code).toBe("error");
    expect(text).not.toMatch(/select|shopify_sessions|params|myshopify/i);
    expect(row).toMatchObject({ outcome: "error", actorId: null });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Методи, назва інструмента, тіло
// ---------------------------------------------------------------------------------------------------------------

describe("methods", () => {
  it("GET / HEAD (loader) and PUT / PATCH / DELETE (action) → 405 Allow: POST, OPTIONS; authenticate not called; journal method_not_allowed", async () => {
    for (const method of ["GET", "HEAD", "PUT", "PATCH", "DELETE"]) {
      const { res, row } = await journaled(() => call({ method, body: method === "GET" || method === "HEAD" ? null : "{}" }));
      expect(res.status, method).toBe(405);
      expect(res.headers.get("Allow")).toBe("POST, OPTIONS");
      expect(row).toMatchObject({ outcome: "method_not_allowed", actorId: null, actorRole: null });
    }
    expect(h.calls).toBe(0);
    const get = await call({ method: "GET" });
    expect(await errorCode(get)).toBe("method_not_allowed");
    expect(get.headers.get("Access-Control-Allow-Origin")).toBe("*");
    // Чужий origin — без CORS.
    expect((await call({ method: "GET", origin: "https://evil.test" })).headers.get("Access-Control-Allow-Origin")).toBeNull();
  });
});

describe("tool name", () => {
  it("not a catalog data tool → 404 unknown_tool (body not read: oversized / non-JSON bodies still 404); journal tool 'unknown'", async () => {
    const huge = "x".repeat(20_000);
    for (const [tool, body] of [
      ["ot_nope", "{}"],
      ["ot_bulk_stage_filter", "{}"], // інструмент дії — лише на сторінці наміру, не на сервері
      ["ot_shipment_stage_action", huge],
      ["create_waybill", "not json"],
      ["OT_HELP", "{}"],
      ["ot_help.data", "{}"],
    ] as const) {
      const { res, row } = await journaled(() => call({ tool, body }));
      expect(res.status, tool).toBe(404);
      expect(await errorCode(res)).toBe("unknown_tool");
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(row).toMatchObject({ outcome: "unknown_tool", tool: "unknown", actorId: `shopify:${OWNER_SUB}`, actorRole: "owner", inputSha256: null });
    }
  });
});

describe("request body", () => {
  it("> 8 KB → 413 too_large (with and without Content-Length); journal too_large with the actor", async () => {
    const big = JSON.stringify({ query: "x".repeat(9_000) });
    const streamed = await journaled(() => call({ tool: "ot_help", body: big }));
    expect(streamed.res.status).toBe(413);
    expect(await errorCode(streamed.res)).toBe("too_large");
    expect(streamed.res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(streamed.row).toMatchObject({ outcome: "too_large", tool: "ot_help", actorId: `shopify:${OWNER_SUB}`, actorRole: "owner", inputSha256: null });

    const declared = await journaled(() => call({ tool: "ot_help", body: big, headers: { "Content-Length": String(big.length) } }));
    expect(declared.res.status).toBe(413);
    expect(declared.row.outcome).toBe("too_large");

    // Заявлено мало, а надіслано більше — межа на прочитаних байтах.
    const lying = await journaled(() => call({ tool: "ot_help", body: new TextEncoder().encode(big), headers: { "Content-Length": "10" } }));
    expect(lying.res.status).toBe(413);
    expect(lying.row.outcome).toBe("too_large");
  });

  it("exactly 8 192 bytes is accepted (limit inclusive); 8 193 → 413", async () => {
    const base = JSON.stringify({ query: "накладна" });
    const pad = (n: number) => base.slice(0, -1) + " ".repeat(n - new TextEncoder().encode(base).byteLength) + "}";
    const ok = await call({ tool: "ot_help", body: pad(8192) });
    expect(ok.status).toBe(200);
    const over = await call({ tool: "ot_help", body: pad(8193) });
    expect(over.status).toBe(413);
  });

  it("not JSON / not UTF-8 / bad Content-Length → 400 invalid_input; journal invalid with SHA-256 of the raw body (never the body)", async () => {
    const raw = "{not json";
    const a = await journaled(() => call({ tool: "ot_help", body: raw }));
    expect(a.res.status).toBe(400);
    expect(await errorCode(a.res)).toBe("invalid_input");
    expect(a.row).toMatchObject({ outcome: "invalid", tool: "ot_help", actorRole: "owner", inputSha256: sha256(raw) });

    const bytes = new Uint8Array([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x7d]);
    const b = await journaled(() => call({ tool: "ot_help", body: bytes }));
    expect(b.res.status).toBe(400);
    expect(b.row.inputSha256).toBe(createHash("sha256").update(bytes).digest("hex"));

    const c = await journaled(() => call({ tool: "ot_help", body: "{}", headers: { "Content-Length": "abc" } }));
    expect(c.res.status).toBe(400);
    expect(c.row).toMatchObject({ outcome: "invalid", inputSha256: null });
  });

  it("schema-invalid input → 400 with field paths only (no values); journal invalid with SHA-256 of canonical JSON", async () => {
    const input = { zeta: "Олена Шевченко +380000000000", query: 5 };
    const { res, row } = await journaled(() => post("ot_help", input));
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(toolErrorSchema.parse(JSON.parse(text)).error.code).toBe("invalid_input");
    expect(text).not.toContain("Олена");
    expect(text).not.toContain("380000000000");
    expect(row).toMatchObject({ outcome: "invalid", inputSha256: inputSha256(input) });
    // Канонічний JSON: порядок ключів не впливає.
    expect(inputSha256({ query: 5, zeta: "Олена Шевченко +380000000000" })).toBe(row.inputSha256);
  });

  it("empty body = no input (tool defaults); journal input_sha256 null", async () => {
    const { res, row } = await journaled(() => call({ tool: "ot_problems_summary", body: null }));
    expect(res.status).toBe(200);
    expect(row).toMatchObject({ outcome: "ok", tool: "ot_problems_summary", inputSha256: null });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Права й фінанси
// ---------------------------------------------------------------------------------------------------------------

describe("permissions (resolveShopifyActor → executeCommand)", () => {
  it("staff calling a finance tool → 403 JSON owner_only with CORS (also a staff member 'granted' finance); journal forbidden, role staff", async () => {
    for (const token of ["tok-staff", "tok-granted"]) {
      for (const [tool, input] of [
        ["ot_finance_summary", { period: "thisMonth" }],
        ["ot_finance_order", { orderNumber: "1001" }],
        ["ot_finance_breakdown", { dimension: "top_products" }],
        ["ot_finance_attention", {}],
      ] as const) {
        const { res, row } = await journaled(() => post(tool, input, { token }));
        expect(res.status, `${token} ${tool}`).toBe(403);
        expect(res.headers.get("Content-Type")).toContain("application/json");
        expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
        expect(await errorCode(res)).toBe("owner_only");
        expect(row).toMatchObject({ outcome: "forbidden", tool, actorRole: "staff" });
      }
    }
  });

  it("finance refusal happens before input parsing (invalid input from staff is still 403, not 400)", async () => {
    const res = await post("ot_finance_summary", { totally: "invalid" }, { token: "tok-staff" });
    expect(res.status).toBe(403);
  });

  it("owner (OWNER_SHOPIFY_USER_IDS) gets the finance tool; staff gets logistics tools (D3); deactivated staff → 403 forbidden", async () => {
    const owner = await journaled(() => post("ot_finance_summary", { period: "thisMonth" }));
    expect(owner.res.status).toBe(200);
    expect(owner.row).toMatchObject({ outcome: "ok", actorId: `shopify:${OWNER_SUB}`, actorRole: "owner" });

    const staff = await post("ot_orders_find", { noWaybill: true }, { token: "tok-staff" });
    expect(staff.status).toBe(200);

    const disabled = await journaled(() => post("ot_orders_find", {}, { token: "tok-disabled" }));
    expect(disabled.res.status).toBe(403);
    expect(await errorCode(disabled.res)).toBe("forbidden");
    expect(disabled.row).toMatchObject({ outcome: "forbidden", actorId: `shopify:${DISABLED_SUB}`, actorRole: "staff" });
  });

  it("a Sidekick user who never opened the app is registered as staff (same rule as /app)", async () => {
    h.tokens.set("tok-new", "9000099");
    const res = await post("ot_help", { query: "накладна" }, { token: "tok-new" });
    expect(res.status).toBe(200);
    const [member] = await env.handle.db.select().from(staffMembers).where(eq(staffMembers.shopifyUserId, "9000099"));
    expect(member).toMatchObject({ role: "staff", active: true });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Успіх
// ---------------------------------------------------------------------------------------------------------------

describe("ok", () => {
  it("200 JSON (strict catalog output), Access-Control-Allow-Origin, no-store; journal ok with actor, canonical input SHA-256 and response length", async () => {
    const input = { noWaybill: true, limit: 5 };
    const { res, row } = await journaled(() => post("ot_orders_find", input));
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const text = await res.text();
    expect(text.length).toBeLessThanOrEqual(8_000);
    commandToolByName("ot_orders_find")!.output.parse(JSON.parse(text));
    expect(row).toMatchObject({
      channel: "sidekick",
      tool: "ot_orders_find",
      outcome: "ok",
      actorId: `shopify:${OWNER_SUB}`,
      actorRole: "owner",
      inputSha256: inputSha256(input),
      responseChars: text.length,
    });
    expect(row.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("from the app origin: 200 without CORS headers (same origin)", async () => {
    const res = await post("ot_help", { query: "накладна" }, { origin: APP_URL });
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("journal stores no raw input, request text or customer data", async () => {
    const input = { query: "Олена Шевченко вул. Хрещатик 1 olena@example.test" };
    await post("ot_help", input);
    const row = await lastJournal();
    expect(JSON.stringify(row)).not.toMatch(/Олена|Хрещатик|example\.test/);
    expect(row.inputSha256).toBe(inputSha256(input));
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Внутрішні помилки й недоступність
// ---------------------------------------------------------------------------------------------------------------

describe("internal errors", () => {
  it("a failing tool query → 500 code error (generic text) without SQL, table names or parameters; journal error", async () => {
    const db = env.handle.db;
    const logged: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(" ")));
    await db.execute(sql`alter table inventory_balances rename to inventory_balances_s72`);
    try {
      const { res, row } = await journaled(() => post("ot_stock", { mode: "summary" }));
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ error: { code: "error", message: "Something went wrong. Please try again later." } });
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(row).toMatchObject({ outcome: "error", tool: "ot_stock", actorRole: "owner" });
    } finally {
      await db.execute(sql`alter table inventory_balances_s72 rename to inventory_balances`);
      spy.mockRestore();
    }
    expect(logged.join("\n")).not.toMatch(/\bselect\b|params:/i);
  });

  it("a failing actor lookup (database error inside the context) → 500 error without SQL; journal error, actor null", async () => {
    const db = env.handle.db;
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await db.execute(sql`alter table staff_members rename to staff_members_s72`);
    let res: Response;
    try {
      res = await post("ot_help", { query: "x" }, { token: "tok-staff" });
    } finally {
      await db.execute(sql`alter table staff_members_s72 rename to staff_members`);
      spy.mockRestore();
    }
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(toolErrorSchema.parse(JSON.parse(text)).error.code).toBe("error");
    expect(text).not.toMatch(/select|insert|staff_members|params/i);
    expect(await lastJournal()).toMatchObject({ outcome: "error", actorId: null, actorRole: null, tool: "ot_help" });
  });

  it("Shopify not configured → 503 unavailable, authenticate not called, no runtime touched (no journal row: no database)", async () => {
    h.env = readEnv({ NODE_ENV: "test" });
    h.runtimeError = new Error("must not be called");
    const before = await journalCount();
    const res = await post("ot_help", { query: "x" });
    expect(res.status).toBe(503);
    expect(await errorCode(res)).toBe("unavailable");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const pre = await call({ method: "OPTIONS" });
    expect(pre.status).toBe(503);
    expect(h.calls).toBe(0);
    expect(await journalCount()).toBe(before);
  });

  it("runtime start failure → 503 (log only); Shopify init failure → 503 with a journal row", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      h.runtimeError = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      const before = await journalCount();
      expect((await post("ot_help", {})).status).toBe(503);
      expect(await journalCount()).toBe(before);
      h.runtimeError = null;
      h.shopifyError = new Error("Shopify is not configured");
      const { res, row } = await journaled(() => post("ot_help", {}));
      expect(res.status).toBe(503);
      expect(row).toMatchObject({ outcome: "error", actorId: null });
    } finally {
      spy.mockRestore();
    }
    expect(h.calls).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Маршрути: поза /app і /demo; React Router не відхиляє origin пісочниці
// ---------------------------------------------------------------------------------------------------------------

interface RouteEntry {
  id?: string;
  file: string;
  path?: string;
  index?: boolean;
  children?: RouteEntry[];
}
const toRouteObjects = (entries: RouteEntry[]): RouteObject[] =>
  entries.map((e) => (e.index ? { index: true, id: e.file } : { path: e.path, id: e.id ?? e.file, children: e.children ? toRouteObjects(e.children) : undefined }));
/** Файли маршрутів, що відповідають шляху (з тими самими правилами зіставлення, що в React Router). */
function filesFor(pathname: string): string[] {
  const byId = new Map<string, string>();
  const walk = (es: RouteEntry[]) => es.forEach((e) => (byId.set(e.index ? e.file : e.id ?? e.file, e.file), e.children && walk(e.children)));
  walk(routesConfig as unknown as RouteEntry[]);
  return (matchRoutes(toRouteObjects(routesConfig as unknown as RouteEntry[]), pathname) ?? []).map((m) => byId.get(m.route.id!)!);
}

describe("routes", () => {
  it("top-level only: /api/sidekick/tools/:tool → routes/sidekick-tool.tsx; no /demo or /app equivalent", () => {
    expect(filesFor("/api/sidekick/tools/ot_help")).toEqual(["routes/sidekick-tool.tsx"]);
    for (const p of ["/demo/api/sidekick/tools/ot_help", "/app/api/sidekick/tools/ot_help", "/demo/sidekick/tools/ot_help", "/app/sidekick/tools/ot_help"]) {
      expect(filesFor(p), p).not.toContain("routes/sidekick-tool.tsx");
    }
    // Файл змонтовано рівно один раз (і не в макетах).
    const all: Array<{ file: string; depth: number }> = [];
    const walk = (es: RouteEntry[], depth: number) => es.forEach((e) => (all.push({ file: e.file, depth }), e.children && walk(e.children, depth + 1)));
    walk(routesConfig as unknown as RouteEntry[], 0);
    expect(all.filter((r) => r.file === "routes/sidekick-tool.tsx")).toEqual([{ file: "routes/sidekick-tool.tsx", depth: 0 }]);
  });

  it("through React Router's request handler: OPTIONS reaches the loader, POST from the sandbox origin is not rejected by the CSRF check", async () => {
    const handleError = vi.fn();
    const build = {
      routes: {
        root: { id: "root", path: "", module: { default: () => null } },
        "routes/sidekick-tool": { id: "routes/sidekick-tool", parentId: "root", path: "api/sidekick/tools/:tool", module: route },
        "routes/probe": { id: "routes/probe", parentId: "root", path: "probe", module: { default: () => null, action: () => ({ ok: true }) } },
      },
      entry: { module: { default: () => new Response("document"), handleError } },
      assets: { routes: {}, version: "test", entry: { module: "", imports: [] }, url: "" },
      basename: "/",
      publicPath: "/",
      assetsBuildDirectory: "",
      future: {},
      ssr: true,
      isSpaMode: false,
      prerender: [],
      routeDiscovery: { mode: "initial", manifestPath: "/__manifest" },
    } as unknown as ServerBuild;
    const handler = createRequestHandler(build, "test");

    const pre = await handler(request({ method: "OPTIONS", token: null }));
    expect(pre.status).toBe(204);
    expect(pre.headers.get("Access-Control-Allow-Origin")).toBe("*");

    const ok = await handler(request({ tool: "ot_help", body: JSON.stringify({ query: "накладна" }) }));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Access-Control-Allow-Origin")).toBe("*");
    commandToolByName("ot_help")!.output.parse(await ok.json());

    const denied = await handler(request({ origin: "https://evil.test", body: "{}" }));
    expect(denied.status).toBe(403);
    expect((await handler(request({ method: "GET" }))).status).toBe(405);
    // Контроль: та сама збірка відхиляє чужий Origin для сторінки з action — перевірка CSRF у обробнику справді є.
    expect((await handler(new Request(`${APP_URL}/probe`, { method: "POST", headers: { Origin: EXT }, body: "x" }))).status).toBe(400);
  });
});

describe("journal row on every outcome (aggregate)", () => {
  it("each request in a mixed sequence adds exactly one row with the expected outcome", async () => {
    const cases: Array<[() => Promise<Response>, string]> = [
      [() => call({ method: "OPTIONS", token: null }), "ok"],
      [() => call({ method: "GET" }), "method_not_allowed"],
      [() => call({ origin: "https://evil.test", body: "{}" }), "origin_denied"],
      [() => post("ot_help", {}, { token: "tok-unknown" }), "unauthenticated"],
      [() => post("ot_help", {}, { token: "tok-empty" }), "unauthenticated"],
      [() => post("ot_nope", {}), "unknown_tool"],
      [() => call({ body: JSON.stringify({ query: "x".repeat(9000) }) }), "too_large"],
      [() => call({ body: "{oops" }), "invalid"],
      [() => post("ot_help", { query: 1 }), "invalid"],
      [() => post("ot_finance_summary", { period: "thisMonth" }, { token: "tok-staff" }), "forbidden"],
      [() => post("ot_order_status", { orderNumber: "#99999999" }), "not_found"],
      [() => post("ot_help", { query: "накладна" }), "ok"],
    ];
    for (const [run, outcome] of cases) {
      const { row } = await journaled(run);
      expect(row.outcome).toBe(outcome);
      expect(row.channel).toBe("sidekick");
    }
  });
});
