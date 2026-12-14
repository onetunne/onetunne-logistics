/**
 * Пороги контролю на сторінці «Налаштування» → «Сповіщення» (/demo/settings, дія saveMonitoring) — справжні запити до
 * демо-середовища (PGlite у пам'яті, окреме для файлу):
 * - дані форми: значення, версія, перевізники для винятків, межі; зберігає лише власник (працівник — заборонено);
 * - збереження з винятками країна × перевізник і версією; помилки полів — за рядком форми (порожній рядок пропускається,
 *   рядок без країни й перевізника, повтор пари, недійсна країна, межі); застаріла версія — конфлікт;
 * - серверний рендер вкладки з помилками (українською).
 */
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ShellData } from "~/components/shell-types";
import { PERMISSIONS } from "~/domain/permissions";
import { resetEnvCache } from "~/lib/env.server";
import { OVERRIDE_INPUT } from "~/modules/monitoring/settings-form";
import { getSetting, loadSettings } from "~/modules/settings/settings.server";
import { demoRoleCookie } from "~/server/cookies.server";
import { getDemoRuntime } from "~/server/demo-runtime.server";

const saved = { DEMO_MODE: process.env.DEMO_MODE, DEMO_DATA_DIR: process.env.DEMO_DATA_DIR, DEMO_PASSWORD: process.env.DEMO_PASSWORD };
let page: typeof import("~/pages/settings");
const URL_ = "http://localhost/demo/settings?tab=notifications";

beforeAll(async () => {
  process.env.DEMO_MODE = "true";
  process.env.DEMO_DATA_DIR = "memory";
  delete process.env.DEMO_PASSWORD;
  resetEnvCache();
  page = await import("~/pages/settings");
});

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetEnvCache();
});

async function headers(role?: "owner" | "staff"): Promise<HeadersInit> {
  return role ? { Cookie: await demoRoleCookie.serialize(role) } : {};
}

async function load(role?: "owner" | "staff") {
  return page.loader({ request: new Request(URL_, { headers: await headers(role) }), params: {}, context: {} } as never);
}

function body(fields: Array<[string, string]>): FormData {
  const fd = new FormData();
  for (const [k, v] of fields) fd.append(k, v);
  return fd;
}

async function act(fields: Array<[string, string]>, role?: "owner" | "staff") {
  const request = new Request(URL_, { method: "POST", body: body(fields), headers: await headers(role) });
  return page.action({ request, params: {}, context: {} } as never);
}

async function db() {
  return (await getDemoRuntime()).handle.db;
}

async function version(): Promise<number> {
  return (await loadSettings(await db())).versions.monitoring;
}

function general(v: number, patch: Record<string, string> = {}): Array<[string, string]> {
  const base: Record<string, string> = {
    intent: "saveMonitoring",
    expectedVersion: String(v),
    enabled: "on",
    dailyReport: "on",
    noWaybillHours: "24",
    notHandedOverHours: "48",
    customsDays: "3",
    staleDays: "3",
    deliveryDays: "",
    renotifyHours: "24",
    ...patch,
  };
  return Object.entries(base).filter(([, value]) => value !== "\u0000");
}

function row(values: Partial<Record<keyof typeof OVERRIDE_INPUT, string>>): Array<[string, string]> {
  return (Object.keys(OVERRIDE_INPUT) as Array<keyof typeof OVERRIDE_INPUT>).map((k) => [OVERRIDE_INPUT[k], values[k] ?? ""]);
}

