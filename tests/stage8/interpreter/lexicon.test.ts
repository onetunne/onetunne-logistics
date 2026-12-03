/**
 * Етап 8 (S8-2B): словники розбору (docs/stage8-design.md §9) — країни (ISO-перелік, українські відмінки, псевдоніми,
 * неоднозначність), кольори в усіх родах / відмінках / числах обома мовами, основи іменників, коди моделей, правило збігу
 * з назвою варіанта, нормалізація (апострофи, емодзі, межі довжини). Чисті функції — без бази й мережі.
 */
import { describe, expect, it } from "vitest";
import { COUNTRY_CODES, COUNTRY_NAMES, detectCountries, ukAdjectiveForms, ukNounForms } from "~/modules/messenger/interpreter/countries";
import { MAX_COMMAND_CHARS, MAX_COMMAND_WORDS, normalizeCommand } from "~/modules/messenger/interpreter/normalize";
import {
  MAX_PRODUCT_TERMS,
  colourOf,
  describeTerms,
  extractProductTerms,
  haystackWords,
  matchesTerms,
  sanitizeTerms,
  ukStem,
} from "~/modules/messenger/interpreter/products";

const countryOf = (text: string) => detectCountries(normalizeCommand(text)!.parts);

describe("countries", () => {
  it("the list is ISO 3166-1 alpha-2 (+ XK) without deprecated codes", () => {
    expect(COUNTRY_CODES.size).toBeGreaterThanOrEqual(245);
    for (const code of COUNTRY_CODES) expect(code).toMatch(/^[A-Z]{2}$/);
    for (const old of ["UK", "SU", "YU", "DD", "ZR", "TP", "AN", "EU", "UN"]) expect(COUNTRY_CODES.has(old), old).toBe(false);
    expect(COUNTRY_CODES.has("XK")).toBe(true);
  });

  it("every country is recognised by its Ukrainian and English name (round trip over the whole list)", () => {
    const failures: string[] = [];
    for (const c of COUNTRY_NAMES) {
      for (const name of [c.uk, c.en]) {
        const r = countryOf(name);
        if (r.ambiguous || r.codes[0] !== c.code) failures.push(`${c.code}: ${name} → ${r.codes.join(",") || "∅"}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("Ukrainian case forms after до / в / у / з (genitive, accusative, locative, instrumental)", () => {
    const cases: Array<[string, string]> = [
      ["до Німеччини", "DE"], ["у Німеччині", "DE"], ["Німеччиною", "DE"], ["в Польщу", "PL"], ["з Польщі", "PL"], ["Польщею", "PL"],
      ["у Францію", "FR"], ["у Франції", "FR"], ["Францією", "FR"], ["в Італію", "IT"], ["до Литви", "LT"], ["у Литві", "LT"],
      ["в Канаду", "CA"], ["у Канаді", "CA"], ["до Ямайки", "JM"], ["на Ямайці", "JM"], ["в Мексиці", "MX"], ["до Китаю", "CN"],
      ["у Китаї", "CN"], ["до Ізраїлю", "IL"], ["в Ізраїлі", "IL"], ["з Тайваню", "TW"], ["до Кіпру", "CY"], ["на Кіпрі", "CY"],
      ["в Іраці", "IQ"], ["у Люксембурзі", "LU"], ["до Єгипту", "EG"], ["в Єгипті", "EG"], ["у Косові", "XK"], ["з Білорусі", "BY"],
      ["до Нідерландів", "NL"], ["у Нідерландах", "NL"], ["на Філіппінах", "PH"], ["до Великої Британії", "GB"], ["у Великій Британії", "GB"],
      ["до Сполучених Штатів Америки", "US"], ["у Сполучених Штатах", "US"], ["в Америку", "US"], ["до Південної Кореї", "KR"],
      ["з Північної Кореї", "KP"], ["до Чеської Республіки", "CZ"], ["в Чехії", "CZ"], ["до Нової Зеландії", "NZ"], ["в Перу", "PE"],
      ["у Монако", "MC"], ["до Коста-Рики", "CR"], ["у Коста-Риці", "CR"], ["до Шрі-Ланки", "LK"], ["на Шрі-Ланці", "LK"],
      ["до Південно-Африканської Республіки", "ZA"], ["до ПАР", "ZA"], ["до ОАЕ", "AE"], ["в Емірати", "AE"],
    ];
    for (const [text, code] of cases) expect(countryOf(text).codes, text).toEqual([code]);
  });

  it("the longest match wins; two countries or an ambiguous name → ambiguous", () => {
    expect(countryOf("Північна Корея").codes).toEqual(["KP"]);
    expect(countryOf("Корея").codes).toEqual(["KR"]);
    expect(countryOf("Екваторіальна Гвінея").codes).toEqual(["GQ"]);
    expect(countryOf("Гвінея").codes).toEqual(["GN"]);
    expect(countryOf("Демократична Республіка Конго").codes).toEqual(["CD"]);
    expect(countryOf("Конго")).toMatchObject({ ambiguous: true });
    expect(countryOf("Congo")).toMatchObject({ ambiguous: true });
    expect(countryOf("Німеччина і Польща")).toMatchObject({ ambiguous: true, codes: ["DE", "PL"] });
  });

  it("names that are ordinary words need a capital letter; common words are not countries", () => {
    expect(countryOf("до того").codes).toEqual([]);
    expect(countryOf("до Того").codes).toEqual(["TG"]);
    expect(countryOf("малі залишки").codes).toEqual([]);
    expect(countryOf("в Малі").codes).toEqual(["ML"]);
    expect(countryOf("a red jersey").codes).toEqual([]);
    expect(countryOf("to Jersey").codes).toEqual(["JE"]);
    for (const word of ["дані доставки", "мені", "нам", "доставка", "склад", "оборот"]) expect(countryOf(word).codes, word).toEqual([]);
  });

  it("ISO codes in capitals only after a preposition or an order word; shouting text does not turn «TO» into Tonga", () => {
    expect(countryOf("orders to DE").codes).toEqual(["DE"]);
    expect(countryOf("замовлення PL").codes).toEqual(["PL"]);
    expect(countryOf("orders to UK").codes).toEqual(["GB"]);
    expect(countryOf("DE orders").codes).toEqual([]);
    expect(countryOf("SHOW ORDERS TO DE").codes).toEqual(["DE"]);
  });

  it("form generators: nouns by ending, adjectives in names", () => {
    expect(ukNounForms("данія")).toEqual(["данія", "данії", "данію", "данією"]);
    expect(ukNounForms("данія")).not.toContain("дані");
    expect(ukNounForms("польща")).toEqual(["польща", "польщі", "польщу", "польщею"]);
    expect(ukNounForms("америка")).toContain("америці");
    expect(ukNounForms("монако")).toEqual(["монако"]);
    expect(ukAdjectiveForms("велика")).toEqual(["велика", "великої", "великій", "велику", "великою"]);
    expect(ukAdjectiveForms("республіка")).toBeNull();
  });
});

describe("colours, stems and product terms", () => {
  it("every gender, case and number of a colour → one key (uk and en)", () => {
    const black = ["чорний", "чорна", "чорне", "чорні", "чорного", "чорної", "чорному", "чорній", "чорним", "чорною", "чорних", "чорними", "чорну", "black"];
    for (const w of black) expect(colourOf(w), w).toBe("black");
    const blue = ["синій", "синя", "синє", "сині", "синього", "синьої", "синьому", "синім", "синьою", "синіх", "синіми", "синю", "блакитний", "голубі", "blue", "navy"];
    for (const w of blue) expect(colourOf(w), w).toBe("blue");
    expect(colourOf("білі")).toBe("white");
    expect(colourOf("сірих")).toBe("grey");
    expect(colourOf("gray")).toBe("grey");
    for (const w of ["біля", "синтетичний", "чорнило", "black-friday", "тримач"]) expect(colourOf(w), w).toBeNull();
  });

  it("noun stems: case endings and the fleeting vowel of the genitive plural", () => {
    for (const w of ["бугель", "бугеля", "бугелі", "бугелів", "бугелем", "бугелями"]) expect(ukStem(w), w).toBe("бугел");
    expect(ukStem("тримачів")).toBe("тримач");
    expect(ukStem("покришок")).toBe("покриш");
    expect(ukStem("сумки")).toBe("сумк");
    expect(ukStem("пк")).toBe("пк");
  });

  it("terms: colour key, stems, model codes (G4, 10x2.5, SKU, barcode); service words dropped; ≤ 6 terms", () => {
    expect(extractProductTerms("Скільки залишилося чорних бугелів G4?")).toEqual(["black", "бугел", "g4"]);
    expect(extractProductTerms("крило Model X")).toEqual(["крил", "x"]);
    expect(extractProductTerms("крило model x")).toEqual(["крил"]);
    expect(extractProductTerms("OT-PH-BLK")).toEqual(["ot-ph-blk"]);
    expect(extractProductTerms("4820000000017")).toEqual(["4820000000017"]);
    expect(extractProductTerms("покришка 10x2.5 штук")).toEqual(["покришк", "10x2.5"]);
    expect(extractProductTerms("скільки є на складі")).toEqual([]);
    expect(extractProductTerms("a b c d e f g h i j k l m n o p").length).toBeLessThanOrEqual(MAX_PRODUCT_TERMS);
    expect(describeTerms(["black", "бугел", "g4"], "uk")).toBe("чорний бугел g4");
    expect(describeTerms(["black", "capo"], "en")).toBe("black capo");
  });

  it("matching: every term must match; colours match exact colour forms; short codes match whole words", () => {
    const holder = haystackWords(["Тримач телефону Pro", "Чорний", "OT-PH-BLK", "4820000000017", null, "Чорний"]);
    expect(matchesTerms(["black", "тримач"], holder)).toBe(true);
    expect(matchesTerms(["white", "тримач"], holder)).toBe(false);
    expect(matchesTerms(["ot-ph-blk"], holder)).toBe(true);
    expect(matchesTerms(["blk"], holder)).toBe(true);
    expect(matchesTerms([], holder)).toBe(false);
    const fender = haystackWords(["Крило заднє", "Model X", "OT-FK-X", null, "Model X", null]);
    expect(matchesTerms(["крил", "x"], fender)).toBe(true);
    expect(matchesTerms(["x"], haystackWords(["Покришка 10x2.5", "Стандарт"]))).toBe(false);
    expect(matchesTerms(["blue"], haystackWords(["Синтетичний чохол"]))).toBe(false);
    expect(matchesTerms(["black"], haystackWords(["Grips", "Black"]))).toBe(true);
  });

  it("route arguments are sanitised (no separators, ≤ 40 chars, ≤ 6 terms)", () => {
    expect(sanitizeTerms(["Black", " тримач ", "a:b", "x".repeat(41), "g4", "g4"])).toEqual(["black", "тримач", "g4"]);
  });
});

describe("normalisation", () => {
  it("apostrophes ʼ ’ ' are unified; emoji and punctuation are separators; edges trimmed", () => {
    const words = (s: string) => normalizeCommand(s)!.tokens.map((t) => t.word);
    expect(words("Обʼєднані")).toEqual(words("Об’єднані"));
    expect(words("Обʼєднані")).toEqual(["об'єднані"]);
    expect(words("💰 Скільки, ми — заробили?!")).toEqual(["скільки", "ми", "заробили"]);
    expect(words("G4? «OT-PH-BLK» 10x2.5.")).toEqual(["g4", "ot-ph-blk", "10x2.5"]);
  });

  it("too long text or too many words is not a command", () => {
    expect(normalizeCommand("а".repeat(MAX_COMMAND_CHARS + 1))).toBeNull();
    expect(normalizeCommand(Array.from({ length: MAX_COMMAND_WORDS + 1 }, () => "слово").join(" "))).toBeNull();
    expect(normalizeCommand("  ")).toBeNull();
  });
});
