/**
 * Етап 6, WP8: інваріант I5 (docs/stage6-design.md §20.2) — показники панелі й вкладок /analytics, пораховані
 * СПРАВЖНІМ агрегатором застосунку (SQL над таблицями), = незалежна еталонна модель WP12a (tests/stage6/reference/model)
 * на ВИПАДКОВИХ наборах (генератор із зерном): P&L за стовпцями (облік періоду), «Факт» / «≈ Прогноз» з правилом «—»,
 * валовий прибуток і маржа, рентабельності (поріг 90 %), «Не враховано», «Оцінка», покриття, причини, пізні записи,
 * без курсу; середній чек (факт / «≈ з оцінками»), середній прибуток замовлення; рейтинг товарів (валовий точно і з
 * розподілом allocateMinor — Σ частин = витрати точно); моделі й кольори; країни; прогноз §12.3 (входи й результат).
 * Валюти: UAH, EUR, USD (частина курсів відсутня → «Без курсу»), сторно, пізні записи, стани замовлень усіх видів.
 * Курси — рядки НБУ (робочий режим). PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { fromMinor } from "~/lib/decimal";
import { loadFinanceForecast } from "~/modules/finance-analytics/forecast.server";
import { loadPeriodOrders, loadProductRanking } from "~/modules/finance-analytics/orders.server";
import { FACT_ROWS, PNL_COLUMNS, summarizePart } from "~/modules/finance-analytics/pnl-part";
import { loadPnlRange } from "~/modules/finance-analytics/pnl.server";
import type { ServiceContext } from "~/server/types";
import { OWNER, openTestDatabase } from "../../helpers";
import { insertRefRates } from "../order-finance/golden-helpers";
import {
  averageCheck,
  averageOrderProfit,
  countryRanking,
  forecast as refForecast,
  forecastInputsFromJournal,
  modelColorRanking,
  pnlReport,
  productRanking,
  affectsProfit,
  cents,
  convert,
  type RefCategory,
  type RefEntry,
  type RefForecast,
  type RefJournal,
  type RefOrderMeta,
  type RefRate,
} from "../reference/model";
import { insertJournal, type FixtureLine, type JournalIds } from "./journal-fixture";

/** mulberry32 — детермінований генератор (падіння відтворюється за зерном). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const int = (r: () => number, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
const pick = <T,>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
const amt = (r: () => number, lo: number, hi: number) => fromMinor(BigInt(int(r, lo * 100, hi * 100)));
const neg = (v: string) => (v.startsWith("-") ? v.slice(1) : `-${v}`);

const DAYS = Array.from({ length: 61 }, (_, i) => new Date(Date.UTC(2026, 9, 1 + i)).toISOString().slice(0, 10)); // 01.10–30.11
const P = { from: "2026-11-01", to: "2026-11-30" };
const PRODUCTS = [
  { id: "P1", model: "M1", color: "black" },
  { id: "P2", model: "M1", color: "white" },
  { id: "P3", model: "M2", color: "black" },
  { id: "P4", model: null, color: null },
  { id: "P5", model: "M2", color: null },
];
const SETTLED = ["actual", "zero_confirmed", "not_applicable"] as const;

interface Scenario {
  journal: RefJournal;
  lines: FixtureLine[];
  rates: RefRate[];
  currencyOf: Map<string, string>;
}

/** Випадковий журнал: замовлення всіх станів зі складниками, записи, сторно, пізні, витрати періоду, прогнози, курси. */
function scenario(seed: number, opts: { fullRates: boolean; orders?: [number, number] }): Scenario {
  const r = rng(seed);
  const rates: RefRate[] = [];
  for (const c of ["EUR", "USD"] as const)
    for (const d of DAYS) {
      // Пропуски курсів (≥ 8 днів поспіль поза запасом) — лише без fullRates.
      if (!opts.fullRates && c === "USD" && d >= "2026-11-10" && d <= "2026-11-22") continue;
      rates.push({ currency: c, date: d, rate: `${c === "EUR" ? int(r, 44, 50) : int(r, 39, 43)}.${String(int(r, 0, 9999)).padStart(4, "0")}`, source: "nbu" });
    }
  const entries: RefEntry[] = [];
  const orders: RefOrderMeta[] = [];
  const forecasts: RefForecast[] = [];
  const lines: FixtureLine[] = [];
  const currencyOf = new Map<string, string>();
  let k = 0;
  const push = (e: Omit<RefEntry, "key" | "originalOn" | "isLate" | "isLateCompletion" | "reversesKey"> & Partial<RefEntry>) => {
    const entry: RefEntry = { key: `k${seed}-${++k}`, originalOn: e.recognizedOn, isLate: false, isLateCompletion: false, reversesKey: null, ...e } as RefEntry;
    entries.push(entry);
    return entry;
  };
  const nOrders = int(r, ...(opts.orders ?? [8, 16]));
  for (let i = 0; i < nOrders; i++) {
    const id = `O${seed}-${i}`;
    const state = pick(r, ["final", "final", "final", "preliminary", "preliminary", "incomplete", "incomplete", "closed_unrecognized", "excluded", "open"] as const);
    const currency = pick(r, ["UAH", "UAH", "EUR", "USD"] as const);
    currencyOf.set(id, currency);
    const recognized = state === "final" || state === "preliminary" || state === "incomplete";
    const day = pick(r, DAYS);
    const country = pick(r, ["DE", "PL", "GB", "UA", "??"] as const);
    const comps: NonNullable<RefOrderMeta["components"]> = {};
    const missing: Array<"revenue" | "cogs" | "shipping_cost" | "fees" | "packaging"> = [];
    const settled = () => pick(r, SETTLED);
    comps.revenue = { state: "actual" };
    comps.cogs = { state: settled() };
    comps.shipping_cost = { state: settled() };
    comps.fees = { state: settled() };
    comps.packaging = { state: settled() };
    if (state === "preliminary") {
      for (const c of ["shipping_cost", "fees", "packaging"] as const) if (r() < 0.6) comps[c] = { state: "forecast" };
      if (!["shipping_cost", "fees", "packaging"].some((c) => comps[c as "fees"]?.state === "forecast")) comps.shipping_cost = { state: "forecast" };
    }
    if (state === "incomplete") {
      const which = pick(r, ["revenue", "cogs", "shipping_cost"] as const);
      comps[which] = { state: which === "cogs" && r() < 0.5 ? "partial" : "missing" };
      missing.push(which);
      // Неповне замовлення теж буває з прогнозом іншого складника — такий прогноз НІКОЛИ не входить у «≈ Прогноз».
      if (which !== "shipping_cost" && r() < 0.6) comps.shipping_cost = { state: "forecast" };
    }
    orders.push({ orderId: id, state, recognizedOn: recognized || state === "excluded" ? day : null, country: country === "??" ? undefined : country, components: comps, missing });
    if (!recognized && state !== "closed_unrecognized" && state !== "excluded") continue;
    // Позиції товарів і записи.
    const cogsSettled = (SETTLED as readonly string[]).includes(comps.cogs!.state);
    const nLines = int(r, 1, 3);
    for (let li = 0; li < nLines; li++) {
      const p = pick(r, PRODUCTS);
      const lineId = `${id}-L${li}`;
      const lineSettled = cogsSettled || r() < 0.5;
      lines.push({ orderId: id, lineId, productId: p.id, model: p.model, color: p.color, cogsSettled: lineSettled });
      if (comps.revenue!.state === "actual") push({ orderId: id, lineId, productId: p.id, category: "sales_product", amount: amt(r, 50, 900), currency, recognizedOn: day, fxOn: day });
      else push({ orderId: id, lineId, productId: p.id, category: "sales_product", amount: amt(r, 50, 900), currency, recognizedOn: day, fxOn: day });
      if (lineSettled) push({ orderId: id, lineId, productId: p.id, category: "cogs", amount: neg(amt(r, 10, 300)), currency, recognizedOn: day, fxOn: day });
      if (r() < 0.25) {
        const later = pick(r, DAYS.filter((d) => d >= day));
        push({ orderId: id, lineId, productId: p.id, category: "refund_product", amount: neg(amt(r, 5, 40)), currency, recognizedOn: later, fxOn: later });
      }
    }
    if (r() < 0.7) push({ orderId: id, category: "sales_shipping", amount: amt(r, 5, 60), currency, recognizedOn: day, fxOn: day });
    if (comps.shipping_cost!.state === "actual") push({ orderId: id, category: "shipping_cost", amount: neg(amt(r, 20, 150)), currency, recognizedOn: day, fxOn: day });
    if (comps.packaging!.state === "actual") push({ orderId: id, category: "packaging", amount: neg(amt(r, 2, 30)), currency, recognizedOn: day, fxOn: day });
    if (comps.fees!.state === "actual") push({ orderId: id, category: "payment_fees", amount: neg(amt(r, 1, 25)), currency, recognizedOn: day, fxOn: day });
    if (r() < 0.3) push({ orderId: id, category: "partner_commission", amount: neg(amt(r, 3, 40)), currency, recognizedOn: day, fxOn: day });
    if (r() < 0.3) push({ orderId: id, category: "discount_memo", amount: amt(r, 1, 30), currency, recognizedOn: day, fxOn: day, details: { lineType: pick(r, ["PRODUCT", "SHIPPING"] as const) } });
    if (r() < 0.2) push({ orderId: id, category: "tax_collected_memo", amount: amt(r, 1, 30), currency, recognizedOn: day, fxOn: day });
    if (r() < 0.15) {
      const d2 = pick(r, DAYS.filter((d) => d >= day));
      push({ orderId: id, category: "chargeback_loss", amount: neg(amt(r, 10, 80)), currency, recognizedOn: d2, fxOn: d2 });
    }
    // Прогнози попереднього: лише складники «forecast» (рахуються, isForecastCounted).
    if (state === "preliminary") {
      for (const c of ["shipping_cost", "fees", "packaging"] as const) {
        if (comps[c]!.state !== "forecast") continue;
        forecasts.push({ orderId: id, component: c, amount: neg(amt(r, 5, 90)), currency, fxOn: day, recognizedOn: day, basis: c === "fees" ? "fee_rule" : c === "packaging" ? "kit_plan" : "country_average" });
      }
    }
    if (state === "incomplete" && comps.shipping_cost!.state === "forecast") {
      forecasts.push({ orderId: id, component: "shipping_cost", amount: neg(amt(r, 5, 90)), currency, fxOn: day, recognizedOn: day, basis: "country_average" });
    }
    if (state === "incomplete" && comps.revenue!.state === "missing" && r() < 0.8) {
      forecasts.push({ orderId: id, component: "revenue", amount: amt(r, 100, 700), currency, fxOn: day, recognizedOn: day, basis: "order_snapshot" });
    }
  }
  // Записи періоду (без замовлення).
  const nPeriod = int(r, 3, 9);
  for (let i = 0; i < nPeriod; i++) {
    const d = pick(r, DAYS);
    const cat = pick(r, ["advertising", "salaries", "services", "other_income", "taxes_company", "fx_difference", "cogs_adjustment", "inventory_loss", "shipping_unallocated", "production_capitalized_memo", "platform_fees", "rent"] as const);
    const signed = cat === "other_income" ? amt(r, 10, 200) : cat === "fx_difference" || cat === "cogs_adjustment" ? (r() < 0.5 ? amt(r, 1, 90) : neg(amt(r, 1, 90))) : cat === "production_capitalized_memo" ? amt(r, 100, 900) : neg(amt(r, 10, 400));
    push({ orderId: null, category: cat as RefCategory, amount: signed, currency: pick(r, ["UAH", "UAH", "EUR", "USD"] as const), recognizedOn: d, fxOn: d });
  }
  // Сторно (датою оригіналу або пізнє) і пізні записи.
  for (const e of [...entries]) {
    if (r() < 0.06) {
      const late = r() < 0.5;
      const d = late ? pick(r, DAYS.filter((x) => x >= e.recognizedOn)) : e.recognizedOn;
      push({ ...e, key: `${e.key}:rev`, amount: neg(e.amount), recognizedOn: d, originalOn: e.originalOn, fxOn: e.fxOn, isLate: late && d !== e.recognizedOn, reversesKey: e.key });
    } else if (r() < 0.05) {
      e.isLate = true;
    }
  }
  return { journal: { entries, orders, forecasts }, lines, rates, currencyOf };
}

