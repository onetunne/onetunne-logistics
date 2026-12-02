/**
 * Етап 6, WP4: стани складників замовлення й прогнози (docs/stage6-design.md §2.6, §4, §6.5, §7.1, §8.1, §10.3) —
 * ЧИСТІ функції. Вхід — зведення фактів (sync.server.ts), вихід — значення складника (core/states.ts
 * ComponentValue без `actual`: його рахує sync.server з діючих записів) і рядки прогнозу (order_finance_forecasts, зі
 * знаком впливу на прибуток: витрата «−»).
 *
 * Правила (МАЄ): відсутнє НІКОЛИ не стає 0 (F4); факт замінює прогноз складника, ніколи не додається (§4); прогноз
 * рахується в «≈ Прогноз» лише коли складник не фактичний і `hasForecast` (isForecastCounted). Рядок прогнозу складника,
 * що покритий сумою періоду (`allocated` — факт; `awaiting_reallocation` — I16: прогноз НЕ рахується), лишається в
 * таблиці як вага розподілу (§10.3: «пропорційно їхнім прогнозам»), але `hasForecast = false` / стан фактичний.
 * Комісії (огляд CI2) — за частинами (шлюз × вид, fee-coverage.ts): вага суми комісій — прогноз правила її частини, не
 * рядок складника; рядок «Комісії» — лише прогноз частин без джерела (довідково — покритих).
 * `not_applicable` — лише за §2.6: платник Recipient (оцінка відправлення) — поки накладна отримувача не має рахунку
 * (S5c K1, R4-13: проведений рядок рахунку — витрата магазину, складник не «не застосовується»), позначки власника
 * «Платить отримувач» / «Без витрат на доставку», жодна позиція не потребує доставки; упаковка «обліковано загальною
 * сумою».
 */
import type { ComponentReason, ComponentState, FinanceBasis, OrderComponent, OrderFinanceState, ShippingForecastBasis } from "~/domain/finance";
import { fromMinor, toMinorForCurrency } from "~/lib/decimal";
import { isSettled, type ComponentValue } from "~/modules/finance/core/states";
import { FEE_KINDS, type FeeGroupParts } from "./fee-coverage";

export interface Money {
  amount: string;
  currency: string;
}

/** Рядок прогнозу (зі знаком впливу на прибуток). */
export interface ForecastRow {
  component: OrderComponent;
  amount: string;
  currency: string;
  basis: FinanceBasis;
}

export type ComponentDraft = Omit<ComponentValue, "actual">;

export interface ComponentResult {
  value: ComponentDraft;
  forecasts: ForecastRow[];
}

const draft = (state: ComponentState, extra: Partial<ComponentDraft> = {}): ComponentDraft => ({
  state,
  reason: null,
  basis: null,
  hasForecast: false,
  required: true,
  ...extra,
});

const NOT_COUNTED = (reason: ComponentReason | null = null): ComponentDraft => draft("not_applicable", { reason, required: false });

/** Сума рядків за валютою (детермінований порядок валют). */
export function sumByCurrency(rows: readonly Money[]): Money[] {
  const by = new Map<string, bigint>();
  for (const r of rows) by.set(r.currency, (by.get(r.currency) ?? 0n) + toMinorForCurrency(r.amount, r.currency));
  return [...by.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([currency, minor]) => ({ currency, amount: fromMinor(minor) }));
}

function rowsOf(component: OrderComponent, rows: readonly Money[], basis: FinanceBasis, sign: 1 | -1): ForecastRow[] {
  return sumByCurrency(rows).map((r) => ({
    component,
    currency: r.currency,
    basis,
    amount: fromMinor(BigInt(sign) * toMinorForCurrency(r.amount, r.currency)),
  }));
}

const counted = (s: OrderFinanceState) => s === "recognized" || s === "open";

/**
 * Відкрите замовлення з ручною витратою: WP6 до визнання нічого не проводить (§3.3 — факти до визнання «чекають і
 * проводяться під час визнання»), тож це НЕ «Факт»: відома сума — прогноз з основою `manual` (рядок — сума витрати);
 * суми, що проводяться, немає — «немає даних».
 */
function pendingManualForecast(component: OrderComponent, amounts: readonly Money[] | undefined, missingReason: ComponentReason, extra: readonly ForecastRow[] = []): ComponentResult {
  if (!amounts || amounts.length === 0) return { value: draft("missing", { reason: missingReason }), forecasts: [] };
  return { value: draft("forecast", { basis: "manual", hasForecast: true }), forecasts: [...extra, ...rowsOf(component, amounts, "manual", -1)] };
}

/**
 * Відкрите замовлення, покрите часткою суми періоду: частка проводиться лише при визнанні (WP6), тож складник — не
 * «Факт», а прогноз з основою `allocated`; рядки прогнозу лишаються вагами розподілу (§10.3), у «≈ Прогноз» не входять.
 */
