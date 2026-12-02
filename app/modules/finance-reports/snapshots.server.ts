/**
 * Етап 6, WP10: знімки звітів (docs/stage6-design.md §13.1) — СЕРВІСИ ВЛАСНИКА (requireFinance першим рядком; читання —
 * view, «Зберегти звіт» — manage).
 *
 * - Дані — WP8 buildReportData (лише агрегати: рядки P&L і по днях, показники, повнота, топ-10, доставка, партнери за
 *   кодами, повернення, прогноз, коди обмежень; без персональних даних і імен партнерів), збереження — ЛИШЕ ядро
 *   saveReportSnapshot (rates_used — кожен використаний рядок fx_rates; data_sha256 — канонічний JSON без generatedAt;
 *   повторне формування того самого (вид, початок, валюта) → version + 1 під блокуванням FIOP).
 * - Ручний знімок («Зберегти звіт»): джерело manual, не остаточний; валюта — лише з валют показу (інакше дані мовчки
 *   порахувалися б у валюті звітності); період виду — повний календарний (день, ISO-тиждень, місяць, рік) або «Свій».
 * - «Змінено після формування» (compareSnapshotWithLive): ті самі агрегати перераховуються наживо; data_sha256 інший →
 *   розділи, що змінилися, Δ прибутку (факт і ≈ прогноз — окремо, «—» без значення) і зміни курсів (кожен рядок
 *   rates_used порівнюється з чинним рядком тієї самої валюти й дати: «EUR 20.11 (версія 2 → 3)»). НЕ за seq: номери
 *   identity видаються при вставці, а не при фіксації (§13.1). Остаточний знімок закритого місяця не порівнюється —
 *   звіт місяця показує саме його (пізні записи йдуть датою проведення в наступні місяці); після повторного відкриття
 *   місяця — порівнюється як звичайний.
 * Журнал дій (audit_log) — лише id, вид, версія й джерело, без сум.
 */
import { and, asc, count, desc, eq, gte, inArray, lte, or, type SQL } from "drizzle-orm";
import type { Db, DbOrTx } from "~/db/client.server";
import { financePeriods, financeReportSnapshots, fxRates } from "~/db/schema";
import { SNAPSHOT_SOURCES, type ReportKind, type SnapshotSource } from "~/domain/finance";
import { DomainError, NotFoundError } from "~/lib/errors";
import { fromMinor, toMinor } from "~/lib/money";
import { businessDate, monthStart, type DateRange } from "~/lib/periods";
import { writeAudit } from "~/modules/audit/audit.server";
import { requireFinance } from "~/modules/finance/core/access.server";
import { REPORT_DATA_SCHEMA_VERSION, type ReportData } from "~/modules/finance/core/contracts";
import { getFinanceSettings } from "~/modules/finance/core/settings.server";
import { canonicalJson, saveReportSnapshot, sha256Hex, type RateUsed } from "~/modules/finance/core/snapshots.server";
import { DEFAULT_STORE_ID } from "~/modules/finance/core/store.server";
import { buildReportData } from "~/modules/finance-analytics/report-data.server";
import { automaticRateSources } from "~/modules/fx/sql";
import type { ServiceContext } from "~/server/types";
import { isCanonicalPeriod, isReportKind } from "./periods";

type ReadCtx = Pick<ServiceContext, "db" | "actor" | "mode" | "now">;

// ---------------------------------------------------------------------------------------------------------------
// Чисті помічники (форма даних, хеш, розділи, зміни курсів)
// ---------------------------------------------------------------------------------------------------------------