let hd: DatabaseHandle;
const ctx = (): ServiceContext => ({ mode: "production", db: hd.db, actor: OWNER, carriers: undefined as never, shopify: undefined as never, now: () => new Date("2026-12-01T10:00:00Z") });

async function wipe(): Promise<void> {
  await hd.db.execute(sql`delete from finance_entries`);
  await hd.db.execute(sql`delete from order_finance_forecasts`);
  await hd.db.execute(sql`delete from order_finance`);
  await hd.db.execute(sql`delete from order_line_items`);
  await hd.db.execute(sql`delete from orders`);
  await hd.db.execute(sql`delete from product_variants`);
  await hd.db.execute(sql`delete from products`);
  await hd.db.execute(sql`delete from fx_rates`);
}

beforeAll(async () => {
  hd = await openTestDatabase();
});
afterAll(async () => hd.close());

const SEEDS = Array.from({ length: 14 }, (_, i) => 101 + i * 37);
const s = (v: bigint | null) => (v === null ? null : fromMinor(v));

async function load(seed: number, fullRates: boolean, orders?: [number, number]): Promise<{ sc: Scenario; ids: JournalIds }> {
  await wipe();
  const sc = scenario(seed, { fullRates, orders });
  await insertRefRates(hd.db, sc.rates);
  const ids = await insertJournal(hd.db, sc.journal, { lines: sc.lines, currencyOf: (id) => sc.currencyOf.get(id) ?? "UAH" });
  return { sc, ids };
}

