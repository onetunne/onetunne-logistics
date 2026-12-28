/**
 * Висновки «Звірки з накладними Nova Post» (review-verdicts.ts): п'ять рядків завжди, правильний код і тон, речення обома
 * мовами. Дані — вигадані.
 */
import { describe, expect, it } from "vitest";
import { reviewVerdictText } from "~/components/nova-post-review";
import { DICTIONARIES, LOCALES, makeT } from "~/i18n";
import { REVIEW_SETTING_KEYS } from "~/modules/carrier-review/nova-post-review";
import { matchWaybillsToOrders, type MatchWaybill } from "~/modules/carrier-review/waybill-order-match";
import {
  carrierFailure,
  CARRIER_FAILURES,
  REVIEW_SENDER_KEYS,
  REVIEW_TERM_KEYS,
  REVIEW_VERDICT_IDS,
  REVIEW_VERDICT_RULES,
  reviewAfterApply,
  reviewVerdicts,
  type ReviewVerdictId,
} from "~/modules/carrier-review/review-verdicts";
import { goodOutcome, outcomeWith, setRow, VERDICT_CASES, type ReviewOk } from "./nova-post-review-fixture";

const ALL_CODES = REVIEW_VERDICT_IDS.flatMap((id) => Object.keys(REVIEW_VERDICT_RULES[id]).map((code) => `${id}.${code}`));
const rowOf = (o: ReviewOk, id: ReviewVerdictId) => reviewVerdicts(o).find((r) => r.id === id)!;
const codeOf = (id: ReviewVerdictId, change: (o: ReviewOk) => void) => rowOf(outcomeWith(change), id).code;

describe("reviewVerdicts", () => {
  it("always returns all five rows in the same order; a healthy account is OK everywhere", () => {
    const rows = reviewVerdicts(goodOutcome());
    expect(rows.map((r) => r.id)).toEqual(["duplicates", "tracking", "sender", "terms", "products"]);
    expect(rows.map((r) => r.tone)).toEqual(["ok", "ok", "ok", "ok", "ok"]);
    expect(rows.every((r) => r.todo === null && r.href === null)).toBe(true);
  });

  it("the examples cover every code", () => {
    expect(VERDICT_CASES.map(([id, code]) => `${id}.${code}`).sort()).toEqual([...ALL_CODES].sort());
  });

  for (const [id, code, change] of VERDICT_CASES) {
    it(`${id} → ${code}`, () => {
      const rows = reviewVerdicts(outcomeWith(change));
      expect(rows).toHaveLength(5);
      expect(rows.find((r) => r.id === id)).toMatchObject({ code, tone: (REVIEW_VERDICT_RULES[id] as Record<string, { tone: string }>)[code]!.tone });
      // Інші рядки від цієї зміни не псуються.
      for (const other of rows.filter((r) => r.id !== id)) expect(other.tone, other.id).toBe("ok");
    });
  }

  it("red is only for a second waybill and for tracking that does not work", () => {
    const problems = ALL_CODES.filter((k) => {
      const [id, code] = k.split(".") as [ReviewVerdictId, string];
      return (REVIEW_VERDICT_RULES[id] as Record<string, { tone: string }>)[code]!.tone === "problem";
    });
    expect(problems.sort()).toEqual(["duplicates.risk", "duplicates.risk_partly", "tracking.error", "tracking.no_status", "tracking.not_found", "tracking.refused"]);
  });
});

