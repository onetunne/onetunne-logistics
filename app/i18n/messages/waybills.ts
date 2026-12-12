import type { MessageModule } from "../types";

/**
 * Розділ «Накладні»: компактний список (категорії, пошук, фільтри, «без змін», масові дії) і згорнута довідка про
 * перевізників. Стани накладної — shipmentStatus.* (common.ts), статуси відстеження — tracking.status.* (tracking.ts).
 */
const messages: MessageModule = {
  uk: {
    // Однорядкова підказка
    "waybills.hint.demo": "Демо: накладні тестового перевізника — посилки фактично не відправляються.",
    "waybills.hint.live": "Створена накладна — ще не відправлення: «Передано перевізнику» лише після фактичної передачі.",

    // Категорії (вкладки) і позначки рядків
    "waybills.tabs.label": "Категорії накладних",
    "waybills.cat.all": "Усі",
    "waybills.cat.created_not_sent": "Створені, не відправлені",
    "waybills.cat.in_transit": "У дорозі",
    "waybills.cat.customs": "На митниці",
    "waybills.cat.awaiting": "Очікують отримання",
    "waybills.cat.delivered": "Доставлені",
    "waybills.cat.problem": "Проблемні",
    "waybills.cat.returned": "Повернення",
    "waybills.cat.cancelled": "Скасовані",
    "waybills.badge.created_not_sent": "Не відправлена",
    "waybills.badge.in_transit": "У дорозі",
    "waybills.badge.customs": "На митниці",
    "waybills.badge.awaiting": "Очікує отримання",
    "waybills.badge.delivered": "Доставлена",
    "waybills.badge.problem": "Проблема",
    "waybills.badge.returned": "Повернення",
    "waybills.badge.cancelled": "Скасована",

    // «Без змін»
    "waybills.stale.badge": "Без змін {days} дн.",
    "waybills.stale.chip": "Без змін: {count}",
    "waybills.stale.hint":
      "Затримані: не відправлені понад {notShipped} дн. від створення накладної або в дорозі понад {other} дн. без нового статусу перевізника.",

    // Пошук, фільтри, сортування
    "waybills.filters.label": "Пошук і фільтри накладних",
    "waybills.filters.titleActive": "Фільтри ({count})",
    "waybills.filters.q": "Пошук",
    "waybills.filters.qPlaceholder": "Замовлення, накладна або ім’я",
    "waybills.filters.country": "Країна",
    "waybills.filters.carrier": "Перевізник",
    "waybills.filters.from": "Створено з",
    "waybills.filters.to": "Створено по",
    "waybills.filters.any": "Усі",
    "waybills.filters.sort": "Сортування",
    "waybills.sort.created_desc": "Спершу нові",
    "waybills.sort.updated_desc": "Нещодавно оновлені",
    "waybills.sort.duration_desc": "Найдовший термін",
    "waybills.range": "{from}–{to} з {total}",

    // Таблиця
    "waybills.table.caption": "Накладні",
    "waybills.col.waybill": "Накладна",
    "waybills.col.order": "Замовлення",
    "waybills.col.customer": "Отримувач",
    "waybills.col.destination": "Країна",
    "waybills.col.category": "Стан",
    "waybills.col.carrier": "Перевізник",
    "waybills.col.created": "Створено",
    "waybills.col.updated": "Оновлено",
    "waybills.col.weight": "Вага",
    "waybills.col.duration": "Термін",
    "waybills.noNumber": "Без номера, референс:",
    "waybills.copy": "Копіювати номер {number}",
    "waybills.copied": "Скопійовано",
    "waybills.shopify": "Shopify",
    "waybills.shopifyTitle": "Замовлення {number} в адмінці Shopify (нова вкладка)",
    "waybills.relative.now": "щойно",
    "waybills.relative.minutes": "{count} хв тому",
    "waybills.relative.hours": "{count} год тому",
    "waybills.relative.days": "{count} дн. тому",
    "waybills.duration.lessThanDay": "< 1 дн.",
    "waybills.duration.days": "{count} дн.",

    // Дії з вибраними
    "waybills.bulk.label": "Дії з вибраними накладними",
    "waybills.bulk.hint": "Виберіть накладні у списку, щоб оновити статуси або надрукувати етикетки.",
    "waybills.bulk.refresh": "Оновити статуси",
    "waybills.bulk.refreshNote": "Відкриється перевірка масової дії: статуси оновляться лише після підтвердження.",
    "waybills.bulk.refreshLimit": "Оновити статуси можна щонайбільше для {max} замовлень за раз.",
    "waybills.bulk.labels": "Друкувати етикетки",
    "waybills.bulk.labelsLimit": "Етикетки — щонайбільше для {max} замовлень за раз.",

    // Порожній список
    "waybills.empty.title": "Накладних ще немає",
    "waybills.empty.description":
      "Накладну створюють на сторінці замовлення або масово у списку замовлень — після успішної перевірки даних.",
    "waybills.empty.toOrders": "До замовлень",
    "waybills.empty.filtered": "Нічого не знайдено",
    "waybills.empty.filteredHint": "Змініть пошук чи фільтри або скиньте їх.",

    // Згорнута довідка внизу
    "waybills.about.title": "Про накладні та перевізників",
    "waybills.info.notShipped":
      "Створена накладна — ще не відправлення: статус «Передано перевізнику» з’являється лише після фактичної передачі посилки.",
    "waybills.info.stage3":
      "Етикетку перевізника (PDF) і комерційний інвойс друкують з картки замовлення; етикетки кількох замовлень одним PDF, пакувальні листи й інвойси — у розділі «Комплектація». Змінити дані створеної накладної — «Переоформити накладну» на картці замовлення (стару буде скасовано, створено нову).",
    "waybills.carriers.title": "Перевізники",
    "waybills.carriers.default": "За замовчуванням",
    "waybills.carriers.mode.live": "Робочий режим",
    "waybills.carriers.notConfigured": "Не налаштовано",
    "waybills.carriers.notConfiguredHelp":
      "Очікує офіційну документацію API та ключі. Накладні через цього перевізника поки не створюються.",
    "waybills.carriers.available": "Доступно",
    "waybills.carriers.unavailable": "Недоступно",
    "waybills.carriers.none": "Перевізників не підключено.",
    "waybills.carriers.novaPending":
      "Nova Global у демо не підключається: інтеграцію буде зроблено після отримання офіційної документації API та ключів.",
    "waybills.carrierName.test": "Тестовий перевізник (sandbox)",
    "waybills.capability.createShipment": "Створення накладних",
    "waybills.capability.cancelShipment": "Скасування",
    "waybills.capability.findByReference": "Пошук за референсом",
    "waybills.capability.rates": "Тарифи",
    "waybills.capability.tracking": "Відстеження",
    "waybills.capability.documents": "Документи PDF",
  },
  en: {
    "waybills.hint.demo": "Demo: test carrier waybills — no parcels actually ship.",
    "waybills.hint.live": "A created waybill is not a shipment: “Handed to carrier” only after the actual handover.",

    "waybills.tabs.label": "Waybill categories",
    "waybills.cat.all": "All",
    "waybills.cat.created_not_sent": "Created, not shipped",
    "waybills.cat.in_transit": "In transit",
    "waybills.cat.customs": "At customs",
    "waybills.cat.awaiting": "Awaiting delivery",
    "waybills.cat.delivered": "Delivered",
    "waybills.cat.problem": "Problems",
    "waybills.cat.returned": "Returns",
    "waybills.cat.cancelled": "Cancelled",
    "waybills.badge.created_not_sent": "Not shipped",
    "waybills.badge.in_transit": "In transit",
    "waybills.badge.customs": "At customs",
    "waybills.badge.awaiting": "Awaiting delivery",
    "waybills.badge.delivered": "Delivered",
    "waybills.badge.problem": "Problem",
    "waybills.badge.returned": "Return",
    "waybills.badge.cancelled": "Cancelled",

    "waybills.stale.badge": "No change for {days, plural, one {# day} other {# days}}",
    "waybills.stale.chip": "No change: {count}",
    "waybills.stale.hint":
      "Delayed: not shipped over {notShipped} days after the waybill was created, or in transit over {other} days with no new carrier status.",

    "waybills.filters.label": "Search and filter waybills",
    "waybills.filters.titleActive": "Filters ({count})",
    "waybills.filters.q": "Search",
    "waybills.filters.qPlaceholder": "Order, waybill or name",
    "waybills.filters.country": "Country",
    "waybills.filters.carrier": "Carrier",
    "waybills.filters.from": "Created from",
    "waybills.filters.to": "Created to",
    "waybills.filters.any": "All",
    "waybills.filters.sort": "Sort",
    "waybills.sort.created_desc": "Newest first",
    "waybills.sort.updated_desc": "Recently updated",
    "waybills.sort.duration_desc": "Longest duration",
    "waybills.range": "{from}–{to} of {total}",

    "waybills.table.caption": "Waybills",
    "waybills.col.waybill": "Waybill",
    "waybills.col.order": "Order",
    "waybills.col.customer": "Recipient",
    "waybills.col.destination": "Country",
    "waybills.col.category": "Status",
    "waybills.col.carrier": "Carrier",
    "waybills.col.created": "Created",
    "waybills.col.updated": "Updated",
    "waybills.col.weight": "Weight",
    "waybills.col.duration": "Duration",
    "waybills.noNumber": "No number, reference:",
    "waybills.copy": "Copy number {number}",
    "waybills.copied": "Copied",
    "waybills.shopify": "Shopify",
    "waybills.shopifyTitle": "Order {number} in Shopify admin (new tab)",
    "waybills.relative.now": "just now",
    "waybills.relative.minutes": "{count} min ago",
    "waybills.relative.hours": "{count} h ago",
    "waybills.relative.days": "{count, plural, one {# day} other {# days}} ago",
    "waybills.duration.lessThanDay": "< 1 day",
    "waybills.duration.days": "{count, plural, one {# day} other {# days}}",

    "waybills.bulk.label": "Actions on selected waybills",
    "waybills.bulk.hint": "Select waybills in the list to refresh statuses or print labels.",
    "waybills.bulk.refresh": "Refresh statuses",
    "waybills.bulk.refreshNote": "The bulk action review opens: statuses are refreshed only after you confirm.",
    "waybills.bulk.refreshLimit": "Statuses can be refreshed for at most {max} orders at a time.",
    "waybills.bulk.labels": "Print labels",
    "waybills.bulk.labelsLimit": "Labels — at most {max} orders at a time.",

    "waybills.empty.title": "No waybills yet",
    "waybills.empty.description":
      "Waybills are created on the order page or in bulk from the order list — after the data check passes.",
    "waybills.empty.toOrders": "Go to orders",
    "waybills.empty.filtered": "Nothing found",
    "waybills.empty.filteredHint": "Change the search or filters, or reset them.",

    "waybills.about.title": "About waybills and carriers",
    "waybills.info.notShipped":
      "A created waybill is not a shipment: the “Handed to carrier” status appears only after the parcel is actually handed over.",
    "waybills.info.stage3":
      "Print the carrier label (PDF) and the commercial invoice from the order page; labels of several orders in one PDF, packing slips and invoices are in Picking. To change a created waybill, use “Re-issue waybill” on the order page (the old one is cancelled and a new one created).",
    "waybills.carriers.title": "Carriers",
    "waybills.carriers.default": "Default",
    "waybills.carriers.mode.live": "Live mode",
    "waybills.carriers.notConfigured": "Not configured",
    "waybills.carriers.notConfiguredHelp":
      "Awaiting the official API documentation and keys. No waybills can be created with this carrier yet.",
    "waybills.carriers.available": "Available",
    "waybills.carriers.unavailable": "Not available",
    "waybills.carriers.none": "No carriers are connected.",
    "waybills.carriers.novaPending":
      "Nova Global is not connected in the demo: the integration will be built once the official API documentation and keys are received.",
    "waybills.carrierName.test": "Test carrier (sandbox)",
    "waybills.capability.createShipment": "Create waybills",
    "waybills.capability.cancelShipment": "Cancel",
    "waybills.capability.findByReference": "Lookup by reference",
    "waybills.capability.rates": "Rates",
    "waybills.capability.tracking": "Tracking",
    "waybills.capability.documents": "PDF documents",
  },
};

export default messages;
