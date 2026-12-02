/**
 * Етап 7 (S7-4): намір Sidekick (app/hooks/use-sidekick-intent.ts) — docs/stage7-design.md §6.
 * null → нічого; підтвердження → response.ok({ operationId | shipmentId }) рівно раз; скасування → response.closed();
 * хук ніколи не переходить на іншу сторінку (шлях не змінюється).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "./hook-runtime";

const m = vi.hoisted(() => ({ navigate: null as null | ((...a: unknown[]) => void), pathname: "/app/sidekick/shipment/x" }));

vi.mock("react", async (importOriginal) => {
  const real = await importOriginal<typeof import("react")>();
  const { hooks } = await import("./hook-runtime");
  return { ...real, ...hooks, default: { ...real, ...hooks } };
});
vi.mock("react-router", async (importOriginal) => {
  const real = await importOriginal<typeof import("react-router")>();
  return { ...real, useNavigate: () => m.navigate, useLocation: () => ({ pathname: m.pathname, search: "", hash: "", state: null, key: "k" }) };
});

const { useSidekickIntent, intentDefinitionFor, intentResultPayload } = await import("~/hooks/use-sidekick-intent");
type Intent = ReturnType<typeof useSidekickIntent>;

const OP = "6f1d2a4e-8b7c-4d3e-9f10-1a2b3c4d5e6f";
const SHIP = "0f8fad5b-d9cb-469f-a165-70867728950e";

function intents(initial: unknown) {
  const listeners = new Set<(v: unknown) => void>();
  const api = {
    request: {
      value: initial,
      subscribe: vi.fn((cb: (v: unknown) => void) => {
        listeners.add(cb);
        return unsubscribe;
      }),
    },
    response: { ok: vi.fn(async () => {}), closed: vi.fn(async () => {}), error: vi.fn(async () => {}) },
  };
  const unsubscribe = vi.fn(() => {
    listeners.clear();
  });
  const emit = (v: unknown) => {
    api.request.value = v;
    for (const l of listeners) l(v);
  };
  return { api, emit, unsubscribe };
}

beforeEach(() => {
  m.navigate = vi.fn();
  m.pathname = "/app/sidekick/shipment/x";
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useSidekickIntent", () => {
  it("without App Bridge (demo / server): phase none, complete/close are no-ops", async () => {
    const r = mount(() => useSidekickIntent());
    await r.flush();
    expect(r.result.request).toBeNull();
    expect(r.result.phase).toBe("none");
    expect(await r.result.complete({ shipmentId: SHIP })).toBe(false);
    expect(await r.result.close()).toBe(false);
  });

  it("request.value null (page opened from a link, not an intent) → no-op: response is never called", async () => {
    const it = intents(null);
    vi.stubGlobal("window", { shopify: { intents: it.api } });
    const r = mount(() => useSidekickIntent());
    await r.flush();
    expect(r.result.phase).toBe("none");
    expect(await r.result.complete({ operationId: OP })).toBe(false);
    expect(await r.result.close()).toBe(false);
    expect(it.api.response.ok).not.toHaveBeenCalled();
    expect(it.api.response.closed).not.toHaveBeenCalled();
  });

  it("intent value → pending with the catalog definition; confirm → response.ok({ shipmentId }) exactly once", async () => {
    const it = intents({ action: "edit", type: "application/shipment", value: { id: `gid://onetunne/Shipment/${SHIP}` } });
    vi.stubGlobal("window", { shopify: { intents: it.api } });
    const r = mount(() => useSidekickIntent());
    await r.flush();
    expect(r.result.phase).toBe("pending");
    expect(r.result.definition?.id).toBe("shipment_edit");
    expect(await r.result.complete({ shipmentId: SHIP.toUpperCase() })).toBe(true);
    await r.flush();
    expect(it.api.response.ok).toHaveBeenCalledTimes(1);
    expect(it.api.response.ok).toHaveBeenCalledWith({ shipmentId: SHIP });
    expect(r.result.phase).toBe("answered");
    // Повторно — нічого (одна відповідь на намір).
    expect(await r.result.complete({ shipmentId: SHIP })).toBe(false);
    expect(await r.result.close()).toBe(false);
    expect(it.api.response.ok).toHaveBeenCalledTimes(1);
    expect(it.api.response.closed).not.toHaveBeenCalled();
  });

  it("bulk page: confirm → response.ok({ operationId })", async () => {
    const it = intents({ action: "create", type: "application/shipment", value: { country: "DE" } });
    vi.stubGlobal("window", { shopify: { intents: it.api } });
    const r = mount(() => useSidekickIntent());
    await r.flush();
    expect(r.result.definition?.id).toBe("shipment_create");
    expect(await r.result.complete({ operationId: OP })).toBe(true);
    expect(it.api.response.ok).toHaveBeenCalledWith({ operationId: OP });
  });

  it("cancel → response.closed() once", async () => {
    const it = intents({ action: "create", type: "application/packing-slip", value: {} });
    vi.stubGlobal("window", { shopify: { intents: it.api } });
    const r = mount(() => useSidekickIntent());
    await r.flush();
    expect(r.result.definition?.id).toBe("packing_slip_create");
    expect(await r.result.close()).toBe(true);
    expect(await r.result.close()).toBe(false);
    expect(it.api.response.closed).toHaveBeenCalledTimes(1);
    expect(it.api.response.ok).not.toHaveBeenCalled();
  });

  it("the ok payload is only one internal uuid: extra fields, non-uuid values and PII are refused (nothing sent)", async () => {
    const it = intents({ action: "edit", type: "application/shipment" });
    vi.stubGlobal("window", { shopify: { intents: it.api } });
    const r = mount(() => useSidekickIntent());
    await r.flush();
    const bad = [
      { shipmentId: SHIP, orderNumber: "#1850" },
      { shipmentId: "Олена Вигадана" },
      { shipmentId: "fake.person@example.test" },
      { operationId: 42 },
      { waybillNumber: SHIP },
      {},
      null,
    ];
    for (const b of bad) expect(await r.result.complete(b as never), JSON.stringify(b)).toBe(false);
    expect(it.api.response.ok).not.toHaveBeenCalled();
    expect(intentResultPayload({ operationId: OP })).toEqual({ operationId: OP });
  });

  it("a rejected response → phase failed (no retry)", async () => {
    const it = intents({ action: "edit", type: "application/shipment" });
    it.api.response.ok = vi.fn(async () => {
      throw new Error("closed");
    });
    vi.stubGlobal("window", { shopify: { intents: it.api } });
    const r = mount(() => useSidekickIntent());
    await r.flush();
    expect(await r.result.complete({ shipmentId: SHIP })).toBe(false);
    await r.flush();
    expect(r.result.phase).toBe("failed");
    expect(await r.result.complete({ shipmentId: SHIP })).toBe(false);
    expect(it.api.response.ok).toHaveBeenCalledTimes(1);
  });

  it("subscribes to request changes and unsubscribes on unmount", async () => {
    const it = intents(null);
    vi.stubGlobal("window", { shopify: { intents: it.api } });
    const r = mount(() => useSidekickIntent());
    await r.flush();
    expect(it.api.request.subscribe).toHaveBeenCalledTimes(1);
    it.emit({ action: "create", type: "application/invoice", value: { orderNumbers: ["#1850"] } });
    await r.flush();
    expect(r.result.phase).toBe("pending");
    expect(r.result.definition?.id).toBe("invoice_create");
    r.unmount();
    expect(it.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("the pathname never changes during the intent flow: the hook never navigates", async () => {
    const it = intents({ action: "edit", type: "application/shipment" });
    vi.stubGlobal("window", { shopify: { intents: it.api } });
    const before = m.pathname;
    const r = mount(() => useSidekickIntent());
    await r.flush();
    await r.result.complete({ shipmentId: SHIP });
    await r.flush();
    expect(m.navigate).not.toHaveBeenCalled();
    expect(m.pathname).toBe(before);
    // Сам модуль хука не використовує навігацію.
    const fs = await import("node:fs");
    const src = fs.readFileSync("app/hooks/use-sidekick-intent.ts", "utf8");
    expect(src).not.toMatch(/useNavigate|navigate\(|window\.location|location\.(href|assign|replace)|redirect\(/);
  });

  it("intentDefinitionFor: unknown type/action → null", () => {
    expect(intentDefinitionFor(null)).toBeNull();
    expect(intentDefinitionFor({ type: "shopify/Order", action: "edit" })).toBeNull();
    expect(intentDefinitionFor({ type: "application/shipment", action: "delete" })).toBeNull();
    expect(intentDefinitionFor({ type: "application/invoice", action: "create" })?.id).toBe("invoice_create");
  });
});

// Тип відповіді наміру — лише два варіанти (компіляція).
const _typeCheck: Parameters<Intent["complete"]>[0][] = [{ operationId: OP }, { shipmentId: SHIP }];
void _typeCheck;
