/**
 * Етап 7 (фінальний огляд, знахідка «bulk» 4): людина бачить УВЕСЬ список, який підтверджує («Підтверджується саме цей
 * список (N)»), і може виключити будь-яке замовлення на самій сторінці («Не включати» → ?exclude=, нова перевірка);
 * виключене повертається з підсумку фільтра («Повернути»). Список на сторінці — елементи самої перевірки (той, що покриває
 * відбиток), не окремий сухий прогін loader.
 *
 * Відповідь дії preview на клієнті отримує useFetcher; тут useFetcher підмінено (vi.mock react-router), щоб серверний
 * рендер показав панель підтвердження з тією самою відповіддю дії. PGlite; дані вигадані (демо).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { bulkOperationItems, orders } from "~/db/schema";
import { DICTIONARIES } from "~/i18n";
import { BULK_MAX_EXCLUDED } from "~/modules/commands/limits";
import type { RequestContext } from "~/server/types";
import type { TestEnv } from "../../helpers";
import { renderPage } from "../../stage6/analytics/render";
import { DEMO_OWNER, openBulkEnv } from "./helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null, fetcherData: undefined as unknown }));
vi.mock("~/server/context.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/context.server")>()),
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));
// Відповідь дії, яку на клієнті повернув би useFetcher (перевірка ConfirmPanel). Решта react-router — справжня.
vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  return {
    ...actual,
    useFetcher: (...args: Parameters<typeof actual.useFetcher>) => {
      const real = actual.useFetcher(...args);
      return m.fetcherData === undefined ? real : { ...real, state: "idle", data: m.fetcherData };
    },
  };
});

let env: TestEnv;
let bulkPage: typeof import("~/pages/bulk-operation");
const BASE = "http://localhost/demo";
const uk = DICTIONARIES.uk;

beforeAll(async () => {
  env = await openBulkEnv();
  bulkPage = await import("~/pages/bulk-operation");
}, 180_000);

afterAll(async () => {
  await env?.close();
});

beforeEach(() => {
  m.ctx = { ...env.ctx(DEMO_OWNER), mode: "demo", basePath: "/demo", locale: "uk" };
  m.fetcherData = undefined;
});

async function preview(kind: string, exclude = "") {
  const r = await bulkPage.action({
    request: new Request(`${BASE}/bulk/${kind}`, { method: "POST", body: new URLSearchParams({ intent: "preview", filter: "", exclude }) }),
    params: { kind },
    context: {},
  } as never);
  if (!r.ok || r.intent !== "preview" || !r.preview.operationId) throw new Error("no preview");
  return r;
}

async function boundNumbers(operationId: string): Promise<string[]> {
  const rows = await env.handle.db
    .select({ orderNumber: orders.orderNumber })
    .from(bulkOperationItems)
    .innerJoin(orders, eq(orders.id, bulkOperationItems.orderId))
    .where(eq(bulkOperationItems.operationId, operationId))
    .orderBy(bulkOperationItems.seq);
  return rows.map((r) => r.orderNumber);
}

/** SSR сторінки з відповіддю дії preview (як після перевірки на клієнті); без <script> (там дані loader). */
async function renderWith(result: unknown, query = "") {
  m.fetcherData = result;
  try {
    const r = await renderPage(bulkPage as never, `${BASE}/bulk/orders.revalidate${query}`, { actor: DEMO_OWNER, locale: "uk", basePath: "/demo", path: "bulk/:kind" });
    expect(r.status).toBe(200);
    return r.html.replace(/<script[\s\S]*?<\/script>/g, " ").replace(/&amp;/g, "&");
  } finally {
    m.fetcherData = undefined;
  }
}

