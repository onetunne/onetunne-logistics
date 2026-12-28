/**
 * Резервна копія: коли база вважається «порожньою» для відновлення (чистий модуль; SQL-умови — для restore.server.ts).
 *
 * Відновлення ЗАМІНЮЄ вміст усіх таблиць копії (TRUNCATE), тож воно дозволене лише тоді, коли в базі немає РОБОТИ людей,
 * якої не можна отримати знову (накладні, склад, виробництво, фінанси, змінені людьми замовлення й проблеми). Три види:
 *  - `app` — рядки створює сам застосунок (міграції, старт, перший вхід власника, фонові завдання, службові журнали):
 *    ніколи не заважають і не показуються; відновлення замінює їх рядками копії. Це й каталог Shopify (products /
 *    product_variants / collections): перша синхронізація товарів стартує сама при першому відкритті застосунку з новою
 *    базою — ще до того, як власник дійде до кнопки відновлення.
 *  - `replace` — дані, які можна отримати знову: завантажене з Shopify автоматично (замовлення з вебхуків і похідні
 *    автоматичні розрахунки — повна синхронізація після відновлення поверне те, чого немає в копії) і налаштування
 *    нової бази (налаштування, працівники, прив'язки Telegram, історія дій — у копії є свої). Не заважають, а
 *    показуються власнику як «відновлення замінить»; рядки `silent` (створені застосунком) не показуються. Рядки, що
 *    відповідають умові `human` (змінені людьми замовлення, проблеми, фінанси), — це вже робота людей: блокують.
 *  - `data` — робота людей: будь-який рядок блокує, крім рядків, що відповідають умові `except` (їх створює застосунок).
 * Таблиця, якої немає в переліку (нова таблиця схеми), — `data` групи «other»: блокує будь-який рядок (безпечно за
 * замовчуванням; тест tests/backup/catalog.test.ts вимагає явного правила для кожної таблиці копії).
 */
import type { BackupDataGroup } from "./format";

export type RestoreRule =
  | { kind: "app" }
  | { kind: "data"; group: BackupDataGroup; except?: string }
  | { kind: "replace"; group: BackupDataGroup; human?: string; silent?: string };

const app = { kind: "app" } as const;
const data = (group: BackupDataGroup, except?: string): RestoreRule => (except ? { kind: "data", group, except } : { kind: "data", group });
const replace = (group: BackupDataGroup, opts: { human?: string; silent?: string } = {}): RestoreRule => ({ kind: "replace", group, ...opts });

/** Ідентифікатор системного актора (SYSTEM_ACTOR.id) у колонках «хто змінив». */
const SYSTEM = "'system'";

