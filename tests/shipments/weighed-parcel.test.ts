/**
 * Зважена посилка з однією митною позицією — наскрізь, від екрана пакування до тіла POST /shipments Nova Post (fetch підмінено,
 * реальних запитів немає, усі дані вигадані). У товару немає ваги, посилку зважили → накладну створено, і вагу посилки мають
 * і позиція, і посилка. Дві позиції, одна без ваги → відмова. Вагу прибрали або позиції змінилися → знову відмова.
 */
import { and, asc, desc, eq, like } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { auditLog, issues, orderChanges, orderLineItems, orders, packagingMaterials, productVariants, shipments } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { createCarrierRegistry } from "~/integrations/carriers";
import { NovaPostAdapter, NOVA_POST_CODE } from "~/integrations/carriers/nova-post/adapter.server";
import { NovaPostClient } from "~/integrations/carriers/nova-post/client.server";
import type { NovaPostCreateShipmentBody } from "~/integrations/carriers/nova-post/mapping";
import { computeBulkCandidates } from "~/modules/bulk-operations/candidates.server";
import { loadLineItems, loadOrderRow } from "~/modules/orders/repository.server";
import { validateOrderById } from "~/modules/orders/workflow.server";
import { loadActivePacking, saveOrderParcel, savePackingParcel, startPacking } from "~/modules/packing/packing.server";
import { packPicking, takePicking } from "~/modules/packing/picking.server";
import { getSettings, loadSettings, updateSetting } from "~/modules/settings/settings.server";
import { loadOrderInvoice } from "~/modules/shipments/documents.server";
import { preflightWaybill } from "~/modules/shipments/preflight.server";
import { reissueWaybill } from "~/modules/shipments/reissue.server";
import { PARCEL_RESET_REASON, createWaybill } from "~/modules/shipments/waybill.server";
import type { ServiceContext } from "~/server/types";
import { OWNER, createTestEnv, type TestEnv } from "../helpers";
import { giveRealWaybillData } from "../helpers/real-waybill-data";

