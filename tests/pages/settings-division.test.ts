/**
 * «Налаштування → Відправник»: вибір відділення Nova Post з довідника (дії saveSenderDivision / clearSenderDivision),
 * пошук у довіднику (ресурсний маршрут nova-post-directory), телефон відправника в міжнародному форматі, скидання
 * відділення при зміні країни. Демо: вигаданий довідник, без звернень до Nova Post.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetEnvCache } from "~/lib/env.server";
import { getSetting } from "~/modules/settings/settings.server";
import { demoRoleCookie } from "~/server/cookies.server";
import { getDemoRuntime } from "~/server/demo-runtime.server";

const saved = { DEMO_MODE: process.env.DEMO_MODE, DEMO_DATA_DIR: process.env.DEMO_DATA_DIR, DEMO_PASSWORD: process.env.DEMO_PASSWORD };

let page: typeof import("~/pages/settings");
let directory: typeof import("~/pages/nova-post-directory");

beforeAll(async () => {
  process.env.DEMO_MODE = "true";
  process.env.DEMO_DATA_DIR = "memory";
  delete process.env.DEMO_PASSWORD;
  resetEnvCache();
  page = await import("~/pages/settings");
  directory = await import("~/pages/nova-post-directory");
});

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetEnvCache();
});

const URL_ = "http://localhost/demo/settings?tab=sender";

async function headers(role?: "owner" | "staff"): Promise<HeadersInit> {
  return role ? { Cookie: await demoRoleCookie.serialize(role) } : {};
}

async function db() {
  return (await getDemoRuntime()).handle.db;
}

async function load(role?: "owner" | "staff") {
  return page.loader({ request: new Request(URL_, { headers: await headers(role) }), params: {}, context: {} } as never);
}

async function act(fields: Record<string, string>, role?: "owner" | "staff") {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  const request = new Request(URL_, { method: "POST", body, headers: await headers(role) });
  return page.action({ request, params: {}, context: {} } as never);
}

type Wrapped = { data: unknown; init: ResponseInit | null };
async function lookup(query: string, role?: "owner" | "staff"): Promise<{ body: Record<string, unknown>; status: number; headers: Headers }> {
  const request = new Request(`http://localhost/demo/settings/nova-post-directory?${query}`, { headers: await headers(role) });
  const r = (await directory.loader({ request, params: {}, context: {} } as never)) as unknown as Wrapped;
  return { body: r.data as Record<string, unknown>, status: r.init?.status ?? 200, headers: new Headers(r.init?.headers) };
}

describe("Nova Post directory lookup route", () => {
  it("owner searches the fictional directory; responses are not cached", async () => {
    const s = await lookup("q=Демо");
    expect(s.status).toBe(200);
    expect(s.body).toMatchObject({ kind: "settlements", ok: true, demo: true, query: "Демо" });
    expect(s.headers.get("Cache-Control")).toBe("private, no-store");
    const d = await lookup("settlementId=900001");
    expect(d.body).toMatchObject({ kind: "divisions", ok: true, settlementId: 900001 });
    expect((d.body.items as { id: number }[]).map((x) => x.id)).toEqual([990001, 990002]);
    expect((await lookup("settlementId=abc")).body).toEqual({ kind: "divisions", ok: false, reason: "invalid_query" });
    expect((await lookup("q=x")).body).toEqual({ kind: "settlements", ok: false, reason: "invalid_query" });
  });

  it("staff gets 403 without directory data", async () => {
    const r = await lookup("q=Демо", "staff");
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ kind: "settlements", ok: false, reason: "forbidden" });
  });
});

describe("sender division actions", () => {
  it("saves a division from the directory and shows it on the page; clearing removes it", async () => {
    const before = await load();
    expect(before.shipper.division).toBeNull();
    const r = await act({ intent: "saveSenderDivision", expectedVersion: String(before.shipper.version), settlementId: "900001", divisionId: "990001" });
    expect(r).toEqual({ ok: true, message: "settings.division.saved", intent: "saveSenderDivision" });
    const after = await load();
    expect(after.shipper.division).toMatchObject({ id: 990001, number: "90001/1", settlement: "Демо-місто" });
    // Адреса відправника більше не обов'язкова: відділення замінює її в накладній.
    expect(after.options.requiredShipperFields).not.toContain("address1");

    // Застаріла версія — конфлікт; відділення не з цього населеного пункту — «не знайдено»; порожній вибір — підказка.
    expect(await act({ intent: "saveSenderDivision", expectedVersion: String(before.shipper.version), settlementId: "900001", divisionId: "990002" })).toMatchObject({
      ok: false,
      error: "error.conflict",
    });
    expect(await act({ intent: "saveSenderDivision", expectedVersion: String(after.shipper.version), settlementId: "900001", divisionId: "990003" })).toMatchObject({
      ok: false,
      error: "settings.division.error.not_found",
    });
    expect(await act({ intent: "saveSenderDivision", expectedVersion: String(after.shipper.version), settlementId: "900001", divisionId: "" })).toMatchObject({
      ok: false,
      error: "settings.division.division.choose",
    });

    expect(await act({ intent: "clearSenderDivision", expectedVersion: String(after.shipper.version) })).toEqual({
      ok: true,
      message: "settings.division.cleared",
      intent: "clearSenderDivision",
    });
    expect((await getSetting(await db(), "shipper")).senderDivision).toBeNull();
  });

  it("staff cannot save or clear the division", async () => {
    for (const intent of ["saveSenderDivision", "clearSenderDivision"]) {
      expect(await act({ intent, expectedVersion: "1", settlementId: "900001", divisionId: "990001" }, "staff"), intent).toMatchObject({
        ok: false,
        error: "error.forbidden",
        intent,
      });
    }
  });
});

describe("sender phone and country", () => {
  it("local phone is stored in international format for the sender country; an invalid phone is a field error", async () => {
    const { value, version } = (await load()).shipper;
    const fields = { ...value, intent: "saveShipper", expectedVersion: String(version), countryCode: "UA" };
    expect(await act({ ...fields, phone: "067 000 00 00" })).toMatchObject({ ok: true });
    expect((await getSetting(await db(), "shipper")).phone).toBe("+380670000000");

    const next = (await load()).shipper;
    const bad = await act({ ...next.value, intent: "saveShipper", expectedVersion: String(next.version), phone: "12" });
    expect(bad).toMatchObject({ ok: false, error: "error.validation" });
    expect(bad.ok ? {} : bad.fieldErrors).toEqual({ phone: "invalid" });
    expect((await getSetting(await db(), "shipper")).phone).toBe("+380670000000");
  });

  it("changing the sender country drops a division of the old country; keeping the country keeps it", async () => {
    let s = (await load()).shipper;
    expect(await act({ intent: "saveSenderDivision", expectedVersion: String(s.version), settlementId: "900001", divisionId: "990001" })).toMatchObject({ ok: true });
    s = (await load()).shipper;
    expect(await act({ ...s.value, intent: "saveShipper", expectedVersion: String(s.version), city: "Демо-місто" })).toMatchObject({ ok: true });
    expect((await getSetting(await db(), "shipper")).senderDivision).toMatchObject({ id: 990001 });

    s = (await load()).shipper;
    expect(await act({ ...s.value, intent: "saveShipper", expectedVersion: String(s.version), countryCode: "PL", phone: "+48501234567" })).toMatchObject({ ok: true });
    expect((await getSetting(await db(), "shipper")).senderDivision).toBeNull();
  });
});