export const RESTORE_RULES: Readonly<Record<string, RestoreRule>> = {
  // --- Створює сам застосунок (старт, перший вхід, фонові завдання, службові журнали) ---
  settings: app, // типові значення на старті; зміни людей видно в settings_history
  country_rules: app, // типові правила країн на старті; зміни людей — country_rules_history
  warehouses: app, // склад за замовчуванням
  stores: app, // рядок default (міграція) + прив'язка магазину при першому вході
  finance_state: app, // службовий рядок (міграція)
  jobs: app, // черга фонових завдань (повторювані ставляться на старті)
  webhook_events: app, // дедуплікація вебхуків
  shop_installations: app, // запис встановлення при першому вході
  products: app, // каталог Shopify: перша синхронізація — сама при першому вході
  product_variants: app,
  collections: app,
  product_collections: app,
  command_journal: app, // журнал викликів Sidekick (лише читання)
  messenger_cursors: app, // курсори сповіщень бота
  messenger_journal: app, // журнал бота (без ПД)
  messenger_outbox: app, // черга сповіщень
  messenger_confirmations: app, // підтвердження дій у боті (10 хв)
  messenger_link_codes: app, // одноразові коди прив'язки (10 хв)
  messenger_sim_messages: app, // симулятор (лише демо)
  messenger_channel_state: app, // стан підключення бота (вебхук Telegram від бази не залежить)

  // --- Налаштування нової бази: відновлення замінить (у копії — свої), рядки застосунку не показуються ---
  settings_history: replace("settings", { silent: `changed_by = ${SYSTEM}` }),
  staff_members: replace("settings", {
    // автоматично зареєстрований працівник (відкрив застосунок): типова роль і права, без змін власника
    silent: `role = 'staff' and active and permission_overrides = '{}'::jsonb and display_name = 'Shopify user ' || coalesce(shopify_user_id, '')`,
  }),
  // автоматичне підтвердження типових правил (autoconfig) — від імені системи: не робота людей
  country_rules_history: replace("settings", { silent: `changed_by = ${SYSTEM}` }),
  messenger_links: replace("telegram"), // прив'язку Telegram легко повторити; копія має свої прив'язки
  audit_log: replace("history", { silent: `actor_type = 'system' or action like 'backup.%'` }), // робота людей видна в таблицях даних

  // --- Завантажено з Shopify автоматично (замінюється; повна синхронізація після відновлення поверне) ---
  orders: replace("orders", { human: `source <> 'shopify'` }),
  order_line_items: replace("orders"),
  order_changes: replace("orders", { human: `source in ('manual', 'suggestion_accepted') or actor_id <> ${SYSTEM}` }),
  issues: replace("problems", { human: `resolved_by is not null and resolved_by <> ${SYSTEM}` }),
  issue_events: replace("problems", { human: `coalesce(actor_id, ${SYSTEM}) <> ${SYSTEM}` }),
  order_transactions: replace("finance"),
  order_transaction_fees: replace("finance"),
  order_refunds: replace("finance"),
  order_refund_lines: replace("finance"),
  order_sales: replace("finance", { human: `source <> 'shopify'` }),
  order_shopify_finance: replace("finance"),
  order_disputes: replace("finance", { human: `source <> 'shopify' or coalesce(updated_by, ${SYSTEM}) <> ${SYSTEM}` }),
  order_finance: replace("finance", { human: `overrides <> '{}'::jsonb` }),
  order_finance_forecasts: replace("finance"),
  shipping_forecast_snapshots: replace("finance"),
  finance_entries: replace("finance", { human: `posted_by <> ${SYSTEM}` }),
  finance_change_log: replace("finance", { human: `actor_id <> ${SYSTEM}` }),
  finance_discrepancies: replace("finance", { human: `resolved_by is not null and resolved_by <> ${SYSTEM}` }),
  order_external_waybills: replace("shipments", { human: `source <> 'shopify_fulfillment' or created_by <> ${SYSTEM}` }),
  order_returns: replace("orders", { human: `source not in ('shopify_refund', 'carrier_hint') or created_by <> ${SYSTEM}` }),
  order_return_lines: replace("orders"),

  // --- Робота людей: будь-який рядок блокує (крім рядків застосунку `except`) ---
  finance_report_snapshots: data("finance", `source = 'scheduled'`), // планові знімки — фонове завдання
  bulk_operations: data("other", `confirmed_at is null`), // перегляд (не підтверджений) створює відкриття сторінки
  bulk_operation_items: data("other", `operation_id in (select b.id from public.bulk_operations b where b.confirmed_at is null)`),
  fx_rates: data("finance", `source = 'nbu'`), // курси НБУ — фонове завдання (якщо ввімкнено)
  shipments: data("shipments"),
  shipment_events: data("shipments"),
  shipment_tracking_events: data("shipments"),
  shipment_cost_estimates: data("shipments"),
  sandbox_carrier_shipments: data("shipments"),
  order_packing: data("warehouse"),
  stock_items: data("warehouse"),
  stock_reservations: data("warehouse"),
  stock_alerts: data("warehouse"),
  stock_item_costs: data("warehouse"),
  inventory_balances: data("warehouse"),
  inventory_movements: data("warehouse"),
  inventory_conflicts: data("warehouse"),
  inventory_cost_layers: data("warehouse"),
  inventory_cost_state: data("warehouse"),
  inventory_valuations: data("warehouse"),
  inventory_valuation_completions: data("warehouse"),
  production_batches: data("warehouse"),
  production_batch_lines: data("warehouse"),
  production_receipts: data("warehouse"),
  production_receipt_lines: data("warehouse"),
  packaging_materials: data("warehouse"),
  kit_templates: data("warehouse"),
  kit_template_lines: data("warehouse"),
  kit_template_products: data("warehouse"),
  kit_template_collections: data("warehouse"),
  finance_periods: data("finance"),
  finance_expenses: data("finance"),
  finance_expense_allocations: data("finance"),
  finance_fee_rules: data("finance"),
  fx_conversions: data("finance"),
  carrier_invoices: data("finance"),
  carrier_invoice_lines: data("finance"),
  carrier_import_profiles: data("finance"),
  partners: data("finance"),
  partner_codes: data("finance"),
  partner_rates: data("finance"),
  partner_payouts: data("finance"),
  partner_attributions: data("finance"),
  partner_commission_events: data("finance"),
  legal_entities: data("finance"),
};

export function restoreRuleFor(table: string): RestoreRule {
  return RESTORE_RULES[table] ?? { kind: "data", group: "other" };
}
