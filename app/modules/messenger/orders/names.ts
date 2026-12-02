/**
 * Етап 8 (S8-2A): назви дій бота розділів «Замовлення» й «Накладні» (messenger_confirmations.action, журнал бота).
 * Шаблон — ACTION_NAME_RE (constants.ts). Зміни даних — лише з підтвердженням людиною (confirm ≠ false); важке читання
 * (документи, оновлення статусу перевізника) — відкладені дії без кнопки підтвердження (confirm: false).
 */
export const ORDER_ACTION = {
  /** Перевірка даних (validateOrderById) — підтвердження. */
  validate: "order.validate",
  /** Зміна одного поля адреси / телефону (updateOrderData) — підтвердження. */
  updateField: "order.update_field",
  /** Повторне читання з Shopify (requestShopifyResync) — підтвердження. */
  resync: "order.resync",
} as const;

export const WAYBILL_ACTION = {
  /** Одна накладна (validateOrderById за потреби + createWaybill) — підтвердження, фоном. */
  create: "waybill.create",
  /** Масове створення (confirmBulkOperation) — підтвердження. */
  bulkCreate: "bulk.waybills",
  /** Переоформлення (reissueWaybill) — підтвердження, фоном. */
  reissue: "waybill.reissue",
  /** Скасування (cancelWaybillDetailed) — підтвердження, фоном. */
  cancel: "waybill.cancel",
  /** Оновлення статусу у перевізника (refreshShipmentTracking) — без підтвердження, фоном. */
  trackingRefresh: "tracking.refresh",
} as const;

export const DOCUMENT_ACTION = {
  /** Один документ (PDF перевізника або власний інвойс) — без підтвердження, фоном. */
  send: "doc.send",
  /** Інвойси черги пакування частинами ≤ 50 — без підтвердження, фоном. */
  bulkInvoices: "doc.bulk_invoices",
  /** Етикетки черги пакування частинами ≤ 25 — без підтвердження, фоном. */
  bulkLabels: "doc.bulk_labels",
} as const;
