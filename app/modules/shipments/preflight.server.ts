/**
 * «Перевірка перед створенням накладної» (лише читання): ті самі умови й той самий запит, що й createWaybill,
 * але БЕЗ запису в базу і БЕЗ звернення до перевізника. Запит перевіряє адаптер (`validateShipmentRequest` —
 * правила й ліміти полів з документації перевізника), тож власник бачить помилки ДО першої реальної накладної —
 * навіть коли реальне створення ще вимкнено (Nova Post без NOVA_POST_SHIPMENTS_ENABLED).
 *
 * Не гарантує, що перевізник прийме накладну: частину правил (довідники, договір, тарифи) перевіряє лише сам
 * перевізник під час створення. З даних одержувача в результаті — лише країна, місто й номер будинку з квартирою.
 */
import { isOrderFulfilledInShopify } from "~/domain/order-status";
import { requirePermission } from "~/domain/permissions";
import type { CustomsPayerDecision, CustomsPayerReason } from "~/integrations/carriers/nova-post/customs-fees";
import { EU_COUNTRY_CODES, NOVA_POST_CODE, NOVA_POST_DIVISION_NUMBER_PATTERN } from "~/integrations/carriers/nova-post/mapping";
import { CarrierError, type CarrierAdapter, type CarrierErrorDetail, type CarrierErrorKind, type Money, type RateQuote } from "~/integrations/carriers/types";
import { logger } from "~/lib/logger.server";
import { canFinance, requireFinance } from "~/modules/finance/core/access.server";
import { loadCountryRules, loadLineItems, loadOrderRow, toValidationInput } from "~/modules/orders/repository.server";
import { validationOptions } from "~/modules/orders/workflow.server";
import { getSettings } from "~/modules/settings/settings.server";
import { externalBlock, externalWaybillCheck, savedCabinet } from "~/modules/shipments/external-waybills.server";
import { requiresRealData, substituteDataParams, substituteDataProblems } from "~/modules/shipments/real-data";
import { dryRunShipmentRequest, type BuiltShipmentRequest, findActiveShipment, missingShipperFields, withoutStaleParcel } from "~/modules/shipments/waybill.server";
import { shopifyLinesPending } from "~/modules/shopify-sync/pending-lines.server";
import { validateOrder } from "~/modules/validation";
import type { ServiceContext } from "~/server/types";

