import { eq } from "drizzle-orm";
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShellData } from "~/components/shell-types";
import { auditLog, orders, shipments } from "~/db/schema";
import { makeActor, type Actor } from "~/domain/permissions";
import { DICTIONARIES } from "~/i18n";
import type { CarrierAdapter, CarrierRegistry } from "~/integrations/carriers/types";
import { formatDateTime } from "~/lib/format";
import { parseWaybillFilters } from "~/modules/shipments/waybill-categories";
import { loadWaybillList } from "~/modules/shipments/waybill-list.server";
import { TRACKING_POLL_ENTITY, TRACKING_POLL_FAILED, TRACKING_POLL_RECOVERED } from "~/modules/tracking/poll-health.server";
import type { RequestContext } from "~/server/types";
import { OWNER, STAFF, createTestEnv, type TestEnv } from "../helpers";

/**
 * Головна під час збою опитування відстеження перевізника (PGlite, без демо-даних; контекст запиту підмінено, перевізник з
 * відстеженням — вигаданий): одне повідомлення на перевізника з часом початку збою (Київ) і посиланням на помилки
 * інтеграцій у центрі проблем; плитка «Затримані відправлення» рахує «без руху» станом на початок збою; після
 * відновлення — повідомлення немає, плитка — як раніше. Список, куди веде плитка («Накладні» → «Без змін», ?stale=1),
 * рахує так само (позначка «N дн. без змін» — теж станом на початок збою).
 */
const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

