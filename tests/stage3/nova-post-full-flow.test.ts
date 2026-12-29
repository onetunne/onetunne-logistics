/**
 * Повна перевірка міжнародної накладної Nova Post — БЕЗ реальних запитів (fetch підмінено, усі дані вигадані).
 *
 * Ланцюжок, як у робочому режимі (той самий сервіс createWaybill і той самий NovaPostAdapter, що й на Render):
 *   оплачене замовлення UA → DE → перевірка даних → «Перевірка перед створенням накладної» (нічого не надсилає) →
 *   створення (рівно один POST /shipments) → повтор не створює другої → етикетка, митна декларація й комерційний
 *   інвойс перевізника (GET /shipments/print) → інвойс застосунку збігається з надісланими митними позиціями →
 *   скасування (DELETE /shipments/{номер}).
 * Окремо: поки власник не ввімкнув реальні накладні (NOVA_POST_SHIPMENTS_ENABLED), створення не робить жодного запиту.
 *
 * Чого цей тест НЕ доводить: що справжній Nova Post прийме ці дані (договір, тарифи, довідник відділень, ліміти
 * конкретного відділення) — це покаже лише перша реальна накладна з дозволу власника (docs/first-real-waybill.md).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { asc, eq, inArray } from "drizzle-orm";
import { orderLineItems, productVariants, shipments } from "~/db/schema";
import { createCarrierRegistry } from "~/integrations/carriers";
import { NovaPostAdapter, NOVA_POST_CODE } from "~/integrations/carriers/nova-post/adapter.server";
import { NovaPostClient } from "~/integrations/carriers/nova-post/client.server";
import type { NovaPostCreateShipmentBody } from "~/integrations/carriers/nova-post/mapping";
import { validateOrderById } from "~/modules/orders/workflow.server";
import { getSettings, loadSettings, updateSetting } from "~/modules/settings/settings.server";
import { availableDocumentKinds, fetchCarrierDocument, loadOrderInvoice } from "~/modules/shipments/documents.server";
import { preflightWaybill, quoteWaybill } from "~/modules/shipments/preflight.server";
import { cancelWaybill, createWaybill, findActiveShipment } from "~/modules/shipments/waybill.server";
import type { ServiceContext } from "~/server/types";
import { OWNER, STAFF, createTestEnv, type TestEnv } from "../helpers";
import { giveRealWaybillData } from "../helpers/real-waybill-data";

const BASE = "https://api.example.invalid/v.1.0";
const WAYBILL = "20450000000777";
const SHIPMENT_ID = "0b6e2c1a-1111-4222-8333-444455556677";
const PDF = new TextEncoder().encode("%PDF-1.4\n% test document\n%%EOF\n");
const HS = "6109100010";
const DIVISION_ID = 1234567;
const CONTRACT = "TEST-0001";

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
}

const calls: Call[] = [];
const apiCalls = () => calls.filter((c) => c.path !== "/clients/authorization");

const fetchFake = vi.fn(async (url: string, init?: RequestInit) => {
  const u = new URL(url);
  const call: Call = {
    method: init?.method ?? "GET",
    path: u.pathname.replace(/^\/v\.1\.0/, ""),
    query: u.searchParams,
    body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
  };
  calls.push(call);
  if (call.path === "/clients/authorization") return new Response(JSON.stringify({ jwt: "eyJa.eyJb.sig" }), { status: 200 });
  if (call.method === "POST" && call.path === "/shipments/calculations") {
    return new Response(
      JSON.stringify({
        scheduledDeliveryDate: "2026-12-24T00:00:00Z",
        services: [{ deliveryTypeName: "standard", serviceName: "Parcel", cost: 910.5, currencyCode: "UAH", senderPayerFeesCustomsCost: 120 }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (call.method === "POST" && call.path === "/shipments") {
    return new Response(
      JSON.stringify({ id: SHIPMENT_ID, number: WAYBILL, status: "ReadyToShip", cost: 512, createdAt: "2026-12-14T10:00:00Z", deletedAt: null }),
      { status: 201, headers: { "content-type": "application/json" } },
    );
  }
  if (call.method === "GET" && call.path === "/shipments/print") {
    return new Response(PDF, { status: 200, headers: { "content-type": "application/pdf" } });
  }
  if (call.method === "DELETE" && call.path === `/shipments/${WAYBILL}`) return new Response(null, { status: 204 });
  return new Response(JSON.stringify({ errors: { "": "unexpected request in test" } }), { status: 500, headers: { "content-type": "application/json" } });
});

function novaPostCtx(env: TestEnv, allowShipmentCreation: boolean): (actor?: typeof OWNER) => ServiceContext {
  const adapter = new NovaPostAdapter({
    client: new NovaPostClient({ apiKey: "test-key-1234567890abcdef", baseUrl: BASE, fetch: fetchFake }),
    settings: () => getSettings(env.handle.db),
    allowShipmentCreation,
  });
  const carriers = createCarrierRegistry([adapter], NOVA_POST_CODE);
  return (actor = OWNER) => ({ ...env.ctx(actor), mode: "production", carriers });
}

let env: TestEnv;
let ctx: (actor?: typeof OWNER) => ServiceContext;
let orderId: string;

/** Налаштування власника для Nova Post (вигадані): організація, відділення з довідника, договір, DDP, адреса реєстрації DE. */
async function ownerSettings(): Promise<void> {
  const db = env.handle.db;
  const { values } = await loadSettings(db);
  const ok = async (key: Parameters<typeof updateSetting>[2], input: unknown) => {
    const r = await updateSetting(db, OWNER, key, input);
    expect(r.ok, `settings ${key}`).toBe(true);
  };
  await ok("shipper", {
    ...values.shipper,
    senderType: "organization",
    companyName: "Test Shop LLC",
    contactName: "Test Manager",
    phone: "+380501234567",
    email: "shop@example.test",
    taxId: "12345678",
    carrierBranch: "",
    senderDivision: {
      id: DIVISION_ID,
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
  await ok("novaPost", { ...values.novaPost, payerType: "Sender", payerContractNumber: CONTRACT });
  await ok("customs", {
    ...values.customs,
    incoterm: "DDP",
    recipientRegistrationAddress: "shipping",
    recipientRegistrationAddressConfirmed: true,
    // Митниця ЄС: номер виробника = номер товару лише з підтвердженням власника (інакше накладна до ЄС не створюється).
    manufacturerConfirmed: true,
  });
}

beforeAll(async () => {
  env = await createTestEnv();
  ctx = novaPostCtx(env, true);
  orderId = await env.orderId("#1001"); // демо: оплачене замовлення до Німеччини (вигадані дані)
  await validateOrderById(ctx(), orderId);
});

afterAll(async () => {
  await env?.close();
});

beforeEach(() => {
  calls.length = 0;
});

describe("Nova Post international waybill — full flow with a simulated API", () => {
  it("before the owner's settings, the preflight names exactly what blocks the first waybill — and sends nothing", async () => {
    const p = await preflightWaybill(ctx(), orderId);
    expect(p?.ready).toBe(false);
    const failed = p!.checks.filter((c) => !c.ok).map((c) => c.key);
    expect(failed).toEqual(["division", "realData", "carrierRules"]);
    // «Лише справжні дані»: коробку не вибрано (шаблонна упаковка й тара), номер виробника для ЄС не підтверджено.
    expect(p!.checks.find((c) => c.key === "realData")?.params).toEqual({
      substitutes: "parcel_template,parcel_tare_unknown,manufacturer_unconfirmed",
    });
    const messages = p!.carrierProblems.map((x) => x.message).join("\n");
    expect(messages).toMatch(/sender\.divisionNumber/); // відділення — вільний текст, а не з довідника
    expect(messages).toMatch(/registrationAddressRecipient/); // DE: адреса реєстрації одержувача
    expect(messages).toMatch(/hsCode: HS code must have 8 to 10 digits/); // 6-значні коди Nova Post не приймає
    // Попередження — окремо від помилок: без номера договору Nova Post оформить доставку з оплатою готівкою.
    expect(p!.notices).toContain("contractMissing");
    expect(calls).toHaveLength(0);
  });

  it("with sender settings and 10-digit HS codes the preflight passes, still without any request", async () => {
    await ownerSettings();
    // Коробка з габаритами й вагою тари, вибрана перед накладною (як на екрані пакування).
    await giveRealWaybillData(env, orderId);
    const items = await env.handle.db.select({ variantId: orderLineItems.variantId }).from(orderLineItems).where(eq(orderLineItems.orderId, orderId));
    const variantIds = items.map((i) => i.variantId).filter((v): v is string => v !== null);
    expect(variantIds.length).toBeGreaterThan(0);
    await env.handle.db.update(productVariants).set({ hsCode: HS }).where(inArray(productVariants.id, variantIds));

    const p = await preflightWaybill(ctx(), orderId);
    expect(p?.carrierProblems).toEqual([]);
    expect(p?.ready).toBe(true);
    expect(p?.summary?.senderBranchFromDirectory).toBe(true);
    expect(p?.summary?.recipientCountry).toBe("DE");
    expect(p?.summary?.customs?.incoterm).toBe("DDP");
    expect(p?.summary?.customs?.missingHs).toBe(0);
    // Довідник Nova Post ще не читали (тут і немає запитів) → діє DDP власника, але з позначкою «не підтверджено».
    expect(p?.summary?.customs?.payer).toEqual({ who: "Sender", reason: "not_confirmed", limit: null, sent: true });
    expect(p?.notices).toEqual(["dutiesNotConfirmed"]);
    expect(calls).toHaveLength(0);
  });

  it("EU customs identifiers: without a SKU the Shopify variant number is sent (shown in the preflight); with neither → named, nothing sent", async () => {
    const db = env.handle.db;
    const [line] = await db
      .select({ id: orderLineItems.id, variantId: orderLineItems.variantId, sku: orderLineItems.sku })
      .from(orderLineItems)
      .where(eq(orderLineItems.orderId, orderId))
      .orderBy(asc(orderLineItems.position))
      .limit(1);
    const variantId = line!.variantId!;
    const [variant] = await db.select({ sku: productVariants.sku, gid: productVariants.shopifyVariantId }).from(productVariants).where(eq(productVariants.id, variantId));
    try {
      // Ні SKU варіанта, ні SKU позиції — але є варіант Shopify (вигаданий номер).
      await db.update(orderLineItems).set({ sku: null }).where(eq(orderLineItems.id, line!.id));
      await db.update(productVariants).set({ sku: null, shopifyVariantId: "gid://shopify/ProductVariant/990000000001" }).where(eq(productVariants.id, variantId));
      const withVariant = await preflightWaybill(ctx(), orderId);
      expect(withVariant?.carrierProblems).toEqual([]);
      expect(withVariant?.summary?.customs?.euNoSku).toBe(1);
      // Нічого немає — перевізник відмовив би (mPid обов'язковий для ЄС): названо до запиту.
      await db.update(productVariants).set({ shopifyVariantId: null }).where(eq(productVariants.id, variantId));
      const none = await preflightWaybill(ctx(), orderId);
      expect(none?.ready).toBe(false);
      expect(none?.carrierProblems.map((x) => x.field ?? x.message).join("\n")).toMatch(/invoice\.items\.0\.mPid: .*SKU/);
      expect(calls).toHaveLength(0);
    } finally {
      await db.update(orderLineItems).set({ sku: line!.sku }).where(eq(orderLineItems.id, line!.id));
      await db.update(productVariants).set({ sku: variant!.sku, shopifyVariantId: variant!.gid }).where(eq(productVariants.id, variantId));
    }
    const restored = await preflightWaybill(ctx(), orderId);
    expect(restored?.ready).toBe(true);
    expect(restored?.summary?.customs?.euNoSku).toBe(0);
  });

  it("cost before creation: one calculation request with this very parcel, no waybill and no record, even with real waybills switched off", async () => {
    const db = env.handle.db;
    // Оголошена вартість передається у гривнях: курс — вигаданий.
    const { values } = await loadSettings(db);
    const set = await updateSetting(db, OWNER, "checkoutRates", { ...values.checkoutRates, fxRates: [{ currency: "EUR", rate: "50" }, { currency: "USD", rate: "42" }] });
    expect(set.ok).toBe(true);
    const off = novaPostCtx(env, false);
    const p = await preflightWaybill(off(), orderId);
    expect(p?.carrier).toMatchObject({ canCreate: false, canQuote: true });
    expect(calls).toHaveLength(0);
    const before = await db.select({ id: shipments.id }).from(shipments);

    const r = await quoteWaybill(off(), orderId);
    expect(r).toMatchObject({
      kind: "quoted",
      quotes: [{ serviceCode: "standard", price: { amount: "910.50", currency: "UAH" }, dutiesEstimate: { amount: "120.00", currency: "UAH" } }],
    });
    expect(apiCalls().map((c) => `${c.method} ${c.path}`)).toEqual(["POST /shipments/calculations"]);
    const body = apiCalls()[0]!.body as { parcels: Array<Record<string, number>>; sender: Record<string, unknown>; invoice: Record<string, unknown> };
    expect(body.sender.divisionId).toBe(DIVISION_ID);
    expect(body.invoice.incoterm).toBe("DDP");
    expect(body.parcels[0]).toMatchObject({ actualWeight: p!.summary!.actualWeightGrams, length: p!.summary!.dimensionsCm.length! * 10 });
    expect(await db.select({ id: shipments.id }).from(shipments)).toHaveLength(before.length);

    // Працівник суми за договором власника не бачить.
    expect((await preflightWaybill(off(STAFF), orderId))?.carrier?.canQuote).toBe(false);
    await expect(quoteWaybill(off(STAFF), orderId)).rejects.toThrow();
  });

  it("real waybills switched off (no NOVA_POST_SHIPMENTS_ENABLED): «Create waybill» is blocked without a request or a record", async () => {
    const off = novaPostCtx(env, false);
    const r = await createWaybill(off(), orderId);
    expect(r).toMatchObject({ kind: "blocked", reason: "carrier_not_configured" });
    expect(calls).toHaveLength(0);
    expect(await findActiveShipment(env.handle.db, orderId)).toBeNull();
  });

  let body: NovaPostCreateShipmentBody;

  it("creates exactly one waybill: one POST /shipments with the sender branch, contract, parcel and customs data", async () => {
    const p = await preflightWaybill(ctx(), orderId);
    const r = await createWaybill(ctx(), orderId);
    expect(r.kind).toBe("created");
    const posts = apiCalls().filter((c) => c.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.path).toBe("/shipments");
    body = posts[0]!.body as NovaPostCreateShipmentBody;

    const [row] = await env.handle.db.select().from(shipments).where(eq(shipments.orderId, orderId));
    expect(row).toMatchObject({ status: "created", carrierCode: NOVA_POST_CODE, waybillNumber: WAYBILL, carrierShipmentId: SHIPMENT_ID });
    // clientOrder = стабільний reference запису: за ним звірка знаходить накладну після збою зв'язку.
    expect(body.clientOrder).toBe(row!.carrierReference);
    // Знімок запиту — та сама умова й платник, що пішли в Nova Post (їх читають фінанси та друкований інвойс).
    expect(row!.requestSnapshot).toMatchObject({
      customs: { incoterm: body.invoice!.incoterm, dutiesPayer: body.invoice!.payerFeesCustoms },
      customsPayer: { payer: "Sender", reason: "not_confirmed", send: true },
    });
    expect(body.status).toBe("ReadyToShip");
    expect(body.payerType).toBe("Sender");
    expect(body.payerContractNumber).toBe(CONTRACT);

    expect(body.sender).toMatchObject({ divisionId: DIVISION_ID, companyName: "Test Shop LLC", companyTin: "12345678", countryCode: "UA", phone: "+380501234567" });
    expect(body.sender.divisionNumber).toBeUndefined();
    expect(body.recipient.countryCode).toBe("DE");
    expect(body.recipient.addressParts?.city).toBe("Berlin");
    expect(body.recipient.registrationAddressRecipient).toBeDefined();

    // Посилка: ті самі коробка й вага, що показала перевірка (габарити — у мм, вага кратна 10 г).
    expect(body.parcels).toHaveLength(1);
    const parcel = body.parcels[0]!;
    const dims = p!.summary!.dimensionsCm;
    expect([parcel.length, parcel.width, parcel.height]).toEqual([dims.length! * 10, dims.width! * 10, dims.height! * 10]);
    expect(parcel.actualWeight).toBeGreaterThanOrEqual(p!.summary!.actualWeightGrams);
    expect(parcel.actualWeight % 10).toBe(0);
    expect(parcel.insuranceCost).toBe(Number(p!.summary!.declaredValue.amount));

    // Митниця: DDP → мита платить відправник; позиції з 10-значним HS; сума позицій = вартість інвойсу.
    const invoice = body.invoice!;
    expect(invoice.incoterm).toBe("DDP");
    expect(invoice.payerFeesCustoms).toBe("Sender");
    expect(invoice.currency).toBe(p!.summary!.declaredValue.currency);
    expect(invoice.items.length).toBe(p!.summary!.customs!.items);
    for (const item of invoice.items) {
      expect(item.hsCode).toBe(HS);
      expect(item.amount).toBeGreaterThan(0);
      expect(item.cost).toBeGreaterThan(0);
    }
    const itemsTotalMinor = invoice.items.reduce((s, i) => s + Math.round(i.cost * 100), 0);
    expect(itemsTotalMinor).toBe(Math.round(invoice.cost * 100));
    // Митниця ЄС (з 01.11.2026): номер товару — SKU (і як номер виробника), GTIN — зі штрихкоду варіанта (вигадані демо-коди).
    const ids = await env.handle.db
      .select({ sku: productVariants.sku, barcode: productVariants.barcode })
      .from(orderLineItems)
      .innerJoin(productVariants, eq(orderLineItems.variantId, productVariants.id))
      .where(eq(orderLineItems.orderId, orderId))
      .orderBy(asc(orderLineItems.position));
    expect(ids.length).toBe(invoice.items.length);
    expect(invoice.items.map((i) => [i.mPid, i.nsPid, i.sPid])).toEqual(ids.map((v) => [v.sku, v.sku, v.barcode]));
  });

  it("a repeated click does not create a second waybill (no second POST)", async () => {
    const r = await createWaybill(ctx(), orderId);
    expect(r.kind).toBe("already_exists");
    expect(apiCalls().filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("label, customs declaration and commercial invoice come from GET /shipments/print with the documented parameters", async () => {
    const [row] = await env.handle.db.select().from(shipments).where(eq(shipments.orderId, orderId));
    expect(availableDocumentKinds(ctx(), row!)).toEqual(["label", "invoice", "customs_declaration"]);

    const expected = {
      label: { type: "marking", size: "size_100_100" },
      invoice: { type: "invoice", size: "size_A4" },
      customs_declaration: { type: "international", size: "size_A4" },
    } as const;
    for (const kind of ["label", "invoice", "customs_declaration"] as const) {
      calls.length = 0;
      // Документи може відкрити й працівник (дозвіл orders.view).
      const doc = await fetchCarrierDocument(ctx(STAFF), orderId, row!.id, kind);
      expect(doc.contentType).toBe("application/pdf");
      expect(Buffer.from(doc.content).subarray(0, 5).toString()).toBe("%PDF-");
      expect(doc.fileName).toContain(WAYBILL);
      const prints = apiCalls();
      expect(prints).toHaveLength(1);
      expect(prints[0]!.method).toBe("GET");
      expect(prints[0]!.path).toBe("/shipments/print");
      expect(prints[0]!.query.getAll("numbers[]")).toEqual([WAYBILL]);
      expect(prints[0]!.query.get("type")).toBe(expected[kind].type);
      expect(prints[0]!.query.get("printSizeType")).toBe(expected[kind].size);
    }
  });

  it("the app's commercial invoice shows the waybill number and the same customs lines that were sent", async () => {
    const inv = await loadOrderInvoice(ctx(), orderId);
    expect(inv.waybillNumber).toBe(WAYBILL);
    expect(inv.lines.map((l) => l.hsCode)).toEqual(body.invoice!.items.map((i) => i.hsCode));
    expect(inv.lines.map((l) => l.quantity)).toEqual(body.invoice!.items.map((i) => i.amount));
    // Вартість товарів у друкованому інвойсі = вартість інвойсу в накладній (доставка — окремим рядком інвойсу).
    expect(Number(inv.goodsTotal)).toBe(body.invoice!.cost);
    expect(inv.currency).toBe(body.invoice!.currency);
    expect(inv.incoterm).toBe(body.invoice!.incoterm);
    expect(inv.missing).toEqual([]);
  });

  it("cancellation sends DELETE /shipments/{number}; the order can get a new waybill afterwards", async () => {
    const [row] = await env.handle.db.select().from(shipments).where(eq(shipments.orderId, orderId));
    await cancelWaybill(ctx(), row!.id);
    const deletes = apiCalls().filter((c) => c.method === "DELETE");
    expect(deletes.map((c) => c.path)).toEqual([`/shipments/${WAYBILL}`]);
    const [after] = await env.handle.db.select().from(shipments).where(eq(shipments.id, row!.id));
    expect(after!.status).toBe("cancelled");
    expect(await findActiveShipment(env.handle.db, orderId)).toBeNull();
  });
});
