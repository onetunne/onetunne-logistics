/**
 * Етап 7 (S7-4): підготовчі інструменти Sidekick (app/hooks/use-staging-tools.ts) — docs/stage7-design.md §5.1 №17–18,
 * §10 п. 1: shopify.tools.register / скасування при закритті сторінки; обробники лише готують стан сторінки — НІКОЛИ не
 * роблять не-GET запитів (шпигун fetch), не надсилають форм і не змінюють шлях сторінки.
 */
import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "./hook-runtime";

const m = vi.hoisted(() => ({
  pathname: "/app/bulk/waybills.create",
  search: "?status=awaiting_review&country=DE&intent=shipment_create&docs=labels",
  navigate: null as null | ((to: { pathname?: string; search?: string }, opts?: unknown) => Promise<void>),
}));

vi.mock("react", async (importOriginal) => {
  const real = await importOriginal<typeof import("react")>();
  const { hooks } = await import("./hook-runtime");
  return { ...real, ...hooks, default: { ...real, ...hooks } };
});
vi.mock("react-router", async (importOriginal) => {
  const real = await importOriginal<typeof import("react-router")>();
  return {
    ...real,
    useNavigate: () => m.navigate,
    useLocation: () => ({ pathname: m.pathname, search: m.search, hash: "", state: null, key: "k" }),
  };
});

const S = await import("~/hooks/use-staging-tools");
const { ACTION_TOOLS } = await import("~/modules/commands/catalog");

type Registered = Map<string, (input: Record<string, unknown>) => Promise<Record<string, unknown>>>;

function fakeTools(opts: { returnsOff?: boolean } = {}) {
  const registered: Registered = new Map();
  const offs = new Map<string, ReturnType<typeof vi.fn>>();
  const tools = {
    register: vi.fn((name: string, handler: (input: Record<string, unknown>) => Promise<Record<string, unknown>>) => {
      registered.set(name, handler);
      const off = vi.fn(() => registered.delete(name));
      offs.set(name, off);
      return opts.returnsOff === false ? undefined : off;
    }),
    unregister: vi.fn((name: string) => registered.delete(name)),
  };
  return { tools, registered, offs };
}

/** Шпигуни мережі: fetch (метод кожного виклику), XMLHttpRequest, sendBeacon. */
function networkSpies() {
  const calls: Array<{ url: string; method: string }> = [];
  const fetchSpy = vi.fn(async (url: unknown, init?: { method?: string }) => {
    calls.push({ url: String(url), method: (init?.method ?? "GET").toUpperCase() });
    return new Response("{}");
  });
  const xhr = vi.fn();
  const beacon = vi.fn(() => true);
  vi.stubGlobal("fetch", fetchSpy);
  vi.stubGlobal("XMLHttpRequest", xhr);
  vi.stubGlobal("navigator", { sendBeacon: beacon });
  return { calls, fetchSpy, xhr, beacon };
}