/** Розділи даних звіту, які порівнюються окремо (порядок показу). */
export const REPORT_SECTIONS = ["pnl", "daily", "metrics", "completeness", "top", "shipping", "returns", "forecast", "limitations", "profitLabel", "includesTestOrders"] as const;
export type ReportSection = (typeof REPORT_SECTIONS)[number];

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** Дані знімка → ReportData або null (пошкоджено / інша версія схеми). Перевіряє форму верхнього рівня. */
export function asReportData(value: unknown, schemaVersion: number = REPORT_DATA_SCHEMA_VERSION): ReportData | null {
  const v = typeof value === "string" ? safeParse(value) : value;
  if (schemaVersion !== REPORT_DATA_SCHEMA_VERSION || !isObj(v)) return null;
  if (v.schemaVersion !== REPORT_DATA_SCHEMA_VERSION) return null;
  if (!Array.isArray(v.pnl) || !Array.isArray(v.daily) || !Array.isArray(v.limitations)) return null;
  if (!isObj(v.metrics) || !isObj(v.completeness) || !isObj(v.top) || !isObj(v.shipping) || !isObj(v.returns)) return null;
  if (!isObj(v.period) || typeof v.period.from !== "string" || typeof v.period.to !== "string") return null;
  if (typeof v.reportingCurrency !== "string" || (v.profitLabel !== "net_profit" && v.profitLabel !== "profit_after_recorded_costs")) return null;
  const top = v.top as Record<string, unknown>;
  if (!Array.isArray(top.products) || !Array.isArray(top.countries) || !Array.isArray(top.partners)) return null;
  return v as unknown as ReportData;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** JSON-форма даних, як її зберігає ядро (bigint → рядок, undefined пропущено). */
export function storedForm(data: unknown): unknown {
  return JSON.parse(JSON.stringify(data, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))) as unknown;
}

/** data_sha256 даних — той самий, що зберігає saveReportSnapshot (канонічний JSON без верхнього generatedAt). */
export function reportDataSha256(data: unknown): string {
  return sha256Hex(canonicalJson(storedForm(data)));
}

/** Розділи, у яких дані відрізняються (канонічний JSON кожного розділу). */
export function changedSections(before: ReportData, after: ReportData): ReportSection[] {
  const a = storedForm(before) as Record<string, unknown>;
  const b = storedForm(after) as Record<string, unknown>;
  return REPORT_SECTIONS.filter((s) => canonicalJson({ v: a[s] ?? null }) !== canonicalJson({ v: b[s] ?? null }));
}

/**
 * Частини даних «станом на сьогодні» (S5 R6-23): блок прогнозу §12.3 (asOf = сьогодні для періоду, що триває) і
 * вартість запасів / одиниці без собівартості на складі (inventoryValueAt на сьогодні). Для періоду, що ще тривав, коли
 * знімок формувався, вони змінюються щодня без жодного нового запису — тому в «Змінено після формування» не
 * порівнюються (сторінка про це пише). Минулий період (у т. ч. закритий місяць) — детермінований, порівнюється все.
 */
export const AS_OF_TODAY_METRICS = ["inventoryValue", "inventoryValueMaterials", "inventoryValueCurrency", "inventoryUnitsWithoutCost"] as const;
export const AS_OF_TODAY_COMPLETENESS = ["unknownCostUnitsOnHand"] as const;

/** Чи тривав період, коли знімок формувався (кінець періоду ≥ день формування за Києвом). */
export function periodRunningAt(periodTo: string, generatedAt: Date | string): boolean {
  return periodTo >= businessDate(typeof generatedAt === "string" ? new Date(generatedAt) : generatedAt);
}

/** Дані без частин «станом на сьогодні» (прогноз — null; поля запасів прибрано) — для порівняння періоду, що триває. */
export function withoutAsOfToday(data: ReportData): ReportData {
  const v = storedForm(data) as Record<string, unknown>;
  const metrics = { ...(v.metrics as Record<string, unknown>) };
  for (const k of AS_OF_TODAY_METRICS) delete metrics[k];
  const completeness = { ...(v.completeness as Record<string, unknown>) };
  for (const k of AS_OF_TODAY_COMPLETENESS) delete completeness[k];
  return { ...v, metrics, completeness, forecast: null } as unknown as ReportData;
}

export interface AmountDelta {
  before: string | null;
  after: string | null;
  /** after − before (обидва відомі); інакше null («—»). */
  delta: string | null;
}

