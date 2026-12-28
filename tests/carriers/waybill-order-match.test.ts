/**
 * Зіставлення накладних кабінету із замовленнями (чиста функція). Дані вигадані: 589 замовлень «#3500»…«#4088», 98 накладних
 * (60 із номером у clientOrder), суміш країн — щоб перевірити не окремий вдалий приклад, а правило в цілому: формати з
 * номером замовлення знаходяться всі, чужі лічильники не дають ЖОДНОГО хибного збігу.
 */
import { describe, expect, it } from "vitest";
import {
  identifierTokens,
  matchWaybillsToOrders,
  summarizeWaybillMatches,
  valueShape,
  type MatchInput,
  type MatchOrder,
  type MatchWaybill,
  type WaybillMatch,
} from "~/modules/carrier-review/waybill-order-match";

const DAY = 86_400_000;
const FROM = Date.parse("2026-10-20T00:00:00Z");
const TO = Date.parse("2026-12-23T12:00:00Z");
type Mix = [country: string, weight: number][];
const MIX: Mix = [["GB", 120], ["US", 92], ["DE", 67], ["AT", 56], ["SE", 56], ["CA", 38], ["CZ", 25], ["FR", 17], ["NL", 17], ["RO", 16], ["PL", 14], ["EE", 13], ["CH", 12], ["AU", 10], ["HU", 10], ["IE", 9], ["IT", 9], ["NO", 8]];

/** Відтворювана «випадковість»: той самий seed — ті самі дані. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}

type SimOrder = MatchOrder & { n: number };
type Format = (o: SimOrder, i: number, random: () => number) => string | null;
interface Scenario {
  /** Назва замовлення в Shopify (типово «#4009»). */
  name?: (n: number) => string;
  /** Частка накладних, номер яких інший застосунок записав у Shopify. */
  tracked?: number;
  /** Частка накладних в іншу країну, ніж у замовленні. */
  otherCountry?: number;
  mix?: Mix;
}

/** 5 вигаданих «магазинів»: скільки накладних зіставлено правильно, скільки хибно й за якими ключами. */
function simulate(format: Format, s: Scenario = {}) {
  const out = { correct: 0, wrong: 0, by: {} as Record<string, number>, reasons: {} as Record<string, number> };
  for (let seed = 1; seed <= 5; seed++) {
    const random = rng(seed * 7919);
    const mix = s.mix ?? MIX;
    const total = mix.reduce((a, [, n]) => a + n, 0);
    const country = () => {
      let x = random() * total;
      for (const [c, n] of mix) if ((x -= n) < 0) return c;
      return "GB";
    };
    const times = Array.from({ length: 589 }, () => FROM + random() * (TO - FROM)).sort((a, b) => a - b);
    const orders: SimOrder[] = times.map((t, i) => ({
      id: `o${i}`,
      n: 3500 + i,
      orderNumber: (s.name ?? ((n) => `#${n}`))(3500 + i),
      shopifyOrderId: `gid://shopify/Order/${6_100_000_000_000 + i * 32_768}`,
      country: country(),
      placedAt: new Date(t).toISOString(),
    }));
    const sent = orders
      .map((o) => ({ o, at: Date.parse(o.placedAt!) + (0.3 + random() * 12) * DAY }))
      .filter((x) => x.at <= TO)
      .sort((a, b) => b.at - a.at)
      .slice(0, 98);
    const external: MatchInput["external"][number][] = [];
    const waybills: MatchWaybill[] = sent.map(({ o, at }, i) => {
      const number = `2045${String(seed * 1000 + i).padStart(10, "0")}`;
      if (random() < (s.tracked ?? 0)) external.push({ orderId: o.id, numberNorm: number });
      return {
        ref: String(i),
        numbers: [number],
        clientOrder: i < 60 ? format(o, i, random) : null,
        customerNumber: null,
        country: random() < (s.otherCountry ?? 0) ? "ES" : o.country,
        createdAt: new Date(at).toISOString(),
      };
    });
    for (const [ref, m] of matchWaybillsToOrders({ waybills, orders, external, shipments: [] })) {
      if (m.kind === "unmatched") out.reasons[m.reason] = (out.reasons[m.reason] ?? 0) + 1;
      else {
        out.by[m.by] = (out.by[m.by] ?? 0) + 1;
        if (m.orderIds.includes(sent[Number(ref)]!.o.id)) out.correct += 1;
        else out.wrong += 1;
      }
    }
  }
  return out;
}

