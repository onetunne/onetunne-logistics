/**
 * Етап 6, WP6: інваріант I16 (§10.3, §20.2) на випадкових наборах (власний генератор із зерном, без нової залежності):
 * жоден (вимір, місяць) не дає в «≈ Прогноз» водночас прогноз замовлення і суму періоду без позначки «окрема».
 * Перевіряється для кожної діючої суми з covers_forecast:
 * - кожне придатне замовлення виміру й вікна з прогнозом > 0 і без фактичного складника покрите часткою ПОТОЧНОЇ версії;
 * - сума має або частки (Σ = сума точно, жодного запису exp:), або — без кандидатів — один запис періоду;
 * - замовлення, вже фактичні з іншого джерела, скасовані, тестові, поза виміром чи вікном — не покриті;
 * - «окрема» витрата (з причиною) часток не має й проводиться записом періоду.
 *
 * CI2: набір — СПРАВЖНІ потоки. Стан замовлення робить WP4 (syncOrderFinance) з доказів (передане відправлення /
 * скасування / тестове), прогнози-ваги — правило шлюзу (1 % оплати, saveFeeRule), «уже фактична» комісія — рядок
 * TransactionFee оплати цього шлюзу. До набору додано РОЗДІЛЕНІ оплати (Shopify Payments з комісією + оплата шлюзу без
 * рядків): частина шлюзу не фактична — кандидат суми цього шлюзу, частина Shopify Payments — рядки Shopify (запис fee:
 * не чіпається) і НЕ кандидат суми Shopify Payments. Властивість «рівно один раз»: для кожної пари (замовлення, шлюз,
 * місяць) з прогнозом — або частка суми періоду, або прогноз, що рахується (лише без покриття), або рядки комісії Shopify.
 * Огляд CI2: частина — (шлюз, вид комісії); замовлення можуть мати ДРУГУ непокриту оплату іншого шлюзу, PayPal має ще
 * платформне правило (2 %) і суми platform_fees. Перевіряється ПО ЧАСТИНАХ: Σ прогнозу, що рахується, = Σ прогнозів
 * частин без частки (кожна частина — рівно один раз), а частки кожної суми ∝ прогнозу її частини (незалежна модель
 * WP12a allocatePeriodSum, найбільші остачі). Кожне зерно має визнане розділене замовлення (перевірка запису fee:).
 */