const DECIMAL_RE = /^-?\d+(\.\d+)?$/;
function asDecimal(v: unknown): string | null {
  return typeof v === "string" && DECIMAL_RE.test(v) ? v : null;
}

/** Зміна суми (десяткові рядки; відсутнє — null, різниця — лише коли відомі обидві, ніколи не «0 замість —»). */
export function amountDelta(before: unknown, after: unknown): AmountDelta {
  const b = asDecimal(before);
  const a = asDecimal(after);
  return { before: b, after: a, delta: a !== null && b !== null ? fromMinor(toMinor(a) - toMinor(b)) : null };
}

export interface RateRef {
  id: string;
  source: string;
  version: number;
  ratePerUnit: string;
}

export interface RateChange {
  currency: string;
  effectiveDate: string;
  before: RateRef;
  /** Чинний зараз рядок тієї самої валюти й дати; null — рядка більше немає (ручний анульовано без автоматичного). */
  after: RateRef | null;
}

/** Чинні рядки курсів на дати rates_used: (валюта|дата) → рядок за правилом rateFor п. 2–3 (ручний поточний першим). */
export type CurrentRateRows = ReadonlyMap<string, RateRef | null>;

export const rateKey = (currency: string, date: string) => `${currency}|${date}`;

/** Зміни курсів знімка: кожен використаний рядок, чий чинний рядок на ту саму дату вже інший (версія, джерело). */
export function rateChanges(used: readonly RateUsed[], current: CurrentRateRows): RateChange[] {
  const out: RateChange[] = [];
  for (const r of used) {
    if (!r || typeof r.id !== "string") continue;
    const now = current.get(rateKey(r.currency, r.effectiveDate)) ?? null;
    if (now && now.id === r.id) continue;
    out.push({
      currency: r.currency,
      effectiveDate: r.effectiveDate,
      before: { id: r.id, source: r.source, version: r.version, ratePerUnit: r.ratePerUnit },
      after: now,
    });
  }
  return out.sort((a, b) => a.currency.localeCompare(b.currency) || a.effectiveDate.localeCompare(b.effectiveDate));
}

