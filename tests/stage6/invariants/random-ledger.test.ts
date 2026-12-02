/**
 * Етап 6, WP12b (крок S3): інваріанти §20.2 на ВИПАДКОВИХ сценаріях із зерном (власний генератор mulberry32, без нової
 * залежності; зерно — у назві тесту й у кожному повідомленні; інші зерна — I_SEEDS=1,2,3), прогнаних через СПРАВЖНІ
 * сервіси на справжній базі: факти замовлень (знижки, податок, доставка, часткові повернення в наступному місяці, зміни
 * замовлення, chargeback, партнерські коди, рахунки перевізника, оцінки складу, кілька шлюзів і правил комісій) →
 * syncOrderFinance (WP4) у кожній контрольній точці; витрати й доходи в UAH / EUR / USD з виправленням і анулюванням (WP6);
 * обмін валюти (WP1); спроба закриття жовтня з чек-листом (WP6 → WP8 → знімки) і пізні факти після закриття.
 * Перевірки:
 *  - I3: повтор КОЖНОГО шляху (синхронізація всіх замовлень, ті самі operationId витрат і обміну, довантаження оцінки
 *    з нуля, повторна синхронізація після довантаження) не додає й не сторнує жодного запису;
 *  - I4: прибуток картки замовлення (вид і значення) = модель orderCard над сирими рядками застосунку;
 *  - I5 / I8: P&L застосунку (наживо) = модель pnlReport на тих самих рядках для місяців і діапазонів у UAH / EUR / USD
 *    (довідкові категорії — знижки, податок — є в журналі, але в прибуток не входять);
 *  - I12: після закриття жовтня набір записів жовтня не змінюється (пізні факти — у наступні місяці), звіт жовтня = знімок;
 *  - I13: Σ «Факт» карток остаточних замовлень + записи періоду = «Факт» P&L за весь діапазон;
 *  - I14: кожна пара (запис, сторно) — та сама дата курсу, і сума сконвертованих = 0 у кожній валюті показу;
 *  - «немає даних ≠ 0»: неповне замовлення — прибуток null («hidden»), P&L без остаточних — «Факт» null;
 *  - I19: жоден фінансовий шлях не створює issues.
 * PGlite; TEST_DATABASE_URL — PostgreSQL 16 (кожен файл — власна тимчасова база).
 */
