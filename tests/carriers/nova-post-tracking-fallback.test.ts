/**
 * Відстеження Nova Post із запасними методами (tracking-fallback.server.ts, tracking-sources.ts): fetch підмінено, справжній
 * Nova Post не викликається; номери вигадані. Перевіряється план запитів (скільки й куди), класифікація збоїв і те, що стан
 * ДОКУМЕНТА ніколи не доводить передачі посилки.
 */
import { describe, expect, it } from "vitest";
import { NovaPostAdapter, type NovaPostAdapterSettings } from "~/integrations/carriers/nova-post/adapter.server";
import { NOVA_POST_ENDPOINTS, NovaPostClient } from "~/integrations/carriers/nova-post/client.server";
import { listRowSnapshot, readTrackingHistory } from "~/integrations/carriers/nova-post/tracking-sources";

const HOUR = 3_600_000;
const KEY = "test-key-1234567890abcdef";
const SETTINGS: NovaPostAdapterSettings = {
  novaPost: { payerType: "Sender", payerContractNumber: "", deliveryType: "", tariffCurrency: "UAH" },
  customs: { incoterm: "DAP", exportReason: "sale", invoiceType: "commercial" },
  shipper: { companyName: "Test Shop LLC", taxId: "12345678", carrierBranch: "32521/1" },
  checkoutRates: { fxRates: [{ currency: "EUR", rate: "45" }] },
};
const ua = (n: number) => Array.from({ length: n }, (_, i) => `2045000000${String(i + 1).padStart(4, "0")}`);
const json = (status: number, body: unknown) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const notFound = () => json(404, { errors: { errorMessage: "Shipments not found" } });

type Host = "ua" | "world";
type Handler = (host: Host, path: string, numbers: string[], q: URLSearchParams) => Response;
function setup(handler: Handler, o: { base?: string; worldAuth?: number; uaAuth?: number } = {}) {
  let clock = Date.parse("2026-12-28T10:00:00Z");
  const calls: string[] = [];
  const methods = new Set<string>();
  const client = () =>
    new NovaPostClient({
      apiKey: KEY,
      baseUrl: o.base ?? NOVA_POST_ENDPOINTS.ua,
      now: () => clock,
      fetch: async (url, init) => {
        const u = new URL(url);
        const host: Host = u.host === "api.novapost.com" ? "world" : "ua";
        const path = u.pathname.replace("/v.1.0", "");
        methods.add(init?.method ?? "GET");
        if (path === "/clients/authorization") {
          calls.push(`${host} auth`);
          const refused = host === "world" ? o.worldAuth : o.uaAuth;
          return refused ? json(refused, { message: "no" }) : json(200, { jwt: `${host}.b.c` });
        }
        // Токен одного ендпоінта ніколи не надсилається на інший.
        expect(new Headers(init?.headers).get("authorization")).toBe(`${host}.b.c`);
        const numbers = u.searchParams.getAll("numbers[]");
        calls.push(`${host} ${path.replace("/shipments", "") || "/list"} x${numbers.length}${u.searchParams.get("page") ? ` p${u.searchParams.get("page")}` : ""}`);
        return handler(host, path, numbers, u.searchParams);
      },
    });
  const mk = () => new NovaPostAdapter({ client: client(), settings: async () => SETTINGS, allowShipmentCreation: false, now: () => new Date(clock) });
  const adapter = mk();
  return {
    adapter,
    restart: mk,
    calls,
    methods,
    source: (format = "ua") => adapter.trackingMethods.state().working.find((w) => w.format === format)?.source,
    advance: (ms: number) => (clock += ms),
    reset: () => (calls.length = 0),
  };
}
const row = (number: string, status: string, code?: number | null, date: string | null = "2026-12-27 12:00:00", extra: object = {}) => ({
  id: "guid",
  number,
  status,
  deletedAt: null,
  recipient: { name: "Fictional Person", phone: "+10000000000", countryCode: "DE" },
  onlineTracking: code === undefined || code === null ? [] : { tracking_status_code: code, tracking_update_date: date, short_description: "text" },
  ...extra,
});
const list = (items: object[], last = 1) => json(200, { current_page: 1, last_page: last, per_page: 100, total: items.length, items });
const full = (numbers: string[], code = "5") =>
  json(200, {
    currentStatus: numbers.map((number) => ({ number, statusCode: code, status: "x", statusDate: "2026-12-27T10:00:00Z" })),
    historyOnlineTracking: numbers.map((number) => ({ number, code, date: "2026-12-27T10:00:00Z", eventStatus: "Now", eventName: "x" })),
  });
