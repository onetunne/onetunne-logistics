/**
 * Етап 7 (S7-4): заповнення форм складу з посилання Sidekick (`ot_form_link`) — app/lib/form-prefill.ts (чисті правила,
 * спільні з сервером), app/hooks/use-form-prefill.ts (хук + повторний експорт) і мінімальна зміна pages/warehouse-item.tsx.
 * Лише заповнення: форма розгорнута з кількістю, НІЧОГО не надсилається (рух складу не створюється), права ті самі (без
 * warehouse.receive форми немає). Інтеграція: посилання, яке повертає `ot_form_link`, відкриває саме цю заповнену форму
 * (картка позиції; нова партія — loader форми підставляє кількість). PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { count, eq } from "drizzle-orm";
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ShellData } from "~/components/shell-types";
import { inventoryMovements, productionBatches, productVariants } from "~/db/schema";
import { makeActor, type Actor } from "~/domain/permissions";
import { DICTIONARIES, type Locale } from "~/i18n";
import * as lib from "~/lib/form-prefill";
import { FORM_KINDS } from "~/modules/commands/catalog";
import { executeCommand } from "~/modules/commands/dispatch.server";
import { ensureStockItemForVariant } from "~/modules/inventory/ledger.server";
import { MAX_OPERATION_QUANTITY } from "~/modules/warehouse/constants";
import type { RequestContext } from "~/server/types";
import { FORM_PREFILL_KEYS, ITEM_PREFILL_FORMS, itemFormPrefillSearch, parseItemFormPrefill } from "~/hooks/use-form-prefill";
import { OWNER, createTestEnv, type TestEnv } from "../../helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

const NO_RECEIVE: Actor = makeActor({ id: "s7-4-viewer", displayName: "Viewer", role: "staff", overrides: { revoke: ["warehouse.receive", "warehouse.adjust"] } });

let env: TestEnv;
let itemPage: typeof import("~/pages/warehouse-item");
let batchPage: typeof import("~/pages/production-batch");
let stockItemId = "";
let variant: { id: string; productId: string };

beforeAll(async () => {
  env = await createTestEnv();
  itemPage = await import("~/pages/warehouse-item");
  batchPage = await import("~/pages/production-batch");
  const [v] = await env.handle.db.select({ id: productVariants.id, productId: productVariants.productId }).from(productVariants).where(eq(productVariants.sku, "OT-GR-BLK"));
  variant = v!;
  stockItemId = await ensureStockItemForVariant(env.handle.db, variant.id);
});
afterAll(async () => {
  await env.close();
});

async function render(search: string, actor: Actor = OWNER, locale: Locale = "uk"): Promise<string> {
  m.ctx = { ...env.ctx(actor), mode: "production", basePath: "/app", locale } as RequestContext;
  const shell: ShellData = {
    mode: "production",
    basePath: "/app",
    actor: { id: actor.id, displayName: actor.displayName, role: actor.role, permissions: [...actor.permissions] },
    nav: [],
    automation: { mode: "semi", globalPause: false },
    openProblems: 0,
    demo: null,
  };
  const routes = [
    {
      id: "root",
      path: "/",
      loader: () => ({ locale }),
      Component: Outlet,
      children: [
        {
          id: "routes/app-layout",
          path: "app",
          loader: () => shell,
          Component: Outlet,
          children: [{ id: "page", path: "warehouse/items/:stockItemId", loader: itemPage.loader, action: itemPage.action, Component: itemPage.default }],
        },
      ],
    },
  ];
  const handler = createStaticHandler(routes as never);
  const context = await handler.query(new Request(`http://localhost/app/warehouse/items/${stockItemId}${search}`));
  if (context instanceof Response) throw new Error(`unexpected response ${context.status}`);
  expect(context.errors).toBeNull();
  return renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context }));
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");

/** Відкривальний тег <details> розділу з цим заголовком (або null). */
function detailsTag(html: string, summary: string): string | null {
  const at = html.indexOf(esc(summary));
  if (at < 0) return null;
  const start = html.lastIndexOf("<details", at);
  return start < 0 ? null : html.slice(start, html.indexOf(">", start) + 1);
}
const valueOf = (html: string, id: string) => {
  const i = html.indexOf(`id="${id}"`);
  if (i < 0) return null;
  const start = html.lastIndexOf("<input", i);
  const tag = html.slice(start, html.indexOf(">", i) + 1);
  return /\bvalue="([^"]*)"/.exec(tag)?.[1] ?? "";
};

