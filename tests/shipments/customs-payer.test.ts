/**
 * «Хто платить мито» — наскрізь, від довідника Nova Post до накладної (fetch підмінено, реальних запитів немає, усі дані
 * вигадані): GET /dictionary/customs-fees/{код} → збережена відповідь → те саме рішення в тілі POST /shipments, у знімку
 * запиту, у фактах фінансів, у друкованому інвойсі та в «Перевірці перед створенням накладної».
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { desc, eq, sql } from "drizzle-orm";
import { fxRates, orderLineItems, orders, productVariants, shipments } from "~/db/schema";
import { createCarrierRegistry } from "~/integrations/carriers";
import { NovaPostAdapter, NOVA_POST_CODE } from "~/integrations/carriers/nova-post/adapter.server";
import { NovaPostClient } from "~/integrations/carriers/nova-post/client.server";
import type { NovaPostCreateShipmentBody } from "~/integrations/carriers/nova-post/mapping";
import { todayKyiv } from "~/lib/periods";
import { refreshCustomsFees } from "~/modules/customs/customs-fees.server";
import { loadOrderFinanceFacts } from "~/modules/order-finance/facts.server";
import { validateOrderById } from "~/modules/orders/workflow.server";
import { getSettings, loadSettings, updateSetting } from "~/modules/settings/settings.server";
import { loadOrderInvoice } from "~/modules/shipments/documents.server";
import { preflightWaybill } from "~/modules/shipments/preflight.server";
import { reissueWaybill } from "~/modules/shipments/reissue.server";
import { cancelWaybill, createWaybill, findActiveShipment } from "~/modules/shipments/waybill.server";
import type { ServiceContext } from "~/server/types";
import { OWNER, createTestEnv, type TestEnv } from "../helpers";
import { giveRealWaybillData } from "../helpers/real-waybill-data";

const BASE = "https://api.example.invalid/v.1.0";
const KEY = "test-key-1234567890abcdef";

type Fees = { active: boolean; max?: number } | "invalid_country";
/** Довідник: країна → відповідь; немає в переліку → 422 «The selected country is invalid.» */
let fees: Record<string, Fees> = {};
/** Як відповідає POST /shipments. */
let creation: "created" | "busy" | "lost" = "created";
let lastNumber = 20450000000100;
const requests: { method: string; path: string; body: unknown }[] = [];
const created: { id: string; number: string; clientOrder: string; createdAt: string }[] = [];

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const fetchFake = vi.fn(async (url: string, init?: RequestInit) => {
  const u = new URL(url);
  const path = u.pathname.replace(/^\/v\.1\.0/, "");
  const method = init?.method ?? "GET";
  const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
  if (path === "/clients/authorization") return json(200, { jwt: "eyJa.eyJb.sig" });
  requests.push({ method, path, body });
  const country = /^\/dictionary\/customs-fees\/([A-Z]{2})$/.exec(path)?.[1];
  if (method === "GET" && country) {
    const f = fees[country];
    if (!f || f === "invalid_country") return json(422, { errors: { country: "The selected country is invalid." } });
    return json(200, { customsFeesActive: f.active, minDeclaredCost: 0, maxDeclaredCost: f.max ?? 0 });
  }
  if (method === "POST" && path === "/shipments") {
    if (creation === "busy") return json(429, { errors: { errorMessage: "Too Many Attempts." } });
    lastNumber += 1;
    const item = { id: `0b6e2c1a-1111-4222-8333-${lastNumber}`.slice(0, 36), number: String(lastNumber), status: "ReadyToShip", createdAt: new Date().toISOString(), deletedAt: null };
    created.push({ ...item, clientOrder: (body as NovaPostCreateShipmentBody).clientOrder! });
    // Накладну створено, а відповідь загубилася — застосунок шукає її за своїм номером.
    if (creation === "lost") throw new TypeError("fetch failed");
    return json(201, item);
  }
  if (method === "GET" && path === "/shipments") return json(200, { current_page: 1, last_page: 1, total: created.length, items: created });
  if (method === "DELETE" && path.startsWith("/shipments/")) return new Response(null, { status: 204 });
  return json(500, { errors: { "": "unexpected request in test" } });
});

