/**
 * Етап 6, WP10: фінансові команди для майбутнього Telegram-бота й ШІ-асистента (docs/stage6-design.md §13.3) —
 * ЛИШЕ ПІДГОТОВКА: бота немає (етап 8), мережевих викликів Telegram немає, мовної моделі немає (етап 7).
 *
 * Окремий реєстр FINANCE_COMMAND_NAMES (тести етапу 5 забороняють finance.view у WAREHOUSE_COMMANDS). Усі команди етапу 6 —
 * читання (`risk: "read"`, дозвіл finance.view); виконавець runFinanceCommand перевіряє дозвіл І роль owner
 * (підроблений актор із дозволом, але роллю staff, відхиляється — canFinance) до розбору входу; сервіси WP4–WP8, які
 * виконують команди, перевіряють requireFinance ще раз. Вхід — zod (шаблон періоду або дати ≤ 366 днів). Команда-зміна
 * (risk write) реєстр дозволяє лише з попереднім переглядом, підтвердженням людиною і operationId (одна операція на uuid —
 * під FIOP-блокуванням); у етапі 6 таких команд немає (§13.4: risk "financial" — для операцій, що рухають гроші).
 *
 * Результати — коди, суми у валюті показу (десяткові рядки; відсутнє — null, текст «—», ніколи не 0), кількості, ISO-коди
 * країн, артикули й назви товарів, КОДИ партнерів; без даних покупців, імен партнерів і номерів накладних. Кожен виклик
 * аудитується (audit_log `finance.command_executed` / `finance.command_refused` {command, via} — без сум). Текст для бота
 * — formatFinanceCommandOutcome (uk/en), назва прибутку — за §2.7 (profitLabelFor).
 *
 * ЦЕЙ ФАЙЛ — захищена поверхня тест-сканера F8 (tests/stage6/core/access-scanner.test.ts): внутрішні функції проведення
 * й внутрішні читання (loadFinanceSettings тощо) сюди не імпортуються — лише сервіси власника.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "~/db/client.server";
import { orders } from "~/db/schema";
import { type ComponentReason, type ComponentState, type OrderComponent, type ProfitLabel, type ProfitState } from "~/domain/finance";
import { ForbiddenError, type Actor, type Permission } from "~/domain/permissions";
import { hasKey, makeT, type Locale } from "~/i18n";
import { DomainError } from "~/lib/errors";
import { countryName, formatIsoDate, formatMoney, formatNumber, formatPercent } from "~/lib/format";
import { fromMinor } from "~/lib/money";
import { businessDate, comparisonRange, monthStart, parseIsoDate, PERIOD_PRESETS, rangeLength, resolvePreset, type DateRange, type PeriodPreset } from "~/lib/periods";
import { writeAudit } from "~/modules/audit/audit.server";
import { canFinance, FINANCE_PERMISSION, requireFinance } from "~/modules/finance/core/access.server";
import { financeLabelKeys } from "~/modules/finance/core/labels";
import { lockFinanceOperation } from "~/modules/finance/core/locks.server";
import { getFinanceSettings } from "~/modules/finance/core/settings.server";
import { loadFinanceDashboard } from "~/modules/finance-analytics/dashboard.server";
import { loadPartnerSummary, loadPeriodOrders, loadProductRanking } from "~/modules/finance-analytics/orders.server";
import { summarizePart } from "~/modules/finance-analytics/pnl-part";
import { loadPnlRange } from "~/modules/finance-analytics/pnl.server";
import { completenessOf, deltaOf, missingList, pnlFigures } from "~/modules/finance-analytics/views";
import { loadOrderFinanceCard } from "~/modules/order-finance/card.server";
import { loadShippingStatistics } from "~/modules/shipping-costs/stats.server";
import type { ServiceContext } from "~/server/types";

// ---------------------------------------------------------------------------------------------------------------
// Типи реєстру
// ---------------------------------------------------------------------------------------------------------------

export const FINANCE_COMMAND_NAMES = ["finance_summary", "finance_order", "finance_top", "finance_shipping", "finance_partners", "finance_attention"] as const;
export type FinanceCommandName = (typeof FINANCE_COMMAND_NAMES)[number];
export type FinanceCommandRisk = "read" | "write";

export interface FinanceCommand<S extends z.ZodType = z.ZodType> {
  name: string;
  /** Опис англійською (для моделі / розробника; людям — i18n financeCommands.name.<команда>). */
  description: string;
  input: S;
  permission: Permission;
  risk: FinanceCommandRisk;
  /** write — завжди true (defineFinanceCommand). */
  requiresConfirmation: boolean;
  /** write: operationId із входу (uuid від викликача; одна операція на uuid). */
  operationIdOf?(input: z.output<S>): string;
  /** write: попередній перегляд «що зміниться» (нічого не змінює). */
  preview?(ctx: ServiceContext, input: z.output<S>): Promise<unknown>;
  run(ctx: ServiceContext, input: z.output<S>): Promise<unknown>;
}

export type AnyFinanceCommand = FinanceCommand<z.ZodType>;
export type FinanceCommandRegistry = ReadonlyMap<string, AnyFinanceCommand>;

