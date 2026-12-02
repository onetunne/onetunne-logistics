Engineer D hand-off (S5 documentation). All 8 tasks are done. I changed no app code and no tests, and ran no git command that changes the tree, index or history.

## Files

**Created** (`/home/user/onetunne-logistics/docs/stage6-handoffs/s5/`)
- `P1-costing.md`, `P2-import-shipping.md`, `P3a-order-finance.md`, `P3b-fx.md`, `P4a-reports-export.md`, `P4b-dashboard-ui.md`, `P5a-partners.md`, `P5b-infra.md`. These are verbatim copies of the scratchpad `P*.md` files. Before copying I scanned them for connection URLs, emails, phone numbers, tokens and secrets and found none; the database URL appears only as `TEST_DATABASE_URL=…`.
- `I1-integration.md`: I1's hand-off text, de-indented, content unchanged.

**Modified** (all under `/home/user/onetunne-logistics/`)
- `docs/stage6-handoffs/README.md`
  - New table row for `s5/`.
  - The `workflows` row now mentions steps S1–S5.
  - New `s5/` index entry in the style of the s4b entry: `review-findings.json` (46 findings from 10 reviewers, 44 confirmed, 2 refuted: R7-26 and R10-45), the 8 package hand-offs plus I1, `workflows/stage6-s5-fixes.js`, and a note that the lead adds the E2E integration hand-off.
- `docs/stage6-design.md`
  - §21.5: 9 new blocks after the S4b (F4) block: «Відхилення кроку S5 (P1 …)» through «(P5b …)» and «Відхилення кроку S5 (I1 — інтеграція запитів пакетів)».
  - The S4b (F4) block gets a note that R3-07 replaced `includeCosts` with `actor`.
  - Main sections updated in place, each marked «(S5, R…-NN)»:
    - §2.3: gross-profit row (R9-34) and shipping row (R9-37).
    - §2.4: «Оплачено покупцем» (R2-01).
    - §2.5: test orders (R2-01).
    - §2.6: Recipient waybills (R4-13) and «Разом» of the profit row (R9-36).
    - §3.4: checklist rates link, plus the closed-month exception (R1-00).
    - §5.3: closed-month rate rule and the FIOP `fx-rate-closed` lock (R1-00).
    - §6.3: `defect_mark`, `defect_repair` and `defect_writeoff` rows (R3-04).
    - §7.3: total labels, suspected totals and the owner decision (R4-08); VAT (R4-12); credit-note sign (R4-09); control total per currency (R4-11); `matchInvoiceLine` FINO (R4-14).
    - §7.7: `creditOnly` (R4-17), per-country difference over comparable waybills, and Recipient exclusion (R4-10).
    - §8.1: counted transactions (R2-01).
    - §9.4: partner adjustment date (R5-18).
    - §12.1 and §12.2: «Порівняння» (R9-33, R9-34).
    - §13.2: XLSX 10 000 rows per workbook, CSV 50 000, `withExportSlot` (R6-22); products (R6-21); pnl state (R9-38).
    - §14.2: jobs row now uses `jobErrorMessage` (R7-27); production stats row uses `actor` (R3-07).
    - §14.3 п. 6: RETURN / CANCEL / LEGACY_RESTOCK (R10-43).
    - §17.8: new S5 paragraph covering `fx-rate-closed`, R8-28, R4-14, R8-30 (FOR NO KEY UPDATE) and R8-31.
    - §18.3: money no-wrap (R9-35).
    - §18.6: partners list column (R5-19).
    - §20.3: S5 PostgreSQL tests, JIT, and the `listOrderFinance` budgets (30 days in UAH < 3 s, year in EUR < 30 s, 4 queries).
    - §20 (S3 WP10 line): export-limit note.
    - §22.2: P3b accepted limitation.
  - §24 intro now states S5 (46/44/2, fixes in §21.5, minor list, full run in §24.3 to be filled by the lead), and §24.5 lists the minor-findings document and the hand-offs. §24.3 is not touched.