const sentBodies = () => requests.filter((r) => r.method === "POST" && r.path === "/shipments").map((r) => r.body as NovaPostCreateShipmentBody);

let env: TestEnv;
/** Робочий режим із Nova Post (створення накладних увімкнено — лише для імітації API). */
let ctx: () => ServiceContext;

const LONDON = { shipAddress1: "221 Example Street", shipAddress2: null, shipCity: "London", shipProvince: null, shipPostalCode: "SW1A 1AA", shipCountryCode: "GB", shipPhone: "+447400123456" };

/** Демо-замовлення з вигаданою адресою (типово — Лондон), перевірене й зі справжньою коробкою. */
async function ready(number: string, address: Partial<typeof orders.$inferInsert> | null = LONDON): Promise<string> {
  const id = await env.orderId(number);
  if (address) await env.handle.db.update(orders).set(address).where(eq(orders.id, id));
  await validateOrderById(ctx(), id);
  await giveRealWaybillData(env, id);
  const p = await preflightWaybill(ctx(), id);
  expect(p?.checks.filter((c) => !c.ok), JSON.stringify(p?.carrierProblems)).toEqual([]);
  return id;
}

/** Фонове правило перечитує довідник. Свіжі відповіді не перепитуються, тож кожне читання — на 25 годин пізніше попереднього. */
let clock = Date.now();
async function readDirectory(next: Record<string, Fees>): Promise<void> {
  fees = next;
  clock += 25 * 60 * 60 * 1000;
  const r = await refreshCustomsFees({ ...env.ctx(OWNER), now: () => new Date(clock) }, { apiKey: KEY, baseUrl: BASE, fetch: fetchFake });
  expect(["updated", "partial"]).toContain(r.state);
  requests.length = 0;
}

const lastShipment = async (orderId: string) => {
  const [row] = await env.handle.db.select().from(shipments).where(eq(shipments.orderId, orderId)).orderBy(desc(shipments.generation)).limit(1);
  return row!;
};

/** Умова поставки й платник в усіх місцях, де їх бачать Nova Post, митниця, власник і фінанси. */
async function everywhere(orderId: string) {
  const row = await lastShipment(orderId);
  const snapshot = row.requestSnapshot as { customs: { incoterm: string; dutiesPayer?: string | null }; customsPayer?: { reason: string; payer: string } };
  const facts = await loadOrderFinanceFacts(env.handle.db, orderId);
  const body = sentBodies().at(-1)!;
  return {
    body: [body.invoice!.incoterm, body.invoice!.payerFeesCustoms],
    snapshot: [snapshot.customs.incoterm, snapshot.customs.dutiesPayer, snapshot.customsPayer?.payer, snapshot.customsPayer?.reason],
    invoice: (await loadOrderInvoice(ctx(), orderId)).incoterm,
    finance: facts!.shipments.find((s) => s.id === row.id)!.incoterm,
  };
}