describe("I5: P&L (period accounting) = reference model on random sets (UAH and EUR)", () => {
  for (const seed of SEEDS) {
    it(`seed ${seed}`, async () => {
      const fullRates = seed % 3 !== 0;
      const { sc } = await load(seed, fullRates);
      for (const currency of ["UAH", "EUR"] as const) {
        for (const range of [P, { from: "2026-10-01", to: "2026-11-30" }, { from: "2026-11-07", to: "2026-11-13" }]) {
          const app = await loadPnlRange(ctx(), { ...range, currency });
          const sum = summarizePart(app.total);
          const ref = pnlReport(sc.journal, { ...range, currency, ctx: { rates: sc.rates, opts: { mode: "production" } } });
          const tag = `${seed} ${currency} ${range.from}`;
          expect(s(sum.turnover), tag).toBe(ref.turnover);
          expect(s(sum.netRevenue), tag).toBe(ref.netRevenue);
          for (const col of PNL_COLUMNS) {
            for (const line of FACT_ROWS.filter((l) => /^[A-Q]$/.test(l))) {
              expect(fromMinor(sum.row(line)[col]), `${tag} ${col} ${line}`).toBe(ref.columns[col][line] ?? "0.00");
            }
            expect(fromMinor(sum.totals[col].NR), `${tag} ${col} NR`).toBe(ref.columns[col].NR);
          }
          expect([s(sum.profitFact), s(sum.profitForecast)], tag).toEqual([ref.profit.fact, ref.profit.forecast]);
          expect([fromMinor(sum.factValue), fromMinor(sum.forecastValue)], tag).toEqual([ref.raw.factValue, ref.raw.forecastValue]);
          expect(sum.coverage, tag).toEqual({ orders: ref.completeness.orders, final: ref.completeness.final, preliminary: ref.completeness.preliminary, incomplete: ref.completeness.incomplete });
          expect({ value: fromMinor(sum.grossProfit.value), orders: sum.grossProfit.orders, margin: sum.grossProfit.margin, adj: fromMinor(sum.grossProfit.periodAdjustment) }, tag).toEqual({
            value: ref.grossProfit.value,
            orders: ref.grossProfit.orders,
            margin: ref.grossProfit.margin,
            adj: ref.grossProfit.periodAdjustment,
          });
          expect(sum.orderMargin, tag).toEqual(ref.orderMargin);
          expect(sum.periodMargin, tag).toEqual(ref.periodMargin);
          expect({ orders: sum.notCounted.orders, turnover: fromMinor(sum.notCounted.turnover), netRevenue: fromMinor(sum.notCounted.netRevenue) }, tag).toEqual(ref.notCounted);
          expect({ orders: sum.estimate.orders, amount: fromMinor(sum.estimate.amount) }, tag).toEqual(ref.estimate);
          expect(app.total.missingByComponent, tag).toEqual(ref.completeness.missingByComponent);
          expect(app.total.lateEntries, tag).toBe(ref.completeness.lateEntries);
          expect(app.total.unconverted.map((u) => ({ currency: u.currency, amount: fromMinor(u.amount), entries: u.entries })), tag).toEqual(ref.unconverted);
          // Відрізки графіка (по тижнях) у сумі = період (адитивність, I15 у межах живого).
          const weekly = await loadPnlRange(ctx(), { ...range, currency, granularity: "week" });
          const total = weekly.buckets.reduce((a, b) => a + summarizePart(b.part).factValue, 0n);
          expect(fromMinor(total), `${tag} buckets`).toBe(ref.raw.factValue);
        }
      }
    });
  }
});