describe("duplicate protection", () => {
  it("nothing matched is never «no duplicates», whatever the reason", () => {
    const expected = {
      no_identifier: ["no_identifiers", "check_cabinet"],
      not_found: ["not_found", "check_cabinet"],
      ambiguous: ["uncertain", "check_similar"],
      unconfirmed_format: ["uncertain", "check_similar"],
      country_mismatch: ["mismatch", "check_cabinet"],
      date_mismatch: ["mismatch", "check_cabinet"],
    } as const;
    for (const [reason, [code, todo]] of Object.entries(expected)) {
      const row = rowOf(outcomeWith((o) => { o.review.orders.matched = 0; o.review.orders.unmatched[reason as keyof typeof expected] = 80; }), "duplicates");
      expect(row, reason).toMatchObject({ code, tone: "attention", todo });
    }
  });

  it("«the app will ask to check» is said only when the matcher names an order for the waybill guard", () => {
    const order = { id: "o1", orderNumber: "#4001", shopifyOrderId: "gid://shopify/Order/6100000000001", country: "GB", placedAt: "2026-11-01T10:00:00.000Z" };
    const waybill: MatchWaybill = { ref: "w", numbers: ["20450000000001"], clientOrder: "#4001", customerNumber: null, country: "GB", createdAt: "2026-11-02T10:00:00.000Z" };
    const run = (change: Partial<MatchWaybill>, orders = [order]) => {
      const match = matchWaybillsToOrders({ waybills: [{ ...waybill, ...change }], orders, external: [], shipments: [] }).get("w")!;
      if (match.kind !== "unmatched") throw new Error("unexpected match");
      const code = codeOf("duplicates", (o) => { o.review.orders.matched = 0; o.review.orders.unmatched[match.reason] = 80; });
      return { reason: match.reason, orders: match.possible.length, code };
    };
    expect(run({})).toEqual({ reason: "unconfirmed_format", orders: 1, code: "uncertain" });
    expect(run({}, [order, { ...order, id: "o2" }])).toMatchObject({ orders: 2, code: "uncertain" });
    expect(run({ country: "CA" })).toEqual({ reason: "country_mismatch", orders: 0, code: "mismatch" });
    expect(run({ createdAt: "2026-05-01T10:00:00.000Z" })).toEqual({ reason: "date_mismatch", orders: 0, code: "mismatch" });
  });

  it("a waybill for an order that still waits for one wins over a good matching rate", () => {
    const row = rowOf(outcomeWith((o) => { o.review.orders.risk = { total: 31, orders: ["#1"] }; }), "duplicates");
    expect(row).toMatchObject({ code: "risk", tone: "problem", params: { count: 31 } });
  });

  it("few waybills are matched → the list of such orders is not presented as complete", () => {
    const risk = (matched: number, older = 0) =>
      rowOf(outcomeWith((o) => { o.review.orders.matched = matched; o.review.orders.unmatched.not_found = 80 - matched; o.review.orders.older = older; o.review.orders.risk = { total: 2, orders: ["#1", "#2"] }; }), "duplicates");
    expect(risk(20)).toMatchObject({ code: "risk_partly", tone: "problem", todo: "no_second_rest", params: { count: 2, matched: 20, waybills: 80, older: 0 } });
    expect(risk(72)).toMatchObject({ code: "risk", todo: "no_second" });
    // Старші за перше замовлення накладні переліку не скорочують: пари для них і не може бути.
    expect(risk(20, 60)).toMatchObject({ code: "risk" });
  });

  it("90 % matched is OK (a few waybills are not from the store), less is not", () => {
    const matched = (n: number) => codeOf("duplicates", (o) => { o.review.orders.matched = n; o.review.orders.unmatched.not_found = 80 - n; });
    expect(matched(72)).toBe("ok");
    expect(matched(71)).toBe("partly");
  });

  it("waybills older than the app's first order cannot match: they are named, but do not spoil the rate", () => {
    const withOlder = (matched: number, older: number) =>
      rowOf(outcomeWith((o) => { o.review.orders.matched = matched; o.review.orders.unmatched.not_found = 80 - matched; o.review.orders.older = older; }), "duplicates");
    expect(withOlder(38, 40)).toMatchObject({ code: "ok", params: { matched: 38, waybills: 40, older: 40 } });
    expect(withOlder(30, 40)).toMatchObject({ code: "partly", params: { matched: 30, waybills: 40, older: 40, rest: 10 } });
    // Жодної зі свіжих накладних не зіставлено — це не «все старе».
    expect(withOlder(0, 79)).toMatchObject({ code: "not_found", tone: "attention" });
    const t = makeT("uk");
    expect(reviewVerdictText(t, "uk", withOlder(38, 40))).toBe(
      "Працює: із замовленнями зіставлено 38 з 40 накладних (ще 40 старших за перше замовлення в застосунку); жодному з цих замовлень застосунок не запропонує другої накладної.",
    );
    // Без дати першого замовлення (поля older немає) — жодних припущень.
    expect(rowOf(outcomeWith((o) => { o.review.orders.matched = 38; delete o.review.orders.older; }), "duplicates")).toMatchObject({ code: "partly", params: { waybills: 80 } });
  });

  it("«still reading» only while reading is queued and can explain the gap", () => {
    const reading = (matched: number, notRead: number, queued: number) =>
      codeOf("duplicates", (o) => {
        o.review.orders.matched = matched;
        o.review.orders.unmatched.no_identifier = 80 - matched;
        Object.assign(o.review.orders.shopify, { notRead, queued });
      });
    expect(reading(40, 30, 30)).toBe("reading");
    // Shopify не віддає давні замовлення (у чергу нічого не поставлено) — це не «ще читаємо».
    expect(reading(0, 60, 0)).toBe("no_identifiers");
    expect(reading(40, 60, 0)).toBe("partly");
    // Два непрочитані замовлення не пояснюють 80 незіставлених накладних.
    expect(reading(0, 2, 2)).toBe("no_identifiers");
  });

  it("the order number is «different» only when no length is shared", () => {
    const shapes = (theirs: string, ours: string) =>
      codeOf("duplicates", (o) => {
        o.review.orders.matched = 0;
        o.review.orders.unmatched.not_found = 80;
        o.review.orders.shapes.clientOrder = [{ value: theirs, n: 80 }];
        o.review.orders.shapes.order = [{ value: ours, n: 120 }];
      });
    expect(shapes("#9999", "#9999")).toBe("not_found");
    expect(shapes("9999-9", "#9999")).toBe("not_found");
    expect(shapes("9999999999999", "#9999")).toBe("formats_differ");
  });
});

