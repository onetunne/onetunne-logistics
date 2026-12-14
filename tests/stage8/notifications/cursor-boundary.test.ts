/**
 * Етап 8, фінальний огляд — D1: курсор джерела сповіщень НЕ застрягає, коли понад сторінку (SOURCE_SCAN_LIMIT = 500)
 * подій одного джерела мають ОДНАКОВИЙ момент (одна транзакція — один now(); timestamptz PostgreSQL — мікросекунди, дата JS —
 * мілісекунди). PGlite і PostgreSQL (TEST_DATABASE_URL — той самий файл). Дані вигадані; Telegram не викликається.
 *
 * Перевіряється: > 500 нових замовлень і > 500 попереджень складу (відкриття обліку) з однаковим мікросекундним моментом —
 * ОДИН прохід ставить у чергу всі, курсор стає строго за ними (кінець мілісекунди), і пізніша подія того самого джерела
 * все одно надходить; кожне джерело (усі 14 запитів) добирає рядки мілісекунди межі; межа добору — попередження лише з
 * кількостями, курсор однаково просувається.
 */
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { messengerCursors, orderLineItems, orders, warehouses } from "~/db/schema";
import { logger } from "~/lib/logger.server";
import { NOTIFICATION_SOURCES } from "~/modules/messenger/constants";
import { readCursor, scanSource, SOURCE_SCAN_LIMIT } from "~/modules/messenger/notifications/sources.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import { DEMO_OWNER, DEMO_STAFF, linkChat, makeDeps } from "../core/helpers";
import {
  DAY_MS,
  MIN_MS,
  RecordingTransport,
  insertAudit,
  insertDeadJob,
  insertIssue,
  insertOrder,
  insertReceipt,
  insertRefund,
  insertReturnCase,
  insertShipment,
  nextDay,
  outbox,
  pass,
  plus,
  resetNotify,
  optInNewOrders,
} from "./helpers";

const OWNER_CHAT = "sim-d1-owner-1";
const STAFF_CHAT = "sim-d1-staff-1";

type Rows = Array<Record<string, unknown>>;
const rowsOf = (r: unknown): Rows => (Array.isArray(r) ? (r as Rows) : ((r as { rows?: Rows }).rows ?? []));

