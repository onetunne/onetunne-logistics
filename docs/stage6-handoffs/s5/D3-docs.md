# D3 hand-off (S5d docs)

The S5d docs are done. I changed no code and no tests, and ran no git command that changes the tree, index or history.

## Files
**Created:**
- /home/user/onetunne-logistics/docs/stage6-handoffs/s5/L1.md — the L1 hand-off, verbatim. Only the harness's 2-space indent is removed.
- /home/user/onetunne-logistics/docs/stage6-handoffs/s5/L2.md — the L2 hand-off, verbatim, same treatment.
- Scan of both: no secrets, no DB URL, no personal data. They keep the scratchpad paths, as K3.md already does.

**Modified:**
- /home/user/onetunne-logistics/docs/stage6-design.md
  - §21.5: new blocks «Відхилення кроку S5d (L1 — …)» and «Відхилення кроку S5d (L2 — …)», plus «Примітка документації (D3, S5d)» and a one-line D3 note under the S5c K3 block.
  - Main sections, each note marked «(S5d …)»:
    - §2.6: the P&L «Разом» marker with N.
    - §5.3: the fx_rate history `closedMonth` field and the versions badge.
    - §8.1: the fee-comparison gateway set.
    - §13.2: XLSX «Пояснення» → «Стани».
    - §14.4: «Історія змін» field order, limit 10, «… (+N)».
    - §18.2 rates row (badge) and settings row (layout below 480 px).
    - §18.10: `ordersNom` / `ordersGen`.
    - §20.3 G15 line.
    - §20.6: `E2E_ONLY` and the `s5d` part.
  - §20.8, §24 and §24.3 are untouched.
- /home/user/onetunne-logistics/docs/stage6-minor-findings.md
  - Header gets an S5d paragraph. R9-39 in §4 is marked «◐ частково в S5d (L1)».
  - §8.9 rows marked «✅ виправлено в S5d»; each keeps its original text after «**Було (S5c):**»:
    - L1: R9-37/K3 (completeness), the old 320 px row, the old plural row, R1-00/K2 (rates badge).
    - L2: R2-01/K1 (gateway set), R4-10,R4-17/K2, G15/K2, S5c/K3 (E2E).
  - Partly closed («◐ частково в S5d (L1)»): R1-00/K2,R9-39 (changeText).
  - R4-13/K1 stays open. Its recommendation now says «у S5d НЕ виконано» and points to L2 REQUEST 1.
  - Earlier §8.2–8.6 rows that pointed to these items now carry short S5d cross-references.
  - New §8.10 with the S5d limitations: 8 rows from L1/L2 known limitations and L1 REQUESTS 2–3.
- /home/user/onetunne-logistics/docs/stage6-testing.md (owner-visible changes only)
  - S5d paragraph in §0.
  - (S5d) steps added in:
    - §1.3 plural forms;
    - §1.4 marker with N («немає факту (9 замовлень без рахунку перевізника)»);
    - §1.7 fee table gateways;
    - §1.9 history field order and the «Закритий місяць» badge (the «поки немає» line is replaced);
    - §1.15 XLSX «Стани» (the «відоме обмеження» line is replaced);
    - §1.16 settings at 320 px;
    - §1.19 phone;
    - §2.4 item 4, gateway set on the test store;
    - §3 `E2E_ONLY` and the `s5d` part.
  - §4 limitations updated.
- /home/user/onetunne-logistics/docs/finance-readiness.md — line 40: «стани» replaced with the L2 REQUEST 2 text, plus «крок S5d».
- /home/user/onetunne-logistics/docs/stage6-handoffs/README.md — new table row for `s5/L1.md` and `s5/L2.md`, an S5d bullet, and the workflows row now mentions `stage6-s5d-polish.js`.
- /home/user/onetunne-logistics/CLAUDE.md — 2 lines changed:
  - the stage-6 header now reads «кроки S1–S5, доопрацювання S5c і S5d»;
  - the E2E line adds «частини — `E2E_ONLY=…,s5d`» (L2 REQUEST 2, optional).

