import { describe, expect, it } from "vitest";
import { buildCountryRuleMap, DEFAULT_COUNTRY_RULES, type CountryRule } from "~/modules/validation";
import { compilePostalPattern, isFormatOnlyPostalChange, normalizePostalCode } from "~/modules/validation/postal";

const RULES = buildCountryRuleMap(DEFAULT_COUNTRY_RULES);
const rule = (code: string): CountryRule => {
  const r = RULES.get(code);
  if (!r) throw new Error(`no default rule for ${code}`);
  return r;
};

// BR немає серед типових правил — окреме тестове правило.
const BR_RULE: CountryRule = {
  countryCode: "BR",
  nameEn: "Brazil",
  nameUk: "Бразилія",
  shippingEnabled: true,
  postalCodeRequired: true,
  postalCodePattern: "^\\d{5}-\\d{3}$",
  postalCodeExample: "01310-100",
  provinceRequired: false,
  phoneRequired: true,
};

describe("normalizePostalCode — reformatters", () => {
  const cases: Array<[string, string, string]> = [
    ["GB", "sw1a1aa", "SW1A 1AA"],
    ["GB", "EC1A1BB", "EC1A 1BB"],
    ["GB", "M11AE", "M1 1AE"],
    ["GB", "  cr2   6xh ", "CR2 6XH"],
    ["GB", "W1A-0AX", "W1A 0AX"],
    ["CA", "k1a0b1", "K1A 0B1"],
    ["CA", "K1A-0B1", "K1A 0B1"],
    ["NL", "1011AB", "1011 AB"],
    ["NL", "1011ab", "1011 AB"],
    ["PL", "00950", "00-950"],
    ["PL", "00 950", "00-950"],
    ["PT", "1000001", "1000-001"],
    ["JP", "1000001", "100-0001"],
    ["IE", "d02x285", "D02 X285"],
    ["IE", "D6WK2A4", "D6W K2A4"],
    ["SE", "11455", "114 55"],
    ["CZ", "11000", "110 00"],
    ["SK", "81101", "811 01"],
  ];

  it.each(cases)("%s: %j -> %j", (country, raw, expected) => {
    const r = rule(country);
    const result = normalizePostalCode(raw, r);
    expect(result).toEqual({ value: expected, changed: true });
    expect(compilePostalPattern(r.postalCodePattern ?? "")?.test(result.value)).toBe(true);
    expect(isFormatOnlyPostalChange(raw, result.value)).toBe(true);
  });

  it("BR: 12345678 -> 12345-678", () => {
    expect(normalizePostalCode("01310100", BR_RULE)).toEqual({ value: "01310-100", changed: true });
  });

  it("is idempotent and leaves already normalized values unchanged", () => {
    for (const [country, , expected] of cases) {
      expect(normalizePostalCode(expected, rule(country))).toEqual({ value: expected, changed: false });
    }
    expect(normalizePostalCode("01310-100", BR_RULE)).toEqual({ value: "01310-100", changed: false });
  });

  it("only uppercases and trims for countries without a reformatter", () => {
    expect(normalizePostalCode(" 10115 ", rule("DE"))).toEqual({ value: "10115", changed: true });
    expect(normalizePostalCode("lt-01100", rule("LT"))).toEqual({ value: "LT-01100", changed: true });
    expect(normalizePostalCode("10115", rule("DE"))).toEqual({ value: "10115", changed: false });
  });
});

