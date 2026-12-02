## I-C hand-off: stage 7 documentation

All seven tasks are done, in my seven owned files only. No code or tests were edited and no git command changed the tree.

- **Doc tests:** 5 files, 41/41 pass.
- **All of `tests/stage7`:** PGlite 326 passed, 21 skipped, 0 failed; PostgreSQL 347/347.
- **tsc:** `npx tsc --noEmit -p .` reports 0 errors.
- **Build:** not run, because nothing was built from these files.

### Files

**Created**
- `docs/stage7-minor-findings.md` (Ukrainian). It lists 33 known minor items (M7-01 … M7-33) in 5 tables, plus a section on what stays unknown until the dev-store test.
- `docs/stage7-handoffs/README.md` (Ukrainian). It describes `feasibility/` (report, research.json with 6 blocks, verdicts.json with 12 claims, decisions D1–D15), `build/` (S7-0…S7-5), `integration/` (I-A / I-B / I-C, which the lead still has to save), `workflows/` and `workflow-feasibility.js`, and how to use them in a new session.

**Modified**
- `docs/stage7-design.md`:
  - **Header and §0:** current state, plus a new point 9 that separates what works locally from what is unverified. Also mentions the "Масові дії" entry buttons and the link/intent unknowns.
  - **§1:** the old `app:` text now reads `app://app/…`.
  - **§3:** endpoint order (OPTIONS goes to the loader; 404 before the body is read; 8 KB request; 8 000-char response); new "Client" block (lib, components, hooks, pages) and "Extensions" block.
  - **§4:** stubs table changed to an implemented-state table; `operations/:id` is now described as a progress page.
  - **§4.1:** OPTIONS/GET/HEAD go to the loader; preflight journal row `ok` with null actor; POST order; error body; CORS rules; which outcomes the route journals and which `executeCommand` journals.
  - **§5:**
    - §5.0: links via `appLinkUrl` / `shipmentLink`, `HandlerCall`, `fitToBudget` never trims `results`.
    - §5.1: `links` → `results`, with measured query counts in brackets: `ot_bulk_candidates` 6 (I-A), `ot_packing_queue` 10, `ot_help` ≤ 3.
    - Rules for `scanTruncated`, prefill and `ot_finance_attention`.
  - **§6:** extension table (1 data extension and 3 `admin_link` extensions); generator rules; how the intent page answers (I-A for `/bulk`, S7-4 for shipment); `?intent=` JSON parsing; the documented `results` link shapes.
  - **§7:** `resolveShopifyActorReadOnly`; progress page; stale-banner and revalidate behaviour; first `commands.purge` scheduling. New §7.7 on the entry buttons.
  - **§9:** preflight row; **§11:** `via: "sidekick"` and partners `total`/`truncated`; **§13:** ≤ 3 articles, `CuratedKnowledgeBase`.
  - **§14:** rewritten as a short plan that points to `docs/stage7-testing.md`.
  - **§15:** ownership for S7-0…S7-5, I-A, I-B and I-C, and extension ownership. §15.1 lists every shared-file edit (lead d143135/42d4e77, S7-0/3/4/5, I-A, I-B). §15.2 lists the open requests.
  - **§16:** test directory map; **§17:** rewritten into 10 points (link shape (a)(b)(c), intents/App Bridge, `sub`, sandbox Origin, staged tool on the print page, Ukrainian, mobile/320 px, and others).
  - **§18:** verbatim deviations of S7-1, S7-2, S7-3, S7-4, S7-5, I-A and I-B, with *(Далі: …)* notes where a later package changed something. S7-0's entries are unchanged.
- `docs/stage7-testing.md`:
  - "already verified" now covers I-A/I-B and E2E 20/331.
  - The demo intro mentions the entry buttons; 1.5 has a note about the JSON intent.
  - New step 1.11 for the entry buttons, using the real labels "Створити накладні" / "Перевірити дані" / "Прочитати з Shopify" / "Оновити відстеження" / "Друк документів частинами" / "з поточним фільтром".
  - 2.12 rewritten with: `app://app/<шлях>` (`url`), the `ot_orders_find` link, "edit this waybill" opening `/app/sidekick/shipment/<id>`, the print intent picking its document type, and "Закрити без змін".
  - New 2.13 for the entry buttons in the embedded app; section 3 and section 4 rows updated.
- `CLAUDE.md`:
  - The architecture tree gains `commands/ bulk-operations/ knowledge-base/`, `hooks/`, `lib/` and `extensions/`.
  - New section «## Етап 7 (Shopify Sidekick)», 9 bullets in the stage 5–6 style.
