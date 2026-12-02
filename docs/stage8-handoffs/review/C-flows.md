<!-- Етап 8, фінальний незалежний огляд — рецензент C (бізнес-процеси, коректність, повторне використання сервісів), 2026-12-02 -->

## Stage 8 review: business flows, correctness, and reuse of existing services

**Verdict:** no critical findings; the bot calls the stage 2–7 services everywhere it should. 3 important, 9 minor, and the
cause of the flaky test. Claims checked with temporary tests (`tests/stage8/_review_flows/`, deleted); nothing else
modified. Baseline: PGlite (`tests/stage8/{orders,warehouse,finance,interpreter,integration}`) 346 passed + 1 skipped;
PostgreSQL (orders, warehouse, interpreter, integration) 334/334.

### 1. Findings

**C1 — important (depends on configuration). «Створи всі накладні» creates nothing in the default setup.**
- Where: `screens/waybills.server.ts` (createAll); default `automation: { mode: "manual" }` (`settings/schema.ts`); compare `orders/actions.server.ts` (single create validates paid orders itself).
- Bulk creation uses the stage-7 `waybills.create` preview, which only accepts orders in «Очікує перевірки»; in manual mode new orders stay «Оплачено» and show as blocked by status; the bot has no bulk «перевірити всі» step.
- Evidence: the bot answers «Немає замовлень, готових до накладної… перевірте (картка → «Перевірити»)»; tests pass only because they call `validateOrderById` first.
- Fix: when `blockedByReason` contains the status block, offer a stage-7 `orders.revalidate` bulk preview + confirmation from `w:all`, then «Створити всі доступні» (reuses the existing service).

**C2 — important. A question about invoices sends every invoice in the packing queue, with personal data, without a button press** (same as B1).
- `interpreter/index.ts` routes any invoice / label word to `w:inv` / `w:lbl`; `screens/waybills.server.ts` `queueDocuments` starts `doc.bulk_*` immediately (up to 5 parts, up to 250 invoices).
- Evidence: «скільки інвойсів» delivered `invoices-part-1.pdf` immediately; «інвойси?», «де інвойси», «покажи інвойс», «invoices», «how many labels», «етикетка» parse to `w:inv` / `w:lbl`.
- Violates §9 (interpreter returns only screens) and §5.6 (documents with PII only on an explicit button request).
- Fix: without an argument `w:inv` / `w:lbl` show a preview (order count, parts) with «📤 Надіслати N частин» that starts the send (`w:inv:0`); answer «скільки …» with a count only.

**C3 — important (UX). One failed stock search makes the bot treat every following text as a product search for 15 minutes.**
- `stock/views.server.ts` sets the «stock search» state when nothing is found; the state wins over order numbers and the interpreter (`core.server.ts` textInput).
- Scenario: the owner's example «Скільки залишилося чорних бугелів G4?» finds nothing on the demo; afterwards «1001», «Скільки ми заробили сьогодні?», «Покажи проблемні замовлення» each answer «Нічого не знайдено за запитом …»; only a keyboard button or a command gets out.
- Fix: no state when `s:find` came from a text command; or in the `find` step first try an order number and `parseCommand`.

**C4 — minor.** Cancelling a packed order's waybill: the warning promises a return to «Очікує перевірки», but a packed order stays «Запаковано» with no waybill; no «Розпакувати» hint (the app page has `packing.cancelWaybill.packedResult`). Fix: separate warning / result for `packed`.

**C5 — minor.** The bulk confirmation shows only 30 numbers + «… і ще N» and cannot exclude orders (stage-7 rule: the whole bound list with «Не включати» on the page). Fix: paged list, or record a §18 deviation.

**C6 — minor.** «Нові (24 год)» lists imported historical orders for 24 h after an import (new-order notifications exclude imports and orders placed > 3 days earlier). Fix: same exclusions for the list.