/** Ключі перевірок (порядок — як у createWaybill). Текст — i18n `order.preflight.check.<key>`. */
export const PREFLIGHT_CHECKS = [
  "carrier",
  "status",
  "shopify",
  /** Накладної, зробленої поза застосунком, не видно (збережені дані; кабінет перечитує лише створення). */
  "external",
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

/**
 * Попередження, які НЕ блокують створення: наслідок, про який власник має знати до натискання кнопки. Текст — i18n
 * `order.preflight.notice.<key>`.
 */
export const PREFLIGHT_NOTICES = [
  /** Налаштовано DDP, але за правилами Nova Post мито цього відправлення сплатить одержувач. */
  "dutiesByRecipient",
  /** Nova Post дозволяє відправнику платити, але межу вартості не порівняно (немає курсу чи самої межі). */
  "dutiesLimitNotChecked",
  /** Відповіді довідника Nova Post для країни немає; платника «відправник» усе одно вказано в накладній (ЄС, GB, US). */
  "dutiesNotConfirmed",
  /** Відповіді немає, і платника в накладній не вказуємо — типово Nova Post стягує мито з одержувача. */
  "dutiesPayerNotSent",
  /** Платник доставки — відправник, а номера договору немає: Nova Post мовчки переходить на готівку. */
  "contractMissing",
] as const;
export type PreflightNotice = (typeof PREFLIGHT_NOTICES)[number];

/** Рішення про платника мита в тому вигляді, який показують перевірка перед створенням і картка накладної. */
export function customsPayerSummary(payer: CustomsPayerDecision | null | undefined) {
  return payer?.reason ? { who: payer.payer, reason: payer.reason, limit: payer.limit, sent: payer.send } : null;
}

function payerNotice(payer: CustomsPayerDecision | null): PreflightNotice | null {
  switch (payer?.reason) {
    case "sender_not_allowed":
    case "over_limit":
      return "dutiesByRecipient";
    case "limit_not_checked":
      return "dutiesLimitNotChecked";
    case "not_confirmed":
      return payer.send ? "dutiesNotConfirmed" : "dutiesPayerNotSent";
    default:
      // Дозволено довідником або DAP вибрав сам власник — нового наслідку немає.
      return null;
  }
}

export interface PreflightSummary {
  senderBranch: string | null;
  senderBranchFromDirectory: boolean;
  recipientCountry: string;
  recipientCity: string;
  /**
   * Номер будинку й решта рядка 1 (квартира) — так, як їх отримає перевізник: людина має помітити переплутану квартиру до
   * створення. null у building — номера не видно (carrierProblems). Вулиці тут немає навмисно.
   */
  recipientBuilding: string | null;
  recipientUnit: string | null;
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
    /** Умова поставки, що справді піде перевізнику (може відрізнятися від налаштувань — див. payer). */
    incoterm: string;
    /** Хто сплачує мито й чому (Nova Post, міжнародні відправлення); null — діє лише умова поставки. */
    payer: { who: CustomsPayerDecision["payer"]; reason: CustomsPayerReason; limit: Money | null; sent: boolean } | null;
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
  carrier: { code: string; displayName: string; mode: string; canCreate: boolean; canValidate: boolean; canQuote: boolean } | null;
  checks: PreflightCheck[];
  /** Помилки запиту за правилами перевізника (поле + текст англійською; мовою інтерфейсу — components/carrier-problem.ts). */
  carrierProblems: Array<{ field: string | null; message: string }>;
  /** Попередження без блокування: на `ready` не впливають. */
  notices: PreflightNotice[];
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
        // Вартість за договором власника — лише власнику (як і всі суми витрат).
        canQuote: adapter.mode === "live" && adapter.capabilities.rates && typeof adapter.quoteRates === "function" && canFinance(ctx.actor, "view"),
      }
    : null;
  checks.push({ key: "carrier", ok: carrier !== null, params: carrier ? { carrier: carrier.displayName } : {} });
  checks.push({ key: "status", ok: order.status === "awaiting_review", params: { status: order.status } });
  checks.push({ key: "shopify", ok: !shopifyLinesPending(order) && !isOrderFulfilledInShopify(order) });
  const external = externalBlock(await externalWaybillCheck(ctx.db, order, await savedCabinet(ctx), ctx.now()));
  checks.push({ key: "external", ok: external === null, params: external?.params ?? {} });

  const settings = await getSettings(ctx.db);
  const missing = missingShipperFields(settings);
  checks.push({ key: "shipper", ok: missing.length === 0, params: { fields: missing.join(", ") } });
  if (adapter?.code === NOVA_POST_CODE) {
    const branch = settings.shipper.carrierBranch.trim();
    checks.push({ key: "division", ok: settings.shipper.senderDivision !== null || NOVA_POST_DIVISION_NUMBER_PATTERN.test(branch) });
  }

  const items = await loadLineItems(ctx.db, orderId);
  const effective = await withoutStaleParcel(ctx.db, order);
  const check = validateOrder(toValidationInput({ order: effective, items }), await loadCountryRules(ctx.db), await validationOptions(ctx.db));
  checks.push({ key: "validation", ok: !check.blocking, params: { count: check.issues.filter((i) => i.severity === "error").length } });

  // Той самий запит, що й createWaybill (коробка, вага, митні позиції); reference — тимчасовий (нічого не записується).
  const request = await dryRunShipmentRequest(ctx.db, order, items, settings, ctx.now(), { carrierCode: adapter?.code, mode: ctx.mode });
  if (adapter && requiresRealData(adapter)) {
    const substitutes = substituteDataProblems(request);
    checks.push({ key: "realData", ok: substitutes.length === 0, params: substituteDataParams(substitutes) });
  }
  let carrierProblems: WaybillPreflight["carrierProblems"] = [];
  if (adapter?.validateShipmentRequest) {
    carrierProblems = problemsOf(await adapter.validateShipmentRequest(request));
    checks.push({ key: "carrierRules", ok: carrierProblems.length === 0, params: { count: carrierProblems.length } });
  }

  const payer = request.customsPayer;
  const notices = [payerNotice(payer)].filter((n) => n !== null);
  // Документація (payerContractNumber): для платника Sender із безготівковою оплатою без номера договору «the payment method will
  // automatically default to cash» — Nova Post про це не повідомляє. Сам номер тут не показується (його бачить лише власник).
  if (adapter?.code === NOVA_POST_CODE && settings.novaPost.payerType === "Sender" && !settings.novaPost.payerContractNumber.trim()) {
    notices.push("contractMissing");
  }

  const parcel = request.parcels[0]!;
  const division = settings.shipper.senderDivision;
  const summary: PreflightSummary = {
    senderBranch: division ? `${division.name} (${division.settlement})` : request.sender.branchCode ?? null,
    senderBranchFromDirectory: division !== null,
    recipientCountry: request.recipient.address.countryCode,
    recipientCity: request.recipient.address.city,
    recipientBuilding: request.recipient.address.building ?? null,
    recipientUnit: request.recipient.address.unit ?? null,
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
          payer: customsPayerSummary(payer),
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
  return { carrier, checks, carrierProblems, notices, summary, ready: checks.every((c) => c.ok) };
}

export type WaybillQuote =
  | { kind: "quoted"; carrier: string; quotes: RateQuote[] }
  | { kind: "unavailable" }
  /** message — текст перевізника (мовою інтерфейсу — components/carrier-problem.ts). */
  | { kind: "failed"; carrier: string; errorKind: CarrierErrorKind | "unexpected"; message: string };

/**
 * Можлива вартість ЦІЄЇ накладної від перевізника до її створення: посилка, митні позиції й платник мита — з того самого
 * запиту, що й createWaybill. Лише розрахунок: накладна не створюється, у базу нічого не пишеться. Лише власник.
 */
export async function quoteWaybill(ctx: ServiceContext, orderId: string): Promise<WaybillQuote> {
  requireFinance(ctx, "view");
  requirePermission(ctx.actor, "waybills.create");
  const adapter = ctx.carriers.getDefault();
  if (!adapter || adapter.mode !== "live" || !adapter.capabilities.rates || !adapter.quoteRates) return { kind: "unavailable" };
  const order = await loadOrderRow(ctx.db, orderId);
  const items = await loadLineItems(ctx.db, orderId);
  const settings = await getSettings(ctx.db);
  const request = await dryRunShipmentRequest(ctx.db, order, items, settings, ctx.now(), { carrierCode: adapter.code, mode: ctx.mode });
  return quoteRequest(adapter, request);
}

/** Ціна вже побудованого запиту (нічого не створює й не записує). */
export async function quoteRequest(adapter: CarrierAdapter, request: BuiltShipmentRequest): Promise<WaybillQuote> {
  if (!adapter.quoteRates) return { kind: "unavailable" };
  try {
    const quotes = await adapter.quoteRates({
      origin: request.sender.address,
      destination: request.recipient.address,
      parcels: request.parcels,
      declaredValue: request.declaredValue,
      items: request.customsItems.map((i) => ({
        hsCode: i.hsCode.trim() || null,
        quantity: i.quantity,
        unitValue: i.unitValue,
        weightGrams: i.weightGrams,
      })),
      ...(request.customs
        ? { incoterm: request.customs.incoterm, dutiesPayer: request.customs.dutiesPayer, exportReason: request.customs.exportReason }
        : {}),
    });
    return { kind: "quoted", carrier: adapter.displayName, quotes };
  } catch (e) {
    const errorKind = e instanceof CarrierError ? e.kind : "unexpected";
    // Текст відповіді може повторювати дані запиту — у журнал лише тип.
    logger.warn("waybill_quote.failed", { carrier: adapter.code, errorKind });
    const message = e instanceof CarrierError ? (e.details.map((d) => d.message).join("; ") || e.message).slice(0, 500) : "";
    return { kind: "failed", carrier: adapter.displayName, errorKind, message };
  }
}
