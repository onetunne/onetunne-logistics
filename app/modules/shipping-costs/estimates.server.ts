/**
 * Етап 6, WP5: запис «Розрахунку перевізника» при створенні накладної (docs/stage6-design.md §7.1, §17.5) — ВНУТРІШНЯ
 * функція (F8): її викликає markCreated (waybill.server.ts) у транзакції створення накладної від імені працівника, тож
 * актора не перевіряє й нічого грошового не повертає (лише ознаку «записано»). Сторінки, маршрути, команди й ШІ модуль
 * не імпортують (тест-сканер; реєстрація — запит до ядра у звіті WP5).
 *
 * ГАРАНТІЯ (вимога власника, етап 3 лише доповнюється): запис оцінки НІКОЛИ не робить успішно створену накладну
 * помилкою чи дублікатом — він виконується в SAVEPOINT; будь-яка помилка (пошкоджене значення, CHECK, конфлікт) лише
 * відкочує savepoint і пишеться в журнал без сум. Відновлені за reference, прив'язані вручну, Nova Global — без
 * оцінки (викликач передає лише результат СТВОРЕННЯ).
 */
import { and, eq, isNull } from "drizzle-orm";
import type { Tx } from "~/db/client.server";
import { shipmentCostEstimates, shipments } from "~/db/schema";
import type { CarrierReportedCost } from "~/integrations/carriers/types";
import { logger } from "~/lib/logger.server";
import { DEFAULT_STORE_ID } from "~/modules/finance/core/store.server";
import { estimateSourceFor, validReportedCost } from "./estimates";

export interface RecordCarrierEstimateInput {
  shipmentId: string;
  carrierCode: string;
  reportedCost: CarrierReportedCost | null | undefined;
  chargeableWeightGrams: number | null;
  mode: "demo" | "production";
  capturedAt: Date;
}

/**
 * Записує оцінку (ON CONFLICT DO NOTHING — унікальний (shipment_id, kind)) і `shipments.service_code` (лише якщо ще
 * порожній). Повертає `{ written }` — без сум (F8). Ніколи не кидає виняток.
 */
export async function recordCarrierEstimate(tx: Tx, input: RecordCarrierEstimateInput): Promise<{ written: boolean }> {
  try {
    const source = estimateSourceFor(input.carrierCode, input.mode);
    const cost = validReportedCost(input.reportedCost);
    if (!source || !cost) {
      if (input.reportedCost) logger.warn("shipping_costs.estimate_skipped", { shipmentId: input.shipmentId, carrier: input.carrierCode, reason: source ? "invalid_value" : "carrier_without_estimates" });
      return { written: false };
    }
    const weight = Number.isSafeInteger(input.chargeableWeightGrams) && (input.chargeableWeightGrams ?? 0) > 0 ? input.chargeableWeightGrams : null;
    return await tx.transaction(async (sp) => {
      const inserted = await sp
        .insert(shipmentCostEstimates)
        .values({
          storeId: DEFAULT_STORE_ID,
          shipmentId: input.shipmentId,
          carrierCode: input.carrierCode,
          kind: "carrier_reported",
          amount: cost.amount,
          currency: cost.currency,
          currencyAssumed: cost.currencyAssumed,
          serviceCode: cost.serviceCode,
          payer: cost.payer,
          chargeableWeightGrams: weight,
          source,
          capturedAt: input.capturedAt,
        })
        .onConflictDoNothing({ target: [shipmentCostEstimates.shipmentId, shipmentCostEstimates.kind] })
        .returning({ id: shipmentCostEstimates.id });
      if (cost.serviceCode) {
        await sp
          .update(shipments)
          .set({ serviceCode: cost.serviceCode })
          .where(and(eq(shipments.id, input.shipmentId), isNull(shipments.serviceCode)));
      }
      return { written: inserted.length > 0 };
    });
  } catch (error) {
    // Savepoint відкочено; транзакція створення накладної триває (накладна лишається створеною).
    logger.warn("shipping_costs.estimate_failed", { shipmentId: input.shipmentId, carrier: input.carrierCode, error: error instanceof Error ? error.name : "error" });
    return { written: false };
  }
}