describe("normalizePostalCode — a country mark before the code", () => {
  // Такі індекси приймає Shopify Checkout (zip_regex «worldwide» 4.0.2); позначка країни — не частина індексу.
  const cases: Array<[string, string, string]> = [
    ["DE", "D-10115", "10115"],
    ["DE", "de 10115", "10115"],
    ["PL", "PL-00-950", "00-950"],
    ["PL", "PL00950", "00-950"],
    ["CZ", "CZ-110 00", "110 00"],
    ["CZ", "cz11000", "110 00"],
    ["SE", "SE-11455", "114 55"],
    ["PT", "P1000-001", "1000-001"],
    ["AT", "AT 1010", "1010"],
    ["EE", "EST10111", "10111"],
    ["SI", "SLO-1000", "1000"],
    ["LV", "LV1050", "1050"],
    ["LI", "LI-9490", "9490"],
    ["RS", "SRB11000", "11000"],
    ["US", "US 10001", "10001"],
  ];
  it.each(cases)("%s: %j → %j", (country, raw, expected) => {
    expect(normalizePostalCode(raw, rule(country))).toEqual({ value: expected, changed: true });
  });

  it("the mark stays when the rest is not a code of the same country, and official prefixes are kept", () => {
    const kept: Array<[string, string]> = [
      ["DE", "D-1011"], // чотири цифри — не німецький індекс
      ["DE", "A-10115"], // позначка іншої країни
      ["DE", "PL-10115"],
      ["GB", "GB SW1A 1AA"], // перед літерами індексу позначку не відрізнити
      ["MT", "MT-VCT 1753"],
      ["LT", "LT-01100"],
      ["LU", "L-1009"],
    ];
    for (const [country, raw] of kept) expect(normalizePostalCode(raw, rule(country)).value, `${country} ${raw}`).toBe(raw);
  });

  it("a strange country code or an over-long value is safe", () => {
    expect(() => normalizePostalCode("(10115", { ...rule("DE"), countryCode: "(" })).not.toThrow();
    expect(normalizePostalCode("DE-10115", { ...rule("DE"), countryCode: "" }).value).toBe("DE-10115");
    expect(normalizePostalCode(`D-${"1".repeat(60)}`, rule("DE")).value).toBe(`D-${"1".repeat(60)}`);
  });
});

describe("normalizePostalCode — never adds or removes characters", () => {
  const rejected: Array<[string, string]> = [
    ["PL", "1234"], // не доповнюємо нулем до 01-234
    ["PL", "123456"],
    ["PL", "12.345"],
    ["GB", "SW1A1A"],
    ["GB", "SW1A.1AA"],
    ["GB", "SW1A1AAA"],
    ["CA", "K1A0B"],
    ["CA", "K1A0B12"],
    ["NL", "1011A"],
    ["NL", "1011ABC"],
    ["PT", "100001"],
    ["JP", "10000001"],
    ["IE", "D02X28"],
    ["CZ", "1100"],
    ["SK", "811011"],
  ];

  it.each(rejected)("%s: %j stays as typed (uppercased)", (country, raw) => {
    const result = normalizePostalCode(raw, rule(country));
    expect(result.value).toBe(raw.trim().toUpperCase());
  });

  it("BR: wrong length is not reformatted", () => {
    expect(normalizePostalCode("0131010", BR_RULE).value).toBe("0131010");
  });

  it("isFormatOnlyPostalChange detects added or removed characters", () => {
    expect(isFormatOnlyPostalChange("12345", "12-345")).toBe(true);
    expect(isFormatOnlyPostalChange("sw1a1aa", "SW1A 1AA")).toBe(true);
    expect(isFormatOnlyPostalChange("1234", "01-234")).toBe(false);
    expect(isFormatOnlyPostalChange("123456", "12-345")).toBe(false);
    expect(isFormatOnlyPostalChange("12.345", "12-345")).toBe(false);
  });
});

describe("countries without postcodes", () => {
  it("leaves any value untouched for AE and HK", () => {
    for (const country of ["AE", "HK"]) {
      expect(normalizePostalCode("  po box 123 ", rule(country))).toEqual({ value: "  po box 123 ", changed: false });
      expect(normalizePostalCode("", rule(country))).toEqual({ value: "", changed: false });
    }
  });
});

