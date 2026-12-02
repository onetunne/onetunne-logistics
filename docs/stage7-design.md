# Етап 7 — Shopify Sidekick як основний ШІ (проєкт і контракти)

Документ для власника (розділи 0–1, 14) і для розробників (решта). Слова **МАЄ** / **НІКОЛИ** означають правило, яке
перевіряє автотест. Основа — звіт про можливість `docs/stage7-handoffs/feasibility/report.md` (офіційна документація
Shopify, прочитана 02.12.2026) і рішення ведучого `docs/stage7-handoffs/feasibility/decisions.md` (D1–D15, обов'язкові).
Усе, чого документація Shopify **не** підтверджує, позначено **НЕВІДОМО (тестовий магазин)** — це перевіряє власник за §14.

Позначки стану (як в етапах 5–6): **реалізовано** — працює й перевірено автотестами; **лише демо**; **робочий режим з
імітацією API**; **заплановано**. Стан на 02.12.2026 (пакети S7-0…S7-5 й інтеграційний раунд I-A / I-B, §15):
**реалізовано** командний шар і 16 інструментів даних, ендпоінт Sidekick, масові операції зі сторінками й кнопками входу,
клієнт App Bridge (кнопка «Запитати Sidekick», наміри, підготовчі інструменти, сторінка відправлення, заповнення форм),
чотири розширення Shopify з генератором `tools.json`, база знань uk/en, журнал команд (міграція 0014). Перевірено
автотестами на PGlite і PostgreSQL 16 (`tests/stage7`) і E2E у демо (`npm run test:e2e:stage7` — масові операції; у демо
Sidekick і App Bridge немає). **Нічого з етапу 7 не перевірено на справжньому Shopify, Sidekick, App Bridge, Nova Post чи
основному магазині**: розширення ще не розгорталися; поведінка Sidekick, App Bridge і токенів — за документацією й
імітацією (§17). Попереду — фінальний незалежний огляд і PR #7.

---

## 0. Коротко для власника (один екран)

1. **Sidekick (вбудований ШІ Shopify) стає основним помічником.** Власного ШІ-чату й платних ШІ-сервісів немає. Ви
   пишете Sidekick в адмінці Shopify — він викликає «інструменти» нашого застосунку й відповідає. Кнопка «Запитати
   Sidekick» з'являється в застосунку лише там, де Sidekick доступний (у демо її немає).
2. **Sidekick лише читає й готує.** Він може показати замовлення, проблеми, залишки, партії, фінанси (лише вам) і
   **відкрити потрібну сторінку застосунку з уже заповненим фільтром або формою**. Будь-яку зміну (створити накладні,
   скасувати, переоформити, прийняти товар, виправити дані) підтверджуєте **ви або працівник кнопкою на нашій сторінці**.
   Так вимагає Shopify («Keep data extensions read-only… the merchant confirms the change») — і так безпечніше.
3. **Масові дії — до 500 замовлень за раз:** перевірка → «готові N / проблемні M (чому)» → **одне** підтвердження саме
   цього списку → фонова черга → прогрес і підсумок → проблемні пропускаються й показуються списком → дублікатів немає
   (одна активна накладна на замовлення). Одночасно — одна операція кожного виду. Масову сторінку відкриває Sidekick або
   кнопки «Масові дії» на сторінках «Замовлення», «Проблеми», «Накладні», «Комплектація».
4. **Права ті самі, що в застосунку.** Кожен виклик перевіряється на нашому сервері. Фінанси — **лише власнику**;
   працівник отримає відмову навіть через Sidekick.
5. **Персональні дані покупців Sidekick не отримує**: ні імен, ні адрес, ні міст/індексів, ні телефонів, ні email, ні
   приміток, ні номерів накладних/трекінгу. Лише номери замовлень, коди країн, коди проблем, кількості, (вам) суми.
6. **Журнал команд** — кожен виклик (хто, який інструмент, результат, тривалість) зберігається 180 днів без персональних
   даних і сум.
7. **Що невідомо до вашої перевірки (§14):** чи доступний Sidekick на вашому тарифі/регіоні, чи розуміє українську, чи
   працюють розширення в мобільному Shopify, чи підходить Custom distribution, чи правильно Shopify відкриває наші
   посилання й наміри (§17). Тому спершу — **тестовий магазин**, не основний; реальні накладні не створюються
   (`NOVA_POST_SHIPMENTS_ENABLED` не вмикається).
8. **Telegram/WhatsApp** не можуть «говорити» з Sidekick (зовнішнього API немає). Для них готуємо той самий каталог
   команд у нашому сервері (етап 8 — лише з вашого дозволу, зі своєю прив'язкою користувачів і підтвердженнями).
9. **Що вже працює, а що ні.** Локально (автотести + демо): масові операції повністю — перевірка → одне підтвердження →
   прогрес → підсумок, без дублікатів (у демо — тестовий перевізник); відповіді інструментів, права, відсутність
   персональних даних, журнал — автотестами з імітацією Shopify. **Ще жодного разу не перевірено:** справжній Sidekick,
   розгортання розширень, App Bridge у вашій адмінці, мобільний застосунок. Це — ваша перевірка на тестовому магазині
   (`docs/stage7-testing.md`, розділ 2).

---

## 1. Що Sidekick може і чого не може (офіційні джерела)

Джерела (усі прочитано з відповіддю 200, 02.12.2026):
[SK] https://shopify.dev/docs/apps/build/sidekick.md ·
[DATA] https://shopify.dev/docs/apps/build/sidekick/build-app-data.md ·
[ACT] https://shopify.dev/docs/apps/build/sidekick/build-app-actions.md ·
[LAUNCH] https://shopify.dev/docs/api/app-home/latest/apis/user-interface-and-interactions/sidekick-api.md ·
[TOOLS] https://shopify.dev/docs/api/app-home/latest/apis/user-interface-and-interactions/tools-api.md ·
[GA] https://shopify.dev/changelog/sidekick-app-extensions-available-today.md ·
[INTENT-ONLY] https://shopify.dev/changelog/sidekick-can-now-invoke-app-intents-without-tools.md ·
[FULLPAGE] https://shopify.dev/changelog/app-intents-on-admin-app-intent-link-now-open-as-a-full-page-navigation.md ·
[DIST] https://shopify.dev/docs/apps/launch/distribution.md ·
[TOKENS] https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens.md ·
[IDTOK] https://shopify.dev/docs/apps/build/authentication-authorization/id-tokens.md ·
[AI] https://shopify.dev/docs/apps/build/ai.md ·
[IPAL] https://shopify.dev/docs/apps/build/dev-dashboard/ip-allowlist.md ·
[SHIP-TYPE] https://raw.githubusercontent.com/Shopify/app-intent-types/main/types/application-shipment.md.
Недоступні під час дослідження: help.shopify.com (403), JSON-схеми extensions.shopifycdn.com (403), довідка цілей
`admin.app.intent.*` (404).

| Можливість | Офіційно | Що це означає для нас |
|---|---|---|
| Розширення Sidekick (дані й дії) | **Так, загальнодоступно** з 17.06.2026 [GA]; без прев'ю й дозволів [INTENT-ONLY] | Нічого не треба просити в Shopify. |
| Інструменти даних `admin.app.tools.data` | **Так, з обмеженнями**: без інтерфейсу, лише читання, ≤ 1 с, ≤ 4 000 токенів [DATA], [SK] | 16 наших інструментів читання (§5). Виклик іде з пісочниці `https://extensions.shopifycdn.com` на наш сервер. |
| Дії (наміри) `admin.app.intent.link` | **Так**: лише відкривають сторінку застосунку з даними; типи — з фіксованого списку Shopify [ACT] | 4 наміри (§6): накладні (створити/змінити), пакувальні листи, інвойси. Для складу й виробництва типів немає → посилання `app://app/…` на наші форми. |
| Інструменти сторінки (`shopify.tools.register`) | **Так**: лише оголошені заздалегідь у `tools.json`; працюють, поки відкрита сторінка наміру [TOOLS], [ACT] | 2 «підготовчі» інструменти (§5): лише змінюють фільтр/вибір на сторінці. |
| Кнопка «Запитати Sidekick» (Launch API) | **Так**: повідомлення ≤ 5 500 символів, без прихованого контексту; Shopify відхиляє «дії із замовленнями», масові зміни, збір даних [LAUNCH] | Кнопка лише ставить питання; показується, якщо `isEnabled()`; у демо її немає. |
| Зміни даних самим Sidekick | **Ні** для інструментів даних; лише через дію, яку підтверджує людина [SK], [ACT] | Усі записи — кнопкою на нашій сторінці (D11). |
| Вікно підтвердження від Shopify | **Немає** (лише вимога політики) | Власне підтвердження: перегляд на сервері, прив'язаний до людини, списку й часу + кнопка (§7, §10). |
| Фільтрація інструментів за правами працівника | **НЕВІДОМО**; ID token лише ідентифікує людину [TOKENS] | Кожен виклик перевіряється на сервері (`sessionToken.sub` → актор → дозволи). |
| Наш наявний реєстр ШІ / MCP-сервер | **Ні** («Existing MCP servers can't be reused directly») [DATA] | `tools.json` генерується з каталогу `app/modules/commands/catalog.ts`. |
| Зовнішній API Sidekick (Telegram/WhatsApp) | **Ні** [AI] | Наш командний шар + власна прив'язка особи (етап 8, §12). |
| Таблиці/прогрес у вікні Sidekick | **Ні** («doesn't currently render custom UI») [DATA] | Прогрес — на нашій сторінці й через `ot_operation_status`. |
| Завантаження бази знань у Sidekick | **Не задокументовано** | Наша база довідки + інструмент `ot_help` + `instructions.md` (§13). |
| Custom distribution, тариф/регіон, українська, мобільний застосунок | **НЕВІДОМО** | Перевірка на тестовому магазині (§14). |
| Дослівні цифри фінансів у відповіді | **Не гарантовано** («typically as a text summary») [ACT] | Кожна фінансова відповідь має посилання на сторінку з тими самими числами (D1). |

Чого не буде (і найближча альтернатива) — коротко з report.md §4: Sidekick з Telegram (→ наш командний шар); запис з
інструмента даних (→ намір + кнопка); власні типи намірів (→ посилання `app://app/…` на наші форми); дії над `shopify/Order`
(→ `application/shipment`); запуск із готовою командою «створи накладні» (→ кнопка лише ставить питання); прогрес у
Sidekick (→ наша сторінка); довгі синхронні операції в інструменті (→ фонова черга); гарантована українська й дослівні
цифри (→ структуровані входи, посилання на наші сторінки).

---

## 2. Ліміти (`app/modules/commands/limits.ts`)

| Ліміт | Shopify (офіційно) | Наш бюджет (суворіший) | Константа |
|---|---|---|---|
| Інструментів на застосунок (дані + дії разом) | 20 | 18 використано, 2 у резерві | `SIDEKICK_LIMITS.maxTools` |
| Намірів на застосунок | 5 | 4 використано, 1 у резерві | `SIDEKICK_LIMITS.maxIntents` |
| Назва / опис інструмента | 64 / 512 символів | назва `/^[a-z][a-z0-9_]*$/`, префікс `ot_`; опис ASCII англійською | `toolNameMaxChars`, `toolDescriptionMaxChars`, `TOOL_NAME_RE` |
| Час відповіді | дані 1 с, дії 3 с | p95 серверного часу інструмента даних ≤ 700 мс | `dataResponseMs`, `actionResponseMs`, `SIDEKICK_BUDGETS.dataToolP95Ms` |
| Розмір відповіді | 4 000 токенів (≈ 16 000 символів) | ≤ 8 000 символів (кирилиця й невідомий токенізатор) | `responseMaxTokens`, `SIDEKICK_BUDGETS.responseMaxChars` |
| Рядок запиту (адреса наміру) | 500 символів | адреса наміру ≤ 500 — передаємо фільтр, не список id | `queryStringMaxChars`, `SIDEKICK_BUDGETS.intentUrlMaxChars` |
| Опис розширення / `extensions_summary` / `instructions.md` | 256 / 256 / 2 048 токенів | `extensions_summary` ≤ 700 символів, `instructions.md` ≤ 5 500 символів | `SIDEKICK_BUDGETS.*` |
| Тіло запиту до `/api/sidekick/tools/:tool` | — | ≤ 8 КБ (більше → 413) | `requestBodyMaxBytes` |
| SQL-запитів одного інструмента | — | бюджет кожного інструмента (§5), стеля 80 | `queryBudget`, `queryBudgetCeiling` |
| Пакет UI-розширення | 64 КБ | `src/index.ts` — крихітний `fetch` без zod і без імпорту `app/` | `uiExtensionBundleMaxBytes` |
| ID token | 1 хвилина | — | `idTokenLifetimeMs` |
| Повідомлення Launch API | 5 500 символів | лише фіксовані питання розділу | `launchMessageMaxChars` |
| Shopify CLI | ≥ 3.90.0 (дані), ≥ 3.94.0 (шаблон дії) | `npx @shopify/cli@latest` (D8) | `cliMinVersion`, `cliActionMinVersion` |
| Масова операція | — | ≤ 500 замовлень (D4); перегляд дійсний 15 хв | `BULK_MAX_ITEMS`, `PREVIEW_TTL_MS` |
| Журнал команд | — | 180 днів (D5) | `JOURNAL_RETENTION_DAYS`, `BULK_RETENTION_DAYS` |
| Списки у відповідях | — | замовлень ≤ 20, груп проблем ≤ 20, позицій складу ≤ 20, посилань ≤ 4, назви ≤ 80 символів | `RESPONSE_LIST_LIMITS`, `RESPONSE_TITLE_MAX_CHARS` |

Межі списків узгоджені з бюджетом 8 000 символів тестом (`tests/stage7/catalog-limits.test.ts`, «response budget»).

---

## 3. Архітектура (report.md §3 з урахуванням D1–D15)

```
Shopify Admin (веб)
 ├─ Sidekick ── пісочниця https://extensions.shopifycdn.com ──► extensions/ot-sidekick-data/src/index.ts (S7-5)
 │                                                              fetch POST /api/sidekick/tools/<назва> (JSON)
 │                                                              (Authorization: ID token додає Shopify)
 ├─ Намір Sidekick ─► повна навігація ─► /app/bulk/<вид> | /app/sidekick/shipment/<id> (S7-3, S7-4)
 │                                       (вбудована сторінка: useSidekickIntent + підготовчі інструменти;
 │                                        запис — дія React Router після кліку людини)
 └─ Наш застосунок /app/* ─► кнопка «Запитати Sidekick» → shopify.sidekick.launch() (S7-4)

Сервер (server.mjs → React Router)
  routes/sidekick-tool.tsx           /api/sidekick/tools/:tool (поза /app і /demo; OPTIONS → loader, POST → action) S7-2
    1) Origin ∈ {https://extensions.shopifycdn.com, origin SHOPIFY_APP_URL}, інакше 403 — ДО authenticate.admin
    2) authenticate.admin(request) → { sessionToken, cors }
    3) непорожній sessionToken.sub, інакше 403
    4) resolveShopifyActor(db, sub, OWNER_SHOPIFY_USER_IDS) → ServiceContext (locale "en")
    5) назва — інструмент даних каталогу (інакше 404 ДО читання тіла); тіло ≤ 8 КБ (413), JSON (400)
    6) modules/commands/dispatch.server.ts — канал "sidekick", лише інструменти даних каталогу            S7-1
    7) відповідь ≤ 8 000 символів → cors(json); рядок command_journal на КОЖЕН результат
  modules/commands/                  catalog.ts, limits.ts, types.ts (S7-0); dispatch, journal, projections,
                                     queries/* (S7-1) → наявні сервіси (runAssistantTool, runWarehouseCommand,
                                     runFinanceCommand, queryProblems, listPackingQueue, …)
  modules/bulk-operations/           перегляд → підтвердження (CAS) → завдання bulk.operation → наявний сервіс
                                     на кожне замовлення → прогрес                                         S7-3
  modules/knowledge-base/            статті uk/en + пошук для ot_help                                       S7-1
  таблиці: command_journal, bulk_operations, bulk_operation_items (міграція 0014, S7-0)

Клієнт (вбудований застосунок, S7-4)
  lib/app-bridge.client.ts           перевірений доступ до window.shopify (sidekick, intents, tools)
  components/ask-sidekick.tsx        кнопка «Запитати Sidekick» (у components/layout.tsx, лише /app)
  hooks/use-sidekick-intent.ts       намір: request.value → response.ok / closed (одна відповідь)
  hooks/use-staging-tools.ts         ot_bulk_stage_filter, ot_shipment_stage_action (shopify.tools.register)
  hooks/use-form-prefill.ts          заповнення форм складу (правила — lib/form-prefill.ts)
  pages/sidekick-shipment.tsx        сторінка наміру shipment_edit
Розширення (S7-5): extensions/ot-sidekick-{data,actions,shipment,documents} (§6); tools.json і схеми намірів генерує
  scripts/gen-sidekick-tools.mjs (npm run sidekick:tools) з каталогу
```

Принципи:
- **Жодного дублювання бізнес-логіки** (D11): накладні — `createWaybill`/`cancelWaybill`/`reissueWaybill`/
  `reconcileShipment`; дані замовлення — `updateOrderData`, `acceptSuggestion`, `validateOrderById`; Shopify —
  `requestShopifyResync`; відстеження — `refreshShipmentTracking`; склад — `runWarehouseCommand` (читання) і наявні
  форми з потоком preview → confirmed; фінанси — `runFinanceCommand`; друк — наявні сторінки `/picking/print` і
  `/picking/labels`. Нові модулі S7-1 — лише запити читання й проєкції (без правил).
- **Команди не змінюють даних із Sidekick** (D11, D13): канал `sidekick` має лише інструменти даних (read) і дій (stage);
  `confirmed: true` раннерів асистента/складу/фінансів НІКОЛИ не передається з каналу `sidekick`.
- **Окремий маршрут**, бо `getRequestContext` повертає 404 поза `/app`/`/demo`, а `isSameOrigin` відхилив би origin
  пісочниці. `server/sidekick-context.server.ts` повторно використовує `getProductionRuntime`, `authenticate.admin`,
  `resolveShopifyActor`. `authenticate.admin` сам відповідає на OPTIONS 204 і ставить `Access-Control-Allow-Origin: *`
  для чужого origin (`ensure-cors-headers.mjs`) — тому НАШ список дозволених origin перевіряється раніше. `*` прийнятний:
  автентифікація — токен у заголовку, не cookie.
- **Розподіл застосунку** — лишається `AppDistribution.AppStore` (D15): `ShopifyAdmin` прибрав би `sessionToken`.
- **Демо**: Sidekick і App Bridge відсутні; масові операції працюють (обробка «насосом» під час опитування прогресу, D6);
  тестовий перевізник — лише демо (D7).

---

## 4. Маршрути й файли

Маршрути (`app/routes.ts`, додано S7-0; сторінки монтуються двічі — `/demo/*` і `/app/*`, усі нові — до `:section`):

| Маршрут | Файл | /demo | Власник реалізації | Призначення |
|---|---|---|---|---|
| `api/sidekick/tools/:tool` | `routes/sidekick-tool.tsx` | **немає** (поза макетами) | S7-2 | Інструменти даних Sidekick (§4.1) |
| `bulk/:kind` | `pages/bulk-operation.tsx` | так | S7-3 | Масова операція / друк частинами (§7) |
| `operations/:operationId` | `pages/operation-status.tsx` (сторінка прогресу) | так | S7-3 | Прогрес операції (§7.6) |
| `sidekick/shipment/:shipmentId` | `pages/sidekick-shipment.tsx` | **немає** (лише `/app`) | S7-4 | Сторінка наміру `application/shipment edit` (§6) |

Файли, які S7-0 створив заглушками (501 після перевірки доступу), — усі замінено власниками пакетів:

| Файл | Пакет | Стан | Що є |
|---|---|---|---|
| `app/routes/sidekick-tool.tsx` | S7-2 | **реалізовано** | loader: OPTIONS (передпольотний), GET/HEAD → 405; action: POST, PUT/PATCH/DELETE → 405; `SIDEKICK_REQUEST_BODY_MAX_BYTES` (§4.1) |
| `app/server/sidekick-context.server.ts` | S7-2 | **реалізовано** | `SIDEKICK_EXTENSIONS_ORIGIN`, `isAllowedSidekickOrigin`, `getSidekickContext` (Origin → середовище → `authenticate.admin` → `sub` → актор), `respondToSidekickPreflight`, `sidekickJson` / `sidekickError`, `allowedOriginCors`, `SIDEKICK_LOCALE` = "en" |
| `app/modules/bulk-operations/digest.server.ts` | S7-0 | **реалізовано** | `bulkIdsSha256` (§7.3) |
| `app/modules/bulk-operations/operations.server.ts` | S7-3 | **реалізовано** | `previewBulkOperation`, `confirmBulkOperation`, `cancelBulkOperation`, `processBulkOperationChunk`, `failBulkOperation`, `purgeBulkOperations` |
| `app/modules/bulk-operations/status.server.ts` | S7-3 | **реалізовано** | `getBulkOperationStatus` → `ToolOutput<"ot_operation_status">["operation"]`, `getBulkOperationDetail`, `activeOperationForKind` |
| `app/pages/bulk-operation.tsx` | S7-3, I-A | **реалізовано** | перевірка → одне підтвердження → прогрес на тій самій адресі; намір Sidekick і `ot_bulk_stage_filter`, розбір `?intent=` (I-A) |
| `app/pages/operation-status.tsx` | S7-3 | **реалізовано** | сторінка прогресу (лічильники, кожен елемент — номер і код), оновлення loader кожні 2 с; «насос» демо (§7.4) |
| `app/pages/sidekick-shipment.tsx` | S7-4 | **реалізовано** (лише `/app`) | панель Sidekick над наявною карткою замовлення (loader і action `order-detail`), `ot_shipment_stage_action` |

Нові модулі поза заглушками — §3 і §15.

### 4.1. `POST /api/sidekick/tools/:tool` (S7-2) — контракт

- Методи: React Router передає `OPTIONS`, `GET`, `HEAD` ресурсного маршруту в **loader**, решту — в action.
  `OPTIONS` (передпольотний) — loader: спершу Origin, потім `authenticate.admin` відповідає 204 з CORS; рядок журналу `ok`
  з actor null, `response_chars` і `input_sha256` null. `POST` — action. `GET`/`HEAD`/`PUT`/`PATCH`/`DELETE` → 405
  (`Allow: POST, OPTIONS`) ДО перевірки Origin і без `authenticate.admin`; журнал `method_not_allowed` (лише коли Shopify
  налаштовано). Перевірено через `createRequestHandler`.
- Порядок POST: Origin → Shopify налаштовано / середовище → `authenticate.admin` → `sub` → актор → назва інструмента →
  тіло → `executeCommand`. Тіло неавтентифікованого запиту не читається.
- Origin: точний збіг з `https://extensions.shopifycdn.com` або origin `SHOPIFY_APP_URL` (схема + хост + порт). Немає /
  інший → 403 **до** `authenticate.admin` (тест: шпигун не викликаний), журнал `origin_denied` (actor null).
- Без ключів Shopify / бази → 503 `unavailable` (журнал `error`, якщо база доступна; інакше лише лог без тексту помилки).
- `authenticate.admin` кинув `Response` (401 тощо) → та сама відповідь + CORS, журнал `unauthenticated`.
- Порожній `sessionToken.sub` → 403 `unauthenticated` (НЕ «невідомий працівник»).
- Тіло > 8 КБ → 413 `too_large` (читання з межею, незалежно від Content-Length); не JSON → 400 `invalid_input`.
- `:tool` не з каталогу або не `kind: "data"` → 404 `unknown_tool` ДО читання тіла (у журнал — назва `unknown`, сирий текст
  не пишеться).
- Далі — `executeCommand` (§5.0); коди → HTTP: ok 200 · invalid_input 400 · forbidden / owner_only 403 · not_found 404 ·
  too_large (відповідь) 500 · error 500 (повідомлення `error.generic` англійською, без SQL і параметрів).
- Тіло помилки — `{ error: { code, message } }` (`toolErrorBody` S7-1); 413 — код `too_large` з власним текстом про тіло
  запиту.
- Відповідь: `application/json; charset=utf-8`, `Cache-Control: no-store`, `nosniff`, CORS від `cors()` з
  `authenticate.admin`. Відповіді до автентифікації (405, 503, 500) дозволеному origin пісочниці — з
  `Access-Control-Allow-Origin: *`; 403 `origin_denied` — без CORS; кинута бібліотекою відповідь (401 тощо) отримує ACAO,
  якщо бібліотека його не поставила.
- Журнал — рядок на КОЖЕН результат (§9): відмови до диспетчера пише маршрут (`origin_denied`, `unauthenticated`,
  `method_not_allowed`, 413, недійсний JSON, передпольотний `ok`), решту — `executeCommand`.
- Аналога в `/demo` немає (тест). Тести — `tests/stage7/endpoint` (з імітацією й зі справжньою
  `@shopify/shopify-app-react-router` без мережі).

---

## 5. Каталог інструментів (`app/modules/commands/catalog.ts`)

18 з 20 (16 даних + 2 дій), 2 у резерві. Кожен запис: назва, англійський опис (для вибору Sidekick), вид, канали,
дозвіл, `ownerOnly`, ризик, суворі zod-схеми входу/виходу, класи даних, бюджет SQL-запитів, сервіси-джерела, сторінка
застосунку з тим самим змістом. Каталог не імпортує сервер/базу/React — його читає генератор `tools.json` (S7-5).
Повні схеми — у коді; нижче — суть.

### 5.0. Виконання (`modules/commands/dispatch.server.ts`, S7-1)

`executeCommand(ctx, { channel, name, input })` → `{ ok: true, output, chars }` | `{ ok: false, code: ToolErrorCode, httpStatus }`:
1. Інструмент є в каталозі, канал дозволений (`channels`), для `sidekick` — лише `kind: "data"`; інакше `unknown_tool`.
2. Дозвіл: `ownerOnly` → **першим** `requireFinance(ctx, "view")` (роль owner + `finance.view`; підроблений працівник із
   `finance.view` → `owner_only` 403); `permission: null` → актор має ≥ 1 дозволу (вимкнений працівник — `forbidden`);
   інакше `can(actor, permission)`.
3. Вхід — `tool.input.safeParse` (помилка → `invalid_input`, у відповіді лише шляхи полів, без значень).
4. Виконання наявним сервісом (`source.reuses`) або запитом читання S7-1 (`source.newQuery`); номер замовлення —
   `normalizeOrderNumber`; посилання — масив `results` (§6, «Посилання»): `appLink(path)` → `{ url: appLinkUrl(path) }`,
   накладна — `shipmentLink(id, orderNumber)`. Обробник отримує канал (`HandlerCall { channel }`).
5. Вихід — `tool.output.parse` (суворо; невідповідність = помилка програміста → `error`, лог лише коду).
6. Розмір JSON ≤ 8 000 символів, інакше `too_large` (проєкції МАЮТЬ тримати межі `RESPONSE_LIST_LIMITS`, назви ≤ 80);
   `fitToBudget` вкорочує лише списки поруч із `truncated` або `sample…`, не змінює чисел і НІКОЛИ не вкорочує `results`.
7. Повертає також `durationMs`, `responseChars`, `operationId?` і сам пише рядок журналу (`opts.journal: false` вимикає).

Дозвіл `confirmed: true` НІКОЛИ не передається з диспетчера; записувальні команди асистента/складу/фінансів у каналі
`sidekick` недосяжні (тест S7-1).

### 5.1. Таблиця інструментів

Скорочення: **Д** — дані (`ot-sidekick-data`, `admin.app.tools.data`), **П** — підготовчі (дії, `ot-sidekick-actions`,
`shopify.tools.register` на сторінці наміру). Канали: S — sidekick, T — telegram (етап 8, після дозволу власника).
Класи даних (`DATA_CLASSES`) — §8. Бюджет — найбільше SQL-запитів (`queryBudget`); у дужках — виміряно на PostgreSQL
(S7-1, `ot_bulk_candidates` — I-A); до цього ендпоінт додає 2 запити визначення працівника (§18, S7-2).

| # | Назва | Вид | Канали | Дозвіл | Ризик | Вхід (головне) | Вихід (головне) | Бюджет | Джерело |
|---|---|---|---|---|---|---|---|---|---|
| 1 | `ot_orders_find` | Д | S, T | `orders.view` | read | status[], country, problemCategory, problemCode, hasProblems, noWaybill, delay, placedFrom/To, priority, limit ≤ 20 | total, truncated, orders[{orderNumber, status, countryCode, placedOn, priority, waybill, openProblems, problemCodes ≤ 3, delay}], results | 4 (2) | `runAssistantTool` (`find_orders` — та сама семантика фільтрів), `queryProblems`; новий `commands/queries/orders.server.ts`; `noWaybill: true` звужено до `PRE_HANDOVER_STATUSES` (§18, фінальний огляд) |
| 2 | `ot_order_status` | Д | S, T | `orders.view` | read | orderNumber | статус, країна, позиції (SKU, назва, к-сть), проблеми (код, поле, категорія, джерело, чи є пропозиція), накладна (id, стан, перевізник, статус відстеження, передано/доставлено), пакування, доступні дії, results (картка `{url}`; накладна — `resource_link` `gid://onetunne/Shipment/<uuid>` з mimeType `application/shipment`) | 10 (6) | `loadOrderAggregate`, `findActiveShipment`, `isReissuable`, `problemCategory`; новий `queries/order-status.server.ts` |
| 3 | `ot_problems_summary` | Д | S, T | `problems.view` | read | category, source, severity, country, limit ≤ 20 | totalOpen, orders, byCategory, groups[{code, category, source, severity, count, orders, withSuggestion, sampleOrderNumbers ≤ 3}], results | 4 (2) | `queryProblems`; новий `queries/problems.server.ts` |
| 4 | `ot_bulk_candidates` | Д | S, T | `orders.view` (+ інформативно дозволи виду) | read | kind (5 видів), filter, docs | matched, ready, blocked, overLimit, sampleReady, blockedByReason[{code, count, samples}], allowed, missingPermissions, parts, scanTruncated, results (сторінка `/bulk/<вид>` з фільтром, `{url}` без mimeType; для `waybills.create` — без статусів типового набору, `waybillScopeFilter`, §18) | 14 (6 — I-A; ≤ 14 при 5 000 замовлень) | `computeBulkCandidates` (`bulk-operations/candidates.server.ts` — той самий перегляд, що сторінка; передумови `createWaybill` / `validateOrderById` / `requestShopifyResync` / `refreshShipmentTracking` / друку); проєкція `queries/bulk-candidates.server.ts` |
| 5 | `ot_shipments_overview` | Д | S, T | `orders.view` | read | country, carrierCode | groups[{group, count, samples ≤ 10}], trackingEnabled, lastTrackingCheckAt, results | 6 (3) | дані `pollTracking`/`shipments`; новий `queries/shipments.server.ts` |
| 6 | `ot_operation_status` | Д | S, T | `orders.view` (свої; власник — усі) | read | operationId (будь-який стан) або kind / без входу — остання ПІДТВЕРДЖЕНА (неперевірена перевірка — лише за id; §18, фінальний огляд) | operation{id, kind, status, startedBy (роль), itemCount, counts, часи, errorCode, skippedByReason, failedSamples} \| null, results (`/bulk/<вид>?operation=<id>`) | 4 (1) | `bulk-operations/status.server.ts` (S7-3) |
| 7 | `ot_packing_queue` | Д | S, T | `packing.perform` | read | country | tabs[{tab, count}], urgent, high, oldestWaitingHours, results | 10 (10) | `listPackingQueue` (лише лічильники; вкладки — як на сторінці) |
| 8 | `ot_stock` | Д | S, T | `warehouse.view` | read | mode summary/item/low/materials, sku/barcode, limit | summary (кошики й рівні), item (збіги з резервами й планом), low (≤ 20), materials (≤ 20) — без собівартості | 8 (5) | `runWarehouseCommand` (`stock_summary`, `item_stock`, `low_stock`), `listMaterials` |
| 9 | `ot_production_status` | Д | S, T | `warehouse.view` | read | batchNumber або status / overdueOnly | одна партія (без собівартості й виробника) або список ≤ 20 | 6 (5) | `runWarehouseCommand` (`production_status`), `listBatches` |
| 10 | `ot_restock_recommendations` | Д | S, T | `warehouse.view` | read | limit, model, color | settings, items[{sku, назва, quantity, salesPerDay30, salesPerDay, available, inProduction, planned, coverDays, stockOutDate}] | 25 (9) | `runWarehouseCommand` (`recommendations`; `velocity*` перейменовано — §8) |
| 11 | `ot_form_link` | Д | S, T | `warehouse.view` (+ дозвіл форми) | read | form (6 видів), sku/barcode/batchNumber, quantity | outcome ready/needs_reference/not_found/ambiguous/forbidden, item, quantity, prefilled, missingPermission, results (наша форма: `/warehouse/items/<id>?op=<форма>&qty=N` або `productionPrefill`; `prefilled` — лише коли адреса несе кількість) | 4 (0) | `searchStockItemIds`, `OPERATION_PERMISSIONS`, `materialStockPermission`; новий `queries/form-links.server.ts` |
| 12 | `ot_finance_summary` | Д | S, T | `finance.view`, **лише власник** | read | period (шаблон або {from,to} ≤ 366 дн.), currency, compare | `{ result: FinanceSummaryResult, results }` без змін | 40 (14) | `runFinanceCommand("finance_summary")` |
| 13 | `ot_finance_order` | Д | S, T | `finance.view`, **лише власник** | read | orderNumber, currency | `{ result: FinanceOrderResult, results }` | 40 (22) | `runFinanceCommand("finance_order")` |
| 14 | `ot_finance_breakdown` | Д | S, T | `finance.view`, **лише власник** | read | dimension top_products/top_countries/partners/shipping/production, period, productionPeriod 30/90/365 | `{ dimension, result: FinanceTopResult \| FinancePartnersResult \| FinanceShippingResult \| production_costs, results }` (partners — ще `total`, `truncated`, ≤ 30 рядків, `capPartners`) | 40 (9) | `runFinanceCommand("finance_top" / "finance_partners" / "finance_shipping")`, `loadProductionStats(…, { actor })` |
| 15 | `ot_finance_attention` | Д | S, T | `finance.view`, **лише власник** | read | — | `{ result: FinanceAttentionResult, results }` | 80 (59, ≤ 70 мс) | `runFinanceCommand("finance_attention")` |
| 16 | `ot_help` | Д | S, T | будь-який активний користувач | read | query 2–200, language uk/en, topic | articles ≤ 3 [{slug, title, summary ≤ 600, language, topic}], results | 1 (0) | новий `app/modules/knowledge-base/search.ts` (замість `NullKnowledgeBase`) |
| 17 | `ot_bulk_stage_filter` | П | S | `orders.view` (сторінка перевіряє дозволи виду) | stage | поля фільтра, excludeOrderNumbers ≤ 50, clear | staged, outcome, kind, readyCount | 12 (GET перегляду сторінки) | `app/hooks/use-staging-tools.ts` (S7-4) |
| 18 | `ot_shipment_stage_action` | П | S | `orders.view` (кнопки — свої дозволи) | stage | action cancel/reissue/reconcile/refresh_tracking | staged, outcome, action | 0 | `app/hooks/use-staging-tools.ts` (S7-4) |

Правила для всіх інструментів даних: відповідь має в `results` посилання `{ url: "app://app/<шлях>" }` на сторінку,
що показує те саме (`appPage`);
**НІКОЛИ** — запис у базу (крім рядка журналу), виклик перевізника чи Shopify Admin API із записом.

Особливі правила:
- **`ot_bulk_candidates` (waybills.create):** `createWaybill` створює накладну лише для статусу `awaiting_review`
  (замовлення пройшло перевірку). «Оплачені» (статус `paid`) — заблоковані з кодом `blocked.status` і підказкою спершу
  виконати `orders.revalidate` (посилання). Посилання на `/bulk/waybills.create` — без статусів, які вже охоплює
  типовий набір виду (paid / awaiting_review / needs_correction; `waybillScopeFilter`, фінальний огляд): «для оплачених»
  після масової перевірки веде на сторінку з готовими; числа відповіді — за явним фільтром. Перевізник без
  `createShipment` або без перевізника → усі `blocked.carrier_not_configured` / `blocked.no_carrier` (у робочому
  режимі без `NOVA_POST_SHIPMENTS_ENABLED=true` так і буде — D7). Заповненість даних
  відправника — та сама перевірка, що в `createWaybill` (експортований `missingShipperFields`, I-A). Розглядається не
  більше `BULK_SCAN_LIMIT` = 5 000 замовлень; більше → `scanTruncated: true` (Sidekick просить звузити фільтр — опис
  інструмента й `instructions.md`).
- **`ot_finance_attention`** використовує `loadFinanceDashboard` (≈ 71 запит): S7-1 МАЄ виміряти p95 на PostgreSQL; якщо
  > 700 мс — полегшений шлях або відмова від інструмента (рядок у §18). Виміряно (S7-1): 59 запитів, ≤ 70 мс —
  полегшений шлях не потрібен.
- **`ot_form_link`** (S7-4, I-B): надходження / брак — `/warehouse/items/<id>?op=<форма>&qty=N` (`itemFormPrefillSearch`);
  нова партія — `/production/new?product=<id>&qty.<variantId>=N` (`productionPrefill`); без кількості — лише відкриває
  форму; інвентаризація, матеріали, надходження з партії — без заповнення. Чисті правила — `app/lib/form-prefill.ts`
  (хук `app/hooks/use-form-prefill.ts` реекспортує). Форма нічого не надсилає сама; підтвердження — наявний потік
  preview → confirmed; `receive_production` лишається `assistantRisk: "critical"` (людина підтверджує завжди).

### 5.2. Покриття списку команд власника

| Команда власника | Як виконується через Sidekick | Де підтвердження |
|---|---|---|
| Створити накладну (одне замовлення) | `ot_order_status` → намір `shipment_create` (фільтр `orders=1850`) | кнопка на `/bulk/waybills.create` |
| Накладні масово / для країни / для оплачених | `ot_bulk_candidates` (kind `waybills.create`, filter country; для оплачених — без фільтра статусу (типовий набір), спершу `orders.revalidate`) → намір `shipment_create` | перегляд «готові/проблемні» → одна кнопка → черга |
| Переоформити / скасувати накладну | `ot_order_status` (gid накладної, mimeType `application/shipment`) → намір `shipment_edit` → `ot_shipment_stage_action` | кнопка на `/sidekick/shipment/:id` (наявні `reissueWaybill` / `cancelWaybill`) |
| Друк накладних (етикеток) та інвойсів | намір `packing_slip_create` / `invoice_create` → `/bulk/documents.print` | частини ≤ 50 (листи, інвойси) / ≤ 25 (етикетки) → наявні сторінки друку |
| Замовлення без накладних | `ot_orders_find` (`noWaybill: true` — лише до передачі перевізнику, без активної накладної) | — (читання) |
| Перевірити статуси всіх відправлень | `ot_shipments_overview` (+ посилання на `/bulk/shipments.refresh_tracking`) | оновлення зараз — кнопка |
| Пошук замовлень | `ot_orders_find`, `ot_order_status` за номером (пошуку за іменем/адресою немає — D2) | — |
| Перевірка адрес / індексів / телефонів | `ot_problems_summary` (category address/phone/contact), `ot_order_status` (коди й поля, без значень) | — |
| Пропозиції виправлень | `ot_order_status.problems[].hasSuggestion` + посилання на картку | «Прийняти» на картці (`acceptSuggestion`) |
| Редагування після підтвердження | посилання на картку замовлення | форма картки (`updateOrderData`, `expectedVersion`) |
| Масове виправлення однозначних помилок | `ot_bulk_candidates` (kind `orders.revalidate`) → посилання `/bulk/orders.revalidate` | одна кнопка → `validateOrderById(…, "bulk")` кожного |
| Повторна синхронізація з Shopify | `ot_bulk_candidates` (kind `orders.resync`) → `/bulk/orders.resync` | одна кнопка → `requestShopifyResync` кожного |
| Проблемні й затримані замовлення | `ot_problems_summary`; `ot_orders_find` (`hasProblems`, `delay`) | — |
| Списки за текстовим критерієм | Sidekick перетворює запит на фільтри `ot_orders_find` | — |
| Залишки, резерви, матеріали | `ot_stock` (summary / item / low / materials) | — |
| Виробничі партії, рекомендації | `ot_production_status`, `ot_restock_recommendations` | — |
| Складські операції, створення/отримання партій | `ot_form_link` → наша форма з заповненням | наявний preview → confirmed на формі |
| Скільки заробили за місяць | `ot_finance_summary` (`thisMonth` / `lastMonth`) | — (лише власник) |
| Прибуток замовлення | `ot_finance_order` | — (лише власник) |
| Середня вартість доставки | `ot_finance_breakdown` (`shipping`) | — (лише власник) |
| Найприбутковіший товар | `ot_finance_breakdown` (`top_products`) | — (лише власник) |
| Витрати на виробництво | `ot_finance_breakdown` (`production`) | — (лише власник) |
| Фінансовий звіт | `ot_finance_summary` (з `compare`) + `ot_finance_attention` + посилання на «Звіти» (знімки) | — (лише власник) |
| Прогрес масової операції | `ot_operation_status` | — |
| Як зробити …? | `ot_help` | — |

---

## 6. Наміри й розширення (`INTENTS` у catalog.ts; `extensions/ot-sidekick-*`)

4 з 5 (обережне припущення: кожна пара тип × дія — окремий намір; **НЕВІДОМО**).

Розширення (S7-5): **одне розширення даних і три розширення дій**. У документації кожне `admin_link` має одну ціль з
однією `url`, тож наміри з різними адресами — окремі розширення (приклад InventoryTransfer create/edit); кілька намірів
однієї адреси — масив `[[extensions.targeting.intents]]`.

| Розширення | Тип / ціль | Адреса | Наміри | Підготовчі інструменти |
|---|---|---|---|---|
| `ot-sidekick-data` | `ui_extension` (`api_version = "2026-10"`), `admin.app.tools.data` | — (`fetch` POST на `/api/sidekick/tools/<назва>`; ID token додає Shopify) | — | — (16 інструментів даних у `tools.json`) |
| `ot-sidekick-actions` | `admin_link`, `admin.app.intent.link` | `/app/bulk/waybills.create` | `shipment_create` | `ot_bulk_stage_filter` |
| `ot-sidekick-shipment` | `admin_link`, `admin.app.intent.link` | `/app/sidekick/shipment/{id}` | `shipment_edit` | `ot_shipment_stage_action` |
| `ot-sidekick-documents` | `admin_link`, `admin.app.intent.link` | `/app/bulk/documents.print` | `packing_slip_create`, `invoice_create` | — (без `tools.json`; чи пропонує Sidekick тут `ot_bulk_stage_filter` — **НЕВІДОМО**) |

`tools.json`, `src/tool-names.ts` і `<намір>.schema.json` генерує `npm run sidekick:tools` з каталогу (**НІКОЛИ** не
редагувати вручну; `-- --check` порівнює з репозиторієм, тест `tests/stage7/extensions`). `shopify.extension.toml` і
`instructions.md` — вручну; рядок `uid`, який допише Shopify CLI, зберігати в репозиторії. `shopify.app.toml` →
`[sidekick] extensions_summary` (359 символів). У `tools.json` немає `outputSchema` (документація показує лише `name`,
`description`, `inputSchema`).

| id | Тип / дія | Адреса | Значення (усі поля необов'язкові) | Підготовчі інструменти |
|---|---|---|---|---|
| `shipment_create` | `application/shipment` / `create` | `/app/bulk/waybills.create` | фільтр (`BULK_FILTER_SHAPE`) | `ot_bulk_stage_filter` |
| `shipment_edit` | `application/shipment` / `edit` | `/app/sidekick/shipment/{id}` | `id` (GID `gid://onetunne/Shipment/<uuid>` → останній сегмент у шлях, mapTo param) | `ot_shipment_stage_action` |
| `packing_slip_create` | `application/packing-slip` / `create` | `/app/bulk/documents.print` | фільтр | `ot_bulk_stage_filter` |
| `invoice_create` | `application/invoice` / `create` | `/app/bulk/documents.print` | фільтр | `ot_bulk_stage_filter` |
| (резерв) | `application/return` / `create`? | — | — | рішення власника |

Правила:
- Схеми значень НЕ мають `required` (Shopify відхиляє); значення — `z.object(BULK_FILTER_SHAPE)` без `.strict()`:
  поля канонічного типу Shopify ігноруються сторінкою (тест). У згенерованих схемах (`<намір>.schema.json`) поля фільтра —
  `mapTo: "query_param"` з `fieldName` = ключ `BULK_FILTER_QUERY_KEYS`; `{id}` — верхнє `value` з `mapTo: "param"`;
  наміри створення — без `value`; `required` вилучено скрізь.
- Поля фільтра передаються рядком запиту з ключами `BULK_FILTER_QUERY_KEYS` (`status`, `country`, `orders`, `category`,
  `from`, `to`, `priority`, `delay`); найбільший фільтр (5 статусів, 20 номерів, усі поля) + шлях ≤ 500 символів (тест).
  Серіалізація — `bulkFilterToQuery`, розбір — `bulkFilterFromQuery` (недійсне значення → помилка, а не «усі замовлення»).
- Документи `documents.print`: рядок `docs=` має пріоритет; інакше — за типом наміру `INTENT_DOCUMENTS`
  (packing-slip → лист + етикетки; invoice → інвойс; shipment → етикетки).
- Сторінка наміру читає `shopify.intents.request.value` (`useSidekickIntent`; на сервері — `?intent=` лише при першому
  завантаженні) і відповідає один раз; **шлях сторінки не змінюється** під час потоку (зміна шляху тихо закриває намір,
  [ACT]) — прогрес через параметр запиту або стан компонента; хук нічого не навігує. `complete` надсилає рівно одне поле
  (`operationId` або `shipmentId`, uuid у нижньому регістрі), інше не надсилається.
  - `/bulk/:kind` (I-A): `response.ok({ operationId })` — автоматично після успішного підтвердження людиною й лише поки
    намір чекає (`?operation=` сам по собі не відповідає); «Закрити без змін» → `response.closed()`; `documents.print`
    операції не має — лише «Закрити без змін». `ot_bulk_stage_filter` реєструється на сторінці; після підтвердження —
    `operation_started`. У демо й без наміру панелі Sidekick немає.
  - `/sidekick/shipment/:id` (S7-4): «Повернутися до Sidekick» (`response.ok({ shipmentId })`) — кнопкою людини після
    успішної дії (поточна активна накладна, після переоформлення — нова, або вихідна); «Закрити без змін» →
    `response.closed()`; `ot_shipment_stage_action` лише підсвічує наявну кнопку картки.
- `?intent=` на сервері (I-A, `bulk-operations/intent-param.ts`): за документацією — JSON `{action, type, value, data}`
  ([ACT], «Read the incoming intent»); беремо лише `type` + `action` → намір каталогу ЦІЄЇ сторінки (url
  `/app/bulk/<вид>`), далі `INTENT_DOCUMENTS`; ≤ 4 096 символів, `JSON.parse` у try/catch, сувора схема, інакше намір
  ігнорується. Поля фільтра з `data` НЕ читаються: у наших схемах вони `mapTo: "query_param"` і приходять окремими
  параметрами запиту (Intents API, розділ `request`) → `bulkFilterFromQuery`. Коротка форма `?intent=<id>` — лише для
  наміру цієї сторінки; `docs=` має пріоритет.
- Чи приймає Shopify додаткові поля фільтра на типі-заглушці `application/shipment` ([SHIP-TYPE]: лише `id`,
  `additionalProperties: true`) — **НЕВІДОМО** до `shopify app deploy --no-release` (§14, крок 10).

**Посилання з інструментів даних** (I-B; [DATA], розділи «Data output with resource links» і «Data output with embedded
app links»): масив `results` (≤ 4; межа розміру його НІКОЛИ не вкорочує), елементи двох суворих форм:
- сторінка застосунку — `{ url: "app://app/<шлях>" }` (`appPageLinkSchema`, `appLinkUrl`): «use a `url` field (not `uri`),
  and the resource-link `type`, `name`, and `mimeType` fields don't apply»; приклад документації `{ url: 'app://email/123' }`;
  `/app` — наш префікс маршрутів (базову адресу застосунку додає Shopify); підписів сторінок немає;
- ресурс для ланцюжка «дані → намір» — `{ type: "resource_link", uri: "gid://onetunne/Shipment/<uuid>", name, mimeType:
  "application/shipment" }` (`resourceLinkSchema`, `shipmentLink`): усі чотири поля обов'язкові, `mimeType` = тип наміру
  з `RESOURCE_LINK_TYPES` (інакше схема відхиляє), без `_meta`, `name` — фіксований англійський підпис. Лише накладна в
  `ot_order_status`; gid `Order` / `BulkOperation` не використовуються (для них немає наміру), сторінки `/bulk/…` — без
  `mimeType` (наміри створення не мають `value`; Sidekick пропонує їх за `instructions.md`).
Чи відкриває Shopify `app://app/<шлях>` як `/app/<шлях>`, чи показує посилання `{url}` і чи пропонує `resource_link`
намір `shipment_edit` — **НЕВІДОМО** (§17).

---

## 7. Масові операції (`modules/bulk-operations`, S7-3; таблиці `bulk_operations`, `bulk_operation_items`)

### 7.1. Види (`BULK_KINDS`, `BULK_KIND_PERMISSIONS`)

| Вид | Дозволи (сторінка й кожна частина) | Кандидати (поточний стан + фільтр) | Сервіс елемента | Результати елемента |
|---|---|---|---|---|
| `waybills.create` | `orders.bulk` + `waybills.create` | не скасовані без активної накладної; готові — `awaiting_review` без блокерів | `createWaybill(ctx, orderId, { source: "bulk" })` | created/recovered → `done`; already_exists → `already_exists`; blocked → `skipped` `blocked.<reason>`; rejected → `failed` `carrier_rejected`; not_created → `failed` `carrier_not_created`; unknown → `failed` `carrier_unknown_outcome` (звірка на картці); DomainError → `failed` `<code>` |
| `orders.revalidate` | `orders.bulk` + `orders.edit` | `VALIDATABLE_STATUSES` без активної накладної | `validateOrderById(ctx, orderId, "bulk")` (лише однозначні автовиправлення з історією) | без блокуючих → `done` `validated`; лишились блокуючі → `skipped` `needs_manual`; статус/накладна → `skipped` `blocked.status` / `blocked.waybill_active` |
| `orders.resync` | `orders.bulk` + `orders.edit` | джерело Shopify, не скасовані | `requestShopifyResync(ctx, orderId)` | queued → `done` `queued`; not_shopify / no_shop / demo → `skipped` з тим самим кодом |
| `shipments.refresh_tracking` | `orders.bulk` + `waybills.create` | активна накладна `created` з номером, перевізник підтримує відстеження, не доставлено | `refreshShipmentTracking(ctx, shipmentId)` | `done` `refreshed`; waybill.notActive / tracking.notSupported → `skipped`; tracking.carrierUnavailable → `failed` `carrier_unavailable` |
| `documents.print` (синхронний, без рядка) | `packing.perform` + `orders.view` | як друк у черзі пакування | наявні `/picking/print?ids=…&docs=…`, `/picking/labels?ids=…` | частини `DOCUMENT_PART_SIZE` (50 / 50 / 25), порядок — `sortOrderIdsLikeQueue` |

Коди результату — `^[a-z][A-Za-z0-9_.]{0,79}$` (CHECK у базі): ніколи текст перевізника, помилки SQL чи даних покупця.

### 7.2. Автомат станів (`BULK_TRANSITIONS`)

```
previewed ──confirm (CAS)──► queued ──worker (CAS)──► running ──► completed | completed_with_errors
    │                           │                        │
    ├─► cancelled               ├─► cancelled            ├─► cancelled (решта pending → skipped "cancelled")
    └─► expired (> 15 хв)       └─► failed               └─► failed (напр. actor_forbidden)
елемент: pending ──► done | skipped | failed | already_exists   (кінцеві; змінює лише обробник, CAS WHERE status='pending')
```
- Кожен перехід операції — `UPDATE … SET status, version = version + 1 WHERE id = ? AND status = ? AND version = ?`.
- CHECK у базі: кінцевий стан ⇔ `finished_at`; `queued/running/completed*` ⇒ `confirmed_at`; `running/completed*` ⇒
  `started_at`; `error_code` лише для `failed`; `item_count` 1…500; `expires_at > created_at`; результат елемента ⇔ не
  `pending`.
- **Одна queued/running кожного виду** — частковий унікальний індекс `bulk_operations_one_active_per_kind_uq`
  (порушення під час підтвердження → відповідь `busy`, операція лишається `previewed`). Переглядів — скільки завгодно.
- `completed_with_errors` — якщо хоча б один елемент `failed` або `skipped`; інакше `completed`.

### 7.3. Перегляд і прив'язка підтвердження (D11)

Перегляд (дія сторінки `intent=preview`): дозволи виду → кандидати з ПОТОЧНОГО стану за фільтром мінус виключені →
впорядкування `(placed_at, order_number)` → перші ≤ 500 готових стають елементами `pending` (seq 1…n), решта готових —
`counts.overflow`, заблоковані — `counts.blockedByReason`. Одна транзакція: рядок `bulk_operations` (`previewed`, актор
`actor.id` і роль, вид, нормалізований фільтр + виключення, `ids_sha256`, `item_count`, `counts`,
`expires_at = now + 15 хв`) + елементи. 0 готових → рядка немає (сторінка показує лише причини).

`ids_sha256` = `bulkIdsSha256(ids)` (`digest.server.ts`, **реалізовано**): id → нижній регістр → без повторів →
сортування → `join("\n")` → SHA-256 (UTF-8) → hex.

Підтвердження (дія `intent=confirm`, поля `operationId`, `idsSha256`, `version`) у транзакції з `FOR UPDATE`:
операція є → **той самий актор** (інакше `other_actor`, 403) → `previewed` (інакше `not_previewed`) → не прострочена
(інакше CAS → `expired`, відповідь `expired`) → `version` збігається (`stale`) → надісланий відбиток = збережений =
відбиток елементів (`digest_mismatch`) → дозволи виду (`forbidden`) → для `waybills.create` перевізник уміє створювати
(інакше кнопка вимкнена ще на перегляді, сервер повторює перевірку) → CAS `previewed → queued` (`confirmed_at`) →
`enqueueJob(tx, "bulk.operation", { operationId }, { dedupeKey: "bulk:<operationId>" })` → `writeAudit("bulk.confirmed",
{ kind, itemCount })`. Подвійне підтвердження → одна операція (CAS). Список не перераховується: кожен елемент під час
обробки сам перевіряє свій стан (сервіси ідемпотентні).

Видимий список (фінальний огляд): панель підтвердження показує ВЕСЬ прив'язаний список — елементи перевірки в порядку
`seq`, ≤ 500 (`BulkPreview.readyOrders`: id, номер, статус; без персональних даних) — розкривний блок «Замовлення цього
списку (N)», відкритий при N ≤ 20 (DataTable; на 320 px — картки). Біля кожного — «Не включати»: GET на той самий шлях
із номером у `?exclude=` (інші параметри зберігаються, `operation` прибирається) → нова перевірка з новим відбитком; при
50 виключених (`BULK_MAX_EXCLUDED`) посилання зникають із поясненням. «Виключено вручну» в підсумку фільтра — посилання
«Повернути #N». Список приходить із відповіді дії `intent=preview` (без JS / під час SSR — «Готуємо список для
підтвердження…»).

### 7.4. Обробка (завдання `bulk.operation`)

- CAS `queued → running` (`started_at`) або продовження `running` (відновлення після збою); `cancelled` → решта `pending`
  → `skipped` `cancelled`, кінець.
- **Збережений актор**, не `SYSTEM_ACTOR`: роль і дозволи відновлюються з `actor_id` без створення рядка працівника
  (`resolveShopifyActorReadOnly` у `server/context.server.ts`, I-A; імпорт динамічний — статичний дав би цикл модулів);
  демо — `DEMO_ACTORS` за id. Перед КОЖНОЮ частиною — дозволи
  виду; бракує → решта `skipped` `forbidden`, операція `failed` `actor_forbidden`.
- Частина: ≤ `BULK_CHUNK_SIZE` (20) елементів у порядку `seq`, новий елемент не починається після
  `BULK_CHUNK_DEADLINE_MS` (20 с); між елементами — перевірка скасування; результат — `UPDATE … WHERE status = 'pending'`;
  `counts` оновлюються. Помилка одного елемента не зупиняє інших (`failed` з кодом; непередбачена — `error`, лог без SQL).
- Лишилися `pending` → завдання ставить себе знову (dedupe); інакше — кінцевий стан.
- Збій посеред обробки → повтор завдання; елемент, оброблений без запису результату, повторно дає `already_exists`
  (`createWaybill`: одна активна накладна, стабільний `carrierReference`) — дублікатів немає (тест PostgreSQL).
- `jobs.last_error` — лише `jobErrorMessage`.
- Демо (D6): обробника черги немає — кожен запит прогресу `/demo/operations/:id` обробляє ≤ `DEMO_PUMP_MAX_ITEMS` (5)
  елементів цієї операції (лише в демо; у робочому режимі GET нічого не змінює).

### 7.5. Скасування

Той самий актор або власник: `previewed → cancelled`; `queued → cancelled` + усі `pending` → `skipped` `cancelled` (та
сама транзакція); `running → cancelled` — обробник на наступній перевірці переводить решту `pending` у `skipped`
`cancelled`; елемент, що вже обробляється, завершується й записує свій справжній результат.

### 7.6. Прогрес і зберігання

`/operations/:operationId` (сторінка прогресу: лічильники й кожен елемент — номер і код; той самий origin,
`getRequestContext`) і `ot_operation_status` повертають
`ToolOutput<"ot_operation_status">["operation"]` (`getBulkOperationStatus`): працівник — лише свої (чужа = «не знайдено»),
власник — усі. За id — операція будь-якого стану; «остання» (без id, за видом або взагалі) — найновіша ПІДТВЕРДЖЕНА
(`confirmed_at` не null; порядок `confirmed_at` ↓, `id` ↓); неперевірені перевірки (`previewed` / `expired`, скасовані до
підтвердження) — лише за id; нічого не підтверджено → `null` (фінальний огляд). `?operation=<id>` на `/bulk/:kind`
показує прогрес лише видимої ПІДТВЕРДЖЕНОЇ операції цього виду (`confirmedOperationIdOfKind`); для неперевіреної
перевірки — звичайна сторінка з підтвердженням. Сторінка `/bulk/:kind` опитує прогрес (без зміни шляху під час
наміру); банер «зайнято» не показується для власної операції, прогрес якої на сторінці; кінцевий стан прогресу → один
`revalidate()` loader; поки прогрес на сторінці, нова
перевірка автоматично не створюється (I-A). Щоденне завдання `commands.purge` (перше планування — `ensureJobWorker` у
`server/production-runtime.server.ts`): видаляє `command_journal` старші за 180 днів, кінцеві операції (з елементами — каскад) з
`finished_at` старшим за 180 днів, позначає `expired` прострочені перегляди.

### 7.7. Кнопки входу «Масові дії» (I-A, `bulk-operations/entry-links.server.ts`)

Група посилань у вмісті сторінок: «Замовлення» — `waybills.create`, `orders.revalidate`, `orders.resync`; «Проблеми» —
`orders.revalidate`; «Накладні» — `waybills.create`, `shipments.refresh_tracking`; «Комплектація» — `documents.print`.
Посилання — лише для видів, на які в людини є дозволи (`BULK_KIND_PERMISSIONS`, у loader). Фільтр сторінки переноситься
лише при точному відповіднику КОЖНОГО активного фільтра (інакше — без фільтра; пошук не переноситься): «Замовлення» —
статус, країна; «Проблеми» (відкриті) — категорія, країна; «Комплектація» — вкладка статусу, пріоритет, країна;
«Накладні» — без фільтра. На 320 px група переноситься (E2E).

---

## 8. Персональні дані (D2)

- **НІКОЛИ** не повертаються жодним інструментом: імена, адреси, місто, індекс, телефони, email, примітки, будь-який
  текст покупця, номери накладних і трек-номери. Таких класів у `DATA_CLASSES` немає взагалі.
- Дозволено: номери замовлень, коди країн ISO, коди статусів/проблем/причин, назви полів (без значень), кількості, дати,
  SKU/назви товарів/номери партій (дані магазину), внутрішні uuid, суми — **лише фінансовим інструментам власника**.
- Схеми виходу суворі (allowlist-проєкція): зайве поле = помилка. Жоден ключ не збігається з `PII_KEY_RE`
  (`finance/core/details.ts`: name|email|phone|address|city|zip|postal|street|note|comment|customer|recipient), крім
  `name` посилання-ресурсу (фіксований англійський підпис). Тому `velocity30/velocity` команди `recommendations`
  у відповіді — `salesPerDay30/salesPerDay` (ключ «…city»).
- Вхід теж без персональних полів: пошуку за іменем/адресою/телефоном немає (лише номер замовлення й коди).
- Назви товарів обрізаються до 80 символів; текст статей довідки — лише з репозиторію (без персональних даних).
- Тест S7-1: сканування КОЖНОЇ відповіді на засіяні вигадані значення (імена, адреси, телефони, email) і ключі.

---

## 9. Журнал команд (`command_journal`, S7-1 `journal.server.ts`, пише S7-2 на КОЖЕН результат)

| Поле | Тип | Правило |
|---|---|---|
| `id` | bigserial | — |
| `at` | timestamptz | час запиту |
| `channel` | text | `sidekick` \| `telegram` \| `whatsapp` (CHECK) |
| `tool` | text | назва з каталогу або `unknown`; CHECK `^[a-z][a-z0-9_]{0,63}$` (сирий текст запиту не пишеться) |
| `actor_id`, `actor_role` | text, text | обидва null (відмова до автентифікації) або обидва задані; роль owner/staff |
| `outcome` | text | `JOURNAL_OUTCOMES`: ok, invalid, forbidden, not_found, unknown_tool, too_large, origin_denied, unauthenticated, method_not_allowed, error |
| `duration_ms` | int ≥ 0 | від приходу запиту до відповіді |
| `response_chars` | int ≥ 0 \| null | довжина тіла відповіді |
| `input_sha256` | char(64) \| null | SHA-256 канонічного JSON входу (ключі за абеткою рекурсивно, масиви як є, без пробілів); не JSON — SHA-256 сирого тіла; без тіла — null |
| `operation_id` | uuid \| null | для `ot_operation_status` |

Без сирого входу, тексту запиту, персональних даних і сум (тест S7-1). Передпольотний `OPTIONS` (204) — рядок `ok` з
actor null і порожніми `response_chars` / `input_sha256` (S7-2); відмови до диспетчера пише маршрут, решту —
`executeCommand`. Записи змін і далі — `audit_log` наявних раннерів
(`finance.command_executed` тощо). Індекси: `at` (зберігання), (`actor_id`, `at`), (`tool`, `at`). Зберігання 180 днів
(§7.6). Журнал дозволяє також міряти бюджет 1 с ([DATA]: розширення даних може викликатися пошуком адмінки частіше,
ніж у чаті).

---

## 10. Підтвердження й права

1. Інструменти даних — лише читання; інструменти дій — лише стан форми на клієнті (тест S7-4: жодного не-GET `fetch`).
2. Запис — лише дія React Router нашої сторінки після кліку людини: `getRequestContext` (`authenticate.admin`, перевірка
   Origin React Router), дозвіл на сервері, наявний сервіс.
3. Масові операції — §7.3 (актор + вид + відбиток + фільтр + 15 хв + CAS).
4. Склад/виробництво — наявні форми з preview → confirmed; `confirmed: true` раннерів НІКОЛИ не надходить із Sidekick.
5. Права: `sessionToken.sub` → `resolveShopifyActor` (власник — `OWNER_SHOPIFY_USER_IDS` або роль owner; вимкнений
   працівник — без дозволів); порожній `sub` → 403. Працівник через Sidekick — рівно свої права (D3), фінанси — ніколи.
6. Перевізник у робочому режимі: без `NOVA_POST_SHIPMENTS_ENABLED=true` перегляд показує `carrier_not_configured`,
   підтвердження вимкнене (D7); тестовий перевізник — лише демо.

---

## 11. Фінанси через Sidekick (D1)

- Лише власник: `requireFinance(ctx, "view")` **першим** у диспетчері; потім `runFinanceCommand` (теж перевіряє;
  аудит `finance.command_executed` з `via: "sidekick"` — `financeVia(channel)`, I-B; telegram → "telegram", інше →
  "command").
- Числа передаються **без змін** у полі `result` (той самий об'єкт, що `runFinanceCommand(...).data`; виняток —
  `finance_partners`: ще `total`, `truncated`, не більше 30 рядків, I-B): стан
  (actual/partial/forecast/missing/…), `profitLabel` (`profitLabelFor`), період, валюта; `null` лишається `null`;
  **жодної арифметики** в командному шарі (лише `production_costs` — проєкція `ProductionStats.costs` без обчислень).
- «Чистий прибуток» — лише коли `profitLabel = net_profit` (закриті місяці з усіма витратами).
- Кожна відповідь має посилання на сторінку з тими самими числами (`/finance/pnl`, `/finance`, картка замовлення).
- F8: `modules/commands` не імпортує `INTERNAL_POSTING_FUNCTIONS` / внутрішніх модулів (тест-сканер S7-1).
- Затримка: важка панель (≈ 71 запит) не повинна стояти за 1 с без вимірювання (§5.1, `ot_finance_attention`).
- `instructions.md` (S7-5): «quote values exactly as given, never compute, round or convert; null means no data; say
  'Net profit' only when profitLabel is net_profit; give the app link».

---

## 12. Готовність до Telegram (етап 8 — лише з дозволу власника)

- Той самий каталог: інструменти даних мають канал `telegram`; дії (`stage`) — лише Sidekick.
- Власна прив'язка особи: користувач Telegram ↔ працівник (`staff_members`), підтверджена власником (таблиця етапу 8).
- Записувальні команди — лише з **серверним токеном підтвердження**: одноразовий, прив'язаний до актора, назви
  команди, SHA-256 входу й строку дії; без сирого `confirmed: true` з повідомлення.
- Той самий журнал (`channel = 'telegram'`), ті самі проєкції й правила персональних даних, власний LLM-постачальник і
  бюджет — окреме рішення власника (Sidekick не має зовнішнього API).

---

## 13. База знань ONE TUNNE (D14, S7-1)

- Статті uk/en у репозиторії (`app/modules/knowledge-base/articles/*`), без персональних даних: як створити/скасувати/
  переоформити накладну, виправити адресу/телефон, пакування, надходження, партії, закриття місяця, робота з Sidekick.
- Кожна стаття: `slug`, мова, тема (`HELP_TOPICS`), аудиторія `all` | `owner` (фінансові — лише власнику), короткий
  підсумок ≤ 600 символів, посилання на сторінки.
- Пошук — простий (ключові слова/теми, без зовнішніх сервісів), детермінований; результат ≤ 3 статті (S7-1).
  `CuratedKnowledgeBase` (`app/modules/knowledge-base/search.ts`), 16 статей кожною мовою з тими самими `slug`.
- Майбутній ШІ-помічник підтримки (етап 10) використовує ту саму базу (через `integrations/knowledge`).
- Хто пише й затверджує тексти — власник (відкрите питання).

---

## 14. Перевірка власником на тестовому магазині (після фінального огляду; НІКОЛИ не на основному)

**Покроковий посібник — `docs/stage7-testing.md`**: розділ 1 — демо (масові операції без Shopify), розділ 2 — тестовий
магазин і Sidekick, розділ 3 — що надіслати розробнику, розділ 4 — відомі обмеження. Що саме з'ясовує перевірка — §17.
Стисло:
1. `NOVA_POST_SHIPMENTS_ENABLED` і `DEMO_MODE` не додавати; основний магазин не підключати; нових змінних не потрібно.
2. Help Center: тариф, регіон, мова Sidekick; чи підходить основний магазин; IP allowlist ([IPAL], з 20.11.2026 — для
   застосунків, встановлених поза організацією, де їх створено).
3. Shopify CLI ≥ 3.94 через `npx @shopify/cli@latest` (D8); `shopify app config link` — лише **тестовий** застосунок
   (окремий `shopify.app.test.toml` + розділ `[sidekick]`); `npm run sidekick:tools -- --check`.
4. `shopify app deploy --no-release` → без помилок валідації намірів (зокрема поля фільтра на `application/shipment`) і
   без листа-блокування; рядки `uid` зберегти в репозиторії; випуск версії — у Dev Dashboard; подія Sidekick — OK.
   (`shopify app dev` — не основний шлях: тимчасово змінює адреси застосунку.)
5. Sidekick у вебадмінці українською, потім англійською (10 питань посібника): чи запропоновано застосунок, який
   інструмент (журнал `command_journal`), мова, час, збіг чисел зі сторінками; чи відкривають посилання потрібні сторінки.
6. Працівник: фінанси — `owner_only`; решта — у межах прав.
7. Наміри: створення накладних (`/app/bulk/waybills.create` — `carrier_not_configured`, кнопки підтвердження немає), друк
   (`/app/bulk/documents.print` — документи свого типу), накладна (`/app/sidekick/shipment/<id>` — підсвічування кнопки,
   «Повернутися до Sidekick», «Закрити без змін»); кнопки «Масові дії» на 4 сторінках.
8. Кнопка «Запитати Sidekick»: видно лише там, де Sidekick увімкнено; під час відкриття нічого не надсилається.
9. Кроки 5, 7, 8 — у мобільному застосунку Shopify (iOS / Android).
10. Фінанси: порівняти відповіді зі сторінками «Фінанси» / «P&L»; записати перефразування чи перерахунки.
11. У демо: `npm run test:e2e:stage7` — повний масовий потік із прогресом на тестовому перевізнику.

---

## 15. Пакети робіт і власність файлів

Порядок: **S7-0** → (**S7-1**, **S7-3**, **S7-4** паралельно) → **S7-2** → **S7-5** → інтеграційний раунд (**I-A** ∥
**I-B**, далі **I-C** — документація) → фінальний незалежний огляд → PR #7. Звіти виконавців — `docs/stage7-handoffs/`
(README там).

| Пакет | Файли (власність) |
|---|---|
| S7-0 | `docs/stage7-design.md`; `app/modules/commands/{catalog,limits,types}.ts`; таблиці етапу 7 у `app/db/schema.ts` + `drizzle/0014_stage7_sidekick.sql` (+ `meta/0014_snapshot.json`, `meta/_journal.json`); нові рядки `app/routes.ts`; `tests/stage7/{catalog-limits,migration}.test.ts`; заглушки (§4) |
| S7-1 | `app/modules/commands/{dispatch,journal}.server.ts`, `projections/*`, `queries/*`; `app/modules/knowledge-base/**`; `tests/stage7/commands/*`, `tests/stage7/knowledge/*` |
| S7-2 | `app/routes/sidekick-tool.tsx`, `app/server/sidekick-context.server.ts`; `tests/stage7/endpoint/*` |
| S7-3 | `app/modules/bulk-operations/**`; `app/pages/bulk-operation.tsx`, `app/pages/operation-status.tsx`; `app/i18n/messages/bulk-operations.ts`; `tests/stage7/bulk/*` |
| S7-4 | `app/lib/app-bridge.client.ts`, `app/components/ask-sidekick.tsx`, `app/hooks/{use-sidekick-intent,use-staging-tools,use-form-prefill}.ts`, `app/pages/sidekick-shipment.tsx`, `app/i18n/messages/sidekick.ts`; `tests/stage7/client/*` |
| S7-5 | **розширення** `extensions/ot-sidekick-{data,actions,shipment,documents}/**`; розділ `[sidekick]` у `shopify.app.toml`; `scripts/gen-sidekick-tools.mjs`, `scripts/e2e-stage7.mjs`; `docs/stage7-testing.md`, `docs/sidekick-readiness.md`; `tests/stage7/extensions/*` |
| I-A | інтеграція масових операцій: `app/pages/bulk-operation.tsx`; `app/modules/bulk-operations/{candidates,actor}.server.ts`, нові `intent-param.ts`, `entry-links.server.ts`; `app/i18n/messages/bulk-operations.ts` (`bulkOp.sidekick.*`, `bulkOp.entry.*`); `scripts/e2e-stage7.mjs`; `tests/stage7/bulk/*` (нові `candidates-batch`, `intent-param`, `entry-links`, `page-sidekick`) |
| I-B | інтеграція командного шару: `app/modules/commands/{catalog.ts,dispatch.server.ts,projections/*,queries/*}`; новий `app/lib/form-prefill.ts`, `app/hooks/use-form-prefill.ts` (реекспорт); `extensions/ot-sidekick-data/instructions.md` (вручну) і `tools.json` (генератор); `docs/sidekick-readiness.md`; тести `tests/stage7/{catalog-limits,commands/*,knowledge/*,client/form-prefill}` |
| I-C | документація: цей файл, `CLAUDE.md`, `ROADMAP.md`, `DEVELOPMENT_CHECKPOINT.md`, `docs/stage7-testing.md`, `docs/stage7-minor-findings.md`, `docs/stage7-handoffs/README.md` |
| Фінальний огляд (виправлення) | endpoint_commands: `app/modules/commands/queries/orders.server.ts`, опис `noWaybill` у `catalog.ts`, `tools.json` (генератор), рядок `ot_orders_find` у `docs/sidekick-readiness.md`, `tests/stage7/commands/queries.test.ts`; bulk: `app/modules/bulk-operations/{status,candidates,operations}.server.ts`, `app/pages/{bulk-operation,operation-status}.tsx`, `app/i18n/messages/bulk-operations.ts`, `scripts/e2e-stage7.mjs`, нові `tests/stage7/bulk/{latest-status,ready-list,waybill-scope}.test.ts`; інтегратор: запити виправників (§15.1), документація етапу 7, новий `tests/stage7/commands/paid-waybills-link.test.ts` |

**Розширення** — власність S7-5 (`extensions/ot-sidekick-{data,actions,shipment,documents}`). Після S7-5 файли
`extensions/**` змінюють лише генератор (`npm run sidekick:tools`: `tools.json`, `src/tool-names.ts`,
`<намір>.schema.json`) і вручну — власник поточного пакета (`shopify.extension.toml`, `src/index.ts`, `instructions.md`;
у раунді I-B — `ot-sidekick-data/instructions.md`); рядок `uid` дописує Shopify CLI. Файли, які CLI може створити
(`extensions/*/shopify.d.ts`, `node_modules/`, `dist/`), — у `.gitignore` і виключені з `tsconfig.json` (ведучий, 42d4e77).

### 15.1. Зміни в спільних файлах (поза пакетами; точні правки)

| Файл | Хто (запит) | Правка |
|---|---|---|
| `app/db/schema.ts` | S7-0 | імпорт з `../modules/commands/{types,limits}`; розділ етапу 7: `command_journal`, `bulk_operations`, `bulk_operation_items` |
| `app/routes.ts` | S7-0 | `bulk/:kind`, `operations/:operationId` у `/app` і `/demo` (до `:section`); `sidekick/shipment/:shipmentId` лише в `/app`; верхній `api/sidekick/tools/:tool` |
| `app/modules/shopify-sync/jobs.ts` | S7-3 | у `JOB` після `fulfillmentRefresh`: `bulkOperation: "bulk.operation"`, `commandsPurge: "commands.purge"` (з коментарями) |
| `app/modules/shopify-sync/handlers.server.ts` | S7-3 | імпорт `createBulkJobHandlers`; у `createSyncHandlers` після фінансових — `...createBulkJobHandlers({ db: deps.db, serviceContext: deps.serviceContext })` |
| `app/i18n/index.ts` | S7-3; ведучий (запит S7-4 №1) | модулі `bulkOperations` і `sidekick` у `MESSAGE_MODULES` (+ імпорти) |
| `app/components/layout.tsx` | S7-4 | `import { AskSidekick } from "./ask-sidekick";` і `{embedded ? <AskSidekick /> : null}` — останній дочірній елемент банера |
| `app/pages/warehouse-item.tsx` | S7-4 | заповнення форм надходження й браку (+24/−5): `useItemFormPrefill`, `defaultOpen`, проп `initialQuantity` (лише початковий `useState`); діє лише поки `formVersion === 0` |
| `shopify.app.toml` | S7-5 | коментар + `[sidekick] extensions_summary` (359 символів ASCII); інших значень не змінено, нових scope немає |
| `package.json` | S7-5 | скрипти `"sidekick:tools": "node scripts/gen-sidekick-tools.mjs"`, `"test:e2e:stage7": "node scripts/e2e-stage7.mjs"` |
| `app/db/seed/seed.server.ts` | ведучий (S7-0 №1) | на початку `DEMO_RESET_TABLES`: `bulkOperationItems`, `bulkOperations`, `commandJournal` (+ імпорт) |
| `tests/stage6/core/migration-stage5-data.test.ts` | ведучий (S7-0 №2) | рядок «0013 — остання міграція» → «усі пізніші міграції пізніші за 0013» (роль «остання» — у `tests/stage7/migration.test.ts`) |
| `tests/stage6/core/access-scanner.test.ts` | ведучий (S7-1 №3) | `...walk(path.resolve("app/modules/commands"))` у `GUARDED_FILES` |
| `app/server/production-runtime.server.ts` | ведучий (S7-3 №1) | у `ensureJobWorker` після фінансових розкладів: `await scheduleCommandsPurge(runtime.handle.db, { delayMs: COMMANDS_PURGE_FIRST_DELAY_MS })` (+ імпорт) |
| `.gitignore`, `tsconfig.json` | ведучий (S7-5 №7) | `extensions/*/shopify.d.ts`, `extensions/*/node_modules/`, `extensions/*/dist/` — ігнорувати й виключити з tsc |
| `app/modules/shipments/waybill.server.ts` | I-A (S7-0 №3) | `function missingShipperFields(settings: AllSettings)` → `export function missingShipperFields(settings: Pick<AllSettings, "shipper">)` + рядок документації; тіло без змін |
| `app/modules/tracking/tracking.server.ts` | I-A (S7-3 №4) | `function trackable(` → `export function trackable(` + рядок документації; тіло без змін |
| `app/server/context.server.ts` | I-A (S7-0 №4) | `import type { DbOrTx } from "~/db/client.server";`; нова `resolveShopifyActorReadOnly(db, userId, ownerIds)` — ті самі правила, що `resolveShopifyActor`, без вставки в `staff_members` і без `last_seen_at` (немає рядка → типовий «Працівник»); наявні функції не змінено |
| `app/pages/{orders,problems,waybills,picking}.tsx` | I-A (S7-0 №7) | імпорт з `entry-links.server`; у loader `bulkLinks: bulkEntryLinks(ctx.actor, BULK_ENTRY_KINDS.<сторінка>, <сторінка>PageBulkFilter(filters) \| null)`; блок `<nav aria-label="Масові дії">` (Stack з переносом, `Button size="sm"`) після `ActionBanner` (на «Накладних» — першим) |
| `app/modules/finance-reports/commands.server.ts` | I-B (S7-0 №6) | у `RunFinanceCommandOptions`: `via?: "telegram" \| "assistant" \| "command" \| "sidekick"` (+ коментар) |
| `app/pages/{orders,problems,waybills,picking}.tsx` | ведучий (I-A №2) | блок `<nav aria-label="Масові дії">` → `<BulkEntryLinks links={data.bulkLinks} />` (`app/components/bulk-entry-links.tsx`) |
| `app/pages/picking.tsx` | ведучий (S7-3 №5) | `LabelsOutcome`, `downloadLabels`, `LabelsBanner` перенесено без змін у `app/components/labels-download.tsx` (імпорт) |
| `app/modules/commands/catalog.ts` | інтегратор фінального огляду (запити bulk R1, R3) | опис `ot_operation_status` (остання — ПІДТВЕРДЖЕНА, `null` — нічого не підтверджено; 479 символів ASCII); `STATUS_FILTER_FIELD` + опис `status` у `BULK_FILTER_SHAPE` (підказка «накладні для оплачених — без статусу», 188 символів); `printFilterValue` — наміри `packing_slip_create` / `invoice_create` зі старим описом статусу; далі `npm run sidekick:tools` (`tools.json` обох розширень, `shipment_create.schema.json`) |
| `app/modules/commands/queries/bulk-candidates.server.ts` | інтегратор (запит bulk R2) | посилання `ot_bulk_candidates` на `waybills.create` — `waybillScopeFilter(filter)` (числа — за явним фільтром); посилання `orders.revalidate` без змін |
| `app/modules/commands/queries/orders.server.ts` | інтегратор (запит endpoint_commands №5 / bulk R2, необов'язковий) | `ordersLinks`: посилання `noWaybill` на `/bulk/waybills.create` — `waybillScopeFilter(bulkFilterOf(input))` (+ імпорт з `bulk-operations/candidates.server`) |
| `extensions/ot-sidekick-data/instructions.md` | інтегратор (запити endpoint_commands №2, bulk R3) | п. 1: приклад фільтра «(country, order numbers, dates)» + «для оплачених / що чекають накладну — без `status`, спершу посилання `orders.revalidate`»; «Common questions»: `noWaybill: true` — лише до передачі перевізнику (4 941 символ ≤ 5 500) |

### 15.2. Запити, що лишилися відкритими
Закрито ведучим після інтеграційного раунду: `ot_bulk_candidates.queryBudget` = 14 (виміряно I-A: ≤ 6 до 1 000 замовлень
фільтра, +2 на кожну наступну тисячу; запис у `MEASURED_OVER_BUDGET` прибрано, тест масштабу тепер перевіряє бюджет);
спільний компонент `app/components/bulk-entry-links.tsx` замість чотирьох однакових блоків «Масові дії» (I-A №2);
спільне завантаження етикеток `app/components/labels-download.tsx` (`downloadLabels` + `LabelsBanner`) для «Комплектації» й
`/bulk/documents.print` замість локального `openLabelsPdf` (S7-3 №5; заблоковане спливне вікно → завантаження файлу,
пропущені замовлення показуються й на масовій сторінці). Відкритими лишаються:
- `app/pages/order-detail.tsx`: експорт `WaybillCard` і типу `Data` — сторінка наміру показувала б лише панель накладної
  (S7-4 №4, необов'язково).
- Обмеження частоти неавтентифікованих рядків журналу (S7-2 №5) — рішення власника.
- Нестабільний під навантаженням на PostgreSQL `tests/pages/products.test.ts` (редактор митних даних картки; I-A №5).
- Наявна до етапу 7 помилка гідратації #418 для неіснуючих багатосегментних адрес `/demo/…` (S7-5 №5).
- Фінальний огляд (endpoint_commands №4, необов'язково): `PRE_HANDOVER_STATUSES` (`commands/queries/orders.server.ts`)
  збігається з `DEFAULT_SCOPE_STATUSES["orders.resync"]` (`bulk-operations/candidates.server.ts`) — винести спільну
  константу в `app/domain/`. `find_orders` асистента етапу 4 лишає ширше «без накладної» (не скасовані без активної
  накладної) — вирівняти лише за рішенням ведучого.
Деталі й інші незначні зауваження — `docs/stage7-minor-findings.md`.

---

## 16. Тести

Каталоги (`tests/stage7`): `catalog-limits.test.ts`, `migration.test.ts` (S7-0); `commands/`, `knowledge/` (S7-1, I-B);
`endpoint/` (S7-2; `real-library.test.ts` — справжня `@shopify/shopify-app-react-router` без мережі); `bulk/` (S7-3, I-A);
`client/` (S7-4; `hook-runtime.ts` — поверхневе середовище хуків, бібліотеки DOM у проєкті немає); `extensions/` (S7-5).
Лише PostgreSQL — `bulk/pg-concurrency.test.ts`, `commands/budget-pg.test.ts` (на PGlite пропускаються). E2E —
`npm run test:e2e:stage7` (лише демо, на початку скидає демо-дані). Останні прогони — `DEVELOPMENT_CHECKPOINT.md` §6.

- S7-0 (**реалізовано**): `catalog-limits.test.ts` (ліміти, назви/описи, ризики, канали, права й фінанси, суворі схеми,
  ключі персональних даних, наміри без `required`, маршрути, джерела, копії переліків, імпорти каталогу, фільтр ≤ 500,
  бюджет 8 000 на реалістичних найбільших відповідях, відбиток); `migration.test.ts` (0014 на PGlite і PostgreSQL з
  даними етапу 6, CHECK/індекси/каскади, `drizzle-kit check`, `generate` без змін + контроль чутливості).
- Безпекові перевірки кожного пакета — з доказом «тест падає без перевірки» (тимчасово прибрати, запустити, повернути,
  `sha256sum`), як у S7-0.

---

## 17. Відкриті питання й НЕВІДОМО (перевірка — `docs/stage7-testing.md`, розділ 2)

1. Custom distribution, тариф / регіон, фільтрація інструментів за правами самим Sidekick (наш сервер перевіряє права на
   кожен виклик незалежно від Sidekick).
2. **Мова:** чи розуміє Sidekick українські запити й чи відповідає українською (`instructions.md` просить мову продавця);
   чи переказує числа дослівно.
3. **Форма посилань (I-B):** (а) чи відкриває `app://app/<шлях>` сторінку `/app/<шлях>`, чи Shopify додає або прибирає
   `/app` (якщо так — змінюється лише `appLinkUrl()`); (б) чи читає Sidekick поля даних поруч із `results` (відповіді
   «гібридні»: дані + `results`) і чи показує посилання `{url}` клікабельними; (в) чи пропонує `resource_link` із власним
   простором `gid://onetunne/Shipment/<uuid>` і `mimeType: application/shipment` намір `shipment_edit` і чи підставляє
   uuid у `/app/sidekick/shipment/{id}`.
4. **Наміри й App Bridge:** (а) форма `?intent=` при першому завантаженні (за документацією — JSON
   `{action, type, value, data}`) і чи справжній намір на `/app/bulk/documents.print` обирає документи свого типу;
   (б) чи заповнено `shopify.intents.request.value` після повної навігації `admin.app.intent.link` ([FULLPAGE]) — якщо ні,
   кнопок відповіді немає, сторінки працюють як звичайні; (в) чи отримує Sidekick `{operationId}` після «Створити
   накладні (N)» і чи закриває намір «Закрити без змін»; (г) як Shopify передає масив у `mapTo: "query_param"` (тест
   виходить із «через кому»; недійсний фільтр НІКОЛИ не розширюється до всіх замовлень); (ґ) чи приймає
   `application/shipment` наші поля фільтра (`deploy --no-release`); (д) чи кожна пара тип × дія — окремий намір (рахуємо
   4 з 5).
5. **ID token:** чи завжди має непорожній `sub` (порожній → 403 `unauthenticated`; у `command_journal` видно за
   `actor_role`). Магазин `dest` токена не порівнюється з установленим (як і для `/app`).
6. **Origin виклику з пісочниці:** чи `fetch` розширення надсилає саме `Origin: https://extensions.shopifycdn.com`
   (інакше — 403 `origin_denied` у журналі).
7. **Підготовчі інструменти:** чи пропонує Sidekick `ot_bulk_stage_filter` на сторінці друку (оголошено лише в
   `ot-sidekick-actions`; `ot-sidekick-documents` без `tools.json`); чи працює Tools API поза сторінкою наміру.
8. **Мобільний застосунок Shopify і вузький екран:** розширення, наміри, кнопка «Запитати Sidekick»; повні вбудовані
   сторінки на 320 px (у демо масові сторінки перевірено E2E на 320 і 390 px; сторінку відправлення — лише розмітку
   панелі й банера, бо без автентифікації Shopify її не відкрити).
9. Чи можна надсилати фінансові агрегати в Sidekick (зберігання / навчання не задокументовані) — рішення власника (D1: так).
10. 5-й намір — `application/return`? Хто пише й затверджує статті довідки? Пороги затримок `DELAY_THRESHOLD_HOURS`
    (48 / 72 / 168 год) — типові значення розробника.

---

## 18. Відхилення

Формат: дата, пакет, що відрізняється від цього документа / report.md, чому, чим перевірено. Тексти пакетів — дослівно з
їхніх звітів (`docs/stage7-handoffs/build/`, `integration/`); позначка *(Далі: …)* — що пізніший пакет змінив.

- 02.12.2026, S7-0 (від report.md, у межах D1–D15):
  1. Сторінка масових операцій — `/bulk/:kind` для всіх видів (а не `/waybills/batch`); файли `pages/bulk-operation.tsx`,
     `pages/operation-status.tsx` (за дорученням S7-0).
  2. Межа операції — 500 замовлень (D4), не 100; елементи обробляються по одному наявним `createWaybill`, а не
     `createWaybills` (той обрізає до 100).
  3. 18 інструментів замість 17: `ot_waybill_candidates` узагальнено до `ot_bulk_candidates` (5 видів), додано
     `ot_form_link` (операції складу й партії — посилання на наші форми); підготовчі — `ot_bulk_stage_filter`
     (замість `ot_batch_stage_selection`) і `ot_shipment_stage_action` (без «ручного прив'язування»: номер вводить людина).
  4. Наміри `packing_slip_create` і `invoice_create` ведуть на `/bulk/documents.print` (друк частинами за фільтром —
     D4 «сторінка друку ділить на частини»), а не на `/picking/print` і `/orders/:id/invoice` (адреса наміру не вмістила б
     50 uuid); наявні сторінки друку не змінюються.
  5. `ot_finance_breakdown` має також `production` (витрати на виробництво з `loadProductionStats`, бо фінансової команди
     для цього немає) і `partners` через `finance_partners` (повний список кодів) замість `finance_top` partners.
  6. Відповідь `ot_restock_recommendations` перейменовує `velocity30/velocity` → `salesPerDay30/salesPerDay`
     (ключ із «city» заборонений правилом персональних даних); значення без змін.
  7. Накладні масово — лише для `awaiting_review` (як `createWaybill`); «оплачені, не перевірені» (`paid`) — заблоковані
     з підказкою `orders.revalidate`. *(Далі: посилання на накладні — без статусів типового набору, сторінка пояснює
     фільтр `status=paid` — фінальний огляд, п. 4 і 6.)*
- 02.12.2026, S7-1:
  1. `ot_bulk_candidates` не має власного запиту: він проєктує `computeBulkCandidates` S7-3 (той самий перегляд, що на
     сторінці `/bulk/:kind`), тож числа Sidekick і сторінки збігаються. Коди причин — `BULK_BLOCK_CODES` S7-3
     (`blocked.waybill_active`, `blocked.demo`, `blocked.not_shopify`, `blocked.no_shop`, `blocked.waybill_not_active`,
     `blocked.tracking_not_supported`, `blocked.no_waybill` …). Для documents.print типові документи — усі три (як на
     сторінці); `parts` = частини листів/інвойсів (≤ 50) + частини етикеток (≤ 25); `overLimit` рахується й для друку
     (сторінка теж обмежує 500).
  2. `ot_orders_find`: статуси, країна, категорія, дати, пріоритет і затримка беруться з
     `bulkFilterConditions`/`delayCondition` S7-3. Затримка рядка — CASE з тих самих умов; `delivery_problem` має
     пріоритет.
  3. `ot_problems_summary` не викликає `queryProblems`: той групує за замовленням і робить 5 запитів. Натомість один
     згрупований за кодом запит + один запит кількості замовлень, з тими самими `problemCategory`/`problemSource`.
     Паритет із `queryProblems` перевіряє тест.
  4. `ot_help` повертає ≤ 3 статті (за дорученням), а не ≤ 5.
  5. Посилання `ot_operation_status` — `/bulk/<вид>?operation=<id>` (сторінка прогресу) + gid BulkOperation, а не
     ресурсний JSON `/operations/:id`. *(Далі: gid BulkOperation прибрано — I-B, п. 1.)*
  6. Бюджет запитів (виміряно на PostgreSQL): `ot_packing_queue` — 10 (каталог 4), бо лічильники вкладок беруться з
     `listPackingQueue` для точного збігу; `ot_bulk_candidates` — 58 / 154 (каталог 12) через N+1 у
     `computeBulkCandidates` (запит до S7-3). `ot_finance_attention` — 59 запитів, ≤ 70 мс: полегшений шлях не потрібен.
     *(Далі: N+1 усунуто — I-A, п. 4 (6 запитів); `ot_packing_queue` = 10 у каталозі — I-B, п. 6; бюджет
     `ot_bulk_candidates` у каталозі — 14, закрито ведучим, §15.2.)*
  7. `ot_finance_breakdown`: у `finance_top` назва товару (`label`) обрізається до 80 символів (текст, не число);
     партнерів понад 30 відрізано без ознаки, бо схема S7-0 не має `truncated`. *(Далі: `total` і `truncated` додано —
     I-B, п. 4.)*
  8. Журнал: `executeCommand` сам пише рядок на кожен результат (`opts.journal:false` вимикає). S7-2 пише лише
     результати до диспетчера (origin_denied, unauthenticated, method_not_allowed, 413, недійсний JSON).
  9. `ot_order_status.shipment` — активна накладна, а якщо її немає — остання (скасована/невдала).
  10. `ot_form_link`: `prefilled` завжди false, доки S7-4 не визначить ключі заповнення; посилання ведуть на картку
      товару, `/production/new`, `/production/<id>` або `/warehouse/materials`. *(Далі: заповнення — I-B, п. 2.)*
  11. Завдання очищення журналу — `commands.purge` S7-3 викликає `purgeCommandJournal`; окремого файла завдання немає.
- 02.12.2026, S7-2:
  1. React Router передає OPTIONS (і GET/HEAD) ресурсного маршруту в **loader**, а не в action: OPTIONS (передпольотний)
     обробляє loader; GET/HEAD → 405 там само, PUT/PATCH/DELETE → 405 в action. Перевірено через `createRequestHandler`.
  2. Успішний передпольотний OPTIONS (204) записується в журнал як `ok` з actor null, response_chars null, input_sha256
     null (як у коментарі схеми «null — тіла немає (OPTIONS, 204)»). Виклики інструментів завжди мають актора, тож їх
     відрізняє `actor_id`.
  3. Порядок POST: Origin → Shopify налаштовано / середовище → authenticate.admin → sub → актор → назва інструмента →
     тіло → executeCommand. Невідомий інструмент (не дані каталогу) → 404 ДО читання тіла; 413 і недійсний JSON → ПІСЛЯ
     автентифікації: тіло неавтентифікованого запиту не читається; 405 — до перевірки Origin; authenticate.admin не
     викликається.
  4. Тіло помилки — `toolErrorSchema` `{ error: { code, message } }` (S7-1 `toolErrorBody`), а не `{ ok:false, code }`
     із доручення. 413 має код `too_large`, але власний текст «Request body is too large (max 8 KB).», бо текст
     `too_large` S7-1 стосується завеликої відповіді.
  5. CORS: відповіді ДО автентифікації (405, 503, 500) дозволеному origin пісочниці отримують
     `Access-Control-Allow-Origin: *`, щоб розширення прочитало код; чужий origin і 403 `origin_denied` — без CORS;
     кинута бібліотекою відповідь (401 тощо) отримує ACAO і тоді, коли бібліотека його не поставила.
  6. Журнал і 503: без ключів Shopify або при збої запуску робочого середовища → 503 `unavailable` без рядка журналу
     (бази немає, лише лог без тексту помилки); збій ініціалізації Shopify при доступній базі → 503 із рядком `error`;
     відмови `origin_denied` і 405 журналюються, лише коли Shopify налаштовано (інакше робоче середовище заради журналу
     не запускається).
  7. `sub` має бути непорожнім рядком після trim; число, відсутній або пробіли → 403 `unauthenticated`. Тест зі
     справжньою бібліотекою показав, що вона приймає токен із порожнім або відсутнім `sub`, тож перевірка потрібна.
  8. Контекст має `locale: "en"` (D10); cookie налаштувань не читаються, бо у fetch пісочниці їх немає. Актор
     визначається тим самим `resolveShopifyActor`, що й для /app: з реєстрацією працівника й `last_seen_at`. Користувач,
     що вперше звернувся через Sidekick, стає «Працівником».
  9. Додатковий тест зі справжньою `@shopify/shopify-app-react-router` — `tests/stage7/endpoint/real-library.test.ts`.
     Він без мережі: офлайн-сесію збережено заздалегідь, токен підписано вигаданим секретом.
- 02.12.2026, S7-3:
  1. `/operations/:operationId` — сторінка прогресу (лічильники + кожен елемент: номер замовлення й код), а не ресурсний
     JSON-маршрут; опитування — дані loader того самого маршруту (`useFetcher.load` / `useRevalidator`, той самий
     origin, токен App Bridge). Маршрути не змінювалися.
  2. Типовий набір без фільтра статусу й номерів (`DEFAULT_SCOPE_STATUSES`): накладні й перевірка — paid /
     awaiting_review / needs_correction; `orders.resync` — до передачі перевізнику (paid…packed), а не «усі не
     скасовані», щоб повторне читання без фільтра не охоплювало тисячі доставлених (явний фільтр статусу знімає
     обмеження); відстеження — статуси з активною накладною до доставки; друк — черга пакування. Розгляд — не більше 5
     000 замовлень (`BULK_SCAN_LIMIT`, попередження «звузьте фільтр»).
  3. Коди: закритий перелік `BULK_RESULT_CODES`; причини — з префіксом `blocked.` і для `orders.resync` (`blocked.demo`,
     `blocked.not_shopify`, `blocked.no_shop`) та відстеження (`blocked.waybill_not_active`,
     `blocked.tracking_not_supported`); друк — `blocked.no_waybill`; невідомий DomainError → `error`.
  4. `waybills.create`: якщо createWaybill щойно застосував однозначні автовиправлення (blocked validation,
     revalidated=1) — один повтор createWaybill; замовлення лише з автовиправленнями на перегляді — «готові».
  5. Скасування `running`: необроблені елементи → skipped «cancelled» одразу (у транзакції скасування), елемент, що
     оброблявся, записує справжній результат поверх позначки; прострочені / скасовані перегляди теж закривають елементи
     (`expired` / `cancelled`).
  6. Підтвердження прив'язане й до виду сторінки (`expectedKind`: з /bulk/<інший вид> → not_found); перевірка «зайнято»
     не враховує саму операцію.
  7. Демо: підтвердження не ставить завдання (обробника немає); «насос» — лише запит того самого origin і лише видима
     актору операція.
  8. Збережений актор — `resolveStoredActor` (ті самі правила, що resolveShopifyActor, без реєстрації працівника й без
     last_seen_at; демо-актори — дзеркало DEMO_ACTORS із тестом рівності), доки не виконано запит S7-0 №4; дані
     відправника — те саме правило REQUIRED_SHIPPER_FIELDS локально, доки `missingShipperFields` не експортовано (запит
     S7-0 №3). *(Далі: `resolveShopifyActorReadOnly`, експортовані `missingShipperFields` і `trackable`, DEMO_ACTORS за
     id — I-A, п. 5.)*
  9. `commands.purge` реалізовано, перше планування — запит до ведучого (production-runtime); до того прострочений
     перегляд показується як expired «ліниво». *(Далі: перше планування додав ведучий у `ensureJobWorker`.)*
  10. documents.print: вибір документів — `docs=` → намір `?intent=` (INTENT_DOCUMENTS) → усі; етикетки — завантаження
      PDF через fetch (аналог downloadLabels з picking.tsx, не експортованого). *(Далі: розбір JSON `?intent=` — I-A, п.
      1; спільний `downloadLabels` — `app/components/labels-download.tsx`, ведучий, §15.2.)*
  11. Назви завдань `shopify.jobs.type.bulkOperation` / `commandsPurge` — у модулі перекладів bulk-operations.ts.
- 02.12.2026, S7-4:
  1. Сторінка наміру `/app/sidekick/shipment/:id` показує всю наявну картку замовлення (`OrderDetailPage`, її loader і
     action) з панеллю Sidekick зверху, а не лише панель накладної. Компоненти картки (`WaybillCard` тощо) не
     експортовані з `pages/order-detail.tsx`, тому так обійшлося без дублювання. Усі форми картки надсилаються на той
     самий шлях і виконуються наявною дією з тими самими перевірками на сервері. Перевірено тестами
     `sidekick-shipment-page.test.ts`.
  2. `ot_shipment_stage_action` лише підсвічує наявну кнопку дії, «причину» не попередньо обирає: у каталозі немає поля
     причини, а форми картки мають фіксовані приховані поля (`trigger` / `purpose`).
  3. Відповідь наміру на сторінці відправлення надсилає людина кнопкою «Повернутися до Sidekick» після успішної дії, а
     не автоматично, щоб побачити результат. `shipmentId` — поточна активна накладна (після переоформлення — нова) або
     вихідна. «Закрити без змін» → `response.closed()`.
  4. Модуль перекладів `sidekick` ще не зареєстровано в `MESSAGE_MODULES` (файл `app/i18n/index.ts` поза пакетом).
     Сторінки етапу 7 читають його напряму через `sidekickT` / `useSidekickT`. Паритет uk/en і використання ключів
     перевіряє `i18n-render.test.ts`. *(Далі: модуль зареєстрував ведучий.)*
  5. Заповнення форм складу: `?op=<FORM_KIND>&qty=N` — лише `receive_stock` і `mark_defective` на картці позиції
     (`/warehouse/items/<id>`). Нова партія (`production_batch`) — наявний контракт `productionPrefill`
     (`?product=<id>&qty.<variantId>=N`), без змін сторінки партії. `stock_count`, `material_receive`,
     `production_receipt` — без заповнення (посилання лише відкриває форму). Після першої успішної операції форма не
     заповнюється повторно. *(Далі: `ot_form_link` будує ці адреси — I-B, п. 2.)*
  6. Додатковий файл `app/hooks/use-form-prefill.ts` (ключі й розбір заповнення) — у межах завдання пакета «заповнення
     форм». *(Далі: чисті правила — `app/lib/form-prefill.ts`, хук їх реекспортує — I-B, п. 2.)*
  7. «Запитати Sidekick» — розкривний список із двох фіксованих питань розділу; надсилає клік на питання. Кнопка
     розміщена в області банерів оболонки (`components/layout.tsx`), бо у вбудованому режимі заголовок і меню малює
     Shopify Admin.
  8. `ot_bulk_stage_filter`: недійсний поточний фільтр без `clear` → `invalid_for_kind` (не розширюємо мовчки до всіх
     замовлень). Після підготовки `readyCount: null`, бо сторінка робить новий перегляд. Сам обробник робить лише
     GET-перехід на той самий шлях; POST `intent=preview` після зміни фільтра — наявна поведінка сторінки S7-3 (рядок
     `previewed`, не запуск операції).
  9. Номер замовлення в питанні — лише формат магазину (`SIDEKICK_ORDER_NUMBER_RE`, не більше 8 цифр поспіль) і лише з
     даних маршрутів `app-order` / `app-sidekick-shipment`. Інакше — питання розділу без номера.
- 02.12.2026, S7-5:
  1. Розширень дій **три**, а не одне. Усі типу `admin_link` (так у документації Shopify), ціль `admin.app.intent.link`:
     `ot-sidekick-actions` — `/app/bulk/waybills.create`, намір `shipment_create` і `ot_bulk_stage_filter`;
     `ot-sidekick-shipment` — `/app/sidekick/shipment/{id}`, `shipment_edit` і `ot_shipment_stage_action`;
     `ot-sidekick-documents` — `/app/bulk/documents.print`, `packing_slip_create` і `invoice_create`. Причина: у
     документації кожне `admin_link` має одну ціль з однією `url`, наміри з різними адресами — окремі розширення
     (приклад InventoryTransfer create/edit). Кілька намірів однієї адреси — масив `[[extensions.targeting.intents]]`.
     `SIDEKICK_EXTENSIONS.action` лишається `ot-sidekick-actions`.
  2. Розширення даних — `ui_extension` з `api_version = "2026-10"`. Розширення дій — `admin_link` без `api_version`, як
     у прикладах документації. `uid` не задано: його допише Shopify CLI, після цього рядок треба зберегти в репозиторії.
  3. `ot_bulk_stage_filter` оголошено один раз, у `ot-sidekick-actions`. `ot-sidekick-documents` не має `tools.json`:
     розширення лише з намірами дозволені з 28.09.2026. Дублювання назви інструмента між розширеннями не
     задокументоване. Чи пропонує Sidekick цей інструмент на сторінці друку — НЕВІДОМО.
  4. Генератор пише також `src/tool-names.ts` і схеми намірів `<id>.schema.json`. `shopify.extension.toml` і
     `instructions.md` пишуться вручну, бо перегенерація загубила б `uid`.
  5. Поля фільтра наміру — `mapTo: "query_param"`, `fieldName` = ключ `BULK_FILTER_QUERY_KEYS`. `{id}` — верхнє `value`
     (`mapTo: "param"`), а не поле `inputSchema`. Наміри створення — без `value`. Опис наміру — `description` у
     `inputSchema`. Як Shopify передає масив у `query_param` — НЕВІДОМО; тест виходить із запису «через кому», а
     недійсний фільтр сторінка не розширює до всіх замовлень.
  6. У `tools.json` немає `outputSchema`: документація показує лише `name`, `description`, `inputSchema`.
  7. Бюджети: опис розширення ≤ 512 символів ASCII (256 токенів); `extensions_summary` — 359 символів.
  8. E2E: `/demo/sidekick/shipment/*` перевіряється HTTP-запитом, а не рендером. Причина — наявна до етапу 7 помилка
     гідратації кореневої ErrorBoundary для неіснуючих багатосегментних адрес `/demo/…`. «Працівник без прав» у демо —
     лише відмови для чужої операції: ролі демо фіксовані, а 403 без права `orders.bulk` перевіряють автотести S7-3.
  9. Посібник власника: спершу `deploy --no-release`, випуск — у Dev Dashboard. `shopify app dev` не основний шлях:
     сервер на Render, а `automatically_update_urls_on_dev = true` тимчасово змінив би адреси.
- 02.12.2026, I-A (інтеграція масових операцій):
  1. `?intent=` на /bulk/:kind: JSON Shopify `{action,type,value,data}` (build-app-actions.md «Read the incoming
     intent»; Intents API, розділ `request`) — беруться лише `type`+`action` → намір каталогу ЦІЄЇ сторінки (url
     `/app/bulk/<вид>`); інакше намір ігнорується. Поля фільтра з `data` не читаються: у схемах намірів вони `mapTo:
     "query_param"`, а за документацією такі поля приходять окремими параметрами запиту, не в `intent=`. Межа 4096
     символів, JSON.parse у try/catch, сувора схема. Коротка форма `?intent=<id>` лишається, але тепер теж лише для
     наміру цієї сторінки.
  2. Банер «зайнято» не показується для власної операції, прогрес якої на сторінці (підтверджена тут або `?operation=`);
     кінцевий стан прогресу → один `revalidate()` loader; поки прогрес на сторінці, нова перевірка (рядок `previewed`)
     автоматично не створюється.
  3. Намір Sidekick на /bulk/:kind: `response.ok({operationId})` — автоматично після успішного підтвердження людиною й
     лише поки намір чекає (`?operation=` сам по собі не відповідає); «Закрити без змін» → `response.closed()`.
     documents.print операції не має — лише «Закрити без змін». `ot_bulk_stage_filter` реєструється на сторінці; після
     підтвердження — `operation_started`.
  4. computeBulkCandidates: позиції — `loadLineItemsByOrder` (частини ≤ 1000 id, те саме відображення, що loadLineItems;
     порядок у замовленні — position, далі id); правила країн і параметри перевірки читаються лише коли є що перевіряти;
     послідовно, без Promise.all (db може бути транзакцією). Запитів: ≤ 6 до 1000 замовлень, +2 на кожну наступну тисячу
     (≤ 14 при BULK_SCAN_LIMIT).
  5. Спільні правила: `missingShipperFields` (тепер приймає `Pick<AllSettings,"shipper">`) і `trackable` експортовано
     без зміни поведінки; `resolveShopifyActorReadOnly` — у context.server.ts; bulk-operations/actor.server.ts імпортує
     context.server динамічно (статичний імпорт — цикл модулів); демо-актор — DEMO_ACTORS за id (локального дзеркала
     більше немає).
  6. Кнопки «Масові дії» — група посилань у вмісті сторінок «Замовлення», «Проблеми», «Накладні», «Комплектація» (не в
     діях заголовка: на телефоні вони розтягуються на всю ширину). Розмітку повторено на 4 сторінках, бо спільний
     компонент у app/components — поза пакетом. Фільтр переноситься лише при точному відповіднику кожного активного
     фільтра. Країна в масовій дії порівнюється без регістру й пробілів (`upper(trim)`), у списках сторінок — точним
     збігом коду: для записів із малими літерами набір масової дії ширший (людина бачить список перед підтвердженням).
     *(Далі: панель підтвердження показує ВЕСЬ прив'язаний список (≤ 500) з «Не включати» — фінальний огляд, п. 5.)*
  7. DocumentsView: `useState` перенесено перед раннім `return` (порушення правил хуків при зміні фільтра на недійсний).
- 02.12.2026, I-B (інтеграційний раунд, командний шар):
  1. Посилання у відповідях інструментів даних — масив `results` (а не `links`) у формі документації Shopify
     build-app-data.md: сторінка застосунку — `{ url: "app://app/<шлях>" }` (лише `url`, без type/name/mimeType;
     `appLinkUrl` замість `appLinkUri`, форма `app://app…` за прикладом `app://email/123`); посилання-ресурс — лише
     накладна `{ type: "resource_link", uri: "gid://onetunne/Shipment/<uuid>", name, mimeType: "application/shipment"
     }`, усі чотири поля обов'язкові, mimeType має відповідати типу gid (`RESOURCE_LINK_TYPES`), без `_meta`. Прибрано
     gid `BulkOperation` з `ot_operation_status` (у операції немає наміру) і mimeType на посиланнях-сторінках `/bulk/…`
     (наміри створення не мають `value`; Sidekick пропонує їх за інструкцією розширення). Підписи сторінок (`name`)
     більше не передаються. Межа розміру ніколи не вкорочує `results`. Перевірено тестами catalog-limits, queries,
     finance, knowledge, pii-size.
  2. `ot_form_link` заповнює форми: надходження / брак — `/warehouse/items/<id>?op=<форма>&qty=N`
     (`itemFormPrefillSearch`); нова партія — `productionPrefill` (`?product=<id>&qty.<variantId>=N`), без кількості —
     лише `?product=<id>`; інвентаризація, матеріали, надходження з партії — без заповнення. `prefilled: true` — лише
     коли адреса несе кількість. Чисті правила перенесено в `app/lib/form-prefill.ts` (хук
     `app/hooks/use-form-prefill.ts` їх реекспортує). Нічого не надсилається (тести: точні адреси, рендер картки
     позиції, loader нової партії, лічильники рухів і партій без змін).
  3. `ot_bulk_candidates`: нове поле `scanTruncated` (фільтр охопив понад `BULK_SCAN_LIMIT` = 5 000 замовлень — Sidekick
     просить звузити фільтр); джерело в каталозі — лише `computeBulkCandidates`; `queryBudget` не змінено (виміряно 6
     запитів на PostgreSQL з поточним кодом I-A).
  4. `finance_partners` у `ot_finance_breakdown`: у `result` додано `total` (скільки рядків повернула команда) і
     `truncated`; рядки — без змін, не більше 30 (`capPartners`). Тож `result` партнерів більше не тотожний
     `runFinanceCommand(...).data` (відрізняється лише цими двома полями й обрізанням).
  5. Аудит фінансових команд із командного шару — `via` = канал: "sidekick" (Sidekick), "telegram" (Telegram), інше —
     "command" (`financeVia`); обробники отримують канал (`HandlerCall`).
  6. `ot_packing_queue.queryBudget` = 10 (виміряно S7-1: лічильники вкладок — з `listPackingQueue`).
- 02.12.2026, фінальний огляд (виправники endpoint_commands і bulk, інтегратор):
  endpoint_commands, №1:
  1. `ot_orders_find` з `noWaybill: true` повертає лише замовлення, яким ще потрібна накладна: статус до передачі
     перевізнику (`PRE_HANDOVER_STATUSES` у `commands/queries/orders.server.ts` = `VALIDATABLE_STATUSES` +
     `PACKING_QUEUE_STATUSES`: paid, awaiting_review, needs_correction, waybill_created, awaiting_picking, packed) і немає
     активної накладної. Раніше умова була «не скасовані й без активної накладної», як у `find_orders` етапу 4.
     - Більше не потрапляють у список: передані, доставлені, скасовані; імпортовані з Shopify як виконані
       (`handed_to_carrier` без накладної); «Відправлено поза застосунком»; демо-історія продажів.
     - Кількість тепер та сама, що на сторінці `/bulk/waybills.create` за тим самим фільтром, крім двох рідкісних станів:
       запаковане замовлення, чию накладну скасували (є у відповіді, як у вкладці «Потрібна накладна», але не на
       сторінці); перевірене замовлення з накладною creating/unknown (є на сторінці як заблоковане, але не у відповіді).
     - Явний `status` разом із `noWaybill: true` перетинається з `PRE_HANDOVER_STATUSES` (`{noWaybill: true, status:
       ["delivered"]}` → 0); такі замовлення — через `status` без `noWaybill`.
     - `noWaybill: false` і `find_orders` асистента етапу 4 не змінено (паритет `find_orders` для `noWaybill: true` більше
       не перевіряється).
     - Перевірено: `tests/stage7/commands/queries.test.ts`, блок «noWaybill=true — orders that still need a waybill»
       (PGlite і PostgreSQL, мутаційна перевірка).
  bulk, знахідки 1–4:
  2. «Остання масова операція» — найновіша ПІДТВЕРДЖЕНА (`confirmed_at` не null; порядок `confirmed_at` ↓, `id` ↓):
     `getBulkOperationStatus` і `ot_operation_status` без `operationId` (за видом або взагалі). Перевірки `previewed` /
     `expired` і скасовані до підтвердження — лише за id; підтвердженої немає → `null`, посилання на `/bulk/<вид>`.
     Причина: сторінка `/bulk/:kind` створює перевірку автоматично під час кожного відкриття, тож «остання» показувала
     її, а не операцію, яку запустила людина. Перевірено: `tests/stage7/bulk/latest-status.test.ts`.
  3. `?operation=<id>` на `/bulk/:kind` показує прогрес лише видимої ПІДТВЕРДЖЕНОЇ операції цього виду
     (`confirmedOperationIdOfKind`, один запит замість чотирьох); для неперевіреної перевірки — звичайна сторінка
     (автоперевірка, підтвердження, «Перевірити ще раз»). На `/operations/:id` неперевіреної перевірки — «Перевірив (не
     підтверджено): …» замість «Запустив».
  4. Посилання на створення накладних будує `waybillScopeFilter` (`bulk-operations/candidates.server.ts`): той самий
     фільтр без статусів, які вже охоплює типовий набір `waybills.create` (paid / awaiting_review / needs_correction).
     - Сторінка перевірки пропонує «Створити накладні для перевірених»: «Далі:» у підсумку, у картці прогресу після
       завершення і на `/operations/:id` завершеної перевірки.
     - Сторінка накладних із фільтром статусу без «Очікує перевірки» (напр. `status=paid`) пояснює, що готових не буде, і
       дає посилання без статусу (`waybillStatusFilterNeverReady`).
     - Посилання — лише за наявності дозволів виду `waybills.create`. Семантика явного фільтра `computeBulkCandidates`
       не змінилася (перегляд, відбиток і числа Sidekick ті самі); кнопки «Масові дії» переносять статус, як і раніше
       (§7.7). Перевірено: `tests/stage7/bulk/waybill-scope.test.ts`.
  5. Панель підтвердження показує ВЕСЬ прив'язаний список (`BulkPreview.readyOrders` — елементи перевірки в порядку
     `seq`, ≤ 500; без персональних даних: id, номер, статус) — розкривний блок «Замовлення цього списку (N)», відкритий
     при N ≤ 20; біля кожного «Не включати» (GET на той самий шлях із `?exclude=`, `operation` прибирається, нова
     перевірка з новим відбитком; при 50 виключених — пояснення замість посилань); «Виключено вручну» — посилання
     «Повернути #N» (§7.3). Прив'язка D11 і автомат станів не змінилися. Список приходить із відповіді дії
     `intent=preview` (без JS — «Готуємо список для підтвердження…»). Перевірено: `tests/stage7/bulk/ready-list.test.ts`
     і E2E (13 із 13; «Не включати» → 12; «Повернути» → 13; 320 px).
  інтегратор (запити виправників):
  6. Посилання `ot_bulk_candidates` (kind `waybills.create`) і `ot_orders_find` (`noWaybill: true`) на
     `/bulk/waybills.create` — `waybillScopeFilter` (п. 4). Числа відповіді лишаються за явним фільтром, тож для
     `status: ["paid"]` сторінка за посиланням ширша за відповідь (типовий набір: також перевірені й ті, що потребують
     виправлення) — свідоме відхилення від «посилання з тим самим фільтром» (§5.1): інакше «накладні для оплачених» не мали
     б готових ні до, ні після масової перевірки. Посилання `orders.revalidate` несе явний фільтр. Перевірено:
     `tests/stage7/commands/paid-waybills-link.test.ts` (ланцюжок «оплачені → перевірка → накладні», мутаційна перевірка).
  7. Опис `ot_operation_status` у каталозі — за п. 2 (479 символів). Опис поля `status` фільтра (`BULK_FILTER_SHAPE`:
     `ot_bulk_candidates`, `ot_bulk_stage_filter`, намір `shipment_create`) підказує Sidekick не передавати статус для
     «накладних для оплачених» (опис `ot_bulk_candidates` уже 507 / 512 символів); наміри друку (`packing_slip_create`,
     `invoice_create`) мають той самий фільтр зі старим описом статусу (`printFilterValue`). `instructions.md` розширення
     даних — п. 1 (без `status` для оплачених, спершу посилання `orders.revalidate`) і «Common questions» (`noWaybill`).
     Файли розширень — лише генератор (`npm run sidekick:tools`, `-- --check`: up to date).
  8. Рядок §5.1 №4: бюджет каталогу `ot_bulk_candidates` виправлено на 14 (у каталозі 14 з I-A, §15.2).
