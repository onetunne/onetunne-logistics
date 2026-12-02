<!-- Етап 8, виправлення за фінальним оглядом — виконавець F2b (сторінка «Telegram», env), 2026-12-02 -->

## F2b report: «Telegram» page fixes

All findings in scope fixed. No commits, no real Telegram calls (fake Bot API), no `npm run build`, no `docs/` edits.

### 1. Changed files
`app/pages/telegram.tsx`; `app/i18n/messages/telegram-page.ts`; `app/lib/env.server.ts` (one optional variable
`RENDER_EXTERNAL_URL`); tests `tests/stage8/pages/{telegram-page,render}.test.ts` (updated / extended), new
`tests/stage8/pages/{telegram-real-bot,telegram-texts}.test.ts`. `pages/telegram-simulator.tsx` unchanged (text-only fixes).

### 2. Findings
- **A1(a) — fixed.** `choosePublicUrl`: production → `SHOPIFY_APP_URL` (unchanged); demo → `RENDER_EXTERNAL_URL`; the
  request origin only when `RENDER_EXTERNAL_URL` is missing AND `TRUST_PROXY` is off (same rule as `server.mjs`). Behind a
  proxy without `RENDER_EXTERNAL_URL`: `urlUnknown: true`, connect refused (`publicUrlUnknownDemo`), Telegram not called.
- **A1(b) — fixed.** Demo with a token but no `DEMO_PASSWORD`: `connect`, `disconnect`, `check` → 403
  `demoPasswordRequired` before any Telegram call (owner check first); the UI shows a banner and disables the buttons; the
  simulator still works; production never needs `DEMO_PASSWORD`.
- **A3 (page) — fixed.** Warning in «Прив'язані облікові записи»; reinstall hint under «Бот увімкнено».
- **E2 — fixed.** «Відключити» dialog text accurate with F3's change (notifications skipped while disconnected).
- **E14, E15** (removed `inputMode`; `type="time"` not supported by the UI kit), **E17, E19, E21** (quiet hours: 22:00–08:00
  Kyiv, all notifications silent, not delayed — from `QUIET_HOURS`), **E22** (own row «—»; server refuses
  `ownDisableRefused`; guide only for the owner), **E23** — fixed.
- **E11 / E12** — already compliant in these files; guard tests added (bot English name of `production_ready` now matches
  the page — asserted).

### 3. Tests
`telegram-real-bot.test.ts` (real Express with trust proxy + `@react-router/express`: forged `X-Forwarded-*` never reach
the fake Bot API; connect to `RENDER_EXTERNAL_URL`; refused behind a proxy without it; local dev uses the request origin;
production uses `SHOPIFY_APP_URL`; A1(b) refusals with zero calls, staff refused first, works with a password, no block
without a token or in production, simulator works); `telegram-texts.test.ts`; `render.test.ts` (+6); `telegram-page.test.ts`
(E22 server refusal; demo-connect tests set `DEMO_PASSWORD`).

PGlite: `tests/stage8/pages`, `tests/i18n`, `tests/pages/settings*`, `tests/pages/shell-*nav*` — 18 files, 201/201
(`tests/stage8/pages` 109, was 78); PostgreSQL — 201/201; `tests/unit/{core,security}.test.ts` 19/19; `tsc` 0 errors.

### 4. Mutations (all caught; sha256 verified)
A1(a) request origin always (5 fail), `TRUST_PROXY` ignored (3), A1(b) guard removed (1 each per intent), UI not disabled
(1), block ignores `DEMO_PASSWORD` (2); E22 server / UI / guide, A3 warning / hint, E15, E21, E17 (1 each); old texts (13).

### 5. «Відхилення» (перенесено в docs/stage8-design.md §18, блок «Фінальний огляд»)

### 6. Texts for the owner docs
- «Відключити»: «Telegram перестане передавати застосунку повідомлення — бот не відповідатиме й не надсилатиме сповіщень,
  доки ви знову не підключите. Прив'язки збережуться.» + «Зупинити все можна й без відключення: «Правила бота» → зніміть
  «Бот увімкнено». Тоді бот нічого не виконує й не надсилає сповіщень, лише відповідає «Бот вимкнено власником» (не частіше
  разу на годину).»
- Demo without a password: «Керування справжнім ботом у демо вимкнено» — «Щоб керувати справжнім ботом із демо, задайте
  DEMO_PASSWORD — інакше будь-хто з доступом до демо зможе перепідключити бота.» + «Симулятор чату працює й без цього.»
- Demo behind a proxy without `RENDER_EXTERNAL_URL`: «Адресу демо для вебхука не визначено. На Render її дає змінна
  RENDER_EXTERNAL_URL (Render задає її сам) …»
- Linked accounts: «Видалення працівника в Shopify не вимикає його Telegram: вимкніть прив'язку тут або зніміть «Доступ
  увімкнено» в розділі «Працівники».»
- Own row: «—»; server: «Власний доступ до бота вимкнути не можна. Щоб від'єднати свій Telegram, натисніть «Відв'язати» в
  картці «Мій Telegram».»
- «Правила бота»: «Якщо застосунок видалити з Shopify, бот вимкнеться сам. Після повторного встановлення ввімкніть його тут:
  «Бот увімкнено» → «Зберегти».»
- Quiet hours: «Тихі години: з 22:00 до 08:00 за Києвом усі сповіщення приходять без звуку. Вони не затримуються — лише без
  сигналу.»
- Demo banner: «Симулятор чату працює через той самий конвеєр бота …; на справжньому Telegram ще не перевірено.»
- Facts: a real bot on the demo needs `DEMO_PASSWORD`, which needs `SESSION_SECRET` ≥ 32 characters; Render sets
  `RENDER_EXTERNAL_URL` itself; notifications raised while the bot is disconnected are skipped (not sent after reconnecting).

### 7. Residual risk
In an open demo with a real token, visitors can still link their own Telegram as the demo owner (fictional data) and change
«Правила бота».
