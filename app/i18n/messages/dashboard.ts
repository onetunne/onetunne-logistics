import type { MessageModule } from "../types";

/**
 * Головна сторінка: збій відстеження перевізника, «Потребує уваги», «Синхронізація», швидкі дії, останні накладні, склад,
 * автоматизація.
 * Ключі dashboard.automation.pausedTitle / pausedBody також використовує глобальний банер у app/components/layout.tsx.
 */
const messages: MessageModule = {
  uk: {
    // «Потребує уваги» (плитки → відфільтровані списки)
    "dashboard.attention.title": "Потребує уваги",
    "dashboard.attention.allClear": "Усе гаразд",
    "dashboard.attention.newOrders.label": "Нові замовлення",
    "dashboard.attention.newOrders.hint": "Оплачені, ще не перевірені",
    "dashboard.attention.problemOrders.label": "Замовлення з проблемами",
    "dashboard.attention.problemOrders.hint": "Відкриті проблеми",
    "dashboard.attention.readyForWaybill.label": "Готові до накладної",
    "dashboard.attention.readyForWaybill.hint": "Перевірку пройдено",
    "dashboard.attention.createdNotSent.label": "Створені, не відправлені",
    "dashboard.attention.createdNotSent.hint": "Накладна є, перевізнику не передано",
    "dashboard.attention.delayed.label": "Затримані відправлення",
    "dashboard.attention.delayed.hint": "Не передано > {notSent} дн. · без руху > {inTransit} дн.",
    "dashboard.attention.customs.label": "Проблеми з митницею",
    "dashboard.attention.customs.hint": "На митниці > {days} дн.",
    // Збій відстеження перевізника (повідомлення над плитками)
    "dashboard.trackingOutage.title": "{carrier}: відстеження не отримує даних",
    "dashboard.backupReminder.title": "Збережіть резервну копію бази",
    "dashboard.backupReminder.body":
      "Остання копія — {date} ({days, plural, one {# день тому} few {# дні тому} many {# днів тому} other {# дня тому}}). Безкоштовну базу Render можуть видалити: зберігайте копію щотижня.",
    "dashboard.backupReminder.never": "Копії бази ще не було. Безкоштовну базу Render можуть видалити: збережіть копію зараз і далі — щотижня.",
    "dashboard.backupReminder.link": "Зробити копію",
    "dashboard.trackingOutage.body":
      "Збій з {since}. Статуси посилок не оновлюються, тож затримки й митниця рахуються станом на початок збою. Перевірте підключення перевізника.",
    "dashboard.trackingOutage.link": "Помилки інтеграцій",

    // «Синхронізація»
    "dashboard.sync.title": "Синхронізація",
    "dashboard.sync.demo": "Демо",
    "dashboard.sync.never": "ще не було",
    "dashboard.sync.justNow": "щойно",
    "dashboard.sync.shopify.demoMeta": "Демо-дані, магазин не підключено",
    "dashboard.sync.shopify.meta": "Подія: {webhook} · товари: {products}",
    "dashboard.sync.carrier": "Перевізник",
    "dashboard.sync.carrier.notConfigured": "Не налаштовано",
    "dashboard.sync.carrier.none": "Перевізника не вибрано",
    "dashboard.sync.carrier.meta": "{code} · відстеження: {tracking}",
    "dashboard.sync.telegram.connected": "Бот працює",
    "dashboard.sync.telegram.tokenOnly": "Токен є, бота не підключено",
    "dashboard.sync.telegram.notConnected": "Потрібен токен бота",
    "dashboard.sync.telegram.demo": "Симулятор чату",

    // Швидкі дії
    "dashboard.quick.validateAll.button": "Перевірити всі оплачені",
    "dashboard.quick.validateAll.none": "Нових оплачених замовлень немає — перевіряти нічого.",
    "dashboard.quick.validateAll.limit": "За один запуск перевіряється не більше {limit} замовлень — решту перевірте повторним запуском.",
    "dashboard.quick.validateAll.confirmTitle": "Перевірити оплачені замовлення?",
    "dashboard.quick.validateAll.confirmCount": "Буде перевірено оплачених замовлень: {count}.",
    "dashboard.quick.validateAll.confirmFixes":
      "Автоматично застосовуються лише однозначні виправлення формату (зайві пробіли, регістр коду країни, формат телефону чи індексу); кожне записується в історію замовлення.",
    "dashboard.quick.validateAll.confirmIssues":
      "Неоднозначні дані не змінюються — вони з’являться в «Проблемах» для ручного виправлення. Накладні не створюються.",
    "dashboard.quick.validateAll.confirm": "Перевірити",

    // Результати дій
    "dashboard.result.validateAll.outcome": "Готові до накладної: {ready}. Потребують виправлення: {blocked}. Автовиправлень: {fixes}.",
    "dashboard.simulate.skipped.manual_mode": "Ручний режим: автоматизація нічого не виконувала — перевірте замовлення вручну.",
    "dashboard.simulate.skipped.global_pause": "Автоматизацію призупинено: замовлення не оброблялося автоматично.",
    "dashboard.simulate.skipped.order_paused": "Автоматизацію для цього замовлення призупинено: автоматичної обробки не було.",
    "dashboard.simulate.validated.blocking":
      "Автоматична перевірка даних: автовиправлень — {fixes}, проблем — {issues}. Замовлення потребує виправлення, накладну не створено.",
    "dashboard.simulate.validated.semi":
      "Автоматична перевірка даних: автовиправлень — {fixes}, проблем — {issues}. Напівавтоматичний режим: накладну створює менеджер.",
    "dashboard.simulate.validated.auto": "Автоматична перевірка даних: автовиправлень — {fixes}, проблем — {issues}.",
    "dashboard.simulate.waybill.created": "Автоматично створено тестову накладну {waybill}. Посилку ще не передано перевізнику.",
    "dashboard.simulate.waybill.existing": "Накладна {waybill} вже існувала — дубліката не створено.",
    "dashboard.simulate.waybill.recovered": "Відповідь перевізника не надійшла, але звірка знайшла накладну {waybill}. Дубліката не створено.",
    "dashboard.simulate.automationFailed":
      "Замовлення додано, але автоматична обробка завершилася помилкою. Відкрийте замовлення й перевірте його вручну.",

    // Автоматизація
    "dashboard.automation.title": "Автоматизація",
    "dashboard.automation.mode.manual": "Ручний",
    "dashboard.automation.mode.semi": "Напівавтоматичний",
    "dashboard.automation.mode.auto": "Автоматичний",
    "dashboard.automation.pausedTitle": "Автоматизацію призупинено",
    "dashboard.automation.pausedBody":
      "Нові замовлення не перевіряються, і накладні не створюються автоматично. Ручні дії доступні. Відновити автоматизацію може власник на головній сторінці.",
    "dashboard.automation.pauseButton": "Призупинити автоматизацію",
    "dashboard.automation.resumeButton": "Відновити автоматизацію",
    "dashboard.automation.pauseConfirmTitle": "Призупинити автоматизацію?",
    "dashboard.automation.pauseConfirmMessage":
      "Для всіх нових замовлень зупиняться автоматична перевірка даних і автоматичне створення накладних — до відновлення. Ручні дії менеджерів залишаються доступними. Режим «{mode}» збережеться.",
    "dashboard.automation.pauseConfirm": "Призупинити",
    "dashboard.automation.resumeConfirmTitle": "Відновити автоматизацію?",
    "dashboard.automation.resumeConfirmMessage":
      "Нові оплачені замовлення знову оброблятимуться в режимі «{mode}». Замовлення, що надійшли під час паузи, автоматично не обробляються — перевірте їх кнопкою «Перевірити всі оплачені».",
    "dashboard.automation.resumeConfirm": "Відновити",
    "dashboard.automation.changeMode": "Змінити режим у налаштуваннях",
    "dashboard.automation.result.paused": "Автоматизацію призупинено для всіх замовлень.",
    "dashboard.automation.result.resumed": "Автоматизацію відновлено.",
    "dashboard.automation.result.unchanged": "Стан автоматизації вже був таким — змін не внесено.",

    // Останні накладні
    "dashboard.waybills.title": "Останні накладні",
    "dashboard.waybills.viewAll": "Усі накладні",
    "dashboard.waybills.col.waybill": "Накладна",
    "dashboard.waybills.col.status": "Статус",
    "dashboard.waybills.col.order": "Замовлення",
    "dashboard.waybills.col.created": "Створено",
    "dashboard.waybills.noNumber": "Номера ще немає, референс:",
    "dashboard.waybills.empty.title": "Накладних ще немає",
    "dashboard.waybills.empty.description": "Накладну можна створити для замовлення зі статусом «Очікує перевірки».",

    "dashboard.integrations.status.connected": "Підключено",
    "dashboard.integrations.status.notConnected": "Не підключено",
    "dashboard.integrations.status.waiting": "Очікує",
    // Етап 5 на головній (дозволи: склад/виробництво — warehouse.view, пакування — packing.perform)
    "dashboard.stage5.title": "Склад, пакування й виробництво",
    "dashboard.stage5.alerts.title": "Попередження складу",
    "dashboard.stage5.alerts.none": "Відкритих попереджень немає.",
    "dashboard.stage5.alerts.noneProducts": "Попереджень щодо товарів немає.",
    "dashboard.stage5.alerts.materials": "Пакувальні матеріали: {count}",
    "dashboard.stage5.alerts.open": "Відкрити залишки",
    "dashboard.stage5.packing.title": "Черга пакування",
    "dashboard.stage5.packing.open": "Відкрити чергу",
    "dashboard.stage5.production.title": "Виробництво",
    "dashboard.stage5.production.active": "Активних партій (ще не отримано повністю)",
    "dashboard.stage5.production.overdue": "Прострочено: {count}",
    "dashboard.stage5.production.dueSoon": "Готовність у найближчі {days} дн.: {count}",
    "dashboard.stage5.production.open": "Відкрити партії",
    "dashboard.stage5.recommendations.title": "Нові партії",
    "dashboard.stage5.recommendations.atRisk": "Під ризиком закінчення",
    "dashboard.stage5.recommendations.needBatch": "Потребують нової партії",
    "dashboard.stage5.recommendations.outOfStock": "Уже немає в наявності: {count}",
    "dashboard.stage5.recommendations.units":
      "Рекомендовано виготовити: {units, plural, one {# одиницю} few {# одиниці} many {# одиниць} other {# одиниці}}",
    "dashboard.stage5.recommendations.none": "Ризиків закінчення й рекомендацій нових партій немає.",
    "dashboard.stage5.recommendations.open": "Відкрити аналітику",
  },
  en: {
    // "Needs attention" (tiles → filtered lists)
    "dashboard.attention.title": "Needs attention",
    "dashboard.attention.allClear": "All clear",
    "dashboard.attention.newOrders.label": "New orders",
    "dashboard.attention.newOrders.hint": "Paid, not checked yet",
    "dashboard.attention.problemOrders.label": "Orders with problems",
    "dashboard.attention.problemOrders.hint": "Open problems",
    "dashboard.attention.readyForWaybill.label": "Ready for waybill",
    "dashboard.attention.readyForWaybill.hint": "Check passed",
    "dashboard.attention.createdNotSent.label": "Created, not shipped",
    "dashboard.attention.createdNotSent.hint": "Waybill exists, not handed to the carrier",
    "dashboard.attention.delayed.label": "Delayed shipments",
    "dashboard.attention.delayed.hint": "Not handed over > {notSent}d · no update > {inTransit}d",
    "dashboard.attention.customs.label": "Customs issues",
    "dashboard.attention.customs.hint": "In customs > {days}d",
    "dashboard.trackingOutage.title": "{carrier}: tracking is not receiving data",
    "dashboard.backupReminder.title": "Save a database backup",
    "dashboard.backupReminder.body":
      "The last backup is from {date} ({days, plural, one {# day ago} other {# days ago}}). A free Render database can be deleted: save a backup every week.",
    "dashboard.backupReminder.never": "There is no database backup yet. A free Render database can be deleted: save a backup now and then every week.",
    "dashboard.backupReminder.link": "Make a backup",
    "dashboard.trackingOutage.body":
      "Outage since {since}. Parcel statuses are not updated, so delays and customs are counted as of the outage start. Check the carrier connection.",
    "dashboard.trackingOutage.link": "Integration errors",

    // "Sync"
    "dashboard.sync.title": "Sync",
    "dashboard.sync.demo": "Demo",
    "dashboard.sync.never": "not yet",
    "dashboard.sync.justNow": "just now",
    "dashboard.sync.shopify.demoMeta": "Demo data, no store connected",
    "dashboard.sync.shopify.meta": "Event: {webhook} · products: {products}",
    "dashboard.sync.carrier": "Carrier",
    "dashboard.sync.carrier.notConfigured": "Not configured",
    "dashboard.sync.carrier.none": "No carrier selected",
    "dashboard.sync.carrier.meta": "{code} · tracking: {tracking}",
    "dashboard.sync.telegram.connected": "Bot is running",
    "dashboard.sync.telegram.tokenOnly": "Token set, bot not connected",
    "dashboard.sync.telegram.notConnected": "Bot token needed",
    "dashboard.sync.telegram.demo": "Chat simulator",

    "dashboard.quick.validateAll.button": "Check all paid",
    "dashboard.quick.validateAll.none": "There are no new paid orders — nothing to check.",
    "dashboard.quick.validateAll.limit": "One run checks at most {limit} orders — run it again for the rest.",
    "dashboard.quick.validateAll.confirmTitle": "Check paid orders?",
    "dashboard.quick.validateAll.confirmCount": "Paid orders to be checked: {count}.",
    "dashboard.quick.validateAll.confirmFixes":
      "Only unambiguous format fixes are applied automatically (extra spaces, country code case, phone or postal code format); each one is recorded in the order history.",
    "dashboard.quick.validateAll.confirmIssues":
      "Ambiguous data is not changed — it will appear in Problems for manual correction. No waybills are created.",
    "dashboard.quick.validateAll.confirm": "Check",

    "dashboard.result.validateAll.outcome": "Ready for waybill: {ready}. Need correction: {blocked}. Auto-fixes: {fixes}.",
    "dashboard.simulate.skipped.manual_mode": "Manual mode: automation did nothing — check the order manually.",
    "dashboard.simulate.skipped.global_pause": "Automation is paused: the order was not processed automatically.",
    "dashboard.simulate.skipped.order_paused": "Automation is paused for this order: it was not processed automatically.",
    "dashboard.simulate.validated.blocking":
      "Automatic data check: auto-fixes — {fixes}, problems — {issues}. The order needs correction; no waybill was created.",
    "dashboard.simulate.validated.semi":
      "Automatic data check: auto-fixes — {fixes}, problems — {issues}. Semi-automatic mode: a manager creates the waybill.",
    "dashboard.simulate.validated.auto": "Automatic data check: auto-fixes — {fixes}, problems — {issues}.",
    "dashboard.simulate.waybill.created": "Test waybill {waybill} was created automatically. The parcel has not been handed to the carrier yet.",
    "dashboard.simulate.waybill.existing": "Waybill {waybill} already existed — no duplicate was created.",
    "dashboard.simulate.waybill.recovered": "The carrier did not respond, but reconciliation found waybill {waybill}. No duplicate was created.",
    "dashboard.simulate.automationFailed":
      "The order was added, but automatic processing failed. Open the order and check it manually.",

    "dashboard.automation.title": "Automation",
    "dashboard.automation.mode.manual": "Manual",
    "dashboard.automation.mode.semi": "Semi-automatic",
    "dashboard.automation.mode.auto": "Automatic",
    "dashboard.automation.pausedTitle": "Automation is paused",
    "dashboard.automation.pausedBody":
      "New orders are not checked and waybills are not created automatically. Manual actions are available. The owner can resume automation on the home page.",
    "dashboard.automation.pauseButton": "Pause automation",
    "dashboard.automation.resumeButton": "Resume automation",
    "dashboard.automation.pauseConfirmTitle": "Pause automation?",
    "dashboard.automation.pauseConfirmMessage":
      "Automatic data checks and automatic waybill creation will stop for all new orders until resumed. Manual actions remain available. The “{mode}” mode is kept.",
    "dashboard.automation.pauseConfirm": "Pause",
    "dashboard.automation.resumeConfirmTitle": "Resume automation?",
    "dashboard.automation.resumeConfirmMessage":
      "New paid orders will again be processed in “{mode}” mode. Orders received during the pause are not processed automatically — check them with “Check all paid”.",
    "dashboard.automation.resumeConfirm": "Resume",
    "dashboard.automation.changeMode": "Change mode in settings",
    "dashboard.automation.result.paused": "Automation paused for all orders.",
    "dashboard.automation.result.resumed": "Automation resumed.",
    "dashboard.automation.result.unchanged": "Automation was already in this state — nothing changed.",

    "dashboard.waybills.title": "Recent waybills",
    "dashboard.waybills.viewAll": "All waybills",
    "dashboard.waybills.col.waybill": "Waybill",
    "dashboard.waybills.col.status": "Status",
    "dashboard.waybills.col.order": "Order",
    "dashboard.waybills.col.created": "Created",
    "dashboard.waybills.noNumber": "No number yet, reference:",
    "dashboard.waybills.empty.title": "No waybills yet",
    "dashboard.waybills.empty.description": "A waybill can be created for an order in “Awaiting review”.",

    "dashboard.integrations.status.connected": "Connected",
    "dashboard.integrations.status.notConnected": "Not connected",
    "dashboard.integrations.status.waiting": "Pending",
    // Stage 5 on the dashboard (permissions: warehouse/production — warehouse.view, packing — packing.perform)
    "dashboard.stage5.title": "Warehouse, packing and production",
    "dashboard.stage5.alerts.title": "Warehouse alerts",
    "dashboard.stage5.alerts.none": "No open alerts.",
    "dashboard.stage5.alerts.noneProducts": "No product alerts.",
    "dashboard.stage5.alerts.materials": "Packaging materials: {count}",
    "dashboard.stage5.alerts.open": "Open stock",
    "dashboard.stage5.packing.title": "Packing queue",
    "dashboard.stage5.packing.open": "Open the queue",
    "dashboard.stage5.production.title": "Production",
    "dashboard.stage5.production.active": "Active batches (not fully received)",
    "dashboard.stage5.production.overdue": "Overdue: {count}",
    "dashboard.stage5.production.dueSoon": "Ready within {days, plural, one {# day} other {# days}}: {count}",
    "dashboard.stage5.production.open": "Open batches",
    "dashboard.stage5.recommendations.title": "Next batches",
    "dashboard.stage5.recommendations.atRisk": "At risk of running out",
    "dashboard.stage5.recommendations.needBatch": "Need a new batch",
    "dashboard.stage5.recommendations.outOfStock": "Already out of stock: {count}",
    "dashboard.stage5.recommendations.units": "Recommended to produce: {units, plural, one {# unit} other {# units}}",
    "dashboard.stage5.recommendations.none": "No stock-out risks or new batch recommendations.",
    "dashboard.stage5.recommendations.open": "Open analytics",
  },
};

export default messages;
