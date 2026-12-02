/**
 * Етап 7 (інтеграція I-A, запит S7-1 №2): computeBulkCandidates без N+1 — позиції кандидатів waybills.create і
 * orders.revalidate читаються одним запитом на частину (≤ 1000 id, loadLineItemsByOrder), а не loadLineItems на кожне
 * замовлення. Результат ТОЙ САМИЙ:
 * - loadLineItemsByOrder ≡ loadLineItems для кожного замовлення (зокрема через межу частини 1000);
 * - computeBulkCandidates ≡ еталон зі старим алгоритмом (loadLineItems + validateOrder на кожне) для обох видів і кількох
 *   фільтрів, на свіжому демо, після перевірки й з 150 доданими готовими замовленнями.
 * Кількість SQL-запитів (лише PostgreSQL, TEST_DATABASE_URL; звіт у stderr «BULK QUERIES …») не росте з числом готових.
 * Дані вигадані: демо + копії демо-замовлення з номерами #R…/#C… (без справжніх покупців).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, asc, eq, inArray } from "drizzle-orm";
import { orderLineItems, orders, shipments } from "~/db/schema";
import { isOrderFulfilledInShopify } from "~/domain/order-status";
import { computeBulkCandidates, loadLineItemsByOrder, CANDIDATE_ID_CHUNK, type BulkCandidates } from "~/modules/bulk-operations/candidates.server";
import type { BulkFilter } from "~/modules/commands/catalog";
import { loadCountryRules, loadLineItems, toValidationInput, type OrderRow } from "~/modules/orders/repository.server";
import { VALIDATABLE_STATUSES, validationOptions } from "~/modules/orders/workflow.server";
import { getSettings } from "~/modules/settings/settings.server";
import { missingShipperFields } from "~/modules/shipments/waybill.server";
import { shopifyLinesPending } from "~/modules/shopify-sync/pending-lines.server";
import { validateOrder } from "~/modules/validation";
import type { ServiceContext } from "~/server/types";
import type { TestEnv } from "../../helpers";
import { DEMO_OWNER, openBulkEnv, validatePaidOrders } from "./helpers";

const PG = Boolean(process.env.TEST_DATABASE_URL);

let env: TestEnv;
let queries = 0;

beforeAll(async () => {
  env = await openBulkEnv();
}, 120_000);
afterAll(async () => {
  await env.close();
});

/** Контекст, що рахує запити (select / selectDistinct / execute) — як tests/stage7/commands/budget-pg.test.ts. */
function countingCtx(): ServiceContext {
  const base = env.ctx(DEMO_OWNER);
  const db = new Proxy(base.db, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver) as unknown;
      if (typeof v === "function" && (prop === "execute" || prop === "select" || prop === "selectDistinct")) {
        return (...args: unknown[]) => {
          queries++;
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return v;
    },
  });
  return { ...base, db };
}

/**
 * Еталон: СТАРИЙ алгоритм computeBulkCandidates для двох видів (до пакетного читання) — loadLineItems і validateOrder
 * на кожне замовлення в циклі. Набір замовлень за фільтром — той, що розглянув новий результат (фільтр не змінювався);
 * порядок (placed_at, order_number) і активні накладні — власними запитами.
 */
