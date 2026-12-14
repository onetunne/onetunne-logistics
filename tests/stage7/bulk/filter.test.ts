/**
 * Етап 7 (S7-3): фільтр масових операцій (filter.server.ts) — та сама семантика для сторінки /bulk/:kind, перегляду й
 * ot_bulk_candidates / ot_orders_find (S7-1): країна без урахування регістру, категорія відкритої проблеми, дати за
 * Києвом, пріоритет, затримки (пороги DELAY_THRESHOLD_HOURS). Дані — демо (вигадані) + точкові зміни в тесті.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import { issues, orders } from "~/db/schema";
import { computeBulkCandidates } from "~/modules/bulk-operations/candidates.server";
import { bulkFilterConditions } from "~/modules/bulk-operations/filter.server";
import { bulkFilterFromQuery, type BulkFilter } from "~/modules/commands/catalog";
import { DELAY_THRESHOLD_HOURS } from "~/modules/commands/limits";
import { problemCategory } from "~/modules/problems/categories";
import type { TestEnv } from "../../helpers";
import { DEMO_OWNER, openBulkEnv, validatePaidOrders } from "./helpers";

let env: TestEnv;
beforeAll(async () => {
  env = await openBulkEnv();
  await validatePaidOrders(env);
}, 120_000);
afterAll(async () => {
  await env.close();
});

async function numbers(filter: BulkFilter, now = new Date()): Promise<string[]> {
  const conds = bulkFilterConditions(filter, now);
  const rows = await env.handle.db.select({ n: orders.orderNumber }).from(orders).where(conds.length ? and(...conds) : undefined);
  return rows.map((r) => r.n).sort();
}

describe("bulk filter → SQL", () => {
  it("country is case- and space-insensitive (data may hold 'gb')", async () => {
    const gb = await numbers({ country: "GB" });
    const raw = await env.handle.db.select({ n: orders.orderNumber, c: orders.shipCountryCode }).from(orders);
    expect(gb).toEqual(raw.filter((r) => r.c?.trim().toUpperCase() === "GB").map((r) => r.n).sort());
    expect(gb.length).toBeGreaterThan(1);
  });

  it("problem category: only orders with an OPEN issue of that category", async () => {
    const open = await env.handle.db.select({ orderId: issues.orderId, code: issues.code }).from(issues).where(eq(issues.status, "open"));
    expect(open.length).toBeGreaterThan(0);
    const category = problemCategory(open[0]!.code);
    const expectedIds = new Set(open.filter((i) => problemCategory(i.code) === category).flatMap((i) => (i.orderId ? [i.orderId] : [])));
    const expected = (await env.handle.db.select({ n: orders.orderNumber }).from(orders).where(inArray(orders.id, [...expectedIds]))).map((r) => r.n).sort();
    expect(await numbers({ problemCategory: category as BulkFilter["problemCategory"] })).toEqual(expected);
  });

  it("placed dates are Kyiv calendar days (inclusive); priority maps to 0/1/2", async () => {
    // 23:30 UTC 30.11 = 01:30 01.12 за Києвом.
    await env.handle.db.update(orders).set({ placedAt: new Date("2026-11-30T23:30:00Z"), priority: 2 }).where(eq(orders.orderNumber, "#1013"));
    expect(await numbers({ placedFrom: "2026-12-01", placedTo: "2026-12-01", orderNumbers: ["#1013"] })).toEqual(["#1013"]);
    expect(await numbers({ placedTo: "2026-11-30", orderNumbers: ["#1013"] })).toEqual([]);
    expect(await numbers({ priority: "urgent" })).toEqual(["#1013"]);
    const high = await numbers({ priority: "high" });
    expect(high).toContain("#0998");
  });

  it("delay waiting_waybill: pre-waybill status, no active waybill, placed before the threshold", async () => {
    const now = new Date("2026-12-10T12:00:00Z");
    const cutoff = new Date(now.getTime() - DELAY_THRESHOLD_HOURS.waiting_waybill * 3600_000);
    const delayed = await numbers({ delay: "waiting_waybill" }, now);
    const rows = await env.handle.db
      .select({ n: orders.orderNumber })
      .from(orders)
      .where(
        and(
          inArray(orders.status, ["paid", "awaiting_review", "needs_correction"]),
          sql`${orders.placedAt} < ${cutoff.toISOString()}::timestamptz`,
          sql`not exists (select 1 from shipments s where s.order_id = ${orders.id} and s.status in ('creating','created','unknown'))`,
          sql`not (coalesce(${orders.fulfillmentStatus}, '') = 'fulfilled' or (coalesce(${orders.fulfillmentStatus}, '') = 'partially_fulfilled' and coalesce(${orders.shopifyShippableFulfilled}, true)))`,
        ),
      );
    expect(delayed).toEqual(rows.map((r) => r.n).sort());
    expect(delayed.length).toBeGreaterThan(0);
    expect(await numbers({ delay: "waiting_waybill" }, new Date("2026-11-01T00:00:00Z"))).toEqual([]);
  });

  it("delay waiting_waybill: an order shipped by another app (fulfilled in Shopify) is not waiting for a waybill", async () => {
    const now = new Date("2026-12-10T12:00:00Z");
    const before = await numbers({ delay: "waiting_waybill" }, now);
    const target = before[0]!;
    const [row] = await env.handle.db
      .select({ id: orders.id, f: orders.fulfillmentStatus, s: orders.shopifyShippableFulfilled })
      .from(orders)
      .where(eq(orders.orderNumber, target));
    const set = (f: string | null, s: boolean | null) =>
      env.handle.db.update(orders).set({ fulfillmentStatus: f, shopifyShippableFulfilled: s }).where(eq(orders.id, row!.id));
    try {
      await set("fulfilled", true);
      expect(await numbers({ delay: "waiting_waybill" }, now)).not.toContain(target);
      await set("partially_fulfilled", null);
      expect(await numbers({ delay: "waiting_waybill" }, now)).not.toContain(target);
      // Виконано лише позиції без доставки (подарункова картка) — посилку ще не відправлено: досі чекає накладну.
      await set("partially_fulfilled", false);
      expect(await numbers({ delay: "waiting_waybill" }, now)).toContain(target);
    } finally {
      await set(row!.f, row!.s);
    }
    expect(await numbers({ delay: "waiting_waybill" }, now)).toEqual(before);
  });

  it("query string round trip: invalid values are refused (never 'all orders')", async () => {
    expect(bulkFilterFromQuery(new URLSearchParams("status=paid&country=de&orders=1001"))).toEqual({ ok: true, filter: { status: ["paid"], country: "DE", orderNumbers: ["#1001"] } });
    expect(bulkFilterFromQuery(new URLSearchParams("status=bogus")).ok).toBe(false);
    expect(bulkFilterFromQuery(new URLSearchParams("delay=forever")).ok).toBe(false);
    // Без статусу й номерів — типовий набір виду (накладні: до створення накладної).
    const c = await computeBulkCandidates(env.ctx(DEMO_OWNER), "waybills.create", {});
    expect([...c.ready, ...c.blocked].every((x) => ["paid", "awaiting_review", "needs_correction"].includes(x.status))).toBe(true);
  });
});