/** Опис команди для перевірки форми реєстру (чиста функція). */
export interface FinanceCommandShape {
  name: string;
  permission: Permission;
  risk: FinanceCommandRisk;
  requiresConfirmation: boolean;
  hasPreview: boolean;
  hasOperationId: boolean;
}

/** Правила реєстру: назва finance_*, дозвіл фінансів; зміна (write) — finance.manage, підтвердження, перегляд і operationId. */
export function assertFinanceCommandShape(c: FinanceCommandShape): void {
  if (!/^finance_[a-z0-9_]{1,40}$/.test(c.name)) throw new Error(`finance command: invalid name ${c.name}`);
  if (c.permission !== "finance.view" && c.permission !== "finance.manage") throw new Error(`finance command ${c.name}: permission must be finance.view or finance.manage`);
  if (c.risk === "write" && (!c.requiresConfirmation || !c.hasPreview || !c.hasOperationId)) {
    throw new Error(`finance command ${c.name}: write commands must require confirmation, provide a preview and an operationId`);
  }
  if (c.risk === "write" && c.permission !== "finance.manage") throw new Error(`finance command ${c.name}: write commands need finance.manage`);
}

/** Реєстрація команди (assertFinanceCommandShape) — лише в цьому модулі. */
function defineFinanceCommand<S extends z.ZodType>(c: FinanceCommand<S>): AnyFinanceCommand {
  assertFinanceCommandShape({ ...c, hasPreview: Boolean(c.preview), hasOperationId: Boolean(c.operationIdOf) });
  return c as unknown as AnyFinanceCommand;
}

// ---------------------------------------------------------------------------------------------------------------
// Спільні схеми
// ---------------------------------------------------------------------------------------------------------------

export const FINANCE_COMMAND_MAX_DAYS = 366;
const PRESETS = PERIOD_PRESETS.filter((p): p is Exclude<PeriodPreset, "custom"> => p !== "custom");
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((v) => parseIsoDate(v) !== null, "invalid date");

/** Період: шаблон («thisMonth», «last7» …) або {from, to} (дати Києва, ≤ 366 днів). */
export const financePeriodSchema = z
  .union([
    z.enum(PRESETS as [Exclude<PeriodPreset, "custom">, ...Array<Exclude<PeriodPreset, "custom">>]),
    z
      .object({ from: isoDate, to: isoDate })
      .strict()
      .refine((v) => v.from <= v.to, "from must not be after to")
      .refine((v) => v.from > v.to || rangeLength(v) <= FINANCE_COMMAND_MAX_DAYS, `at most ${FINANCE_COMMAND_MAX_DAYS} days`),
  ])
  .describe('Period: a template ("today", "yesterday", "last7", "last30", "thisMonth", "lastMonth", "thisYear", "lastYear") or {from, to} Kyiv dates, at most 366 days.');
export type FinancePeriodInput = z.output<typeof financePeriodSchema>;

const currencySchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{3}$/)
  .optional()
  .describe("Display currency (one of the owner's display currencies); default — the reporting currency.");

const orderNumberSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^#?[A-Za-z0-9-]+$/, "invalid order number")
  .transform((v) => (/^\d+$/.test(v) ? `#${v}` : v))
  .describe('Order number as the shop shows it, e.g. "#1850" (a bare "1850" is accepted).');

const TOP_LIMIT = 10;

/** Період входу → діапазон дат Києва (шаблон — відносно сьогодні за Києвом). */
export function resolveFinancePeriod(input: FinancePeriodInput, today: string): DateRange {
  return typeof input === "string" ? resolvePreset(input, today) : { from: input.from, to: input.to };
}

async function displayCurrency(ctx: ServiceContext, requested: string | undefined): Promise<string> {
  const { value: settings } = await getFinanceSettings(ctx);
  if (!requested) return settings.reportingCurrency;
  const display = [settings.reportingCurrency, ...settings.displayCurrencies];
  if (!display.includes(requested)) throw new DomainError("financeCommands.error.currency", 400, { currency: requested });
  return requested;
}

// ---------------------------------------------------------------------------------------------------------------
// Результати
// ---------------------------------------------------------------------------------------------------------------

export interface MissingCount {
  component: OrderComponent;
  orders: number;
}

export interface FinanceSummaryResult {
  kind: "finance_summary";
  period: DateRange;
  currency: string;
  profitLabel: ProfitLabel;
  turnover: string;
  refunds: string;
  netRevenue: string;
  /** «Факт» прибутку (null — «—»: є замовлення, жодне не остаточне). */
  profitFact: string | null;
  /** «≈ Прогноз» (окремо, ніколи не в факті). */
  profitForecast: string | null;
  coverage: { orders: number; final: number; preliminary: number; incomplete: number };
  missing: MissingCount[];
  unconverted: Array<{ currency: string; amount: string; entries: number }>;
  includesTestOrders: boolean;
  /** Закриті місяці, взяті з остаточних знімків. */
  snapshotMonths: string[];
  compare: { mode: "previous" | "lastYear"; period: DateRange; turnover: string; turnoverDeltaPct: string | null; profitFact: string | null } | null;
}