describe("I5: orders of the period — averages, product/model/colour rankings, countries = model", () => {
  for (const seed of SEEDS) {
    it(`seed ${seed}`, async () => {
      const { sc, ids } = await load(seed, true);
      const currency = seed % 2 === 0 ? "EUR" : "UAH";
      const o = { ...P, currency, ctx: { rates: sc.rates, opts: { mode: "production" as const } } };
      const app = await loadPeriodOrders(ctx(), { ...P, currency });
      const ac = averageCheck(sc.journal, o);
      expect({ fact: s(app.averageCheck.fact), n: app.averageCheck.factOrders, est: s(app.averageCheck.withEstimates), all: app.averageCheck.orders }, `${seed}`).toEqual({
        fact: ac.fact,
        n: ac.factOrders,
        est: ac.withEstimates,
        all: ac.orders,
      });
      const ap = averageOrderProfit(sc.journal, o);
      expect({ fact: s(app.averageOrderProfit.fact), fo: app.averageOrderProfit.factOrders, fc: s(app.averageOrderProfit.forecast), fco: app.averageOrderProfit.forecastOrders }).toEqual({
        fact: ap.fact,
        fo: ap.factOrders,
        fc: ap.forecast,
        fco: ap.forecastOrders,
      });
      // Країни.
      const rc = countryRanking(sc.journal, o);
      for (const row of rc.rows) {
        const mine = app.countries.find((c) => c.country === row.country)!;
        expect(mine, row.country).toBeDefined();
        expect({ orders: mine.orders, turnover: s(mine.turnover), avg: s(mine.averageCheck), fact: s(mine.profitFact), fc: s(mine.profitForecast), margin: mine.margin, ship: s(mine.averageShipping) }, `${seed} ${row.country}`).toEqual({
          orders: row.orders,
          turnover: row.turnover,
          avg: row.averageCheck,
          fact: row.profitFact,
          fc: row.profitForecast,
          margin: row.margin,
          // Застосунок показує середню доставку додатною витратою; модель — зі знаком впливу на прибуток.
          ship: row.averageShipping === null ? null : fromMinor(-cents(row.averageShipping)),
        });
      }
      expect(app.countries.length).toBe(rc.rows.length);
      // Товари: валовий точно, з розподілом; приховані неповні.
      const variantOf = (p: string) => ids.variants.get(p)!;
      const rp = productRanking(sc.journal, sc.lines, { ...o, top: 100, showIncomplete: true });
      const mine = await loadProductRanking(ctx(), { ...P, currency, top: 100, showIncomplete: true });
      const mineRows = [...mine.rows];
      expect(mineRows.length).toBe(rp.rows.length);
      for (const row of rp.rows) {
        const m = mineRows.find((x) => x.key === variantOf(row.productId))!;
        expect(m, row.productId).toBeDefined();
        expect({ nr: s(m.netRevenue), cogs: s(m.cogs), gross: s(m.gross), margin: m.margin, alloc: s(m.allocatedCosts), after: s(m.grossAfterAllocation), complete: m.complete }, `${seed} ${row.productId}`).toEqual({
          nr: row.netRevenue,
          cogs: row.cogs,
          gross: row.gross,
          margin: row.margin,
          alloc: row.allocatedCosts,
          after: row.grossAfterAllocation,
          complete: row.complete,
        });
      }
      const hidden = await loadProductRanking(ctx(), { ...P, currency, top: 100 });
      expect(hidden.hidden.map((h) => h.key).sort()).toEqual(rp.hiddenIncomplete.map(variantOf).sort());
      // Σ розподілених частин = Σ розподілених моделлю (точно, allocateMinor, без загублених копійок).
      const allocated = mineRows.reduce((a, x) => a + x.allocatedCosts, 0n);
      const refAllocated = rp.rows.reduce((a, x) => a + cents(x.allocatedCosts), 0n);
      expect(allocated).toBe(refAllocated);
      // Моделі й кольори (модель групує за model × color — додаємо її рядки за моделлю та за кольором).
      const mc = modelColorRanking(sc.journal, sc.lines, o);
      const byModel = new Map<string, { nr: bigint; g: bigint }>();
      const byColor = new Map<string, { nr: bigint; g: bigint }>();
      for (const x of mc) {
        for (const [map, key] of [
          [byModel, x.model || "__none__"],
          [byColor, x.color || "__none__"],
        ] as const) {
          const cur = map.get(key) ?? { nr: 0n, g: 0n };
          cur.nr += cents(x.netRevenue);
          cur.g += cents(x.gross);
          map.set(key, cur);
        }
      }
      for (const [rows, ref] of [
        [mine.models, byModel],
        [mine.colors, byColor],
      ] as const) {
        expect(rows.length).toBe(ref.size);
        for (const g of rows) {
          const want = ref.get(g.key)!;
          expect([g.netRevenue, g.gross], `${seed} ${g.key}`).toEqual([want.nr, want.g]);
        }
      }
    });
  }
});