const pendingAllocation = (forecasts: ForecastRow[]): ComponentResult => ({ value: draft("forecast", { basis: "allocated" }), forecasts });

/**
 * Частка суми періоду, що застаріла (WP6 `stale_share`; другий огляд CI2): частка поточної версії ще проведена (визнане;
 * відкрите — буде проведена при визнанні) поряд із фактом іншого джерела, через який замовлення вже не кандидат
 * (ручна витрата, зіставлений рядок рахунку, оцінка упаковки) — або замовлення вже не входить у вимір суми. Частка й факт
 * НІКОЛИ не стають обидва «Фактом» (§4), а прогноз не рахується поряд із часткою (I16): складник обліковуваного замовлення
 * — missing `awaiting_reallocation` без прогнозу, що рахується (замовлення не `final`, пункт чек-листа «замовлення не
 * остаточні» блокує закриття), незалежно від того, що показав би факт. Рядки прогнозу (якщо є) лишаються довідковими.
 * Знімає стан лише перерахунок розподілу (завдання WP6 / «Перерахувати розподіл»). Комісії мають те саме правило в
 * feesComponent (`staleShare` → `anyAwaiting`).
 */
function staleShareOverride(state: OrderFinanceState, stale: boolean | undefined, r: ComponentResult): ComponentResult {
  if (!stale || !counted(state)) return r;
  return { value: draft("missing", { reason: "awaiting_reallocation" }), forecasts: r.forecasts };
}

// ---------------------------------------------------------------------------------------------------------------
// Виручка (§4: продажі угод; «Оцінка» за orders.subtotal; підтверджені власником суми)
// ---------------------------------------------------------------------------------------------------------------

export interface RevenueInput {
  state: OrderFinanceState;
  /** Угоди Shopify прочитано повністю (snapshot.status.sales = complete; демо-факти — так само). */
  salesComplete: boolean;
  salesSource: "shopify" | "demo" | null;
  unsupportedCurrency: boolean;
  /** Підтверджені власником суми діють (лише без повних угод). */
  confirmed: Money[] | null;
  /** Замовлення недоступне для читання Shopify (без фактів). */
  unreadable: boolean;
  /** Відкрита підтверджена розбіжність звірки (RC3/RC5, змінений продаж). */
  reconciliationPartial: boolean;
  /** «Оцінка» за orders.subtotal (null — немає: subtotal 0 при total ≠ 0, F4). */
  estimate: Money | null;
  /** Відкрите замовлення: Σ чистих продажів угод (прогноз до визнання). */
  openSales: Money[];
}

export function revenueComponent(i: RevenueInput): ComponentResult {
  if (!counted(i.state)) return { value: NOT_COUNTED(), forecasts: [] };
  const sourceBasis: FinanceBasis = i.salesSource === "demo" ? "demo" : "shopify";
  if (i.salesComplete && !i.unsupportedCurrency) {
    if (i.state === "open") {
      const rows = rowsOf("revenue", i.openSales, sourceBasis, 1);
      return { value: rows.length ? draft("forecast", { basis: sourceBasis, hasForecast: true }) : draft("missing", { reason: "awaiting_shopify" }), forecasts: rows };
    }
    if (i.reconciliationPartial) return { value: draft("partial", { reason: "reconciliation_mismatch", basis: sourceBasis }), forecasts: [] };
    return { value: draft("actual", { basis: sourceBasis }), forecasts: [] };
  }
  if (i.confirmed) {
    if (i.state === "open") {
      const rows = rowsOf("revenue", i.confirmed, "owner_confirmed", 1);
      return { value: draft("forecast", { basis: "owner_confirmed", hasForecast: rows.length > 0 }), forecasts: rows };
    }
    return { value: draft("actual", { basis: "owner_confirmed" }), forecasts: [] };
  }
  // «Оцінка» — окремим рядком, НІКОЛИ не факт; без підтвердження власника замовлення incomplete (hasForecast = false).
  const reason: ComponentReason = i.unreadable ? "order_unreadable" : "awaiting_shopify";
  const forecasts = i.estimate ? rowsOf("revenue", [i.estimate], "order_snapshot", 1) : [];
  return { value: draft("missing", { reason, basis: i.estimate ? "order_snapshot" : null }), forecasts };
}

// ---------------------------------------------------------------------------------------------------------------
// Собівартість (§6.5)
// ---------------------------------------------------------------------------------------------------------------

export interface CogsLineInput {
  /** Одиниць, що мають бути оцінені (передано при визнанні; відкрите — до відвантаження). */
  required: number;
  /** Оцінено зі складу (відомі + завершені) або ручною собівартістю (stdcogs). */
  valued: number;
  /** З них — ручною собівартістю власника (stdcogs). */
  fromStandard: number;
  /** Прогноз одиниці для неоцінених (null — немає). */
  unitForecast: { unitCost: string; currency: string; basis: FinanceBasis } | null;
}

