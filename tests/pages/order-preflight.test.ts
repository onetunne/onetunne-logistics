/**
 * Сторінка замовлення: панель «Перевірка перед створенням накладної» (loader + серверний рендер). Демо-середовище
 * (PGlite у пам'яті), тестовий перевізник; нічого не надсилається.
 */
import { eq } from "drizzle-orm";
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ShellData } from "~/components/shell-types";
import { WaybillPreflightPanel } from "~/components/waybill-preflight";
import { orders } from "~/db/schema";
import { PERMISSIONS } from "~/domain/permissions";
import { DICTIONARIES } from "~/i18n";
import { resetEnvCache } from "~/lib/env.server";
import { formatMoney } from "~/lib/format";
import { PREFLIGHT_NOTICES, type PreflightNotice, type PreflightSummary, type WaybillPreflight } from "~/modules/shipments/preflight.server";
import { demoRoleCookie } from "~/server/cookies.server";
import { getDemoRuntime } from "~/server/demo-runtime.server";

const saved = { DEMO_MODE: process.env.DEMO_MODE, DEMO_DATA_DIR: process.env.DEMO_DATA_DIR, DEMO_PASSWORD: process.env.DEMO_PASSWORD };
let page: typeof import("~/pages/order-detail");

beforeAll(async () => {
  process.env.DEMO_MODE = "true";
  process.env.DEMO_DATA_DIR = "memory";
  delete process.env.DEMO_PASSWORD;
  resetEnvCache();
  page = await import("~/pages/order-detail");
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetEnvCache();
});

type Role = "owner" | "staff";
const headers = async (role?: Role): Promise<HeadersInit> => (role ? { Cookie: await demoRoleCookie.serialize(role) } : {});
const urlOf = (orderId: string) => `http://localhost/demo/orders/${orderId}`;

async function orderIdOf(number: string): Promise<string> {
  const { handle } = await getDemoRuntime();
  const [row] = await handle.db.select({ id: orders.id }).from(orders).where(eq(orders.orderNumber, number));
  if (!row) throw new Error(`order ${number} not found`);
  return row.id;
}

async function load(orderId: string, role?: Role) {
  return page.loader({ request: new Request(urlOf(orderId), { headers: await headers(role) }), params: { orderId }, context: {} } as never);
}

async function act(orderId: string, fields: Record<string, string>, role?: Role) {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  return page.action({ request: new Request(urlOf(orderId), { method: "POST", body, headers: await headers(role) }), params: { orderId }, context: {} } as never);
}

async function render(orderId: string): Promise<string> {
  const shell: ShellData = {
    mode: "demo",
    basePath: "/demo",
    actor: { id: "demo-owner", displayName: "Demo Owner", role: "owner", permissions: [...PERMISSIONS] },
    nav: [],
    automation: { mode: "semi", globalPause: false },
    openProblems: 0,
    demo: null,
  };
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
          children: [{ id: "demo-order", path: "orders/:orderId", loader: page.loader, action: page.action, Component: page.default }],
        },
      ],
    },
  ];
  const handler = createStaticHandler(routes);
  const context = await handler.query(new Request(urlOf(orderId), { headers: await headers("owner") }));
  if (context instanceof Response) throw new Error(`unexpected response ${context.status}`);
  expect(context.errors).toBeNull();
  return renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context }));
}

