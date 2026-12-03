/**
 * Етап 8 (S8-2B): спільна форма словників розбору фраз (uk — lexicon.uk.ts, en — lexicon.en.ts; docs/stage8-design.md
 * §9). Чистий модуль: перевірки слів — точні форми або основи з обмеженим закінченням (відмінки й числа української
 * без морфологічного словника). Слова вже нормалізовані (normalize.ts: нижній регістр, апостроф «'»).
 */

/** Перевірка одного слова. */
export type WordTest = (word: string) => boolean;
/** Перевірка фрази (усі слова команди; напр. «how many»). */
export type PhraseTest = (words: readonly string[]) => boolean;

/** Точні форми. */
export function exact(words: readonly string[]): WordTest {
  const set = new Set(words);
  return (w) => set.has(w);
}

/**
 * Основи: слово починається з основи, а «закінчення» після неї — не довше за maxTail символів («накладн» + «их»).
 * Обмеження закінчення відсікає довгі слова зі спільним початком.
 */
export function stem(stems: readonly string[], maxTail = 4): WordTest {
  return (w) => stems.some((s) => w.startsWith(s) && Array.from(w).length - Array.from(s).length <= maxTail);
}

/** Будь-яка з перевірок. */
export function anyOf(...tests: WordTest[]): WordTest {
  return (w) => tests.some((t) => t(w));
}

/** Фраза містить слово, що проходить перевірку. */
export function hasWord(words: readonly string[], test: WordTest): boolean {
  return words.some(test);
}

/**
 * Словник однієї мови: групи слів, з яких складаються інтенти. Ключі однакові для uk і en; розбір застосовує ОБИДВА
 * словники (користувачі змішують мови).
 */
export interface Lexicon {
  /** Наказові / неозначені форми «створити» (не дієприкметники: «створено» — питання, не команда). */
  create: WordTest;
  /** «Надіслати / завантажити / роздрукувати» документи. */
  send: WordTest;
  /** «Всі», «масово». */
  all: WordTest;
  /** Нейтральні «покажи / знайди» (самі інтенту не задають). */
  show: WordTest;
  /** Накладна (будь-яка форма) і множина (для «створи накладні» без «всі»). */
  waybill: WordTest;
  waybillPlural: WordTest;
  invoice: WordTest;
  label: WordTest;
  /**
   * Множина «інвойси» / «етикетки» (invoices / labels): документи черги пакування без дієслова — лише множиною
   * («інвойси», «скільки етикеток»); однина без дієслова («що таке інвойс?») — не команда (фінальний огляд, B1 / C2).
   */
  invoicePlural: WordTest;
  labelPlural: WordTest;
  /** «Документи» / «documents» — документи одного замовлення за номером (w:doc; фінальний огляд, E5). */
  document: WordTest;
  /** Заперечення дії («не створюй», «don't send»): фраза із запереченою дією — не команда (фінальний огляд, C12). */
  negation: WordTest;
  order: WordTest;
  parcel: WordTest;
  where: WordTest;
  track: WordTest;
  problem: WordTest;
  /** «Нові» (замовлення за 24 год; з «партія» — нова партія). */
  fresh: WordTest;
  paid: WordTest;
  waiting: WordTest;
  without: WordTest;
  /** Залишки / наявність / склад. */
  stock: WordTest;
  /** «Скільки» / «how many». */
  howMany: PhraseTest;
  low: WordTest;
  /** «Закінчується» — низькі залишки й без слова «залишки». */
  runningOut: PhraseTest;
  batch: WordTest;
  material: WordTest;
  receive: WordTest;
  /** Гроші: оборот, виручка, прибуток, «заробили». */
  finance: WordTest;
  /** Саме слово «фінанси» (розділ). */
  financeMenu: WordTest;
  top: WordTest;
  product: WordTest;
  shipping: WordTest;
  cost: WordTest;
  report: WordTest;
  exportWord: WordTest;
  help: PhraseTest;
  menu: WordTest;
  today: WordTest;
  yesterday: WordTest;
  week: WordTest;
  month: WordTest;
  year: WordTest;
  /** «Минулий / попередній» (з тижнем / місяцем / роком). */
  previous: WordTest;
  /** Службові слова (прийменники, ввічливість, займенники) — не задають інтент і не є словами пошуку товару. */
  filler: ReadonlySet<string>;
}