export function cogsComponent(state: OrderFinanceState, lines: readonly CogsLineInput[]): ComponentResult {
  if (!counted(state)) return { value: NOT_COUNTED(), forecasts: [] };
  const relevant = lines.filter((l) => l.required > 0);
  if (relevant.length === 0) return { value: draft("not_applicable", { reason: "no_product_lines", required: false }), forecasts: [] };
  let valued = 0;
  let fromStandard = 0;
  let allForecast = true;
  let basis: FinanceBasis | null = null;
  const rows: Money[] = [];
  for (const l of relevant) {
    const v = Math.min(l.valued, l.required);
    valued += v;
    fromStandard += Math.min(l.fromStandard, l.required);
    const missing = l.required - v;
    if (missing <= 0) continue;
    if (!l.unitForecast) {
      allForecast = false;
      continue;
    }
    basis ??= l.unitForecast.basis;
    rows.push({ currency: l.unitForecast.currency, amount: fromMinor(toMinorForCurrency(l.unitForecast.unitCost, l.unitForecast.currency) * BigInt(missing)) });
  }
  const required = relevant.reduce((s, l) => s + l.required, 0);
  if (valued >= required) return { value: draft("actual", { basis: fromStandard > 0 ? "owner_standard" : "valuation" }), forecasts: [] };
  const forecasts = allForecast ? rowsOf("cogs", rows, basis ?? "pool_average", -1) : [];
  const has = allForecast && forecasts.length > 0;
  if (state === "open") return { value: has ? draft("forecast", { basis, hasForecast: true }) : draft("missing", { reason: "no_cost" }), forecasts };
  return { value: draft(valued > 0 ? "partial" : "missing", { reason: "no_cost", hasForecast: has, basis: has ? basis : null }), forecasts };
}

// ---------------------------------------------------------------------------------------------------------------
// Упаковка (§2.6, §4)
// ---------------------------------------------------------------------------------------------------------------

export interface PackagingInput {
  state: OrderFinanceState;
  /** Є оцінені рухи material_consume замовлення (факт складу). */
  hasValuedFacts: boolean;
  /** Одиниць матеріалів без вартості в рухах замовлення. */
  unvaluedUnits: number;
  /** Прогноз для неоцінених одиниць (null — немає). */
  unvaluedForecast: Money[] | null;
  /** Ручна витрата упаковки із замовленням. */
  manual: boolean;
  covering: "allocated" | "awaiting_reallocation" | null;
  /**
   * Частка поточної версії суми періоду упаковки, що ЗАСТАРІЛА (WP6 `stale_share`: замовлення вже не кандидат — з'явилася
   * оцінка `material_consume`, ручна витрата упаковки; замовлення виключено): частка ще проведена (визнане) поряд із новим
   * фактом, тож складник «очікує перерахунку» ПЕРШИМ — до гілок факту (§4 «факт замінює, ніколи не додається», §10.3).
   */
  staleShare?: boolean;
  /** Місяць підтверджено «Упаковку цих замовлень обліковано загальною сумою» або позначка власника на замовленні. */
  accountedInTotal: boolean;
  /** Прогноз за шаблоном комплектації (null — немає даних). */
  kitForecast: Money[] | null;
  /**
   * Відкрите замовлення: відома вартість оцінених рухів material_consume (додатна; §3.3 — факти до визнання «чекають і
   * проводяться під час визнання», тож до визнання це прогноз, а не факт).
   */
  pendingValued?: Money[];
  /** Відкрите замовлення: Σ ручних витрат упаковки із замовленням (додатна — витрата). */
  pendingManual?: Money[];
}

export function packagingComponent(i: PackagingInput): ComponentResult {
  return staleShareOverride(i.state, i.staleShare, packagingComponentRaw(i));
}