const NOW = new Date("2026-12-10T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const OUTAGE = ago(2);

const TRACKED = {
  code: "nova_post",
  displayName: "Nova Post (fictional)",
  mode: "live",
  capabilities: { tracking: true, createShipment: false },
  getTracking: async () => [],
} as unknown as CarrierAdapter;
const CARRIERS: CarrierRegistry = { get: (c) => (c === TRACKED.code ? TRACKED : undefined), list: () => [TRACKED], getDefault: () => undefined };

let env: TestEnv;
let page: typeof import("~/pages/dashboard");

function setContext(actor: Actor = STAFF, locale: "uk" | "en" = "uk") {
  m.ctx = { ...env.ctx(actor), carriers: CARRIERS, now: () => NOW, basePath: "/demo", locale };
}

const poll = (action: string, when: Date) =>
  env.handle.db.insert(auditLog).values({
    actorType: "system",
    actorId: "system",
    action,
    entityType: TRACKING_POLL_ENTITY,
    entityId: "nova_post",
    details: {},
    createdAt: when,
  });

beforeAll(async () => {
  env = await createTestEnv({ seed: false });
  page = await import("~/pages/dashboard");
  const [order] = await env.handle.db
    .insert(orders)
    .values({ source: "demo", orderNumber: "#T-OUT-1", status: "in_transit", currency: "EUR", subtotal: "10.00", total: "10.00" })
    .returning({ id: orders.id });
  // 6 дн. без зміни статусу: «затримана» (> 5 дн.), але станом на початок збою (2 дн. тому) — лише 4 дн.
  await env.handle.db.insert(shipments).values({
    orderId: order!.id,
    carrierCode: "nova_post",
    mode: "live",
    status: "created",
    carrierReference: "REF-OUT-1",
    waybillNumber: "20450000000001",
    createdBy: "test",
    createdAt: ago(10),
    handedOverAt: ago(9),
    trackingStatus: "in_transit",
    carrierStatusAt: ago(6),
  });
  await poll(TRACKING_POLL_FAILED, OUTAGE);
  await poll(TRACKING_POLL_FAILED, ago(1));
});
afterAll(async () => {
  await env.close();
});
beforeEach(() => setContext());

const load = () => page.loader({ request: new Request("http://localhost/demo"), params: {}, context: {} } as never);
/** «Накладні»: «Без змін» (?stale=1) — кількість на чипі, рядки й позначка днів. */
const staleList = async () => {
  const list = await loadWaybillList(m.ctx!, parseWaybillFilters(new URLSearchParams("stale=1")));
  const all = await loadWaybillList(m.ctx!, parseWaybillFilters(new URLSearchParams()));
  return { chip: list.staleCount, rows: list.rows.length, days: all.rows.map((r) => r.staleDays) };
};

describe("dashboard: carrier tracking outage", () => {
  it("the loader returns one outage per carrier with its start; the delayed tile counts as of the outage start", async () => {
    const data = await load();
    expect(data.trackingOutages).toEqual([{ code: "nova_post", name: "Nova Post (fictional)", since: OUTAGE.toISOString() }]);
    expect(data.attention.find((t) => t.key === "delayed")).toMatchObject({ count: 0, tone: "muted" });
    // Плитка веде на «Накладні» → «Без змін»: там те саме (без позначки «6 дн. без змін»).
    expect(await staleList()).toEqual({ chip: 0, rows: 0, days: [null] });
  });

  it("renders one notice above the tiles with the Kyiv start time and a link to integration errors (uk + en)", async () => {
    for (const locale of ["uk", "en"] as const) {
      const html = await renderDashboard(locale);
      const d = DICTIONARIES[locale];
      const notice = html.indexOf('data-testid="home-tracking-outage"');
      expect(notice, locale).toBeGreaterThan(-1);
      expect(html.indexOf('data-testid="home-tracking-outage"', notice + 1), locale).toBe(-1);
      expect(notice, locale).toBeLessThan(html.indexOf('data-testid="home-attention"'));
      expect(html).toContain('data-carrier="nova_post"');
      expect(html).toContain(d["dashboard.trackingOutage.title"]!.replace("{carrier}", "Nova Post (fictional)"));
      expect(html).toContain(formatDateTime(OUTAGE, locale));
      expect(html).toContain('href="/demo/problems?code=INTEGRATION_ERROR"');
      expect(html).toContain(d["dashboard.trackingOutage.link"]!);
    }
  });

  it("without problems.view — the notice without the link; without orders.view and problems.view — no notice", async () => {
    setContext(makeActor({ id: "no-problems", displayName: "x", role: "staff", overrides: { revoke: ["problems.view"] } }));
    const html = await renderDashboard("uk", m.ctx!.actor);
    expect(html).toContain('data-testid="home-tracking-outage"');
    expect(html).not.toContain("problems?code=INTEGRATION_ERROR");
    setContext(makeActor({ id: "none", displayName: "x", role: "staff", overrides: { revoke: ["orders.view", "problems.view"] } }));
    expect((await load()).trackingOutages).toEqual([]);
  });

  it("after the poll recovers: no notice, the tile counts against now", async () => {
    await poll(TRACKING_POLL_RECOVERED, ago(0.5));
    const data = await load();
    expect(data.trackingOutages).toEqual([]);
    expect(data.attention.find((t) => t.key === "delayed")).toMatchObject({ count: 1, tone: "critical" });
    expect(await staleList()).toEqual({ chip: 1, rows: 1, days: [6] });
    expect(await renderDashboard("uk")).not.toContain('data-testid="home-tracking-outage"');
    await env.handle.db.delete(auditLog).where(eq(auditLog.action, TRACKING_POLL_RECOVERED));
  });
});

describe("dashboard: database backup reminder (owner only)", () => {
  it("owner without any backup → reminder with a link to Settings → «Імпорт і копія»; staff → none", async () => {
    setContext(OWNER);
    const data = await load();
    expect(data.backupReminder).toEqual({ lastDownloadAt: null, days: null, remindAfterDays: 7 });
    for (const locale of ["uk", "en"] as const) {
      const html = await renderDashboard(locale, OWNER);
      expect(html, locale).toContain('data-testid="home-backup-reminder"');
      expect(html, locale).toContain(DICTIONARIES[locale]["dashboard.backupReminder.never"]!.replace(/'/g, "&#x27;"));
      expect(html, locale).toContain('href="/demo/settings?tab=backup"');
    }
    setContext(STAFF);
    expect((await load()).backupReminder).toBeNull();
    expect(await renderDashboard("uk", STAFF)).not.toContain('data-testid="home-backup-reminder"');
  });

  it("a backup downloaded 3 days ago → no reminder; 8 days ago → reminder with the date", async () => {
    const downloaded = (when: Date) =>
      env.handle.db.insert(auditLog).values({ actorType: "user", actorId: OWNER.id, action: "backup.downloaded", entityType: "backup", details: {}, createdAt: when });
    await downloaded(ago(8));
    setContext(OWNER);
    expect((await load()).backupReminder).toEqual({ lastDownloadAt: ago(8).toISOString(), days: 8, remindAfterDays: 7 });
    expect(await renderDashboard("uk", OWNER)).toContain(formatDateTime(ago(8), "uk"));
    await downloaded(ago(3));
    expect((await load()).backupReminder).toBeNull();
    await env.handle.db.delete(auditLog).where(eq(auditLog.action, "backup.downloaded"));
  });
});

/** SSR головної (демо-оболонка) у вибраній мові. */
async function renderDashboard(locale: "uk" | "en", actor: Actor = STAFF): Promise<string> {
  setContext(actor, locale);
  const shell: ShellData = {
    mode: "demo",
    basePath: "/demo",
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
          id: "routes/demo-layout",
          path: "demo",
          loader: () => shell,
          Component: Outlet,
          children: [{ id: "page", index: true, loader: page.loader, action: page.action, Component: page.default }],
        },
      ],
    },
  ];
  const handler = createStaticHandler(routes as never);
  const context = await handler.query(new Request("http://localhost/demo"));
  if (context instanceof Response) throw new Error("unexpected response");
  expect(context.errors).toBeNull();
  return renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context }));
}