const shopifyId = (o: SimOrder) => o.shopifyOrderId!.split("/").pop()!;
const ALL = 5 * 60; // накладних із номером у п'яти «магазинах»

describe("формати, у яких є номер замовлення: знаходяться всі, хибних немає", () => {
  it.each<[string, Format, Scenario?]>([
    ["#4009", (o) => o.orderNumber],
    ["4009", (o) => String(o.n)],
    ["Shopify #4009", (o) => `Shopify #${o.n}`],
    ["Order4009", (o) => `Order${o.n}`],
    ["назва виконання Shopify #4009.1", (o) => `#${o.n}.1`],
    ["4009-1", (o) => `${o.n}-1`],
    ["4009/1", (o) => `${o.n}/1`],
    ["4009_1", (o) => `${o.n}_1`],
    ["4009:77", (o) => `${o.n}:77`],
    ["4009+1004009", (o) => `${o.n}+${o.n + 1_000_000}`],
    ["2026-4009", (o) => `2026-${o.n}`],
    ["2026-12-4009", (o) => `2026-12-${o.n}`],
    ["OT1-4009", (o) => `OT1-${o.n}`],
    ["п'ять слів і номер", (o) => `one two tri fur fiv ${o.n}`],
    ["два замовлення, друге чуже", (o) => `${o.n}, ${o.n - 1}`],
    ["id Shopify", shopifyId],
    ["id Shopify + суфікс", (o) => `${shopifyId(o)}-1`],
    ["gid Shopify", (o) => o.shopifyOrderId],
    ["назви #OT26-4009, у накладній 4009", (o) => String(o.n), { name: (n) => `#OT26-${n}` }],
    ["назви #OT26-4009, у накладній назва", (o) => o.orderNumber, { name: (n) => `#OT26-${n}` }],
    ["назви 4009-2026, у накладній 4009", (o) => String(o.n), { name: (n) => `${n}-2026` }],
    ["назви 4009-A, у накладній 4009", (o) => String(o.n), { name: (n) => `${n}-A` }],
    ["назви #OT4009, у накладній 4009", (o) => String(o.n), { name: (n) => `#OT${n}` }],
  ])("%s", (_name, format, scenario) => {
    expect(simulate(format, scenario)).toMatchObject({ correct: ALL, wrong: 0, reasons: { no_identifier: 5 * 38 } });
  });
});

describe("чужі номери: жодного хибного збігу", () => {
  it.each<[string, Format, Scenario?]>([
    ["чужий лічильник у тому самому діапазоні", (_o, i) => String(3500 + i * 3)],
    ["випадкові 4 цифри", (_o, _i, r) => String(1000 + Math.floor(r() * 9000))],
    ["випадкові номери з діапазону замовлень", (_o, _i, r) => String(3500 + Math.floor(r() * 589))],
    ["порядковий номер = назва − 1000", (o) => String(o.n - 1000)],
    ["порядковий номер = назва − 100", (o) => String(o.n - 100)],
    ["uuid", (_o, _i, r) => `3f2b8c1e-0a77-4c55-9b1d-${String(Math.floor(r() * 1e12)).padStart(12, "0")}`],
    ["7-значний id іншої програми", (_o, i) => String(7_300_100 + i * 13)],
    ["номер підтвердження Shopify", (_o, i) => `XPAV${284 + i}CT`],
    // Майже всі замовлення в одну країну: країна нічого не доводить, тож лічильник «номер − 5» не має пройти.
    ["лічильник, що йде за номерами; 90 % замовлень в одну країну", (o) => String(o.n - 5), { mix: [["GB", 90], ["US", 10]] }],
  ])("%s", (_name, format, scenario) => {
    expect(simulate(format, scenario)).toMatchObject({ correct: 0, wrong: 0, by: {} });
  });

  it("одна країна й справжні номери: теж лише «можливо» — доки формат не доведуть накладні з номером відстеження", () => {
    const mix: Mix = [["GB", 90], ["US", 10]];
    const alone = simulate((o) => String(o.n), { mix });
    expect(alone).toMatchObject({ correct: 0, wrong: 0, reasons: { unconfirmed_format: ALL } });
    const proven = simulate((o) => String(o.n), { mix, tracked: 0.3 });
    expect(proven.wrong).toBe(0);
    expect(proven.by.order_name).toBeGreaterThan(150);
    expect(proven.reasons.unconfirmed_format).toBeUndefined();
    // Чужий лічильник накладні з номером відстеження, навпаки, спростовують.
    const refuted = simulate((o) => String(o.n - 5), { mix, tracked: 0.3 });
    expect(refuted).toMatchObject({ wrong: 0 });
    expect(Object.keys(refuted.by)).toEqual(["tracking_number"]);
  });
});

