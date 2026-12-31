/**
 * Mystery Box: три набори — три коробки (рішення власника 30.12.2026: розміри й вага — його; HS-код — за країною,
 * те саме правило, що для WHEELIE BAR, hs-rule.ts). Чистий модуль.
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
}

export const MYSTERY_BOXES: Readonly<Record<MysteryTier, MysteryBoxData>> = {
  basic: {
    sizeMm: [200, 150, 120],
    weightGrams: 500,
    material: "plastic, metal, rubber",
    customsDescription: "ONE TUNNE Winter Box Basic (scooter accessories: LED lights, grips, cable protector)",
  },
  plus: {
    sizeMm: [250, 200, 150],
    weightGrams: 800,
    material: "steel, plastic, rubber, fabric",
    customsDescription: "ONE TUNNE Winter Box Plus (scooter accessories: LED lights, grips, metal crash pads, shock cover)",
  },
  premium: {
    sizeMm: [500, 200, 150],
    weightGrams: 2300,
    material: "steel, plastic, rubber, fabric",
    customsDescription: "ONE TUNNE Winter Box Premium (steel wheelie bar, LED lights, grips, cable protector, shock cover)",
  },
};

export const isMysteryBox = (productTitle: string): boolean => /\bmystery box\b/.test(foldTitle(productTitle));

/** Який це набір; null — не Mystery Box або набір із невідомою назвою. */
export function mysteryTier(productTitle: string | null | undefined): MysteryTier | null {
  const match = /\bwinter mystery box (basic|plus|premium)$/.exec(foldTitle(productTitle ?? "").trim());
  return (match?.[1] as MysteryTier | undefined) ?? null;
}
