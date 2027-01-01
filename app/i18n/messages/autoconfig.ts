import type { MessageModule } from "../types";

/**
 * Автоматичне заповнення налаштувань (modules/autoconfig, картка components/autoconfig-card.tsx у «Готовність до запуску»):
 * `autoconfig.rule.<id>.title`, `autoconfig.rule.<id>.<стан>[.<reason>]`; якщо тексту стану для правила немає —
 * спільний `autoconfig.state.<стан>.text`. Додатки до тексту — `autoconfig.rule.<id>.note.<назва>`.
 */
const messages: MessageModule = {
  uk: {
    "autoconfig.title": "Заповнено автоматично",
    "autoconfig.intro":
      "Застосунок сам заповнює те, для чого є надійне джерело, раз на добу й після кожного оновлення. HS-коди, номери договорів, вагу, розміри й тару він не вигадує — їх вносите ви.",
    "autoconfig.checkedAt": "Остання перевірка: {date}",
    "autoconfig.never": "Перша перевірка запуститься за кілька хвилин після старту сервера.",
    "autoconfig.demo": "У демо зовнішніх джерел немає — тут нічого не заповнюється автоматично.",
    "autoconfig.run": "Перевірити ще раз",
    "autoconfig.requested": "Перевірку запущено. Оновіть сторінку за 1–2 хвилини.",
    "autoconfig.alreadyRequested": "Перевірка вже в черзі. Оновіть сторінку за 1–2 хвилини.",
    "autoconfig.changes": "Останні зміни ({count})",

    "autoconfig.state.applied": "Заповнено",
    "autoconfig.state.done": "Готово",
    "autoconfig.state.owner": "Змінили ви",
    "autoconfig.state.waiting": "Чекаємо на дані",
    "autoconfig.state.failed": "Повторимо",
    "autoconfig.state.never": "Ще не перевіряли",
    "autoconfig.state.applied.text": "Щойно заповнено.",
    "autoconfig.state.done.text": "Усе вже заповнено.",
    "autoconfig.state.owner.text": "Ви змінили це значення — застосунок його не чіпає.",
    "autoconfig.state.waiting.text": "Даних ще немає — перевіримо знову.",
    "autoconfig.state.failed.text": "Цього разу не вдалося — спробуємо знову самі.",
    "autoconfig.state.never.text": "Буде перевірено після наступного запуску.",

    "autoconfig.rule.ownerAnswers.title": "Ваші відповіді",
    "autoconfig.rule.ownerAnswers.applied":
      "Записано: ви — виробник, HS-коди (США — 9503009900, решта країн — 8714999000), адреса доставки як адреса реєстрації покупця, коробки, вага й митні дані Mystery Box. Змін у налаштуваннях: {filled}, варіантів товарів: {variants}.",
    "autoconfig.rule.ownerAnswers.done": "Усі ваші відповіді вже записано.",

    "autoconfig.rule.trackingLink.title": "Посилання відстеження",
    "autoconfig.rule.trackingLink.applied": "Вказано сторінку відстеження novaposhta.ua — її отримає Shopify разом із трек-номером.",
    "autoconfig.rule.trackingLink.done": "Посилання вказано.",
    "autoconfig.rule.trackingLink.owner": "Ви очистили посилання — застосунок його не повертає.",

    "autoconfig.rule.currencyRates.title": "Курси валют НБУ",
    "autoconfig.rule.currencyRates.applied": "Увімкнено: курси Національного банку оновлюються самі, а дати від першого замовлення дозавантажуються.",
    "autoconfig.rule.currencyRates.done": "Курси Національного банку оновлюються самі. Найновіший — на {date}.",
    "autoconfig.rule.currencyRates.waiting": "Увімкнено, але Національний банк ще не відповів — спробуємо знову самі.",
    "autoconfig.rule.currencyRates.waiting.stale": "Увімкнено, але найновіший курс — на {date}: Національний банк зараз не відповідає, пробуємо далі самі.",
    "autoconfig.rule.currencyRates.owner": "Ви вимкнули курси НБУ — застосунок їх не вмикає.",

    "autoconfig.rule.countryRules.title": "Правила країн",
    "autoconfig.rule.countryRules.applied":
      "Перевірено правил: {countries}. Замовлень, які чекали на правило країни й перевірені повторно: {orders}.",
    "autoconfig.rule.countryRules.done": "Правила країн актуальні.",

    "autoconfig.rule.boxRules.title": "Коробка для замовлення",
    "autoconfig.rule.boxRules.applied": "Коробки обрано за вашими прийнятими накладними Nova Post. Заповнено правил: {filled}.",
    "autoconfig.rule.boxRules.done": "Для звичайних замовлень коробка обирається сама.",
    "autoconfig.rule.boxRules.waiting": "Немає коробки 44×14×7 см, у якій їздив WHEELIE BAR, — оберіть коробки в налаштуваннях складу.",
    "autoconfig.rule.boxRules.owner": "Ви очистили правило — коробку для WHEELIE BAR обирайте вручну.",

    "autoconfig.rule.wheelieBarMaterial.title": "Матеріал і опис WHEELIE BAR",
    "autoconfig.rule.wheelieBarMaterial.applied":
      "«Steel» записано для {filled, plural, one {# варіанта} few {# варіантів} many {# варіантів} other {# варіантів}} WHEELIE BAR.",
    "autoconfig.rule.wheelieBarMaterial.done": "У всіх сталевих WHEELIE BAR матеріал уже вказано.",
    "autoconfig.rule.wheelieBarMaterial.waiting": "Товари із Shopify ще не завантажено.",
    "autoconfig.rule.wheelieBarMaterial.note.described": "Митний опис (назва товару, як у ваших прийнятих накладних) записано для варіантів: {described}.",
    "autoconfig.rule.wheelieBarMaterial.note.ask": "Назва містить WHEELIE BAR, але це може бути аксесуар — вирішіть самі: {ask}.",
    "autoconfig.rule.wheelieBarMaterial.note.others": "Інших товарів без матеріалу: {others}.",

    "autoconfig.rule.novaPostCabinet.title": "Дані з ваших накладних Nova Post",
    "autoconfig.rule.novaPostCabinet.applied": "Звірено накладних: {waybills}. Доповнено товарів: {products}.",
    "autoconfig.rule.novaPostCabinet.done": "Звірено накладних: {waybills}. Заповнювати більше нічого.",
    "autoconfig.rule.novaPostCabinet.note.sender": "Назву відправника взято з прийнятих накладних (юридична назва).",
    "autoconfig.rule.novaPostCabinet.waiting.not_configured": "Ключ API Nova Post не підключено.",
    "autoconfig.rule.novaPostCabinet.waiting.fetch_failed": "Nova Post зараз не відповідає — перевіримо знову самі.",

    "autoconfig.rule.customsPayer.title": "Хто платить мито й податки",
    "autoconfig.rule.customsPayer.applied": "За довідником Nova Post ви можете платити мито: країн — {senderPays}. Лише одержувач: {recipientPays}.",
    "autoconfig.rule.customsPayer.done": "За довідником Nova Post ви можете платити мито: країн — {senderPays}. Лише одержувач: {recipientPays}.",
    "autoconfig.rule.customsPayer.note.unknown": "Без відповіді Nova Post: {unknown}.",
    "autoconfig.rule.customsPayer.waiting": "Nova Post ще не відповіла, для яких країн мито може платити відправник.",
    "autoconfig.rule.customsPayer.waiting.partial":
      "Перевірено ще не всі країни. Ви можете платити мито: країн — {senderPays}. Лише одержувач: {recipientPays}. Решту перевіримо за годину.",
    "autoconfig.rule.customsPayer.waiting.not_configured": "Ключ API Nova Post не підключено.",

    "autoconfig.rule.shopifyCatalog.title": "Дані товарів у Shopify",
    "autoconfig.rule.shopifyCatalog.applied": "Перевірено Shopify: знайдено й підключено джерела даних. Заповнених полів товарів: {fields}.",
    "autoconfig.rule.shopifyCatalog.done": "Перевірено Shopify. Заповнених полів товарів: {fields}.",
    "autoconfig.rule.shopifyCatalog.waiting": "Магазин Shopify ще не підключено.",
    "autoconfig.rule.shopifyCatalog.note.dimensions": "Габарити товарів беруться з полів Shopify.",
    "autoconfig.rule.shopifyCatalog.note.location": "У магазині кілька локацій — оберіть склад на сторінці «Склад → Shopify».",
  },
  en: {
    "autoconfig.title": "Filled in automatically",
    "autoconfig.intro":
      "The app fills in everything that has a reliable source, once a day and after every update. It never invents HS codes, contract numbers, weights, sizes or box weights — you enter those.",
    "autoconfig.checkedAt": "Last check: {date}",
    "autoconfig.never": "The first check starts a few minutes after the server starts.",
    "autoconfig.demo": "The demo has no external sources, so nothing is filled in automatically here.",
    "autoconfig.run": "Check again",
    "autoconfig.requested": "The check has started. Refresh the page in 1–2 minutes.",
    "autoconfig.alreadyRequested": "A check is already queued. Refresh the page in 1–2 minutes.",
    "autoconfig.changes": "Latest changes ({count})",

    "autoconfig.state.applied": "Filled in",
    "autoconfig.state.done": "Ready",
    "autoconfig.state.owner": "Changed by you",
    "autoconfig.state.waiting": "Waiting for data",
    "autoconfig.state.failed": "Will retry",
    "autoconfig.state.never": "Not checked yet",
    "autoconfig.state.applied.text": "Just filled in.",
    "autoconfig.state.done.text": "Everything is already filled in.",
    "autoconfig.state.owner.text": "You changed this value, so the app leaves it alone.",
    "autoconfig.state.waiting.text": "No data yet — we will check again.",
    "autoconfig.state.failed.text": "It did not work this time; the app will try again by itself.",
    "autoconfig.state.never.text": "It will be checked on the next run.",

    "autoconfig.rule.ownerAnswers.title": "Your answers",
    "autoconfig.rule.ownerAnswers.applied":
      "Saved: you are the manufacturer, HS codes (US — 9503009900, other countries — 8714999000), the delivery address as the buyer's registered address, Mystery Box boxes, weights and customs data. Settings changed: {filled}, product variants: {variants}.",
    "autoconfig.rule.ownerAnswers.done": "All your answers are already saved.",

    "autoconfig.rule.trackingLink.title": "Tracking link",
    "autoconfig.rule.trackingLink.applied": "The novaposhta.ua tracking page is set; Shopify receives it together with the tracking number.",
    "autoconfig.rule.trackingLink.done": "The link is set.",
    "autoconfig.rule.trackingLink.owner": "You cleared the link, so the app does not restore it.",

    "autoconfig.rule.currencyRates.title": "National Bank of Ukraine rates",
    "autoconfig.rule.currencyRates.applied": "Switched on: the bank's rates update by themselves, and dates since the first order are being loaded.",
    "autoconfig.rule.currencyRates.done": "The National Bank rates update by themselves. The newest one is for {date}.",
    "autoconfig.rule.currencyRates.waiting": "Switched on, but the National Bank has not answered yet — the app will try again by itself.",
    "autoconfig.rule.currencyRates.waiting.stale": "Switched on, but the newest rate is for {date}: the National Bank is not answering now, the app keeps trying.",
    "autoconfig.rule.currencyRates.owner": "You switched the National Bank rates off, so the app does not switch them on.",

    "autoconfig.rule.countryRules.title": "Country rules",
    "autoconfig.rule.countryRules.applied": "Rules checked: {countries}. Orders that were waiting for a country rule and were checked again: {orders}.",
    "autoconfig.rule.countryRules.done": "The country rules are up to date.",

    "autoconfig.rule.boxRules.title": "Box for the order",
    "autoconfig.rule.boxRules.applied": "Boxes chosen from your accepted Nova Post waybills. Rules filled in: {filled}.",
    "autoconfig.rule.boxRules.done": "The box for ordinary orders is chosen automatically.",
    "autoconfig.rule.boxRules.waiting": "There is no 44×14×7 cm box that carried the WHEELIE BAR — choose the boxes in the warehouse settings.",
    "autoconfig.rule.boxRules.owner": "You cleared the rule — choose the box for the WHEELIE BAR by hand.",

    "autoconfig.rule.wheelieBarMaterial.title": "WHEELIE BAR material and description",
    "autoconfig.rule.wheelieBarMaterial.applied": "“Steel” saved for {filled, plural, one {# WHEELIE BAR variant} other {# WHEELIE BAR variants}}.",
    "autoconfig.rule.wheelieBarMaterial.done": "All steel WHEELIE BARs already have a material.",
    "autoconfig.rule.wheelieBarMaterial.waiting": "Products from Shopify are not loaded yet.",
    "autoconfig.rule.wheelieBarMaterial.note.described": "Customs description (the product name, as in your accepted waybills) saved for variants: {described}.",
    "autoconfig.rule.wheelieBarMaterial.note.ask": "The name contains WHEELIE BAR, but it may be an accessory — please decide: {ask}.",
    "autoconfig.rule.wheelieBarMaterial.note.others": "Other products without a material: {others}.",

    "autoconfig.rule.novaPostCabinet.title": "Data from your Nova Post waybills",
    "autoconfig.rule.novaPostCabinet.applied": "Waybills compared: {waybills}. Products completed: {products}.",
    "autoconfig.rule.novaPostCabinet.done": "Waybills compared: {waybills}. Nothing else to fill in.",
    "autoconfig.rule.novaPostCabinet.note.sender": "The sender name was taken from accepted waybills (legal name).",
    "autoconfig.rule.novaPostCabinet.waiting.not_configured": "The Nova Post API key is not connected.",
    "autoconfig.rule.novaPostCabinet.waiting.fetch_failed": "Nova Post is not answering right now; the app will check again by itself.",

    "autoconfig.rule.customsPayer.title": "Who pays duties and taxes",
    "autoconfig.rule.customsPayer.applied": "According to the Nova Post directory you can pay the duties for {senderPays} countries. Recipient only: {recipientPays}.",
    "autoconfig.rule.customsPayer.done": "According to the Nova Post directory you can pay the duties for {senderPays} countries. Recipient only: {recipientPays}.",
    "autoconfig.rule.customsPayer.note.unknown": "No answer from Nova Post for: {unknown}.",
    "autoconfig.rule.customsPayer.waiting": "Nova Post has not answered yet for which countries the sender can pay the duties.",
    "autoconfig.rule.customsPayer.waiting.partial":
      "Not all countries are checked yet. You can pay the duties for {senderPays} countries. Recipient only: {recipientPays}. The rest will be checked in an hour.",
    "autoconfig.rule.customsPayer.waiting.not_configured": "The Nova Post API key is not connected.",

    "autoconfig.rule.shopifyCatalog.title": "Product data in Shopify",
    "autoconfig.rule.shopifyCatalog.applied": "Shopify checked: data sources found and connected. Product fields with values: {fields}.",
    "autoconfig.rule.shopifyCatalog.done": "Shopify checked. Product fields with values: {fields}.",
    "autoconfig.rule.shopifyCatalog.waiting": "The Shopify store is not connected yet.",
    "autoconfig.rule.shopifyCatalog.note.dimensions": "Product dimensions are read from Shopify fields.",
    "autoconfig.rule.shopifyCatalog.note.location": "The store has several locations — choose the warehouse on the page “Warehouse → Shopify”.",
  },
};

export default messages;
