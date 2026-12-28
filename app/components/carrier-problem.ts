/**
 * «Що відхилить перевізник» (перевірка перед створенням накладної) — мовою інтерфейсу й словами, з яких видно, що саме
 * виправити. nova-post/mapping.ts складає ці відмови англійською, «шлях поля: пояснення», як у документації. Чого тут немає,
 * показується як є: англійська відмова корисніша за вигаданий переклад. Новий текст у mapping.ts → рядок тут (тест
 * tests/pages/carrier-problems.test.ts збирає відмови самою перевіркою перевізника).
 */
import type { TFunction } from "~/i18n";

/** Пояснення → текст `carrierProblem.<ключ>`; групи виразу — його параметри. Перший збіг виграє. */
const REASONS: ReadonlyArray<readonly [RegExp, string]> = [
  // Адреса реєстрації — це адреса доставки (з дозволу власника), тож її поля виправляються разом із нею.
  [/^recipient\.registrationAddressRecipient\.\w+: /, "registrationSame"],
  [/^recipient\.registrationAddressRecipient: /, "registration"],
  [/\.building: house\/building number is required/, "building"],
  [/\.note: address line 2 repeats the building number/, "noteIsBuilding"],
  [/\.note: the flat .* are longer than (?<max>\d+) characters \((?<length>\d+)\)/, "noteTooLong"],
  [/\.region: region\/state is required/, "region"],
  // Формат регіону перевіряється лише для США (код штату).
  [/\.region: invalid format$/, "regionFormat"],
  [/^recipient\.email: email is required/, "email"],
  [/^sender\.divisionNumber: /, "division"],
  [/\.hsCode: HS code must have (?<min>\d+) to (?<max>\d+) digits/, "hsRange"],
  [/\.hsCode: HS code must have exactly (?<digits>\d+) digits/, "hsExact"],
  [/\.nsPid: EU customs/, "manufacturer"],
  [/\.insuranceCost: declared value must be greater than 0$/, "declaredValue"],
  // Загальні правила будь-якого поля.
  [/: (?:required|email is required for international shipments|parcel (?:dimensions are|weight is) required)$/, "required"],
  [/: longer than (?<max>\d+) characters \((?<length>\d+)\)/, "tooLong"],
  [/: invalid format$/, "invalid"],
  [/: (?:Nova Post does not accept the characters|contains a line break|contains an HTML code)/, "forbidden"],
];

/** Останнє слово шляху → назва поля (підписи полів замовлення — ті самі, що у формі адреси). */
const PLACES: Readonly<Record<string, string>> = {
  name: "carrierProblem.place.name",
  companyName: "field.shipping.company",
  phone: "carrierProblem.place.phone",
  email: "field.email",
  countryCode: "field.shipping.countryCode",
  city: "field.shipping.city",
  postCode: "field.shipping.postalCode",
  region: "field.shipping.province",
  street: "carrierProblem.place.street",
  building: "carrierProblem.place.building",
  note: "field.shipping.address2",
  registrationAddressRecipient: "carrierProblem.place.registration",
  divisionNumber: "carrierProblem.place.branch",
  hsCode: "field.variant.hsCode",
  nameEng: "field.variant.customsDescription",
  material: "carrierProblem.place.material",
  materialEng: "carrierProblem.place.material",
  madeInCountryCode: "field.variant.countryOfOrigin",
  nsPid: "carrierProblem.place.manufacturerId",
  length: "carrierProblem.place.length",
  width: "carrierProblem.place.width",
  height: "carrierProblem.place.height",
  actualWeight: "carrierProblem.place.weight",
  insuranceCost: "carrierProblem.place.declaredValue",
};

/** «recipient.addressParts.city» → «Місто», «sender.phone» → «Дані відправника → Телефон», «invoice.items.0.hsCode» → «Товар 1 → HS-код». */
function placeOf(path: string, t: TFunction): string | null {
  const parts = path.split(".");
  let field = parts.includes("registrationAddressRecipient") ? "registrationAddressRecipient" : parts.at(-1)!;
  if (parts[0] === "invoice" && field === "name") field = "nameEng";
  const label = PLACES[field];
  if (!label) return null;
  if (parts[0] === "sender") return `${t("carrierProblem.sender")} → ${t(label)}`;
  return parts[0] === "invoice" ? `${t("carrierProblem.item", { number: Number(parts[2]) + 1 })} → ${t(label)}` : t(label);
}

export function carrierProblemText(message: string, t: TFunction): string {
  for (const [pattern, key] of REASONS) {
    const found = pattern.exec(message);
    const place = found && placeOf(message.slice(0, message.indexOf(": ")), t);
    if (place) return t(`carrierProblem.${key}`, { ...found.groups, place });
  }
  return message;
}
