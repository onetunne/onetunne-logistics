/**
 * Етап 6, крок S4b (F3): лічильники пунктів ☐ чек-листа місяця — двома згрупованими запитами (computeChecklistFacts →
 * confirmItemCounts + чисте confirmItemCountsOf) замість двох запитів на пункт. Результат НЕ змінився: для КОЖНОГО
 * пункту й КОЖНОГО місяця факти чек-листа дорівнюють лічильникам по одному пункту (confirmItemEntries /
 * confirmItemExpenses — ті самі умови, що були в циклі computeChecklistFacts до S4b).
 * - Вигаданий журнал з усіма межами правила: кожна категорія пунктів ☐ і чужі категорії, упаковка із замовленням (не
 *   рахується) і без, packaging_unlinked із замовленням, сторно й сторновані записи (не рахуються), межі місяця; витрати —
 *   активні й анульовані, із замовленням і без, одна дата й період послуги через межу місяців, упаковка (для пункту — 0).
 * - Фінансова демо-база (усі місяці з записами або витратами) — ті самі рівності.
 * - Кількість запитів computeChecklistFacts не залежить від кількості пунктів ☐ (бюджет панелі «Фінанси»).
 * PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "~/db/client.server";
import { financeEntries, financeExpenses } from "~/db/schema";
import { addMonths } from "~/lib/periods";
import { CONFIRM_ITEMS, confirmItemCountsOf, type ConfirmItem } from "~/modules/finance/periods/checklist";
import { computeChecklistFacts, confirmItemEntries, confirmItemExpenses } from "~/modules/finance/periods/periods.server";
import type { TestEnv } from "../../helpers";
import { createFinanceDemoEnv, disableFinanceDemoSeed } from "../demo/helpers";
import { insertOrder, openEnv } from "../expenses/helpers";

type Counts = { entries: Record<string, number>; expenses: Record<string, number> };

/** Еталон: по одному пункту (два запити на пункт — як цикл computeChecklistFacts до S4b). */
async function perItem(db: Db, month: string): Promise<Counts> {
  const out: Counts = { entries: {}, expenses: {} };
  for (const item of CONFIRM_ITEMS) {
    out.entries[item] = await confirmItemEntries(db, month, item);
    out.expenses[item] = await confirmItemExpenses(db, month, item);
  }
  return out;
}

async function grouped(db: Db, month: string): Promise<Counts> {
  const f = await computeChecklistFacts(db, month, { mode: "production", today: "2026-12-02", displayCurrencies: ["UAH"], confirmations: {} });
  return { entries: { ...f.entriesByConfirmItem }, expenses: { ...(f.expensesByConfirmItem ?? {}) } };
}

/** Лічильник запитів (select / execute / selectDistinct бази) — як tests/stage6/analytics/perf-pg.test.ts. */
function counting(db: Db): { db: Db; count: () => number } {
  let n = 0;
  const proxy = new Proxy(db, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver) as unknown;
      if (typeof v === "function" && (prop === "execute" || prop === "select" || prop === "selectDistinct")) {
        return (...args: unknown[]) => {
          n++;
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return v;
    },
  });
  return { db: proxy, count: () => n };
}

