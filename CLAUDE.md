# CLAUDE.md — контекст і правила розробки ONE TUNNE Logistics

Приватна ERP-система (Embedded Shopify App) для логістики магазину onetunne.com.
Повна кінцева концепція — `REQUIREMENTS.md`. Прогрес і наступні кроки — `ROADMAP.md`.
Не повторюй повний аналіз проєкту: спирайся на ці файли.

## Правила роботи
- Власник не програміст. Спілкування українською, коротко, з покроковими інструкціями, коли потрібна його дія.
- Виконуй лише поточний етап (див. ROADMAP.md). Не переходь до наступного без команди власника.
- Не об'єднуй з основною гілкою без підтвердження. Не підключай робочий магазин, не створюй справжніх накладних,
  не надсилай реальних повідомлень, не підключай платні сервіси без дозволу.
- Не вигадуй методи/параметри зовнішніх API. Nova Global — лише після офіційної документації й ключів.
  Внутрішній український API Nova Post не є заміною міжнародному без підтвердженої сумісності.
- Не вважай функцію готовою, якщо є лише інтерфейс. Чітко розрізняй: реалізовано / демо / заплановано.
- Не заявляй про успішні тести, якщо їх не запускали. Не приховуй помилок і обмежень.
- Жодних реальних персональних даних і секретів у коді, журналах, GitHub, Telegram, запитах до ШІ.

## Стан роботи й економія лімітів
- ПЕРШИМ прочитай `PROJECT_STATUS.md` (виконано / проблеми / наступні кроки); `DEVELOPMENT_CHECKPOINT.md` — лише за
  потреби в деталях. Після кожного завершеного кроку онови `PROJECT_STATUS.md`.
- Не повторюй виконану роботу й перевірки, не проводь масових повторних аудитів — лише невиконані завдання.
- Після змін — цільові тести; повний набір і збірка — один раз перед фінальним розгортанням.
- Резервну копію проси лише за технічної потреби (міграція бази, відновлення, видалення даних).
- Звіти власнику — короткі. Заради економії не урізати функціональність, безпеку та якість.
- Репозиторій публічний: у `PROJECT_STATUS.md` і `CLAUDE.md` — жодних персональних чи комерційних даних власника.

## Стек (етап 1)
- TypeScript (strict, `noUncheckedIndexedAccess`), React 18, React Router 7 (framework mode, SSR), Vite 7.
- Офіційний `@shopify/shopify-app-react-router` (Embedded App, App Bridge, GraphQL Admin API `2026-10`).
- PostgreSQL через Drizzle ORM. Демо й тести — PGlite (справжній Postgres у процесі, без сервера).
- Перевірка даних: `libphonenumber-js/max`, zod.
- Власний UI-кит `app/ui` (чорно-білий, адаптивний, світла/темна тема, без CDN).
  Причина: Polaris web components вантажаться з cdn.shopify.com — недоступно в середовищі розробки
  і порушує автономність демо. У вбудованому режимі `AppProvider` додатково підключає App Bridge і Polaris.
- Тести: Vitest. E2E-перевірка: `scripts/e2e-smoke.mjs` (Playwright, якщо встановлено).

## Архітектура
```
app/
  domain/         чисті правила: статуси замовлень і переходи, ролі/дозволи, розділи навігації
  modules/        бізнес-логіка (без React/HTTP)
    validation/   перевірка даних (чиста функція validateOrder), правила країн за замовчуванням
    orders/       репозиторій, обробка: перевірка → автовиправлення з історією → проблеми → статус, ручні зміни
    shipments/    накладні з ідемпотентністю, звірка після збою, ручне прив'язування, скасування; вага
    settings/     схеми (zod) і версіоновані налаштування; audit/ — журнал; webhooks/ — дедуплікація
    inventory/    етап 5: журнал руху (ledger), баланси, резерви, відкриття обліку, ключі ідемпотентності, попередження
    inventory-sync/ етап 5: звірка й передача залишків у Shopify, розбіжності, планова звірка, повернення
    production/   етап 5: виробничі партії, надходження й брак, собівартість, статистика
    packaging/    етап 5: пакувальні матеріали, шаблони комплектації, підбір коробки, вага/габарити посилки
    packing/      етап 5: черга пакування, сканування, «Запаковано», друк, лист комплектації, список передачі
    warehouse/    етап 5: операції складу (надходження, брак, інвентаризація), команди для Telegram/ШІ
    warehouse-analytics/ етап 5: аналітика складу, прогноз і рекомендації партій, CSV-експорт
    finance/ fx/ costing/ finance-sync/ order-finance/ shipping-costs/ finance-import/ expenses/ partners/ returns/
    finance-analytics/ finance-reports/  етап 6 (карта й правила — «Етап 6»)
    commands/ bulk-operations/ knowledge-base/  етап 7: командний шар Sidekick/Telegram, масові операції, довідка («Етап 7»)
    messenger/    етап 8: ядро бота (канал-незалежне: прив'язка, права, підтвердження, журнал, екрани, сповіщення, розбір фраз)
    telegram/     етап 8: вебхук і транспорт Telegram, підключення бота («Етап 8»)
    launch-readiness/ 2026-12-19: «Готовність до запуску» — що власнику залишилося заповнити (лише читання)
  integrations/   адаптери зовнішніх API за інтерфейсами
    carriers/     CarrierAdapter + тестовий перевізник (sandbox) + заглушка Nova Global
    shopify/      ShopifyGateway (демо-шлюз нічого не надсилає; робочий — етап 2)
    llm/ notifications/ messaging/ directories/  — лише інтерфейси (етапи 4–10)
    telegram/     етап 8: клієнт Bot API (таймаути, 429, маскування токена), secret_token вебхука, межі
  db/             схема Drizzle, клієнти (pg/PGlite), міграції, демо-дані
  server/         контекст запиту, середовища demo/production, cookie, shell
  pages/          сторінки (монтуються двічі: /demo/* і /app/*)
  routes/         макети, авторизація, webhooks, healthz, preferences
  ui/             UI-кит (компоненти + styles.css)
  components/     спільні компоненти застосунку (shell, бейджі, банер дій; етап 7 — ask-sidekick.tsx)
  hooks/          етап 7: хуки App Bridge (намір Sidekick, підготовчі інструменти, заповнення форм)
  lib/            чисті утиліти (гроші, формат, …; етап 7 — app-bridge.client.ts, form-prefill.ts)
  i18n/           переклади uk (за замовч.) / en, по модулю на розділ; localize.ts — статуси/коди в повідомленнях
drizzle/          SQL-міграції (генеруються `npm run db:generate`, застосовуються при старті)
extensions/       етап 7: розширення Shopify Sidekick (tools.json і схеми намірів — лише генератор)
tests/            unit + інтеграційні тести (PGlite)
```

### Ключові інваріанти
- `/app/*` ЗАВЖДИ проходить `authenticate.admin`. Демо (`/demo/*`) працює лише при `DEMO_MODE=true`,
  має окрему базу PGlite і не може обійти авторизацію. `DEMO_MODE` + ключі Shopify у production → помилка старту
  (`getEnv()` викликається при завантаженні entry.server).
- Тестовий перевізник реєструється ЛИШЕ в демо. У робочому режимі перевізник за замовчуванням — Nova Global (поки `not_configured`).
- Накладні: одне активне відправлення на замовлення (частковий унікальний індекс), стабільний `carrierReference`,
  запис `creating` до виклику перевізника, невідомий результат → звірка за reference → інакше ручний розгляд.
- Створення накладної ≠ відправлення. Статус «Передано перевізнику» — лише після фактичної передачі.
- Автовиправлення — лише однозначні (формат телефону/індексу, копіювання наявного телефону). Неоднозначне → «Проблеми».
- Історія змін (`order_changes`): початкове/нове значення, джерело, правило/причина, актор.
- `audit_log` — без персональних даних. Логер маскує телефони/email/адреси.
- Гроші — `numeric(14,2)` + валюта, арифметика через BigInt (`app/lib/money.ts`).
- Дозволи перевіряються на сервері (`requirePermission`). Фінанси/ключі/критичні налаштування — лише власник.
- Час в інтерфейсі — Europe/Kyiv (`app/lib/format.ts`).
- Стани відправлення змінюються лише compare-and-set (`WHERE status IN (...)`); поки накладна `creating/unknown/created`,
  дані замовлення не редагуються. Відмова перевізника скасувати → накладна лишається активною.