export interface FinanceOrderResult {
  kind: "finance_order";
  orderNumber: string;
  currency: string;
  state: string;
  profitState: ProfitState;
  recognizedOn: string | null;
  needsReview: boolean;
  /** Прибуток: fact / forecast (≈) / hidden (неповні дані) / not_applicable (не визнано). */
  profitKind: "fact" | "forecast" | "hidden" | "not_applicable";
  profit: string | null;
  margin: string | null;
  netRevenue: string | null;
  components: Array<{ component: OrderComponent; state: ComponentState; reason: ComponentReason | null }>;
  missing: Array<{ component: OrderComponent; reason: ComponentReason | null }>;
  unconverted: number;
  openDiscrepancies: number;
}

export interface FinanceTopRow {
  /** sku / ISO-код країни / КОД партнера (без імен). */
  key: string;
  label: string | null;
  orders: number;
  value: string | null;
  margin: string | null;
  state: "actual" | "partial" | "forecast" | "missing";
}

export interface FinanceTopResult {
  kind: "finance_top";
  dimension: "products" | "countries" | "partners";
  period: DateRange;
  currency: string;
  rows: FinanceTopRow[];
  /** Позиції / замовлення поза рейтингом (неповні, без курсу) — окремо, не 0. */
  excluded: number;
}

export interface FinanceShippingResult {
  kind: "finance_shipping";
  period: DateRange;
  currency: string;
  waybills: number;
  withActual: number;
  averageCost: string | null;
  totalCost: string;
  perOrderAverage: string | null;
  ordersWithoutWaybill: number;
  forecastVsActual: { count: number; delta: string; meanAbsDeltaPct: string | null; overThreshold: number };
  unallocated: string;
  openLossDiscrepancies: number;
  unconverted: number;
}

export interface FinancePartnersResult {
  kind: "finance_partners";
  period: DateRange;
  currency: string;
  partners: Array<{ code: string | null; orders: number; finalOrders: number; profitFact: string | null; margin: string | null; unconvertedOrders: number }>;
}

export interface FinanceAttentionResult {
  kind: "finance_attention";
  currency: string;
  discrepancies: number;
  criticalDiscrepancies: number;
  needsReview: number;
  payoutsPending: number;
  /** Повністю минулі відкриті місяці з даними, від старших (закриття — на сторінці «Місяці» після чек-листа). */
  openPastMonths: string[];
  unconverted: Array<{ currency: string; amount: string; entries: number }>;
  unknownCostUnits: number;
  lateEntries: number;
}

const str = (v: bigint | null | undefined) => (v === null || v === undefined ? null : fromMinor(v));

// ---------------------------------------------------------------------------------------------------------------
// Команди
// ---------------------------------------------------------------------------------------------------------------

const today = (ctx: ServiceContext) => businessDate(ctx.now());

const financeSummary = defineFinanceCommand({
  name: "finance_summary",
  description:
    "Profit and loss summary for a period in a display currency: turnover, refunds, net revenue, profit (actual and " +
    "forecast separately), coverage (orders with complete data), what is missing. Optional comparison with the previous " +
    "period or the same period last year. Amounts only — no customer data.",
  input: z
    .object({
      period: financePeriodSchema,
      currency: currencySchema,
      compare: z.enum(["none", "previous", "lastYear"]).default("none").describe("Comparison: none, previous period of the same length, same period last year."),
    })
    .strict(),
  permission: "finance.view",
  risk: "read",
  requiresConfirmation: false,
  async run(ctx, input): Promise<FinanceSummaryResult> {
    const currency = await displayCurrency(ctx, input.currency);
    const period = resolveFinancePeriod(input.period, today(ctx));
    const pnl = await loadPnlRange(ctx, { ...period, currency, granularity: "month" });
    const sum = summarizePart(pnl.total);
    const fig = pnlFigures(pnl.total, sum);
    const c = completenessOf(pnl.total, { staleRates: pnl.staleRates, profitLabel: pnl.profitLabel });
    let compare: FinanceSummaryResult["compare"] = null;
    if (input.compare !== "none") {
      const range = comparisonRange(period, input.compare);
      const base = await loadPnlRange(ctx, { ...range, currency, granularity: "month" });
      const bFig = pnlFigures(base.total);
      const baseComplete = base.total.coverage.incomplete === 0 && base.total.unconverted.length === 0;
      compare = { mode: input.compare, period: range, turnover: bFig.turnover, turnoverDeltaPct: deltaOf(fig.turnover, bFig.turnover, baseComplete).deltaPct, profitFact: bFig.profitFact };
    }
    return {
      kind: "finance_summary",
      period,
      currency: pnl.currency,
      profitLabel: pnl.profitLabel,
      turnover: fig.turnover,
      refunds: fig.refunds,
      netRevenue: fig.netRevenue,
      profitFact: fig.profitFact,
      profitForecast: fig.profitForecast,
      coverage: { orders: c.orders, final: c.final, preliminary: c.preliminary, incomplete: c.incomplete },
      missing: missingList(c).map((m) => ({ component: m.component, orders: m.count })),
      unconverted: c.unconverted,
      includesTestOrders: pnl.includesTestOrders,
      snapshotMonths: pnl.months.filter((m) => m.source === "snapshot").map((m) => m.month),
      compare,
    };
  },
});