beforeAll(async () => {
  env = await createTestEnv();
  const db = env.handle.db;
  const adapter = new NovaPostAdapter({
    client: new NovaPostClient({ apiKey: KEY, baseUrl: BASE, fetch: fetchFake }),
    settings: () => getSettings(db),
    allowShipmentCreation: true,
  });
  const carriers = createCarrierRegistry([adapter], NOVA_POST_CODE);
  ctx = () => ({ ...env.ctx(OWNER), mode: "production", carriers });

  // Налаштування власника (вигадані): організація, відділення з довідника, договір, DDP, IOSS немає.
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
  await save("customs", { ...values.customs, incoterm: "DDP" });
  // Nova Post приймає HS-коди 8–10 цифр (демо-коди — 6).
  await db.update(productVariants).set({ hsCode: "6109100010" });
  // Вигадані курси НБУ: 1 EUR = 48 грн, 1 GBP = 56 грн.
  const today = todayKyiv(new Date());
  await db.insert(fxRates).values([
    { source: "nbu", currency: "EUR", effectiveDate: today, rate: "48", units: 1, ratePerUnit: "48" },
    { source: "nbu", currency: "GBP", effectiveDate: today, rate: "56", units: 1, ratePerUnit: "56" },
    { source: "nbu", currency: "CAD", effectiveDate: today, rate: "30", units: 1, ratePerUnit: "30" },
  ]);
});
afterAll(() => env?.close());
beforeEach(() => {
  creation = "created";
  requests.length = 0;
});