/** rates_used знімка (jsonb) → масив RateUsed (пошкоджені рядки пропускаються). */
export function parseRatesUsed(value: unknown): RateUsed[] {
  const v = typeof value === "string" ? safeParse(value) : value;
  if (!Array.isArray(v)) return [];
  return v.filter(
    (r): r is RateUsed =>
      isObj(r) &&
      typeof r.id === "string" &&
      typeof r.currency === "string" &&
      typeof r.effectiveDate === "string" &&
      typeof r.source === "string" &&
      typeof r.ratePerUnit === "string" &&
      typeof r.version === "number",
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Читання
// ---------------------------------------------------------------------------------------------------------------

export interface SnapshotListItem {
  id: string;
  kind: ReportKind;
  periodFrom: string;
  periodTo: string;
  reportingCurrency: string;
  version: number;
  isFinal: boolean;
  source: SnapshotSource;
  dataSha256: string;
  generatedAt: string;
  generatedBy: string;
}

export interface SnapshotListFilter {
  kind?: ReportKind | null;
  currency?: string | null;
  source?: SnapshotSource | null;
  /** Знімки, період яких перетинає [from, to]. */
  from?: string | null;
  to?: string | null;
  limit?: number;
  offset?: number;
}

export const SNAPSHOT_PAGE_SIZE = 25;

const listColumns = {
  id: financeReportSnapshots.id,
  kind: financeReportSnapshots.kind,
  periodFrom: financeReportSnapshots.periodFrom,
  periodTo: financeReportSnapshots.periodTo,
  reportingCurrency: financeReportSnapshots.reportingCurrency,
  version: financeReportSnapshots.version,
  isFinal: financeReportSnapshots.isFinal,
  source: financeReportSnapshots.source,
  dataSha256: financeReportSnapshots.dataSha256,
  generatedAt: financeReportSnapshots.generatedAt,
  generatedBy: financeReportSnapshots.generatedBy,
};

type ListRow = { [K in keyof typeof listColumns]: (typeof financeReportSnapshots.$inferSelect)[K] };

function toListItem(r: ListRow): SnapshotListItem {
  return {
    id: r.id,
    kind: r.kind,
    periodFrom: r.periodFrom,
    periodTo: r.periodTo,
    reportingCurrency: r.reportingCurrency.trim(),
    version: r.version,
    isFinal: r.isFinal,
    source: r.source,
    dataSha256: r.dataSha256,
    generatedAt: r.generatedAt.toISOString(),
    generatedBy: r.generatedBy,
  };
}

/** Знімки (без даних), новіші першими; фільтри — вид, валюта, джерело, перетин періоду. */
export async function listReportSnapshots(ctx: Pick<ServiceContext, "db" | "actor">, filter: SnapshotListFilter = {}): Promise<{ items: SnapshotListItem[]; total: number }> {
  requireFinance(ctx, "view");
  const conds: SQL[] = [eq(financeReportSnapshots.storeId, DEFAULT_STORE_ID)];
  if (filter.kind && isReportKind(filter.kind)) conds.push(eq(financeReportSnapshots.kind, filter.kind));
  if (filter.currency && /^[A-Z]{3}$/.test(filter.currency)) conds.push(eq(financeReportSnapshots.reportingCurrency, filter.currency));
  if (filter.source && (SNAPSHOT_SOURCES as readonly string[]).includes(filter.source)) conds.push(eq(financeReportSnapshots.source, filter.source));
  if (filter.from) conds.push(gte(financeReportSnapshots.periodTo, filter.from));
  if (filter.to) conds.push(lte(financeReportSnapshots.periodFrom, filter.to));
  const where = and(...conds);
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? SNAPSHOT_PAGE_SIZE), 1), 200);
  const offset = Math.max(Math.trunc(filter.offset ?? 0), 0);
  const [rows, [total]] = await Promise.all([
    ctx.db
      .select(listColumns)
      .from(financeReportSnapshots)
      .where(where)
      .orderBy(desc(financeReportSnapshots.generatedAt), desc(financeReportSnapshots.periodFrom), desc(financeReportSnapshots.version))
      .limit(limit)
      .offset(offset),
    ctx.db.select({ n: count() }).from(financeReportSnapshots).where(where),
  ]);
  return { items: rows.map(toListItem), total: Number(total?.n ?? 0) };
}