describe("D1: a notification cursor never stalls on events that share one timestamp", () => {
  let env: TestEnv;
  let ownerLink = "";
  let staffLink = "";

  beforeAll(async () => {
    env = await createTestEnv();
    const deps = makeDeps(env, { mode: "demo", transport: new RecordingTransport() });
    ownerLink = await linkChat(deps, DEMO_OWNER, OWNER_CHAT);
    staffLink = await linkChat(deps, DEMO_STAFF, STAFF_CHAT);
    await optInNewOrders(env, staffLink);
  }, 180_000);
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(async () => {
    await resetNotify(env);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** n нових замовлень з ОДНАКОВИМ моментом at + micros мікросекунд (як рядки однієї транзакції з now()). */
  async function insertTiedOrders(n: number, at: Date, micros: number): Promise<string[]> {
    const db = env.handle.db;
    const prefix = `#D1-${randomUUID().slice(0, 8)}-`;
    const rows = await db
      .insert(orders)
      .values(
        Array.from({ length: n }, (_, i) => ({
          source: "demo" as const,
          orderNumber: `${prefix}${i}`,
          status: "paid" as const,
          currency: "EUR",
          subtotal: "10.00",
          total: "10.00",
          shipCountryCode: "DE",
          placedAt: at,
          createdAt: at,
          updatedAt: at,
        })),
      )
      .returning({ id: orders.id });
    await db.execute(sql`update ${orders} set created_at = created_at + (${micros}::int * interval '1 microsecond') where order_number like ${`${prefix}%`}`);
    const [check] = rowsOf(
      await db.execute(sql`select count(distinct created_at)::int as n, min(created_at) > ${at.toISOString()}::timestamptz as sub_ms from ${orders} where order_number like ${`${prefix}%`}`),
    );
    expect(check).toMatchObject({ n: 1, sub_ms: micros > 0 });
    return rows.map((r) => r.id);
  }

  /**
   * Відкриття обліку: n позицій (вигадані пакувальні матеріали) і ВІДКРИТІ попередження «мало» для кожної, усі з моментом
   * at + micros мікросекунд (як INSERT однієї транзакції з created_at DEFAULT now()).
   */
  async function insertTiedStockAlerts(n: number, at: Date, micros: number): Promise<string[]> {
    const db = env.handle.db;
    const [wh] = await db.select({ id: warehouses.id }).from(warehouses).limit(1);
    const tag = `d1-${randomUUID().slice(0, 8)}`;
    const res = await db.execute(sql`
      with m as (
        insert into packaging_materials (code, name, kind)
        select ${tag} || '-' || g, 'Fictional box ' || g, 'box' from generate_series(1, ${n}::int) g
        returning id
      ), s as (
        insert into stock_items (kind, material_id) select 'material', id from m returning id
      )
      insert into stock_alerts (stock_item_id, warehouse_id, kind, status, details, created_at)
      select s.id, ${wh!.id}::uuid, 'low_stock', 'open', '{"onHand": 1, "reserved": 0, "available": 1, "threshold": 5}'::jsonb,
        ${at.toISOString()}::timestamptz + (${micros}::int * interval '1 microsecond')
      from s
      returning id`);
    return rowsOf(res).map((r) => String(r.id));
  }

  it("> 500 new orders sharing one microsecond timestamp: one pass queues them all, the cursor moves strictly past them, a later order is still notified", async () => {
    const db = env.handle.db;
    const t0 = nextDay();
    await pass(env, "demo", t0);
    const at = plus(t0, MIN_MS);
    const n = SOURCE_SCAN_LIMIT + 20;
    const tied = await insertTiedOrders(n, at, 456);
    const later = await insertOrder(env, { createdAt: plus(at, MIN_MS) });

    const first = await pass(env, "demo", plus(t0, 3 * MIN_MS));
    expect(first.enqueued.orders).toBe(n * 2);
    // Курсор — кінець мілісекунди спільного моменту (строго далі за прочитане), а не сам момент.
    expect((await readCursor(db, "orders"))!.getTime()).toBe(at.getTime() + 1);

    const second = await pass(env, "demo", plus(t0, 4 * MIN_MS));
    expect(second.enqueued.orders).toBe(2);
    for (const link of [ownerLink, staffLink]) {
      const keys = new Set((await outbox(env, { linkId: link, kind: "new_order" })).map((x) => x.dedupeKey));
      expect(keys.size).toBe(n + 1);
      for (const id of [...tied, later.id]) expect(keys.has(`new_order:${id}`), id).toBe(true);
    }
    // Пізніші проходи нічого не дублюють.
    expect((await pass(env, "demo", plus(t0, 6 * MIN_MS))).enqueued.orders).toBe(0);
  }, 120_000);

  it("inventory opening — > 500 low-stock alerts created in one transaction (same now()): all notified in one pass; a later alert too", async () => {
    const db = env.handle.db;
    const t0 = nextDay();
    await pass(env, "demo", t0);
    const at = plus(t0, MIN_MS);
    const n = SOURCE_SCAN_LIMIT + 10;
    const opened = await insertTiedStockAlerts(n, at, 789);
    expect(opened).toHaveLength(n);
    const [later] = await insertTiedStockAlerts(1, plus(at, MIN_MS), 0);

    const first = await pass(env, "demo", plus(t0, 3 * MIN_MS));
    expect(first.enqueued.stock_alerts).toBe(n * 2);
    expect((await readCursor(db, "stock_alerts"))!.getTime()).toBe(at.getTime() + 1);
    await pass(env, "demo", plus(t0, 4 * MIN_MS));
    for (const link of [ownerLink, staffLink]) {
      const keys = new Set((await outbox(env, { linkId: link, kind: "low_stock" })).map((x) => x.dedupeKey));
      expect(keys.size).toBe(n + 1);
      for (const id of [...opened, later!]) expect(keys.has(`stock:${id}`), id).toBe(true);
    }
  }, 120_000);

  it("every source (all 14 queries): more tied events than the page → one scan returns every one of them; next cursor = end of that millisecond", async () => {
    const db = env.handle.db;
    const t0 = nextDay();
    await pass(env, "demo", t0);
    const at = plus(t0, MIN_MS);
    const N = 5;
    const expected: Record<string, number> = {};
    const mk = (opts: Partial<Parameters<typeof insertOrder>[1]> = {}) => insertOrder(env, { createdAt: plus(at, -DAY_MS), ...opts });

    const tiedOrders = await insertTiedOrders(N, at, 0);
    expected.orders = N;
    // Комплектація (picking): ті самі нові оплачені замовлення, з позиціями до відправлення — картка на кожне.
    await db.insert(orderLineItems).values(tiedOrders.map((orderId) => ({ orderId, title: "Fictional item", quantity: 1, unitPrice: "10.00", currency: "EUR", position: 0 })));
    expected.picking = N;
    for (let i = 0; i < N; i++) await insertIssue(env, (await mk()).id, { code: "PHONE_INVALID", createdAt: at });
    expected.issues = N;
    for (let i = 0; i < N; i++) await insertShipment(env, (await mk()).id, { status: "failed", at, events: ["rejected"] });
    expected.shipments = N;
    // Затримка «без накладної»: оформлено рівно за 48 год до спільного моменту → початок затримки = at.
    for (let i = 0; i < N; i++) await insertOrder(env, { createdAt: plus(at, -3 * DAY_MS), placedAt: plus(at, -48 * 60 * MIN_MS) });
    expected.delays = N;
    for (let i = 0; i < N; i++) {
      const o = await mk({ status: "returned" });
      await insertAudit(env, { action: "order.status_changed", entityType: "order", entityId: o.id, details: { from: "in_transit", to: "returned" }, at });
      await insertReturnCase(env, (await mk({ status: "delivered" })).id, { at, kind: "refused", reason: "refused_delivery" });
    }
    expected.returns = 2 * N;
    await insertTiedStockAlerts(N, at, 0);
    expected.stock_alerts = N;
    for (let i = 0; i < N; i++) await insertReceipt(env, { at });
    expected.production = N;
    for (let i = 0; i < N; i++) await insertRefund(env, (await mk({ status: "delivered" })).id, { fetchedAt: at });
    expected.refunds = N;
    for (let i = 0; i < N; i++) {
      await insertDeadJob(env, { at });
      await insertIssue(env, (await mk()).id, { code: "CARRIER_UNAVAILABLE", createdAt: at, severity: "warning" });
    }
    expected.system = 2 * N;

    // Контроль доставки (monitoring): відкриті проблеми, про які власника ще не сповіщено, — ключ «нової» проблеми —
    // момент її оновлення (той самий спільний момент).
    for (let i = 0; i < N; i++) await insertIssue(env, (await mk()).id, { code: "MONITOR_NO_WAYBILL", createdAt: at, severity: "warning" });
    expected.monitoring = N;

    // Джерела, що ще не мають подій (заглушки спільної основи): пакет, що реалізує джерело, прибирає його звідси й додає
    // власні події в expected. Усі джерела вже реалізовано (контроль доставки — monitoring, комплектація — picking).
    const PENDING_SOURCES = new Set<string>([]);
    expect(Object.keys(expected).sort()).toEqual(NOTIFICATION_SOURCES.filter((s) => !PENDING_SOURCES.has(s)).sort());
    for (const source of NOTIFICATION_SOURCES) {
      if (PENDING_SOURCES.has(source)) continue;
      const scan = await scanSource(db, source, plus(at, 2 * MIN_MS), 3);
      expect(scan.initialized, source).toBe(false);
      expect(new Set(scan.events.map((e) => e.dedupeKey)).size, source).toBe(expected[source]);
      expect(scan.nextCursor!.getTime(), source).toBe(at.getTime() + 1);
    }
  }, 120_000);

  it("a page that ends inside a millisecond (microsecond rows on both sides of the page end): every row of it is read once and the cursor moves past it", async () => {
    const db = env.handle.db;
    const t0 = nextDay();
    await pass(env, "demo", t0);
    const at = plus(t0, MIN_MS);
    const early = await insertTiedOrders(3, at, 100);
    const late = await insertTiedOrders(3, at, 900);
    const scan = await scanSource(db, "orders", plus(at, MIN_MS), 4);
    expect(new Set(scan.events.map((e) => (e.payload as { orderId: string }).orderId))).toEqual(new Set([...early, ...late]));
    expect(scan.nextCursor!.getTime()).toBe(at.getTime() + 1);
    await db.update(messengerCursors).set({ cursorAt: scan.nextCursor! }).where(eq(messengerCursors.source, "orders"));
    expect((await scanSource(db, "orders", plus(at, MIN_MS), 4)).events).toHaveLength(0);
  });

  it("the boundary read is capped: more tied rows than the cap → a warning with counts only; the cursor still moves on (no stall)", async () => {
    const db = env.handle.db;
    const t0 = nextDay();
    await pass(env, "demo", t0);
    const at = plus(t0, MIN_MS);
    await insertTiedOrders(6, at, 250);
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const scan = await scanSource(db, "orders", plus(at, MIN_MS), 2, 3);
    expect(scan.events).toHaveLength(3);
    expect(scan.nextCursor!.getTime()).toBe(at.getTime() + 1);
    const capped = warn.mock.calls.filter(([event]) => event === "messenger.notify_boundary_capped");
    expect(capped).toHaveLength(1);
    expect(capped[0]![1]).toEqual({ query: "orders", pageRows: 2, kept: 3, cap: 3 });
    // Лише кількості й назва запиту — жодних id, номерів чи моментів.
    expect(JSON.stringify(capped[0]![1])).not.toMatch(/[0-9a-f]{8}-|#D1|T\d\d:/);
    // Наступний прохід починає за межею: ті самі рядки більше не читаються (без застрягання).
    await db.update(messengerCursors).set({ cursorAt: scan.nextCursor! }).where(eq(messengerCursors.source, "orders"));
    expect((await scanSource(db, "orders", plus(at, MIN_MS), 2, 3)).events).toHaveLength(0);
  });
});
