/**
 * Етап 6, WP8: «Прогноз доходів і витрат» (docs/stage6-design.md §12.3) — «Прогноз, а не факт». СЕРВІС ВЛАСНИКА
 * (requireFinance("view") першим рядком). Входи — SQL GROUP BY над журналом (як у моделі WP12a
 * forecastInputsFromJournal), розрахунок — чиста metrics.forecastNextMonth.
 *
 * - Вікно: 90 повних днів до вчора (без сьогодні); показ — лише за ≥ 28 днів історії й ≥ 10 визнаних замовлень у вікні.
 * - Дохід: NR визнаних у вікні замовлень (усі їхні записи) / 90 × днів; поточний місяць = NR місяця до вчора + решта днів.
 * - Змінні: відношення витрати остаточних замовлень вікна до їхньої NR — лише за повноти складника ≥ 80 % (частка
 *   визнаних у вікні замовлень, у яких складник actual / zero_confirmed / not_applicable).
 * - Постійні: середня за 3 повні місяці; внесене на цільовий місяць (витрата з періодом послуги, що покриває його весь)
 *   замінює середню; без жодного запису — «немає прогнозу», якщо власник у всіх трьох місяцях не підтвердив «немає».
 * - Прибуток і загальні витрати — ЛИШЕ коли кожна категорія має прогноз або підтверджений нуль (G17).
 * Прогноз НІКОЛИ не пишеться як факт; у знімках — у полі forecast.
 */
import { sql } from "drizzle-orm";
import { FINANCE_CATEGORY_DEFS, type FinanceCategory } from "~/domain/finance";
import { addDays, addMonths, daysBetween, monthEnd, monthStart } from "~/lib/periods";
import { requireFinance } from "~/modules/finance/core/access.server";
import { loadFinanceSettings } from "~/modules/finance/core/settings.server";
import { CONFIRM_ITEM_CATEGORIES, isConfirmItem } from "~/modules/finance/periods/checklist";
import { DEFAULT_STORE_ID } from "~/modules/finance/core/store.server";
import {
  FIXED_CATEGORIES,
  FIXED_CONFIRM_ITEMS,
  FIXED_GROUPS,
  FORECAST_WINDOW_DAYS,
  VARIABLE_CATEGORIES,
  VARIABLE_COMPONENT,
  VARIABLE_GROUPS,
  forecastNextMonth,
  quantumOf,
  type ForecastInputs,
  type ForecastResult,
} from "./metrics";
import { displayCurrenciesOf, rowsOf } from "./pnl.server";
import { buildRateBook, sqlConvertedCents, sqlRatesTable, type AnalyticsCtx } from "./rate-book.server";

const num = (v: unknown): bigint => {
  if (v === null || v === undefined) return 0n;
  const [i, f = ""] = String(v).split(".");
  if (f && /[1-9]/.test(f)) throw new RangeError(`non-integer cents ${String(v)}`);
  return BigInt(i!);
};
const int = (v: unknown) => Number(v ?? 0);
const list = (values: readonly string[]) => sql.join(values.map((v) => sql`${v}`), sql`, `);
const SETTLED = ["actual", "zero_confirmed", "not_applicable"];
const NR_CATS = (Object.keys(FINANCE_CATEGORY_DEFS) as FinanceCategory[]).filter((c) => FINANCE_CATEGORY_DEFS[c].kind === "revenue" || FINANCE_CATEGORY_DEFS[c].kind === "contra_revenue");

export interface FinanceForecast {
  currency: string;
  asOf: string;
  window: { from: string; to: string };
  inputs: ForecastInputs;
  result: ForecastResult;
  unconverted: number;
}

