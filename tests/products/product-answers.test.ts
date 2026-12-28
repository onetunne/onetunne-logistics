/** «Одна відповідь на товар»: групи питань, підказки з накладних, попередньо показаний опис (чисті правила). Дані вигадані. */
import { describe, expect, it } from "vitest";
import type { ReviewCount, ReviewProductValues } from "~/modules/carrier-review/nova-post-review";
import {
  answerCount,
  buildProductAnswerGroups,
  decodeExpected,
  encodeExpected,
  HS_CODE_OTHER,
  HS_CODE_SKIP,
  hsCodeAnswer,
  isEnglishText,
  lacksAnswer,
  prefilledDescription,
  WHEELIE_BAR_GROUP,
  type AnswerVariant,
  type ProductAnswerGroup,
} from "~/modules/products/product-answers";
import type { WheelieBarVerdict } from "~/modules/products/wheelie-bar";

const STEEL: WheelieBarVerdict = { kind: "steel" };
const OTHER: WheelieBarVerdict = { kind: "other" };
const ASK: WheelieBarVerdict = { kind: "ask", reason: "accessory", word: "rollers" };
const FULL = { hsCode: "8714100000", customsDescription: "Motorcycle part", material: "Steel", countryOfOrigin: "UA", weightGrams: 1800 };

let seq = 0;
/** Варіанти одного товару: за замовчуванням усе заповнено, `over` — чого бракує. */
function variants(productTitle: string, verdict: WheelieBarVerdict, rows: (Partial<AnswerVariant["values"]> & { title?: string; filledBefore?: boolean })[]): AnswerVariant[] {
  const productId = `product:${productTitle}`;
  return rows.map(({ title, filledBefore, ...values }, i) => ({
    id: `v${++seq}`,
    productId,
    productTitle,
    variantTitle: title ?? `Model ${i + 1}`,
    verdict,
    materialFilledBefore: filledBefore ?? false,
    values: { ...FULL, ...values },
  }));
}
const counts = (...pairs: [string, number][]): ReviewCount[] => pairs.map(([value, n]) => ({ value, n }));
const row = (title: string, over: Partial<ReviewProductValues>): ReviewProductValues => ({ productId: `product:${title}`, hsCode: [], customsDescription: [], material: [], ...over });
const review = (byProduct: ReviewProductValues[], hsCodes: ReviewCount[] = []) => ({ hsCodes, byProduct });
const NO_CUSTOMS = { hsCode: null, customsDescription: null };
const groupOf = (groups: ProductAnswerGroup[], key: string) => {
  const g = groups.find((x) => x.key === key);
  if (!g) throw new Error(`no group ${key}`);
  return g;
};