- Сервер — `server.mjs` (Express). На хостингу за HTTPS-проксі обов'язково `TRUST_PROXY=1`, інакше перевірка Origin
  React Router відхиляє форми. Локально проксі не довіряємо (за замовчуванням).
- Демо-база: `npm run build` створює `build/demo-db-template` (міграції); новий каталог даних копіюється з нього
  (initdb PGlite потребує ~700 МБ пам'яті). Телефони: країна відправника (налаштування) — альтернативне тлумачення
  місцевих номерів (неоднозначність → менеджер).
  Ресурсні маршрути (без компонента) перевіряють Origin самі (`isSameOrigin`).
- Помилки логуються без тексту SQL і параметрів (`redact` для Error).
- Збій запуску середовища (демо/робочого): база закривається, повтор — із затримкою 5 с … 5 хв (`initRuntimeWithBackoff`,
  `db/client.server.ts`), а не на кожен запит; журнал `demo.runtime_failed` / `production.runtime_failed` — лише
  тип/код/крок, без тексту помилки. Обробник черги (`ensureJobWorker`) повторює старт так само.

## Команди
- `npm run dev` — розробка (демо: `DEMO_MODE=true` у `.env`).
- `npm run demo` — збірка + запуск демо на http://localhost:3000/demo.
- `npm run check` — перевірка типів + тести + збірка. `npm test`, `npm run typecheck`, `npm run build`.
- `npm run db:generate` — нова міграція після зміни `app/db/schema.ts`.
- `npm run test:e2e` — E2E-перевірка демо (потрібен Playwright і запущений сервер).
- `npm run test:e2e:stage5` — E2E етапу 5 (scripts/e2e-stage5.mjs: власник/працівник, ПК і телефони 320/375/390, англійська;
  потрібен Playwright і запущене демо; BASE_URL, SCREENSHOTS_DIR). На початку скидає демо-дані. Для налагодження:
  `E2E_SKIP_PHONES=1`, `E2E_SKIP_EN=1`, `E2E_TIMEOUT` (мс на дію).

## Етап 2 (Shopify)
- Інструкція налаштування тестового сервера: `docs/shopify-test-server.md`. Документацію Shopify читати як
  `https://shopify.dev/docs/....md` (хост shopify.dev дозволено в середовищі `onetunne-logistics`).
- Потік: webhook (`/webhooks/shopify`, HMAC) → `webhook_events` (дедуплікація) → `jobs` → обробник
  (`modules/shopify-sync/handlers.server.ts`) перечитує дані через GraphQL (`integrations/shopify/graphql.ts`).
- Обробник черги стартує з сервером (`ensureJobWorker` в entry.server) лише за наявності ключів Shopify і DATABASE_URL.
- Зміни з Shopify не перезаписують замовлення з накладною або з неперенесеними підтвердженими змінами → проблема SHOPIFY_ORDER_CHANGED.
- Тести етапу 2 — `tests/stage2` з імітацією Admin API (`fixtures.ts`); реальний API перевіряє власник на тестовому магазині.
- ОДИН магазин на базу: прив'язаний — `stores.shop_domain` рядка `default` (`shopify-sync/store-binding.server.ts`).
  Чужий магазин: `adminClientFor`/webhooks → `SHOP_NOT_BOUND` / «оброблено» без дій. Перехід — лише кнопкою власника
  («Налаштування» → «Магазин Shopify»: архівна схема `ot_archive_*` → TRUNCATE `STORE_DATA_TABLES` → повна синхронізація).
  Нова таблиця схеми → у `STORE_DATA_TABLES` або `STORE_KEPT_TABLES` (тест `tests/stage2/store-switch.test.ts`).
  Габарити з Shopify — лише метаполя (`warehouse.shopifyDimensions`, `dimensions.server.ts`); у Shopify полів габаритів немає.

## Етап 3 (перевізник)
- Аналіз API: `docs/carrier-api-analysis.md`; архітектура перевізників: `docs/carrier-architecture.md`.
  Документація: nova.global/partners_api (розділи `_<name>_en.html`), api-portal.novapost.com (`.md`-версії, `llms.txt`),
  shopify.dev (`.md`). Хости дозволено в середовищі `onetunne-logistics`.
- Nova Post API v1.0: `integrations/carriers/nova-post/` — `client.server.ts` (JWT, таймаути, маскування секретів),
  `mapping.ts` (чисте відображення запитів/відповідей), `tracking-codes.ts`, `adapter.server.ts` (NovaPostAdapter).
  Реєструється в production лише з `NOVA_POSHTA_API_KEY`; РЕАЛЬНЕ створення накладних — лише з
  `NOVA_POST_SHIPMENTS_ENABLED=true` (окремий дозвіл власника), інакше `not_configured` без мережевого запиту.
- Класифікація помилок створення критична для дублікатів: сумнівне → `unknown_outcome` (звірка/ручний розгляд),
  `rejected` — лише коли перевізник точно відхилив дані. Пошук за `clientOrder` неавторитетний.
- Митниця: `modules/customs/invoice.ts` (інвойс, митні позиції), `address-parts.ts` (вулиця/будинок — лише однозначно).
  Nova Post: HS 8–10 цифр, вага позицій = вага посилки, адреса реєстрації для DE/SK/HU/FR — лише з налаштування власника.
  Митниця ЄС з 01.11.2026 (чек-лист Nova Post): `invoice.items[].mPid`/`nsPid` обов'язкові для ввезення в ЄС (B2C або
  «Selling») — SKU, без нього номер варіанта Shopify (`InvoiceLine.productId`, `CustomsItem.merchantProductId`); `sPid` —
  лише коректний GTIN (`gtinOf`); поза ЄС не надсилаються. Ліміти схеми «Cross-border shipments from Ukraine»:
  `clientOrder` ≤ 30 (`referenceFor`, `CARRIER_REFERENCE_MAX_LENGTH`), `parcelDescription` ≤ 90 (`describeContents`).
  Нове поле запиту — звіряти з OpenAPI цієї сторінки (у `.md` є блок JSON зі схемою).
- Тарифи Checkout: `modules/rates/*` + `routes/carrier-service.tsx` (CarrierService; запит Shopify не підписаний →
  секретний токен у шляху, маскується в журналах). Підключення до магазину — лише кнопкою власника.
- Відстеження: `modules/tracking/tracking.server.ts` (завдання `tracking.poll`), статус «Передано перевізнику» — лише за
  фактом. Трек-номер у Shopify: `modules/shopify-sync/fulfillment.server.ts` (fulfillmentCreate, звірка за трек-номером,
  `notifyCustomer` за замовчуванням false).
- Документи: `pages/order-document.tsx` (PDF перевізника через fetch), `pages/order-invoice.tsx` (друк інвойсу).
- Nova Global Partners API: Basic auth + company_id за договором; поки `not_configured`.

## Етап 4 (перевірка даних, проблеми, підготовка ШІ)
- Валідатор: `modules/validation/` — regions.ts (ISO 3166-2), postal-region.ts, city-postal.ts, categories.ts (категорія для
  кожного коду; новий код без категорії не компілюється). Шаблони індексів власника — лише безпечні (`isSafePostalPattern`).
- Пропозиції застосовуються лише з збережених кандидатів (`acceptSuggestion`, MAX_CANDIDATE_LENGTH у validation/types.ts).
- Переоформлення: `modules/shipments/reissue.server.ts` (перевірка даних до скасування, CAS, одна активна накладна).
- «Проблеми»: `modules/problems/`; правила країн: `modules/country-rules/` (історія `country_rules_history`).
- ШІ/WhatsApp — лише підготовка: `modules/assistant/tools.server.ts` (права, підтвердження, режими, аудит),
  `modules/privacy/redact.ts`, `integrations/knowledge/`, `modules/customer-requests/`. Опис — `docs/ai-whatsapp-readiness.md`.
- Прапорці форм: сервер читає `form.has(name)`; Checkbox без value (браузер надсилає "on").

## Етап 5 (склад і виробництво)
- Проєкт і інваріанти: `docs/stage5-design.md`; аналітика, CSV, команди для Telegram — `docs/telegram-warehouse-readiness.md`;
  тестовий магазин — `docs/shopify-test-server.md` («Етап 5»); покрокова перевірка власником (демо + тестовий магазин) —
  `docs/stage5-testing.md`. НІЧОГО з етапу 5 не перевірено на реальному Shopify Admin API, Nova Post чи основному
  магазині: лише автотести (імітація Admin API) і демо.