async function movementCount(): Promise<number> {
  const [row] = await env.handle.db.select({ n: count() }).from(inventoryMovements);
  return Number(row?.n ?? 0);
}

describe("parse / build (pure)", () => {
  it("the pure helpers live in app/lib/form-prefill.ts; the hook module re-exports the same functions", () => {
    expect(parseItemFormPrefill).toBe(lib.parseItemFormPrefill);
    expect(itemFormPrefillSearch).toBe(lib.itemFormPrefillSearch);
    expect(FORM_PREFILL_KEYS).toBe(lib.FORM_PREFILL_KEYS);
    expect(ITEM_PREFILL_FORMS).toBe(lib.ITEM_PREFILL_FORMS);
    expect(lib.isPrefillQuantity(MAX_OPERATION_QUANTITY)).toBe(true);
    for (const q of [0, -1, 1.5, MAX_OPERATION_QUANTITY + 1, Number.NaN, null, undefined]) expect(lib.isPrefillQuantity(q), String(q)).toBe(false);
  });

  it("the two prefillable forms are catalog FORM_KINDS; round trip", () => {
    for (const f of ITEM_PREFILL_FORMS) expect(FORM_KINDS).toContain(f);
    expect(itemFormPrefillSearch("receive_stock", 5)).toBe("?op=receive_stock&qty=5");
    expect(parseItemFormPrefill(new URLSearchParams("op=receive_stock&qty=5"))).toEqual({ form: "receive_stock", quantity: "5" });
    expect(parseItemFormPrefill(new URLSearchParams(itemFormPrefillSearch("mark_defective", 2).slice(1)))).toEqual({ form: "mark_defective", quantity: "2" });
    expect(FORM_PREFILL_KEYS).toEqual({ op: "op", quantity: "qty" });
  });

  it("unknown form → null; invalid quantity → the form opens empty (a hint, never data)", () => {
    for (const q of ["stock_count", "production_receipt", "", "RECEIVE_STOCK", "receive_stock%00"]) expect(parseItemFormPrefill(new URLSearchParams({ op: q, qty: "3" }))).toBeNull();
    for (const qty of ["0", "-1", "1.5", "abc", "1e3", " ", String(MAX_OPERATION_QUANTITY + 1), "9999999"]) {
      expect(parseItemFormPrefill(new URLSearchParams({ op: "receive_stock", qty })), qty).toEqual({ form: "receive_stock", quantity: "" });
    }
    expect(parseItemFormPrefill(new URLSearchParams({ op: "receive_stock", qty: "007" }))).toEqual({ form: "receive_stock", quantity: "7" });
    expect(itemFormPrefillSearch("receive_stock", 0)).toBe("?op=receive_stock");
    expect(itemFormPrefillSearch("receive_stock", null)).toBe("?op=receive_stock");
  });
});

describe("warehouse item page: prefill renders values but does not submit", () => {
  for (const locale of ["uk", "en"] as const) {
    it(`${locale}: ?op=receive_stock&qty=7 → «Receive» opened with 7; nothing recorded`, async () => {
      const before = await movementCount();
      const html = await render("?op=receive_stock&qty=7", OWNER, locale);
      expect(detailsTag(html, DICTIONARIES[locale]["warehouse.op.receive.title"]!)).toMatch(/\bopen=""/);
      expect(detailsTag(html, DICTIONARIES[locale]["warehouse.op.defect.title"]!)).not.toMatch(/\bopen=""/);
      expect(valueOf(html, "wh-receive-qty")).toBe("7");
      expect(valueOf(html, "wh-defect-qty")).toBe("");
      // Попередній перегляд операції — як після введення людиною; кнопка підтвердження активна, але не натиснута.
      expect(html).toContain(esc(DICTIONARIES[locale]["warehouse.op.receive.submit"]!));
      expect(await movementCount()).toBe(before);
    });
  }

  it("?op=mark_defective&qty=2 → «Mark defective» opened with 2; receive closed and empty", async () => {
    const html = await render("?op=mark_defective&qty=2");
    expect(detailsTag(html, DICTIONARIES.uk["warehouse.op.defect.title"]!)).toMatch(/\bopen=""/);
    expect(detailsTag(html, DICTIONARIES.uk["warehouse.op.receive.title"]!)).not.toMatch(/\bopen=""/);
    expect(valueOf(html, "wh-defect-qty")).toBe("2");
    expect(valueOf(html, "wh-receive-qty")).toBe("");
  });

  it("without / with an unknown op → unchanged page (everything closed and empty)", async () => {
    for (const search of ["", "?op=stock_count&qty=3", "?qty=9"]) {
      const html = await render(search);
      expect(detailsTag(html, DICTIONARIES.uk["warehouse.op.receive.title"]!), search).not.toMatch(/\bopen=""/);
      expect(valueOf(html, "wh-receive-qty"), search).toBe("");
    }
  });

  it("prefill never bypasses permissions: without warehouse.receive there is no form to fill", async () => {
    const html = await render("?op=receive_stock&qty=7", NO_RECEIVE);
    expect(html).not.toContain('id="wh-receive-qty"');
    expect(valueOf(html, "wh-receive-qty")).toBeNull();
  });
});

