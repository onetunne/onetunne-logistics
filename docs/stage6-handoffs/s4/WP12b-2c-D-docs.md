ENGINEER D hand-off (WP12b part 2c, step S4): stage 6 documentation

Summary: all six documents are written or updated, in Ukrainian. I changed no app code and ran no git command that changes the tree or history. I touched no external services and did not change render.yaml.

While checking the docs against the code I found two real app gaps. I did not fix them because my package is docs only. They are REQUESTS 1 and 2, and the docs describe them honestly as known limitations, with a workaround.

## Files
Created:
- `/home/user/onetunne-logistics/docs/stage6-testing.md` (about 380 lines, modelled on `docs/stage5-testing.md`). Sections:
  - 0: rules, what is verified and what is not.
  - 1.0–1.19: demo walk-through of every finance page.
  - 2.0–2.8: test store. Covers what is read from Shopify and which scopes it needs (derived from the code), Render branch, `read_all_orders`, webhooks, `includeTestOrders`, enabling NBU, RC1–RC5, manual import of a Nova Post file, logs.
  - 3: automated checks, plain steps (`npm run check`, PostgreSQL, `test:e2e:stage6` / `stage5`).
  - 4: known limitations.
  - 5: table "перевірено локально" vs "через реальний API". The real-API column is "ні" for every stage 6 item.
  - 6: what the owner should send back.

Modified:
- `/home/user/onetunne-logistics/docs/stage6-design.md`
  - §24 rewritten. It is the only section before the end of file, so only §24 changed there.
    - 24.1: per-package table (WP0…WP12b) with the four status marks, test dirs, what is not verified on real services, and the hand-off file.
    - 24.2: summary by status mark.
    - 24.3: results, only runs that were actually done, cited from the checkpoint and hand-offs. The S4 full suite, the stage 6 E2E and S5 are marked «ще не внесено».
    - 24.4: changes to earlier stages.
    - 24.5: documents.
  - §21.5: appended subsection «Відхилення кроку S4 (D — WP12b-2, частина 2c …)» after E2's subsection, 5 items.
- `/home/user/onetunne-logistics/ROADMAP.md`
  - Stage 6 section replaced, in the existing style (✅ 🔌 🧪 ⏳). Subsections: Реалізовано, Зміни в коді попередніх етапів, Перевірка, Незалежні огляди, Не перевірено на реальних сервісах, Обмеження.
  - The stage 6 line under «Наступні етапи» is updated.
  - Two journal entries added (2026-12-01 WP5/S1/S2; 2026-12-02 S3/S4).
- `/home/user/onetunne-logistics/CLAUDE.md`
  - Heading now says «РЕАЛІЗОВАНО (кроки S1–S4); попереду фінальний огляд S5 і PR #6».
  - Added a module map: finance/core, periods, fx, costing, finance-sync, order-finance, shipping-costs + finance-import, expenses, partners, returns, finance-analytics, finance-reports, demo seed, `docs/finance-readiness.md` with its test, `docs/stage6-testing.md`, `test:e2e:stage6`.
  - Added invariants: closed months come from snapshots only; «Чистий прибуток» only via `profitLabelFor`; `requireFinanceOr403` on new routes; I11 walks every route; dashboard query budget < 80 (perf-pg); no new scopes; demo PGlite `shared_buffers=32MB`; render.yaml is not changed.
  - The architecture tree line is updated.
  - No existing rule was deleted. The file grew by 18 lines (+21 / −3).
- `/home/user/onetunne-logistics/README.md`
  - Stage 6 status line and a link to `docs/stage6-testing.md`.
  - New «Етап 6 у демо» summary for the owner.
  - The demo memory paragraph is replaced with E2's recommended text, kept almost word for word:
    - `NODE_OPTIONS=--max-old-space-size=192`, plus how to set it in Render → Environment;
    - `shared_buffers=32MB`, peaks 333–348 / 308–311 / ≈417 MiB;
    - the first start takes longer and `/healthz` returns 200 only after seeding;
    - not verified on Render.
  - A `test:e2e:stage6` row in the commands table.
  - A note that stage 6 adds no new scopes, that NBU is off by default, and that Nova Post invoices are imported manually.
- `/home/user/onetunne-logistics/docs/shopify-test-server.md`
  - The existing «Етап 6» section (written by WP3) is corrected. There were three false claims:
    - that the finance settings page has a store-wide «Перечитати фінанси з Shopify»;
    - that saving `includeTestOrders` recalculates test orders;
    - that the job shows as «Фінансова синхронізація замовлення».
  - A stale «Стан на момент написання» paragraph is replaced.
  - New subsection «7. Дозволи й інше…», derived from the code:
    - no new scopes;
    - `read_orders` (from `write_orders`) is used for OtOrderFinance, agreements, refunds, OtOrdersUpdatedSince and the REFUNDS_CREATE / ORDERS_EDITED webhooks;
    - `read_products` + `read_inventory` are used for `unitCost` hints;
    - how to enable NBU (bank.gov.ua);
    - Nova Post invoices are file import only.

## App fixes
None (docs only). The defects I found are under REQUESTS 1–3.

## How to run
- Docs tests: `npx vitest run tests/stage5/readiness-docs-scripts.test.ts tests/stage6/reports/readiness-docs.test.ts tests/stage6/golden/coverage-matrix.test.ts tests/stage6/e2e-script.test.ts tests/i18n`
- Demo check, as I did it: copy `build/`, `drizzle/`, `workers/`, `server.mjs` and `package.json` into a temp dir and symlink `node_modules`. Then run `DEMO_MODE=true DEMO_DATA_DIR=<fresh>/db PORT=3977 NODE_ENV=production NODE_OPTIONS=--max-old-space-size=192 node server.mjs`.