function packagingComponentRaw(i: PackagingInput): ComponentResult {
  if (!counted(i.state)) return { value: NOT_COUNTED(), forecasts: [] };
  const kitRows = () => (i.kitForecast ? rowsOf("packaging", i.kitForecast, "kit_plan", -1) : []);
  // Відкрите замовлення: оцінені рухи, ручна витрата й частка суми періоду ще не проведені (проводяться при визнанні,
  // §3.3) — «Факт» лише з записами, до визнання це прогноз відомої суми.
  if (i.state === "open") {
    if (i.hasValuedFacts) {
      if (i.unvaluedUnits > 0 && !i.unvaluedForecast && !i.manual) return { value: draft("missing", { reason: "no_cost" }), forecasts: [] };
      const known = [...(i.pendingValued ?? []), ...(i.unvaluedUnits > 0 ? (i.unvaluedForecast ?? []) : []), ...(i.manual ? (i.pendingManual ?? []) : [])];
      const rows = rowsOf("packaging", known, "valuation", -1);
      return rows.length > 0 ? { value: draft("forecast", { basis: "valuation", hasForecast: true }), forecasts: rows } : { value: draft("missing", { reason: "no_cost" }), forecasts: [] };
    }
    if (i.manual) return pendingManualForecast("packaging", i.pendingManual, "no_cost");
    if (i.covering === "allocated") return pendingAllocation(kitRows());
  }
  if (i.hasValuedFacts && i.unvaluedUnits === 0) return { value: draft("actual", { basis: "valuation" }), forecasts: [] };
  if (i.manual) return { value: draft("actual", { basis: "manual" }), forecasts: [] };
  if (i.covering === "allocated") return { value: draft("actual", { basis: "allocated" }), forecasts: kitRows() };
  if (i.unvaluedUnits > 0) {
    const forecasts = i.unvaluedForecast ? rowsOf("packaging", i.unvaluedForecast, "catalogue", -1) : [];
    const has = forecasts.length > 0;
    return { value: draft(i.hasValuedFacts ? "partial" : "missing", { reason: "no_cost", hasForecast: has, basis: has ? "catalogue" : null }), forecasts };
  }
  const kit = kitRows();
  if (i.covering === "awaiting_reallocation") return { value: draft("missing", { reason: "awaiting_reallocation" }), forecasts: kit };
  if (i.accountedInTotal && i.state === "recognized") return { value: draft("not_applicable", { reason: "packaging_accounted_in_total" }), forecasts: [] };
  if (kit.length > 0) return { value: draft("forecast", { basis: "kit_plan", hasForecast: true }), forecasts: kit };
  return { value: draft("missing", { reason: "no_cost" }), forecasts: [] };
}

// ---------------------------------------------------------------------------------------------------------------
// Доставка (§2.6, §7.1)
// ---------------------------------------------------------------------------------------------------------------

export interface WaybillForecastInput {
  key: string;
  /** Перевізник накладної (вимір суми періоду доставки); null — невідомий (зовнішній номер без перевізника). */
  carrierCode?: string | null;
  /**
   * Вартість доставки накладної відома з рахунку — спільний предикат WP4 / WP6 (waybill-coverage.ts
   * `isWaybillCostFact`: зіставлений рядок нарахування доставки діючого документа, що проводить, сума > 0).
   */
  hasActual: boolean;
  /** Платник Recipient у розрахунку перевізника. */
  payerRecipient: boolean;
  /** Заморожений (визнане) / поточний (відкрите) прогноз. */
  forecast: { basis: ShippingForecastBasis; amount: string | null; currency: string | null } | null;
  /**
   * Відкрите замовлення: Σ діючих рядків рахунку вартості накладної (додатна вартість) — до визнання записів немає
   * (§3.3), тож це прогноз з основою `invoice`, а не факт.
   */
  invoiced?: Money[];
  /**
   * Покриття НЕОПЛАЧЕНОЇ накладної сумою періоду її перевізника (WP6 coveringStatusForOrder за `carrierCode`, правило 3
   * §10.3): `allocated` — частка поточної версії покриває її (прогноз накладної НЕ рахується в «≈ Прогноз»; визнане —
   * факт частки), `awaiting_reallocation` — сума покриває, розподіл ще не перераховано (I16), null — не покрито (прогноз
   * накладної). undefined — як `ShippingInput.covering` (одна сума на всі неоплачені накладні; чисті тести).
   */
  covering?: "allocated" | "awaiting_reallocation" | null;
}

export interface ShippingInput {
  state: OrderFinanceState;
  /** Хоч одна позиція потребує доставки (requires_shipping ≠ false). */
  needsShipping: boolean;
  override: "recipient_pays" | "no_shipping_cost" | null;
  /** Ручна вартість доставки власника із замовленням. */
  manual: boolean;
  /**
   * Покриття за замовчуванням для неоплачених накладних без власного `covering` (і для замовлення без накладної).
   * syncOrderFinance передає покриття ПО НАКЛАДНІЙ (за перевізником) і тут — null.
   */
  covering: "allocated" | "awaiting_reallocation" | null;
  /**
   * Частка поточної версії суми перевізника, що ЗАСТАРІЛА (WP6 `stale_share`: зіставлений рядок рахунку, ручна вартість
   * доставки, інший перевізник, замовлення виключено) — «очікує перерахунку» ПЕРШИМ, до гілок факту (як упаковка).
   */
  staleShare?: boolean;
  /** Накладні замовлення (діючі відправлення застосунку й зовнішні номери). */
  waybills: readonly WaybillForecastInput[];
  /** Прогноз замовлення без накладної (рядок `order`). */
  orderForecast: { basis: ShippingForecastBasis; amount: string | null; currency: string | null } | null;
  /** Відкрите замовлення: Σ ручних витрат доставки із замовленням (додатна — витрата). */
  pendingManual?: Money[];
}