async function findOrderId(db: Db, orderNumber: string): Promise<string> {
  const [row] = await db.select({ id: orders.id }).from(orders).where(eq(orders.orderNumber, orderNumber)).limit(1);
  if (!row) throw new DomainError("financeCommands.error.orderNotFound", 404, { order: orderNumber });
  return row.id;
}

const financeOrder = defineFinanceCommand({
  name: "finance_order",
  description:
    "Profit of one order: state, components (revenue, cost of goods, packaging, shipping, fees, partner, duties) with " +
    "their states, profit (actual, forecast or not available), margin. No customer data, no waybill numbers.",
  input: z.object({ orderNumber: orderNumberSchema, currency: currencySchema }).strict(),
  permission: "finance.view",
  risk: "read",
  requiresConfirmation: false,
  async run(ctx, input): Promise<FinanceOrderResult> {
    const currency = await displayCurrency(ctx, input.currency);
    const orderId = await findOrderId(ctx.db, input.orderNumber);
    const card = await loadOrderFinanceCard(ctx, orderId, { currency });
    if (!card) throw new DomainError("financeCommands.error.noFinance", 404, { order: input.orderNumber });
    return {
      kind: "finance_order",
      orderNumber: card.orderNumber,
      currency: card.currency,
      state: card.state,
      profitState: card.profitState,
      recognizedOn: card.recognizedOn,
      needsReview: card.needsReview,
      profitKind: card.profit.kind,
      profit: card.profit.value,
      margin: card.profit.margin,
      netRevenue: card.profit.netRevenue,
      components: card.components.filter((c) => c.required).map((c) => ({ component: c.component, state: c.state, reason: c.reason })),
      missing: card.profit.missing,
      unconverted: card.unconverted.reduce((a, u) => a + u.entries, 0),
      openDiscrepancies: card.discrepancies.filter((d) => d.status === "open").length,
    };
  },
});

const financeTop = defineFinanceCommand({
  name: "finance_top",
  description:
    "Top 10 for a period by gross profit (products, by SKU), by profit (countries, ISO codes) or by profit of attributed " +
    "orders (partners, by partner CODE only — never names). Incomplete items are counted separately.",
  input: z.object({ dimension: z.enum(["products", "countries", "partners"]), period: financePeriodSchema, currency: currencySchema }).strict(),
  permission: "finance.view",
  risk: "read",
  requiresConfirmation: false,
  async run(ctx, input): Promise<FinanceTopResult> {
    const currency = await displayCurrency(ctx, input.currency);
    const period = resolveFinancePeriod(input.period, today(ctx));
    if (input.dimension === "products") {
      const r = await loadProductRanking(ctx, { ...period, currency, top: TOP_LIMIT, withAllocation: false });
      return {
        kind: "finance_top",
        dimension: "products",
        period,
        currency: r.currency,
        excluded: r.hidden.length,
        rows: r.rows.map((p) => {
          const l = r.labels[p.key];
          return { key: l?.sku ?? p.key, label: [l?.productTitle, l?.variantTitle].filter(Boolean).join(" · ") || null, orders: p.orders, value: str(p.gross), margin: p.margin, state: p.complete ? "actual" : "partial" };
        }),
      };
    }
    if (input.dimension === "countries") {
      const r = await loadPeriodOrders(ctx, { ...period, currency });
      const sorted = [...r.countries].sort((a, b) => cmpBig(b.profitFact ?? b.profitForecast, a.profitFact ?? a.profitForecast));
      return {
        kind: "finance_top",
        dimension: "countries",
        period,
        currency: r.currency,
        excluded: r.countries.reduce((a, c) => a + c.unconvertedOrders, 0),
        rows: sorted.slice(0, TOP_LIMIT).map((c) => ({
          key: c.country,
          label: null,
          orders: c.orders,
          value: str(c.profitFact ?? c.profitForecast),
          margin: c.margin,
          state: c.profitFact === null ? (c.profitForecast === null ? "missing" : "forecast") : c.factOrders === c.orders ? "actual" : "partial",
        })),
      };
    }
    const partners = await loadPartnerSummary(ctx, { ...period, currency });
    return {
      kind: "finance_top",
      dimension: "partners",
      period,
      currency,
      excluded: partners.reduce((a, p) => a + p.unconvertedOrders, 0),
      rows: [...partners]
        .sort((a, b) => cmpBig(b.profitFact, a.profitFact))
        .slice(0, TOP_LIMIT)
        .map((p) => ({ key: p.code ?? "—", label: null, orders: p.orders, value: str(p.profitFact), margin: p.margin, state: p.profitFact === null ? "missing" : p.finalOrders === p.orders ? "actual" : "partial" })),
    };
  },
});

/** Порівняння сум для сортування (null — у кінці). */
function cmpBig(a: bigint | null, b: bigint | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return a < b ? -1 : 1;
}

