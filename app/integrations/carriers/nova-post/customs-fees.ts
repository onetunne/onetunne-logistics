/**
 * Хто сплачує митні платежі країни призначення (Nova Post, invoice.payerFeesCustoms) — чисті правила без мережі й бази.
 *
 * Рішення власника: «усі митні платежі, які Nova Post дозволяє платити відправнику, плачу я» (DDP). Що саме дозволено,
 * каже довідник GET /dictionary/customs-fees/{code} (api-portal.novapost.com/methods/methods/dictionaries.md):
 * - «If the `customsFeesActive` value is `false`, the sender cannot act as the customs-duty payer for the selected country.»
 * - «If the declared parcel value exceeds `maxDeclaredCost`, the sender cannot act as the customs-duty payer. In this case,
 *   the `payerFeesCustoms` parameter must be set to `Recipient`.» (межі — «in the recipient country's currency»);
 * - «If the declared parcel value is lower than `minDeclaredCost`, customs duties are not applied to the parcel.» — тож
 *   нижня межа на платника не впливає.
 * Без поля payerFeesCustoms Nova Post сама ставить «Recipient», тобто мито мовчки переходить на покупця. Тому рішення
 * приймається до запиту й видиме в перевірці, знімку запиту та інвойсі.
 */
import { fromMinor, isPositiveMoney, toMinor } from "~/lib/money";
import type { Incoterm, Money } from "../types";
import { EU_COUNTRY_CODES } from "./mapping";

/** Відповідь довідника для однієї країни (суми — десяткові рядки у валюті країни одержувача). */
export type CustomsFeesEntry =
  | { status: "ok"; active: boolean; min: string | null; max: string | null }
  /**
   * 422 «The selected country is invalid.»: довідник описано лише для напрямку UA-EU, тож це «налаштування немає» —
   * НЕ «Nova Post туди не доставляє».
   */
  | { status: "no_setting" }
  /** Методу немає, невідома форма відповіді чи інша відмова: відповіді довідника немає. */
  | { status: "unavailable"; http: number | null };

export interface CustomsFeesSnapshot {
  /** Код країни → відповідь і час її отримання (ISO). */
  countries: Record<string, CustomsFeesEntry & { at: string }>;
  /** Ендпоінт, який відповів останнім (ua — api.novaposhta.ua, world — api.novapost.com). */
  endpoint: "ua" | "world";
}

/** Число ≥ 0 з відповіді API → десятковий рядок; дробова частина понад соті відкидається (верхню межу не завищуємо). */
function amountOf(value: unknown): string | null {
  const text = typeof value === "number" && Number.isFinite(value) ? String(value) : typeof value === "string" ? value.trim() : "";
  const m = /^(\d{1,15})(?:\.(\d+))?$/.exec(text);
  return m ? fromMinor(toMinor(`${m[1]}.${(m[2] ?? "").slice(0, 2).padEnd(2, "0")}`)) : null;
}

/**
 * Тіло відповіді довідника → межі. Форми дві (changelog «Customs Fees Settings Response Update», червень 2026):
 * нинішня {customsFeesActive, minDeclaredCost, maxDeclaredCost} і попередня {customFeeActive, declaredCost}, де declaredCost —
 * «The maximum amount of the parcel value». Немає ознаки true/false → null (не вгадуємо).
 */
export function parseCustomsFees(body: unknown): { active: boolean; min: string | null; max: string | null } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (typeof b.customsFeesActive === "boolean") {
    return { active: b.customsFeesActive, min: amountOf(b.minDeclaredCost), max: amountOf(b.maxDeclaredCost) };
  }
  if (typeof b.customFeeActive === "boolean") return { active: b.customFeeActive, min: null, max: amountOf(b.declaredCost) };
  return null;
}

/**
 * Валюта країни — для порівняння з межею довідника (у відповіді коду валюти немає). Країни — з типових правил країн
 * (validation/default-country-rules.ts). Країни немає в переліку → межу не перевірити (limit_not_checked), не блокування.
 */
export const CUSTOMS_LIMIT_CURRENCY: Readonly<Record<string, string>> = {
  AT: "EUR", BE: "EUR", BG: "EUR", CY: "EUR", DE: "EUR", EE: "EUR", ES: "EUR", FI: "EUR", FR: "EUR", GR: "EUR", HR: "EUR",
  IE: "EUR", IT: "EUR", LT: "EUR", LU: "EUR", LV: "EUR", MC: "EUR", MT: "EUR", NL: "EUR", PT: "EUR", SI: "EUR", SK: "EUR",
  CZ: "CZK", DK: "DKK", HU: "HUF", PL: "PLN", RO: "RON", SE: "SEK",
  GB: "GBP", US: "USD", CA: "CAD", CH: "CHF", LI: "CHF", NO: "NOK", IS: "ISK", AU: "AUD", JP: "JPY", IL: "ILS", AE: "AED",
  HK: "HKD", CL: "CLP", MD: "MDL", GE: "GEL", RS: "RSD", BA: "BAM",
};

