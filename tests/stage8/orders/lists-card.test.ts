/**
 * Етап 8 (S8-2A): розділ «Замовлення» бота — меню, списки (нові за 24 год, чекають накладної, за країною, проблемні за
 * категоріями), пошук за номером, картка й товари (docs/stage8-design.md §5.6, §8.1). Через справжнє ядро й симулятор
 * (PGlite; PostgreSQL — з TEST_DATABASE_URL). Перевіряє: 10 рядків на сторінку + «‹ ›», межі кнопок каналу, БЕЗ
 * персональних даних у списках і картці, номер накладної за політикою (on_request — повністю, off — «•••1234»),
 * кнопки картки за дозволами («📄 Документи» — на кожній картці, E5), працівник без problems.view (робочий режим), журнал
 * (o.<дієслово>, ціль — замовлення); «Нові» — без скасованих, імпорту й старих замовлень (як сповіщення, C6); перевірка
 * персональних даних не плутає id (uuid) з фрагментом телефону (C §2).
 */
import { and, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditLog, messengerJournal, messengerLinks, orders, shipments } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { processInbound } from "~/modules/messenger/core.server";
import { validateOrderById } from "~/modules/orders/workflow.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import {
  DEMO_OWNER,
  DEMO_STAFF,
  RecordingTransport,
  SHOP_STAFF,
  STAFF_SUB,
  addStaff,
  envelope,
  ev,
  joined,
  linkChat,
  makeDeps,
  setPolicy,
} from "../core/helpers";
import { buttonTexts, buttonsOf, expectNoPii, harness, plain, type BotChat, type OrdersHarness } from "./helpers";

describe("expectNoPii (test helper)", () => {
  it("ignores ids (uuid) that happen to contain a phone fragment, but still catches personal data", () => {
    expect(() => expectNoPii("• #1001 · DE · Оплачено", "list")).not.toThrow();
    expect(() => expectNoPii('[{"text":"#1001 · DE","callback":"o:c:15120000-aaaa-4bbb-8ccc-0000001512ab"}]', "buttons")).not.toThrow();
    expect(() => expectNoPii("Телефон: +49 1512 3456789", "phone")).toThrow();
    expect(() => expectNoPii("o:c:15120000-aaaa-4bbb-8ccc-000000000000 Berlin", "city next to an id")).toThrow();
  });
});

