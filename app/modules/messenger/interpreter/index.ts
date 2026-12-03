/**
 * Етап 8 (S8-2B): розбір текстових команд uk / en звичайною логікою програми, без ШІ й без мережі
 * (docs/stage8-design.md §9). Чиста функція parseCommand(text, locale) → Intent | null.
 *
 * Розпізнаний інтент веде на ТОЙ САМИЙ маршрут, що й кнопка (простори й дієслова — callbacks.ts NS / VERBS); маршрут —
 * лише ЕКРАН: перегляд або покроковий потік. Жоден інтент не виконує змін: «Створи всі накладні» відкриває перегляд
 * масового створення (w:all) з кнопкою підтвердження, «нова партія» / «прийняти» — покроковий потік із підтвердженням
 * (§5.4). Простір підтверджень «cf» та інші дієслова поза INTERPRETER_ROUTES розбір НІКОЛИ не повертає (тест).
 *
 * Правила (обидва словники застосовуються завжди — користувачі змішують мови; locale зарезервовано):
 *  0. Заперечена дія («не створюй накладні», «не надсилай інвойси», «don't create waybills») → null.
 *  1. Довідка («допомога», «help») і «меню» — лише без інших сигналів.
 *  2. Сильні групи — фінанси / документи й накладні / склад; дві різні групи в одній фразі → null («створи накладні і
 *     покажи оборот»).
 *  3. Фінанси: «прибуток замовлення 1001» → f:o:1001; топ товарів → f:top; витрати на доставку → f:ship; на виробництво →
 *     f:prod; звіти → f:rep; експорт → f:exp; «фінанси» → f:m; решта (оборот, прибуток, «скільки заробили») → f:sum:<період>
 *     (типово — today).
 *  4. Накладні й документи: «чекають накладної / без накладної» → o:wait; з номером інвойс / етикетка / «документи» →
 *     документи замовлення w:doc:<номер>; без номера — документи черги пакування (w:inv / w:lbl — лише ПЕРЕГЛЯД із кнопкою
 *     «Надіслати») і лише на явний запит: дієслово («надішли / роздрукуй»), «всі» або множина без сторонніх слів
 *     («інвойси», «скільки етикеток»); однина чи питання («що таке інвойс?», «етикетка порвалась», «label?») → null;
 *     «створи накладну для 1001» → w:new:1001 (перевірка перед створенням і кнопка підтвердження — екрани w:new / w:trk /
 *     w:doc приймають і номер замовлення, інтеграція ведучого); «накладна 1001» без дії → картка o:num:1001; «створи всі /
 *     створи накладні» → w:all; одна накладна без номера, країна чи «скільки накладних» → null; «накладні» → w:m.
 *  5. Замовлення: номер (#1001, «замовлення 1001») → o:num; «де посилка 1001» / «відстеження 1001» → w:trk:1001; країна в
 *     будь-якому відмінку → o:ctry:<ISO>; проблемні → o:prob; нові → o:new; оплачені / чекають → o:wait; «замовлення» → o:m.
 *  6. Склад: прийняти (зокрема «прийми партію») → s:rcv; нова партія → s:nb; партії / виробництво → s:b; матеріали →
 *     s:mat; низькі залишки → s:low;
 *     «скільки залишилося <товар>» → s:find:<терміни> (products.ts); «скільки залишилось?» → s:q; «склад» → s:m.
 *  7. Інакше / неоднозначно → null (ядро показує підказку й меню).
 */
import type { Locale } from "~/i18n/types";
import { NS, VERBS, type Route } from "../callbacks";
import { isBotFinancePeriod, type BotFinancePeriod } from "../finance/periods";
import { COUNTRY_CODES, detectCountries, isCountryWord } from "./countries";
import { EN_LEXICON } from "./lexicon.en";
import { UK_LEXICON } from "./lexicon.uk";
import type { Lexicon, PhraseTest, WordTest } from "./lexicon";
import { normalizeCommand, type Token } from "./normalize";
import { colourOf, extractProductTerms, sanitizeTerms } from "./products";

