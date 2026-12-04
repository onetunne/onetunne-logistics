# Sidekick: інструменти, наміри й готовність до Telegram (етап 7)

Стан (02.12.2026, пакет S7-5): **розширення Sidekick підготовлено й перевірено автотестами** — файли
`extensions/**`, розділ `[sidekick]` у `shopify.app.toml`, генератор `scripts/gen-sidekick-tools.mjs`. Сервер, що
відповідає інструментам, — `POST /api/sidekick/tools/:tool` (S7-2), командний шар — `app/modules/commands` (S7-0, S7-1),
масові операції — `app/modules/bulk-operations` (S7-3), сторінки намірів і кнопка «Запитати Sidekick» — S7-4.
**Нічого з етапу 7 не перевірено на справжньому Sidekick, Nova Post чи основному магазині.** 2026-12-04: Shopify прийняв
версію тестового застосунку з чотирма розширеннями (`shopify app deploy --config test --no-release`, валідація Shopify
пройдена); версію **не випущено**, Sidekick інструменти ще не викликав. Перевірка — `docs/stage7-testing.md`, розділ 2.

**Ліміти розміру (знайдено при deploy, у документації Sidekick їх немає):** `inputSchema` інструмента ≤ 1 KB
(мінімізований JSON), файл схеми наміру ≤ 2 KB. Тому оголошена Sidekick схема — стиснута копія схеми каталогу
(`app/modules/commands/advertised-schema.ts`: без шуму й шаблонів, лише поки не вміщується; останній крок — не
оголошувати поля з `sidekickOmittable`). Сервер і далі перевіряє вхід повною zod-схемою каталогу. Зараз не оголошуються:
`ot_orders_find` — `priority`, `problemCategory`; `ot_bulk_candidates` — `filter.priority`, `filter.delay`,
`filter.problemCategory`; `ot_bulk_stage_filter` — `delay` (усе це є у фільтрі сторінки за посиланням і в намірах).
Файли схем намірів генератор пише мінімізованими.

Джерело правил — `docs/stage7-design.md` (§2 ліміти, §5 інструменти, §6 наміри, §8 персональні дані, §12 Telegram).
Єдине джерело назв, описів і схем — каталог `app/modules/commands/catalog.ts`; `tools.json` і схеми намірів
**генеруються** з нього (`npm run sidekick:tools`), тест `tests/stage7/extensions` перевіряє, що файли в репозиторії
збігаються з виводом генератора, і що ця таблиця має рядок на кожен інструмент і намір.

## 1. Розширення

| Каталог | Тип / ціль | Що містить | Хто пише файли |
|---|---|---|---|
| `extensions/ot-sidekick-data` | `ui_extension`, `admin.app.tools.data` (без інтерфейсу, лише читання) | 16 інструментів даних; `src/index.ts` — крихітний `fetch` на `/api/sidekick/tools/<назва>` (≈ 1,2 КБ, межа Shopify 64 КБ); `instructions.md` | `tools.json`, `src/tool-names.ts` — генератор; toml, `src/index.ts`, `instructions.md` — вручну |
| `extensions/ot-sidekick-actions` | `admin_link`, `admin.app.intent.link`, адреса `/app/bulk/waybills.create` | намір `shipment_create`; підготовчий інструмент `ot_bulk_stage_filter` | схема наміру й `tools.json` — генератор |
| `extensions/ot-sidekick-shipment` | `admin_link`, `admin.app.intent.link`, адреса `/app/sidekick/shipment/{id}` | намір `shipment_edit`; `ot_shipment_stage_action` | те саме |
| `extensions/ot-sidekick-documents` | `admin_link`, `admin.app.intent.link`, адреса `/app/bulk/documents.print` | наміри `packing_slip_create`, `invoice_create` (без власного `tools.json`) | те саме |