## Fixes + regression tests + mutation proof
Docs only, so there are no behaviour changes, no regression tests and no mutation proof.

Before writing, I checked the claims against the working-tree diffs: `CHANGE_PRIORITY_KEYS` and the limit of 10, the 480 px CSS, the `ordersNom`/`ordersGen` forms, `DATASET_STATES`, the `txGateways` counted SQL and the fallback, and `closedMonth` in `listManualRateVersions`.

## Tests run (PGlite, `--maxWorkers=2`, after all doc edits)
Test Files 10 passed (10); Tests 49 passed (49):

| File | Passed |
|---|---|
| tests/stage6/reports/readiness-docs.test.ts | 6/6 |
| tests/stage6/golden/coverage-matrix.test.ts | 4/4 |
| tests/stage5/readiness-docs-scripts.test.ts | 5/5 |
| tests/stage6/e2e-script.test.ts | 2/2 |
| tests/i18n (5 files) | completeness 7, localize 4, plural 9, stage5-r6-texts 3, stage5-texts 5 |
| tests/stage6/s5c/k2-shipping-export.test.ts | 4/4 |

I added k2-shipping-export because it reads the `shipping` row of finance-readiness.md.

## Відхилення для docs/stage6-design.md §21.5
**Відхилення кроку S5d (D3 — документація S5d):**
- Відхилень у поведінці немає: D3 змінює лише документи.
- Блоки L1 і L2 вставлено в §21.5. Блок L1 доповнено рядком тестів і перевірки в Chromium, блок L2 розбито на підпункти. До E2E додано, що запущено лише `E2E_ONLY=s5d`. R4-13 позначено як невиконаний.
- Позначки «(S5d …)» додано в основні розділи §2.6, §5.3, §8.1, §13.2, §14.4, §18.2, §18.10, §20.3 і §20.6.
- Нові обмеження — `docs/stage6-minor-findings.md` §8.10 (новий розділ, бо §8.9 — обмеження S5c).
- §24, §24.3, `ROADMAP.md` і `DEVELOPMENT_CHECKPOINT.md` не змінено.

## Known limitations
- The full E2E run with the `s5d` steps has not happened. The docs say so in §21.5, §8.10 and testing §0. The headline «47/47 кроків, 1474 перевірки» in stage6-testing.md §0 is still the S5 result.
- `docs/stage6-handoffs/workflows/stage6-s5d-polish.js` does not exist in the tree yet, but the README now names it.
- R4-13 (an attention item for an owner mark together with a posted invoice line) remains open. It needs a schema change.

## REQUESTS
1. **Lead:** copy `stage6-s5d-polish.js` into `docs/stage6-handoffs/workflows/`. The README already references it.
2. **Lead:** run the full `npm run test:e2e:stage6` (L2 REQUEST 3) and confirm step B in its post-import position. Then update §24.3, ROADMAP and DEVELOPMENT_CHECKPOINT (not mine), and the E2E counts in stage6-testing.md §0.
3. **Owner of `app/domain/finance.ts`, schema/migrations and `finance` i18n (L2 REQUEST 1):** the R4-13 discrepancy code (`shipping_cost_under_mark`), its migration, and the hook in `order-finance/sync.server.ts`. The full design and test plan are in docs/stage6-handoffs/s5/L2.md. When it is done, mark §8.9 «R4-13 / K1» and add a §7.5 row.
4. **Optional, owners of analytics.ts, finance-shipping.ts and returns.ts (L1 REQUEST 2):** genitive plural for `analytics.sales.withSales`, `analytics.returns.rateNote`, `financeShipping.kpi.perOrderNote` and `returns.stats.rate.detail` (§8.10).
5. **Optional, E2E owner (L1 REQUEST 3):** assert that `select[name="byCountry.0.currency"]` is at least 80 px wide at 320 px (§8.10).