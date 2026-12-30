/**
 * Коробка за складом замовлення (рішення власника 30.12.2026: «повна автоматизація з мінімальним ручним втручанням»).
 * Чистий модуль. Коди коробок — налаштування складу (warehouse.boxRules), їх змінює власник; порожній код — правила немає.
 *
 * Джерело правил — накладні власника, які Nova Post уже прийняла: 1 WHEELIE BAR (також із дрібними аксесуарами) їздив в
 * основній коробці, 2–3 великі позиції (WHEELIE BAR, також разом із Mystery Box) — у більшій, демпфер — у своїй.
 * Усе, чого в тих накладних не було (більше трьох, набори, невідомий товар, демпфер разом з іншим), правило не вгадує:
 * далі діє точний підбір за габаритами, а без нього коробку вибирає людина.
 */
import { effectiveLineQuantity } from "~/modules/inventory/quantities";
import { classifyWheelieBar, foldTitle } from "~/modules/products/wheelie-bar";
import type { BoxRules } from "~/modules/settings/schema";
import { isSelectableBox, selectBox, type Box, type SelectBoxOptions, type SelectBoxResult } from "./box-selection";
import { parcelGoods, type ParcelLine } from "./parcel";

export const BOX_RULE_KEYS = ["bar", "bars", "mystery", "damper"] as const satisfies readonly (keyof BoxRules)[];
export type BoxRuleKey = (typeof BOX_RULE_KEYS)[number];

/** Скільки великих позицій разом їздило в більшій коробці за прийнятими накладними. */
export const BOX_RULE_MAX_BARS = 3;

/** Аксесуари, які вже їздили в коробці разом із WHEELIE BAR. */
const SMALL_ACCESSORY = /^(leds?|metal crash pads?|crash pads?|shock cover|cable protectors?|grips?)\b/;

export interface BoxRuleLine extends ParcelLine {
  variant: (NonNullable<ParcelLine["variant"]> & { productTitle: string; title: string | null }) | null;
}

export const isMysteryBox = (productTitle: string): boolean => /\bmystery box\b/.test(foldTitle(productTitle));

/** Яке правило підходить до складу замовлення; null — жодне. */
export function boxRuleFor(items: readonly BoxRuleLine[]): BoxRuleKey | null {
  const n = { bar: 0, mystery: 0, damper: 0, accessory: 0 };
  for (const item of items) {
    const quantity = effectiveLineQuantity(item);
    if (!item.variant || quantity <= 0) continue;
    const { productTitle, title, weightGrams } = item.variant;
    const name = foldTitle(productTitle);
    if (classifyWheelieBar({ productTitle, variantTitle: title, weightGrams }).kind === "steel") n.bar += quantity;
    else if (isMysteryBox(productTitle)) n.mystery += quantity;
    else if (/^steering damper\b/.test(name)) n.damper += quantity;
    else if (SMALL_ACCESSORY.test(name)) n.accessory += quantity;
    else return null;
  }
  const large = n.bar + n.mystery;
  if (n.damper > 0) return n.damper === 1 && large + n.accessory === 0 ? "damper" : null;
  if (n.bar === 0) return n.mystery === 1 && n.accessory === 0 ? "mystery" : null;
  if (large === 1) return "bar";
  return large <= BOX_RULE_MAX_BARS ? "bars" : null;
}

/**
 * Коробка для замовлення — ОДНА функція для накладної, розрахунку доставки, пакування й Telegram: правило власника →
 * точний / приблизний підбір selectBox. Коробка правила має бути активною, з габаритами й витримувати вагу товарів.
 */
export function selectOrderBox<B extends Box>(items: readonly BoxRuleLine[], boxes: readonly B[], rules: BoxRules, opts: SelectBoxOptions = {}): SelectBoxResult<B> {
  const selection = selectBox(parcelGoods(items), boxes, opts);
  const key = BOX_RULE_KEYS.some((k) => rules[k]) ? boxRuleFor(items) : null;
  const code = key ? rules[key] : "";
  const box = code ? boxes.find((b) => b.code === code && isSelectableBox(b)) : undefined;
  if (!box || (box.maxWeightGrams !== null && selection.goods.weightGrams > box.maxWeightGrams)) return selection;
  return { ...selection, box, reason: "rule", flags: { ...selection.flags, outOfStock: box.inStock === false } };
}

/** Підбір, якому довіряє накладна: правило власника або точна перевірка за габаритами всіх товарів. */
export const isReliableSelection = (reason: string): boolean => reason === "rule" || reason === "fits";