describe("номери відстеження з Shopify", () => {
  it("збігаються незалежно від clientOrder; решта — за доведеним форматом", () => {
    const half = simulate((_o, i) => String(7_300_100 + i * 13), { tracked: 0.5 });
    expect(half.wrong).toBe(0);
    expect(Object.keys(half.by)).toEqual(["tracking_number"]);
    expect(half.correct).toBeGreaterThan(200);
    expect(simulate((_o, i) => String(3500 + i * 3), { tracked: 1 })).toMatchObject({ correct: 5 * 98, wrong: 0, by: { tracking_number: 5 * 98 } });
    const mixed = simulate((o) => `${o.n}-1`, { tracked: 0.3 });
    expect(mixed.wrong).toBe(0);
    expect(mixed.by.order_digits).toBeGreaterThan(150);
  });

  it("одержувач змінив країну: за номером замовлення не зіставляється, але й не плутається", () => {
    const r = simulate((o) => o.orderNumber, { otherCountry: 0.05 });
    expect(r.wrong).toBe(0);
    expect(r.correct + r.reasons.country_mismatch!).toBe(ALL);
  });
});

// ------------------------------------------------------------------------------------------------- окремі випадки

const COUNTRIES = ["GB", "US", "DE", "AT", "SE"];
const at = (day: number) => new Date(Date.UTC(2026, 10, 1) + day * DAY).toISOString();
const ORDERS: MatchOrder[] = Array.from({ length: 40 }, (_, i) => ({
  id: `o${i}`,
  orderNumber: `#${4000 + i}`,
  shopifyOrderId: `gid://shopify/Order/${7_000_000_000_000 + i}`,
  country: COUNTRIES[i % 5]!,
  placedAt: at(i),
}));
const waybill = (i: number, over: Partial<MatchWaybill> = {}): MatchWaybill => ({
  ref: `w${i}`,
  numbers: [`2045${String(i).padStart(10, "0")}`],
  clientOrder: String(4000 + i),
  customerNumber: null,
  country: COUNTRIES[i % 5]!,
  createdAt: at(i + 2),
  ...over,
});
/** 30 накладних із доведеним форматом «4000»; одну з них замінено. */
const match = (i: number, over: Partial<MatchWaybill>, input: Partial<MatchInput> = {}): WaybillMatch =>
  matchWaybillsToOrders({
    waybills: Array.from({ length: 30 }, (_, k) => (k === i ? waybill(k, over) : waybill(k))),
    orders: ORDERS,
    external: [],
    shipments: [],
    ...input,
  }).get(`w${i}`)!;
const only = (w: Partial<MatchWaybill>, input: Partial<MatchInput>) =>
  matchWaybillsToOrders({ waybills: [waybill(1, w)], orders: ORDERS, external: [], shipments: [], ...input }).get("w1")!;