**C7 — minor.** Orchestration duplicated in the bot (validate → create → retry once; CARRIER_REJECTED pre-check; `hardBlock` mirrors `createWaybill` preconditions; `VALIDATE_BEFORE_WAYBILL` twice). Not unsafe — `createWaybill` is always the real gate — but copies can drift. Fix: a shipments-module `previewCreateWaybill` + `validateAndCreateWaybill` shared by page, bot and a future WhatsApp bot.

**C8 — minor.** A bot reissue is audited as if from the order page (`reissue.server.ts` default `trigger: "order_page"`).

**C9 — minor.** Bulk document runs in production hold the single sequential job worker up to ~5 × 45 s (labels); `DOCUMENT_RUN_MAX_BYTES` checked before each part (one part can overshoot); «Наступні частини» re-plans the queue. Fix: a total time budget per run.

**C10 — minor (partly speculative).** Stock search needs the catalogue's language (English help example «How many black holders are left?» finds nothing on the Ukrainian demo catalogue); «крил model x» drops lowercase "x". Fix: fall back to colour / code terms and offer candidates.

**C11 — minor.** CJK characters in the own invoice PDF render as empty boxes (DejaVu only; no crash).

**C12 — minor.** The interpreter ignores negation («Не створюй накладні» opens the `w:all` preview — nothing runs without a tap); «прийми партію» returns null.

### 2. Flaky test root cause (`tests/stage8/orders/lists-card.test.ts`, «Awaiting waybill»)
- A random UUID matching a PII marker: `expectNoPii(text + JSON.stringify(m.buttons))` includes callback data `o:c:<uuid>`; `DEMO_PII` contains `"1512"` (fragment of the fictional demo phone); a random v4 UUID contains «1512» with probability ≈ 2.3·10⁻⁴ (10 buttons → ≈ 0.23 % per run; ≈ 0.3 % per file).
- Proof: an order id containing «1512» on the first page failed with exactly «waiting list: «1512»».
- Ruled out: ties, time, rate limit, cross-file state, timeouts (18 stressed runs passed).
- Fix: replace UUIDs before matching in `expectNoPii`, or check only button texts.

### 3. Verified OK
- Single waybill: dry run → confirm → `validateOrderById` for paid / needs_correction → `createWaybill` (re-validates under `FOR UPDATE`); without `NOVA_POST_SHIPMENTS_ENABLED` creation is blocked.
- Duplicates: double tap blocked by the confirmation CAS; two chats confirming at once (PostgreSQL, 3 rounds) — one active waybill; bulk + single on the same orders (PostgreSQL) — one active waybill per order.
- Production `messenger.action` path (PGlite and PostgreSQL): job enqueued in the same transaction as the CAS, runs as the linked actor; carrier timeout → reconcile → `not_created` (confirmation `failed`, never shown as success); failure after create → `recovered`; reissue through the job works.
- Reissue and cancel through the services (CAS, carrier refusal keeps the waybill, `CARRIER_CANCEL_UNKNOWN`).
- Bulk: `previewBulkOperation` / `confirmBulkOperation` with `operationId`, `idsSha256`, `version`, `expectedKind`; busy / one per kind.
- Order edits: `updateOrderData` with `expectedVersion`, `order_changes`, `validateOrderInTx`; blocked while a waybill is `creating` / `unknown` / `created`; resync — `requestShopifyResync`.
- Stock: page services; `available` matches `listStock`; low-stock filter = the `low_stock` command; receiving — `runWarehouseCommand` with `operationId` = confirmation id; costs owner-only.
- Finance: `buildLiveReport` + `formatFinanceReportText`; numbers equal `finance_summary`; closed months from final snapshots; missing money «—»; `profitLabelFor`; export through `exportFinanceDataset` limits; `requireFinance` at every layer.
- Interpreter: the six owner examples work in uk / en; never `cf`; ambiguous → null; the lead's `w:new` / `w:trk` / `w:doc` open views only.
- Tracking / documents behave like the page; own invoice renders Cyrillic.
- Messenger code writes only its own `messenger_*` tables.