async function reference(ctx: ServiceContext, kind: "waybills.create" | "orders.revalidate", actual: BulkCandidates): Promise<Pick<BulkCandidates, "ready" | "blocked" | "forecast">> {
  const ids = [...actual.ready, ...actual.blocked].map((c) => c.orderId);
  expect(ids.length).toBe(actual.matched);
  const considered = ids.length ? await ctx.db.select().from(orders).where(inArray(orders.id, ids)).orderBy(asc(orders.placedAt), asc(orders.orderNumber)) : [];
  const activeRows = ids.length
    ? await ctx.db
        .select({ orderId: shipments.orderId, id: shipments.id })
        .from(shipments)
        .where(and(inArray(shipments.orderId, ids), inArray(shipments.status, ["creating", "created", "unknown"])))
    : [];
  const shipmentOf = new Map(activeRows.map((r) => [r.orderId, r.id]));
  const ref = (o: OrderRow) => ({ orderId: o.id, orderNumber: o.orderNumber, status: o.status, shipmentId: shipmentOf.get(o.id) ?? null });
  const ready: BulkCandidates["ready"] = [];
  const blocked: BulkCandidates["blocked"] = [];
  const rules = await loadCountryRules(ctx.db);
  const options = await validationOptions(ctx.db);
  let forecast: BulkCandidates["forecast"] = null;
  if (kind === "waybills.create") {
    const carrier = ctx.carriers.getDefault();
    const missingShipper = missingShipperFields(await getSettings(ctx.db)).length > 0;
    for (const o of considered) {
      const active = Boolean(shipmentOf.get(o.id));
      if (o.status === "cancelled") blocked.push({ ...ref(o), code: "blocked.status" });
      else if (active) blocked.push({ ...ref(o), code: "blocked.waybill_active" });
      else if (!carrier) blocked.push({ ...ref(o), code: "blocked.no_carrier" });
      else if (!carrier.capabilities.createShipment) blocked.push({ ...ref(o), code: "blocked.carrier_not_configured" });
      else if (o.status !== "awaiting_review") blocked.push({ ...ref(o), code: "blocked.status" });
      else if (shopifyLinesPending(o)) blocked.push({ ...ref(o), code: "blocked.shopify_lines_pending" });
      else if (isOrderFulfilledInShopify(o)) blocked.push({ ...ref(o), code: "blocked.fulfilled_in_shopify" });
      else if (missingShipper) blocked.push({ ...ref(o), code: "blocked.shipper_incomplete" });
      else {
        const items = await loadLineItems(ctx.db, o.id);
        if (validateOrder(toValidationInput({ order: o, items }), rules, options).blocking) blocked.push({ ...ref(o), code: "blocked.validation" });
        else ready.push(ref(o));
      }
    }
  } else {
    forecast = { autoFix: 0, stillBlocking: 0 };
    for (const o of considered) {
      if (!VALIDATABLE_STATUSES.includes(o.status)) blocked.push({ ...ref(o), code: "blocked.status" });
      else if (shipmentOf.get(o.id)) blocked.push({ ...ref(o), code: "blocked.waybill_active" });
      else {
        ready.push(ref(o));
        const check = validateOrder(toValidationInput({ order: o, items: await loadLineItems(ctx.db, o.id) }), rules, options);
        if (check.autoFixes.length > 0) forecast.autoFix++;
        if (check.blocking) forecast.stillBlocking++;
      }
    }
  }
  return { ready, blocked, forecast };
}

const FILTERS: BulkFilter[] = [{}, { status: ["paid", "awaiting_review", "needs_correction", "cancelled", "waybill_created"] }, { country: "DE" }, { status: ["awaiting_review"] }];

async function expectParity(label: string) {
  const ctx = env.ctx(DEMO_OWNER);
  for (const kind of ["waybills.create", "orders.revalidate"] as const) {
    for (const filter of FILTERS) {
      const actual = await computeBulkCandidates(ctx, kind, filter);
      const expected = await reference(ctx, kind, actual);
      expect({ ready: actual.ready, blocked: actual.blocked, forecast: actual.forecast }, `${label} ${kind} ${JSON.stringify(filter)}`).toEqual(expected);
    }
  }
}

/** Копії замовлення (номер, позиції) — вигадані «готові» замовлення для масштабу. */
async function cloneOrder(source: OrderRow, n: number, prefix: string): Promise<string[]> {
  const items = await env.handle.db.select().from(orderLineItems).where(eq(orderLineItems.orderId, source.id));
  const ids: string[] = [];
  for (let i = 0; i < n; i += 200) {
    const batch = Array.from({ length: Math.min(200, n - i) }, (_, j) => {
      const { id: _id, shopifyOrderId: _s, orderNumber: _n, ...rest } = source;
      return { ...rest, orderNumber: `${prefix}${String(i + j + 1).padStart(4, "0")}`, placedAt: new Date(source.placedAt.getTime() + (i + j + 1) * 1000) };
    });
    const inserted = await env.handle.db.insert(orders).values(batch).returning({ id: orders.id });
    ids.push(...inserted.map((r) => r.id));
    const lines = inserted.flatMap((o) => items.map(({ id: _id, shopifyLineItemId: _l, orderId: _o, ...line }) => ({ ...line, orderId: o.id })));
    for (let k = 0; k < lines.length; k += 500) await env.handle.db.insert(orderLineItems).values(lines.slice(k, k + 500));
  }
  return ids;
}

