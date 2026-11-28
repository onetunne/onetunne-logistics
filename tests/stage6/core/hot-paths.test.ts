/**
 * Етап 6, CI2: справжній syncOrderFinance (WP4) у гарячих шляхах етапів 2–5 (§17.7, F10). Замовлення як на етапі 5 —
 * БЕЗ жодних фінансових фактів (WP3 ще не читав Shopify, правил комісій немає): синхронізація Shopify (webhook, live) →
 * перевірка → накладна → пакування (сканування, «Запаковано») → передача перевізнику → скасування іншого замовлення.
 * Кожен крок викликає syncOrderReservations → syncOrderFinance у своїй транзакції; жоден не кидає виняток, а стан
 * order_finance — осмислений: відкрите до передачі, визнане датою передачі (handover), відсутнє — «немає даних»
 * (ніколи не 0, F4), виручки й комісій не вигадано (жодного запису продажу / комісії без фактів), прибуток incomplete.
 * Вигадані дані, режим production (без демо-курсів).
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { financeEntries, orderFinance, orderPacking, orders, productVariants, shipments } from "~/db/schema";
import { DEMO_SETTINGS, seedReferenceData } from "~/db/seed/seed.server";
import { DemoShopifyGateway } from "~/integrations/shopify/types";
import { parseOrderComponents } from "~/modules/finance/core/states";
import { initializeInventory } from "~/modules/inventory/opening.server";
import { validateOrderById } from "~/modules/orders/workflow.server";
import { confirmPacked, recordScan, startPacking } from "~/modules/packing/packing.server";
import { loadPackingScreen } from "~/modules/packing/view.server";
import { createWaybill, findActiveShipment } from "~/modules/shipments/waybill.server";
import { mapOrder, mapProduct } from "~/modules/shopify-sync/mappers";
import { upsertOrder, upsertProduct } from "~/modules/shopify-sync/sync.server";
import { markHandedOver } from "~/modules/tracking/tracking.server";
import { createDemoCarriers } from "~/server/demo-runtime.server";
import type { ServiceContext } from "~/server/types";
import { gqlOrder, gqlProduct } from "../../stage2/fixtures";
import { OWNER, STAFF, openTestDatabase } from "../../helpers";

let h: DatabaseHandle;
const ctxOf = (actor = OWNER): ServiceContext => ({ mode: "production", db: h.db, actor, carriers: createDemoCarriers(h.db), shopify: new DemoShopifyGateway(), now: () => new Date() });

beforeAll(async () => {
  h = await openTestDatabase();
  await seedReferenceData(h.db, DEMO_SETTINGS);
  await upsertProduct(h.db, mapProduct(gqlProduct(1)), "EUR");
  expect(await h.db.select({ id: productVariants.id }).from(productVariants)).toHaveLength(1);
  await initializeInventory(ctxOf());
});
afterAll(async () => {
  await h.close();
});

const financeOf = async (orderId: string) => (await h.db.select().from(orderFinance).where(eq(orderFinance.orderId, orderId)))[0] ?? null;
const entriesOf = (orderId: string) => h.db.select().from(financeEntries).where(eq(financeEntries.orderId, orderId));

describe("hot paths of stages 2–5 with the real WP4 and no finance facts", () => {
  it("webhook sync → validation → waybill → packing → handover: no errors, a sensible order_finance at every step", async () => {
    const { orderId, result } = await upsertOrder(ctxOf(), mapOrder(gqlOrder(88001, { test: false })), "live");
    expect(result).toBe("created");
    const id = orderId!;
    // Після синхронізації Shopify: відкрите, виручка — «очікуємо Shopify» (фактів WP3 ще немає), жодного запису.
    let f = (await financeOf(id))!;
    expect(f).toMatchObject({ state: "open", recognizedOn: null, profitState: "n/a" });
    expect(parseOrderComponents(f.components)?.revenue).toMatchObject({ state: "missing", required: true });
    expect(await entriesOf(id)).toEqual([]);

    await validateOrderById(ctxOf(), id);
    expect((await createWaybill(ctxOf(), id, { source: "manual" })).kind).toBe("created");
    expect((await financeOf(id))!.state).toBe("open");

    // Пакування працівником (сканування до повного комплекту, «Запаковано»).
    await startPacking(ctxOf(STAFF), id);
    const screen = await loadPackingScreen(ctxOf(STAFF), id);
    for (const line of screen.lines) for (let i = line.packed; i < line.required; i++) expect((await recordScan(ctxOf(STAFF), id, line.barcode ?? line.sku ?? "")).kind).toBe("matched");
    const [p] = await h.db.select({ version: orderPacking.version }).from(orderPacking).where(eq(orderPacking.orderId, id));
    expect((await confirmPacked(ctxOf(STAFF), id, p!.version)).kind).toBe("packed");
    expect((await financeOf(id))!.state).toBe("open");

    // Передача перевізнику: визнання цією датою (handover), списання собівартості без відомої вартості — «немає даних».
    const shipment = (await findActiveShipment(h.db, id))!;
    await markHandedOver(ctxOf(), shipment.id);
    const [s] = await h.db.select({ at: shipments.handedOverAt }).from(shipments).where(eq(shipments.id, shipment.id));
    f = (await financeOf(id))!;
    expect(f).toMatchObject({ state: "recognized", recognitionBasis: "handover", profitState: "incomplete" });
    expect(f.recognizedAt?.getTime()).toBe(s!.at!.getTime());
    const comps = parseOrderComponents(f.components)!;
    expect(comps.revenue).toMatchObject({ state: "missing", actual: [] });
    expect(comps.fees!.state).toBe("missing");
    // Нічого не вигадано: ні продажу, ні комісії, ні нульових записів.
    const entries = await entriesOf(id);
    expect(entries.filter((e) => /^(sales_|refund_|payment_fees|platform_fees)/.test(e.category))).toEqual([]);
    expect(entries.every((e) => e.amount !== "0.00")).toBe(true);
    // Повторна синхронізація Shopify того самого замовлення — без змін записів (I3).
    const before = (await entriesOf(id)).length;
    await upsertOrder(ctxOf(), { ...mapOrder(gqlOrder(88001, { test: false })), shopifyUpdatedAt: new Date(Date.now() + 1000) }, "live");
    expect((await entriesOf(id)).length).toBe(before);
  });

  it("a cancellation from Shopify before shipping → closed_unrecognized, nothing posted", async () => {
    const { orderId } = await upsertOrder(ctxOf(), mapOrder(gqlOrder(88002, { test: false })), "live");
    expect((await financeOf(orderId!))!.state).toBe("open");
    await upsertOrder(ctxOf(), { ...mapOrder(gqlOrder(88002, { test: false, cancelledAt: "2026-11-20T10:00:00Z" } as never)), shopifyUpdatedAt: new Date(Date.now() + 2000) }, "live");
    const [o] = await h.db.select({ status: orders.status }).from(orders).where(and(eq(orders.id, orderId!)));
    expect(o!.status).toBe("cancelled");
    expect((await financeOf(orderId!))!.state).toBe("closed_unrecognized");
    expect(await entriesOf(orderId!)).toEqual([]);
  });
});