- Облік (`modules/inventory/`): журнал `inventory_movements` + баланси `inventory_balances` (кошики on_hand, reserved,
  defective, in_production; доступно = on_hand − reserved). `applyMovements` (ledger.server.ts) — ЄДИНИЙ шлях змінити залишок
  (FOR UPDATE у порядку stock_item_id; правила кошиків — movement-types.ts). Ключі ідемпотентності — лише `inventoryKeys`
  з `modules/inventory/keys.ts` (одна бізнес-подія = один ключ; форми й команди — `manual:<uuid>`).
- Резерви: `syncOrderReservations` — у транзакції кожної зміни замовлення (бажаний стан → лише різниця; кількість —
  `effectiveLineQuantity`). Списання `consume_sale` — лише при фактичній передачі перевізнику (не накладна, не пакування).
  Відкриття: `initializeInventory` (opening.server.ts, `warehouse.adjust`): on_hand = H + max(0, S + Σ відкритих оплачених
  замовлень до T); H ≠ 0 → розбіжність `opened_with_internal_history`. Невідкритий товар — без резервів.
- Shopify ↔ склад (`modules/inventory-sync/`): передача за замовчуванням ВИМКНЕНА (`warehouse.shopifyPush = off`); `deltas` —
  лише внутрішні події дельтою (`inventory.push`, `@idempotent` `ot-mv-<id руху>`); у демо передачі немає (`movementOptionsFor`).
  Звірка: доступно складу ↔ Shopify `available` (пояснена частина `expectedDiff` — не конфлікт; стійка різниця →
  `inventory_conflicts`, рішення власника); `externalShopifyChanges = apply` — лише з `deltas` + `write_inventory`
  (`autoApplyEffective`, `autoApplyBlockers`); `inventory.reconcile_scheduled` — повна звірка кожні 6 год (лише читання).
  Точка згоди — `audit_log` `inventory_sync.in_sync` (не очищати).
- Вартість запитів Admin API: кожен експорт `#graphql` з `integrations/shopify/*.ts` має рядок у `SIZES`
  (`tests/stage5/shopify-query-cost.test.ts`, оцінка — `tests/helpers/shopify-query-cost.ts`) і ≤ 950 балів (ліміт — 1000).
  Розміри сторінок — експортовані константи (`ORDERS_PAGE_SIZE`, `PRODUCT_VARIANTS_PAGE_SIZE`, …); `readAllVariants` /
  `readAllLineItems` дочитують сторінки й не обрізають. Журнал: `shopify.query_cost_high` (> 800), `shopify.query_cost_exceeded`.
