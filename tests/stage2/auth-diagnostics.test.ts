/**
 * 401 у вбудованому застосунку: діагностика причини відмови Session Token (лише журнал) і обрізання пробілів у ключах
 * Shopify зі змінних середовища. Причини звірено з тією самою перевіркою, що робить бібліотека (@shopify/shopify-api).
 */
import "@shopify/shopify-api/adapters/node";
import { createHmac } from "node:crypto";
import { ApiVersion, shopifyApi } from "@shopify/shopify-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readEnv } from "~/lib/env.server";
import { logger } from "~/lib/logger.server";
import { authenticateAdminLogged, diagnoseSessionToken, sessionTokenOf } from "~/server/shopify-auth-diagnostics.server";

const API_KEY = "3df36a3d3f36b84b2c5428ae57338667";
const SECRET = "test-secret-of-main-app";
const SHOP = "onetunne.myshopify.com";
const NOW = 1_800_000_000_000;

function b64(v: unknown) {
  return Buffer.from(JSON.stringify(v)).toString("base64url");
}

function token(over: Record<string, unknown> = {}, secret = SECRET) {
  const h = b64({ alg: "HS256", typ: "JWT" });
  const s = Math.floor(NOW / 1000);
  const p = b64({
    iss: `https://${SHOP}/admin`,
    dest: `https://${SHOP}`,
    aud: API_KEY,
    sub: "1234567",
    exp: s + 60,
    nbf: s - 5,
    iat: s - 5,
    jti: "x",
    sid: "y",
    ...over,
  });
  const sig = createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url");
  return `${h}.${p}.${sig}`;
}

const server = { apiKey: API_KEY, apiSecret: SECRET };