const financeShipping = defineFinanceCommand({
  name: "finance_shipping",
  description:
    "Shipping costs for a period: waybills, waybills with an actual cost, average and total actual cost, forecast vs " +
    "actual (count, delta, mean absolute deviation, over threshold), unallocated invoice lines. No waybill numbers.",
  input: z.object({ period: financePeriodSchema, currency: currencySchema }).strict(),
  permission: "finance.view",
  risk: "read",
  requiresConfirmation: false,
  async run(ctx, input): Promise<FinanceShippingResult> {
    const currency = await displayCurrency(ctx, input.currency);
    const period = resolveFinancePeriod(input.period, today(ctx));
    const s = await loadShippingStatistics(ctx, { ...period, currency });
    return {
      kind: "finance_shipping",
      period,
      currency: s.stats.currency,
      waybills: s.stats.waybills,
      withActual: s.stats.withActual,
      averageCost: s.stats.averageCost,
      totalCost: s.stats.totalCost,
      perOrderAverage: s.perOrder.average,
      ordersWithoutWaybill: s.perOrder.withoutWaybill,
      forecastVsActual: {
        count: s.stats.forecastVsActual.count,
        delta: s.stats.forecastVsActual.delta,
        meanAbsDeltaPct: s.stats.forecastVsActual.meanAbsDeltaPct,
        overThreshold: s.stats.forecastVsActual.overThreshold,
      },
      unallocated: s.unallocated.amount,
      openLossDiscrepancies: s.openLossDiscrepancies,
      unconverted: s.unconverted,
    };
  },
});

const financePartners = defineFinanceCommand({
  name: "finance_partners",
  description: "Partners for a period by partner CODE (never names): attributed orders, final orders, actual profit of final orders, margin.",
  input: z.object({ period: financePeriodSchema, currency: currencySchema }).strict(),
  permission: "finance.view",
  risk: "read",
  requiresConfirmation: false,
  async run(ctx, input): Promise<FinancePartnersResult> {
    const currency = await displayCurrency(ctx, input.currency);
    const period = resolveFinancePeriod(input.period, today(ctx));
    const rows = await loadPartnerSummary(ctx, { ...period, currency });
    return {
      kind: "finance_partners",
      period,
      currency,
      partners: rows.map((p) => ({ code: p.code, orders: p.orders, finalOrders: p.finalOrders, profitFact: str(p.profitFact), margin: p.margin, unconvertedOrders: p.unconvertedOrders })),
    };
  },
});

const financeAttention = defineFinanceCommand({
  name: "finance_attention",
  description:
    "What needs the owner's attention in finance now: open discrepancies (critical), orders needing review, partner " +
    "payouts due, fully past months that are still open, entries without a rate, stock units without cost, late entries.",
  input: z.object({}).strict(),
  permission: "finance.view",
  risk: "read",
  requiresConfirmation: false,
  async run(ctx): Promise<FinanceAttentionResult> {
    const t = today(ctx);
    const range = resolvePreset("thisMonth", t);
    const d = await loadFinanceDashboard(ctx, { period: { preset: "thisMonth", range, granularity: "day", compare: "none", compareRange: null } });
    return {
      kind: "finance_attention",
      currency: d.currency,
      discrepancies: d.attention.discrepancies,
      criticalDiscrepancies: d.attention.criticalDiscrepancies,
      needsReview: d.attention.needsReview,
      payoutsPending: d.attention.payoutsPending,
      // Усі відкриті повністю минулі місяці з даними: і ті, що «можна закрити», і «не закрито — перевірте чек-лист».
      openPastMonths: [...d.attention.closableMonths, ...d.attention.unclosedMonths].filter((m) => m < monthStart(t)).sort(),
      unconverted: d.attention.unconverted,
      unknownCostUnits: d.attention.unknownCostUnits,
      lateEntries: d.attention.lateEntries,
    };
  },
});

export const FINANCE_COMMANDS: FinanceCommandRegistry = new Map(
  [financeSummary, financeOrder, financeTop, financeShipping, financePartners, financeAttention].map((c) => [c.name, c]),
);

export function isFinanceCommandName(value: unknown): value is FinanceCommandName {
  return typeof value === "string" && (FINANCE_COMMAND_NAMES as readonly string[]).includes(value);
}

/** Команди, доступні актору (меню бота): лише власник із finance.view (підроблений працівник — порожньо). */
export function financeCommandsFor(
  actor: Actor,
  locale: Locale = "uk",
): Array<{ name: string; label: string; description: string; permission: Permission; risk: FinanceCommandRisk; requiresConfirmation: boolean }> {
  const t = makeT(locale);
  return [...FINANCE_COMMANDS.values()]
    .filter((c) => canFinance(actor, c.permission === "finance.manage" ? "manage" : "view"))
    .map((c) => ({
      name: c.name,
      label: hasKey(`financeCommands.name.${c.name}`) ? t(`financeCommands.name.${c.name}`) : c.name,
      description: c.description,
      permission: c.permission,
      risk: c.risk,
      requiresConfirmation: c.requiresConfirmation,
    }));
}