describe("tracking", () => {
  it("all answers are document statuses only → not «works»; new parcels among moving ones are fine", () => {
    expect(codeOf("tracking", (o) => Object.assign(o.tracking, { returned: 3, requested: 3, documentOnly: 3 }))).toBe("document_only");
    expect(codeOf("tracking", (o) => Object.assign(o.tracking, { documentOnly: 15 }))).toBe("ok");
  });

  it("a waybill with an unknown status is found, but it is not «the status is shown»", () => {
    const withUnknown = (unknown: number, more: object = {}) =>
      rowOf(outcomeWith((o) => void Object.assign(o.tracking, { statuses: [{ value: "in_transit", n: 20 - unknown }, { value: "unknown", n: unknown }].filter((s) => s.n > 0) }, more)), "tracking");
    expect(withUnknown(20)).toMatchObject({ code: "no_status", tone: "problem", params: { returned: 20, requested: 20 } });
    expect(withUnknown(5)).toMatchObject({ code: "partly", params: { known: 15, requested: 20 } });
    expect(withUnknown(1)).toMatchObject({ code: "ok", params: { known: 19, requested: 20 } });
    // Решта — лише стан документа: невідомі не роблять із цього «видно рух».
    expect(withUnknown(5, { documentOnly: 15 })).toMatchObject({ code: "document_only", params: { known: 15 } });
  });

  it("the reason of a failure: by HTTP status, otherwise by the kind of the error", () => {
    expect(carrierFailure(401, "")).toBe("refused");
    expect(carrierFailure(null, "auth: Nova Post: JWT rejected")).toBe("refused");
    expect(carrierFailure(429, "Too many requests")).toBe("limit");
    expect(carrierFailure(503, "")).toBe("unavailable");
    expect(carrierFailure(null, "unavailable: Nova Post unreachable: timeout")).toBe("unavailable");
    expect(carrierFailure(null, "error")).toBe("unavailable");
    expect(carrierFailure(422, "The limit field must not be greater than 100.")).toBe("rejected");
    expect(carrierFailure(null, "rejected: bad request")).toBe("rejected");
  });
});