describe("ot_form_link → page: the returned link opens exactly the pre-filled form (nothing is submitted)", () => {
  /** app://app/<шлях> → шлях застосунку з /app (як його відкриє Shopify у вбудованому застосунку). */
  const pathOf = (url: string) => {
    expect(url.startsWith("app://app/")).toBe(true);
    return url.slice("app://app".length);
  };
  async function formLink(input: Record<string, unknown>): Promise<{ url: string; prefilled: boolean }> {
    const r = await executeCommand(env.ctx(OWNER), { channel: "sidekick", name: "ot_form_link", input: { sku: "OT-GR-BLK", ...input } }, { journal: false });
    expect(r.ok ? "ok" : r.code).toBe("ok");
    const out = (r.ok ? r.output : null) as { prefilled: boolean; results: Array<{ url: string }> };
    expect(out.results).toHaveLength(1);
    return { url: out.results[0]!.url, prefilled: out.prefilled };
  }

  it("receive_stock qty 9 → /warehouse/items/<id>?op=receive_stock&qty=9 renders «Receive» open with 9", async () => {
    const before = await movementCount();
    const link = await formLink({ form: "receive_stock", quantity: 9 });
    expect(link).toEqual({ url: `app://app/warehouse/items/${stockItemId}?op=receive_stock&qty=9`, prefilled: true });
    const path = pathOf(link.url);
    const html = await render(path.slice(path.indexOf("?")));
    expect(detailsTag(html, DICTIONARIES.uk["warehouse.op.receive.title"]!)).toMatch(/\bopen=""/);
    expect(valueOf(html, "wh-receive-qty")).toBe("9");
    expect(await movementCount()).toBe(before);
  });

  it("mark_defective without quantity → the defect form opens empty; prefilled = false", async () => {
    const link = await formLink({ form: "mark_defective" });
    expect(link).toEqual({ url: `app://app/warehouse/items/${stockItemId}?op=mark_defective`, prefilled: false });
    const path = pathOf(link.url);
    const html = await render(path.slice(path.indexOf("?")));
    expect(detailsTag(html, DICTIONARIES.uk["warehouse.op.defect.title"]!)).toMatch(/\bopen=""/);
    expect(valueOf(html, "wh-defect-qty")).toBe("");
  });

  it("production_batch qty 12 → the new-batch loader selects the product and pre-fills 12 for the variant; no batch is created", async () => {
    const [before] = await env.handle.db.select({ n: count() }).from(productionBatches);
    const link = await formLink({ form: "production_batch", quantity: 12 });
    expect(link).toEqual({ url: `app://app/production/new?product=${variant.productId}&qty.${variant.id}=12`, prefilled: true });
    m.ctx = { ...env.ctx(OWNER), mode: "production", basePath: "/app", locale: "uk" } as RequestContext;
    const data = (await batchPage.loader({ request: new Request(`http://localhost${pathOf(link.url).replace(/^/, "/app")}`), params: { batchId: "new" }, context: {} } as never)) as {
      mode: string;
      editor: { selected: string[]; values: Record<string, { qty: number }> };
    };
    expect(data.mode).toBe("create");
    expect(data.editor.selected).toEqual([variant.productId]);
    expect(data.editor.values).toEqual({ [variant.id]: { qty: 12 } });
    const [after] = await env.handle.db.select({ n: count() }).from(productionBatches);
    expect(after!.n).toBe(before!.n);
  });
});
