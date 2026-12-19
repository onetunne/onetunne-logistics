/**
 * Аудит стабільності перед запуском — клієнт Shopify Admin API для фонових завдань:
 * - завислий запит GraphQL не тримає завдання (і, всередині транзакції, з'єднання з базою) без кінця: після
 *   SHOPIFY_GRAPHQL_TIMEOUT_MS — повторювана помилка TIMEOUT; сигнал передається бібліотеці Shopify (fetch його слухає);
 * - збій оновлення офлайн-токена бібліотека кидає як Response (не Error) — перетворюється на зрозумілу ShopifyApiError
 *   (раніше в журналі й jobs.last_error було «[object Response]»).
 */
import { describe, expect, it } from "vitest";
import {
  offlineSessionError,
  SHOPIFY_GRAPHQL_TIMEOUT_MS,
  ShopifyApiError,
  wrapAdminGraphql,
} from "~/integrations/shopify/admin-client.server";
import { isRetryable, jobErrorMessage } from "~/modules/jobs/worker.server";

const QUERY = "#graphql\n query OtShopName { shop { name } }";

describe("Shopify GraphQL request timeout", () => {
  it("passes an abort signal to the library and turns a hung request into a retryable TIMEOUT error", async () => {
    expect(SHOPIFY_GRAPHQL_TIMEOUT_MS).toBe(60_000);
    let seen: AbortSignal | undefined;
    const admin = wrapAdminGraphql(
      (_query, options) =>
        new Promise((_resolve, reject) => {
          seen = options?.signal;
          // Як fetch: відповіді немає, доки сигнал не скасує запит.
          options?.signal?.addEventListener("abort", () => reject(new Error("Http request error, no response available: aborted")));
        }),
      { timeoutMs: 50 },
    );
    const started = Date.now();
    const err = await admin(QUERY).catch((e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(seen).toBeInstanceOf(AbortSignal);
    expect(err).toBeInstanceOf(ShopifyApiError);
    expect(err).toMatchObject({ code: "TIMEOUT", retryable: true });
    expect(isRetryable(err)).toBe(true);
    expect(jobErrorMessage(err)).toBe("Shopify request timed out after 0 s [TIMEOUT]");
  });

  it("a normal response is unaffected; variables and the signal both reach the library", async () => {
    let got: { variables?: Record<string, unknown>; signal?: AbortSignal } | undefined;
    const admin = wrapAdminGraphql(async (_q, options) => {
      got = options;
      return { json: async () => ({ data: { shop: { name: "Demo" } } }) };
    });
    expect(await admin<{ shop: { name: string } }>(QUERY, { a: 1 })).toEqual({ shop: { name: "Demo" } });
    expect(got?.variables).toEqual({ a: 1 });
    expect(got?.signal?.aborted).toBe(false);
  });

  it("a network failure before the timeout keeps the NETWORK classification", async () => {
    const admin = wrapAdminGraphql(async () => {
      throw new Error("Http request error, no response available: ECONNRESET");
    });
    const err = await admin(QUERY).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "NETWORK", retryable: true });
  });
});

describe("offline token refresh failures thrown as Response by the Shopify library", () => {
  it("an invalid refresh token becomes a clear retryable error (owner opens the app to renew access)", () => {
    // Як у бібліотеці (helpers/refresh-token): підклас Response зі статусом 500.
    class InvalidRefreshTokenResponse extends Response {
      constructor() {
        super(undefined, { status: 500, statusText: "Internal Server Error" });
      }
    }
    const err = offlineSessionError(new InvalidRefreshTokenResponse());
    expect(err).toBeInstanceOf(ShopifyApiError);
    expect(err).toMatchObject({ code: "TOKEN_REFRESH_INVALID", retryable: true });
    expect(jobErrorMessage(err)).toContain("open the app in Shopify admin");
    expect(jobErrorMessage(err)).not.toContain("[object Response]");
  });

  it("any other refresh failure (bare Response 500) → TOKEN_REFRESH_FAILED with the HTTP status", () => {
    const err = offlineSessionError(new Response(undefined, { status: 500 }));
    expect(err).toMatchObject({ code: "TOKEN_REFRESH_FAILED", retryable: true });
    expect(jobErrorMessage(err)).toBe("Shopify access token refresh failed (HTTP 500) [TOKEN_REFRESH_FAILED]");
  });

  it("other errors pass through unchanged", () => {
    const e = new Error("Could not find a session for shop x.myshopify.com");
    expect(offlineSessionError(e)).toBe(e);
  });
});
