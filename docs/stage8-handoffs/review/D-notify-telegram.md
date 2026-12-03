<!-- Етап 8, фінальний незалежний огляд — рецензент D (сповіщення, завдання, Telegram Bot API, транспорт, вебхук на Render), 2026-12-02 -->

## Stage 8 review: notifications, jobs, Telegram conformance, transport, webhook on Render

Temporary tests (`tests/stage8/_review_tg/`) were run and deleted; nothing else modified. api.telegram.org was never
called (fake clients; the end-to-end server run had a fetch blocker — 0 attempts). **No critical findings; 1 important
(needs a specific trigger) and 13 minor.**

### Findings

**D1 — important (needs a trigger): a notification cursor can stall permanently.**
- Where: `notifications/sources.server.ts` — the scan is cut at 500 rows; next cursor = time of the last row read; the cursor only moves forward (`greatest`); stock alerts read `ORDER BY created_at LIMIT 500`.
- When > 500 events of one source share one timestamp, the cursor equals that timestamp and every later pass re-reads the same 500 tied rows: the remaining tied events and every later event of that source are never notified; nothing reports it.
- Realistic trigger: inventory opening creates alerts for all items in one transaction (`created_at DEFAULT now()` = transaction start) — ≥ 500 items at or below the threshold stops low-stock notifications for good.
- Evidence: 501 orders sharing one `created_at` — pass 1 queued 500, later passes (+5 min … +24 h) queued 0, the cursor stayed, a later order was never queued (PGlite and PostgreSQL).
- Fix: keyset cursor `(at, id)`, or read all rows equal to the boundary timestamp without a limit.

**D2 — minor, intermittent: a job's result can be overwritten by «⏳ Виконую…».** The `messenger.action` job for an async confirm is queued without `runAt`; the worker can run it before the webhook delivers its «executing» edit (`confirm.server.ts`, `core.server.ts`), so the message ends on «⏳ Виконую…» without buttons (quick outcomes: `carrier_not_configured`, `already_exists`, refusals). Fix: `runAt: now + DEFERRED_JOB_DELAY_MS` (as `startDeferredAction`).

**D3 — minor: action results and documents are dropped when delivery fails** (`safeDeliver` swallows the error; the transport loop stops at the first error; the confirmation is still `done`; §6 «429 … інакше черга» and §4 «черга … результатів» are not implemented for results). Fix: write an outbox row with the result on failure; pace multi-document results ~1/s per chat (T128).

**D4 — minor: some button presses are never answered (T47, T125, T141)** — silent replies, rate limit after the first notice, bot disabled after the hourly notice, group chats: no `answerCallbackQuery`, the button keeps spinning. Fix: always deliver an empty `answer` for callbacks in silent paths (only true duplicates stay silent).

**D5 — minor: «🙈 Приховати» does nothing on messages older than 48 h (T76)** (= B9) — delete 400 swallowed, no fallback. Fix: edit the text to «приховано» when delete fails; for documents, explain the 48 h limit.

**D6 — minor: a 403 (bot blocked by the user) never stops sends** (rows fail `api_403`, the link stays active; `allowed_updates` has no `my_chat_member`). Fix: mark the link blocked on `api_403` until the next inbound update.

**D7 — minor: a burst of events becomes many messages** (grouping covers one 25-row batch: N events → ceil(N/25) messages every 30 s). Fix: claim all pending rows of a groupable (link, kind), or coalesce per notify pass.

**D8 — minor: table growth on a small Postgres** — `jobs` rows are never deleted; `messenger.notify` runs every 2 min forever (≈ 50 MB/year at 190 B/row), `messenger.outbox` every 30 s while pending; `messenger_confirmations` rows never deleted (payload cleared); demo `messenger_sim_messages` cleared only by a demo reset. Fix: purge succeeded / failed jobs older than N days; do not schedule `messenger.notify` without a token.

**D9 — minor: the webhook returns 200 even if the core failed before recording the update** (`beginJournal` throws → update lost, button spins). Fix: 503 when nothing was recorded (Telegram retry T17 is then deduplicated); 200 once the journal row exists.

**D10 — minor: «Підключити» always drops pending updates** (`drop_pending_updates: true` on every connect, T23) — a reconnect discards up to 24 h of pending updates (T8). Fix: drop only on the first connect or when the URL changes.