export interface Intent {
  /** Назва інтенту (латиниця, для тестів і журналу), напр. "orders.problems". */
  name: string;
  /** Маршрут екрана. Аргументи можуть бути довгими (пошуковий запит) — у кнопку вони не кодуються. */
  route: Route;
}

/** Приклади фраз для довідки (/help). */
export const INTERPRETER_EXAMPLES: Readonly<Record<Locale, readonly string[]>> = {
  uk: [
    "Створи всі накладні",
    "Покажи замовлення до Німеччини",
    "Скільки залишилося чорних тримачів?",
    "Скільки ми заробили сьогодні?",
    "Покажи проблемні замовлення",
    "Де посилка 1001?",
    "Надішли всі інвойси",
    "Низькі залишки",
  ],
  en: [
    "Create all waybills",
    "Show orders to Germany",
    // Код товару (SKU) знаходить позицію незалежно від мови назв каталогу (демо-каталог — українською; фінальний огляд, E10).
    "How many OT-PH-BLK are left?",
    "How much did we earn today?",
    "Show problem orders",
    "Where is parcel 1001?",
    "Send all invoices",
    "Low stock",
  ],
};

// ---------------------------------------------------------------------------------------------------------------
// Інтенти й маршрути
// ---------------------------------------------------------------------------------------------------------------

export const INTENT_NAMES = [
  "help",
  "menu",
  "finance.summary",
  "finance.order",
  "finance.top",
  "finance.shipping",
  "finance.production",
  "finance.reports",
  "finance.export",
  "finance.menu",
  "orders.byNumber",
  "orders.tracking",
  "orders.documents",
  "orders.byCountry",
  "orders.problems",
  "orders.new",
  "orders.waiting",
  "orders.menu",
  "waybills.createAll",
  "waybills.forOrder",
  "waybills.invoices",
  "waybills.labels",
  "waybills.menu",
  "stock.search",
  "stock.ask",
  "stock.low",
  "stock.batches",
  "stock.newBatch",
  "stock.materials",
  "stock.receive",
  "stock.menu",
] as const;
export type IntentName = (typeof INTENT_NAMES)[number];

/** Параметри інтенту (перевіряються buildIntent; модель ШІ в майбутньому — лише через той самий builder). */
export interface IntentParams {
  orderNumber?: string;
  country?: string;
  period?: BotFinancePeriod;
  productionDays?: "30" | "90" | "365";
  terms?: readonly string[];
}

/**
 * Маршрути, які може повернути розбір: лише екрани (перегляд, покроковий потік, перегляд перед підтвердженням).
 * «ns:verb»; простору підтверджень «cf» тут немає.
 */
export const INTERPRETER_ROUTES: ReadonlySet<string> = new Set([
  `${NS.help}:${VERBS.entry}`,
  `${NS.menu}:${VERBS.entry}`,
  `${NS.finance}:${VERBS.entry}`,
  `${NS.finance}:${VERBS.finance.summary}`,
  `${NS.finance}:${VERBS.finance.order}`,
  `${NS.finance}:${VERBS.finance.top}`,
  `${NS.finance}:${VERBS.finance.shipping}`,
  `${NS.finance}:${VERBS.finance.production}`,
  `${NS.finance}:${VERBS.finance.reports}`,
  `${NS.finance}:${VERBS.finance.exportMenu}`,
  `${NS.orders}:${VERBS.entry}`,
  `${NS.orders}:${VERBS.orders.byNumber}`,
  `${NS.orders}:${VERBS.orders.byCountry}`,
  `${NS.orders}:${VERBS.orders.problems}`,
  `${NS.orders}:${VERBS.orders.newest}`,
  `${NS.orders}:${VERBS.orders.waiting}`,
  `${NS.waybills}:${VERBS.entry}`,
  `${NS.waybills}:${VERBS.waybills.createAll}`,
  `${NS.waybills}:${VERBS.waybills.allInvoices}`,
  `${NS.waybills}:${VERBS.waybills.allLabels}`,
  // Інтеграція ведучого: накладна / відстеження / документи одного замовлення за номером (екран — перегляд, зміна — лише
  // кнопкою підтвердження людини).
  `${NS.waybills}:${VERBS.waybills.createOne}`,
  `${NS.waybills}:${VERBS.waybills.tracking}`,
  `${NS.waybills}:${VERBS.waybills.documents}`,
  `${NS.stock}:${VERBS.entry}`,
  `${NS.stock}:${VERBS.stock.search}`,
  `${NS.stock}:${VERBS.stock.askQuery}`,
  `${NS.stock}:${VERBS.stock.low}`,
  `${NS.stock}:${VERBS.stock.batches}`,
  `${NS.stock}:${VERBS.stock.newBatch}`,
  `${NS.stock}:${VERBS.stock.materials}`,
  `${NS.stock}:${VERBS.stock.receive}`,
]);

