/**
 * Етап 6: правила 3 і 10 огляду CI2-fix2 §B («одне джерело вартості доставки», docs/stage6-design.md §10.3, §21.5
 * «Виправлення після раунду 3 (правила 3 і 10)») — через справжні сервіси WP5 (імпорт, анулювання рахунку), WP6 (сума
 * періоду перевізника, перерахунок розподілу) і WP4 (syncOrderFinance). Раніше (раунд 3) тест фіксував обмеження:
 * рахунок однієї з двох накладних знімав замовлення з кандидатів, і прогноз другої накладної рахувався в «≈ Прогноз»
 * поряд із сумою перевізника, що вже містить її вартість (подвійний облік). Тепер — ПО НАКЛАДНІЙ:
 * - правило 3: замовлення — кандидат суми перевізника X, доки має НЕОПЛАЧЕНУ накладну X; вага — лише прогнози
 *   неоплачених накладних; рахунок на одну з накладних (і його анулювання) змінює покритий набір → частка застаріла →
 *   перерахунок; накладна з часткою свого прогнозу в «≈ Прогноз» не додає;
 * - правило 10: позначка «Платить отримувач» — замовлення НЕ кандидат (ні за прогнозом, ні за виручкою).
 * Суми — точно (вручну):
 *   ваги v1: multi = 300,00 (знімок carrier_reported накладної 605) + 310,00 (owner_table DE накладної 606) = 610,00;
 *   other = 400,00 → 1 000,00 × 610/1010 = 603,960… → 603,96; × 400/1010 = 396,039… → 396,03 + остача 0,01 → 396,04.
 *   Після рахунку 605: multi = 310,00, other = 400,00 → × 310/710 = 436,619… → 436,61 + 0,01 (більша остача) = 436,62;
 *   × 400/710 = 563,380… → 563,38. Σ = 1 000,00.
 * Дані вигадані.
 */
import { randomUUID } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { financeEntries, financeExpenses, orderFinance, orderFinanceForecasts } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { allocationCandidates, currentAllocations } from "~/modules/expenses/allocation.server";
import { createExpense } from "~/modules/expenses/expenses.server";
import { runExpenseReallocation } from "~/modules/expenses/reallocation.server";
import { voidCarrierInvoice } from "~/modules/finance-import/invoices.server";
import { saveFinanceSettings } from "~/modules/finance/core/settings.server";
import { parseOrderComponents } from "~/modules/finance/core/states";
import { setOrderFinanceFlag } from "~/modules/order-finance/actions.server";
import { isForecastCounted } from "~/modules/order-finance/components";
import { G9_RATES } from "../reference/golden/rates";
import type { RefCarrierDocument } from "../reference/model";
import type { TestEnv } from "../../helpers";
import { activeEntriesWhere, createShipOrder, ctxAt, importDocument, insertRefRates, openImportEnv, type ShipOrder } from "../import/helpers";

const T_PAID = "2026-10-05T07:00:00Z";
const T_HANDOVER = "2026-10-05T12:00:00Z";
const AT = "2026-11-11T09:00:00Z";

let env: TestEnv;
const o = new Map<string, ShipOrder>();
let expenseId = "";
let invoiceId = "";
const ctx = () => ctxAt(env, AT);

async function shipping(orderId: string) {
  const [row] = await env.handle.db.select().from(orderFinance).where(eq(orderFinance.orderId, orderId));
  return parseOrderComponents(row!.components)?.shipping_cost ?? null;
}
const forecastsOf = async (orderId: string) =>
  (await env.handle.db.select().from(orderFinanceForecasts).where(and(eq(orderFinanceForecasts.orderId, orderId), eq(orderFinanceForecasts.component, "shipping_cost")))).map((f) => `${f.amount} ${f.currency.trim()}`);
async function expense() {
  const [e] = await env.handle.db.select().from(financeExpenses).where(eq(financeExpenses.id, expenseId));
  return e!;
}
const allocations = async () => currentAllocations(env.handle.db, await expense());
const shareOf = async (orderId: string) => (await allocations()).find((a) => a.orderId === orderId)?.amount ?? null;
const sumAllocations = async () => (await allocations()).reduce((s, a) => s + BigInt(a.amount.replace(".", "")), 0n);
const shippingFacts = async (orderId: string) =>
  (await activeEntriesWhere(env.handle.db, and(eq(financeEntries.orderId, orderId), eq(financeEntries.category, "shipping_cost"))!)).map((x) => `${x.idempotencyKey.split(":")[0]} ${x.amount}`).sort();
const reallocate = () => runExpenseReallocation(env.handle.db, SYSTEM_ACTOR, expenseId, { mode: "production", now: new Date(AT) });

beforeAll(async () => {
  env = await openImportEnv();
  await insertRefRates(env.handle.db, G9_RATES);
  const mk = async (name: string, spec: Parameters<typeof createShipOrder>[1]) => o.set(name, await createShipOrder(env.handle.db, spec));
  // Одне діюче відправлення застосунку на замовлення (етап 3) + зовнішній номер того самого перевізника (§7.1) з
  // прогнозом «таблиця власника» (DE 310,00 UAH).
  await saveFinanceSettings(ctx(), { shippingForecast: { historyDays: 90, minSamples: 3, byCountry: [{ country: "DE", amount: "310.00", currency: "UAH" }] } });
  await mk("multi", { placedAt: T_PAID, handedOverAt: T_HANDOVER, waybills: [{ number: "20450000000605", weightGrams: 800, estimate: "300.00" }], external: [{ number: "20450000000606", carrier: "nova_post" }] });
  await mk("other", { placedAt: T_PAID, handedOverAt: T_HANDOVER, waybills: [{ number: "20450000000608", weightGrams: 1000, estimate: "400.00" }] });
  await mk("recipient", { placedAt: T_PAID, handedOverAt: T_HANDOVER, waybills: [{ number: "20450000000609", weightGrams: 1000, estimate: "350.00" }] });
  await setOrderFinanceFlag(ctx(), { orderId: o.get("recipient")!.orderId, flag: "recipient_pays", active: true, reason: "Доставку оплатив покупець перевізнику" });
  const r = await createExpense(ctx(), {
    operationId: randomUUID(),
    category: "shipping_cost",
    amount: "1000.00",
    currency: "UAH",
    dateMode: "single",
    expenseDate: "2026-10-20",
    carrierCode: "nova_post",
    coverage: "covers",
  });
  expenseId = r.id;
}, 120_000);
afterAll(async () => {
  await env?.close();
});

