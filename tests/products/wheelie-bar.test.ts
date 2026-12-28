/** Правило «WHEELIE BAR → Steel» (рішення власника 28.12.2026): чистий розпізнавач. Назви вигадані за зразком каталогу. */
import { describe, expect, it } from "vitest";
import { applyPriceGuard, classifyWheelieBar, foldTitle, type WheelieBarInput, type WheelieBarVerdict } from "~/modules/products/wheelie-bar";

type Sample = string | WheelieBarInput;
const verdict = (x: Sample) => classifyWheelieBar(typeof x === "string" ? { productTitle: x } : x);
const label = (x: Sample) => (typeof x === "string" ? x : JSON.stringify(x));

const STEEL: Sample[] = [
  "ONE TUNNE WHEELIE BAR",
  "WHEELIE BAR",
  "WHEELIE-BAR",
  "WHEELIE‑BAR ONE TUNNE",
  "Wheeliebar ONE TUNNE",
  "WHEELY BAR ONE TUNNE",
  "ONE TUNNE WHEELIE BARS",
  "ONE TUNNE® WHEELIE BAR™",
  "ONETUNNE WHEELIE BAR V2",
  "ONE TUNNE  WHEELIE BAR",
  "ONE TUNNE WHEE\u200BLIE BAR",
  "ONE TUNNE WНEELIE ВАR", // кирилиця: Н, В, А
  "ONE TUNNE WHEELIE BAR PLUS",
  "ONE TUNNE WHEELIE BAR limited edition",
  "Alex × ONE TUNNE WHEELIE BAR",
  "ONE TUNNE x ALEX WHEELIE BAR PLUS",
  "ONE TUNNE WHEELIE BAR FOR NINEBOT MAX G2",
  "ONE TUNNE WHEELIE BAR — Xiaomi Pro 2 / 1S",
  "ONE TUNNE WHEELIE BAR for Sur-Ron Light Bee",
  "ONE TUNNE WHEELIE BAR для Dualtron Titan",
  "ONE TUNNE WHEELIE BAR VSETT 10+",
  "Adjustable WHEELIE BAR ONE TUNNE",
  "Регульований WHEELIE BAR для Ninebot Max G2",
  { productTitle: "ONE TUNNE WHEELIE BAR", variantTitle: "Default Title", weightGrams: null },
  { productTitle: "ONE TUNNE WHEELIE BAR", variantTitle: "Black / Ninebot Max G30", weightGrams: 1800 },
  { productTitle: "ONE TUNNE WHEELIE BAR", variantTitle: "Model S / Red" },
  { productTitle: "ONE TUNNE WHEELIE BAR", variantTitle: "Чорний / для Xiaomi" },
  { productTitle: "ONE TUNNE WHEELIE BAR", variantTitle: "Black / M", weightGrams: 1900 }, // розмір виробу, не одягу
];

const ASK: [Sample, string][] = [
  ["WHEELIE BAR ROLLERS", "accessory"],
  ["Rollers for WHEELIE BAR", "accessory"],
  ["Spare wheels for wheelie bar", "accessory"],
  ["Ролики для WHEELIE BAR", "accessory"],
  ["Кріплення для WHEELIE BAR", "accessory"],
  ["Something for WHEELIE BAR", "accessory"],
  ["Щось для WHEELIE BAR", "accessory"],
  ["WHEELIE BAR WITH DAMPER", "accessory"],
  ["Демпфер WHEELIE BAR", "accessory"],
  ["ONE TUNNE WHEELIE BAR SLIDER", "accessory"],
  ["ONE TUNNE WINTER BOX for WHEELIE BAR", "accessory"],
  ["WINTER BOX PLUS (WHEELIE BAR)", "accessory"],
  ["WHEELIE BAR + WINTER BOX", "bundle"],
  ["WHEELIE BAR + Hoodie", "bundle"],
  ["WHEELIE BAR KIT", "bundle"],
  ["Комплект ONE TUNNE WHEELIE BAR", "bundle"],
  ["ONE TUNNE WHEELIE BAR STICKERS", "merchandise"],
  ["Наліпка WHEELIE BAR", "merchandise"],
  ["WHEELIE BAR T-SHIRT", "merchandise"],
  ["Футболка ONE TUNNE WHEELIE BAR", "merchandise"],
  ["Брелок WHEELIE BAR", "merchandise"],
  ["Gift card WHEELIE BAR", "merchandise"],
  ["Aluminium WHEELIE BAR", "other_material"],
  ["WHEELIE BAR CARBON", "other_material"],
  ["WHEELIE BAR алюмінієвий", "other_material"],
  ["WHEELIE BAR титановий", "other_material"],
  ["Mini wheelie bar", "prefix"],
  ["Ninebot G2 WHEELIE BAR", "prefix"],
  ["WHEELIE BAR vs WHEELIE BAR", "twice"],
  ["Сталевий вілі бар", "local_name"],
  ["Вилли-бар ONE TUNNE", "local_name"],
  [{ productTitle: "ONE TUNNE", variantTitle: "With WHEELIE BAR" }, "variant_name"],
  [{ productTitle: "ONE TUNNE anti-flip bar", handle: "one-tunne-wheelie-bar" }, "handle"],
  [{ productTitle: "ONE TUNNE WHEELIE BAR", variantTitle: "Rollers only" }, "accessory"],
  [{ productTitle: "ONE TUNNE WHEELIE BAR ADDICT", variantTitle: "Black / L" }, "size"],
  [{ productTitle: "ONE TUNNE WHEELIE BAR ADDICT", productType: "Stickers" }, "merchandise"],
  [{ productTitle: "ONE TUNNE WHEELIE BAR", variantTitle: "Black", weightGrams: 40 }, "light"],
];

const OTHER: Sample[] = ["ONE TUNNE WINTER BOX PLUS", "ONE TUNNE WINTER BOX BASIC", "Steering damper", "Демпфер керма", "WHEELIE HANDLEBAR", "Wheel bar soap", "Барабан", "Wheelie machine", "Phone holder", ""];

describe("classifyWheelieBar", () => {
  it("steel: the bar itself, in any spelling", () => {
    for (const x of STEEL) expect.soft(verdict(x), label(x)).toEqual({ kind: "steel" });
  });
  it("ask: accessories, parts, sets, merchandise, other materials, unknown words — never steel", () => {
    for (const [x, reason] of ASK) expect.soft(verdict(x), label(x)).toMatchObject({ kind: "ask", reason });
  });
  it("other products are not touched", () => {
    for (const x of OTHER) expect.soft(verdict(x), label(x)).toEqual({ kind: "other" });
  });
  it("foldTitle folds look-alike letters only inside Latin words", () => {
    expect(foldTitle("ONE TUNNE WНEELIE ВАR")).toBe("one tunne wheelie bar");
    expect(foldTitle("Демпфер керма")).toBe("демпфер керма");
  });
});

describe("applyPriceGuard", () => {
  const steel: WheelieBarVerdict = { kind: "steel" };
  it("a much cheaper «wheelie bar» becomes a question; without at least 3 prices nothing changes", () => {
    const rows = [100, 120, 110, 25].map((p) => ({ verdict: steel, price: `${p}.00` }));
    expect(applyPriceGuard(rows).map((r) => r.verdict.kind)).toEqual(["steel", "steel", "steel", "ask"]);
    expect(applyPriceGuard(rows.slice(2)).map((r) => r.verdict.kind)).toEqual(["steel", "steel"]);
    expect(applyPriceGuard([...rows, { verdict: steel, price: null }]).at(-1)?.verdict.kind).toBe("steel");
  });
});