describe("groups", () => {
  it("all steel WHEELIE BAR products are one question; an accessory, a mixed product and any other product are separate", () => {
    const groups = buildProductAnswerGroups(
      [
        ...variants("Bar A", STEEL, [NO_CUSTOMS, NO_CUSTOMS, { hsCode: null }]),
        ...variants("Bar B", STEEL, [NO_CUSTOMS]),
        ...variants("Bar rollers", ASK, [{ ...NO_CUSTOMS, material: null }]),
        ...variants("Bar mixed", STEEL, [NO_CUSTOMS]),
        ...variants("Bar mixed", { kind: "ask", reason: "light", word: null }, [{ ...NO_CUSTOMS, material: null, title: "Mini" }]),
        ...variants("Hoodie", OTHER, [{ ...NO_CUSTOMS, material: null }]),
        ...variants("Complete", OTHER, [{}]),
      ],
      null,
    );
    expect(groups.map((g) => [g.key, g.kind, g.variants])).toEqual([
      [WHEELIE_BAR_GROUP, "wheelie_bar", 4],
      ["product:Bar mixed", "product", 2],
      ["product:Bar rollers", "product", 1],
      ["product:Hoodie", "product", 1],
    ]);
    expect(groups[0]).toMatchObject({
      titles: ["Bar A", "Bar B"],
      productIds: ["product:Bar A", "product:Bar B"],
      missing: { hsCode: 4, customsDescription: 3 },
      materialAsk: null,
      hints: {},
    });
    expect(groupOf(groups, "product:Bar rollers")).toMatchObject({ titles: ["Bar rollers"], missing: { hsCode: 1, customsDescription: 1, material: 1 }, materialAsk: "accessory" });
    expect(groupOf(groups, "product:Bar mixed").materialAsk).toBe("light");
    expect(groupOf(groups, "product:Hoodie").materialAsk).toBeNull();
  });

  it("the material of a steel WHEELIE BAR is not asked while the automatic rule can still fill it; a cleared one is", () => {
    const [waiting, cleared] = variants("Bar", STEEL, [{ material: null }, { material: null, filledBefore: true }]);
    expect([lacksAnswer(waiting!, "material"), lacksAnswer(cleared!, "material")]).toEqual([false, true]);
    expect(buildProductAnswerGroups([waiting!], null)).toEqual([]);
    expect(buildProductAnswerGroups([waiting!, cleared!], null)[0]).toMatchObject({ missing: { material: 1 }, materialAsk: "cleared" });
  });

  it("a blank text and a zero weight are empty values", () => {
    const [v] = variants("Thing", OTHER, [{ hsCode: " ", weightGrams: 0 }]);
    expect(lacksAnswer(v!, "hsCode")).toBe(true);
    expect(lacksAnswer(v!, "weightGrams")).toBe(true);
    expect(lacksAnswer(v!, "customsDescription")).toBe(false);
  });

  it("order: WHEELIE BAR, then more required fields without an answer, then more variants, then the name; only weight — last", () => {
    const groups = buildProductAnswerGroups(
      [
        ...variants("Weight only", OTHER, [{ weightGrams: null }, { weightGrams: null }, { weightGrams: null }]),
        ...variants("One field B", OTHER, [{ hsCode: null }]),
        ...variants("One field A", OTHER, [{ hsCode: null }]),
        ...variants("One field, two variants", OTHER, [{ hsCode: null }, { hsCode: null }]),
        ...variants("Three fields", OTHER, [{ hsCode: null, material: null, countryOfOrigin: null }]),
        ...variants("Bar", STEEL, [{ weightGrams: null }]),
      ],
      null,
    );
    expect(groups.map((g) => g.titles[0])).toEqual(["Bar", "Three fields", "One field, two variants", "One field A", "One field B", "Weight only"]);
  });

  it("weights: known ones ascending without repeats; what has no weight is named briefly", () => {
    const colours = (n: number) => Array.from({ length: n }, (_, i) => ({ weightGrams: null, title: `Colour ${i + 1}` }));
    const [bars, box, single] = buildProductAnswerGroups(
      [
        ...variants("Bar A", STEEL, [{ weightGrams: 2100 }, { weightGrams: 1800 }, { weightGrams: 1800 }, { weightGrams: null, title: "Black" }]),
        ...variants("Bar B", STEEL, [{ weightGrams: null, title: "Default Title" }]),
        ...variants("Bar C", STEEL, colours(9)),
        ...variants("Box", OTHER, colours(14)),
        ...variants("Sticker", OTHER, [{ weightGrams: null, title: "Default Title" }]),
      ],
      null,
    );
    // Дев'ять кольорів «Bar C» — одна назва, а не дев'ять однакових рядків.
    expect(bars).toMatchObject({ knownWeights: [1800, 2100], withoutWeight: ["Bar A — Black", "Bar B", "Bar C"], withoutWeightMore: 0, missing: { weightGrams: 11 } });
    // В одному товарі — назви варіантів; довгий перелік обрізано, решту пораховано.
    expect(box).toMatchObject({ knownWeights: [], missing: { weightGrams: 14 }, withoutWeightMore: 2 });
    expect(box!.withoutWeight).toEqual(Array.from({ length: 12 }, (_, i) => `Colour ${i + 1}`));
    expect(single).toMatchObject({ withoutWeight: ["Sticker"], withoutWeightMore: 0 });
  });

  it("a long list of products without a weight is cut; the variants of the products not named are counted", () => {
    const [bars] = buildProductAnswerGroups(
      [...variants("Bar 00", STEEL, [{}]), ...Array.from({ length: 14 }, (_, i) => variants(`Bar ${String(i + 1).padStart(2, "0")}`, STEEL, [{ weightGrams: null }, { weightGrams: null }, { weightGrams: null }])).flat()],
      null,
    );
    expect(bars!.withoutWeight).toHaveLength(12);
    expect(bars).toMatchObject({ missing: { weightGrams: 42 }, withoutWeightMore: 6 });
  });
});