const kindOf = async (p: Promise<unknown>) => p.then(() => "resolved", (e: { kind?: string }) => e.kind ?? "other");

describe("which method answers", () => {
  it("only the cabinet list knows the numbers: found in one walk, then one request per 20 numbers, GET only", async () => {
    const s = setup((h, p, n) => (p === "/shipments" && h === "ua" ? list(n.map((x) => row(x, "Accepted", 5))) : notFound()));
    const r = await s.adapter.getTracking(ua(20));
    expect(r).toHaveLength(20);
    expect(r.every((x) => x.source === "list" && x.basis === "movement" && x.status === "in_transit" && x.confirmsHandover === true)).toBe(true);
    expect(s.calls).toEqual([
      "ua auth",
      "ua /tracking x20",
      "ua /list x20",
      "ua /tracking x1",
      "world auth",
      "world /tracking x1",
      "ua /tracking/history x1",
      "world /tracking/history x1",
    ]);
    expect([...s.methods]).toEqual(["GET"]);
    expect(JSON.stringify(r)).not.toContain("Fictional");
    s.reset();
    await s.adapter.getTracking(ua(40));
    expect(s.calls).toEqual(["ua /list x20", "ua /list x20"]);
    // Раз на добу — перевірка кращих методів одним номером.
    s.reset();
    s.advance(25 * HOUR);
    await s.adapter.getTracking(ua(20));
    expect(s.calls.filter((c) => !c.endsWith("auth"))).toEqual(["ua /list x20", "ua /tracking x1", "world /tracking x1", "ua /tracking/history x1", "world /tracking/history x1"]);
    // Стан для екрана власника: метод і спроби, без номерів.
    const state = s.adapter.trackingMethods.state();
    expect(state.working).toMatchObject([{ format: "ua", source: "list", movement: true }]);
    expect(state.attempts.map((a) => [a.source, a.status, a.reason])).toEqual([
      ["full", 404, "not_found"],
      ["full_world", 404, "not_found"],
      ["history", 404, "not_found"],
      ["history_world", 404, "not_found"],
    ]);
    expect(JSON.stringify(state)).not.toMatch(/2045/);
  });

  it("api.novapost.com knows the numbers: own JWT, details from the same endpoint", async () => {
    const s = setup((h, p, n) => (h === "world" && p === "/shipments/tracking" ? full(n) : p === "/shipments" ? list(n.map((x) => row(x, "Accepted"))) : notFound()));
    const r = await s.adapter.getTracking(ua(20));
    expect(r.map((x) => x.source)).toEqual(Array(20).fill("full_world"));
    s.reset();
    expect((await s.adapter.getTrackingDetails(ua(1)[0]!))?.source).toBe("full_world");
    expect(s.calls).toEqual(["world /tracking x1"]);
  });

  it("BasicTracking: the latest date is the current status; an item without records is not «found»; details are not requested", async () => {
    const s = setup((h, p, n) =>
      h === "ua" && p === "/shipments/tracking/history"
        ? json(200, {
            items: n.map((number, i) => ({
              id: "1",
              number,
              history_tracking:
                i === 0
                  ? []
                  : [
                      { code: "9", code_name: "Closed", country_code: "DE", settlement: "Berlin", date: "2026-12-26T10:00:00Z" },
                      { code: "4", code_name: "Accepted", country_code: "UA", settlement: "Kyiv", date: "2026-12-20T10:00:00Z" },
                    ],
            })),
          })
        : notFound(),
    );
    const r = await s.adapter.getTracking(ua(3));
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ source: "history", status: "delivered", carrierStatusCode: "9", confirmsHandover: true, events: [{ code: "4", location: "Kyiv, UA" }, { code: "9" }] });
    s.reset();
    expect(await s.adapter.getTrackingDetails(ua(2)[1]!)).toBeNull();
    expect(s.calls).toEqual([]);
  });

  it("the primary method works: exactly today's snapshots; a brand-new waybill it does not know comes from the list", async () => {
    const fresh = "20450000009999";
    const s = setup((h, p, n) => {
      if (h !== "ua") return notFound();
      if (p === "/shipments") return list(n.map((x) => row(x, "ReadyToShip")));
      const known = n.filter((x) => x !== fresh);
      return p === "/shipments/tracking" && known.length > 0 ? full(known) : notFound();
    });
    const r = await s.adapter.getTracking([...ua(3), fresh]);
    expect(r).toHaveLength(4);
    expect(r[0]).not.toHaveProperty("source");
    expect(r[0]).not.toHaveProperty("basis");
    expect(r[3]).toMatchObject({ waybillNumber: fresh, status: "created", carrierStatusCode: "doc:ReadyToShip", confirmsHandover: false, basis: "document" });
    expect(s.calls).toEqual(["ua auth", "ua /tracking x4", "ua /list x1"]);
  });

  it("a batch of brand-new waybills does not replace a method that works for the others; a moving parcel it does not know does", async () => {
    const fresh = ["20450000009998", "20450000009999"];
    let down = false;
    const s = setup((h, p, n) => {
      if (h !== "ua") return notFound();
      if (p === "/shipments") return list(n.map((x) => (fresh.includes(x) ? row(x, "ReadyToShip") : row(x, "Accepted", 5))));
      return p === "/shipments/tracking" && !down && n.every((x) => !fresh.includes(x)) ? full(n) : notFound();
    });
    await s.adapter.getTracking(ua(3));
    expect((await s.adapter.getTracking(fresh)).map((x) => x.carrierStatusCode)).toEqual(["doc:ReadyToShip", "doc:ReadyToShip"]);
    expect(s.source()).toBe("full");
    down = true;
    s.advance(HOUR);
    expect((await s.adapter.getTracking(ua(3))).map((x) => x.source)).toEqual(["list", "list", "list"]);
    expect(s.source()).toBe("list");
  });

  it("an unknown neighbour does not hide a working method and does not cost a request per number", async () => {
    const bad = ua(20)[7]!;
    const s = setup((h, p, n) =>
      h === "ua" && p === "/shipments" ? list(n.filter((x) => x !== bad).map((x) => row(x, "Accepted", 5))) : h === "world" && p === "/shipments/tracking" && !n.includes(bad) ? full(n) : notFound(),
    );
    const r = await s.adapter.getTracking(ua(20));
    expect(r).toHaveLength(19);
    expect(s.source()).toBe("full_world");
    s.reset();
    expect(await s.adapter.getTracking(ua(20))).toHaveLength(19);
    expect(s.calls.length).toBeLessThanOrEqual(12);
  });

  it("the better method fails on the batch: the data of the list is not lost", async () => {
    const s = setup((h, p, n) =>
      h === "ua" && p === "/shipments" ? list(n.map((x) => row(x, "Accepted", 5))) : h === "world" && p === "/shipments/tracking" ? (n.length === 1 ? full(n) : json(503, "Service Unavailable")) : notFound(),
    );
    const r = await s.adapter.getTracking(ua(4));
    expect(r.map((x) => x.source)).toEqual(["full_world", "list", "list", "list"]);
  });

  it("switches up when a better method starts to work; formats are asked separately", async () => {
    let better = false;
    const s = setup((h, p, n) => {
      if (n.some((x) => x.startsWith("SH")) && n.some((x) => !x.startsWith("SH"))) return json(500, "mixed");
      if (n[0]?.startsWith("SH")) return h === "ua" && p === "/shipments/tracking" ? full(n) : notFound();
      if (better && h === "ua" && p === "/shipments/tracking") return full(n);
      return h === "ua" && p === "/shipments" ? list(n.map((x) => row(x, "Accepted"))) : notFound();
    });
    await s.adapter.getTracking([...ua(2), "SHUS0000000001"]);
    expect([s.source("ua"), s.source("world")]).toEqual(["list", "full"]);
    better = true;
    s.advance(7 * HOUR); // відомий лише стан документа → кращі методи перевіряються кожні 6 год
    await s.adapter.getTracking(ua(2));
    expect(s.source("ua")).toBe("full");
  });

  it("after a restart the saved method is used at once; an old or impossible state is ignored", async () => {
    const s = setup((h, p, n) => (p === "/shipments" && h === "ua" ? list(n.map((x) => row(x, "Accepted", 5))) : notFound()));
    await s.adapter.getTracking(ua(5));
    const saved = JSON.parse(JSON.stringify(s.adapter.trackingMethods.state()));
    s.reset();
    const again = s.restart();
    again.trackingMethods.restore(saved);
    await again.getTracking(ua(5));
    expect(s.calls).toEqual(["ua auth", "ua /list x5"]);
    // Перезапуск не відкладає щоденної перевірки кращих методів.
    s.advance(23 * HOUR);
    await s.adapter.getTracking(ua(5));
    const later = JSON.parse(JSON.stringify(s.adapter.trackingMethods.state()));
    s.advance(2 * HOUR);
    s.reset();
    const next = s.restart();
    next.trackingMethods.restore(later);
    await next.getTracking(ua(5));
    expect(s.calls).toContain("ua /tracking x1");
    s.advance(15 * 24 * HOUR);
    const late = s.restart();
    late.trackingMethods.restore({ ...saved, working: [...saved.working, { format: "x", source: "bad", movement: true, hitAt: "?" }] });
    expect(late.trackingMethods.state().working).toEqual([]);
  });

  it("the second endpoint exists only next to the Ukrainian one", async () => {
    for (const base of [NOVA_POST_ENDPOINTS.world, NOVA_POST_ENDPOINTS.sandbox, "https://api.example.invalid/v.1.0"]) {
      const s = setup((h, p, n) => (p === "/shipments" ? list(n.map((x) => row(x, "Accepted"))) : notFound()), { base });
      await s.adapter.getTracking(ua(2));
      expect(new Set(s.calls.map((c) => c.split(" ")[0])).size).toBe(1);
    }
  });
});