## Results
- The docs and i18n tests above passed twice, the second time after all my edits: **9 files, 45/45 passed**. This covers both readiness-docs tests, the coverage matrix (which reads `stage6-design.md` §20.8; untouched), the e2e-script test and `tests/i18n`.
- **Demo check.** I used one private demo server built from the existing `build/` (01:17), on port 3977 with a fresh data dir. Startup logged `demo.runtime_ready`. Playwright, owner, 1280 px:
  - Pages: /demo, /finance, /pnl, /orders, /shipping, /shipping/import, /expenses, /partners, /costs, /rates, /reports (+ export and snapshots tabs), /periods (+ M2), /settings, /analytics, /returns, and 3 order cards (#0988, #0991, #0989). All returned 200. I used their text to anchor the doc's labels and the demo state.
  - The demo state matched the hand-offs: M2 = 10.2026 is closed with «Чистий прибуток»; there are 5 final snapshots plus 1 manual (UAH v2); M1 shows «Закрити не можна … 1».
  - Sample invoice CSV import end to end:
    - step 2 needs the decimal separator «,»;
    - step 3 showed «Зіставлено 8 · Не знайдено 1 · Без номера 1 (35,00 грн) · Розбіжності 12 · Помилки 1 · Дублікати 1», and the control total matched;
    - save: «Збережено документ № …: рядків 16, зіставлено 12, розбіжностей 12»;
    - re-importing the same file gave «Цей файл уже імпортовано … (рахунок № …)» and the save button was disabled.
  - Staff: /finance, /finance/orders and the export → 403. /analytics → /warehouse/analytics; its only finance word is the note «Колонки собівартості доступні лише власнику.». No widget on the home page, and the order card has no finance block.
  - The server is stopped and its temp dirs are deleted. E1's server (pid 1077) was not touched.
- Not run: tsc, build and the full suite (no code changed; the lead runs them). The stage 6 E2E belongs to E1, and the docs state no result for it. English pages and phone widths were not checked visually.

## Deviations
All five are in §21.5 «Відхилення кроку S4 (D …)»:
1. The docs describe actual behaviour: no UI calls `requestFinanceBackfill` / `getFinanceSyncStatus` / `resyncTestOrders`. They describe the per-order workaround instead.
2. Finance jobs appear in «Фонові завдання» under their raw type `finance.sync_order`, and the docs use that name.
3. §24 is a per-package table with the four status marks and only runs that were done.
4. The owner walk-through gives no fixed amounts that depend on the reset day (demo rates). It anchors on order numbers, states, snapshot versions and message texts.
5. Uploading a file in the embedded app is an optional step (2.7) and is marked as not verified.

## Known limitations
- Figures in §24, ROADMAP and README come from the checkpoint and the hand-offs; I did not re-run them.
- My demo check used the 01:17 build. That build predates the uncommitted `app/server/demo-runtime.server.ts` change, which is not mine.
- The import counters quoted in `docs/stage6-testing.md` §1.6 are labelled «на кшталт»; they depend on the reset date.

## REQUESTS
1. **WP10 / lead — `app/pages/finance-settings.tsx`. Financial accuracy, important.**
   - Problem: the action never calls `resyncTestOrders` (`app/modules/order-finance/actions.server.ts`), even though its docstring says the settings page should call it right after `saveFinanceSettings`.
   - Effect: toggling «Враховувати тестові замовлення» leaves already-synced test orders included or excluded as before, until some unrelated re-sync. The P&L can mix states while the banner says test orders are included.
   - When the setting is turned OFF, the order card shows only the banner, so the owner cannot recalculate from the card.
   - Fix: when `changed.includes("includeTestOrders")`, call `resyncTestOrders(ctx)` after saving. Add a page-action regression test (entries reversed / reposted).
2. **WP10 / WP3 — finance settings page or Shopify sync page.**
   - Problem: `getFinanceSyncStatus` and `requestFinanceBackfill` (`finance-sync/facts-view.server.ts`) have no UI.
   - Effect: after the owner grants `read_all_orders`, orders marked `order_unreadable` are never re-read, except one at a time from the order card.
   - Fix: add a status card (orders without facts, orders unreadable, `read_all_orders` granted) and a «Перечитати фінанси з Shopify» button. Also check that §16.4 «Недоступно: потрібен дозвіл Shopify …» is shown somewhere.
3. **Minor, `app/pages/shopify-sync.tsx`:** `jobTypeKey` translates only stage-2 `JOB` types, so finance and FX jobs appear as raw type names. Optionally add i18n labels and then update the docs.
4. **Lead:**
   - After your full run, fill in the places marked «ще не внесено»: §24.3, ROADMAP «Перевірка» (S4 bullet) and `docs/stage6-testing.md` §0.
   - Update `DEVELOPMENT_CHECKPOINT.md`, which I don't own; it still says S3 is in progress and that the WP12b docs are pending.
5. **E1:** `docs/stage6-testing.md` §3 and the README row describe `scripts/e2e-stage6.mjs` from its header: BASE_URL, SCREENSHOTS_DIR, E2E_SKIP_PHONES, E2E_SKIP_EN, E2E_TIMEOUT, E2E_ONLY, the demo reset and the CSV recomputation. If the variables or scope change, tell the lead so these two places get updated.

---
Примітка ведучого (крок S4b): REQUESTS 1–3 (перерахунок тестових замовлень, картка стану синхронізації й «Перечитати
фінанси з Shopify», назви фонових завдань) виправлено — `s4b/F2.md`; REQUEST 4 — ведучий після повного прогону.
