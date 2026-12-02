<!-- Етап 8, фінальний незалежний огляд — рецензент E (документи власника, тексти uk/en, сторінки, демо), 2026-12-02 -->

## Stage 8 owner-facing correctness review (reviewer E)

**Result:** 0 critical, 8 important, 16 minor. Checked on an isolated demo copy (port 3200, stopped afterwards); walked
`docs/stage8-testing.md` §1 in the simulator with Playwright as owner and staff, uk and en, 1280 and 320 px; read the docs,
i18n modules and the code they describe. No repository file changed; no real Telegram / Render / external service.

### Important
**E1 — a stock query with no match traps the chat in «stock search» mode, and the owner's next example phrases are swallowed** (= C3).
`stock/views.server.ts` sets the state when nothing is found; `core.server.ts` textInput routes any text to the state
before `parseCommand`. Demo: «Скільки залишилося чорних бугелів G4?» → «Нічого не знайдено…», then «Скільки ми заробили
сьогодні?» → «🔎 Пошук залишків · Нічого не знайдено за запитом «заробил сьогодн»…», «Надішли всі інвойси» → «…«надішл всі
інвойс»…» (only `/cancel` releases; 15 min). The E2E hides it with `/cancel` before every phrase; the echoed stems look
like typos. Correction: no search state for free-text phrases (or `parseCommand` first); echo the user's own words;
`bot.stock.search.none` mentions `/cancel`.

**E2 — the «Відключити» dialog promises that notifications stop, but they keep coming.** `telegram-page.ts` /
`docs/telegram-bot-setup.md` say «…бот не відповідатиме, сповіщення не надходитимуть»; the notification transport
depends only on the token (`telegramJobTransport`), recipients only on policy; nothing reads `messenger_channel_state`.
Correction: fix the text (stop everything — uncheck «Бот увімкнено») or skip Telegram delivery while not connected.

**E3 — no step to deploy the stage-8 branch on Render; the demo service runs stage 1.** `render.yaml` pins the demo to the
stage-1 branch; «Save and deploy» redeploys the existing build (R36); earlier guides had the Branch → Manual Deploy step
(stage 7: migration 0014; stage 5: variant B for the demo). Deploying stage 8 on a stage-5 server also applies 0012–0014
(stage 6–7 features come along). Correction: a «Branch = `claude/stage-8-telegram-bot` → Save → Manual Deploy → Live»
step before adding `TELEGRAM_BOT_TOKEN`; the demo note; local ZIP of the stage-8 branch.

**E4 — testing doc 2.4 is wrong: no confirmation step, different reply.** With shipments disabled the bot refuses before
the confirmation («Створення накладних у перевізника «…» вимкнено… NOVA_POST_SHIPMENTS_ENABLED…»); the quoted phrase is
the stage-7 bulk label (bulk preview only). Correction of 2.4; owner text: «вмикати — лише окремим рішенням власника».

**E5 — testing doc 2.5: the app's own invoice is not reachable as described.** «📄 Документи» appears on the card only with
a created waybill (none on the test server); «Інвойс 1012» works (documents menu with «🧾 Інвойс (PDF застосунку)»),
«Документи 1012» → «Не зрозумів». Correction: «Інвойс <номер>»; better — «📄 Документи» on every card and
«Документи <номер>».

