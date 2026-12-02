D2 hand-off (S5c docs). All tasks are done. I changed no code and no tests, and ran no git command that changes the tree, index or history. I touched only the docs I own.

## Files
**Created** (`/home/user/onetunne-logistics/docs/stage6-handoffs/s5/`)
- `K1.md`, `K2.md`, `K3.md`: the three hand-offs saved verbatim. I only removed the harness's two-space indent; the content is unchanged.
- Scan before saving: no connection URLs, emails, phone numbers or tokens. The database URL appears only as `$TEST_DATABASE_URL`. The `/tmp/claude-0/…/scratchpad` paths are kept, as in the earlier hand-offs.

**Modified** (all under `/home/user/onetunne-logistics/`)

`docs/stage6-design.md`
- §21.5: three new blocks after the I1 block:
  - «Відхилення кроку S5c (K1 — фінанси замовлення й аналітика: R2-01 повнота, R4-13 накладна отримувача з рахунком)»
  - «(K2 — набір експорту `shipping`, … R4-10, R4-17, R1-00)»
  - «(K3 — панель періоду, форма налаштувань, «Разом» звіту P&L; R9-33, R9-40, R9-37)»
- The I1 block:
  - The sentence saying `orders.server.ts` / `paymentBases` still lack the rule is rewritten: «так у кроці S5 ще викликав … ; обидва виправлено в кроці S5c (K1)».
  - The sentence «таблиця порівняння» is corrected per K1: the comparison takes only facts from «Замовлення періоду»; its forecasts come from P&L.
  - The «картка поки без `id`» sentence now says the card has `#needed-rates` since S5c (K2).
- Cross-reference notes, marked «S5c»:
  - the P3a R4-13 bullet now points to `shopCost`;
  - the P3b `closedMonth` sentence now says the change log carries it too.
- Main sections (K1 REQUEST 1, K2 REQUEST 5):
  - §2.6 «Доставка» point (а) now reads «… і накладна не має рахунку (S5c, R4-13)», plus the invoiced-Recipient rule and the fact that owner marks take precedence;
  - §7.1: «Recipient → Не застосовується, доки накладна не має рахунку»;
  - §13.2 `shipping`: `SHIPPING_EXPORT_STATES`, `credit_only_amount`, `forecast_excluded_reason`.

`docs/stage6-minor-findings.md`
- Intro note about the S5c markers.
- Rows marked «✅ виправлено в S5c (K…)». Each keeps its old text as «**Було (S5):** …» and states what is left:
  - §8.2: R4-10/R4-17 (`shipping` export) and R4-13/P3a;
  - §8.3: I1 requests 1, 2 and 3;
  - §8.4: R1-00/P3b (`closedMonth`) and I1 request 4 (anchor);
  - §8.5: R9-40;
  - §8.6: R9-37 (main case; the «Немає даних»-only case waits on K3 REQUEST 1) and R9-33 request 3.
- §8.2 R4-17/P2 (creditOnly in analytics and `logistics`) is marked «◐ частково в S5c (K2)», because only the export changed.
- §8.6 «320 px» row: added a note about K3's 320/1280 check.
- New §8.9 with 14 rows: every limitation K1–K3 reported, plus the optional test REQUESTS.

`docs/stage6-testing.md` (owner-visible changes only)
- Intro: an S5c status bullet.
- §1.4: the P&L «Разом» «Немає даних / немає факту» marker and its limitation.
- §1.5 step 7: invoiced Recipient waybill → «Факт»; owner mark takes precedence.
- §1.8: the checklist link now opens the card directly.
- §1.9: the link goes to the card; «Історія змін» shows «closedMonth: true».
- §1.13 step 3: the compare tab offers only two modes; a stale `compare=none` link still shows the empty state.
- §1.15: `shipping` export states and columns, and how to cross-check them.
- §1.16: comma amounts, «Нічого не змінено.» and an `80,10` round trip.
- §2.4: the test-payment rule now applies in analytics and «Комісії: прогноз і факт за 3 місяці».
- §4: two limitation bullets.

`docs/stage6-handoffs/README.md`
- Workflows row: S1–S5 and S5c (`stage6-s5c-followups.js`).
- s5 table row now lists commit a3e13e7 (I1, E, D).
- New row for `s5/K1–K3.md` and an S5c index paragraph.

`CLAUDE.md`
- +2 lines after the «Одне джерело витрати (CI2)» bullet: payment and payment date only via `counted-transactions.ts` / `sqlPaymentDate(…, {orderTest, includeTestOrders})` (except RC2); a Recipient waybill with an invoice line is a shop fact (`shopCost`, S5c, R4-13).

## Fixes
None. This is docs only, so no regression tests or mutation runs.