describe("checklist ☐ counts: grouped queries give the same facts as per-item counting", () => {
  let env: TestEnv;
  let db: Db;
  const AUG = "2026-08-01";
  const SEP = "2026-09-01";
  const OCT = "2026-10-01";
  const NOV = "2026-11-01";
  const DEC = "2026-12-01";

  let k = 0;
  async function entry(category: string, on: string, opts: { orderId?: string | null; reverses?: string } = {}): Promise<string> {
    k += 1;
    const [row] = await db
      .insert(financeEntries)
      .values({
        idempotencyKey: `s4b-cnt:${k}`,
        category,
        recognizedOn: on,
        originalOn: on,
        fxOn: on,
        amount: opts.reverses ? "10.00" : "-10.00",
        currency: "UAH",
        orderId: opts.orderId ?? null,
        sourceType: "demo",
        sourceId: `s4b-${k}`,
        reversesEntryId: opts.reverses ?? null,
        postedBy: "test",
      })
      .returning({ id: financeEntries.id });
    return row!.id;
  }
  async function expense(category: string, dates: { on?: string; from?: string; to?: string }, opts: { orderId?: string; status?: "active" | "voided" } = {}) {
    await db.insert(financeExpenses).values({
      category,
      amount: "25.00",
      currency: "UAH",
      expenseDate: dates.on ?? null,
      periodFrom: dates.from ?? null,
      periodTo: dates.to ?? null,
      orderId: opts.orderId ?? null,
      status: opts.status ?? "active",
      operationId: randomUUID(),
      createdBy: "test",
    });
  }

  beforeAll(async () => {
    env = await openEnv();
    db = env.handle.db;
    const order = await insertOrder(db, { placedOn: "2026-10-05", state: "recognized", recognizedOn: "2026-10-05", profitState: "final" });
    // Кожна категорія пунктів ☐ — у жовтні (зокрема на межах місяця), частина — й у вересні / листопаді.
    for (const [category, on] of [
      ["advertising", "2026-10-01"],
      ["advertising", "2026-10-31"],
      ["payment_fees", "2026-10-12"],
      ["platform_fees", "2026-10-02"],
      ["salaries", "2026-09-30"],
      ["salaries", "2026-11-01"],
      ["rent", "2026-10-15"],
      ["services", "2026-10-16"],
      ["taxes_company", "2026-11-20"],
      ["other_expense", "2026-10-20"],
      ["bank_fees", "2026-10-21"],
      ["bank_fees", "2026-09-03"],
      ["packaging_unlinked", "2026-10-22"],
      ["packaging", "2026-10-23"],
      ["packaging", "2026-09-23"],
      // Чужі категорії — не рахуються в жодному пункті.
      ["sales_product", "2026-10-10"],
      ["cogs", "2026-10-10"],
    ] as const) {
      await entry(category, on);
    }
    // Записи замовлення: комісія рахується (будь-яке замовлення), упаковка із замовленням — НІ, packaging_unlinked — так.
    await entry("payment_fees", "2026-10-13", { orderId: order });
    await entry("packaging", "2026-10-24", { orderId: order });
    await entry("packaging", "2026-10-25", { orderId: order });
    await entry("packaging_unlinked", "2026-10-26", { orderId: order });
    // Сторно: і сторнований запис, і сторно-запис — не діючі (не рахуються).
    const reversedAd = await entry("advertising", "2026-10-05");
    await entry("advertising", "2026-10-06", { reverses: reversedAd });
    const reversedPack = await entry("packaging", "2026-10-07");
    await entry("packaging", "2026-10-08", { reverses: reversedPack });
    const reversedRent = await entry("rent", "2026-09-10");
    await entry("rent", "2026-11-02", { reverses: reversedRent });
    // Витрати періоду: одна дата, період через межу місяців, анульовані, із замовленням, упаковка (для пункту — 0).
    await expense("advertising", { on: "2026-10-31" });
    await expense("advertising", { on: "2026-11-01" });
    await expense("salaries", { from: "2026-09-15", to: "2026-10-15" });
    await expense("rent", { from: "2026-08-01", to: "2026-12-31" });
    await expense("services", { on: "2026-10-09" }, { status: "voided" });
    await expense("payment_fees", { on: "2026-10-09" });
    await expense("payment_fees", { on: "2026-10-10" }, { orderId: order });
    await expense("platform_fees", { from: "2026-10-30", to: "2026-11-02" });
    await expense("taxes_company", { on: "2026-09-30" });
    await expense("other_expense", { on: "2026-10-11" }, { orderId: order });
    await expense("bank_fees", { from: "2026-11-01", to: "2026-11-30" });
    await expense("packaging", { on: "2026-10-12" });
    await expense("shipping_cost", { on: "2026-10-12" });
  });
  afterAll(async () => {
    await env.close();
  });

  it("every item × every month: grouped facts = per-item counts (including empty months)", async () => {
    for (const month of [addMonths(AUG, -1), AUG, SEP, OCT, NOV, DEC]) {
      expect(await grouped(db, month), month).toEqual(await perItem(db, month));
    }
  });

  it("the fixture is not vacuous: October counts follow the rule (packaging only without an order, reversals excluded)", async () => {
    const oct = await grouped(db, OCT);
    expect(oct.entries).toEqual({
      advertising: 2,
      payment_fees: 2,
      platform_fees: 1,
      salaries: 0,
      rent_services: 2,
      taxes_company: 0,
      other_expenses: 2,
      packaging_total_accounted: 3,
    } satisfies Record<ConfirmItem, number>);
    expect(oct.expenses).toEqual({
      advertising: 1,
      payment_fees: 1,
      platform_fees: 1,
      salaries: 1,
      rent_services: 1,
      taxes_company: 0,
      other_expenses: 0,
      packaging_total_accounted: 0,
    } satisfies Record<ConfirmItem, number>);
    const sep = await grouped(db, SEP);
    expect([sep.entries.salaries, sep.entries.rent_services, sep.entries.packaging_total_accounted, sep.expenses.taxes_company, sep.expenses.rent_services]).toEqual([1, 0, 1, 1, 1]);
  });

  it("the number of queries does not depend on the number of ☐ items (two grouped queries, not two per item)", async () => {
    const c = counting(db);
    await computeChecklistFacts(c.db, OCT, { mode: "production", today: "2026-12-02", displayCurrencies: ["UAH", "EUR"], confirmations: {} });
    // orderStats, пари курсів, курси (2), замовлення місяця, розбіжності, собівартість, упаковка, записи ☐ (+ підзапит сторно), витрати ☐.
    expect(c.count()).toBeLessThanOrEqual(11);
    expect(c.count()).toBeLessThan(CONFIRM_ITEMS.length * 2);
  });

  it("confirmItemCountsOf (pure): packaging = packaging_unlinked (any) + packaging without an order; expenses of packaging — 0; unknown categories ignored", () => {
    const r = confirmItemCountsOf(
      [
        { category: "packaging", total: 5, withoutOrder: 2 },
        { category: "packaging_unlinked", total: 3, withoutOrder: 1 },
        { category: "rent", total: 1, withoutOrder: 1 },
        { category: "services", total: 4, withoutOrder: 0 },
        { category: "sales_product", total: 9, withoutOrder: 9 },
      ],
      [
        { category: "packaging", total: 7 },
        { category: "services", total: 2 },
        { category: "bank_fees", total: 1 },
      ],
    );
    expect(r.entries).toMatchObject({ packaging_total_accounted: 5, rent_services: 5, advertising: 0, other_expenses: 0 });
    expect(r.expenses).toMatchObject({ packaging_total_accounted: 0, rent_services: 2, other_expenses: 1, advertising: 0 });
    expect(Object.keys(r.entries).sort()).toEqual([...CONFIRM_ITEMS].sort());
  });
});

describe("checklist ☐ counts on the finance demo database: grouped = per-item for every month with data", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await createFinanceDemoEnv();
  }, 300_000);
  afterAll(async () => {
    disableFinanceDemoSeed();
    await env?.close();
  });

  it("all months of the demo ledger and expenses", async () => {
    const db = env.handle.db;
    const res = (await db.execute(sql`
      select distinct to_char(date_trunc('month', d), 'YYYY-MM-DD') as m from (
        select recognized_on as d from finance_entries
        union all select expense_date from finance_expenses where expense_date is not null
        union all select period_from from finance_expenses where period_from is not null
        union all select period_to from finance_expenses where period_to is not null
      ) x order by 1`)) as unknown as { rows: Array<{ m: string }> };
    const months = res.rows.map((r) => r.m);
    expect(months.length).toBeGreaterThanOrEqual(3);
    let nonZero = 0;
    for (const month of months) {
      const want = await perItem(db, month);
      expect(await grouped(db, month), month).toEqual(want);
      nonZero += Object.values(want.entries).filter((n) => n > 0).length + Object.values(want.expenses).filter((n) => n > 0).length;
    }
    expect(nonZero).toBeGreaterThan(5);
  }, 300_000);
});