describe("order page: waybill pre-check panel", () => {
  it("a paid order shows the panel with the failed status check; after validation all checks pass", async () => {
    const first = await orderIdOf("#1001");
    const before = await load(first, "owner");
    expect(before.preflight).not.toBeNull();
    expect(before.preflight!.checks.find((c) => c.key === "status")?.ok).toBe(false);

    // Перше демо-замовлення, яке після перевірки готове до накладної (у демо є й навмисно проблемні).
    let readyId: string | null = null;
    for (let n = 1001; n <= 1013 && !readyId; n++) {
      const id = await orderIdOf(`#${n}`);
      expect(await act(id, { intent: "validate" }, "owner")).toMatchObject({ ok: true });
      const after = await load(id, "owner");
      if (after.order.status === "awaiting_review") readyId = id;
      else expect(after.preflight!.ready).toBe(false);
    }
    expect(readyId, "demo data must contain an order ready for a waybill").not.toBeNull();
    expect((await load(readyId!, "owner")).preflight!.ready).toBe(true);
    const html = await render(readyId!);
    expect(html).toContain(DICTIONARIES.uk["order.preflight.title"]!);
    expect(html).toContain(DICTIONARIES.uk["order.preflight.ready"]!);
    expect(html).not.toMatch(/order\.preflight\.[a-zA-Z.]+/);
  });

  it("staff with waybill rights sees the panel too; an order with an active waybill has no panel", async () => {
    const id = await orderIdOf("#1002");
    expect((await load(id, "staff")).preflight).not.toBeNull();
    const withWaybill = await orderIdOf("#0998");
    expect((await load(withWaybill, "owner")).preflight).toBeNull();
  });

  it("missing shipper fields follow the carrier rule: a branch replaces the sender address", async () => {
    const id = await orderIdOf("#1003");
    const data = await load(id, "owner");
    // Демо: адреса й відділення заповнені — нічого не бракує.
    expect(data.missingShipperFields).toEqual([]);
  });
});

