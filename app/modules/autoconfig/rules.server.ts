/** Реєстр правил автоматичного заповнення (порядок виконання — AUTO_RULES у types.ts). */
import type { AutoRuleSet } from "./engine.server";
import { boxRulesRule } from "./rules-boxes.server";
import { customsPayerRule, novaPostCabinetRule } from "./rules-cabinet.server";
import { countryRulesRule, currencyRatesRule, trackingLinkRule } from "./rules-settings.server";
import { shopifyCatalogRule, wheelieBarMaterialRule } from "./rules-shopify.server";

export const AUTO_CONFIG_RULES: AutoRuleSet = {
  trackingLink: trackingLinkRule,
  currencyRates: currencyRatesRule,
  countryRules: countryRulesRule,
  wheelieBarMaterial: wheelieBarMaterialRule,
  boxRules: boxRulesRule,
  novaPostCabinet: novaPostCabinetRule,
  customsPayer: customsPayerRule,
  shopifyCatalog: shopifyCatalogRule,
};
