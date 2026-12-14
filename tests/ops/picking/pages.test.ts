/**
 * Комплектація (пакет B): сторінки застосунку — черга «/picking» (вкладка «До збору»), екран пакування «/picking/:orderId»
 * (кроки й дії комплектації до накладної) і картка «Пакування» на сторінці замовлення. Ті самі сервіси, що й бот; права
 * перевіряє сервер (packing.perform). Демо-база (PGlite), дані вигадані.
 */
import { eq } from "drizzle-orm";
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShellData } from "~/components/shell-types";
import { PICKING_INTENTS } from "~/components/picking-steps";
import { inventoryMovements, issues, orderPacking, orders } from "~/db/schema";
import { makeActor, type Actor } from "~/domain/permissions";
import { DICTIONARIES } from "~/i18n";
import { PICKING_PROBLEM_REASONS } from "~/modules/packing/constants";
import type { RequestContext } from "~/server/types";
import { OWNER, STAFF, createTestEnv, type TestEnv } from "../../helpers";
import { expectNoPii } from "../../stage8/orders/helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

type PageModule = {
  loader: (args: never) => Promise<unknown>;
  action?: (args: never) => Promise<unknown>;
  default?: () => unknown;
};
type ActionData = { ok: boolean; message?: string; error?: string; params?: Record<string, unknown>; tone?: string; extra?: string[] };

const STAFF2 = makeActor({ id: "picker-page-2", displayName: "Fictional Picker Two", role: "staff" });
const NO_PACKING = makeActor({ id: "np-page", displayName: "NP", role: "staff", overrides: { revoke: ["packing.perform"] } });

let env: TestEnv;
let picking: typeof import("~/pages/picking");
let packingOrder: typeof import("~/pages/packing-order");
let orderDetail: typeof import("~/pages/order-detail");

beforeAll(async () => {
  env = await createTestEnv();
  [picking, packingOrder, orderDetail] = await Promise.all([import("~/pages/picking"), import("~/pages/packing-order"), import("~/pages/order-detail")]);
}, 120_000);
afterAll(async () => {
  await env?.close();
});

function setContext(actor: Actor = STAFF, mode: "demo" | "production" = "demo") {
  m.ctx = { ...env.ctx(actor), mode, basePath: mode === "demo" ? "/demo" : "/app", locale: "uk" };
}
beforeEach(() => setContext());

const base = () => (m.ctx?.mode === "production" ? "http://localhost/app" : "http://localhost/demo");
const uk = (key: string) => DICTIONARIES.uk[key]!;

function call(mod: PageModule, path: string, params: Record<string, string> = {}, init?: RequestInit) {
  const args = { request: new Request(`${base()}/${path}`, init), params, context: {} } as never;
  return init?.method === "POST" ? mod.action!(args) : mod.loader(args);
}
async function status(mod: PageModule, path: string, params: Record<string, string> = {}): Promise<number> {
  try {
    const r = await call(mod, path, params);
    return r instanceof Response ? r.status : 200;
  } catch (e) {
    if (e instanceof Response) return e.status;
    throw e;
  }
}
function post(mod: PageModule, path: string, fields: Record<string, string>, params: Record<string, string> = {}) {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.append(k, v);
  return call(mod, path, params, { method: "POST", body }) as Promise<ActionData>;
}

/** Серверний рендер сторінки в макеті демо / застосунку (як у браузері). */
async function render(mod: PageModule, routePath: string, url: string): Promise<string> {
  const mode = m.ctx?.mode ?? "demo";
  const actor = m.ctx?.actor ?? OWNER;
  const shell: ShellData = {
    mode,
    basePath: mode === "demo" ? "/demo" : "/app",
    actor: { id: actor.id, displayName: actor.displayName, role: actor.role, permissions: [...actor.permissions] },
    nav: [],
    automation: { mode: "semi", globalPause: false },
    openProblems: 0,
    demo: null,
  };
  const prefix = mode === "demo" ? "demo" : "app";
  const routes = [
    {
      id: "root",
      path: "/",
      loader: () => ({ locale: "uk" }),
      Component: Outlet,
      children: [
        {
          id: `routes/${prefix}-layout`,
          path: prefix,
          loader: () => shell,
          Component: Outlet,
          children: [{ id: "page", path: routePath, loader: mod.loader, action: mod.action, Component: mod.default }],
        },
      ],
    },
  ];
  const handler = createStaticHandler(routes as never);
  const context = await handler.query(new Request(`http://localhost/${prefix}/${url}`));
  if (context instanceof Response) throw new Error(`unexpected response ${context.status}`);
  expect(context.errors).toBeNull();
  return renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context }));
}

