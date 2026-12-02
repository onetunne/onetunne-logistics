/**
 * Етап 7 (інтеграція I-A): кнопки «Масові дії» на сторінках «Замовлення», «Проблеми», «Накладні», «Комплектація»
 * (app/modules/bulk-operations/entry-links.server.ts). Лише види, на які актор має дозволи (BULK_KIND_PERMISSIONS,
 * обчислено в loader на сервері); фільтр сторінки переноситься лише коли має точний відповідник у BulkFilter, інакше —
 * посилання без фільтра. SSR uk/en (основа /demo і /app), власник і працівник без дозволів. Дані — демо (вигадані).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makeActor, type Actor } from "~/domain/permissions";
import { DICTIONARIES } from "~/i18n";
import { BULK_ENTRY_KINDS, bulkEntryLinks, ordersPageBulkFilter, pickingPageBulkFilter, problemsPageBulkFilter } from "~/modules/bulk-operations/entry-links.server";
import { bulkFilterFromQuery } from "~/modules/commands/catalog";
import { BULK_KIND_PERMISSIONS } from "~/modules/commands/types";
import type { RequestContext } from "~/server/types";
import type { TestEnv } from "../../helpers";
import { renderPage } from "../../stage6/analytics/render";
import { DEMO_OWNER, DEMO_STAFF, openBulkEnv } from "./helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/context.server")>()),
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

const NO_BULK = makeActor({ id: "demo-staff", displayName: "No bulk", role: "staff", overrides: { revoke: ["orders.bulk"] } });
const NO_ORDER_VIEW = makeActor({ id: "demo-staff", displayName: "No order view", role: "staff", overrides: { revoke: ["orders.view"] } });

let env: TestEnv;
let pages: Record<"orders" | "problems" | "waybills" | "picking", { loader: (a: never) => unknown; default: (p: never) => unknown }>;

function setCtx(actor: Actor, locale: "uk" | "en" = "uk", mode: "demo" | "production" = "demo") {
  m.ctx = { ...env.ctx(actor), mode, basePath: mode === "demo" ? "/demo" : "/app", locale };
}

beforeAll(async () => {
  env = await openBulkEnv();
  pages = {
    orders: await import("~/pages/orders"),
    problems: await import("~/pages/problems"),
    waybills: await import("~/pages/waybills"),
    picking: await import("~/pages/picking"),
  };
}, 120_000);
afterAll(async () => {
  await env.close();
});
beforeEach(() => setCtx(DEMO_OWNER));

async function render(page: keyof typeof pages, query = "", actor: Actor = DEMO_OWNER, locale: "uk" | "en" = "uk", basePath: "/demo" | "/app" = "/demo") {
  setCtx(actor, locale, basePath === "/demo" ? "demo" : "production");
  const r = await renderPage(pages[page] as never, `http://localhost${basePath}/${page}${query}`, { actor, locale, basePath, path: page });
  expect(r.status, `${page}${query}`).toBe(200);
  const html = r.html.replace(/<script[\s\S]*?<\/script>/g, " ");
  const links = [...html.matchAll(/href="([^"]*\/bulk\/[^"]*)"/g)].map((x) => x[1]!.replace(/&amp;/g, "&"));
  return { html, links, data: r.loaderData as { bulkLinks: Array<{ kind: string; search: string }> } };
}

describe("entry links: permissions and filter mapping (pure)", () => {
  it("only kinds the actor holds every permission for", () => {
    expect(bulkEntryLinks(DEMO_OWNER, BULK_ENTRY_KINDS.orders, null).map((l) => l.kind)).toEqual(["waybills.create", "orders.revalidate", "orders.resync"]);
    expect(bulkEntryLinks(NO_BULK, BULK_ENTRY_KINDS.orders, null)).toEqual([]);
    expect(bulkEntryLinks(NO_BULK, BULK_ENTRY_KINDS.picking, null).map((l) => l.kind)).toEqual(["documents.print"]);
    expect(bulkEntryLinks(NO_ORDER_VIEW, BULK_ENTRY_KINDS.picking, null)).toEqual([]);
    const noWaybills = makeActor({ id: "x", displayName: "x", role: "staff", overrides: { revoke: ["waybills.create"] } });
    expect(bulkEntryLinks(noWaybills, BULK_ENTRY_KINDS.waybills, null)).toEqual([]);
    expect(bulkEntryLinks(noWaybills, BULK_ENTRY_KINDS.orders, null).map((l) => l.kind)).toEqual(["orders.revalidate", "orders.resync"]);
    // Перевірка — та сама таблиця, що на сервері сторінки /bulk/:kind.
    for (const [kind, perms] of Object.entries(BULK_KIND_PERMISSIONS)) {
      const without = makeActor({ id: "y", displayName: "y", role: "staff", overrides: { revoke: [perms[0]!] } });
      expect(bulkEntryLinks(without, [kind as keyof typeof BULK_KIND_PERMISSIONS], null), kind).toEqual([]);
    }
  });

  it("Orders: status and country map exactly; search or «with problems» → no filter", () => {
    const base = { status: null, q: "", country: null, problems: false };
    expect(ordersPageBulkFilter(base)).toEqual({});
    expect(ordersPageBulkFilter({ ...base, status: "paid", country: "DE" })).toEqual({ status: ["paid"], country: "DE" });
    expect(ordersPageBulkFilter({ ...base, status: "paid", q: "1001" })).toBeNull();
    expect(ordersPageBulkFilter({ ...base, problems: true })).toBeNull();
  });

  it("Problems: open-tab category and country map; resolved / severity / source / suggestion / search → no filter", () => {
    const base = { tab: "open" as const, category: null, severity: null, country: null, source: null, suggestion: false, q: "" };
    expect(problemsPageBulkFilter({ ...base, category: "address", country: "PL" })).toEqual({ problemCategory: "address", country: "PL" });
    for (const extra of [{ tab: "resolved" as const }, { severity: "error" }, { source: "validation" }, { suggestion: true }, { q: "x" }]) {
      expect(problemsPageBulkFilter({ ...base, category: "address", ...extra }), JSON.stringify(extra)).toBeNull();
    }
  });

  it("Picking: queue tab / status tab, priority, country map; needs_waybill, model, colour, worker, search → no filter", () => {
    const base = { tab: "queue" as const, priority: null, country: null, model: null, color: null, worker: null, q: "" };
    expect(pickingPageBulkFilter(base)).toEqual({});
    expect(pickingPageBulkFilter({ ...base, tab: "packed", priority: 2, country: "DE" })).toEqual({ status: ["packed"], priority: "urgent", country: "DE" });
    expect(pickingPageBulkFilter({ ...base, priority: 0 })).toEqual({ priority: "normal" });
    expect(pickingPageBulkFilter({ ...base, priority: 1 })).toEqual({ priority: "high" });
    for (const extra of [{ tab: "needs_waybill" as const }, { model: "M1" }, { color: "black" }, { worker: "w" }, { q: "10" }]) {
      expect(pickingPageBulkFilter({ ...base, ...extra }), JSON.stringify(extra)).toBeNull();
    }
  });

  it("the link query is read back by the bulk page as the same filter (round trip)", () => {
    for (const filter of [{ status: ["paid" as const], country: "DE" }, { problemCategory: "address" as const }, { status: ["packed" as const], priority: "urgent" as const }]) {
      const [link] = bulkEntryLinks(DEMO_OWNER, ["documents.print"], filter);
      expect(bulkFilterFromQuery(new URLSearchParams(link!.search.slice(1)))).toEqual({ ok: true, filter });
    }
    // Недійсне значення ніколи не стає «усі замовлення з фільтром» — лише посилання без фільтра.
    expect(bulkEntryLinks(DEMO_OWNER, ["documents.print"], { country: "Germany" } as never)).toEqual([{ kind: "documents.print", search: "" }]);
  });
});

describe("entry links on the pages (SSR)", () => {
  it("owner: Orders, Problems, Waybills, Picking show «Масові дії» with the kinds of each page (relative to /demo)", async () => {
    const expected: Record<keyof typeof pages, string[]> = {
      orders: ["/demo/bulk/waybills.create", "/demo/bulk/orders.revalidate", "/demo/bulk/orders.resync"],
      problems: ["/demo/bulk/orders.revalidate"],
      waybills: ["/demo/bulk/waybills.create", "/demo/bulk/shipments.refresh_tracking"],
      picking: ["/demo/bulk/documents.print"],
    };
    for (const page of Object.keys(pages) as Array<keyof typeof pages>) {
      const r = await render(page);
      expect(r.links, page).toEqual(expected[page]);
      expect(r.html, page).toContain(DICTIONARIES.uk["bulkOp.entry.title"]!);
      expect(r.html, page).not.toMatch(/bulkOp\./);
    }
  });

  it("filters carried only when they map exactly", async () => {
    expect((await render("orders", "?status=paid&country=de")).links).toEqual([
      "/demo/bulk/waybills.create?status=paid&country=DE",
      "/demo/bulk/orders.revalidate?status=paid&country=DE",
      "/demo/bulk/orders.resync?status=paid&country=DE",
    ]);
    expect((await render("orders", "?status=paid&q=100")).links).toEqual(expected0("orders"));
    expect((await render("problems", "?category=address")).links).toEqual(["/demo/bulk/orders.revalidate?category=address"]);
    expect((await render("problems", "?category=address&severity=error")).links).toEqual(["/demo/bulk/orders.revalidate"]);
    expect((await render("picking", "?tab=packed&priority=2")).links).toEqual(["/demo/bulk/documents.print?status=packed&priority=urgent"]);
    expect((await render("picking", "?tab=needs_waybill")).links).toEqual(["/demo/bulk/documents.print"]);
    const withFilter = await render("orders", "?status=paid");
    expect(withFilter.html).toContain(DICTIONARIES.uk["bulkOp.entry.withFilter"]!);
    expect((await render("orders")).html).not.toContain(DICTIONARIES.uk["bulkOp.entry.withFilter"]!);
  });

  it("staff without orders.bulk: no bulk links on Orders, Problems, Waybills (Picking keeps documents.print); without orders.view — none on Picking", async () => {
    for (const page of ["orders", "problems", "waybills"] as const) {
      const r = await render(page, "", NO_BULK);
      expect(r.links, page).toEqual([]);
      expect(r.data.bulkLinks, page).toEqual([]);
      expect(r.html, page).not.toContain(`aria-label="${DICTIONARIES.uk["bulkOp.entry.title"]}"`);
    }
    expect((await render("picking", "", NO_BULK)).links).toEqual(["/demo/bulk/documents.print"]);
    const noView = await render("picking", "", NO_ORDER_VIEW);
    expect(noView.links).toEqual([]);
    expect(noView.data.bulkLinks).toEqual([]);
    // Типовий працівник має дозволи масових дій.
    expect((await render("orders", "", DEMO_STAFF)).links).toEqual(expected0("orders"));
  });

  it("English and the embedded base path (/app): translated, links under /app", async () => {
    const r = await render("waybills", "", DEMO_OWNER, "en", "/app");
    expect(r.links).toEqual(["/app/bulk/waybills.create", "/app/bulk/shipments.refresh_tracking"]);
    expect(r.html).toContain(DICTIONARIES.en["bulkOp.entry.title"]!);
    expect(r.html).toContain(DICTIONARIES.en["bulkOp.entry.shipments.refresh_tracking"]!);
    expect(r.html).not.toMatch(/bulkOp\./);
  });
});

function expected0(page: "orders"): string[] {
  return page === "orders" ? ["/demo/bulk/waybills.create", "/demo/bulk/orders.revalidate", "/demo/bulk/orders.resync"] : [];
}
