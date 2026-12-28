/**
 * Сторінка замовлення (і підсумок списку): накладна, зроблена поза застосунком (shipments/external-waybills.server.ts).
 * Демо-середовище (PGlite у пам'яті), тестовий перевізник, мережі немає. Дані вигадані.
 */
import { asc, eq } from "drizzle-orm";
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ShellData } from "~/components/shell-types";
import { orderChanges, orders, settings, shipments } from "~/db/schema";
import { PERMISSIONS, STAFF_DEFAULT_PERMISSIONS, SYSTEM_ACTOR } from "~/domain/permissions";
import { DICTIONARIES } from "~/i18n";
import type { CarrierAdapter } from "~/integrations/carriers/types";
import { resetEnvCache } from "~/lib/env.server";
import { recordExternalWaybills } from "~/modules/finance/core/waybills.server";
import { demoRoleCookie } from "~/server/cookies.server";
import { getDemoRuntime } from "~/server/demo-runtime.server";
import type { TestEnv } from "../helpers";
import { readCabinet } from "../helpers/real-waybill-data";
import { cloneOrders } from "../ops/duplicates/helpers";

const saved = { DEMO_MODE: process.env.DEMO_MODE, DEMO_DATA_DIR: process.env.DEMO_DATA_DIR, DEMO_PASSWORD: process.env.DEMO_PASSWORD };
let page: typeof import("~/pages/order-detail");
let list: typeof import("~/pages/orders");
/** Перевірені замовлення без накладної («Очікує перевірки»). */
let ready: string[] = [];
const next = () => ready.shift()!;

type Role = "owner" | "staff";
const headers = async (role: Role): Promise<HeadersInit> => ({ Cookie: await demoRoleCookie.serialize(role) });
const urlOf = (orderId: string) => `http://localhost/demo/orders/${orderId}`;
const args = (request: Request, orderId: string) => ({ request, params: { orderId }, context: {} }) as never;
const load = async (orderId: string, role: Role = "owner") => page.loader(args(new Request(urlOf(orderId), { headers: await headers(role) }), orderId));

async function post(orderId: string, fields: Record<string, string>, role: Role = "owner") {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  return new Request(urlOf(orderId), { method: "POST", body, headers: await headers(role) });
}
const act = async (orderId: string, fields: Record<string, string>, role: Role = "owner") => page.action(args(await post(orderId, fields, role), orderId));

/** Серверний рендер сторінки (action — результат щойно надісланої форми). */
async function render(orderId: string, opts: { role?: Role; action?: unknown } = {}): Promise<string> {
  const role = opts.role ?? "owner";
  const shell: ShellData = {
    mode: "demo",
    basePath: "/demo",
    actor: { id: `demo-${role}`, displayName: "Demo", role, permissions: role === "owner" ? [...PERMISSIONS] : [...STAFF_DEFAULT_PERMISSIONS] },
    nav: [],
    automation: { mode: "semi", globalPause: false },
    openProblems: 0,
    demo: null,
  };
  const action = opts.action === undefined ? page.action : () => opts.action;
  const routes = [
    {
      id: "root",
      path: "/",
      loader: () => ({ locale: "uk" }),
      Component: Outlet,
      children: [
        {
          id: "routes/demo-layout",
          path: "demo",
          loader: () => shell,
          Component: Outlet,
          children: [{ id: "demo-order", path: "orders/:orderId", loader: page.loader, action, Component: page.default }],
        },
      ],
    },
  ];
  const handler = createStaticHandler(routes as never);
  const request = opts.action === undefined ? new Request(urlOf(orderId), { headers: await headers(role) }) : await post(orderId, { intent: "x" }, role);
  const context = await handler.query(request);
  if (context instanceof Response) throw new Error(`unexpected response ${context.status}`);
  expect(context.errors).toBeNull();
  // Лише видиме: дані loader у <script> мають коди й для тих, кому форми не показано.
  return renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context })).replace(/<script[\s\S]*?<\/script>/g, "");
}
const uk = (key: string) => {
  const text = DICTIONARIES.uk[key];
  if (!text) throw new Error(`no text ${key}`);
  return text;
};

