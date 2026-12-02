/**
 * Етап 6, S5 (R9-40): перевірка коду країни для налаштувань фінансів (таблиця прогнозу доставки) — той самий список
 * країн, що й у перевірці даних замовлень (modules/validation/phone.ts: libphonenumber-js `isSupportedCountry`, ISO 3166-1
 * alpha-2), плюс кілька кодів ISO 3166-1 без телефонного плану (Антарктида тощо). «XX», «ZZ», «EU», «UK» — не країни.
 * Серверний модуль: бібліотека важка й не потрапляє в клієнтську збірку сторінки.
 */
import { isSupportedCountry } from "libphonenumber-js/max";

/** Коди ISO 3166-1 alpha-2, яких немає в libphonenumber (немає телефонного плану). */
const ISO_WITHOUT_PHONE_PLAN: ReadonlySet<string> = new Set(["AQ", "BV", "GS", "HM", "PN", "TF", "UM"]);

/** Чи є код (дві великі латинські літери) країною ISO 3166-1 alpha-2. */
export function isIsoCountryCode(code: string): boolean {
  return /^[A-Z]{2}$/.test(code) && (ISO_WITHOUT_PHONE_PLAN.has(code) || isSupportedCountry(code));
}
