/**
 * Рядок адреси покупця → накладна Nova Post, наскрізь (база PGlite, вигадані дані). Перевірка замовлення, «Перевірка перед
 * створенням накладної» і тіло запиту користуються одним розділенням вулиці й номера, тому більше не суперечать одне одному.
 * Створення накладних вимкнено, мережі немає: будь-який запит — помилка тесту.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { issues, orderChanges, orders, productVariants } from "~/db/schema";
import { createCarrierRegistry } from "~/integrations/carriers";
import { NovaPostAdapter, NOVA_POST_CODE } from "~/integrations/carriers/nova-post/adapter.server";
import { NovaPostClient } from "~/integrations/carriers/nova-post/client.server";
import { buildCreateShipmentBody } from "~/integrations/carriers/nova-post/mapping";
import { SOURCE_SCANNERS } from "~/modules/messenger/notifications/sources.server";
import { loadLineItems, loadOrderRow } from "~/modules/orders/repository.server";
import { updateOrderData, validateOrderById } from "~/modules/orders/workflow.server";
import { getSettings, loadSettings, updateSetting } from "~/modules/settings/settings.server";
import { preflightWaybill } from "~/modules/shipments/preflight.server";
import { dryRunShipmentRequest } from "~/modules/shipments/waybill.server";
import type { ServiceContext } from "~/server/types";
import { OWNER, createTestEnv, type TestEnv } from "../helpers";
import { giveRealWaybillData } from "../helpers/real-waybill-data";

const LONDON = { shipAddress1: "12 High Street", shipAddress2: null, shipCity: "London", shipProvince: null, shipPostalCode: "SW1A 1AA", shipCountryCode: "GB", shipPhone: "+447400123456" };
const BERLIN = { shipAddress1: "Hauptstr. 12", shipAddress2: null, shipCity: "Berlin", shipProvince: null, shipPostalCode: "10115", shipCountryCode: "DE", shipPhone: "+4915123456789" };

let env: TestEnv;
let ctx: () => ServiceContext;

beforeAll(async () => {
  env = await createTestEnv();
  const db = env.handle.db;
  const adapter = new NovaPostAdapter({
    client: new NovaPostClient({
      apiKey: "test-key-1234567890abcdef",
      baseUrl: "https://api.example.invalid/v.1.0",
      fetch: () => Promise.reject(new Error("no network request is allowed in this test")),
    }),
    settings: () => getSettings(db),
    allowShipmentCreation: false,
  });
  ctx = () => ({ ...env.ctx(OWNER), mode: "production", carriers: createCarrierRegistry([adapter], NOVA_POST_CODE) });
  const { values, versions } = await loadSettings(db);
  const customs = { ...values.customs, recipientRegistrationAddress: "shipping", recipientRegistrationAddressConfirmed: true };
  expect((await updateSetting(db, OWNER, "customs", customs, versions.customs)).ok).toBe(true);
  // Відправник без відділення: посилку забирають за адресою, її рядок розділяється так само.
  const shipper = { ...values.shipper, carrierBranch: "", senderDivision: null, address1: "вул. Тестова, 5, оф. 3", address2: "" };
  expect((await updateSetting(db, OWNER, "shipper", shipper, versions.shipper)).ok).toBe(true);
  // Nova Post приймає HS-коди 8–10 цифр (демо-коди — 6).
  await db.update(productVariants).set({ hsCode: "6109100010" });
});
afterAll(() => env?.close());

/** Замовлення з цією адресою після перевірки даних: статус, відкриті зауваження до адреси, текст рядка в базі. */
async function check(id: string, address?: Partial<typeof orders.$inferInsert>) {
  const db = env.handle.db;
  if (address) await db.update(orders).set(address).where(eq(orders.id, id));
  await validateOrderById(ctx(), id);
  const [row] = await db.select({ status: orders.status, address1: orders.shipAddress1 }).from(orders).where(eq(orders.id, id));
  const open = await db.select({ code: issues.code, severity: issues.severity }).from(issues).where(and(eq(issues.orderId, id), eq(issues.status, "open")));
  return { ...row!, issues: open.filter((i) => i.code.startsWith("ADDRESS_")) };
}

/** Те, що отримав би перевізник (без надсилання): адреса відправника, адреса доставки й адреса реєстрації одержувача. */
async function sentAddress(id: string) {
  const db = env.handle.db;
  const [order, items, settings] = [await loadOrderRow(db, id), await loadLineItems(db, id), await getSettings(db)];
  const request = await dryRunShipmentRequest(db, order, items, settings, new Date(), { carrierCode: NOVA_POST_CODE });
  const { sender, recipient } = buildCreateShipmentBody(request, settings.novaPost);
  return { sender: sender.addressParts, parts: recipient.addressParts, registration: recipient.registrationAddressRecipient };
}

const carrierRules = async (id: string) => {
  const p = (await preflightWaybill(ctx(), id))!;
  return { ok: p.checks.find((c) => c.key === "carrierRules")!.ok, problems: p.carrierProblems };
};

