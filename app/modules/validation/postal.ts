import type { CountryRule } from "./types";

/**
 * Нормалізація поштового індексу.
 *
 * Дозволено лише зміну регістру, пробілів і розташування дефіса.
 * Цифри й літери індексу ніколи не додаються, не видаляються і не замінюються. Єдиний виняток — позначка країни ПЕРЕД
 * індексом («D-10115», «CZ-110 00»: Shopify приймає такі індекси в Checkout): вона не частина індексу й прибирається лише
 * тоді, коли решта повністю відповідає формату тієї самої країни.
 */

export interface PostalNormalization {
  value: string;
  changed: boolean;
}

/** Прибирає пробіли й дефіси — «скелет» індексу, який не можна змінювати. */
function skeleton(value: string): string {
  return value.replace(/[\s-]/g, "");
}

/** true, якщо `to` відрізняється від `from` лише регістром, пробілами та дефісами. */
export function isFormatOnlyPostalChange(from: string, to: string): boolean {
  return skeleton(from.toUpperCase()) === skeleton(to.toUpperCase());
}

const insertAt = (s: string, index: number, sep: string) => `${s.slice(0, index)}${sep}${s.slice(index)}`;

type Reformatter = (compact: string) => string | null;

const spaceBeforeLast3: Reformatter = (s) => (/^[A-Z0-9]{5,7}$/.test(s) ? insertAt(s, s.length - 3, " ") : null);
const digits5As3Space2: Reformatter = (s) => (/^\d{5}$/.test(s) ? insertAt(s, 3, " ") : null);

/** Відомі переформатувальники за країною. Вхід — індекс без пробілів і дефісів. */
const REFORMATTERS: Readonly<Record<string, Reformatter>> = {
  GB: spaceBeforeLast3,
  CA: (s) => (/^[A-Z]\d[A-Z]\d[A-Z]\d$/.test(s) ? insertAt(s, 3, " ") : null),
  NL: (s) => (/^\d{4}[A-Z]{2}$/.test(s) ? insertAt(s, 4, " ") : null),
  PL: (s) => (/^\d{5}$/.test(s) ? insertAt(s, 2, "-") : null),
  PT: (s) => (/^\d{7}$/.test(s) ? insertAt(s, 4, "-") : null),
  JP: (s) => (/^\d{7}$/.test(s) ? insertAt(s, 3, "-") : null),
  IE: (s) => (/^[A-Z0-9]{7}$/.test(s) ? insertAt(s, 3, " ") : null),
  SE: digits5As3Space2,
  CZ: digits5As3Space2,
  SK: digits5As3Space2,
  BR: (s) => (/^\d{8}$/.test(s) ? insertAt(s, 5, "-") : null),
};

/**
 * Літери, які покупці пишуть перед індексом, крім коду ISO2: переліки — zip_regex Shopify «worldwide» 4.0.2
 * (data/regions/<CC>.yml, правила адрес Shopify Checkout).
 */
const COUNTRY_MARKS: Readonly<Record<string, readonly string[]>> = {
  DE: ["D"], FR: ["F"], IT: ["I"], ES: ["E"], BE: ["B"], AT: ["A"], PT: ["P"], EE: ["EST"], HU: ["H"], SI: ["SLO"],
  LU: ["L"], NO: ["N"], LI: ["FL"], RS: ["SRB"], BA: ["BIH"],
};

/** «D-10115» → «10115»; позначки країни немає → null. */
function withoutCountryMark(value: string, countryCode: string): string | null {
  const mark = [countryCode, ...(COUNTRY_MARKS[countryCode] ?? [])].find((m) => value.startsWith(m) && /^[ -]?\d/.test(value.slice(m.length)));
  return mark ? value.slice(mark.length).replace(/^[ -]/, "") : null;
}

