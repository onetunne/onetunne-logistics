/**
 * Етап 6, другий огляд CI2 (§4 «факт замінює прогноз, ніколи не додається», §10.3 «Частка, що застаріла», I16):
 * ДОСТАВКА й УПАКОВКА. Частка суми періоду (перевізника / упаковки) застаріває, коли в замовлення з'являється факт
 * іншого джерела — ручна витрата замовлення, зіставлений рядок рахунку перевізника (шлях WP5), оцінка виходу
 * `material_consume`. Частка поточної версії лишається проведеною, доки розподіл не перераховано, тож складник НЕ МОЖЕ
 * бути «Фактом» (частка + факт) і замовлення — `final`: до виправлення packagingComponent / shippingComponent повертали
 * `actual` (valuation / manual / invoice) ще до перевірки покриття — замовлення ставало остаточним з подвійним обліком,
 * у демо (без завдання) і в закритому місяці (завдання → month_closed) — назавжди.
 * Тепер: `stale_share` → складник missing `awaiting_reallocation` (без прогнозу, що рахується) для визнаного й відкритого
 * замовлення, прибуток не `final`, пункт чек-листа «замовлення не остаточні» блокує закриття; WP4 ставить перерахунок,
 * обробник знімає частку — лишається лише факт, замовлення знову `final`.
 * Справжні потоки: факти — як їх пишуть WP3 / WP2 / WP5 / власник (GoldenOrder), стан — справжній WP4, суми й ручні
 * витрати — сервіси WP6, перерахунок — обробник завдання. Усі ідентифікатори, коди й суми вигадані.
 */
