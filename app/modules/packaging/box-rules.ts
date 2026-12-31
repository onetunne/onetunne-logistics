/**
 * Коробка за складом замовлення (рішення власника 30.12.2026: «повна автоматизація з мінімальним ручним втручанням»).
 * Чистий модуль. Коди коробок — налаштування складу (warehouse.boxRules), їх змінює власник; порожній код — правила немає.
 *
 * Джерело правил — накладні власника, які Nova Post уже прийняла: 1 WHEELIE BAR (також із дрібними аксесуарами) їздив в
 * основній коробці, 2–3 великі позиції (WHEELIE BAR, також разом із Mystery Box) — у більшій, демпфер — у своїй. Коробки
 * трьох наборів Mystery Box назвав власник (products/mystery-box.ts). Два набори Plus у більшу коробку за розмірами не
 * стають, а Premium — у жодну, крім своєї: такий склад вирішує людина.
 * Усе, чого в тих накладних не було (більше трьох, набори, невідомий товар, демпфер разом з іншим), правило не вгадує:
 * далі діють вибір людини для такого самого складу (box-memory.ts) і точний підбір за габаритами, а без них коробку вибирає людина.
 */
import { effectiveLineQuantity } from "~/modules/inventory/quantities";
import { isMysteryBox, mysteryTier, type MysteryTier } from "~/modules/products/mystery-box";
import { classifyWheelieBar, foldTitle } from "~/modules/products/wheelie-bar";
import type { BoxRules } from "~/modules/settings/schema";
import { compositionKey, type BoxMemory } from "./box-memory";
import { isSelectableBox, selectBox, type Box, type SelectBoxOptions, type SelectBoxResult } from "./box-selection";
import { parcelGoods, type ParcelLine } from "./parcel";

export const BOX_RULE_KEYS = ["bar", "bars", "mysteryBasic", "mysteryPlus", "mysteryPremium", "damper"] as const satisfies readonly (keyof BoxRules)[];
export type BoxRuleKey = (typeof BOX_RULE_KEYS)[number];

export const MYSTERY_RULE_KEY = { basic: "mysteryBasic", plus: "mysteryPlus", premium: "mysteryPremium" } as const satisfies Record<MysteryTier, BoxRuleKey>;

/** Скільки великих позицій разом їздило в більшій коробці за прийнятими накладними. */
export const BOX_RULE_MAX_BARS = 3;

/** Аксесуари, які вже їздили в коробці разом із WHEELIE BAR. */
const SMALL_ACCESSORY = /^(leds?|metal crash pads?|crash pads?|shock cover|cable protectors?|grips?)\b/;

export interface BoxRuleLine extends ParcelLine {
  variant: (NonNullable<ParcelLine["variant"]> & { productId?: string; productTitle: string; title: string | null }) | null;
}

/** Яке правило підходить до складу замовлення; null — жодне. */
export function boxRuleFor(items: readonly BoxRuleLine[]): BoxRuleKey | null {
  const n = { bar: 0, damper: 0, accessory: 0 };
  const boxes: Record<MysteryTier, number> = { basic: 0, plus: 0, premium: 0 };
  for (const item of items) {
    const quantity = effectiveLineQuantity(item);
    if (!item.variant || quantity <= 0) continue;
    const { productTitle, title, weightGrams } = item.variant;
    const name = foldTitle(productTitle);
    if (classifyWheelieBar({ productTitle, variantTitle: title, weightGrams }).kind === "steel") n.bar += quantity;
    else if (isMysteryBox(productTitle)) {
      const tier = mysteryTier(productTitle);
      if (!tier) return null;
      boxes[tier] += quantity;
    }
    else if (/^steering damper\b/.test(name)) n.damper += quantity;
    else if (SMALL_ACCESSORY.test(name)) n.accessory += quantity;
    else return null;
  }
  const mystery = boxes.basic + boxes.plus + boxes.premium;
  const large = n.bar + mystery;
  if (n.damper > 0) return n.damper === 1 && large + n.accessory === 0 ? "damper" : null;
  if (n.bar === 0) {
    const tier = (Object.keys(boxes) as MysteryTier[]).find((t) => boxes[t] > 0);
    return tier && mystery === 1 && n.accessory === 0 ? MYSTERY_RULE_KEY[tier] : null;
  }
  if (boxes.premium > 0 || boxes.plus > 1) return null;
  if (large === 1) return "bar";
  return large <= BOX_RULE_MAX_BARS ? "bars" : null;
}

/**
 * Коробка для замовлення — ОДНА функція для накладної, розрахунку доставки, пакування й Telegram: правило власника →
 * коробка, яку людина обрала для такого самого складу → точний / приблизний підбір selectBox. Коробка правила чи пам'яті має бути активною, з габаритами й витримувати вагу товарів.
 */
export function selectOrderBox<B extends Box>(items: readonly BoxRuleLine[], boxes: readonly B[], rules: BoxRules, memory: BoxMemory, opts: SelectBoxOptions = {}): SelectBoxResult<B> {
  const selection = selectBox(parcelGoods(items), boxes, opts);
  const key = BOX_RULE_KEYS.some((k) => rules[k]) ? boxRuleFor(items) : null;
  const code = key ? rules[key] : "";
  const composition = memory.size > 0 ? compositionKey(items) : null;
  const rememberedId = composition ? memory.get(composition) : undefined;
  const usable = (b: B) => isSelectableBox(b) && (b.maxWeightGrams === null || selection.goods.weightGrams <= b.maxWeightGrams);
  const byRule = code ? boxes.find((b) => b.code === code && usable(b)) : undefined;
  const box = byRule ?? (rememberedId ? boxes.find((b) => b.id === rememberedId && usable(b)) : undefined);
  if (!box) return selection;
  return { ...selection, box, reason: byRule ? "rule" : "remembered", flags: { ...selection.flags, outOfStock: box.inStock === false } };
}

/** Підбір, якому довіряє накладна: правило власника, вибір людини для такого самого складу або точна перевірка за габаритами всіх товарів. */
export const isReliableSelection = (reason: string): boolean => reason === "rule" || reason === "remembered" || reason === "fits";
