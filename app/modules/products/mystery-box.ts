/**
 * Mystery Box: три набори — три коробки (рішення власника 30.12.2026: розміри й вага — його; HS-коди — як у прийнятих
 * накладних і полях Shopify). Чистий модуль.
 *
 * Матеріал і опис — за наповненням зі сторінок товарів магазину: LED, грипси (гума, пластик, металевий ключ), захист кабелю;
 * у Plus — сталеві краш-педи й тканинний чохол амортизатора; у Premium — сталевий WHEELIE BAR. Для Basic матеріал — той
 * самий, з яким Nova Post приймала накладні. Нового набору (іншої назви) застосунок не вгадує.
 */
import { foldTitle } from "./wheelie-bar";

export const MYSTERY_TIERS = ["basic", "plus", "premium"] as const;
export type MysteryTier = (typeof MYSTERY_TIERS)[number];

export interface MysteryBoxData {
  /** Коробка набору, мм: довжина × ширина × висота. */
  sizeMm: readonly [number, number, number];
  /** Вага запакованого набору. */
  weightGrams: number;
  material: string;
  customsDescription: string;
  /** null — код залежить від країни, як у WHEELIE BAR (hs-rule.ts): у наборі є сам WHEELIE BAR. */
  hsCode: string | null;
}

export const MYSTERY_BOXES: Readonly<Record<MysteryTier, MysteryBoxData>> = {
  basic: {
    sizeMm: [200, 150, 120],
    weightGrams: 500,
    material: "plastic, metal, rubber",
    customsDescription: "ONE TUNNE Winter Box Basic (scooter accessories: LED lights, grips, cable protector)",
    hsCode: "8714999000",
  },
  plus: {
    sizeMm: [250, 200, 150],
    weightGrams: 800,
    material: "steel, plastic, rubber, fabric",
    customsDescription: "ONE TUNNE Winter Box Plus (scooter accessories: LED lights, grips, metal crash pads, shock cover)",
    hsCode: "8714999000",
  },
  premium: {
    sizeMm: [500, 200, 150],
    weightGrams: 2300,
    material: "steel, plastic, rubber, fabric",
    customsDescription: "ONE TUNNE Winter Box Premium (steel wheelie bar, LED lights, grips, cable protector, shock cover)",
    hsCode: null,
  },
};

export const isMysteryBox = (productTitle: string): boolean => /\bmystery box\b/.test(foldTitle(productTitle));

/** Який це набір; null — не Mystery Box або набір із невідомою назвою. */
export function mysteryTier(productTitle: string | null | undefined): MysteryTier | null {
  const match = /\bwinter mystery box (basic|plus|premium)$/.exec(foldTitle(productTitle ?? "").trim());
  return (match?.[1] as MysteryTier | undefined) ?? null;
}