describe("окремі випадки", () => {
  it("приклади clientOrder з документації Nova Post («123-11», «1791-0680») розбираються за групами цифр, а не склеюються", () => {
    // Замовлення №123…152: «123-11» — це 123 (і чиєсь 11), а не 12311.
    const orders = ORDERS.map((o, i) => ({ ...o, orderNumber: `#${123 + i}` }));
    const waybills = Array.from({ length: 30 }, (_, i) => waybill(i, { clientOrder: `${123 + i}-11` }));
    const r = matchWaybillsToOrders({ waybills, orders, external: [], shipments: [] });
    expect(r.get("w7")).toEqual({ kind: "matched", by: "order_digits", orderIds: ["o7"], warnings: [], possible: [] });
    // «1791-0680»: номер замовлення — друга група (з нулем попереду), перша — чужа.
    const second = ORDERS.map((o, i) => ({ ...o, orderNumber: `#${680 + i}` }));
    const r2 = matchWaybillsToOrders({ waybills: waybills.map((w, i) => ({ ...w, clientOrder: `1791-0${680 + i}` })), orders: second, external: [], shipments: [] });
    expect(r2.get("w7")).toEqual({ kind: "matched", by: "order_digits", orderIds: ["o7"], warnings: [], possible: [] });
  });

  it("однієї накладної з «#4001» замало: формат не доведено → «можливо», а не «так»", () => {
    expect(only({ clientOrder: "#4001" }, {})).toEqual({ kind: "unmatched", reason: "unconfirmed_format", possible: ["o1"] });
  });

  it("немає номера / такого замовлення немає", () => {
    expect(only({ clientOrder: "  " }, {})).toEqual({ kind: "unmatched", reason: "no_identifier", possible: [] });
    expect(only({ clientOrder: "9999" }, {})).toEqual({ kind: "unmatched", reason: "not_found", possible: [] });
  });

  it("два замовлення в одній посилці — лише коли перелічено рівно два номери тієї самої країни", () => {
    expect(match(10, { clientOrder: "4010, 4015", createdAt: at(16) })).toEqual({ kind: "matched", by: "order_name", orderIds: ["o10", "o15"], warnings: [], possible: [] });
    // Друге замовлення — в іншу країну: належить лише перше.
    expect(match(10, { clientOrder: "4010, 4016", createdAt: at(17) })).toEqual({ kind: "matched", by: "order_name", orderIds: ["o10"], warnings: [], possible: ["o16"] });
  });

  it("дві однакові назви: тієї самої країни → ambiguous; іншої → те, що підходить (додаток «(1234)» — кінець id Shopify)", () => {
    const twin = (country: string): MatchOrder => ({ id: "twin", orderNumber: "#4010 (1234)", shopifyOrderId: "gid://shopify/Order/7000000001234", country, placedAt: at(10) });
    expect(match(10, {}, { orders: [...ORDERS, twin("GB")] })).toEqual({ kind: "unmatched", reason: "ambiguous", possible: ["o10", "twin"] });
    expect(match(10, {}, { orders: [...ORDERS, twin("CA")] })).toMatchObject({ kind: "matched", orderIds: ["o10"] });
    expect(match(10, { country: "CA" }, { orders: [...ORDERS, twin("CA")] })).toMatchObject({ kind: "matched", orderIds: ["twin"] });
    // Третє таке замовлення зберігається з повним id.
    const third = { ...twin("CA"), orderNumber: "#4010 (7000000001234)" };
    expect(match(10, { country: "CA" }, { orders: [...ORDERS, third] })).toMatchObject({ kind: "matched", orderIds: ["twin"] });
    // «(2026)» у назві, яке не є кінцем id, — частина назви, а не наш додаток.
    const named = { ...twin("CA"), orderNumber: "#4010 (2026)" };
    expect(match(10, { country: "CA" }, { orders: [...ORDERS, named] })).toMatchObject({ kind: "unmatched", reason: "country_mismatch" });
  });

  it("інша країна, накладна до замовлення, невідома країна — не збіг", () => {
    // Номер у доведеному форматі з іншою країною чи пізньою датою — «схожа»: друга накладна не створиться без людини.
    expect(match(10, { country: "CA" })).toEqual({ kind: "unmatched", reason: "country_mismatch", possible: ["o10"] });
    expect(match(20, { createdAt: at(170) })).toEqual({ kind: "unmatched", reason: "date_mismatch", possible: ["o20"] });
    // Накладна, створена раніше за замовлення, йому не належить.
    expect(match(20, { createdAt: at(5) })).toEqual({ kind: "unmatched", reason: "date_mismatch", possible: [] });
    expect(match(10, { country: null })).toEqual({ kind: "unmatched", reason: "unconfirmed_format", possible: ["o10"] });
  });

  it("прив'язка вручну не ховає замовлення, яке називає сама накладна", () => {
    const shipment = (orderId: string, link: "active" | "removed") => ({
      orderId,
      waybillNumber: "20450000000010",
      trackingNumber: "20450000000010",
      carrierReference: "MANUAL-20450000000010",
      link,
    });
    // Накладну №10 помилково прив'язали до o3: вона й далі може бути для o10.
    expect(match(10, {}, { shipments: [shipment("o3", "active")] })).toMatchObject({ kind: "matched", by: "app_shipment", orderIds: ["o3"], possible: ["o10"] });
    // Прив'язку зняли: тепер вирішує текст накладної, а o3 — лише «схожа».
    expect(match(10, {}, { shipments: [shipment("o3", "removed")] })).toMatchObject({ kind: "matched", orderIds: ["o10"], possible: ["o3"] });
    // Нічого іншого накладна не каже — знята прив'язка й далі рахується.
    expect(only({ clientOrder: null, numbers: ["20450000000010"] }, { shipments: [shipment("o3", "removed")] })).toMatchObject({
      kind: "matched",
      by: "app_shipment",
      orderIds: ["o3"],
    });
  });

  it("номер відстеження з Shopify збігся — збіг напевно; інша країна чи дата лише попередження", () => {
    const external = [{ orderId: "o1", numberNorm: "20450000000001" }];
    expect(only({ clientOrder: null }, { external })).toEqual({ kind: "matched", by: "tracking_number", orderIds: ["o1"], warnings: [], possible: [] });
    expect(only({ clientOrder: null, country: "CA" }, { external })).toEqual({ kind: "matched", by: "tracking_number", orderIds: ["o1"], warnings: ["country"], possible: [] });
    expect(only({ clientOrder: null, createdAt: at(-9) }, { external })).toEqual({ kind: "matched", by: "tracking_number", orderIds: ["o1"], warnings: ["date"], possible: [] });
    // Той самий номер із пробілами; номер МІСЦЯ накладної (parcels[].number) — теж номер.
    expect(only({ clientOrder: null, numbers: ["2045 0000 0000 01"] }, { external })).toMatchObject({ by: "tracking_number" });
    expect(only({ clientOrder: null, numbers: ["20450000009999", "20450000000001"] }, { external })).toMatchObject({ by: "tracking_number", orderIds: ["o1"] });
  });

  it("накладна застосунку — за її номером або власним reference у clientOrder", () => {
    const own = { orderId: "o7", waybillNumber: "20450000000001", trackingNumber: "20450000000001", carrierReference: "OT-4007-1-AB12CD34" };
    expect(only({ clientOrder: null }, { shipments: [own] })).toMatchObject({ kind: "matched", by: "app_shipment", orderIds: ["o7"] });
    const unknown = { ...own, waybillNumber: null, trackingNumber: null };
    expect(only({ clientOrder: "OT-4007-1-AB12CD34" }, { shipments: [unknown] })).toMatchObject({ kind: "matched", by: "app_shipment", orderIds: ["o7"] });
    expect(only({ clientOrder: null, customerNumber: "OT-4007-1-AB12CD34, INV-1" }, { shipments: [unknown] })).toMatchObject({ kind: "matched", by: "app_shipment" });
  });

  it("номер замовлення в invoice.customerNumber зіставляється так само, як у clientOrder", () => {
    const waybills = Array.from({ length: 30 }, (_, i) => waybill(i, { clientOrder: null, customerNumber: `INV-${4000 + i}` }));
    const r = matchWaybillsToOrders({ waybills, orders: ORDERS, external: [], shipments: [] });
    expect(summarizeWaybillMatches(r)).toMatchObject({ waybills: 30, matched: 30, orders: 30, by: { order_digits: 30 } });
  });

  it("три накладні, зіставлені напевно, доводять формат; спростування сильніше", () => {
    const external = [0, 1, 2].map((i) => ({ orderId: `o${i}`, numberNorm: `2045${String(i).padStart(10, "0")}` }));
    const run = (fmt: (i: number) => string) =>
      matchWaybillsToOrders({ waybills: [0, 1, 2, 3].map((i) => waybill(i, { clientOrder: fmt(i) })), orders: ORDERS, external, shipments: [] }).get("w3");
    expect(run((i) => `${4000 + i}-1`)).toEqual({ kind: "matched", by: "order_digits", orderIds: ["o3"], warnings: [], possible: [] });
    // Напевно відомі накладні мають у тексті ІНШІ номери: числу четвертої вірити не можна.
    expect(run((i) => (i === 3 ? "4003-1" : `${4020 + i}-1`))).toEqual({ kind: "unmatched", reason: "unconfirmed_format", possible: ["o3"] });
  });

  it("чужий лічильник, у якого країна й дата підходять завжди: без номерів відстеження йому б повірили, з ними — ні", () => {
    // Лічильник відстає рівно на 5, а країни повторюються через 5 замовлень.
    const waybills = Array.from({ length: 30 }, (_, i) => waybill(i, { clientOrder: String(3995 + i) }));
    const run = (known: number[]) =>
      matchWaybillsToOrders({ waybills, orders: ORDERS, external: known.map((i) => ({ orderId: `o${i}`, numberNorm: `2045${String(i).padStart(10, "0")}` })), shipments: [] }).get("w20");
    expect(run([])).toMatchObject({ kind: "matched", orderIds: ["o15"] });
    // Одна напевно відома накладна з іншим номером у тексті — і формату вже не віримо.
    expect(run([10])).toEqual({ kind: "unmatched", reason: "unconfirmed_format", possible: ["o15"] });
    expect(run([10, 11, 12])).toEqual({ kind: "unmatched", reason: "unconfirmed_format", possible: ["o15"] });
  });

  it("підсумок: різні замовлення, замовлення з кількома накладними, кількість за ключами", () => {
    const external = [1, 2].map((i) => ({ orderId: "o1", numberNorm: `2045${String(i).padStart(10, "0")}` }));
    const r = matchWaybillsToOrders({ waybills: [waybill(1, { clientOrder: null }), waybill(2, { clientOrder: null }), waybill(3, { clientOrder: null })], orders: ORDERS, external, shipments: [] });
    expect(summarizeWaybillMatches(r)).toEqual({
      waybills: 3,
      matched: 2,
      by: { app_shipment: 0, tracking_number: 2, shopify_order_id: 0, order_name: 0, order_digits: 0 },
      unmatched: { no_identifier: 1, not_found: 0, ambiguous: 0, country_mismatch: 0, date_mismatch: 0, unconfirmed_format: 0 },
      warnings: { country: 1, date: 0 },
      orders: 1,
      ordersWithSeveral: ["o1"],
    });
  });
});

describe("допоміжні", () => {
  it("значення цілком і елементи переліку; форма значення приховує саме значення", () => {
    expect(identifierTokens(" #1001, #1002 ")).toEqual(["#1001, #1002", "#1001", "#1002"]);
    expect(identifierTokens("  ")).toEqual([]);
    expect(identifierTokens(null)).toEqual([]);
    expect(valueShape("#1234")).toBe("#9999");
    expect(valueShape("NPLV0123456789")).toBe("AAAA9999999999");
    expect(valueShape(" ОТ-12/3 ")).toBe("AA-99/9");
    expect(valueShape("a b")).toBe("A·A");
    expect(valueShape("1".repeat(30))).toBe(`${"9".repeat(24)}…`);
  });

  it("завеликі й дивні тексти не ламають розбір", () => {
    const nasty = [`${"1234,".repeat(5000)}`, "९९९९", "№4001", "4001\u00a0", "()".repeat(200), "1".repeat(400)];
    for (const clientOrder of nasty) expect(() => only({ clientOrder }, {})).not.toThrow();
    expect(only({ clientOrder: "№4001" }, {})).toMatchObject({ possible: ["o1"] });
  });
});
