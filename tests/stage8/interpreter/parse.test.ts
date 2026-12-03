/**
 * Етап 8 (S8-2B): розбір текстових команд uk / en (docs/stage8-design.md §9) — чиста функція parseCommand без бази й
 * мережі. Таблиця фраз (≥ 120): розділові знаки, емодзі, зайві слова, регістр, апострофи (ʼ ' ’), відмінки країн,
 * кольори в усіх родах і відмінках, коди моделей; неоднозначне → null. Безпека: розбір повертає ЛИШЕ маршрути екранів
 * з переліку INTERPRETER_ROUTES (жодного «cf» — підтвердження лише кнопкою людини). Фінальний огляд: документи черги
 * пакування — лише на явний запит (дієслово / «всі» / множина; однина чи питання → null, B1 / C2), заперечена дія → null
 * (C12), «прийми партію» → приймання (C12), «документи 1012» → документи замовлення (E5), англійський приклад довідки зі
 * SKU (E10).
 */
import { describe, expect, it } from "vitest";
import { INTERPRETER_EXAMPLES, INTERPRETER_ROUTES, parseCommand } from "~/modules/messenger/interpreter";

/** [фраза, очікуваний маршрут «ns:verb[:arg…]» або null]. */
const TABLE: ReadonlyArray<readonly [string, string | null]> = [
  // --- накладні: створити всі ---
  ["Створи всі накладні", "w:all"],
  ["створи всі накладні", "w:all"],
  ["СТВОРИ ВСІ НАКЛАДНІ!!!", "w:all"],
  ["будь ласка, створи всі накладні 🙏", "w:all"],
  ["Створити накладні для всіх замовлень", "w:all"],
  ["масово створи накладні", "w:all"],
  ["згенеруй накладні", "w:all"],
  ["🚚 створи усі накладні", "w:all"],
  ["оформи всі ТТН", "w:all"],
  ["create all waybills", "w:all"],
  ["Create waybills", "w:all"],
  ["please create all the waybills", "w:all"],
  // --- накладна одного замовлення: «створи» → w:new (перевірка й підтвердження), без дії → картка, статус → відстеження ---
  ["створи накладну для 1001", "w:new:1001"],
  ["Створи накладну на замовлення #1001", "w:new:1001"],
  ["create waybill for order 1001", "w:new:1001"],
  ["накладна 1001", "o:num:1001"],
  ["статус накладної 1001", "w:trk:1001"],
  ["трекінг посилки 1001", "w:trk:1001"],
  ["створи накладну", null],
  ["скільки накладних створено сьогодні", null],
  ["накладні", "w:m"],
  ["waybills", "w:m"],
  ["створи накладні для Німеччини", null],
  ["створи накладні 1001 і 1002", null],
  // --- документи черги пакування: лише ПЕРЕГЛЯД (w:inv / w:lbl без номера частини) і лише на явний запит ---
  ["Надішли всі інвойси", "w:inv"],
  ["надішли всі етикетки", "w:lbl"],
  ["send all invoices", "w:inv"],
  ["send all labels", "w:lbl"],
  ["інвойси", "w:inv"],
  ["роздрукуй етикетки", "w:lbl"],
  ["скільки інвойсів", "w:inv"],
  ["invoices", "w:inv"],
  ["how many labels", "w:lbl"],
  ["надішли інвойс", "w:inv"],
  ["Інвойси черги пакування", "w:inv"],
  ["Packing queue labels", "w:lbl"],
  // однина без дієслова, питання чи скарга — не команда (раніше одразу надсилали всю чергу з персональними даними)
  ["що таке інвойс?", null],
  ["інвойс неправильний", null],
  ["the invoice is wrong", null],
  ["етикетка порвалась", null],
  ["label?", null],
  ["інвойс", null],
  ["invoice", null],
  ["покажи інвойс", null],
  ["інвойси неправильні", null],
  // --- документи одного замовлення за номером ---
  ["інвойс 1001", "w:doc:1001"],
  ["етикетка для #1001", "w:doc:1001"],
  ["invoice for 1001", "w:doc:1001"],
  ["Документи 1012", "w:doc:1012"],
  ["documents 1012", "w:doc:1012"],
  ["документи замовлення #1012", "w:doc:1012"],
  ["документи", null],
  ["надішли інвойси і етикетки", null],
  ["інвойси для Польщі", null],
  // --- заперечена дія — не команда (навіть перегляд дії не відкривається) ---
  ["не створюй накладні", null],
  ["Не створюй всі накладні!", null],
  ["don't create waybills", null],
  ["do not create waybills", null],
  ["не створюй накладну для 1001", null],
  ["не надсилай інвойси", null],
  ["don't send labels", null],
  ["не приймай партію", null],
  ["що не так з замовленням 1001", "o:num:1001"],
  // --- замовлення за країною (відмінки, псевдоніми, коди) ---
  ["Покажи замовлення до Німеччини", "o:ctry:DE"],
  ["замовлення в Польщу", "o:ctry:PL"],
  ["orders to Germany", "o:ctry:DE"],
  ["замовлення у Франції", "o:ctry:FR"],
  ["замовлення з Італії", "o:ctry:IT"],
  ["замовлення до Іспанії", "o:ctry:ES"],
  ["покажи замовлення в Чехію", "o:ctry:CZ"],
  ["замовлення до Словаччини", "o:ctry:SK"],
  ["замовлення в Угорщину", "o:ctry:HU"],
  ["замовлення до Австрії", "o:ctry:AT"],
  ["замовлення в Нідерланди", "o:ctry:NL"],
  ["замовлення до Нідерландів", "o:ctry:NL"],
  ["замовлення в Голландію", "o:ctry:NL"],
  ["замовлення до Великої Британії", "o:ctry:GB"],
  ["замовлення в Англію", "o:ctry:GB"],
  ["orders to the UK", "o:ctry:GB"],
  ["orders to the United Kingdom", "o:ctry:GB"],
  ["замовлення в США", "o:ctry:US"],
  ["замовлення до Сполучених Штатів", "o:ctry:US"],
  ["orders to the United States", "o:ctry:US"],
  ["orders to USA", "o:ctry:US"],
  ["замовлення в Канаду", "o:ctry:CA"],
  ["замовлення до Литви", "o:ctry:LT"],
  ["замовлення в Латвію", "o:ctry:LV"],
  ["замовлення до Естонії", "o:ctry:EE"],
  ["замовлення в Румунію", "o:ctry:RO"],
  ["замовлення до Бельгії", "o:ctry:BE"],
  ["замовлення до Данії", "o:ctry:DK"],
  ["замовлення у Швецію", "o:ctry:SE"],
  ["замовлення в Норвегію", "o:ctry:NO"],
  ["замовлення до Фінляндії", "o:ctry:FI"],
  ["замовлення в Ірландію", "o:ctry:IE"],
  ["замовлення до Португалії", "o:ctry:PT"],
  ["замовлення в Грецію", "o:ctry:GR"],
  ["замовлення до Швейцарії", "o:ctry:CH"],
  ["замовлення в Україні", "o:ctry:UA"],
  ["замовлення до Об’єднаних Арабських Еміратів", "o:ctry:AE"],
  ["замовлення в Обʼєднані Арабські Емірати", "o:ctry:AE"],
  ["замовлення до Об'єднаних Арабських Еміратів", "o:ctry:AE"],
  ["замовлення до Північної Кореї", "o:ctry:KP"],
  ["замовлення в Південну Корею", "o:ctry:KR"],
  ["orders to South Korea", "o:ctry:KR"],
  ["замовлення в Коста-Рику", "o:ctry:CR"],
  ["замовлення до Гвінеї-Бісау", "o:ctry:GW"],
  ["замовлення в Екваторіальну Гвінею", "o:ctry:GQ"],
  ["замовлення до Єгипту", "o:ctry:EG"],
  ["замовлення в Люксембурзі", "o:ctry:LU"],
  ["замовлення в Малі", "o:ctry:ML"],
  ["замовлення до Того", "o:ctry:TG"],
  ["замовлення до того", "o:m"],
  ["Конго", null],
  ["замовлення до Німеччини і Польщі", null],
  ["orders to DE", "o:ctry:DE"],
  ["SHOW ORDERS TO DE", "o:ctry:DE"],
  ["замовлення PL", "o:ctry:PL"],
  ["Німеччина", "o:ctry:DE"],
  ["проблемні замовлення до Франції", "o:ctry:FR"],
  // --- фільтри замовлень ---
  ["Покажи проблемні замовлення", "o:prob"],
  ["проблеми", "o:prob"],
  ["problem orders", "o:prob"],
  ["show orders with issues", "o:prob"],
  ["замовлення без проблем", null],
  ["нові замовлення", "o:new"],
  ["Нові", "o:new"],
  ["new orders", "o:new"],
  ["замовлення за сьогодні", "o:new"],
  ["оплачені", "o:wait"],
  ["оплачені замовлення", "o:wait"],
  ["чекають накладної", "o:wait"],
  ["замовлення, що чекають накладної", "o:wait"],
  ["без накладної", "o:wait"],
  ["paid orders", "o:wait"],
  ["orders waiting for a waybill", "o:wait"],
  ["orders without waybill", "o:wait"],
  ["замовлення", "o:m"],
  ["покажи замовлення", "o:m"],
  ["orders", "o:m"],
  // --- номер замовлення / де посилка ---
  ["замовлення 1001", "o:num:1001"],
  ["#1001", "o:num:1001"],
  ["№ 1001", "o:num:1001"],
  ["покажи 1001", "o:num:1001"],
  ["order #1001", "o:num:1001"],
  ["де посилка 1001", "w:trk:1001"],
  ["Де посилка #1001?", "w:trk:1001"],
  ["where is parcel 1001?", "w:trk:1001"],
  ["track 1001", "w:trk:1001"],
  ["відстеження 1001", "w:trk:1001"],
  ["статус замовлення 1001", "o:num:1001"],
  ["замовлення 1001 і 1002", null],
  ["де моя посилка?", null],
  ["1001 чорних тримачів", null],
  // --- склад: залишок товару (терміни: колір → ключ, основа іменника, код моделі) ---
  ["Скільки залишилося чорних бугелів G4?", "s:find:black:бугел:g4"],
  ["how many black capos G4 left", "s:find:black:capo:g4"],
  ["Скільки є білих тримачів на складі?", "s:find:white:тримач"],
  ["на складі є чорні грипси?", "s:find:black:грипс"],
  ["залишок OT-PH-BLK", "s:find:ot-ph-blk"],
  ["скільки покришок 10x2.5", "s:find:покриш:10x2.5"],
  ["скільки залишилось сірої сумки", "s:find:grey:сумк"],
  ["скільки чорних тримачів", "s:find:black:тримач"],
  ["stock of black holders", "s:find:black:holder"],
  ["how many grips left", "s:find:grip"],
  ["скільки залишилось червоних чохлів", "s:find:red:чохл"],
  ["залишки синіх бугелів", "s:find:blue:бугел"],
  ["скільки синього бугеля Pro", "s:find:blue:бугел:pro"],
  ["СКІЛЬКИ ЗАЛИШИЛОСЬ ЧОРНИХ БУГЕЛІВ G4", "s:find:black:бугел:g4"],
  ["Скільки залишилось?", "s:q"],
  ["залишки", "s:m"],
  ["склад", "s:m"],
  ["низькі залишки", "s:low"],
  ["Покажи низькі залишки", "s:low"],
  ["що закінчується", "s:low"],
  ["low stock", "s:low"],
  ["running out of stock", "s:low"],
  ["партії", "s:b"],
  ["виробничі партії", "s:b"],
  ["нові партії", "s:b"],
  ["batches", "s:b"],
  ["нова партія", "s:nb"],
  ["створи партію", "s:nb"],
  ["new batch", "s:nb"],
  ["матеріали", "s:mat"],
  ["пакувальні матеріали", "s:mat"],
  ["packaging materials", "s:mat"],
  ["прийняти на склад", "s:rcv"],
  ["receive stock", "s:rcv"],
  ["прийми партію", "s:rcv"],
  ["прийняти партію на склад", "s:rcv"],
  ["receive batch", "s:rcv"],
  ["низькі залишки і партії", null],
  // --- фінанси ---
  ["Скільки ми заробили сьогодні?", "f:sum:today"],
  ["💰 Скільки ми заробили сьогодні?!", "f:sum:today"],
  ["оборот за тиждень", "f:sum:week"],
  ["прибуток за місяць", "f:sum:month"],
  ["how much did we earn today", "f:sum:today"],
  ["скільки заробили вчора", "f:sum:yesterday"],
  ["оборот за минулий місяць", "f:sum:lastMonth"],
  ["прибуток за минулий тиждень", "f:sum:lastWeek"],
  ["turnover last week", "f:sum:lastWeek"],
  ["profit this month", "f:sum:month"],
  ["sales yesterday", "f:sum:yesterday"],
  ["оборот за 30 днів", "f:sum:d30"],
  ["revenue for the last 7 days", "f:sum:d7"],
  ["виручка за рік", "f:sum:year"],
  ["скільки продали сьогодні", "f:sum:today"],
  ["оборот", "f:sum:today"],
  ["фінанси", "f:m"],
  ["finance", "f:m"],
  ["фінанси за тиждень", "f:sum:week"],
  ["прибуток замовлення 1001", "f:o:1001"],
  ["скільки заробили на замовленні #1001", "f:o:1001"],
  ["profit of order 1001", "f:o:1001"],
  ["топ товарів", "f:top:month"],
  ["топ товарів за тиждень", "f:top:week"],
  ["найприбутковіші товари", "f:top:month"],
  ["top products last month", "f:top:lastMonth"],
  ["витрати на доставку", "f:ship:month"],
  ["shipping costs this week", "f:ship:week"],
  ["витрати на виробництво", "f:prod"],
  ["собівартість виробництва за рік", "f:prod:365"],
  ["production costs this month", "f:prod:30"],
  ["звіти", "f:rep"],
  ["звіт за тиждень", "f:sum:week"],
  ["експорт фінансів", "f:exp"],
  ["export finance csv", "f:exp"],
  ["створи накладні і покажи оборот", null],
  ["залишки і оборот", null],
  // --- довідка, меню, сторонні фрази ---
  ["допомога", "h:m"],
  ["help", "h:m"],
  ["що ти вмієш?", "h:m"],
  ["меню", "m:m"],
  ["menu", "m:m"],
  ["розкажи анекдот", null],
  ["привіт", null],
  ["hello", null],
  ["", null],
  ["   ", null],
  ["😀", null],
  ["покажи", null],
  ["дані доставки", null],
  ["a".repeat(250), null],
];

