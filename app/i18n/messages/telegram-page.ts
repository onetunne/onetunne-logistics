/**
 * Етап 8: тексти — сторінки «Telegram» і симулятора (S8-3B). docs/stage8-design.md §16: кожен пакет додає ключі лише у свій модуль.
 * Ключі сторінок: telegramPage.* (звичайний текст для React; HTML тут немає), а також пункт меню nav.telegram.
 * Тексти — для власника-непрограміста: простими словами, з покроковими діями. Значення токена ніде не показується.
 */
import type { MessageModule } from "../types";

const messages: MessageModule = {
  uk: {
    "nav.telegram": "Telegram",

    "telegramPage.title": "Telegram",
    "telegramPage.subtitle": "Бот для телефона: замовлення, накладні, склад, фінанси й сповіщення в Telegram.",
    "telegramPage.demo.title": "Демо: спробуйте бота без Telegram",
    "telegramPage.demo.body":
      "Симулятор чату працює через той самий конвеєр бота (ті самі кнопки, меню й підтвердження); на справжньому Telegram ще не перевірено. Повідомлення лишаються на сторінці, дані вигадані.",
    "telegramPage.demo.open": "Відкрити симулятор чату",
    "telegramPage.error.fields": "Перевірте поля: {fields}.",
    "telegramPage.error.linkNotFound": "Прив'язку не знайдено або її вже змінено. Оновіть сторінку.",

    // Бот (стан і підключення; значення токена — ніколи).
    "telegramPage.bot.title": "Бот",
    "telegramPage.bot.description": "Стан підключення бота Telegram до застосунку.",
    "telegramPage.bot.token": "Токен бота (змінна TELEGRAM_BOT_TOKEN)",
    "telegramPage.bot.tokenSet": "Задано",
    "telegramPage.bot.tokenMissing": "Не задано",
    "telegramPage.bot.connection": "Підключення",
    "telegramPage.bot.connectedBadge": "Підключено",
    "telegramPage.bot.notConnectedBadge": "Не підключено",
    "telegramPage.bot.name": "Ім'я бота",
    "telegramPage.bot.connectedAt": "Коли підключено",
    "telegramPage.bot.webhook": "Адреса вебхука",
    "telegramPage.bot.checkedAt": "Остання перевірка",
    "telegramPage.bot.lastError": "Остання помилка",
    "telegramPage.bot.noTokenTitle": "Токен бота не задано",
    "telegramPage.bot.noTokenOwner":
      "Створіть бота в @BotFather і додайте його токен у Render: сервіс → Environment → змінна TELEGRAM_BOT_TOKEN → «Save and deploy». Покрокова інструкція — файл docs/telegram-bot-setup.md. Ніколи не надсилайте токен у чат чи листом.",
    "telegramPage.bot.noTokenStaff": "Бота ще не налаштовано. Зверніться до власника.",
    "telegramPage.bot.noTokenDemo": "У демо бот працює без токена — у симуляторі чату.",
    "telegramPage.bot.connectHelp": "«Підключити бота» перевірить токен і попросить Telegram надсилати повідомлення бота на адресу {url}.",
    "telegramPage.bot.httpsRequired":
      "Для підключення потрібна адреса HTTPS: перевірте змінну SHOPIFY_APP_URL (https://…onrender.com, без шляху в кінці).",
    "telegramPage.bot.httpsRequiredDemo":
      "Підключити справжнього бота можна лише з адреси HTTPS (наприклад, демо на Render). Тут користуйтеся симулятором чату.",
    "telegramPage.bot.publicUrlUnknownDemo":
      "Адресу демо для вебхука не визначено. На Render її дає змінна RENDER_EXTERNAL_URL (Render задає її сам); адресу із запиту за проксі застосунок не бере — її може підробити відвідувач. Тут користуйтеся симулятором чату.",
    "telegramPage.bot.demoPasswordTitle": "Керування справжнім ботом у демо вимкнено",
    "telegramPage.bot.demoPasswordRequired":
      "Щоб керувати справжнім ботом із демо, задайте DEMO_PASSWORD — інакше будь-хто з доступом до демо зможе перепідключити бота.",
    "telegramPage.bot.demoPasswordSimulator": "Симулятор чату працює й без цього.",
    "telegramPage.bot.connect": "Підключити бота",
    "telegramPage.bot.reconnect": "Підключити ще раз",
    "telegramPage.bot.check": "Перевірити зараз",
    "telegramPage.bot.disconnect": "Відключити",
    "telegramPage.bot.disconnectTitle": "Відключити бота?",
    "telegramPage.bot.disconnectConfirm":
      "Telegram перестане передавати застосунку повідомлення — бот не відповідатиме й не надсилатиме сповіщень, доки ви знову не підключите. Прив'язки збережуться.",
    "telegramPage.bot.disconnectPauseHint":
      "Зупинити все можна й без відключення: «Правила бота» → зніміть «Бот увімкнено». Тоді бот нічого не виконує й не надсилає сповіщень, лише відповідає «Бот вимкнено власником» (не частіше разу на годину).",
    "telegramPage.bot.groupsHint":
      "Рекомендовано заборонити додавати бота в групи: @BotFather → /setjoingroups → ваш бот → Disable. Бот однаково відповідає лише в особистих чатах.",
    "telegramPage.bot.connected": "Бота {bot} підключено.",
    "telegramPage.bot.joinGroupsWarning":
      "Зараз бота можна додавати в групи. Рекомендуємо заборонити: @BotFather → /setjoingroups → ваш бот → Disable.",
    "telegramPage.bot.disconnected": "Бота відключено.",
    "telegramPage.bot.disconnectedNoToken": "Токена немає, тому застосунок лише очистив свій стан; вебхук у Telegram не змінювався.",
    "telegramPage.bot.checkOk": "Перевірено: бот підключено правильно, помилок доставки за останню добу немає.",
    "telegramPage.bot.livePending": "Оновлень у черзі Telegram: {count}.",
    "telegramPage.bot.liveLastError": "Остання помилка доставки: {time} (за Києвом).",

    // Мій Telegram (прив'язка одноразовим кодом).
    "telegramPage.my.title": "Мій Telegram",
    "telegramPage.my.description": "Прив'яжіть свій Telegram, щоб користуватися ботом. Бот приватний: він обслуговує лише прив'язані облікові записи.",
    "telegramPage.my.linkedBadge": "Прив'язано",
    "telegramPage.my.linkedAt": "Прив'язано",
    "telegramPage.my.lastSeen": "Остання активність",
    "telegramPage.my.unlink": "Відв'язати",
    "telegramPage.my.unlinkTitle": "Відв'язати Telegram?",
    "telegramPage.my.unlinkConfirm":
      "Бот перестане відповідати в цьому чаті й надсилати вам сповіщення. Прив'язати знову можна будь-коли новим кодом.",
    "telegramPage.my.unlinked": "Telegram відв'язано.",
    "telegramPage.my.disabledByOwner":
      "Власник вимкнув доступ до бота для вашого облікового запису. Щоб знову користуватися ботом, зверніться до власника.",
    "telegramPage.my.chatBlocked":
      "Сповіщення в Telegram призупинено: {reason}. Відкрийте чат із ботом і надішліть будь-яке повідомлення (або натисніть Start) — сповіщення відновляться самі.",
    "telegramPage.my.chatBlockedReason.bot_blocked": "бота заблоковано в Telegram",
    "telegramPage.my.chatBlockedReason.user_deactivated": "обліковий запис Telegram деактивовано",
    "telegramPage.my.chatBlockedReason.chat_not_found": "Telegram не знаходить цей чат",
    "telegramPage.my.chatBlockedReason.chat_forbidden": "Telegram не дозволяє боту писати в цей чат",
    "telegramPage.my.blocked.unsupported": "Прив'язати Telegram може лише користувач застосунку.",
    "telegramPage.my.blocked.inactive": "Ваш обліковий запис вимкнено — прив'язка недоступна.",
    "telegramPage.my.blocked.staff_not_allowed": "Власник вимкнув бота для працівників.",
    "telegramPage.my.blocked.link_disabled": "Власник вимкнув доступ до бота для вашого облікового запису.",
    "telegramPage.my.blocked.bot_disabled": "Бот зараз вимкнено власником — прив'язка запрацює після ввімкнення.",
    "telegramPage.my.step1": "1. Натисніть «Прив'язати мій Telegram» — з'являться одноразовий код і посилання.",
    "telegramPage.my.step2": "2. Відкрийте посилання на телефоні з Telegram і натисніть Start (Почати).",
    "telegramPage.my.step3": "3. Бот відповість «Telegram прив'язано» — готово. Код діє 10 хвилин і спрацьовує лише один раз.",
    "telegramPage.my.relinkHint": "Новий код прив'яже інший чат Telegram замість поточного.",
    "telegramPage.my.link": "Прив'язати мій Telegram",
    "telegramPage.my.newCode": "Створити новий код",

    "telegramPage.code.created": "Код створено.",
    "telegramPage.code.title": "Код прив'язки",
    "telegramPage.code.label": "Код:",
    "telegramPage.code.expires": "Діє до {time} (за Києвом) і лише один раз. Новий код скасовує попередній.",
    "telegramPage.code.open": "Відкрити бота в Telegram",
    "telegramPage.code.openHelp": "Відкрийте посилання й натисніть Start (Почати) — бот прив'яже ваш Telegram.",
    "telegramPage.code.orSend": "Або знайдіть {bot} у Telegram і надішліть повідомлення:",
    "telegramPage.code.theBot": "бота",
    "telegramPage.code.sendCommand": "Надішліть боту в особистому чаті повідомлення:",
    "telegramPage.code.noBot": "Посилання з'явиться, коли власник підключить бота (картка «Бот» вище).",
    "telegramPage.code.noBotDemo": "У демо надішліть цю команду в симуляторі чату — або просто натисніть там «Прив'язати цей чат».",
    "telegramPage.code.demoSimulator": "Демо: у симуляторі кнопка «Прив'язати цей чат» робить те саме автоматично.",
    "telegramPage.code.once":
      "Нікому не пересилайте код: хто використає його першим, той і прив'яже свій Telegram до вашого облікового запису.",

    // Мої сповіщення.
    "telegramPage.notify.title": "Мої сповіщення",
    "telegramPage.notify.description":
      "Які автоматичні повідомлення бот надсилає саме вам у Telegram. Ті самі перемикачі є в боті: «🔔 Сповіщення».",
    "telegramPage.notify.reportTime": "Час щоденного звіту (за Києвом)",
    "telegramPage.notify.reportTimeHelp": "Формат ГГ:ХХ, наприклад 21:00.",
    "telegramPage.notify.reportTimeInvalid": "Вкажіть час у форматі ГГ:ХХ (від 00:00 до 23:59).",
    "telegramPage.notify.reportDay": "Звіт за",
    "telegramPage.notify.day.today": "сьогодні (день надсилання)",
    "telegramPage.notify.day.yesterday": "вчора (повний попередній день)",
    "telegramPage.notify.noPersonalData":
      "У сповіщеннях немає персональних даних покупців: лише номер замовлення, статус, код країни, коди проблем і кількості.",
    "telegramPage.notify.quietHours":
      "Тихі години: з {from} до {to} за Києвом усі сповіщення приходять без звуку. Вони не затримуються — лише без сигналу.",
    "telegramPage.notify.demoHint":
      "У демо сповіщення з'являються в симуляторі чату (поки сторінка симулятора відкрита, вона оновлюється кожні 3 секунди).",
    "telegramPage.notify.sleepHint":
      "На безкоштовному тарифі Render сервер «засинає» після 15 хвилин без запитів, тож сповіщення й звіт можуть прийти із запізненням — після його пробудження.",
    "telegramPage.notify.saved": "Налаштування сповіщень збережено.",
    "telegramPage.notifyType.new_order": "Нові замовлення",
    "telegramPage.notifyType.address_problem": "Проблеми з адресою або телефоном",
    "telegramPage.notifyType.waybill_error": "Помилки створення накладних",
    "telegramPage.notifyType.delivery_delay": "Затримки доставки",
    "telegramPage.notifyType.parcel_returned": "Повернення посилок",
    "telegramPage.notifyType.low_stock": "Низькі залишки на складі",
    "telegramPage.notifyType.production_ready": "Готовність виробничих партій",
    "telegramPage.notifyType.refund": "Повернення коштів покупцям",
    "telegramPage.notifyType.daily_finance_report": "Щоденний фінансовий звіт",
    "telegramPage.notifyType.system_error": "Критичні помилки й проблеми з API",
    "telegramPage.notifyType.picking_card": "Картки комплектації нових замовлень",
    "telegramPage.notifyType.problem_alert": "Проблемні замовлення (контроль доставки)",
    "telegramPage.notifyType.daily_ops_report": "Щоденний короткий звіт",
    "telegramPage.notifyHelp.new_order": "Номер, країна й кількість товарів нового замовлення.",
    "telegramPage.notifyHelp.address_problem": "Перевірка знайшла в замовленні проблему з адресою чи телефоном.",
    "telegramPage.notifyHelp.waybill_error": "Перевізник відхилив накладну або результат створення невідомий.",
    "telegramPage.notifyHelp.delivery_delay": "Замовлення надто довго чекає накладної, передачі перевізнику чи оновлення відстеження.",
    "telegramPage.notifyHelp.parcel_returned": "Посилка повертається або повернулася до відправника.",
    "telegramPage.notifyHelp.low_stock": "Товар закінчується або закінчився на складі.",
    "telegramPage.notifyHelp.production_ready": "Надходження з виробничої партії на склад.",
    "telegramPage.notifyHelp.refund": "Лише власнику: Shopify зафіксував повернення коштів.",
    "telegramPage.notifyHelp.daily_finance_report": "Лише власнику: оборот і прибуток за день у вибраний час.",
    "telegramPage.notifyHelp.system_error": "Лише власнику: фонове завдання не вдалося виконати або перевізник недоступний.",
    "telegramPage.notifyHelp.picking_card":
      "Нове оплачене замовлення до збору: фото й перелік товарів, комплектація, коробка й кнопка «Взяти в роботу». Замінює «Нові замовлення», якщо їх не ввімкнено окремо.",
    "telegramPage.notifyHelp.problem_alert": "Лише власнику: одне зведення нових і погіршених проблем доставки й комплектації.",
    "telegramPage.notifyHelp.daily_ops_report": "Лише власнику: щодня в час фінансового звіту — кількості замовлень, накладних і проблем, без сум.",

    // Правила бота (власник).
    "telegramPage.policy.title": "Правила бота",
    "telegramPage.policy.description": "Лише власник. Діють одразу для всіх прив'язаних облікових записів.",
    "telegramPage.policy.enabled": "Бот увімкнено",
    "telegramPage.policy.enabledHelp":
      "Вимкнений бот нічого не виконує й не надсилає сповіщень: прив'язаним чатам він лише відповідає «Бот вимкнено власником» (не частіше разу на годину).",
    "telegramPage.policy.reinstallHint":
      "Якщо застосунок видалити з Shopify, бот вимкнеться сам. Після повторного встановлення ввімкніть його тут: «Бот увімкнено» → «Зберегти».",
    "telegramPage.policy.personalData": "Персональні дані покупців у боті",
    "telegramPage.policy.pd.on_request": "Лише на явний запит",
    "telegramPage.policy.pd.off": "Вимкнено (приховувати)",
    "telegramPage.policy.pdHelp.on_request":
      "«Лише на явний запит»: ім'я, адресу, телефон і документи з ними (етикетки, інвойси, митні) бот показує тільки після натискання кнопки в особистому чаті — із забороною пересилання й збереження та з кнопкою «Приховати».",
    "telegramPage.policy.pdHelp.off":
      "«Вимкнено»: дані доставки замасковано (наприклад, «Поштовий індекс: 10•••»), документів із персональними даними бот не надсилає — лише підказку, де відкрити їх у застосунку.",
    "telegramPage.policy.pdNotifications": "У сповіщеннях персональних даних немає ніколи — за будь-якого вибору.",
    "telegramPage.policy.allowStaff": "Працівники можуть користуватися ботом",
    "telegramPage.policy.allowStaffHelp":
      "Вимкнення діє одразу: працівники не зможуть прив'язати Telegram, а вже прив'язаних бот перестане обслуговувати. Власника це не стосується.",
    "telegramPage.policy.saved": "Правила бота збережено.",

    // Прив'язані облікові записи (власник).
    "telegramPage.links.title": "Прив'язані облікові записи",
    "telegramPage.links.description": "Хто користується ботом. Лише власник.",
    "telegramPage.links.role": "Роль",
    "telegramPage.links.you": "ви",
    "telegramPage.links.label": "Ім'я в Telegram",
    "telegramPage.links.linkedAt": "Прив'язано",
    "telegramPage.links.lastSeen": "Остання активність",
    "telegramPage.links.status": "Стан",
    "telegramPage.links.statusActive": "Активна",
    "telegramPage.links.statusDisabled": "Вимкнена власником",
    "telegramPage.links.statusBlocked": "Сповіщення не доходять",
    "telegramPage.links.disable": "Вимкнути",
    "telegramPage.links.disableTitle": "Вимкнути доступ до бота?",
    "telegramPage.links.disableConfirm":
      "Бот перестане обслуговувати цей обліковий запис, а користувач не зможе прив'язати Telegram знову, доки ви не ввімкнете доступ.",
    "telegramPage.links.enable": "Увімкнути",
    "telegramPage.links.empty": "Ще ніхто не прив'язав Telegram.",
    "telegramPage.links.staffHint":
      "Повністю вимкнути працівника (у застосунку й у боті) можна в розділі «Працівники»: бот одразу перестає його обслуговувати.",
    "telegramPage.links.blockedHint":
      "«Сповіщення не доходять» — користувач заблокував бота або чат Telegram недоступний. Бот не надсилає йому сповіщень, доки він сам не напише боту (будь-яке повідомлення або Start) — тоді все відновиться автоматично.",
    "telegramPage.links.offboardingWarning":
      "Видалення працівника в Shopify не вимикає його Telegram: вимкніть прив'язку тут або зніміть «Доступ увімкнено» в розділі «Працівники».",
    "telegramPage.links.ownDisableRefused":
      "Власний доступ до бота вимкнути не можна. Щоб від'єднати свій Telegram, натисніть «Відв'язати» в картці «Мій Telegram».",
    "telegramPage.links.disabledDone": "Доступ до бота вимкнено.",
    "telegramPage.links.enabledDone": "Доступ до бота ввімкнено.",

    // Що вміє бот.
    "telegramPage.about.title": "Що вміє бот",
    "telegramPage.about.what":
      "Замовлення (нові, без накладної, проблемні, пошук за номером), накладні й документи PDF, відстеження, склад і виробництво, фінанси (лише власнику) та сповіщення. Кожну зміну бот виконує лише після підтвердження кнопкою, а права перевіряє сервер — так само, як у застосунку.",
    "telegramPage.about.notConnected":
      "Голосові команди й довільні запити до зовнішньої ШІ-моделі лише підготовлено — їх НЕ підключено. Текстові команди бот розбирає звичайною логікою програми, без платного ШІ.",
    "telegramPage.about.privacy.on_request": "Персональні дані покупців: лише на явний запит в особистому чаті, із забороною пересилання.",
    "telegramPage.about.privacy.off": "Персональні дані покупців у боті приховано (вимкнено власником).",
    "telegramPage.about.guideTitle": "Як підключити бота (коротко)",
    "telegramPage.about.guide1":
      "1. У Telegram відкрийте @BotFather → /newbot → назва бота → ім'я користувача, що закінчується на «bot». BotFather надішле токен.",
    "telegramPage.about.guide2":
      "2. Render → ваш сервіс → Environment → Add variable: TELEGRAM_BOT_TOKEN = токен → «Save and deploy». Токен — лише там, ніколи в чаті чи листі.",
    "telegramPage.about.guide3": "3. Тут натисніть «Підключити бота», потім «Прив'язати мій Telegram» і відкрийте посилання.",
    "telegramPage.about.guide4":
      "4. Якщо токен потрапив до сторонніх: @BotFather → /token → новий токен → оновіть змінну в Render → «Підключити ще раз».",
    "telegramPage.about.guideFile": "Повна інструкція з поясненнями — файл docs/telegram-bot-setup.md у репозиторії.",
    "telegramPage.about.staffPage": "Відкрити «Працівники»",

    // Посилання з «Налаштування» → «Інтеграції».
    "telegramPage.settingsLink.text":
      "Бот, прив'язка Telegram і сповіщення — на сторінці «Telegram» (власник підключає бота й задає правила; кожен користувач прив'язує свій Telegram).",
    "telegramPage.settingsLink.open": "Відкрити «Telegram»",

    // Симулятор (лише демо).
    "telegramPage.sim.title": "Симулятор Telegram",
    "telegramPage.sim.subtitle": "Демо: той самий бот, що в Telegram, — без Telegram. Дані вигадані.",
    "telegramPage.sim.back": "До сторінки «Telegram»",
    "telegramPage.sim.demoNote":
      "Ви в ролі «{role}». Кожна роль має свій чат: щоб побачити бота очима іншої ролі, перемкніть роль угорі сторінки.",
    "telegramPage.sim.botDisabled":
      "Бот вимкнено власником (сторінка «Telegram» → «Правила бота»): він лише відповідає «Бот вимкнено власником» (не частіше разу на годину).",
    "telegramPage.sim.staffNotAllowed": "Власник вимкнув бота для працівників — бот не обслуговуватиме цей чат.",
    "telegramPage.sim.link": "Прив'язати цей чат",
    "telegramPage.sim.clear": "Очистити чат",
    "telegramPage.sim.chatLabel": "Чат із ботом",
    "telegramPage.sim.botDemo": "бот · демо",
    "telegramPage.sim.messagesLabel": "Повідомлення",
    "telegramPage.sim.truncated":
      "Показано {count, plural, one {останні # повідомлення} few {останні # повідомлення} many {останні # повідомлень} other {останні # повідомлення}}. «Очистити чат» прибирає старі.",
    "telegramPage.sim.empty": "Чат порожній. Натисніть «Прив'язати цей чат» — бот відповість, як на посилання з кодом у Telegram.",
    "telegramPage.sim.keyboardLabel": "Клавіатура бота",
    "telegramPage.sim.inputPlaceholder": "Повідомлення",
    "telegramPage.sim.inputLabel": "Повідомлення боту",
    "telegramPage.sim.send": "Надіслати",
    "telegramPage.sim.voice": "🎤 Голосове повідомлення (демо)",
    "telegramPage.sim.howTitle": "Як працює симулятор",
    "telegramPage.sim.how1":
      "Це той самий конвеєр бота, що й для Telegram: ті самі розділи, права, підтвердження й журнал. Повідомлення лишаються в демо-базі. На справжньому Telegram бота ще не перевірено.",
    "telegramPage.sim.how2":
      "Кнопки під повідомленнями — як кнопки в Telegram; клавіатура внизу — як постійне меню бота; у полі можна писати номер замовлення, команди (/help, /menu, /start КОД) і фрази.",
    "telegramPage.sim.how3": "Сповіщення, масові операції й документи з'являються самі: сторінка оновлюється кожні 3 секунди.",
    "telegramPage.sim.how4":
      "Документи (PDF) завантажуються кнопкою «Завантажити». Позначка «🔒» означає: у Telegram таке повідомлення чи файл не можна переслати чи зберегти (тут дані вигадані).",
    "telegramPage.sim.how5": "Голосові команди не підключено: бот відповість, що їх ще немає.",
    "telegramPage.sim.linkState.self": "Чат прив'язано до вас",
    "telegramPage.sim.linkState.none": "Чат не прив'язано",
    "telegramPage.sim.linkState.other": "Чат прив'язано до іншого користувача",
    "telegramPage.sim.linkState.disabled": "Доступ вимкнено власником",
    "telegramPage.sim.pressed": "🔘 Натиснуто «{label}»",
    "telegramPage.sim.pressedUnknown": "🔘 Натиснуто кнопку",
    "telegramPage.sim.voiceSent": "🎤 Голосове повідомлення ({seconds} с)",
    "telegramPage.sim.unsupportedSent": "📎 Повідомлення без тексту",
    "telegramPage.sim.toast": "💬 {text}",
    "telegramPage.sim.alert": "⚠️ {text}",
    "telegramPage.sim.deleted": "🙈 Повідомлення приховано",
    "telegramPage.sim.sizeKb": "{size} КБ",
    "telegramPage.sim.sizeMb": "{size} МБ",
    "telegramPage.sim.protected": "🔒 Без пересилання й збереження",
    "telegramPage.sim.download": "⬇️ Завантажити",
    "telegramPage.sim.tooLarge": "Файл більший за 2 МБ — симулятор його не зберігає (у Telegram бот надішле його як документ).",
    "telegramPage.sim.edited": "змінено",
    "telegramPage.sim.error.empty": "Напишіть повідомлення.",
    "telegramPage.sim.error.tooLong": "Задовге повідомлення (не більше {max} символів).",
    "telegramPage.sim.error.badButton": "Кнопка недійсна. Оновіть сторінку.",
    "telegramPage.sim.error.noFile": "Файл не знайдено або він недоступний у симуляторі.",
    "telegramPage.sim.error.botDisabled": "Бот вимкнено власником — прив'язка зараз не спрацює.",
  },
  en: {
    "nav.telegram": "Telegram",

    "telegramPage.title": "Telegram",
    "telegramPage.subtitle": "Phone bot: orders, waybills, stock, finance and notifications in Telegram.",
    "telegramPage.demo.title": "Demo: try the bot without Telegram",
    "telegramPage.demo.body":
      "The chat simulator runs through the same bot pipeline (same buttons, menu and confirmations); not yet verified on real Telegram. The messages stay on the page and the data is fictional.",
    "telegramPage.demo.open": "Open the chat simulator",
    "telegramPage.error.fields": "Check the fields: {fields}.",
    "telegramPage.error.linkNotFound": "The link was not found or has already changed. Refresh the page.",

    "telegramPage.bot.title": "Bot",
    "telegramPage.bot.description": "Connection of the Telegram bot to the app.",
    "telegramPage.bot.token": "Bot token (TELEGRAM_BOT_TOKEN variable)",
    "telegramPage.bot.tokenSet": "Set",
    "telegramPage.bot.tokenMissing": "Not set",
    "telegramPage.bot.connection": "Connection",
    "telegramPage.bot.connectedBadge": "Connected",
    "telegramPage.bot.notConnectedBadge": "Not connected",
    "telegramPage.bot.name": "Bot username",
    "telegramPage.bot.connectedAt": "Connected at",
    "telegramPage.bot.webhook": "Webhook address",
    "telegramPage.bot.checkedAt": "Last check",
    "telegramPage.bot.lastError": "Last error",
    "telegramPage.bot.noTokenTitle": "The bot token is not set",
    "telegramPage.bot.noTokenOwner":
      "Create the bot in @BotFather and add its token in Render: service → Environment → TELEGRAM_BOT_TOKEN variable → “Save and deploy”. Step-by-step guide: docs/telegram-bot-setup.md. Never send the token in a chat or by email.",
    "telegramPage.bot.noTokenStaff": "The bot is not set up yet. Please contact the owner.",
    "telegramPage.bot.noTokenDemo": "In the demo the bot works without a token — in the chat simulator.",
    "telegramPage.bot.connectHelp": "“Connect the bot” checks the token and asks Telegram to send the bot's messages to {url}.",
    "telegramPage.bot.httpsRequired": "Connecting requires an HTTPS address: check the SHOPIFY_APP_URL variable (https://…onrender.com, no trailing path).",
    "telegramPage.bot.httpsRequiredDemo":
      "A real bot can only be connected from an HTTPS address (for example, the demo on Render). Here, use the chat simulator.",
    "telegramPage.bot.publicUrlUnknownDemo":
      "The demo's webhook address is unknown. On Render it comes from the RENDER_EXTERNAL_URL variable (Render sets it automatically); behind a proxy the app does not use the address from the request — a visitor could forge it. Here, use the chat simulator.",
    "telegramPage.bot.demoPasswordTitle": "Managing the real bot is turned off in this demo",
    "telegramPage.bot.demoPasswordRequired":
      "To manage the real bot from the demo, set DEMO_PASSWORD — otherwise anyone with access to the demo could reconnect the bot.",
    "telegramPage.bot.demoPasswordSimulator": "The chat simulator works without it.",
    "telegramPage.bot.connect": "Connect the bot",
    "telegramPage.bot.reconnect": "Connect again",
    "telegramPage.bot.check": "Check now",
    "telegramPage.bot.disconnect": "Disconnect",
    "telegramPage.bot.disconnectTitle": "Disconnect the bot?",
    "telegramPage.bot.disconnectConfirm":
      "Telegram will stop passing messages to the app — the bot will not answer or send notifications until you connect it again. Links are kept.",
    "telegramPage.bot.disconnectPauseHint":
      "You can also stop everything without disconnecting: “Bot rules” → clear “The bot is on”. The bot then does nothing and sends no notifications; it only answers “The bot is turned off by the owner” (at most once an hour).",
    "telegramPage.bot.groupsHint":
      "Recommended: forbid adding the bot to groups — @BotFather → /setjoingroups → your bot → Disable. The bot answers only in private chats anyway.",
    "telegramPage.bot.connected": "The bot {bot} is connected.",
    "telegramPage.bot.joinGroupsWarning":
      "The bot can currently be added to groups. We recommend turning this off: @BotFather → /setjoingroups → your bot → Disable.",
    "telegramPage.bot.disconnected": "The bot is disconnected.",
    "telegramPage.bot.disconnectedNoToken": "There is no token, so the app only cleared its own state; the webhook in Telegram was not changed.",
    "telegramPage.bot.checkOk": "Checked: the bot is connected correctly, no delivery errors in the last day.",
    "telegramPage.bot.livePending": "Updates waiting in Telegram: {count}.",
    "telegramPage.bot.liveLastError": "Last delivery error: {time} (Kyiv time).",

    "telegramPage.my.title": "My Telegram",
    "telegramPage.my.description": "Link your Telegram to use the bot. The bot is private: it serves linked accounts only.",
    "telegramPage.my.linkedBadge": "Linked",
    "telegramPage.my.linkedAt": "Linked at",
    "telegramPage.my.lastSeen": "Last activity",
    "telegramPage.my.unlink": "Unlink",
    "telegramPage.my.unlinkTitle": "Unlink Telegram?",
    "telegramPage.my.unlinkConfirm":
      "The bot will stop answering in that chat and stop sending you notifications. You can link again at any time with a new code.",
    "telegramPage.my.unlinked": "Telegram is unlinked.",
    "telegramPage.my.disabledByOwner": "The owner has turned off bot access for your account. Contact the owner to use the bot again.",
    "telegramPage.my.chatBlocked":
      "Telegram notifications are paused: {reason}. Open the chat with the bot and send any message (or press Start) — notifications resume on their own.",
    "telegramPage.my.chatBlockedReason.bot_blocked": "the bot is blocked in Telegram",
    "telegramPage.my.chatBlockedReason.user_deactivated": "the Telegram account is deactivated",
    "telegramPage.my.chatBlockedReason.chat_not_found": "Telegram cannot find this chat",
    "telegramPage.my.chatBlockedReason.chat_forbidden": "Telegram does not let the bot write to this chat",
    "telegramPage.my.blocked.unsupported": "Only an app user can link Telegram.",
    "telegramPage.my.blocked.inactive": "Your account is deactivated — linking is not available.",
    "telegramPage.my.blocked.staff_not_allowed": "The owner has turned the bot off for staff.",
    "telegramPage.my.blocked.link_disabled": "The owner has turned off bot access for your account.",
    "telegramPage.my.blocked.bot_disabled": "The bot is turned off by the owner — linking will work once it is turned on.",
    "telegramPage.my.step1": "1. Press “Link my Telegram” — a one-time code and a link appear.",
    "telegramPage.my.step2": "2. Open the link on a phone with Telegram and press Start.",
    "telegramPage.my.step3": "3. The bot replies “Telegram is linked” — done. The code is valid for 10 minutes and works only once.",
    "telegramPage.my.relinkHint": "A new code links another Telegram chat instead of the current one.",
    "telegramPage.my.link": "Link my Telegram",
    "telegramPage.my.newCode": "Create a new code",

    "telegramPage.code.created": "Code created.",
    "telegramPage.code.title": "Linking code",
    "telegramPage.code.label": "Code:",
    "telegramPage.code.expires": "Valid until {time} (Kyiv time) and only once. A new code cancels the previous one.",
    "telegramPage.code.open": "Open the bot in Telegram",
    "telegramPage.code.openHelp": "Open the link and press Start — the bot will link your Telegram.",
    "telegramPage.code.orSend": "Or find {bot} in Telegram and send the message:",
    "telegramPage.code.theBot": "the bot",
    "telegramPage.code.sendCommand": "Send the bot this message in a private chat:",
    "telegramPage.code.noBot": "The link appears once the owner connects the bot (the “Bot” card above).",
    "telegramPage.code.noBotDemo": "In the demo, send this command in the chat simulator — or just press “Link this chat” there.",
    "telegramPage.code.demoSimulator": "Demo: in the simulator, “Link this chat” does the same automatically.",
    "telegramPage.code.once": "Do not forward the code to anyone: whoever uses it first links their Telegram to your account.",

    "telegramPage.notify.title": "My notifications",
    "telegramPage.notify.description":
      "Which automatic messages the bot sends to you in Telegram. The same switches are in the bot: “🔔 Notifications”.",
    "telegramPage.notify.reportTime": "Daily report time (Kyiv time)",
    "telegramPage.notify.reportTimeHelp": "Format HH:MM, for example 21:00.",
    "telegramPage.notify.reportTimeInvalid": "Enter the time as HH:MM (00:00 to 23:59).",
    "telegramPage.notify.reportDay": "Report for",
    "telegramPage.notify.day.today": "today (the sending day)",
    "telegramPage.notify.day.yesterday": "yesterday (the full previous day)",
    "telegramPage.notify.noPersonalData":
      "Notifications contain no customer personal data: only the order number, status, country code, problem codes and quantities.",
    "telegramPage.notify.quietHours":
      "Quiet hours: from {from} to {to} Kyiv time all notifications arrive silently. They are not delayed — only the sound is off.",
    "telegramPage.notify.demoHint": "In the demo, notifications appear in the chat simulator (while its page is open it refreshes every 3 seconds).",
    "telegramPage.notify.sleepHint":
      "On Render's free plan the server “sleeps” after 15 minutes without requests, so notifications and the report may arrive late — after it wakes up.",
    "telegramPage.notify.saved": "Notification settings saved.",
    "telegramPage.notifyType.new_order": "New orders",
    "telegramPage.notifyType.address_problem": "Address or phone problems",
    "telegramPage.notifyType.waybill_error": "Waybill creation errors",
    "telegramPage.notifyType.delivery_delay": "Delivery delays",
    "telegramPage.notifyType.parcel_returned": "Returned parcels",
    "telegramPage.notifyType.low_stock": "Low stock",
    "telegramPage.notifyType.production_ready": "Production batches ready",
    "telegramPage.notifyType.refund": "Customer refunds",
    "telegramPage.notifyType.daily_finance_report": "Daily finance report",
    "telegramPage.notifyType.system_error": "Critical errors and API problems",
    "telegramPage.notifyType.picking_card": "Picking cards for new orders",
    "telegramPage.notifyType.problem_alert": "Problem orders (delivery control)",
    "telegramPage.notifyType.daily_ops_report": "Daily short report",
    "telegramPage.notifyHelp.new_order": "Number, country and item count of a new order.",
    "telegramPage.notifyHelp.address_problem": "The check found an address or phone problem in an order.",
    "telegramPage.notifyHelp.waybill_error": "The carrier rejected a waybill or the creation result is unknown.",
    "telegramPage.notifyHelp.delivery_delay": "An order waits too long for a waybill, the handover or a tracking update.",
    "telegramPage.notifyHelp.parcel_returned": "A parcel is returning or has returned to the sender.",
    "telegramPage.notifyHelp.low_stock": "An item is running low or out of stock.",
    "telegramPage.notifyHelp.production_ready": "A production batch receipt arrived at the warehouse.",
    "telegramPage.notifyHelp.refund": "Owner only: Shopify recorded a refund.",
    "telegramPage.notifyHelp.daily_finance_report": "Owner only: turnover and profit for the day at the chosen time.",
    "telegramPage.notifyHelp.system_error": "Owner only: a background job failed or the carrier is unavailable.",
    "telegramPage.notifyHelp.picking_card":
      "A new paid order to pick: item photos and list, kit, box and a “Take” button. Replaces “New orders” unless you turn those on separately.",
    "telegramPage.notifyHelp.problem_alert": "Owner only: one summary of new and worsened delivery and picking problems.",
    "telegramPage.notifyHelp.daily_ops_report": "Owner only: daily at the finance report time — counts of orders, waybills and problems, no amounts.",

    "telegramPage.policy.title": "Bot rules",
    "telegramPage.policy.description": "Owner only. Applies at once to all linked accounts.",
    "telegramPage.policy.enabled": "The bot is on",
    "telegramPage.policy.enabledHelp":
      "A turned-off bot does nothing and sends no notifications: it only answers linked chats with “The bot is turned off by the owner” (at most once an hour).",
    "telegramPage.policy.reinstallHint":
      "If the app is uninstalled from Shopify, the bot turns itself off. After reinstalling, turn it back on here: “The bot is on” → “Save”.",
    "telegramPage.policy.personalData": "Customer personal data in the bot",
    "telegramPage.policy.pd.on_request": "Only on explicit request",
    "telegramPage.policy.pd.off": "Off (hide)",
    "telegramPage.policy.pdHelp.on_request":
      "“Only on explicit request”: the name, address, phone and documents containing them (labels, invoices, customs) are shown only after pressing a button in a private chat — with forwarding and saving disabled, and a “Hide” button.",
    "telegramPage.policy.pdHelp.off":
      "“Off”: delivery data is masked (for example, “Postcode: 10•••”); the bot sends no documents containing personal data — only a hint where to open them in the app.",
    "telegramPage.policy.pdNotifications": "Notifications never contain personal data — whichever option you choose.",
    "telegramPage.policy.allowStaff": "Staff can use the bot",
    "telegramPage.policy.allowStaffHelp":
      "Turning this off takes effect at once: staff cannot link Telegram, and already linked staff are no longer served. The owner is not affected.",
    "telegramPage.policy.saved": "Bot rules saved.",

    "telegramPage.links.title": "Linked accounts",
    "telegramPage.links.description": "Who uses the bot. Owner only.",
    "telegramPage.links.role": "Role",
    "telegramPage.links.you": "you",
    "telegramPage.links.label": "Telegram name",
    "telegramPage.links.linkedAt": "Linked at",
    "telegramPage.links.lastSeen": "Last activity",
    "telegramPage.links.status": "Status",
    "telegramPage.links.statusActive": "Active",
    "telegramPage.links.statusDisabled": "Turned off by the owner",
    "telegramPage.links.statusBlocked": "Notifications not delivered",
    "telegramPage.links.disable": "Turn off",
    "telegramPage.links.disableTitle": "Turn off bot access?",
    "telegramPage.links.disableConfirm": "The bot will stop serving this account, and the user cannot link Telegram again until you turn access back on.",
    "telegramPage.links.enable": "Turn on",
    "telegramPage.links.empty": "Nobody has linked Telegram yet.",
    "telegramPage.links.staffHint":
      "To deactivate a staff member completely (in the app and in the bot), use the “Staff” section: the bot stops serving them at once.",
    "telegramPage.links.blockedHint":
      "“Notifications not delivered” — the user blocked the bot or the Telegram chat is unavailable. The bot sends them no notifications until they write to the bot themselves (any message or Start) — then everything resumes automatically.",
    "telegramPage.links.offboardingWarning":
      "Removing a staff member in Shopify does not turn off their Telegram: turn off the link here or clear “Access enabled” in the “Staff” section.",
    "telegramPage.links.ownDisableRefused":
      "You cannot turn off your own bot access. To disconnect your Telegram, press “Unlink” in the “My Telegram” card.",
    "telegramPage.links.disabledDone": "Bot access is turned off.",
    "telegramPage.links.enabledDone": "Bot access is turned on.",

    "telegramPage.about.title": "What the bot can do",
    "telegramPage.about.what":
      "Orders (new, without a waybill, with problems, search by number), waybills and PDF documents, tracking, warehouse and production, finance (owner only) and notifications. The bot makes any change only after a confirmation button, and the server checks permissions — exactly as in the app.",
    "telegramPage.about.notConnected":
      "Voice commands and free-form requests to an external AI model are only prepared — NOT connected. The bot understands text commands with ordinary program logic, without paid AI.",
    "telegramPage.about.privacy.on_request": "Customer personal data: only on explicit request in a private chat, with forwarding disabled.",
    "telegramPage.about.privacy.off": "Customer personal data is hidden in the bot (turned off by the owner).",
    "telegramPage.about.guideTitle": "How to connect the bot (short)",
    "telegramPage.about.guide1": "1. In Telegram, open @BotFather → /newbot → bot name → a username ending in “bot”. BotFather sends the token.",
    "telegramPage.about.guide2":
      "2. Render → your service → Environment → Add variable: TELEGRAM_BOT_TOKEN = the token → “Save and deploy”. The token goes only there — never in a chat or an email.",
    "telegramPage.about.guide3": "3. Here, press “Connect the bot”, then “Link my Telegram” and open the link.",
    "telegramPage.about.guide4":
      "4. If the token leaks: @BotFather → /token → new token → update the variable in Render → “Connect again”.",
    "telegramPage.about.guideFile": "Full guide with explanations: docs/telegram-bot-setup.md in the repository.",
    "telegramPage.about.staffPage": "Open “Staff”",

    "telegramPage.settingsLink.text":
      "The bot, Telegram linking and notifications are on the “Telegram” page (the owner connects the bot and sets the rules; every user links their own Telegram).",
    "telegramPage.settingsLink.open": "Open “Telegram”",

    "telegramPage.sim.title": "Telegram simulator",
    "telegramPage.sim.subtitle": "Demo: the same bot as in Telegram — without Telegram. The data is fictional.",
    "telegramPage.sim.back": "Back to “Telegram”",
    "telegramPage.sim.demoNote": "You are in the “{role}” role. Each role has its own chat: switch the role at the top of the page to see the bot as the other role.",
    "telegramPage.sim.botDisabled":
      "The bot is turned off by the owner (“Telegram” page → “Bot rules”): it only answers “The bot is turned off by the owner” (at most once an hour).",
    "telegramPage.sim.staffNotAllowed": "The owner has turned the bot off for staff — the bot will not serve this chat.",
    "telegramPage.sim.link": "Link this chat",
    "telegramPage.sim.clear": "Clear chat",
    "telegramPage.sim.chatLabel": "Chat with the bot",
    "telegramPage.sim.botDemo": "bot · demo",
    "telegramPage.sim.messagesLabel": "Messages",
    "telegramPage.sim.truncated": "Showing the last {count, plural, one {# message} other {# messages}}. “Clear chat” removes old ones.",
    "telegramPage.sim.empty": "The chat is empty. Press “Link this chat” — the bot answers as it does to a link with a code in Telegram.",
    "telegramPage.sim.keyboardLabel": "Bot keyboard",
    "telegramPage.sim.inputPlaceholder": "Message",
    "telegramPage.sim.inputLabel": "Message to the bot",
    "telegramPage.sim.send": "Send",
    "telegramPage.sim.voice": "🎤 Voice message (demo)",
    "telegramPage.sim.howTitle": "How the simulator works",
    "telegramPage.sim.how1":
      "This is the same bot pipeline as for Telegram: the same sections, permissions, confirmations and log. The messages stay in the demo database. The bot is not yet verified on real Telegram.",
    "telegramPage.sim.how2":
      "Buttons under messages work like Telegram buttons; the keyboard at the bottom is the bot's persistent menu; in the field you can type an order number, commands (/help, /menu, /start CODE) and phrases.",
    "telegramPage.sim.how3": "Notifications, bulk operations and documents appear by themselves: the page refreshes every 3 seconds.",
    "telegramPage.sim.how4":
      "Documents (PDF) download with the “Download” button. The “🔒” mark means that in Telegram such a message or file cannot be forwarded or saved (the data here is fictional).",
    "telegramPage.sim.how5": "Voice commands are not connected: the bot replies that they are not available yet.",
    "telegramPage.sim.linkState.self": "Chat linked to you",
    "telegramPage.sim.linkState.none": "Chat not linked",
    "telegramPage.sim.linkState.other": "Chat linked to another user",
    "telegramPage.sim.linkState.disabled": "Access turned off by the owner",
    "telegramPage.sim.pressed": "🔘 Pressed “{label}”",
    "telegramPage.sim.pressedUnknown": "🔘 A button was pressed",
    "telegramPage.sim.voiceSent": "🎤 Voice message ({seconds} s)",
    "telegramPage.sim.unsupportedSent": "📎 A message without text",
    "telegramPage.sim.toast": "💬 {text}",
    "telegramPage.sim.alert": "⚠️ {text}",
    "telegramPage.sim.deleted": "🙈 Message hidden",
    "telegramPage.sim.sizeKb": "{size} KB",
    "telegramPage.sim.sizeMb": "{size} MB",
    "telegramPage.sim.protected": "🔒 No forwarding or saving",
    "telegramPage.sim.download": "⬇️ Download",
    "telegramPage.sim.tooLarge": "The file is larger than 2 MB — the simulator does not keep it (in Telegram the bot sends it as a document).",
    "telegramPage.sim.edited": "edited",
    "telegramPage.sim.error.empty": "Type a message.",
    "telegramPage.sim.error.tooLong": "The message is too long (at most {max} characters).",
    "telegramPage.sim.error.badButton": "The button is not valid. Refresh the page.",
    "telegramPage.sim.error.noFile": "The file was not found or is not available in the simulator.",
    "telegramPage.sim.error.botDisabled": "The bot is turned off by the owner — linking will not work now.",
  },
};

export default messages;
