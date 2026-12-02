/**
 * Етап 7 (S7-4): безпечний доступ до App Bridge (app/lib/app-bridge.client.ts) — docs/stage7-design.md §3, §10.
 * window.shopify імітується (vi.stubGlobal); у демо/на сервері його немає → null/false.
 */
import type { ShopifyGlobal } from "@shopify/app-bridge-types";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appBridgeReady,
  getAppBridge,
  getIntents,
  getSidekick,
  getTools,
  isSidekickEnabled,
  launchSidekick,
  type AppBridgeLike,
} from "~/lib/app-bridge.client";
import { SIDEKICK_LIMITS } from "~/modules/commands/limits";

/** Типи збігаються з офіційними (@shopify/app-bridge-types 0.7.5): справжній ShopifyGlobal підходить як AppBridgeLike. */
const asLike = (g: ShopifyGlobal): AppBridgeLike => g;
void asLike;

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubShopify(shopify: unknown) {
  vi.stubGlobal("window", { shopify });
}

describe("getAppBridge / getSidekick / getIntents / getTools", () => {
  it("no window (server render) or no window.shopify (demo) → null everywhere", async () => {
    expect(typeof window).toBe("undefined");
    expect(getAppBridge()).toBeNull();
    expect(getSidekick()).toBeNull();
    expect(getIntents()).toBeNull();
    expect(getTools()).toBeNull();
    expect(await appBridgeReady()).toBeNull();
    stubShopify(undefined);
    expect(getAppBridge()).toBeNull();
    stubShopify("not an object");
    expect(getAppBridge()).toBeNull();
  });

  it("partial objects are not trusted: methods must be functions", () => {
    stubShopify({ sidekick: { isEnabled: true, launch: () => {} }, intents: { request: {} }, tools: { register: "x" } });
    expect(getSidekick()).toBeNull();
    expect(getIntents()).toBeNull();
    expect(getTools()).toBeNull();
    stubShopify({ sidekick: { isEnabled: async () => true, launch: async () => ({ id: "c" }) }, intents: { request: { value: null, subscribe: () => () => {} } }, tools: { register: () => () => {} } });
    expect(getSidekick()).not.toBeNull();
    expect(getIntents()).not.toBeNull();
    expect(getTools()).not.toBeNull();
  });
});

describe("isSidekickEnabled", () => {
  it("false when shopify or shopify.sidekick is undefined", async () => {
    expect(await isSidekickEnabled()).toBe(false);
    stubShopify({});
    expect(await isSidekickEnabled()).toBe(false);
  });

  it("false when isEnabled resolves false / a non-boolean, or rejects; true only for true", async () => {
    for (const [impl, expected] of [
      [async () => false, false],
      [async () => "yes", false],
      [async () => 1, false],
      [async () => Promise.reject(new Error("mobile")), false],
      [() => {
        throw new Error("sync throw");
      }, false],
      [async () => true, true],
    ] as const) {
      stubShopify({ ready: Promise.resolve(), sidekick: { isEnabled: impl, launch: vi.fn() } });
      expect(await isSidekickEnabled()).toBe(expected);
    }
  });

  it("waits for shopify.ready; a rejected ready does not throw", async () => {
    let resolveReady: () => void = () => {};
    const ready = new Promise<void>((r) => {
      resolveReady = r;
    });
    const isEnabled = vi.fn(async () => true);
    stubShopify({ ready, sidekick: { isEnabled, launch: vi.fn() } });
    const p = isSidekickEnabled();
    await new Promise((r) => setTimeout(r, 0));
    expect(isEnabled).not.toHaveBeenCalled();
    resolveReady();
    expect(await p).toBe(true);
    const rejected = Promise.reject(new Error("no"));
    rejected.catch(() => {});
    stubShopify({ ready: rejected, sidekick: { isEnabled, launch: vi.fn() } });
    expect(await isSidekickEnabled()).toBe(true);
  });
});

describe("launchSidekick", () => {
  it("calls launch exactly once with { message } (trimmed) → sent", async () => {
    const launch = vi.fn(async () => ({ id: "conv-1" }));
    stubShopify({ sidekick: { isEnabled: async () => true, launch } });
    expect(await launchSidekick("  Which orders have no waybill?  ")).toEqual({ status: "sent" });
    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenCalledWith({ message: "Which orders have no waybill?" });
  });

  it("`sidekick.launch:` error → refused with Shopify's reason (one line, ≤ 200 chars); never retried", async () => {
    const launch = vi.fn(async () => {
      throw new Error(`sidekick.launch: prompt rejected\n  ${"x".repeat(400)}`);
    });
    stubShopify({ sidekick: { isEnabled: async () => true, launch } });
    const out = await launchSidekick("Question?");
    expect(out.status).toBe("refused");
    const reason = out.status === "refused" ? out.reason : "";
    expect(reason.startsWith("prompt rejected x")).toBe(true);
    expect(reason.length).toBeLessThanOrEqual(200);
    expect(reason).not.toMatch(/\n/);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it("any other error (network, rate limit, non-Error) → uncertain («may have been sent»); never retried", async () => {
    for (const thrown of [new Error("Failed to fetch"), new TypeError("x"), "rate limited", { code: 429 }, null]) {
      const launch = vi.fn(async () => {
        throw thrown;
      });
      stubShopify({ sidekick: { isEnabled: async () => true, launch } });
      expect(await launchSidekick("Question?")).toEqual({ status: "uncertain" });
      expect(launch).toHaveBeenCalledTimes(1);
    }
  });

  it("no Sidekick, empty or > 5 500 characters → unavailable without calling launch", async () => {
    expect(await launchSidekick("Question?")).toEqual({ status: "unavailable" });
    const launch = vi.fn(async () => ({ id: "c" }));
    stubShopify({ sidekick: { isEnabled: async () => true, launch } });
    expect(await launchSidekick("   ")).toEqual({ status: "unavailable" });
    expect(await launchSidekick("q".repeat(SIDEKICK_LIMITS.launchMessageMaxChars + 1))).toEqual({ status: "unavailable" });
    expect(launch).not.toHaveBeenCalled();
    expect(await launchSidekick("q".repeat(SIDEKICK_LIMITS.launchMessageMaxChars))).toEqual({ status: "sent" });
  });
});
