/**
 * Етап 6, WP12b (крок S3), §20.3 і §17.8 / F10 на СПРАВЖНЬОМУ PostgreSQL 16: гарячі шляхи РІЗНИХ пакетів одночасно —
 *  WP4 синхронізація кожного замовлення (окремі транзакції), WP6 сума періоду комісій PayPal (розподіл на всі замовлення)
 *  та її виправлення й анулювання, WP6 нове правило комісій (пересинхронізація всіх замовлень шлюзу), WP7 новий код
 *  партнера (пересинхронізація замовлень з кодом), WP5 імпорт рахунку перевізника (syncOrderFinanceMany), WP2 рухи складу
 *  з наслідками для замовлень (продажі через applyMovements → оцінка → синхронізація), завдання перерахунку суми —
 *  у кількох хвилях Promise.allSettled на тих самих замовленнях і тих самих варіантах.
 * Перевіряється: жодного взаємоблокування (40P01) і жодної іншої непередбаченої помилки; після хвиль стан — нерухома
 * точка (повторна синхронізація й перерахунок нічого не змінюють, I3); кожна сума періоду розподілена точно (Σ часток =
 * сума, одна частка на замовлення версії); ключі записів унікальні. Лише з TEST_DATABASE_URL (на PGlite пропускається).
 */
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { financeEntries, financeExpenseAllocations, financeExpenses, shipments } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { createExpense, replaceExpense, voidExpense } from "~/modules/expenses/expenses.server";
import { saveFeeRule } from "~/modules/expenses/fee-rules.server";
import { runExpenseReallocation } from "~/modules/expenses/reallocation.server";
import { addPartnerCode } from "~/modules/partners/partners.server";
import { syncOrderFinanceAt } from "~/modules/order-finance/sync.server";
import { eachDay } from "~/lib/periods";
import { moves } from "../costing/db-helpers";
import { stockItemFor } from "../../stage5/helpers";
import { importDocument } from "../import/helpers";
import type { RefCarrierDocument, RefOrderFacts, RefRate } from "../reference/model";
import { GoldenOrder, openGoldenEnv, prodCtx, type GoldenEnv } from "../golden/helpers";

const PG = Boolean(process.env.TEST_DATABASE_URL);
const NOW = "2026-11-20T10:00:00Z";

/** Код помилки з будь-якого рівня обгортки (drizzle → pg). */
function codesOf(e: unknown): string[] {
  const out: string[] = [];
  let x: unknown = e;
  for (let i = 0; i < 5 && x && typeof x === "object"; i++) {
    const o = x as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof o.code === "string") out.push(o.code);
    if (typeof o.message === "string" && /deadlock/i.test(o.message)) out.push("deadlock");
    x = o.cause;
  }
  return out;
}