**D11 — minor: demo with a real token on Render Free** — the demo database is a PGlite file on the local disk: every spin-down or redeploy wipes real-Telegram links and bot state (R14), while the owner guide says «усе лежить у базі»; real-chat notifications are sent only when someone loads the simulator page (its GET loader runs the pump, incl. Telegram pacing sleeps up to 20 s per sender pass). Fix: document the reset; skip pacing in the GET pump.

**D12 — minor (Render size is an estimate): PDF generation blocks the event loop** — one 50-invoice part took 1.07 s and blocked the loop 0.99 s locally; Render Free has 0.1 CPU (R11) — estimate ~10 s per part; up to 5 parts per run; production runs it in the job worker inside the web process. Fix: yield between invoices, smaller parts, or a worker thread.

**D13 — minor: a missing phone that becomes an error is never notified** (issue fingerprint without severity; severity upgraded in place; the scan needs `created_at` in the window and `severity='error'`).

**D14 — polish:** `routes/telegram-webhook.tsx` comment still says «бот вимкнено … → 404»; `splitHtmlMessage` can produce a whitespace-only part (not from real content).

### Verified as OK
- Limits: 4096 split on top-level line breaks with tags closed / reopened; captions ≤ 1024; callback data ≤ 64 bytes (`encodeRoute` and transport); callback-answer ≤ 200; fuzz 3000 cases — balanced, within limits, no cut entity; escaping `& < > "` (T98, T99).
- Edits: «not modified» = success (matched by text); other 400 → new protected message; > 4096 → first part edited, rest new.
- Markup: one reply markup per message; files: multipart `sendDocument` ≤ 50 000 000 bytes with `protect_content` and the inline keyboard.
- setWebhook: HMAC secret (43 chars, T24), `allowed_updates` = message, callback_query; `max_connections` 4; HTTPS and port checked. setMyCommands: uk, ru→uk, en, default→en, scope all_private_chats (T57, T58, T87).
- 429: one retry if ≤ 5 s; in the outbox a 429 does not spend an attempt and holds the link for the pass; other 4xx permanent; else back-off 30 s·2ⁿ ≤ 30 min, ≤ 5 attempts.
- Token never in errors. Webhook under the unchanged `server.mjs` (real run, demo, fake token): wrong secret → 401 in 14 ms; group message → 200; duplicate → 200 in 5 ms; GET → 405; no body parser in `server.mjs`.
- Duplicate updates: 8 concurrent deliveries of one update_id on PostgreSQL → 1 processed, 7 duplicates (5 rounds).
- Production webhook stays light: carrier calls and PDFs run as jobs; the dry run makes no carrier calls.
- Render sleep: what a non-browser client gets while waking (R13) and Telegram's retry policy (T17) are NOT FOUND in the docs; only the 24 h storage (T8) — already in §17.
- Notification rules (9 types + `system_error`): audience, permission, defaults re-checked at queueing and sending; refund / daily report / system_error owner-only; link_event owner + `staff.manage`; enabled flag and per-type switch at both stages; quiet hours; strict payloads; no history on the first pass; 10-minute overlap; dedupe per link and key; events older than the link not sent.
- Daily report: Kyiv slots, DST tested; only yesterday's missed report, «із запізненням» after 3 h; dedupe row and `last_daily_report_on` in one transaction.
- Outbox sender: `FOR UPDATE SKIP LOCKED`, 5-minute lease; pacing 50 ms overall (≤ 20/s), 1 s per chat; 20 s per pass.
- Jobs: notify, outbox, purge, action registered; one queued job per chain; no infinite chain; `messenger.action` runs as the re-resolved linked user with a Telegram transport from the environment token; dead action → «не вдалося виконати» + owner system_error.
- Demo pump: nothing outside demo; the production outbox never uses the simulator transport.
- Purge: journal 180 days, outbox 30 days, link codes 7 days, expired / stale confirmations closed, payload cleared after 24 h.
- Existing suites: `tests/stage8/telegram`, `tests/stage8/notifications`, core purge, worker-retry — 175 passed, 2 skipped (PostgreSQL-only) on PGlite.
- Not verifiable from the facts file: `InlineKeyboardMarkup.force_reply` (builder's api.txt quote, Bot API 10.3) — check on the test bot. Speculative: the dedupe key does not include the bot (T10).
