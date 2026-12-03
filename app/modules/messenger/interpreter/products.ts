/**
 * Етап 8 (S8-2B): слова пошуку товару з текстової команди («Скільки залишилося чорних бугелів G4?» → black, бугел, g4;
 * docs/stage8-design.md §9) і правило збігу з назвою варіанта — ЧИСТИЙ модуль (без бази й мережі).
 *
 * Терміни:
 * - колір (прикметник у будь-якому роді, відмінку й числі: «чорний / чорних / чорною», «black») → ключ кольору
 *   ("black"); збігається з назвою, кольором або варіантом обома мовами («Чорні», «Black»);
 * - код моделі / SKU / штрихкод (є цифра: «G4», «10x2.5», «OT-PH-BLK», «4820000000017») — як є (нижній регістр);
 * - латинське слово — без англійської множини («capos» → «capo»), окрема велика літера («Model X» → «x») — як є;
 * - українське слово — основа без відмінкового закінчення (≥ 3 літери): «бугелів» → «бугел», «покришок» → «покриш».
 * Службові слова (скільки, залишилось, на складі, how many, left …) — не терміни.
 *
 * Збіг (matchesTerms): КОЖЕН термін збігається з якимсь словом назви: колір — точна форма кольору; термін до 2 символів
 * (g4, x) — слово цілком; інакше — слово назви починається з терміна («бугел» → «Бугель», «бугелі»).
 */
import { EN_LEXICON } from "./lexicon.en";
import { UK_LEXICON } from "./lexicon.uk";
import { splitWords, type Token } from "./normalize";

/** Найбільше термінів в одному запиті. */
export const MAX_PRODUCT_TERMS = 6;
/** Найдовший термін (символів). */
export const MAX_TERM_LENGTH = 40;

const HARD_ADJ = ["ий", "а", "е", "і", "ого", "ої", "ому", "ій", "им", "ою", "их", "ими", "у", "ім"];
const SOFT_ADJ = ["ій", "я", "є", "і", "ього", "ьої", "ьому", "ім", "ьою", "іх", "іми", "ю"];

interface ColourDef {
  key: string;
  uk: string;
  en: string;
  /** Основи твердої групи («чорн» + ий / а / их …). */
  hard?: readonly string[];
  /** Основи м'якої групи («син» + ій / я / ього …). */
  soft?: readonly string[];
  /** Незмінні українські форми («хакі»). */
  fixed?: readonly string[];
  english: readonly string[];
}

const COLOUR_DEFS: readonly ColourDef[] = [
  { key: "black", uk: "чорний", en: "black", hard: ["чорн"], english: ["black"] },
  { key: "white", uk: "білий", en: "white", hard: ["біл"], english: ["white"] },
  { key: "grey", uk: "сірий", en: "grey", hard: ["сір"], english: ["grey", "gray"] },
  { key: "red", uk: "червоний", en: "red", hard: ["червон"], english: ["red"] },
  { key: "blue", uk: "синій", en: "blue", soft: ["син"], hard: ["блакитн", "голуб"], english: ["blue", "navy"] },
  { key: "green", uk: "зелений", en: "green", hard: ["зелен"], english: ["green"] },
  { key: "yellow", uk: "жовтий", en: "yellow", hard: ["жовт"], english: ["yellow"] },
  { key: "orange", uk: "помаранчевий", en: "orange", hard: ["помаранчев", "оранжев"], english: ["orange"] },
  { key: "pink", uk: "рожевий", en: "pink", hard: ["рожев"], english: ["pink"] },
  { key: "purple", uk: "фіолетовий", en: "purple", hard: ["фіолетов", "бузков"], english: ["purple", "violet", "lilac"] },
  { key: "brown", uk: "коричневий", en: "brown", hard: ["коричнев"], english: ["brown"] },
  { key: "beige", uk: "бежевий", en: "beige", hard: ["бежев"], english: ["beige"] },
  { key: "gold", uk: "золотий", en: "gold", hard: ["золот", "золотист"], english: ["gold", "golden"] },
  { key: "silver", uk: "срібний", en: "silver", hard: ["срібн", "сріблист"], english: ["silver"] },
  { key: "transparent", uk: "прозорий", en: "transparent", hard: ["прозор"], english: ["transparent", "clear"] },
  { key: "khaki", uk: "хакі", en: "khaki", fixed: ["хакі"], english: ["khaki"] },
];

interface Colour {
  key: string;
  label: { uk: string; en: string };
  /** Усі форми (українські відмінки + англійські слова). */
  forms: ReadonlySet<string>;
}

export const COLOURS: readonly Colour[] = COLOUR_DEFS.map((d) => ({
  key: d.key,
  label: { uk: d.uk, en: d.en },
  forms: new Set([
    ...(d.hard ?? []).flatMap((s) => HARD_ADJ.map((e) => s + e)),
    ...(d.soft ?? []).flatMap((s) => SOFT_ADJ.map((e) => s + e)),
    ...(d.fixed ?? []),
    ...d.english,
  ]),
}));

const COLOUR_BY_KEY = new Map(COLOURS.map((c) => [c.key, c]));

/** Ключ кольору для слова (будь-яка форма обома мовами) або null. */
export function colourOf(word: string): string | null {
  for (const c of COLOURS) if (c.forms.has(word)) return c.key;
  return null;
}

/** Назва кольору для показу («чорний» / «black»); не колір → null. */
export function colourLabel(term: string, locale: "uk" | "en"): string | null {
  return COLOUR_BY_KEY.get(term)?.label[locale] ?? null;
}

