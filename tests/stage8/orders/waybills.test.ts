/**
 * Етап 8 (S8-2A): накладні в боті (docs/stage8-design.md §5.3, §5.4, §8.2) — через справжнє ядро й симулятор (PGlite;
 * PostgreSQL — з TEST_DATABASE_URL), тестовий перевізник демо (sandbox):
 * - одна накладна: сухий прогін → підтвердження → фоном validateOrderById (paid) + createWaybill → людський результат;
 *   накладна вже є → тверда причина без кнопки; ДВА НОВІ підтвердження → created + already_exists (одна накладна);
 *   подвійне натискання → одне виконання; імітація відмови перевізника → текст без тексту перевізника;
 *   перевізник без створення (як Nova Post без NOVA_POST_SHIPMENTS_ENABLED) → пояснення власнику / працівнику;
 * - масово: перегляд → одне підтвердження → черга (ціль журналу bulk_operation) → «насос» демо → завершено;
 * - переоформлення й скасування (власник); працівник без waybills.manage — ні кнопок, ні підтвердження (сервер);
 * - робочий режим: працівник без waybills.create не створить накладну підробленою кнопкою.
 */
import { and, desc, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bulkOperations, messengerConfirmations, messengerJournal, orders, shipments } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { createCarrierRegistry, NovaGlobalAdapter, NOVA_GLOBAL_CODE } from "~/integrations/carriers";
import { processInbound } from "~/modules/messenger/core.server";
import { pumpMessenger } from "~/modules/messenger/pump.server";
import { validateOrderById } from "~/modules/orders/workflow.server";
import { getSetting, updateSetting } from "~/modules/settings/settings.server";
import { createTestEnv, OWNER, type TestEnv } from "../../helpers";
import {
  DEMO_OWNER,
  DEMO_STAFF,
  RecordingTransport,
  SHOP_STAFF,
  STAFF_SUB,
  addStaff,
  envelope,
  ev,
  joined,
  linkChat,
  makeDeps,
  setPolicy,
} from "../core/helpers";
import { buttonTexts, buttonsOf, expectNoPii, harness, plain, type BotChat, type OrdersHarness, type SimOut } from "./helpers";

const ACTIVE = ["creating", "created", "unknown"] as const;