let seq = 0;
const number = () => `2045${String(3_000_000_000 + ++seq)}`;
async function fromShopify(orderId: string, ...numbers: string[]) {
  const { handle } = await getDemoRuntime();
  await handle.db.transaction((tx) => recordExternalWaybills(tx, SYSTEM_ACTOR, { orderId, source: "shopify_fulfillment", numbers: numbers.map((n) => ({ number: n })) }));
}
/** Перевізник демо з іншими властивостями — лише на час fn (мережі немає й тоді). */
async function withCarrier<T>(change: (carrier: CarrierAdapter) => Partial<CarrierAdapter>, fn: () => Promise<T>): Promise<T> {
  const { carriers } = await getDemoRuntime();
  const carrier = carriers.getDefault()!;
  const spy = vi.spyOn(carriers, "getDefault").mockReturnValue(Object.assign(Object.create(carrier) as CarrierAdapter, change(carrier)));
  try {
    return await fn();
  } finally {
    spy.mockRestore();
  }
}
const shipmentsOf = async (orderId: string) => {
  const { handle } = await getDemoRuntime();
  return handle.db.select().from(shipments).where(eq(shipments.orderId, orderId)).orderBy(asc(shipments.generation));
};

beforeAll(async () => {
  process.env.DEMO_MODE = "true";
  process.env.DEMO_DATA_DIR = "memory";
  delete process.env.DEMO_PASSWORD;
  resetEnvCache();
  vi.stubGlobal("fetch", () => {
    throw new Error("network request in a test");
  });
  page = await import("~/pages/order-detail");
  list = await import("~/pages/orders");
  const { handle } = await getDemoRuntime();
  const paid = await handle.db.select({ id: orders.id }).from(orders).where(eq(orders.status, "paid"));
  for (const { id } of paid) await act(id, { intent: "validate" });
  const source = (await handle.db.select().from(orders).where(eq(orders.status, "awaiting_review"))).filter((o) => paid.some((p) => p.id === o.id));
  ready = await cloneOrders({ handle } as TestEnv, source.map((o) => o.id), 12);
}, 180_000);
afterAll(() => {
  vi.unstubAllGlobals();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetEnvCache();
});