describe("I5: forecast §12.3 inputs and result = model (forecastInputsFromJournal + forecast)", () => {
  for (const seed of SEEDS.slice(0, 8)) {
    it(`seed ${seed}`, async () => {
      const { sc } = await load(seed, true, [22, 34]);
      const today = "2026-12-01";
      const currency = "UAH";
      const first = sc.journal.orders.filter((m) => (m.state === "final" || m.state === "preliminary" || m.state === "incomplete") && m.recognizedOn).map((m) => m.recognizedOn!).sort()[0] ?? today;
      const refIn = forecastInputsFromJournal(sc.journal, today, currency, { rates: sc.rates, opts: { mode: "production" } }, { firstDataOn: first });
      const app = await loadFinanceForecast(ctx(), { currency, asOf: today });
      expect(app.inputs.historyDays).toBe(refIn.historyDays);
      expect(app.inputs.recognizedOrders).toBe(refIn.recognizedOrders);
      expect(app.inputs.windowNR).toBe(refIn.windowNR);
      expect(app.inputs.monthNRToYesterday).toBe(refIn.monthNRToYesterday);
      for (const g of ["cogs", "shipping", "packaging", "fees", "partners"] as const) {
        expect({ ...app.inputs.variable[g] }, `${seed} ${g}`).toEqual({ ...refIn.variable[g] });
      }
      for (const g of ["advertising", "platform", "taxes", "salaries", "services", "other"] as const) {
        expect([...app.inputs.fixed[g].months], `${seed} ${g}`).toEqual([...refIn.fixed[g].months]);
      }
      const ref = refForecast(refIn);
      expect(app.result.status).toBe(ref.status);
      expect(s(app.result.currentMonthRevenue)).toBe(ref.currentMonthRevenue);
      expect(s(app.result.nextMonth.revenue)).toBe(ref.nextMonth.revenue);
      expect(s(app.result.nextMonth.profit)).toBe(ref.nextMonth.profit);
      expect([...app.result.nextMonth.missing].sort()).toEqual([...ref.nextMonth.missing].sort());
      for (const g of ["cogs", "shipping", "packaging", "fees", "partners"] as const) expect(s(app.result.nextMonth.variable[g])).toBe(ref.nextMonth.variable[g]);
    });
  }
});