describe("failures are never «unknown number»", () => {
  it("429 stops at once; a gateway, profile or format failure of the answer is a failure of the call", async () => {
    const limited = setup(() => json(429, { message: "Too Many Attempts." }));
    expect(await kindOf(limited.adapter.getTracking(ua(20)))).toBe("unavailable");
    expect(limited.calls).toEqual(["ua auth", "ua /tracking x20"]);
    const gateway = setup((h, p) => (h === "ua" && p === "/shipments/tracking" ? json(422, { errors: { errorMessage: "Cid profile timeout" } }) : notFound()));
    expect(await kindOf(gateway.adapter.getTracking(ua(2)))).toBe("unavailable");
    const profile = setup((h, p) => (h === "ua" && p === "/shipments/tracking" ? json(422, { errors: { errorMessage: "Cid profile not found" } }) : notFound()));
    expect(await kindOf(profile.adapter.getTracking(ua(2)))).toBe("auth");
    const broken = setup((h, p) => (p === "/shipments" ? json(200, "<html>") : notFound()));
    expect(await kindOf(broken.adapter.getTracking(ua(2)))).toBe("unavailable");
  });

  it("422 about the numbers is a miss, not a failure", async () => {
    for (const body of [{ errors: { numbers: ["validation.document_number_format"] } }, { errors: { "": "The specified document numbers [...] do not belong to the current user and must be excluded from the request." } }]) {
      const s = setup((h, p) => (h === "ua" && p === "/shipments/tracking" ? json(422, body) : notFound()));
      expect(await s.adapter.getTracking(ua(2))).toEqual([]);
    }
  });

  it("a refused key → auth after one request; one refused method → the list still answers", async () => {
    const refused = setup(() => notFound(), { uaAuth: 403 });
    expect(await kindOf(refused.adapter.getTracking(ua(2)))).toBe("auth");
    expect(refused.calls).toEqual(["ua auth"]);
    const partial = setup((h, p, n) => (h === "ua" && p === "/shipments" ? list(n.map((x) => row(x, "Accepted", 5))) : json(403, { message: "Forbidden" })));
    expect(await partial.adapter.getTracking(ua(2))).toHaveLength(2);
    const all = setup(() => json(403, { message: "Forbidden" }));
    expect(await kindOf(all.adapter.getTracking(ua(2)))).toBe("auth");
  });

  it("api.novapost.com refuses the key or is down: the poll is not affected, asked again only after 24 h", async () => {
    const s = setup((h, p, n) => (h === "ua" && p === "/shipments" ? list(n.map((x) => row(x, "Accepted"))) : notFound()), { worldAuth: 403 });
    expect(await s.adapter.getTracking(ua(3))).toHaveLength(3);
    expect(s.calls.filter((c) => c.startsWith("world"))).toEqual(["world auth"]);
    s.reset();
    s.advance(7 * HOUR);
    await s.adapter.getTracking(ua(3));
    expect(s.calls.filter((c) => c.startsWith("world"))).toEqual([]);
  });

  it("outage of the working method → unavailable with one request, the method is kept", async () => {
    let down = false;
    const s = setup((h, p, n) => (down ? json(503, "Service Unavailable") : p === "/shipments" ? list(n.map((x) => row(x, "Accepted", 5))) : notFound()));
    await s.adapter.getTracking(ua(3));
    down = true;
    s.reset();
    expect(await kindOf(s.adapter.getTracking(ua(3)))).toBe("unavailable");
    expect(s.calls).toEqual(["ua /list x3"]);
    expect(s.source()).toBe("list");
  });

  it("nobody knows the numbers: [] and a bounded number of requests", async () => {
    const s = setup(() => notFound());
    expect(await s.adapter.getTracking(ua(200))).toEqual([]);
    expect(s.calls.length).toBeLessThanOrEqual(45); // було 211: пакет + 20 окремих запитів на кожну частину
  });

  it("the list ignores numbers[]: pages are read, other people's rows are dropped", async () => {
    const all = [...Array.from({ length: 150 }, (_, i) => `2099000000${String(i).padStart(4, "0")}`), ...ua(3)];
    const s = setup((h, p, _n, q) => {
      if (h !== "ua" || p !== "/shipments") return notFound();
      const page = Number(q.get("page") ?? "1");
      return list(all.slice((page - 1) * 100, page * 100).map((x) => row(x, "Accepted")), 2);
    });
    const r = await s.adapter.getTracking(ua(3));
    expect(r.map((x) => x.waybillNumber)).toEqual(ua(3));
  });

  it("an answer without any documented status does not choose the method, but is not lost", async () => {
    const s = setup((h, p, n) => (h === "ua" && p === "/shipments/tracking" ? json(200, { currentStatus: n.map((number) => ({ number, statusCode: "", status: "", statusDate: "" })) }) : notFound()));
    const r = await s.adapter.getTracking(ua(2));
    expect(r.map((x) => [x.status, x.carrierStatusCode])).toEqual([["unknown", null], ["unknown", null]]);
    expect(s.source()).toBeUndefined();
  });
});