const patternCache = new Map<string, RegExp | null>();
const PATTERN_CACHE_LIMIT = 500;
/** Індекси коротші; довші значення не перевіряються регулярним виразом (захист від надмірного часу перевірки). */
export const MAX_POSTAL_LENGTH = 20;

/**
 * Безпечний підмножина регулярних виразів для індексів (шаблони вносить власник — захист від «зависання»
 * сервера, ReDoS): без необмежених повторів (+, *, {n,}), без зворотних посилань і lookaround.
 * Індекси мають фіксовану довжину, тож {n} / {n,m} і ? достатньо.
 */
export function isSafePostalPattern(pattern: string): boolean {
  if (/\\[1-9]|\\k<|\(\?<?[=!]/.test(pattern)) return false;
  // Необмежені повтори: + або * (не всередині [...]) та {n,}.
  const withoutClasses = pattern.replace(/\[(?:\\.|[^\]\\])*\]/g, "C").replace(/\\./g, "E");
  if (/[+*]/.test(withoutClasses)) return false;
  if (/\{\d+,\}/.test(withoutClasses)) return false;
  // Повтор групи ({n}/{n,m} після «)») — навіть обмежений повтор альтернатив, що перекриваються, дає
  // експоненційний час. Групу можна лише зробити необов'язковою («?»).
  if (/\)\{/.test(withoutClasses)) return false;
  return true;
}

/** Компілює шаблон країни для ПОВНОГО збігу. Некоректний або небезпечний шаблон → null (перевірка неможлива). */
export function compilePostalPattern(pattern: string): RegExp | null {
  if (patternCache.has(pattern)) return patternCache.get(pattern) ?? null;
  let re: RegExp | null;
  try {
    re = isSafePostalPattern(pattern) ? new RegExp(`^(?:${pattern})$`) : null;
  } catch {
    re = null;
  }
  if (patternCache.size >= PATTERN_CACHE_LIMIT) patternCache.clear();
  patternCache.set(pattern, re);
  return re;
}

/** Країна без індексів: індекс не обов'язковий і формат не перевіряється. */
export function countryHasNoPostalCodes(rule: CountryRule | undefined): boolean {
  return rule !== undefined && !rule.postalCodeRequired && rule.postalCodePattern === null;
}

export function normalizePostalCode(raw: string, rule: CountryRule | undefined): PostalNormalization {
  // Для країн без індексів значення не чіпаємо.
  if (countryHasNoPostalCodes(rule)) return { value: raw, changed: false };

  const base = raw.replace(/\s+/g, " ").trim().toUpperCase();
  let value = base;

  const pattern = rule?.postalCodePattern ? compilePostalPattern(rule.postalCodePattern) : null;
  if (rule && pattern && base.length <= MAX_POSTAL_LENGTH && !pattern.test(base)) {
    const country = rule.countryCode.trim().toUpperCase();
    const reformat = REFORMATTERS[country];
    /** Індекс у форматі країни: як є або переформатований; інакше null. */
    const fitted = (code: string): string | null => {
      if (pattern.test(code)) return code;
      const candidate = reformat?.(skeleton(code)) ?? null;
      // Застосовуємо лише якщо результат повністю відповідає шаблону і символи індексу ті самі.
      return candidate !== null && pattern.test(candidate) && isFormatOnlyPostalChange(code, candidate) ? candidate : null;
    };
    const unmarked = withoutCountryMark(base, country);
    value = fitted(base) ?? (unmarked === null ? null : fitted(unmarked)) ?? base;
  }

  return { value, changed: value !== raw };
}

/** Чи відповідає індекс шаблону країни. null — перевірити неможливо (немає шаблону). */
export function matchesPostalPattern(value: string, rule: CountryRule | undefined): boolean | null {
  if (!rule?.postalCodePattern) return null;
  const re = compilePostalPattern(rule.postalCodePattern);
  if (!re) return null;
  if (value.length > MAX_POSTAL_LENGTH) return false;
  return re.test(value);
}