describe("bot waybills", () => {
  let env: TestEnv;
  let h: OrdersHarness;
  let owner: BotChat;
  let staff: BotChat;

  const activeShipments = async (number: string) =>
    env.handle.db
      .select()
      .from(shipments)
      .where(and(eq(shipments.orderId, await env.orderId(number)), inArray(shipments.status, [...ACTIVE])));
  const orderStatus = async (number: string) => (await env.handle.db.select().from(orders).where(eq(orders.orderNumber, number)))[0]!.status;
  const confirmationRow = async (id: string) => (await env.handle.db.select().from(messengerConfirmations).where(eq(messengerConfirmations.id, id)))[0]!;
  const yesOf = (m: SimOut) => {
    const data = m.buttons.flat().find((b) => b.callback?.startsWith("cf:y:"))?.callback;
    expect(data, plain(m.html)).toBeDefined();
    return data!.split(":")[2]!;
  };
  /** w:new → повідомлення підтвердження (останнє). */
  const previewCreate = async (chat: BotChat, number: string) => {
    await chat.tap(`w:new:${await env.orderId(number)}`, null);
    return chat.last();
  };

  beforeAll(async () => {
    env = await createTestEnv();
    h = harness(env);
    owner = await h.link(DEMO_OWNER, "sim-wb-owner");
    staff = await h.link(DEMO_STAFF, "sim-wb-staff");
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(async () => {
    h.time.advance(61_000);
    await setPolicy(env, { personalData: "on_request" });
  });

  it("one waybill for a PAID order: dry run → confirmation → (background) check + createWaybill → «created» with Label / Invoice / Card", async () => {
    const confirm = await previewCreate(owner, "#1001");
    const text = plain(confirm.html);
    expect(text).toContain("🚚 Накладна для #1001");
    expect(text).toContain("Спершу буде виконано перевірку даних");
    expect(text).toContain("Тестовий перевізник (демо)");
    expect(await activeShipments("#1001")).toHaveLength(0);
    const cid = yesOf(confirm);
    expect(await confirmationRow(cid)).toMatchObject({ action: "waybill.create", status: "pending", payload: { orderId: await env.orderId("#1001") } });

    const r = await owner.tap(`cf:y:${cid}`, confirm.messageId);
    expect(r.outcome).toBe("confirmed");
    const result = await owner.message(confirm.messageId);
    const [created] = await activeShipments("#1001");
    expect(created).toMatchObject({ status: "created" });
    expect(plain(result.html)).toContain(`✅ Накладну створено: ${created!.waybillNumber}.`);
    expect(buttonTexts(result)).toEqual(["🏷 Етикетка", "🧾 Інвойс", "📦 Картка замовлення"]);
    expect(await orderStatus("#1001")).toBe("waybill_created");
    expect(await confirmationRow(cid)).toMatchObject({ status: "done", resultCode: "created" });
    const [job] = await env.handle.db
      .select()
      .from(messengerJournal)
      .where(and(eq(messengerJournal.kind, "job"), eq(messengerJournal.action, "waybill.create")))
      .orderBy(desc(messengerJournal.id));
    expect(job).toMatchObject({ outcome: "ok", targetType: "shipment", targetId: created!.id, actorId: "demo-owner" });
  });

  it("the waybill already exists → hard reason without a confirm button (documents / tracking instead)", async () => {
    const before = await env.handle.db.select().from(messengerConfirmations);
    await owner.tap(`w:new:${await env.orderId("#1001")}`, null);
    const m = await owner.latest();
    expect(plain(m.html)).toContain("Накладна вже є");
    expect(buttonTexts(m)).toEqual(expect.arrayContaining(["📄 Документи", "📡 Відстеження"]));
    expect(buttonsOf(m).some(([, d]) => d.startsWith("cf:"))).toBe(false);
    expect(await env.handle.db.select().from(messengerConfirmations)).toHaveLength(before.length);
  });

  it("two NEW confirmations for the same order: the first creates, the second answers «already exists» — one active waybill", async () => {
    await validateOrderById(env.ctx(SYSTEM_ACTOR), await env.orderId("#1009"), "manual");
    const a = await previewCreate(owner, "#1009");
    const b = await previewCreate(owner, "#1009");
    const [ida, idb] = [yesOf(a), yesOf(b)];
    expect(ida).not.toBe(idb);
    await owner.tap(`cf:y:${ida}`, a.messageId);
    await owner.tap(`cf:y:${idb}`, b.messageId);
    const rows = await activeShipments("#1009");
    expect(rows).toHaveLength(1);
    expect(plain((await owner.message(a.messageId)).html)).toContain("✅ Накладну створено");
    expect(plain((await owner.message(b.messageId)).html)).toContain(`Накладна вже існує (${rows[0]!.waybillNumber})`);
    expect(await confirmationRow(idb)).toMatchObject({ status: "done", resultCode: "already_exists" });
  });

  it("double click on «Confirm» (same confirmation, repeated update): executed once", async () => {
    const confirm = await previewCreate(owner, "#1011");
    const cid = yesOf(confirm);
    await owner.tap(`cf:y:${cid}`, confirm.messageId);
    const again = await owner.tap(`cf:y:${cid}`, confirm.messageId);
    expect(again.outcome).toBe("ignored");
    expect(await activeShipments("#1011")).toHaveLength(1);
    const runs = await env.handle.db.select().from(messengerJournal).where(and(eq(messengerJournal.kind, "job"), eq(messengerJournal.targetId, (await activeShipments("#1011"))[0]!.id)));
    expect(runs).toHaveLength(1);
  });

  it("carrier rejects (testCarrier.simulation=reject) → human text without the carrier's message; result_code «rejected»", async () => {
    const sim = await getSetting(env.handle.db, "testCarrier");
    await updateSetting(env.handle.db, OWNER, "testCarrier", { ...sim, simulation: "reject" });
    try {
      const confirm = await previewCreate(owner, "#1007");
      const cid = yesOf(confirm);
      const r = await owner.tap(`cf:y:${cid}`, confirm.messageId);
      expect(r.outcome).toBe("confirmed");
      const text = plain((await owner.message(confirm.messageId)).html);
      expect(text).toContain("Перевізник відхилив дані замовлення");
      expect(text).not.toContain("simulated");
      expect(await confirmationRow(cid)).toMatchObject({ status: "failed", resultCode: "rejected" });
      expect(await activeShipments("#1007")).toHaveLength(0);
      expect(await orderStatus("#1007")).toBe("needs_correction");
      // Відкрита відмова перевізника: новий сухий прогін — тверда причина (виправити дані), без кнопки підтвердження.
      await owner.tap(`w:new:${await env.orderId("#1007")}`, null);
      const again = await owner.latest();
      expect(plain(again.html)).toContain("Перевізник уже відхилив дані цього замовлення");
      expect(buttonTexts(again)).toContain("✏️ Редагувати");
      expect(buttonsOf(again).some(([, d]) => d.startsWith("cf:"))).toBe(false);
    } finally {
      await updateSetting(env.handle.db, OWNER, "testCarrier", sim);
    }
  });

  it("order data blocks the waybill (#1004 without postal code): explanation with «Check» / «Edit», no confirmation", async () => {
    await owner.tap(`w:new:${await env.orderId("#1004")}`, null);
    const m = await owner.latest();
    expect(plain(m.html)).toContain("Проблеми з даними замовлення");
    expect(buttonTexts(m)).toEqual(expect.arrayContaining(["✅ Перевірити", "✏️ Редагувати"]));
    expect(buttonsOf(m).some(([, d]) => d.startsWith("cf:"))).toBe(false);
  });

  it("carrier without waybill creation (Nova Global stub — like Nova Post without NOVA_POST_SHIPMENTS_ENABLED): owner gets how to enable it, staff — ask the owner", async () => {
    const stub = harness(env, { carriers: createCarrierRegistry([new NovaGlobalAdapter(), ...env.ctx().carriers.list()], NOVA_GLOBAL_CODE), time: h.time });
    const o = stub.chat(owner.address);
    const s = stub.chat(staff.address);
    await o.tap(`w:new:${await env.orderId("#1003")}`, null);
    let m = await o.latest();
    expect(plain(m.html)).toContain("NOVA_POST_SHIPMENTS_ENABLED=true");
    expect(buttonsOf(m).some(([, d]) => d.startsWith("cf:"))).toBe(false);
    await s.tap(`w:new:${await env.orderId("#1003")}`, null);
    m = await s.latest();
    expect(plain(m.html)).toContain("Зверніться до власника");
    expect(plain(m.html)).not.toContain("NOVA_POST_SHIPMENTS_ENABLED");

    // Підтвердження, створене, поки перевізник умів створювати, виконується вже без цієї можливості → сервіс відмовляє.
    const confirm = await previewCreate(owner, "#1003");
    const cid = yesOf(confirm);
    await o.tap(`cf:y:${cid}`, confirm.messageId);
    expect(plain((await o.message(confirm.messageId)).html)).toContain("NOVA_POST_SHIPMENTS_ENABLED=true");
    expect(await confirmationRow(cid)).toMatchObject({ status: "failed", resultCode: "blocked.carrier_not_configured" });
    expect(await activeShipments("#1003")).toHaveLength(0);
  });

  it("bulk: preview (ready numbers, blocked by reason) → one confirmation → queued (journal target bulk_operation) → demo pump → completed", async () => {
    const sys = env.ctx(SYSTEM_ACTOR);
    for (const n of ["#1012", "#1006", "#1002"]) await validateOrderById(sys, await env.orderId(n), "manual");
    // Готові — «Очікує перевірки» без накладної: #1012, #1002 і #1003 (перевірене дією waybill.create попереднього тесту,
    // накладну тоді заблокував перевізник без створення); #1006 після перевірки — «Потребує виправлення».
    await owner.command("waybills");
    await owner.press("Створити всі доступні");
    const confirm = await owner.last();
    const text = plain(confirm.html);
    expect(text).toMatch(/Створити накладні для 3 замовлень\?/);
    expect(text).toContain("#1012, #1003, #1002");
    expect(text).not.toContain("#1006");
    expect(text).toMatch(/Не ввійдуть: \d+/);
    expectNoPii(text, "bulk preview");
    const cid = yesOf(confirm);
    const payload = (await confirmationRow(cid)).payload as { operationId: string; idsSha256: string; version: number };
    expect(payload).toMatchObject({ version: 1 });
    expect(payload.idsSha256).toMatch(/^[0-9a-f]{64}$/);

    await owner.tap(`cf:y:${cid}`, confirm.messageId);
    const queued = await owner.message(confirm.messageId);
    expect(plain(queued.html)).toContain("✅ Поставлено в чергу: 3 замовлення.");
    expect(buttonsOf(queued)).toEqual(expect.arrayContaining([["📊 Стан операції", `w:bulk:${payload.operationId}`]]));
    const [op] = await env.handle.db.select().from(bulkOperations).where(eq(bulkOperations.id, payload.operationId));
    expect(op).toMatchObject({ status: "queued", kind: "waybills.create", actorId: "demo-owner" });
    const [jr] = await env.handle.db
      .select()
      .from(messengerJournal)
      .where(and(eq(messengerJournal.action, "bulk.waybills"), eq(messengerJournal.targetId, payload.operationId)));
    expect(jr).toMatchObject({ outcome: "ok", targetType: "bulk_operation" });

    // Насос демо (кроки всіх пакетів; крок S8-2A — orders.bulk_waybills) обробляє операцію тим самим кодом, що завдання.
    const pumped = await pumpMessenger(h.deps, { maxSteps: 10 });
    expect(pumped.done).toBeGreaterThanOrEqual(3);
    const [finished] = await env.handle.db.select().from(bulkOperations).where(eq(bulkOperations.id, payload.operationId));
    expect(finished!.status).toBe("completed");
    await owner.tap(`w:bulk:${payload.operationId}`, queued.messageId);
    const status = plain((await owner.message(queued.messageId)).html);
    expect(status).toContain("Стан: Завершено");
    expect(status).toContain("Виконано: 3");
    expect(await activeShipments("#1002")).toHaveLength(1);
    expect(await activeShipments("#1012")).toHaveLength(1);
    // Підтвердження вже використано: та сама кнопка більше нічого не запускає.
    expect((await owner.tap(`cf:y:${cid}`, confirm.messageId)).outcome).toBe("ignored");
  });

  it("bulk with nothing ready: explanation (check paid orders first) + «Without waybill», no confirmation", async () => {
    const before = (await env.handle.db.select().from(messengerConfirmations)).length;
    await owner.command("waybills");
    await owner.press("Створити всі доступні");
    const m = await owner.latest();
    expect(plain(m.html)).toContain("Немає замовлень, готових до накладної");
    expect(plain(m.html)).toContain("Оплачені замовлення спершу перевірте");
    expect(buttonsOf(m)).toEqual(expect.arrayContaining([["⏳ Без накладної", "o:wait"]]));
    expect((await env.handle.db.select().from(messengerConfirmations)).length).toBe(before);
  });

  it("bulk status without an id shows the latest confirmed operation", async () => {
    await owner.tap("w:bulk", null);
    const text = plain((await owner.latest()).html);
    expect(text).toContain("📊 Масова операція");
    expect(text).toContain("Вид: Масове створення накладних");
  });

  it("re-issue (owner): warning → confirm → old waybill cancelled, a new one created", async () => {
    const [old] = await activeShipments("#1001");
    await owner.tap(`w:rei:${old!.id}`, null);
    const confirm = await owner.last();
    expect(plain(confirm.html)).toContain("Переоформити накладну");
    expect(plain(confirm.html)).toContain("буде СКАСОВАНО");
    const cid = yesOf(confirm);
    await owner.tap(`cf:y:${cid}`, confirm.messageId);
    const [fresh] = await activeShipments("#1001");
    expect(fresh!.id).not.toBe(old!.id);
    expect(plain((await owner.message(confirm.messageId)).html)).toContain(`✅ Накладну переоформлено: нова ${fresh!.waybillNumber}.`);
    const [cancelled] = await env.handle.db.select().from(shipments).where(eq(shipments.id, old!.id));
    expect(cancelled!.status).toBe("cancelled");
    expect(await confirmationRow(cid)).toMatchObject({ status: "done", resultCode: "reissued" });
  });

  it("cancel (owner): warning → confirm → cancelled, the order returns to «Awaiting review»; a second cancel is refused", async () => {
    const [active] = await activeShipments("#1009");
    await owner.tap(`w:cnl:${active!.id}`, null);
    const confirm = await owner.last();
    expect(plain(confirm.html)).toContain("Скасувати накладну");
    await owner.tap(`cf:y:${yesOf(confirm)}`, confirm.messageId);
    const text = plain((await owner.message(confirm.messageId)).html);
    expect(text).toContain("✅ Накладну скасовано.");
    expect(text).toContain("Статус: Очікує перевірки");
    expect(await activeShipments("#1009")).toHaveLength(0);
    expect(await orderStatus("#1009")).toBe("awaiting_review");
    const r = await owner.tap(`w:cnl:${active!.id}`, null);
    expect(r.outcome).toBe("refused");
  });

  it("personal data off: waybill numbers are masked in results and confirmations", async () => {
    await setPolicy(env, { personalData: "off" });
    const [active] = await activeShipments("#1011");
    await owner.tap(`w:cnl:${active!.id}`, null);
    const confirm = await owner.last();
    expect(plain(confirm.html)).not.toContain(active!.waybillNumber!);
    expect(plain(confirm.html)).toContain(`•••${active!.waybillNumber!.slice(-4)}`);
    await owner.tap(`cf:n:${yesOf(confirm)}`, confirm.messageId);
  });

  it("staff without waybills.manage: forged w:cnl / w:rei → «no permission», no confirmation row; owner's confirmation pressed by staff → stale", async () => {
    const [active] = await activeShipments("#1011");
    const before = (await env.handle.db.select().from(messengerConfirmations)).length;
    for (const data of [`w:cnl:${active!.id}`, `w:rei:${active!.id}`]) {
      const r = await staff.tap(data, null);
      expect(r.outcome, data).toBe("forbidden");
    }
    expect((await staff.last("answer")).text).toContain("Немає прав");
    expect((await env.handle.db.select().from(messengerConfirmations)).length).toBe(before);

    await owner.tap(`w:cnl:${active!.id}`, null);
    const ownerConfirm = await owner.last();
    const cid = yesOf(ownerConfirm);
    const forged = await staff.tap(`cf:y:${cid}`, null);
    expect(forged.outcome).toBe("forbidden");
    expect(await confirmationRow(cid)).toMatchObject({ status: "pending" });
    expect(await activeShipments("#1011")).toHaveLength(1);
  });
});

describe("bot waybills: production staff without waybills.create", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await createTestEnv();
    await setPolicy(env, { personalData: "on_request", allowStaff: true });
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });

  it("a forged w:new / w:all / cf for another order is refused by the server; no confirmation, no shipment", async () => {
    const transport = new RecordingTransport();
    const prod = makeDeps(env, { mode: "production", transport });
    await addStaff(env, STAFF_SUB, { revoke: ["waybills.create", "orders.edit"] });
    const chat = "700008101";
    await linkChat(prod, SHOP_STAFF, chat);
    const id = await env.orderId("#1001");
    for (const data of [`w:new:${id}`, "w:all", `o:edf:${id}:city`, `o:sync:${id}`]) {
      transport.reset();
      const r = await processInbound(prod, envelope(chat, ev.callback(data, 7)));
      expect(r.outcome, data).toBe("forbidden");
      expect(joined(transport.sent(chat))).toContain("Немає прав");
    }
    expect(await env.handle.db.select().from(messengerConfirmations).where(eq(messengerConfirmations.action, "waybill.create"))).toHaveLength(0);
    expect(await env.handle.db.select().from(shipments).where(eq(shipments.orderId, id))).toHaveLength(0);
  });
});
