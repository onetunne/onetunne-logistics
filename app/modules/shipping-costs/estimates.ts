/**
 * Етап 6, WP5: «Розрахунок перевізника, не рахунок» (docs/stage6-design.md §7.1, §17.5) — чисті правила для запису
 * оцінки при створенні накладної: перевірка значення, джерело. Без БД.
 */
import { SHIPMENT_ESTIMATE_SOURCES } from "~/domain/finance";
import type { CarrierReportedCost } from "~/integrations/carriers/types";
import { isSupportedCurrency, toMinorForCurrency } from "~/lib/decimal";

export type ShipmentEstimateSource = (typeof SHIPMENT_ESTIMATE_SOURCES)[number];

const AMOUNT_RE = /^\d{1,12}(?:\.\d{1,2})?$/;
const CODE_RE = /^[A-Za-z0-9_.:-]{1,40}$/;

/** Нормалізована оцінка для запису (null — значення пошкоджене / непідтримуване: оцінки немає, накладна не страждає). */
export interface ValidEstimate {
  amount: string;
  currency: string;
  currencyAssumed: boolean;
  serviceCode: string | null;
  payer: string | null;
}

export function validReportedCost(cost: CarrierReportedCost | null | undefined): ValidEstimate | null {
  if (!cost || typeof cost !== "object") return null;
  const amount = typeof cost.amount === "string" ? cost.amount.trim() : "";
  const currency = typeof cost.currency === "string" ? cost.currency.trim().toUpperCase() : "";
  if (!AMOUNT_RE.test(amount) || !/^[A-Z]{3}$/.test(currency) || !isSupportedCurrency(currency)) return null;
  let minor: bigint;
  try {
    minor = toMinorForCurrency(amount, currency);
  } catch {
    return null;
  }
  if (minor < 0n) return null;
  const code = (v: unknown) => (typeof v === "string" && CODE_RE.test(v.trim()) ? v.trim() : null);
  return {
    amount: `${minor / 100n}.${(minor % 100n).toString().padStart(2, "0")}`,
    currency,
    currencyAssumed: cost.currencyAssumed === true,
    serviceCode: code(cost.serviceCode),
    payer: code(cost.payer),
  };
}

/**
 * Джерело оцінки (§17.5): Nova Post — `nova_post_create`; тестовий перевізник у демо — `demo` (§7.1), поза демо (тести) —
 * `test_carrier`; інші перевізники оцінок поки не повертають → null (не записується).
 */
export function estimateSourceFor(carrierCode: string, mode: "demo" | "production"): ShipmentEstimateSource | null {
  if (carrierCode === "nova_post") return "nova_post_create";
  if (carrierCode === "test") return mode === "demo" ? "demo" : "test_carrier";
  return null;
}