describe("sender and terms", () => {
  it("both tables together show every compared setting", () => {
    expect([...REVIEW_SENDER_KEYS, ...REVIEW_TERM_KEYS].sort()).toEqual([...REVIEW_SETTING_KEYS].sort());
  });

  it("our value is used in a part of the waybills → fine", () => {
    expect(codeOf("sender", (o) => { setRow(o, "senderTin", "mixed"); setRow(o, "senderDivision", "mixed"); })).toBe("ok");
  });

  it("terms of another app are history; a missing contract matters only when we pay", () => {
    expect(rowOf(outcomeWith((o) => { setRow(o, "incoterm", "differs", { theirs: [{ value: "DAP", n: 80 }] }); }), "terms")).toMatchObject({ code: "history", tone: "neutral", todo: null });
    expect(codeOf("terms", (o) => { setRow(o, "payerContract", "no_data", { oursFilled: false }); setRow(o, "payerType", "match", { ours: "Recipient" }); })).toBe("ok");
  });
});

describe("after the owner's action (no new request to Nova Post)", () => {
  const change = VERDICT_CASES.find(([id, code]) => id === "products" && code === "fillable")![2];

  it("filled fields are no longer missing and the plan is empty", () => {
    const { review } = outcomeWith(change);
    const after = reviewAfterApply(review, { plan: true, sender: [] });
    expect(after.plan).toEqual([]);
    expect(after.products.missing).toEqual({ hsCode: 4, countryOfOrigin: 0, customsDescription: 2, customsDescriptionLocal: 30, material: 0, weightGrams: 0 });
    expect(rowOf({ ...outcomeWith(change), review: after }, "products")).toMatchObject({ code: "missing", params: { list: "hsCode:4,customsDescription:2" } });
    // Без дії нічого не змінюється.
    expect(reviewAfterApply(review, { plan: false, sender: [] })).toEqual(review);
  });

  it("a name taken from the waybills is the same as in them", () => {
    const o = outcomeWith(VERDICT_CASES.find(([id, code]) => id === "sender" && code === "company")![2]);
    const after = reviewAfterApply(o.review, { plan: false, sender: ["senderCompany"] });
    expect(after.settings.find((r) => r.key === "senderCompany")).toMatchObject({ verdict: "match", oursFilled: true, theirs: [{ value: "same", n: 80 }], shown: undefined });
    expect(rowOf({ ...o, review: after }, "sender").code).toBe("ok");
  });
});

