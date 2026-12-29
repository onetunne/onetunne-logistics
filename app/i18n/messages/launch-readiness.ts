import type { MessageModule } from "../types";

/**
 * «Налаштування → Готовність до запуску» (modules/launch-readiness/readiness.server.ts): заголовки пунктів
 * `readiness.<group>.<item>.title`, тексти станів `readiness.<group>.<item>.<state>[.<reason>]` і додаткові речення
 * `readiness.<group>.<item>.note.<note>` (READINESS_REASONS, READINESS_NOTES). Стан «na» має один спільний текст
 * (`readiness.state.na.text`). Читає людина, яка не програмує: коротко й без тривоги там, де все гаразд.
 */
const messages: MessageModule = {
  uk: {
    "readiness.title": "Готовність до запуску",
    "readiness.intro": "Тут лише те, що без вас не вирішити. Решту застосунок заповнює сам — із Shopify, Nova Post і офіційних довідників.",
    "readiness.summary.todo": "Потрібна ваша відповідь: {count}",
    "readiness.summary.api": "Чекаємо на Nova Post: {count}",
    "readiness.summary.later": "Останній крок: {count}",
    "readiness.summary.optional": "За бажанням: {count}",
    "readiness.summary.done": "Готово: {count}",
    "readiness.checkedAt": "Перевірено: {date}",
    "readiness.open": "Відкрити",
    "readiness.more": "та ще {count}",
    "readiness.section.decision": "Потрібна ваша відповідь",
    "readiness.section.decision.none": "Готово: зараз від вас нічого не потрібно.",
    "readiness.section.waiting": "Чекаємо на Nova Post",
    "readiness.section.waiting.text": "Від вас нічого не потрібно: застосунок перевіряє це сам.",
    "readiness.section.last": "Останній крок",
    "readiness.section.optional": "За бажанням: {count}",
    "readiness.section.optional.text": "Запуску це не заважає.",
    "readiness.section.done": "Уже готово: {count}",
    "readiness.state.info": "Довідка",
    "readiness.state.na.text": "У демо немає пунктів про магазин Shopify і Nova Post: вони підключаються лише в робочій версії.",
    "readiness.dashboard.title": "Готовність до запуску",
    "readiness.dashboard.body": "Потрібна ваша відповідь: {todo}.",
    "readiness.dashboard.link": "Відповісти",

    "readiness.answer.manufacturer": "Так, виробник — ми",
    "readiness.answer.manufacturer.saved": "Записано: товари виробляєте ви. Змінити можна в «Дані відправника» → «Митні документи».",
    "readiness.answer.manufacturer.already": "Ви вже підтвердили це раніше.",
    "readiness.answer.registrationAddress": "Дозволити",
    "readiness.answer.registrationAddress.saved":
      "Записано: адреса доставки передаватиметься і як адреса реєстрації. Змінити можна в «Дані відправника» → «Митні документи».",
    "readiness.answer.registrationAddress.already": "Ви вже дозволили це раніше.",
    "readiness.evidence.producers":
      "У ваших прийнятих накладних виробником указано: {producers}. Усього {lines, plural, one {# позиція} few {# позиції} many {# позицій} other {# позиції}}.",
    "readiness.evidence.registration":
      "Nova Post уже приймала ваші накладні до цих країн: {countries}. Яку адресу реєстрації в них указано, кабінет не показує.",

    "readiness.group.shopify": "Магазин Shopify",
    "readiness.group.sender": "Відправник",
    "readiness.group.carrier": "Nova Post",
    "readiness.group.customs": "Митниця",
    "readiness.group.products": "Товари",
    "readiness.group.packaging": "Пакування",
    "readiness.group.warehouse": "Склад",
    "readiness.group.telegram": "Telegram",
    "readiness.group.operations": "Робота й безпека",

    "readiness.shopify.store.title": "Підключений магазин",
    "readiness.shopify.store.ok": "Дані належать магазину {shop}.",
    "readiness.shopify.store.todo": "Потрібен перехід на магазин {shop}: «Магазин Shopify» → «Перейти на {shop}».",
    "readiness.shopify.access.title": "Доступ застосунку до магазину",
    "readiness.shopify.access.ok": "Є — фонова робота йде без вас.",
    "readiness.shopify.access.todo": "Доступу немає: відкрийте застосунок в адмінці Shopify (Налаштування → Застосунки).",
    "readiness.shopify.scopes.title": "Дозволи Shopify",
    "readiness.shopify.scopes.ok": "Надано: замовлення (і старі), товари, залишки, трек-номери.",
    "readiness.shopify.scopes.todo": "Бракує дозволів: {scopes}. Відкрийте застосунок в адмінці Shopify і прийміть оновлення дозволів.",
    "readiness.shopify.webhooks.title": "Сповіщення від Shopify (webhooks)",
    "readiness.shopify.webhooks.ok": "Працюють. Останнє сповіщення: {at}.",
    "readiness.shopify.webhooks.todo": "Підписки потрібно оновити: «Синхронізація Shopify» → «Оновити підписки». Останнє сповіщення: {at}.",
    "readiness.shopify.sync.title": "Синхронізація з Shopify",
    "readiness.shopify.sync.ok": "Без збоїв. Товари оновлено: {at}.",
    "readiness.shopify.sync.todo": "Збоїв синхронізації за {days} дн.: {count}. Відкрийте «Синхронізація Shopify» і повторіть.",
    "readiness.shopify.customerData.title": "Адреси покупців",
    "readiness.shopify.customerData.ok": "Надходять: {withAddress} з {count} замовлень за {days} дн.",
    "readiness.shopify.customerData.todo":
      "За {days} дн. — {count, plural, one {# замовлення} few {# замовлення} many {# замовлень} other {# замовлення}} і жодної адреси доставки: Shopify не передає дані покупців. Перевірте доступ до захищених даних клієнтів у Dev Dashboard.",
    "readiness.shopify.customerData.info": "За {days} дн. замовлень замало для перевірки ({count}).",
    "readiness.shopify.trackingPush.title": "Трек-номер у Shopify",
    "readiness.shopify.trackingPush.ok": "Після фактичної передачі посилки перевізнику трек-номер з'являється в Shopify.",
    "readiness.shopify.trackingPush.todo": "Увімкнено, але бракує дозволу {scopes}. Відкрийте застосунок в адмінці Shopify і прийміть оновлення дозволів.",
    "readiness.shopify.trackingPush.info": "Вимкнено в налаштуваннях. Увімкнути: «Nova Poshta та перевізники» → «Відстеження та Shopify».",

    "readiness.sender.fields.title": "Дані відправника",
    "readiness.sender.fields.ok": "Усе потрібне для накладної заповнено.",
    "readiness.sender.fields.todo": "Не заповнено: {fields}. Без цього Nova Post не прийме накладну.",
    "readiness.sender.division.title": "Відділення, куди здаєте посилки",
    "readiness.sender.division.ok": "Відділення {number}.",
    "readiness.sender.division.todo": "Виберіть його з переліку Nova Post: «Дані відправника» → «Відділення відправлення Nova Post».",
    "readiness.sender.division.api": "Перелік відділень Nova Post відкриється, щойно запрацює ключ.",

    "readiness.carrier.apiKey.title": "Ключ API Nova Post",
    "readiness.carrier.apiKey.ok": "Ключ додано на сервері.",
    "readiness.carrier.apiKey.todo": "Додайте ключ у Render → Environment: NOVA_POSHTA_API_KEY (у чат ключ не надсилайте).",
    "readiness.carrier.connection.title": "Підключення до Nova Post",
    "readiness.carrier.connection.ok": "Працює: Nova Post відповіла {at}.",
    "readiness.carrier.connection.todo.refused":
      "Nova Post не прийняла ключ ({at}). Перевірте в кабінеті Nova Post, чи він діє і чи той самий записаний у Render (NOVA_POSHTA_API_KEY).",
    "readiness.carrier.connection.api.unknown":
      "Свіжої відповіді від Nova Post ще немає. Застосунок пробує щодня; перевірити зараз: «Nova Poshta та перевізники» → «Перевірити підключення». Накладні при цьому не створюються.",
    "readiness.carrier.connection.api.failed":
      "Остання перевірка не вдалася ({at}). Застосунок пробує щодня; перевірити зараз: «Nova Poshta та перевізники» → «Перевірити підключення». Якщо не вдається кілька днів поспіль, перевірте в кабінеті Nova Post, чи діє ключ.",
    "readiness.carrier.payer.title": "Хто оплачує доставку",
    "readiness.carrier.payer.ok": "{payer}.",
    "readiness.carrier.payer.todo.sender":
      "Платите ви, але номер договору Nova Post не вказано. Без нього Nova Post оформить оплату готівкою, а не за договором. Упишіть номер свого договору: «Nova Poshta та перевізники».",
    "readiness.carrier.payer.todo.third":
      "Платить третя особа, але номер її договору Nova Post не вказано. Упишіть його: «Nova Poshta та перевізники».",
    "readiness.carrier.payer.note.otherPayer": "За останньою звіркою в {otherPayer} із {considered} накладних кабінету платник інший.",
    "readiness.carrier.tracking.title": "Відстеження посилок",
    "readiness.carrier.tracking.ok":
      "Працює: Nova Post показує, де посилки ({at}: знайдено {found} з {requested}). Застосунок перевіряє кожні {minutes} хв.",
    "readiness.carrier.tracking.todo":
      "Вимкнено. Без нього «Передано перевізнику», списання товару й трек-номер у Shopify самі не з'являться. Увімкнути: «Nova Poshta та перевізники» → «Відстеження та Shopify».",
    "readiness.carrier.tracking.api.never": "Увімкнено, але Nova Post ще нічого не відповіла про ваші посилки.",
    "readiness.carrier.tracking.api.not_found":
      "Увімкнено, але Nova Post не знайшла жодної з {requested} накладних ({at}). Застосунок щодня пробує всі способи. Поки що «Передано перевізнику» позначайте кнопкою на сторінці замовлення.",
    "readiness.carrier.tracking.info":
      "Nova Post показує лише стан документа, а не рух посилки ({at}: знайдено {found} з {requested}). «Передано перевізнику» позначайте кнопкою на сторінці замовлення.",
    "readiness.carrier.duplicates.title": "Захист від другої накладної",
    "readiness.carrier.duplicates.ok":
      "Перед кожною накладною застосунок перевіряє, чи немає вже іншої для цього замовлення — у Shopify і в кабінеті Nova Post. Кабінет прочитано {at}.",
    "readiness.carrier.duplicates.api.unmatched":
      "Кабінет прочитано {at}, але із замовленнями зіставлено лише {matched} з {waybills} накладних. Перш ніж створювати накладну, перевірте в кабінеті, чи її ще немає.",
    "readiness.carrier.duplicates.api.never": "Накладні з кабінету Nova Post ще не прочитано. Застосунок читає їх щодня й перед кожною накладною.",
    "readiness.carrier.duplicates.api.stale":
      "Накладні з кабінету Nova Post востаннє прочитано {at}. Застосунок пробує щодня й перед кожною накладною.",
    "readiness.carrier.shipments.title": "Створення справжніх накладних",
    "readiness.carrier.shipments.ok": "Увімкнено.",
    "readiness.carrier.shipments.later":
      "Поки вимкнено: вмикається останнім і лише з вашого дозволу. Спершу вимкніть автоматичне створення накладних у застосунку «Nova Poshta Shipping», інакше на одне замовлення буде дві накладні. Потім у Render → Environment: NOVA_POST_SHIPMENTS_ENABLED=true.",

    "readiness.customs.terms.title": "Хто сплачує мито",
    "readiness.customs.terms.info.dap": "Покупець — так задано у ваших налаштуваннях (DAP).",
    "readiness.customs.terms.info.ddp": "Ви — усюди, де Nova Post дозволяє платити відправнику (DDP).",
    "readiness.customs.terms.info.pending":
      "Ви — усюди, де Nova Post дозволяє платити відправнику (DDP). Переліку таких країн Nova Post ще не дала; застосунок питає щодня.",
    "readiness.customs.terms.note.sender": "Платите ви ({senderCount}): {sender}.",
    "readiness.customs.terms.note.recipient": "Може платити лише покупець ({recipientCount}): {recipient}.",
    "readiness.customs.terms.note.unknown": "Nova Post не підтвердила ({unknownCount}): {unknown}. Там мито може сплатити покупець.",
    "readiness.customs.terms.note.limit": "Якщо посилка дорожча за межу Nova Post для країни, мито сплачує покупець.",
    "readiness.customs.terms.note.invoice": "Тип інвойсу: {invoiceType}. Мета експорту: {exportReason}.",
    "readiness.customs.manufacturer.title": "Ви самі виробляєте свої товари?",
    "readiness.customs.manufacturer.ok": "Так, ви це підтвердили. Для митниці ЄС застосунок передає ваш артикул (SKU), а де його немає — номер варіанта в Shopify.",
    "readiness.customs.manufacturer.todo":
      "Для посилок до ЄС Nova Post вимагає номер товару від виробника (замовлень до ЄС за {days} дн.: {count}). Якщо виробник — ви, застосунок передаватиме ваш артикул (SKU), а де його немає — номер варіанта в Shopify. Без відповіді накладні до ЄС не створюються.",
    "readiness.customs.manufacturer.note.risk": "Ризик: якщо якийсь товар виробляє хтось інший, митниця отримає про нього неправильні дані.",
    "readiness.customs.manufacturer.info": "Поки не важливо: замовлень до ЄС за {days} дн. не було.",
    "readiness.customs.registrationAddress.title": "Адреса реєстрації покупця",
    "readiness.customs.registrationAddress.ok": "Ви дозволили передавати адресу доставки і як адресу реєстрації.",
    "readiness.customs.registrationAddress.todo":
      "Для цих країн Nova Post вимагає адресу реєстрації покупця: {countries} (замовлень за {days} дн.: {count}). Shopify знає лише адресу доставки. Дозволити передавати її? Без дозволу накладні туди не створюються.",
    "readiness.customs.registrationAddress.note.risk":
      "Ризик: якщо покупець зареєстрований за іншою адресою, митниця може затримати посилку. Сумніваєтеся — спершу спитайте менеджера Nova Post.",
    "readiness.customs.registrationAddress.info": "Поки не важливо: замовлень до цих країн за {days} дн. не було ({countries}).",
    "readiness.customs.hsBroker.title": "Звірка HS-кодів WHEELIE BAR з митним брокером",
    "readiness.customs.hsBroker.ok": "Ви позначили, що брокер звірив коди. Якщо змінити код, звірка знадобиться знову.",
    "readiness.customs.hsBroker.later":
      "Перед увімкненням автоматичного створення накладних звірте коди з митним брокером Nova Post і поставте позначку в «Налаштування → Дані відправника». Вручну накладні можна створювати й раніше.",
    "readiness.customs.hsBroker.info": "Коди за країною не задано: код береться з товару.",
    "readiness.customs.countries.title": "Країни ваших замовлень",
    "readiness.customs.countries.ok":
      "За {days} дн. — {count, plural, one {# країна} few {# країни} many {# країн} other {# країни}}: {countries}. Правила є для всіх.",
    "readiness.customs.countries.todo":
      "Немає правила для: {blocked}. Такі замовлення потрапляють у «Проблеми», доки ви не додасте країну на сторінці «Правила країн».",
    "readiness.customs.countries.info.none": "За {days} дн. замовлень не було.",
    "readiness.customs.countries.info.disabled": "Доставку вимкнено: {disabled}. Змінити можна на сторінці «Правила країн».",
    "readiness.customs.countries.note.disabled": "Доставку вимкнено: {disabled}.",

    "readiness.products.customs.title": "Дані товарів для митниці",
    "readiness.products.customs.ok": "Заповнено в усіх варіантів ({total}).",
    "readiness.products.customs.todo": "Без них накладна не створюється. Не вистачає в {count} із {total} варіантів: {lacking}.",
    "readiness.products.customs.optional":
      "Не вистачає лише ваги: у {count} із {total} варіантів. Вона потрібна тільки для замовлень із кількома різними товарами; посилку з одним товаром досить зважити.",
    "readiness.products.customs.info.none": "Активних товарів ще немає.",
    "readiness.products.customs.info.auto": "Матеріал «Steel» для WHEELIE BAR застосунок скоро запише сам (варіантів: {auto}). Решту заповнено.",
    "readiness.products.customs.note.auto": "Матеріал «Steel» для WHEELIE BAR застосунок скоро запише сам (варіантів: {auto}).",
    "readiness.products.customs.note.weight": "Вага не обов'язкова, якщо в замовленні один товар і ви зважуєте посилку.",
    "readiness.products.hsLength.title": "Довжина HS-кодів",
    "readiness.products.hsLength.ok": "Підходить Nova Post (HS-код є в {withHs} із {total} варіантів).",
    "readiness.products.hsLength.todo.length":
      "Nova Post приймає HS-код лише з 8–10 цифр. Виправте код у {count, plural, one {# варіанта} few {# варіантів} many {# варіантів} other {# варіанта}} на сторінці «Товари».",
    "readiness.products.hsLength.todo.ten":
      "Для посилок до цих країн потрібні всі 10 цифр HS-коду: {countries} (замовлень за {days} дн.: {orders}). Коротший код у {ten, plural, one {# варіанта} few {# варіантів} many {# варіантів} other {# варіанта}}. Для решти країн вистачає 8 цифр.",
    "readiness.products.hsLength.note.ten":
      "Для цих країн потрібні всі 10 цифр: {countries}; коротший код у {ten, plural, one {# варіанта} few {# варіантів} many {# варіантів} other {# варіанта}}.",
    "readiness.products.dimensions.title": "Розміри товарів",
    "readiness.products.dimensions.ok": "Є в усіх варіантів ({total}) — застосунок сам підбирає коробку.",
    "readiness.products.dimensions.optional": "Немає в {count} із {total} варіантів. Для таких замовлень коробку вибираєте під час пакування.",

    "readiness.packaging.boxes.title": "Коробки",
    "readiness.packaging.boxes.ok": "Активних коробок: {total}, у всіх є розміри й вага.",
    "readiness.packaging.boxes.todo": "Немає жодної коробки з внутрішніми розмірами. Додайте хоча б одну: її розміри йдуть у накладну.",
    "readiness.packaging.boxes.optional.tare":
      "Коробок: {total}. Вагу порожньої коробки не вказано для {noTare}. Це не заважає: зважуйте запаковану посилку, і застосунок візьме її вагу.",
    "readiness.packaging.boxes.optional.size": "Внутрішні розміри є в {complete} із {total} коробок. Решту застосунок сам не пропонує.",

    "readiness.warehouse.inventory.title": "Облік складу",
    "readiness.warehouse.inventory.ok": "Ведеться: {opened, plural, one {# позиція} few {# позиції} many {# позицій} other {# позиції}}.",
    "readiness.warehouse.inventory.optional.closed":
      "Накладні створюються й без нього, але товар тоді не резервується й не списується. Відкрийте облік на сторінці «Склад», коли будете готові вказати фактичні залишки (позицій: {count}).",
    "readiness.warehouse.inventory.optional.partial":
      "Ведеться: {opened}. Ще не ведеться: {count} — разом із чернетками й архівними товарами. Відкрити їх можна на сторінці «Склад».",

    "readiness.telegram.bot.title": "Telegram-бот",
    "readiness.telegram.bot.ok": "Бот {bot} підключено.",
    "readiness.telegram.bot.todo.disabled": "Бот вимкнено на сторінці «Telegram».",
    "readiness.telegram.bot.todo.no_token": "Додайте TELEGRAM_BOT_TOKEN у Render → Environment і натисніть «Підключити бота» на сторінці «Telegram».",
    "readiness.telegram.bot.todo.not_connected": "Токен є, але бот не підключено: «Telegram» → «Підключити бота».",
    "readiness.telegram.owner.title": "Ваш Telegram",
    "readiness.telegram.owner.ok": "Прив'язано — сповіщення про проблеми приходять вам.",
    "readiness.telegram.owner.todo": "Не прив'язано: «Telegram» → «Прив'язати мій Telegram».",
    "readiness.telegram.staff.title": "Telegram працівників",
    "readiness.telegram.staff.ok": "Прив'язано працівників: {count}.",
    "readiness.telegram.staff.optional": "Працівники ({staff}) ще не прив'язали Telegram. Поки що картки комплектації отримуєте лише ви.",
    "readiness.telegram.staff.info": "Працівників не додано — це за бажанням.",

    "readiness.operations.automation.title": "Режим роботи",
    "readiness.operations.automation.info": "{mode}.",
    "readiness.operations.automation.note.paused": "Автоматизацію призупинено.",
    "readiness.operations.monitoring.title": "Контроль доставки",
    "readiness.operations.monitoring.ok":
      "Увімкнено. Попередить, якщо замовлення без накладної {noWaybill} год, не відправлене {notHandedOver} год, на митниці {customs} дн. або без руху {stale} дн.",
    "readiness.operations.monitoring.optional": "Вимкнено, тож про затримки посилок застосунок не попереджає. Увімкнути можна на вкладці «Сповіщення».",
    "readiness.operations.backup.title": "Копія бази",
    "readiness.operations.backup.ok": "Остання копія: {at}.",
    "readiness.operations.backup.optional.never": "Коли захочете, її можна завантажити: «Імпорт і копія».",
    "readiness.operations.backup.optional.stale": "Остання копія: {at}. Коли захочете, завантажте нову: «Імпорт і копія».",
  },
  en: {
    "readiness.title": "Launch readiness",
    "readiness.intro": "Only what cannot be decided without you. The app fills in the rest itself — from Shopify, Nova Post and official directories.",
    "readiness.summary.todo": "Your answer is needed: {count}",
    "readiness.summary.api": "Waiting for Nova Post: {count}",
    "readiness.summary.later": "Last step: {count}",
    "readiness.summary.optional": "Optional: {count}",
    "readiness.summary.done": "Done: {count}",
    "readiness.checkedAt": "Checked: {date}",
    "readiness.open": "Open",
    "readiness.more": "and {count} more",
    "readiness.section.decision": "Your answer is needed",
    "readiness.section.decision.none": "Done: nothing is needed from you right now.",
    "readiness.section.waiting": "Waiting for Nova Post",
    "readiness.section.waiting.text": "Nothing is needed from you: the app checks this itself.",
    "readiness.section.last": "Last step",
    "readiness.section.optional": "Optional: {count}",
    "readiness.section.optional.text": "This does not hold up the launch.",
    "readiness.section.done": "Already done: {count}",
    "readiness.state.info": "Info",
    "readiness.state.na.text": "The demo has no items about the Shopify store and Nova Post: they are connected only in the live app.",
    "readiness.dashboard.title": "Launch readiness",
    "readiness.dashboard.body": "Your answer is needed: {todo}.",
    "readiness.dashboard.link": "Answer",

    "readiness.answer.manufacturer": "Yes, we make them",
    "readiness.answer.manufacturer.saved": "Saved: you make the products yourself. You can change it in “Sender details” → “Customs documents”.",
    "readiness.answer.manufacturer.already": "You have already confirmed this.",
    "readiness.answer.registrationAddress": "Allow",
    "readiness.answer.registrationAddress.saved":
      "Saved: the delivery address will also be sent as the registered address. You can change it in “Sender details” → “Customs documents”.",
    "readiness.answer.registrationAddress.already": "You have already allowed this.",
    "readiness.evidence.producers": "Your accepted waybills name this manufacturer: {producers}. {lines, plural, one {# line} other {# lines}} in total.",
    "readiness.evidence.registration":
      "Nova Post has already accepted your waybills to these countries: {countries}. The account does not show which registered address they carry.",

    "readiness.group.shopify": "Shopify store",
    "readiness.group.sender": "Sender",
    "readiness.group.carrier": "Nova Post",
    "readiness.group.customs": "Customs",
    "readiness.group.products": "Products",
    "readiness.group.packaging": "Packing",
    "readiness.group.warehouse": "Warehouse",
    "readiness.group.telegram": "Telegram",
    "readiness.group.operations": "Operations and safety",

    "readiness.shopify.store.title": "Connected store",
    "readiness.shopify.store.ok": "The data belongs to the store {shop}.",
    "readiness.shopify.store.todo": "Switch to the store {shop}: “Shopify store” → “Switch to {shop}”.",
    "readiness.shopify.access.title": "App access to the store",
    "readiness.shopify.access.ok": "In place — background work runs without you.",
    "readiness.shopify.access.todo": "No access: open the app in the Shopify admin (Settings → Apps).",
    "readiness.shopify.scopes.title": "Shopify permissions",
    "readiness.shopify.scopes.ok": "Granted: orders (including old ones), products, inventory, tracking numbers.",
    "readiness.shopify.scopes.todo": "Missing permissions: {scopes}. Open the app in the Shopify admin and accept the permission update.",
    "readiness.shopify.webhooks.title": "Notifications from Shopify (webhooks)",
    "readiness.shopify.webhooks.ok": "They work. Last notification: {at}.",
    "readiness.shopify.webhooks.todo": "Subscriptions need an update: “Shopify sync” → “Update subscriptions”. Last notification: {at}.",
    "readiness.shopify.sync.title": "Sync with Shopify",
    "readiness.shopify.sync.ok": "No failures. Products updated: {at}.",
    "readiness.shopify.sync.todo": "Sync failures in {days} days: {count}. Open “Shopify sync” and retry.",
    "readiness.shopify.customerData.title": "Customer addresses",
    "readiness.shopify.customerData.ok": "They arrive: {withAddress} of {count} orders in {days} days.",
    "readiness.shopify.customerData.todo":
      "{count, plural, one {# order} other {# orders}} in {days} days and not one delivery address: Shopify does not pass customer data. Check protected customer data access in the Dev Dashboard.",
    "readiness.shopify.customerData.info": "Too few orders in {days} days to check ({count}).",
    "readiness.shopify.trackingPush.title": "Tracking number in Shopify",
    "readiness.shopify.trackingPush.ok": "After the parcel is actually handed to the carrier, the tracking number appears in Shopify.",
    "readiness.shopify.trackingPush.todo": "Turned on, but the {scopes} permission is missing. Open the app in the Shopify admin and accept the permission update.",
    "readiness.shopify.trackingPush.info": "Turned off in the settings. To turn it on: “Nova Poshta & carriers” → “Tracking and Shopify”.",

    "readiness.sender.fields.title": "Sender details",
    "readiness.sender.fields.ok": "Everything a waybill needs is filled in.",
    "readiness.sender.fields.todo": "Not filled in: {fields}. Without this Nova Post will not accept a waybill.",
    "readiness.sender.division.title": "Branch where you hand in parcels",
    "readiness.sender.division.ok": "Branch {number}.",
    "readiness.sender.division.todo": "Pick it from the Nova Post list: “Sender details” → “Nova Post drop-off branch”.",
    "readiness.sender.division.api": "The list of Nova Post branches opens as soon as the key works.",

    "readiness.carrier.apiKey.title": "Nova Post API key",
    "readiness.carrier.apiKey.ok": "The key is set on the server.",
    "readiness.carrier.apiKey.todo": "Add the key in Render → Environment: NOVA_POSHTA_API_KEY (do not send the key in chat).",
    "readiness.carrier.connection.title": "Connection to Nova Post",
    "readiness.carrier.connection.ok": "It works: Nova Post answered {at}.",
    "readiness.carrier.connection.todo.refused":
      "Nova Post did not accept the key ({at}). Check in the Nova Post account that it is active and that the same key is saved in Render (NOVA_POSHTA_API_KEY).",
    "readiness.carrier.connection.api.unknown":
      "No recent answer from Nova Post yet. The app tries every day; to check now: “Nova Poshta & carriers” → “Check connection”. No waybills are created by the check.",
    "readiness.carrier.connection.api.failed":
      "The last check failed ({at}). The app tries every day; to check now: “Nova Poshta & carriers” → “Check connection”. If it keeps failing for several days, check in your Nova Post account that the key is still valid.",
    "readiness.carrier.payer.title": "Who pays for delivery",
    "readiness.carrier.payer.ok": "{payer}.",
    "readiness.carrier.payer.todo.sender":
      "You do, but the Nova Post contract number is missing. Without it Nova Post takes cash instead of billing your contract. Enter your contract number: “Nova Poshta & carriers”.",
    "readiness.carrier.payer.todo.third": "A third party does, but the number of its Nova Post contract is missing. Enter it: “Nova Poshta & carriers”.",
    "readiness.carrier.payer.note.otherPayer": "In the last check, {otherPayer} of {considered} waybills in the account had a different payer.",
    "readiness.carrier.tracking.title": "Parcel tracking",
    "readiness.carrier.tracking.ok": "It works: Nova Post shows where parcels are ({at}: found {found} of {requested}). The app checks every {minutes} min.",
    "readiness.carrier.tracking.todo":
      "Off. Without it “Handed to carrier”, the stock write-off and the tracking number in Shopify do not appear by themselves. To turn it on: “Nova Poshta & carriers” → “Tracking and Shopify”.",
    "readiness.carrier.tracking.api.never": "On, but Nova Post has not answered anything about your parcels yet.",
    "readiness.carrier.tracking.api.not_found":
      "On, but Nova Post did not find any of {requested} waybills ({at}). The app tries every method daily. For now, mark “Handed to carrier” with the button on the order page.",
    "readiness.carrier.tracking.info":
      "Nova Post shows only the state of the document, not where the parcel is ({at}: found {found} of {requested}). Mark “Handed to carrier” with the button on the order page.",
    "readiness.carrier.duplicates.title": "Protection from a second waybill",
    "readiness.carrier.duplicates.ok":
      "Before every waybill the app checks that the order does not have another one — in Shopify and in the Nova Post account. Account read {at}.",
    "readiness.carrier.duplicates.api.unmatched":
      "The account was read {at}, but only {matched} of {waybills} waybills are matched to orders. Before creating a waybill, check in the account that there is none yet.",
    "readiness.carrier.duplicates.api.never": "The waybills in the Nova Post account have not been read yet. The app reads them daily and before every waybill.",
    "readiness.carrier.duplicates.api.stale": "The waybills in the Nova Post account were last read {at}. The app tries daily and before every waybill.",
    "readiness.carrier.shipments.title": "Creating real waybills",
    "readiness.carrier.shipments.ok": "On.",
    "readiness.carrier.shipments.later":
      "Still off: it is turned on last and only with your permission. First turn off automatic waybill creation in the app “Nova Poshta Shipping”, otherwise one order gets two waybills. Then in Render → Environment: NOVA_POST_SHIPMENTS_ENABLED=true.",

    "readiness.customs.terms.title": "Who pays customs duty",
    "readiness.customs.terms.info.dap": "The buyer — this is what your settings say (DAP).",
    "readiness.customs.terms.info.ddp": "You do — wherever Nova Post lets the sender pay (DDP).",
    "readiness.customs.terms.info.pending":
      "You do — wherever Nova Post lets the sender pay (DDP). Nova Post has not given the list of such countries yet; the app asks daily.",
    "readiness.customs.terms.note.sender": "You pay ({senderCount}): {sender}.",
    "readiness.customs.terms.note.recipient": "Only the buyer can pay ({recipientCount}): {recipient}.",
    "readiness.customs.terms.note.unknown": "Not confirmed by Nova Post ({unknownCount}): {unknown}. There the buyer may have to pay the duty.",
    "readiness.customs.terms.note.limit": "If a parcel costs more than the Nova Post limit for the country, the buyer pays the duty.",
    "readiness.customs.terms.note.invoice": "Invoice type: {invoiceType}. Reason for export: {exportReason}.",
    "readiness.customs.manufacturer.title": "Do you make your products yourself?",
    "readiness.customs.manufacturer.ok": "Yes, you confirmed it. For EU customs the app sends your item number (SKU) or, if there is none, the Shopify variant number.",
    "readiness.customs.manufacturer.todo":
      "For parcels to the EU, Nova Post requires the manufacturer's product number (orders to the EU in {days} days: {count}). If you are the manufacturer, the app will send your item number (SKU) or, if there is none, the Shopify variant number. Without an answer no waybills to the EU are created.",
    "readiness.customs.manufacturer.note.risk": "Risk: if someone else makes one of the products, customs gets wrong data about it.",
    "readiness.customs.manufacturer.info": "Not important yet: there were no orders to the EU in {days} days.",
    "readiness.customs.registrationAddress.title": "The buyer's registered address",
    "readiness.customs.registrationAddress.ok": "You allowed sending the delivery address as the registered address too.",
    "readiness.customs.registrationAddress.todo":
      "For these countries Nova Post requires the buyer's registered address: {countries} (orders in {days} days: {count}). Shopify knows only the delivery address. Allow sending it? Without your permission no waybills to these countries are created.",
    "readiness.customs.registrationAddress.note.risk":
      "Risk: if the buyer is registered at another address, customs may delay the parcel. If in doubt, ask your Nova Post manager first.",
    "readiness.customs.registrationAddress.info": "Not important yet: there were no orders to these countries in {days} days ({countries}).",
    "readiness.customs.hsBroker.title": "Check of WHEELIE BAR HS codes with a customs broker",
    "readiness.customs.hsBroker.ok": "You marked the codes as checked by the broker. Changing a code requires a new check.",
    "readiness.customs.hsBroker.later":
      "Before turning on automatic waybill creation, check the codes with the Nova Post customs broker and tick them off in “Settings → Sender details”. You can create waybills by hand before that.",
    "readiness.customs.hsBroker.info": "No codes by country are set: the code is taken from the product.",
    "readiness.customs.countries.title": "Countries of your orders",
    "readiness.customs.countries.ok": "{count, plural, one {# country} other {# countries}} in {days} days: {countries}. All of them have rules.",
    "readiness.customs.countries.todo": "No rule for: {blocked}. Such orders go to “Problems” until you add the country on the “Country rules” page.",
    "readiness.customs.countries.info.none": "There were no orders in {days} days.",
    "readiness.customs.countries.info.disabled": "Shipping is turned off: {disabled}. You can change it on the “Country rules” page.",
    "readiness.customs.countries.note.disabled": "Shipping is turned off: {disabled}.",

    "readiness.products.customs.title": "Product data for customs",
    "readiness.products.customs.ok": "Filled in for all variants ({total}).",
    "readiness.products.customs.todo": "Without it no waybill is created. Missing in {count} of {total} variants: {lacking}.",
    "readiness.products.customs.optional":
      "Only the weight is missing: in {count} of {total} variants. It is needed only for orders with several different products; a parcel with one product can simply be weighed.",
    "readiness.products.customs.info.none": "There are no active products yet.",
    "readiness.products.customs.info.auto": "The app will soon fill in the material “Steel” for WHEELIE BAR itself (variants: {auto}). Everything else is filled in.",
    "readiness.products.customs.note.auto": "The app will soon fill in the material “Steel” for WHEELIE BAR itself (variants: {auto}).",
    "readiness.products.customs.note.weight": "The weight is optional if the order has one product and you weigh the parcel.",
    "readiness.products.hsLength.title": "Length of HS codes",
    "readiness.products.hsLength.ok": "Fits Nova Post ({withHs} of {total} variants have an HS code).",
    "readiness.products.hsLength.todo.length":
      "Nova Post accepts only HS codes of 8–10 digits. Correct the code of {count, plural, one {# variant} other {# variants}} on the “Products” page.",
    "readiness.products.hsLength.todo.ten":
      "Parcels to these countries need all 10 digits of the HS code: {countries} (orders in {days} days: {orders}). {ten, plural, one {# variant has} other {# variants have}} a shorter code. For other countries 8 digits are enough.",
    "readiness.products.hsLength.note.ten": "These countries need all 10 digits: {countries}; {ten, plural, one {# variant has} other {# variants have}} a shorter code.",
    "readiness.products.dimensions.title": "Product dimensions",
    "readiness.products.dimensions.ok": "All variants have them ({total}) — the app picks the box itself.",
    "readiness.products.dimensions.optional": "Missing in {count} of {total} variants. For such orders you choose the box while packing.",

    "readiness.packaging.boxes.title": "Boxes",
    "readiness.packaging.boxes.ok": "Active boxes: {total}, all have dimensions and weight.",
    "readiness.packaging.boxes.todo": "No box has inner dimensions. Add at least one: its dimensions go into the waybill.",
    "readiness.packaging.boxes.optional.tare":
      "Boxes: {total}. The weight of the empty box is not set for {noTare}. That is fine: weigh the packed parcel and the app will use its weight.",
    "readiness.packaging.boxes.optional.size": "{complete} of {total} boxes have inner dimensions. The app does not suggest the others by itself.",

    "readiness.warehouse.inventory.title": "Stock tracking",
    "readiness.warehouse.inventory.ok": "On: {opened, plural, one {# item} other {# items}}.",
    "readiness.warehouse.inventory.optional.closed":
      "Waybills are created without it too, but then products are neither reserved nor written off. Open it on the “Warehouse” page when you are ready to enter the actual stock (items: {count}).",
    "readiness.warehouse.inventory.optional.partial":
      "Tracked: {opened}. Not tracked yet: {count}, including draft and archived products. You can open them on the “Warehouse” page.",

    "readiness.telegram.bot.title": "Telegram bot",
    "readiness.telegram.bot.ok": "The bot {bot} is connected.",
    "readiness.telegram.bot.todo.disabled": "The bot is turned off on the “Telegram” page.",
    "readiness.telegram.bot.todo.no_token": "Add TELEGRAM_BOT_TOKEN in Render → Environment and press “Connect the bot” on the “Telegram” page.",
    "readiness.telegram.bot.todo.not_connected": "The token is set, but the bot is not connected: “Telegram” → “Connect the bot”.",
    "readiness.telegram.owner.title": "Your Telegram",
    "readiness.telegram.owner.ok": "Linked — problem alerts come to you.",
    "readiness.telegram.owner.todo": "Not linked: “Telegram” → “Link my Telegram”.",
    "readiness.telegram.staff.title": "Staff Telegram",
    "readiness.telegram.staff.ok": "Staff linked: {count}.",
    "readiness.telegram.staff.optional": "Your staff ({staff}) have not linked Telegram yet. For now only you get the picking cards.",
    "readiness.telegram.staff.info": "No staff added — this is optional.",

    "readiness.operations.automation.title": "Mode of work",
    "readiness.operations.automation.info": "{mode}.",
    "readiness.operations.automation.note.paused": "Automation is paused.",
    "readiness.operations.monitoring.title": "Delivery control",
    "readiness.operations.monitoring.ok":
      "On. It warns you if an order has no waybill for {noWaybill} h, is not handed over for {notHandedOver} h, stays at customs for {customs} days or does not move for {stale} days.",
    "readiness.operations.monitoring.optional": "Off, so the app does not warn you about delayed parcels. You can turn it on in “Notifications”.",
    "readiness.operations.backup.title": "Database backup",
    "readiness.operations.backup.ok": "Last backup: {at}.",
    "readiness.operations.backup.optional.never": "You can download it whenever you like: “Import & backup”.",
    "readiness.operations.backup.optional.stale": "Last backup: {at}. Download a new one whenever you like: “Import & backup”.",
  },
};

export default messages;
