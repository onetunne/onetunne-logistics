/**
 * «У накладній — лише справжні дані» (рішення власника 2026-12-19). Накладна для СПРАВЖНЬОГО перевізника
 * (carrier.mode = "live") не створюється, якщо будь-яке значення запиту — шаблон або підстановка замість відсутнього:
 * - parcel_template — габарити й тара типової (шаблонної) упаковки з налаштувань «Упаковка»: коробку не вибрано, а
 *   автоматичний підбір не дав точного результату (не в усіх товарів є габарити);
 * - parcel_box_without_dimensions — вибрана коробка без внутрішніх габаритів і без виміряних габаритів посилки
 *   (габарити були б шаблонні);
 * - parcel_tare_unknown — вагу посилки розраховано (не зважено), а тара — шаблонна (коробку не вибрано). Вибрана коробка без
 *   заданої ваги НЕ блокує: вага товару в Shopify — вага запакованого товару (InventoryItemMeasurement: «when packaged»), і
 *   саме її власник декларував у накладних, які Nova Post прийняла (рішення власника 30.12.2026);
 * - customs_description_missing — у митній позиції немає власного опису товару англійською;
 * - customs_material_missing — у митній позиції немає матеріалу товару (без нього Nova Post підставляє власне значення
 *   за замовчуванням — за підказкою застосунку, яким власник користувався, «cotton»; рішення власника 2026-12-19);
 * - manufacturer_unconfirmed — митниця ЄС вимагає номер виробника, а власник не підтвердив, що товари виробляє сам
 *   (customs.manufacturerConfirmed; правило ЄС — euProductIdRule, те саме, що будує запит до Nova Post).
 * Тестовий перевізник демо (mode = "test") цією перевіркою не обмежується: дані демо вигадані за визначенням.
 *
 * Чиста функція без БД: createWaybill (до запису «creating»), переоформлення (до скасування старої накладної) і
 * перевірка перед створенням (preflight) викликають ту саму функцію з тим самим запитом.
 */
import { euProductIdRule } from "~/integrations/carriers/nova-post/mapping";
import type { CarrierAdapter, CreateShipmentRequest } from "~/integrations/carriers/types";
import type { ParcelSource, ParcelTareSource } from "~/modules/packaging/parcel";

export const SUBSTITUTE_DATA_CODES = [
  "parcel_template",
  "parcel_box_without_dimensions",
  "parcel_tare_unknown",
  "customs_description_missing",
  "customs_material_missing",
  "manufacturer_unconfirmed",
] as const;
export type SubstituteDataCode = (typeof SUBSTITUTE_DATA_CODES)[number];

export const isSubstituteDataCode = (value: string): value is SubstituteDataCode =>
  (SUBSTITUTE_DATA_CODES as readonly string[]).includes(value);

/** Те, що потрібно перевірці з побудованого запиту (BuiltShipmentRequest у waybill.server.ts). */
export type RealDataInput = Pick<CreateShipmentRequest, "sender" | "recipient" | "customs" | "customsItems"> & {
  parcelSource: ParcelSource;
  parcelWeightSource: "manual" | "computed";
  parcelTareSource: ParcelTareSource;
};

/** Перевірка діє лише для справжнього перевізника; демо-перевізник («test») — без обмежень. */
export function requiresRealData(carrier: Pick<CarrierAdapter, "mode">): boolean {
  return carrier.mode === "live";
}

/** Коди підстановок у запиті (порожньо — усі дані справжні). Порядок — як у SUBSTITUTE_DATA_CODES. */
export function substituteDataProblems(req: RealDataInput): SubstituteDataCode[] {
  const found = new Set<SubstituteDataCode>();
  if (req.parcelSource === "default_package") found.add("parcel_template");
  if (req.parcelSource === "manual_box_default_dims") found.add("parcel_box_without_dimensions");
  // Зважена посилка й товари з Shopify вже містять вагу упаковки; шаблонну тару не додаємо.
  if (req.parcelWeightSource === "computed" && req.parcelTareSource === "template") found.add("parcel_tare_unknown");
  if (req.customsItems.some((i) => !i.description?.trim())) found.add("customs_description_missing");
  // Матеріал англійською (materialEng = material); без нього перевізник підставив би власний — не дані власника.
  if (req.customsItems.some((i) => !i.material?.trim())) found.add("customs_material_missing");
  if (euProductIdRule(req).required && req.customsItems.some((i) => !i.manufacturerProductId?.trim())) {
    found.add("manufacturer_unconfirmed");
  }
  return SUBSTITUTE_DATA_CODES.filter((code) => found.has(code));
}

/** Параметри для BlockedReason "substitute_data" / reissue not_started: коди через кому (перекладає localizeParams). */
export function substituteDataParams(codes: readonly SubstituteDataCode[]): { substitutes: string } {
  return { substitutes: codes.join(",") };
}

/** Зворотне до substituteDataParams: лише відомі коди (параметр приходить із результату дії / payload бота). */
export function parseSubstituteDataParam(value: unknown): SubstituteDataCode[] {
  if (typeof value !== "string") return [];
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(isSubstituteDataCode);
}