- Зміни в модулях етапів 2–4 (ЛИШЕ в гілці етапу 5, не в PR #2/#3/#4): `product_variants.removed_at`;
  `shopify.fulfillment_refresh` (fulfillment-refresh.server.ts; `syncOrder` режиму `refresh` застосовує лише новіші дані);
  `orders.shopify_contact_snapshot` (SHOPIFY_ORDER_CHANGED — лише поля, змінені самим Shopify);
  `order_line_items.discounted_unit_price` (митна вартість одиниці); розміри сторінок GraphQL; `concurrent` у переоформленні;
  `orders/shipped-outside.server.ts` (SHOPIFY_FULFILLED_OUTSIDE_APP → «Відправлено поза застосунком»);
  `shopify-sync/pending-lines.server.ts` (`orders.shopify_lines_pending_at`: позиції з Shopify при активній накладній).
- Пакування (`modules/packing/`): черга `queue.server.ts` (накладна є, до передачі; `orders.priority` 0/1/2); сканування:
  чисте зіставлення `scan.ts` + `recordScan` (packing.server.ts; спільний штрихкод живого варіанта — `catalogVariantLive`,
  `removed_at` — → «неоднозначно»); «Запаковано» — повний комплект або рішення власника з причиною; матеріали — один раз
  (`material:<packing>:<material>`). Вага < 90 % ваги товарів (`isManualWeightPlausible`) — не в накладну без
  `confirmParcelWeight` (лише власник). `PACKING_ISSUE_CODES` (lifecycle.server.ts) — категорія `warehouse` («Склад») у
  problems/categories.ts. Лист комплектації й список передачі — лише друк; «Передано перевізнику» — відстеження або
  `waybills.manage`.
- Шаблони комплектації (`modules/packaging/`): усі товари / вибрані / колекції Shopify (`KIT_SCOPES`) + фільтр моделі й кольору;
  діють усі, що підходять (`kit-resolution.ts`, `kit-options.ts`); колекції — `shopify-sync/collections.server.ts`. Коробка —
  чиста `selectBox` (box-selection.ts): найменша, що вміщує (повороти, вага); автоматично — лише коли габарити є в усіх
  товарів (`fits`, `defaultBoxFor`), інакше (`partial_dimensions` / `weight_only`) — лише підказка за вагою. Сторінка —
  «Шаблони комплектації» (`/warehouse/kits`); пункт меню «Комплектація» — черга пакування.
- Виробництво (`modules/production/`): planned → in_production → partially_received → received → closed / cancelled (CAS за
  `version`); часткові надходження з браком (`receiveProduction`); номер `PB-<рік за Києвом>-NNNN` під `pg_advisory_xact_lock`
  року; собівартість — `batchCostSummary` (calc.ts, BigInt через `app/lib/money.ts`), лише `finance.view`; статистика — stats.ts (собівартість отриманого — `batchReceiptTargets` етапу 6, те саме джерело, що «Партії»).
- Аналітика (`modules/warehouse-analytics/`): `calc.ts` (швидкість, днів запасу, ризик, рекомендація), `queries.server.ts`
  (`computeWarehouseAnalytics`; `loadRecommendationSummary` — головна); CSV `export.server.ts`, набір `production` — лише
  `finance.view` (`EXPORT_DATASET_PERMISSIONS`). Без персональних даних.
- Telegram/ШІ — лише підготовка: `modules/warehouse/commands.server.ts` (`WAREHOUSE_COMMAND_NAMES`, zod, дозвіл, preview →
  `confirmed`). Один operationId — одна операція: перевірка й запис в одній транзакції під `pg_advisory_xact_lock`
  (`withOperationLock`). Асистент — `warehouse_<команда>`; `assistantRisk: "critical"` (receive_production) — підтвердження
  людиною навіть у auto. Бота немає. Нова команда чи набір CSV → рядок у таблиці docs/telegram-warehouse-readiness.md
  (тест `tests/stage5/readiness-docs-scripts.test.ts`).
- Демо-історії (вигадані, ідемпотентні): `seedDemoSalesHistory` (seed.server.ts), `seedDemoWarehouseHistory`
  (db/seed/demo-history.server.ts); кінцеві залишки ті самі, `initializeInventory` не змінено — docs/stage5-design.md §13.
- Тести: `tests/stage5`, `tests/pages` (PGlite; PostgreSQL — `TEST_DATABASE_URL`, тести блокувань лише там); імітація
  Admin API — `tests/stage5/inventory-sync-fixtures.ts`. E2E — `npm run test:e2e:stage5`, лише демо.

## Етап 6 (фінанси й аналітика) — РЕАЛІЗОВАНО (кроки S1–S5, доопрацювання S5c і S5d; повний прогін і E2E після S5 — §24.3); PR #6 (S6) без об'єднання
- ПЕРШИМ прочитай `DEVELOPMENT_CHECKPOINT.md` (стан, відкриті питання, наступний крок, як відновити роботу).
  Гілка `claude/stage-6-finance-analytics`. До етапу 7 — лише з дозволу власника. Стан за пакетами — `docs/stage6-design.md`
  §24; перевірка власником — `docs/stage6-testing.md`; E2E — `npm run test:e2e:stage6` (лише демо, скидає демо-дані; частини — `E2E_ONLY=…,s5d`).
- Карта модулів: `finance/core` (журнал, ключі, доступ `requireFinance`/`canFinance`, блокування, знімки, реєстр F8
  `contracts.ts`), `finance/periods` (закриття місяця, чек-лист), `fx` (`rateFor` — єдине джерело курсів; НБУ —
  `fx.nbuEnabled`; у робочому режимі вмикає правило `currencyRates`), `costing` (оцінка запасів), `finance-sync` (факти Shopify, RC1–RC5),
  `order-finance` (`syncOrderFinance` — прибуток замовлення), `shipping-costs` + `finance-import` (оцінки перевізника,
  імпорт рахунків XLSX/CSV), `expenses`, `partners`, `returns`, `finance-analytics` (P&L, панель, аналітика,
  `buildReportData`), `finance-reports` (знімки, експорт, команди для Telegram, набір для ШІ — `docs/finance-readiness.md`;
  новий набір / команда / поле → рядок там, тест `tests/stage6/reports/readiness-docs.test.ts`). Демо —
  `db/seed/demo-finance.server.ts` + `demo-finance-data.ts` (M2 закривається справжнім `closeMonth`; у Vitest — лише з
  `OT_DEMO_FINANCE_SEED=1`).
- Джерело правил — `docs/stage6-design.md` (дуже довгі рядки: `grep -n '^#'`, `sed -n`); «МАЄ/НІКОЛИ» — обов'язкові й
  покриваються тестами. Звіти раундів (точні API, ключі, відхилення) — `docs/stage6-handoffs/` (README там).
- Робота пакетами з суворою власністю файлів (`docs/stage6-handoffs/work-packages.json`, §21): R0 WP0 → R1 (WP0-UI,
  WP1, WP2, WP3, WP6, WP7, WP9, WP12a) → CI1 → R2 WP4 → CI2 → R3 WP5 → R4 WP8 → R5 WP10 → R6 WP11 → R7 WP12b → огляди §20.7.
- Інваріанти: журнал `finance_entries` змінюється лише через `postEntries`/сторно (F2, ключі `<base>:g<n>`, ніколи UPDATE
  сум); внутрішні функції запису (F8) не перевіряють актора й не повертають гроші — реєстр
  `app/modules/finance/core/contracts.ts` (`INTERNAL_POSTING_FUNCTIONS`, `INTERNAL_ONLY_MODULES`, `INTERNAL_JOB_MODULES`),
  сторінки/маршрути/команди їх не імпортують (тест access-scanner); сервіси читання/керування — `requireFinance` першим
  рядком; фінанси — лише власник (`finance.view`/`finance.manage`), працівник отримує `null`/403.
- Відсутні гроші НІКОЛИ не стають 0 (стани actual/partial/forecast/missing/zero_confirmed/not_applicable); прогноз і факт —
  окремі числа («≈ Прогноз»); «Чистий прибуток» — лише для закритого місяця з усіма витратами.
- Порядок блокувань §17.8/F10: замовлення → … → FINO; цикл по кількох замовленнях в одній транзакції — спершу
  `lockFinanceOrders` (або `syncOrderFinanceMany`), ніколи новий FINO після синхронізації замовлення; щонайбільше один
  `flushValuationResults` з наслідками для замовлень на транзакцію (`revalueBatchLinesInternal(..., {collect})`).
- Одне джерело витрати (CI2): комісії — лише `order-finance/fee-coverage.ts` (на пару шлюз × вид); частка суми періоду,
  що застаріла (`stale_share`), показується «немає даних — очікує перерозподілу» раніше за будь-який факт; факт доставки
  — рядок діючого документа, що проводить (WP4 `active`+`hasActual` = WP6 `sourceFactExists`). Правила для WP5 і далі —
  `docs/stage6-handoffs/ci2/CI2-fix2.md`, розділ B.
- Оплата й дата оплати — лише за `order-finance/counted-transactions.ts` / `sqlPaymentDate(…, {orderTest, includeTestOrders})`
  (крім RC2); накладна Recipient з рядком рахунку — факт магазину, не `not_applicable` (`shopCost`, S5c, R4-13).
- Тести, що запускають справжній WP4, не вставляють `order_finance`/прогнози вручну — шаблон `realOrder`/`ensureFeeRule`
  (`tests/stage6/expenses/helpers.ts`), золоті випадки — проти еталонної моделі `tests/stage6/reference/model`.
- Збірка паралельно з іншими виконавцями — `flock /tmp/stage6-build.lock npm run build`. Тести PostgreSQL —
  `service postgresql start`, `TEST_DATABASE_URL=<локальний PostgreSQL>` (у кожного файлу власна тимчасова база).
- Закриті місяці читаються лише з остаточних знімків (`saveReportSnapshot`, версії; не перераховуються); «Чистий
  прибуток» — лише через `profitLabelFor` (`finance/core/profit-label.ts`; закритий місяць із `net_profit_eligible`).
  Нова фінансова сторінка/маршрут — `requireFinanceOr403` у loader і action (тест I11 обходить усі маршрути
  `app/routes.ts`). Панель «Фінанси» — бюджет
  запитів < 80 (`tests/stage6/analytics/perf-pg.test.ts`, зараз ≈ 71 «Цей місяць» / 64 «Цей рік»; `CLOSABILITY_CHECKS = 2`,
  кожна перевірка чек-листа на панелі ≈ +12 запитів, `computeChecklistFacts` — 11): нові запити — лише з оптимізацією.
- Shopify: нових scope немає, фінанси лише читають. Демо-PGlite (файлова) — `shared_buffers=32MB`; `render.yaml` не
  змінювати (рекомендація `NODE_OPTIONS=--max-old-space-size=192` — у README).
- S5 (`docs/stage6-handoffs/s5/`, §21.5): тестові транзакції — одне правило `order-finance/counted-transactions.ts` (SQL —
  `sqlCountedTransaction`); ручний курс у закритому місяці — лише ДОДАТИ на дату без жодного курсу, з причиною (FIOP
  `fx-rate-closed:<CUR>`); `loadProductionStats(…, { actor })` — `canFinance`, не `includeCosts`; рядок партнера — FOR NO KEY
  UPDATE; експорт XLSX ≤ 10 000 рядків, CSV ≤ 50 000, по одному (`withExportSlot`); `jobs.last_error` — лише `jobErrorMessage`
  (без SQL/параметрів); PostgreSQL — `jit=off` у параметрі `options` кожного з'єднання (`postgresStartupOptions`).
- Нічого з етапу 6 не перевірено на реальному Shopify, НБУ, Nova Post чи основному магазині.

## Етап 7 (Shopify Sidekick) — РЕАЛІЗОВАНО локально (S7-0…S7-5, інтеграційний раунд I-A/I-B/I-C, фінальний огляд); PR #7 без об'єднання — очікує перевірки власником
- ПЕРШИМ прочитай `DEVELOPMENT_CHECKPOINT.md`. Гілка `claude/stage-7-sidekick`. Проєкт — `docs/stage7-design.md` (§4 маршрути,
  §5 інструменти, §6 наміри й розширення, §7 масові операції, §15 власність і правки спільних файлів, §17 НЕВІДОМО,
  §18 відхилення); рішення D1–D15 — `docs/stage7-handoffs/feasibility/decisions.md`; звіти — `docs/stage7-handoffs/` (README);
  перевірка власником — `docs/stage7-testing.md`; інструменти — `docs/sidekick-readiness.md`; незначні —
  `docs/stage7-minor-findings.md`. Етап 8 (Telegram) — лише з дозволу власника.
- Де що: `modules/commands/` — `catalog.ts` (16 інструментів даних + 2 підготовчі, 4 наміри, zod вхід/вихід, канали,
  дозволи, бюджет запитів; не імпортує сервер/базу/React), `limits.ts`, `types.ts`, `dispatch.server.ts` (`executeCommand`),
  `journal.server.ts`, `queries/*` (лише читання), `projections/*`; `modules/bulk-operations/`; `modules/knowledge-base/`;
  `routes/sidekick-tool.tsx` + `server/sidekick-context.server.ts` (`/api/sidekick/tools/:tool`, поза /app і /demo); клієнт —
  `lib/app-bridge.client.ts`, `components/ask-sidekick.tsx`, `hooks/` (правила заповнення — `lib/form-prefill.ts`),
  `pages/{bulk-operation,operation-status,sidekick-shipment}.tsx`; `extensions/ot-sidekick-{data,actions,shipment,documents}`.
- НІКОЛИ запису з інструментів Sidekick: дані — лише читання (+ рядок журналу), підготовчі — лише стан сторінки (GET-перехід,
  підсвічування кнопки); `confirmed: true` з каналу `sidekick` не передається. Запис — лише клік людини на нашій сторінці →
  дія React Router (дозвіл на сервері) → наявний сервіс.
- Ендпоінт: Origin (`https://extensions.shopifycdn.com` / origin `SHOPIFY_APP_URL`) ДО `authenticate.admin` → непорожній
  `sessionToken.sub` (інакше 403) → `resolveShopifyActor` → інструмент даних каталогу (404 до читання тіла) → тіло ≤ 8 КБ →
  `executeCommand`. Рядок `command_journal` на КОЖЕН результат (без входу, ПД і сум; 180 днів); відповідь ≤ 8 000 символів;
  охорона ключів ПД (`piiKeyViolations`); фінанси — лише власник: `requireFinance` першим, `result` без змін, `via: "sidekick"`.
  Посилання — масив `results`: сторінка `{ url: "app://app/<шлях>" }`, накладна — `resource_link` з `mimeType`.
- Масові операції: перегляд прив'язаний до актора + виду + SHA-256 відсортованих id + 15 хв; одне підтвердження — CAS
  `previewed → queued`; одна queued/running кожного виду (частковий унікальний індекс); ≤ 500 елементів; актор
  перечитується перед кожною частиною (`resolveShopifyActorReadOnly`); елемент — наявний ідемпотентний сервіс; «насос» демо —
  лише той самий origin. Намір: шлях сторінки не змінюється; `response.ok` — лише після підтвердження людиною.
- Правила фінального огляду (звіти — `docs/stage7-handoffs/review/`, §18 «фінальний огляд»): «остання» масова операція —
  лише ПІДТВЕРДЖЕНА (`confirmed_at`; перевірка, створена відкриттям сторінки, — лише за id); `?operation=` на `/bulk/:kind` —
  лише підтверджена (`confirmedOperationIdOfKind`); панель підтвердження показує ВЕСЬ прив'язаний список
  (`BulkPreview.readyOrders`) з «Не включати» / «Повернути» (`?exclude=`, ≤ `BULK_MAX_EXCLUDED`); посилання на створення
  накладних — `waybillScopeFilter` (без статусів типового набору; «для оплачених» — без статусу, спершу перевірка);
  `ot_orders_find` `noWaybill: true` — лише `PRE_HANDOVER_STATUSES` (до передачі перевізнику).
- Команди: `npm run sidekick:tools` (`-- --check` — перевірка); НІКОЛИ не редагувати вручну `tools.json` і `*.schema.json`;
  рядки `uid` (дописує Shopify CLI) — зберігати. E2E — `npm run test:e2e:stage7` (лише демо, скидає демо-дані).
- Тести — `tests/stage7/{commands,knowledge,endpoint,bulk,client,extensions}`, `catalog-limits`, `migration` (PGlite і
  PostgreSQL; `bulk/pg-concurrency`, `commands/budget-pg` — лише PostgreSQL). Новий інструмент → каталог → генератор →
  рядок `docs/sidekick-readiness.md` (тест) і вимір бюджету (`budget-pg`).
- Нічого з етапу 7 не перевірено на реальному Shopify / Sidekick / App Bridge / Nova Post чи основному магазині.

## Етап 8 (Telegram-бот) — РЕАЛІЗОВАНО локально (S8-0…S8-3, інтеграційний раунд I, фінальний огляд); PR #8 без об'єднання — очікує перевірки власником
- ПЕРШИМ прочитай `DEVELOPMENT_CHECKPOINT.md`. Гілка `claude/stage-8-telegram-bot` (на гілці етапу 7). Проєкт —
  `docs/stage8-design.md` (§5 безпека МАЄ/НІКОЛИ, §7 інтерфейс і маршрути, §10 сповіщення, §14 пам'ять і Render, §16 власність
  файлів, §17 НЕВІДОМО, §18 відхилення й інтеграція); звіти пакетів — `docs/stage8-handoffs/packages/`; дослідження Bot API /
  Render (факти T…/R…) — `docs/stage8-handoffs/research/`; інструкція власника BotFather → Render —
  `docs/telegram-bot-setup.md`; перевірка — `docs/stage8-testing.md`; можливості (реалізовано / демо / підготовлено) —
  `docs/telegram-readiness.md` (нова дія / команда / тип сповіщення → рядок там, тест `tests/stage8/pages/readiness-docs`).
  Етап 9 — лише з дозволу власника.
- Де що: `modules/messenger/` — `constants.ts`, `types.ts` (контракт: InboundEnvelope → BotReply / OutAction; ChannelCapabilities —
  готовність до WhatsApp), `callbacks.ts` (маршрути `ns:verb:args` ≤ 64 байти; лише `NS` / `VERBS`), `core.server.ts`
  (`processInbound`), `confirm.server.ts`, `links.server.ts`, `policy.server.ts`, `access.server.ts`, `journal.server.ts`,
  `pump.server.ts` (демо), `screens/*` (реєстри `{orders,warehouse,notify}-registry`), `orders/*`, `documents/invoice-pdf`,
  `stock/*`, `finance/*`, `interpreter/*` (розбір фраз без ШІ; `speech.ts` / `llm.ts` — лише інтерфейси), `notifications/*`,
  `simulator/*`; `modules/telegram/` — `webhook.server.ts`, `transport.server.ts`, `setup.server.ts`; `integrations/telegram/`;
  `routes/telegram-webhook.tsx` (поза /app і /demo); сторінки `pages/telegram.tsx`, `pages/telegram-simulator.tsx` (лише демо).
- Токен — ЛИШЕ змінна середовища `TELEGRAM_BOT_TOKEN` (ніколи на сторінці, в журналах, у базі, в GitHub); без токена
  `/telegram/webhook` → 404. Вебхук: 405 → розмір → `X-Telegram-Bot-Api-Secret-Token` ДО читання тіла (401) → JSON → ядро →
  завжди 200; вимкнений власником бот (`telegram.enabled = false`) — НЕ 404, вирішує ядро.
- Ядро: дедуплікація `update_id` (журнал) → лише особисті чати → 30 вхідних/хв на чат → політика → прив'язка (одноразовий код
  16 байт, SHA-256, 10 хв, 5 невдач/год) → актор `resolveStoredActor` з ПОТОЧНИМИ правами (вимкнений працівник —
  відмова) → екран → журнал `messenger_journal` (без ПД, тексту й сум; 180 днів) → доставка. Права перевіряє СЕРВЕР на кожну
  дію (`requirePermission` у сервісах); фінанси — лише власник (`ownerOnly` + `requireFinance` першим).
