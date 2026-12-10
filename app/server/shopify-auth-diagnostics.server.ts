/**
 * Діагностика відмов authenticate.admin (401) — лише ЖУРНАЛ, перевірку авторизації не змінює й не послаблює.
 *
 * Навіщо: бібліотека Shopify відповідає 401 без пояснення (причина — лише в debug-журналі бібліотеки). Причин кілька, і
 * виправляються вони по-різному: секрет не того застосунку (підпис), ключ не того застосунку (aud), годинник, відмова
 * Shopify в Token Exchange. Тут причина визначається з самого Session Token (JWT HS256) і пишеться в журнал Render
 * подією `shopify.auth_rejected`.
 *
 * Без секретів і персональних даних: токен, секрет і `sub` у журнал не потрапляють; лише код причини, домен магазину
 * (`*.myshopify.com` з поля dest), перші 8 символів публічного Client ID з токена й сервера.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { logger } from "~/lib/logger.server";

/** Той самий допуск годинника, що в @shopify/shopify-api (decodeSessionToken). */
export const SESSION_TOKEN_CLOCK_TOLERANCE_S = 10;

export type SessionTokenRejection =
  /** Токена немає ні в заголовку, ні в id_token. */
  | "missing"
  /** Не JWT або не HS256. */
  | "malformed"
  /** Підпис не сходиться з SHOPIFY_API_SECRET — секрет іншого застосунку, з пробілом або старий. */
  | "signature_mismatch"
  /** Токен виданий іншому застосунку (aud ≠ SHOPIFY_API_KEY). */
  | "audience_mismatch"
  | "expired"
  | "not_yet_valid"
  /** Поле dest/iss не адмінка магазину. */
  | "invalid_destination"
  /** Токен справжній — відмовив наступний крок (Token Exchange: застосунок не встановлено в магазині тощо). */
  | "token_valid_exchange_rejected";

export interface SessionTokenDiagnosis {
  reason: SessionTokenRejection;
  /** Домен магазину з токена (лише за правильного підпису або коли підпис не перевірявся). */
  shop: string | null;
  /** Перші 8 символів aud (публічний Client ID) — щоб порівняти з Dev Dashboard. */
  tokenAudPrefix: string | null;
}

function b64urlDecode(part: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]*$/.test(part)) return null;
  return Buffer.from(part, "base64url");
}

function parseJson(buf: Buffer | null): Record<string, unknown> | null {
  if (!buf) return null;
  try {
    const v: unknown = JSON.parse(buf.toString("utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function shopFromDest(dest: unknown): string | null {
  if (typeof dest !== "string") return null;
  try {
    const url = new URL(dest);
    return url.protocol === "https:" ? url.hostname : null;
  } catch {
    return null;
  }
}

/** Чиста функція: чому Session Token не пройшов би перевірку бібліотеки (або що він справжній). */
export function diagnoseSessionToken(
  token: string | null | undefined,
  server: { apiKey: string; apiSecret: string },
  nowMs: number = Date.now(),
): SessionTokenDiagnosis {
  if (!token) return { reason: "missing", shop: null, tokenAudPrefix: null };
  const parts = token.split(".");
  if (parts.length !== 3) return { reason: "malformed", shop: null, tokenAudPrefix: null };
  const [h, p, s] = parts as [string, string, string];
  const header = parseJson(b64urlDecode(h));
  const payload = parseJson(b64urlDecode(p));
  const sig = b64urlDecode(s);
  if (!header || !payload || !sig || header.alg !== "HS256") return { reason: "malformed", shop: null, tokenAudPrefix: null };

  const aud = typeof payload.aud === "string" ? payload.aud : null;
  const tokenAudPrefix = aud ? aud.slice(0, 8) : null;
  const shop = shopFromDest(payload.dest);

  const expected = createHmac("sha256", server.apiSecret).update(`${h}.${p}`).digest();
  if (expected.length !== sig.length || !timingSafeEqual(expected, sig)) {
    return { reason: "signature_mismatch", shop, tokenAudPrefix };
  }
  const nowS = nowMs / 1000;
  if (typeof payload.exp === "number" && nowS - SESSION_TOKEN_CLOCK_TOLERANCE_S > payload.exp) {
    return { reason: "expired", shop, tokenAudPrefix };
  }
  if (typeof payload.nbf === "number" && nowS + SESSION_TOKEN_CLOCK_TOLERANCE_S < payload.nbf) {
    return { reason: "not_yet_valid", shop, tokenAudPrefix };
  }
  if (aud !== server.apiKey) return { reason: "audience_mismatch", shop, tokenAudPrefix };
  if (!shop || (payload.iss !== `https://${shop}/admin` && payload.iss !== `${shop}/admin`)) {
    return { reason: "invalid_destination", shop, tokenAudPrefix };
  }
  return { reason: "token_valid_exchange_rejected", shop, tokenAudPrefix };
}

/** Session Token запиту так само, як його бере бібліотека: заголовок Authorization: Bearer … або параметр id_token. */
export function sessionTokenOf(request: Request): { token: string | null; via: "header" | "param" | "none" } {
  const auth = request.headers.get("authorization");
  const bearer = auth?.match(/^Bearer (.+)$/i)?.[1]?.trim();
  if (bearer) return { token: bearer, via: "header" };
  const param = new URL(request.url).searchParams.get("id_token");
  return param ? { token: param, via: "param" } : { token: null, via: "none" };
}

/**
 * Обгортка authenticate.admin: результат і кинуті відповіді — без змін; лише для 401 пише в журнал причину.
 * Помилка самої діагностики ніколи не змінює відповідь.
 */
export async function authenticateAdminLogged<T>(
  authenticate: (request: Request) => Promise<T>,
  request: Request,
  server: { apiKey: string; apiSecret: string; route: string },
): Promise<T> {
  try {
    return await authenticate(request);
  } catch (thrown) {
    if (thrown instanceof Response && thrown.status === 401) {
      try {
        const { token, via } = sessionTokenOf(request);
        const d = diagnoseSessionToken(token, server);
        logger.warn("shopify.auth_rejected", {
          route: server.route,
          reason: d.reason,
          via,
          shop: d.shop,
          appKeyPrefix: d.tokenAudPrefix,
          serverKeyPrefix: server.apiKey.slice(0, 8),
        });
      } catch {
        // діагностика не впливає на відповідь
      }
    }
    throw thrown;
  }
}
