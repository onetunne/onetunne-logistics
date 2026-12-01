/**
 * Етап 6, WP5: рішення щодо правил 3 і 10 огляду CI2-fix2 §B («одне джерело вартості доставки», docs/stage6-design.md
 * §10.3, §21.5 «Відхилення раунду 3 (WP5)») — через справжні сервіси WP5 (імпорт), WP6 (сума періоду перевізника,
 * перерахунок розподілу) і WP4 (syncOrderFinance):
 * - правило 3 (кілька накладних замовлення): предикат «складник доставки фактичний» ОДИН для WP4 і WP6 — будь-який
 *   зіставлений рядок нарахування діючого документа, що проводить. Після імпорту рахунку однієї з двох накладних частка
 *   суми періоду застаріває (WP4 «очікує перерахунку»), перерахунок переносить усю суму на інших кандидатів; замовлення —
 *   `partial`: «Факт» — лише рядок рахунку (без частки, без прогнозу), прогноз неоплаченої накладної — окремо «≈».
 *   Σ часток = сума періоду точно (нічого не загублено й не продубльовано у «Факті»).
 * - правило 10 (позначки власника): «Платить отримувач» → складник «Не застосовується», прогнозу немає → вага 0 →
 *   частки суми перевізника не отримує (розподіл за прогнозом); Σ часток = сума точно.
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
import { saveFinanceSettings } from "~/modules/finance/core/settings.server";
import { parseOrderComponents } from "~/modules/finance/core/states";
import { setOrderFinanceFlag } from "~/modules/order-finance/actions.server";
import { G9_RATES } from "../reference/golden/rates";
import type { RefCarrierDocument } from "../reference/model";
import type { TestEnv } from "../../helpers";
import { activeEntriesWhere, createShipOrder, ctxAt, importDocument, insertRefRates, openImportEnv, type ShipOrder } from "./helpers";

const T_PAID = "2026-10-05T07:00:00Z";
const T_HANDOVER = "2026-10-05T12:00:00Z";
const AT = "2026-11-11T09:00:00Z";

let env: TestEnv;
const o = new Map<string, ShipOrder>();
let expenseId = "";
const ctx = () => ctxAt(env, AT);

async function shipping(orderId: string) {
  const [row] = await env.handle.db.select().from(orderFinance).where(eq(orderFinance.orderId, orderId));
  return parseOrderComponents(row!.components)?.shipping_cost ?? null;
}
const forecastsOf = async (orderId: string) =>
  (await env.handle.db.select().from(orderFinanceForecasts).where(and(eq(orderFinanceForecasts.orderId, orderId), eq(orderFinanceForecasts.component, "shipping_cost")))).map((f) => `${f.amount} ${f.currency.trim()}`);
async function allocations() {
  const [e] = await env.handle.db.select().from(financeExpenses).where(eq(financeExpenses.id, expenseId));
  return currentAllocations(env.handle.db, e!);
}
const shareOf = async (orderId: string) => (await allocations()).find((a) => a.orderId === orderId)?.amount ?? null;
const sumAllocations = async () => (await allocations()).reduce((s, a) => s + BigInt(a.amount.replace(".", "")), 0n);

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
  it("«Платить отримувач» → not_applicable, no forecast weight, no share of the carrier sum; Σ shares = the sum exactly", async () => {
    expect((await shipping(o.get("recipient")!.orderId))?.state).toBe("not_applicable");
    expect(await forecastsOf(o.get("recipient")!.orderId)).toEqual([]);
    const share = await shareOf(o.get("recipient")!.orderId);
    expect(share === null || share === "0.00").toBe(true);
    expect(await shareOf(o.get("multi")!.orderId)).not.toBeNull();
    expect(await shareOf(o.get("other")!.orderId)).not.toBeNull();
    expect(await sumAllocations()).toBe(100000n);
  });
});

describe("CI2-fix2 §B rule 3: an order with two waybills, one invoiced", () => {
  it("import of one waybill's line → the share goes stale (awaiting reallocation) and the order leaves the candidates (same predicate as WP4)", async () => {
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
    const st = await shipping(multi);
    expect([st?.state, st?.reason]).toEqual(["missing", "awaiting_reallocation"]);
    const [e] = await env.handle.db.select().from(financeExpenses).where(eq(financeExpenses.id, expenseId));
    const candidates = await allocationCandidates(env.handle.db, e!, { includeTestOrders: false });
    expect(candidates.map((c) => c.id)).not.toContain(multi);
    expect(candidates.map((c) => c.id)).toContain(o.get("other")!.orderId);
  });

  it("after reallocation: the whole sum on the other candidates; the order is partial — «Факт» = the invoice line only, «≈» = the uninvoiced waybill", async () => {
    const multi = o.get("multi")!.orderId;
    const outcome = await runExpenseReallocation(env.handle.db, SYSTEM_ACTOR, expenseId, { mode: "production", now: new Date(AT) });
    expect(outcome.status).toBe("reallocated");
    expect(await shareOf(multi)).toBeNull();
    expect(await sumAllocations()).toBe(100000n);
    const st = await shipping(multi);
    expect(st?.state).toBe("partial");
    expect(await forecastsOf(multi)).toEqual(["-310.00 UAH"]);
    const fact = await activeEntriesWhere(env.handle.db, and(eq(financeEntries.orderId, multi), eq(financeEntries.category, "shipping_cost"))!);
    expect(fact.map((x) => [x.idempotencyKey.startsWith("inv:"), x.amount])).toEqual([[true, "-305.00"]]);
    expect(await activeEntriesWhere(env.handle.db, and(eq(financeEntries.orderId, multi), like(financeEntries.idempotencyKey, "alloc:%"))!)).toEqual([]);
  });
});