const report: string[] = [];
async function measure(label: string): Promise<Record<string, { queries: number; ready: number; ms: number }>> {
  const out: Record<string, { queries: number; ready: number; ms: number }> = {};
  for (const kind of ["waybills.create", "orders.revalidate"] as const) {
    const ctx = countingCtx();
    await computeBulkCandidates(ctx, kind, {}); // розігрів
    queries = 0;
    const t0 = performance.now();
    const r = await computeBulkCandidates(ctx, kind, {});
    out[kind] = { queries, ready: r.ready.length, ms: Math.round(performance.now() - t0) };
    report.push(`${label}\t${kind}\tready ${r.ready.length}\tmatched ${r.matched}\t${queries} queries\t${out[kind]!.ms} ms`);
  }
  return out;
}

describe("computeBulkCandidates: batched line items, same result", () => {
  it("loadLineItemsByOrder ≡ loadLineItems for every demo order (order, variant data, empty orders)", async () => {
    const rows = await env.handle.db.select({ id: orders.id }).from(orders);
    const batched = await loadLineItemsByOrder(env.handle.db, rows.map((r) => r.id));
    expect(batched.size).toBe(rows.length);
    let lines = 0;
    for (const r of rows) {
      const single = await loadLineItems(env.handle.db, r.id);
      lines += single.length;
      expect(batched.get(r.id), r.id).toEqual(single);
    }
    expect(lines).toBeGreaterThan(rows.length);
    expect(await loadLineItemsByOrder(env.handle.db, [])).toEqual(new Map());
  });

  it("fresh demo: same ready / blocked / forecast as the per-order reference", async () => {
    await expectParity("fresh");
    if (PG) await measure("fresh demo (0 ready waybills, 13 ready re-checks)");
  }, 120_000);

  it("after the bulk re-check (some ready for waybills): same result", async () => {
    await validatePaidOrders(env);
    await expectParity("validated");
    if (PG) await measure("validated demo");
  }, 120_000);

  it("150 more ready orders: same result; on PostgreSQL the query count does not grow with ready orders", async () => {
    const ctx = env.ctx(DEMO_OWNER);
    const before = PG ? await measure("before +150") : null;
    const ready = await computeBulkCandidates(ctx, "waybills.create", {});
    expect(ready.ready.length).toBeGreaterThan(0);
    const [source] = await env.handle.db.select().from(orders).where(eq(orders.id, ready.ready[0]!.orderId));
    await cloneOrder(source!, 150, "#R");
    const after = await computeBulkCandidates(ctx, "waybills.create", {});
    expect(after.ready.length).toBe(ready.ready.length + 150);
    await expectParity("+150");
    if (before) {
      const now = await measure("+150 ready");
      for (const kind of ["waybills.create", "orders.revalidate"] as const) {
        expect(now[kind]!.ready, kind).toBeGreaterThanOrEqual(before[kind]!.ready + 150);
        expect(now[kind]!.queries, `${kind}: queries must not grow with ready orders`).toBe(before[kind]!.queries);
      }
    }
  }, 300_000);

  it(`parity across the ${CANDIDATE_ID_CHUNK}-id chunk boundary`, async () => {
    const [source] = await env.handle.db.select().from(orders).where(eq(orders.orderNumber, "#R0001"));
    const ids = await cloneOrder(source!, CANDIDATE_ID_CHUNK + 5 - 150, "#C");
    const all = (await env.handle.db.select({ id: orders.id }).from(orders).where(inArray(orders.status, ["awaiting_review"]))).map((r) => r.id);
    expect(all.length).toBeGreaterThan(CANDIDATE_ID_CHUNK);
    const batched = await loadLineItemsByOrder(env.handle.db, all);
    for (const id of [...all.slice(0, 3), ...all.slice(CANDIDATE_ID_CHUNK - 2, CANDIDATE_ID_CHUNK + 2), ...ids.slice(-3)]) {
      expect(batched.get(id), id).toEqual(await loadLineItems(env.handle.db, id));
    }
    const lineCount = [...batched.values()].reduce((n, l) => n + l.length, 0);
    let expectedLines = 0;
    for (let o = 0; o < all.length; o += 1000) {
      expectedLines += (await env.handle.db.select({ id: orderLineItems.id }).from(orderLineItems).where(inArray(orderLineItems.orderId, all.slice(o, o + 1000)))).length;
    }
    expect(lineCount).toBe(expectedLines);
    expect(batched.size).toBe(all.length);
    if (PG) await measure(`${all.length} awaiting_review (2 chunks)`);
  }, 300_000);
});

afterAll(() => {
  if (report.length) process.stderr.write(`BULK QUERIES (computeBulkCandidates = ot_bulk_candidates, filter {}):\n${report.join("\n")}\n`);
});