const hasAmount = (f: WaybillForecastInput["forecast"]): f is { basis: Exclude<ShippingForecastBasis, "none">; amount: string; currency: string } =>
  Boolean(f && f.basis !== "none" && f.amount !== null && f.currency !== null);

export function shippingComponent(i: ShippingInput): ComponentResult {
  return staleShareOverride(i.state, i.staleShare, shippingComponentRaw(i));
}

const amountOf = (w: WaybillForecastInput): Money => ({ amount: w.forecast!.amount!, currency: w.forecast!.currency! });

/**
 * Накладна — витрата МАГАЗИНУ: платник не Recipient, АБО накладній зіставлено рядок рахунку, що проводить (`hasActual`).
 * Платник Recipient з оцінки перевізника — лише очікування (§7.1); рахунок перевізника на накладну отримувача WP4
 * проводить (гроші вже в журналі), тож складник «Доставка» не може бути «не застосовується» (S5c K1, огляд R4-13): така
 * накладна — фактична (`actual` / `partial` за правилом накладних магазину). Без рахунку накладна отримувача, як і
 * раніше (S5 R4-13), не рахується: ні прогнозу, ні «частково».
 */
const shopCost = (w: WaybillForecastInput): boolean => !w.payerRecipient || w.hasActual;
const weightsOf = (list: readonly WaybillForecastInput[]): Money[] => list.filter((w) => hasAmount(w.forecast)).map(amountOf);

/** Довідкові рядки прогнозу накладних (основа — першої накладної з сумою). */
function waybillForecastRows(list: readonly WaybillForecastInput[]): ForecastRow[] {
  const basis = list.find((w) => hasAmount(w.forecast))?.forecast?.basis;
  return rowsOf("shipping_cost", weightsOf(list), !basis || basis === "none" ? "owner_table" : (basis as FinanceBasis), -1);
}

/** Замовлення без накладної (рядок прогнозу `order`). Сума перевізника такого замовлення не покриває (немає накладної). */
function noWaybillShipping(i: ShippingInput): ComponentResult {
  const f = i.orderForecast;
  const has = hasAmount(f);
  if (i.covering === "allocated") {
    const forecasts = has ? rowsOf("shipping_cost", [{ amount: f!.amount!, currency: f!.currency! }], f!.basis as FinanceBasis, -1) : [];
    return i.state === "open" ? pendingAllocation(forecasts) : { value: draft("actual", { basis: "allocated" }), forecasts };
  }
  const forecasts = has ? rowsOf("shipping_cost", [{ amount: f!.amount!, currency: f!.currency! }], f!.basis as FinanceBasis, -1) : [];
  // I16: сума періоду покриває складник, розподіл ще не перераховано — прогноз лишається довідковим, але не рахується.
  if (i.covering === "awaiting_reallocation") return { value: draft("missing", { reason: "awaiting_reallocation" }), forecasts };
  if (i.state === "open" && has) return { value: draft("forecast", { basis: f!.basis as FinanceBasis, hasForecast: true }), forecasts };
  return { value: draft("missing", { reason: "no_waybill", hasForecast: has, basis: has ? (f!.basis as FinanceBasis) : null }), forecasts };
}

/**
 * Доставка ПО НАКЛАДНІЙ (правило 3, §10.3, §7.1): кожна накладна, за яку платить магазин, має рівно одне джерело —
 * рядок рахунку (`hasActual`), частку суми періоду свого перевізника (`covering = allocated`: прогноз накладної НЕ
 * рахується), «очікує перерахунку» (I16) або власний прогноз «≈» (не покрита). Ніколи прогноз і частку разом.
 * Складник: усі накладні мають факт / частку → `actual`; є непокриті → `partial` (з фактом / часткою) / `forecast` /
 * `missing` — замовлення не остаточне, доки кожна накладна не отримала рахунок, частку або ручну суму.
 */