- НІКОЛИ зміни без підтвердження: створення / переоформлення / скасування накладних, редагування даних, повторна
  синхронізація, нова партія, приймання — лише через `messenger_confirmations` (CAS pending → executing, 10 хв, повторна
  перевірка прав і стану); `cf` не будує розбір фраз (`INTERPRETER_ROUTES`), `confirm: false` — лише читання / документи.
  Довгі дії — завдання `messenger.action` (у демо — одразу). Нова дія — через наявні ідемпотентні сервіси етапів 2–7
  (без дублювання логіки Shopify, Nova Post, складу й фінансів).
- Персональні дані (`telegram.personalData`: `on_request` / `off`): лише на явний запит кнопкою в особистому чаті, з
  `protect_content` і «🙈 Приховати» (і під документами — `OutDocument.buttons`); НІКОЛИ в сповіщеннях, списках, журналах,
  payload черги (суворі zod-схеми `notifications/payloads.ts`, тест `pii`).
- Сповіщення: джерела за курсором `messenger_cursors` (перший прохід — без історії) → `messenger_outbox` (ключ дедуплікації на
  прив'язку) → відправник (SKIP LOCKED, 429, темп Telegram); завдання `messenger.notify` (2 хв) / `messenger.outbox` (30 с) /
  `messenger.purge` — у `ensureJobWorker`; щоденний фінансовий звіт — лише власнику, `buildLiveReport` + `formatFinanceReportText`.
- Демо: симулятор (`sim-…`, таблиця `messenger_sim_messages`), «насос» на запитах симулятора; справжнього Telegram у тестах і
  E2E немає (`fetch` підмінено). Команди: E2E — `npm run test:e2e:stage8` (лише демо, скидає демо-дані; ≤ 24 повідомлень за
  61 с у чат). Тести — `tests/stage8/{core,telegram,orders,warehouse,finance,interpreter,notifications,pages,integration}`,
  `migration`, `callbacks` (PGlite і PostgreSQL; `*pg-concurrency` — лише PostgreSQL). Міграція `0015` (таблиці `messenger_*`).
- Правила фінального огляду (звіти — `docs/stage8-handoffs/review/`, виправлення — `review/fixes/`, §18 «Фінальний огляд»;
  незначні — `docs/stage8-minor-findings.md`): `w:inv` / `w:lbl` без номера частини — лише перегляд (документи черги — тільки
  на явний запит); неперевірені оплачені → `w:all:chk` → дія `bulk.revalidate`; перевізник без створення накладних → його
  пояснення, не «перевірте оплачені»; крок-«запит» стану (`Screen.stateInputKind`) поступається фразі іншого розділу;
  `/cancel` скасовує й підтвердження; доставність Telegram = токен І підключений бот; тихі години 22:00–08:00 (Київ) — без
  звуку; нові повідомлення з сумами / розділу «Фінанси» — `protect` (`finance/protect.ts`); дані `order.update_field`
  очищаються в кінцевому стані підтвердження; `app/uninstalled` → `disableBotOnUninstall`; вебхук демо — `RENDER_EXTERNAL_URL`,
  демо з токеном без `DEMO_PASSWORD` — керування ботом 403.
- Пам'ять (демо, `--max-old-space-size=192`): +≈ 15 МіБ на старті проти етапу 7; після E2E — як етап 7 (≈ 394–419 МіБ);
  `render.yaml` не змінювався; `server.mjs` — лише акуратна зупинка (стабілізація, нижче).

## Стабілізація перед запуском (2026-12-15) — пакети WP0, G, W, T, A, M, B; міграція 0017
- Стан і наступний крок — `DEVELOPMENT_CHECKPOINT.md` §0; інструкція запуску власника — `docs/launch-guide.md`.
  Нічого з цього не перевірено на справжніх Nova Post, Telegram, Render чи основному магазині (імітації й демо).
- **Передача перевізнику — лише за доказом** (`tracking.server.ts`): `confirmsHandover` події / знімка (Nova Post —
  `NOVA_POST_HANDOVER_CODES` / `_EVENTS` у `tracking-codes.ts`; інші адаптери — `HANDOVER_FALLBACK_STATUSES`). До доказу
  статус ЗАМОВЛЕННЯ не змінюється: ні `consume_sale`, ні трек-номера в Shopify (митна обробка декларації — не доказ).
- **Повернення:** ознаки (`TrackingMarker`) → `shipments.return_*`, статус `returning`; зворотна накладна
  (`createdOnTheBasis` типу Return, `getTrackingDetails` — один номер, ≤ 20 за опитування) відстежується в тому самому
  опитуванні; видано відправнику → `returned` + PARCEL_RETURNED (товар на склад — лише людина). «Закрито» після ознаки →
  `delivery_unconfirmed_at` + DELIVERY_UNCONFIRMED; рішення — `confirmDeliveryOutcome` (`waybills.manage`).
- **Сповіщення власнику одразу** (`notifications/source-monitoring.server.ts`): факти відстеження (`TRACKING_ALERT_CODES`)
  — за будь-якого пріоритету й при вимкненому контролі; збій інтеграції — INTEGRATION_ERROR (нова → гірше / повтор → одне
  «знову працює»); правило «один маршрут»: `routeSystemEvents` (system_error ↔ INTEGRATION_ERROR) і `routeReturnEvents`
  (parcel_returned ↔ PARCEL_RETURNED). Затримки під час збою опитування — станом на початок збою
  (`monitoring/tracking-outage.server.ts`, `dataNowMsFor`).
- **Черга завдань** (`jobs/lease.server.ts`): обробник — лише власник оренди `job-worker` (`app_leases`, 30 с; після
  чужого старту — 90 / 180 с очікування); добір лише відомих типів; серцебиття `locked_at` 10 с; завершення / збій — з
  перевіркою власника; `reviveUnknownTypeJobs` повертає завдання, які стара версія позначила `job.unknownType`;
  SIGTERM → `globalThis.__otShutdown(20000)` у `server.mjs`. Накладна в `creating` > 10 хв → `shipments.reconcile_stuck`
  (`shipments/stuck-creating.server.ts`): лише звірка за reference, без створення.
- **Обрив з'єднання з PostgreSQL** (перезапуск, обслуговування чи зміна тарифу бази на Render) не зупиняє процес:
  `guardConnectionErrors` (`db/client.server.ts`) — слухачі `error` на пулі й на кожному клієнті (`connect`); журнал
  `db.connection_lost` — лише тип і код (тест `tests/ops/db-connection-lost`, частина — лише PostgreSQL).
- **Telegram** (`notifications/sender.server.ts`): `inflight_at` перед запитом; невідомий результат — критичні види
  (`OUTBOX_CRITICAL_KINDS`: picking_card, problem_alert, action_result) повторюються ОДИН раз із «🔁 Повторно», решта —
  `uncertain` (пропуск); фото — альбом `sendMediaGroup`, PNG/JPEG з cdn.shopify.com — `format=pjpg`, відмова за URL →
  завантаження файлу лише з cdn.shopify.com (`integrations/telegram/photo-download.server.ts`: ≤ 5 МБ, ≤ 10 с,
  JPEG/PNG); заблокований чат → `messenger_links.blocked_at` (пропуск до нового вхідного повідомлення); вхідне —
  `messenger_journal.finished_at`, незавершене > 60 с перебирається повторно (CAS), молодше — 503; картка
  `picking_card` замінює `new_order` того самого замовлення (`superseded` + надгробок).
- **Конфіденційні налаштування:** номер договору Nova Post і націнка Checkout — лише власнику (loader `settings.tsx`,
  `hideNovaPostContract`); працівник із `settings.view` їх не отримує навіть у JSON.
- **Резервна копія бази** (`modules/backup/`, сторінка «Налаштування → Імпорт і копія», `pages/settings-backup.tsx`):
  лише власник (`canManageBackups`: роль owner + `settings.manage`); gzip JSONL (`row_to_json`, порядок ключа, SHA-256 на
  таблицю), без `shopify_sessions` і `app_leases`; НІКОЛИ не надсилати копію в Telegram, пошту чи ШІ (тест імпортів).
  Відновлення — лише в порожню базу тієї самої міграції, слово ВІДНОВИТИ, одна транзакція з перевіркою кожної таблиці;
  нова таблиця → явне правило в `backup/restore-rules.ts` (тест `tests/backup/catalog.test.ts`), а також
  `STORE_DATA_TABLES`/`STORE_KEPT_TABLES` і `DEMO_RESET_TABLES`/`DEMO_RESET_KEPT_TABLES` (тести store-switch, demo-reset); фінансовий журнал
  копіюється напряму (виняток із F2 — точність доведено контрольними сумами). Після перевірки — `after-restore.server.ts`:
  черга повідомлень → skipped, курсори → «зараз», підтвердження бота й масові операції закрито, завдання з наслідками
  поза застосунком (`RESTORE_STALE_JOB_TYPES`) — failed. Нагадувань про копію на головній немає (база на платному тарифі Render: PITR 3 дні;
  власник просив не просити копій без технічної причини) — стан видно лише на сторінці копії й у «Готовності» (за бажанням).
- Тести: `tests/stage3/tracking-returns`, `tests/ops/{worker-lease,worker-stuck-creating,worker-shutdown-signal,migration-0017}`,
  `tests/ops/monitoring/{owner-alerts-routing,tracking-outage-delays}`, `tests/stage8/{telegram/photos,notifications/delivery,core/reprocess}`,
  `tests/backup/*`, `tests/pages/{settings-confidential,dashboard-tracking-outage}` (PGlite і PostgreSQL).
- Нічого з етапу 8 не перевірено на справжньому Telegram, Render, Shopify, Nova Post чи основному магазині.

## Технічне завершення перед запуском (2026-12-19)
- Стан і наступний крок — `DEVELOPMENT_CHECKPOINT.md` §0; кроки власника — `docs/launch-plan.md` §1, §3. Коміти — з префіксом
  `[skip render]` (інакше автодеплой робочого сервера); «Save, rebuild and deploy» у Render теж розгортає останній коміт гілки.
- **Лише справжні дані в накладній** (`modules/shipments/real-data.ts`): для `carrier.mode === "live"` накладна не створюється
  з підстановкою (`SUBSTITUTE_DATA_CODES`: шаблонна упаковка, коробка без розмірів, шаблонна тара при розрахунковій вазі,
  митний опис відсутній, матеріал товару відсутній — Nova Post підставила б власний, номер виробника ЄС без
  `customs.manufacturerConfirmed`). Одна функція — createWaybill (до `creating`),
  переоформлення (до скасування), preflight. НІКОЛИ не повертати значень «за замовчуванням» для митних даних, матеріалу чи
  упаковки (`DEPRECATED_CUSTOMS_FIELDS`); нова підстановка → новий код + переклад + тест. Тести з живим перевізником —
  хелпер `tests/helpers/real-waybill-data.ts`.
- **Файл налаштувань — розділ `products`** (`settings/transfer-products.server.ts`): митні дані, вага й габарити товарів
  одним файлом (перевизначення застосунку, Shopify не змінюється). Ознака рядка — ОДНА: `shopifyVariantId` | `sku` |
  `product` (+ `variant`); не знайдено / неоднозначно / суперечність рядків → нічого не записано (і налаштування з того
  самого файлу теж); повторний імпорт того самого файлу → «нічого не змінено» (так перевіряємо збереження даних власника).
  Підтвердження власника (`manufacturerConfirmed`, адреса реєстрації, тариф) файлом не змінюються — лише кнопкою.
- **«Налаштування → Готовність до запуску»** (`modules/launch-readiness/`, `components/launch-readiness.tsx`): лише власник,
  лише читання (без запитів до Shopify / Nova Post), без номера договору й ПД. Нове налаштування, яке заповнює власник →
  пункт у `READINESS_CHECKS` + тексти uk/en для кожного стану (тест `tests/pages/launch-readiness.test.ts`).
- Синхронізація: пропущені замовлення — у `finance.reconcile` (`MISSED_ORDER_RECOVERY_DAYS = 14`); проблеми перевірки даних
  відправленого замовлення закриває система (`problems/shipped-orders.server.ts`); тестові замовлення не автоматизуються;
  завершені завдання черги видаляються через 30 днів (`jobs/retention.server.ts`).
- Стабільність: `postgresPoolOptions` (пул 10, keepalive, тайм-аут з'єднання 30 с), `SHOPIFY_GRAPHQL_TIMEOUT_MS = 60 000`,
  `offlineSessionError`, `job.long_running` (15 хв), `JOB_ABANDONED_ERROR` (покинуте завдання з вичерпаними спробами не
  перезапускається).
- Склад і Telegram: «Зібрано» / «Запаковано» — лише без відкритого «Немає товару» (`assertNoOpenMissingItem`);
  `PACKING_ALERT_CODES` (скасування після пакування — одразу власнику); «нове замовлення» для карток і сповіщень — до 14 днів
  від оформлення (`NEW_ORDER_MAX_AGE_MS`).
- **«Звірка з накладними Nova Post»** («Налаштування → Nova Post», лише власник — `settings.manage` + роль owner; щодня її ж
  запускає правило `novaPostCabinet`): розбір GET /shipments — `integrations/carriers/nova-post/shipment-list.ts` (ЛИШЕ дозволені
  поля; з recipient — тільки countryCode; note, tracking[], parcel_description, ПІБ / телефони / адреси одержувача НІКОЛИ не
  читаються), аналіз — `carrier-review/nova-post-review.ts` (чистий), читання й зіставлення — `cabinet.server.ts` (нижче).
  Результат зберігається (`review-state.server.ts`; зміна форми → `REVIEW_STATE_FORMAT`). Правила: значення поля товару — лише
  ОДНЕ (кілька → «різні значення», не заповнюється); матеріал — лише `materialEng`; вага лише показується; HS-код звірка НІКОЛИ
  не заповнює (`REVIEW_AUTO_FILL_FIELDS`); план звужується до полів, які ДОСІ порожні. Реквізити при розбіжності — власнику
  обидва значення (договір / ЄДРПОУ / телефон — останні 4, email — `maskSensitive`); у журнал і аудит — лише назви полів і
  кількості. Матеріал для знайдених варіантів — «Товари» (`products/bulk-material.server.ts`, лише власник, ≤ 500).
  Тести — `tests/carriers/{nova-post-review*,cabinet*,waybill-order-match}.test.ts`, `tests/pages/products.test.ts`.

## Автоматичне налаштування й щоденний самоконтроль (2026-12-28, другий раунд)
- Міграцій немає (остання — 0017), тож копія бази перед оновленням не потрібна: НЕ просити її в власника без технічної
  причини. Службовий стан — рядки `state.*` таблиці `settings` через `settings/app-state.server.ts` (`APP_STATE_KEYS`,
  прив'язка до магазину, `format`); це не налаштування власника; нова форма → `format` + 1; відновлення з копії —
  `backup/restore-rules.ts`.
- **Автоматичне заповнення** (`modules/autoconfig/`): правила `AUTO_RULES` (types.ts), кожне ізольоване; завдання
  `settings.autoconfig` — ≈ 90 с після старту нової версії, далі щогодинна ланка перевіряє, чи якомусь правилу час
  (`dueAutoRules`: успіх — доба, очікування / збій — 1 / 6 / 24 год). МАЄ: заповнювати лише ПОРОЖНЄ й лише значенням із
  джерела (доручення власника, Shopify, прийняті накладні кабінету, НБУ, довідник Nova Post, документація) через наявні
  сервіси (версія, історія, аудит) від `SYSTEM_ACTOR`; `memory` — що вже заповнено: змінене чи очищене людиною НІКОЛИ не
  заповнюється вдруге. НІКОЛИ: HS-коди, вага, розміри й тара (виняток — коробка 40×24×21 із прийнятих накладних), номер договору, підтвердження («виробляємо самі», адреса
  реєстрації — виняток: відповіді власника, `rules-owner.server.ts`), відкриття обліку, режим автоматизації, `NOVA_POST_SHIPMENTS_ENABLED`. Нове правило → `AUTO_RULES` +
  `rules.server.ts` + тексти uk/en `i18n/messages/autoconfig.ts` + рядок у таблиці `docs/launch-plan.md` §2.
- **Матеріал «Steel»** — лише товари WHEELIE BAR (`products/wheelie-bar.ts`: сумнівна назва чи інший матеріал у сусіднього
  варіанта → питання власнику); перевизначення застосунку, замовлення повторно не перевіряються. Матеріал, який уже хтось
  записував (`details.fields` у журналі), правило не повертає. Правило кабінету без кліку заповнює лише країну походження
  (`RULE_FILL_FIELDS`) і юридичну назву — описи й матеріал з накладних лише кнопкою; кирилиця в англійські поля не
  переноситься. Форма товару надсилає показані значення (`shown`): незмінене людиною поле не перезаписується.
- **Курси НБУ** вмикаються правилом `currencyRates` один раз; пропуски від першого замовлення дозавантажує
  `fx/nbu-gaps.server.ts`; розрахунок доставки бере їх, коли свого курсу власника немає (`rates/official-fx.server.ts`).
- **Правила країн:** типові правила, яких людина не змінювала, оновлює й підтверджує `confirmDefaultCountryRules`
  (зміна типового правила в коді доходить до бази сама); формати — libaddressinput Google + документація Nova Post.
- **Відстеження Nova Post** (`nova-post/tracking-sources.ts`, `tracking-fallback.server.ts`): методи full → full_world →
  history → history_world → list; робочий метод пам'ятається для формату номерів (`state.nova_post_tracking`). Статус
  документа (`carriers/document-status.ts`, `basis: "document"`) НІКОЛИ не доводить передачі. Факти документації й
  невідоме — `docs/carrier-api-analysis.md`.
- **Хто платить мито:** `nova-post/customs-fees.ts` (`decideCustomsPayer`) + `customs/customs-fees.server.ts`
  (`resolveCustomsPayer`; довідник `/dictionary/customs-fees/{код}` раз на добу). Одне рішення для накладної, перевірки перед
  створенням, інвойсу, розрахунку Checkout, фінансів і правил країн. DDP власника не змінюється: країна не дозволяє або
  вартість понад межу → DAP + Recipient; довідник не відповів → DDP з позначкою «не підтверджено».
- **Кабінет Nova Post** (`carrier-review/cabinet.server.ts` `refreshCabinet`, лише GET, ≤ 5 × 100): прочитати → зіставити
  (`waybill-order-match.ts`: номер накладної ↔ номер відстеження Shopify; номер замовлення — лише з країною, датою й
  ДОВЕДЕНИМ форматом) → `state.nova_post_cabinet`. Текст clientOrder / customerNumber НІКОЛИ не зберігається й не
  журналюється (лише `valueShape`). Зміна форми результату звірки → `REVIEW_STATE_FORMAT`.
- **Захист від другої накладної** (`shipments/external-waybills.server.ts`): накладна, зроблена поза застосунком (номер із
  Shopify або зіставлена в кабінеті), блокує нову; для справжнього перевізника кабінет має бути прочитаний ≤ 3 хв тому й
  сягати дати замовлення, інакше `duplicate_check_unavailable`. Обхід — лише рішення власника з причиною для показаних номерів.
- **Адреси й зважені посилки:** `splitStreetAndBuilding(address1, countryCode)` повертає й квартиру (`unit`); незрозумілий
  номер → null і попередження ADDRESS_BUILDING_UNCLEAR; нова відмова в `nova-post/mapping.ts` → рядок у
  `components/carrier-problem.ts`. Вага зваженої посилки з ОДНІЄЮ відправленою позицією замінює відсутню вагу товару
  (`lineWeighedAsParcel`); новий запис у `orders.parcel_*` — лише через `applyOrderParcel`.
- **Переоформлення** не скасовує стару накладну, якщо нову відхилили б дані чи правила перевізника
  (`validateShipmentRequest` у `reissue.server.ts`).
- **Повнота замовлень** (`shopify-sync/completeness.server.ts`, `shopify.orders_check`, раз на добу): звірка за id із Shopify,
  пропущені дозавантажуються звичайним `shopify.sync_order` (як нові — лише ≤ 14 днів і невиконані).
- **Фонова робота:** новий ланцюжок → крок у `recurringChainSteps` (production-runtime) + рядок `RECURRING_CHAINS`
  (`jobs/recurring.ts`) + назва в `jobs/labels.ts`; лідер поновлює ланцюжки кожні 30 хв; збій ланки → повтор за 30 с … 1 год.
  Стан — `jobs/status.server.ts` (картка «Фонова робота», `/healthz` → `background`: лише фіксовані слова, часи й кількість
  ВИДІВ завдань; без магазину, номерів, кількості замовлень і назв налаштувань). Перевірка після розгортання — через ≈ 3 хв.
- Симуляція першої доби — `tests/ops/first-day` (імітація Shopify, Nova Post, НБУ на рівні мережі): нове фонове завдання
  має пройти її без записів назовні.

## Перевірка справжніх даних на сервері (`/ops/check`, 2026-12-29)
- `modules/ops/` + `routes/ops-check.tsx`: підписаний POST (Ed25519, 60 с, одноразовий номер; без підпису — 404), окремий актор
  `OPS_ACTOR` лише з правами читання, окреме з'єднання з `default_transaction_read_only`. НІКОЛИ: запис, створення накладних,
  персональні дані у відповіді (тест `tests/ops/server-check`), секрети. `/app/*` не обходить і не змінює.
- Перевірки (`opsInputSchema`): `status`, `cabinet`, `cabinetPages`, `candidates`, `order` (+ `quote`), `packaging` (товари, коробки,
  правила, поля Shopify), `productFields` (HS-коди й матеріал із полів товарів Shopify), `parcels` (розміри й вага накладних кабінету), `whatIf` (ціна й правила з
  припущеними HS-кодом, описом і посилкою — нічого не зберігає). Клієнт — `scripts/ops-check.mjs`; закритий ключ — лише поза
  репозиторієм; новий ключ → рядок у `modules/ops/keys.ts`. Вимкнути — `OPS_ACCESS_DISABLED=true`.
- Після кожного виправлення: розгорнути → дочекатися свого коміту в `/healthz` → повторити перевірку на справжніх даних.

## HS-код WHEELIE BAR за країною (рішення власника, 2026-12-29)
- Одне правило — `products/hs-rule.ts` (`withHsRule`), коди — налаштування `customs.wheelieBarHs` (змінює лише власник:
  «Налаштування → Дані відправника»; файлом не переносяться). Пріоритет: код товару, вписаний у застосунку → правило за країною →
  Shopify. Діє лише для товару, який `classifyWheelieBar` упевнено визнає WHEELIE BAR; інші товари — код НІКОЛИ не заповнюється.
- Позиції замовлення читати лише через `loadLineItems` / `loadLineItemsByOrder` (`mapLineItems`): там код уже за країною. Новий
  читач HS-коду повз них → `withHsRule` з країною одержувача; «бракує HS-коду» в SQL — з `hsRuleVariantIds`.
- Коди (остаточне рішення власника 2026-12-31): США — 9503009900, решта — 8714999000 — для WHEELIE BAR і трьох Mystery Box. Прийняті
  накладні й поля Shopify `trm.uktzed*` містять протилежне — власника попереджено; самостійно коди НЕ міняти й
  НЕ перепитувати: 2027-01-01 власник підтвердив їх ще раз.
  Автоматичне створення на митного брокера НЕ чекає. Ті самі два коди, вписані у варіант, прибрано (`clearRuleCodesFromVariants`, один раз). Тест — `tests/products/hs-rule.test.ts`.

## Погоджено власником — НЕ перепитувати (2027-01-01)
- HS: США — 9503009900, решта — 8714999000. Один WHEELIE BAR — 44×14×7 см, 2–3 — 40×24×21 см. Адреса реєстрації = адреса доставки.
  Вага й SKU — із Shopify. Доставку й мито платить відправник, DDP. Автоматичне створення накладних вимкнене до кінця перевірок.
- Дозволу на накладну #1894 ще НЕМАЄ: створення — лише після окремого «дозволяю».

## Коробка, вага упаковки, митний опис (рішення власника, 2026-12-30)
- **Коробка за складом замовлення** — `packaging/box-rules.ts` (`selectOrderBox`), ОДНА функція для накладної, перевірки, ціни
  Checkout, пакування й Telegram: вибрана людиною → правило власника (`warehouse.boxRules`: `bar`, `bars`, `mysteryBasic`,
  `mysteryPlus`, `mysteryPremium`, `damper`; reason `rule`) → точний підбір (`fits`) → людина. Склад, якого не було в прийнятих накладних, правило НЕ вгадує.
  Нестандартний склад
  (2026-12-31): коробку, яку людина обрала в замовленні, пам'ятає `packaging/box-memory*.ts` (`state.box_memory`; ключ — товар + вага
  одиниці + кількість; reason `remembered`, після правила власника й перед `fits`); склад із правилом не запам'ятовується; список і
  «Забути» — «Налаштування → Упаковка». Новий виклик `selectOrderBox` — лише з `loadBoxMemory`.
  Порожні правила заповнює `boxRules` (`autoconfig/rules-boxes.server.ts`) за габаритами коробок.
- **Mystery Box** — дані власника (розміри, вага) й наповнення зі сторінок товарів: `products/mystery-box.ts`. Відповіді власника
  записує правило `ownerAnswers` (`autoconfig/rules-owner.server.ts`) — кожну один раз; «виробляємо самі» — теж відповідь
  власника. Адреса реєстрації покупця (DE, SK, HU, FR) — адреса доставки (рішення власника 2027-01-01; у відповіді GET /shipments — `registrationAddressParts`).
- **Адреса на два рядки** («12» + «High Street») — `splitAddressLines` (`customs/address-parts.ts`), одна для перевірки й
  накладної. **Відправляти нічого** (`nothingToShip`, Shopify `fulfillment_not_required`) — не проблема й не «чекає накладну»;
  статус не змінюється, накладну блокує перевірка.
- **Вага:** вага товару в Shopify — вага ЗАПАКОВАНОГО товару (документація Shopify; так декларовано прийняті накладні). Вагу
  порожньої коробки додаємо лише коли її вказано; без неї накладна не блокується. Прив'язку «товар ↔ упаковка» Shopify через
  API не віддає (`shippingPackageId` — лише запис).
- **Митний опис WHEELIE BAR** — назва товару (`products/wheelie-bar-description.server.ts`), як у прийнятих накладних; один раз
  на варіант. Інші товари — лише власник. Платник доставки — завжди відправник. Тест — `tests/stage5/box-rules.test.ts`.

## Нотатки для наступних етапів
- Етап 2: Dev Dashboard → Custom Distribution, `shopify app config link`, мінімальні scopes (план у `shopify.app.toml`),
  запит Protected Customer Data, робочий ShopifyGateway (GraphQL Admin API), webhooks orders/*, імпорт старих замовлень,
  ролі через `sessionToken.sub` + `OWNER_SHOPIFY_USER_IDS`, фонова черга на таблиці `jobs`.
- Перевірити `AppDistribution` (зараз `AppStore`, як у шаблоні) для Custom Distribution.
- npm: у `.npmrc` `legacy-peer-deps=true` (обхід бага npm з необов'язковими peer-залежностями vitest).
