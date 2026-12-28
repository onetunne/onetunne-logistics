/**
 * «Звірка з накладними Nova Post» — серверний рендер блоку (uk / en): збережений результат видно без жодної дії, усі п'ять
 * висновків — одразу, таблиці — у згорнутих «Подробицях»; невдала спроба не ховає попереднього результату; усі тексти
 * перекладено (без ключів і незаповнених {параметрів}); приховані налаштування — лише «збігається / інше».
 * Дані — вигадані.
 */
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { NovaPostReviewSection, reviewVerdictText, type NovaPostReviewActionData } from "~/components/nova-post-review";
import { makeT, type Locale } from "~/i18n";
import { readListedShipment } from "~/integrations/carriers/nova-post/shipment-list";
import { analyzeNovaPostWaybills, REVIEW_LIST_LIMIT, REVIEW_ORDERS_LIMIT } from "~/modules/carrier-review/nova-post-review";
import type { WaybillReviewOutcome } from "~/modules/carrier-review/nova-post-review.server";
import type { SavedWaybillReview } from "~/modules/carrier-review/review-state.server";
import { reviewVerdicts, type ReviewVerdictId } from "~/modules/carrier-review/review-verdicts";
import { waybillRef, type WaybillMatch } from "~/modules/carrier-review/waybill-order-match";
import { goodOutcome, outcomeWith, VERDICT_CASES, type ReviewOk } from "./nova-post-review-fixture";

const LOCALES = ["uk", "en"] as const;
const FAILED: Extract<WaybillReviewOutcome, { reason: "fetch_failed" }> = { ok: false, reason: "fetch_failed", status: 503, error: "unavailable: Nova Post service unavailable" };

interface Props {
  editable?: boolean;
  saved?: SavedWaybillReview | null;
  review?: NovaPostReviewActionData;
  apply?: NovaPostReviewActionData;
  sender?: NovaPostReviewActionData;
}

async function render(locale: Locale, { editable = true, saved = null, review, apply, sender }: Props): Promise<string> {
  const state = (result: NovaPostReviewActionData) => ({ result, pending: false });
  const Component = () => h(NovaPostReviewSection, { editable, saved, review: state(review), apply: state(apply), sender: state(sender) });
  const routes = [
    {
      id: "root",
      path: "/",
      loader: () => ({ locale }),
      Component: Outlet,
      children: [{ id: "routes/demo-layout", path: "demo", loader: () => ({ basePath: "/demo", actor: { permissions: [] } }), Component: Outlet, children: [{ id: "page", path: "x", Component }] }],
    },
  ];
  const handler = createStaticHandler(routes as never);
  const context = await handler.query(new Request("http://localhost/demo/x"));
  if (context instanceof Response) throw new Error("unexpected response");
  return renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context }));
}

