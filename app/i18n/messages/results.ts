import type { MessageModule } from "../types";

/** Повідомлення про результати дій сервісів (накладні, помилки предметної області, синхронізація). */
const messages: MessageModule = {
  uk: {
    "result.waybill.created": "Тестову накладну {number} створено.",
    "result.waybill.already_exists": "Накладна {number} вже існує — повторно не створювали (захист від дублікатів).",
    "result.waybill.recovered": "Відповідь перевізника не надійшла, але звірка знайшла накладну {number}. Дубліката не створено.",
    "result.waybill.rejected": "Перевізник відхилив дані: {message}. Виправте дані та повторіть.",
    "result.waybill.not_created": "Перевізник не створив накладну. Можна безпечно повторити.",
    "result.waybill.unknown": "Результат невідомий і перевірити його неможливо. Замовлення передано на ручний розгляд, автоматизацію призупинено.",
    "result.waybill.blocked.validation": "Спершу виправте проблеми з даними замовлення.",
    "result.waybill.blocked.status": "Накладну можна створити лише для замовлення зі статусом «Очікує перевірки».",
    "result.waybill.blocked.automation_paused": "Автоматизацію призупинено — накладну не створено автоматично.",
    "result.waybill.blocked.shipper_incomplete": "Заповніть дані відправника в налаштуваннях: {fields}.",
    "result.waybill.blocked.no_carrier": "Перевізника не налаштовано.",
    "result.waybill.blocked.carrier_not_configured":
      "{carrier}: створення накладних ще не ввімкнено — потрібні ключ API перевізника й окремий дозвіл власника (див. «Налаштування → Готовність до запуску»).",
    "result.waybill.blocked.substitute_data":
      "Накладну не створено: перевізник отримав би не справжні дані — {substitutes}. Нічого не записано й не надіслано.",
    "waybill.substitute.parcel_template":
      "коробку не вибрано, тож габарити й вага упаковки були б шаблонні (виберіть коробку під час пакування або введіть габарити посилки)",
    "waybill.substitute.parcel_box_without_dimensions":
      "у вибраної коробки немає габаритів (вкажіть їх у «Склад → Пакувальні матеріали» або введіть габарити посилки)",
    "waybill.substitute.parcel_tare_unknown":
      "невідома вага упаковки (зважте посилку або вкажіть вагу коробки в «Склад → Пакувальні матеріали»)",
    "waybill.substitute.customs_description_missing": "у товару немає митного опису англійською (Shopify або «Інше → Товари»)",
    "waybill.substitute.customs_material_missing":
      "у товару не вказано матеріал (Shopify або «Інше → Товари»); без нього Nova Post підставила б власне значення",
    "waybill.substitute.manufacturer_unconfirmed":
      "для митниці ЄС потрібне підтвердження «ці товари виробляємо ми самі» («Налаштування → Митні документи»)",
    "result.waybill.blocked.in_progress": "Накладна вже створюється. Зачекайте кілька секунд і оновіть сторінку.",
    "result.waybill.blocked.shopify_lines_pending":
      "Shopify змінив позиції замовлення, а застосунок їх ще не застосував — накладна була б зі старими позиціями. Зачекайте повторного читання замовлення з Shopify (або поставте його на сторінці замовлення) і спробуйте знову.",
    "result.waybill.blocked.fulfilled_in_shopify":
      "Замовлення вже виконане (повністю або частково) у Shopify поза застосунком — накладна була б повторним відправленням. Якщо товари відправлено, підтвердьте «Відправлено поза застосунком» на сторінці замовлення. (Виконання лише позицій без доставки, напр. цифрової подарункової картки, накладну не блокує.)",
    "result.waybill.blocked.external_waybill_exists":
      "Для цього замовлення вже є накладна, створена поза застосунком: {numbers}. Нову не створено, щоб товар не поїхав двічі. Прив’яжіть цей номер до замовлення. Якщо потрібна саме друга накладна, це може дозволити власник.",
    "result.waybill.blocked.possible_external_waybill":
      "У кабінеті Nova Post є накладна, схожа на це замовлення: {numbers}. Перевірте її, перш ніж створювати нову.",
    "result.waybill.blocked.duplicate_check_unavailable":
      "Застосунок не зміг переконатися, що накладної для цього замовлення ще немає: кабінет Nova Post не відповів або не показує таких давніх накладних. Нову не створено. Спробуйте за кілька хвилин; якщо не допоможе, власник може перевірити кабінет сам і підтвердити це на сторінці замовлення.",
    "result.waybill.externalAccepted":
      "Рішення записано: для цього замовлення можна створити ще одну накладну. Воно діє на одну накладну й лише для показаних номерів.",
    "result.waybill.cabinetChecked":
      "Записано, що ви перевірили кабінет Nova Post. Накладну можна створити протягом 30 хвилин.",
    "result.waybill.externalNotNeeded": "Дозвіл не потрібен: перешкоди для накладної вже немає.",
    "result.waybill.linked": "Накладну {number} прив’язано вручну.",
    "result.waybill.cancelled": "Накладну скасовано.",
    "result.waybill.confirmedNotCreated": "Позначено, що накладну не створено. Можна створити повторно.",
    "result.bulk.validated": "Перевірено замовлень: {ok}. Пропущено (недоступні для перевірки): {failed}.",
    "result.bulk.waybills": "Створено накладних: {created}. Вже існували: {existing}. Пропущено: {skipped}.",
    "result.order.validated": "Перевірку виконано. Автовиправлень: {fixes}. Проблем: {issues}.",
    "result.order.updated": "Зміни збережено ({count}). Замовлення перевірено повторно.",
    "result.order.noChanges": "Змін не виявлено.",
    "result.order.cancelled": "Замовлення скасовано.",
    "result.order.paused": "Автоматизацію для замовлення призупинено.",
    "result.order.resumed": "Автоматизацію для замовлення відновлено.",
    "result.issue.dismissed": "Проблему закрито без зміни даних.",
    "result.suggestion.accepted": "Виправлення застосовано.",
    "result.product.updated": "Дані товару збережено. Повторно перевірено замовлень: {count}.",
    "result.settings.saved": "Налаштування збережено.",
    "result.demo.simulated": "Надійшло нове демо-замовлення {number}.",
    "result.demo.reset": "Демо-дані скинуто до початкового стану.",
    "sync.synced": "Shopify: оновлено.",
    "sync.skipped.demo_mode": "Shopify: не надсилалося (демо-режим).",
    "sync.skipped.not_linked": "Shopify: замовлення не пов’язане з Shopify.",
    "sync.skipped.not_implemented": "Shopify: синхронізація буде реалізована на етапі 2.",
    "sync.failed": "Shopify: помилка синхронізації. Спробуйте пізніше.",
    "sync.skipped.invalid_data": "Shopify не оновлено: спершу виправте поля, позначені помилкою (адреса/контакти).",
    "order.notValidatable": "Перевірка недоступна для статусу «{status}».",
    "order.notEditable": "Редагування недоступне для статусу «{status}». Спершу скасуйте накладну.",
    "order.alreadyShipped": "Замовлення вже передано перевізнику.",
    "issue.notActionable": "Цю проблему вже вирішено або вона не має пропозиції.",
    "issue.invalidCandidate": "Обраний варіант не входить до запропонованих.",
    "issue.cannotDismissError": "Помилку не можна приховати — її потрібно виправити.",
    "product.editInShopify": "Дані товару редагуються в Shopify.",
    "waybill.invalidNumber": "Некоректний номер накладної.",
    "waybill.noCarrier": "Перевізника не налаштовано.",
    "waybill.alreadyLinked": "Ця накладна вже прив’язана до іншого замовлення.",
    "waybill.linkedToOtherOrder":
      "За даними Shopify, ця накладна належить іншому замовленню. Перевірте номер: одна накладна — одне замовлення.",
    "waybill.externalOwnerOnly": "Дозволити ще одну накладну може лише власник.",
    "waybill.externalReasonRequired": "Напишіть причину — щонайменше {min} символів.",
    "waybill.alreadyExists": "Для замовлення вже є накладна.",
    "waybill.inProgress": "Накладна зараз створюється. Спробуйте за хвилину.",
    "waybill.linkRequiresReview": "Прив’язати накладну можна для замовлення зі статусом «Очікує перевірки».",
    "waybill.notInReview": "Відправлення не очікує ручного розгляду.",
    "waybill.notCancellable": "Цю накладну не можна скасувати.",
    "waybill.alreadyHandedOver": "Посилку вже передано перевізнику — скасування недоступне.",
    "waybill.cancelNotSupported": "Перевізник не підтримує скасування.",
    "waybill.cancelRefused": "Перевізник відмовив у скасуванні — накладна залишається активною.",
    "waybill.resolveFirst": "Спершу вирішіть ситуацію з накладною (ручний розгляд).",
  },
  en: {
    "result.waybill.created": "Test waybill {number} created.",
    "result.waybill.already_exists": "Waybill {number} already exists — not created again (duplicate protection).",
    "result.waybill.recovered": "The carrier did not respond, but reconciliation found waybill {number}. No duplicate was created.",
    "result.waybill.rejected": "The carrier rejected the data: {message}. Fix the data and retry.",
    "result.waybill.not_created": "The carrier did not create the waybill. It is safe to retry.",
    "result.waybill.unknown": "The outcome is unknown and cannot be verified. The order was sent to manual review and its automation paused.",
    "result.waybill.blocked.validation": "Fix the order data problems first.",
    "result.waybill.blocked.status": "A waybill can only be created for an order in “Awaiting review”.",
    "result.waybill.blocked.automation_paused": "Automation is paused — no waybill was created automatically.",
    "result.waybill.blocked.shipper_incomplete": "Complete the sender details in settings: {fields}.",
    "result.waybill.blocked.no_carrier": "No carrier is configured.",
    "result.waybill.blocked.carrier_not_configured":
      "{carrier}: waybill creation is not turned on yet — the carrier's API key and the owner's separate permission are needed (see “Settings → Launch readiness”).",
    "result.waybill.blocked.substitute_data":
      "No waybill was created: the carrier would get data that is not real — {substitutes}. Nothing was saved or sent.",
    "waybill.substitute.parcel_template":
      "no box is selected, so the package dimensions and weight would be a template (select a box while packing or enter the parcel dimensions)",
    "waybill.substitute.parcel_box_without_dimensions":
      "the selected box has no dimensions (set them in “Warehouse → Packaging materials” or enter the parcel dimensions)",
    "waybill.substitute.parcel_tare_unknown":
      "the packaging weight is unknown (weigh the parcel or set the box weight in “Warehouse → Packaging materials”)",
    "waybill.substitute.customs_description_missing": "a product has no English customs description (Shopify or “More → Products”)",
    "waybill.substitute.customs_material_missing":
      "a product has no material (Shopify or “More → Products”); without it Nova Post would substitute its own value",
    "waybill.substitute.manufacturer_unconfirmed":
      "EU customs need the “we manufacture these products ourselves” confirmation (“Settings → Customs documents”)",
    "result.waybill.blocked.in_progress": "The waybill is being created. Wait a few seconds and refresh.",
    "result.waybill.blocked.shopify_lines_pending":
      "Shopify changed the order items and the app has not applied them yet — the waybill would use the old items. Wait for the fresh read of the order from Shopify (or queue it on the order page) and try again.",
    "result.waybill.blocked.fulfilled_in_shopify":
      "The order is already fulfilled (fully or partially) in Shopify outside the app — a waybill would ship it twice. If the goods were shipped, confirm “Shipped outside the app” on the order page. (Fulfilling only items without shipping, such as a digital gift card, does not block the waybill.)",
    "result.waybill.blocked.external_waybill_exists":
      "This order already has a waybill made outside the app: {numbers}. No new one was created, so the parcel is not sent twice. Link this number to the order. If a second waybill is really needed, the owner can allow it.",
    "result.waybill.blocked.possible_external_waybill":
      "The Nova Post account has a waybill that looks like this order: {numbers}. Check it before creating a new one.",
    "result.waybill.blocked.duplicate_check_unavailable":
      "The app could not make sure that this order has no waybill yet: the Nova Post account did not answer or does not show waybills that old. No new one was created. Try again in a few minutes; if that does not help, the owner can check the account and confirm it on the order page.",
    "result.waybill.externalAccepted":
      "Decision saved: one more waybill can be created for this order. It is valid for one waybill and only for the numbers shown.",
    "result.waybill.cabinetChecked": "Saved: you checked the Nova Post account yourself. The waybill can be created within 30 minutes.",
    "result.waybill.externalNotNeeded": "No permission is needed: nothing blocks the waybill any more.",
    "result.waybill.linked": "Waybill {number} linked manually.",
    "result.waybill.cancelled": "Waybill cancelled.",
    "result.waybill.confirmedNotCreated": "Marked as not created. You can create it again.",
    "result.bulk.validated": "Orders checked: {ok}. Skipped (not checkable): {failed}.",
    "result.bulk.waybills": "Waybills created: {created}. Already existed: {existing}. Skipped: {skipped}.",
    "result.order.validated": "Check completed. Auto-fixes: {fixes}. Problems: {issues}.",
    "result.order.updated": "Changes saved ({count}). The order was re-checked.",
    "result.order.noChanges": "No changes detected.",
    "result.order.cancelled": "Order cancelled.",
    "result.order.paused": "Automation paused for this order.",
    "result.order.resumed": "Automation resumed for this order.",
    "result.issue.dismissed": "Problem closed without changing the data.",
    "result.suggestion.accepted": "Correction applied.",
    "result.product.updated": "Product data saved. Orders re-checked: {count}.",
    "result.settings.saved": "Settings saved.",
    "result.demo.simulated": "New demo order {number} received.",
    "result.demo.reset": "Demo data reset to the initial state.",
    "sync.synced": "Shopify: updated.",
    "sync.skipped.demo_mode": "Shopify: not sent (demo mode).",
    "sync.skipped.not_linked": "Shopify: the order is not linked to Shopify.",
    "sync.skipped.not_implemented": "Shopify: sync will be implemented in stage 2.",
    "sync.failed": "Shopify: sync failed. Try again later.",
    "sync.skipped.invalid_data": "Shopify not updated: first fix the fields marked with errors (address/contacts).",
    "order.notValidatable": "Checking is not available for status “{status}”.",
    "order.notEditable": "Editing is not available for status “{status}”. Cancel the waybill first.",
    "order.alreadyShipped": "The order has already been handed to the carrier.",
    "issue.notActionable": "This problem is already resolved or has no suggestion.",
    "issue.invalidCandidate": "The selected option is not one of the suggestions.",
    "issue.cannotDismissError": "Errors cannot be dismissed — they must be fixed.",
    "product.editInShopify": "Product data is edited in Shopify.",
    "waybill.invalidNumber": "Invalid waybill number.",
    "waybill.noCarrier": "No carrier is configured.",
    "waybill.alreadyLinked": "This waybill is already linked to another order.",
    "waybill.linkedToOtherOrder": "According to Shopify, this waybill belongs to another order. Check the number: one waybill is for one order.",
    "waybill.externalOwnerOnly": "Only the owner can allow another waybill.",
    "waybill.externalReasonRequired": "Write the reason — at least {min} characters.",
    "waybill.alreadyExists": "The order already has a waybill.",
    "waybill.inProgress": "The waybill is being created right now. Try again in a minute.",
    "waybill.linkRequiresReview": "A waybill can be linked only for an order in “Awaiting review”.",
    "waybill.notInReview": "The shipment is not awaiting manual review.",
    "waybill.notCancellable": "This waybill cannot be cancelled.",
    "waybill.alreadyHandedOver": "The parcel has already been handed to the carrier — cancellation is unavailable.",
    "waybill.cancelNotSupported": "The carrier does not support cancellation.",
    "waybill.cancelRefused": "The carrier refused the cancellation — the waybill remains active.",
    "waybill.resolveFirst": "Resolve the waybill situation first (manual review).",
  },
};

export default messages;