describe("the person sees the whole list they confirm and can exclude orders on the page", () => {
  it("preview action returns every bound order (= operation items in seq order), not just 10 samples", async () => {
    const r = await preview("orders.revalidate");
    const bound = await boundNumbers(r.preview.operationId!);
    expect(bound.length).toBe(r.preview.itemCount);
    expect(bound.length).toBeGreaterThan(10);
    expect(r.preview.readyOrders.map((o) => o.orderNumber)).toEqual(bound);
    for (const o of r.preview.readyOrders) expect(Object.keys(o).sort()).toEqual(["orderId", "orderNumber", "status"]);
  });

  it("confirm panel shows every bound order with «Don't include» (GET ?exclude=…), next to the button «(N)»", async () => {
    const r = await preview("orders.revalidate");
    const html = await renderWith(r);
    const numbers = r.preview.readyOrders.map((o) => o.orderNumber);
    expect(html).toContain(uk["bulkOp.confirm.button.orders.revalidate"]!.replace("{count}", String(numbers.length)));
    expect(html).toContain(uk["bulkOp.confirm.list"]!.replace("{count}", String(numbers.length)));
    const missing = numbers.filter((n) => !html.includes(`>${n}</a>`));
    expect(missing, "orders confirmed but not shown before confirmation").toEqual([]);
    for (const n of numbers) expect(html).toContain(`href="/demo/bulk/orders.revalidate?exclude=${n.replace("#", "")}"`);
    expect((html.match(new RegExp(`>${uk["bulkOp.exclude.link"]!}<`, "g")) ?? []).length).toBe(numbers.length);
  });

  it("?exclude=<n> → the next check drops exactly that order (new fingerprint), the summary offers «Include again»", async () => {
    const all = await preview("orders.revalidate");
    const victim = all.preview.readyOrders[2]!.orderNumber;
    const without = await preview("orders.revalidate", victim.replace("#", ""));
    expect(without.preview.readyOrders.map((o) => o.orderNumber)).toEqual(all.preview.readyOrders.map((o) => o.orderNumber).filter((n) => n !== victim));
    expect(without.preview.itemCount).toBe(all.preview.itemCount - 1);
    expect(without.preview.idsSha256).not.toBe(all.preview.idsSha256);
    expect(await boundNumbers(without.preview.operationId!)).not.toContain(victim);
    const html = await renderWith(without, `?exclude=${victim.replace("#", "")}`);
    expect(html).toContain(uk["bulkOp.filter.excluded"]!);
    // «Повернути» — той самий шлях без цього номера; інші виключення додаються до наявного.
    expect(html).toContain(`href="/demo/bulk/orders.revalidate"`);
    expect(html).toContain(uk["bulkOp.exclude.undo"]!.replace("{number}", victim));
    const other = without.preview.readyOrders[0]!.orderNumber.replace("#", "");
    expect(html).toContain(`href="/demo/bulk/orders.revalidate?exclude=${victim.replace("#", "")},${other}"`);
    expect(html).not.toContain(`>${victim}</a>`);
  });

  it("other query parameters stay; ?operation= is dropped (a new check)", async () => {
    expect(bulkPage.searchWithExclude("?status=paid&exclude=1001&embedded=1&operation=x", ["#1001", "#1002"])).toBe("?status=paid&exclude=1001,1002&embedded=1");
    expect(bulkPage.searchWithExclude("?exclude=1001", [])).toBe("");
  });

  it(`at the exclusion limit (${BULK_MAX_EXCLUDED}) there are no more «Don't include» links, a note says why`, async () => {
    const r = await preview("orders.revalidate");
    const many = Array.from({ length: BULK_MAX_EXCLUDED }, (_, i) => String(9001 + i)).join(",");
    const html = await renderWith(r, `?exclude=${many}`);
    expect(html).toContain(uk["bulkOp.exclude.limit"]!.replace("{max}", String(BULK_MAX_EXCLUDED)));
    expect(html).not.toContain(`>${uk["bulkOp.exclude.link"]!}<`);
    for (const o of r.preview.readyOrders) expect(html).toContain(`>${o.orderNumber}</a>`);
  });

  it("long list (> 20) starts collapsed, short list open; English without raw keys", async () => {
    const r = await preview("orders.revalidate");
    const open = await renderWith(r);
    expect(open).toMatch(/<details open="">/);
    const longList = { ...r, preview: { ...r.preview, readyOrders: [...r.preview.readyOrders, ...r.preview.readyOrders].slice(0, 21).map((o, i) => ({ ...o, orderId: `${o.orderId.slice(0, -4)}${String(1000 + i)}` })) } };
    expect(await renderWith(longList)).not.toMatch(/<details open="">/);
    m.ctx = { ...env.ctx(DEMO_OWNER), mode: "demo", basePath: "/demo", locale: "en" };
    m.fetcherData = r;
    const en = (await renderPage(bulkPage as never, `${BASE}/bulk/orders.revalidate?exclude=1001`, { actor: DEMO_OWNER, locale: "en", basePath: "/demo", path: "bulk/:kind" })).html.replace(
      /<script[\s\S]*?<\/script>/g,
      " ",
    );
    m.fetcherData = undefined;
    expect(en).toContain(DICTIONARIES.en["bulkOp.exclude.link"]!.replace("'", "&#x27;"));
    expect(en).not.toMatch(/bulkOp\.|status\.[a-z_]+/);
  });
});