describe("CI2-fix2 §B rule 10: owner shipping marks", () => {
  it("«Платить отримувач» → not_applicable, NOT a candidate, no share; Σ shares = the sum exactly", async () => {
    const recipient = o.get("recipient")!.orderId;
    expect((await shipping(recipient))?.state).toBe("not_applicable");
    expect(await forecastsOf(recipient)).toEqual([]);
    expect((await allocationCandidates(env.handle.db, await expense(), { includeTestOrders: false })).map((c) => c.id)).not.toContain(recipient);
    expect(await shareOf(recipient)).toBeNull();
    expect(await shareOf(o.get("multi")!.orderId)).toBe("603.96");
    expect(await shareOf(o.get("other")!.orderId)).toBe("396.04");
    expect(await sumAllocations()).toBe(100000n);
  });
});

describe("CI2-fix2 §B rule 3: an order with two waybills of the same carrier", () => {
  it("before any invoice: the share covers both uninvoiced waybills — shipping actual (allocated), nothing counted in «≈ Прогноз»", async () => {
    const st = await shipping(o.get("multi")!.orderId);
    expect(st).toMatchObject({ state: "actual", basis: "allocated" });
    expect(isForecastCounted("shipping_cost", st)).toBe(false);
    expect(await shippingFacts(o.get("multi")!.orderId)).toEqual(["alloc -603.96"]);
  });

  it("an invoice line for ONE waybill → the order stays a candidate for the other waybill, but its share goes stale (covered set changed)", async () => {
    const multi = o.get("multi")!.orderId;
    const d: RefCarrierDocument = {
      id: "R3-1",
      carrier: "nova_post",
      accountRef: "",
      invoiceNumber: "R3-1",
      kind: "invoice",
      sha256: "",
      invoiceDate: "2026-10-31",
      total: null,
      importedAt: AT,
      rows: [{ rowNumber: 2, number: "20450000000605", service: "Доставка", amount: "305.00", currency: "UAH", chargeDate: "2026-10-06" }],
    };
    const { save } = await importDocument(ctx(), { doc: d });
    expect(save.status).toBe("saved");
    if (save.status === "saved") invoiceId = save.invoiceId;
    const st = await shipping(multi);
    expect([st?.state, st?.reason]).toEqual(["missing", "awaiting_reallocation"]);
    expect(isForecastCounted("shipping_cost", st)).toBe(false);
    const candidates = await allocationCandidates(env.handle.db, await expense(), { includeTestOrders: false });
    const c = candidates.find((x) => x.id === multi);
    expect(c?.shippingCover?.map((w) => w.key)).toEqual([`external:${o.get("multi")!.externalIds[0]}`]);
    expect(candidates.map((x) => x.id)).toContain(o.get("other")!.orderId);
  });

  it("after reallocation: a share for the uninvoiced waybill only (310 vs 400) — 436,62 / 563,38; «Факт» = invoice + share, nothing counted in «≈»", async () => {
    const multi = o.get("multi")!.orderId;
    const outcome = await reallocate();
    expect(outcome.status).toBe("reallocated");
    expect(await shareOf(multi)).toBe("436.62");
    expect(await shareOf(o.get("other")!.orderId)).toBe("563.38");
    expect(await sumAllocations()).toBe(100000n);
    const st = await shipping(multi);
    expect(st).toMatchObject({ state: "actual", basis: "allocated" });
    expect(isForecastCounted("shipping_cost", st)).toBe(false);
    // Довідковий рядок — вага частки (прогноз накладної 606), не «≈».
    expect(await forecastsOf(multi)).toEqual(["-310.00 UAH"]);
    expect(await shippingFacts(multi)).toEqual(["alloc -436.62", "inv -305.00"]);
    expect(await activeEntriesWhere(env.handle.db, and(eq(financeEntries.orderId, multi), like(financeEntries.idempotencyKey, "alloc:%:v1%"))!)).toEqual([]);
    // Повторний перерахунок — без змін (той самий набір накладних і ті самі суми).
    expect((await reallocate()).status).toBe("unchanged");
  });

  it("void of the invoice → the waybill is uninvoiced again → stale → reallocation over both waybills (610 vs 400): 603,96 / 396,04", async () => {
    const multi = o.get("multi")!.orderId;
    const v = await voidCarrierInvoice(ctx(), { invoiceId, reason: "Рахунок імпортовано помилково" });
    expect(v.voided).toBe(true);
    expect((await shipping(multi))?.reason).toBe("awaiting_reallocation");
    expect((await reallocate()).status).toBe("reallocated");
    expect(await shareOf(multi)).toBe("603.96");
    expect(await shareOf(o.get("other")!.orderId)).toBe("396.04");
    expect(await sumAllocations()).toBe(100000n);
    expect(await shipping(multi)).toMatchObject({ state: "actual", basis: "allocated" });
    expect(await shippingFacts(multi)).toEqual(["alloc -603.96"]);
  });
});