const decoded = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
const tFill = (key: string, params: Record<string, string | number>) => Object.entries(params).reduce((s, [k, v]) => s.replace(`{${k}}`, String(v)), uk(key));

describe("i18n keys of the picking pages", () => {
  it("exist in uk and en (dynamic families: reasons, steps, buttons, results)", () => {
    const keys = [
      "packing.tab.pick",
      ...PICKING_PROBLEM_REASONS.map((r) => `packing.picking.reason.${r}`),
      ...["taken", "picked", "packed", "by", "pending"].map((s) => `packing.picking.step.${s}`),
      ...["take", "takeOver", "picked", "pack", "release", "unpack"].map((b) => `packing.picking.btn.${b}`),
      ...["taken", "alreadyMine", "takenOver", "takenByOther", "alreadyPacked", "released", "notTaken", "picked", "alreadyPicked", "packed", "packedAfterWaybill", "shortage", "unpacked", "notPacked", "reported", "repeated"].map(
        (r) => `packing.picking.result.${r}`,
      ),
      "issue.PICKING_ITEM_MISSING.help",
      "issue.PICKING_PROBLEM.help",
    ];
    expect(keys.filter((k) => !(k in DICTIONARIES.uk) || !(k in DICTIONARIES.en))).toEqual([]);
  });
});

describe("queue page: «До збору» tab", () => {
  it("403 without packing.perform (demo and production); staff and owner get the pre-waybill list", async () => {
    setContext(NO_PACKING);
    expect(await status(picking, "picking?tab=pick")).toBe(403);
    setContext(NO_PACKING, "production");
    expect(await status(picking, "picking?tab=pick")).toBe(403);
    for (const actor of [STAFF, OWNER]) {
      setContext(actor);
      const data = (await call(picking, "picking?tab=pick")) as Awaited<ReturnType<typeof picking.loader>>;
      expect(data.pick).not.toBeNull();
      expect(data.pick!.total).toBe(data.pickCount);
      expect(data.rows).toEqual([]); // рядки черги з накладною на цій вкладці не надсилаються
      expect(data.pick!.rows.map((r) => r.orderNumber)).toEqual(expect.arrayContaining(["#1001", "#1004", "#1013"]));
      expect(data.pick!.rows.map((r) => r.orderNumber)).not.toContain("#0998");
      expectNoPii(JSON.stringify(data.pick), `queue (${actor.role})`);
    }
  });

  it("renders the tab first with its count and compact rows (order, items, box, who took it); the default tab stays the waybill queue", async () => {
    setContext(STAFF);
    const html = decoded(await render(picking, "picking", "picking?tab=pick"));
    expect(html).toContain(uk("packing.tab.pick"));
    expect(html).toContain(uk("packing.pick.subtitle"));
    expect(html).toContain("#1001");
    expect(html).toContain("Коробка S");
    expect(html).toContain(uk("packing.pick.free"));
    const tabs = html.indexOf(uk("packing.tab.pick"));
    expect(tabs).toBeGreaterThan(-1);
    expect(tabs).toBeLessThan(html.indexOf(uk("packing.tab.needs_waybill")));
    expectNoPii(html, "«До збору» page");
    const plainQueue = (await call(picking, "picking")) as Awaited<ReturnType<typeof picking.loader>>;
    expect(plainQueue.pick).toBeNull();
    expect(plainQueue.pickCount).toBeGreaterThan(0);
    expect(decoded(await render(picking, "picking", "picking"))).toContain(uk("packing.tab.pick"));
  });
});

