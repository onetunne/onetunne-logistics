/**
 * Вибір відділення відправника з довідника Nova Post (сервіс sender-division.server): демо-довідник, справжній клієнт з
 * підміненим fetch (документовані параметри GET /settlements і GET /divisions), збереження даних з ВІДПОВІДІ довідника
 * (не з форми), права (лише власник), очищення. Мережа не використовується; лише вигадані дані.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ForbiddenError } from "~/domain/permissions";
import { ConflictError } from "~/lib/errors";
import { buildShipmentRequest } from "~/modules/shipments/waybill.server";
import { loadSettings } from "~/modules/settings/settings.server";
import {
  clearSenderDivision,
  listSenderDivisions,
  saveSenderDivision,
  searchSenderSettlements,
  type DirectoryDeps,
} from "~/modules/shipments/sender-division.server";
import { OWNER, STAFF, createTestEnv, type TestEnv } from "../helpers";

const KEY = "test-key-division-0001";
const BASE = "https://api.example.invalid/v.1.0";

interface Call {
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
}

function fakeDirectory(handler: (call: Call) => { status: number; json?: unknown }) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const call: Call = { path: u.pathname.replace(/^\/v\.1\.0/, ""), query: u.searchParams, headers: (init?.headers ?? {}) as Record<string, string> };
    if (call.path === "/clients/authorization") return new Response(JSON.stringify({ jwt: "eyJa.eyJb.sig" }), { status: 200 });
    calls.push(call);
    // Лише читання довідників.
    expect(init?.method ?? "GET").toBe("GET");
    const r = handler(call);
    return new Response(r.json === undefined ? "" : JSON.stringify(r.json), { status: r.status, headers: { "content-type": "application/json" } });
  });
  const deps: DirectoryDeps = { apiKey: KEY, baseUrl: BASE, fetch };
  return { deps, calls };
}

const LIVE_DIVISIONS = {
  last_page: 1,
  items: [
    {
      id: 7017,
      number: "1234/7",
      name: "Відділення №7 (до 30 кг)",
      shortName: "Відділення №7",
      address: "вул. Тестова, 5",
      settlement: { id: 4321, name: "Тестоград" },
      countryCode: "UA",
      divisionCategory: "PostBranch",
      status: "Working",
      maxWeightPlaceSender: 30000,
    },
    {
      id: 7002,
      number: "1234/2",
      name: "Відділення №2",
      address: "просп. Прикладний, 1",
      settlement: { id: 4321, name: "Тестоград" },
      countryCode: "UA",
      divisionCategory: "CargoBranch",
      status: "Working",
    },
    // Інший населений пункт / інша країна — не показуються.
    { id: 9999, number: "1/1", name: "Чуже", settlement: { id: 1, name: "Інше" }, countryCode: "UA" },
    { id: 9998, number: "2/1", name: "Закордонне", settlement: { id: 4321, name: "Тестоград" }, countryCode: "PL" },
  ],
};

let env: TestEnv;

beforeAll(async () => {
  env = await createTestEnv();
});
afterAll(async () => {
  await env.close();
});

async function shipperVersion(): Promise<number> {
  return (await loadSettings(env.handle.db)).versions.shipper;
}

describe("demo directory (no Nova Post requests)", () => {
  it("searches fictional settlements and lists their divisions", async () => {
    const found = await searchSenderSettlements(env.ctx(), "  Демо ");
    expect(found).toMatchObject({ ok: true, demo: true, query: "Демо" });
    expect(found.ok && found.items.map((s) => s.id)).toEqual([900001]);
    const list = await listSenderDivisions(env.ctx(), 900001);
    expect(list.ok && list.items.map((d) => d.number)).toEqual(["90001/1", "90001/2"]);
    expect(await searchSenderSettlements(env.ctx(), "Д")).toEqual({ ok: false, reason: "invalid_query" });
    expect(await listSenderDivisions(env.ctx(), 0)).toEqual({ ok: false, reason: "invalid_query" });
    expect(await listSenderDivisions(env.ctx(), Number.NaN)).toEqual({ ok: false, reason: "invalid_query" });
  });

  it("saves the division taken from the directory, then clears it", async () => {
    const saved = await saveSenderDivision(env.ctx(), { settlementId: 900001, divisionId: 990002, expectedVersion: await shipperVersion() });
    expect(saved).toMatchObject({ ok: true, division: { id: 990002, number: "90001/2", settlementId: 900001, category: "CargoBranch", countryCode: "UA" } });
    const { values } = await loadSettings(env.handle.db);
    expect(values.shipper.senderDivision).toMatchObject({ id: 990002, name: "Демо-відділення №2 (вантажне)" });
    // Інші поля відправника не змінено.
    expect(values.shipper.companyName).not.toBe("");

    // Дивізіон іншого населеного пункту — «не знайдено» (форма не може підмінити відділення).
    expect(await saveSenderDivision(env.ctx(), { settlementId: 900001, divisionId: 990003, expectedVersion: await shipperVersion() })).toEqual({
      ok: false,
      reason: "not_found",
    });
    // Застаріла версія — конфлікт, а не тихий перезапис.
    await expect(saveSenderDivision(env.ctx(), { settlementId: 900001, divisionId: 990001, expectedVersion: 1 })).rejects.toBeInstanceOf(ConflictError);

    const cleared = await clearSenderDivision(env.ctx(), await shipperVersion());
    expect(cleared.ok).toBe(true);
    expect((await loadSettings(env.handle.db)).values.shipper.senderDivision).toBeNull();
  });

  it("staff cannot search, list, save or clear", async () => {
    const staff = env.ctx(STAFF);
    await expect(searchSenderSettlements(staff, "Демо")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(listSenderDivisions(staff, 900001)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(saveSenderDivision(staff, { settlementId: 900001, divisionId: 990001, expectedVersion: 1 })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(clearSenderDivision(staff, 1)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("Nova Post directory with a key (fetch replaced)", () => {
  it("settlement search sends documented parameters and retries without country on 422", async () => {
    const api = fakeDirectory((call) => {
      if (call.path !== "/settlements") return { status: 404 };
      if (call.query.has("countryCodes[]")) return { status: 422, json: { errors: { "countryCodes.0": "validation.in" } } };
      return {
        status: 200,
        json: { items: [{ id: 4321, name: "Тестоград", country: { code: "UA" } }, { id: 55, name: "Testburg", country: { code: "PL" } }] },
      };
    });
    const r = await searchSenderSettlements({ ...env.ctx(), locale: "en" } as never, "Тестоград", api.deps);
    expect(r).toEqual({ ok: true, demo: false, query: "Тестоград", items: [{ id: 4321, name: "Тестоград", region: null, countryCode: "UA" }] });
    expect(api.calls).toHaveLength(2);
    expect(api.calls[0]!.query.get("textSearch")).toBe("Тестоград");
    expect(api.calls[0]!.query.getAll("countryCodes[]")).toEqual(["UA"]);
    expect(api.calls[1]!.query.has("countryCodes[]")).toBe(false);
    expect(api.calls[0]!.headers["Accept-language"]).toBe("en");
  });

  it("division list asks only for working sender branches of the settlement and filters foreign rows", async () => {
    const api = fakeDirectory((call) => (call.path === "/divisions" ? { status: 200, json: LIVE_DIVISIONS } : { status: 404 }));
    const r = await listSenderDivisions(env.ctx(), 4321, api.deps);
    expect(r.ok && r.items.map((d) => d.id)).toEqual([7002, 7017]);
    const q = api.calls[0]!.query;
    expect(q.getAll("settlementIds[]")).toEqual(["4321"]);
    expect(q.getAll("countryCodes[]")).toEqual(["UA"]);
    expect(q.getAll("divisionCategories[]")).toEqual(["PostBranch", "CargoBranch"]);
    expect(q.get("prohibitedSending")).toBe("false");
    expect(api.calls[0]!.headers["Accept-language"]).toBe("uk");
  });

  it("saving re-reads the directory and stores the carrier's data; the waybill gets divisionId", async () => {
    const api = fakeDirectory((call) => (call.path === "/divisions" ? { status: 200, json: LIVE_DIVISIONS } : { status: 404 }));
    const r = await saveSenderDivision(env.ctx(), { settlementId: 4321, divisionId: 7017, expectedVersion: await shipperVersion() }, api.deps);
    expect(r).toMatchObject({
      ok: true,
      division: { id: 7017, number: "1234/7", name: "Відділення №7", address: "вул. Тестова, 5", settlement: "Тестоград", maxWeightGrams: 30000 },
    });
    const { values } = await loadSettings(env.handle.db);
    const order = { orderNumber: "#T-1", shipFirstName: "A", shipLastName: "B", shipCountryCode: "PL", shipCity: "Warszawa", currency: "EUR" };
    const req = buildShipmentRequest(order as never, [], values, "OT-T-1", new Date("2026-12-01T10:00:00Z"));
    expect(req.sender.branchId).toBe(7017);
    expect(req.sender.branchCode).toBe("1234/7");
    // Чуже відділення (інший населений пункт у відповіді) — не зберігається.
    expect(await saveSenderDivision(env.ctx(), { settlementId: 4321, divisionId: 9999, expectedVersion: await shipperVersion() }, api.deps)).toEqual({
      ok: false,
      reason: "not_found",
    });
  });

  it("errors are classified: 401 → auth, 500 → unavailable, 400 → rejected", async () => {
    for (const [status, reason] of [
      [401, "auth"],
      [500, "unavailable"],
      [400, "rejected"],
    ] as const) {
      const api = fakeDirectory(() => ({ status, json: { message: "test" } }));
      expect(await listSenderDivisions(env.ctx(), 4321, api.deps), String(status)).toEqual({ ok: false, reason });
    }
  });

  it("production without NOVA_POSHTA_API_KEY → not_configured without any request", async () => {
    const saved = process.env.NOVA_POSHTA_API_KEY;
    delete process.env.NOVA_POSHTA_API_KEY;
    const { resetEnvCache } = await import("~/lib/env.server");
    resetEnvCache();
    try {
      const fetch = vi.fn();
      const prod = { ...env.ctx(OWNER), mode: "production" as const };
      expect(await searchSenderSettlements(prod, "Тестоград", { fetch })).toEqual({ ok: false, reason: "not_configured" });
      expect(await listSenderDivisions(prod, 4321, { fetch })).toEqual({ ok: false, reason: "not_configured" });
      expect(await saveSenderDivision(prod, { settlementId: 4321, divisionId: 7017, expectedVersion: 1 }, { fetch })).toEqual({
        ok: false,
        reason: "not_configured",
      });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      if (saved !== undefined) process.env.NOVA_POSHTA_API_KEY = saved;
      resetEnvCache();
    }
  });
});
