import type { MessageModule } from "../types";

/** Сторінка «Налаштування»: автоматизація, відправник, упаковка, тестовий перевізник, інтеграції, демо-дані. */
const messages: MessageModule = {
  uk: {
    "settings.subtitle": "Автоматизація, дані відправника, упаковка та стан інтеграцій",
    "settings.version": "Версія {version}",
    "settings.ownerOnly": "Змінювати ці налаштування може лише власник.",

    // Помилки полів (повідомлення сервера перекладаються тут, а не показуються як є)
    "settings.error.invalid": "Некоректне значення. Перевірте формат і довжину.",
    "settings.error.email": "Введіть коректний email або залиште поле порожнім.",
    "settings.error.countryCode": "Вкажіть код країни з двох латинських літер, напр. UA.",
    "settings.error.defaultPackage": "Оберіть упаковку зі списку.",
    "settings.error.volumetricDivisor": "Введіть ціле число від 1000 до 10000.",
    "settings.error.packages": "Перелік упаковок некоректний. Повідомте розробника.",
    "settings.error.phone": "Номер телефону не розпізнано. Введіть його в міжнародному форматі, напр. +380 67 123 4567.",

    // 1. Автоматизація
    "settings.automation.title": "Автоматизація",
    "settings.automation.description": "Що система робить сама, коли надходить нове оплачене замовлення.",
    "settings.automation.mode": "Режим роботи",
    "settings.automation.mode.manual": "Ручний",
    "settings.automation.mode.semi": "Напівавтоматичний",
    "settings.automation.mode.auto": "Автоматичний",
    "settings.automation.modeHelp.manual": "Усі зовнішні дії підтверджує менеджер. Нічого не виконується автоматично.",
    "settings.automation.modeHelp.semi":
      "Нові оплачені замовлення автоматично проходять перевірку даних, однозначні помилки формату виправляються. Накладні створює менеджер.",
    "settings.automation.modeHelp.auto":
      "Як у напівавтоматичному режимі, а якщо проблем немає — накладна створюється автоматично.",
    "settings.automation.modesTitle": "Як працюють режими",
    "settings.automation.autoNote":
      "Автоматичне створення накладних працює лише з налаштованим перевізником. Якщо результат створення невідомий, замовлення передається на ручний розгляд, а його автоматизація призупиняється.",
    "settings.automation.globalPause": "Глобальна пауза автоматизації",
    "settings.automation.globalPauseHelp":
      "Зупиняє всі автоматичні дії незалежно від режиму. Ручні дії менеджера залишаються доступними.",
    "settings.automation.pausedBanner": "Автоматизацію призупинено: зараз система нічого не виконує автоматично.",

    // 2. Відправник
    "settings.shipper.title": "Відправник",
    "settings.shipper.description": "Ці дані підставляються в запити до перевізника під час створення накладних.",
    "settings.shipper.requiredNote":
      "Поля з позначкою «Потрібно для накладної» обов’язкові для створення накладної. Решту можна залишити порожніми.",
    "settings.shipper.requiredForWaybill": "Потрібно для накладної.",
    "settings.shipper.senderType": "Тип відправника",
    "settings.shipper.field.senderType": "Тип відправника",
    "settings.shipper.senderType.organization": "Організація",
    "settings.shipper.senderType.private": "Приватна особа",
    "settings.shipper.senderTypeHelp":
      "Для організації в накладну передаються назва компанії та податковий номер. Для приватної особи — лише контактна особа.",
    "settings.shipper.field.companyName": "Назва компанії",
    "settings.shipper.field.contactName": "Контактна особа",
    "settings.shipper.field.phone": "Телефон",
    "settings.shipper.field.email": "Email",
    "settings.shipper.field.countryCode": "Країна (код ISO)",
    "settings.shipper.field.city": "Місто",
    "settings.shipper.field.postalCode": "Поштовий індекс",
    "settings.shipper.field.address1": "Адреса",
    "settings.shipper.field.address2": "Адреса (рядок 2)",
    "settings.shipper.field.warehouseName": "Склад",
    "settings.shipper.field.carrierBranch": "Відділення/пункт прийому перевізника",
    "settings.shipper.help.phone": "У міжнародному форматі, напр. +380 67 123 4567.",
    "settings.shipper.help.countryCode": "Дві латинські літери, напр. UA.",
    "settings.shipper.help.carrierBranch":
      "Довідкова назва відділення. У накладну Nova Post іде відділення, вибране з довідника вище; номер у форматі 32521/1 — лише якщо відділення не вибрано.",
    "settings.division.title": "Відділення відправлення Nova Post",
    "settings.division.description": "Де працівники передають посилки. Nova Post приймає лише відділення з її довідника.",
    "settings.division.selected": "Вибрано",
    "settings.division.details": "{settlement}, {address} · № {number} · ID {id}",
    "settings.division.maxWeight": "до {weight} на місце",
    "settings.division.change": "Змінити",
    "settings.division.clear": "Прибрати",
    "settings.division.cancel": "Скасувати",
    "settings.division.missing.title": "Виберіть відділення з довідника Nova Post",
    "settings.division.missing.body": "Без цього Nova Post не прийме накладну.",
    "settings.division.missing.text": "Текст «{text}» перевізник не розпізнає як відділення.",
    "settings.division.countryMismatch":
      "Вибране відділення в країні {division}, а країна відправника — {shipper}. Виберіть відділення заново.",
    "settings.division.search.label": "Населений пункт",
    "settings.division.search.placeholder": "Напр. Київ",
    "settings.division.search.submit": "Знайти",
    "settings.division.search.searching": "Шукаю…",
    "settings.division.settlement.label": "Знайдені населені пункти",
    "settings.division.settlement.choose": "Виберіть населений пункт",
    "settings.division.division.label": "Відділення",
    "settings.division.division.choose": "Виберіть відділення",
    "settings.division.division.loading": "Завантажую відділення…",
    "settings.division.save": "Зберегти відділення",
    "settings.division.saved": "Відділення відправлення збережено.",
    "settings.division.cleared": "Відділення відправлення прибрано.",
    "settings.division.demo": "Демо: вигаданий довідник, Nova Post не викликається.",
    "settings.division.empty.settlements": "Нічого не знайдено. Перевірте назву.",
    "settings.division.empty.divisions": "У цьому населеному пункті немає відділень для відправлення посилок.",
    "settings.division.error.not_configured": "Ключ Nova Post не налаштовано (змінна NOVA_POSHTA_API_KEY на Render).",
    "settings.division.error.auth": "Nova Post не прийняла ключ API. Перевірте NOVA_POSHTA_API_KEY на Render.",
    "settings.division.error.unavailable": "Nova Post тимчасово недоступна. Спробуйте ще раз за хвилину.",
    "settings.division.error.rejected": "Nova Post відхилила запит до довідника.",
    "settings.division.error.invalid_query": "Введіть щонайменше 2 літери назви населеного пункту.",
    "settings.division.error.not_found": "Цього відділення вже немає в довіднику. Знайдіть населений пункт ще раз.",
    "settings.division.error.forbidden": "Вибирати відділення може лише власник.",
    "settings.shipper.missing.title": "Дані відправника неповні",
    "settings.shipper.missing.body": "Накладні не створюватимуться, доки не заповнено: {fields}.",
    "settings.shipper.complete": "Усі поля, потрібні для створення накладних, заповнено.",

    // 3. Упаковка
    "settings.packaging.title": "Упаковка",
    "settings.packaging.description": "Упаковка та дільник об’ємної ваги, за якими розраховується вага в накладних.",
    "settings.packaging.defaultPackage": "Упаковка за замовчуванням",
    "settings.packaging.defaultPackageHelp":
      "Шаблон лише для демо й попередніх розрахунків. У справжню накладну шаблонні габарити й вага упаковки не потрапляють: потрібна коробка з «Склад → Пакувальні матеріали» (працівник вибирає її під час пакування або застосунок підбирає за габаритами товарів) чи виміряна й зважена посилка.",
    "settings.packaging.volumetricDivisor": "Дільник об’ємної ваги",
    "settings.packaging.volumetricDivisorHelp":
      "Об’ємна вага = Д × Ш × В (см) / дільник. Оплачувана вага — більша з фактичної та об’ємної.",
    "settings.packaging.divisorUnit": "см³/кг",
    "settings.packaging.packagesTitle": "Доступні упаковки",
    "settings.packaging.packagesReadOnly": "Шаблонні упаковки — лише для перегляду. Справжні коробки (габарити й вага тари) — у «Склад → Пакувальні матеріали».",
    "settings.packaging.col.name": "Упаковка",
    "settings.packaging.col.dimensions": "Розміри (Д × Ш × В)",
    "settings.packaging.col.tare": "Вага тари",
    "settings.packaging.dimensionsValue": "{length} × {width} × {height} см",
    "settings.packaging.isDefault": "За замовчуванням",

    // Склад (етап 5)
    "settings.warehouse.title": "Склад",
    "settings.warehouse.description":
      "Попередження про низькі залишки, параметри рекомендацій виробництва та обмін залишками з Shopify. Змінює лише власник.",
    "settings.warehouse.lowStockThreshold": "Поріг «мало на складі»",
    "settings.warehouse.lowStockThresholdHelp":
      "Попередження, коли доступно для продажу ≤ порогу. Діє для товарів і матеріалів без власного порогу; після збереження попередження переоцінюються.",
    "settings.warehouse.productionLeadDays": "Термін виробництва партії",
    "settings.warehouse.productionLeadDaysHelp": "Скільки днів зазвичай триває виробництво (для рекомендацій наступних партій).",
    "settings.warehouse.targetCoverDays": "Цільовий запас",
    "settings.warehouse.targetCoverDaysHelp": "На скільки днів продажів має вистачати товару після надходження партії.",
    "settings.warehouse.batchRounding": "Округлення кількості партії",
    "settings.warehouse.batchRoundingHelp": "Рекомендована кількість округлюється вгору до кратного цьому числу.",
    "settings.warehouse.boxFillPercent": "Заповнення коробки",
    "settings.warehouse.boxFillPercentHelp": "Яку частку об’єму коробки можна заповнити товаром під час автоматичного підбору (50–100 %).",
    "settings.warehouse.unitDays": "дн.",
    "settings.warehouse.unitPieces": "шт.",
    "settings.warehouse.shopifyPush": "Передача змін складу в Shopify",
    "settings.warehouse.shopifyPush.off": "Не передавати (лише звірка)",
    "settings.warehouse.shopifyPush.deltas": "Передавати зміни (надходження, брак, коригування)",
    "settings.warehouse.shopifyPushHelp":
      "Перед увімкненням: «Склад → Звірка з Shopify» → «Звірити все» й розв'яжіть розбіжності. Потрібен дозвіл write_inventory. Зміни, зроблені до увімкнення, не надсилаються. Продажі Shopify рахує сам.",
    "settings.warehouse.pushOnBanner":
      "Передачу змін у Shopify увімкнено: надходження, брак і коригування змінюють «доступно» в Shopify.",
    "settings.warehouse.demoBanner":
      "Демо: Shopify не підключено. «Передачу змін складу в Shopify» і «Зміни залишку, зроблені в Shopify» можна змінити й зберегти для перегляду, але в демо вони не діють: у Shopify нічого не надсилається (зміни складу позначаються «Не надсилалося»), змін залишку з Shopify немає.",
    "settings.warehouse.shopifyPushDemo": "Демо: не діє — Shopify не підключено, нічого не надсилається.",
    "settings.warehouse.externalShopifyChangesDemo": "Демо: не діє — Shopify не підключено, змін залишку з Shopify немає.",
    "settings.warehouse.externalShopifyChanges": "Зміни залишку, зроблені в Shopify",
    "settings.warehouse.externalShopifyChanges.review": "Показувати як розбіжність (рішення власника)",
    "settings.warehouse.externalShopifyChanges.apply": "Приймати автоматично, якщо різниця однозначна",
    "settings.warehouse.externalShopifyChangesHelp":
      "Рекомендовано «Показувати як розбіжність». Автоматичне прийняття діє лише з передачею змін складу в Shopify і дозволом write_inventory, і лише коли різницю нічим іншим не пояснити (немає змін складу, яких Shopify не отримав, невдалих передач, замовлень і повернень, що ще синхронізуються, одиниць у станах «брак/резерв» Shopify).",
    "settings.warehouse.applyWithoutPushWarning":
      "Автоматичне прийняття не діятиме, поки передачу змін складу в Shopify вимкнено: Shopify не знає про надходження, брак і коригування складу, і прийняття його значення скасувало б їх. Усі різниці йтимуть на розгляд власника.",
    "settings.warehouse.allowNegativeOnHand": "Дозволити від'ємний фактичний залишок при прийнятті значення Shopify",
    "settings.warehouse.allowNegativeOnHandHelp":
      "Передача посилки перевізнику списує товар завжди (посилка вже фізично передана). Інші операції ніколи не роблять залишок від'ємним.",
    "settings.warehouse.savedWithAlerts": "Збережено. Попередження переоцінено: відкрито {opened}, закрито {resolved}.",
    "settings.warehouse.error.lowStockThreshold": "Ціле число від 0 до 100000.",
    "settings.warehouse.error.productionLeadDays": "Ціле число від 1 до 365.",
    "settings.warehouse.error.targetCoverDays": "Ціле число від 1 до 730.",
    "settings.warehouse.error.batchRounding": "Ціле число від 1 до 10000.",

    // 4. Тестовий перевізник (лише демо)
    "settings.testCarrier.title": "Тестовий перевізник",
    "settings.testCarrier.description":
      "Лише в демо. Імітує збої перевізника, щоб перевірити захист від дублікатів накладних. Накладні тестові — реальним перевізникам нічого не надсилається.",
    "settings.testCarrier.simulation": "Імітація збою",
    "settings.testCarrier.simulation.none": "Без збоїв",
    "settings.testCarrier.simulation.reject": "Перевізник відхиляє дані",
    "settings.testCarrier.simulation.unavailable": "Перевізник недоступний",
    "settings.testCarrier.simulation.fail_after_create": "Збій після створення накладної",
    "settings.testCarrier.simulation.timeout_before_create": "Тайм-аут до створення накладної",
    "settings.testCarrier.help.none": "Тестова накладна створюється звичайним способом.",
    "settings.testCarrier.help.reject":
      "Перевізник відхиляє запит — накладна не створюється. У розділі «Проблеми» з’являється помилка, замовлення потребує виправлення.",
    "settings.testCarrier.help.unavailable":
      "Запит не доходить до перевізника — накладна точно не створена. Система фіксує проблему, створення можна безпечно повторити.",
    "settings.testCarrier.help.fail_after_create":
      "Перевізник створює накладну, але відповідь втрачається. Система звіряє відправлення за reference, знаходить накладну й прив’язує її — дубліката не створюється.",
    "settings.testCarrier.help.timeout_before_create":
      "Відповідь не надходить, результат невідомий. Система звіряє відправлення за reference, переконується, що накладної немає, і позначає її як не створену — повтор безпечний.",
    "settings.testCarrier.scenariosTitle": "Що відбувається в кожному сценарії",
    "settings.testCarrier.activeWarning":
      "Увімкнено імітацію «{simulation}». Вона діє на всі наступні спроби створити тестову накладну, доки ви не оберете «Без збоїв».",
    "settings.testCarrier.manualReview":
      "Зі справжнім перевізником: якщо результат неможливо перевірити, відправлення передається на ручний розгляд, а автоматизація замовлення призупиняється.",

    // 5. Інтеграції
    "settings.integrations.title": "Інтеграції",
    "settings.integrations.description": "Фактичний стан підключень — без імітації.",
    "settings.integrations.secrets":
      "API-ключі ніколи не показуються в інтерфейсі: вони зберігаються лише у змінних середовища сервера.",
    "settings.integrations.status.connected": "Підключено",
    "settings.integrations.status.notConnected": "Не підключено",
    "settings.integrations.status.notConfigured": "Не налаштовано",
    "settings.integrations.status.default": "За замовчуванням",
    "settings.integrations.shopify": "Shopify",
    "settings.integrations.shopify.demo": "Не підключено — демо-режим. Замовлення вигадані, у Shopify нічого не надсилається.",
    "settings.integrations.shopify.production": "Вбудований застосунок у Shopify Admin. Синхронізація замовлень, товарів і залишків — сторінка «Синхронізація Shopify».",
    "settings.integrations.carrier.test":
      "Лише в демо: створює тестові накладні у вбудованій пісочниці. Реальним перевізникам нічого не надсилається.",
    "settings.integrations.carrier.notConfigured":
      "Не налаштовано: очікуємо офіційну документацію API та ключі (етап 3).",
    "settings.integrations.carrier.ready": "Підключено.",
    "settings.integrations.carrier.capabilities": "Можливості: {list}.",
    "settings.integrations.carrier.noCapabilities": "Можливості: поки жодної.",
    "settings.integrations.carrier.novaGlobalDemo":
      "У демо не використовується. Робоча інтеграція — після отримання офіційної документації API та ключів (етап 3).",
    "settings.integrations.carriers.none": "Перевізників не зареєстровано.",
    "settings.integrations.capability.rates": "розрахунок вартості",
    "settings.integrations.capability.availability": "перевірка доступності",
    "settings.integrations.capability.createShipment": "створення накладних",
    "settings.integrations.capability.updateShipment": "зміна накладних",
    "settings.integrations.capability.cancelShipment": "скасування накладних",
    "settings.integrations.capability.documents": "документи",
    "settings.integrations.capability.tracking": "відстеження",
    "settings.integrations.capability.returns": "повернення",
    "settings.integrations.capability.findByReference": "звірка за reference",
    "settings.integrations.assistant.planned": "Заплановано на етап 7. Ключ не налаштовано, запити до ШІ не надсилаються.",
    "settings.integrations.telegram": "Telegram",

    // 6. Особисті
    "settings.personal.title": "Особисті налаштування",
    "settings.personal.body":
      "Мову й тему змінюйте у верхній панелі (на телефоні — у меню, у Shopify Admin — унизу сторінки). Вони зберігаються лише у вашому браузері.",

    // 7. Демо-дані
    "settings.demo.title": "Демо-дані",
    "settings.demo.description": "Повертає демо до початкового стану. Реальні дані не зачіпаються.",
    "settings.demo.resetSettings": "Налаштування на цій сторінці також повернуться до демо-значень.",
    "settings.demo.confirm": "Скинути",
  },
  en: {
    "settings.subtitle": "Automation, sender details, packaging and integrations status",
    "settings.version": "Version {version}",
    "settings.ownerOnly": "Only the owner can change these settings.",

    "settings.error.invalid": "Invalid value. Check the format and length.",
    "settings.error.email": "Enter a valid email or leave the field empty.",
    "settings.error.countryCode": "Enter a two-letter country code, e.g. UA.",
    "settings.error.defaultPackage": "Choose a package from the list.",
    "settings.error.volumetricDivisor": "Enter a whole number from 1000 to 10000.",
    "settings.error.packages": "The package list is invalid. Tell the developer.",
    "settings.error.phone": "The phone number was not recognised. Enter it in international format, e.g. +380 67 123 4567.",

    "settings.automation.title": "Automation",
    "settings.automation.description": "What the system does on its own when a new paid order arrives.",
    "settings.automation.mode": "Mode",
    "settings.automation.mode.manual": "Manual",
    "settings.automation.mode.semi": "Semi-automatic",
    "settings.automation.mode.auto": "Automatic",
    "settings.automation.modeHelp.manual": "A manager confirms every external action. Nothing runs automatically.",
    "settings.automation.modeHelp.semi":
      "New paid orders are checked automatically and unambiguous format errors are fixed. A manager creates waybills.",
    "settings.automation.modeHelp.auto": "Same as semi-automatic, and if there are no problems a waybill is created automatically.",
    "settings.automation.modesTitle": "How the modes work",
    "settings.automation.autoNote":
      "Automatic waybill creation works only with a configured carrier. If the creation outcome is unknown, the order goes to manual review and its automation is paused.",
    "settings.automation.globalPause": "Global automation pause",
    "settings.automation.globalPauseHelp":
      "Stops all automatic actions regardless of the mode. Manual actions by managers remain available.",
    "settings.automation.pausedBanner": "Automation is paused: the system does nothing automatically right now.",

    "settings.shipper.title": "Sender",
    "settings.shipper.description": "These details are used in carrier requests when waybills are created.",
    "settings.shipper.requiredNote":
      "Fields marked “Required for waybills” must be filled in to create a waybill. The rest can be left empty.",
    "settings.shipper.requiredForWaybill": "Required for waybills.",
    "settings.shipper.senderType": "Sender type",
    "settings.shipper.field.senderType": "Sender type",
    "settings.shipper.senderType.organization": "Organization",
    "settings.shipper.senderType.private": "Private person",
    "settings.shipper.senderTypeHelp":
      "For an organization the company name and tax ID are sent with the waybill. For a private person — only the contact person.",
    "settings.shipper.field.companyName": "Company name",
    "settings.shipper.field.contactName": "Contact person",
    "settings.shipper.field.phone": "Phone",
    "settings.shipper.field.email": "Email",
    "settings.shipper.field.countryCode": "Country (ISO code)",
    "settings.shipper.field.city": "City",
    "settings.shipper.field.postalCode": "Postal code",
    "settings.shipper.field.address1": "Address",
    "settings.shipper.field.address2": "Address line 2",
    "settings.shipper.field.warehouseName": "Warehouse",
    "settings.shipper.field.carrierBranch": "Carrier branch / drop-off point",
    "settings.shipper.help.phone": "In international format, e.g. +380 67 123 4567.",
    "settings.shipper.help.countryCode": "Two Latin letters, e.g. UA.",
    "settings.shipper.help.carrierBranch":
      "A reference name for the branch. Waybills use the branch chosen from the Nova Post directory above; a number like 32521/1 is used only when no branch is chosen.",
    "settings.division.title": "Nova Post drop-off branch",
    "settings.division.description": "Where staff hand over parcels. Nova Post accepts only branches from its directory.",
    "settings.division.selected": "Selected",
    "settings.division.details": "{settlement}, {address} · No. {number} · ID {id}",
    "settings.division.maxWeight": "up to {weight} per parcel",
    "settings.division.change": "Change",
    "settings.division.clear": "Remove",
    "settings.division.cancel": "Cancel",
    "settings.division.missing.title": "Choose a branch from the Nova Post directory",
    "settings.division.missing.body": "Nova Post will not accept a waybill without it.",
    "settings.division.missing.text": "The carrier does not recognise the text “{text}” as a branch.",
    "settings.division.countryMismatch":
      "The selected branch is in {division}, but the sender country is {shipper}. Choose the branch again.",
    "settings.division.search.label": "City or town",
    "settings.division.search.placeholder": "E.g. Kyiv",
    "settings.division.search.submit": "Search",
    "settings.division.search.searching": "Searching…",
    "settings.division.settlement.label": "Matching places",
    "settings.division.settlement.choose": "Choose a place",
    "settings.division.division.label": "Branch",
    "settings.division.division.choose": "Choose a branch",
    "settings.division.division.loading": "Loading branches…",
    "settings.division.save": "Save branch",
    "settings.division.saved": "The drop-off branch has been saved.",
    "settings.division.cleared": "The drop-off branch has been removed.",
    "settings.division.demo": "Demo: a made-up directory; Nova Post is not called.",
    "settings.division.empty.settlements": "Nothing found. Check the name.",
    "settings.division.empty.divisions": "This place has no branches that accept parcels for sending.",
    "settings.division.error.not_configured": "The Nova Post key is not set (NOVA_POSHTA_API_KEY on Render).",
    "settings.division.error.auth": "Nova Post did not accept the API key. Check NOVA_POSHTA_API_KEY on Render.",
    "settings.division.error.unavailable": "Nova Post is temporarily unavailable. Try again in a minute.",
    "settings.division.error.rejected": "Nova Post rejected the directory request.",
    "settings.division.error.invalid_query": "Enter at least 2 letters of the place name.",
    "settings.division.error.not_found": "This branch is no longer in the directory. Search for the place again.",
    "settings.division.error.forbidden": "Only the owner can choose the branch.",
    "settings.shipper.missing.title": "Sender details are incomplete",
    "settings.shipper.missing.body": "Waybills will not be created until these are filled in: {fields}.",
    "settings.shipper.complete": "All fields required for creating waybills are filled in.",

    "settings.packaging.title": "Packaging",
    "settings.packaging.description": "The package and volumetric divisor used to calculate waybill weights.",
    "settings.packaging.defaultPackage": "Default package",
    "settings.packaging.defaultPackageHelp":
      "A template for the demo and estimates only. Template dimensions and packaging weight never go into a real waybill: a box from “Warehouse → Packaging materials” (picked by the worker while packing or selected by the app from product dimensions) or a measured and weighed parcel is needed.",
    "settings.packaging.volumetricDivisor": "Volumetric weight divisor",
    "settings.packaging.volumetricDivisorHelp":
      "Volumetric weight = L × W × H (cm) / divisor. Chargeable weight is the greater of actual and volumetric.",
    "settings.packaging.divisorUnit": "cm³/kg",
    "settings.packaging.packagesTitle": "Available packages",
    "settings.packaging.packagesReadOnly": "Template packages are view-only. Real boxes (dimensions and tare weight) live in “Warehouse → Packaging materials”.",
    "settings.packaging.col.name": "Package",
    "settings.packaging.col.dimensions": "Dimensions (L × W × H)",
    "settings.packaging.col.tare": "Tare weight",
    "settings.packaging.dimensionsValue": "{length} × {width} × {height} cm",
    "settings.packaging.isDefault": "Default",

    "settings.warehouse.title": "Warehouse",
    "settings.warehouse.description":
      "Low-stock warnings, production recommendation parameters and stock exchange with Shopify. Only the owner can change them.",
    "settings.warehouse.lowStockThreshold": "Low-stock threshold",
    "settings.warehouse.lowStockThresholdHelp":
      "Warns when available for sale ≤ threshold. Applies to products and materials without their own threshold; warnings are re-evaluated after saving.",
    "settings.warehouse.productionLeadDays": "Production lead time",
    "settings.warehouse.productionLeadDaysHelp": "How many days a batch usually takes to produce (for next-batch recommendations).",
    "settings.warehouse.targetCoverDays": "Target stock cover",
    "settings.warehouse.targetCoverDaysHelp": "How many days of sales the stock should cover after a batch arrives.",
    "settings.warehouse.batchRounding": "Batch quantity rounding",
    "settings.warehouse.batchRoundingHelp": "The recommended quantity is rounded up to a multiple of this number.",
    "settings.warehouse.boxFillPercent": "Box filling",
    "settings.warehouse.boxFillPercentHelp": "How much of a box's volume may be filled with goods when a box is picked automatically (50–100%).",
    "settings.warehouse.unitDays": "days",
    "settings.warehouse.unitPieces": "pcs",
    "settings.warehouse.shopifyPush": "Send warehouse changes to Shopify",
    "settings.warehouse.shopifyPush.off": "Do not send (reconcile only)",
    "settings.warehouse.shopifyPush.deltas": "Send changes (receipts, defects, adjustments)",
    "settings.warehouse.shopifyPushHelp":
      "Before enabling: «Warehouse → Shopify reconciliation» → «Reconcile all» and resolve the differences. Requires the write_inventory permission. Changes made before enabling are not sent. Shopify counts sales itself.",
    "settings.warehouse.pushOnBanner":
      "Sending changes to Shopify is on: receipts, defects and adjustments change «available» in Shopify.",
    "settings.warehouse.demoBanner":
      "Demo: Shopify is not connected. «Send warehouse changes to Shopify» and «Stock changes made in Shopify» can be changed and saved for preview, but they have no effect in the demo: nothing is sent to Shopify (warehouse changes are marked «Not sent») and there are no stock changes from Shopify.",
    "settings.warehouse.shopifyPushDemo": "Demo: no effect — Shopify is not connected, nothing is sent.",
    "settings.warehouse.externalShopifyChangesDemo": "Demo: no effect — Shopify is not connected, there are no stock changes from Shopify.",
    "settings.warehouse.externalShopifyChanges": "Stock changes made in Shopify",
    "settings.warehouse.externalShopifyChanges.review": "Show as a difference (owner decides)",
    "settings.warehouse.externalShopifyChanges.apply": "Accept automatically when the difference is unambiguous",
    "settings.warehouse.externalShopifyChangesHelp":
      "«Show as a difference» is recommended. Automatic acceptance works only while warehouse changes are sent to Shopify with the write_inventory permission, and only when nothing else explains the difference (no warehouse changes Shopify did not receive, no failed sends, no orders or returns still syncing, no units in Shopify «damaged/reserved» states).",
    "settings.warehouse.applyWithoutPushWarning":
      "Automatic acceptance will not work while sending warehouse changes to Shopify is off: Shopify does not know about warehouse receipts, defects and adjustments, and accepting its value would cancel them. Every difference goes to owner review.",
    "settings.warehouse.allowNegativeOnHand": "Allow negative on-hand stock when accepting a Shopify value",
    "settings.warehouse.allowNegativeOnHandHelp":
      "Handing a parcel to the carrier always writes the goods off (the parcel has physically left). Other operations never make stock negative.",
    "settings.warehouse.savedWithAlerts": "Saved. Warnings re-evaluated: {opened} opened, {resolved} resolved.",
    "settings.warehouse.error.lowStockThreshold": "A whole number from 0 to 100000.",
    "settings.warehouse.error.productionLeadDays": "A whole number from 1 to 365.",
    "settings.warehouse.error.targetCoverDays": "A whole number from 1 to 730.",
    "settings.warehouse.error.batchRounding": "A whole number from 1 to 10000.",

    "settings.testCarrier.title": "Test carrier",
    "settings.testCarrier.description":
      "Demo only. Simulates carrier failures to verify duplicate-waybill protection. Waybills are test-only — nothing is sent to real carriers.",
    "settings.testCarrier.simulation": "Failure simulation",
    "settings.testCarrier.simulation.none": "No failures",
    "settings.testCarrier.simulation.reject": "Carrier rejects the data",
    "settings.testCarrier.simulation.unavailable": "Carrier unavailable",
    "settings.testCarrier.simulation.fail_after_create": "Failure after the waybill is created",
    "settings.testCarrier.simulation.timeout_before_create": "Timeout before the waybill is created",
    "settings.testCarrier.help.none": "The test waybill is created normally.",
    "settings.testCarrier.help.reject":
      "The carrier rejects the request — no waybill is created. An error appears in “Problems” and the order needs correction.",
    "settings.testCarrier.help.unavailable":
      "The request never reaches the carrier — the waybill is definitely not created. The system records a problem; creation can be safely retried.",
    "settings.testCarrier.help.fail_after_create":
      "The carrier creates the waybill but the response is lost. The system reconciles the shipment by reference, finds the waybill and links it — no duplicate is created.",
    "settings.testCarrier.help.timeout_before_create":
      "No response arrives and the outcome is unknown. The system reconciles by reference, confirms that no waybill exists and marks it as not created — retrying is safe.",
    "settings.testCarrier.scenariosTitle": "What happens in each scenario",
    "settings.testCarrier.activeWarning":
      "Simulation “{simulation}” is on. It applies to every following attempt to create a test waybill until you choose “No failures”.",
    "settings.testCarrier.manualReview":
      "With a real carrier: if the outcome cannot be verified, the shipment goes to manual review and the order's automation is paused.",

    "settings.integrations.title": "Integrations",
    "settings.integrations.description": "Actual connection state — nothing simulated.",
    "settings.integrations.secrets":
      "API keys are never shown in the interface: they are stored only in the server's environment variables.",
    "settings.integrations.status.connected": "Connected",
    "settings.integrations.status.notConnected": "Not connected",
    "settings.integrations.status.notConfigured": "Not configured",
    "settings.integrations.status.default": "Default",
    "settings.integrations.shopify": "Shopify",
    "settings.integrations.shopify.demo": "Not connected — demo mode. Orders are fictional; nothing is sent to Shopify.",
    "settings.integrations.shopify.production": "Embedded app in Shopify Admin. Order, product and stock sync — see the “Shopify sync” page.",
    "settings.integrations.carrier.test":
      "Demo only: creates test waybills in a built-in sandbox. Nothing is sent to real carriers.",
    "settings.integrations.carrier.notConfigured": "Not configured: awaiting official API documentation and keys (stage 3).",
    "settings.integrations.carrier.ready": "Connected.",
    "settings.integrations.carrier.capabilities": "Capabilities: {list}.",
    "settings.integrations.carrier.noCapabilities": "Capabilities: none yet.",
    "settings.integrations.carrier.novaGlobalDemo":
      "Not used in the demo. The live integration follows once official API documentation and keys are received (stage 3).",
    "settings.integrations.carriers.none": "No carriers are registered.",
    "settings.integrations.capability.rates": "rate quotes",
    "settings.integrations.capability.availability": "availability check",
    "settings.integrations.capability.createShipment": "waybill creation",
    "settings.integrations.capability.updateShipment": "waybill updates",
    "settings.integrations.capability.cancelShipment": "waybill cancellation",
    "settings.integrations.capability.documents": "documents",
    "settings.integrations.capability.tracking": "tracking",
    "settings.integrations.capability.returns": "returns",
    "settings.integrations.capability.findByReference": "reconciliation by reference",
    "settings.integrations.assistant.planned": "Planned for stage 7. No key is configured; nothing is sent to AI.",
    "settings.integrations.telegram": "Telegram",

    "settings.personal.title": "Personal settings",
    "settings.personal.body":
      "Change the language and theme in the top bar (on a phone — in the menu, in Shopify Admin — at the bottom of the page). They are stored only in your browser.",

    "settings.demo.title": "Demo data",
    "settings.demo.description": "Returns the demo to its initial state. Real data is not affected.",
    "settings.demo.resetSettings": "The settings on this page will also return to their demo values.",
    "settings.demo.confirm": "Reset",
  },
};

export default messages;