- `ROADMAP.md`:
  - New stage 7 section: implemented, earlier-stage changes, checks, unverified, limitations.
  - "Наступні етапи" now says stage 7 is 🔄 and stage 8 needs the owner's permission.
  - New journal entry for 2026-12-02. I used the file's ISO date format; it is the same date as 02.12.2026.
- `DEVELOPMENT_CHECKPOINT.md`: rewritten for stage 7.
  - State and step table; implemented / partial / remaining work.
  - Questions for the owner: plan/region, article texts, delay thresholds, 5th intent, journal rate limit, finance sums to Sidekick.
  - Test results and the PR list (PR #7 not yet created).
  - Next step: review → PR #7 → owner dev-store test, and do not start stage 8.
  - Recovery steps; stage 6 kept as a shortened history in §10.

### What was implemented
Tasks 1–7 as listed above. The deviations come from all six build hand-offs plus the I-A/I-B texts. The stale-banner observation from S7-5 was never written into any doc, so nothing had to be removed (it is now an E2E assertion). I verified the claims I added against the code: link schemas, `RESOURCE_LINK_TYPES`, the `operation-status` links, entry-link kinds and labels, exports, `BULK_SCAN_LIMIT` and `CANDIDATE_ID_CHUNK`.

### Tests run (exact counts)
- **Doc tests:** `tests/stage7/extensions` (23), `tests/stage5/readiness-docs-scripts.test.ts` (5), `tests/stage6/reports/readiness-docs.test.ts` (6), `tests/stage6/golden/coverage-matrix.test.ts` (4), `tests/stage7/commands/bulk-scan.test.ts` (3). Total 5 files, 41/41, run twice. No test reads CLAUDE.md, ROADMAP or the checkpoint (checked with grep).
- **`tests/stage7` on PGlite:** 31 files (29 passed; `bulk/pg-concurrency` and `commands/budget-pg` skipped), 326 passed, 21 skipped, 0 failed.
- **`tests/stage7` on PostgreSQL** (`TEST_DATABASE_URL=$TEST_DATABASE_URL`): 31/31 files, 347/347.
- **Mutation checks:** 3, all against the doc guard on my `docs/stage7-testing.md`. Removing "owner_only", "IP allowlist" or "Які замовлення без накладних" each made the owner's-guide test fail (1 failed). The file was restored each time and `sha256sum -c` was OK.

### Deviations (for docs/stage7-design.md §18)
I-C changed documentation only and introduces no behavioural deviations. The S7-1…S7-5, I-A and I-B deviations are already pasted into §18. Optional line:
- 02.12.2026, I-C (документація): §15 поділено на власність пакетів, §15.1 (точні правки спільних файлів) і §15.2 (відкриті запити); §14 — стислий план із посиланням на `docs/stage7-testing.md`; §17 переписано; новий §7.7; у §18 позначки *(Далі: …)* показують, що змінив пізніший пакет. Поведінка не змінювалась.

### Known limitations
- The test numbers in the docs are a snapshot taken before the final review; the lead must update them afterwards.
- The commit hashes for I-A, I-B and I-C are written as "коміт ведучого" because nothing is committed yet.
- `docs/stage7-handoffs/README.md` lists `integration/I-A.md`, `I-B.md` and `I-C.md`, which do not exist yet.

### REQUESTS
1. **Lead:** save the I-A, I-B and I-C hand-offs as `docs/stage7-handoffs/integration/I-A.md`, `I-B.md` and `I-C.md`, and optionally the integration-round workflow script into `workflows/`. Then replace "коміт ведучого" with the real hash in DEVELOPMENT_CHECKPOINT §1.
2. **Lead (code/tests):**
   - Set `ot_bulk_candidates.queryBudget` in `catalog.ts`; it is still 12, measured 6.
   - Remove the stale `ot_bulk_candidates` (58) entry from `MEASURED_OVER_BUDGET` in `tests/stage7/commands/budget-pg.test.ts`.
   - Update that row in `docs/sidekick-readiness.md`, which still says "12 / 58, 119 мс".
3. **Still open (design §15.2):**
   - shared `downloadLabels` (S7-3 #5);
   - export `WaybillCard` (S7-4 #4);
   - `app/components/bulk-entry-links.tsx` (I-A #2);
   - a journal rate limit (owner decision);
   - the `tests/pages/products.test.ts` flake on PostgreSQL;
   - the pre-existing `/demo` hydration error #418.
4. **After the final review:** add the review's deviations to §18, new minor items to `docs/stage7-minor-findings.md`, the full-run numbers to the checkpoint §6 and the ROADMAP, and the PR #7 link.