describe("monitoring thresholds on the settings page", () => {
  it("loader: values, version, carriers for overrides and limits; only the owner can manage", async () => {
    const data = await load();
    expect(data.monitoring).toMatchObject({
      canManage: true,
      value: { enabled: true, noWaybillHours: 24, notHandedOverHours: 48, customsDays: 3, staleDays: 3, deliveryDays: null, overrides: [], renotifyHours: 24, dailyReport: true },
      limits: { noWaybillHours: { min: 1, max: 720 }, customsDays: { min: 1, max: 60 }, deliveryDays: { min: 1, max: 120 } },
      renotifyLimits: { min: 1, max: 168 },
      maxOverrides: 50,
    });
    expect(data.monitoring.carriers.map((c) => c.code)).toContain("test");
    expect(data.monitoring.version).toBe(await version());
  });

  it("staff cannot save (server check); the setting does not change", async () => {
    const before = await getSetting(await db(), "monitoring");
    const r = await act(general(await version(), { customsDays: "9" }), "staff");
    expect(r).toMatchObject({ ok: false, error: "error.forbidden", intent: "saveMonitoring" });
    expect(await getSetting(await db(), "monitoring")).toEqual(before);
  });

  it("owner saves general thresholds and overrides (country × carrier); empty rows are skipped; the version grows", async () => {
    const v = await version();
    const r = await act([
      ...general(v, { customsDays: "5", deliveryDays: "14", renotifyHours: "6", dailyReport: "\u0000" }),
      ...row({}),
      ...row({ countryCode: "de", carrierCode: "test", customsDays: "7" }),
      ...row({ countryCode: "US", noWaybillHours: "48", staleDays: "5" }),
    ]);
    expect(r).toMatchObject({ ok: true, message: "result.settings.saved", intent: "saveMonitoring" });
    expect(await version()).toBe(v + 1);
    const value = await getSetting(await db(), "monitoring");
    expect(value).toMatchObject({ customsDays: 5, deliveryDays: 14, renotifyHours: 6, dailyReport: false, enabled: true });
    expect(value.overrides).toEqual([
      { countryCode: "DE", carrierCode: "test", noWaybillHours: null, notHandedOverHours: null, customsDays: 7, staleDays: null, deliveryDays: null },
      { countryCode: "US", carrierCode: "", noWaybillHours: 48, notHandedOverHours: null, customsDays: null, staleDays: 5, deliveryDays: null },
    ]);
    // Дані сторінки після збереження: перевізник винятку — у списку.
    expect((await load()).monitoring.value.overrides).toHaveLength(2);
  });

  it("field errors by form row: scope required, duplicate pair, invalid country, out-of-range values; nothing is saved", async () => {
    const v = await version();
    const before = await getSetting(await db(), "monitoring");
    const pre = await act([...general(v), ...row({ customsDays: "4" }), ...row({ countryCode: "PL" }), ...row({ countryCode: "pl", staleDays: "2" })]);
    expect(pre).toMatchObject({ ok: false, error: "error.validation", fieldErrors: { "overrides.0.countryCode": "scopeRequired", "overrides.2.countryCode": "duplicate" } });

    const schema = await act([...general(v, { customsDays: "0", renotifyHours: "500" }), ...row({}), ...row({ countryCode: "X1" }), ...row({ countryCode: "FR", deliveryDays: "121" })]);
    expect(schema).toMatchObject({ ok: false, error: "error.validation" });
    const fieldErrors = (schema as { fieldErrors: Record<string, string> }).fieldErrors;
    expect(Object.keys(fieldErrors).sort()).toEqual(["customsDays", "overrides.1.countryCode", "overrides.2.deliveryDays", "renotifyHours"]);
    expect(await getSetting(await db(), "monitoring")).toEqual(before);
    expect(await version()).toBe(v);
  });

  it("a stale version → conflict; a missing version → generic error", async () => {
    const v = await version();
    expect(await act(general(v - 1, { staleDays: "4" }))).toMatchObject({ ok: false, error: "error.conflict" });
    expect(await act(general(v, { expectedVersion: "" }))).toMatchObject({ ok: false, error: "error.generic" });
    expect(await version()).toBe(v);
  });

  it("server render of the tab: thresholds form, overrides and inline errors (Ukrainian)", async () => {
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
            children: [{ id: "demo-settings", path: "settings", loader: page.loader, action: page.action, Component: page.default }],
          },
        ],
      },
    ];
    const handler = createStaticHandler(routes);
    const v = await version();
    const context = await handler.query(
      new Request(URL_, { method: "POST", body: body([...general(v, { customsDays: "61" }), ...row({ countryCode: "DE" }), ...row({ countryCode: "de", staleDays: "4" })]) }),
    );
    if (context instanceof Response) throw new Error(`unexpected response ${context.status}`);
    const html = renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context }));
    expect(html).toContain('value="saveMonitoring"');
    expect(html).toContain('name="customsDays"');
    expect(html).toContain('name="ovCountry"');
    expect(html).toContain("Ціле число від 1 до 60.");
    expect(html).toContain("Такий виняток (країна й перевізник) уже є вище.");
  });
});
