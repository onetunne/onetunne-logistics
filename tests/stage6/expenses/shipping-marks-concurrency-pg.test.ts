/**
 * Етап 6, виправлення після раунду 3 — правило 10 (docs/stage6-design.md §10.3, §17.8, §20.3), PostgreSQL: позначка
 * власника «Платить отримувач» / «Без витрат на доставку» (дія: FINO(X) → рядок order_finance → WP4 → постановка
 * перерахунку останнім записом) ПАРАЛЕЛЬНО із завданням перерахунку суми перевізника (FIOP суми → рядок витрати →
 * розподіл → FINO усіх замовлень суми одним упорядкованим набором). Без взаємоблокувань (40P01), після наступного
 * завдання Σ часток = сума точно, замовлення з позначкою частки не має, решта — рівно одну діючу частку.
 * Справжні потоки (замовлення як етапи 2–5, WP4, сервіси WP6/WP4, обробник). Дані вигадані.
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { financeEntries, financeExpenses, orderFinance } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { currentAllocations } from "~/modules/expenses/allocation.server";
import { createExpense } from "~/modules/expenses/expenses.server";
import { runExpenseReallocation } from "~/modules/expenses/reallocation.server";
import { saveFinanceSettings } from "~/modules/finance/core/settings.server";
import { parseOrderComponents } from "~/modules/finance/core/states";
import { setOrderFinanceFlag } from "~/modules/order-finance/actions.server";
import { G9_RATES } from "../reference/golden/rates";
import type { TestEnv } from "../../helpers";
import { activeEntriesWhere, createShipOrder, ctxAt, insertRefRates, openImportEnv } from "../import/helpers";

const AT = "2026-11-11T09:00:00Z";

describe.skipIf(!process.env.TEST_DATABASE_URL)("owner shipping marks in parallel with the carrier-sum reallocation job (PostgreSQL)", () => {
  let env: TestEnv;
  const ctx = () => ctxAt(env, AT);
  beforeAll(async () => {
    env = await openImportEnv();
    await insertRefRates(env.handle.db, G9_RATES);
    await saveFinanceSettings(ctx(), { shippingForecast: { historyDays: 90, minSamples: 3, byCountry: [{ country: "DE", amount: "310.00", currency: "UAH" }] } });
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });

  it("set / clear a mark concurrently with the job: no deadlock, exact shares, the marked order never keeps a share", async () => {
    const db = env.handle.db;
    const reallocate = (id: string) => runExpenseReallocation(db, SYSTEM_ACTOR, id, { mode: "production", now: new Date(AT) });
    for (let round = 0; round < 4; round++) {
      const month = `2026-0${round + 2}`;
      const ids: string[] = [];
      for (let i = 0; i < 4; i++) {
        const day = `${month}-0${i + 3}`;
        const o = await createShipOrder(db, { placedAt: `${day}T07:00:00Z`, handedOverAt: `${day}T12:00:00Z`, waybills: [{ number: `2045${String(round).padStart(2, "0")}0000070${i}`, estimate: `${(i + 1) * 100}.00` }] });
        ids.push(o.orderId);
      }
      const e = await createExpense(ctx(), { operationId: randomUUID(), category: "shipping_cost", amount: "1000.00", currency: "UAH", dateMode: "single", expenseDate: `${month}-28`, carrierCode: "nova_post", coverage: "covers" });
      // Ваги 100 / 200 / 300 / 400 → 100,00 / 200,00 / 300,00 / 400,00.
      const [first, second] = round % 2 === 0 ? [ids[0]!, ids[3]!] : [ids[3]!, ids[0]!];
      // Застаріла частка (позначка на `first`) — є що перераховувати; паралельно — позначка на `second` і завдання.
      await setOrderFinanceFlag(ctx(), { orderId: first, flag: "recipient_pays", active: true, reason: "Платить отримувач" });
      await Promise.all([
        reallocate(e.id),
        setOrderFinanceFlag(ctx(), { orderId: second, flag: "no_shipping_cost", active: true, reason: "Без витрат на доставку" }),
      ]);
      // Наступне завдання (його поставила дія або попереднє завдання) — і перевірка.
      await reallocate(e.id);
      const [row] = await db.select().from(financeExpenses).where(eq(financeExpenses.id, e.id));
      const shares = await currentAllocations(db, row!);
      const rest = ids.filter((id) => id !== first && id !== second);
      expect(shares.map((s) => s.orderId).sort(), `round ${round}`).toEqual([...rest].sort());
      expect(shares.reduce((s, a) => s + BigInt(a.amount.replace(".", "")), 0n), `round ${round}`).toBe(100000n);
      // 1 000,00 між двома середніми замовленнями з вагами 200 / 300 → 400,00 / 600,00.
      expect(Object.fromEntries(shares.map((s) => [s.orderId, s.amount])), `round ${round}`).toEqual({ [ids[1]!]: "400.00", [ids[2]!]: "600.00" });
      for (const id of [first, second]) {
        expect(await activeEntriesWhere(db, and(eq(financeEntries.orderId, id), eq(financeEntries.sourceType, "allocation"))!), `round ${round}`).toEqual([]);
        const [f] = await db.select().from(orderFinance).where(eq(orderFinance.orderId, id));
        expect(parseOrderComponents(f!.components)?.shipping_cost?.state, `round ${round}`).toBe("not_applicable");
      }
      for (const id of rest) {
        const active = await activeEntriesWhere(db, and(eq(financeEntries.orderId, id), eq(financeEntries.sourceType, "allocation"))!);
        expect(active.length, `round ${round}`).toBe(1);
      }
      // Зняття позначки паралельно із завданням — замовлення знову отримує частку після наступного перерахунку.
      await Promise.all([reallocate(e.id), setOrderFinanceFlag(ctx(), { orderId: second, flag: "no_shipping_cost", active: false, reason: "Помилково" })]);
      await reallocate(e.id);
      const [row2] = await db.select().from(financeExpenses).where(eq(financeExpenses.id, e.id));
      const after = await currentAllocations(db, row2!);
      expect(after.map((s) => s.orderId).sort(), `round ${round}`).toEqual([...rest, second].sort());
      expect(after.reduce((s, a) => s + BigInt(a.amount.replace(".", "")), 0n), `round ${round}`).toBe(100000n);
    }
  }, 300_000);
});