export function customsLimitCurrency(country: string): string | null {
  return CUSTOMS_LIMIT_CURRENCY[country.trim().toUpperCase()] ?? null;
}

/**
 * Країни поза ЄС, для яких поле надсилається завжди. Опис поля при створенні каже «required and valid only for the UA-EU
 * direction», але для США офіційні приклади містять `"incoterm": "DDP", … "payerFeesCustoms": "Sender"`
 * (changelog «…calculator for shipments to the United States»), а Велика Британія — у переліку країн, де «the client wants to
 * pay the customs duties themselves (as the sender…)» (changelog «Changes to the Delivery Cost Calculator in Europe»).
 */
const DOCUMENTED_OUTSIDE_EU: ReadonlySet<string> = new Set(["GB", "US"]);

export type CustomsPayerReason =
  /** Умову DAP вибрав власник. */
  | "dap_configured"
  /** Довідник дозволяє відправнику платити, і вартість у межах. */
  | "sender_allowed"
  /** Довідник: для цієї країни відправник платити не може. */
  | "sender_not_allowed"
  /** Вартість вища за межу довідника. */
  | "over_limit"
  /** Довідник дозволяє, але межу не порівняно (немає курсу, валюти країни чи самої межі). */
  | "limit_not_checked"
  /** Відповіді довідника для країни немає. */
  | "not_confirmed";

export interface CustomsPayerDecision {
  /** Умова поставки, що піде в запит, знімок, фінанси й інвойс. */
  incoterm: Incoterm;
  payer: "Sender" | "Recipient";
  /** Чи надсилати invoice.payerFeesCustoms. false — поле не передається (платника визначає Nova Post, типово «Recipient»). */
  send: boolean;
  reason: CustomsPayerReason;
  /** Межа довідника у валюті країни, якщо відома. */
  limit: Money | null;
}

/**
 * Таблиця рішень. value — більша з двох сум: інвойс чи оголошена вартість (валюта замовлення); valueInCountryCurrency — та
 * сама сума у валюті країни (null — перерахувати не вдалося). Рішення про «не дозволено» — лише за відповіддю довідника:
 * без неї лишається налаштування власника (DDP) з позначкою «не підтверджено».
 */
export function decideCustomsPayer(input: {
  configured: Incoterm;
  country: string;
  value: Money;
  entry: CustomsFeesEntry | null;
  valueInCountryCurrency: Money | null;
}): CustomsPayerDecision {
  const country = input.country.trim().toUpperCase();
  const entry = input.entry?.status === "ok" ? input.entry : null;
  const send = EU_COUNTRY_CODES.has(country) || DOCUMENTED_OUTSIDE_EU.has(country) || entry?.active === true;
  const recipient = (reason: CustomsPayerReason, limit: Money | null = null): CustomsPayerDecision => ({
    incoterm: "DAP",
    payer: "Recipient",
    send,
    reason,
    limit,
  });
  const sender = (reason: CustomsPayerReason, limit: Money | null = null): CustomsPayerDecision => ({
    incoterm: "DDP",
    payer: "Sender",
    send,
    reason,
    limit,
  });
  if (input.configured === "DAP") return recipient("dap_configured");
  if (!entry) return sender("not_confirmed");
  if (!entry.active) return recipient("sender_not_allowed");
  const currency = customsLimitCurrency(country);
  // Увімкнено без додатної межі — порівнювати нема з чим: дозвіл є, тож платить відправник, але з позначкою.
  const limit = currency && isPositiveMoney(entry.max) ? { amount: entry.max!, currency } : null;
  const value = [input.value, input.valueInCountryCurrency].find((v) => v !== null && v.currency === limit?.currency) ?? null;
  if (!limit || !value) return sender("limit_not_checked", limit);
  return toMinor(value.amount) > toMinor(limit.amount) ? recipient("over_limit", limit) : sender("sender_allowed", limit);
}

/** Більша з двох сум в одній валюті; різні валюти — перша (порівняти без курсу не можна). */
export function largerMoney(a: Money, b: Money): Money {
  return a.currency === b.currency && toMinor(b.amount) > toMinor(a.amount) ? b : a;
}

/**
 * Сума × P(з) / P(у), де P — курс до гривні (той самий масштаб), з округленням УГОРУ до сотої: занижене значення могло б
 * помилково вкластися в межу довідника.
 */
export function convertRoundedUp(amount: string, rateFrom: bigint, rateTo: bigint): string {
  if (rateFrom <= 0n || rateTo <= 0n) throw new RangeError("rate must be positive");
  const scaled = toMinor(amount) * rateFrom;
  return fromMinor((scaled + rateTo - 1n) / rateTo);
}