describe("address line 1 with a flat → a Nova Post waybill", () => {
  it("GB «Flat 3, 12 High Street»: no warnings, house 12, the flat reaches the carrier with line 2", async () => {
    const id = await env.orderId("#1003");
    expect(await check(id, { ...LONDON, shipAddress1: "Flat 3, 12 High Street", shipAddress2: "Ring twice" })).toEqual({
      status: "awaiting_review",
      address1: "Flat 3, 12 High Street",
      issues: [],
    });
    await giveRealWaybillData(env, id);
    expect(await carrierRules(id)).toEqual({ ok: true, problems: [] });
    expect((await sentAddress(id)).parts).toEqual({ city: "London", street: "High Street", building: "12", postCode: "SW1A 1AA", note: "Flat 3, Ring twice" });
  });

  it("DE «Hauptstr. 12, Whg 3»: house 12, not 3 — also in the registered address", async () => {
    const id = await env.orderId("#1003");
    expect((await check(id, { ...BERLIN, shipAddress1: "Hauptstr. 12, Whg 3" })).issues).toEqual([]);
    expect(await carrierRules(id)).toEqual({ ok: true, problems: [] });
    expect(await sentAddress(id)).toMatchObject({
      sender: { street: "вул. Тестова", building: "5", note: "оф. 3" },
      parts: { city: "Berlin", street: "Hauptstr.", building: "12", postCode: "10115", note: "Whg 3" },
      registration: { city: "Berlin", street: "Hauptstr.", zipCode: "10115", building: "12", apartment: "Whg 3" },
    });
  });

  it("the same words mean different things in different countries: «12 A 3» is a flat only in Finland", async () => {
    const id = await env.orderId("#1003");
    const finland = { ...LONDON, shipAddress1: "Mannerheimintie 12 A 3", shipCity: "Helsinki", shipPostalCode: "00100", shipCountryCode: "FI", shipPhone: "+358412345678" };
    expect((await check(id, finland)).issues).toEqual([]);
    expect((await sentAddress(id)).parts).toMatchObject({ street: "Mannerheimintie", building: "12", note: "A 3" });
    expect((await check(id, { ...BERLIN, shipAddress1: "Hauptstr. 12 A 3" })).issues).toEqual([{ code: "ADDRESS_BUILDING_UNCLEAR", severity: "warning" }]);
  });
});

describe("the house number is unclear", () => {
  it("street and house number written in two lines are read together; line 2 is not repeated in the note", async () => {
    const id = await env.orderId("#1003");
    expect(await check(id, { ...LONDON, shipAddress1: "12", shipAddress2: "High Street" })).toMatchObject({ status: "awaiting_review", issues: [] });
    await giveRealWaybillData(env, id);
    expect(await carrierRules(id)).toEqual({ ok: true, problems: [] });
    expect((await sentAddress(id)).parts).toEqual({ city: "London", street: "High Street", building: "12", postCode: "SW1A 1AA" });
    expect(await check(id, { ...BERLIN, shipAddress1: "Hauptstraße", shipAddress2: "12" })).toMatchObject({ issues: [] });
    expect(await sentAddress(id)).toMatchObject({ parts: { street: "Hauptstraße", building: "12" }, registration: { street: "Hauptstraße", building: "12" } });
  });

  it("only a warning: the status stays, no Telegram alert, the address is not rewritten; it closes itself after a correction", async () => {
    const db = env.handle.db;
    const id = await env.orderId("#1003");
    const started = new Date(Date.now() - 1000);
    expect(await check(id, LONDON)).toMatchObject({ status: "awaiting_review", issues: [] });
    expect(await check(id, { shipAddress1: "3 Oak House, 12 High Street" })).toEqual({
      status: "awaiting_review",
      address1: "3 Oak House, 12 High Street",
      issues: [{ code: "ADDRESS_BUILDING_UNCLEAR", severity: "warning" }],
    });
    const alerts = await SOURCE_SCANNERS.issues(db, { from: started, now: new Date(Date.now() + 1000), limit: 100 });
    expect(alerts.events.filter((e) => e.payload.orderNumber === "#1003")).toEqual([]);

    // Перевірка перед накладною каже те саме — раніше перевірка замовлення мовчала.
    const refused = await carrierRules(id);
    expect(refused.ok).toBe(false);
    expect(refused.problems.map((p) => p.field)).toEqual(["shipping.address1"]);
    expect(refused.problems[0]!.message).toContain("recipient.addressParts.building:");

    const [{ version }] = (await db.select({ version: orders.version }).from(orders).where(eq(orders.id, id))) as [{ version: number }];
    const fixed = await updateOrderData(ctx(), id, { expectedVersion: version, shipping: { address1: "12 High Street", address2: "3 Oak House" } });
    expect(fixed.changedFields).toEqual(["shipping.address1", "shipping.address2"]);
    expect(await check(id)).toEqual({ status: "awaiting_review", address1: "12 High Street", issues: [] });
    expect(await carrierRules(id)).toEqual({ ok: true, problems: [] });
    expect((await sentAddress(id)).parts).toMatchObject({ street: "High Street", building: "12", note: "3 Oak House" });
    // Рядок адреси змінювала лише людина.
    const history = await db.select({ field: orderChanges.field, source: orderChanges.source }).from(orderChanges).where(eq(orderChanges.orderId, id));
    expect(history.filter((h) => h.field === "shipping.address1")).toEqual([{ field: "shipping.address1", source: "manual" }]);
  });
});