// ---------------------------------------------------------------------------------------------------------------
// Виконавець
// ---------------------------------------------------------------------------------------------------------------

export type FinanceCommandRefusal = "unknown_command" | "forbidden" | "invalid_input";

export type FinanceCommandOutcome =
  | { status: "ok"; command: string; risk: FinanceCommandRisk; data: unknown }
  | { status: "confirmation_required"; command: string; risk: FinanceCommandRisk; input: unknown; preview: unknown }
  | { status: "refused"; command: string; reason: FinanceCommandRefusal; permission?: Permission; issues?: Array<{ path: string; message: string }> }
  | { status: "error"; command: string; risk: FinanceCommandRisk; code: string; params: Record<string, string | number> };

export interface RunFinanceCommandOptions {
  /** true — людина натиснула «Підтвердити» САМЕ для цієї команди з цими параметрами (лише для write). */
  confirmed?: boolean;
  /** Канал для журналу ("sidekick" — інструменти Sidekick командного шару, етап 7). */
  via?: "telegram" | "assistant" | "command" | "sidekick";
}

const zodIssues = (e: z.ZodError) => e.issues.slice(0, 20).map((i) => ({ path: i.path.join(".") || "_", message: i.message.slice(0, 200) }));

/** Новий operationId для команди-зміни (викликач генерує один раз на намір і повторює при підтвердженні). */
export function newFinanceOperationId(): string {
  return randomUUID();
}

/**
 * Виконує фінансову команду від імені ctx.actor. Порядок: доступ до фінансів (дозвіл finance.view І роль owner —
 * requireFinance; працівник і підроблений працівник із дозволом отримують ForbiddenError, як від кожного фінансового
 * сервісу: бот показує financeCommands.refused.forbidden, асистент відмовляє ще раніше — isToolAllowedFor) → команда
 * існує → рівень команди (manage) → схема → для write: без confirmed — перегляд (нічого не змінено); з confirmed —
 * виконання в транзакції під FIOP-блокуванням operationId (одна операція на uuid) → виконання. КОЖЕН виклик власника
 * аудитується без сум (`finance.command_executed` / `_refused` / `_failed` / `_previewed` {command, via}).
 */
