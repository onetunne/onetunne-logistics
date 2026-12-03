<!-- Етап 8, виправлення за фінальним оглядом — виконавець F2a (ядро, Telegram, безпека), 2026-12-02 -->

## F2a report: core, Telegram transport, security fixes

All 16 assigned findings fixed, each with a regression test that fails without the fix; every mutation caught; the full
requested set passes on both databases. The B7 conflict with `tests/stage8/warehouse/flows.test.ts` was resolved with
option (a). Files are in the lead's WIP snapshots (`998b049`, `cfe68ac`, `24b2295`).

### 1. Changed files
- Source: `messenger/types.ts` (`OutDelete.fallbackHtml`, `StateInputKind`, optional `Screen.stateInputKind`),
  `errors.server.ts` (`InboundNotRecordedError`), `core.server.ts`, `confirm.server.ts`, `journal.server.ts`,
  `links.server.ts`, `policy.server.ts`, `screens/menu.server.ts`, `simulator/transport.server.ts`,
  `modules/telegram/{transport,webhook,setup}.server.ts`, `integrations/telegram/html.ts`, `routes/telegram-webhook.tsx`,
  `routes/webhooks.app.uninstalled.tsx` (one call + one comment line), `i18n/messages/{bot-core,bot-telegram}.ts`.
- Tests: changed `tests/stage8/core/{actor,inbound,links,simulator,confirm,purge,pg-concurrency}.test.ts`,
  `tests/stage8/telegram/{html,transport,webhook,route,setup}.test.ts`; new
  `tests/stage8/core/{state-navigation,uninstall,payload-retention}.test.ts`.

### 2. Findings
- **A3 — fixed.** `disableBotOnUninstall(db)` (`policy.server.ts`): `telegram.enabled = false` via `updateSetting` with
  `SYSTEM_ACTOR` (other rules unchanged); audit `telegram.bot_disabled` `{reason:"app_uninstalled", version}` (no personal
  data) + `settings.update` + history in one transaction; idempotent; called inside the uninstall route's try block.
- **C3 / E1 — fixed.** In `textInput` a phrase of another section clears the state and opens that section — only for
  "query" states (default: state without step data); "value" steps (delivery field, quantity, date, reason) take any text;
  a bare number always stays with the state handler.
- **E20 — fixed.** `/cancel` also cancels the chat's and actor's valid pending confirmations (one CAS UPDATE); up to 10
  messages edited to «Скасовано — нічого не змінено.» without buttons; journal `cmd.cancel` / `cancelled`.
- **D2 — fixed.** Async-confirm job `runAt = now + DEFERRED_JOB_DELAY_MS`.
- **D4 — fixed.** Silent paths answer the callback (group chats, rate-limited after the notice, bot disabled / unlinked
  after the hourly notice); only duplicate `update_id`s stay silent.
- **D5 / B9 / B8 — fixed.** Hide → `fallbackHtml` «🙈 Приховано.»; the Telegram transport edits the message when delete
  fails with 400 (documents: swallowed, code logged); the simulator blanks html, caption and data on delete.
- **D9 — fixed.** `beginJournal` throws → `InboundNotRecordedError` → webhook 503 (`telegram.webhook_not_recorded`, event
  kind + error type / code); after the journal row exists — 200.
- **D10 — fixed.** `drop_pending_updates` only when the stored webhook URL differs (first connect, after a disconnect, URL
  change).
- **D14 — fixed.** Route comment corrected; `splitHtmlMessage` never returns a blank part; the transport skips blank
  messages / edits (`telegram.empty_text_skipped`).
- **A2 — fixed.** GET without a token → 404 (with a token → 405).
- **A4 — fixed.** A repeat tap of the same deferred action (same link, action, payload SHA, row still `executing`, not
  expired) → «Дія вже виконується.»; advisory lock "MSDA"; PostgreSQL: 8 simultaneous taps → 1 row, 1 job.
- **A6 — fixed.** Unlinked chats: /start, /help, /lang, /link always answered; anything else «Цей бот приватний…» at most
  once per hour per chat; journal row per update kept.
- **B6 — fixed.** Label cleared on unlink (also when a re-link replaces the old link); purge deletes `unlinked` links 180
  days after unlinking (confirmations and outbox by cascade, journal kept with `link_id = NULL`, used link codes pointing to
  them deleted first).
- **B7 — fixed, option (a).** `order.update_field` (`PERSONAL_DATA_PAYLOAD_ACTIONS`): payload `{}` and `payload_sha256` =
  sha256("{}") in the same UPDATE as the move to done / failed / cancelled / expired (transitions, `/cancel`, purge); other
  actions keep the payload until the 24 h purge (which now also resets the hash) so a replay returns `already_created`;
  a guard test lists every registered action.
- **D8 — fixed.** Purge deletes `messenger.%` jobs (succeeded / failed / dead, `updated_at` older than 7 days); queued and
  running never deleted.
- **E11 / E12 — fixed** (texts below).

### 3. Tests
PGlite (core, telegram, integration, pages, i18n, warehouse, orders, finance, notifications): 54 files passed + 2 skipped,
534 passed + 9 skipped, 0 failed. PostgreSQL: 56 files, 543 passed. `tsc` 0 errors.

### 4. Mutations (sha256 restored)
A3 (route call removed; function no-op), C3 (no escape; value states escape; bare number navigates), D9 (no wrapping;
always 200), B7 (transition / `/cancel` / purge keep personal data; clearing every payload breaks payload-retention and 3
warehouse flows tests), D2, A4 (reuse removed; lock removed — PostgreSQL), A6, D4, E20, D5 (transport, menu), B8, D10, D14,
A2, B6, D8 — all caught.

### 5. «Відхилення» (перенесено в docs/stage8-design.md §18, блок «Фінальний огляд»)

### 6. User-visible texts
- `bot.core.staffNotAllowed`: «Власник вимкнув бота для працівників.»
- `bot.common.hidden`: «🙈 Приховано.» / "🙈 Hidden."
- `bot.settings.pdOwnerHint`: «Режим змінюється в застосунку: сторінка «Telegram» → «Правила бота».»
- `bot.menu.stock` (en): "🏭 Warehouse"; English « » → “ ”.
- `bot.telegram.status.webhook_not_set`: «Вебхук у Telegram не встановлено — натисніть «Підключити бота» (або «Підключити
  ще раз», якщо бота вже підключено).»; `…webhook_mismatch`: «Вебхук у Telegram веде на іншу адресу — …»;
  `…webhook_delivery_failed`: «…натисніть «Підключити ще раз».»
- `/cancel` with a pending confirmation → «Скасовано — нічого не змінено.»; repeat document request → «Дія вже
  виконується.»; hide fallback → «🙈 Приховано.»; strangers → «Цей бот приватний…» at most once an hour.
