/**
 * Обов'язкові поля відправника для перевізника, з яким працює магазин, — ОДНЕ правило для форми «Дані відправника», її
 * лічильника й «Готовності до запуску». До полів, потрібних завжди (settings/schema.ts), Nova Post додає email: без нього
 * міжнародну накладну не приймає (nova-post/mapping.ts, emailRequired).
 */
import { NOVA_POST_CODE } from "~/integrations/carriers/nova-post/mapping";
import { requiredShipperFields, type SettingsValue } from "~/modules/settings/schema";

type Shipper = SettingsValue<"shipper">;
export type RequiredSenderField = ReturnType<typeof requiredShipperFields>[number] | "email";

export function requiredSenderFields(shipper: Shipper, defaultCarrierCode: string | null): RequiredSenderField[] {
  return [...requiredShipperFields(shipper), ...(defaultCarrierCode === NOVA_POST_CODE ? (["email"] as const) : [])];
}

/** Незаповнені обов'язкові поля відправника. */
export function missingSenderFields(shipper: Shipper, defaultCarrierCode: string | null): RequiredSenderField[] {
  return requiredSenderFields(shipper, defaultCarrierCode).filter((f) => String(shipper[f] ?? "").trim() === "");
}
