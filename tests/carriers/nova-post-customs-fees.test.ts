/**
 * «Хто платить мито» (Nova Post, GET /dictionary/customs-fees/{code}): розбір відповіді, таблиця рішень і фонове оновлення
 * довідника (PGlite, імітація API — справжнього API в тестах немає; усі суми, межі й курси вигадані).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { countryRules, fxRates, orders, settings } from "~/db/schema";
import { ForbiddenError } from "~/domain/permissions";
import {
  CUSTOMS_LIMIT_CURRENCY,
  convertRoundedUp,
  customsLimitCurrency,
  decideCustomsPayer,
  largerMoney,
  parseCustomsFees,
  type CustomsFeesEntry,
} from "~/integrations/carriers/nova-post/customs-fees";
import type { Incoterm } from "~/integrations/carriers/types";
import { logger } from "~/lib/logger.server";
import {
  CUSTOMS_FEES_MAX_COUNTRIES,
  loadCustomsFees,
  refreshCustomsFees,
  resolveCustomsPayer,
} from "~/modules/customs/customs-fees.server";
import { DEFAULT_COUNTRY_RULES } from "~/modules/validation/default-country-rules";
import { OWNER, STAFF, createTestEnv, type TestEnv } from "../helpers";

describe("parseCustomsFees", () => {
  it("reads the current response and the one used before June 2026", () => {
    // Нинішня форма: customsFeesActive + межі.
    expect(parseCustomsFees({ customsFeesActive: true, minDeclaredCost: 0, maxDeclaredCost: 2500 })).toEqual({ active: true, min: "0.00", max: "2500.00" });
    expect(parseCustomsFees({ customsFeesActive: false, minDeclaredCost: 0, maxDeclaredCost: 0 })).toEqual({ active: false, min: "0.00", max: "0.00" });
    // Попередня форма: одна межа — «The maximum amount of the parcel value».
    expect(parseCustomsFees({ customFeeActive: true, declaredCost: 150 })).toEqual({ active: true, min: null, max: "150.00" });
    expect(parseCustomsFees({ customFeeActive: false, declaredCost: 0 })).toEqual({ active: false, min: null, max: "0.00" });
  });

  it("no true/false flag → no answer (nothing is guessed); a strange amount → no limit", () => {
    for (const body of [null, undefined, "", "true", 1, [], [{ customsFeesActive: true }], {}, { customsFeesActive: "true" }, { customsFeesActive: 1 }, { customFeeActive: null }, { errors: { "": "x" } }]) {
      expect(parseCustomsFees(body), JSON.stringify(body)).toBeNull();
    }
    for (const max of [undefined, null, "", "abc", -5, Number.NaN, Number.POSITIVE_INFINITY, {}, [150], "1e3", "12,50"]) {
      expect(parseCustomsFees({ customsFeesActive: true, maxDeclaredCost: max }), String(max)).toEqual({ active: true, min: null, max: null });
    }
    // Рядок-число приймається; зайві знаки після соті відкидаються — межу не завищуємо.
    expect(parseCustomsFees({ customsFeesActive: true, minDeclaredCost: "22", maxDeclaredCost: "135.999" })).toEqual({ active: true, min: "22.00", max: "135.99" });
  });
});

describe("country currency for the limit", () => {
  it("every country the shop ships to by default has a valid currency; an unknown country has none", () => {
    const enabled = DEFAULT_COUNTRY_RULES.filter((r) => r.shippingEnabled).map((r) => r.countryCode);
    expect(enabled.length).toBeGreaterThan(40);
    expect(enabled.filter((c) => customsLimitCurrency(c) === null)).toEqual([]);
    for (const currency of Object.values(CUSTOMS_LIMIT_CURRENCY)) expect(currency).toMatch(/^[A-Z]{3}$/);
    expect([customsLimitCurrency("gb "), customsLimitCurrency("DE"), customsLimitCurrency("BG"), customsLimitCurrency("CZ")]).toEqual(["GBP", "EUR", "EUR", "CZK"]);
    expect(customsLimitCurrency("ZZ")).toBeNull();
  });
});

describe("decideCustomsPayer", () => {
  const ok = (active: boolean, max: string | null = null): CustomsFeesEntry => ({ status: "ok", active, min: "0.00", max });
  const EUR = (amount: string) => ({ amount, currency: "EUR" });
  const decide = (
    country: string,
    entry: CustomsFeesEntry | null,
    opts: { configured?: Incoterm; value?: string; converted?: { amount: string; currency: string } | null } = {},
  ) =>
    decideCustomsPayer({
      configured: opts.configured ?? "DDP",
      country,
      value: EUR(opts.value ?? "129.00"),
      entry,
      valueInCountryCurrency: opts.converted ?? null,
    });

  const GBP = (amount: string) => ({ amount, currency: "GBP" });

  it.each([
    // [країна, відповідь довідника, вартість у валюті країни, очікування]
    ["EU, allowed", "DE", ok(true, "150.00"), null, { incoterm: "DDP", payer: "Sender", send: true, reason: "sender_allowed", limit: EUR("150.00") }],
    ["EU, not allowed", "DE", ok(false), null, { incoterm: "DAP", payer: "Recipient", send: true, reason: "sender_not_allowed", limit: null }],
    ["EU, no answer", "DE", null, null, { incoterm: "DDP", payer: "Sender", send: true, reason: "not_confirmed", limit: null }],
    ["GB, allowed", "GB", ok(true, "135.00"), GBP("108.49"), { incoterm: "DDP", payer: "Sender", send: true, reason: "sender_allowed", limit: GBP("135.00") }],
    ["GB, not allowed", "GB", ok(false), null, { incoterm: "DAP", payer: "Recipient", send: true, reason: "sender_not_allowed", limit: null }],
    ["GB, no answer", "gb", null, null, { incoterm: "DDP", payer: "Sender", send: true, reason: "not_confirmed", limit: null }],
    ["US, no answer", "US", null, null, { incoterm: "DDP", payer: "Sender", send: true, reason: "not_confirmed", limit: null }],
    // Інші країни: поле — лише коли довідник підтвердив.
    ["CA, allowed", "CA", ok(true, "500.00"), { amount: "210.00", currency: "CAD" }, { incoterm: "DDP", payer: "Sender", send: true, reason: "sender_allowed", limit: { amount: "500.00", currency: "CAD" } }],
    ["CA, not allowed", "CA", ok(false), null, { incoterm: "DAP", payer: "Recipient", send: false, reason: "sender_not_allowed", limit: null }],
    ["CA, no answer", "CA", null, null, { incoterm: "DDP", payer: "Sender", send: false, reason: "not_confirmed", limit: null }],
    ["CA, no setting (422)", "CA", { status: "no_setting" }, null, { incoterm: "DDP", payer: "Sender", send: false, reason: "not_confirmed", limit: null }],
    ["CA, directory unavailable", "CA", { status: "unavailable", http: 503 }, null, { incoterm: "DDP", payer: "Sender", send: false, reason: "not_confirmed", limit: null }],
  ] as const)("DDP, %s", (_name, country, entry, converted, expected) => {
    expect(decide(country, entry as CustomsFeesEntry | null, { converted })).toEqual(expected);
  });

  it("value against the limit: equal is allowed, one cent above is not", () => {
    expect(decide("DE", ok(true, "150.00"), { value: "150.00" })).toMatchObject({ incoterm: "DDP", payer: "Sender", reason: "sender_allowed" });
    expect(decide("DE", ok(true, "150.00"), { value: "150.01" })).toEqual({ incoterm: "DAP", payer: "Recipient", send: true, reason: "over_limit", limit: EUR("150.00") });
    expect(decide("GB", ok(true, "135.00"), { converted: GBP("135.01") })).toMatchObject({ incoterm: "DAP", payer: "Recipient", send: true, reason: "over_limit" });
    // Понад межу в країні поза переліком: дозвіл є (active), тож «Recipient» надсилається явно.
    expect(decide("CA", ok(true, "20.00"), { converted: { amount: "210.00", currency: "CAD" } })).toMatchObject({ incoterm: "DAP", payer: "Recipient", send: true, reason: "over_limit" });
  });

  it("no rate, no country currency or no limit → the sender pays, but the limit is marked as not checked", () => {
    expect(decide("GB", ok(true, "135.00"))).toEqual({ incoterm: "DDP", payer: "Sender", send: true, reason: "limit_not_checked", limit: GBP("135.00") });
    // Сума в чужій валюті не порівнюється з межею.
    expect(decide("GB", ok(true, "135.00"), { converted: { amount: "1.00", currency: "USD" } })).toMatchObject({ reason: "limit_not_checked" });
    expect(decide("ZZ", ok(true, "135.00"))).toEqual({ incoterm: "DDP", payer: "Sender", send: true, reason: "limit_not_checked", limit: null });
    for (const max of [null, "0.00"]) expect(decide("DE", ok(true, max))).toMatchObject({ payer: "Sender", reason: "limit_not_checked", limit: null });
  });

  it("the owner's DAP stays DAP: the recipient pays whatever the directory says", () => {
    for (const entry of [null, ok(true, "9999.00"), ok(false)]) {
      expect(decide("DE", entry, { configured: "DAP" })).toEqual({ incoterm: "DAP", payer: "Recipient", send: true, reason: "dap_configured", limit: null });
    }
    expect(decide("CA", null, { configured: "DAP" })).toMatchObject({ incoterm: "DAP", payer: "Recipient", send: false });
  });
});

describe("money for the comparison", () => {
  it("the larger of two amounts; different currencies are not compared", () => {
    expect(largerMoney({ amount: "99.90", currency: "EUR" }, { amount: "100.00", currency: "EUR" })).toEqual({ amount: "100.00", currency: "EUR" });
    expect(largerMoney({ amount: "100.00", currency: "EUR" }, { amount: "99.90", currency: "EUR" })).toEqual({ amount: "100.00", currency: "EUR" });
    expect(largerMoney({ amount: "1.00", currency: "EUR" }, { amount: "900.00", currency: "USD" })).toEqual({ amount: "1.00", currency: "EUR" });
  });

  it("the converted value is rounded up — a value just above the limit never looks allowed", () => {
    const S = 10_000_000_000n; // масштаб курсу
    expect(convertRoundedUp("100.00", 50n * S, 25n * S)).toBe("200.00"); // рівно — без зайвого цента
    expect(convertRoundedUp("100.00", 50n * S, 60n * S)).toBe("83.34"); // 83,3333…
    expect(convertRoundedUp("0.01", 1n * S, 3n * S)).toBe("0.01");
    expect(() => convertRoundedUp("1.00", 0n, S)).toThrow(RangeError);
    expect(() => convertRoundedUp("1.00", S, 0n)).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// Довідник: фонове оновлення (сервер)
// ---------------------------------------------------------------------------

const BASE = "https://api.example.invalid/v.1.0";
const WORLD_HOST = "api.novapost.com";
const KEY = "test-key-1234567890abcdef";
const T0 = new Date("2026-12-28T09:00:00Z");
const hours = (n: number) => new Date(T0.getTime() + n * 60 * 60 * 1000);

type Reply = { status: number; json?: unknown } | Error;

function fakeApi(answer: (code: string, host: string) => Reply) {
  const calls: { method: string; host: string; path: string }[] = [];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/v\.1\.0/, "");
    calls.push({ method: init?.method ?? "GET", host: u.host, path });
    if (path === "/clients/authorization") return new Response(JSON.stringify({ jwt: "eyJa.eyJb.sig" }), { status: 200 });
    const code = /^\/dictionary\/customs-fees\/([^/]+)$/.exec(path)?.[1];
    if (!code) return new Response("{}", { status: 500 });
    const r = answer(code, u.host);
    if (r instanceof Error) throw r;
    return new Response(r.json === undefined ? "" : JSON.stringify(r.json), { status: r.status, headers: { "content-type": "application/json" } });
  });
  return {
    fetch,
    calls,
    asked: () => calls.filter((c) => c.path.startsWith("/dictionary/")).map((c) => c.path.split("/").at(-1)!),
    hosts: () => calls.filter((c) => c.path.startsWith("/dictionary/")).map((c) => c.host),
  };
}

const ALLOWED: Reply = { status: 200, json: { customsFeesActive: true, minDeclaredCost: 0, maxDeclaredCost: 135 } };
const REFUSED: Reply = { status: 200, json: { customsFeesActive: false, minDeclaredCost: 0, maxDeclaredCost: 0 } };
const NOT_FOUND: Reply = { status: 404, json: { message: "no Route matched with those values" } };
const INVALID_COUNTRY: Reply = { status: 422, json: { errors: { country: "The selected country is invalid." } } };

describe("refreshCustomsFees", () => {
  let env: TestEnv;
  let orderNo = 0;

  // Одна порожня база на всі випадки (міграції — найдовша частина тесту), таблиці очищаються перед кожним.
  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
  });
  beforeEach(async () => {
    await env.handle.db.execute(sql`truncate table orders, country_rules, settings cascade`);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(() => env.close());

  const at = (now: Date, actor = OWNER) => ({ ...env.ctx(actor), now: () => now });
  const refresh = (api: ReturnType<typeof fakeApi>, now = T0) => refreshCustomsFees(at(now), { apiKey: KEY, baseUrl: BASE, fetch: api.fetch });

  async function rules(...codes: (string | [string, boolean])[]) {
    await env.handle.db.insert(countryRules).values(
      codes.map((c) => {
        const [countryCode, shippingEnabled] = typeof c === "string" ? [c, true] : c;
        return { countryCode, nameEn: countryCode, nameUk: countryCode, shippingEnabled };
      }),
    );
  }
  async function placed(country: string | null, daysAgo: number, extra: Partial<typeof orders.$inferInsert> = {}) {
    orderNo += 1;
    await env.handle.db.insert(orders).values({
      source: "demo",
      orderNumber: `#T${orderNo}`,
      currency: "EUR",
      subtotal: "10.00",
      total: "10.00",
      shipCountryCode: country,
      placedAt: new Date(T0.getTime() - daysAgo * 24 * 60 * 60 * 1000),
      ...extra,
    });
  }

  it("owner only; without a key nothing is requested or saved", async () => {
    await rules("DE");
    const api = fakeApi(() => ALLOWED);
    await expect(refreshCustomsFees(at(T0, STAFF), { apiKey: KEY, baseUrl: BASE, fetch: api.fetch })).rejects.toBeInstanceOf(ForbiddenError);
    expect(await refreshCustomsFees(at(T0), { fetch: api.fetch })).toEqual({ state: "not_configured", checked: 0, senderPays: [], recipientPays: [], unknown: ["DE"] });
    expect(api.calls).toEqual([]);
    expect(await loadCustomsFees(env.handle.db)).toBeNull();
  });

  it("asks the countries of recent orders first (most frequent), then the enabled countries; GET only", async () => {
    // US — найчастіша; DE — і в замовленнях, і в правилах; вимкнена країна, країна відправника, старі й тестові замовлення — ні.
    await rules("AT", "DE", "PL", ["BY", false], ["UA", true]);
    await placed("US", 3);
    await placed("US", 80);
    await placed("GB", 10);
    await placed("DE", 1);
    await placed("UA", 1);
    await placed("CH", 91);
    await placed("CA", 1, { shopifyTest: true });
    await placed(null, 1);
    await placed("1A", 1); // не код країни — у запит не потрапляє
    const api = fakeApi((code) => (code === "GB" ? REFUSED : code === "US" ? INVALID_COUNTRY : ALLOWED));
    const r = await refresh(api);
    expect(api.asked()).toEqual(["US", "DE", "GB", "AT", "PL"]);
    expect(api.calls.every((c) => c.method === "GET")).toBe(true);
    expect(new Set(api.calls.map((c) => c.host))).toEqual(new Set(["api.example.invalid"]));
    expect(r).toEqual({ state: "updated", checked: 5, senderPays: ["DE", "AT", "PL"], recipientPays: ["GB"], unknown: ["US"] });
    const saved = await loadCustomsFees(env.handle.db);
    expect(saved).toEqual({
      endpoint: "ua",
      countries: {
        US: { status: "no_setting", at: T0.toISOString() },
        DE: { status: "ok", active: true, min: "0.00", max: "135.00", at: T0.toISOString() },
        GB: { status: "ok", active: false, min: "0.00", max: "0.00", at: T0.toISOString() },
        AT: { status: "ok", active: true, min: "0.00", max: "135.00", at: T0.toISOString() },
        PL: { status: "ok", active: true, min: "0.00", max: "135.00", at: T0.toISOString() },
      },
    });
    // Стан — не налаштування: рядок state.*, прив'язки до магазину немає.
    const rows = await env.handle.db.select({ key: settings.key, value: settings.value }).from(settings);
    expect(rows.filter((x) => x.key.startsWith("state.")).map((x) => [x.key, (x.value as { format: number; shop: unknown }).format, (x.value as { shop: unknown }).shop])).toEqual([
      ["state.nova_post_customs_fees", 1, null],
    ]);
  });

  it("an answer younger than 24 hours is not asked again; a new country is asked alone", async () => {
    await rules("DE", "FR");
    expect((await refresh(fakeApi(() => ALLOWED))).state).toBe("updated");
    const again = fakeApi(() => REFUSED);
    expect(await refresh(again, hours(23))).toEqual({ state: "fresh", checked: 0, senderPays: ["DE", "FR"], recipientPays: [], unknown: [] });
    expect(again.calls).toEqual([]);
    await rules("GB");
    const one = fakeApi(() => REFUSED);
    expect(await refresh(one, hours(23))).toEqual({ state: "updated", checked: 1, senderPays: ["DE", "FR"], recipientPays: ["GB"], unknown: [] });
    expect(one.asked()).toEqual(["GB"]);
    const day = fakeApi(() => ALLOWED);
    await refresh(day, hours(24));
    expect(day.asked()).toEqual(["DE", "FR"]);
  });

  it("at most 40 countries at once: the rest is asked by the next run", async () => {
    const codes = DEFAULT_COUNTRY_RULES.filter((r) => r.shippingEnabled).map((r) => r.countryCode);
    await rules(...codes);
    const first = fakeApi(() => ALLOWED);
    expect(await refresh(first)).toMatchObject({ state: "partial", checked: CUSTOMS_FEES_MAX_COUNTRIES });
    expect(first.asked()).toHaveLength(40);
    const second = fakeApi(() => ALLOWED);
    expect(await refresh(second, hours(1))).toMatchObject({ state: "updated", checked: codes.length - 40, unknown: [] });
    expect([...first.asked(), ...second.asked()].sort()).toEqual([...codes].sort());
    // Наступної доби знову 40 за раз, але це вже не «перевірено не всі країни»: про решту є вчорашня відповідь.
    const nextDay = fakeApi(() => ALLOWED);
    expect(await refresh(nextDay, hours(26))).toMatchObject({ state: "updated", checked: 40, unknown: [] });
    const later = fakeApi(() => ALLOWED);
    expect(await refresh(later, hours(27))).toMatchObject({ state: "updated", checked: codes.length - 40 });
    expect([...nextDay.asked(), ...later.asked()].sort()).toEqual([...codes].sort());
  });

  it("404 for the first country → one try on the world endpoint, then everything goes there", async () => {
    await rules("DE", "FR", "GB");
    const api = fakeApi((_code, host) => (host === WORLD_HOST ? ALLOWED : NOT_FOUND));
    expect(await refresh(api)).toMatchObject({ state: "updated", checked: 3, senderPays: ["DE", "FR", "GB"] });
    expect(api.asked()).toEqual(["DE", "DE", "FR", "GB"]);
    expect(api.hosts()).toEqual(["api.example.invalid", WORLD_HOST, WORLD_HOST, WORLD_HOST]);
    expect((await loadCustomsFees(env.handle.db))?.endpoint).toBe("world");
  });

  it("the method is missing on both endpoints → three countries, both addresses each, nothing saved", async () => {
    await rules("DE", "FR", "GB");
    const api = fakeApi(() => NOT_FOUND);
    expect(await refresh(api)).toEqual({ state: "unavailable", checked: 0, senderPays: [], recipientPays: [], unknown: ["DE", "FR", "GB"] });
    expect(api.hosts()).toEqual(["api.example.invalid", WORLD_HOST, "api.example.invalid", WORLD_HOST, "api.example.invalid", WORLD_HOST]);
    expect(await loadCustomsFees(env.handle.db)).toBeNull();
  });

  it("404 for the first country does not stop the others", async () => {
    await rules("DE", "FR", "GB");
    const api = fakeApi((code) => (code === "DE" ? NOT_FOUND : ALLOWED));
    expect(await refresh(api)).toMatchObject({ state: "updated", checked: 3, senderPays: ["FR", "GB"], unknown: ["DE"] });
  });

  it("404 for a later country is only about that country", async () => {
    await rules("DE", "FR", "GB");
    const api = fakeApi((code) => (code === "FR" ? NOT_FOUND : ALLOWED));
    expect(await refresh(api)).toMatchObject({ state: "updated", checked: 3, senderPays: ["DE", "GB"], unknown: ["FR"] });
    expect(new Set(api.hosts())).toEqual(new Set(["api.example.invalid"]));
    expect((await loadCustomsFees(env.handle.db))?.countries.FR).toEqual({ status: "unavailable", http: 404, at: T0.toISOString() });
  });

  it.each([
    ["401", { status: 401, json: {} }],
    ["403", { status: 403, json: {} }],
    ["429", { status: 429, json: {} }],
    ["network error", new TypeError("fetch failed")],
  ] as [string, Reply][])("%s → stops at once and keeps everything received before", async (_name, failure) => {
    await rules("AT", "BE", "CZ", "DE");
    // Учора: усі чотири дозволяли. Сьогодні друга країна дає збій.
    expect((await refresh(fakeApi(() => ALLOWED))).state).toBe("updated");
    const api = fakeApi((code) => (code === "AT" ? REFUSED : failure));
    const r = await refresh(api, hours(25));
    // 401 → клієнт один раз оновлює JWT і повторює ту саму країну; далі — зупинка.
    expect([...new Set(api.asked())]).toEqual(["AT", "BE"]);
    expect(r).toEqual({ state: "partial", checked: 1, senderPays: ["BE", "CZ", "DE"], recipientPays: ["AT"], unknown: [] });
    const saved = await loadCustomsFees(env.handle.db);
    expect(saved?.countries.AT).toMatchObject({ active: false, at: hours(25).toISOString() });
    expect(saved?.countries.CZ).toMatchObject({ active: true, at: T0.toISOString() });
  });

  it.each([
    ["503", { status: 503, json: {} }],
    ["gateway message", { status: 422, json: { errors: { errorMessage: "Cid profile timeout" } } }],
  ] as [string, Reply][])("%s three times in a row → stops and keeps everything received before", async (_name, failure) => {
    await rules("AT", "BE", "CZ", "DE", "ES");
    expect((await refresh(fakeApi(() => ALLOWED))).state).toBe("updated");
    const api = fakeApi((code) => (code === "AT" ? REFUSED : failure));
    const r = await refresh(api, hours(25));
    expect([...new Set(api.asked())]).toEqual(["AT", "BE", "CZ", "DE"]);
    expect(r).toEqual({ state: "partial", checked: 1, senderPays: ["BE", "CZ", "DE", "ES"], recipientPays: ["AT"], unknown: [] });
    expect((await loadCustomsFees(env.handle.db))?.countries.CZ).toMatchObject({ active: true, at: T0.toISOString() });
  });

  it("one country with a constant server error does not stop the others", async () => {
    await rules("DE", "FR", "GB");
    const api = fakeApi((code) => (code === "DE" ? { status: 503, json: {} } : ALLOWED));
    expect(await refresh(api)).toMatchObject({ state: "updated", senderPays: ["FR", "GB"], unknown: ["DE"] });
  });

  it("a failure on the first country → unavailable, the previous answers stay", async () => {
    await rules("DE");
    await refresh(fakeApi(() => ALLOWED));
    expect(await refresh(fakeApi(() => new TypeError("fetch failed")), hours(25))).toEqual({
      state: "unavailable",
      checked: 0,
      senderPays: ["DE"],
      recipientPays: [],
      unknown: [],
    });
    expect((await loadCustomsFees(env.handle.db))?.countries.DE).toMatchObject({ active: true, at: T0.toISOString() });
  });

  it("an unexpected body is no answer: it does not erase an earlier one and is asked again next time", async () => {
    await rules("DE", "FR");
    await refresh(fakeApi((code) => (code === "DE" ? ALLOWED : { status: 200, json: { unexpected: true } })));
    expect((await loadCustomsFees(env.handle.db))?.countries.FR).toMatchObject({ status: "unavailable", http: 200 });
    const next = fakeApi(() => ({ status: 200, json: [] }));
    expect(await refresh(next, hours(1))).toMatchObject({ state: "updated", checked: 1, senderPays: ["DE"], unknown: ["FR"] });
    expect(next.asked()).toEqual(["FR"]);
    await refresh(next, hours(25));
    expect((await loadCustomsFees(env.handle.db))?.countries.DE).toMatchObject({ status: "ok", active: true, at: T0.toISOString() });
  });

  it("the log has only the state and counts — no response text, no key", async () => {
    await rules("DE", "FR");
    const lines: unknown[] = [];
    for (const level of ["info", "warn", "error"] as const) {
      vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => void lines.push(args));
    }
    await refresh(fakeApi((code) => (code === "DE" ? ALLOWED : { status: 422, json: { errors: { country: `secret-text ${KEY}` } } })));
    expect(lines).toEqual([["customs_fees.refreshed", { state: "updated", checked: 2, answers: 2, due: 2, endpoint: "ua" }]]);
  });
});

describe("resolveCustomsPayer (saved answers + exchange rates)", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
    await env.handle.db.insert(countryRules).values([
      { countryCode: "GB", nameEn: "GB", nameUk: "GB" },
      { countryCode: "DE", nameEn: "DE", nameUk: "DE" },
    ]);
  });
  beforeEach(async () => {
    await env.handle.db.execute(sql`truncate table settings, fx_rates cascade`);
  });
  afterAll(() => env.close());

  const nbu = (currency: string, rate: string, effectiveDate: string, source: "nbu" | "demo" = "nbu") => ({ source, currency, effectiveDate, rate, units: 1, ratePerUnit: rate });
  const save = (reply: Reply) =>
    refreshCustomsFees({ ...env.ctx(OWNER), now: () => T0 }, { apiKey: KEY, baseUrl: BASE, fetch: fakeApi(() => reply).fetch });
  const resolve = (value: string, over: Partial<Parameters<typeof resolveCustomsPayer>[1]> = {}) =>
    resolveCustomsPayer(env.handle.db, { configured: "DDP", country: "GB", value: { amount: value, currency: "EUR" }, mode: "production", now: T0, ...over });

  it("the value in euros is compared with the limit in pounds by the National Bank rates", async () => {
    expect(await resolve("129.00")).toMatchObject({ payer: "Sender", reason: "not_confirmed" }); // довідника ще немає
    await save(ALLOWED); // межа 135 GBP
    expect(await resolve("129.00")).toMatchObject({ payer: "Sender", send: true, reason: "limit_not_checked" }); // курсів ще немає
    await env.handle.db.insert(fxRates).values([nbu("EUR", "48", "2026-12-28", "demo"), nbu("GBP", "56", "2026-12-28", "demo")]);
    expect((await resolve("129.00")).reason).toBe("limit_not_checked"); // демо-курси в робочому режимі не діють
    await env.handle.db.insert(fxRates).values([nbu("EUR", "48", "2026-12-28")]);
    expect((await resolve("129.00")).reason).toBe("limit_not_checked"); // курсу фунта досі немає
    await env.handle.db.insert(fxRates).values([nbu("GBP", "56", "2026-12-25")]); // курс п'ятниці — теж дійсний
    expect(await resolve("129.00")).toEqual({ incoterm: "DDP", payer: "Sender", send: true, reason: "sender_allowed", limit: { amount: "135.00", currency: "GBP" } });
    // 157.50 × 48 / 56 = 135.00 — рівно межа; на цент більше → 135.01 (округлення вгору) → платить одержувач.
    expect((await resolve("157.50")).reason).toBe("sender_allowed");
    expect(await resolve("157.51")).toMatchObject({ incoterm: "DAP", payer: "Recipient", send: true, reason: "over_limit" });
  });

  it("the same currency needs no rate; the owner's DAP and a refused country need neither", async () => {
    await save(ALLOWED);
    expect((await resolve("135.00", { country: "de" })).reason).toBe("sender_allowed");
    expect((await resolve("135.01", { country: "DE" })).reason).toBe("over_limit");
    expect(await resolve("9999.00", { configured: "DAP" })).toMatchObject({ incoterm: "DAP", payer: "Recipient", reason: "dap_configured" });
  });

  it("a refused country → the recipient pays, whatever the value", async () => {
    await save(REFUSED);
    expect(await resolve("1.00")).toMatchObject({ incoterm: "DAP", payer: "Recipient", send: true, reason: "sender_not_allowed" });
    // Країни, якої немає в довіднику (напр. «constructor» як ключ об'єкта), не існує.
    expect((await resolve("1.00", { country: "constructor" })).reason).toBe("not_confirmed");
  });
});