## Tests run
- PGlite (`TEST_DATABASE_URL` unset), `--maxWorkers=2`: `tests/stage6/reports/readiness-docs.test.ts`, `tests/stage6/golden/coverage-matrix.test.ts`, `tests/stage5/readiness-docs-scripts.test.ts`, `tests/stage6/e2e-script.test.ts`, `tests/i18n`.
- Result: 9 files passed, 45 tests passed, 0 failed. Run twice; the second run was after all edits.
- Tests per file:

| File | Tests |
|---|---|
| readiness-docs | 6 |
| coverage-matrix | 4 |
| stage5 readiness-docs-scripts | 5 |
| e2e-script | 2 |
| i18n completeness | 7 |
| i18n localize | 4 |
| i18n plural | 9 |
| i18n stage5-r6-texts | 3 |
| i18n stage5-texts | 5 |

- No build, perf-pg or PostgreSQL run; no code changed.

## Deviations for docs/stage6-design.md §21.5
The three blocks are already pasted. Edits I made to the hand-off texts:
- **Formatting only:** bold item labels and backticked paths in K1.
- **K3 text corrected to the real UI strings** (checked in i18n and `finance-settings.tsx`):
  - «Торік» → «Той самий період торік»;
  - field labels → «Поріг розбіжності доставки, сума», «Збиткова доставка від», «Сума»;
  - «зберігається як «Без змін»» → «дає «Нічого не змінено.»» (`financeReports.settings.unchanged`).
- **Added to the K3 block:** «Примітка документації (D2, S5c)». It says `finance-pnl.tsx:132` and `finance-reports.tsx:455` still do not pass `completeness`, so there is no N and no marker for lines that only have «Немає даних». I checked this with grep at the time of writing.

My own block:

«Відхилення кроку S5c (D2 — документація S5c):** звіти K1–K3 збережено дослівно (`docs/stage6-handoffs/s5/K1.md`–`K3.md`); §2.6 (а) і §7.1 — «Recipient → Не застосовується, доки накладна не має рахунку» (R4-13); §13.2 — стани набору `shipping`; у блоці I1 речення про `orders.server.ts` / `paymentBases` і про картку без `id` оновлено (виправлено в S5c); `docs/stage6-minor-findings.md` — позначки «✅ виправлено в S5c (K…)» / «◐ частково», нові обмеження — §8.9; `docs/stage6-testing.md` — кроки «(S5c)»; у тексті K3 назви полів і повідомлення замінено на справжні тексти інтерфейсу.»

## Known limitations
- `docs/stage6-handoffs/workflows/stage6-s5c-followups.js` does not exist yet. README already refers to it.
- The R4-13 note in `docs/stage6-testing.md` §1.5 is marked «довідково». The demo most likely has no invoiced Recipient waybill, so the owner can't reproduce it there.
- I did not update §24 (status and runs), `ROADMAP.md` or `DEVELOPMENT_CHECKPOINT.md`. I don't own them.
- The CLAUDE.md header still reads «кроки S1–S4; попереду S5». The two-line limit kept me from changing it.

## REQUESTS
1. **Lead:**
   - Copy `workflows/stage6-s5c-followups.js` into `docs/stage6-handoffs/workflows/`.
   - Save this report as `docs/stage6-handoffs/s5/D2-docs.md` (README says the lead does this).
   - Update §24 (S5c line, runs in §24.3), `ROADMAP.md`, `DEVELOPMENT_CHECKPOINT.md`, and the CLAUDE.md stage-6 header if wanted.
2. **Owners of `app/pages/finance-pnl.tsx` and `app/pages/finance-reports.tsx`** (K3 REQUEST 1): pass `completeness={d.completeness}` / `completeness={data.completeness}` to `PnlTable`. When done, update minor-findings §8.6 R9-37 and §8.9, testing §1.4 and §4, and the note in the K3 §21.5 block.
3. **K2 REQUESTS 1–4 are still open** (listed in §8.9):
   - `changeText` key order / 8-key limit;
   - «Пояснення» sheet states and `datasetHelp.shipping`;
   - «закритий місяць» badge on «Версії ручних курсів»;
   - G15 real-flow asserts.
4. **K1 REQUESTS 2–3 are still open** (§8.9):
   - discrepancy or attention item for an invoiced Recipient waybill and for an owner-marked order with an invoice line;
   - the parity test could use `appJournal`.
5. **K3 REQUESTS 2, 3 and 5 are still open** (§8.9):
   - `compareModes` into `contracts.ts`;
   - three E2E checks in `scripts/e2e-stage6.mjs`;
   - nominative/genitive `orders()` plural.
   - Also the 320 px currency-select narrowing in the settings country table.