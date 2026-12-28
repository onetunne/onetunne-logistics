/**
 * Зрозумілі назви фонових завдань: тип завдання → ключ перекладу `shopify.jobs.type.<ключ>`. ОДИН реєстр для сторінки
 * «Синхронізація Shopify» і сповіщень Telegram: з двома копіями бот показував власнику технічні назви нових завдань.
 * Повноту (кожен обробник робочого середовища має назву uk/en) перевіряє tests/pages/shopify-sync-job-labels.test.ts.
 * Файл потрапляє в клієнтську збірку — реєстри лише з модулів без серверних імпортів.
 */
import { AUTOCONFIG_JOB } from "~/modules/autoconfig/jobs";
import { FINANCE_JOB } from "~/modules/finance/jobs";
import { INVENTORY_SYNC_JOB } from "~/modules/inventory-sync/jobs";
import { MESSENGER_JOB } from "~/modules/messenger/jobs";
import { MONITORING_JOB } from "~/modules/monitoring/jobs";
import { SHIPMENTS_JOB } from "~/modules/shipments/jobs";
import { JOB } from "~/modules/shopify-sync/jobs";

/** Префікс ключа → реєстр типів (префікс розводить однакові ключі різних реєстрів: syncOrder ≠ finance.syncOrder). */
const JOB_LABEL_REGISTRIES: ReadonlyArray<readonly [string, Readonly<Record<string, string>>]> = [
  ["", JOB],
  ["inventory.", INVENTORY_SYNC_JOB],
  ["finance.", FINANCE_JOB],
  ["messenger.", MESSENGER_JOB],
  ["monitoring.", MONITORING_JOB],
  ["shipments.", SHIPMENTS_JOB],
  ["settings.", AUTOCONFIG_JOB],
];

/** Тип фонового завдання → ключ перекладу (shopify.jobs.type.<ключ>); невідомий тип → null (показується технічна назва). */
export function jobTypeKey(type: string): string | null {
  for (const [prefix, registry] of JOB_LABEL_REGISTRIES) {
    const key = Object.entries(registry).find(([, value]) => value === type)?.[0];
    if (key) return `${prefix}${key}`;
  }
  return null;
}
