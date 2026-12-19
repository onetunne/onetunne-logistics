/**
 * «Перевірка перед створенням накладної» (лише читання): ті самі умови й той самий запит, що й createWaybill,
 * але БЕЗ запису в базу і БЕЗ звернення до перевізника. Запит перевіряє адаптер (`validateShipmentRequest` —
 * правила й ліміти полів з документації перевізника), тож власник бачить помилки ДО першої реальної накладної —
 * навіть коли реальне створення ще вимкнено (Nova Post без NOVA_POST_SHIPMENTS_ENABLED).
 *
 * Не гарантує, що перевізник прийме накладну: частину правил (довідники, договір, тарифи) перевіряє лише сам
 * перевізник під час створення. Без персональних даних у результаті (лише країна/місто одержувача).
 */
import { isOrderFulfilledInShopify } from "~/domain/order-status";
import { requirePermission } from "~/domain/permissions";
import { EU_COUNTRY_CODES, NOVA_POST_CODE, NOVA_POST_DIVISION_NUMBER_PATTERN } from "~/integrations/carriers/nova-post/mapping";
import type { CarrierErrorDetail } from "~/integrations/carriers/types";
import { loadCountryRules, loadLineItems, loadOrderRow, toValidationInput } from "~/modules/orders/repository.server";
import { validationOptions } from "~/modules/orders/workflow.server";
import { getSettings } from "~/modules/settings/settings.server";
import { requiresRealData, substituteDataParams, substituteDataProblems } from "~/modules/shipments/real-data";
import { dryRunShipmentRequest, findActiveShipment, missingShipperFields } from "~/modules/shipments/waybill.server";
import { shopifyLinesPending } from "~/modules/shopify-sync/pending-lines.server";
import { validateOrder } from "~/modules/validation";
import type { ServiceContext } from "~/server/types";

/** Ключі перевірок (порядок — як у createWaybill). Текст — i18n `order.preflight.check.<key>`. */
export const PREFLIGHT_CHECKS = [
  "carrier",
  "status",
  "shopify",
  "shipper",
  "division",
  "validation",
  /** Лише для справжнього перевізника: у запиті немає шаблонів і підстановок (shipments/real-data.ts). */
  "realData",
  "carrierRules",
] as const;
export type PreflightCheckKey = (typeof PREFLIGHT_CHECKS)[number];

export interface PreflightCheck {
  key: PreflightCheckKey;
  ok: boolean;
  /** Параметри тексту (напр. статус, поля). Без персональних даних. */
  params?: Record<string, string | number>;
}

export interface PreflightSummary {
  senderBranch: string | null;
  senderBranchFromDirectory: boolean;
  recipientCountry: string;
  recipientCity: string;
  packageCode: string;
  parcelSource: string;
  /** null — габарити невідомі (перевізник рахує за фактичною вагою). */
  dimensionsCm: { length: number | null; width: number | null; height: number | null };
  actualWeightGrams: number;
  volumetricWeightGrams: number | null;
  chargeableWeightGrams: number;
  weightSource: "manual" | "computed";
  declaredValue: { amount: string; currency: string };
  customs: {
    incoterm: string;
    invoiceType: string;
    total: { amount: string; currency: string };
    items: number;
    missingHs: number;
    /**
     * Митниця ЄС (Nova Post, з 01.11.2026): позицій без SKU, для яких номером товару (M-PID) надсилається номер варіанта
     * Shopify. 0 — усі з SKU або відправлення не до ЄС.
     */
    euNoSku: number;
  } | null;
}

export interface WaybillPreflight {
  carrier: { code: string; displayName: string; mode: string; canCreate: boolean; canValidate: boolean } | null;
  checks: PreflightCheck[];
  /** Помилки запиту за правилами перевізника (поле + текст перевізника англійською, як у документації). */
  carrierProblems: Array<{ field: string | null; message: string }>;
  summary: PreflightSummary | null;
  /** Усі перевірки пройдено (реальне створення може бути ще вимкнено — carrier.canCreate). */
  ready: boolean;
}

const MAX_PROBLEMS = 20;

function problemsOf(details: readonly CarrierErrorDetail[]): WaybillPreflight["carrierProblems"] {
  return details.slice(0, MAX_PROBLEMS).map((d) => ({ field: d.field ?? null, message: d.message.slice(0, 300) }));
}