describe("diagnoseSessionToken", () => {
  it("valid token → token_valid_exchange_rejected (signature/aud fine; Token Exchange is the failing step)", () => {
    expect(diagnoseSessionToken(token(), server, NOW)).toEqual({
      reason: "token_valid_exchange_rejected",
      shop: SHOP,
      tokenAudPrefix: "3df36a3d",
    });
  });

  it("secret of another app (or with a trailing space) → signature_mismatch", () => {
    expect(diagnoseSessionToken(token({}, "other-app-secret"), server, NOW).reason).toBe("signature_mismatch");
    expect(diagnoseSessionToken(token(), { ...server, apiSecret: `${SECRET} ` }, NOW).reason).toBe("signature_mismatch");
  });

  it("token issued to the old test app → audience_mismatch with its key prefix", () => {
    const d = diagnoseSessionToken(token({ aud: "373b834cb8858965b5eba33eb9234c7b" }), server, NOW);
    expect(d).toMatchObject({ reason: "audience_mismatch", tokenAudPrefix: "373b834c" });
  });

  it("expired / not yet valid honour the library's 10 s tolerance", () => {
    const s = Math.floor(NOW / 1000);
    expect(diagnoseSessionToken(token({ exp: s - 11 }), server, NOW).reason).toBe("expired");
    expect(diagnoseSessionToken(token({ exp: s - 9 }), server, NOW).reason).toBe("token_valid_exchange_rejected");
    expect(diagnoseSessionToken(token({ nbf: s + 11 }), server, NOW).reason).toBe("not_yet_valid");
  });

  it("missing / malformed / wrong destination", () => {
    expect(diagnoseSessionToken(null, server, NOW).reason).toBe("missing");
    expect(diagnoseSessionToken("abc.def.ghi", server, NOW).reason).toBe("malformed");
    expect(diagnoseSessionToken("abc", server, NOW).reason).toBe("malformed");
    expect(diagnoseSessionToken(token({ iss: "https://evil.example/admin" }), server, NOW).reason).toBe("invalid_destination");
  });

  it("agrees with the real Shopify library: accepted ⇔ token_valid_*", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    try {
      const api = shopifyApi({
        apiKey: API_KEY,
        apiSecretKey: SECRET,
        apiVersion: ApiVersion.October25,
        hostName: "example.onrender.com",
        isEmbeddedApp: true,
        logger: { level: 0 },
      });
      const cases = [token(), token({}, "other"), token({ aud: "373b834cb8858965b5eba33eb9234c7b" }), token({ exp: Math.floor(NOW / 1000) - 60 })];
      for (const t of cases) {
        const accepted = await api.session.decodeSessionToken(t).then(() => true, () => false);
        expect(diagnoseSessionToken(t, server, NOW).reason === "token_valid_exchange_rejected").toBe(accepted);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("sessionTokenOf", () => {
  it("prefers the Authorization header (App Bridge bounce reload), then id_token", () => {
    expect(sessionTokenOf(new Request("https://a.test/app?id_token=p", { headers: { Authorization: "Bearer h" } }))).toEqual({ token: "h", via: "header" });
    expect(sessionTokenOf(new Request("https://a.test/app?id_token=p"))).toEqual({ token: "p", via: "param" });
    expect(sessionTokenOf(new Request("https://a.test/app"))).toEqual({ token: null, via: "none" });
  });
});

describe("authenticateAdminLogged", () => {
  afterEach(() => vi.restoreAllMocks());

  it("401: same Response rethrown; reason logged without token, secret or sub", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const rejected = new Response(undefined, { status: 401 });
    const t = token({}, "other-app-secret");
    const req = new Request(`https://a.test/app?shop=${SHOP}`, { headers: { Authorization: `Bearer ${t}` } });
    await expect(authenticateAdminLogged(() => Promise.reject(rejected), req, { ...server, route: "app" })).rejects.toBe(rejected);
    expect(warn).toHaveBeenCalledTimes(1);
    const [event, data] = warn.mock.calls[0]!;
    expect(event).toBe("shopify.auth_rejected");
    expect(data).toEqual({
      route: "app",
      reason: "signature_mismatch",
      via: "header",
      shop: SHOP,
      appKeyPrefix: "3df36a3d",
      serverKeyPrefix: "3df36a3d",
    });
    const text = JSON.stringify(data);
    expect(text).not.toContain(t);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("1234567");
  });

  it("success and non-401 responses pass through without logging", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const req = new Request("https://a.test/app");
    await expect(authenticateAdminLogged(() => Promise.resolve("ctx"), req, { ...server, route: "app" })).resolves.toBe("ctx");
    const redirect = new Response(null, { status: 302 });
    await expect(authenticateAdminLogged(() => Promise.reject(redirect), req, { ...server, route: "app" })).rejects.toBe(redirect);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("Shopify env values are trimmed", () => {
  it("trailing spaces / newline from a phone paste do not break the signature; APP_URL without trailing slash", () => {
    const env = readEnv({
      NODE_ENV: "production",
      SHOPIFY_API_KEY: ` ${API_KEY}\n`,
      SHOPIFY_API_SECRET: `${SECRET} \n`,
      SHOPIFY_APP_URL: "https://onetunne-logistics-shopify-test.onrender.com/ ",
      SCOPES: " write_orders,read_products ",
    } as NodeJS.ProcessEnv);
    expect(env.SHOPIFY_API_KEY).toBe(API_KEY);
    expect(env.SHOPIFY_API_SECRET).toBe(SECRET);
    expect(env.SHOPIFY_APP_URL).toBe("https://onetunne-logistics-shopify-test.onrender.com");
    expect(env.SCOPES).toBe("write_orders,read_products");
    expect(env.shopifyConfigured).toBe(true);
  });

  it("whitespace-only value counts as not set", () => {
    const env = readEnv({ NODE_ENV: "production", SHOPIFY_API_KEY: "  ", SHOPIFY_API_SECRET: "x", SHOPIFY_APP_URL: "https://a" } as NodeJS.ProcessEnv);
    expect(env.SHOPIFY_API_KEY).toBeUndefined();
    expect(env.shopifyConfigured).toBe(false);
  });
});