/** Прогноз станом на `asOf` (типово — сьогодні за Києвом; для звіту минулого періоду — день після його кінця). */
export async function loadFinanceForecast(ctx: AnalyticsCtx, input: { currency: string; asOf: string }): Promise<FinanceForecast> {
  requireFinance(ctx, "view");
  const settings = await loadFinanceSettings(ctx.db);
  const currency = displayCurrenciesOf(settings).includes(input.currency) ? input.currency : settings.reportingCurrency;
  const today = input.asOf;
  const yesterday = addDays(today, -1);
  const wFrom = addDays(today, -FORECAST_WINDOW_DAYS);
  const mStart = monthStart(today);
  const fixedMonths = [addMonths(mStart, -3), addMonths(mStart, -2), addMonths(mStart, -1)];
  const target = addMonths(mStart, 1);
  const recognizedSel = sql`f.store_id = ${DEFAULT_STORE_ID} and f.state = 'recognized' and f.profit_state in ('final', 'preliminary', 'incomplete')`;
  const fixedCats = [...new Set(Object.values(FIXED_CATEGORIES).flat())];
  // Пари курсів: записи замовлень вікна й місяця, записи без замовлення трьох місяців і цільового місяця.
  const scope = sql`(
      select fe.* from finance_entries fe join order_finance f on f.order_id = fe.order_id
      where ${recognizedSel} and fe.store_id = ${DEFAULT_STORE_ID}
        and ((f.recognized_on >= ${wFrom}::date and f.recognized_on <= ${yesterday}::date) or (f.recognized_on >= ${mStart}::date and f.recognized_on <= ${yesterday}::date))
      union all
      select fe.* from finance_entries fe
      where fe.store_id = ${DEFAULT_STORE_ID} and fe.order_id is null and fe.category in (${list(fixedCats)})
        and fe.recognized_on >= ${fixedMonths[0]!}::date and fe.recognized_on <= ${monthEnd(target)}::date
    )`;
  const pairs = rowsOf(await ctx.db.execute(sql`select distinct trim(currency) as c, fx_on::text as d from ${scope} x`));
  const book = pairs.length ? await buildRateBook(ctx, currency, pairs.map((r) => ({ currency: String(r.c), date: String(r.d).slice(0, 10) }))) : null;
  const conv = book ? sqlConvertedCents(book, sql`fe.amount`, sql`fe.currency`, "rt") : sql`(case when trim(fe.currency) = ${currency} then round(fe.amount * 100) end)`;
  const ratesJoin = book ? sql`left join ${sqlRatesTable(book, "rt")} on rt.c = trim(fe.currency) and rt.d = fe.fx_on` : sql``;
  // Замовлення вікна: NR (усі записи), витрати й NR остаточних, повнота складників.
  const [w] = rowsOf(
    await ctx.db.execute(sql`
      with sel as (select f.order_id, f.profit_state, f.components, f.recognized_on from order_finance f
        where ${recognizedSel} and f.recognized_on >= ${wFrom}::date and f.recognized_on <= ${yesterday}::date),
      e as (select fe.order_id, fe.category, ${conv} as v, sel.profit_state from finance_entries fe join sel on sel.order_id = fe.order_id ${ratesJoin} where fe.store_id = ${DEFAULT_STORE_ID})
      select (select count(*) from sel)::int as orders,
        (select min(f.recognized_on)::text from order_finance f where ${recognizedSel}) as first_on,
        coalesce(sum(v) filter (where category in (${list(NR_CATS)})), 0)::text as window_nr,
        coalesce(sum(v) filter (where category in (${list(NR_CATS)}) and profit_state = 'final'), 0)::text as final_nr,
        ${sql.join(
          VARIABLE_GROUPS.map((g) => sql`coalesce(-sum(v) filter (where profit_state = 'final' and category in (${list(VARIABLE_CATEGORIES[g])})), 0)::text as ${sql.raw(`cost_${g}`)}`),
          sql`, `,
        )},
        (count(*) filter (where v is null))::int as unconv,
        ${sql.join(
          VARIABLE_GROUPS.map(
            (g) =>
              sql`(select count(*) from sel where coalesce(sel.components -> ${VARIABLE_COMPONENT[g]} ->> 'state', 'not_applicable') in (${list(SETTLED)}))::int as ${sql.raw(`settled_${g}`)}`,
          ),
          sql`, `,
        )}
      from e`),
  );
  const [mo] = rowsOf(
    await ctx.db.execute(sql`
      select coalesce(sum(${conv}) filter (where fe.category in (${list(NR_CATS)})), 0)::text as nr, (count(*) filter (where ${conv} is null))::int as unconv
      from finance_entries fe join order_finance f on f.order_id = fe.order_id ${ratesJoin}
      where ${recognizedSel} and fe.store_id = ${DEFAULT_STORE_ID} and f.recognized_on >= ${mStart}::date and f.recognized_on <= ${yesterday}::date`),
  );
  const fixedRows = rowsOf(
    await ctx.db.execute(sql`
      select to_char(fe.recognized_on, 'YYYY-MM') || '-01' as m, fe.category,
        coalesce(-sum(${conv}), 0)::text as v, (count(*) filter (where ${conv} is null))::int as unconv,
        bool_or(fe.source_type = 'expense' and exists (select 1 from finance_expenses x where x.id::text = fe.source_id
          and x.period_from <= ${target}::date and x.period_to >= ${monthEnd(target)}::date)) as covers_target
      from finance_entries fe ${ratesJoin}
      where fe.store_id = ${DEFAULT_STORE_ID} and fe.order_id is null and fe.category in (${list(fixedCats)})
        and fe.recognized_on >= ${fixedMonths[0]!}::date and fe.recognized_on <= ${monthEnd(target)}::date
      group by 1, 2`),
  );
  const periods = rowsOf(
    await ctx.db.execute(sql`select month::text as m, checklist from finance_periods where store_id = ${DEFAULT_STORE_ID}
      and month in (${sql.join(fixedMonths.map((m) => sql`${m}::date`), sql`, `)})`),
  );
  // Підтвердження ☐ місяця (finance_periods.checklist.confirm; формат WP6 storedChecklist) — лише значення-рядки.
  const confirmOf = (checklist: unknown): Record<string, string | undefined> => {
    const c = (checklist as { confirm?: Record<string, unknown> } | null)?.confirm ?? {};
    return Object.fromEntries(Object.entries(c).filter(([, v]) => typeof v === "string")) as Record<string, string>;
  };
  const confirmBy = new Map(periods.map((p) => [String(p.m).slice(0, 10), confirmOf(p.checklist)]));
  const fixed = {} as ForecastInputs["fixed"];
  for (const g of FIXED_GROUPS) {
    const cats = FIXED_CATEGORIES[g];
    const months = fixedMonths.map((m) => fixedRows.filter((r) => String(r.m) === m && cats.includes(String(r.category))).reduce((a, r) => a + num(r.v), 0n));
    const targetRows = fixedRows.filter((r) => String(r.m) === target && cats.includes(String(r.category)) && r.covers_target === true);
    const entered = targetRows.length ? targetRows.reduce((a, r) => a + num(r.v), 0n) : null;
    // «Немає таких витрат» підтверджено в кожному з 3 місяців: кожен пункт чек-листа групи — «за місяць немає», або
    // «внесено» для пункту, СПІЛЬНОГО з іншою групою, коли записи місяця є саме в тих інших категоріях («Оренда й
    // послуги»: внесено лише послуги → оренди за місяць немає; золотий G17 (б) — інші витрати 0 поряд із послугами).
    const confirmedNone = fixedMonths.every((m) =>
      FIXED_CONFIRM_ITEMS[g].every((item) => {
        const v = confirmBy.get(m)?.[item];
        if (v === "none_this_month") return true;
        if (v !== "entered" || !isConfirmItem(item)) return false;
        const outside = CONFIRM_ITEM_CATEGORIES[item].filter((c) => !cats.includes(c));
        return outside.length > 0 && fixedRows.some((r) => String(r.m) === m && outside.includes(String(r.category) as FinanceCategory));
      }),
    );
    fixed[g] = { months, confirmedNone, enteredForTarget: entered };
  }
  const recognizedOrders = int(w?.orders);
  const finalNR = num(w?.final_nr);
  const variable = {} as ForecastInputs["variable"];
  for (const g of VARIABLE_GROUPS) variable[g] = { cost: num(w?.[`cost_${g}`]), finalNR, settledOrders: int(w?.[`settled_${g}`]), recognizedOrders };
  const first = w?.first_on ? String(w.first_on).slice(0, 10) : today;
  const inputs: ForecastInputs = {
    today,
    historyDays: Math.min(FORECAST_WINDOW_DAYS, Math.max(0, daysBetween(first, yesterday) + 1)),
    recognizedOrders,
    windowDays: FORECAST_WINDOW_DAYS,
    windowNR: num(w?.window_nr),
    monthNRToYesterday: num(mo?.nr),
    variable,
    fixed,
  };
  return {
    currency,
    asOf: today,
    window: { from: wFrom, to: yesterday },
    inputs,
    result: forecastNextMonth(inputs, quantumOf(currency)),
    unconverted: int(w?.unconv) + int(mo?.unconv) + fixedRows.reduce((a, r) => a + int(r.unconv), 0),
  };
}