describe.skipIf(!PG)("PostgreSQL: hot paths of WP2 / WP4 / WP5 / WP6 / WP7 in parallel (§17.8, §20.3)", () => {
  let env: GoldenEnv;
  const os: GoldenOrder[] = [];
  let partnerId = "";
  const expenseIds: string[] = [];
  const waybills: string[] = [];

  beforeAll(async () => {
    const rates: RefRate[] = [...eachDay({ from: "2026-10-01", to: "2026-12-31" })].map((d) => ({ currency: "EUR", date: d, rate: "48.5000", source: "nbu" as const }));
    env = await openGoldenEnv(rates);
    for (let i = 0; i < 8; i++) {
      const day = `2026-11-${String(3 + i).padStart(2, "0")}`;
      const ref: RefOrderFacts = {
        id: `pgmix-${i}`,
        currency: "EUR",
        country: "DE",
        placedAt: `${day}T08:00:00Z`,
        handedOverAt: `${day}T15:00:00Z`,
        lines: [
          { id: `pgmix-${i}-a`, productId: "pA", quantity: 1 },
          { id: `pgmix-${i}-b`, productId: "pB", quantity: 1 },
        ],
        sales: [
          { id: `pgmix-${i}-sa`, agreement: "order", lineType: "PRODUCT", lineId: `pgmix-${i}-a`, productId: "pA", quantity: 1, totalAmount: `${60 + i}.00`, taxAmount: "0.00", happenedAt: `${day}T08:00:00Z` },
          { id: `pgmix-${i}-sb`, agreement: "order", lineType: "PRODUCT", lineId: `pgmix-${i}-b`, productId: "pB", quantity: 1, totalAmount: "40.00", taxAmount: "0.00", happenedAt: `${day}T08:00:00Z` },
        ],
        transactions: [{ id: `pgmix-${i}-t`, kind: "SALE", status: "SUCCESS", amount: `${100 + i}.00`, processedAt: `${day}T08:00:00Z`, gateway: "PayPal", fees: [] }],
        valuations: [{ id: `pgmix-${i}-pk`, kind: "material", quantity: 1, value: "15.00", currency: "UAH", occurredAt: `${day}T15:00:00Z` }],
        waybills: [{ id: `pgmix-${i}-wb`, source: "app", number: "x", country: "DE", frozenForecast: { basis: "carrier_reported", amount: "450.00", currency: "UAH" } }],
        invoiceLines: [],
        ...(i === 0 ? { feeRule: { kind: "percent", percentBp: 349 }, partner: { partnerId: "p-pgmix", rateBp: 1000, holdDays: 30 } } : {}),
      } as RefOrderFacts;
      const o = new GoldenOrder(env, ref, { partnerCode: "PGMIX" });
      for (const prev of os) {
        for (const [k, v] of prev.variantIds) o.variantIds.set(k, v);
        for (const [k, v] of prev.stockItemIds) o.stockItemIds.set(k, v);
      }
      await o.create();
      await o.advance(`${day}T16:00:00Z`);
      const wb = `2045${String(Date.now() % 1e6).padStart(6, "0")}${String(i).padStart(4, "0")}`;
      await env.db.update(shipments).set({ carrierCode: "nova_post", waybillNumber: wb, trackingNumber: wb }).where(eq(shipments.orderId, o.orderId));
      waybills.push(wb);
      os.push(o);
    }
    // Варіанти відкрито для обліку (як після «Відкрити облік» етапу 5) — продажі через applyMovements дозволені.
    for (const p of ["pA", "pB"]) await stockItemFor(env.db, os[0]!.variantIds.get(p)!);
    const [pe] = await env.db.select({ id: financeEntries.partnerId }).from(financeEntries).where(eq(financeEntries.category, "partner_commission")).limit(1);
    partnerId = pe!.id!;
  }, 300_000);

  afterAll(async () => {
    await env?.close();
  });

  async function wave(label: string, ops: Array<() => Promise<unknown>>) {
    const results = await Promise.allSettled(ops.map((f) => f()));
    const failures = results.flatMap((r, i) => (r.status === "rejected" ? [{ i, codes: codesOf(r.reason), msg: String((r.reason as Error)?.message ?? r.reason).slice(0, 200) }] : []));
    expect(failures.filter((f) => f.codes.includes("40P01") || f.codes.includes("deadlock")), `${label}: deadlocks`).toEqual([]);
    // Кожна операція хвилі має пройти: паралельність лише впорядковує їх (блокування), а не відхиляє.
    expect(failures, `${label}: failures`).toEqual([]);
    return results;
  }

  const syncAll = () => os.map((o) => () => env.db.transaction((tx) => syncOrderFinanceAt(tx, SYSTEM_ACTOR, o.orderId, { now: new Date(NOW) })));

  it("wave 1: order syncs ‖ PayPal period sum ‖ new fee rule (resync) ‖ new partner code (resync) ‖ carrier invoice import ‖ stock movements of the same variants", async () => {
    const ctx = prodCtx(env, NOW);
    const doc: RefCarrierDocument = {
      id: "pgmix-doc-1",
      carrier: "nova_post",
      accountRef: "PGMIX",
      invoiceNumber: `PGMIX-1-${Date.now() % 1e6}`,
      kind: "invoice",
      sha256: "-",
      invoiceDate: "2026-11-18",
      total: null,
      importedAt: NOW,
      rows: waybills.slice(0, 4).map((w, i) => ({ rowNumber: i + 2, number: w, service: "Доставка", amount: `${460 + i}.00`, currency: "UAH", chargeDate: `2026-11-${String(4 + i).padStart(2, "0")}` })),
    };
    const pA = os[0]!.stockItemIds.get("pA")!;
    const pB = os[0]!.stockItemIds.get("pB")!;
    await wave("wave 1", [
      ...syncAll(),
      async () => expenseIds.push((await createExpense(ctx, { operationId: randomUUID(), category: "payment_fees", amount: "61.37", currency: "EUR", dateMode: "period", periodFrom: "2026-11-01", periodTo: "2026-11-30", gateway: "PayPal" })).id),
      () => saveFeeRule(ctx, { gateway: "PayPal", kind: "payment", percent: "3,9", noFees: false, appliesFrom: "2026-11-01", reason: "Новий тариф (вигадано)" }),
      () => addPartnerCode(ctx, { partnerId, source: "discount_code", code: "PGMIX2" }),
      () => importDocument(ctx, { doc }),
      () => moves(env.db, [{ stockItemId: pB, type: "receipt_manual", onHandDelta: 5, unitCost: "120.00", costCurrency: "UAH", reason: "purchase" }, { stockItemId: pA, type: "receipt_manual", onHandDelta: 5, unitCost: "200.00", costCurrency: "UAH", reason: "purchase" }]),
      () => moves(env.db, os.slice(0, 4).flatMap((o) => [{ stockItemId: pA, type: "consume_sale" as const, onHandDelta: -1, orderId: o.orderId, orderLineItemId: o.lineIds.get(`${o.ref.id}-a`)! }])),
      () => moves(env.db, os.slice(4).flatMap((o) => [{ stockItemId: pB, type: "consume_sale" as const, onHandDelta: -1, orderId: o.orderId, orderLineItemId: o.lineIds.get(`${o.ref.id}-b`)! }])),
    ]);
  });

  it("wave 2: replacing the period sum ‖ a second sum ‖ the reallocation job ‖ order syncs ‖ more stock movements", async () => {
    const ctx = prodCtx(env, NOW);
    const pA = os[0]!.stockItemIds.get("pA")!;
    await wave("wave 2", [
      ...syncAll(),
      async () => {
        const r = await replaceExpense(ctx, { operationId: randomUUID(), expenseId: expenseIds[0]!, category: "payment_fees", amount: "64.13", currency: "EUR", dateMode: "period", periodFrom: "2026-11-01", periodTo: "2026-11-30", gateway: "PayPal", reason: "Уточнена сума (вигадано)" });
        expenseIds[0] = r.id;
      },
      async () => expenseIds.push((await createExpense(ctx, { operationId: randomUUID(), category: "shipping_cost", amount: "1210.00", currency: "UAH", dateMode: "period", periodFrom: "2026-11-01", periodTo: "2026-11-30", carrierCode: "nova_post" })).id),
      () => runExpenseReallocation(env.db, SYSTEM_ACTOR, expenseIds[0]!, { mode: "production", now: new Date(NOW) }),
      () => moves(env.db, os.slice(4).map((o) => ({ stockItemId: pA, type: "consume_sale" as const, onHandDelta: -1, orderId: o.orderId, orderLineItemId: o.lineIds.get(`${o.ref.id}-a`)! }))),
    ]);
  });

  it("wave 3: voiding one sum ‖ reallocating the other ‖ order syncs", async () => {
    const ctx = prodCtx(env, NOW);
    await wave("wave 3", [
      ...syncAll(),
      () => voidExpense(ctx, { expenseId: expenseIds[1]!, reason: "Помилково (вигадано)" }),
      ...expenseIds.map((id) => () => runExpenseReallocation(env.db, SYSTEM_ACTOR, id, { mode: "production", now: new Date(NOW) })),
    ]);
  });

  it("afterwards the state is a fixed point: reallocation + full resync change nothing (I3); every active sum is split exactly (I7), one share per order", async () => {
    for (const id of expenseIds) await runExpenseReallocation(env.db, SYSTEM_ACTOR, id, { mode: "production", now: new Date(NOW) });
    for (const o of os) await env.db.transaction((tx) => syncOrderFinanceAt(tx, SYSTEM_ACTOR, o.orderId, { now: new Date(NOW) }));
    const keys = async () => (await env.db.select({ k: financeEntries.idempotencyKey, a: financeEntries.amount }).from(financeEntries)).map((x) => `${x.k}=${x.a}`).sort();
    const before = await keys();
    expect(new Set(before.map((k) => k.split("=")[0])).size, "unique keys").toBe(before.length);
    for (const id of expenseIds) await runExpenseReallocation(env.db, SYSTEM_ACTOR, id, { mode: "production", now: new Date(NOW) });
    for (const o of os) await env.db.transaction((tx) => syncOrderFinanceAt(tx, SYSTEM_ACTOR, o.orderId, { now: new Date(NOW) }));
    expect(await keys()).toEqual(before);
    const active = await env.db.select().from(financeExpenses).where(and(inArray(financeExpenses.id, expenseIds), eq(financeExpenses.status, "active")));
    expect(active.length).toBeGreaterThan(0);
    for (const e of active) {
      const shares = await env.db.select().from(financeExpenseAllocations).where(and(eq(financeExpenseAllocations.expenseId, e.id), eq(financeExpenseAllocations.expenseVersion, e.version)));
      if (shares.length === 0) continue;
      expect(new Set(shares.map((s) => s.orderId)).size, `${e.category} one share per order`).toBe(shares.length);
      const total = shares.reduce((a, s) => a + BigInt(s.amount.replace(".", "")), 0n);
      expect(total, `${e.category} Σ shares`).toBe(BigInt(e.amount.replace(".", "")));
    }
  });
});