- `docs/stage6-testing.md`
  - The S5 status line is updated.
  - Updated owner walkthrough steps, with real UI texts taken from the i18n sources:
    - §1.3: dashboard compact P&L GP = NR + F; breakdown «немає факту».
    - §1.4: P&L «Разом» of the profit row; a forecast-only cost line still shows 0,00 in «Разом».
    - §1.6:
      - per-country «сума (n)» and the credit-only note;
      - wizard defaults: test carrier, «Як у рядках файлу»;
      - why «Перевірити» is disabled;
      - total labels and charge-type rules;
      - new optional step 10, pasted CSV with nothing saved: «Разом:» as a total, the suspected-total card, control total in EUR, `vat_required`, credit note with positive amounts, mixed signs.
    - §1.8: the checklist link to rates.
    - §1.9: the «Курси, потрібні записам відкритих місяців» card; adding a CZK rate on an M2 date with a reason, replacement and fallback refused, EUR on M2 refused, snapshots unchanged.
    - §1.11: partners column.
    - §1.13: «Порівняння» walkthrough (default previous period, «Порівняти з», «Без порівняння» empty state, templates, «Свій період»).
    - §1.14: `asOfToday` and the discrepancy-scope note.
    - §1.15: the XLSX 10 000 limit with the CSV advice.
    - §1.16: ISO country and negative amount errors.
    - §1.19: amounts no longer break mid-number; the orders table scrolls inside its card at 1280.
  - Test store §2.4: new item 4, Bogus test payments counted with the setting on (paid amount, Shopify fee rows or the «bogus» gateway rule, payment date). Following items renumbered.
  - Test store §2.6: RC2 note.
  - §4: S5 limitations.
  - §5: two new rows, both «ні» for real API.
- `docs/stage6-minor-findings.md`
  - Intro note: none of the existing items 1–7 were fixed in S5, so none are marked fixed.
  - New «## 8. Залишилося після виправлень S5 (обмеження пакетів)» with 8.1–8.8. It covers every item you listed, plus:
    - P1 limitations 1, 3 and 4;
    - P2 old-profile `vat_required` and decision keys;
    - the export `shipping` dataset not being aligned (see REQUESTS);
    - the open I1 requests 1–4;
    - P3b change-log and needed-list limits;
    - P4a discrepancy-scope banner;
    - P5b JIT on Render / pgbouncer, and the unreproduced «гр⏎н».
- `docs/finance-readiness.md`
  - §3: CSV 50 000 (truncated) versus XLSX 10 000 (refused, no audit), the export queue, the memory test.
  - `logistics` row: new meaning of `average_actual_minus_forecast` (only waybills with both a forecast and an actual; null when none) and of `average_forecast`.
  - `pnl` row: state from completeness. `products` row: once each.
  - §6 AI rows for `pnl` and `products`. §8: ISO country / negative amount.
- `README.md`
  - The stage 6 demo bullet states the XLSX 10 000 / CSV 50 000 limits with the CSV advice.
  - New «PostgreSQL і JIT» paragraph in «Робоча версія»: `-c jit=off` per connection, `PGOPTIONS` kept, `options` in `DATABASE_URL` wins, nothing to configure on Render.
- `CLAUDE.md`
  - Stage 6 heading now says «виправлення огляду S5».
  - 5 added lines covering: counted-transactions rule; closed-month rate add-only with a reason (FIOP `fx-rate-closed`); `loadProductionStats(…, { actor })`; partners row FOR NO KEY UPDATE; XLSX ≤ 10 000 / CSV ≤ 50 000 / `withExportSlot`; `jobErrorMessage`; `jit=off`.
- `docs/stage5-design.md`: one line where `returnsPending` («Shopify повернув з поповненням») is described: RETURN / CANCEL / LEGACY_RESTOCK, `SHOPIFY_RESTOCKING_TYPES`, S5 R10-43.

## Fixes, regression tests and mutation proof
None. This step is documentation only; no behaviour changed and no doc-driven test needed a new row.

