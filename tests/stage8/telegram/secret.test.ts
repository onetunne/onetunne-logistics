/**
 * Етап 8 (S8-1B): секрет вебхука — docs/stage8-design.md §5.1 (T24: 1–256 символів [A-Za-z0-9_-]; T25: заголовок
 * X-Telegram-Bot-Api-Secret-Token). Секрет = base64url(HMAC-SHA256(токен, "onetunne-telegram-webhook-v1")).
 */
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { TELEGRAM_LIMITS } from "~/integrations/telegram/limits";
import { TELEGRAM_SECRET_HEADER, verifyWebhookSecret, webhookSecretFor } from "~/integrations/telegram/secret.server";
import { TOKEN } from "./helpers";

describe("webhook secret", () => {
  it("is base64url(HMAC-SHA256(token, label)): 43 chars of the T24 charset, deterministic, bound to the token", () => {
    const secret = webhookSecretFor(TOKEN);
    expect(secret).toBe(createHmac("sha256", TOKEN).update("onetunne-telegram-webhook-v1").digest("base64url"));
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(secret).toMatch(TELEGRAM_LIMITS.secretTokenRe);
    expect(secret.length).toBeLessThanOrEqual(TELEGRAM_LIMITS.secretTokenMaxLength);
    expect(webhookSecretFor(TOKEN)).toBe(secret);
    expect(webhookSecretFor(`${TOKEN}x`)).not.toBe(secret);
    expect(secret).not.toContain(TOKEN.split(":")[1]!.slice(0, 8));
    expect(TELEGRAM_SECRET_HEADER).toBe("X-Telegram-Bot-Api-Secret-Token");
  });

  it("an empty token has no secret (error without any token value); surrounding whitespace of the variable is ignored", () => {
    expect(() => webhookSecretFor("")).toThrow("Telegram bot token is not configured");
    expect(() => webhookSecretFor("  \n")).toThrow("Telegram bot token is not configured");
    expect(webhookSecretFor(`  ${TOKEN}\n`)).toBe(webhookSecretFor(TOKEN));
    expect(verifyWebhookSecret(webhookSecretFor(TOKEN), `${TOKEN}\n`)).toBe(true);
    expect(verifyWebhookSecret(webhookSecretFor(TOKEN), "   ")).toBe(false);
  });

  it("verification: only the exact secret of this token passes", () => {
    const secret = webhookSecretFor(TOKEN);
    expect(verifyWebhookSecret(secret, TOKEN)).toBe(true);
    const flipped = `${secret.slice(0, -1)}${secret.endsWith("A") ? "B" : "A"}`;
    expect(verifyWebhookSecret(flipped, TOKEN)).toBe(false);
    expect(verifyWebhookSecret(webhookSecretFor("7000000002:OtherFakeToken"), TOKEN)).toBe(false);
    expect(verifyWebhookSecret(TOKEN, TOKEN)).toBe(false); // сам токен — не секрет
    expect(verifyWebhookSecret(secret, "")).toBe(false);
  });

  it("missing header or a different length → false without throwing (timingSafeEqual is length-safe)", () => {
    const secret = webhookSecretFor(TOKEN);
    for (const header of [null, undefined, "", secret.slice(0, 42), `${secret}x`, "x".repeat(300), `${secret.slice(0, 41)}ї`]) {
      expect(() => verifyWebhookSecret(header, TOKEN)).not.toThrow();
      expect(verifyWebhookSecret(header, TOKEN)).toBe(false);
    }
  });
});