describe("I5 with missing rates: orders with an entry without a rate are kept out of averages (shown separately)", () => {
  for (const seed of [SEEDS[0]! * 3, SEEDS[1]! * 3, SEEDS[2]! * 3]) {
    it(`seed ${seed}`, async () => {
      const { sc } = await load(seed, false);
      const ctxRef = { rates: sc.rates, opts: { mode: "production" as const } };
      const app = await loadPeriodOrders(ctx(), { ...P, currency: "UAH" });
      // Очікування: замовлення періоду, у яких запис, що впливає на прибуток, або прогноз (враховний / «оцінка») без курсу.
      const forecastCounted = (f: RefForecast) => {
        const m = sc.journal.orders.find((x) => x.orderId === f.orderId)!;
        return f.component === "revenue" ? f.basis === "order_snapshot" : m.state === "preliminary";
      };
      const bad = new Set<string>();
      for (const e of sc.journal.entries) {
        if (e.orderId && affectsProfit(e.category) && convert(cents(e.amount), e.currency, "UAH", e.fxOn, ctxRef) === null) bad.add(e.orderId);
      }
      for (const f of sc.journal.forecasts) if (forecastCounted(f) && convert(cents(f.amount), f.currency, "UAH", f.fxOn, ctxRef) === null) bad.add(f.orderId);
      const ofPeriod = sc.journal.orders.filter((m) => (m.state === "final" || m.state === "preliminary" || m.state === "incomplete") && m.recognizedOn! >= P.from && m.recognizedOn! <= P.to);
      const expected = ofPeriod.filter((m) => bad.has(m.orderId)).length;
      expect(app.averageCheck.unconvertedOrders).toBe(expected);
      // Решта = модель над журналом без цих замовлень.
      const kept: RefJournal = { entries: sc.journal.entries, forecasts: sc.journal.forecasts, orders: sc.journal.orders.filter((m) => !bad.has(m.orderId)) };
      const ac = averageCheck(kept, { ...P, currency: "UAH", ctx: ctxRef });
      expect({ fact: s(app.averageCheck.fact), n: app.averageCheck.factOrders, est: s(app.averageCheck.withEstimates) }).toEqual({ fact: ac.fact, n: ac.factOrders, est: ac.withEstimates });
      const ap = averageOrderProfit(kept, { ...P, currency: "UAH", ctx: ctxRef });
      expect({ fact: s(app.averageOrderProfit.fact), fc: s(app.averageOrderProfit.forecast) }).toEqual({ fact: ap.fact, fc: ap.forecast });
    });
  }
});