## Tests run
`npx vitest run tests/stage5/readiness-docs-scripts.test.ts tests/stage6/reports/readiness-docs.test.ts tests/stage6/golden/coverage-matrix.test.ts tests/stage6/e2e-script.test.ts tests/i18n --maxWorkers=1`
- 9 files passed (4 named files plus 5 in `tests/i18n`); 45 tests passed, 0 failed.
- Run twice, the second time after the final edits.
- No other test reads the edited documents. I checked by grepping `tests/` for files that read `docs/`.

## Deviations ready to paste into docs/stage6-design.md §21.5 (Ukrainian)
«Відхилення кроку S5 (D — документація після виправлень):
- §24 (вступ) і §24.5 оновлено: огляд S5 (46 / 44 / 2), виправлення — §21.5, незначні — `docs/stage6-minor-findings.md`; §24.3 (результати прогонів) не змінювалося — його заповнює ведучий після повного прогону.
- `docs/stage6-testing.md`, крок 1.9 п. 6: «додати курс на дату закритого місяця» в демо показано на валюті CZK (демо-курси є лише для EUR, USD, GBP, PLN, тож для них у M2 можна перевірити лише відмову). Доданий курс лишається в демо-базі до «Скинути демо-дані» (анулювати в закритому місяці не можна).
- `docs/stage5-design.md`: правило RETURN-only там прямо не було написано — додано один рядок про види поповнення (RETURN / CANCEL / LEGACY_RESTOCK) там, де описано `returnsPending`.
- Невідповідність, знайдена під час документування (не виправлялася, не мій файл): набір експорту `shipping` (по накладних) показує накладну лише з кредитом як `state = actual` з від'ємною `actual_cost`, а накладну отримувача — з прогнозом. Статистика §7.7 і набір `logistics` їх виключають. Записано в `docs/stage6-minor-findings.md` §8.2.»

## Known limitations
- The walkthrough texts and defaults were checked against the i18n sources and the page code, not in a running demo. These are expected but not observed:
  - the «немає факту» row on «Цей місяць» or «30 днів»;
  - the credit-only note;
  - the CZK closed-month add path;
  - no «Курси, потрібні…» card in the demo;
  - the step 10 pasted-CSV outcomes.
- The `stage6-testing.md` header «Що вже перевірено» still quotes the S4 full-run numbers. The post-S5 numbers belong to the lead.
- The hand-offs are kept in English as written. The P2 file's `TEST_DATABASE_URL=…` is already elided.
- Some lines I edited in the main sections of `stage6-design.md` are longer than the surrounding wrap width (cosmetic; the file already has very long lines).

## REQUESTS
1. **Lead:**
   - fill §24.3, ROADMAP and `DEVELOPMENT_CHECKPOINT` after the full run;
   - add the E2E integration hand-off to `docs/stage6-handoffs/s5/` (the README already says the lead adds it);
   - update the «Що вже перевірено» numbers in `docs/stage6-testing.md`;
   - if you prefer, check the step 1.6 p. 10 and 1.9 p. 6 expectations on a fresh demo.
2. **Owner of `app/modules/finance-reports/export-datasets.server.ts`:** align the `shipping` dataset with `shipping-costs/stats.ts`. That means excluding credit-only waybills from `state = actual` (or flagging them) and handling Recipient-paid waybills the way R4-10 does. Then update the `shipping` row in `docs/finance-readiness.md` and remove row 8.2 of the minor list.
3. **Open cross-package requests**, documented as limitations in minor-findings §8.3, §8.4 and §8.6:
   - I1 REQUESTS 1–4: `orders.server.ts` `forecastFx`, `fee-rules.server.ts` `paymentBases`, `golden/helpers.ts` `appJournal`, and the `finance-rates.tsx` card id plus `RATES_NEEDED_PATH`;
   - P3b REQUEST 2: `CHANGE_LOG_FIELDS.fx_rate.closedMonth`;
   - P4a REQUEST 1: discrepancy scope in the completeness banner;
   - P4b REQUEST 3: `PeriodBar` `compareModes`.
   If any of these is fixed, update the matching §8 rows and the sentence «так поки викликає …» in the I1 §21.5 block.
4. Optional (P2 REQUEST 4): add `comparable` / `difference` to `G15_EXPECTED` in `tests/stage6/reference/golden/shipping.ts`.