describe("texts", () => {
  for (const locale of LOCALES) {
    it(`every verdict is a finished sentence in ${locale}`, () => {
      const t = makeT(locale);
      for (const [id, code, change] of VERDICT_CASES) {
        const row = rowOf(outcomeWith(change), id);
        const text = reviewVerdictText(t, locale, row);
        expect(text, `${id}.${code}`).toMatch(/\.$/);
        expect(text, `${id}.${code}`).not.toMatch(/npReview|[{}]|undefined|NaN|settings\./);
        if (row.todo) expect(t(`npReview.todo.${row.todo}`), `${id}.${code}`).not.toMatch(/npReview|[{}]/);
      }
    });
  }

  it("numbers and names are in the sentence", () => {
    const uk = (id: ReviewVerdictId, code: string) =>
      reviewVerdictText(makeT("uk"), "uk", rowOf(outcomeWith(VERDICT_CASES.find((c) => c[0] === id && c[1] === code)![2]), id)).replace(/\u00a0/g, " ");
    expect(uk("duplicates", "ok")).toBe("Працює: із замовленнями зіставлено 80 з 80 накладних; жодному з цих замовлень застосунок не запропонує другої накладної.");
    expect(uk("duplicates", "risk")).toBe("2 замовлення вже мають накладну в кабінеті Nova Post, а в застосунку її ще немає.");
    expect(uk("duplicates", "risk_partly")).toBe(
      "2 замовлення вже мають накладну в кабінеті Nova Post, а в застосунку її ще немає; таких може бути більше — із замовленнями зіставлено лише 20 з 80 накладних.",
    );
    expect(uk("duplicates", "partly")).toBe("Працює частково: із замовленнями зіставлено 60 з 80 накладних; для решти (20) замовлення не знайдено.");
    expect(uk("duplicates", "not_found")).toBe("Поки не працює для накладних кабінету: із замовленнями зіставлено 0 з 80 — замовлень із такими номерами в застосунку немає.");
    expect(uk("duplicates", "uncertain")).toBe(
      "Працює з перевіркою: напевно зіставлено 0 з 80 накладних — номери лише схожі на номери замовлень, тож для таких замовлень застосунок спершу попросить перевірити накладну.",
    );
    expect(uk("duplicates", "mismatch")).toBe("Поки не працює для накладних кабінету: із замовленнями зіставлено 0 з 80 — номери такі, як у замовлень, але країна або дата інша.");
    expect(uk("duplicates", "older")).toBe("Накладні кабінету (80) старші за перше замовлення в застосунку (20.10.2026) — порівнювати ще нічого.");
    expect(uk("tracking", "ok")).toBe("Працює: Nova Post показує стан 20 з 20 найновіших накладних.");
    expect(uk("tracking", "not_found")).toBe("Не працює: Nova Post знаходить 0 з 20 найновіших накладних, руху посилок не видно.");
    expect(uk("tracking", "no_status")).toBe("Не працює: Nova Post знаходить 20 з 20 найновіших накладних, але зрозумілого стану посилок не показує.");
    expect(uk("tracking", "document_only")).toBe("Працює частково: Nova Post показує стан документів (20 з 20 найновіших накладних), але не рух посилок.");
    expect(uk("tracking", "partly")).toBe("Працює частково: Nova Post показує стан лише 17 з 20 найновіших накладних.");
    expect(uk("tracking", "error")).toBe("Перевірка не вдалася: Nova Post тимчасово не відповідає.");
    expect(uk("sender", "differs")).toBe("У накладних кабінету інші дані: ЄДРПОУ / ІПН, відділення.");
    expect(uk("terms", "history")).toBe(
      "Нові накладні підуть за вашими налаштуваннями: DDP — мита й податки сплачує відправник (де Nova Post дозволяє відправнику платити мито; інакше платить одержувач). У накладних кабінету було інакше (умови поставки, хто оплачує доставку) — це не помилка.",
    );
    expect(uk("products", "fillable")).toBe("З накладних можна заповнити 3 порожні поля у 2 варіантах товарів.");
    expect(uk("products", "missing")).toBe("У товарах бракує даних для накладних (варіантів): HS-код — 12, матеріал — 3, вага — 5.");
  });

  it("no unused verdict texts; nobody is asked to send a screenshot", () => {
    const codes = new Set(ALL_CODES.map((k) => `npReview.status.${k}`));
    const todos = new Set(REVIEW_VERDICT_IDS.flatMap((id) => Object.values(REVIEW_VERDICT_RULES[id]).flatMap((r) => ("todo" in r ? [`npReview.todo.${r.todo}`] : []))));
    const keys = Object.keys(DICTIONARIES.uk).filter((k) => k.startsWith("npReview."));
    expect(keys.filter((k) => k.startsWith("npReview.status.")).sort()).toEqual([...codes].sort());
    expect(keys.filter((k) => k.startsWith("npReview.todo.")).sort()).toEqual([...todos].sort());
    expect(keys.filter((k) => k.startsWith("npReview.failure.")).sort()).toEqual(CARRIER_FAILURES.map((r) => `npReview.failure.${r}`).sort());
    for (const locale of LOCALES) for (const k of keys) expect(DICTIONARIES[locale][k], k).not.toMatch(/розробник|знімок|screenshot|developer/i);
  });
});