function shippingComponentRaw(i: ShippingInput): ComponentResult {
  if (!counted(i.state)) return { value: NOT_COUNTED(), forecasts: [] };
  if (!i.needsShipping) return { value: draft("not_applicable", { reason: "no_shippable_lines" }), forecasts: [] };
  if (i.override) return { value: draft("not_applicable", { reason: i.override, basis: "manual" }), forecasts: [] };
  if (i.manual) return i.state === "open" ? pendingManualForecast("shipping_cost", i.pendingManual, "no_invoice") : { value: draft("actual", { basis: "manual" }), forecasts: [] };
  const active = i.waybills;
  if (active.length === 0) return noWaybillShipping(i);
  if (!active.some(shopCost)) return { value: draft("not_applicable", { reason: "recipient_pays", basis: "carrier_reported" }), forecasts: [] };
  const coverOf = (w: WaybillForecastInput) => (w.covering !== undefined ? w.covering : i.covering) ?? null;
  const uninvoiced = active.filter((w) => !w.payerRecipient && !w.hasActual);
  const shared = uninvoiced.filter((w) => coverOf(w) === "allocated");
  const pending = uninvoiced.filter((w) => coverOf(w) === null);
  // I16: сума періоду перевізника покриває неоплачену накладну, розподіл ще не перераховано — прогнози накладних
  // довідкові, складник не рахується (замовлення не остаточне).
  if (uninvoiced.some((w) => coverOf(w) === "awaiting_reallocation")) return { value: draft("missing", { reason: "awaiting_reallocation" }), forecasts: waybillForecastRows(uninvoiced) };
  if (i.state === "open") {
    // До визнання записів немає (§3.3): рахунок і частка проводяться при визнанні. Рахунок — прогноз з основою `invoice`,
    // частка — не рахується (основа allocated), непокриті накладні — власний прогноз.
    const known = active.filter((w) => shopCost(w) && !shared.includes(w));
    if (known.length === 0) return pendingAllocation(waybillForecastRows(shared));
    if (known.some((w) => w.hasActual && (w.invoiced?.length ?? 0) > 0)) {
      const rows: Money[] = [];
      let basis: FinanceBasis | null = null;
      let all = true;
      for (const w of known) {
        if (w.hasActual && (w.invoiced?.length ?? 0) > 0) {
          rows.push(...w.invoiced!);
          basis ??= "invoice";
        } else if (hasAmount(w.forecast)) {
          rows.push(amountOf(w));
          basis ??= w.forecast.basis as FinanceBasis;
        } else all = false;
      }
      const forecasts = all ? rowsOf("shipping_cost", rows, basis ?? "invoice", -1) : [];
      return forecasts.length > 0 ? { value: draft("forecast", { basis: basis ?? "invoice", hasForecast: true }), forecasts } : { value: draft("missing", { reason: "no_invoice" }), forecasts: [] };
    }
  }
  // Факт кожної накладної — рахунок або частка (рядки — довідкові ваги часток, не рахуються).
  if (pending.length === 0) return { value: draft("actual", { basis: shared.length > 0 ? "allocated" : "invoice" }), forecasts: waybillForecastRows(shared) };
  // Непокриті накладні — їхній прогноз (лише вони: прогноз накладної з часткою не додається — I16).
  const has = pending.every((w) => hasAmount(w.forecast));
  // «Частково» — лише коли частина накладних, за які платить МАГАЗИН, уже має факт / частку; накладна отримувача
  // (Recipient, правило 10) без рахунку не робить складник частковим (огляд S5 R4-13), з рахунком — це факт (S5c K1).
  const shopPaid = active.filter(shopCost);
  const st: ComponentState = pending.length < shopPaid.length ? "partial" : has ? "forecast" : "missing";
  const basis = has ? (pending[0]!.forecast!.basis as FinanceBasis) : null;
  const forecasts = has ? rowsOf("shipping_cost", weightsOf(pending), basis!, -1) : [];
  if (i.state === "open" && has) return { value: draft("forecast", { basis, hasForecast: true }), forecasts };
  return { value: draft(st, { reason: has && st === "forecast" ? null : "no_invoice", hasForecast: has, basis }), forecasts };
}

// ---------------------------------------------------------------------------------------------------------------
// Комісії (§8.1, §10.3 — частини (шлюз, вид), fee-coverage.ts)
// ---------------------------------------------------------------------------------------------------------------

export interface FeesInput {
  state: OrderFinanceState;
  /** Комісії Shopify замовлення (діючі записи для визнаного; рядки фактів для відкритого). */
  shopifyFees: Money[];
  /** snapshot.status.fees = complete (інакше збережені комісії — не повний набір, F4). */
  feesComplete: boolean;
  /** Замовлення з фактами Shopify (інакше «немає даних» — no_fee_data, а не «очікуємо Shopify»). */
  shopifyFacts: boolean;
  /**
   * §8.1 «Порожній fees = немає даних» — ПО ОПЛАТІ: частина комісій відома з рядків Shopify (хоч одна SUCCESS-оплата
   * SALE/CAPTURE покрита рядками — власними або батьківської AUTHORIZATION; без оплат — є рядок комісії).
   */
  shopifyKnown: boolean;
  /**
   * Непокриті оплати за шлюзом (fee-coverage.ts uncoveredFeeGroups) і джерело кожного виду комісії групи
   * (resolveFeeKind): частка суми періоду / ручна витрата / «без комісії» / очікує перерахунку / прогноз правила /
   * невідомо / вид не застосовний. Невідоме НІКОЛИ не стає 0.
   */
  groups: readonly FeeGroupParts[];
  /**
   * Замовлення тримає частку поточної версії суми періоду, але вже не кандидат (комісія стала відомою з іншого джерела —
   * рядки Shopify, ручна витрата; замовлення скасовано): частка й новий факт не можуть обидва бути «Фактом» —
   * складник «очікує перерахунку» (не остаточний), доки розподіл не перераховано (§4 «факт замінює, не додається»).
   */
  staleShare?: boolean;
  /** Є ручна комісія із замовленням (будь-якої категорії комісій). */
  manual: boolean;
  /** Позначка власника «Шлюз без комісії» для замовлення. */
  ownerZero: boolean;
  /**
   * Відкрита підтверджена розбіжність звірки, що впливає на комісії (§16.5: RC2 «Оплачено покупцем» ≠ netPaymentSet;
   * змінений незмінний TransactionFee) — WP3 partialComponents містить `fees`.
   */
  reconciliationPartial?: boolean;
  /** Відкрите замовлення: Σ ручних комісій із замовленням (додатна — витрата). */
  pendingManual?: Money[];
}