describe("I5 generator is not vacuous (model-only tally over the seeds)", () => {
  it("covers «—» profit, period margin below 90 %, missing rates, hidden products, forecast ok/insufficient and missing groups", () => {
    const seen = { incompleteForecast: 0, factDash: 0, marginNull: 0, marginOk: 0, unconverted: 0, hidden: 0, estimate: 0, late: 0, prelimForecast: 0, forecastOk: 0, forecastInsufficient: 0, forecastProfit: 0, forecastMissing: 0 };
    for (const seed of SEEDS) {
      for (const fullRates of [true, false]) {
        const sc = scenario(seed, { fullRates });
        const o = { ...P, currency: "UAH", ctx: { rates: sc.rates, opts: { mode: "production" as const } } };
        const r = pnlReport(sc.journal, o);
        if (r.profit.fact === null) seen.factDash++;
        if (r.periodMargin.fact === null && r.periodMargin.factCoveragePct !== null) seen.marginNull++;
        if (r.periodMargin.fact !== null) seen.marginOk++;
        if (r.unconverted.length) seen.unconverted++;
        if (r.estimate.orders) seen.estimate++;
        if (r.completeness.lateEntries) seen.late++;
        if (r.raw.prelimForecast !== "0.00") seen.prelimForecast++;
        if (sc.journal.forecasts.some((f) => f.component !== "revenue" && sc.journal.orders.find((m) => m.orderId === f.orderId)?.state === "incomplete")) seen.incompleteForecast++;
        if (productRanking(sc.journal, sc.lines, { ...o, top: 100 }).hiddenIncomplete.length) seen.hidden++;
      }
      if (SEEDS.indexOf(seed) < 8) {
        const sc = scenario(seed, { fullRates: true, orders: [22, 34] });
        const first = sc.journal.orders.filter((m) => (m.state === "final" || m.state === "preliminary" || m.state === "incomplete") && m.recognizedOn).map((m) => m.recognizedOn!).sort()[0] ?? "2026-12-01";
        const f = refForecast(forecastInputsFromJournal(sc.journal, "2026-12-01", "UAH", { rates: sc.rates, opts: { mode: "production" } }, { firstDataOn: first }));
        if (f.status === "ok") seen.forecastOk++;
        else seen.forecastInsufficient++;
        if (f.nextMonth.profit !== null) seen.forecastProfit++;
        if (f.nextMonth.missing.length) seen.forecastMissing++;
      }
    }
    expect(seen.factDash, JSON.stringify(seen)).toBeGreaterThan(0);
    expect(seen.marginNull).toBeGreaterThan(0);
    expect(seen.marginOk).toBeGreaterThan(0);
    expect(seen.unconverted).toBeGreaterThan(0);
    expect(seen.hidden).toBeGreaterThan(0);
    expect(seen.estimate).toBeGreaterThan(0);
    expect(seen.late).toBeGreaterThan(0);
    expect(seen.prelimForecast).toBeGreaterThan(0);
    expect(seen.forecastOk).toBeGreaterThan(0);
    expect(seen.forecastMissing).toBeGreaterThan(0);
    expect(seen.incompleteForecast).toBeGreaterThan(0);
  });
});