**E6 — the demo test guide expects replies the bot does not give:** 1.2.3 (chat already linked → «Цей чат уже
прив'язано…»); 1.9 «🔄 Оновити» in demo → «Цей перевізник не підтримує відстеження через API…»; 1.12 «Створи накладну для
1001» after 1.6–1.7 → «Накладна вже є…»; «Створи всі накладні» after 1.7 → «Немає замовлень, готових до накладної».

**E7 — setup doc §6 names the wrong checkbox on «Працівники»:** the label is «Доступ увімкнено» (`staff.active`), not «Активний».

**E8 — the «real bot on the demo service» option leaves out that its data is wiped regularly and that the demo is open to
others** (= D11). Demo DB = local files on Render, reset after every sleep, restart, deploy and «Скинути демо-дані»
(also `messenger_channel_state` and `messenger_links`) → page «Не підключено», the webhook stays set, the bot answers
«Цей бот приватний»; anyone with demo access can become «Власник». Correction: describe the reset; connect a real bot to the
demo only with `DEMO_PASSWORD`; fix §9 «усе лежить у базі».

### Minor
- **E9** «лише посилання на сторінку застосунку» — the bot sends only a text hint (no URL buttons; §8.1 «Відкрити в застосунку» not implemented).
- **E10** The English help example "How many black holders are left?" does not work on the Ukrainian demo catalogue (SKU example works).
- **E11** English consistency: keyboard «🏭 Stock» vs screen «🏭 Warehouse»; "Batches received" (bot) vs "Production batches ready" (page); « » quotes in English strings; "Stage 6 limits" jargon.
- **E12** Ukrainian naming: delivery card «Регіон / штат», «Поштовий індекс», «Телефон одержувача» vs edit buttons «Область / штат», «Індекс», «Телефон отримувача»; «Власник вимкнув бот…» vs «…бота…»; «→ політика бота» vs «Правила бота»; «натисніть «Підключити»» vs «Підключити бота»; testing doc «Приймання» vs «📥 Прийняти».
- **E13** English carrier name «Test carrier (sandbox)» in Ukrainian bot text (the app uses `waybills.carrierName.*`).
- **E14** Plural: `one {останнє # повідомлення}` → «останнє 181 повідомлення»; use «останні».
- **E15** Mobile: the report-time field has `inputMode="numeric"` with a «:» pattern (no «:» on the iPhone keypad).
- **E16** Setup doc §4.4 promises a green message; it is yellow while «Allow groups» is on (step 2.6).
- **E17** The demo code panel says the same thing twice.
- **E18** Token handling: no safe way described to get the token from the phone to the PC (Telegram Desktop / web on the same PC); §10 does not ask to check that `/token` produced a DIFFERENT token.
- **E19** «Бот вимкнено власником» is sent at most once per hour per chat — not mentioned.
- **E20** `/cancel` does not cancel a waiting confirmation («Немає незавершеної дії»).
- **E21** Notifications docs: quiet hours 22:00–08:00 not mentioned; link-event and bulk-summary messages are always on; testing doc 2.7 «час на 5–10 хв уперед» fails if today's report was already sent.
- **E22** Page UX: the owner's own row has «Вимкнути» (can cut off his own access); staff see the BotFather / Render guide.
- **E23** Unverified claim «працює так само, як бот у Telegram» (`telegram-page.ts`); stale notes (`telegram-readiness.md` «ведучий підтверджує … після інтеграції», testing doc «SKIPPED — розділ ще не зареєстровано», ROADMAP «експорт CSV» — the bot offers CSV and XLSX, design §16 names `bot.ts` / `telegram.ts`).
- **E24** Design §17 «НЕВІДОМО» incomplete: memory on Render (local only; PostgreSQL mode not measured); whether `protect_content` blocks forwarding / saving in each app; t.me link from the embedded Shopify admin / Shopify mobile app; what BotFather `/token` does; demo state loss (E8); real 429 behaviour.

### Verified OK
- Token safety: only Render `TELEGRAM_BOT_TOKEN`; nothing tells the owner to paste it into a chat; page shows only «Задано» / «Не задано»; the webhook path has no secret; the variable name is consistent; `render.yaml` and `server.mjs` unchanged.
- Render and webhook facts (R9–R14, R34–R36; T7–T148) match the research file; webhook URL — `SHOPIFY_APP_URL` (production), request origin (demo), HTTPS only; `TRUST_PROXY=1`; the troubleshooting table matches the real messages.
- Page: card and button names match; owner-only controls hidden from staff and checked on the server; link codes 10 min, single use, a new code replaces the old one, 5 failures/hour, expiry in Kyiv time.
- Readiness doc honest: voice `NullSpeechToText` (never called), LLM without provider (never instantiated), WhatsApp prepared only; permission columns match; «not verified on real Telegram or Render» stated everywhere.
- i18n: uk/en keys match in all six modules; no raw keys, no look-alike typos; plurals correct except E14; `tests/i18n` 28/28, readiness-docs + warehouse i18n 11/11.
- Demo walkthrough matched the guide except E1 and E6 (linking, menu, help, language; card without PII, delivery with 🔒 and «Приховати»; editing «було → стане»; one waybill; label and own-invoice PDFs; bulk invoices; finance owner-only; staff refusals; disable / enable; `off` masking; notification without PII; voice reply; toggles and report times).
- Mobile: no horizontal scroll at 320 / 390 px (owner and staff). E2E report: 24/24 steps, 218 checks.