export function feesComponent(i: FeesInput): ComponentResult {
  const r = feesComponentRaw(i);
  // §16.5 / §2.6: доки власник не розв'яже розбіжність, складник визнаного замовлення, що інакше був би остаточним, —
  // `partial` (`reconciliation_mismatch`): замовлення не `final`, місяць не закривається.
  if (i.reconciliationPartial && i.state === "recognized" && (r.value.state === "actual" || r.value.state === "zero_confirmed")) {
    return { value: draft("partial", { reason: "reconciliation_mismatch", basis: r.value.basis }), forecasts: r.forecasts };
  }
  return r;
}

function feesComponentRaw(i: FeesInput): ComponentResult {
  if (!counted(i.state)) return { value: NOT_COUNTED(), forecasts: [] };
  const open = i.state === "open";
  const shopifyRows = () => rowsOf("fees", i.shopifyFees, "shopify", -1);
  // Частини (шлюз, вид): одне джерело кожної (fee-coverage.ts resolveFeeKind).
  const kinds = i.groups.flatMap((g) => FEE_KINDS.map((k) => g.kinds[k]));
  const unknownGroup = i.groups.some((g) => FEE_KINDS.every((k) => g.kinds[k].state === "absent"));
  const anyAwaiting = Boolean(i.staleShare) || kinds.some((k) => k.state === "awaiting");
  const anyUnknown = unknownGroup || kinds.some((k) => k.state === "unknown");
  const anyAllocated = kinds.some((k) => k.state === "allocated");
  const anyManualKind = kinds.some((k) => k.state === "manual");
  const forecastLines = kinds.flatMap((k) => (k.state === "forecast" ? k.lines : []));
  const ruleRows = rowsOf("fees", forecastLines, "fee_rule", -1);
  // Довідкові рядки (не «≈ Прогноз»): правило видів, покритих сумою періоду, + прогноз решти.
  const infoRows = rowsOf("fees", [...i.groups.flatMap((g) => g.coveredRuleLines), ...forecastLines], "fee_rule", -1);
  const ownerZeroOnly = kinds.every((k) => k.state !== "zero" || k.owner);
  const zero = (): ComponentResult =>
    i.ownerZero && ownerZeroOnly
      ? { value: draft("zero_confirmed", { reason: "owner_confirmed", basis: "manual" }), forecasts: [] }
      : { value: draft("zero_confirmed", { reason: "fee_rule_no_fees", basis: "fee_rule" }), forecasts: [] };
  const missingReason: ComponentReason = i.shopifyFacts && !i.feesComplete ? "awaiting_shopify" : "no_fee_data";
  const shopifyReason: ComponentReason = i.feesComplete ? "no_fee_data" : "awaiting_shopify";

  // Усі оплати покриті рядками Shopify (або запасний шлях — є рядок комісії): правила й суми періоду не потрібні.
  if (i.groups.length === 0 && !i.staleShare) {
    if (i.manual) return open ? pendingManualForecast("fees", i.pendingManual, "no_fee_data", shopifyRows()) : { value: draft("actual", { basis: "manual" }), forecasts: [] };
    if (!i.shopifyKnown) return { value: draft("missing", { reason: missingReason }), forecasts: [] };
    if (open) return { value: draft("forecast", { basis: "shopify", hasForecast: true }), forecasts: shopifyRows() };
    if (i.feesComplete) return { value: draft("actual", { basis: "shopify" }), forecasts: [] };
    return { value: draft("partial", { reason: "awaiting_shopify", basis: "shopify" }), forecasts: [] };
  }
  // I16: сума періоду покриває частину, а розподіл ще не перераховано (або частка застаріла) — прогноз не рахується.
  if (anyAwaiting) return { value: draft("missing", { reason: "awaiting_reallocation" }), forecasts: infoRows };
  const knownPart = i.shopifyKnown || anyAllocated || anyManualKind;
  if (anyUnknown) {
    // Частина без жодного джерела — «немає даних», НІКОЛИ не 0: складник неповний (без прогнозу).
    if (open) return { value: draft("missing", { reason: i.shopifyKnown ? "no_fee_data" : missingReason }), forecasts: [] };
    if (knownPart) return { value: draft("partial", { reason: i.shopifyKnown ? shopifyReason : "no_fee_data", basis: i.shopifyKnown ? "shopify" : anyAllocated ? "allocated" : "manual" }), forecasts: [] };
    return { value: draft("missing", { reason: missingReason }), forecasts: [] };
  }
  if (open) {
    // До визнання частка суми періоду не проводиться (§3.3, R1): частина з часткою в «≈ Прогноз» не входить (як доставка
    // й упаковка); лише частки — складник «прогноз з основою allocated» без прогнозу, що рахується. Решта частин
    // (відомі комісії Shopify, ручна, правило) — прогноз, що рахується (рядки — лише вони; ваги сум комісій — з правил).
    if (anyAllocated && !i.shopifyKnown && !anyManualKind && ruleRows.length === 0) return pendingAllocation(infoRows);
    if (anyManualKind) {
      if (!i.pendingManual || i.pendingManual.length === 0) return { value: draft("missing", { reason: "no_fee_data" }), forecasts: [] };
      return { value: draft("forecast", { basis: "manual", hasForecast: true }), forecasts: [...shopifyRows(), ...rowsOf("fees", i.pendingManual, "manual", -1), ...ruleRows] };
    }
    if (i.shopifyKnown) return { value: draft("forecast", { basis: "shopify", hasForecast: true }), forecasts: [...shopifyRows(), ...ruleRows] };
    if (ruleRows.length > 0) return { value: draft("forecast", { basis: "fee_rule", hasForecast: true }), forecasts: ruleRows };
    if (anyAllocated) return pendingAllocation(infoRows);
    return zero();
  }
  if (forecastLines.length > 0) {
    // Відома частина (Shopify / частка / ручна) + прогноз решти → partial з прогнозом (preliminary); лише прогноз → forecast.
    if (knownPart) return { value: draft("partial", { reason: i.shopifyKnown ? shopifyReason : "no_fee_data", hasForecast: true, basis: "fee_rule" }), forecasts: ruleRows };
    return { value: draft("forecast", { basis: "fee_rule", hasForecast: true, reason: i.shopifyFacts && !i.feesComplete ? "awaiting_shopify" : null }), forecasts: ruleRows };
  }
  // Усі частини мають джерело без прогнозу (частка, ручна, «без комісії», рядки Shopify).
  if (i.shopifyKnown && !i.feesComplete) return { value: draft("partial", { reason: "awaiting_shopify", basis: "shopify" }), forecasts: [] };
  if (anyAllocated) return { value: draft("actual", { basis: "allocated" }), forecasts: infoRows };
  if (anyManualKind) return { value: draft("actual", { basis: "manual" }), forecasts: [] };
  if (i.shopifyKnown) return { value: draft("actual", { basis: "shopify" }), forecasts: [] };
  return zero();
}

