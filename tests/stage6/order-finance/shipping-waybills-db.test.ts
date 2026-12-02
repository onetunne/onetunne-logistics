/**
 * Етап 6, виправлення після раунду 3 — правило 3 CI2-fix2 §B (docs/stage6-design.md §10.3, §21.5): доставка ПО
 * НАКЛАДНІЙ у складнику WP4 і в кандидатах / вагах суми перевізника WP6 (один предикат — order-finance/waybill-coverage.ts).
 * Справжні потоки: замовлення з продажами Shopify, накладними й «розрахунком перевізника» (як етапи 2–5 і WP5), рахунок —
 * справжній імпорт WP5, суми періоду — сервіс WP6, складник — справжній syncOrderFinance. Суми — точно (вручну, у
 * коментарях). Дані вигадані.
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { financeEntries, financeExpenses, orderFinance, orderFinanceForecasts } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { allocationCandidates, currentAllocations } from "~/modules/expenses/allocation.server";
import { createExpense } from "~/modules/expenses/expenses.server";
import { runExpenseReallocation } from "~/modules/expenses/reallocation.server";
import { saveFinanceSettings } from "~/modules/finance/core/settings.server";
import { parseOrderComponents } from "~/modules/finance/core/states";
import { addOrderExternalWaybill } from "~/modules/order-finance/actions.server";
import { isForecastCounted } from "~/modules/order-finance/components";
import { G9_RATES } from "../reference/golden/rates";
import type { RefCarrierDocument } from "../reference/model";
import type { TestEnv } from "../../helpers";
import { activeEntriesWhere, createShipOrder, ctxAt, importDocument, insertRefRates, openImportEnv, type ShipOrderSpec } from "../import/helpers";

const AT = "2026-11-11T09:00:00Z";
let env: TestEnv;
const ctx = () => ctxAt(env, AT);
let docN = 0;

const day = (d: string, h = "07") => `${d}T${h}:00:00Z`;
const order = (d: string, spec: Partial<ShipOrderSpec>) => createShipOrder(env.handle.db, { placedAt: day(d), handedOverAt: day(d, "12"), ...spec });

async function shipping(orderId: string) {
  const [row] = await env.handle.db.select().from(orderFinance).where(eq(orderFinance.orderId, orderId));
  return parseOrderComponents(row!.components)?.shipping_cost ?? null;
}
const forecastsOf = async (orderId: string) =>
  (await env.handle.db.select().from(orderFinanceForecasts).where(and(eq(orderFinanceForecasts.orderId, orderId), eq(orderFinanceForecasts.component, "shipping_cost")))).map((f) => `${f.amount} ${f.currency.trim()}`);
const facts = async (orderId: string) =>
  (await activeEntriesWhere(env.handle.db, and(eq(financeEntries.orderId, orderId), eq(financeEntries.category, "shipping_cost"))!)).map((x) => `${x.idempotencyKey.split(":")[0]} ${x.amount}`).sort();
async function expenseRow(id: string) {
  const [e] = await env.handle.db.select().from(financeExpenses).where(eq(financeExpenses.id, id));
  return e!;
}
const shares = async (expenseId: string) => new Map((await currentAllocations(env.handle.db, await expenseRow(expenseId))).map((a) => [a.orderId, a.amount]));
const carrierSum = async (carrierCode: string, amount: string, expenseDate: string) =>
  (await createExpense(ctx(), { operationId: randomUUID(), category: "shipping_cost", amount, currency: "UAH", dateMode: "single", expenseDate, carrierCode, coverage: "covers" })).id;
async function invoice(carrier: string, rows: Array<{ number: string; amount: string; chargeDate: string }>) {
  docN++;
  const d: RefCarrierDocument = {
    id: `WB-${docN}`,
    carrier,
    accountRef: "",
    invoiceNumber: `WB-${docN}`,
    kind: "invoice",
    sha256: "",
    invoiceDate: rows[0]!.chargeDate,
    total: null,
    importedAt: AT,
    rows: rows.map((r, i) => ({ rowNumber: i + 2, number: r.number, service: "Доставка", amount: r.amount, currency: "UAH", chargeDate: r.chargeDate })),
  };
  const { save } = await importDocument(ctx(), { doc: d, carrier });
  expect(save.status).toBe("saved");
}

beforeAll(async () => {
  env = await openImportEnv();
  await insertRefRates(env.handle.db, G9_RATES);
  await saveFinanceSettings(ctx(), { shippingForecast: { historyDays: 90, minSamples: 3, byCountry: [{ country: "DE", amount: "310.00", currency: "UAH" }] } });
}, 120_000);
afterAll(async () => {
  await env?.close();
});

describe("rule 3: two waybills of the same carrier, one invoiced", () => {
  it("no period sum: partial — «Факт» = the invoice line, «≈» = the forecast of the UNINVOICED waybill only", async () => {
    const a = await order("2026-06-05", { waybills: [{ number: "20450000001001", estimate: "300.00" }], external: [{ number: "20450000001002", carrier: "nova_post" }] });
    await invoice("nova_post", [{ number: "20450000001001", amount: "305.00", chargeDate: "2026-06-06" }]);
    const st = await shipping(a.orderId);
    expect(st).toMatchObject({ state: "partial", hasForecast: true, basis: "owner_table" });
    expect(isForecastCounted("shipping_cost", st)).toBe(true);
    expect(await forecastsOf(a.orderId)).toEqual(["-310.00 UAH"]);
    expect(await facts(a.orderId)).toEqual(["inv -305.00"]);
  });

  it("a sum of the same carrier AFTER the invoice: weight = the uninvoiced waybill only (310 vs 400) → 436,62 / 563,38; no forecast counted", async () => {
    const a = await order("2026-07-05", { waybills: [{ number: "20450000001101", estimate: "300.00" }], external: [{ number: "20450000001102", carrier: "nova_post" }] });
    const b = await order("2026-07-06", { waybills: [{ number: "20450000001103", estimate: "400.00" }] });
    await invoice("nova_post", [{ number: "20450000001101", amount: "305.00", chargeDate: "2026-07-06" }]);
    // 1 000,00 × 310/710 = 436,619… → 436,61 (+0,01 найбільша остача) = 436,62; × 400/710 = 563,380… → 563,38.
    const s = await carrierSum("nova_post", "1000.00", "2026-07-31");
    const got = await shares(s);
    expect([got.get(a.orderId), got.get(b.orderId)]).toEqual(["436.62", "563.38"]);
    const st = await shipping(a.orderId);
    expect(st).toMatchObject({ state: "actual", basis: "allocated" });
    expect(isForecastCounted("shipping_cost", st)).toBe(false);
    expect(await facts(a.orderId)).toEqual(["alloc -436.62", "inv -305.00"]);
  });

  it("a NEW waybill added after the allocation changes the covered set → stale → reallocation includes its forecast", async () => {
    const a = await order("2026-04-05", { waybills: [{ number: "20450000001201", estimate: "300.00" }] });
    const b = await order("2026-04-06", { waybills: [{ number: "20450000001202", estimate: "300.00" }] });
    const s = await carrierSum("nova_post", "600.00", "2026-04-30");
    expect([(await shares(s)).get(a.orderId), (await shares(s)).get(b.orderId)]).toEqual(["300.00", "300.00"]);
    // Зовнішній номер того самого перевізника (власник на картці): прогноз — таблиця власника DE 310,00.
    await addOrderExternalWaybill(ctx(), { orderId: a.orderId, number: "20450000001203", carrierCode: "nova_post" });
    expect((await shipping(a.orderId))?.reason).toBe("awaiting_reallocation");
    expect((await runExpenseReallocation(env.handle.db, SYSTEM_ACTOR, s, { mode: "production", now: new Date(AT) })).status).toBe("reallocated");
    // 600,00 × 610/910 = 402,197… → 402,19 (+0,01) = 402,20; × 300/910 = 197,802… → 197,80.
    const got = await shares(s);
    expect([got.get(a.orderId), got.get(b.orderId)]).toEqual(["402.20", "197.80"]);
    expect(await shipping(a.orderId)).toMatchObject({ state: "actual", basis: "allocated" });
  });
});

describe("rule 3: the covered set changes, the amounts do not", () => {
  it("invoice for a covered waybill WITHOUT a forecast (weight 0): shares stay 300 / 300, but a NEW version is written (covered set changed) — no endless «awaiting»", async () => {
    // Країна PL: прогноз є лише в накладної застосунку (розрахунок перевізника); зовнішній номер — без прогнозу (вага 0).
    const a = await order("2026-01-05", { country: "PL", waybills: [{ number: "20450000008001", estimate: "300.00" }], external: [{ number: "20450000008002", carrier: "nova_post" }] });
    const b = await order("2026-01-06", { country: "PL", waybills: [{ number: "20450000008003", estimate: "300.00" }] });
    const s = await carrierSum("nova_post", "600.00", "2026-01-31");
    expect([(await shares(s)).get(a.orderId), (await shares(s)).get(b.orderId)]).toEqual(["300.00", "300.00"]);
    await invoice("nova_post", [{ number: "20450000008002", amount: "120.00", chargeDate: "2026-01-07" }]);
    expect((await shipping(a.orderId))?.reason).toBe("awaiting_reallocation");
    const r = await runExpenseReallocation(env.handle.db, SYSTEM_ACTOR, s, { mode: "production", now: new Date(AT) });
    expect(r.status).toBe("reallocated");
    expect((await expenseRow(s)).version).toBe(2);
    expect([(await shares(s)).get(a.orderId), (await shares(s)).get(b.orderId)]).toEqual(["300.00", "300.00"]);
    expect(await shipping(a.orderId)).toMatchObject({ state: "actual", basis: "allocated" });
    expect(await facts(a.orderId)).toEqual(["alloc -300.00", "inv -120.00"]);
    expect((await runExpenseReallocation(env.handle.db, SYSTEM_ACTOR, s, { mode: "production", now: new Date(AT) })).status).toBe("unchanged");
  });
});

describe("rule 3: two carriers — invoice for carrier 1, period sum of carrier 2", () => {
  // Одне діюче відправлення застосунку на замовлення (етап 3): другий перевізник — зовнішній номер (§7.1, прогноз —
  // таблиця власника DE 310,00).
  it("each waybill has exactly one source; a carrier-2 share does not exclude the order from a carrier-1 sum (per-carrier exclusion)", async () => {
    // C: nova_post (рахунок 305,00) + ukrposhta (прогноз 310,00); D: ukrposhta 300,00; E: nova_post 250,00 + ukrposhta 310,00.
    const c = await order("2026-03-05", { waybills: [{ number: "20450000002001", estimate: "300.00" }], external: [{ number: "20450000002011", carrier: "ukrposhta" }] });
    const d = await order("2026-03-06", { waybills: [{ number: "20450000002002", carrier: "ukrposhta", estimate: "300.00" }] });
    const e = await order("2026-03-07", { waybills: [{ number: "20450000002003", estimate: "250.00" }], external: [{ number: "20450000002013", carrier: "ukrposhta" }] });
    await invoice("nova_post", [{ number: "20450000002001", amount: "305.00", chargeDate: "2026-03-06" }]);
    // Лише рахунок: «≈» C — прогноз накладної ukrposhta (310,00), не накладної з рахунком.
    expect(await forecastsOf(c.orderId)).toEqual(["-310.00 UAH"]);
    // Сума ukrposhta 920,00: ваги 310 / 300 / 310 → точно 310,00 / 300,00 / 310,00.
    const up = await carrierSum("ukrposhta", "920.00", "2026-03-31");
    const upShares = await shares(up);
    expect([upShares.get(c.orderId), upShares.get(d.orderId), upShares.get(e.orderId)]).toEqual(["310.00", "300.00", "310.00"]);
    // Сума nova_post 500,00: C — не кандидат (його накладна nova_post оплачена рахунком); E — кандидат попри частку ukrposhta.
    const np = await carrierSum("nova_post", "500.00", "2026-03-31");
    expect((await allocationCandidates(env.handle.db, await expenseRow(np), { includeTestOrders: false })).map((x) => x.id)).toEqual([e.orderId]);
    expect([...(await shares(np)).entries()]).toEqual([[e.orderId, "500.00"]]);
    for (const [id, want] of [
      [c.orderId, ["alloc -310.00", "inv -305.00"]],
      [d.orderId, ["alloc -300.00"]],
      [e.orderId, ["alloc -310.00", "alloc -500.00"]],
    ] as const) {
      const st = await shipping(id);
      expect(st, id).toMatchObject({ state: "actual", basis: "allocated" });
      expect(isForecastCounted("shipping_cost", st)).toBe(false);
      expect(await facts(id)).toEqual(want);
    }
  });

  it("carrier-2 sum without an invoice for carrier 1: carrier-1 waybill keeps its own forecast «≈», the carrier-2 waybill its share — never both", async () => {
    const f = await order("2026-02-05", { waybills: [{ number: "20450000003001", estimate: "300.00" }], external: [{ number: "20450000003011", carrier: "ukrposhta" }] });
    const up = await carrierSum("ukrposhta", "250.00", "2026-02-28");
    expect([...(await shares(up)).entries()]).toEqual([[f.orderId, "250.00"]]);
    const st = await shipping(f.orderId);
    expect(st).toMatchObject({ state: "partial", hasForecast: true, basis: "carrier_reported" });
    expect(await forecastsOf(f.orderId)).toEqual(["-300.00 UAH"]);
    expect(await facts(f.orderId)).toEqual(["alloc -250.00"]);
  });
});
