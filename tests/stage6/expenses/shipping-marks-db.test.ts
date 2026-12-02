/**
 * Етап 6, виправлення після раунду 3 — правило 10 CI2-fix2 §B (docs/stage6-design.md §10.3, §2.6, §21.5): замовлення з
 * позначкою власника «Платить отримувач» / «Без витрат на доставку» і замовлення без позицій, що потребують доставки,
 * НІКОЛИ не кандидати суми періоду доставки — ні за прогнозом, ні за виручкою (усі ваги 0). Позначка, поставлена чи
 * знята ПІСЛЯ розподілу, робить частку застарілою / замовлення таким, що чекає частки, і ставить перерахунок у ТІЙ САМІЙ
 * транзакції (дія власника → FINO → order_finance → WP4 → постановка завдання останнім записом, §17.8); після
 * перерахунку Σ часток = сума точно, замовлення з позначкою частки не має. Закритий місяць суми — частка лишається, а
 * складник видимо «очікує перерахунку», доки власник не відкриє місяць (правило CI2 §B.9).
 * Справжні потоки (замовлення як етапи 2–5, WP4, сервіси WP6, обробник завдання). Дані вигадані.
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { financeEntries, financeExpenses, jobs, orderFinance, orderLineItems } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { allocationCandidates, currentAllocations } from "~/modules/expenses/allocation.server";
import { createExpense, recalculateAllocation } from "~/modules/expenses/expenses.server";
import { runExpenseReallocation } from "~/modules/expenses/reallocation.server";
import { FINANCE_JOB, financeJobDedupe } from "~/modules/finance/jobs";
import { saveFinanceSettings } from "~/modules/finance/core/settings.server";
import { parseOrderComponents } from "~/modules/finance/core/states";
import { reopenMonth } from "~/modules/finance/periods/periods.server";
import { setOrderFinanceFlag } from "~/modules/order-finance/actions.server";
import { syncOrderFinance } from "~/modules/order-finance/sync.server";
import { G9_RATES } from "../reference/golden/rates";
import type { TestEnv } from "../../helpers";
import { activeEntriesWhere, createShipOrder, ctxAt, insertRefRates, openImportEnv, type ShipOrderSpec } from "../import/helpers";
import { closeMonthRow } from "./helpers";

const AT = "2026-11-11T09:00:00Z";
let env: TestEnv;
const ctx = () => ctxAt(env, AT);

const day = (d: string, h = "07") => `${d}T${h}:00:00Z`;
const order = (d: string, spec: Partial<ShipOrderSpec>) => createShipOrder(env.handle.db, { placedAt: day(d), handedOverAt: day(d, "12"), ...spec });
async function shipping(orderId: string) {
  const [row] = await env.handle.db.select().from(orderFinance).where(eq(orderFinance.orderId, orderId));
  return parseOrderComponents(row!.components)?.shipping_cost ?? null;
}
async function expenseRow(id: string) {
  const [e] = await env.handle.db.select().from(financeExpenses).where(eq(financeExpenses.id, id));
  return e!;
}
/** Частки поточної версії: { orderId: сума } (порядок рядків не важливий). */
const shares = async (expenseId: string) => Object.fromEntries((await currentAllocations(env.handle.db, await expenseRow(expenseId))).map((a) => [a.orderId, a.amount]));
const total = async (expenseId: string) => (await currentAllocations(env.handle.db, await expenseRow(expenseId))).reduce((s, a) => s + BigInt(a.amount.replace(".", "")), 0n);
const candidates = async (expenseId: string) => (await allocationCandidates(env.handle.db, await expenseRow(expenseId), { includeTestOrders: false })).map((c) => c.id);
const carrierSum = async (amount: string, expenseDate: string) =>
  (await createExpense(ctx(), { operationId: randomUUID(), category: "shipping_cost", amount, currency: "UAH", dateMode: "single", expenseDate, carrierCode: "nova_post", coverage: "covers" })).id;
const mark = (orderId: string, flag: "recipient_pays" | "no_shipping_cost", active: boolean) =>
  setOrderFinanceFlag(ctx(), { orderId, flag, active, reason: active ? "Доставку оплатив покупець" : "Позначку поставлено помилково" });
const queued = async (expenseId: string) =>
  (await env.handle.db.select().from(jobs).where(and(eq(jobs.type, FINANCE_JOB.expenseReallocate), eq(jobs.dedupeKey, financeJobDedupe.expenseReallocate(expenseId)), eq(jobs.status, "queued")))).length;
const reallocate = (expenseId: string) => runExpenseReallocation(env.handle.db, SYSTEM_ACTOR, expenseId, { mode: "production", now: new Date(AT) });
const allocEntries = (orderId: string) => activeEntriesWhere(env.handle.db, and(eq(financeEntries.orderId, orderId), eq(financeEntries.sourceType, "allocation"))!);

beforeAll(async () => {
  env = await openImportEnv();
  await insertRefRates(env.handle.db, G9_RATES);
  await saveFinanceSettings(ctx(), { shippingForecast: { historyDays: 90, minSamples: 3, byCountry: [{ country: "DE", amount: "310.00", currency: "UAH" }] } });
}, 120_000);
afterAll(async () => {
  await env?.close();
});