beforeEach(() => {
  m.pathname = "/app/bulk/waybills.create";
  m.search = "?status=awaiting_review&country=DE&intent=shipment_create&docs=labels";
  // Як клієнтська навігація React Router: лише GET запит даних того самого шляху.
  m.navigate = vi.fn(async (to: { pathname?: string; search?: string }) => {
    await fetch(`${to.pathname ?? m.pathname}.data${to.search ?? ""}`);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("registration", () => {
  it("the staging tools are exactly the catalog's action tools", () => {
    expect([...S.STAGING_TOOL_NAMES].sort()).toEqual(ACTION_TOOLS.map((t) => t.name).sort());
    for (const t of ACTION_TOOLS) expect(t.risk).toBe("stage");
  });

  it("registerStagingTools registers both tools; cleanup calls each unregister function once", () => {
    const { tools, registered, offs } = fakeTools();
    const cleanup = S.registerStagingTools(tools, ["ot_bulk_stage_filter", "ot_shipment_stage_action"], () => undefined);
    expect([...registered.keys()].sort()).toEqual(["ot_bulk_stage_filter", "ot_shipment_stage_action"]);
    cleanup();
    expect(registered.size).toBe(0);
    for (const off of offs.values()) expect(off).toHaveBeenCalledTimes(1);
    cleanup();
    for (const off of offs.values()) expect(off).toHaveBeenCalledTimes(1);
  });

  it("when register returns nothing, cleanup falls back to tools.unregister(name)", () => {
    const { tools, registered } = fakeTools({ returnsOff: false });
    const cleanup = S.registerStagingTools(tools, ["ot_shipment_stage_action", "ot_orders_find" as never], () => undefined);
    expect([...registered.keys()]).toEqual(["ot_shipment_stage_action"]);
    cleanup();
    expect(tools.unregister).toHaveBeenCalledWith("ot_shipment_stage_action");
    expect(registered.size).toBe(0);
  });

  it("useStagingTools: registers after shopify.ready, keeps one registration across re-renders, cleans up on unmount", async () => {
    const { tools, registered, offs } = fakeTools();
    vi.stubGlobal("window", { shopify: { ready: Promise.resolve(), tools } });
    const h1 = vi.fn(() => ({ staged: true, outcome: "staged", action: "cancel" }) as const);
    const h2 = vi.fn(() => ({ staged: false, outcome: "not_available", action: "cancel" }) as const);
    const r = mount((p: { h: typeof h1 }) => S.useStagingTools({ ot_shipment_stage_action: p.h }), { h: h1 });
    await r.flush();
    expect(tools.register).toHaveBeenCalledTimes(1);
    r.rerender({ h: h2 });
    await r.flush();
    expect(tools.register).toHaveBeenCalledTimes(1);
    // Обробник — з останнього рендера.
    expect(await registered.get("ot_shipment_stage_action")!({ action: "cancel" })).toEqual({ staged: false, outcome: "not_available", action: "cancel" });
    expect(h1).not.toHaveBeenCalled();
    r.unmount();
    expect(offs.get("ot_shipment_stage_action")).toHaveBeenCalledTimes(1);
    expect(registered.size).toBe(0);
  });

  it("unmount before App Bridge is ready → nothing is registered", async () => {
    const { tools } = fakeTools();
    let ready: () => void = () => {};
    vi.stubGlobal("window", { shopify: { ready: new Promise<void>((res) => (ready = res)), tools } });
    const r = mount(() => S.useStagingTools({ ot_shipment_stage_action: () => ({ staged: false, outcome: "not_on_page", action: "cancel" }) }));
    r.unmount();
    ready();
    await new Promise((res) => setTimeout(res, 5));
    expect(tools.register).not.toHaveBeenCalled();
  });

  it("no App Bridge (demo) → nothing happens", async () => {
    const r = mount(() => S.useStagingTools({ ot_shipment_stage_action: () => ({ staged: false, outcome: "not_on_page", action: "cancel" }) }));
    await r.flush();
    r.unmount();
  });
});

describe("handler wrapper (strict catalog schemas)", () => {
  it("invalid input → invalid_input; handler error or extra output field → staging_failed", async () => {
    const ok = S.wrapStagingHandler("ot_shipment_stage_action", () => () => ({ staged: true, outcome: "staged", action: "cancel" }) as const);
    await expect(ok({ action: "delete_everything" })).rejects.toThrow("invalid_input");
    await expect(ok({ action: "cancel", confirmed: true })).rejects.toThrow("invalid_input");
    expect(await ok({ action: "cancel" })).toEqual({ staged: true, outcome: "staged", action: "cancel" });
    const leaky = S.wrapStagingHandler("ot_shipment_stage_action", () => () => ({ staged: true, outcome: "staged", action: "cancel", waybillNumber: "X" }) as never);
    await expect(leaky({ action: "cancel" })).rejects.toThrow("staging_failed");
    const throws = S.wrapStagingHandler("ot_shipment_stage_action", () => () => {
      throw new Error("Олена Вигадана");
    });
    await expect(throws({ action: "cancel" })).rejects.toThrow(/^staging_failed$/);
    expect(() => S.wrapStagingHandler("ot_orders_find" as never, () => undefined)).toThrow();
  });
});

describe("ot_bulk_stage_filter (pure)", () => {
  const ctx = (over: Partial<Parameters<typeof S.stageBulkFilter>[1]> = {}) => ({
    kind: "waybills.create" as const,
    search: "?status=awaiting_review&country=DE&exclude=1850&intent=shipment_create&docs=labels",
    operationStarted: false,
    readyCount: 7,
    ...over,
  });

  it("merges fields into the current filter, adds exclusions, keeps intent/docs; output staged", () => {
    const r = S.stageBulkFilter({ country: "PL", excludeOrderNumbers: ["#1851", "1850"] } as never, ctx());
    expect(r.output).toEqual({ staged: true, outcome: "staged", kind: "waybills.create", readyCount: null });
    const p = new URLSearchParams(r.search!.slice(1));
    expect(p.get("status")).toBe("awaiting_review");
    expect(p.get("country")).toBe("PL");
    expect(p.get("exclude")).toBe("1850,1851");
    expect(p.get("intent")).toBe("shipment_create");
    expect(p.get("docs")).toBe("labels");
    expect(r.search).not.toMatch(/%2C/i);
  });

  it("clear resets the filter and the exclusions before applying the given fields", () => {
    const r = S.stageBulkFilter({ clear: true, orderNumbers: ["1850", "#1852"] } as never, ctx());
    const p = new URLSearchParams(r.search!.slice(1));
    expect(p.get("orders")).toBe("1850,1852");
    expect(p.has("status")).toBe(false);
    expect(p.has("country")).toBe(false);
    expect(p.has("exclude")).toBe(false);
    expect(p.get("intent")).toBe("shipment_create");
  });

  it("not on a bulk page / operation already started / too many exclusions → nothing changes", () => {
    expect(S.stageBulkFilter({ country: "PL" } as never, ctx({ kind: null }))).toEqual({
      output: { staged: false, outcome: "not_on_page", kind: null, readyCount: null },
      search: null,
    });
    expect(S.stageBulkFilter({ country: "PL" } as never, ctx({ operationStarted: true }))).toEqual({
      output: { staged: false, outcome: "operation_started", kind: "waybills.create", readyCount: 7 },
      search: null,
    });
    const many = Array.from({ length: 50 }, (_, i) => `${2000 + i}`);
    const r = S.stageBulkFilter({ excludeOrderNumbers: many } as never, ctx());
    expect(r).toEqual({ output: { staged: false, outcome: "invalid_for_kind", kind: "waybills.create", readyCount: 7 }, search: null });
  });

  it("an invalid current query is replaced only when clear is given (never «all orders» by accident)", () => {
    expect(S.stageBulkFilter({ country: "PL" } as never, ctx({ search: "?status=bogus" })).search).toBeNull();
    expect(S.stageBulkFilter({ country: "PL" } as never, ctx({ search: "?status=bogus" })).output.outcome).toBe("invalid_for_kind");
    const r = S.stageBulkFilter({ clear: true, country: "PL" } as never, ctx({ search: "?status=bogus" }));
    expect(new URLSearchParams(r.search!.slice(1)).get("country")).toBe("PL");
    expect(new URLSearchParams(r.search!.slice(1)).has("status")).toBe(false);
  });
});

describe("ot_shipment_stage_action (pure)", () => {
  const can = (allowed: string[]) => (p: string) => allowed.includes(p);
  it("staged only with the permissions the server checks and a visible button; never not-on-page while mounted", () => {
    const all = can(["waybills.manage", "waybills.create"]);
    expect(S.stageShipmentAction({ action: "reissue" }, { onPage: true, can: all, available: () => true })).toEqual({ staged: true, outcome: "staged", action: "reissue" });
    expect(S.stageShipmentAction({ action: "reissue" }, { onPage: true, can: can(["waybills.manage"]), available: () => true }).outcome).toBe("forbidden");
    expect(S.stageShipmentAction({ action: "cancel" }, { onPage: true, can: can(["waybills.create"]), available: () => true }).outcome).toBe("forbidden");
    expect(S.stageShipmentAction({ action: "reconcile" }, { onPage: true, can: all, available: () => false }).outcome).toBe("not_available");
    expect(S.stageShipmentAction({ action: "refresh_tracking" }, { onPage: false, can: all, available: () => true }).outcome).toBe("not_on_page");
    expect(Object.values(S.SHIPMENT_STAGE_TARGETS).map((t) => t.intent)).toEqual(["cancelWaybill", "reissueWaybill", "reconcile", "refreshTracking"]);
  });
});

describe("handlers never send anything except GET and never change the pathname", () => {
  it("bulk page: the registered handler navigates (GET) to the SAME pathname with replace; no non-GET request", async () => {
    const net = networkSpies();
    const { tools, registered } = fakeTools();
    vi.stubGlobal("window", { shopify: { ready: Promise.resolve(), tools } });
    const r = mount(() => S.useBulkStageFilterTool({ kind: "waybills.create", operationStarted: false, readyCount: 3 }));
    await r.flush();
    const out = await registered.get("ot_bulk_stage_filter")!({ country: "pl", excludeOrderNumbers: ["#1851"] });
    await r.flush();
    expect(out).toEqual({ staged: true, outcome: "staged", kind: "waybills.create", readyCount: null });
    expect(m.navigate).toHaveBeenCalledTimes(1);
    const [to, opts] = (m.navigate as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [{ pathname: string; search: string }, Record<string, unknown>];
    expect(to.pathname).toBe("/app/bulk/waybills.create");
    expect(Object.keys(to).sort()).toEqual(["pathname", "search"]);
    expect(new URLSearchParams(to.search.slice(1)).get("country")).toBe("PL");
    expect(opts).toEqual({ replace: true, preventScrollReset: true });
    expect(net.calls.length).toBe(1);
    expect(net.calls.every((c) => c.method === "GET")).toBe(true);
    expect(net.xhr).not.toHaveBeenCalled();
    expect(net.beacon).not.toHaveBeenCalled();
    // Операцію підтверджено — інструмент нічого не змінює.
    r.rerender();
    const r2 = mount(() => S.useBulkStageFilterTool({ kind: "waybills.create", operationStarted: true, readyCount: 3 }));
    await r2.flush();
    expect((await registered.get("ot_bulk_stage_filter")!({ country: "DE" })).outcome).toBe("operation_started");
    expect(m.navigate).toHaveBeenCalledTimes(1);
    r.unmount();
    r2.unmount();
  });

  it("shipment page: the registered handler only calls onStage (no request, no navigation)", async () => {
    const net = networkSpies();
    const { tools, registered } = fakeTools();
    vi.stubGlobal("window", { shopify: { ready: Promise.resolve(), tools } });
    const onStage = vi.fn();
    const r = mount(() => S.useShipmentStageActionTool({ can: () => true, available: (a) => a !== "reconcile", onStage }));
    await r.flush();
    expect(await registered.get("ot_shipment_stage_action")!({ action: "reissue" })).toEqual({ staged: true, outcome: "staged", action: "reissue" });
    expect(await registered.get("ot_shipment_stage_action")!({ action: "reconcile" })).toEqual({ staged: false, outcome: "not_available", action: "reconcile" });
    expect(onStage).toHaveBeenCalledTimes(1);
    expect(onStage).toHaveBeenCalledWith("reissue");
    expect(net.fetchSpy).not.toHaveBeenCalled();
    expect(m.navigate).not.toHaveBeenCalled();
    r.unmount();
  });

  it("source guard: the staging module has no request / form-submit / click / pathname APIs", () => {
    const src = fs.readFileSync("app/hooks/use-staging-tools.ts", "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    expect(src).not.toMatch(/\bfetch\s*\(|XMLHttpRequest|sendBeacon|useSubmit|useFetcher|\.submit\s*\(|requestSubmit|\.click\s*\(|method\s*:|window\.location|redirect\(/);
  });
});
