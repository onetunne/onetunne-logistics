/**
 * Завдання за розкладом, які в робочому режимі мають чекати в черзі ЗАВЖДИ: обробник спершу ставить наступний запуск, а
 * вже потім працює. Перелік потрібен, щоб помітити загублений ланцюжок (сам про себе він не нагадає), показати стан
 * власнику й швидше повторити невдалий запуск (failJob). Самі запуски — server/production-runtime.server.ts
 * (recurringChainSteps); відповідність обох переліків перевіряє тест tests/ops/job-status.test.ts.
 * Файл без серверних імпортів.
 */
import { AUTOCONFIG_JOB } from "~/modules/autoconfig/jobs";
import { FINANCE_JOB } from "~/modules/finance/jobs";
import { INVENTORY_SYNC_JOB } from "~/modules/inventory-sync/jobs";
import { MESSENGER_JOB } from "~/modules/messenger/jobs";
import { MONITORING_JOB } from "~/modules/monitoring/jobs";
import { SHIPMENTS_JOB } from "~/modules/shipments/jobs";
import { JOB } from "~/modules/shopify-sync/jobs";

/**
 * Від чого залежить, чи є ланцюжку що робити:
 * - tracking — відстеження увімкнено і застосунок уже створював накладні (без них кожна перевірка «успішна», бо порожня);
 * - stockPush — передачу змін складу в Shopify увімкнено (без неї ланцюжка немає);
 * - fxRates — автоматичні курси НБУ увімкнено;
 * - reports — знімки звітів за розкладом увімкнено;
 * - financeBackfill — одноразове початкове заповнення фінансів ще не завершено.
 */
export type RecurringCondition = "tracking" | "stockPush" | "fxRates" | "reports" | "financeBackfill";

export interface RecurringChain {
  type: string;
  when?: RecurringCondition;
}

/** Порядок — для сторінки власника: спершу те, що впливає на щоденну роботу. */
export const RECURRING_CHAINS: readonly RecurringChain[] = [
  { type: JOB.trackingPoll, when: "tracking" },
  { type: MESSENGER_JOB.notify },
  { type: MONITORING_JOB.detect },
  { type: SHIPMENTS_JOB.reconcileStuck },
  { type: JOB.fulfillmentRefresh },
  { type: JOB.scheduledCatalogSync },
  { type: JOB.ordersCheck },
  { type: JOB.scheduledCollectionsSync },
  { type: INVENTORY_SYNC_JOB.scheduledReconcile },
  { type: INVENTORY_SYNC_JOB.push, when: "stockPush" },
  { type: FINANCE_JOB.fxFetchScheduled, when: "fxRates" },
  { type: FINANCE_JOB.reconcileScheduled },
  { type: FINANCE_JOB.snapshotScheduled, when: "reports" },
  { type: FINANCE_JOB.backfillOrders, when: "financeBackfill" },
  { type: AUTOCONFIG_JOB.run },
  { type: JOB.commandsPurge },
  { type: MESSENGER_JOB.purge },
];

const RECURRING_TYPES: ReadonlySet<string> = new Set(RECURRING_CHAINS.map((c) => c.type));

export function isRecurringJob(type: string): boolean {
  return RECURRING_TYPES.has(type);
}