const ORDER_NUMBER_RE = /^\d{3,10}$/;
const route = (ns: string, verb: string, args: string[] = []): Route => ({ ns, verb, args });

/** Інтент за назвою й параметрами; недійсні параметри → null. Єдине місце, що будує маршрути розбору. */
export function buildIntent(name: IntentName, params: IntentParams = {}): Intent | null {
  const number = params.orderNumber && ORDER_NUMBER_RE.test(params.orderNumber) ? params.orderNumber : null;
  const period = params.period && isBotFinancePeriod(params.period) ? params.period : null;
  const make = (r: Route): Intent => ({ name, route: r });
  switch (name) {
    case "help":
      return make(route(NS.help, VERBS.entry));
    case "menu":
      return make(route(NS.menu, VERBS.entry));
    case "finance.summary":
      return make(route(NS.finance, VERBS.finance.summary, [period ?? "today"]));
    case "finance.order":
      return number ? make(route(NS.finance, VERBS.finance.order, [number])) : null;
    case "finance.top":
      return make(route(NS.finance, VERBS.finance.top, [period ?? "month"]));
    case "finance.shipping":
      return make(route(NS.finance, VERBS.finance.shipping, [period ?? "month"]));
    case "finance.production":
      return make(route(NS.finance, VERBS.finance.production, params.productionDays ? [params.productionDays] : []));
    case "finance.reports":
      return make(route(NS.finance, VERBS.finance.reports));
    case "finance.export":
      return make(route(NS.finance, VERBS.finance.exportMenu));
    case "finance.menu":
      return make(route(NS.finance, VERBS.entry));
    case "orders.byNumber":
      return number ? make(route(NS.orders, VERBS.orders.byNumber, [number])) : null;
    case "orders.tracking":
      return number ? make(route(NS.waybills, VERBS.waybills.tracking, [number])) : null;
    case "orders.documents":
      return number ? make(route(NS.waybills, VERBS.waybills.documents, [number])) : null;
    case "waybills.forOrder":
      return number ? make(route(NS.waybills, VERBS.waybills.createOne, [number])) : null;
    case "orders.byCountry": {
      const code = params.country?.toUpperCase();
      return code && COUNTRY_CODES.has(code) ? make(route(NS.orders, VERBS.orders.byCountry, [code])) : null;
    }
    case "orders.problems":
      return make(route(NS.orders, VERBS.orders.problems));
    case "orders.new":
      return make(route(NS.orders, VERBS.orders.newest));
    case "orders.waiting":
      return make(route(NS.orders, VERBS.orders.waiting));
    case "orders.menu":
      return make(route(NS.orders, VERBS.entry));
    case "waybills.createAll":
      return make(route(NS.waybills, VERBS.waybills.createAll));
    case "waybills.invoices":
      return make(route(NS.waybills, VERBS.waybills.allInvoices));
    case "waybills.labels":
      return make(route(NS.waybills, VERBS.waybills.allLabels));
    case "waybills.menu":
      return make(route(NS.waybills, VERBS.entry));
    case "stock.search": {
      const terms = sanitizeTerms(params.terms ?? []);
      return terms.length > 0 ? make(route(NS.stock, VERBS.stock.search, terms)) : null;
    }
    case "stock.ask":
      return make(route(NS.stock, VERBS.stock.askQuery));
    case "stock.low":
      return make(route(NS.stock, VERBS.stock.low));
    case "stock.batches":
      return make(route(NS.stock, VERBS.stock.batches));
    case "stock.newBatch":
      return make(route(NS.stock, VERBS.stock.newBatch));
    case "stock.materials":
      return make(route(NS.stock, VERBS.stock.materials));
    case "stock.receive":
      return make(route(NS.stock, VERBS.stock.receive));
    case "stock.menu":
      return make(route(NS.stock, VERBS.entry));
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Сигнали фрази
// ---------------------------------------------------------------------------------------------------------------

const LEXICONS: readonly Lexicon[] = [UK_LEXICON, EN_LEXICON];
type WordKey = { [K in keyof Lexicon]: Lexicon[K] extends WordTest ? K : never }[keyof Lexicon];
type PhraseKey = { [K in keyof Lexicon]: Lexicon[K] extends PhraseTest ? (Lexicon[K] extends WordTest ? never : K) : never }[keyof Lexicon];

const WORD_KEYS: readonly WordKey[] = [
  "create",
  "send",
  "all",
  "show",
  "waybill",
  "waybillPlural",
  "invoice",
  "label",
  "invoicePlural",
  "labelPlural",
  "document",
  "negation",
  "order",
  "parcel",
  "where",
  "track",
  "problem",
  "fresh",
  "paid",
  "waiting",
  "without",
  "stock",
  "low",
  "batch",
  "material",
  "receive",
  "finance",
  "financeMenu",
  "top",
  "product",
  "shipping",
  "cost",
  "report",
  "exportWord",
  "menu",
  "today",
  "yesterday",
  "week",
  "month",
  "year",
  "previous",
];
const PHRASE_KEYS: readonly PhraseKey[] = ["howMany", "runningOut", "help"];

type Signals = Record<WordKey | PhraseKey, boolean>;

function signalsOf(words: readonly string[]): Signals {
  const out = {} as Signals;
  for (const k of WORD_KEYS) out[k] = LEXICONS.some((l) => words.some(l[k]));
  for (const k of PHRASE_KEYS) out[k] = LEXICONS.some((l) => l[k](words));
  return out;
}

/** Слово розпізнане словниками (сигнал, службове, число, частина назви країни). Колір — НЕ розпізнаний (зміст пошуку). */
function isKnownWord(word: string): boolean {
  if (/^[#№]?\d+$/.test(word) || word === "#" || word === "№") return true;
  for (const l of LEXICONS) {
    if (l.filler.has(word)) return true;
    for (const k of WORD_KEYS) if (l[k](word)) return true;
    for (const k of PHRASE_KEYS) if (l[k]([word])) return true;
  }
  return isCountryWord(word);
}

/** Номери замовлень (3–10 цифр; «#1001», «№ 1001») і чи позначено їх явно (# / №). */
function orderNumbersOf(tokens: readonly Token[]): { numbers: string[]; explicit: boolean } {
  const numbers: string[] = [];
  let explicit = false;
  tokens.forEach((t, i) => {
    const m = /^([#№])?(\d{3,10})$/.exec(t.word);
    if (m) {
      if (!numbers.includes(m[2]!)) numbers.push(m[2]!);
      if (m[1]) explicit = true;
    } else if ((t.word === "#" || t.word === "№") && /^\d{3,10}$/.test(tokens[i + 1]?.word ?? "")) {
      explicit = true;
    }
  });
  return { numbers, explicit };
}

/** Період фінансів з фрази (null — не названо). */
function periodOf(words: readonly string[], s: Signals): BotFinancePeriod | null {
  const days = words.find((w, i) => /^(?:7|30)$/.test(w) && /^(?:днів|дні|день|days|day)$/.test(words[i + 1] ?? ""));
  if (days) return days === "7" ? "d7" : "d30";
  if (s.today) return "today";
  if (s.yesterday) return "yesterday";
  if (s.week) return s.previous ? "lastWeek" : "week";
  if (s.month) return s.previous ? "lastMonth" : "month";
  if (s.year) return s.previous ? "lastYear" : "year";
  return null;
}

/** Однина «нова / нову / new» (нова партія), на відміну від «нові партії» (перелік). */
const SINGULAR_NEW: ReadonlySet<string> = new Set(["нова", "нову", "новою", "new"]);

// ---------------------------------------------------------------------------------------------------------------
// Розбір
// ---------------------------------------------------------------------------------------------------------------

export function parseCommand(text: string, locale: Locale): Intent | null {
  void locale;
  const n = normalizeCommand(text);
  if (!n) return null;
  const countries = detectCountries(n.parts);
  // Слова назви знайденої країни не дають інших сигналів («замовлення в Малі» — не «малі залишки»).
  const countryWords = new Set(countries.codes.length === 1 ? countries.words : []);
  const tokens = n.tokens.filter((t) => !t.word.split("-").every((p) => countryWords.has(p)));
  const words = tokens.map((t) => t.word);
  const s = signalsOf(words);
  const nums = orderNumbersOf(tokens);
  const period = periodOf(words, s);
  const unknown = words.filter((w) => !isKnownWord(w));
  const one = (name: IntentName, params: IntentParams = {}) => buildIntent(name, params);
  const single = nums.numbers.length === 1 ? nums.numbers[0]! : null;

  // Сильні групи.
  const financeProd = s.cost && s.batch;
  const financeShip = s.cost && s.shipping;
  const finance = s.finance || s.financeMenu || financeProd || financeShip || s.report || s.exportWord || (s.top && s.product);
  const docs = s.invoice || s.label || s.document || (s.waybill && (s.create || s.all || s.send));
  const stock = s.stock || s.low || s.runningOut || s.material || s.receive || (s.batch && !s.cost);
  const groups = [finance, docs, stock].filter(Boolean).length;

  // 0. Заперечена дія («не створюй накладні», «не надсилай інвойси», «don't create waybills») — не команда: розбір не
  //    відкриває навіть перегляд дії.
  if (s.negation && (s.create || s.send || s.receive)) return null;

  // 1. Довідка й меню — лише без інших сигналів.
  if (s.help && groups === 0 && !s.order && !s.waybill && nums.numbers.length === 0) return one("help");
  if (s.menu && groups === 0 && !s.order && !s.waybill && unknown.length === 0) return one("menu");

  // 2. Дві різні групи — неоднозначно.
  if (groups > 1) return null;

  // 3. Фінанси.
  if (finance) {
    if (nums.numbers.length > 0 && (nums.explicit || s.order)) return single ? one("finance.order", { orderNumber: single }) : null;
    if (s.exportWord) return one("finance.export");
    if (s.top && (s.product || s.finance)) return one("finance.top", period ? { period } : {});
    if (financeShip) return one("finance.shipping", period ? { period } : {});
    if (financeProd) {
      const days = period === "month" || period === "lastMonth" || period === "d30" ? "30" : period === "year" || period === "lastYear" ? "365" : undefined;
      return one("finance.production", days ? { productionDays: days } : {});
    }
    if (s.report && !period && !s.finance) return one("finance.reports");
    // «Фінанси» без періоду й без інших грошових слів — розділ (меню), інакше — підсумок за період.
    const moneyWords = words.filter((w) => LEXICONS.some((l) => l.finance(w)) && !LEXICONS.some((l) => l.financeMenu(w)));
    if (s.financeMenu && !period && moneyWords.length === 0 && unknown.length === 0 && !s.top && !s.report) return one("finance.menu");
    return one("finance.summary", period ? { period } : {});
  }

  // 4. Замовлення, що чекають накладної; документи й накладні.
  if (s.without && s.problem) return null; // «без проблем» — фільтра «без проблем» немає
  if (((s.waiting && (s.waybill || s.paid || s.order)) || (s.without && s.waybill)) && !s.create && !s.invoice && !s.label) {
    return countries.codes.length === 0 && nums.numbers.length === 0 ? one("orders.waiting") : null;
  }
  if (s.invoice || s.label || s.document) {
    if (s.invoice && s.label) return null;
    if (nums.numbers.length > 0) return single ? one("orders.documents", { orderNumber: single }) : null;
    // «Документи» без номера — неоднозначно (документи замовлення чи черги пакування).
    if (countries.codes.length > 0 || !(s.invoice || s.label)) return null;
    // Документи черги пакування (з персональними даними) — лише ПЕРЕГЛЯД із кнопкою «Надіслати», і то на явний запит:
    // дієслово («надішли», «роздрукуй»), «всі» або множина без сторонніх слів («інвойси», «скільки етикеток»).
    // Однина чи питання («що таке інвойс?», «етикетка порвалась», «the invoice is wrong», «label?») — не команда.
    const plural = s.invoice ? s.invoicePlural : s.labelPlural;
    if (!(s.send || s.all || (plural && unknown.length === 0))) return null;
    return one(s.invoice ? "waybills.invoices" : "waybills.labels");
  }
  if (s.waybill) {
    // «створи накладну для 1001» → w:new (перевірка й підтвердження); «накладна 1001» без дії → картка замовлення.
    if (nums.numbers.length > 0) {
      if (!single) return null;
      return one(s.track || s.where ? "orders.tracking" : s.create ? "waybills.forOrder" : "orders.byNumber", { orderNumber: single });
    }
    if (s.howMany || countries.codes.length > 0) return null;
    if (s.create && (s.all || s.waybillPlural)) return one("waybills.createAll");
    if (s.create || s.all || s.send) return null;
    return unknown.length === 0 ? one("waybills.menu") : null;
  }

  // 5. Замовлення.
  if (countries.ambiguous && countries.codes.length > 0) return null;
  if (!stock && nums.numbers.length > 0) {
    if (!single) return null;
    // «статус замовлення 1001» — картка (статус замовлення); «де посилка / відстеження / track 1001» — відстеження.
    const tracking = s.where || s.parcel || (s.track && !s.order);
    if (nums.explicit || s.order || tracking || unknown.length === 0) return one(tracking ? "orders.tracking" : "orders.byNumber", { orderNumber: single });
    return null;
  }
  if (!stock && countries.codes.length === 1) return one("orders.byCountry", { country: countries.codes[0]! });
  if (!stock) {
    if (s.problem) return one("orders.problems");
    if (s.fresh && !s.batch && (s.order || unknown.length === 0)) return one("orders.new");
    if ((s.paid || s.waiting) && (s.order || unknown.length === 0)) return one("orders.waiting");
    if (s.order && period === "today") return one("orders.new");
    if (s.order && unknown.length === 0) return one("orders.menu");
  }

  // 6. Склад і виробництво. «Прийми партію» — приймання (s:rcv пропонує й приймання з виробничої партії), не перелік партій.
  const subs = [s.receive, s.batch && !s.receive, s.material, s.low || s.runningOut].filter(Boolean).length;
  if (subs > 1) return null;
  if (s.receive) return one("stock.receive");
  if (s.batch) return s.create || words.some((w) => SINGULAR_NEW.has(w)) ? one("stock.newBatch") : one("stock.batches");
  if (s.material) return one("stock.materials");
  if (s.low || s.runningOut) return one("stock.low");
  if (s.stock || s.howMany) {
    // Терміни товару — лише невідомі словникам слова, кольори й коди (з цифрами).
    const terms = extractProductTerms(tokens.filter((t) => !isKnownWord(t.word) || colourOf(t.word) !== null || /\d/.test(t.word)));
    if (terms.length > 0) return one("stock.search", { terms });
    return s.howMany ? one("stock.ask") : one("stock.menu");
  }
  return null;
}