export async function runFinanceCommand(
  ctx: ServiceContext,
  name: string,
  rawInput: unknown,
  opts: RunFinanceCommandOptions = {},
  registry: FinanceCommandRegistry = FINANCE_COMMANDS,
): Promise<FinanceCommandOutcome> {
  requireFinance(ctx, "view");
  const via = opts.via ?? "command";
  const command = registry.get(name);
  const audit = (action: string, details: Record<string, unknown>) =>
    writeAudit(ctx.db, ctx.actor, action, { type: "finance_command" }, { command: command?.name ?? String(name).slice(0, 64), via, ...details });
  if (!command) {
    await audit("finance.command_refused", { reason: "unknown_command" });
    return { status: "refused", command: String(name).slice(0, 64), reason: "unknown_command" };
  }
  const level = command.permission === "finance.manage" ? "manage" : "view";
  if (!canFinance(ctx.actor, level)) {
    await audit("finance.command_refused", { reason: "forbidden", permission: FINANCE_PERMISSION[level] });
    return { status: "refused", command: command.name, reason: "forbidden", permission: FINANCE_PERMISSION[level] };
  }
  const parsed = command.input.safeParse(rawInput);
  if (!parsed.success) {
    await audit("finance.command_refused", { reason: "invalid_input" });
    return { status: "refused", command: command.name, reason: "invalid_input", issues: zodIssues(parsed.error) };
  }
  const input = parsed.data;
  try {
    if (command.risk === "write") {
      if (opts.confirmed !== true) {
        const preview = await command.preview!(ctx, input);
        await audit("finance.command_previewed", {});
        return { status: "confirmation_required", command: command.name, risk: command.risk, input, preview };
      }
      const operationId = command.operationIdOf!(input);
      const data = await ctx.db.transaction(async (tx) => {
        await lockFinanceOperation(tx, `command|${operationId}`);
        return command.run({ ...ctx, db: tx as unknown as Db }, input);
      });
      await audit("finance.command_executed", { operation: true });
      return { status: "ok", command: command.name, risk: command.risk, data };
    }
    const data = await command.run(ctx, input);
    await audit("finance.command_executed", {});
    return { status: "ok", command: command.name, risk: command.risk, data };
  } catch (e) {
    if (e instanceof ForbiddenError) {
      await audit("finance.command_refused", { reason: "forbidden", permission: e.permission });
      return { status: "refused", command: command.name, reason: "forbidden", permission: e.permission };
    }
    if (e instanceof DomainError) {
      await audit("finance.command_failed", { code: e.code });
      return { status: "error", command: command.name, risk: command.risk, code: e.code, params: e.params };
    }
    throw e;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Текст для бота (uk/en)
// ---------------------------------------------------------------------------------------------------------------

/** Період «01–27.11.2026» (uk) / «11/01–11/27/2026» (en) — коротко. */
export function periodText(range: DateRange, locale: Locale): string {
  const from = formatIsoDate(range.from, locale);
  const to = formatIsoDate(range.to, locale);
  if (range.from === range.to) return from;
  return `${from} – ${to}`;
}

/** Сума у валюті або «—» (відсутнє / пошкоджене значення — ніколи не «0»). */
export function moneyOrDash(amount: string | null | undefined, currency: string, locale: Locale): string {
  return amount && /^-?\d+(\.\d+)?$/.test(amount) ? formatMoney(amount, currency, locale) : "—";
}

/** «▲ 12,0 %» / «▼ 3,1 %» / «—». */
function deltaPctText(pct: string | null, locale: Locale): string {
  if (!pct) return "—";
  const neg = pct.startsWith("-");
  return `${neg ? "▼" : "▲"} ${formatPercent(neg ? pct.slice(1) : pct, locale)}`;
}

function missingText(missing: readonly MissingCount[], t: ReturnType<typeof makeT>, locale: Locale): string {
  return missing.map((m) => t("financeCommands.missingItem", { component: t(financeLabelKeys.component(m.component)), n: formatNumber(m.orders, locale) })).join(", ");
}

/**
 * Короткий текст результату для бота (uk/en): суми — formatMoney, відсутнє — «—», неповне — «неповні дані: …», назва
 * прибутку — за §2.7, прогноз — «≈» окремо від факту. Без даних покупців, імен партнерів і номерів накладних.
 */
export function formatFinanceCommandOutcome(outcome: FinanceCommandOutcome, locale: Locale = "uk"): string {
  const t = makeT(locale);
  const n = (v: number) => formatNumber(v, locale);
  if (outcome.status === "refused") {
    if (outcome.reason === "forbidden") return t("financeCommands.refused.forbidden");
    if (outcome.reason === "invalid_input") return t("financeCommands.refused.invalidInput");
    return t("financeCommands.refused.unknownCommand");
  }
  if (outcome.status === "error") {
    return t("financeCommands.error", { message: hasKey(outcome.code) ? t(outcome.code, outcome.params) : t("error.generic") });
  }
  if (outcome.status === "confirmation_required") return t("financeCommands.confirm");
  const data = outcome.data as { kind?: string } | null;
  switch (data?.kind) {
    case "finance_summary": {
      const d = data as FinanceSummaryResult;
      const m = (v: string | null) => moneyOrDash(v, d.currency, locale);
      const lines = [t("financeCommands.summary.title", { period: periodText(d.period, locale), currency: d.currency })];
      lines.push(
        d.compare
          ? t("financeCommands.summary.turnoverCompare", { amount: m(d.turnover), delta: deltaPctText(d.compare.turnoverDeltaPct, locale), base: periodText(d.compare.period, locale) })
          : t("financeCommands.summary.turnover", { amount: m(d.turnover) }),
      );
      lines.push(t("financeCommands.summary.refunds", { amount: m(d.refunds) }));
      lines.push(t("financeCommands.summary.netRevenue", { amount: m(d.netRevenue) }));
      lines.push(
        t("financeCommands.summary.profitFact", {
          label: t(financeLabelKeys.profitLabel(d.profitLabel)),
          amount: m(d.profitFact),
          final: n(d.coverage.final),
          orders: n(d.coverage.orders),
        }),
      );
      lines.push(t("financeCommands.summary.profitForecast", { amount: m(d.profitForecast) }));
      if (d.coverage.incomplete > 0 || d.missing.length > 0) {
        lines.push(t("financeCommands.incomplete", { items: d.missing.length ? missingText(d.missing, t, locale) : t("financeCommands.incompleteOrders", { n: n(d.coverage.incomplete) }) }));
      }
      if (d.unconverted.length > 0) {
        lines.push(t("financeCommands.unconverted", { items: d.unconverted.map((u) => `${formatMoney(u.amount, u.currency, locale)} (${n(u.entries)})`).join(", ") }));
      }
      if (d.profitLabel !== "net_profit") lines.push(t(financeLabelKeys.notice("netProfitHint")));
      if (d.includesTestOrders) lines.push(t(financeLabelKeys.notice("testOrdersIncluded")));
      return lines.join("\n");
    }
    case "finance_order": {
      const d = data as FinanceOrderResult;
      const m = (v: string | null) => moneyOrDash(v, d.currency, locale);
      const lines = [t("financeCommands.order.title", { order: d.orderNumber, state: t(financeLabelKeys.profitState(d.profitState)) })];
      if (d.recognizedOn) lines.push(t("financeCommands.order.recognized", { date: formatIsoDate(d.recognizedOn, locale) }));
      lines.push(t("financeCommands.order.netRevenue", { amount: m(d.netRevenue) }));
      if (d.profitKind === "fact") lines.push(t("financeCommands.order.profitFact", { amount: m(d.profit), margin: formatPercent(d.margin, locale) }));
      else if (d.profitKind === "forecast") lines.push(t("financeCommands.order.profitForecast", { amount: m(d.profit), margin: formatPercent(d.margin, locale) }));
      else if (d.profitKind === "hidden") lines.push(t("financeCommands.order.profitHidden"));
      else lines.push(t("financeCommands.order.notRecognized"));
      lines.push(
        d.components.map((c) => `${t(financeLabelKeys.component(c.component))}: ${t(financeLabelKeys.state(c.state))}`).join(" · "),
      );
      if (d.missing.length) lines.push(t("financeCommands.incomplete", { items: d.missing.map((x) => t(financeLabelKeys.component(x.component))).join(", ") }));
      if (d.unconverted > 0) lines.push(t("financeCommands.order.unconverted", { n: n(d.unconverted) }));
      if (d.needsReview) lines.push(t("financeCommands.order.needsReview"));
      if (d.openDiscrepancies > 0) lines.push(t("financeCommands.order.discrepancies", { n: n(d.openDiscrepancies) }));
      return lines.join("\n");
    }
    case "finance_top": {
      const d = data as FinanceTopResult;
      const lines = [t(`financeCommands.top.title.${d.dimension}`, { period: periodText(d.period, locale), currency: d.currency })];
      if (d.rows.length === 0) lines.push(t("financeCommands.noData"));
      d.rows.forEach((r, i) => {
        const label = d.dimension === "countries" ? `${countryName(r.key, locale)} (${r.key})` : d.dimension === "products" ? [r.label, r.key].filter(Boolean).join(" · ") : r.key;
        const value = r.state === "forecast" ? `≈ ${moneyOrDash(r.value, d.currency, locale)}` : moneyOrDash(r.value, d.currency, locale);
        lines.push(t("financeCommands.top.row", { i: i + 1, label, value, margin: formatPercent(r.margin, locale), orders: n(r.orders) }) + (r.state === "partial" ? ` · ${t("financeCommands.partial")}` : ""));
      });
      if (d.excluded > 0) lines.push(t("financeCommands.top.excluded", { n: n(d.excluded) }));
      return lines.join("\n");
    }
    case "finance_shipping": {
      const d = data as FinanceShippingResult;
      const m = (v: string | null) => moneyOrDash(v, d.currency, locale);
      const lines = [
        t("financeCommands.shipping.title", { period: periodText(d.period, locale), currency: d.currency }),
        t("financeCommands.shipping.waybills", { n: n(d.waybills), actual: n(d.withActual) }),
        t("financeCommands.shipping.average", { amount: m(d.averageCost), total: d.withActual > 0 ? m(d.totalCost) : "—" }),
        t("financeCommands.shipping.forecastVsActual", { n: n(d.forecastVsActual.count), delta: d.forecastVsActual.count > 0 ? m(d.forecastVsActual.delta) : "—", pct: formatPercent(d.forecastVsActual.meanAbsDeltaPct, locale), over: n(d.forecastVsActual.overThreshold) }),
      ];
      if (d.ordersWithoutWaybill > 0) lines.push(t("financeCommands.shipping.withoutWaybill", { n: n(d.ordersWithoutWaybill) }));
      if (d.unallocated !== "0.00") lines.push(t("financeCommands.shipping.unallocated", { amount: m(d.unallocated) }));
      if (d.unconverted > 0) lines.push(t("financeCommands.shipping.unconverted", { n: n(d.unconverted) }));
      return lines.join("\n");
    }
    case "finance_partners": {
      const d = data as FinancePartnersResult;
      const lines = [t("financeCommands.partners.title", { period: periodText(d.period, locale), currency: d.currency })];
      if (d.partners.length === 0) lines.push(t("financeCommands.noData"));
      for (const p of d.partners) {
        lines.push(
          t("financeCommands.partners.row", {
            code: p.code ?? "—",
            orders: n(p.orders),
            final: n(p.finalOrders),
            profit: moneyOrDash(p.profitFact, d.currency, locale),
            margin: formatPercent(p.margin, locale),
          }),
        );
      }
      return lines.join("\n");
    }
    case "finance_attention": {
      const d = data as FinanceAttentionResult;
      const lines = [t("financeCommands.attention.title")];
      const items: string[] = [];
      if (d.discrepancies > 0) items.push(t("financeCommands.attention.discrepancies", { n: n(d.discrepancies), critical: n(d.criticalDiscrepancies) }));
      if (d.needsReview > 0) items.push(t("financeCommands.attention.needsReview", { n: n(d.needsReview) }));
      if (d.payoutsPending > 0) items.push(t("financeCommands.attention.payouts", { n: n(d.payoutsPending) }));
      if (d.openPastMonths.length > 0) items.push(t("financeCommands.attention.openMonths", { months: d.openPastMonths.map((x) => formatIsoDate(x, locale).slice(3)).join(", ") }));
      if (d.unconverted.length > 0) items.push(t("financeCommands.attention.unconverted", { n: n(d.unconverted.reduce((a, u) => a + u.entries, 0)) }));
      if (d.unknownCostUnits > 0) items.push(t("financeCommands.attention.unknownCost", { n: n(d.unknownCostUnits) }));
      if (d.lateEntries > 0) items.push(t("financeCommands.attention.late", { n: n(d.lateEntries) }));
      lines.push(...(items.length ? items.map((x) => `• ${x}`) : [t("financeCommands.attention.none")]));
      return lines.join("\n");
    }
    default:
      return t("financeCommands.done");
  }
}