describe("hints from the saved waybill review", () => {
  it("own lines of all products of the group are added up, most frequent first; codes Nova Post would refuse are dropped", () => {
    const groups = buildProductAnswerGroups(
      [...variants("Bar A", STEEL, [NO_CUSTOMS]), ...variants("Bar B", STEEL, [NO_CUSTOMS]), ...variants("Hoodie", OTHER, [NO_CUSTOMS])],
      review(
        [
          row("Bar A", { hsCode: counts(["8714100000", 3], ["87141000", 5], ["871410", 9]) }),
          row("Bar B", { hsCode: counts(["8714100000", 4], ["8714.10", 2]) }),
        ],
        counts(["8714100000", 7], ["87141000", 5], ["871410", 9]),
      ),
    );
    expect(groupOf(groups, WHEELIE_BAR_GROUP).hints.hsCode).toEqual([
      { value: "8714100000", n: 7, own: true },
      { value: "87141000", n: 5, own: true },
    ]);
    // Товар, який ще не їздив: коди всіх накладних — чесно позначені як чужі.
    expect(groupOf(groups, "product:Hoodie").hints).toEqual({
      hsCode: [
        { value: "8714100000", n: 7, own: false },
        { value: "87141000", n: 5, own: false },
      ],
    });
  });

  it("no hints for a field that is filled, without a review and for a review saved by the previous version", () => {
    const list = variants("Hoodie", OTHER, [{ material: null }]);
    const lines = [row("Hoodie", { hsCode: counts(["6110200000", 2]), customsDescription: counts(["Cotton hoodie", 2]), material: counts(["Cotton", 2]) })];
    expect(buildProductAnswerGroups(list, review(lines))[0]!.hints).toEqual({ material: [{ value: "Cotton", n: 2, own: true }] });
    expect(buildProductAnswerGroups(list, null)[0]!.hints).toEqual({});
    expect(buildProductAnswerGroups(list, { hsCodes: [] })[0]!.hints).toEqual({});
  });

  it("the product name is not a description, Cyrillic is not English; a value standing on other products is marked", () => {
    const [group] = buildProductAnswerGroups(
      variants("Bar A", STEEL, [{ customsDescription: null, material: null, title: "Black", filledBefore: true }]),
      review([
        row("Bar A", {
          customsDescription: counts(["Bar A", 20], ["bar a - black", 9], ["Bar A (Black)", 8], ["Підставка", 7], ["Metal stand", 6], ["Spare part", 5]),
          material: counts(["Plastic", 4], ["plastic", 3], ["Steel", 1]),
        }),
        row("Hoodie", { customsDescription: counts(["spare part", 2]), material: counts(["PLASTIC", 1]) }),
      ]),
    );
    expect(group!.hints.customsDescription).toEqual([
      { value: "Metal stand", n: 6, own: true },
      { value: "Spare part", n: 5, own: true, shared: true },
    ]);
    expect(group!.hints.material).toEqual([
      { value: "Plastic", n: 7, own: true, shared: true },
      { value: "Steel", n: 1, own: true },
    ]);
  });

  it("at most five hints per field", () => {
    const [group] = buildProductAnswerGroups(
      variants("Thing", OTHER, [{ customsDescription: null }]),
      review([row("Thing", { customsDescription: counts(...Array.from({ length: 7 }, (_, i): [string, number] => [`Text ${i}`, 10 - i])) })]),
    );
    expect(group!.hints.customsDescription!.map((h) => h.value)).toEqual(["Text 0", "Text 1", "Text 2", "Text 3", "Text 4"]);
  });

  it("a description is shown in the field in advance only when it is the only one and stands on no other product", () => {
    const list = variants("Hoodie", OTHER, [{ customsDescription: null, title: "Black" }]);
    const prefilled = (...lines: ReviewProductValues[]) => prefilledDescription(buildProductAnswerGroups(list, review(lines))[0]!);
    expect(prefilled(row("Hoodie", { customsDescription: counts(["Cotton hoodie", 5], ["Hoodie", 9]) }))).toBe("Cotton hoodie");
    expect(prefilled(row("Hoodie", { customsDescription: counts(["Cotton hoodie", 5], ["Hooded top", 1]) }))).toBeNull();
    expect(prefilled(row("Hoodie", { customsDescription: counts(["Goods", 5]) }), row("Bar A", { customsDescription: counts(["Goods", 80]) }))).toBeNull();
    expect(prefilled(row("Hoodie", { customsDescription: counts(["Hoodie", 9]) }))).toBeNull();
    expect(prefilled()).toBeNull();
  });
});

describe("helpers", () => {
  it("the HS code answer: a chosen hint, «another code», a code typed without choosing, «I do not know yet»", () => {
    expect(hsCodeAnswer("8714100000", "123")).toBe("8714100000");
    expect(hsCodeAnswer(HS_CODE_OTHER, " 8714100000 ")).toBe("8714100000");
    expect(hsCodeAnswer("", "8714100000")).toBe("8714100000");
    expect([hsCodeAnswer(HS_CODE_SKIP, "8714100000"), hsCodeAnswer(HS_CODE_OTHER, " "), hsCodeAnswer("", "")]).toEqual(["", "", ""]);
  });

  it("the button names how many variants get what is entered now", () => {
    const missing = { hsCode: 35, customsDescription: 30, weightGrams: 12 };
    expect(answerCount(missing, {})).toBe(35);
    expect(answerCount(missing, { weightGrams: "1800", hsCode: " " })).toBe(12);
    expect(answerCount(missing, { weightGrams: "1800", customsDescription: "Bar" })).toBe(30);
    // Поле, якого не бракує, на кнопку не впливає (його немає у формі).
    expect(answerCount(missing, { material: "Steel" })).toBe(35);
  });

  it("the number of gaps the owner saw survives the form and rejects garbage", () => {
    expect(encodeExpected({ weightGrams: 2, hsCode: 35 })).toBe("hsCode:35,weightGrams:2");
    expect(decodeExpected("hsCode:35,weightGrams:2")).toEqual({ hsCode: 35, weightGrams: 2 });
    expect(decodeExpected("hsCode:-1,price:3,material:x,,countryOfOrigin")).toEqual({});
    expect(encodeExpected({})).toBe("");
  });

  it("English text may contain digits and accents, but no Cyrillic", () => {
    expect(["Steel", "Cotton 80%, polyester", "Bügel"].map(isEnglishText)).toEqual([true, true, true]);
    expect(["Сталь", "Steel сталь", "Cоtton" /* кирилична «о» */].map(isEnglishText)).toEqual([false, false, false]);
  });
});