import { randomUUID } from "node:crypto";
import { and, count, eq, isNotNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { financeEntries, issues } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { PROFIT_CATEGORIES } from "~/domain/finance";
import { ensureValuationBackfill } from "~/modules/costing/backfill.server";
import { createExpense, replaceExpense, voidExpense, type ExpenseInput } from "~/modules/expenses/expenses.server";
import { loadLivePnlTotal, loadPnlRange } from "~/modules/finance-analytics/pnl.server";
import { summarizePart } from "~/modules/finance-analytics/pnl-part";
import { saveFinanceSettings } from "~/modules/finance/core/settings.server";
import { closeMonth, confirmMonthItems, confirmItemEntries } from "~/modules/finance/periods/periods.server";
import { CONFIRM_ITEMS } from "~/modules/finance/periods/checklist";
import { createFxConversion } from "~/modules/fx/conversions.server";
import { convertAmount } from "~/modules/fx/convert";
import { rateFor } from "~/modules/fx/rate-for.server";
import { loadOrderFinanceCard } from "~/modules/order-finance/card.server";
import { syncOrderFinanceAt } from "~/modules/order-finance/sync.server";
import { addDays, eachDay } from "~/lib/periods";
import { toMinor } from "~/lib/decimal";
import { pnlReport, orderCard, profitByStates, type RefOrderFacts, type RefRate } from "../reference/model";
import { appJournal, appRates, GoldenOrder, money, openGoldenEnv, prodCtx, type GoldenEnv } from "../golden/helpers";

const SEEDS = (process.env.I_SEEDS ?? "20261201,7,4242,11").split(",").map((s) => Number(s.trim())).filter((n) => Number.isSafeInteger(n));
const DISPLAY = ["UAH", "EUR", "USD"] as const;
const FINAL_AT = "2026-12-28T10:00:00Z";
const CLOSE_AT = "2026-11-12T10:00:00Z";

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Rng = () => number;
const int = (r: Rng, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
const chance = (r: Rng, p: number) => r() < p;
const amt = (cents: number) => (cents / 100).toFixed(2);
const at = (day: string, hhmm = "08:00") => `${day}T${hhmm}:00Z`;

interface Scenario {
  shop: "EUR" | "UAH";
  rates: RefRate[];
  orders: RefOrderFacts[];
  partnerCodeOf: Map<string, string>;
  expenses: Array<{ input: Omit<ExpenseInput, "operationId">; enteredAt: string; replaceAt?: string; voidAt?: string }>;
  fx: { day: string; sold: string; bought: string } | null;
}

/** Детермінований сценарій зерна (лише вигадані дані). */
function scenario(seed: number): Scenario {
  const r = mulberry32(seed);
  const shop: "EUR" | "UAH" = seed % 2 === 0 ? "EUR" : "UAH";
  const k = shop === "EUR" ? 1 : 40; // масштаб цін у валюті магазину
  const rates: RefRate[] = [];
  for (const d of eachDay({ from: "2026-09-01", to: "2026-12-31" })) {
    rates.push({ currency: "EUR", date: d, rate: (48 + r() * 1.6).toFixed(4), source: "nbu" });
    rates.push({ currency: "USD", date: d, rate: (41 + r() * 1.2).toFixed(4), source: "nbu" });
  }
  const orders: RefOrderFacts[] = [];
  const partnerCodeOf = new Map<string, string>();
  const rulesMade = new Set<string>();
  const n = 11;
  for (let i = 0; i < n; i++) {
    const id = `rnd-${seed}-${i}`;
    const placedDay = addDays("2026-10-01", int(r, 0, 58));
    const placedAt = at(placedDay);
    // Замовлення жовтня — «повні» (стають остаточними), щоб жовтень можна було закрити й перевірити I12; решта — випадкові.
    const complete = placedDay < "2026-11-01";
    const handed = complete || chance(r, 0.85) ? at(addDays(placedDay, int(r, 1, 4)), "12:00") : null;
    const products = ["pA", "pB", "pC", "pD"].sort(() => r() - 0.5).slice(0, int(r, 1, 3));
    const lines = products.map((p, j) => ({ id: `${id}-l${j}`, productId: p, quantity: int(r, 1, 2) }));
    const discount = chance(r, 0.3);
    const taxed = chance(r, 0.2);
    const sales: RefOrderFacts["sales"] = [];
    let total = 0;
    const unitNet: number[] = [];
    for (const l of lines) {
      const gross = int(r, 2000, 15000) * k * l.quantity;
      const disc = discount ? Math.round(gross / 10) : 0;
      const net = gross - disc;
      const tax = taxed ? Math.round((net * 19) / 119) : 0;
      unitNet.push(Math.round(net / l.quantity));
      total += net;
      sales.push({ id: `${id}-s-${l.id}`, agreement: "order", lineType: "PRODUCT", lineId: l.id, productId: l.productId, quantity: l.quantity, totalAmount: amt(net), taxAmount: amt(tax), ...(disc ? { discountAmount: amt(disc) } : {}), happenedAt: placedAt });
    }
    if (chance(r, 0.6)) {
      const ship = int(r, 500, 1500) * k;
      total += ship;
      sales.push({ id: `${id}-s-ship`, agreement: "order", lineType: "SHIPPING", totalAmount: amt(ship), taxAmount: "0.00", happenedAt: placedAt });
    }
    if (!complete && chance(r, 0.1) && lines[0]!.quantity > 1) {
      // Зміна замовлення до відвантаження: мінус одна одиниця першої позиції.
      const minus = unitNet[0]!;
      total -= minus;
      sales.push({ id: `${id}-s-edit`, agreement: "order_edit", lineType: "PRODUCT", lineId: lines[0]!.id, productId: lines[0]!.productId, quantity: -1, totalAmount: amt(-minus), taxAmount: "0.00", happenedAt: at(placedDay, "18:00") });
    }
    const g = complete ? 2 * int(r, 0, 1) : int(r, 0, 2);
    const gateway = g === 0 ? "shopify_payments" : g === 1 ? "PayPal" : "manual_bank";
    const fees = gateway === "shopify_payments" ? [{ id: `${id}-fee`, amount: amt(Math.round(total * 0.029) + 30 * k), currency: shop }] : [];
    const feeRule = gateway === "PayPal" && !rulesMade.has("PayPal") ? ({ kind: "percent", percentBp: 349 } as const) : gateway === "manual_bank" && !rulesMade.has("manual_bank") ? ({ kind: "no_fees" } as const) : undefined;
    if (feeRule) rulesMade.add(gateway);
    const transactions: RefOrderFacts["transactions"] = [{ id: `${id}-t`, kind: "SALE", status: "SUCCESS", amount: amt(total), processedAt: placedAt, gateway, fees }];
    const valuations: RefOrderFacts["valuations"] = [];
    const unitCost: number[] = [];
    if (handed) {
      for (const l of lines) {
        const c = int(r, 20000, 90000);
        unitCost.push(c);
        if (complete || !chance(r, 0.1)) valuations.push({ id: `${id}-v-${l.id}`, kind: "consume", lineId: l.id, productId: l.productId, quantity: l.quantity, value: amt(c * l.quantity), currency: "UAH", occurredAt: handed });
      }
      if (complete || chance(r, 0.7)) valuations.push({ id: `${id}-pk`, kind: "material", quantity: 1, value: amt(int(r, 1000, 4000)), currency: "UAH", occurredAt: handed });
    }
    const waybills: RefOrderFacts["waybills"] = [];
    const invoiceLines: RefOrderFacts["invoiceLines"] = [];
    let ownerMark: RefOrderFacts["shippingOwnerMark"];
    if (handed && (complete || chance(r, 0.85))) {
      const est = int(r, 30000, 70000);
      waybills.push({ id: `${id}-wb`, source: "app", number: `2045${String(seed).slice(-4)}${String(i).padStart(6, "0")}`, country: "DE", chargeableWeightGrams: int(r, 500, 3000), frozenForecast: { basis: "carrier_reported", amount: amt(est), currency: "UAH" } });
      if (complete || chance(r, 0.55)) invoiceLines.push({ id: `${id}-il`, waybillId: `${id}-wb`, documentId: `inv-${seed}-${i}`, chargeType: "delivery", amount: amt(est + int(r, -6000, 8000)), currency: "UAH", serviceDate: handed.slice(0, 10), importedAt: at(addDays(handed.slice(0, 10), complete ? int(r, 3, 12) : int(r, 6, 30)), "09:00") });
    } else if (handed && chance(r, 0.5)) ownerMark = "no_shipping_cost";
    if (handed && chance(r, 0.25)) {
      // Часткове повернення (одна одиниця першої позиції) у наступні тижні; придатне — надходження за собівартістю.
      const day = addDays(handed.slice(0, 10), int(r, 8, 30));
      const back = unitNet[0]!;
      sales.push({ id: `${id}-s-ret`, agreement: "return", lineType: "PRODUCT", lineId: lines[0]!.id, productId: lines[0]!.productId, quantity: -1, totalAmount: amt(-back), taxAmount: "0.00", happenedAt: at(day, "10:00") });
      transactions.push({ id: `${id}-t-ref`, kind: "REFUND", status: "SUCCESS", amount: amt(back), processedAt: at(day, "10:00"), gateway });
      if (unitCost[0] && chance(r, 0.6)) valuations.push({ id: `${id}-v-ret`, kind: "return", lineId: lines[0]!.id, productId: lines[0]!.productId, quantity: 1, value: amt(unitCost[0]), currency: "UAH", occurredAt: at(addDays(day, 2), "10:00") });
    }
    const disputes: RefOrderFacts["disputes"] = handed && !complete && chance(r, 0.07) ? [{ id: `${id}-dsp`, outcome: "lost", decidedOn: addDays(handed.slice(0, 10), 20), disputed: amt(total), reversed: "0.00", fee: { amount: amt(1500 * k), currency: shop, date: addDays(handed.slice(0, 10), 20) }, enteredAt: at(addDays(handed.slice(0, 10), 20), "12:00") }] : [];
    const partnered = chance(r, 0.3);
    if (partnered) partnerCodeOf.set(id, `RND${seed}`);
    orders.push({
      id,
      currency: shop,
      country: "DE",
      placedAt,
      handedOverAt: handed,
      lines,
      sales,
      transactions,
      valuations,
      waybills,
      invoiceLines,
      ...(ownerMark ? { shippingOwnerMark: ownerMark } : {}),
      ...(feeRule ? { feeRule } : {}),
      ...(disputes.length ? { disputes } : {}),
    } as RefOrderFacts);
  }
  // Час іде вперед: замовлення створюються в порядку оформлення, а партнера (GoldenOrder створює його датою 01.09 разом
  // із першим замовленням з кодом) — разом із НАЙРАНІШИМ замовленням з кодом, до визнання будь-якого іншого.
  orders.sort((a, b) => (a.placedAt < b.placedAt ? -1 : a.placedAt > b.placedAt ? 1 : 0));
  const firstPartnered = orders.find((o) => partnerCodeOf.has(o.id));
  if (firstPartnered) Object.assign(firstPartnered, { partner: { partnerId: "p-rnd", rateBp: 1000, holdDays: 30 } });
  const cats = ["advertising", "services", "salaries", "other_income", "bank_fees"] as const;
  const expenses: Scenario["expenses"] = [];
  for (let i = 0; i < 6; i++) {
    const category = cats[int(r, 0, cats.length - 1)]!;
    const currency = (["UAH", "EUR", "USD"] as const)[int(r, 0, 2)]!;
    const day = addDays("2026-10-02", int(r, 0, 55));
    const amount = currency === "UAH" ? amt(int(r, 50000, 900000)) : amt(int(r, 1000, 30000));
    expenses.push({
      input: { category, amount, currency, dateMode: "single", expenseDate: day, ...(category === "advertising" ? { channel: "meta" } : {}), description: `Вигадано ${seed}-${i}` },
      enteredAt: at(addDays(day, int(r, 0, 3)), "09:00"),
      ...(i === 1 ? { replaceAt: at(addDays(day, 6), "09:00") } : {}),
      ...(i === 2 ? { voidAt: at(addDays(day, 8), "09:00") } : {}),
    });
  }
  const fxDay = addDays("2026-10-05", int(r, 0, 40));
  const sold = int(r, 50000, 200000);
  return { shop, rates, orders, partnerCodeOf, expenses, fx: { day: fxDay, sold: amt(sold), bought: amt(Math.round(sold * (47 + r() * 2))) } };
}

/** Відбиток журналу: кількість і відсортовані ключі (будь-який новий запис / сторно змінює його). */
async function fingerprint(env: GoldenEnv) {
  const rows = await env.db.select({ key: financeEntries.idempotencyKey, amount: financeEntries.amount }).from(financeEntries);
  return { n: rows.length, keys: rows.map((x) => `${x.key}=${x.amount}`).sort() };
}

/** Зерна, у яких жовтень вдалося закрити (I12 не порожній). */
const closedSeeds: number[] = [];
const blockedInfo: Record<number, unknown> = {};
const seenStates = new Set<string>();

for (const seed of SEEDS) {
  describe(`random ledger, seed ${seed}`, () => {
    let env: GoldenEnv;
    let sc: Scenario;
    const os = new Map<string, GoldenOrder>();
    const expenseIds: string[] = [];
    const expenseOps: string[] = [];
    let fxOp = "";
    let closed = false;
    let closedAt = "";
    let octoberIdsAtClose: string[] = [];
    let octoberProfitAtClose: { uah: string | null; eur: string | null } = { uah: null, eur: null };
    let issuesBefore = 0;
    const msg = (s: string) => `seed ${seed}: ${s}`;

    const octoberIds = async () =>
      (await env.db.select({ id: financeEntries.id, d: financeEntries.recognizedOn }).from(financeEntries))
        .filter((e) => e.d >= "2026-10-01" && e.d <= "2026-10-31")
        .map((e) => e.id)
        .sort();

    beforeAll(async () => {
      sc = scenario(seed);
      env = await openGoldenEnv(sc.rates);
      issuesBefore = Number((await env.db.select({ c: count() }).from(issues))[0]!.c);
      await saveFinanceSettings(prodCtx(env, "2026-09-30T08:00:00Z"), { displayCurrencies: [...DISPLAY] }, { reason: `seed ${seed}` });
      const checkpoints = [...eachDay({ from: "2026-10-01", to: "2026-12-24" })].filter((_, i) => i % 4 === 0).map((d) => at(d, "20:00"));
      checkpoints.push(FINAL_AT);
      for (const t of checkpoints) {
        for (const ref of sc.orders) {
          if (ref.placedAt > t) continue;
          let o = os.get(ref.id);
          if (!o) {
            o = new GoldenOrder(env, ref, sc.partnerCodeOf.has(ref.id) ? { partnerCode: sc.partnerCodeOf.get(ref.id)! } : {});
            await o.create();
            os.set(ref.id, o);
          }
          await o.advance(t);
        }
        for (const [i, e] of sc.expenses.entries()) {
          if (expenseIds[i] === undefined && e.enteredAt <= t) {
            const op = randomUUID();
            const res = await createExpense(prodCtx(env, e.enteredAt), { ...e.input, operationId: op });
            expenseIds[i] = res.id;
            expenseOps[i] = op;
          }
          if (e.replaceAt && expenseIds[i] && e.replaceAt <= t && !expenseOps[i]!.startsWith("replaced:")) {
            const res = await replaceExpense(prodCtx(env, e.replaceAt), { ...e.input, amount: (Number(e.input.amount) * 0.9).toFixed(2), expenseId: expenseIds[i]!, operationId: randomUUID(), reason: "Виправлення суми (вигадано)" });
            expenseIds[i] = res.id;
            expenseOps[i] = `replaced:${expenseOps[i]}`;
          }
          if (e.voidAt && expenseIds[i] && e.voidAt <= t && !expenseOps[i]!.startsWith("voided:")) {
            await voidExpense(prodCtx(env, e.voidAt), { expenseId: expenseIds[i]!, reason: "Помилковий запис (вигадано)" });
            expenseOps[i] = `voided:${expenseOps[i]}`;
          }
        }
        if (sc.fx && !fxOp && at(sc.fx.day, "20:00") <= t) {
          fxOp = randomUUID();
          await createFxConversion(prodCtx(env, at(sc.fx.day, "20:00")), { operationId: fxOp, occurredOn: sc.fx.day, soldAmount: sc.fx.sold, soldCurrency: "EUR", boughtAmount: sc.fx.bought, boughtCurrency: "UAH" });
        }
        if (t >= CLOSE_AT && !closed) {
          // Спроба закриття жовтня (повторюється в кожній точці, доки чек-лист блокує): усі ☐ — за журналом
          // («внесено», якщо записи є; інакше «за місяць немає»).
          const ctx = prodCtx(env, t);
          const values: Record<string, string> = {};
          for (const item of CONFIRM_ITEMS) {
            if (item === "packaging_total_accounted") continue;
            values[item] = (await confirmItemEntries(env.db, "2026-10-01", item)) > 0 ? "entered" : "none_this_month";
          }
          try {
            await confirmMonthItems(ctx, { month: "2026-10-01", values, reason: `seed ${seed}` });
            await closeMonth(ctx, { month: "2026-10-01" });
            closed = true;
            closedAt = t;
            closedSeeds.push(seed);
            octoberIdsAtClose = await octoberIds();
            const oct = async (c: string) => money(summarizePart((await loadPnlRange(ctx, { from: "2026-10-01", to: "2026-10-31", currency: c })).total).profitFact);
            octoberProfitAtClose = { uah: await oct("UAH"), eur: await oct("EUR") };
          } catch (e) {
            // Чек-лист блокує, поки є неостаточні замовлення жовтня (§3.4) — інших причин відмови бути не може.
            const code = (e as { code?: string }).code;
            expect(["financeExpenses.error.checklistBlocked"], msg(`close refused for an unexpected reason ${String(e)}`)).toContain(code);
          }
        }
      }
    }, 600_000);

    afterAll(async () => {
      await env?.close();
    });

    it("the scenario is not vacuous: recognized orders in several states, reversals, memo entries, late entries", async () => {
      const j = await appJournal(env.db);
      const states = new Set(j.orders.map((m) => m.state));
      expect(j.orders.length, msg("orders")).toBe(sc.orders.length);
      expect([...states].filter((s) => ["final", "preliminary", "incomplete"].includes(s)).length, msg(`states ${[...states]}`)).toBeGreaterThanOrEqual(1);
      for (const st of states) seenStates.add(st);
      expect(j.entries.some((e) => e.reversesKey !== null), msg("reversals")).toBe(true);
      expect(j.entries.some((e) => !(PROFIT_CATEGORIES as readonly string[]).includes(e.category)), msg("memo entries")).toBe(true);
    });

    it("I3: replaying every posting path adds and reverses nothing", async () => {
      const before = await fingerprint(env);
      const ctx = prodCtx(env, FINAL_AT);
      for (const o of os.values()) await env.db.transaction((tx) => syncOrderFinanceAt(tx, SYSTEM_ACTOR, o.orderId, { now: new Date(FINAL_AT) }));
      for (const [i, e] of sc.expenses.entries()) {
        const op = expenseOps[i]!.replace(/^(replaced|voided):/, "");
        const again = await createExpense(prodCtx(env, e.enteredAt), { ...e.input, operationId: op });
        expect(again.duplicate, msg(`expense ${i} replay`)).toBe(true);
      }
      if (sc.fx) expect((await createFxConversion(ctx, { operationId: fxOp, occurredOn: sc.fx.day, soldAmount: sc.fx.sold, soldCurrency: "EUR", boughtAmount: sc.fx.bought, boughtCurrency: "UAH" })).duplicate, msg("fx replay")).toBe(true);
      await ensureValuationBackfill(env.db);
      for (const o of os.values()) await env.db.transaction((tx) => syncOrderFinanceAt(tx, SYSTEM_ACTOR, o.orderId, { now: new Date(FINAL_AT) }));
      const after = await fingerprint(env);
      expect(after.n, msg("entry count")).toBe(before.n);
      expect(after.keys, msg("entry keys")).toEqual(before.keys);
    });

    it("I4 + «no data is not 0»: every order card profit (kind and value, UAH and EUR) = the model's orderCard on the app's own rows", async () => {
      const j = await appJournal(env.db);
      const rates = await appRates(env.db);
      for (const o of os.values()) {
        for (const cur of ["UAH", "EUR"]) {
          const card = (await loadOrderFinanceCard(prodCtx(env, FINAL_AT), o.orderId, { currency: cur }))!;
          const ref = orderCard(j, o.orderId, cur, { rates });
          const meta = j.orders.find((m) => m.orderId === o.orderId)!;
          if (!["final", "preliminary", "incomplete"].includes(meta.state)) continue;
          expect({ kind: card.profit.kind, value: card.profit.value }, msg(`${o.ref.id} ${cur} (${meta.state})`)).toEqual({ kind: ref.profit.kind, value: ref.profit.value });
          if (meta.state === "incomplete") expect(card.profit.value, msg(`${o.ref.id} incomplete → null`)).toBeNull();
        }
      }
    });

    it("I5 / I8: the live P&L (months and ranges, UAH / EUR / USD) = the model pnlReport on the same rows; memo categories never in profit", async () => {
      const j = await appJournal(env.db);
      const rates = await appRates(env.db);
      for (const range of [
        { from: "2026-10-01", to: "2026-10-31" },
        { from: "2026-11-01", to: "2026-11-30" },
        { from: "2026-12-01", to: "2026-12-31" },
        { from: "2026-10-01", to: "2026-12-31" },
        { from: "2026-10-15", to: "2026-11-14" },
      ]) {
        for (const cur of DISPLAY) {
          const app = summarizePart(await loadLivePnlTotal(prodCtx(env, FINAL_AT), { ...range, currency: cur }));
          const ref = pnlReport(j, { ...range, currency: cur, ctx: { rates } });
          const label = msg(`${range.from}..${range.to} ${cur}`);
          expect(
            { fact: money(app.profitFact), forecast: money(app.profitForecast), turnover: money(app.turnover), nr: money(app.netRevenue), orders: app.coverage.orders, final: app.coverage.final, incomplete: app.coverage.incomplete, gross: money(app.grossProfit.value) },
            label,
          ).toEqual({ fact: ref.profit.fact, forecast: ref.profit.forecast, turnover: ref.turnover, nr: ref.netRevenue, orders: ref.completeness.orders, final: ref.completeness.final, incomplete: ref.completeness.incomplete, gross: ref.grossProfit.value });
          if (app.coverage.orders > 0 && app.coverage.final === 0) expect(app.profitFact, label).toBeNull();
        }
      }
    });

    it("I13: Σ «Факт» of final order cards + period entries = the P&L «Факт» over the whole range (UAH)", async () => {
      const range = { from: "2026-10-01", to: "2026-12-31" };
      const sum = summarizePart(await loadLivePnlTotal(prodCtx(env, FINAL_AT), { ...range, currency: "UAH" }));
      let cards = 0n;
      for (const o of os.values()) {
        const card = (await loadOrderFinanceCard(prodCtx(env, FINAL_AT), o.orderId, { currency: "UAH" }))!;
        if (card.profit.kind === "fact" && card.profit.value !== null) cards += toMinor(card.profit.value);
      }
      if (cards + sum.periodItems !== sum.factValue) {
        // Діагностика: на кожне замовлення — стан, «Факт» картки, Σ записів, що впливають на прибуток (модель).
        const j = await appJournal(env.db);
        const rates = await appRates(env.db);
        const rows: string[] = [];
        for (const o of os.values()) {
          const card = (await loadOrderFinanceCard(prodCtx(env, FINAL_AT), o.orderId, { currency: "UAH" }))!;
          const meta = j.orders.find((m) => m.orderId === o.orderId)!;
          const ref = orderCard(j, o.orderId, "UAH", { rates });
          const sub = { ...j, entries: j.entries.filter((e) => e.orderId === o.orderId) };
          const bs = profitByStates(sub, { ...range, currency: "UAH", ctx: { rates } });
          const outside = sub.entries.filter((e) => e.recognizedOn < range.from || e.recognizedOn > range.to).map((e) => `${e.category}@${e.recognizedOn}`);
          rows.push(`${o.ref.id} ${meta.state}/${meta.recognizedOn} card=${card.profit.kind}:${card.profit.value} model=${ref.profit.kind}:${ref.profit.value} byStates=${JSON.stringify(bs)} outside=${outside.join(",")}`);
        }
        const byStates = profitByStates(j, { ...range, currency: "UAH", ctx: { rates } });
        throw new Error(msg(`I13 ${money(cards)} + ${money(sum.periodItems)} ≠ ${money(sum.factValue)}; model by states ${JSON.stringify(byStates)}\n${rows.join("\n")}`));
      }
      expect(money(cards + sum.periodItems), msg("I13")).toBe(money(sum.factValue));
    });

    it("I14: every (entry, reversal) pair has the same rate date and nets to exactly 0 in every display currency", async () => {
      const rev = alias(financeEntries, "i14_rev");
      const pairs = await env.db
        .select({ a: financeEntries, r: rev })
        .from(financeEntries)
        .innerJoin(rev, eq(rev.reversesEntryId, financeEntries.id))
        .where(isNotNull(rev.reversesEntryId));
      expect(pairs.length, msg("pairs")).toBeGreaterThan(0);
      const scaled = async (c: string, d: string) => {
        const x = await rateFor(env.db, c, d, { mode: "production", fallbackDays: 7 });
        return x.ok ? x.scaled : null;
      };
      for (const { a, r } of pairs) {
        expect([r.fxOn, r.currency, BigInt(r.amount.replace(".", "")) + BigInt(a.amount.replace(".", ""))], msg(`pair ${a.idempotencyKey}`)).toEqual([a.fxOn, a.currency, 0n]);
        for (const cur of DISPLAY) {
          const px = await scaled(a.currency.trim(), a.fxOn);
          const py = await scaled(cur, a.fxOn);
          if (px === null || py === null) continue;
          const x = convertAmount(a.amount, a.currency.trim(), cur, px, py);
          const y = convertAmount(r.amount, r.currency.trim(), cur, px, py);
          expect(BigInt(x.replace(".", "")) + BigInt(y.replace(".", "")), msg(`pair ${a.idempotencyKey} in ${cur}`)).toBe(0n);
        }
      }
    });

    it("I12: after the October close no entry lands in October; the October report stays the snapshot", async () => {
      if (!closed) {
        const j = await appJournal(env.db);
        blockedInfo[seed] = j.orders.filter((m) => m.recognizedOn && m.recognizedOn < "2026-11-01").map((m) => [m.state, Object.entries(m.components ?? {}).filter(([, c]) => !["actual", "zero_confirmed", "not_applicable"].includes(c!.state)).map(([k, c]) => `${k}:${c!.state}`)]);
      }
      // Не закрито (у жовтні лишилося неостаточне замовлення) — місяць відкритий, пізні завершення датами жовтня дозволені.
      if (!closed) return;
      expect(octoberIdsAtClose.length, msg(`October had entries (closed ${closedAt})`)).toBeGreaterThan(0);
      expect(await octoberIds(), msg("October entry set")).toEqual(octoberIdsAtClose);
      {
        const ctx = prodCtx(env, FINAL_AT);
        for (const [cur, v] of [
          ["UAH", octoberProfitAtClose.uah],
          ["EUR", octoberProfitAtClose.eur],
        ] as const) {
          const r = await loadPnlRange(ctx, { from: "2026-10-01", to: "2026-10-31", currency: cur });
          expect(r.months[0]?.source, msg(`October ${cur} source`)).toBe("snapshot");
          expect(money(summarizePart(r.total).profitFact), msg(`October ${cur}`)).toBe(v);
        }
      }
    });

    it("I19: no finance path created an issue (the staff problem counter is unchanged)", async () => {
      const after = Number((await env.db.select({ c: count() }).from(issues))[0]!.c);
      expect(after, msg("issues")).toBe(issuesBefore);
      const late = await env.db.select({ c: count() }).from(financeEntries).where(and(eq(financeEntries.isLate, true)));
      expect(Number(late[0]!.c) >= 0).toBe(true);
    });
  });
}

describe("random ledger: the generator exercises the month close", () => {
  it.skipIf(process.env.I_SEEDS !== undefined)("at least one default seed closes October (I12 is not vacuous)", () => {
    expect(closedSeeds.length, `blocked: ${JSON.stringify(blockedInfo)}`).toBeGreaterThan(0);
    // Усі три стани визнаних замовлень трапляються (правило повноти перевірено не на одному стані).
    for (const st of ["final", "preliminary", "incomplete"]) expect([...seenStates], st).toContain(st);
  });
});