/**
 * Перевірка перед створенням для замовлення без активної накладної. null — у замовлення вже є активна накладна
 * (перевіряти нічого: створення повернуло б наявну). Дозвіл — waybills.create (як у кнопки «Створити накладну»).
 */
export async function preflightWaybill(ctx: ServiceContext, orderId: string): Promise<WaybillPreflight | null> {
  requirePermission(ctx.actor, "waybills.create");
  if (await findActiveShipment(ctx.db, orderId)) return null;
  const order = await loadOrderRow(ctx.db, orderId);
  const adapter = ctx.carriers.getDefault();
  const checks: PreflightCheck[] = [];
  const carrier = adapter
    ? {
        code: adapter.code,
        displayName: adapter.displayName,
        mode: adapter.mode,
        canCreate: adapter.capabilities.createShipment,
        canValidate: typeof adapter.validateShipmentRequest === "function",
      }
    : null;
  checks.push({ key: "carrier", ok: carrier !== null, params: carrier ? { carrier: carrier.displayName } : {} });
  checks.push({ key: "status", ok: order.status === "awaiting_review", params: { status: order.status } });
  checks.push({ key: "shopify", ok: !shopifyLinesPending(order) && !isOrderFulfilledInShopify(order) });

  const settings = await getSettings(ctx.db);
  const missing = missingShipperFields(settings);
  checks.push({ key: "shipper", ok: missing.length === 0, params: { fields: missing.join(", ") } });
  if (adapter?.code === NOVA_POST_CODE) {
    const branch = settings.shipper.carrierBranch.trim();
    checks.push({ key: "division", ok: settings.shipper.senderDivision !== null || NOVA_POST_DIVISION_NUMBER_PATTERN.test(branch) });
  }

  const items = await loadLineItems(ctx.db, orderId);
  const check = validateOrder(toValidationInput({ order, items }), await loadCountryRules(ctx.db), await validationOptions(ctx.db));
  checks.push({ key: "validation", ok: !check.blocking, params: { count: check.issues.filter((i) => i.severity === "error").length } });

  // Той самий запит, що й createWaybill (коробка, вага, митні позиції); reference — тимчасовий (нічого не записується).
  const request = await dryRunShipmentRequest(ctx.db, order, items, settings, ctx.now());
  if (adapter && requiresRealData(adapter)) {
    const substitutes = substituteDataProblems(request);
    checks.push({ key: "realData", ok: substitutes.length === 0, params: substituteDataParams(substitutes) });
  }
  let carrierProblems: WaybillPreflight["carrierProblems"] = [];
  if (adapter?.validateShipmentRequest) {
    carrierProblems = problemsOf(await adapter.validateShipmentRequest(request));
    checks.push({ key: "carrierRules", ok: carrierProblems.length === 0, params: { count: carrierProblems.length } });
  }

  const parcel = request.parcels[0]!;
  const division = settings.shipper.senderDivision;
  const summary: PreflightSummary = {
    senderBranch: division ? `${division.name} (${division.settlement})` : request.sender.branchCode ?? null,
    senderBranchFromDirectory: division !== null,
    recipientCountry: request.recipient.address.countryCode,
    recipientCity: request.recipient.address.city,
    packageCode: request.packageCode,
    parcelSource: request.parcelSource,
    dimensionsCm: { length: parcel.lengthCm, width: parcel.widthCm, height: parcel.heightCm },
    actualWeightGrams: parcel.actualWeightGrams,
    volumetricWeightGrams: parcel.volumetricWeightGrams,
    chargeableWeightGrams: parcel.chargeableWeightGrams,
    weightSource: request.parcelWeightSource,
    declaredValue: request.declaredValue,
    customs: request.customs
      ? {
          incoterm: request.customs.incoterm,
          invoiceType: request.customs.invoiceType,
          total: request.customs.totalValue,
          items: request.customsItems.length,
          missingHs: request.customsItems.filter((i) => !i.hsCode.trim()).length,
          euNoSku:
            adapter?.code === NOVA_POST_CODE && EU_COUNTRY_CODES.has(request.recipient.address.countryCode.toUpperCase())
              ? request.customsItems.filter((i) => !i.sku?.trim() && Boolean(i.merchantProductId?.trim())).length
              : 0,
        }
      : null,
  };
  return { carrier, checks, carrierProblems, summary, ready: checks.every((c) => c.ok) };
}