describe("a method that knows less never replaces the one that knows more", () => {
  const world = (code: string | (() => string), listCode: number | null = 5) =>
    setup((h, p, n) =>
      h === "ua" && p === "/shipments" ? list(n.map((x) => row(x, "Accepted", listCode))) : h === "world" && p === "/shipments/tracking" ? full(n, typeof code === "string" ? code : code()) : notFound(),
    );

  it("the cabinet sees the parcel moving, api.novapost.com does not → the list stays; later it may still win", async () => {
    for (const code of ["999", "1", "70"]) {
      let now = code;
      const s = world(() => now);
      const first = await s.adapter.getTracking(ua(20));
      expect(first.filter((x) => x.status === "in_transit" && x.confirmsHandover), code).toHaveLength(20);
      expect(s.source()).toBe("list");
      // Власнику: метод відповів, але руху не знає — не «знайдено 1 з 1».
      expect(s.adapter.trackingMethods.state().attempts.find((a) => a.source === "full_world")).toMatchObject({ found: 0, reason: "no_status" });
      now = "5";
      s.advance(25 * HOUR);
      await s.adapter.getTracking(ua(20));
      expect(s.source(), code).toBe("full_world");
    }
  });

  it("nothing moves yet: a method that knows «Ready to send» is as good as the document status", async () => {
    const s = world("1", null);
    expect((await s.adapter.getTracking(ua(3))).map((x) => [x.source, x.status])).toEqual([["full_world", "created"], ["full_world", "created"], ["full_world", "created"]]);
  });

  it("a working method that stops telling the status gives way to the list, for one number or for all", async () => {
    let silent: (n: string) => boolean = () => false;
    const s = setup((h, p, n) =>
      h === "ua" && p === "/shipments"
        ? list(n.map((x) => row(x, "Accepted", 6)))
        : h === "world" && p === "/shipments/tracking"
          ? json(200, { currentStatus: n.map((number) => ({ number, statusCode: silent(number) ? "999" : "5", status: "x", statusDate: "2026-12-27T10:00:00Z" })) })
          : notFound(),
    );
    await s.adapter.getTracking(ua(4));
    expect(s.source()).toBe("full_world");
    silent = (n) => n === ua(4)[1];
    const one = await s.adapter.getTracking(ua(4));
    expect(one.map((x) => [x.source, x.carrierStatusCode])).toEqual([["full_world", "5"], ["list", "6"], ["full_world", "5"], ["full_world", "5"]]);
    silent = () => true;
    // Кожне опитування — і коли повних обходів уже досить — дає стан зі списку, а не «невідомо».
    for (let i = 0; i < 4; i++) expect((await s.adapter.getTracking(ua(4))).map((x) => x.carrierStatusCode)).toEqual(["6", "6", "6", "6"]);
    expect(s.source()).toBe("list");
  });

  it("nobody says more than «Undetermined»: the answer is kept, no method is chosen", async () => {
    const s = setup((h, p, n) => (h === "ua" && p === "/shipments/tracking" ? full(n, "999") : notFound()));
    expect((await s.adapter.getTracking(ua(2))).map((x) => [x.status, x.confirmsHandover])).toEqual([["unknown", false], ["unknown", false]]);
    expect(s.source()).toBeUndefined();
  });
});