export interface ReportSnapshotView extends SnapshotListItem {
  schemaVersion: number;
  /** null — дані пошкоджено або іншої версії схеми («Знімок не прочитано»). */
  data: ReportData | null;
  ratesUsed: RateUsed[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Знімок з даними (null — немає такого). */
export async function getReportSnapshot(ctx: Pick<ServiceContext, "db" | "actor">, id: string): Promise<ReportSnapshotView | null> {
  requireFinance(ctx, "view");
  if (!UUID_RE.test(id)) return null;
  const [row] = await ctx.db.select().from(financeReportSnapshots).where(and(eq(financeReportSnapshots.storeId, DEFAULT_STORE_ID), eq(financeReportSnapshots.id, id)));
  if (!row) return null;
  return { ...toListItem(row), schemaVersion: row.schemaVersion, data: asReportData(row.data, row.schemaVersion), ratesUsed: parseRatesUsed(row.ratesUsed) };
}

/**
 * Знімок для звіту за видом і початком періоду у валюті (для бота й сповіщень): найновіший остаточний, інакше
 * найновіша версія будь-якого джерела. null — знімка немає.
 */
export async function findReportSnapshot(
  ctx: Pick<ServiceContext, "db" | "actor">,
  input: { kind: ReportKind; from: string; currency: string },
): Promise<ReportSnapshotView | null> {
  requireFinance(ctx, "view");
  const [row] = await ctx.db
    .select({ id: financeReportSnapshots.id })
    .from(financeReportSnapshots)
    .where(
      and(
        eq(financeReportSnapshots.storeId, DEFAULT_STORE_ID),
        eq(financeReportSnapshots.kind, input.kind),
        eq(financeReportSnapshots.periodFrom, input.from),
        eq(financeReportSnapshots.reportingCurrency, input.currency),
      ),
    )
    .orderBy(desc(financeReportSnapshots.isFinal), desc(financeReportSnapshots.version))
    .limit(1);
  return row ? getReportSnapshot(ctx, row.id) : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Живий звіт і збереження
// ---------------------------------------------------------------------------------------------------------------

export interface ReportRequest {
  kind: ReportKind;
  period: DateRange;
  /** Валюта показу (з валют показу налаштувань). */
  currency: string;
}

export interface LiveReport {
  kind: ReportKind;
  period: DateRange;
  currency: string;
  data: ReportData;
  ratesUsed: RateUsed[];
  dataSha256: string;
}

/** Перевірка запиту звіту: вид, повний період виду, валюта з валют показу (інакше DomainError). */
async function checkRequest(ctx: ReadCtx, input: ReportRequest): Promise<{ currency: string }> {
  requireFinance(ctx, "view");
  if (!isReportKind(input.kind)) throw new DomainError("financeReports.error.kind", 400);
  if (!isCanonicalPeriod(input.kind, input.period)) throw new DomainError("financeReports.error.period", 400);
  const { value: settings } = await getFinanceSettings(ctx);
  const display = [...new Set([settings.reportingCurrency, ...settings.displayCurrencies])];
  if (!display.includes(input.currency)) throw new DomainError("financeReports.error.currency", 400, { currency: input.currency });
  return { currency: input.currency };
}

/** Живий звіт (ті самі агрегати, що й знімок; закриті місяці — з остаточних знімків WP8). */
export async function buildLiveReport(ctx: ServiceContext, input: ReportRequest): Promise<LiveReport> {
  requireFinance(ctx, "view");
  const { currency } = await checkRequest(ctx, input);
  const built = await buildReportData(ctx, { kind: input.kind, period: input.period, reportingCurrency: currency });
  return { kind: input.kind, period: input.period, currency: built.data.reportingCurrency, data: built.data, ratesUsed: built.ratesUsed, dataSha256: reportDataSha256(built.data) };
}

/** «Зберегти звіт» (finance.manage): ручний знімок, не остаточний; версія — наступна для (вид, початок, валюта). */
export async function saveManualSnapshot(ctx: ServiceContext, input: ReportRequest): Promise<{ id: string; version: number; dataSha256: string }> {
  requireFinance(ctx, "manage");
  const { currency } = await checkRequest(ctx, input);
  const today = businessDate(ctx.now());
  if (input.period.from > today) throw new DomainError("financeReports.error.futurePeriod", 400);
  return ctx.db.transaction(async (tx) => {
    const reportCtx: ServiceContext = { ...ctx, db: tx as unknown as Db };
    const built = await buildReportData(reportCtx, { kind: input.kind, period: input.period, reportingCurrency: currency });
    if (built.data.reportingCurrency !== currency) throw new DomainError("financeReports.error.currency", 400, { currency });
    const saved = await saveReportSnapshot(tx, ctx.actor, {
      kind: input.kind,
      periodFrom: input.period.from,
      periodTo: input.period.to,
      reportingCurrency: currency,
      source: "manual",
      isFinal: false,
      schemaVersion: built.data.schemaVersion,
      data: built.data,
      ratesUsed: built.ratesUsed,
    });
    await writeAudit(tx, ctx.actor, "finance.snapshot_saved", { type: "finance_report_snapshot", id: saved.id }, { kind: input.kind, version: saved.version, source: "manual" });
    return saved;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// «Змінено після формування»
// ---------------------------------------------------------------------------------------------------------------

export type SnapshotComparison =
  /** Остаточний знімок закритого місяця — звіт місяця показує саме його (порівнювати нема з чим). */
  | { status: "final_closed" }
  /** Остаточний знімок, але місяць закрито ще раз — діє новіша остаточна версія. */
  | { status: "superseded"; currentVersion: number }
  | { status: "unreadable" }
  /** Валюти знімка вже немає серед валют показу — перерахунок у ній недоступний. */
  | { status: "currency_unavailable"; currency: string }
  /** asOfToday — період тривав під час формування: прогноз і вартість запасів («станом на сьогодні») не порівнювалися. */
  | { status: "unchanged"; liveSha256: string; rates: RateChange[]; asOfToday?: true }
  | {
      status: "changed";
      liveSha256: string;
      asOfToday?: true;
      sections: ReportSection[];
      profitFact: AmountDelta;
      profitForecast: AmountDelta;
      turnover: AmountDelta;
      orders: { before: number | null; after: number | null };
      rates: RateChange[];
    };

/** Чинні рядки курсів (валюта, дата) за правилом rateFor п. 2–3: поточний ручний, інакше автоматичне джерело режиму. */
async function currentRateRows(db: DbOrTx, mode: ServiceContext["mode"], used: readonly RateUsed[]): Promise<Map<string, RateRef | null>> {
  const out = new Map<string, RateRef | null>();
  if (used.length === 0) return out;
  const currencies = [...new Set(used.map((r) => r.currency))];
  const dates = [...new Set(used.map((r) => r.effectiveDate))];
  const auto = automaticRateSources(mode);
  const rows = await db
    .select({ id: fxRates.id, source: fxRates.source, currency: fxRates.currency, date: fxRates.effectiveDate, version: fxRates.version, ratePerUnit: fxRates.ratePerUnit })
    .from(fxRates)
    .where(
      and(
        inArray(fxRates.currency, currencies),
        inArray(fxRates.effectiveDate, dates),
        eq(fxRates.quoteCurrency, "UAH"),
        or(and(eq(fxRates.source, "manual"), eq(fxRates.isCurrent, true)), inArray(fxRates.source, [...auto])),
      ),
    )
    .orderBy(asc(fxRates.currency), asc(fxRates.effectiveDate));
  for (const r of used) out.set(rateKey(r.currency, r.effectiveDate), null);
  for (const r of rows) {
    const key = rateKey(r.currency.trim(), r.date);
    if (!out.has(key)) continue;
    const prev = out.get(key);
    // Ручний поточний має перевагу над автоматичним на ту саму дату (rateFor п. 2).
    if (prev && prev.source === "manual") continue;
    out.set(key, { id: r.id, source: r.source, version: r.version, ratePerUnit: trimRate(r.ratePerUnit) });
  }
  return out;
}

/** numeric(20,10) бази → без хвостових нулів («47.9774000000» → «47.9774»). */
function trimRate(v: string): string {
  return v.includes(".") ? v.replace(/0+$/, "").replace(/\.$/, "") : v;
}

/** Порівняння знімка з живим перерахунком тих самих агрегатів (§13.1). */
export async function compareSnapshotWithLive(ctx: ServiceContext, id: string): Promise<SnapshotComparison | null> {
  requireFinance(ctx, "view");
  const snap = await getReportSnapshot(ctx, id);
  if (!snap) return null;
  if (!snap.data) return { status: "unreadable" };
  if (snap.isFinal && snap.kind === "month") {
    const [period] = await ctx.db
      .select({ status: financePeriods.status })
      .from(financePeriods)
      .where(and(eq(financePeriods.storeId, DEFAULT_STORE_ID), eq(financePeriods.month, monthStart(snap.periodFrom))));
    if (period?.status === "closed") {
      const [latest] = await ctx.db
        .select({ version: financeReportSnapshots.version })
        .from(financeReportSnapshots)
        .where(
          and(
            eq(financeReportSnapshots.storeId, DEFAULT_STORE_ID),
            eq(financeReportSnapshots.kind, "month"),
            eq(financeReportSnapshots.periodFrom, snap.periodFrom),
            eq(financeReportSnapshots.reportingCurrency, snap.reportingCurrency),
            eq(financeReportSnapshots.isFinal, true),
          ),
        )
        .orderBy(desc(financeReportSnapshots.version))
        .limit(1);
      return latest && latest.version !== snap.version ? { status: "superseded", currentVersion: latest.version } : { status: "final_closed" };
    }
  }
  const { value: settings } = await getFinanceSettings(ctx);
  const display = new Set([settings.reportingCurrency, ...settings.displayCurrencies]);
  if (!display.has(snap.reportingCurrency)) return { status: "currency_unavailable", currency: snap.reportingCurrency };
  const live = await buildReportData(ctx, { kind: snap.kind, period: { from: snap.periodFrom, to: snap.periodTo }, reportingCurrency: snap.reportingCurrency });
  if (live.data.reportingCurrency !== snap.reportingCurrency) return { status: "currency_unavailable", currency: snap.reportingCurrency };
  const liveSha256 = reportDataSha256(live.data);
  const rates = rateChanges(snap.ratesUsed, await currentRateRows(ctx.db, ctx.mode, snap.ratesUsed));
  // R6-23: для періоду, що тривав під час формування, частини «станом на сьогодні» не є змінами після формування.
  const running = periodRunningAt(snap.periodTo, snap.generatedAt);
  const flag = running ? ({ asOfToday: true } as const) : {};
  const before = running ? withoutAsOfToday(snap.data) : snap.data;
  const after = running ? withoutAsOfToday(live.data) : live.data;
  if (liveSha256 === snap.dataSha256 || (running && reportDataSha256(before) === reportDataSha256(after))) return { status: "unchanged", liveSha256, rates, ...flag };
  const num = (v: unknown) => (typeof v === "number" ? v : null);
  return {
    status: "changed",
    liveSha256,
    ...flag,
    sections: changedSections(before, after),
    profitFact: amountDelta(snap.data.metrics.profitFact, live.data.metrics.profitFact),
    profitForecast: amountDelta(snap.data.metrics.profitForecast, live.data.metrics.profitForecast),
    turnover: amountDelta(snap.data.metrics.turnover, live.data.metrics.turnover),
    orders: { before: num(snap.data.completeness.orders), after: num(live.data.completeness.orders) },
    rates,
  };
}

/** Чи є знімок для (вид, початок, валюта) — будь-якого джерела (для знімків за розкладом). */
export async function hasReportSnapshot(ctx: Pick<ServiceContext, "db" | "actor">, input: { kind: ReportKind; from: string; currency: string }): Promise<boolean> {
  requireFinance(ctx, "view");
  const [row] = await ctx.db
    .select({ n: count() })
    .from(financeReportSnapshots)
    .where(
      and(
        eq(financeReportSnapshots.storeId, DEFAULT_STORE_ID),
        eq(financeReportSnapshots.kind, input.kind),
        eq(financeReportSnapshots.periodFrom, input.from),
        eq(financeReportSnapshots.reportingCurrency, input.currency),
      ),
    );
  return Number(row?.n ?? 0) > 0;
}

/** Підсумки знімків за видами (для сторінки: скільки знімків і з яких джерел). */
export async function snapshotCounts(ctx: Pick<ServiceContext, "db" | "actor">): Promise<Record<SnapshotSource, number>> {
  requireFinance(ctx, "view");
  const rows = await ctx.db
    .select({ source: financeReportSnapshots.source, n: count() })
    .from(financeReportSnapshots)
    .where(eq(financeReportSnapshots.storeId, DEFAULT_STORE_ID))
    .groupBy(financeReportSnapshots.source);
  const out = Object.fromEntries(SNAPSHOT_SOURCES.map((s) => [s, 0])) as Record<SnapshotSource, number>;
  for (const r of rows) out[r.source] = Number(r.n);
  return out;
}

