/**
 * Етап 7 (інтеграція I-A; S7-4 запит 2, S7-5 запити 1 і 3): сторінка /bulk/:kind у потоці наміру Sidekick — без DOM,
 * поверхневий рендер із середовищем хуків S7-4 (tests/stage7/client/hook-runtime.ts):
 * - після УСПІШНОГО підтвердження людиною — response.ok({ operationId }) рівно раз і лише поки намір чекає;
 * - «Закрити без змін» → response.closed(); без наміру (демо, звичайне відкриття) — нічого;
 * - ot_bulk_stage_filter реєструється; після підтвердження відповідає operation_started (фільтр не змінюється);
 * - банер «зайнято» не показує ВЛАСНУ операцію, прогрес якої на сторінці; кінцевий стан прогресу → один повторний
 *   loader (revalidate), щоб лічильники й банери оновились.
 * Серверні перевірки (дозволи, відбиток, актор) — tests/stage7/bulk/pages.test.ts і operations.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { elements, mount, textOf } from "../client/hook-runtime";

const OP = "6f1d2a4e-8b7c-4d3e-9f10-1a2b3c4d5e6f";
const OTHER = "0f8fad5b-d9cb-469f-a165-70867728950e";

const m = vi.hoisted(() => ({
  data: null as unknown,
  fetcher: null as unknown,
  search: "",
  navigate: null as null | ((...a: unknown[]) => void),
  revalidate: null as null | (() => void),
}));

vi.mock("react", async (importOriginal) => {
  const real = await importOriginal<typeof import("react")>();
  const { hooks } = await import("../client/hook-runtime");
  return { ...real, ...hooks, default: { ...real, ...hooks } };
});
vi.mock("react-router", async (importOriginal) => {
  const real = await importOriginal<typeof import("react-router")>();
  const shell = { mode: "production", basePath: "/app", actor: { id: "x", displayName: "x", role: "owner", permissions: [] }, nav: [], automation: { mode: "semi", globalPause: false }, openProblems: 0, demo: null };
  return {
    ...real,
    useLoaderData: () => m.data,
    useFetcher: () => m.fetcher,
    useRevalidator: () => ({ revalidate: m.revalidate, state: "idle" }),
    useLocation: () => ({ pathname: "/app/bulk/waybills.create", search: m.search, hash: "", state: null, key: "k" }),
    useNavigate: () => m.navigate,
    useRouteLoaderData: (id: string) => (id === "root" ? { locale: "uk" } : id === "routes/app-layout" ? shell : undefined),
  };
});

const page = await import("~/pages/bulk-operation");
const { DICTIONARIES } = await import("~/i18n");

type El = ReturnType<typeof elements>[number];
const byName = (tree: unknown, name: string): El | undefined => elements(tree).find((e) => typeof e.type === "function" && (e.type as { name?: string }).name === name);

function fetcher(data?: unknown, state = "idle") {
  return { state, data, Form: "form", submit: vi.fn(), load: vi.fn() };
}

function loaderData(over: Record<string, unknown> = {}) {
  return {
    kind: "waybills.create",
    mode: "production",
    filterValid: true,
    filter: {},
    filterQuery: "",
    explicitScope: false,
    exclude: [],
    operationId: null,
    dryRun: { matched: 3, excluded: 0, ready: 3, overflow: 0, blocked: 0, blockedByReason: [], blockedOrders: [], paidBlocked: 0, sampleReady: [], scanTruncated: false, scanLimit: 5000, forecast: null },
    documents: null,
    active: null,
    carrierReady: true,
    ...over,
  };
}

function sidekick(request: unknown) {
  const registered = new Map<string, (input: Record<string, unknown>) => Promise<Record<string, unknown>>>();
  const api = {
    ready: Promise.resolve(),
    intents: {
      request: { value: request, subscribe: vi.fn(() => () => {}) },
      response: { ok: vi.fn(async () => {}), closed: vi.fn(async () => {}) },
    },
    tools: {
      register: vi.fn((name: string, handler: (input: Record<string, unknown>) => Promise<Record<string, unknown>>) => {
        registered.set(name, handler);
        return () => registered.delete(name);
      }),
    },
  };
  vi.stubGlobal("window", { shopify: api, setInterval: vi.fn(() => 1), clearInterval: vi.fn() });
  return { api, registered };
}

const SHIPMENT_CREATE = { action: "create", type: "application/shipment", value: null, data: {} };
const CONFIRMED = { ok: true, intent: "confirm", operationId: OP };

beforeEach(() => {
  m.data = loaderData();
  m.fetcher = fetcher();
  m.search = "";
  m.navigate = vi.fn();
  m.revalidate = vi.fn();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Sidekick intent on /bulk/:kind", () => {
  it("successful confirmation → response.ok({ operationId }) exactly once, only after the person confirmed", async () => {
    const { api } = sidekick(SHIPMENT_CREATE);
    const r = mount(() => page.default());
    await r.flush();
    expect(api.intents.response.ok).not.toHaveBeenCalled();
    expect(byName(r.result, "SidekickIntentBanner")!.props.intent).toMatchObject({ phase: "pending" });
    m.fetcher = fetcher(CONFIRMED);
    r.rerender();
    await r.flush();
    expect(api.intents.response.ok).toHaveBeenCalledTimes(1);
    expect(api.intents.response.ok).toHaveBeenCalledWith({ operationId: OP });
    r.rerender();
    await r.flush();
    expect(api.intents.response.ok).toHaveBeenCalledTimes(1);
    expect(api.intents.response.closed).not.toHaveBeenCalled();
    expect(byName(r.result, "SidekickIntentBanner")!.props.intent).toMatchObject({ phase: "answered" });
  });

  it("progress opened by ?operation= (not confirmed on this page) does not answer the intent", async () => {
    const { api } = sidekick(SHIPMENT_CREATE);
    m.data = loaderData({ operationId: OP, active: { operationId: OP, mine: true, status: "running" } });
    const r = mount(() => page.default());
    await r.flush();
    r.rerender();
    await r.flush();
    expect(byName(r.result, "ConfirmPanel")!.props.progressId).toBe(OP);
    expect(api.intents.response.ok).not.toHaveBeenCalled();
    expect(byName(r.result, "SidekickIntentBanner")!.props.intent).toMatchObject({ phase: "pending" });
  });

  it("no intent (demo / ordinary link) or a refused confirmation → nothing is sent to Sidekick", async () => {
    const none = sidekick(null);
    m.fetcher = fetcher(CONFIRMED);
    const a = mount(() => page.default());
    await a.flush();
    expect(none.api.intents.response.ok).not.toHaveBeenCalled();
    vi.unstubAllGlobals();

    const refused = sidekick(SHIPMENT_CREATE);
    m.fetcher = fetcher({ ok: false, intent: "confirm", error: "bulkOp.refusal.digest_mismatch" });
    const b = mount(() => page.default());
    await b.flush();
    expect(refused.api.intents.response.ok).not.toHaveBeenCalled();
    vi.unstubAllGlobals();

    // Без App Bridge зовсім (демо): жодних помилок, банера наміру немає.
    m.fetcher = fetcher(CONFIRMED);
    const c = mount(() => page.default());
    await c.flush();
    expect(byName(c.result, "SidekickIntentBanner")!.props.intent).toMatchObject({ phase: "none" });
  });

  it("«Close without changes» while pending → response.closed(); the banner is translated", async () => {
    const { api } = sidekick(SHIPMENT_CREATE);
    const r = mount(() => page.default());
    await r.flush();
    const banner = byName(r.result, "SidekickIntentBanner")!;
    const view = (banner.type as (p: unknown) => unknown)(banner.props);
    expect(textOf(view)).toContain(DICTIONARIES.uk["bulkOp.sidekick.pending"]!);
    const close = elements(view).find((e) => typeof e.props.onClick === "function")!;
    expect(textOf(close)).toContain(DICTIONARIES.uk["bulkOp.sidekick.close"]!);
    (close.props.onClick as () => void)();
    await r.flush();
    expect(api.intents.response.closed).toHaveBeenCalledTimes(1);
    expect(api.intents.response.ok).not.toHaveBeenCalled();
    // Після відповіді «Закрити» більше не показується.
    r.rerender();
    const after = byName(r.result, "SidekickIntentBanner")!;
    expect(elements((after.type as (p: unknown) => unknown)(after.props)).some((e) => typeof e.props.onClick === "function")).toBe(false);
  });

  it("ot_bulk_stage_filter is registered; after a confirmation it answers operation_started and does not navigate", async () => {
    const { registered } = sidekick(SHIPMENT_CREATE);
    const r = mount(() => page.default());
    await r.flush();
    const handler = registered.get("ot_bulk_stage_filter");
    expect(handler).toBeTypeOf("function");
    expect(await handler!({ status: ["paid"] })).toMatchObject({ staged: true, outcome: "staged" });
    expect(m.navigate).toHaveBeenCalledWith({ pathname: "/app/bulk/waybills.create", search: "?status=paid" }, { replace: true, preventScrollReset: true });
    (m.navigate as ReturnType<typeof vi.fn>).mockClear();
    m.fetcher = fetcher(CONFIRMED);
    r.rerender();
    await r.flush();
    expect(await registered.get("ot_bulk_stage_filter")!({ status: ["paid"] })).toMatchObject({ staged: false, outcome: "operation_started" });
    expect(m.navigate).not.toHaveBeenCalled();
  });
});

describe("busy banner and progress refresh", () => {
  it("the busy banner is hidden for the person's own operation on the page and shown for another one", async () => {
    sidekick(null);
    m.data = loaderData({ active: { operationId: OP, mine: true, status: "queued" } });
    m.fetcher = fetcher(CONFIRMED);
    const r = mount(() => page.default());
    const busy = byName(r.result, "BusyBanner")!;
    expect(busy.props.progressId).toBe(OP);
    expect(mount(() => (busy.type as (p: unknown) => unknown)(busy.props)).result).toBeNull();
    // ?operation= (без підтвердження на цій сторінці) — те саме.
    m.fetcher = fetcher();
    m.data = loaderData({ operationId: OP, active: { operationId: OP, mine: true, status: "running" } });
    const viaQuery = byName(mount(() => page.default()).result, "BusyBanner")!;
    expect(mount(() => (viaQuery.type as (p: unknown) => unknown)(viaQuery.props)).result).toBeNull();
    // Інша операція (чи невидима працівнику — operationId null) — банер лишається.
    for (const active of [{ operationId: OTHER, mine: false, status: "running" }, { operationId: null, mine: false, status: "queued" }]) {
      m.data = loaderData({ active });
      m.fetcher = fetcher(CONFIRMED);
      const other = byName(mount(() => page.default()).result, "BusyBanner")!;
      const out = mount(() => (other.type as (p: unknown) => unknown)(other.props)).result;
      expect(textOf(out), JSON.stringify(active)).toContain(DICTIONARIES.uk["bulkOp.busy"]!);
    }
  });

  it("inline progress: a terminal status revalidates the page loader once; a live one does not", async () => {
    sidekick(null);
    m.fetcher = fetcher(CONFIRMED);
    const pageTree = mount(() => page.default()).result;
    const panel = byName(pageTree, "ConfirmPanel")!;
    expect(panel.props.progressId).toBe(OP);
    m.fetcher = fetcher();
    const progress = mount(() => (panel.type as (p: unknown) => unknown)(panel.props)).result as El;
    expect((progress.type as { name?: string }).name).toBe("InlineProgress");
    const counts = { pending: 0, done: 3, skipped: 0, failed: 0, alreadyExists: 0 };

    m.fetcher = fetcher({ detail: { live: true, operation: { status: "running", counts: { ...counts, pending: 2, done: 1 } } } });
    const live = mount(() => (progress.type as (p: unknown) => unknown)(progress.props));
    await live.flush();
    expect(m.revalidate).not.toHaveBeenCalled();

    m.fetcher = fetcher({ detail: { live: false, operation: { status: "completed", counts } } });
    live.rerender();
    await live.flush();
    expect(m.revalidate).toHaveBeenCalledTimes(1);
    live.rerender();
    await live.flush();
    expect(m.revalidate).toHaveBeenCalledTimes(1);
  });

  it("while progress is on the page no new check is started automatically (no preview submit)", async () => {
    sidekick(null);
    m.fetcher = fetcher(CONFIRMED);
    const panel = byName(mount(() => page.default()).result, "ConfirmPanel")!;
    const preview = fetcher();
    m.fetcher = preview;
    const r = mount(() => (panel.type as (p: unknown) => unknown)(panel.props));
    await r.flush();
    expect(preview.submit).not.toHaveBeenCalled();
    // Без прогресу — перевірка запускається сама (як раніше).
    m.fetcher = fetcher();
    const fresh = byName(mount(() => page.default()).result, "ConfirmPanel")!;
    const preview2 = fetcher();
    m.fetcher = preview2;
    const r2 = mount(() => (fresh.type as (p: unknown) => unknown)(fresh.props));
    await r2.flush();
    expect(preview2.submit).toHaveBeenCalledTimes(1);
  });
});