describe("panel: who pays customs and the notices (uk / en)", () => {
  type Payer = NonNullable<NonNullable<PreflightSummary["customs"]>["payer"]>;

  function preflight(payer: Payer | null, notices: PreflightNotice[] = [], failed = false): WaybillPreflight {
    return {
      carrier: { code: "nova_post", displayName: "Nova Post", mode: "live", canCreate: true, canValidate: true, canQuote: false },
      checks: [{ key: "status", ok: !failed, params: { status: "awaiting_review" } }],
      carrierProblems: [],
      notices,
      ready: !failed,
      summary: {
        senderBranch: "Test branch 1",
        senderBranchFromDirectory: true,
        recipientCountry: "GB",
        recipientCity: "London",
        recipientBuilding: "12",
        recipientUnit: "Flat 3",
        packageCode: "box_m",
        parcelSource: "manual",
        dimensionsCm: { length: 30, width: 20, height: 10 },
        actualWeightGrams: 500,
        volumetricWeightGrams: null,
        chargeableWeightGrams: 500,
        weightSource: "computed",
        declaredValue: { amount: "129.00", currency: "EUR" },
        customs: {
          incoterm: payer?.who === "Recipient" ? "DAP" : "DDP",
          payer,
          invoiceType: "commercial",
          total: { amount: "129.00", currency: "EUR" },
          items: 1,
          missingHs: 0,
          euNoSku: 0,
        },
      },
    };
  }

  async function renderPanel(locale: "uk" | "en", data: WaybillPreflight): Promise<string> {
    const shell = { mode: "app", basePath: "/app", actor: null, nav: [], automation: { mode: "semi", globalPause: false }, openProblems: 0, demo: null };
    const handler = createStaticHandler([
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
            children: [{ id: "x", path: "x", Component: () => h(WaybillPreflightPanel, { preflight: data, canOpenSettings: true }) }],
          },
        ],
      },
    ] as never);
    const context = await handler.query(new Request("http://localhost/app/x"));
    if (context instanceof Response) throw new Error(`unexpected response ${context.status}`);
    expect(context.errors).toBeNull();
    // React екранує апострофи, лапки й «&» — порівнюємо з текстом словника.
    return renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context }))
      .replace(/&#x27;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, "&");
  }

  const LIMIT = { amount: "135.00", currency: "GBP" };
  const reasons: [string, Payer][] = [
    ["dap_configured", { who: "Recipient", reason: "dap_configured", limit: null, sent: true }],
    ["sender_allowed", { who: "Sender", reason: "sender_allowed", limit: LIMIT, sent: true }],
    ["sender_not_allowed", { who: "Recipient", reason: "sender_not_allowed", limit: null, sent: true }],
    ["over_limit", { who: "Recipient", reason: "over_limit", limit: LIMIT, sent: true }],
    ["limit_not_checked", { who: "Sender", reason: "limit_not_checked", limit: LIMIT, sent: true }],
    ["not_confirmed", { who: "Sender", reason: "not_confirmed", limit: null, sent: true }],
    ["not_confirmed.notSent", { who: "Sender", reason: "not_confirmed", limit: null, sent: false }],
  ];

  it.each(["uk", "en"] as const)("%s: every reason and every notice is a plain text without keys or {params}", async (locale) => {
    const dict = DICTIONARIES[locale];
    for (const [key, payer] of reasons) {
      const html = await renderPanel(locale, preflight(payer));
      expect(html).toContain(dict["order.preflight.payer"]!);
      expect(html, key).toContain(dict[`order.preflight.payer.${key}`]!.replace("{limit}", formatMoney(LIMIT.amount, LIMIT.currency, locale)));
      expect(html).not.toMatch(/order\.preflight\.|\{[a-z]+\}/i);
    }
    const all = await renderPanel(locale, preflight(reasons[0]![1], [...PREFLIGHT_NOTICES]));
    for (const n of PREFLIGHT_NOTICES) expect(all, n).toContain(dict[`order.preflight.notice.${n}`]!);
    expect(all).not.toMatch(/order\.preflight\.|\{[a-z]+\}/i);
  });

  it.each(["uk", "en"] as const)("%s: the house number and the flat are shown the way the carrier will get them", async (locale) => {
    const label = DICTIONARIES[locale]["order.preflight.building"]!;
    const rowOf = (html: string) => html.slice(html.indexOf(label)).replace(/<[^>]+>/g, "|").replace(/\|+/g, "|").split("|").slice(0, 2);
    const data = preflight(null);
    expect(rowOf(await renderPanel(locale, data))).toEqual([label, "12 · Flat 3"]);
    expect(rowOf(await renderPanel(locale, { ...data, summary: { ...data.summary!, recipientUnit: null } }))).toEqual([label, "12"]);
    expect(rowOf(await renderPanel(locale, { ...data, summary: { ...data.summary!, recipientBuilding: null, recipientUnit: null } }))).toEqual([label, "—"]);
  });

  it("notices are visible without opening the panel, and everything still counts as ready", async () => {
    const quiet = await renderPanel("uk", preflight(reasons[1]![1]));
    expect(quiet).not.toMatch(/<details[^>]*\sopen/);
    expect(quiet).not.toContain(DICTIONARIES.uk["order.preflight.notices"]!);
    const noticed = await renderPanel("uk", preflight(reasons[2]![1], ["dutiesByRecipient", "contractMissing"]));
    // Панель лишається згорнутою, а попередження — перед нею (у згорнутій їх ніхто не побачив би).
    expect(noticed).not.toMatch(/<details[^>]*\sopen/);
    const beforePanel = noticed.slice(0, noticed.indexOf("<details"));
    for (const key of ["notices", "notice.dutiesByRecipient", "notice.contractMissing"]) expect(beforePanel, key).toContain(DICTIONARIES.uk[`order.preflight.${key}`]!);
    expect(noticed).toContain(DICTIONARIES.uk["order.preflight.ready"]!);
    expect(noticed).not.toContain("✗");
    // Є справжня помилка — панель відкрита, попередження її не приховують.
    expect(await renderPanel("uk", preflight(reasons[2]![1], ["dutiesByRecipient"], true))).toMatch(/<details[^>]*\sopen/);
    // Інший перевізник: рядка «Хто платить мито» немає.
    expect(await renderPanel("uk", preflight(null))).not.toContain(DICTIONARIES.uk["order.preflight.payer"]!);
  });
});