describe("who pays customs: directory → waybill, snapshot, finance, invoice, preflight", () => {
  it("GB, the directory allows the sender: POST /shipments has DDP and payerFeesCustoms Sender", async () => {
    await readDirectory({ GB: { active: true, max: 5000 } });
    const id = await ready("#1003", null);
    const p = await preflightWaybill(ctx(), id);
    expect(p?.summary?.customs).toMatchObject({
      incoterm: "DDP",
      payer: { who: "Sender", reason: "sender_allowed", limit: { amount: "5000.00", currency: "GBP" }, sent: true },
    });
    expect(p).toMatchObject({ ready: true, notices: [] });
    expect(requests).toEqual([]); // перевірка нічого не запитує в Nova Post

    expect((await createWaybill(ctx(), id)).kind).toBe("created");
    // Створення теж не звертається до довідника — лише одна POST.
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual(["POST /shipments"]);
    expect(await everywhere(id)).toEqual({
      body: ["DDP", "Sender"],
      snapshot: ["DDP", "Sender", "Sender", "sender_allowed"],
      invoice: "DDP",
      finance: "DDP",
    });
  });

  it("GB, the directory does not allow it: DAP + Recipient in the request, the snapshot, finance and on the invoice", async () => {
    await readDirectory({ GB: { active: false } });
    const id = await ready("#1001");
    // Перевірка показує це ДО створення — попередженням, а не блокуванням.
    const p = await preflightWaybill(ctx(), id);
    expect(p?.summary?.customs).toMatchObject({ incoterm: "DAP", payer: { who: "Recipient", reason: "sender_not_allowed", limit: null, sent: true } });
    expect(p).toMatchObject({ ready: true, notices: ["dutiesByRecipient"] });

    expect((await createWaybill(ctx(), id)).kind).toBe("created");
    expect(await everywhere(id)).toEqual({
      body: ["DAP", "Recipient"],
      snapshot: ["DAP", "Recipient", "Recipient", "sender_not_allowed"],
      invoice: "DAP",
      finance: "DAP",
    });
    // Налаштування власника не змінилося.
    expect((await getSettings(env.handle.db)).customs.incoterm).toBe("DDP");
  });

  it("the value above the limit (converted by the exchange rate) → DAP + Recipient; within the limit → DDP + Sender", async () => {
    const id = await ready("#1007");
    // Знижка 50 %: в інвойсі — ціна угоди, а оголошена вартість посилки — без знижки. З межею порівнюється більша.
    await env.handle.db.update(orderLineItems).set({ discountedUnitPrice: sql`round(${orderLineItems.unitPrice} / 2, 2)` }).where(eq(orderLineItems.orderId, id));
    const { declaredValue: declared, customs } = (await preflightWaybill(ctx(), id))!.summary!;
    expect([declared.currency, Number(customs!.total.amount) * 2]).toEqual(["EUR", Number(declared.amount)]);
    const pounds = (Number(declared.amount) * 48) / 56;
    // Межа — на фунт нижча за оголошену вартість (і вища за вартість в інвойсі).
    await readDirectory({ GB: { active: true, max: Math.floor(pounds) - 1 } });
    expect((await preflightWaybill(ctx(), id))?.summary?.customs).toMatchObject({ incoterm: "DAP", payer: { who: "Recipient", reason: "over_limit" } });
    expect((await createWaybill(ctx(), id)).kind).toBe("created");
    expect(await everywhere(id)).toMatchObject({ body: ["DAP", "Recipient"], invoice: "DAP", finance: "DAP" });

    // Переоформлення бере чинну відповідь довідника; попередня накладна лишається зі своїм знімком.
    const first = await lastShipment(id);
    await readDirectory({ GB: { active: true, max: Math.ceil(pounds) + 1 } });
    expect((await reissueWaybill(ctx(), first.id)).kind).toBe("reissued");
    expect(await everywhere(id)).toEqual({
      body: ["DDP", "Sender"],
      snapshot: ["DDP", "Sender", "Sender", "sender_allowed"],
      invoice: "DDP",
      finance: "DDP",
    });
    const [old] = await env.handle.db.select().from(shipments).where(eq(shipments.id, first.id));
    expect(old).toMatchObject({ status: "cancelled", requestSnapshot: { customs: { incoterm: "DAP", dutiesPayer: "Recipient" } } });
  });

  it("a country the directory does not know: the owner's DDP without the payer field, and a clear notice", async () => {
    await readDirectory({ GB: { active: true, max: 5000 }, CA: "invalid_country" });
    const id = await ready("#1011", null); // Канада
    const p = await preflightWaybill(ctx(), id);
    expect(p?.summary?.customs).toMatchObject({ incoterm: "DDP", payer: { who: "Sender", reason: "not_confirmed", limit: null, sent: false } });
    expect(p).toMatchObject({ ready: true, notices: ["dutiesPayerNotSent"] });
    expect((await createWaybill(ctx(), id)).kind).toBe("created");
    expect(sentBodies()[0]!.invoice).not.toHaveProperty("payerFeesCustoms");
    expect(await everywhere(id)).toEqual({
      body: ["DDP", undefined],
      snapshot: ["DDP", null, "Sender", "not_confirmed"],
      invoice: "DDP",
      finance: "DDP",
    });

    // Довідник підтвердив країну → поле надсилається.
    await cancelWaybill(ctx(), (await lastShipment(id)).id);
    await readDirectory({ CA: { active: true, max: 5000 } });
    await validateOrderById(ctx(), id);
    requests.length = 0;
    expect((await createWaybill(ctx(), id)).kind).toBe("created");
    expect(await everywhere(id)).toMatchObject({ body: ["DDP", "Sender"], snapshot: ["DDP", "Sender", "Sender", "sender_allowed"] });
  });

  it("a repeat after a refused attempt uses the current answer; a lost reply is matched without changing the terms", async () => {
    await readDirectory({ GB: { active: true, max: 5000 } });
    const id = await ready("#1012");
    creation = "busy"; // 429: накладну точно не створено — запис лишається для повтору
    expect((await createWaybill(ctx(), id)).kind).toBe("not_created");
    const failed = await lastShipment(id);
    expect(failed).toMatchObject({ status: "failed", requestSnapshot: { customs: { incoterm: "DDP", dutiesPayer: "Sender" } } });

    await readDirectory({ GB: { active: false } });
    creation = "lost"; // створено в Nova Post, але відповідь загубилася
    expect((await createWaybill(ctx(), id)).kind).toBe("recovered");
    const row = await lastShipment(id);
    expect(row.id).toBe(failed.id); // той самий запис і той самий номер для звірки
    expect(row.status).toBe("created");
    // Звірка прив'язує номер накладної, а умови лишаються ті, з якими запит пішов.
    expect(await everywhere(id)).toEqual({
      body: ["DAP", "Recipient"],
      snapshot: ["DAP", "Recipient", "Recipient", "sender_not_allowed"],
      invoice: "DAP",
      finance: "DAP",
    });
  });

  it("the owner's DAP stays DAP even where Nova Post would let the sender pay", async () => {
    await readDirectory({ GB: { active: true, max: 5000 } });
    const { values, versions } = await loadSettings(env.handle.db);
    await updateSetting(env.handle.db, OWNER, "customs", { ...values.customs, incoterm: "DAP" }, versions.customs);
    try {
      const id = await ready("#1002");
      const p = await preflightWaybill(ctx(), id);
      expect(p?.summary?.customs).toMatchObject({ incoterm: "DAP", payer: { who: "Recipient", reason: "dap_configured", sent: true } });
      expect(p?.notices).toEqual([]);
      expect((await createWaybill(ctx(), id)).kind).toBe("created");
      expect(await everywhere(id)).toMatchObject({ body: ["DAP", "Recipient"], invoice: "DAP" });
    } finally {
      const now = await loadSettings(env.handle.db);
      await updateSetting(env.handle.db, OWNER, "customs", { ...now.values.customs, incoterm: "DDP" }, now.versions.customs);
    }
  });

  it("other carriers keep the settings: the test carrier's snapshot has no decision even if the directory refuses", async () => {
    await readDirectory({ AE: { active: false } });
    const id = await env.orderId("#1009"); // ОАЕ, демо-режим із тестовим перевізником
    await validateOrderById(env.ctx(), id);
    const p = await preflightWaybill(env.ctx(), id);
    expect(p).toMatchObject({ ready: true, notices: [], summary: { customs: { incoterm: "DDP", payer: null } } });
    expect((await createWaybill(env.ctx(), id)).kind).toBe("created");
    const row = await lastShipment(id);
    const snapshot = row.requestSnapshot as Record<string, unknown> & { customs: Record<string, unknown> };
    expect(snapshot.customs.incoterm).toBe("DDP");
    expect(snapshot.customs).not.toHaveProperty("dutiesPayer");
    expect(snapshot).not.toHaveProperty("customsPayer");
    expect(await findActiveShipment(env.handle.db, id)).not.toBeNull();
    expect(requests).toEqual([]);
  });
});