describe("DEFAULT_COUNTRY_RULES postal data", () => {
  it("every example matches its own pattern and is already normalized", () => {
    for (const r of DEFAULT_COUNTRY_RULES) {
      if (r.postalCodePattern === null) {
        expect(r.postalCodeRequired).toBe(false);
        expect(r.postalCodeExample).toBeNull();
        continue;
      }
      const re = compilePostalPattern(r.postalCodePattern);
      expect(re, r.countryCode).not.toBeNull();
      expect(r.postalCodePattern.startsWith("^") && r.postalCodePattern.endsWith("$"), r.countryCode).toBe(true);
      expect(re?.test(r.postalCodeExample ?? ""), r.countryCode).toBe(true);
      expect(normalizePostalCode(r.postalCodeExample ?? "", r), r.countryCode).toEqual({
        value: r.postalCodeExample,
        changed: false,
      });
    }
  });

  it("covers the EU and the other countries the shop ships to; formats follow Google's address data", () => {
    // Зразки (zipex) — Google Address Data Service; «ні» — інша довжина або діапазон поза країною.
    const cases: Record<string, { ok: string[]; bad: string[] }> = {
      CY: { ok: ["2008", "3304"], bad: ["200", "20088"] },
      MT: { ok: ["NXR 01", "BZN 1130", "VCT 1753"], bad: ["1753", "VC 1753"] },
      MC: { ok: ["98000", "98020"], bad: ["98100", "06000"] },
      LI: { ok: ["9490", "9485", "9498", "FL-9490"], bad: ["9484", "9499", "8001"] },
      IS: { ok: ["101", "320"], bad: ["10", "1010"] },
      RS: { ok: ["11000", "106314"], bad: ["1100", "1100000"] },
      BA: { ok: ["71000", "75273"], bad: ["7100", "BA-71000"] },
      MD: { ok: ["2012", "MD-2012", "MD2012"], bad: ["201", "MD-20122"] },
      GE: { ok: ["0101", "0179", "010112"], bad: ["101", "01011"] },
      CL: { ok: ["8340457", "834-0457"], bad: ["834045", "83404577"] },
    };
    for (const [country, { ok, bad }] of Object.entries(cases)) {
      const re = compilePostalPattern(rule(country)!.postalCodePattern!);
      for (const v of ok) expect(re?.test(v), `${country} ${v}`).toBe(true);
      for (const v of bad) expect(re?.test(v), `${country} ${v}`).toBe(false);
      expect(rule(country)!.shippingEnabled, country).toBe(true);
    }
    const eu = "AT BE BG CY CZ DE DK EE ES FI FR GR HR HU IE IT LT LU LV MT NL PL PT RO SE SI SK".split(" ");
    for (const code of eu) expect(RULES.get(code), code).toBeDefined();
  });

  it("country codes are unique uppercase ISO2", () => {
    const codes = DEFAULT_COUNTRY_RULES.map((r) => r.countryCode);
    expect(new Set(codes).size).toBe(codes.length);
    for (const code of codes) expect(code).toMatch(/^[A-Z]{2}$/);
  });
});

describe("owner-entered postal patterns are safe (stage 4, ReDoS)", () => {
  it("all default country patterns are allowed", async () => {
    const { DEFAULT_COUNTRY_RULES } = await import("~/modules/validation");
    const { isSafePostalPattern, compilePostalPattern } = await import("~/modules/validation/postal");
    for (const r of DEFAULT_COUNTRY_RULES) {
      if (r.postalCodePattern) {
        expect(isSafePostalPattern(r.postalCodePattern), r.countryCode).toBe(true);
        expect(compilePostalPattern(r.postalCodePattern), r.countryCode).not.toBeNull();
      }
    }
  });

  it("rejects unbounded repetition, backreferences and lookarounds; long values are not matched", async () => {
    const { isSafePostalPattern, compilePostalPattern, matchesPostalPattern } = await import("~/modules/validation/postal");
    for (const p of ["(\\d+)+", "\\d*", "(a|aa)+", "\\d{2,}", "(\\d)\\1", "(?=\\d)\\d{5}", "(?<!x)\\d", "(\\d|[0-9A-Z]|[A-Z0-9 ]){1,20}", "(\\d{2}){2}"]) {
      expect(isSafePostalPattern(p), p).toBe(false);
      expect(compilePostalPattern(p), p).toBeNull();
    }
    expect(isSafePostalPattern("[+*]\\d{5}")).toBe(true);
    expect(isSafePostalPattern("\\d{4,5}( [A-Z]{2})?")).toBe(true);
    const rule = { countryCode: "XX", postalCodePattern: "\\d{5}" } as Parameters<typeof matchesPostalPattern>[1];
    const started = Date.now();
    expect(matchesPostalPattern("1".repeat(5000), rule)).toBe(false);
    expect(Date.now() - started).toBeLessThan(50);
  });
});