import { and, eq, isNull, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { financeEntries, financeExpenseAllocations, financeExpenses, orderFinance, orderFinanceForecasts, orders as ordersTable } from "~/db/schema";
import { coveringStatusForOrder } from "~/modules/expenses/allocation.server";
import { createExpense, recalculateAllocation } from "~/modules/expenses/expenses.server";
import { isForecastCounted } from "~/modules/order-finance/components";
import { parseOrderComponents } from "~/modules/finance/core/states";
import type { TestEnv } from "../../helpers";
import { allocatePeriodSum, type PeriodSumTarget } from "../reference/model";
import { activeEntriesOf, ctxAt, ensureFeeRule, op, openEnv, realOrder, sumMinor, type RealPayment } from "./helpers";

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const GATEWAYS = ["paypal", "stripe", "liqpay"] as const;
const SHOPIFY = "shopify_payments";
const MONTHS = ["2026-08", "2026-09"] as const;

/** Платформне правило (Shopify за сторонній шлюз) — лише PayPal, 2 % оплати. */
const PLATFORM_GATEWAY = "paypal";

interface Gen {
  id: string;
  gateway: string;
  month: string;
  /** Прогноз частини шлюзу (1 % оплати шлюзу), соті частки; 0 — безкоштовне замовлення без оплати. */
  forecast: bigint;
  state: "open" | "recognized" | "closed_unrecognized";
  /** Комісія оплати шлюзу відома (рядок TransactionFee). */
  actual: boolean;
  test: boolean;
  /** Розділена оплата: ще оплата Shopify Payments з комісією. */
  split: boolean;
  /** Друга непокрита оплата іншого шлюзу (без рядків комісії) і її платіжний прогноз (1 %). */
  second: { gateway: string; forecast: bigint } | null;
}

const cents = (n: bigint) => (Number(n) / 100).toFixed(2);
type Kind = "payment" | "platform";
const CATEGORY_KIND: Record<string, Kind> = { payment_fees: "payment", platform_fees: "platform" };

/** Частини комісій генерованого замовлення без рядків Shopify: (шлюз, вид) → прогноз правила (соті частки). */
function partsOf(o: Omit<Gen, "id">): Array<{ gateway: string; kind: Kind; weight: bigint }> {
  const out: Array<{ gateway: string; kind: Kind; weight: bigint }> = [];
  const add = (gateway: string, f: bigint) => {
    out.push({ gateway, kind: "payment", weight: f });
    if (gateway === PLATFORM_GATEWAY) out.push({ gateway, kind: "platform", weight: 2n * f });
  };
  if (!o.actual) add(o.gateway, o.forecast);
  if (o.second) add(o.second.gateway, o.second.forecast);
  return out;
}

/** Справжнє замовлення генератора (оплата шлюзу; розділена — ще Shopify Payments з комісією; друга оплата іншого шлюзу). */
async function genOrder(env: TestEnv, g: Omit<Gen, "id">, day: string): Promise<string> {
  const payments: RealPayment[] = g.split ? [{ gateway: SHOPIFY, amount: "50.00", fee: "1.45" }] : [];
  if (g.forecast > 0n) payments.push({ gateway: g.gateway, amount: cents(g.forecast * 100n), ...(g.actual ? { fee: "1.00" } : {}) });
  if (g.second) payments.push({ gateway: g.second.gateway, amount: cents(g.second.forecast * 100n) });
  return realOrder(env.handle.db, {
    placedOn: `${g.month}-${day}`,
    gateway: g.gateway,
    state: g.state,
    recognizedOn: `${g.month}-${day}`,
    shopifyTest: g.test,
    // Без оплати шлюзу (прогноз 0) — безкоштовне замовлення: база правила 0 → рядка прогнозу немає.
    total: g.forecast > 0n || g.split ? "100.00" : "0.00",
    payments,
  });
}

const rev = alias(financeEntries, "i16_rev");

describe.each([11, 2026, 777])("I16 on a random data set (seed %i)", (seed) => {
  let env: TestEnv;
  const orders: Gen[] = [];
  const covering: Array<{ id: string; gateway: string; month: string; category: "payment_fees" | "platform_fees"; amount: bigint }> = [];
  let separateId = "";

  beforeAll(async () => {
    env = await openEnv();
    for (const g of GATEWAYS) await ensureFeeRule(env, g);
    await ensureFeeRule(env, PLATFORM_GATEWAY, { percent: "2", kind: "platform" });
    const r = rng(seed);
    const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
    for (let i = 0; i < 40; i++) {
      const gateway = pick(GATEWAYS);
      const month = pick(MONTHS);
      const day = String(1 + Math.floor(r() * 28)).padStart(2, "0");
      const drawn = r() < 0.2 ? 0n : BigInt(1 + Math.floor(r() * 900));
      // Перше замовлення кожного зерна — визнане розділене з оплатою шлюзу (перевірка запису fee: Shopify Payments
      // виконується для кожного зерна).
      const first = i === 0;
      const forecast = first && drawn === 0n ? 100n : drawn;
      const state = first ? "recognized" : r() < 0.15 ? "closed_unrecognized" : r() < 0.5 ? "open" : "recognized";
      const test = !first && r() < 0.08;
      const actual = !first && state === "recognized" && forecast > 0n && r() < 0.2;
      const split = first || (!actual && forecast > 0n && r() < 0.3);
      // Друга непокрита оплата іншого шлюзу (дві частини без рядків Shopify).
      const second = forecast > 0n && r() < 0.3 ? { gateway: pick(GATEWAYS.filter((x) => x !== gateway)), forecast: BigInt(1 + Math.floor(r() * 900)) } : null;
      const g = { gateway, month, forecast, state, actual, test, split, second } as const;
      orders.push({ id: await genOrder(env, g, day), ...g });
    }
    for (const gateway of GATEWAYS) {
      for (const month of MONTHS) {
        for (const category of ["payment_fees", "platform_fees"] as const) {
          // Суми платформної комісії — лише для шлюзу з платформним правилом.
          if (category === "platform_fees" && gateway !== PLATFORM_GATEWAY) continue;
          if (r() < 0.25) continue;
          const amount = BigInt(1 + Math.floor(r() * 5000));
          const e = await createExpense(ctxAt(env, "2026-11-28T10:00:00Z"), {
            operationId: op(),
            category,
            amount: cents(amount),
            currency: "EUR",
            dateMode: "single",
            expenseDate: `${month}-28`,
            gateway,
          });
          covering.push({ id: e.id, gateway, month, category, amount });
        }
      }
    }
    // Виписка Shopify Payments за місяць: частина Shopify Payments розділених оплат уже відома (рядки) — не кандидат.
    for (const month of MONTHS) {
      const e = await createExpense(ctxAt(env, "2026-11-28T10:00:00Z"), {
        operationId: op(),
        category: "payment_fees",
        amount: "3.00",
        currency: "EUR",
        dateMode: "single",
        expenseDate: `${month}-28`,
        gateway: SHOPIFY,
      });
      covering.push({ id: e.id, gateway: SHOPIFY, month, category: "payment_fees", amount: 300n });
    }
    const sep = await createExpense(ctxAt(env, "2026-11-28T10:00:00Z"), {
      operationId: op(),
      category: "payment_fees",
      amount: "5.00",
      currency: "EUR",
      dateMode: "single",
      expenseDate: "2026-08-15",
      gateway: "paypal",
      coverage: "separate",
      separateReason: "Річна плата",
    });
    separateId = sep.id;
  });
  afterAll(async () => {
    await env.close();
  });

  const sharesOfCurrent = async (expenseId: string) => {
    const db = env.handle.db;
    const [row] = await db.select().from(financeExpenses).where(eq(financeExpenses.id, expenseId));
    const shares = await db
      .select()
      .from(financeExpenseAllocations)
      .where(and(eq(financeExpenseAllocations.expenseId, expenseId), eq(financeExpenseAllocations.expenseVersion, row!.version)));
    return { row: row!, shares };
  };

  /** Частина (шлюз, вид) суми `c` у замовлення o, якщо замовлення — кандидат (непокрита оплата шлюзу, не скасоване, не тестове). */
  const partFor = (o: Gen, c: (typeof covering)[number]) =>
    o.month === c.month && o.state !== "closed_unrecognized" && !o.test ? partsOf(o).find((p) => p.gateway === c.gateway && p.kind === CATEGORY_KIND[c.category]) ?? null : null;

  it("every eligible order with a forecast of the sum's (category, gateway) part has a share of the current version; shares ∝ that part's forecast (independent model); Σ shares = sum", async () => {
    const db = env.handle.db;
    expect(covering.length).toBeGreaterThan(0);
    const placed = new Map((await db.select({ id: ordersTable.id, placedAt: ordersTable.placedAt, total: ordersTable.total }).from(ordersTable)).map((x) => [x.id, x]));
    for (const c of covering) {
      const { row, shares } = await sharesOfCurrent(c.id);
      const covered = new Set(shares.map((s) => s.orderId));
      // Розділена оплата — кандидат суми СВОГО шлюзу (частина шлюзу без рядків), а не суми Shopify Payments; друга оплата
      // — кандидат суми свого шлюзу; платформна частина — лише суми platform_fees.
      const eligible = orders.filter((o) => partFor(o, c) !== null);
      const withForecast = eligible.filter((o) => partFor(o, c)!.weight > 0n);
      const active = await activeEntriesOf(db, c.id);
      if (shares.length > 0) {
        expect(sumMinor(shares)).toBe(BigInt(Math.round(Number(row.amount) * 100)));
        expect(active.some((e) => e.idempotencyKey.startsWith(`exp:${c.id}`))).toBe(false);
        if (withForecast.length > 0) {
          // I16: кожне замовлення з прогнозом частини покрите; без прогнозу — не покрите (лишається «Немає даних»).
          for (const o of withForecast) expect(covered.has(o.id), `order with forecast ${o.id}`).toBe(true);
          for (const o of eligible.filter((x) => partFor(x, c)!.weight === 0n)) expect(covered.has(o.id)).toBe(false);
          // Частки ∝ прогнозу ЦІЄЇ частини (не всього складника): незалежна модель, порядок — дата оформлення, id.
          const targets: PeriodSumTarget[] = [...eligible]
            .sort((a, b) => placed.get(a.id)!.placedAt.getTime() - placed.get(b.id)!.placedAt.getTime() || (a.id < b.id ? -1 : 1))
            .map((o) => ({ orderId: o.id, forecast: partFor(o, c)!.weight, revenue: BigInt(Math.round(Number(placed.get(o.id)!.total) * 100)) }));
          const expected = Object.fromEntries((allocatePeriodSum(c.amount, targets) ?? []).filter((x) => x.amount !== 0n).map((x) => [x.orderId, cents(x.amount)]));
          const got = Object.fromEntries(shares.filter((x) => Number(x.amount) !== 0).map((x) => [x.orderId, x.amount]));
          expect(got, `shares of ${c.category} ${c.gateway} ${c.month}`).toEqual(expected);
        } else {
          // Прогнозів немає — розподіл за виручкою між усіма придатними.
          expect([...covered].sort()).toEqual(eligible.map((o) => o.id).sort());
        }
      } else {
        expect(eligible).toHaveLength(0);
        expect(active.map((e) => e.idempotencyKey)).toEqual([`exp:${c.id}:v1`]);
      }
      // Нічого поза виміром / вікном / придатністю.
      for (const id of covered) expect(partFor(orders.find((x) => x.id === id)!, c), `covered ${id}`).not.toBeNull();
    }
  });

  it("shares of recognized orders are posted as actual order entries; open orders' shares wait", async () => {
    const db = env.handle.db;
    for (const c of covering) {
      const { shares } = await sharesOfCurrent(c.id);
      const active = await activeEntriesOf(db, c.id);
      const posted = new Set(active.filter((e) => e.sourceType === "allocation").map((e) => e.orderId));
      for (const s of shares) {
        const o = orders.find((x) => x.id === s.orderId)!;
        const nonZero = Number(s.amount) !== 0;
        expect(posted.has(s.orderId)).toBe(nonZero && o.state === "recognized");
      }
    }
  });

  it("exactly once per (order, gateway, kind, month): a share, a counted forecast (only while uncovered) or Shopify fee rows — never two; split payments keep their Shopify Payments fee entry", async () => {
    const db = env.handle.db;
    // Частки поточних версій: замовлення → (категорія|шлюз).
    const sharedBy = new Map<string, string[]>();
    for (const c of covering) for (const s of (await sharesOfCurrent(c.id)).shares) sharedBy.set(s.orderId, [...(sharedBy.get(s.orderId) ?? []), `${c.category}|${c.gateway}`]);
    let checkedSplit = 0;
    let checkedParts = 0;
    for (const o of orders) {
      if (o.state === "closed_unrecognized" || o.test) continue;
      const [f] = await db.select().from(orderFinance).where(eq(orderFinance.orderId, o.id));
      const fees = parseOrderComponents(f!.components)?.fees ?? null;
      const rows = await db.select().from(orderFinanceForecasts).where(and(eq(orderFinanceForecasts.orderId, o.id), eq(orderFinanceForecasts.component, "fees")));
      const countedTotal = isForecastCounted("fees", fees) ? -rows.reduce((a, x) => a + BigInt(Math.round(Number(x.amount) * 100)), 0n) : 0n;
      // Кожна частина (шлюз, вид) без рядків Shopify: або частка своєї (категорії, шлюзу), або прогноз, що рахується.
      let uncovered = 0n;
      for (const p of partsOf(o)) {
        const shared = (sharedBy.get(o.id) ?? []).includes(`${p.kind === "payment" ? "payment_fees" : "platform_fees"}|${p.gateway}`);
        if (!shared) uncovered += p.weight;
        checkedParts++;
      }
      // Відкрите розділене замовлення: відома комісія Shopify Payments (1,45) до визнання — теж прогноз, що рахується.
      if (o.state === "open" && o.split) uncovered += 145n;
      expect(countedTotal, `order ${o.id} ${o.gateway} second=${JSON.stringify(o.second, (_k, v) => (typeof v === "bigint" ? String(v) : v))} shared=${JSON.stringify(sharedBy.get(o.id))} fees=${JSON.stringify(fees)}`).toBe(uncovered);
      // Відома частина (рядок Shopify основної оплати) — ні частки, ні прогнозу.
      if (o.actual) expect((sharedBy.get(o.id) ?? []).some((x) => x.endsWith(`|${o.gateway}`) && o.second?.gateway !== o.gateway)).toBe(false);
      // Сума Shopify Payments ніколи не покриває частину, що вже має рядки Shopify.
      expect((sharedBy.get(o.id) ?? []).some((x) => x.endsWith(`|${SHOPIFY}`))).toBe(false);
      if (o.split && o.state === "recognized") {
        checkedSplit++;
        const own = await db
          .select()
          .from(financeEntries)
          .where(
            and(
              eq(financeEntries.orderId, o.id),
              eq(financeEntries.sourceType, "shopify_fee"),
              isNull(financeEntries.reversesEntryId),
              notExists(db.select({ one: sql`1` }).from(rev).where(eq(rev.reversesEntryId, financeEntries.id))),
            ),
          );
        expect(own.map((e) => [e.amount, (e.details as { gateway?: string }).gateway])).toEqual([["-1.45", SHOPIFY]]);
      }
    }
    expect(checkedSplit, "recognized split-payment orders checked").toBeGreaterThan(0);
    expect(checkedParts).toBeGreaterThan(0);
    // Набір справді містить другу непокриту оплату й платформну частину.
    expect(orders.some((o) => o.second && o.state !== "closed_unrecognized" && !o.test)).toBe(true);
    expect(orders.some((o) => partsOf(o).some((p) => p.kind === "platform" && p.weight > 0n) && o.state !== "closed_unrecognized" && !o.test)).toBe(true);
  });

  it("I16 after the sum was saved: an order that later enters a covered (gateway, month) never keeps its forecast unnoticed — WP4's predicate reports it awaiting reallocation until «Recalculate»", async () => {
    const db = env.handle.db;
    const r = rng(seed + 1);
    const late: Gen[] = [];
    const gatewayCovering = covering.filter((c) => c.gateway !== SHOPIFY);
    for (let i = 0; i < 8; i++) {
      const c = gatewayCovering[Math.floor(r() * gatewayCovering.length)]!;
      const day = String(1 + Math.floor(r() * 28)).padStart(2, "0");
      const forecast = r() < 0.25 ? 0n : BigInt(1 + Math.floor(r() * 900));
      const split = forecast > 0n && r() < 0.3;
      // Пізно оформлене / імпортоване замовлення того самого виміру й місяця.
      const g = { gateway: c.gateway, month: c.month, forecast, state: "open", actual: false, test: false, split, second: null } as const;
      late.push({ id: await genOrder(env, g, day), ...g });
    }
    const statusOf = async (id: string) => (await coveringStatusForOrder(db, id, { mode: "demo", includeTestOrders: false })).filter((x) => x.component === "fees");
    for (const o of late) {
      const st = await statusOf(o.id);
      // Усі суми (категорія, шлюз) місяця, що покривають частини замовлення (платіжна; для PayPal — і платформна).
      const sums = gatewayCovering.filter((x) => x.gateway === o.gateway && x.month === o.month);
      const c = sums[0]!;
      if (o.forecast > 0n) {
        // Прогноз НЕ рахується разом із сумою: або частка, або «чекає перерахунку».
        expect(st.map((x) => [x.expenseId, x.state]).sort(), `late order ${o.id}`).toEqual(sums.map((x) => [x.id, "awaiting_reallocation"]).sort());
        // Справжній WP4 уже позначив складник: «чекає перерахунку», прогноз не рахується.
        const [f] = await db.select().from(orderFinance).where(eq(orderFinance.orderId, o.id));
        const fees = parseOrderComponents(f!.components)?.fees ?? null;
        expect(fees).toMatchObject({ state: "missing", reason: "awaiting_reallocation" });
        expect(isForecastCounted("fees", fees)).toBe(false);
      } else {
        // Без прогнозу подвійного обліку немає (частку за прогнозом він не отримає) — не позначається.
        expect(st.every((x) => x.state !== "awaiting_reallocation" || x.expenseId !== c.id) || st.length === 0).toBe(true);
      }
    }
    const touched = [...new Set(late.flatMap((o) => gatewayCovering.filter((x) => x.gateway === o.gateway && x.month === o.month).map((x) => x.id)))];
    for (const id of touched) await recalculateAllocation(ctxAt(env, "2026-11-28T10:00:00Z"), { expenseId: id });
    for (const o of late.filter((x) => x.forecast > 0n)) {
      const sums = gatewayCovering.filter((x) => x.gateway === o.gateway && x.month === o.month);
      expect((await statusOf(o.id)).map((x) => x.state)).toEqual(sums.map(() => "allocated"));
    }
    // Старі замовлення з частками — «allocated» поточної версії, ніколи «awaiting».
    for (const o of orders) {
      const st = await statusOf(o.id);
      expect(st.some((x) => x.state === "awaiting_reallocation")).toBe(false);
    }
  });

  it("a «separate» sum has no shares and is one period entry", async () => {
    const db = env.handle.db;
    expect(await db.select().from(financeExpenseAllocations).where(eq(financeExpenseAllocations.expenseId, separateId))).toHaveLength(0);
    expect((await activeEntriesOf(db, separateId)).map((e) => e.amount)).toEqual(["-5.00"]);
  });
});