describe("a date in the future", () => {
  const now = new Date("2026-12-28T10:00:00Z");
  const history = (rows: Array<{ code: string; date: string }>) => readTrackingHistory({ items: [{ id: "1", number: "20450000000001", history_tracking: rows }] }, ["20450000000001"], "history", now).snapshots[0];

  it("within the time zones it is «now»; a planned movement is not a fact", () => {
    // Місцевий час без зони, прочитаний як UTC, може випередити нас щонайбільше на 14 годин.
    expect(history([{ code: "5", date: "2026-12-28 23:59:00" }])).toMatchObject({ status: "in_transit", confirmsHandover: true, statusAt: now });
    const planned = history([{ code: "1", date: "2026-12-28T08:00:00Z" }, { code: "5", date: "2026-12-30T08:00:00Z" }]);
    expect(planned).toMatchObject({ status: "created", confirmsHandover: false });
    expect(planned!.events.map((e) => e.code)).toEqual(["1"]);
    expect(history([{ code: "5", date: "2026-12-30T08:00:00Z" }])).toBeUndefined();
  });
});

describe("GET /shipments row → snapshot", () => {
  const now = new Date("2026-12-28T10:00:00Z");
  const of = (status: string, code?: number | null, date?: string | null, extra?: object) => listRowSnapshot(row("20450000000001", status, code, date, extra), "20450000000001", now);

  it("a document status alone never proves the handover", () => {
    for (const doc of ["Draft", "ReadyToShip", "Accepted", "Issued"]) {
      expect(of(doc)).toMatchObject({ status: "created", carrierStatusCode: `doc:${doc}`, confirmsHandover: false, basis: "document", events: [] });
      // 1 «Ready to send», 2 «Deleted» без видалення документа, 999 і недокументований код нічого не доводять.
      for (const code of [1, 2, 3, 999]) expect(of(doc, code)).toMatchObject({ status: "created", confirmsHandover: false, basis: "document" });
    }
  });

  it("handover: a documented movement code with a date, and the document is not before transit", () => {
    expect(of("Accepted", 4)).toMatchObject({ status: "accepted", confirmsHandover: true, basis: "movement", events: [{ code: "4", confirmsHandover: true }] });
    expect(of("ReadyToShip", 4)).toMatchObject({ confirmsHandover: false });
    expect(of("Accepted", 5, null)).toMatchObject({ status: "in_transit", confirmsHandover: false, statusAt: null, events: [] });
    expect(of("Accepted", 119)).toMatchObject({ status: "customs", confirmsHandover: false });
  });

  it("«delivered» needs both the code and the document status Issued", () => {
    expect(of("Issued", 9)).toMatchObject({ status: "delivered", confirmsHandover: true });
    expect(of("Accepted", 9)).toMatchObject({ status: "unknown", confirmsHandover: true });
  });

  it("deleted / returned / utilized; v2.0 field names; a future date is clamped", () => {
    expect(of("Deleted", null, null, { deletedAt: "2026-12-20 10:00:00" })).toMatchObject({ status: "cancelled", confirmsHandover: false });
    expect(of("Accepted", null, null, { deletedAt: "2026-12-20 10:00:00" })).toMatchObject({ status: "created" });
    expect(of("Returned")).toMatchObject({ status: "exception", marker: "return_shipment", confirmsHandover: false });
    expect(of("Utilized")).toMatchObject({ status: "exception", marker: "utilization", confirmsHandover: false });
    expect(of("Accepted", null, null, { onlineTracking: { trackingStatusCode: 5, trackingUpdateDate: "2026-12-26T10:00:00Z", shortDescription: "x" } })).toMatchObject({ status: "in_transit", carrierStatusCode: "5" });
    expect(of("Accepted", 5, "2026-12-28 13:00:00")).toMatchObject({ statusAt: now, confirmsHandover: true });
    expect(of("Accepted", 5, "2026-12-30 10:00:00")).toMatchObject({ statusAt: null, confirmsHandover: false, events: [] });
  });
});
