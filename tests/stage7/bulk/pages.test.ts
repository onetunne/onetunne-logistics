/**
 * Етап 7 (S7-3): сторінки /bulk/:kind і /operations/:id — права на сервері (403), дії перегляду й підтвердження,
 * демо-«насос» (D6), прогрес без персональних даних, SSR uk/en без сирих ключів. Контекст запиту підмінено
 * (getRequestContext); база — PGlite з демо-даними (вигадані).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { bulkOperations, orders, shipments } from "~/db/schema";
import { makeActor, type Actor } from "~/domain/permissions";
import { DICTIONARIES } from "~/i18n";
import { DEMO_PUMP_MAX_ITEMS } from "~/modules/commands/limits";
import type { RequestContext } from "~/server/types";
import type { TestEnv } from "../../helpers";
import { renderPage } from "../../stage6/analytics/render";
import { DEMO_OWNER, DEMO_STAFF, itemRows, openBulkEnv, operationRow, validatePaidOrders } from "./helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
// Решта експортів — справжні: обробка операції (демо-«насос») відновлює збереженого актора через DEMO_ACTORS /
// resolveShopifyActorReadOnly з context.server (bulk-operations/actor.server.ts).
vi.mock("~/server/context.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/context.server")>()),
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

let env: TestEnv;
let bulkPage: typeof import("~/pages/bulk-operation");
let statusPage: typeof import("~/pages/operation-status");

function setCtx(actor: Actor, mode: "demo" | "production" = "demo", locale: "uk" | "en" = "uk") {
  m.ctx = { ...env.ctx(actor), mode, basePath: mode === "demo" ? "/demo" : "/app", locale };
}

beforeAll(async () => {
  env = await openBulkEnv();
  await validatePaidOrders(env);
  bulkPage = await import("~/pages/bulk-operation");
  statusPage = await import("~/pages/operation-status");
}, 120_000);

afterAll(async () => {
  await env.close();
});

beforeEach(() => setCtx(DEMO_OWNER));

const BASE = "http://localhost/demo";

async function loadBulk(kind: string, query = "") {
  return bulkPage.loader({ request: new Request(`${BASE}/bulk/${kind}${query}`), params: { kind }, context: {} } as never);
}

async function postBulk(kind: string, fields: Record<string, string>) {
  const body = new URLSearchParams(fields);
  return bulkPage.action({ request: new Request(`${BASE}/bulk/${kind}`, { method: "POST", body }), params: { kind }, context: {} } as never);
}

async function loadStatus(operationId: string, headers: Record<string, string> = {}) {
  return statusPage.loader({ request: new Request(`${BASE}/operations/${operationId}`, { headers }), params: { operationId }, context: {} } as never);
}

async function statusOf(promise: Promise<unknown>): Promise<number> {
  try {
    await promise;
    return 200;
  } catch (e) {
    if (e instanceof Response) return e.status;
    throw e;
  }
}

describe("permissions on the server", () => {
  const NO_BULK = makeActor({ id: "demo-staff", displayName: "No bulk", role: "staff", overrides: { revoke: ["orders.bulk"] } });
  const NO_PACKING = makeActor({ id: "demo-staff", displayName: "No packing", role: "staff", overrides: { revoke: ["packing.perform"] } });
  const NO_VIEW = makeActor({ id: "demo-staff", displayName: "No view", role: "staff", overrides: { revoke: ["orders.view"] } });

  it("staff without the kind permissions → 403 on loader and on every action intent", async () => {
    setCtx(NO_BULK);
    for (const kind of ["waybills.create", "orders.revalidate", "orders.resync", "shipments.refresh_tracking"]) {
      expect(await statusOf(loadBulk(kind)), kind).toBe(403);
      for (const intent of ["preview", "confirm", "cancel"]) expect(await statusOf(postBulk(kind, { intent })), `${kind} ${intent}`).toBe(403);
    }
    setCtx(NO_PACKING);
    expect(await statusOf(loadBulk("documents.print"))).toBe(403);
    setCtx(NO_VIEW);
    expect(await statusOf(loadStatus("00000000-0000-4000-8000-000000000000"))).toBe(403);
    // Без жодного рядка операції.
    expect(await env.handle.db.select().from(bulkOperations)).toHaveLength(0);
  });

  it("unknown kind → 404; documents.print has no action (405); malformed operation id → 404", async () => {
    expect(await statusOf(loadBulk("orders.delete"))).toBe(404);
    expect(await statusOf(postBulk("documents.print", { intent: "preview" }))).toBe(405);
    expect(await statusOf(loadStatus("not-a-uuid"))).toBe(404);
  });
});

describe("bulk page: dry run, preview and ONE confirmation", () => {
  it("loader dry run: counts, problem orders with reasons, revalidate hint for paid; invalid filter → no dry run", async () => {
    const data = await loadBulk("waybills.create");
    expect(data.dryRun!.ready).toBeGreaterThan(0);
    expect(data.dryRun!.matched).toBe(data.dryRun!.ready + data.dryRun!.blocked);
    for (const b of data.dryRun!.blockedOrders) expect(Object.keys(b).sort()).toEqual(["code", "orderId", "orderNumber", "status"]);
    expect(data.carrierReady).toBe(true);
    const bad = await loadBulk("waybills.create", "?status=nope");
    expect(bad.filterValid).toBe(false);
    expect(bad.dryRun).toBeNull();
    // documents.print: ?docs має пріоритет; без нього — документи наміру Sidekick (?intent=…); інакше усі.
    expect((await loadBulk("documents.print", "?intent=invoice_create")).documents!.docs).toEqual(["invoice"]);
    expect((await loadBulk("documents.print", "?intent=packing_slip_create")).documents!.docs).toEqual(["packing", "labels"]);
    expect((await loadBulk("documents.print", "?intent=invoice_create&docs=labels")).documents!.docs).toEqual(["labels"]);
    expect((await loadBulk("documents.print", "?intent=bogus")).documents!.docs).toEqual(["packing", "invoice", "labels"]);
    // Справжня форма Shopify: ?intent=<URL-encoded JSON { action, type, value, data }> (лише перше завантаження).
    const json = (v: unknown) => `?intent=${encodeURIComponent(JSON.stringify(v))}`;
    expect((await loadBulk("documents.print", json({ action: "create", type: "application/invoice", value: null, data: {} }))).documents!.docs).toEqual(["invoice"]);
    expect((await loadBulk("documents.print", json({ action: "create", type: "application/packing-slip", data: { status: ["packed"] } }))).documents!.docs).toEqual([
      "packing",
      "labels",
    ]);
    // Намір іншої сторінки, невідомий тип, зламаний JSON — як без наміру (усі документи); docs= однаково має пріоритет.
    for (const q of [json({ action: "create", type: "application/shipment" }), json({ action: "edit", type: "application/invoice" }), "?intent=%7Bbroken"]) {
      expect((await loadBulk("documents.print", q)).documents!.docs, q).toEqual(["packing", "invoice", "labels"]);
    }
    expect((await loadBulk("documents.print", `${json({ action: "create", type: "application/invoice" })}&docs=labels`)).documents!.docs).toEqual(["labels"]);
    // Фільтр — лише з окремих параметрів запиту (mapTo query_param), не з data наміру: data не звужує й не розширює.
    const withData = await loadBulk("documents.print", json({ action: "create", type: "application/invoice", data: { orderNumbers: ["#1001"], status: ["packed"] } }));
    expect(withData.filter).toEqual({});
    expect(withData.documents!.matched).toBe((await loadBulk("documents.print")).documents!.matched);
    // Фільтр із рядка запиту (ті самі ключі, що в намірі Sidekick): номери без «#» нормалізуються.
    const one = await loadBulk("waybills.create", "?orders=1001,1002");
    expect(one.filter.orderNumbers).toEqual(["#1001", "#1002"]);
    expect(one.dryRun!.matched).toBe(2);
  });

  it("preview → confirm (operationId + idsSha256 + version) queues once; another actor's confirmation is refused", async () => {
    const preview = await postBulk("waybills.create", { intent: "preview", filter: "", exclude: "" });
    expect(preview).toMatchObject({ ok: true, intent: "preview" });
    if (!preview.ok || preview.intent !== "preview") throw new Error("no preview");
    const fields = { intent: "confirm", operationId: preview.preview.operationId!, idsSha256: preview.preview.idsSha256!, version: "1" };
    setCtx(DEMO_STAFF);
    expect(await postBulk("waybills.create", fields)).toEqual({ ok: false, intent: "confirm", error: "bulkOp.refusal.other_actor" });
    setCtx(DEMO_OWNER);
    expect(await postBulk("waybills.create", { ...fields, idsSha256: "0".repeat(64) })).toEqual({ ok: false, intent: "confirm", error: "bulkOp.refusal.digest_mismatch" });
    // Підтвердження з сторінки іншого виду (інші дозволи) — «не знайдено».
    expect(await postBulk("orders.revalidate", fields)).toEqual({ ok: false, intent: "confirm", error: "bulkOp.refusal.not_found" });
    expect(await postBulk("waybills.create", fields)).toEqual({ ok: true, intent: "confirm", operationId: preview.preview.operationId });
    expect(await postBulk("waybills.create", fields)).toEqual({ ok: false, intent: "confirm", error: "bulkOp.refusal.not_previewed" });
    expect((await operationRow(env, preview.preview.operationId!)).status).toBe("queued");
    // Сторінка показує поточну операцію виду («зайнято»), нова не підтверджується.
    const busy = await loadBulk("waybills.create");
    expect(busy.active).toMatchObject({ operationId: preview.preview.operationId, mine: true, status: "queued" });
  });

  it("busy banner: not shown for the person's own operation whose progress is on the page (?operation=); shown otherwise", async () => {
    const [op] = await env.handle.db.select().from(bulkOperations).where(eq(bulkOperations.status, "queued"));
    expect(op).toBeDefined();
    const busyText = DICTIONARIES.uk["bulkOp.busy"]!;
    const html = async (query: string) =>
      (await renderPage(bulkPage as never, `${BASE}/bulk/waybills.create${query}`, { actor: DEMO_OWNER, locale: "uk", basePath: "/demo", path: "bulk/:kind" })).html;
    expect(await html("")).toContain(busyText);
    const own = await html(`?operation=${op!.id}`);
    expect(own).not.toContain(busyText);
    expect(own).toContain(DICTIONARIES.uk["bulkOp.progress.title"]!);
    // Інша операція (видима, але не та, що на сторінці) — банер лишається.
    expect(await html(`?operation=00000000-0000-4000-8000-000000000000`)).toContain(busyText);
  });

  it("demo pump: each same-origin progress request processes ≤ DEMO_PUMP_MAX_ITEMS items until completed; cross-origin and production GET change nothing", async () => {
    const [op] = await env.handle.db.select().from(bulkOperations).where(eq(bulkOperations.status, "queued"));
    expect(op).toBeDefined();
    // Чужий origin — нічого не обробляється.
    const foreign = await loadStatus(op!.id, { Origin: "https://evil.example" });
    expect(foreign.detail.operation.counts.pending).toBe(op!.itemCount);
    // Робочий режим: GET лише читає.
    setCtx(DEMO_OWNER, "production");
    expect((await loadStatus(op!.id)).detail.operation.status).toBe("queued");
    setCtx(DEMO_OWNER);
    let previousPending = op!.itemCount;
    let polls = 0;
    for (;;) {
      const data = await loadStatus(op!.id);
      const pending = data.detail.operation.counts.pending;
      expect(previousPending - pending).toBeLessThanOrEqual(DEMO_PUMP_MAX_ITEMS);
      previousPending = pending;
      if (!data.detail.live) {
        expect(data.detail.operation.status).toBe("completed");
        break;
      }
      if (++polls > 20) throw new Error("demo pump did not finish");
    }
    expect(polls).toBeGreaterThanOrEqual(Math.ceil(op!.itemCount / DEMO_PUMP_MAX_ITEMS) - 1);
    const items = await itemRows(env, op!.id);
    expect(items.every((i) => i.status === "done" && i.resultCode === "created")).toBe(true);
    expect(await env.handle.db.select().from(shipments).where(inArray(shipments.orderId, items.map((i) => i.orderId)))).toHaveLength(items.length);
  });

  it("progress data has order numbers and codes only — no customer names, addresses, phones or emails", async () => {
    const [op] = await env.handle.db.select().from(bulkOperations).where(eq(bulkOperations.status, "completed"));
    const data = await loadStatus(op!.id);
    const json = JSON.stringify(data);
    const people = await env.handle.db
      .select({ a: orders.email, b: orders.shipFirstName, c: orders.shipLastName, d: orders.shipAddress1, e: orders.shipCity, f: orders.shipPostalCode, g: orders.shipPhone, h: orders.contactPhone })
      .from(orders)
      .where(inArray(orders.id, data.detail.items.map((i) => i.orderId)));
    const values = people.flatMap((p) => Object.values(p)).filter((v): v is string => typeof v === "string" && v.trim().length >= 4);
    expect(values.length).toBeGreaterThan(0);
    for (const v of values) expect(json, "PII leaked").not.toContain(v);
    for (const item of data.detail.items) expect(Object.keys(item).sort()).toEqual(["code", "orderId", "orderNumber", "seq", "status"]);
  });

  it("cancel action on the progress page (owner); staff cannot cancel the owner's operation", async () => {
    const preview = await postBulk("orders.revalidate", { intent: "preview", filter: "status=needs_correction" });
    if (!preview.ok || preview.intent !== "preview" || !preview.preview.operationId) throw new Error("no preview");
    const id = preview.preview.operationId;
    const cancel = (actor: Actor) => {
      setCtx(actor);
      return statusPage.action({ request: new Request(`${BASE}/operations/${id}`, { method: "POST", body: new URLSearchParams({ intent: "cancel" }) }), params: { operationId: id }, context: {} } as never);
    };
    expect(await cancel(DEMO_STAFF)).toEqual({ ok: false, error: "error.notFound" });
    expect(await cancel(DEMO_OWNER)).toEqual({ ok: true, message: "bulkOp.progress.cancelled" });
    expect(await cancel(DEMO_OWNER)).toEqual({ ok: false, error: "bulkOp.progress.notCancellable" });
  });
});

describe("SSR in uk and en without raw keys", () => {
  for (const locale of ["uk", "en"] as const) {
    it(`${locale}: bulk pages (waybills, revalidate, documents) and the progress page`, async () => {
      setCtx(DEMO_OWNER, "demo", locale);
      const d = DICTIONARIES[locale];
      const [op] = await env.handle.db.select().from(bulkOperations).where(eq(bulkOperations.status, "completed"));
      const pages: Array<[typeof bulkPage | typeof statusPage, string, string, string]> = [
        [bulkPage, `${BASE}/bulk/waybills.create?status=paid,awaiting_review`, "bulk/:kind", d["bulkOp.title.waybills.create"]!],
        [bulkPage, `${BASE}/bulk/orders.revalidate`, "bulk/:kind", d["bulkOp.title.orders.revalidate"]!],
        [bulkPage, `${BASE}/bulk/documents.print?docs=labels,invoice`, "bulk/:kind", d["bulkOp.title.documents.print"]!],
        [statusPage, `${BASE}/operations/${op!.id}`, "operations/:operationId", d["bulkOp.progress.title"]!],
      ];
      for (const [page, url, path, title] of pages) {
        const r = await renderPage(page as never, url, { actor: DEMO_OWNER, locale, basePath: "/demo", path });
        expect(r.status, url).toBe(200);
        const html = r.html.replace(/<script[\s\S]*?<\/script>/g, " ");
        expect(html, url).toContain(title.replace(/&/g, "&amp;"));
        expect(html, url).not.toMatch(/bulkOp\.|status\.[a-z_]+|problems\.category\.|role\.(owner|staff)/);
      }
    });
  }
});