describe("блок «Уже є накладна, створена поза застосунком»", () => {
  it("звичайне замовлення — без блоку, рядок перевірки зелений", async () => {
    const id = next();
    const data = await load(id);
    expect(data.externalWaybills).toBeNull();
    expect(data.preflight!.checks.find((c) => c.key === "external")).toEqual({ key: "external", ok: true, params: {} });
    const html = await render(id);
    expect(html).toContain(uk("order.preflight.check.external"));
    expect(html).not.toContain(uk("order.external.exists.title"));
  });

  it("власник бачить повний номер, кнопку «Прив'язати» й форму рішення; працівник — лише пояснення", async () => {
    const id = next();
    const n = number();
    await fromShopify(id, n);
    expect((await load(id)).externalWaybills).toEqual({ kind: "exists", canLink: true, numbers: [{ number: n, linkable: true }] });
    const owner = await render(id);
    for (const key of ["order.external.exists.title", "order.external.allow.title.exists", "order.external.allow.submit.exists"]) expect(owner).toContain(uk(key));
    expect(owner).toContain(n);
    expect(owner).toContain(`value="acceptExternalWaybills"`);
    expect(owner).not.toContain(uk("order.external.checked.title"));
    expect(owner).not.toMatch(/order\.(external|preflight)\.[a-zA-Z.]+/);
    const staff = await render(id, { role: "staff" });
    expect(staff).toContain(n);
    expect(staff).toContain(uk("order.external.ownerOnly"));
    expect(staff).not.toContain(`value="acceptExternalWaybills"`);

    // «Створити» — відмова з замаскованим номером; нічого не створено.
    expect(await act(id, { intent: "createWaybill" })).toMatchObject({
      ok: true,
      message: "result.waybill.blocked.external_waybill_exists",
      params: { numbers: `••••${n.slice(-4)}` },
    });
    expect(await shipmentsOf(id)).toEqual([]);

    // Кнопка «Прив'язати» біля номера — рекомендований вихід.
    expect(await act(id, { intent: "linkWaybill", waybillNumber: n })).toMatchObject({ ok: true, message: "result.waybill.linked" });
    const linked = await load(id);
    expect(linked.order.status).toBe("waybill_created");
    expect(linked.externalWaybills).toBeNull();
    expect(await act(id, { intent: "reissueWaybill", shipmentId: linked.shipments[0]!.id })).toMatchObject({ ok: true, extra: ["order.external.reissueManual"] });

    // Прив'язку знято («Скасувати й виправити дані»): вдруге цей номер не прив'язати — пояснено, що робити.
    expect(await act(id, { intent: "cancelWaybill", purpose: "correction", shipmentId: linked.shipments[0]!.id })).toMatchObject({ ok: true });
    expect((await load(id)).externalWaybills).toEqual({ kind: "exists", canLink: true, numbers: [{ number: n, linkable: false }] });
    const removed = await render(id);
    expect(removed).toContain(uk("order.external.linkedBefore"));
    expect(removed).toContain(`value="acceptExternalWaybills"`);
    expect(await act(id, { intent: "linkWaybill", waybillNumber: n })).toMatchObject({ ok: false, error: "waybill.alreadyLinked" });
  });

  it("лише схожа накладна з кабінету: перевірити й прив'язати — або власник підтверджує, що вона не для цього замовлення", async () => {
    const id = next();
    const n = number();
    const ctx = { ...(await getDemoRuntime()), db: (await getDemoRuntime()).handle.db, mode: "demo" as const, now: () => new Date(), actor: SYSTEM_ACTOR };
    await readCabinet(ctx as never, { matches: [{ number: n, orderIds: [id], certain: false }] });
    expect((await load(id)).externalWaybills).toEqual({ kind: "possible", canLink: true, numbers: [{ number: n, linkable: true }] });
    const html = await render(id);
    for (const key of ["order.external.possible.title", "order.external.possible.body", "order.external.allow.title.possible"]) expect(html).toContain(uk(key));
    expect(await act(id, { intent: "createWaybill" })).toMatchObject({ ok: true, message: "result.waybill.blocked.possible_external_waybill" });
    expect(await act(id, { intent: "acceptExternalWaybills", numbers: n, reason: "Це накладна іншого магазину" })).toMatchObject({ ok: true });
    expect(await act(id, { intent: "createWaybill" })).toMatchObject({ ok: true, message: "result.waybill.created" });
  });

  it("рішення власника: працівнику — відмова, власнику — запис в історії, і накладну створено", async () => {
    const id = next();
    const n = number();
    await fromShopify(id, n);
    const form = { intent: "acceptExternalWaybills", numbers: n, reason: "Замовлення їде двома посилками" };
    expect(await act(id, form, "staff")).toMatchObject({ ok: false });
    expect(await act(id, { ...form, reason: "ок" })).toEqual({ ok: false, error: "waybill.externalReasonRequired", params: { min: 5 } });
    expect(await act(id, { ...form, numbers: "" })).toMatchObject({ ok: false, error: "error.conflict" });
    expect(await act(id, form)).toMatchObject({ ok: true, message: "result.waybill.externalAccepted" });
    expect(await act(id, form)).toMatchObject({ ok: true, message: "result.waybill.externalNotNeeded" });
    const after = await load(id);
    expect(after.externalWaybills).toBeNull();
    expect(after.preflight!.ready).toBe(true);
    const html = await render(id);
    expect(html).toContain(uk("field.waybill.external"));
    expect(html).toContain("Замовлення їде двома посилками");
    expect(await act(id, { intent: "createWaybill" })).toMatchObject({ ok: true, message: "result.waybill.created" });
    const [created, ...more] = await shipmentsOf(id);
    expect(more).toEqual([]);
    // Дозволену накладну створено — про те саме вдруге не питаємо; скасували її — наступна потребує нового рішення.
    expect((await load(id)).externalWaybills).toBeNull();
    expect(await act(id, { intent: "cancelWaybill", purpose: "correction", shipmentId: created!.id })).toMatchObject({ ok: true });
    expect((await load(id)).externalWaybills).toMatchObject({ kind: "exists", numbers: [{ number: n }] });
  });

  it("створення накладних вимкнено: номер видно й прив'язати його можна, а дозволяти нічого", async () => {
    const id = next();
    const n = number();
    await fromShopify(id, n);
    const html = await withCarrier((c) => ({ capabilities: { ...c.capabilities, createShipment: false } }), () => render(id));
    expect(html).toContain(n);
    expect(html).toContain(`value="linkWaybill"`);
    expect(html).not.toContain(`value="acceptExternalWaybills"`);
    expect(html).not.toContain(uk("order.external.ownerOnly"));
  });

  it("накладна застосунку вже є, а поруч чужа — «Є ще одна накладна»; кілька номерів приймаються разом", async () => {
    const id = next();
    expect(await act(id, { intent: "createWaybill" })).toMatchObject({ ok: true, message: "result.waybill.created" });
    const [a, b] = [number(), number()];
    await fromShopify(id, a, b);
    expect((await load(id)).externalWaybills).toEqual({
      kind: "second",
      canLink: false,
      numbers: [
        { number: a, linkable: false },
        { number: b, linkable: false },
      ],
    });
    const html = await render(id);
    expect(html).toContain(uk("order.external.second.title"));
    expect(html).toContain(`value="${a},${b}"`);
    expect(await act(id, { intent: "acceptExternalWaybills", numbers: `${a},${b}`, reason: "Обидві потрібні" })).toMatchObject({ ok: true, message: "result.waybill.externalAccepted" });
    expect((await load(id)).externalWaybills).toBeNull();
  });

  it("до перевірки даних прив'язати ще не можна — пояснено; скасоване й відправлене замовлення — без блоку", async () => {
    const id = next();
    const { handle } = await getDemoRuntime();
    await fromShopify(id, number());
    await handle.db.update(orders).set({ status: "needs_correction" }).where(eq(orders.id, id));
    expect((await load(id)).externalWaybills).toMatchObject({ canLink: false });
    expect(await render(id)).toContain(uk("order.external.linkLater"));
    for (const status of ["cancelled", "handed_to_carrier"] as const) {
      await handle.db.update(orders).set({ status }).where(eq(orders.id, id));
      expect((await load(id)).externalWaybills, status).toBeNull();
    }
    await handle.db.update(orders).set({ status: "awaiting_review", fulfillmentStatus: "fulfilled" }).where(eq(orders.id, id));
    expect((await load(id)).externalWaybills).toBeNull();
  });
});