/** Відмінкові закінчення (довші — першими); основа після відкидання — щонайменше 3 літери. */
const UK_ENDINGS = [
  "ами",
  "ями",
  "ові",
  "еві",
  "ого",
  "ому",
  "ими",
  "іми",
  "ів",
  "їв",
  "ей",
  "ою",
  "ею",
  "єю",
  "ом",
  "ем",
  "єм",
  "ам",
  "ям",
  "ах",
  "ях",
  "ий",
  "ій",
  "ої",
  "их",
  "іх",
  "им",
  "ім",
  "ок",
  "ек",
  "а",
  "я",
  "о",
  "е",
  "є",
  "у",
  "ю",
  "і",
  "и",
  "ї",
  "ь",
  "й",
];

/** Основа українського слова (одне закінчення, основа ≥ 3 літер). */
export function ukStem(word: string): string {
  const chars = Array.from(word);
  for (const e of UK_ENDINGS) {
    const len = Array.from(e).length;
    if (word.endsWith(e) && chars.length - len >= 3) return chars.slice(0, chars.length - len).join("");
  }
  return word;
}

/** Англійське слово без множини: boxes → box, batteries → battery, capos → capo (але «glass» лишається). */
export function enStem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && /(?:ss|x|z|ch|sh)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/** Слова, що не є термінами пошуку товару (крім службових слів словників). */
const NOT_TERMS: ReadonlySet<string> = new Set([
  "модель",
  "моделі",
  "моделей",
  "колір",
  "кольору",
  "кольорі",
  "кольором",
  "шт",
  "штук",
  "штуки",
  "штука",
  "одиниць",
  "пошук",
  "шукай",
  "model",
  "models",
  "colour",
  "color",
  "units",
  "unit",
  "pieces",
  "piece",
  "pcs",
  "search",
  "stock",
  "left",
]);

/** Слово — службове для пошуку товару (будь-якою мовою). */
function isServiceWord(word: string): boolean {
  if (NOT_TERMS.has(word)) return true;
  for (const lex of [UK_LEXICON, EN_LEXICON]) {
    if (lex.filler.has(word) || lex.show(word) || lex.stock(word) || lex.product(word) || lex.howMany([word])) return true;
  }
  return false;
}

const LATIN = /^[a-z][a-z'.-]*$/;
const HAS_DIGIT = /\d/;

/**
 * Терміни пошуку товару з тексту (той самий поділ на слова, що й у команд). Колір → ключ, код — як є, решта — основа.
 * Без повторів, не більше MAX_PRODUCT_TERMS.
 */
export function extractProductTerms(input: string | readonly Token[]): string[] {
  const tokens = typeof input === "string" ? splitWords(input) : input;
  const out: string[] = [];
  for (const t of tokens) {
    const w = t.word;
    if (!w || isServiceWord(w)) continue;
    let term: string | null;
    const colour = colourOf(w);
    if (colour) term = colour;
    else if (HAS_DIGIT.test(w)) term = w.replace(/^[#№]+/, "");
    else if (LATIN.test(w)) term = w.length === 1 ? (t.raw !== w ? w : null) : enStem(w);
    else if (/^\p{L}+$/u.test(w.replace(/'/g, ""))) term = Array.from(w).length >= 2 ? ukStem(w) : null;
    else term = null;
    if (!term) continue;
    const clipped = Array.from(term).slice(0, MAX_TERM_LENGTH).join("");
    if (!out.includes(clipped)) out.push(clipped);
    if (out.length >= MAX_PRODUCT_TERMS) break;
  }
  return out;
}

/** Терміни з аргументів маршруту s:find (текстова команда): лише безпечні рядки, без повторів. */
export function sanitizeTerms(args: readonly string[]): string[] {
  const out: string[] = [];
  for (const a of args) {
    const v = String(a).trim().toLowerCase();
    if (!v || Array.from(v).length > MAX_TERM_LENGTH || !/^[\p{L}\p{N}'.#№-]+$/u.test(v)) continue;
    if (!out.includes(v)) out.push(v);
    if (out.length >= MAX_PRODUCT_TERMS) break;
  }
  return out;
}

/** Слова назви варіанта (товар, варіант, SKU, штрихкод, модель, колір): цілі слова й частини за дефісом. */
export function haystackWords(fields: ReadonlyArray<string | null | undefined>): string[] {
  const tokens = splitWords(fields.filter((f): f is string => Boolean(f)).join(" "));
  const words = new Set<string>();
  for (const t of tokens) {
    words.add(t.word);
    if (t.word.includes("-")) for (const p of t.word.split("-")) if (p) words.add(p);
  }
  return [...words];
}

/** Чи збігається термін зі словами назви (див. заголовок модуля). */
export function termMatches(term: string, words: readonly string[]): boolean {
  const colour = COLOUR_BY_KEY.get(term);
  if (colour) return words.some((w) => colour.forms.has(w));
  if (Array.from(term).length <= 2) return words.includes(term);
  return words.some((w) => w.startsWith(term));
}

/** Усі терміни збігаються (порожній перелік — ні). */
export function matchesTerms(terms: readonly string[], words: readonly string[]): boolean {
  return terms.length > 0 && terms.every((t) => termMatches(t, words));
}

/** Терміни для показу людині: колір — назвою мовою чату, решта — як є. */
export function describeTerms(terms: readonly string[], locale: "uk" | "en"): string {
  return terms.map((t) => colourLabel(t, locale) ?? t).join(" ");
}