const routeOf = (text: string, locale: "uk" | "en" = "uk"): string | null => {
  const intent = parseCommand(text, locale);
  return intent ? [intent.route.ns, intent.route.verb, ...intent.route.args].join(":") : null;
};

describe("parseCommand: phrase table (uk / en)", () => {
  it("has at least 120 phrases", () => {
    expect(TABLE.length).toBeGreaterThanOrEqual(120);
  });

  for (const [phrase, expected] of TABLE) {
    it(`${JSON.stringify(phrase.slice(0, 50))} → ${expected ?? "null"}`, () => {
      expect(routeOf(phrase, /[a-z]/i.test(phrase) && !/[а-яіїєґ]/i.test(phrase) ? "en" : "uk")).toBe(expected);
    });
  }

  it("the chat language does not change the result (both dictionaries always apply)", () => {
    for (const [phrase, expected] of TABLE.slice(0, 40)) {
      expect(routeOf(phrase, "en"), phrase).toBe(expected);
      expect(routeOf(phrase, "uk"), phrase).toBe(expected);
    }
  });
});

describe("parseCommand: safety — only screen routes, never a confirmation", () => {
  it("every result is in INTERPRETER_ROUTES and never in the confirmation namespace", () => {
    expect([...INTERPRETER_ROUTES].some((r) => r.startsWith("cf:"))).toBe(false);
    for (const [phrase] of TABLE) {
      const intent = parseCommand(phrase, "uk");
      if (!intent) continue;
      expect(INTERPRETER_ROUTES.has(`${intent.route.ns}:${intent.route.verb}`), phrase).toBe(true);
      expect(intent.route.ns, phrase).not.toBe("cf");
    }
  });

  it("phrases that try to look like confirmations or button data are not routed to them", () => {
    for (const phrase of ["cf:y:00000000-0000-4000-8000-000000000000", "підтверди", "так, підтверджую", "confirm", "yes", "/cf y", "w:all"]) {
      const intent = parseCommand(phrase, "uk");
      if (intent) expect(INTERPRETER_ROUTES.has(`${intent.route.ns}:${intent.route.verb}`), phrase).toBe(true);
      expect(intent?.route.ns, phrase).not.toBe("cf");
    }
  });

  it("random combinations of command words never produce a route outside the allowed screens", () => {
    const words = [
      "створи", "всі", "накладні", "оборот", "залишки", "партія", "нова", "1001", "Німеччини", "проблемні", "інвойси", "етикетки", "скільки",
      "чорних", "create", "all", "waybills", "orders", "to", "Germany", "stock", "profit", "today", "receive", "підтверди", "cf", "y",
    ];
    let seed = 7;
    const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (let i = 0; i < 2000; i++) {
      const phrase = Array.from({ length: 1 + Math.floor(rnd() * 6) }, () => words[Math.floor(rnd() * words.length)]).join(" ");
      const intent = parseCommand(phrase, "uk");
      if (intent) {
        expect(INTERPRETER_ROUTES.has(`${intent.route.ns}:${intent.route.verb}`), phrase).toBe(true);
        expect(intent.route.ns, phrase).not.toBe("cf");
      }
    }
  });
});

describe("help examples", () => {
  it("every example in /help (uk and en) is understood", () => {
    expect(INTERPRETER_EXAMPLES.uk.length).toBeGreaterThan(3);
    expect(INTERPRETER_EXAMPLES.en.length).toBe(INTERPRETER_EXAMPLES.uk.length);
    for (const locale of ["uk", "en"] as const) for (const phrase of INTERPRETER_EXAMPLES[locale]) expect(parseCommand(phrase, locale), phrase).not.toBeNull();
  });

  it("the English stock example searches by SKU (the demo catalogue is Ukrainian — words would find nothing)", () => {
    expect(INTERPRETER_EXAMPLES.en).toContain("How many OT-PH-BLK are left?");
    expect(INTERPRETER_EXAMPLES.en).not.toContain("How many black holders are left?");
    expect(routeOf("How many OT-PH-BLK are left?", "en")).toBe("s:find:ot-ph-blk");
  });
});