describe("rule 10: owner marks and orders without shippable lines are never candidates", () => {
  it("revenue weights (all forecasts 0): a marked order and an order without shippable lines get nothing; the others split the sum exactly", async () => {
    // Країна PL — немає ні розрахунку перевізника, ні рядка таблиці власника, ні середньої → прогнозу немає → вага 0.
    const p1 = await order("2026-09-03", { country: "PL", products: "100.00", waybills: [{ number: "20450000004001" }] });
    const p2 = await order("2026-09-04", { country: "PL", products: "300.00", waybills: [{ number: "20450000004002" }] });
    const p3 = await order("2026-09-05", { country: "PL", products: "200.00", waybills: [{ number: "20450000004003" }] });
    const p4 = await order("2026-09-06", { country: "PL", products: "100.00", waybills: [{ number: "20450000004004" }] });
    await mark(p2.orderId, "no_shipping_cost", true);
    // p3: лише позиції, що не потребують доставки (цифровий товар) — складник «Не застосовується».
    await env.handle.db.insert(orderLineItems).values({ orderId: p3.orderId, title: "Подарунковий сертифікат", quantity: 1, unitPrice: "200.00", currency: "EUR", requiresShipping: false });
    await env.handle.db.transaction((tx) => syncOrderFinance(tx, SYSTEM_ACTOR, p3.orderId, { now: new Date(AT) }));
    expect(await shipping(p3.orderId)).toMatchObject({ state: "not_applicable", reason: "no_shippable_lines" });
    const s = await carrierSum("600.00", "2026-09-30");
    expect((await currentAllocations(env.handle.db, await expenseRow(s)))[0]?.weightBasis).toBe("revenue");
    // Виручка p1 = p4 = 100,00 → 300,00 / 300,00 (раніше p2 і p3 теж отримали б частки за виручкою 300 / 200).
    expect(await shares(s)).toEqual({ [p1.orderId]: "300.00", [p4.orderId]: "300.00" });
    expect(await candidates(s)).toEqual([p1.orderId, p4.orderId]);
    for (const p of [p2, p3]) expect(await allocEntries(p.orderId)).toEqual([]);
  });

  it("a mark set AFTER the allocation → stale share + reallocation queued in the same action → the job gives the marked order nothing (Σ exact); clearing → awaiting → share again", async () => {
    const m = await order("2026-08-03", { waybills: [{ number: "20450000005001", estimate: "300.00" }] });
    const n = await order("2026-08-04", { waybills: [{ number: "20450000005002", estimate: "200.00" }] });
    const s = await carrierSum("1000.00", "2026-08-31");
    expect(await shares(s)).toEqual({ [m.orderId]: "600.00", [n.orderId]: "400.00" });
    expect(await queued(s)).toBe(0);

    await mark(m.orderId, "recipient_pays", true);
    expect(await shipping(m.orderId)).toMatchObject({ state: "missing", reason: "awaiting_reallocation", hasForecast: false });
    expect(await queued(s)).toBe(1);
    expect(await candidates(s)).toEqual([n.orderId]);
    expect((await reallocate(s)).status).toBe("reallocated");
    expect(await shares(s)).toEqual({ [n.orderId]: "1000.00" });
    expect(await total(s)).toBe(100000n);
    expect(await shipping(m.orderId)).toMatchObject({ state: "not_applicable", reason: "recipient_pays" });
    expect(await allocEntries(m.orderId)).toEqual([]);

    await mark(m.orderId, "recipient_pays", false);
    expect(await shipping(m.orderId)).toMatchObject({ state: "missing", reason: "awaiting_reallocation" });
    expect(await queued(s)).toBe(1);
    expect((await reallocate(s)).status).toBe("reallocated");
    expect(await shares(s)).toEqual({ [m.orderId]: "600.00", [n.orderId]: "400.00" });
    expect(await shipping(m.orderId)).toMatchObject({ state: "actual", basis: "allocated" });
    expect((await allocEntries(m.orderId)).map((e) => e.amount)).toEqual(["-600.00"]);
  });

  it("CLOSED month of the sum: the job ends month_closed, the marked order stays visibly «awaiting reallocation»; after reopen + recalculation it gets nothing", async () => {
    const q = await order("2026-05-04", { waybills: [{ number: "20450000006001", estimate: "300.00" }] });
    const r = await order("2026-05-05", { waybills: [{ number: "20450000006002", estimate: "300.00" }] });
    const s = await carrierSum("600.00", "2026-05-31");
    expect(await shares(s)).toEqual({ [q.orderId]: "300.00", [r.orderId]: "300.00" });
    await closeMonthRow(env.handle.db, "2026-05-01");
    await mark(q.orderId, "no_shipping_cost", true);
    expect(await shipping(q.orderId)).toMatchObject({ state: "missing", reason: "awaiting_reallocation" });
    expect((await reallocate(s)).status).toBe("month_closed");
    // Закритий місяць не змінюється мовчки: частки ті самі (Σ точно), складник не остаточний.
    expect(await shares(s)).toEqual({ [q.orderId]: "300.00", [r.orderId]: "300.00" });
    await env.handle.db.transaction((tx) => syncOrderFinance(tx, SYSTEM_ACTOR, q.orderId, { now: new Date(AT) }));
    expect(await shipping(q.orderId)).toMatchObject({ state: "missing", reason: "awaiting_reallocation" });
    await reopenMonth(ctx(), { month: "2026-05-01", reason: "Позначка «Без витрат на доставку» після закриття" });
    await recalculateAllocation(ctx(), { expenseId: s });
    expect(await shares(s)).toEqual({ [r.orderId]: "600.00" });
    expect(await shipping(q.orderId)).toMatchObject({ state: "not_applicable", reason: "no_shipping_cost" });
    expect(await allocEntries(q.orderId)).toEqual([]);
  });
});