import { randomUUID } from "node:crypto";
import { and, eq, isNull, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { carrierInvoiceLines, carrierInvoices, financeEntries, financeExpenseAllocations, jobs } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { coveringStatusForOrder } from "~/modules/expenses/allocation.server";
import { coverageWarnings, createExpense, recalculateAllocation, type ExpenseInput } from "~/modules/expenses/expenses.server";
import { computeChecklistFacts, reopenMonth } from "~/modules/finance/periods/periods.server";
import { createFinanceJobHandlers } from "~/modules/finance/jobs.server";
import { FINANCE_JOB, financeJobDedupe } from "~/modules/finance/jobs";
import { isForecastCounted } from "~/modules/order-finance/components";
import { runJobsOnce } from "~/modules/jobs/worker.server";
import * as G from "../reference/golden";
import type { RefOrderFacts, RefRate } from "../reference/model";
import { GoldenOrder, openGoldenEnv, prodCtx, type GoldenEnv } from "../order-finance/golden-helpers";
import { closeMonthRow } from "./helpers";

const NOW = "2026-12-03T10:00:00Z";
const RATES: readonly RefRate[] = [
  ...G.G1_RATES,
  ...["2026-06-01", "2026-07-01", "2026-08-01", "2026-09-01", "2026-12-01"].map((date) => ({ currency: "EUR", date, rate: "48.0000", source: "nbu" as const })),
];
const rev = alias(financeEntries, "ssp_rev");

/**
 * Замовлення, остаточне в усьому, крім складника тесту: продаж угоди, оплата Shopify Payments з рядком комісії, списання
 * товару оцінене; `ship` — накладна перевізника `test` з прогнозом перевізника 10,00 EUR (інакше «Без витрат на
 * доставку»); `material` — оцінка упаковки (типово є; без неї упаковку покриває сума періоду); `handedOverAt` — визнання
 * (null — відкрите замовлення).
 */
function facts(id: string, day: string, opts: { ship?: boolean; material?: { value: string; knownAt: string } | null; open?: boolean }): RefOrderFacts {
  const placedAt = `${day}T07:00:00Z`;
  const handedOverAt = opts.open ? null : `${day}T12:00:00Z`;
  const material = opts.material === undefined ? { value: "10.00", knownAt: placedAt } : opts.material;
  return {
    id,
    currency: "EUR",
    country: "DE",
    placedAt,
    handedOverAt,
    lines: [{ id: `li-${id}`, productId: "prod-a", quantity: 1 }],
    sales: [{ id: `s-${id}`, agreement: "order", lineType: "PRODUCT", lineId: `li-${id}`, productId: "prod-a", quantity: 1, totalAmount: "100.00", taxAmount: "0.00", happenedAt: placedAt }],
    transactions: [{ id: `t-${id}`, kind: "SALE", status: "SUCCESS", amount: "100.00", processedAt: placedAt, gateway: "shopify_payments", fees: [{ id: `f-${id}`, amount: "2.00", currency: "EUR" }] }],
    valuations: [
      ...(opts.open ? [] : [{ id: `v-${id}`, kind: "consume" as const, lineId: `li-${id}`, productId: "prod-a", quantity: 1, value: "400.00", currency: "UAH", occurredAt: handedOverAt! }]),
      ...(material ? [{ id: `v-${id}-p`, kind: "material" as const, quantity: 1, value: material.value, currency: "UAH", occurredAt: material.knownAt, knownAt: material.knownAt }] : []),
    ],
    waybills: opts.ship ? [{ id: `w-${id}`, source: "app", number: `W${id}`, country: "DE", frozenForecast: { basis: "carrier_reported", amount: "10.00", currency: "EUR" } }] : [],
    invoiceLines: [],
    shippingOwnerMark: opts.ship ? null : "no_shipping_cost",
  };
}

describe("a stale shipping / packaging share is never «Факт» together with the new fact (production: the job drops the share)", () => {
  let env: GoldenEnv;
  beforeAll(async () => {
    env = await openGoldenEnv(RATES);
  });
  afterAll(async () => {
    await env?.close();
  });

  const ctx = () => prodCtx(env, NOW);
  const sum = (over: Partial<ExpenseInput>): ExpenseInput => ({ operationId: randomUUID(), category: "shipping_cost", amount: "20,00", currency: "EUR", dateMode: "single", expenseDate: "2026-10-31", ...over });
  const manual = (o: GoldenOrder, category: "shipping_cost" | "packaging", amount: string, expenseDate: string) =>
    createExpense(ctx(), { operationId: randomUUID(), category, amount, currency: category === "packaging" ? "UAH" : "EUR", dateMode: "single", expenseDate, order: o.orderId });
  const order = async (id: string, day: string, opts: Parameters<typeof facts>[2]) => {
    const o = await new GoldenOrder(env, facts(id, day, opts)).create();
    await o.advance(`${day}T13:00:00Z`);
    return o;
  };
  const component = async (o: GoldenOrder, c: "shipping_cost" | "packaging") => {
    const f = await o.finance();
    return { value: f.componentsParsed[c]!, profitState: f.profitState };
  };
  /** Діючі записи складника замовлення: [джерело, сума]. */
  const entriesOf = async (o: GoldenOrder, category: "shipping_cost" | "packaging") =>
    (
      await env.db
        .select()
        .from(financeEntries)
        .where(
          and(
            eq(financeEntries.orderId, o.orderId),
            eq(financeEntries.category, category),
            isNull(financeEntries.reversesEntryId),
            notExists(env.db.select({ one: sql`1` }).from(rev).where(eq(rev.reversesEntryId, financeEntries.id))),
          ),
        )
    )
      .map((e) => [e.sourceType, e.amount])
      .sort();
  const shares = async (expenseId: string) =>
    (await env.db.select().from(financeExpenseAllocations).where(eq(financeExpenseAllocations.expenseId, expenseId))).map((s) => [s.orderId, s.amount, s.expenseVersion]).sort();
  const jobsOf = async (expenseId: string) =>
    (await env.db.select().from(jobs).where(and(eq(jobs.type, FINANCE_JOB.expenseReallocate), eq(jobs.dedupeKey, financeJobDedupe.expenseReallocate(expenseId))))).map((j) => j.status);
  const runDue = async () => {
    await env.db.update(jobs).set({ runAt: new Date(Date.now() - 1000) }).where(eq(jobs.type, FINANCE_JOB.expenseReallocate));
    await runJobsOnce(env.db, createFinanceJobHandlers({ db: env.db, serviceContext: () => prodCtx(env, NOW, SYSTEM_ACTOR), admin: async () => (async () => ({})) as never }));
  };
  const notFinalIn = async (month: string) =>
    (await computeChecklistFacts(env.db, month, { mode: "production", today: "2026-12-03", displayCurrencies: ["UAH"], confirmations: {} })).ordersNotFinal;
  /** Стан, що НІКОЛИ не має бути: частка + факт як «Факт» (settled) або прогноз, що рахується поряд із часткою. */
  const awaiting = { state: "missing", reason: "awaiting_reallocation", hasForecast: false };

  it("shipping, order-linked manual cost after a carrier-sum share: awaiting reallocation (not final, month blocked) → the job leaves only the manual cost", async () => {
    const a = await order("ship-m-a", "2026-10-05", { ship: true });
    const b = await order("ship-m-b", "2026-10-07", { ship: true });
    const r = await createExpense(ctx(), sum({ carrierCode: "test" }));
    expect(await shares(r.id)).toEqual([[a.orderId, "10.00", 1], [b.orderId, "10.00", 1]].sort());
    expect(await component(a, "shipping_cost")).toMatchObject({ value: { state: "actual", basis: "allocated" }, profitState: "final" });
    expect(await notFinalIn("2026-10-01")).toBe(0);

    await manual(a, "shipping_cost", "7,00", "2026-10-20");
    expect(await coveringStatusForOrder(env.db, a.orderId, { mode: "production" })).toMatchObject([{ component: "shipping_cost", expenseId: r.id, state: "stale_share" }]);
    // Частка ще проведена поряд із ручною витратою — складник НЕ «Факт», замовлення не остаточне, закриття заблоковане.
    expect(await entriesOf(a, "shipping_cost")).toEqual([["allocation", "-10.00"], ["expense", "-7.00"]]);
    const stale = await component(a, "shipping_cost");
    expect(stale.value).toMatchObject(awaiting);
    expect(stale.profitState).toBe("incomplete");
    expect(await notFinalIn("2026-10-01")).toBe(1);
    expect(await jobsOf(r.id)).toEqual(["queued"]);

    await runDue();
    expect(await shares(r.id)).toEqual([[a.orderId, "10.00", 1], [b.orderId, "10.00", 1], [b.orderId, "20.00", 2]].sort());
    expect(await entriesOf(a, "shipping_cost")).toEqual([["expense", "-7.00"]]);
    expect(await entriesOf(b, "shipping_cost")).toEqual([["allocation", "-20.00"]]);
    expect(await component(a, "shipping_cost")).toMatchObject({ value: { state: "actual", basis: "manual", actual: [{ currency: "EUR", amount: "-7.00" }] }, profitState: "final" });
    expect(await component(b, "shipping_cost")).toMatchObject({ value: { state: "actual", basis: "allocated", actual: [{ currency: "EUR", amount: "-20.00" }] }, profitState: "final" });
    expect(await notFinalIn("2026-10-01")).toBe(0);
  });

  it("shipping, a matched carrier invoice line (the WP5 path) after the share: awaiting reallocation → the job leaves only the invoice line", async () => {
    const day = "2026-11-05";
    const ref = facts("ship-i-c", day, { ship: true });
    ref.invoiceLines.push({ id: "il-c", waybillId: "w-ship-i-c", documentId: "INV-C", chargeType: "delivery", amount: "8.00", currency: "EUR", serviceDate: day, importedAt: "2026-11-20T09:00:00Z" });
    const c = await new GoldenOrder(env, ref).create();
    await c.advance(`${day}T13:00:00Z`);
    const d = await order("ship-i-d", "2026-11-06", { ship: true });
    const r = await createExpense(ctx(), sum({ carrierCode: "test", expenseDate: "2026-11-30" }));
    expect(await shares(r.id)).toEqual([[c.orderId, "10.00", 1], [d.orderId, "10.00", 1]].sort());
    expect(await component(c, "shipping_cost")).toMatchObject({ value: { state: "actual", basis: "allocated" }, profitState: "final" });

    await c.advance("2026-11-20T10:00:00Z");
    expect(await coveringStatusForOrder(env.db, c.orderId, { mode: "production" })).toMatchObject([{ component: "shipping_cost", state: "stale_share" }]);
    expect(await entriesOf(c, "shipping_cost")).toEqual([["allocation", "-10.00"], ["invoice_line", "-8.00"]]);
    const stale = await component(c, "shipping_cost");
    expect(stale.value).toMatchObject(awaiting);
    expect(stale.profitState).toBe("incomplete");
    expect(await notFinalIn("2026-11-01")).toBe(1);
    expect(await jobsOf(r.id)).toEqual(["queued"]);

    await runDue();
    expect(await entriesOf(c, "shipping_cost")).toEqual([["invoice_line", "-8.00"]]);
    expect(await entriesOf(d, "shipping_cost")).toEqual([["allocation", "-20.00"]]);
    expect(await component(c, "shipping_cost")).toMatchObject({ value: { state: "actual", basis: "invoice", actual: [{ currency: "EUR", amount: "-8.00" }] }, profitState: "final" });
  });

  it("packaging, a valued material_consume after a packaging-sum share: awaiting reallocation → the job leaves only the valuation", async () => {
    const e = await new GoldenOrder(env, facts("pack-v-e", "2026-09-05", { material: { value: "12.00", knownAt: "2026-09-20T09:00:00Z" } })).create();
    await e.advance("2026-09-05T13:00:00Z");
    const f = await order("pack-v-f", "2026-09-06", { material: null });
    expect(await component(e, "packaging")).toMatchObject({ value: { state: "missing" } });
    const r = await createExpense(ctx(), sum({ category: "packaging", amount: "30,00", currency: "UAH", expenseDate: "2026-09-30" }));
    expect(await shares(r.id)).toEqual([[e.orderId, "15.00", 1], [f.orderId, "15.00", 1]].sort());
    expect(await component(e, "packaging")).toMatchObject({ value: { state: "actual", basis: "allocated" }, profitState: "final" });

    await e.advance("2026-09-20T10:00:00Z");
    expect(await coveringStatusForOrder(env.db, e.orderId, { mode: "production" })).toMatchObject([{ component: "packaging", state: "stale_share" }]);
    expect(await entriesOf(e, "packaging")).toEqual([["allocation", "-15.00"], ["valuation", "-12.00"]]);
    const stale = await component(e, "packaging");
    expect(stale.value).toMatchObject(awaiting);
    expect(stale.profitState).toBe("incomplete");
    expect(await notFinalIn("2026-09-01")).toBe(1);
    expect(await jobsOf(r.id)).toEqual(["queued"]);

    await runDue();
    expect(await entriesOf(e, "packaging")).toEqual([["valuation", "-12.00"]]);
    expect(await entriesOf(f, "packaging")).toEqual([["allocation", "-30.00"]]);
    expect(await component(e, "packaging")).toMatchObject({ value: { state: "actual", basis: "valuation", actual: [{ currency: "UAH", amount: "-12.00" }] }, profitState: "final" });
  });

  it("packaging, an order-linked manual packaging expense after the share: awaiting reallocation → the job leaves only the manual expense", async () => {
    const g = await order("pack-m-g", "2026-08-05", { material: null });
    const h = await order("pack-m-h", "2026-08-06", { material: null });
    const r = await createExpense(ctx(), sum({ category: "packaging", amount: "30,00", currency: "UAH", expenseDate: "2026-08-31" }));
    expect(await shares(r.id)).toEqual([[g.orderId, "15.00", 1], [h.orderId, "15.00", 1]].sort());

    await manual(g, "packaging", "4,00", "2026-08-20");
    expect(await coveringStatusForOrder(env.db, g.orderId, { mode: "production" })).toMatchObject([{ component: "packaging", state: "stale_share" }]);
    expect(await entriesOf(g, "packaging")).toEqual([["allocation", "-15.00"], ["expense", "-4.00"]]);
    const stale = await component(g, "packaging");
    expect(stale.value).toMatchObject(awaiting);
    expect(stale.profitState).toBe("incomplete");
    expect(await jobsOf(r.id)).toEqual(["queued"]);

    await runDue();
    expect(await entriesOf(g, "packaging")).toEqual([["expense", "-4.00"]]);
    expect(await entriesOf(h, "packaging")).toEqual([["allocation", "-30.00"]]);
    expect(await component(g, "packaging")).toMatchObject({ value: { state: "actual", basis: "manual" }, profitState: "final" });
  });

  it("the sum's month is CLOSED: the job cannot reallocate (month_closed) — the order stays visibly not final until the month is reopened and recalculated", async () => {
    const a = await order("ship-x-a", "2026-07-05", { ship: true });
    const b = await order("ship-x-b", "2026-07-07", { ship: true });
    const r = await createExpense(ctx(), sum({ carrierCode: "test", expenseDate: "2026-07-31" }));
    expect(await shares(r.id)).toEqual([[a.orderId, "10.00", 1], [b.orderId, "10.00", 1]].sort());
    await closeMonthRow(env.db, "2026-07-01");

    await manual(a, "shipping_cost", "7,00", "2026-08-02");
    expect(await jobsOf(r.id)).toEqual(["queued"]);
    await runDue();
    expect(await jobsOf(r.id)).toEqual(["succeeded"]);
    // Нічого не змінилося (month_closed) — і подвійний облік НЕ показано як «Факт»: складник «очікує перерахунку».
    expect(await shares(r.id)).toEqual([[a.orderId, "10.00", 1], [b.orderId, "10.00", 1]].sort());
    expect(await entriesOf(a, "shipping_cost")).toEqual([["allocation", "-10.00"], ["expense", "-7.00"]]);
    const stale = await component(a, "shipping_cost");
    expect(stale.value).toMatchObject(awaiting);
    expect(stale.profitState).toBe("incomplete");
    expect((await coverageWarnings(ctx(), "2026-07-01")).stale.map((s) => s.expenseId)).toContain(r.id);

    await reopenMonth(ctx(), { month: "2026-07-01", reason: "Stale carrier-sum share" });
    await recalculateAllocation(ctx(), { expenseId: r.id });
    expect(await entriesOf(a, "shipping_cost")).toEqual([["expense", "-7.00"]]);
    expect(await entriesOf(b, "shipping_cost")).toEqual([["allocation", "-20.00"]]);
    expect(await component(a, "shipping_cost")).toMatchObject({ value: { state: "actual", basis: "manual" }, profitState: "final" });
  });

  it("one source with WP4: a matched line of a NON-posting or voided carrier document is not a shipping fact — the order stays a candidate (share, no counted forecast beside the sum)", async () => {
    // WP4 проводить лише рядки діючого документа, що проводить (§7.3); кандидат суми перевізника WP6 — той самий предикат.
    const day = "2026-12-01";
    const k = await order("ship-np-k", day, { ship: true });
    const l = await order("ship-np-l", day, { ship: true });
    const shipmentOf = async (o: GoldenOrder) => o.shipmentIds.get(`w-${o.ref.id}`)!;
    const doc = async (o: GoldenOrder, over: { posting: boolean; status: "active" | "voided"; kind: "invoice" | "specification" }) => {
      const [d] = await env.db
        .insert(carrierInvoices)
        .values({
          carrierCode: "test",
          documentKind: over.kind,
          posting: over.posting,
          status: over.status,
          invoiceNumber: `NP-${o.ref.id}`,
          invoiceNumberNorm: `NP-${o.ref.id}`.toUpperCase(),
          fileSha256: randomUUID().replace(/-/g, "").padEnd(64, "0").slice(0, 64),
          fileSize: 10,
          fileKind: "csv",
          operationId: randomUUID(),
          importedBy: "test-owner",
        })
        .returning({ id: carrierInvoices.id });
      await env.db.insert(carrierInvoiceLines).values({
        invoiceId: d!.id,
        rowNumber: 1,
        lineKind: "charge",
        chargeType: "delivery",
        amount: "9.00",
        currency: "EUR",
        shipmentId: await shipmentOf(o),
        orderId: o.orderId,
        matchStatus: "matched",
      });
      await o.advance("2026-12-01T14:00:00Z");
    };
    await doc(k, { posting: false, status: "active", kind: "specification" });
    await doc(l, { posting: true, status: "voided", kind: "invoice" });
    for (const o of [k, l]) {
      // WP4: рядок не діючий — доставка лишається прогнозом перевізника, що рахується.
      const v = (await component(o, "shipping_cost")).value;
      expect(v).toMatchObject({ state: "forecast", hasForecast: true });
      expect(await entriesOf(o, "shipping_cost")).toEqual([]);
    }
    const r = await createExpense(ctx(), sum({ carrierCode: "test", expenseDate: "2026-12-01" }));
    // Обидва — кандидати: частка замість прогнозу (інакше прогноз рахувався б поряд із сумою, що вже містить їхню доставку).
    expect(await shares(r.id)).toEqual([[k.orderId, "10.00", 1], [l.orderId, "10.00", 1]].sort());
    for (const o of [k, l]) {
      const v = (await component(o, "shipping_cost")).value;
      expect(v).toMatchObject({ state: "actual", basis: "allocated" });
      expect(isForecastCounted("shipping_cost", v)).toBe(false);
    }
  });

  it("an OPEN order (share not posted yet): a manual shipping cost makes it awaiting — no counted forecast — until the job; then the manual forecast counts", async () => {
    const o = await order("ship-o-a", "2026-06-05", { ship: true, open: true });
    const p = await order("ship-o-b", "2026-06-06", { ship: true, open: true });
    const r = await createExpense(ctx(), sum({ carrierCode: "test", expenseDate: "2026-06-30" }));
    expect(await shares(r.id)).toEqual([[o.orderId, "10.00", 1], [p.orderId, "10.00", 1]].sort());
    expect((await component(o, "shipping_cost")).value).toMatchObject({ state: "forecast", basis: "allocated", hasForecast: false });

    await manual(o, "shipping_cost", "7,00", "2026-06-20");
    const stale = (await component(o, "shipping_cost")).value;
    expect(stale).toMatchObject(awaiting);
    expect(isForecastCounted("shipping_cost", stale)).toBe(false);
    expect(await entriesOf(o, "shipping_cost")).toEqual([]);

    await runDue();
    const after = (await component(o, "shipping_cost")).value;
    expect(after).toMatchObject({ state: "forecast", basis: "manual", hasForecast: true });
    expect(isForecastCounted("shipping_cost", after)).toBe(true);
    expect(await shares(r.id)).toContainEqual([p.orderId, "20.00", 2]);
  });
});

describe("demo mode (no job): a stale shipping / packaging share is shown as awaiting until «Перерахувати розподіл»", () => {
  let env: GoldenEnv;
  beforeAll(async () => {
    env = await openGoldenEnv([]);
    // Демо: курси демо-джерела (resolveRateMode → demo, завдання не ставиться).
    await env.db.execute(sql`insert into fx_rates (source, currency, quote_currency, effective_date, rate, units, rate_per_unit) values ('demo', 'EUR', 'UAH', '2026-01-01', '45.0000', 1, '45.0000') on conflict do nothing`);
  });
  afterAll(async () => {
    await env?.close();
  });

  it("packaging valuation after the share: awaiting, no job, the warning lists the sum; recalculation leaves only the valuation", async () => {
    const ctx = env.ctx(undefined, NOW);
    const e = await new GoldenOrder(env, facts("dm-e", "2026-10-05", { material: { value: "12.00", knownAt: "2026-10-20T09:00:00Z" } })).create();
    await e.advance("2026-10-05T13:00:00Z");
    const f = await new GoldenOrder(env, facts("dm-f", "2026-10-06", { material: null })).create();
    await f.advance("2026-10-06T13:00:00Z");
    const r = await createExpense(ctx, { operationId: randomUUID(), category: "packaging", amount: "30,00", currency: "UAH", dateMode: "single", expenseDate: "2026-10-31" });
    await e.advance("2026-10-20T10:00:00Z");
    const fin = await e.finance();
    expect(fin.componentsParsed.packaging).toMatchObject({ state: "missing", reason: "awaiting_reallocation", hasForecast: false });
    expect(fin.profitState).not.toBe("final");
    expect(await env.db.select().from(jobs).where(eq(jobs.type, FINANCE_JOB.expenseReallocate))).toEqual([]);
    expect((await coverageWarnings(ctx, "2026-10-01")).stale.map((s) => s.expenseId)).toEqual([r.id]);
    await recalculateAllocation(ctx, { expenseId: r.id });
    expect((await e.finance()).componentsParsed.packaging).toMatchObject({ state: "actual", basis: "valuation" });
  });
});
