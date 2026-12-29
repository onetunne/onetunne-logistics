/**
 * HS-код WHEELIE BAR за країною одержувача (рішення власника 29.12.2026): один код — для вибраних країн, інший — для решти.
 * Чистий модуль. Коди — налаштування «Митні документи» (customs.wheelieBarHs), їх змінює власник.
 *
 * Пріоритет: код, вписаний у застосунку для товару, → правило за країною → код із Shopify. Правило діє лише для товару,
 * який classifyWheelieBar упевнено визнає САМИМ WHEELIE BAR: аксесуари, набори й сумнівні назви код не отримують.
 * Одна функція для накладної, інвойсу, перевірки даних, розрахунку мита й сторінок — код не може розійтися.
 */
import type { WheelieBarHs } from "~/modules/settings/schema";
import type { OverrideField } from "./customs-overrides";
import { classifyWheelieBar } from "./wheelie-bar";

export type HsCodeSource = "manual" | "country_rule" | "shopify" | "none";

/** Незаповнене правило нічого не змінює. */
export const hsRuleActive = (rule: WheelieBarHs): boolean => rule.defaultCode !== "" || rule.countries.length > 0;

/** Код правила для країни; країна невідома → код «для решти» (накладну без країни все одно не створити). */
export function hsRuleCode(rule: WheelieBarHs, country: string | null | undefined): string | null {
  const code = (country ?? "").trim().toUpperCase();
  return rule.countries.find((c) => c.country === code)?.hsCode ?? (rule.defaultCode || null);
}

/** Відбиток кодів: підтвердження брокера діє лише для тих кодів, які він бачив. */
export const hsRuleFingerprint = (rule: WheelieBarHs): string =>
  [...rule.countries.map((c) => `${c.country}:${c.hsCode}`).sort(), `*:${rule.defaultCode}`].join("|");

/** Коди ще не звірені з митним брокером (або змінені після звірки). */
export const hsBrokerCheckPending = (rule: WheelieBarHs): boolean => hsRuleActive(rule) && rule.brokerConfirmed !== hsRuleFingerprint(rule);

export interface HsRuleProduct {
  title: string | null | undefined;
  handle?: string | null;
}

interface RuledVariant {
  title: string | null;
  hsCode: string | null;
  weightGrams: number | null;
  overriddenFields: readonly OverrideField[];
}

/** Чи застосовується правило: код не вписано вручну, і це саме WHEELIE BAR. */
export const hsRuleApplies = (v: RuledVariant, product: HsRuleProduct): boolean =>
  !v.overriddenFields.includes("hsCode") &&
  classifyWheelieBar({ productTitle: product.title ?? "", variantTitle: v.title, handle: product.handle, weightGrams: v.weightGrams }).kind === "steel";

export function withHsRule<T extends RuledVariant>(
  v: T,
  product: HsRuleProduct,
  country: string | null | undefined,
  rule: WheelieBarHs,
): T & { hsCodeSource: HsCodeSource } {
  const ruled = hsRuleActive(rule) && hsRuleApplies(v, product) ? hsRuleCode(rule, country) : null;
  if (ruled !== null) return { ...v, hsCode: ruled, hsCodeSource: "country_rule" };
  const has = (v.hsCode ?? "").trim() !== "";
  return { ...v, hsCodeSource: !has ? "none" : v.overriddenFields.includes("hsCode") ? "manual" : "shopify" };
}