const last = (outcome: ReviewOk): SavedWaybillReview => ({ last: outcome, failure: null });
const caseOf = (id: ReviewVerdictId, code: string) => outcomeWith(VERDICT_CASES.find((c) => c[0] === id && c[1] === code)![2]);
const rowsOf = (html: string) => [...html.matchAll(/data-review-row="(\w+)" data-tone="(\w+)" data-code="(\w+)"/g)].map((m) => ({ id: m[1], tone: m[2], code: m[3] }));
/** Те, що видно без натискання: усе, крім згорнутих «Подробиць». */
const visible = (html: string) => html.replace(/<details[\s\S]*?<\/details>/g, "");
/** Нерозривні пробіли (число тримається свого підпису) у порівняннях — як звичайні. */
const plain = (s: string) => s.replace(/\u00a0/g, " ");
const escape = (s: string) => plain(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
/** Текст сторінки без службової розмітки React («<!-- -->» між частинами речення). */
const text = (html: string) => plain(html.replace(/<!-- -->/g, ""));

function expectCleanTexts(html: string): void {
  expect(html).not.toMatch(/npReview\.|settings\.(?:customs|novaPost)\.|tracking\.status\.|error\.generic/);
  expect(html).not.toMatch(/\{[a-zA-Z]+[,}]/);
  expect(html).not.toMatch(/undefined|NaN|\[object/);
  // Власник не має нічого пересилати розробнику: застосунок діє сам або каже, що зробити.
  expect(html).not.toMatch(/розробник|знімок|screenshot|developer/i);
}

describe("saved result without any action", () => {
  for (const locale of LOCALES) {
    it(`all five verdicts are visible at once, tables are collapsed (${locale})`, async () => {
      const outcome = goodOutcome();
      const html = text(await render(locale, { saved: last(outcome) }));
      expectCleanTexts(html);
      expect(rowsOf(html)).toEqual(["duplicates", "tracking", "sender", "terms", "products"].map((id) => ({ id, tone: "ok", code: "ok" })));
      const shown = visible(html);
      for (const row of reviewVerdicts(outcome)) expect(shown).toContain(escape(reviewVerdictText(makeT(locale), locale, row)));
      // Коли звіряли (час за Києвом), скільки накладних і що це робиться само.
      expect(shown).toContain(
        locale === "uk"
          ? "Остання звірка: 28.12.2026, 14:05 · 80 міжнародних накладних · запускається автоматично щодня"
          : "Last check: 28/12/2026, 14:05 · 80 international waybills · runs automatically every day",
      );
      expect(shown).toContain('value="reviewNovaPost"');
      // Без потреби щось робити — ні порад, ні форм, ні таблиць поза «Подробицями».
      expect(shown).not.toContain("<table");
      expect(shown).not.toContain('value="applyNovaPostReview"');
      expect(shown).not.toContain('value="applyNovaPostSender"');
      expect(html.match(/<details/g)).toHaveLength(5);
      expect(html).not.toMatch(/<details[^>]* open/);
    });

    it(`every verdict code is rendered as text (${locale})`, async () => {
      for (const [id, code] of VERDICT_CASES) {
        const outcome = caseOf(id, code);
        const html = text(await render(locale, { saved: last(outcome) }));
        expectCleanTexts(html);
        const row = reviewVerdicts(outcome).find((r) => r.id === id)!;
        expect(rowsOf(html).find((r) => r.id === id), `${id}.${code}`).toEqual({ id, tone: row.tone, code });
        const shown = visible(html);
        expect(shown, `${id}.${code}`).toContain(escape(reviewVerdictText(makeT(locale), locale, row)));
        if (row.todo) expect(shown, `${id}.${code}`).toContain(escape(makeT(locale)(`npReview.todo.${row.todo}`)));
        if (row.href) expect(shown, `${id}.${code}`).toContain(`href="/demo/${escape(row.href)}"`);
      }
    });
  }

  it("the details keep everything the page showed before", async () => {
    const html = text(await render("uk", { saved: last(goodOutcome()) }));
    for (const part of [
      // Захист від дублів
      "92 — усі в кабінеті", "80 — міжнародні з України", "7 — інші", "5 — видалені", "21.10.2026 – 27.12.2026",
      "62 — за номером відстеження у Shopify", "3 — накладні, створені застосунком", "120 — усього", "95 — виконано в Shopify", "90 — з номером відстеження", "5 — без номера відстеження",
      "оформлено 20.10.2026 – 27.12.2026", "номер замовлення в накладних: 9999 (70)", "замовлення в застосунку: #9999 (120)",
      // Відстеження
      "20 з 20 найновіших", "список накладних кабінету (номери з 14 цифр) — видно рух посилки; востаннє 28.12.2026, 08:00", "Що відповів кожен спосіб (28.12.2026, 08:00)",
      "20 з 20 (HTTP 200)", "0 з 20 — цих накладних не знає (HTTP 404)", "У дорозі (60), Доставлено (20)", "перевірено й прийнято (70)", "99999999999999 (20)",
      // Дані відправника й умови
      "72/17", "72/17 (80)", "Збігається", "збігається (80)", "заповнено", "DDP — мита й податки сплачує відправник (80)", "Німеччина (50)", "Parcel (80)", "за договором (78)", "основна послуга «Parcel» — ",
      // Товари
      "8714999000 (95)", "Plastic (60), Steel (35)", "Пластик (60)", "ONE TUNNE (95)", "95; зіставлено з товарами застосунку: 90", "79; знайдено в накладних: 12",
      "440 × 140 × 70", "Коробка M", "немає такої", "порівняно варіантів — 10", "не заповнюємо автоматично",
    ]) expect(html, part).toContain(part);
    // Нульові лічильники й порожні рядки не показуються.
    for (const part of ["номери ще не прочитано", "за назвою замовлення", "лише стан документа, без руху", "Чому замовлення не знайдено", "Останні 4 цифри", "Коди статусів, невідомі"]) expect(html, part).not.toContain(part);
  });

  it("the adapter does not report its methods → nothing is claimed about them", async () => {
    const html = text(await render("uk", { saved: last(outcomeWith((o) => void (o.tracking.methods = null))) }));
    expect(html).not.toContain("Спосіб, який працює");
    expect(html).not.toContain("Що відповів кожен спосіб");
  });
});

describe("a bad result", () => {
  for (const locale of LOCALES) {
    it(`nothing matched and tracking finds nothing (${locale}): the reason and what to do are visible at once`, async () => {
      const outcome = caseOf("duplicates", "not_found");
      outcome.tracking = caseOf("tracking", "not_found").tracking;
      const html = text(await render(locale, { saved: last(outcome) }));
      expectCleanTexts(html);
      expect(rowsOf(html).slice(0, 2)).toEqual([
        { id: "duplicates", tone: "attention", code: "not_found" },
        { id: "tracking", tone: "problem", code: "not_found" },
      ]);
      const shown = visible(html);
      // Немає зіставлень → попередження, а не «дублів немає».
      expect(shown).toContain(locale === "uk" ? "зіставлено 0 з 80" : "0 of 80 matched to orders");
      expect(shown).not.toContain(locale === "uk" ? "не запропонує другої накладної" : "will not offer a second waybill");
      expect(shown).toContain(locale === "uk" ? "«Додати накладну, створену поза застосунком»" : "“Add a waybill created outside the app”");
      expect(shown).toContain(locale === "uk" ? "Застосунок щодня сам пробує всі способи" : "The app tries all tracking methods by itself every day");
      // Подробиці: кожен спосіб — статус, скільки знайдено й причина словами; останні цифри незіставлених накладних.
      for (const part of locale === "uk"
        ? ["повне відстеження", "0 з 20 — не приймає номери такого вигляду (HTTP 422)", "0 з 20 — тимчасово не відповідає (без відповіді)", "накладні не належать цьому ключу API (HTTP 400)", "порожня відповідь (HTTP 200)", "поки жоден", "0001, 0002"]
        : ["full tracking", "0 of 20 — does not accept numbers like these (HTTP 422)", "0 of 20 — temporarily not responding (no response)", "the waybills do not belong to this API key (HTTP 400)", "empty answer (HTTP 200)", "none so far", "0001, 0002"])
        expect(html, part).toContain(part);
    });
  }

  it("a second waybill: the orders are links, the rest is counted", async () => {
    const outcome = goodOutcome();
    outcome.review.orders.risk = { total: 3, orders: ["#1042", "#1045"] };
    outcome.review.orders.several = ["#1001"];
    outcome.review.orders.warnings.country = 1;
    const html = text(await render("uk", { saved: last(outcome) }));
    expect(html).toContain("1 — країна в накладній інша, ніж у замовленні");
    const shown = visible(html);
    expect(shown).toContain("3 замовлення вже мають накладну");
    expect(shown).toContain("Без вашого дозволу другої накладної для них застосунок не створить.");
    expect(shown).toContain('<a href="/demo/orders?q=%231042" data-discover="true">#1042</a>');
    expect(shown).toContain("і ще 1");
    expect(shown).toContain('<a href="/demo/orders?q=%231001" data-discover="true">#1001</a>');
  });

  it("a list that the check has cut is never presented as complete", async () => {
    const outcome = goodOutcome();
    const o = outcome.review.orders;
    o.several = Array.from({ length: REVIEW_ORDERS_LIMIT }, (_, i) => `#${1100 + i}`);
    o.matched = 20;
    o.unmatched.not_found = 60;
    o.unmatchedTails = Array.from({ length: 20 }, (_, i) => String(3000 + i));
    outcome.review.countries = Array.from({ length: REVIEW_LIST_LIMIT }, (_, i) => ({ value: ["GB", "US", "DE", "AT", "SE", "CA", "CZ", "FR", "NL", "RO", "PL", "EE"][i]!, n: 20 - i }));
    const cut = text(await render("uk", { saved: last(outcome) }));
    expect(cut).toContain("#1129</a></span> (показано перші 30)");
    expect(cut).toContain("3018, 3019 і ще 40");
    expect(cut).toContain("Естонія (9), …");
    // Повні переліки — без цих позначок.
    const full = goodOutcome();
    full.review.orders.several = ["#1001"];
    full.review.orders.unmatched.not_found = full.review.orders.waybills - (full.review.orders.matched = 78);
    full.review.orders.unmatchedTails = ["0001", "0002"];
    const whole = text(await render("uk", { saved: last(full) }));
    expect(whole).toContain("0001, 0002");
    for (const mark of ["показано перші", "і ще", ", …"]) expect(whole, mark).not.toContain(mark);
  });

  it("codes the app does not know are shown with a word, not alone; hidden settings — in words too", async () => {
    const outcome = caseOf("sender", "differs");
    outcome.review.statuses = [{ value: "SomethingNew", n: 3 }];
    outcome.review.payments.status = [{ value: "Holded", n: 1 }];
    outcome.tracking.undocumented = ["4242"];
    outcome.tracking.methods = { working: [], attempts: [{ source: "full", format: "ua", requested: 20, found: 0, status: 418, reason: "unknown_outcome" }], attemptsAt: "2026-12-28T06:00:00.000Z" };
    const html = text(await render("uk", { saved: last(outcome) }));
    expectCleanTexts(html);
    expect(html).toContain("інше (SomethingNew) (3)");
    expect(html).toContain("інше (Holded) (1)");
    expect(html).toContain("4242");
    expect(html).toContain("інше (unknown_outcome) (HTTP 418)");
    // Email відправника інший: саме значення не показано, а код порівняння (same / different) — словом.
    expect(html).toContain("інше (80)");
    expect(html).not.toMatch(/\b(?:same|different) \(\d/);
  });
});

describe("attempts", () => {
  for (const locale of LOCALES) {
    it(`a failed attempt is above the last good result, which stays (${locale})`, async () => {
      const saved: SavedWaybillReview = { last: goodOutcome(), failure: { at: "2026-12-28T15:30:00.000Z", status: 503, error: "unavailable: Nova Post service unavailable" } };
      for (const review of [undefined, { ok: false, error: "npReview.fetchFailedShort", waybillReview: FAILED } as NovaPostReviewActionData]) {
        const html = text(await render(locale, { saved, review }));
        expectCleanTexts(html);
        expect(html).toContain(locale === "uk" ? "Звірка 28.12.2026, 17:30 не вдалася" : "The check on 28/12/2026, 17:30 failed");
        expect(html).toContain(locale === "uk" ? "Nova Post тимчасово не відповідає." : "Nova Post is temporarily not responding.");
        expect(html).toContain("HTTP 503 — unavailable: Nova Post service unavailable");
        expect(html).toContain(locale === "uk" ? "Нижче — результат попередньої звірки." : "Below is the result of the previous check.");
        expect(rowsOf(html)).toHaveLength(5);
        expect(html.indexOf("ot-banner--warning")).toBeLessThan(html.indexOf("data-review-row"));
      }
    });
  }

  it("a fresh good result replaces the saved one and its failure", async () => {
    const old = caseOf("tracking", "not_found");
    const html = text(
      await render("uk", {
        saved: { last: old, failure: { at: "2026-12-28T10:00:00.000Z", status: 500, error: "unavailable: x" } },
        review: { ok: true, message: "npReview.done", waybillReview: goodOutcome() } as NovaPostReviewActionData,
      }),
    );
    expect(html).toContain("Звірку виконано — результат нижче.");
    expect(html).not.toContain("не вдалася");
    expect(rowsOf(html).every((r) => r.tone === "ok")).toBe(true);
  });

  it("the first attempt failed: the reason and the advice, no empty result", async () => {
    const html = text(await render("uk", { saved: { last: null, failure: { at: "2026-12-28T15:30:00.000Z", status: 401, error: "auth: JWT rejected" } } }));
    expectCleanTexts(html);
    // «Звірки ще не було» поруч із невдалою спробою було б неправдою.
    expect(html).toContain("Вдалої звірки ще не було.");
    expect(html).not.toContain("Звірки ще не було.");
    expect(html).toContain("Nova Post не прийняв ключ API.");
    expect(html).toContain("NOVA_POSHTA_API_KEY");
    expect(html).not.toContain("Нижче — результат попередньої звірки.");
    expect(rowsOf(html)).toEqual([]);
  });

  it("nothing saved yet: when it will run and how to start it now", async () => {
    for (const locale of LOCALES) {
      const html = text(await render(locale, {}));
      expectCleanTexts(html);
      expect(html).toContain(locale === "uk" ? "Звірки ще не було." : "No check yet.");
      expect(html).toContain('value="reviewNovaPost"');
      expect(rowsOf(html)).toEqual([]);
    }
  });

  it("no key (or the demo), an unexpected error: said, not swallowed", async () => {
    const noKey = text(await render("uk", { review: { ok: false, error: "npReview.notConfigured", waybillReview: { ok: false, reason: "not_configured" } } as NovaPostReviewActionData }));
    expect(noKey).toContain("ключ Nova Post не задано");
    expect(noKey).not.toContain("не вдалася");
    const error = text(await render("uk", { saved: last(goodOutcome()), review: { ok: false, error: "error.forbidden" } as NovaPostReviewActionData }));
    expect(error).toContain("ot-banner--critical");
    expect(rowsOf(error)).toHaveLength(5);
  });
});

describe("the owner's two actions", () => {
  const withPlan = () => caseOf("products", "fillable");
  const withName = () => caseOf("sender", "company");

  it("both forms are outside the collapsed details and send the same data as before", async () => {
    const outcome = withPlan();
    outcome.review.settings = withName().review.settings;
    const shown = visible(text(await render("uk", { saved: last(outcome) })));
    expect(shown).toContain('name="intent" value="applyNovaPostReview"');
    expect(shown).toContain(`name="plan" value="${escape(JSON.stringify(outcome.review.plan))}"`);
    expect(shown).toContain("Заповнити порожні поля (2)");
    expect(shown).toContain('name="intent" value="applyNovaPostSender"');
    expect(shown).toContain('name="value_senderCompany" value="ФОП Кабінет Тест"');
    expect(shown).toMatch(/<input[^>]*name="apply_senderCompany"[^>]*checked=""/);
    // Поле з кількома різними значеннями не пропонується.
    expect(shown).not.toContain("apply_senderName");
  });

  it("after filling: the result is in the products row, the plan is gone, the verdict says what is left", async () => {
    const transfer = { ok: true, changed: [], unchanged: [], materialsCreated: [], materialsUpdated: [], productsUpdated: 2, productsUnchanged: 0, ordersRevalidated: 1, ignoredFields: [] };
    const html = text(
      await render("uk", { saved: last(withPlan()), apply: { ok: true, message: "settingsTabs.transfer.done", transfer, reviewApplied: { applied: true, rows: 2 } } as unknown as NovaPostReviewActionData }),
    );
    expect(html).not.toContain('value="applyNovaPostReview"');
    expect(rowsOf(html).at(-1)).toEqual({ id: "products", tone: "attention", code: "missing" });
    expect(html.indexOf("ot-banner--success")).toBeGreaterThan(html.indexOf('data-review-row="products"'));
    const nothing = text(await render("uk", { saved: last(withPlan()), apply: { ok: true, message: "npReview.apply.nothing", reviewApplied: { applied: false, rows: 0 } } as NovaPostReviewActionData }));
    expect(nothing).toContain("Усе вже заповнено — нічого не змінено.");
    expect(nothing).not.toContain('value="applyNovaPostReview"');
  });

  it("after a refused filling the plan stays", async () => {
    const html = text(await render("uk", { saved: last(withPlan()), apply: { ok: false, error: "npReview.apply.invalid" } as NovaPostReviewActionData }));
    expectCleanTexts(html);
    expect(html).toContain("План заповнення пошкоджено.");
    expect(html).toContain('value="applyNovaPostReview"');
  });

  it("after taking the name: saved, the row is OK and offers nothing more", async () => {
    const html = text(await render("uk", { saved: last(withName()), sender: { ok: true, message: "npReview.sender.done", senderApplied: { changed: ["senderCompany"] } } as NovaPostReviewActionData }));
    expect(html).toContain("Збережено в «Дані відправника»: Назва відправника.");
    expect(html).not.toContain('value="applyNovaPostSender"');
    expect(rowsOf(html)[2]).toEqual({ id: "sender", tone: "ok", code: "ok" });
    const refused = text(await render("uk", { saved: last(withName()), sender: { ok: false, error: "npReview.sender.error.nothing_selected" } as NovaPostReviewActionData }));
    expect(refused).toContain("Не вибрано жодного поля.");
    expect(refused).toContain('value="applyNovaPostSender"');
  });

  it("read-only view: the verdicts without buttons and forms", async () => {
    const outcome = withPlan();
    outcome.review.settings = withName().review.settings;
    const html = text(await render("uk", { saved: last(outcome), editable: false }));
    expect(rowsOf(html)).toHaveLength(5);
    expect(html).not.toContain("<form");
    expect(html).not.toContain('name="intent"');
  });
});

describe("hidden values (through the real analysis)", () => {
  const SECRET = { phone: "+380500000777", contract: "CN-SECRET-42", tin: "3141592653", theirContract: "ДОГ-555444", thirdParty: "TP-777888", email: "owner.secret@example.invalid", typed: "Qwerty Clientovych" };

  function realOutcome(): ReviewOk {
    const shipment = (i: number, over: Record<string, unknown> = {}) =>
      readListedShipment({
        id: `u${i}`,
        number: `2045000000000${i}`,
        status: "Accepted",
        createdAt: `2026-12-1${i}T10:00:00Z`,
        clientOrder: SECRET.typed,
        payerType: "Sender",
        payerContractNumber: SECRET.theirContract,
        sender: { countryCode: "UA", divisionId: "d1", companyTin: "2222233333", companyName: "ФОП Кабінет Тест", name: "Контакт Кабінет", phone: "+380670000111", email: SECRET.email },
        recipient: { countryCode: "DE" },
        parcels: [{ length: 300, width: 200, height: 100, actual_weight: 450 }],
        services: [{ service_type: "MainService", service_name: "Parcel" }],
        invoice: { type: "Invoice", incoterm: "DAP", exportReason: "Selling", items: [{ customerId: "SKU-A", nameEng: "Rear fender", materialEng: "Plastic", madeInCountryCode: "UA", amount: 1 }] },
        ...over,
      })!;
    const shipments = [shipment(1), shipment(2), shipment(3, { payerType: "ThirdPerson", payerContractNumber: SECRET.thirdParty })];
    const matches = new Map<string, WaybillMatch>(shipments.map((s, i) => [waybillRef(s, i), { kind: "unmatched", reason: "not_found", possible: [] }]));
    const good = goodOutcome();
    const review = analyzeNovaPostWaybills({
      shipments,
      settings: {
        incoterm: "DDP",
        exportReason: "Selling",
        invoiceType: "Invoice",
        payerType: "Sender",
        payerContractNumber: SECRET.contract,
        senderDivision: { id: "d1", number: "72/17" },
        shipper: { companyTin: SECRET.tin, companyName: "ФОП Застосунок Тест", contactName: "Контакт Застосунок", phone: SECRET.phone, email: "" },
      },
      variants: [],
      orders: [],
      matches,
      shopify: good.review.orders.shopify,
      shapes: { shopifyTracking: [], order: [{ value: "#9999", n: 3 }] },
      firstOrderAt: "2026-10-20T08:00:00.000Z",
      boxes: [],
    });
    return { ...good, review };
  }

  for (const locale of LOCALES) {
    it(`contracts, tax ids, phones, emails and typed names are never on the page; names of the sender are (${locale})`, async () => {
      const html = text(await render(locale, { saved: last(realOutcome()) }));
      expectCleanTexts(html);
      for (const [name, value] of Object.entries(SECRET)) expect(html, name).not.toContain(value);
      for (const digits of ["2222233333", "380670000111", "20450000000001"]) expect(html).not.toContain(digits);
      // Власник бачить різницю: останні символи прихованих значень і повні назви.
      for (const part of ["••••2653", "••••3333", "••••5444", "ФОП Кабінет Тест", "ФОП Застосунок Тест", "Контакт Кабінет"]) expect(html, part).toContain(part);
      expect(rowsOf(html).slice(2, 4)).toEqual([
        { id: "sender", tone: "attention", code: "differs" },
        { id: "terms", tone: "attention", code: "contract_differs" },
      ]);
    });
  }
});
