/**
 * Етап 6, WP8: порівняння періодів (§12.1: Δ, Δ %, «—» за невідомого / бази ≤ 0 / неповної бази; в. п. для відсотків) —
 * = модель WP12a на випадкових парах; розподіл витрат замовлення на товари (allocateMinor, найбільші остачі) — Σ частин =
 * витрати замовлення ТОЧНО, кратні кванту валюти (0 знаків — JPY), без додатної виручки — «Не розподілено»; колекції —
 * товар у кількох колекціях входить у кожну, без колекції — «__none__», лише позиції з відомою собівартістю (база).
 * Дані вигадані. PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { collections, productCollections } from "~/db/schema";
import { fromMinor } from "~/lib/decimal";
import { compareCounts, comparePercentPoints, compareValues, productRanking, type RankOrder } from "~/modules/finance-analytics/metrics";
import { loadProductRanking } from "~/modules/finance-analytics/orders.server";
import { deltaOf } from "~/modules/finance-analytics/views";
import { OWNER, createTestEnv, type TestEnv } from "../../helpers";
import { G16_JOURNAL, G16_LINES } from "../reference/golden/journals";
import { compareValues as refCompare } from "../reference/model";
import { insertJournal, type JournalIds } from "./journal-fixture";

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("comparisons (§12.1) = model", () => {
  it("Δ and Δ % on 2 000 random pairs (null, zero and negative bases, incomplete base)", () => {
    const r = rng(2026);
    const val = () => (r() < 0.1 ? null : r() < 0.1 ? "0.00" : fromMinor(BigInt(Math.floor((r() - 0.3) * 2_000_000))));
    for (let i = 0; i < 2000; i++) {
      const a = val();
      const b = val();
      const complete = r() < 0.8;
      const ref = refCompare(a, b, complete);
      expect(deltaOf(a, b, complete), `${a} ${b} ${complete}`).toEqual(ref);
      const raw = compareValues(a === null ? null : BigInt(a.replace(".", "")), b === null ? null : BigInt(b.replace(".", "")), complete);
      expect({ delta: raw.delta === null ? null : fromMinor(raw.delta), deltaPct: raw.deltaPct }).toEqual(ref);
    }
  });
  it("counts and percentage points", () => {
    expect(compareCounts(12, 10)).toEqual({ delta: 2, deltaPct: "20.0" });
    expect(compareCounts(3, 0)).toEqual({ delta: 3, deltaPct: null });
    expect(compareCounts(null, 4)).toEqual({ delta: null, deltaPct: null });
    expect(comparePercentPoints("35.2", "31.9")).toBe("3.3");
    expect(comparePercentPoints("-1.5", "2.0")).toBe("-3.5");
    expect(comparePercentPoints(null, "2.0")).toBeNull();
  });
});

describe("cost allocation to products (allocateMinor) — exact sums", () => {
  for (const [name, quantum] of [
    ["2-digit currency", 1n],
    ["0-digit currency (JPY)", 100n],
  ] as const) {
    it(`${name}: Σ parts = order costs exactly; parts are multiples of the quantum; no positive revenue → unallocated`, () => {
      const r = rng(Number(quantum) + 7);
      for (let round = 0; round < 300; round++) {
        const orders: RankOrder[] = [];
        let expectedAllocated = 0n;
        let expectedUnallocated = 0n;
        const n = 1 + Math.floor(r() * 6);
        for (let i = 0; i < n; i++) {
          const k = 1 + Math.floor(r() * 4);
          const products = Array.from({ length: k }, (_, j) => ({
            key: `p${Math.floor(r() * 6)}-${j}`,
            nr: (BigInt(Math.floor((r() - 0.15) * 50_000)) / quantum) * quantum,
            cogs: -(BigInt(Math.floor(r() * 20_000)) / quantum) * quantum,
          }));
          const orderCosts = -(BigInt(Math.floor(r() * 30_000)) / quantum) * quantum;
          orders.push({ orderId: `o${i}`, products, orderCosts });
          const nrBy = new Map<string, bigint>();
          for (const p of products) nrBy.set(p.key, (nrBy.get(p.key) ?? 0n) + p.nr);
          if ([...nrBy.values()].some((v) => v > 0n)) expectedAllocated += orderCosts;
          else expectedUnallocated += orderCosts;
        }
        const res = productRanking(orders, new Set(), { top: 1000, showIncomplete: true, quantum });
        const rows = [...res.rows, ...(res.others ? [res.others] : [])];
        expect(rows.reduce((a, x) => a + x.allocatedCosts, 0n)).toBe(expectedAllocated);
        expect(res.unallocatedCosts).toBe(expectedUnallocated);
        for (const x of rows) {
          expect(x.allocatedCosts % quantum).toBe(0n);
          expect(x.gross).toBe(x.netRevenue + x.cogs);
          expect(x.grossAfterAllocation).toBe(x.gross + x.allocatedCosts);
        }
      }
    });
  }
});

describe("collections ranking (DB, G16 journal)", () => {
  let env: TestEnv;
  let ids: JournalIds;
  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
    ids = await insertJournal(env.handle.db, G16_JOURNAL, { lines: G16_LINES });
    const [c1] = await env.handle.db.insert(collections).values({ title: "Summer (fictional)" }).returning({ id: collections.id });
    const [c2] = await env.handle.db.insert(collections).values({ title: "Basics (fictional)" }).returning({ id: collections.id });
    // P1 — у двох колекціях; P2 — в одній; решта — без колекції.
    await env.handle.db.insert(productCollections).values([
      { productId: ids.products.get("P1")!, collectionId: c1!.id },
      { productId: ids.products.get("P1")!, collectionId: c2!.id },
      { productId: ids.products.get("P2")!, collectionId: c2!.id },
    ]);
    Object.assign(ids, { c1: c1!.id, c2: c2!.id });
  });
  afterAll(async () => env.close());

  it("a product in two collections is counted in both; no collection → __none__; incomplete lines are excluded", async () => {
    const ctx = { ...env.ctx(OWNER), now: () => new Date("2026-11-20T10:00:00Z") };
    const r = await loadProductRanking(ctx, { from: "2026-11-01", to: "2026-11-30", currency: "UAH", top: 100, showIncomplete: true });
    const variant = (p: string) => r.rows.find((x) => x.key === ids.variants.get(p));
    const c1 = (ids as unknown as { c1: string }).c1;
    const c2 = (ids as unknown as { c2: string }).c2;
    const byKey = new Map(r.collections.map((g) => [g.key, g]));
    const p1 = variant("P1")!;
    const p2 = variant("P2")!;
    expect(byKey.get(c1)).toMatchObject({ netRevenue: p1.netRevenue, gross: p1.gross });
    expect(byKey.get(c2)).toMatchObject({ netRevenue: p1.netRevenue + p2.netRevenue, gross: p1.gross + p2.gross });
    // Без колекції: усі інші товари з відомою собівартістю (приховані неповні — не входять).
    const others = r.rows.filter((x) => x.complete && x.key !== p1.key && x.key !== p2.key);
    expect(byKey.get("__none__")?.netRevenue ?? 0n).toBe(others.reduce((a, x) => a + x.netRevenue, 0n));
    // Колекції не додаються: Σ колекцій ≠ Σ товарів, коли товар у двох колекціях.
    const sumCollections = r.collections.reduce((a, g) => a + g.netRevenue, 0n);
    expect(sumCollections).toBe(r.rows.filter((x) => x.complete).reduce((a, x) => a + x.netRevenue, 0n) + p1.netRevenue);
  });
});
