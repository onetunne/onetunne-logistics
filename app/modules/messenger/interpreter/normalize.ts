/**
 * Етап 8 (S8-2B): нормалізація тексту команди для розбору фраз (docs/stage8-design.md §9) — ЧИСТА функція: без бази,
 * мережі й ШІ.
 *
 * - Юнікод NFC; усі види апострофа (ʼ ’ ‘ ` ´ ′) → «'» (у словниках і назвах країн — теж «'»).
 * - Розділювачі: усе, крім літер, цифр, «'», «#», «№», «.», «-» (емодзі, розділові знаки, лапки → пробіл); «.», «-», «'»
 *   на краях слова прибираються («G4?» → «g4», «1001.» → «1001», «'тримач'» → «тримач»), усередині — лишаються
 *   («10x2.5», «OT-PH-BLK», «об'єднані»).
 * - Слова — нижній регістр (toLowerCase: кирилиця й латиниця), поруч — слово як у тексті (для кодів ISO «DE» і назв,
 *   які розпізнаються лише з великої літери: «Того», «Малі»).
 * - parts — ті самі слова, розбиті за «-» («Коста-Рика» → «коста», «рика»; SKU «OT-PH-BLK» → «ot», «ph», «blk»).
 * Задовгий текст (> MAX_COMMAND_CHARS символів або > MAX_COMMAND_WORDS слів) — не команда (null): розбір не вгадує.
 */

/** Найдовша фраза, яку розбираємо як команду (довший текст — не команда). */
export const MAX_COMMAND_CHARS = 200;
/** Найбільше слів у команді. */
export const MAX_COMMAND_WORDS = 25;

/** Види апострофа в українських текстах і клавіатурах → «'». */
const APOSTROPHES = /[ʼ’‘`´′ʹ՚＇]/g;
/** Усе, що не літера, не цифра й не «' # № . -», — розділювач. */
const SEPARATORS = /[^\p{L}\p{N}'#№.-]+/gu;
/** «.», «-», «'» на краях слова. */
const EDGE = /^[.'-]+|[.'-]+$/g;

export interface Token {
  /** Нижній регістр, апостроф — «'». */
  word: string;
  /** Як у тексті (регістр збережено). */
  raw: string;
}

export interface NormalizedCommand {
  /** Слова (дефіс усередині слова зберігається). */
  tokens: Token[];
  /** Слова, розбиті за дефісом (для назв країн «Коста-Рика», «Гвінея-Бісау»). */
  parts: Token[];
}

/** Апострофи → «'» (без інших змін). */
export function normalizeApostrophes(value: string): string {
  return value.normalize("NFC").replace(APOSTROPHES, "'");
}

/** Слова тексту (той самий поділ, що й у команді) — для пошуку в назвах товарів (stock/search.ts). */
export function splitWords(value: string): Token[] {
  const out: Token[] = [];
  for (const chunk of normalizeApostrophes(value).replace(SEPARATORS, " ").split(/\s+/)) {
    const raw = chunk.replace(EDGE, "");
    if (raw) out.push({ raw, word: raw.toLowerCase() });
  }
  return out;
}

/** Частини слів за дефісом (слово без дефіса — як є). */
export function hyphenParts(tokens: readonly Token[]): Token[] {
  return tokens.flatMap((t) =>
    t.raw.includes("-")
      ? t.raw
          .split("-")
          .filter((p) => p.length > 0)
          .map((p) => ({ raw: p, word: p.toLowerCase() }))
      : [t],
  );
}

/** Текст → слова команди; порожній або задовгий текст → null. */
export function normalizeCommand(text: string): NormalizedCommand | null {
  if (typeof text !== "string") return null;
  if (Array.from(text).length > MAX_COMMAND_CHARS) return null;
  const tokens = splitWords(text);
  if (tokens.length === 0 || tokens.length > MAX_COMMAND_WORDS) return null;
  return { tokens, parts: hyphenParts(tokens) };
}

/** Чи починається слово з великої літери (як у тексті). */
export function isCapitalized(raw: string): boolean {
  const first = Array.from(raw)[0] ?? "";
  return first !== first.toLowerCase() && first === first.toUpperCase();
}