const requests: { method: string; path: string; body: unknown }[] = [];
/** Що відбувається в застосунку, поки Nova Post відповідає на створення (один раз). */
let duringCreation: (() => Promise<unknown>) | null = null;
let lastNumber = 20450000000300;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fetchFake = vi.fn(async (url: string, init?: RequestInit) => {
  const path = new URL(url).pathname.replace(/^\/v\.1\.0/, "");
  const method = init?.method ?? "GET";
  if (path === "/clients/authorization") return json(200, { jwt: "eyJa.eyJb.sig" });
  requests.push({ method, path, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
  if (method === "POST" && path === "/shipments") {
    const meanwhile = duringCreation;
    duringCreation = null;
    await meanwhile?.();
    lastNumber += 1;
    return json(201, { id: `0b6e2c1a-1111-4222-8333-${lastNumber}`.slice(0, 36), number: String(lastNumber), status: "ReadyToShip", createdAt: new Date().toISOString(), deletedAt: null });
  }
  if (method === "DELETE" && path.startsWith("/shipments/")) return new Response(null, { status: 204 });
  return json(500, { errors: { "": "unexpected request in test" } });
});
const calls = () => requests.map((r) => `${r.method} ${r.path.replace(/\/shipments\/.+/, "/shipments/{number}")}`);
/** Вага посилки й митних позицій у тілі останнього POST /shipments, г. */
const sentWeights = () => {
  const body = requests.filter((r) => r.method === "POST").at(-1)!.body as NovaPostCreateShipmentBody;
  return { parcels: body.parcels.map((p) => p.actualWeight), items: body.invoice!.items.map((i) => i.actualWeight) };
};

let env: TestEnv;
/** Робочий режим із Nova Post (створення накладних увімкнено — лише для імітації API). */
let ctx: () => ServiceContext;
let boxId = "";

const LONDON = { shipAddress1: "221 Example Street", shipAddress2: null, shipCity: "London", shipProvince: null, shipPostalCode: "SW1A 1AA", shipCountryCode: "GB", shipPhone: "+447400123456" };
const row = (id: string) => loadOrderRow(env.handle.db, id);
const shipmentsOf = (id: string) => env.handle.db.select().from(shipments).where(eq(shipments.orderId, id)).orderBy(desc(shipments.generation));
const openProblems = async (id: string) =>
  (await env.handle.db.select({ code: issues.code }).from(issues).where(and(eq(issues.orderId, id), eq(issues.status, "open"))).orderBy(asc(issues.code))).map((i) => i.code);

/** Перевірене замовлення з вигаданою адресою й коробкою (вага коробки відома), ще не зважене. */
async function unweighed(number: string, quantity?: number): Promise<string> {
  const db = env.handle.db;
  const id = await env.orderId(number);
  await db.update(orders).set(LONDON).where(eq(orders.id, id));
  if (quantity) await db.update(orderLineItems).set({ quantity }).where(eq(orderLineItems.orderId, id));
  await validateOrderById(ctx(), id);
  await giveRealWaybillData(env, id);
  return id;
}
/** Форма «Коробка й посилка» замовлення без накладної: зважити (число) або прибрати вагу (null). */
const weigh = async (id: string, weightGrams: number | null) => saveOrderParcel(ctx(), id, { expectedVersion: (await row(id)).version, boxMaterialId: boxId, weightGrams });
/** Те саме на екрані розпочатого пакування. */
const weighPacking = async (id: string, weightGrams: number | null) =>
  savePackingParcel(ctx(), id, { expectedVersion: (await loadActivePacking(env.handle.db, id))!.version, boxMaterialId: boxId, weightGrams });

beforeAll(async () => {
  env = await createTestEnv();
  const db = env.handle.db;
  const adapter = new NovaPostAdapter({
    client: new NovaPostClient({ apiKey: "test-key-1234567890abcdef", baseUrl: "https://api.example.invalid/v.1.0", fetch: fetchFake as never }),
    settings: () => getSettings(db),
    allowShipmentCreation: true,
  });
  const carriers = createCarrierRegistry([adapter], NOVA_POST_CODE);
  ctx = () => ({ ...env.ctx(OWNER), mode: "production", carriers });
  const { values } = await loadSettings(db);
  const save = async (key: Parameters<typeof updateSetting>[2], input: unknown) => expect((await updateSetting(db, OWNER, key, input)).ok, key).toBe(true);
  await save("shipper", {
    ...values.shipper,
    senderType: "organization",
    companyName: "Test Shop LLC",
    contactName: "Test Manager",
    phone: "+380501234567",
    email: "shop@example.test",
    taxId: "12345678",
    carrierBranch: "",
    senderDivision: {
      id: 1234567,
      number: "32521/1",
      name: "Test branch 1",
      address: "Test street 1",
      settlement: "Test city",
      settlementId: 777,
      countryCode: "UA",
      category: "PostBranch",
      maxWeightGrams: 30000,
      selectedAt: "2026-12-14T10:00:00.000Z",
    },
  });
  await save("novaPost", { ...values.novaPost, payerType: "Sender", payerContractNumber: "TEST-0001" });
  await save("customs", { ...values.customs, incoterm: "DAP" });
  // Nova Post приймає HS-коди 8–10 цифр (демо-коди — 6). Три товари без ваги: сумка, гріпси, крило.
  await db.update(productVariants).set({ hsCode: "6109100010" });
  for (const sku of ["OT-BG-BLK", "OT-GR-BLK", "OT-FK-X"]) {
    const done = await db.update(productVariants).set({ weightGrams: null }).where(eq(productVariants.sku, sku)).returning({ id: productVariants.id });
    expect(done, sku).toHaveLength(1);
  }
  boxId = (await db.select({ id: packagingMaterials.id }).from(packagingMaterials).where(eq(packagingMaterials.code, "box_m")))[0]!.id;
}, 120_000);
afterAll(() => env?.close());
beforeEach(() => {
  requests.length = 0;
});

describe("one line without a product weight", () => {
  it("waits only for the weighing: ready right after the weight is saved, and the waybill has the parcel weight on the line and on the parcel", async () => {
    const id = await unweighed("#1003");
    expect(await openProblems(id)).toEqual(["PRODUCT_WEIGHT_MISSING"]);
    expect((await row(id)).status).toBe("needs_correction");
    expect((await preflightWaybill(ctx(), id))?.ready).toBe(false);
    expect(await createWaybill(ctx(), id)).toMatchObject({ kind: "blocked", reason: "status" });

    const saved = await weigh(id, 640);
    expect(saved).toMatchObject({ changed: ["parcel.weightGrams"], weightCheck: null });
    const order = await row(id);
    // Версія з відповіді — вже після повторної перевірки: наступне збереження форми не впаде в «дані змінилися».
    expect(order).toMatchObject({ status: "awaiting_review", version: saved.version, parcelWeightGrams: 640 });
    expect(await openProblems(id)).toEqual([]);
    expect(await preflightWaybill(ctx(), id)).toMatchObject({ ready: true });
    expect(requests).toEqual([]);

    expect((await createWaybill(ctx(), id)).kind).toBe("created");
    expect(calls()).toEqual(["POST /shipments"]);
    expect(sentWeights()).toEqual({ parcels: [640], items: [640] });
    const [shipment] = await shipmentsOf(id);
    expect(shipment).toMatchObject({ status: "created", actualWeightGrams: 640, requestSnapshot: { parcelWeightSource: "manual", customsItems: [{ weightGrams: 640, quantity: 1 }] } });
    // Друкований інвойс — та сама вага, не порожня клітинка й не 0; вага з пакуванням не названа «нетто».
    const invoice = await loadOrderInvoice(ctx(), id);
    expect(invoice.lines.map((l) => [l.unitWeightGrams, l.lineWeightGrams])).toEqual([[640, 640]]);
    expect(invoice).toMatchObject({ totalWeightGrams: 640, weightIncludesPackaging: true, missing: [] });
  });

  it("several units of one product: the line and the parcel still weigh the same", async () => {
    const id = await unweighed("#1007", 3);
    await weigh(id, 1000);
    expect((await createWaybill(ctx(), id)).kind).toBe("created");
    expect(sentWeights()).toEqual({ parcels: [1000], items: [1000] });
    const invoice = await loadOrderInvoice(ctx(), id);
    expect(invoice.lines.map((l) => [l.quantity, l.unitWeightGrams, l.lineWeightGrams])).toEqual([[3, 333, 1000]]);
    expect(invoice.totalWeightGrams).toBe(1000);
  });

  it("the same from the packing screen: the weight removed → not ready again, weighed again → ready, packed → created", async () => {
    const id = await unweighed("#1011");
    expect((await takePicking(ctx(), id)).kind).toBe("taken");
    await weighPacking(id, 725);
    expect(await row(id)).toMatchObject({ status: "awaiting_review", parcelWeightGrams: 725 });
    await weighPacking(id, null);
    expect(await row(id)).toMatchObject({ status: "needs_correction", parcelWeightGrams: null });
    expect(await openProblems(id)).toEqual(["PRODUCT_WEIGHT_MISSING"]);
    expect(await createWaybill(ctx(), id)).toMatchObject({ kind: "blocked", reason: "status" });
    expect(await shipmentsOf(id)).toEqual([]);

    await weighPacking(id, 730);
    const packed = await packPicking(ctx(), id);
    expect(packed).toMatchObject({ kind: "packed", stage: "before_waybill", weightNeeded: false });
    expect(await row(id)).toMatchObject({ status: "awaiting_review", parcelWeightGrams: 730, parcelBoxMaterialId: boxId });
    expect(requests).toEqual([]);
    expect((await createWaybill(ctx(), id)).kind).toBe("created");
    expect(sentWeights()).toEqual({ parcels: [730], items: [730] });
  });

  it("reissue: the new waybill has the parcel weight too; without the weight the old waybill is not cancelled", async () => {
    const id = await env.orderId("#1003"); // накладна з першого тесту
    const [first] = await shipmentsOf(id);
    expect((await reissueWaybill(ctx(), first!.id)).kind).toBe("reissued");
    expect(calls()).toEqual(["DELETE /shipments/{number}", "POST /shipments"]);
    expect(sentWeights()).toEqual({ parcels: [640], items: [640] });

    const [second] = await shipmentsOf(id);
    await startPacking(ctx(), id);
    await weighPacking(id, null);
    requests.length = 0;
    expect(await reissueWaybill(ctx(), second!.id)).toEqual({ kind: "not_started", reason: "validation", params: { issues: "PRODUCT_WEIGHT_MISSING" } });
    expect(requests).toEqual([]);
    expect((await shipmentsOf(id))[0]).toMatchObject({ id: second!.id, status: "created" });
  });
});

describe("two lines, one without a product weight", () => {
  it("stays blocked however the parcel was weighed — also when an older check called the order ready", async () => {
    const id = await unweighed("#1001");
    expect(await loadLineItems(env.handle.db, id)).toHaveLength(2);
    const { lastValidatedAt } = await row(id);
    await weigh(id, 900);
    expect(await row(id)).toMatchObject({ status: "needs_correction", parcelWeightGrams: 900, lastValidatedAt }); // нової перевірки не було: вага нічого не змінює
    expect(await openProblems(id)).toEqual(["PRODUCT_WEIGHT_MISSING"]);

    await env.handle.db.update(orders).set({ status: "awaiting_review" }).where(eq(orders.id, id));
    expect(await preflightWaybill(ctx(), id)).toMatchObject({ ready: false });
    const bulk = await computeBulkCandidates(ctx(), "waybills.create", {});
    expect(bulk.blocked.find((b) => b.orderId === id)?.code).toBe("blocked.validation");
    expect(await createWaybill(ctx(), id)).toEqual({ kind: "blocked", reason: "validation" });
    expect((await row(id)).status).toBe("needs_correction");
    expect([requests, await shipmentsOf(id)]).toEqual([[], []]);
    // Інвойс називає позицію без ваги, а не ділить вагу посилки.
    const invoice = await loadOrderInvoice(ctx(), id);
    expect(invoice.missing).toEqual([{ position: 2, field: "weight" }]);
    expect(invoice.lines[1]).toMatchObject({ unitWeightGrams: null, lineWeightGrams: null });
  });
});

describe("the weight describes another parcel", () => {
  it("lines changed after the weighing (saved by an older version): refused, the old weight is dropped and the history says why", async () => {
    const db = env.handle.db;
    const id = await unweighed("#1002");
    await weigh(id, 640);
    expect((await row(id)).status).toBe("awaiting_review");
    expect((await computeBulkCandidates(ctx(), "waybills.create", {})).ready.map((r) => r.orderId)).toContain(id);
    // Попередня версія застосунку змінювала позиції, але залишала вагу старої посилки.
    await db.update(orderLineItems).set({ quantity: 2 }).where(eq(orderLineItems.orderId, id));
    await db.insert(orderChanges).values({ orderId: id, field: "lineItems", oldValue: "1", newValue: "2", source: "shopify_sync", actorId: SYSTEM_ACTOR.id });

    // Перевірка перед створенням бачить те саме, що побачить створення: стара вага не рахується.
    expect((await preflightWaybill(ctx(), id))!.checks.find((c) => c.key === "validation")).toMatchObject({ ok: false });
    expect(await createWaybill(ctx(), id)).toEqual({ kind: "blocked", reason: "validation" });
    expect([requests, await shipmentsOf(id)]).toEqual([[], []]);
    // Записано разом, однією транзакцією: стару вагу й коробку скинуто (з причиною), замовлення потребує виправлення. Без
    // цього запису перевірка даних бачила б стару вагу, вважала б замовлення готовим — і відмова повторювалася б без кінця.
    expect(await row(id)).toMatchObject({ status: "needs_correction", parcelWeightGrams: null, parcelBoxMaterialId: null });
    expect(await openProblems(id)).toEqual(["PRODUCT_WEIGHT_MISSING"]);
    const reset = await db
      .select()
      .from(orderChanges)
      .where(and(eq(orderChanges.orderId, id), like(orderChanges.field, "parcel.%"), eq(orderChanges.reason, PARCEL_RESET_REASON)))
      .orderBy(desc(orderChanges.field));
    expect(reset.map((c) => [c.field, c.newValue, c.source])).toEqual([
      ["parcel.weightGrams", null, "system"],
      ["parcel.box", null, "system"],
    ]);
    expect(reset[0]!.oldValue).toBe("640");
    const [audit] = await db.select().from(auditLog).where(and(eq(auditLog.entityId, id), eq(auditLog.action, "order.parcel_reset")));
    expect(audit!.details).toEqual({ fields: ["parcel.weightGrams", "parcel.box"], reason: "lines_changed" });
    expect(await createWaybill(ctx(), id)).toMatchObject({ kind: "blocked", reason: "status" });

    await weigh(id, 1180);
    const made = await createWaybill(ctx(), id);
    expect(made.kind).toBe("created");
    expect(sentWeights()).toEqual({ parcels: [1180], items: [1180] });

    // Те саме в замовлення з накладною: нову з такою вагою не створити — тож і стару не скасовуємо.
    await db.insert(orderChanges).values({ orderId: id, field: "lineItems", oldValue: "2", newValue: "3", source: "shopify_sync", actorId: SYSTEM_ACTOR.id });
    requests.length = 0;
    expect(await reissueWaybill(ctx(), (await shipmentsOf(id))[0]!.id)).toMatchObject({ kind: "not_started", reason: "validation" });
    expect(requests).toEqual([]);
    expect((await shipmentsOf(id))[0]!.status).toBe("created");
  });
});

describe("saving the weight re-checks only what depends on it", () => {
  const problem = (orderId: string, code: string) =>
    env.handle.db.insert(issues).values({ orderId, code, severity: "error", field: "carrier", fingerprint: `${code}:test:${orderId}`, params: {} });

  it("an order nobody has checked yet stays «paid»; its first check already sees the weight", async () => {
    const id = await env.orderId("#1004"); // демо: дві одиниці одного товару, немає індексу
    const db = env.handle.db;
    const [item] = await loadLineItems(db, id);
    await db.update(orders).set(LONDON).where(eq(orders.id, id));
    await db.update(productVariants).set({ weightGrams: null }).where(eq(productVariants.id, item!.variantId!));
    expect((await row(id)).lastValidatedAt).toBeNull();
    await weigh(id, 500);
    expect(await row(id)).toMatchObject({ status: "paid", lastValidatedAt: null });
    await validateOrderById(ctx(), id);
    expect((await row(id)).status).toBe("awaiting_review");
  });

  it("a product with its own weight does not depend on the weighing: no new check", async () => {
    const id = await unweighed("#1006");
    const before = await row(id);
    expect(before).toMatchObject({ status: "awaiting_review", lastValidatedAt: expect.any(Date) });
    await weigh(id, 560);
    expect(await row(id)).toMatchObject({ status: "awaiting_review", parcelWeightGrams: 560, lastValidatedAt: before.lastValidatedAt, version: before.version + 1 });
  });

  it("weighed before this rule existed (weight saved, problem still open): saving the same parcel again is enough", async () => {
    const db = env.handle.db;
    const [item] = await loadLineItems(db, await env.orderId("#1009"));
    await db.update(productVariants).set({ weightGrams: null }).where(eq(productVariants.id, item!.variantId!));
    const id = await unweighed("#1009");
    await weigh(id, 300);
    // Стан, який залишила попередня версія: вага є, а замовлення досі «потребує виправлення».
    await db.update(issues).set({ status: "open" }).where(and(eq(issues.orderId, id), eq(issues.code, "PRODUCT_WEIGHT_MISSING")));
    await db.update(orders).set({ status: "needs_correction" }).where(eq(orders.id, id));
    const again = await weigh(id, 300);
    expect(again.changed).toEqual([]);
    expect(await row(id)).toMatchObject({ status: "awaiting_review", version: again.version });
    expect(await openProblems(id)).toEqual([]);
  });

  it("the weight removed while Nova Post is answering: the order is left alone, so the new waybill is recorded as usual", async () => {
    const db = env.handle.db;
    const [item] = await loadLineItems(db, await env.orderId("#1013"));
    await db.update(productVariants).set({ weightGrams: null }).where(eq(productVariants.id, item!.variantId!));
    const id = await unweighed("#1013");
    await takePicking(ctx(), id);
    await weighPacking(id, 205);
    duringCreation = async () => {
      await weighPacking(id, null);
      expect(await row(id)).toMatchObject({ status: "awaiting_review", parcelWeightGrams: null });
    };
    expect((await createWaybill(ctx(), id)).kind).toBe("created");
    expect(duringCreation).toBeNull();
    expect(sentWeights()).toEqual({ parcels: [210], items: [210] }); // Nova Post приймає вагу кроком 10 г — округлено вгору, однаково в посилці й позиції
    expect(await openProblems(id)).toEqual([]);
    expect(["waybill_created", "awaiting_picking"]).toContain((await row(id)).status);
  });

  it("weighing does not close a refusal of the carrier", async () => {
    const id = await env.orderId("#1004");
    await problem(id, "CARRIER_REJECTED");
    await weigh(id, null);
    expect(await openProblems(id)).toEqual(["CARRIER_REJECTED", "PRODUCT_WEIGHT_MISSING"]);
    await weigh(id, 510);
    expect(await openProblems(id)).toEqual(["CARRIER_REJECTED"]);
    expect((await row(id)).status).toBe("needs_correction");
  });
});