// ---------------------------------------------------------------------------------------------------------------
// Мито компанії (DDP)
// ---------------------------------------------------------------------------------------------------------------

export function dutiesComponent(state: OrderFinanceState, input: { ddp: boolean; actual: boolean; basis: FinanceBasis | null }): ComponentResult {
  if (!counted(state) || !input.ddp) return { value: draft("not_applicable", { reason: "not_ddp", required: false }), forecasts: [] };
  if (input.actual) return { value: draft("actual", { basis: input.basis ?? "invoice" }), forecasts: [] };
  return { value: draft("missing", { reason: "no_invoice" }), forecasts: [] };
}

// ---------------------------------------------------------------------------------------------------------------
// Правило «рахується в ≈ Прогноз» (для картки, списку, агрегатора WP8)
// ---------------------------------------------------------------------------------------------------------------

/**
 * Рядок прогнозу рахується в «≈ Прогноз» замовлення, лише якщо його складник (order_finance.components) не фактичний і
 * має `hasForecast` (прогноз покриває невідому частину). «Оцінка» виручки (`revenue`) у прибуток не входить ніколи —
 * це окремий рядок (§2.6). Прогнози-ваги розподілу (allocated / awaiting_reallocation) не рахуються.
 */
export function isForecastCounted(component: string, value: Pick<ComponentDraft, "state" | "hasForecast"> | undefined | null): boolean {
  if (component === "revenue" || !value) return false;
  return value.hasForecast && !isSettled(value.state);
}