describe("notice: no contract number → Nova Post switches the delivery payment to cash", () => {
  const setNovaPost = async (over: Record<string, unknown>) => {
    const { values, versions } = await loadSettings(env.handle.db);
    expect((await updateSetting(env.handle.db, OWNER, "novaPost", { ...values.novaPost, ...over }, versions.novaPost)).ok).toBe(true);
  };

  it("only for the sender as payer; it does not block and never shows the number", async () => {
    await readDirectory({ GB: { active: true, max: 5000 } });
    const orderId = await env.orderId("#1002");
    const active = await findActiveShipment(env.handle.db, orderId);
    if (active) await cancelWaybill(ctx(), active.id);
    await validateOrderById(ctx(), orderId);
    const filled = await preflightWaybill(ctx(), orderId);
    expect(filled?.notices).toEqual([]);
    expect(JSON.stringify(filled)).not.toContain("TEST-0001");

    // Доставку платить одержувач — договір відправника не потрібен.
    await setNovaPost({ payerContractNumber: "", payerType: "Recipient" });
    expect((await preflightWaybill(ctx(), orderId))?.notices).toEqual([]);
    await setNovaPost({ payerType: "Sender" });
    expect(await preflightWaybill(ctx(), orderId)).toMatchObject({ ready: true, notices: ["contractMissing"] });
    // Попередження не заважає створенню.
    expect((await createWaybill(ctx(), orderId)).kind).toBe("created");
    expect(sentBodies().at(-1)).not.toHaveProperty("payerContractNumber");
    // Демо (тестовий перевізник): договору з Nova Post немає — і попередження немає.
    expect((await preflightWaybill(env.ctx(), await env.orderId("#1005")))?.notices).toEqual([]);
  });
});