describe("bot orders: lists, search, card", () => {
  let env: TestEnv;
  let h: OrdersHarness;
  let owner: BotChat;
  let staff: BotChat;

  beforeAll(async () => {
    env = await createTestEnv();
    h = harness(env);
    owner = await h.link(DEMO_OWNER, "sim-ol-owner");
    staff = await h.link(DEMO_STAFF, "sim-ol-staff");
    // Відкриті проблеми для розділу «Проблемні»: перевірка вигаданих замовлень (#1004 без індексу, #1005 без штату,
    // #1006 неоднозначний телефон, #1013 без міста + літера в телефоні).
    const sys = env.ctx(SYSTEM_ACTOR);
    for (const n of ["#1004", "#1005", "#1006", "#1013"]) await validateOrderById(sys, await env.orderId(n), "manual");
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(async () => {
    h.time.advance(61_000);
    await setPolicy(env, { personalData: "on_request" });
  });

  it("section menu: five lists for the owner; journal o.m; every button fits the channel limits", async () => {
    await owner.command("orders");
    const m = await owner.latest();
    expect(plain(m.html)).toContain("📦 Замовлення");
    expect(buttonsOf(m)).toEqual(
      expect.arrayContaining([
        ["🆕 Нові (24 год)", "o:new"],
        ["⏳ Чекають накладної", "o:wait"],
        ["⚠️ Проблемні", "o:prob"],
        ["🔎 За номером", "o:find"],
        ["🌍 За країною", "o:ctry"],
      ]),
    );
    expect(m.buttons.length).toBeLessThanOrEqual(8);
    const [row] = await env.handle.db.select().from(messengerJournal).orderBy(desc(messengerJournal.id)).limit(1);
    expect(row).toMatchObject({ kind: "command", action: "o.m", outcome: "ok" });
  });

  it("«New (24 h)»: newest first, 10 rows per page with ‹ › pages, rows «#1001 · DE · <status>», no personal data", async () => {
    await owner.tap("o:new");
    const first = await owner.latest();
    const text = plain(first.html);
    expect(text).toContain("🆕 Нові замовлення за 24 год");
    expect(text).toContain("13 замовлень · Сторінка 1 з 2");
    // Найновіші першими: #1001 оформлено 2 год тому, #1013 — 23 год тому.
    expect(text.indexOf("#1001 · DE · Оплачено")).toBeGreaterThan(-1);
    expect(text.indexOf("#1001")).toBeLessThan(text.indexOf("#1010"));
    expect(text).not.toContain("#1011");
    const rows = text.split("\n").filter((l) => l.startsWith("• "));
    expect(rows).toHaveLength(10);
    // Кнопки рядків — по 2 у ряд; разом із «‹ ›» і «Назад / Меню» — не більше 8 рядків кнопок (межа каналу).
    expect(first.buttons.length).toBeLessThanOrEqual(8);
    expect(first.buttons.every((r) => r.length <= 3)).toBe(true);
    expect(buttonsOf(first)).toEqual(expect.arrayContaining([["›", "o:new:1"]]));
    expect(buttonsOf(first).filter(([, d]) => d.startsWith("o:c:"))).toHaveLength(10);
    expectNoPii(text + JSON.stringify(first.buttons), "newest list");

    await owner.tap("o:new:1", first.messageId);
    const second = await owner.message(first.messageId);
    expect(plain(second.html)).toContain("Сторінка 2 з 2");
    expect(plain(second.html)).toContain("#1013 · SE");
    expect(buttonsOf(second)).toEqual(expect.arrayContaining([["‹", "o:new:0"]]));
    expect(buttonsOf(second).some(([t]) => t === "›")).toBe(false);
  });

  it("«Awaiting waybill»: paid / awaiting review / needs correction, the longest waiting first; staff sees it too", async () => {
    await staff.tap("o:wait");
    const m = await staff.latest();
    const text = plain(m.html);
    expect(text).toContain("⏳ Чекають накладної");
    // #1013 (23 год) раніше за #1001 (2 год); перевірені #1004 / #1005 / #1006 — «Потребує виправлення».
    expect(text).toContain("#1013 · SE · Потребує виправлення · ⚠️");
    expect(text).not.toContain("#0998"); // уже з накладною
    expectNoPii(text + JSON.stringify(m.buttons), "waiting list");
    const total = await env.handle.db.select().from(orders).where(eq(orders.status, "paid"));
    expect(total.length).toBeGreaterThan(0);
  });

  it("search by exact number: text «1004» / «#1004», /find 1002, «By number» → number; unknown number → «not found»", async () => {
    await owner.text("1004");
    let card = await owner.latest();
    expect(plain(card.html)).toContain("📦 Замовлення #1004");
    await owner.text("#1005");
    expect(plain((await owner.latest()).html)).toContain("📦 Замовлення #1005");
    await owner.command("find", "1002");
    expect(plain((await owner.latest()).html)).toContain("📦 Замовлення #1002");

    await owner.tap("o:find");
    const prompt = await owner.latest();
    expect(prompt.forceReply).toEqual({ placeholder: "1001" });
    const [link] = await env.handle.db.select().from(messengerLinks).where(eq(messengerLinks.address, owner.address));
    expect(link!.state).toMatchObject({ ns: "o", step: "find" });
    await owner.text("abc");
    expect(plain((await owner.latest()).html)).toContain("Потрібен номер замовлення з цифр");
    await owner.text("1003");
    card = await owner.latest();
    expect(plain(card.html)).toContain("📦 Замовлення #1003");
    const [after] = await env.handle.db.select().from(messengerLinks).where(eq(messengerLinks.address, owner.address));
    expect(after!.state).toBeNull();

    const r = await owner.text("99999");
    expect(r.outcome).toBe("not_found");
    expect(plain((await owner.latest()).html)).toBe("Замовлення #99999 не знайдено.");
  });

  it("by country: top countries of waiting orders as buttons; a typed ISO code works; list rows only for that country", async () => {
    await owner.tap("o:ctry");
    const m = await owner.latest();
    expect(plain(m.html)).toContain("Надішліть код країни");
    // DE — два замовлення (#1001, #1012), найчастіша країна — першою.
    expect(buttonsOf(m)[0]).toEqual(["DE (2)", "o:ctry:DE:0"]);
    await owner.tap("o:ctry:DE:0", m.messageId);
    const de = plain((await owner.message(m.messageId)).html);
    expect(de).toContain("Німеччина (DE)");
    expect(de).toContain("#1001 · DE");
    expect(de).toContain("#1012 · DE");
    expect(de).not.toContain("· FR ·");
    expect(de).toContain("Лише активні замовлення");

    await owner.tap("o:ctry");
    expect((await owner.text("Germany")).outcome).toBe("invalid");
    expect(plain((await owner.latest()).html)).toContain("Потрібен код країни з двох латинських літер");
    await owner.text("fr");
    const fr = plain((await owner.latest()).html);
    expect(fr).toContain("Франція (FR)");
    expect(fr).toContain("#1004 · FR");
    expectNoPii(de + fr, "country lists");
    // У стані «країна» номер замовлення — це пошук за номером (людина передумала).
    await owner.tap("o:ctry");
    await owner.text("1006");
    expect(plain((await owner.latest()).html)).toContain("📦 Замовлення #1006");
    // Підроблений код країни в кнопці — «застаріла кнопка».
    expect((await owner.tap("o:ctry:D1:0", null)).outcome).toBe("invalid");
  });

  it("problems: summary by category → list per category → card; rows without personal data", async () => {
    await owner.command("problems");
    const summary = await owner.latest();
    const text = plain(summary.html);
    expect(text).toContain("⚠️ Проблемні замовлення");
    expect(text).toMatch(/4 замовлення з відкритими проблемами/);
    expect(text).toContain("Адреса:");
    const address = buttonsOf(summary).find(([, d]) => d === "o:prob:address:0");
    expect(address).toBeDefined();
    await owner.tap("o:prob:address:0", summary.messageId);
    const list = plain((await owner.message(summary.messageId)).html);
    expect(list).toContain("⚠️ Проблеми: Адреса");
    expect(list).toMatch(/#1004 · FR · Потребує виправлення · ❗\d+ ⚠️\d+/);
    expectNoPii(list, "problem list");
    await owner.tap("o:prob:all:0", summary.messageId);
    const all = await owner.message(summary.messageId);
    expect(plain(all.html)).toContain("⚠️ Усі проблемні замовлення");
    expect(buttonsOf(all).filter(([, d]) => d.startsWith("o:c:"))).toHaveLength(4);
    expect((await owner.tap("o:prob:nope:0", null)).outcome).toBe("invalid");
  });

  it("card: number, status, country, date, item count, waybill state, problem codes + short texts — never delivery data", async () => {
    await owner.text("1013");
    const m = await owner.latest();
    const text = plain(m.html);
    expect(text).toContain("📦 Замовлення #1013");
    expect(text).toContain("Статус: Потребує виправлення");
    expect(text).toContain("Країна: Швеція (SE)");
    expect(text).toMatch(/Оформлено: \d{2}\.\d{2}\.\d{4}, \d{2}:\d{2}/);
    expect(text).toMatch(/Товари: \d+ шт\. · \d+ позиці/);
    expect(text).toContain("Накладна: немає");
    expect(text).toContain("CITY_MISSING");
    expect(m.html).toContain("<code>CITY_MISSING</code>");
    expectNoPii(text + JSON.stringify(m.buttons), "card");
    expect(text).not.toContain("Exempelgatan");
    expect(text).not.toContain("11122");
    const [journal] = await env.handle.db.select().from(messengerJournal).orderBy(desc(messengerJournal.id)).limit(1);
    expect(journal).toMatchObject({ action: "o.num", outcome: "ok", targetType: "order", targetId: await env.orderId("#1013") });
    // Кнопки за станом: до накладної — перевірка, редагування, створення накладної, синхронізація.
    expect(buttonTexts(m)).toEqual(
      expect.arrayContaining(["📋 Товари", "📍 Дані доставки", "✅ Перевірити", "✏️ Редагувати", "🚚 Створити накладну", "🔄 Синхронізувати з Shopify"]),
    );
    // «📄 Документи» — на кожній картці: власний PDF-інвойс застосунку є й без накладної (E5).
    expect(buttonsOf(m)).toEqual(expect.arrayContaining([["📄 Документи", `w:doc:${await env.orderId("#1013")}`]]));
    expect(m.buttons.length).toBeLessThanOrEqual(8);
  });

  it("card with a waybill: number in full only with personalData=on_request, last 4 characters when off", async () => {
    const id = await env.orderId("#0998");
    const [s] = await env.handle.db.select().from(shipments).where(and(eq(shipments.orderId, id), eq(shipments.status, "created")));
    const number = s!.waybillNumber!;
    await owner.tap(`o:c:${id}`, null);
    let text = plain((await owner.latest()).html);
    expect(text).toContain(`Накладна: Створена · ${number}`);
    await setPolicy(env, { personalData: "off" });
    await owner.tap(`o:c:${id}`, null);
    text = plain((await owner.latest()).html);
    expect(text).not.toContain(number);
    expect(text).toContain(`Накладна: Створена · •••${number.slice(-4)}`);
  });

  it("card buttons follow permissions: staff (no waybills.manage) has documents / tracking but no re-issue / cancel", async () => {
    const id = await env.orderId("#0998");
    await owner.tap(`o:c:${id}`, null);
    const ownerCard = buttonTexts(await owner.latest());
    expect(ownerCard).toEqual(expect.arrayContaining(["📄 Документи", "📡 Відстеження", "🔁 Переоформити", "✖️ Скасувати накладну"]));
    expect(ownerCard).not.toContain("✏️ Редагувати");
    await staff.tap(`o:c:${id}`, null);
    const staffCard = buttonTexts(await staff.latest());
    expect(staffCard).toEqual(expect.arrayContaining(["📄 Документи", "📡 Відстеження"]));
    expect(staffCard).not.toContain("🔁 Переоформити");
    expect(staffCard).not.toContain("✖️ Скасувати накладну");
    // Кнопка документів — рівно одна на будь-якій картці (без накладної, з накладною, відправлене).
    for (const n of ["#1013", "#0998", "#1001"]) {
      await owner.tap(`o:c:${await env.orderId(n)}`, null);
      expect(buttonTexts(await owner.latest()).filter((t) => t === "📄 Документи"), n).toHaveLength(1);
    }
  });

  it("card shows the delay kind (same rule as bulk filters): waiting for a waybill for more than 48 h", async () => {
    const id = await env.orderId("#1010");
    await env.handle.db.update(orders).set({ placedAt: new Date(h.time.now().getTime() - 72 * 3600_000) }).where(eq(orders.id, id));
    await owner.tap(`o:c:${id}`, null);
    expect(plain((await owner.latest()).html)).toContain("Затримка: чекає накладної понад 48 год");
    await owner.tap(`o:c:${await env.orderId("#1001")}`, null);
    expect(plain((await owner.latest()).html)).not.toContain("Затримка");
  });

  it("items: title (≤ 40), variant and quantity — no personal data", async () => {
    const id = await env.orderId("#1001");
    await owner.tap(`o:it:${id}`, null);
    const m = await owner.latest();
    const text = plain(m.html);
    expect(text).toContain("📋 Товари замовлення #1001");
    expect(text).toMatch(/^1\. .+ — \d+ шт\.$/m);
    for (const line of text.split("\n").filter((l) => /^\d+\. /.test(l))) {
      const title = line.replace(/^\d+\. /, "").split(" · ")[0]!.split(" — ")[0]!;
      expect(Array.from(title).length).toBeLessThanOrEqual(40);
    }
    expectNoPii(text, "items");
  });

  it("routes from text commands may carry an order NUMBER instead of the id (o:c / w:new / w:trk / w:doc)", async () => {
    for (const [data, expected] of [
      ["o:c:1005", "📦 Замовлення #1005"],
      ["o:c:#1005", "📦 Замовлення #1005"],
      ["w:new:1013", "🚚 Накладна для #1013"],
      ["w:trk:1013", "📡 Відстеження #1013"],
      ["w:doc:1013", "📄 Документи #1013"],
    ] as const) {
      await owner.tap(data, null);
      expect(plain((await owner.latest()).html), data).toContain(expected);
    }
    expect((await owner.tap("w:trk:424242", null)).outcome).toBe("not_found");
  });

  it("English: the same card and list texts in the link's language", async () => {
    await owner.tap("cfg:lang:en", null);
    try {
      await owner.text("1001");
      const card = plain((await owner.latest()).html);
      expect(card).toContain("📦 Order #1001");
      expect(card).toContain("Status: Paid");
      expect(card).toContain("Country: Germany (DE)");
      await owner.tap("o:wait", null);
      expect(plain((await owner.latest()).html)).toMatch(/⏳ Awaiting a waybill\n\d+ orders/);
    } finally {
      await owner.tap("cfg:lang:uk", null);
    }
  });

  it("«New (24 h)» uses the new-order notification rule: no cancelled, no imported, no order placed > 14 days before it appeared", async () => {
    const now = h.time.now();
    const hour = 3600_000;
    const insert = async (number: string, values: { status?: "paid" | "cancelled"; placedAt: Date; createdAt: Date }) => {
      const [o] = await env.handle.db
        .insert(orders)
        .values({ source: "demo", orderNumber: number, status: values.status ?? "paid", currency: "EUR", subtotal: "10.00", total: "10.00", shipCountryCode: "DE", placedAt: values.placedAt, createdAt: values.createdAt })
        .returning({ id: orders.id });
      return o!.id;
    };
    await insert("#7801", { placedAt: new Date(now.getTime() - hour), createdAt: new Date(now.getTime() - hour) });
    await insert("#7802", { status: "cancelled", placedAt: new Date(now.getTime() - hour), createdAt: new Date(now.getTime() - hour) });
    // Імпорт старого замовлення: оформлене 20 діб тому, у застосунку — щойно.
    await insert("#7803", { placedAt: new Date(now.getTime() - 480 * hour), createdAt: new Date(now.getTime() - hour) });
    // Імпорт (аудит shopify.order_imported) свіжого замовлення — теж не «нове» (як сповіщення).
    const imported = await insert("#7804", { placedAt: new Date(now.getTime() - 2 * hour), createdAt: new Date(now.getTime() - hour) });
    await env.handle.db.insert(auditLog).values({ actorType: "system", actorId: "system", action: "shopify.order_imported", entityType: "order", entityId: imported, details: {} });
    // Оформлене 5 діб тому й оплачене (отримане) зараз — оплата переказом, у межах 14 діб — нове.
    await insert("#7805", { placedAt: new Date(now.getTime() - 120 * hour), createdAt: new Date(now.getTime() - hour) });

    const seen: string[] = [];
    let page = 0;
    for (;;) {
      await owner.tap(page === 0 ? "o:new" : `o:new:${page}`, null);
      const m = await owner.latest();
      seen.push(plain(m.html));
      if (!buttonsOf(m).some(([t]) => t === "›")) break;
      page++;
    }
    const all = seen.join("\n");
    expect(all).toContain("#7801 · DE");
    expect(all).toContain("#7805 · DE");
    for (const n of ["#7802", "#7803", "#7804"]) expect(all, n).not.toContain(`${n} ·`);
    expect(all).toContain("15 замовлень");
  });

  it("stale / forged buttons: bad id or extra args → «button is out of date» (nothing read)", async () => {
    for (const data of ["o:c:not-a-uuid", "o:it:1234", "o:dlv:x", "o:c", "o:chk:00000000-0000-0000-0000-000000000000:zz"]) {
      const r = await owner.tap(data, null);
      expect(r.outcome, data).toBe("invalid");
    }
    const r = await owner.tap("o:c:00000000-0000-4000-8000-000000000000", null);
    expect(r.outcome).toBe("not_found");
  });
});

describe("bot orders: staff without problems.view (production mode)", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await createTestEnv();
    await setPolicy(env, { personalData: "on_request", allowStaff: true });
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });

  it("menu hides «With problems»; o:prob and /problems are refused by the server; the card still opens", async () => {
    const transport = new RecordingTransport();
    const prod = makeDeps(env, { mode: "production", transport });
    await addStaff(env, STAFF_SUB, { revoke: ["problems.view"] });
    const chat = "700008001";
    await linkChat(prod, SHOP_STAFF, chat);
    transport.reset();
    await processInbound(prod, envelope(chat, ev.command("orders")));
    const menu = transport.sent(chat);
    expect(joined(menu)).toContain("📦 Замовлення");
    const datas = menu.flatMap((a) => (a.kind === "message" || a.kind === "edit" ? (a.buttons ?? []).flat().map((b) => b.callback) : []));
    expect(datas).toContain("o:new");
    expect(datas).not.toContain("o:prob");

    transport.reset();
    const r = await processInbound(prod, envelope(chat, ev.command("problems")));
    expect(r.outcome).toBe("forbidden");
    expect(joined(transport.sent(chat))).toContain("Немає прав");
    transport.reset();
    expect((await processInbound(prod, envelope(chat, ev.callback("o:prob:address:0", 5)))).outcome).toBe("forbidden");

    transport.reset();
    const card = await processInbound(prod, envelope(chat, ev.text("1001")));
    expect(card.outcome).toBe("ok");
    expect(joined(transport.sent(chat))).toContain("📦 Замовлення #1001");
  });

  it("staff without orders.view: the orders section is not served at all", async () => {
    const transport = new RecordingTransport();
    const prod = makeDeps(env, { mode: "production", transport });
    await addStaff(env, "9100000077", { revoke: ["orders.view"] });
    const chat = "700008002";
    await linkChat(prod, { ...SHOP_STAFF, id: "shopify:9100000077" }, chat);
    transport.reset();
    const r = await processInbound(prod, envelope(chat, ev.text("1001")));
    expect(r.outcome).toBe("forbidden");
    expect(joined(transport.sent(chat))).not.toContain("#1001 ·");
  });
});