describe("кабінет Nova Post не прочитано", () => {
  it("форма «переглянув сам» — лише власнику й лише одразу після такої відмови; рішення видно в історії словами", async () => {
    const id = next();
    const refused = { ok: true, message: "result.waybill.blocked.duplicate_check_unavailable", tone: "warning" };
    const html = await render(id, { action: refused });
    expect(html).toContain(uk("order.external.checked.title"));
    expect(html).toContain(uk("order.external.checked.submit"));
    expect(await render(id, { action: refused, role: "staff" })).not.toContain(uk("order.external.checked.title"));
    expect(await render(id)).not.toContain(uk("order.external.checked.title"));
    // Код рішення в історії — текстом.
    const { handle } = await getDemoRuntime();
    await handle.db.insert(orderChanges).values({ orderId: id, field: "waybill.external", newValue: "cabinet_checked", source: "manual", reason: "Переглянув", actorId: "demo-owner" });
    const history = await render(id);
    expect(history).toContain(uk("order.code.cabinet_checked"));
    expect(history).not.toContain("cabinet_checked");
  });
});

describe("підсумок масового створення в списку замовлень", () => {
  async function createAll(...ids: string[]) {
    const body = new FormData();
    body.set("intent", "bulkWaybills");
    for (const id of ids) body.append("orderIds", id);
    const request = new Request("http://localhost/demo/orders", { method: "POST", body, headers: await headers("owner") });
    return list.action({ request, params: {}, context: {} } as never);
  }

  it("кабінет справжнього перевізника не прочитано — теж окремим рядком, нічого не створено", async () => {
    const id = next();
    // Стан, прочитаний у тестах вище, ще свіжий — без нього кабінет довелося б читати, а ключів у демо немає.
    const { handle } = await getDemoRuntime();
    await handle.db.delete(settings).where(eq(settings.key, "state.nova_post_cabinet"));
    const r = await withCarrier(() => ({ mode: "live" as const }), () => createAll(id));
    expect(r).toMatchObject({ ok: true, tone: "warning", params: { created: 0, unchecked: 1, notEligible: 0 }, extra: ["orders.bulk.waybills.unchecked"] });
    expect(await shipmentsOf(id)).toEqual([]);
  });

  it("замовлення з чужою накладною — окремим рядком", async () => {
    const [plain, taken] = [next(), next()];
    await fromShopify(taken, number());
    const r = await createAll(plain, taken);
    expect(r).toMatchObject({ ok: true, params: { external: 1 } });
    expect((r as { extra?: string[] }).extra).toContain("orders.bulk.waybills.external");
    expect(await shipmentsOf(taken)).toEqual([]);
    expect(await shipmentsOf(plain)).toHaveLength(1);
  });
});
