/**
 * Нормалізація назви товару / SKU для порівняння (без регістру, зайвих пробілів і різниці тире/лапок).
 * Чиста функція: імпорт налаштувань (розділ products) і звірка з накладними Nova Post.
 */
export function normalizeCatalogName(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\u2018\u2019\u201A\u201B\u02BC\u0060\u00B4]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u00AB\u00BB]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase("uk");
}
