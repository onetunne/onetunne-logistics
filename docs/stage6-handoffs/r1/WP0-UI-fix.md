WP0-UI review round (stage 6). I checked all 6 findings myself and all 6 were real. All 6 are fixed, each with regression tests, and none were rejected. Nothing is committed; I ran only read-only git. Final checks (details at the end): tsc exit 0, my package tests 9 files and 87 tests passing, build exit 0. The full Vitest run fails only the 7 known `tests/stage6/core` stub-expectation tests, none of them mine.

# Per-finding outcome

1. **PeriodBar keeps stale controls after navigation (major): FIXED.**
   - **Cause:** `useState(preset)` and `defaultValue` on the granularity, compare and date fields never re-synced after a navigation that did not remount the component.
   - **Fix:**
     - All fields are now controlled by a draft (`PeriodDraft`) keyed by the applied period (`periodDraftKey` = preset|from|to|granularity|compare).
     - `syncPeriodDraft` resets the draft during render whenever the props key changes (React's "adjust state when a prop changes" pattern). An unapplied user choice survives only while the props stay the same.
     - The range line (`data-from`/`data-to`) always shows the applied period.
   - **Test:** new file `tests/stage6/ui/period-bar-sync.test.ts`.
     - Pure tests of `syncPeriodDraft`.
     - A record/replay re-render harness: the first SSR render records PeriodBar's first `useState`, and a second render with new props replays it, as for a component that was not remounted. It covers Back, a link to `?period=last7`, a server-normalised custom range, and an unchanged period that keeps the user's draft.
     - A source check that no field uses `defaultValue`.
     - I confirmed the harness fails on the old code (3 of 6 tests failed: thisYear≠thisMonth, thisYear≠last7, custom). The temporary copies are deleted.
   - **Browser check:** the reviewer's Playwright probes (probe3/probe4), re-run against the new code, now report "after Back select:thisMonth", "after link select:last7", Apply no longer silently switches the period, and the compare select returns to "none" after Back.

2. **Banner shows «Повні дані» for 0 recognized orders with info-only items (minor): FIXED.**
   - When orders = 0 the banner never shows «Повні дані» or «З прогнозом». It is info-toned with `data-marker="empty"`:
     - title «Немає даних за цей період» when there is nothing at all;
     - title «Немає визнаних замовлень» when only info items exist, with the body «Визнаних замовлень за цей період немає — показників замовлень ще немає.»;
     - «Що заповнити» is open so open, excluded and closed-month items stay visible.
   - Only a real incompleteness (marker `incomplete` explained by items, e.g. entries without a rate) keeps «Неповні дані». Even then the line «Остаточно: 0 … з 0» is not shown.
   - **Tests** in `completeness-banner.test.ts`: orders=0 with open, excluded, closedMonths, and a mix, using the core `completenessMarker` (which returns `complete`), in uk and en; plus orders=0 with an unconverted PLN entry. The old "empty DB" test still passes.

3. **X-axis labels overlap on phones and tablets (minor): FIXED.**
   - **Width-aware thinning:**
     - `estimateLabelWidth` (11 px) is never below the widths I measured in Chrome with Inter, the widest common UI font; a test pins those measurements.
     - `axisLabelIndexes` uses a regular step of ≥ 1.5 × label width + 8 px. It drops labels that would overlap or clip, and adds the pinned last label only if it fits and sits more than half a step from the previous one.
   - **Tiers follow the chart's own width, not the viewport:** `AXIS_LABEL_TIERS` c0–c5 use container queries on `.ot-chart__xaxis` at 0/240/360/480/720/960 px, with limits 4/5/6/7/10/12. c0 is also the fallback for browsers without container queries. Phones fall in c0/c1, so ≤ 5 labels.
   - **Tests:**
     - No overlap or clipping at the lower, middle and upper width of every tier, for 53 uk and en week labels, 12 months, 31 days, 366 days, years, and 1/2/7 buckets.
     - The CSS tiers match the TS constants.
     - Weeks at c0 show only the first label.
   - **Browser check:** the reviewer's xaxis.mjs reports 0 overlaps and 0 clipped labels for weeks, weeksEn and months at 320, 375, 390, 600, 820, 1024 and 1280 px.

4. **niceTicks allows 5 ticks, and all-zero data gets 2 (minor): FIXED.**
   - Ticks are now 2–3 intervals (3–4 ticks) with steps of 1/2/5 × 10^k whole currency units, plus 2.5 × 10^k from 25 units up, so there are no fractional-unit ticks.
   - Data within one step gets a second interval on the data side; all-zero data gives −1/0/1.
   - The reviewer's −2800…3010 case now gives −5000/0/5000; −100…4100 gives −2500/0/2500/5000.
   - **Test:** 409 spans (fixed cases plus 400 seeded LCG spans: positive, negative, mixed, from cents to billions) assert 2–3 intervals, zero as a tick, coverage of the data, and the allowed step shapes.

5. **Forecast gap is 1.4 px on phones (minor): FIXED.**
   - **Geometry:** the hatched forecast part now meets the actual bar's drawn edge, with no gap in viewBox units.
   - **Separator:** the gap is a separate `<line class="ot-chart__gap">` in surface colour, stroke 4 px with `vector-effect: non-scaling-stroke`. Paint order is forecast → gap → actual, so the actual bar covers the lower half and exactly 2 screen px remain at any SVG height. When the bar is focused, the gap uses the focus background colour.
   - **Cap:** the overlap-case cap is now a non-scaling 2 px `<line class="ot-chart__cap">`, drawn after the hatched part.
   - **Minimum height:** the forecast part is at least `FORECAST_MIN_UNITS` = 5 units, which leaves ≥ 1.5 px of hatching visible on phones.
   - **Edge case found while fixing:** the separator and cap anchor to the drawn bar edge even when a tiny actual value is stretched to 1 unit.
   - **Tests:**
     - geometry: adjacency, separator position, the negative-downward case and the tiny-bar case;
     - a pixel model at 200 px and 140 px reading `stroke-width` and `non-scaling-stroke` from styles.css;
     - SSR layer order (d1: forecast, gap, actual; d6: actual, forecast, cap).
   - **Browser check:** `elementFromPoint` scan in Chrome finds exactly 2 gap pixel rows at 320/375/390 (SVG 140 px) and 820/1280 (200 px), light and dark.

6. **Currency switch links are 40 px on phones (minor): FIXED.**
   - `min-height: 44px` under `(max-width: 1023.98px), (pointer: coarse)`.
   - **Tests** in `i18n-css-safety.test.ts`: that rule is asserted, and no `min-height` under that media query in the finance section may be below 44 px.
   - **Browser check:** 44 px at 320–820 px; 26 px on desktop with a fine pointer, as before.

# Complete updated hand-off (WP0-UI)

## Files
**Components** (`app/components/finance/`, client-only and SSR-safe):
- kpi-tile.tsx, state-badge.tsx, money-value.tsx, period-bar.tsx, currency-switch.tsx, completeness-banner.tsx
- coverage-note.tsx, profit-chart.tsx, breakdown-bars.tsx, sparkline.tsx, finance-tabs.tsx
- Helpers: i18n.ts, format-ui.ts, chart-geometry.ts, icons.tsx, marker-badge.tsx, file-field.tsx
- `contracts.ts` is unchanged.

**UI kit:**
- New: `app/ui/FileInput.tsx`
- Changed: `app/ui/index.ts` (exports FileInput), `app/ui/styles.css` («finance» section at the end only)

**Tests** (`tests/stage6/ui/`):
- render.ts
- money-state, kpi-coverage, chart, breakdown-sparkline, period-currency-tabs, completeness-banner, file-input, i18n-css-safety
- **period-bar-sync** (new this round)

## Public API (exact)
**Components**
```ts
MoneyValue(p: MoneyValueProps)
StateBadge(p: StateBadgeProps); stateLabelKey(state): string
KpiTile(p: KpiTileProps & { explanation?: ReactNode; deltaPreference?: "higher"|"lower"; deltaLabel?: string })
deltaDirection(delta): "up"|"down"|"flat"|"unknown"
CoverageNote(p: CoverageNoteProps); coveragePercent(n, m): number
CompletenessBanner(p: CompletenessBannerProps)
completenessItems(c: CompletenessSummary, ft, locale): { key; text; tone: "warning"|"info" }[]
ProfitChart(p: ProfitChartProps & { compareLabel?: string })
chartTableRows(buckets, currency, locale): ChartTableRow[]
BreakdownBars(p: BreakdownBarsProps)
Sparkline(p: SparklineProps); sparklineGeometry(points)
PeriodBar(p: PeriodBarProps & { showGranularity?: boolean; showCompare?: boolean; granularities?: readonly Granularity[]; extra?: ReactNode })
periodParamNames(prefix?); preservedParams(search, controlled)
// NEW:
interface PeriodDraft { key; preset; from; to; granularity; compare }
periodDraftKey(p): string; draftFromProps(p): PeriodDraft; syncPeriodDraft(draft, p): PeriodDraft
CurrencySwitch(p: CurrencySwitchProps & { showLabel?: boolean }); currencyHref(pathname, search, paramName, currency)
FinanceTabs(p: FinanceTabsProps)
MarkerBadge({ marker, size? })
FinanceFileInput({ label, name, accept?, maxBytes?, helpText?, error?, required?, disabled?, id?, form?, selectedFile?, onFileChange? })
formatFileSize(bytes, locale, ft?)
```

**chart-geometry.ts**
```ts
CHART_W = 1200, CHART_H = 200, CHART_PAD_Y = 10, MAX_BAR_WIDTH = 24
FORECAST_GAP_PX = 2, FORECAST_CAP_PX = 2, FORECAST_MIN_UNITS = 5
AXIS_LABEL_TIERS (c0..c5 { id, minWidth, width, limit }), type AxisTierId, AXIS_LABEL_GAP = 8
estimateLabelWidth(text): number
axisLabelBox(index, n, labelWidth, width): { left; right }
axisLabelIndexes(n, labelWidth, width, limit): number[]
niceTicks(lo: bigint, hi: bigint): { bottom; top; step }   // 2–3 intervals
chartGeometry(buckets): ChartGeometry
nextChartIndex(key, current, n)
```
- `ChartBarGeometry` gains `forecastLayer: "under"|"over"|null` and `forecastGap: ChartHLine|null`.
- `forecastCap` is now `ChartHLine {x, width, y}`.
- `label` is now `Record<AxisTierId, boolean>`.
- Removed: `AXIS_LABEL_LIMITS`, `FORECAST_GAP`. Nothing outside my package used them.

**format-ui.ts:** parseMinor, signOf, moneyText, signedMoneyText, signedPercentText, countText, formatDateRange, formatMonth, sharePercent (BigInt), barPercent, DASH.

**i18n.ts:** `financeUiMessages`, `useFinanceUiT()`, `makeFinanceUiT(locale)`, `translateFinanceUi(locale, key, params)`.

**UI kit:** `FileInput(p)`, `acceptedExtensions(accept)`, `checkFile(file, {accept?, maxBytes?}): "tooLarge"|"wrongType"|null`.

## Internal vs requireFinance, tables and keys
- This package has no services, jobs or database access: no `requireFinance`, no posting functions, no tables or keys written.
- Components import no `.server` module or internal posting function (test-enforced).
- Callers must pass money only from owner-gated loaders.

## What downstream relies on
- **Missing values:** a missing value is «—», never 0. A known zero shows «0,00 грн». A forecast shows «≈» and the «Прогноз» label, as a separate row in KpiTile.
- **PeriodBar:**
  - GET form with `<prefix>period|from|to|granularity|compare`; other query params are kept, `page` and `cursor` are dropped.
  - Fields now follow the props after any navigation. Pages must pass the period they actually computed (after normalisation) as `preset`/`range`/`granularity`/`compare`.
- **CompletenessBanner:** orders = 0 never shows «Повні дані». `data-marker` is `empty`, or `incomplete` when a real incompleteness exists.
- **ProfitChart:**
  - Inline SVG, `role="img"` with an `aria-label` summary; one Tab stop with arrows and Home/End; the table shows the same numbers as the chart.
  - The forecast gap is a 2 px screen separator.
  - E2E hooks: `g[data-key][data-actual][data-forecast]`, `line.ot-chart__gap`, `line.ot-chart__cap`. X-axis label classes are now `.ot-chart__xlabel.is-c0…is-c5` plus `is-first`/`is-last`; the old `is-sm/md/lg` are gone.
- **BreakdownBars:** `total` is the denominator (net revenue).
- **KPI ids:** `id="kpi-<id>"` and `kpi-<id>-forecast`.
- **Per package:**
  - WP4: MoneyValue (state, rate), StateBadge, CoverageNote.
  - WP5: FinanceFileInput with `maxBytes={10*1024*1024}`, `onFileChange` and `selectedFile`.
  - WP8: KpiTile (explanation, `deltaPreference="lower"`), PeriodBar (showCompare, showGranularity, `extra={<CurrencySwitch/>}`), ProfitChart (compareLabel), BreakdownBars, CompletenessBanner.
  - WP10: PeriodBar, CurrencySwitch.
- **Tip for WP8:** long week labels such as «Тиж. 47 · 2026» now fit at only 1–2 labels per phone axis.

## i18n
- `financeUi.*` has 58 keys per language. New this round: `financeUi.banner.noOrdersTitle` and `financeUi.banner.noOrders`.
- The uk and en key sets and placeholders match, en has no Cyrillic, there are no clashes with the shared dictionaries, and every key is used (all test-enforced).
- From shared modules I only read existing `finance.*` keys, plus `common.apply` and `nav.finance`.

## Deviations from the design
1. The text module lives in `components/finance/i18n.ts` and is not registered in `MESSAGE_MODULES` (see the core request below).
2. Extra optional props beyond the contracts:
   - PeriodBar: showGranularity, showCompare, granularities, extra.
   - KpiTile: explanation, deltaPreference, deltaLabel.
   - ProfitChart: compareLabel.
   - CurrencySwitch: showLabel.
3. Defaults that hide controls: PeriodBar hides granularity and compare unless asked; CurrencySwitch's visible label is off by default.
4. CoverageNote uses its own plural-aware text.
5. Breakdown badges show only for non-«Факт» rows.
6. **New: x-axis label tiers use CSS container queries**, not viewport media queries. This is the first `@container` in styles.css. Without support, the browser falls back to the sparsest tier (c0).
7. **New: the forecast part has a minimum height of 5 view units** so it stays visible under the 2 px separator. A very small forecast is slightly exaggerated, as the previous 1-unit minimum already did.

## CORE REQUESTS
1. **(Still open) Register `financeUi`:**
   - In `app/i18n/index.ts`, import `financeUiMessages` from `~/components/finance/i18n` and add it to `MESSAGE_MODULES`.
   - Add `"financeUi"` to `STRICT_MODULES` in `tests/i18n/completeness.test.ts`.
   - Alternatively, move the object to `app/i18n/messages/finance-ui.ts`. The components need no edit either way.
2. Optional:
   - add my extra props to `contracts.ts` as optional fields;
   - make `finance.coverage.orders|waybills` plural-aware;
   - add `ChartBucket.axisLabel?: string` so pages can pass short axis labels (e.g. «Т47») while keeping the full label for the table and tooltip.

# Check results (final code)
- **`npx tsc --noEmit -p .`:** exit 0. An earlier run failed once in WP9's `app/modules/returns/export.server.ts` while they were editing; it passed on re-run.
- **`npx vitest run tests/stage6/ui`:** 9 files, 87 tests, all passing, with no React warnings. Round 1 had 8 files and 75 tests.
- **Full `npx vitest run` (PGlite):** 234 files (224 passed, 4 failed, 6 skipped); 2940 tests (2895 passed, 7 failed, 38 skipped).
  - All 7 failures are in `tests/stage6/core`: demo-reset ×2, hooks-jobs ×2, services ×1, settings-routes ×2. These are the same stub-expectation failures as round 1, caused by other packages replacing WP0 stubs, not by my files.
  - The page tests that use my components (partners, returns, fx, costs, expenses, periods) pass.
  - This run started just before my last edit, which only anchors the separator and cap to a stretched tiny bar. My package tests, tsc and the build were re-run after that edit and pass.
- **Build** (`flock /tmp/stage6-build.lock npm run build`, after the final edit): exit 0, "Demo DB template ready".
- **Not run:** the PostgreSQL suite (the package has no database code and is not PG-marked), and E2E.

The browser harness, probes and screenshots are in `/tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad/wp0ui-r2/h/` (gap.mjs, probe3.mjs, probe4.mjs, xaxis.mjs; out/chart-*.png). The full Vitest log is `/tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad/wp0ui-r2/vitest-full.log`.