<!-- Етап 8, фінальний незалежний огляд — рецензент B (персональні дані, приватність, журнал, зберігання), 2026-12-02 -->

## Stage 8 review: personal data, privacy, journal and retention (`claude/stage-8-telegram-bot`)

**No critical findings.** Personal data never reaches staff who lack the permission, finance data never reaches staff, and
no customer data goes into the journal or the logs. **One important issue (B1)** and **10 minor ones**. The reviewer's
temporary tests (`tests/stage8/_review_pii/`, 3 files, 11 tests, PGlite) all passed and were deleted; no other file was
modified.

### Findings

**B1 — important. Any message that mentions an invoice or a label sends the whole packing queue's documents at once, with no button.**
- Where: `app/modules/messenger/interpreter/index.ts` — any word «інвойс», «invoice», «етикет…» or «label», with no order number and no country, becomes `w:inv` / `w:lbl` (in `INTERPRETER_ROUTES`); `screens/waybills.server.ts` — `queueDocuments` calls `startDeferredAction` straight away, with no preview and no button. Size: 5 parts per run (`orders/documents.server.ts`), up to 50 invoices per PDF (`documents/invoice-pdf.server.ts`) — up to 250 customers' names, addresses, phones and emails in one go (labels: 5×25).
- Scenario: a staff member with `packing.perform` types «що таке інвойс?», «the invoice is wrong» or «label?» — the bot immediately sends the PDFs of every queued order. Breaks §5.6 («ЛИШЕ на явний запит кнопкою») and REQUIREMENTS §12. By contrast «інвойс 1001» opens the `w:doc` menu and needs a button press.
- Evidence (test): `parseCommand` maps «що таке інвойс?», «інвойс», «інвойс неправильний», «the invoice is wrong», «invoice» → `w:inv`; «де етикетка?», «label?», «етикетка порвалась» → `w:lbl`. Staff «що таке інвойс?» → outcome `ok`, `invoices-part-1.pdf` delivered (4 orders), `doc.bulk_invoices` confirmation `done`; owner «label?» → `labels-part-1.pdf`. Both files protected with «Приховати».
- Fix: text intent → a preview screen («N orders, K parts» + «Надіслати»), `doc.bulk_*` only from that button; or require an explicit "send/all" word. Test that a bare mention sends nothing.

**B2 — minor. With `on_request`, tracking shows the carrier's free text, event locations and the full waybill number without `protect_content` or «Приховати».**
- Where: `orders/present.ts` (free text), `screens/waybills.server.ts` tracking via `respond()` (unprotected edit / message), refresh result (`orders/actions.server.ts`), order card shows the full waybill number unprotected (S8-2A limitation).
- Scenario: Nova Post event location = `settlementName` + `divisionName` (the recipient's pickup branch); the message can be forwarded; in `off` mode the same fields are hidden — inconsistent.
- Fix: when free text is shown, send tracking as a new protected message with «Приховати», or put the free text behind a «Подробиці» button.

**B3 — minor. Finance data goes out without `protect_content`; only the export file is protected.**
- Where: `notifications/sender.server.ts` sends every kind without protect (incl. `refund`, `daily_finance_report`); the `f:*` screens use `respond`. Owner-only access confirmed (`notifications/types.ts`, `ownerOnly`, `requireFinance`).
- Fix: `protect` for kinds whose rule has `amounts: true`; a protect option for finance screen messages.

**B4 — minor. The finance export ignores `personalData = off`** (`shipping` and `invoice_lines` datasets carry the full `waybill_number`; owner-only and protected — low impact). Fix: mask in `off` mode or refuse those datasets in the bot.

**B5 — minor. The journal's `address_sha256` is an unkeyed hash of a low-entropy id** (`journal.server.ts`: `sha256("telegram:<chat id>")` for every inbound update, incl. strangers', 180 days; a chat id was recovered from the hash after ~10⁶ guesses in < 1 s; the row holds no message text). Fix: HMAC with a server secret; short retention for rows without a link.

**B6 — minor. Unlinked links are kept forever** (`links.server.ts` `setStatus` keeps `address` / `label`; purge has no rule for `messenger_links`). Fix: purge unlinked rows after N days or clear `label` on unlink.

**B7 — minor. Confirmation payloads live longer than the 24 h the design states** (~48 h: until the daily purge marks the row expired, then 24 h; purge runs only in the job worker — never in demo, in production only with Shopify keys; `payload_sha256` of a cancelled edit lets a short value be brute-forced). Fix: clear personal-data payloads at the final state, hash → `sha256("{}")`.

**B8 — minor (demo only). The simulator keeps hidden content** («Приховати» only sets `deleted_at`; content and base64 PDFs stay; no expiry; one chat per demo role shared by every demo visitor). Simulator confirmed unreachable in production (route only under `/demo`, path + mode checks, `sim-` CHECK, no transport for `sim-` in production). Fix: blank the content on delete; cap / expire history.

**B9 — minor. «Приховати» fails silently after 48 hours** (Telegram refuses `deleteMessage`; transport swallows it; no alert). Fix: on delete failure edit to «🙈 Приховано» or show an alert; optionally delete recent protected messages when a staff link is disabled.

**B10 — minor. The value a user types during an edit stays in the chat** (text events carry no `message_id`, the bot cannot delete the user's message). Fix: carry the message id and delete the user's message after creating the confirmation.

**B11 — minor. Gaps in the strict outbox schemas** (`DAILY_REPORT_PAYLOAD.data` is `z.record(z.string(), z.unknown())`; daily-report and link-event rows are inserted without enqueue validation — checked only at send; no personal data today). Fix: allow-listed projection at enqueue.

### Verified as OK
- Sweep of 324 routes in `off` mode: zero customer data, zero full waybill numbers, zero documents. In `on_request`: across 680 messages and 32 documents, personal data appeared only in protected messages; every document protected.
- Delivery data (`on_request`): a new protected message with «Приховати»; edit prompt and «було → стане» confirmation protected with «Приховати».
- Documents (single, bulk invoices, bulk labels, finance export): protect + «Приховати»; transport passes `protect_content` to `sendMessage` / `sendDocument` and edit fallbacks.
- `off` mode: delivery and edit values masked; documents refused on the screen and in the deferred action (policy re-read at run time); tracking free text hidden; waybill numbers — last 4 characters.
- Notifications: strict payload schemas; no customer data in payloads or texts; staff never receive refund, daily report, system error or link events.
- Journal and logs: only codes, uuids and the address hash; no message text, personal data or amounts; logger — error type and code only, token masked; webhook bodies never stored or logged.
- Purge rules for journal (180 days), outbox (30 days), link codes (7 days) work as written; conversation state holds only an id, field and version.
- Telegram user data: only chat id, a label (@username or first name) and a derived uk/en language.
- Invoice PDF: same fields as `order-invoice.tsx`, protected, not sent in `off` mode.
- Daily report and finance export: no customer personal data, owner only. `audit_log` link events: link id, role and channel only.

Tests run: temporary tests (3 files, 11 passed, PGlite, deleted); existing `notifications/pii.test.ts`, `core/purge.test.ts`, `orders/delivery-edit.test.ts` — 19/19.