describe("packing screen: picking before the waybill", () => {
  const path = (id: string) => `picking/${id}`;

  it("loader: stage before_waybill, live state, buttons for the actor, items for «missing»; the page shows the steps and «Take»", async () => {
    const id = await env.orderId("#1004");
    setContext(STAFF);
    const data = (await call(packingOrder, path(id), { orderId: id })) as Awaited<ReturnType<typeof packingOrder.loader>>;
    expect(data.picking.state).toMatchObject({ stage: "before_waybill", taken: null, picked: null, packed: null });
    expect(data.picking.actions).toMatchObject({ take: true, pick: false, pack: false, report: true });
    expect(data.picking.items).toEqual([{ lineId: expect.any(String), label: "Тримач телефону Pro — Білий", quantity: 2 }]);
    const html = decoded(await render(packingOrder, "picking/:orderId", path(id)));
    expect(html).toContain(uk("packing.picking.title"));
    expect(html).toContain(uk("packing.picking.btn.take"));
    expect(html).toContain(uk("packing.picking.step.pending"));
    expect(html).toContain(`value="${PICKING_INTENTS.take}"`);
  });

  it("actions: take (race with a second worker → «already taken», owner take-over), picked, packed (status unchanged, materials once), unpack, release", async () => {
    const id = await env.orderId("#1004");
    const params = { orderId: id };
    setContext(STAFF);
    expect(await post(packingOrder, path(id), { intent: PICKING_INTENTS.take }, params)).toMatchObject({ ok: true, message: "packing.picking.result.taken" });
    setContext(STAFF2);
    const other = await post(packingOrder, path(id), { intent: PICKING_INTENTS.take }, params);
    expect(other).toMatchObject({ ok: true, message: "packing.picking.result.takenByOther", tone: "warning", params: { name: STAFF.displayName } });
    expect(await post(packingOrder, path(id), { intent: PICKING_INTENTS.picked }, params)).toMatchObject({ ok: false, error: "packing.error.takenByOther" });

    // Сторінка працівника: наступний крок — «Зібрано»; виконаний крок «Узято в роботу» лишається видимим з ім'ям.
    setContext(STAFF);
    let html = decoded(await render(packingOrder, "picking/:orderId", path(id)));
    expect(html).toContain(`value="${PICKING_INTENTS.picked}"`);
    expect(html).toContain(STAFF.displayName);
    expect(await post(packingOrder, path(id), { intent: PICKING_INTENTS.picked }, params)).toMatchObject({ ok: true, message: "packing.picking.result.picked" });
    expect(await post(packingOrder, path(id), { intent: PICKING_INTENTS.picked }, params)).toMatchObject({ ok: true, message: "packing.picking.result.alreadyPicked" });

    // «Запаковано»: відбиток переліку матеріалів з loader-а (той, що бачив працівник).
    const data = (await call(packingOrder, path(id), params)) as Awaited<ReturnType<typeof packingOrder.loader>>;
    expect(data.picking.actions).toMatchObject({ pack: true, pick: false });
    html = decoded(await render(packingOrder, "picking/:orderId", path(id)));
    expect(html).toContain(`value="${PICKING_INTENTS.pack}"`);
    expect(html).toContain(`name="materialsKey" value="${data.materialsKey}"`);
    expect(await post(packingOrder, path(id), { intent: PICKING_INTENTS.pack, materialsKey: "stale" }, params)).toMatchObject({ ok: false, error: "packing.error.materialsChanged" });
    const packed = await post(packingOrder, path(id), { intent: PICKING_INTENTS.pack, materialsKey: data.materialsKey }, params);
    expect(packed).toMatchObject({ ok: true, message: "packing.picking.result.packed" });
    const [o] = await env.handle.db.select({ status: orders.status, box: orders.parcelBoxMaterialId }).from(orders).where(eq(orders.id, id));
    expect(o!.status).toBe("paid");
    expect(o!.box).not.toBeNull();
    const [p] = await env.handle.db.select().from(orderPacking).where(eq(orderPacking.orderId, id));
    expect(p).toMatchObject({ status: "packed", packedBy: STAFF.id, pickedBy: STAFF.id });
    const movements = async () => (await env.handle.db.select().from(inventoryMovements)).filter((mv) => mv.idempotencyKey.startsWith(`material:${p!.id}:`)).length;
    const consumed = await movements();
    expect(consumed).toBeGreaterThan(0);
    expect(await post(packingOrder, path(id), { intent: PICKING_INTENTS.pack, materialsKey: data.materialsKey }, params)).toMatchObject({ ok: true, message: "packing.picking.result.alreadyPacked" });

    html = decoded(await render(packingOrder, "picking/:orderId", path(id)));
    expect(html).toContain(uk("packing.picking.btn.unpack"));
    expect(html).not.toContain(`value="${PICKING_INTENTS.picked}"`);
    // Розпакувати: інший працівник — ні; власник — так; повторне «Запаковано» не списує вдруге.
    setContext(STAFF2);
    expect(await post(packingOrder, path(id), { intent: PICKING_INTENTS.unpack }, params)).toMatchObject({ ok: false, error: "packing.error.takenByOther" });
    setContext(OWNER);
    expect(await post(packingOrder, path(id), { intent: PICKING_INTENTS.unpack }, params)).toMatchObject({ ok: true, message: "packing.picking.result.unpacked" });
    setContext(STAFF);
    const again = (await call(packingOrder, path(id), params)) as Awaited<ReturnType<typeof packingOrder.loader>>;
    expect(await post(packingOrder, path(id), { intent: PICKING_INTENTS.pack, materialsKey: again.materialsKey }, params)).toMatchObject({ ok: true, message: "packing.picking.result.packed" });
    expect(await movements()).toBe(consumed);
    // Власник розпаковує, перехоплює й відмовляється.
    setContext(OWNER);
    await post(packingOrder, path(id), { intent: PICKING_INTENTS.unpack }, params);
    expect(await post(packingOrder, path(id), { intent: PICKING_INTENTS.take, takeOver: "1" }, params)).toMatchObject({
      ok: true,
      message: "packing.picking.result.takenOver",
      params: { name: STAFF.displayName },
    });
    expect(await post(packingOrder, path(id), { intent: PICKING_INTENTS.release }, params)).toMatchObject({ ok: true, message: "packing.picking.result.released" });
    expect(await post(packingOrder, path(id), { intent: PICKING_INTENTS.release }, params)).toMatchObject({ ok: true, message: "packing.picking.result.notTaken" });
  });

  it("missing item / other problem from the page; invalid reason → validation; without packing.perform → forbidden", async () => {
    const id = await env.orderId("#1006");
    const params = { orderId: id };
    setContext(STAFF);
    const data = (await call(packingOrder, path(id), params)) as Awaited<ReturnType<typeof packingOrder.loader>>;
    const lineId = data.picking.items[0]!.lineId;
    expect(await post(packingOrder, path(id), { intent: PICKING_INTENTS.missing, lineId, note: " Немає на полиці " }, params)).toMatchObject({
      ok: true,
      message: "packing.picking.result.reported",
    });
    expect(await post(packingOrder, path(id), { intent: PICKING_INTENTS.missing, lineId }, params)).toMatchObject({ ok: true, message: "packing.picking.result.repeated" });
    expect(await post(packingOrder, path(id), { intent: PICKING_INTENTS.missing, lineId: "any" }, params)).toMatchObject({ ok: true, message: "packing.picking.result.reported" });
    expect(await post(packingOrder, path(id), { intent: PICKING_INTENTS.problem, reason: "wrong_item", note: "" }, params)).toMatchObject({
      ok: true,
      message: "packing.picking.result.reported",
    });
    expect(await post(packingOrder, path(id), { intent: PICKING_INTENTS.problem, reason: "bogus" }, params)).toMatchObject({ ok: false, error: "error.validation" });
    const opened = await env.handle.db.select({ code: issues.code, fingerprint: issues.fingerprint, priority: issues.priority }).from(issues).where(eq(issues.orderId, id));
    expect(opened.filter((i) => i.code.startsWith("PICKING_")).map((i) => [i.fingerprint, i.priority]).sort()).toEqual(
      [
        [`picking:missing:${id}:${lineId}`, 2],
        [`picking:missing:${id}:any`, 2],
        [`picking:problem:${id}:wrong_item`, 2],
      ].sort(),
    );
    setContext(NO_PACKING);
    for (const intent of Object.values(PICKING_INTENTS)) {
      expect(await post(packingOrder, path(id), { intent, lineId, reason: "other" }, params), intent).toMatchObject({ ok: false, error: "error.forbidden" });
    }
  });
});

describe("order page: packing card shows the picking steps", () => {
  it("before the waybill the card shows who took / picked / packed with time and posts to the packing screen", async () => {
    const id = await env.orderId("#1009");
    setContext(STAFF);
    await post(packingOrder, `picking/${id}`, { intent: PICKING_INTENTS.take }, { orderId: id });
    const data = (await orderDetail.loader({ request: new Request(`${base()}/orders/${id}`), params: { orderId: id }, context: {} } as never)) as Awaited<
      ReturnType<typeof orderDetail.loader>
    >;
    expect(data.packing!.picking.state).toMatchObject({ stage: "before_waybill", taken: { by: STAFF.id, name: STAFF.displayName } });
    expect(data.packing!.picking.items.length).toBeGreaterThan(0);
    expect(data.packing!.picking.pack).not.toBeNull();
    const html = decoded(await render(orderDetail, "orders/:orderId", `orders/${id}`));
    expect(html).toContain(uk("packing.picking.step.taken"));
    expect(html).toContain(tFill("packing.picking.step.by", { name: STAFF.displayName, time: "" }).split(",")[0]!);
    expect(html).toContain(`action="/demo/picking/${id}"`);
    expect(html).toContain(`value="${PICKING_INTENTS.picked}"`);
  });
});
