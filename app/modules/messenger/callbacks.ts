/**
 * Етап 8 (S8-0): маршрути бота й кодек даних кнопок (docs/stage8-design.md §7).
 *
 * Маршрут — `<простір>:<дієслово>[:<арг>…]`. У кнопці (Telegram callback_data) він має вміщатися в 1–64 БАЙТИ (T49),
 * тому аргументи — лише короткі ASCII-значення (uuid, номер замовлення, код країни, номер сторінки); довгий контекст
 * (фільтр, список, введене значення) зберігається на сервері (підтвердження / стан розмови).
 * Текстові команди (interpreter) повертають той самий маршрут, але без кодування в кнопку — межа байтів їх не стосується.
 *
 * Чистий модуль: без бази, React і мережі.
 */

/** Розділювач частин маршруту (заборонений усередині аргументів). */
export const ROUTE_SEP = ":";
/** Межа даних кнопки Telegram (T49): 1–64 байти. */
export const MAX_CALLBACK_BYTES = 64;

/** Простір імен (розділ) — латиниця нижнього регістру. */
const NS_RE = /^[a-z]{1,4}$/;
/** Дієслово — латиниця нижнього регістру й цифри. */
const VERB_RE = /^[a-z][a-z0-9]{0,7}$/;
/** Аргумент — ASCII без розділювача й пробілів (uuid, «#1001», «DE», «2», «today», «uk»). */
const ARG_RE = /^[A-Za-z0-9_.@#+-]{1,40}$/;

export interface Route {
  ns: string;
  verb: string;
  args: string[];
}

/** Простори імен розділів (S8-0; новий простір — рядок у §18 docs/stage8-design.md). */
export const NS = {
  menu: "m",
  orders: "o",
  waybills: "w",
  stock: "s",
  finance: "f",
  notify: "n",
  settings: "cfg",
  help: "h",
  confirm: "cf",
  /** Пріоритети власника (2026-12): комплектація працівником у Telegram. */
  picking: "pk",
  /** Пріоритети власника (2026-12): центр проблем (контроль доставки, сповіщення власнику). */
  problems: "pr",
} as const;
export type Namespace = (typeof NS)[keyof typeof NS];

/**
 * Канонічні дієслова розділів (S8-0). Пакети реалізують їх у своїх екранах; текстові команди (S8-2B) повертають саме
 * ці маршрути. Аргументи в дужках; «p» — номер сторінки (з 0).
 */
export const VERBS = {
  /** Вхід у будь-який розділ (кнопка меню / постійна клавіатура). */
  entry: "m",
  orders: {
    newest: "new", // (p) — отримані за 24 год
    waiting: "wait", // (p) — paid / awaiting_review / needs_correction
    problems: "prob", // (категорія?, p)
    byCountry: "ctry", // (ISO-код, p)
    byNumber: "num", // (номер) — пошук за точним номером
    askNumber: "find", // запит номера текстом
    card: "c", // (orderId)
    items: "it", // (orderId)
    delivery: "dlv", // (orderId) — дані доставки (персональні — лише on_request)
    check: "chk", // (orderId) — перевірка даних (сухий прогін / validateOrderById)
    editMenu: "ed", // (orderId)
    editField: "edf", // (orderId, поле)
    resync: "sync", // (orderId) → підтвердження
  },
  waybills: {
    createOne: "new", // (orderId) → перевірка → підтвердження
    createAll: "all", // перегляд масового створення → підтвердження
    bulkStatus: "bulk", // (operationId)
    reissue: "rei", // (shipmentId) → підтвердження
    cancel: "cnl", // (shipmentId) → підтвердження
    tracking: "trk", // (orderId)
    trackingRefresh: "trf", // (shipmentId)
    documents: "doc", // (orderId) — меню документів
    sendDocument: "dl", // (orderId, label|invoice|customs|own_invoice)
    allInvoices: "inv", // інвойси черги пакування частинами
    allLabels: "lbl", // етикетки черги пакування частинами
  },
  stock: {
    low: "low", // (p)
    askQuery: "q", // запит назви / SKU текстом
    search: "find", // (запит) — лише з текстових команд (довгий аргумент не в кнопці)
    item: "it", // (stockItemId)
    reservations: "res", // (stockItemId)
    materials: "mat", // (p)
    batches: "b", // (p)
    batch: "bat", // (batchId)
    newBatch: "nb", // покроково → підтвердження
    receive: "rcv", // покроково → підтвердження (склад / партія / матеріали)
  },
  finance: {
    summary: "sum", // (today|week|month|…)
    orderAsk: "ord", // запит номера
    order: "o", // (номер)
    top: "top", // (період)
    shipping: "ship", // (період)
    production: "prod", // (період)
    reports: "rep",
    exportMenu: "exp",
  },
  notify: {
    toggle: "t", // (тип)
    time: "time", // (HH:MM або «ask»)
    day: "day", // (today|yesterday)
  },
  settings: {
    language: "lang", // (uk|en)
    personalData: "pd",
    logout: "out", // → підтвердження
  },
  confirm: {
    yes: "y", // (confirmationId)
    no: "n", // (confirmationId)
  },
  picking: {
    queue: "q", // (p) — замовлення до збору (оплачені без накладної й черга пакування)
    card: "c", // (orderId) — картка збору: позиції з фото, комплектація, коробка, примітки
    take: "take", // (orderId) — взяти в роботу
    release: "rel", // (orderId) — відмовитися (повернути в чергу)
    picked: "pick", // (orderId) — комплектацію (збір товарів) підтверджено
    packed: "pack", // (orderId) → підтвердження
    missing: "miss", // (orderId[, номер позиції]) — немає товару
    problem: "prob", // (orderId[, причина]) — інша проблема
    note: "note", // (orderId) — коментар покупця (лише on_request, protect_content)
  },
  problems: {
    list: "l", // (пріоритет | all, p) — відкриті проблеми
    issue: "i", // (issueId) — проблема з історією
  },
} as const;

/** Кількість байтів рядка в UTF-8. */
export function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** Будує маршрут; кидає помилку, якщо частини недійсні або маршрут не вміщається в кнопку. */
export function encodeRoute(ns: string, verb: string, ...args: Array<string | number>): string {
  if (!NS_RE.test(ns)) throw new Error(`Invalid route namespace: ${ns}`);
  if (!VERB_RE.test(verb)) throw new Error(`Invalid route verb: ${verb}`);
  const parts = args.map(String);
  for (const a of parts) if (!ARG_RE.test(a)) throw new Error("Invalid route argument");
  const data = [ns, verb, ...parts].join(ROUTE_SEP);
  if (utf8Bytes(data) > MAX_CALLBACK_BYTES) throw new Error("Route does not fit a button (64 bytes)");
  return data;
}

/** Розбирає дані кнопки; недійсні (підроблені, застарілі формати) → null. */
export function decodeRoute(data: string): Route | null {
  if (typeof data !== "string" || data.length === 0 || utf8Bytes(data) > MAX_CALLBACK_BYTES) return null;
  const [ns, verb, ...args] = data.split(ROUTE_SEP);
  if (!ns || !verb || !NS_RE.test(ns) || !VERB_RE.test(verb)) return null;
  if (args.some((a) => !ARG_RE.test(a))) return null;
  return { ns, verb, args };
}

/** Чи допустимий рядок як аргумент маршруту (для перевірки перед побудовою кнопки). */
export function isRouteArg(value: string): boolean {
  return ARG_RE.test(value);
}