Чому розширень дій три, а не одне: у документації Shopify кожне `admin_link` має одну ціль з **однією** адресою `url`,
а наміри з різними адресами оформлено окремими розширеннями (приклад `shopify/InventoryTransfer` create/edit). Кілька
намірів однієї адреси — масив `[[extensions.targeting.intents]]` (документи). Рядок `uid` Shopify CLI дописує в кожен
`shopify.extension.toml` сам під час першого `shopify app dev` / `deploy` — його треба зберегти в репозиторії.

`shopify.app.toml` → `[sidekick] extensions_summary` (обов'язкове поле, якщо є розширення Sidekick; ≤ 256 токенів —
наш бюджет ≤ 700 символів, зараз 359).

## 2. Інструменти

Посилання у відповіді кожного інструмента даних — масив `results` у формі документації Shopify
([build-app-data.md](https://shopify.dev/docs/apps/build/sidekick/build-app-data.md), розділи «Data output with resource
links» і «Data output with embedded app links»; інтеграційний раунд I-B, 02.12.2026):
- сторінка застосунку з тими самими даними — `{ "url": "app://app/<шлях>" }` («use a `url` field (not `uri`), and the
  resource-link `type`, `name`, and `mimeType` fields don't apply»; приклад документації `{ url: 'app://email/123' }`);
  `/app` — наш префікс маршрутів (базову адресу застосунку додає Shopify);
- накладна для дії «змінити накладну» — `{ "type": "resource_link", "uri": "gid://onetunne/Shipment/<uuid>", "name":
  "Waybill of order #1850", "mimeType": "application/shipment" }` (документація: `type`, `uri`, `name`, `mimeType` —
  обов'язкові; `mimeType` «Must match the `type` declared in your app's intent configuration»). Лише `ot_order_status`
  з активною накладною; інших посилань-ресурсів немає (у масової операції, замовлення, партії немає наміру).
Схема сувора (`appPageLinkSchema` | `resourceLinkSchema`, без `_meta`), межа — 4 посилання; межа розміру їх не
вкорочує. Як Shopify розгортає `app://app/…` — перевірка на тестовому магазині (`docs/stage7-testing.md`, крок 2.12).

Скорочення: **Д** — інструмент даних (виклик сервера, лише читання); **П** — підготовчий (працює лише на відкритій
сторінці наміру, змінює стан форми в браузері, нічого не надсилає, крім GET). Бюджет: «каталог» — найбільше SQL-запитів
(`queryBudget`), «виміряно» — S7-1 на PostgreSQL (5 прогонів, демо + 500 замовлень: запитів / найдовше), до цього S7-2
додає 2 запити визначення працівника на кожен виклик. Відповідь кожного інструмента даних ≤ 8 000 символів (S7-1:
найгірший випадок 4 204). Персональні дані — §4 нижче; у стовпці — класи даних відповіді (`DATA_CLASSES`).

| Інструмент | Вид | Призначення | Дозвіл | Джерело (наявний сервіс) | Дані у відповіді | Бюджет: каталог / виміряно | Telegram |
|---|---|---|---|---|---|---|---|
| `ot_orders_find` | Д | Список замовлень за статусом, країною, проблемою, «без накладної», затримкою, датами; «без накладної» (`noWaybill: true`) — лише замовлення, яким ще потрібна накладна: до передачі перевізнику (`PRE_HANDOVER_STATUSES`: paid … packed) і без активної накладної (передані, доставлені, скасовані, імпортовані з Shopify як виконані — ні); кількість та сама, що на сторінці `/bulk/waybills.create` (крім рідкісних станів: запакованого замовлення зі скасованою накладною й перевіреного з накладною creating/unknown — `commands/queries/orders.server.ts`) | `orders.view` | семантика `find_orders` (`runAssistantTool`; `noWaybill: true` звужено — фінальний огляд №1), умови `bulkFilterConditions` / `delayCondition` (S7-3) | номери замовлень, коди статусів і проблем, коди країн, дати, лічильники | 4 / 2 запити, 22 мс | так (етап 8) |
| `ot_order_status` | Д | Одне замовлення: статус, позиції, коди проблем (поле без значення), стан накладної й відстеження, пакування, доступні дії | `orders.view` | `loadOrderAggregate`, `isReissuable`, `problemCategory` | номер, SKU/назва товару, коди, внутрішній id накладної — без номера накладної; посилання-ресурс накладної (`gid://onetunne/Shipment/<uuid>`, `mimeType` `application/shipment`) для наміру `shipment_edit` | 10 / 6, 6 мс | так |
| `ot_problems_summary` | Д | Відкриті проблеми за категорією, кодом і джерелом | `problems.view` | правила `queryProblems` (`problemCategory`, `problemSource`) | коди, лічильники, ≤ 3 номери-приклади | 4 / 2, 3 мс | так |
| `ot_bulk_candidates` | Д | Сухий прогін масової дії: готові / проблемні з причинами, без жодної зміни; `scanTruncated: true` — фільтр охопив понад 5 000 замовлень (`BULK_SCAN_LIMIT`), перевірено лише перші — Sidekick просить звузити фільтр; посилання на `/bulk/waybills.create` — без статусів типового набору виду (paid / awaiting_review / needs_correction; `waybillScopeFilter`, фінальний огляд), числа відповіді — за явним фільтром: «накладні для оплачених» після масової перевірки ведуть на сторінку з готовими | `orders.view` (+ інформативно дозволи виду) | `computeBulkCandidates` (`app/modules/bulk-operations/candidates.server.ts`, той самий перегляд, що сторінка `/bulk/:kind`) | лічильники, коди причин, номери-приклади, `scanTruncated`, посилання на сторінку | 14 / **6, 23 мс** (N+1 усунуто в I-A; ≤ 6 до 1 000 замовлень фільтра, +2 на кожну наступну тисячу, ≤ 14 при 5 000) | так |
| `ot_shipments_overview` | Д | Стан усіх відправлень групами (створюються, чекають передачі, у дорозі, проблеми доставки…) | `orders.view` | дані `pollTracking` / `shipments` | лічильники, номери-приклади, дати | 6 / 3, 4 мс | так |
| `ot_operation_status` | Д | Прогрес і підсумок масової операції: за id (будь-який стан) або остання ПІДТВЕРДЖЕНА людиною (за видом або взагалі; неперевірена перевірка — лише за id; `null` — нічого не підтверджено; фінальний огляд); працівник — лише свої | `orders.view` | `getBulkOperationStatus` (S7-3) | лічильники, коди результатів, номери з помилками, id операції | 4 / 1, 1 мс | так |
| `ot_packing_queue` | Д | Лічильники черги пакування за вкладками й пріоритетом | `packing.perform` | `listPackingQueue` | лише лічильники й години очікування | 10 / 10, 16 мс (лічильники вкладок — з `listPackingQueue`, як на сторінці) | так |
| `ot_stock` | Д | Залишки: підсумок, позиція, низькі залишки, матеріали (без собівартості) | `warehouse.view` | `runWarehouseCommand` (`stock_summary`, `item_stock`, `low_stock`), `listMaterials` | SKU, назви товарів, кількості | 8 / 5, 9 мс | так |
| `ot_production_status` | Д | Виробничі партії (без собівартості й виробника) | `warehouse.view` | `runWarehouseCommand` (`production_status`), `listBatches` | номери партій, SKU, кількості, дати | 6 / 5, 7 мс | так |
| `ot_restock_recommendations` | Д | Рекомендації, що виробляти (`salesPerDay30` / `salesPerDay`) | `warehouse.view` | `runWarehouseCommand` (`recommendations`) | SKU, назви, кількості, дати | 25 / 9, 12 мс | так |
| `ot_form_link` | Д | Посилання на нашу форму складу / виробництва (надходження, брак, інвентаризація, матеріали, партія) — заповнену, де сторінка це вміє: надходження / брак — `/warehouse/items/<id>?op=<форма>&qty=N` (`itemFormPrefillSearch`, `app/lib/form-prefill.ts`), нова партія — `/production/new?product=<id>&qty.<variantId>=N` (`productionPrefill`); інвентаризація, матеріали, надходження з партії — без заповнення. `prefilled: true` — лише коли адреса несе кількість. Нічого не надсилається: людина перевіряє й підтверджує на сторінці | `warehouse.view` (+ дозвіл форми) | `searchStockItemIds`, `OPERATION_PERMISSIONS`, `materialStockPermission`, `itemFormPrefillSearch`, `productionPrefill` | SKU, назва, номер партії, кількість, посилання | 4 / 0, 0 мс | так |
| `ot_finance_summary` | Д | Фінанси за період (шаблон або дати), порівняння | `finance.view`, **лише власник** | `runFinanceCommand("finance_summary")` — числа без змін; аудит `finance.command_executed` з `via` = канал (`sidekick` / `telegram`) | суми зі станом і `profitLabel`, лічильники | 40 / 14, 45 мс | так, лише власнику |
| `ot_finance_order` | Д | Прибуток одного замовлення | `finance.view`, **лише власник** | `runFinanceCommand("finance_order")` | суми зі станом, номер замовлення | 40 / 22, 33 мс | так, лише власнику |
| `ot_finance_breakdown` | Д | Розріз: товари, країни, партнери (код), доставка, витрати на виробництво; партнери — до 30 рядків з `total` (скільки повернула команда) і `truncated` | `finance.view`, **лише власник** | `runFinanceCommand("finance_top" / "finance_partners" / "finance_shipping")`, `loadProductionStats` | суми, SKU/назви, коди партнерів | 40 / 9, 33 мс | так, лише власнику |
| `ot_finance_attention` | Д | Що потребує уваги у фінансах (бракує витрат, незакриті місяці) | `finance.view`, **лише власник** | `runFinanceCommand("finance_attention")` | суми, коди, лічильники | 80 / 59, 68 мс | так, лише власнику |
| `ot_help` | Д | Статті довідки ONE TUNNE (uk/en), ≤ 3 статті | будь-який активний користувач (фінансові статті — лише власнику) | `CuratedKnowledgeBase` (`app/modules/knowledge-base`) | текст статей із репозиторію (без персональних даних), посилання | 1 / 0, 2 мс | так |
| `ot_bulk_stage_filter` | П | На відкритій сторінці `/bulk/:kind`: змінити фільтр / виключити номери; запуск — лише кнопкою людини | `orders.view` (сторінка перевіряє дозволи виду) | `app/hooks/use-staging-tools.ts` (S7-4) | `staged`, код результату, вид | 12 (GET нового перегляду) | ні (лише Sidekick) |
| `ot_shipment_stage_action` | П | На відкритій сторінці відправлення: підсвітити кнопку скасування / переоформлення / звірки / оновлення відстеження | `orders.view` (кнопки — власні дозволи) | `app/hooks/use-staging-tools.ts` (S7-4) | `staged`, код результату, дія | 0 | ні (лише Sidekick) |

Разом: 18 інструментів із 20 дозволених Shopify (16 даних + 2 підготовчі), 2 у резерві.

## 3. Наміри (дії Sidekick)

Кожен намір лише **відкриває нашу сторінку** з уже заповненим фільтром; перевірка, підтвердження й запис — кнопкою
людини на сторінці (сервер повторно перевіряє дозволи й стан). Поля фільтра передаються рядком запиту (`mapTo:
"query_param"`, ключі — ті самі, що читає сторінка: `status`, `country`, `orders`, `category`, `from`, `to`,
`priority`, `delay`); найбільший фільтр (5 статусів, 20 номерів, усі поля) — ≤ 500 символів адреси (тест).

| Намір | Тип / дія Shopify | Адреса | Значення → адреса | Підготовчий інструмент | Розширення |
|---|---|---|---|---|---|
| `shipment_create` | `application/shipment` / `create` | `/app/bulk/waybills.create` | поля фільтра → рядок запиту | `ot_bulk_stage_filter` | `extensions/ot-sidekick-actions` |
| `shipment_edit` | `application/shipment` / `edit` | `/app/sidekick/shipment/{id}` | `value` = GID `gid://onetunne/Shipment/<uuid>` → останній сегмент у `{id}` (`mapTo: "param"`) | `ot_shipment_stage_action` | `extensions/ot-sidekick-shipment` |
| `packing_slip_create` | `application/packing-slip` / `create` | `/app/bulk/documents.print` | поля фільтра → рядок запиту | `ot_bulk_stage_filter` (оголошено в `ot-sidekick-actions`) | `extensions/ot-sidekick-documents` |
| `invoice_create` | `application/invoice` / `create` | `/app/bulk/documents.print` | поля фільтра → рядок запиту | `ot_bulk_stage_filter` (оголошено в `ot-sidekick-actions`) | `extensions/ot-sidekick-documents` |

Разом 4 наміри з 5 дозволених; 5-й — у резерві (за рішенням власника, напр. `application/return`).
Схеми намірів не мають `required` (Shopify відхиляє), мають `$ref` на канонічну схему типу (`…/v1/application/<тип>.json`).
**НЕВІДОМО до перевірки на тестовому магазині:** чи приймає Shopify наші поля фільтра на типі-заглушці
`application/shipment`; як Shopify передає масив у `query_param` (ми розраховуємо на «через кому»; інакше сторінка
покаже «недійсний фільтр», а не всі замовлення); чи пропонує Sidekick `ot_bulk_stage_filter` на сторінці друку, якщо
інструмент оголошено в іншому розширенні.

## 4. Персональні дані (D2)

- **Ніколи** не повертаються: імена, адреси, місто, індекс, телефони, email, примітки, будь-який текст покупця, номери
  накладних і трек-номери. Схеми відповіді суворі (зайве поле = помилка), ключі перевіряються правилом `PII_KEY_RE`;
  тест S7-1 шукає в кожній відповіді засіяні вигадані дані покупців.
- Вхід теж без персональних полів: шукати можна лише за номером замовлення й кодами.
- Суми — лише фінансовим інструментам власника; працівник отримує `owner_only` (403) ще до розбору входу.
- Розширення (`src/index.ts`) нічого не зберігає й не додає: пересилає вхід Sidekick на сервер і повертає відповідь
  або `{ error: { code, message } }`.
- Журнал команд `command_journal` (180 днів): хто, який інструмент, результат, тривалість, розмір відповіді, SHA-256
  входу — без сирого входу, без персональних даних і сум.

## 5. Готовність до Telegram (етап 8 — лише з дозволу власника)

- Інструменти даних уже мають канал `telegram` у каталозі; той самий `executeCommand`, проєкції, межі розміру й журнал
  (`channel = 'telegram'`). Підготовчі інструменти — лише Sidekick (вони працюють на сторінці застосунку).
- Потрібно буде: власна прив'язка користувача Telegram до працівника (підтверджує власник), власний LLM-постачальник і
  бюджет (Sidekick не має зовнішнього API), записувальні команди — лише із серверним одноразовим токеном підтвердження
  (актор + назва команди + SHA-256 входу + строк дії), ніколи з «`confirmed: true`» у повідомленні.
- Бота, webhook і надсилання повідомлень **немає**.

## 6. Як змінити інструмент або намір

1. Змінити каталог `app/modules/commands/catalog.ts` (і за потреби сервер / сторінку).
2. `npm run sidekick:tools` — оновить `tools.json`, `src/tool-names.ts` і схеми намірів; `npm run sidekick:tools -- --check`
   лише порівнює.
3. Додати / змінити рядок у таблицях цього документа.
4. Тести: `npx vitest run tests/stage7` (зокрема `tests/stage7/extensions`; ліміти 1 KB / 2 KB перевіряє
   `extensions.test.ts`, «Shopify deploy size limits»). Генератор падає, якщо схема не вміщується навіть стиснутою, —
   скоротіть описи полів у каталозі або додайте необов'язкове поле в `sidekickOmittable`.
5. Розгорнути на **тестовому** застосунку з `--no-release` (`docs/stage7-testing.md`, розділ 2).
