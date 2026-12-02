# Етап 7 — Shopify Sidekick як основний ШІ (проєкт і контракти)

Документ для власника (розділи 0–1, 14) і для розробників (решта). Слова **МАЄ** / **НІКОЛИ** означають правило, яке
перевіряє автотест. Основа — звіт про можливість `docs/stage7-handoffs/feasibility/report.md` (офіційна документація
Shopify, прочитана 02.12.2026) і рішення ведучого `docs/stage7-handoffs/feasibility/decisions.md` (D1–D15, обов'язкові).
Усе, чого документація Shopify **не** підтверджує, позначено **НЕВІДОМО (тестовий магазин)** — це перевіряє власник за §14.

Позначки стану (як в етапах 5–6): **реалізовано** — працює й перевірено автотестами; **лише демо**; **робочий режим з
імітацією API**; **заплановано**. Стан після S7-0: реалізовано лише контракти (каталог, ліміти, переліки), таблиці бази
(міграція 0014) і маршрути-заглушки; усе інше — пакети S7-1…S7-5 (§15). Нічого з етапу 7 не перевірено на справжньому
Shopify, Sidekick, Nova Post чи основному магазині.

---

## 0. Коротко для власника (один екран)

1. **Sidekick (вбудований ШІ Shopify) стає основним помічником.** Власного ШІ-чату й платних ШІ-сервісів немає. Ви
   пишете Sidekick в адмінці Shopify — він викликає «інструменти» нашого застосунку й відповідає. Кнопка «Запитати
   Sidekick» з'явиться в застосунку там, де Sidekick доступний.
2. **Sidekick лише читає й готує.** Він може показати замовлення, проблеми, залишки, партії, фінанси (лише вам) і
   **відкрити потрібну сторінку застосунку з уже заповненим фільтром або формою**. Будь-яку зміну (створити накладні,
   скасувати, переоформити, прийняти товар, виправити дані) підтверджуєте **ви або працівник кнопкою на нашій сторінці**.
   Так вимагає Shopify («Keep data extensions read-only… the merchant confirms the change») — і так безпечніше.
3. **Масові дії — до 500 замовлень за раз:** перевірка → «готові N / проблемні M (чому)» → **одне** підтвердження саме
   цього списку → фонова черга → прогрес і підсумок → проблемні пропускаються й показуються списком → дублікатів немає
   (одна активна накладна на замовлення). Одночасно — одна операція кожного виду.
4. **Права ті самі, що в застосунку.** Кожен виклик перевіряється на нашому сервері. Фінанси — **лише власнику**;
   працівник отримає відмову навіть через Sidekick.
5. **Персональні дані покупців Sidekick не отримує**: ні імен, ні адрес, ні міст/індексів, ні телефонів, ні email, ні
   приміток, ні номерів накладних/трекінгу. Лише номери замовлень, коди країн, коди проблем, кількості, (вам) суми.
6. **Журнал команд** — кожен виклик (хто, який інструмент, результат, тривалість) зберігається 180 днів без персональних
   даних і сум.
7. **Що невідомо до вашої перевірки (§14):** чи доступний Sidekick на вашому тарифі/регіоні, чи розуміє українську, чи
   працюють розширення в мобільному Shopify, чи підходить Custom distribution. Тому спершу — **тестовий магазин**, не
   основний; реальні накладні не створюються (`NOVA_POST_SHIPMENTS_ENABLED` не вмикається).
8. **Telegram/WhatsApp** не можуть «говорити» з Sidekick (зовнішнього API немає). Для них готуємо той самий каталог
   команд у нашому сервері (етап 8 — лише з вашого дозволу, зі своєю прив'язкою користувачів і підтвердженнями).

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
| Дії (наміри) `admin.app.intent.link` | **Так**: лише відкривають сторінку застосунку з даними; типи — з фіксованого списку Shopify [ACT] | 4 наміри (§6): накладні (створити/змінити), пакувальні листи, інвойси. Для складу й виробництва типів немає → посилання `app:` на наші форми. |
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
інструмента даних (→ намір + кнопка); власні типи намірів (→ посилання `app:` на наші форми); дії над `shopify/Order`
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
  routes/sidekick-tool.tsx           /api/sidekick/tools/:tool (поза /app і /demo; POST + OPTIONS)        S7-2
    1) Origin ∈ {https://extensions.shopifycdn.com, origin SHOPIFY_APP_URL}, інакше 403 — ДО authenticate.admin
    2) authenticate.admin(request) → { sessionToken, cors }
    3) непорожній sessionToken.sub, інакше 403
    4) resolveShopifyActor(db, sub, OWNER_SHOPIFY_USER_IDS) → ServiceContext
    5) modules/commands/dispatch.server.ts — канал "sidekick", лише інструменти даних каталогу            S7-1
    6) межа розміру → cors(json); рядок command_journal на КОЖЕН результат
  modules/commands/                  catalog.ts, limits.ts, types.ts (S7-0); dispatch, journal, projections,
                                     queries/* (S7-1) → наявні сервіси (runAssistantTool, runWarehouseCommand,
                                     runFinanceCommand, queryProblems, listPackingQueue, …)
  modules/bulk-operations/           перегляд → підтвердження (CAS) → завдання bulk.operation → наявний сервіс
                                     на кожне замовлення → прогрес                                         S7-3
  modules/knowledge-base/            статті uk/en + пошук для ot_help                                       S7-1
  таблиці: command_journal, bulk_operations, bulk_operation_items (міграція 0014, S7-0)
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

## 4. Маршрути й файли-заглушки

Маршрути (`app/routes.ts`, додано S7-0; сторінки монтуються двічі — `/demo/*` і `/app/*`, усі нові — до `:section`):

| Маршрут | Файл | /demo | Власник реалізації | Призначення |
|---|---|---|---|---|
| `api/sidekick/tools/:tool` | `routes/sidekick-tool.tsx` | **немає** (поза макетами) | S7-2 | Інструменти даних Sidekick (§4.1) |
| `bulk/:kind` | `pages/bulk-operation.tsx` | так | S7-3 | Масова операція / друк частинами (§7) |
| `operations/:operationId` | `pages/operation-status.tsx` (ресурсний, JSON) | так | S7-3 | Прогрес операції (§7.6) |
| `sidekick/shipment/:shipmentId` | `pages/sidekick-shipment.tsx` | **немає** (лише `/app`) | S7-4 | Сторінка наміру `application/shipment edit` (§6) |

Заглушки (S7-0 створив; кожна компілюється й відповідає 501 після перевірки доступу; власник замінює повністю):

| Файл | Майбутній власник | Що вже є (контракт) |
|---|---|---|
| `app/routes/sidekick-tool.tsx` | S7-2 | GET → 405, інше → 501 JSON `{ error: { code: "unavailable" } }`, без CORS |
| `app/server/sidekick-context.server.ts` | S7-2 | `SIDEKICK_EXTENSIONS_ORIGIN`, типи `SidekickContext`, `SidekickContextResult`; `isAllowedSidekickOrigin`, `getSidekickContext` кидають «not implemented» |
| `app/modules/bulk-operations/digest.server.ts` | S7-3 | **реалізовано**: `bulkIdsSha256` (§7.3) |
| `app/modules/bulk-operations/operations.server.ts` | S7-3 | сигнатури `previewBulkOperation`, `confirmBulkOperation`, `cancelBulkOperation`, `processBulkOperationChunk`, `purgeBulkOperations`, типи входу/результату |
| `app/modules/bulk-operations/status.server.ts` | S7-3 | сигнатура `getBulkOperationStatus` → `ToolOutput<"ot_operation_status">["operation"]` |
| `app/pages/bulk-operation.tsx` | S7-3 | loader/action: `getRequestContext` → 501 |
| `app/pages/operation-status.tsx` | S7-3 | loader: `getRequestContext` → 501 JSON |
| `app/pages/sidekick-shipment.tsx` | S7-4 | loader/action: `getRequestContext` → 501 |

### 4.1. `POST /api/sidekick/tools/:tool` (S7-2) — контракт

- Методи: `OPTIONS` (передпольотний; спершу перевірка Origin, потім `authenticate.admin` відповідає 204 з CORS), `POST`.
  Інші → 405 (`Allow: POST, OPTIONS`), журнал `method_not_allowed`.
- Origin: точний збіг з `https://extensions.shopifycdn.com` або origin `SHOPIFY_APP_URL` (схема + хост + порт). Немає /
  інший → 403 **до** `authenticate.admin` (тест: шпигун не викликаний), журнал `origin_denied` (actor null).
- Без ключів Shopify / бази → 503 `unavailable` (журнал `error`, якщо база доступна; інакше лише лог без тексту помилки).
- `authenticate.admin` кинув `Response` (401 тощо) → та сама відповідь + CORS, журнал `unauthenticated`.
- Порожній `sessionToken.sub` → 403 `unauthenticated` (НЕ «невідомий працівник»).
- Тіло > 8 КБ → 413 `too_large` (читання з межею, незалежно від Content-Length); не JSON → 400 `invalid_input`.
- `:tool` не з каталогу або не `kind: "data"` → 404 `unknown_tool` (у журнал — назва `unknown`, сирий текст не пишеться).
- Далі — `executeCommand` (§5.0); коди → HTTP: ok 200 · invalid_input 400 · forbidden / owner_only 403 · not_found 404 ·
  too_large (відповідь) 500 · error 500 (повідомлення `error.generic` англійською, без SQL і параметрів).
- Відповідь: `application/json; charset=utf-8`, `Cache-Control: no-store`, CORS від `cors()` з `authenticate.admin`.
- Журнал — рядок на КОЖЕН результат (§9).
- Аналога в `/demo` немає (тест).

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
   `normalizeOrderNumber`; посилання — `appLinkUri(path)` / `appGid(type, id)` з фіксованими англійськими назвами.
5. Вихід — `tool.output.parse` (суворо; невідповідність = помилка програміста → `error`, лог лише коду).
6. Розмір JSON ≤ 8 000 символів, інакше `too_large` (проєкції МАЮТЬ тримати межі `RESPONSE_LIST_LIMITS`, назви ≤ 80).
7. Повертає також `durationMs`, `responseChars`, `operationId?` для журналу.

Дозвіл `confirmed: true` НІКОЛИ не передається з диспетчера; записувальні команди асистента/складу/фінансів у каналі
`sidekick` недосяжні (тест S7-1).

### 5.1. Таблиця інструментів

Скорочення: **Д** — дані (`ot-sidekick-data`, `admin.app.tools.data`), **П** — підготовчі (дії, `ot-sidekick-actions`,
`shopify.tools.register` на сторінці наміру). Канали: S — sidekick, T — telegram (етап 8, після дозволу власника).
Класи даних (`DATA_CLASSES`) — §8. Бюджет — найбільше SQL-запитів (S7-1 вимірює на PostgreSQL; перевищення — рядок у §18).

| # | Назва | Вид | Канали | Дозвіл | Ризик | Вхід (головне) | Вихід (головне) | Бюджет | Джерело |
|---|---|---|---|---|---|---|---|---|---|
| 1 | `ot_orders_find` | Д | S, T | `orders.view` | read | status[], country, problemCategory, problemCode, hasProblems, noWaybill, delay, placedFrom/To, priority, limit ≤ 20 | total, truncated, orders[{orderNumber, status, countryCode, placedOn, priority, waybill, openProblems, problemCodes ≤ 3, delay}], links | 4 | `runAssistantTool` (`find_orders` — та сама семантика фільтрів), `queryProblems`; новий `commands/queries/orders.server.ts` |
| 2 | `ot_order_status` | Д | S, T | `orders.view` | read | orderNumber | статус, країна, позиції (SKU, назва, к-сть), проблеми (код, поле, категорія, джерело, чи є пропозиція), накладна (id, стан, перевізник, статус відстеження, передано/доставлено), пакування, доступні дії, links (картка, накладна-gid з mimeType `application/shipment`) | 10 | `loadOrderAggregate`, `findActiveShipment`, `isReissuable`, `problemCategory`; новий `queries/order-status.server.ts` |
| 3 | `ot_problems_summary` | Д | S, T | `problems.view` | read | category, source, severity, country, limit ≤ 20 | totalOpen, orders, byCategory, groups[{code, category, source, severity, count, orders, withSuggestion, sampleOrderNumbers ≤ 3}], links | 4 | `queryProblems`; новий `queries/problems.server.ts` |
| 4 | `ot_bulk_candidates` | Д | S, T | `orders.view` (+ інформативно дозволи виду) | read | kind (5 видів), filter, docs | matched, ready, blocked, overLimit, sampleReady, blockedByReason[{code, count, samples}], allowed, missingPermissions, parts, links (сторінка /bulk з фільтром; для накладних — mimeType `application/shipment`) | 12 | передумови `createWaybill` / `validateOrderById` / `requestShopifyResync` / `refreshShipmentTracking` / `loadPrintBatch`; новий `queries/bulk-candidates.server.ts` |
| 5 | `ot_shipments_overview` | Д | S, T | `orders.view` | read | country, carrierCode | groups[{group, count, samples ≤ 10}], trackingEnabled, lastTrackingCheckAt, links | 6 | дані `pollTracking`/`shipments`; новий `queries/shipments.server.ts` |
| 6 | `ot_operation_status` | Д | S, T | `orders.view` (свої; власник — усі) | read | operationId або kind (або остання) | operation{id, kind, status, startedBy (роль), itemCount, counts, часи, errorCode, skippedByReason, failedSamples} \| null, links | 4 | `bulk-operations/status.server.ts` (S7-3) |
| 7 | `ot_packing_queue` | Д | S, T | `packing.perform` | read | country | tabs[{tab, count}], urgent, high, oldestWaitingHours, links | 4 | `listPackingQueue` (лише лічильники) |
| 8 | `ot_stock` | Д | S, T | `warehouse.view` | read | mode summary/item/low/materials, sku/barcode, limit | summary (кошики й рівні), item (збіги з резервами й планом), low (≤ 20), materials (≤ 20) — без собівартості | 8 | `runWarehouseCommand` (`stock_summary`, `item_stock`, `low_stock`), `listMaterials` |
| 9 | `ot_production_status` | Д | S, T | `warehouse.view` | read | batchNumber або status / overdueOnly | одна партія (без собівартості й виробника) або список ≤ 20 | 6 | `runWarehouseCommand` (`production_status`), `listBatches` |
| 10 | `ot_restock_recommendations` | Д | S, T | `warehouse.view` | read | limit, model, color | settings, items[{sku, назва, quantity, salesPerDay30, salesPerDay, available, inProduction, planned, coverDays, stockOutDate}] | 25 | `runWarehouseCommand` (`recommendations`; `velocity*` перейменовано — §8) |
| 11 | `ot_form_link` | Д | S, T | `warehouse.view` (+ дозвіл форми) | read | form (6 видів), sku/barcode/batchNumber, quantity | outcome ready/needs_reference/not_found/ambiguous/forbidden, item, quantity, prefilled, missingPermission, links (наша форма з заповненням) | 4 | `searchStockItemIds`, `OPERATION_PERMISSIONS`, `materialStockPermission`; новий `queries/form-links.server.ts` |
| 12 | `ot_finance_summary` | Д | S, T | `finance.view`, **лише власник** | read | period (шаблон або {from,to} ≤ 366 дн.), currency, compare | `{ result: FinanceSummaryResult, links }` без змін | 40 | `runFinanceCommand("finance_summary")` |
| 13 | `ot_finance_order` | Д | S, T | `finance.view`, **лише власник** | read | orderNumber, currency | `{ result: FinanceOrderResult, links }` | 40 | `runFinanceCommand("finance_order")` |
| 14 | `ot_finance_breakdown` | Д | S, T | `finance.view`, **лише власник** | read | dimension top_products/top_countries/partners/shipping/production, period, productionPeriod 30/90/365 | `{ dimension, result: FinanceTopResult \| FinancePartnersResult \| FinanceShippingResult \| production_costs, links }` | 40 | `runFinanceCommand("finance_top" / "finance_partners" / "finance_shipping")`, `loadProductionStats(…, { actor })` |
| 15 | `ot_finance_attention` | Д | S, T | `finance.view`, **лише власник** | read | — | `{ result: FinanceAttentionResult, links }` | 80 (панель!) | `runFinanceCommand("finance_attention")` |
| 16 | `ot_help` | Д | S, T | будь-який активний користувач | read | query 2–200, language uk/en, topic | articles ≤ 5 [{slug, title, summary ≤ 600, language, topic}], links | 1 | новий `app/modules/knowledge-base/search.ts` (замість `NullKnowledgeBase`) |
| 17 | `ot_bulk_stage_filter` | П | S | `orders.view` (сторінка перевіряє дозволи виду) | stage | поля фільтра, excludeOrderNumbers ≤ 50, clear | staged, outcome, kind, readyCount | 12 (GET перегляду сторінки) | `app/hooks/use-staging-tools.ts` (S7-4) |
| 18 | `ot_shipment_stage_action` | П | S | `orders.view` (кнопки — свої дозволи) | stage | action cancel/reissue/reconcile/refresh_tracking | staged, outcome, action | 0 | `app/hooks/use-staging-tools.ts` (S7-4) |

Правила для всіх інструментів даних: відповідь має посилання `app:` на сторінку, що показує те саме (`appPage`);
**НІКОЛИ** — запис у базу (крім рядка журналу), виклик перевізника чи Shopify Admin API із записом.

Особливі правила:
- **`ot_bulk_candidates` (waybills.create):** `createWaybill` створює накладну лише для статусу `awaiting_review`
  (замовлення пройшло перевірку). «Оплачені» (статус `paid`) — заблоковані з кодом `blocked.status` і підказкою спершу
  виконати `orders.revalidate` (посилання). Перевізник без `createShipment` або без перевізника → усі `blocked.carrier_not_configured`
  / `blocked.no_carrier` (у робочому режимі без `NOVA_POST_SHIPMENTS_ENABLED=true` так і буде — D7). Заповненість даних
  відправника — та сама перевірка, що в `createWaybill` (потрібен експорт `missingShipperFields` — REQUEST, §15).
- **`ot_finance_attention`** використовує `loadFinanceDashboard` (≈ 71 запит): S7-1 МАЄ виміряти p95 на PostgreSQL; якщо
  > 700 мс — полегшений шлях або відмова від інструмента (рядок у §18).
- **`ot_form_link`**: форма відкривається з параметрами запиту (`?op=…&sku=…&qty=…` — точні ключі визначає S7-4 разом із
  заповненням форм, за погодженням власника); без заповнення — просто відкриває форму. Підтвердження — наявний потік
  preview → confirmed; `receive_production` лишається `assistantRisk: "critical"` (людина підтверджує завжди).

### 5.2. Покриття списку команд власника

| Команда власника | Як виконується через Sidekick | Де підтвердження |
|---|---|---|
| Створити накладну (одне замовлення) | `ot_order_status` → намір `shipment_create` (фільтр `orders=1850`) | кнопка на `/bulk/waybills.create` |
| Накладні масово / для країни / для оплачених | `ot_bulk_candidates` (kind `waybills.create`, filter country/status) → намір `shipment_create` | перегляд «готові/проблемні» → одна кнопка → черга |
| Переоформити / скасувати накладну | `ot_order_status` (gid накладної, mimeType `application/shipment`) → намір `shipment_edit` → `ot_shipment_stage_action` | кнопка на `/sidekick/shipment/:id` (наявні `reissueWaybill` / `cancelWaybill`) |
| Друк накладних (етикеток) та інвойсів | намір `packing_slip_create` / `invoice_create` → `/bulk/documents.print` | частини ≤ 50 (листи, інвойси) / ≤ 25 (етикетки) → наявні сторінки друку |
| Замовлення без накладних | `ot_orders_find` (`noWaybill: true`) | — (читання) |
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

## 6. Наміри (`INTENTS` у catalog.ts; розширення `ot-sidekick-actions`, ціль `admin.app.intent.link`)

4 з 5 (обережне припущення: кожна пара тип × дія — окремий намір; **НЕВІДОМО**).

| id | Тип / дія | Адреса | Значення (усі поля необов'язкові) | Підготовчі інструменти |
|---|---|---|---|---|
| `shipment_create` | `application/shipment` / `create` | `/app/bulk/waybills.create` | фільтр (`BULK_FILTER_SHAPE`) | `ot_bulk_stage_filter` |
| `shipment_edit` | `application/shipment` / `edit` | `/app/sidekick/shipment/{id}` | `id` (GID `gid://onetunne/Shipment/<uuid>` → останній сегмент у шлях, mapTo param) | `ot_shipment_stage_action` |
| `packing_slip_create` | `application/packing-slip` / `create` | `/app/bulk/documents.print` | фільтр | `ot_bulk_stage_filter` |
| `invoice_create` | `application/invoice` / `create` | `/app/bulk/documents.print` | фільтр | `ot_bulk_stage_filter` |
| (резерв) | `application/return` / `create`? | — | — | рішення власника |

Правила:
- Схеми значень НЕ мають `required` (Shopify відхиляє); значення — `z.object(BULK_FILTER_SHAPE)` без `.strict()`:
  поля канонічного типу Shopify ігноруються сторінкою (тест).
- Поля фільтра передаються рядком запиту з ключами `BULK_FILTER_QUERY_KEYS` (`status`, `country`, `orders`, `category`,
  `from`, `to`, `priority`, `delay`); найбільший фільтр (5 статусів, 20 номерів, усі поля) + шлях ≤ 500 символів (тест).
  Серіалізація — `bulkFilterToQuery`, розбір — `bulkFilterFromQuery` (недійсне значення → помилка, а не «усі замовлення»).
- Документи `documents.print`: рядок `docs=` має пріоритет; інакше — за типом наміру `INTENT_DOCUMENTS`
  (packing-slip → лист + етикетки; invoice → інвойс; shipment → етикетки).
- Сторінка наміру: читає `shopify.intents.request.value` (на сервері — `?intent=` лише при першому завантаженні),
  завершує `shopify.intents.response.ok({ operationId })` / `.closed()`; **шлях сторінки не змінюється** під час потоку
  (зміна шляху тихо закриває намір, [ACT]) — прогрес через параметр запиту або стан компонента.
- Чи приймає Shopify додаткові поля фільтра на типі-заглушці `application/shipment` ([SHIP-TYPE]: лише `id`,
  `additionalProperties: true`) — **НЕВІДОМО** до `shopify app deploy --no-release` (§14, крок 10).

Посилання з інструментів даних: `resourceLinkSchema` — `{ type: "resource_link", uri, name, mimeType? }`; `uri` —
`app:/app/<шлях>` (`appLinkUri`) або `gid://onetunne/<Order|Shipment|BulkOperation>/<uuid>` (`appGid`); `name` —
фіксований англійський підпис (ASCII, ≤ 80); `mimeType` — тип наміру для ланцюжка «дані → дія». Точний формат `app:`
(чи додає Shopify `/app`) — **НЕВІДОМО** (§14).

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

### 7.4. Обробка (завдання `bulk.operation`)

- CAS `queued → running` (`started_at`) або продовження `running` (відновлення після збою); `cancelled` → решта `pending`
  → `skipped` `cancelled`, кінець.
- **Збережений актор**, не `SYSTEM_ACTOR`: роль і дозволи відновлюються з `actor_id` без створення рядка працівника
  (REQUEST: варіант `resolveShopifyActor` без реєстрації, §15); демо — `DEMO_ACTORS`. Перед КОЖНОЮ частиною — дозволи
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

`/operations/:operationId` (ресурсний JSON, той самий origin, `getRequestContext`) і `ot_operation_status` повертають
`ToolOutput<"ot_operation_status">["operation"]` (`getBulkOperationStatus`): працівник — лише свої (чужа = «не знайдено»),
власник — усі. Сторінка `/bulk/:kind` опитує прогрес (без зміни шляху під час наміру). Щоденне завдання
`commands.purge`: видаляє `command_journal` старші за 180 днів, кінцеві операції (з елементами — каскад) з
`finished_at` старшим за 180 днів, позначає `expired` прострочені перегляди.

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

Без сирого входу, тексту запиту, персональних даних і сум (тест S7-1). Записи змін і далі — `audit_log` наявних раннерів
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
  аудит `finance.command_*` з `via: "assistant"`, доки не додано `"sidekick"` — REQUEST).
- Числа передаються **без змін** у полі `result` (той самий об'єкт, що `runFinanceCommand(...).data`): стан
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
- Пошук — простий (ключові слова/теми, без зовнішніх сервісів), детермінований; результат ≤ 5 статей.
- Майбутній ШІ-помічник підтримки (етап 10) використовує ту саму базу (через `integrations/knowledge`).
- Хто пише й затверджує тексти — власник (відкрите питання).

---

## 14. Перевірка власником на тестовому магазині (після S7-5; НІКОЛИ не на основному)

`NOVA_POST_SHIPMENTS_ENABLED` не вмикати. Покроково:
1. Прочитати сторінки Sidekick у Help Center (або дозволити help.shopify.com у середовищі): тариф, регіон, мова; чи
   підходить ваш основний магазин.
2. Встановити Shopify CLI ≥ 3.90 (`npx @shopify/cli@latest version`). Створити тестовий магазин. Прив'язати **тестову**
   конфігурацію (`shopify app config link`). У Dev Dashboard переконатися, що встановлення керує Shopify (не старий OAuth).
3. `shopify app dev`, відкрити адмінку тестового магазину напряму (клавіша `p` не підтримується). У журналах Dev Dashboard —
   подія Sidekick з перевіркою безпеки OK.
4. У Sidekick (веб) спитати **українською**, потім англійською: «Які замовлення без накладних?», «Скільки товару X на
   складі?». Записати: чи запропоновано застосунок, який інструмент викликано (журнал команд), мова відповіді, час.
5. Повторити як **працівник**: фінансове питання — відмова; замовлення — у межах прав.
6. Попросити Sidekick створити накладні: відкривається `/app/bulk/waybills.create`, перегляд показує
   `carrier_not_configured`, підтвердження вимкнене.
7. Кнопка «Запитати Sidekick»: видно лише там, де Sidekick увімкнено; запускає питання; нічого не відбувається саме.
8. Кроки 4 і 7 — у мобільному застосунку Shopify (iOS/Android).
9. Порівняти фінансові відповіді зі сторінкою фінансів; записати перефразування чи перерахунки.
10. `shopify app deploy --no-release` для тестового застосунку: валідація намірів (наші поля фільтра на
    `application/shipment`) без помилок і листів-блокувань. Випуск — лише після кроку 9.
11. У демо: `npm run test:e2e:stage7` — повний масовий потік із прогресом на тестовому перевізнику.
Також: якщо застосунок створено не в організації магазину — потрібен IP allowlist хостингу ([IPAL], з 20.11.2026 для
нових встановлень).

---

## 15. Пакети робіт і власність файлів

Порядок: **S7-0** → (**S7-1**, **S7-3**, **S7-4** паралельно) → **S7-2** → **S7-5** (report.md §5).

| Пакет | Файли (власність) |
|---|---|
| S7-0 | `docs/stage7-design.md`; `app/modules/commands/{catalog,limits,types}.ts`; таблиці етапу 7 у `app/db/schema.ts` + `drizzle/0014_stage7_sidekick.sql` (+ знімок); нові рядки `app/routes.ts`; `tests/stage7/{catalog-limits,migration}.test.ts`; заглушки (§4) |
| S7-1 | `app/modules/commands/{dispatch,journal}.server.ts`, `projections/*`, `queries/*`; `app/modules/knowledge-base/**`; тести `tests/stage7/commands-*` |
| S7-2 | `app/routes/sidekick-tool.tsx`, `app/server/sidekick-context.server.ts` |
| S7-3 | `app/modules/bulk-operations/**`; `app/pages/bulk-operation.tsx`, `app/pages/operation-status.tsx`; рядки завдань `bulk.operation`, `commands.purge` у `app/modules/shopify-sync/jobs.ts` і мапі обробників (мінімально); `app/i18n/messages/*/bulk*` |
| S7-4 | `app/lib/app-bridge.client.ts`, `app/components/ask-sidekick.tsx`, рядок у `app/components/shell.tsx`, `app/hooks/use-sidekick-intent.ts`, `app/hooks/use-staging-tools.ts`, `app/pages/sidekick-shipment.tsx`, `app/i18n/messages/*/sidekick*`; (за погодженням) заповнення форм складу/виробництва з параметрів |
| S7-5 | `extensions/**`; розділ `[sidekick]` у `shopify.app.toml`; `scripts/gen-sidekick-tools.mjs`; `scripts/e2e-stage7.mjs`; `docs/stage7-testing.md`, `docs/sidekick-readiness.md`; скрипти `package.json` |

Відомі запити до ведучого (файли поза пакетами):
- `app/db/seed/seed.server.ts`: на початок `DEMO_RESET_TABLES` — `bulkOperationItems, bulkOperations, commandJournal`
  (+ імпорт); без цього падає `tests/stage6/core/demo-reset.test.ts` (перевірено: з цим рядком — 3/3).
- `tests/stage6/core/migration-stage5-data.test.ts` (рядок 230 `expect(journal.entries.at(-1)).toBe(e13)` — «0013
  остання»): замінити на перевірку, що всі пізніші міграції пізніші за 0013 (перевірено: 3/3); роль «остання міграція»
  переходить до `tests/stage7/migration.test.ts`. Не послаблення: 0013 і далі перевіряється повністю.
- `app/modules/shipments/waybill.server.ts`: експорт `missingShipperFields` (S7-1, сухий прогін накладних).
- `app/server/context.server.ts`: варіант `resolveShopifyActor` без реєстрації працівника (S7-3, збережений актор).
- `app/modules/finance-reports/commands.server.ts`: `via: "sidekick"` у `RunFinanceCommandOptions` (необов'язково).
- `app/server/production-runtime.server.ts`: планування `commands.purge` в `ensureJobWorker` (S7-3, один рядок).
- Точки входу в масові операції з наявних сторінок (кнопки на «Замовлення», «Проблеми», «Накладні») — за бажанням.

---

## 16. Тести (обов'язкові, крім S7-0 — у report.md §5)

- S7-0 (**реалізовано**): `catalog-limits.test.ts` (ліміти, назви/описи, ризики, канали, права й фінанси, суворі схеми,
  ключі персональних даних, наміри без `required`, маршрути, джерела, копії переліків, імпорти каталогу, фільтр ≤ 500,
  бюджет 8 000 на реалістичних найбільших відповідях, відбиток); `migration.test.ts` (0014 на PGlite і PostgreSQL з
  даними етапу 6, CHECK/індекси/каскади, `drizzle-kit check`, `generate` без змін + контроль чутливості).
- Безпекові перевірки кожного пакета — з доказом «тест падає без перевірки» (тимчасово прибрати, запустити, повернути,
  `sha256sum`), як у S7-0.

---

## 17. Відкриті питання й НЕВІДОМО

1. Custom distribution, тариф/регіон, українська, мобільний застосунок, фільтрація інструментів за правами (§14).
2. Формат `app:` (з `/app` чи без) і чи приймається GID `gid://onetunne/…` для ланцюжка дані → намір.
3. Чи рахується кожна пара тип × дія окремим наміром; чи приймає `application/shipment` наші поля фільтра.
4. Чи завжди ID token пісочниці має `sub` (порожній → 403).
5. Чи можна надсилати фінансові агрегати в Sidekick (зберігання/навчання не задокументовані) — рішення власника (D1: так).
6. 5-й намір — `application/return`? Хто пише статті довідки? Пороги затримок `DELAY_THRESHOLD_HOURS` (48/72/168 год).

---

## 18. Відхилення

Формат: дата, пакет, що відрізняється від цього документа / report.md, чому, чим перевірено.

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
     з підказкою `orders.revalidate`.
