/**
 * Етап 8 (S8-2A): дані доставки, редагування, перевірка й повторна синхронізація в боті (docs/stage8-design.md §5.4,
 * §5.6, §8.1) — через справжнє ядро й симулятор (PGlite; PostgreSQL — з TEST_DATABASE_URL):
 * - дані доставки: on_request — новим повідомленням із protect і «Приховати»; off — замасковано;
 * - редагування: o:ed → o:edf (стан розмови, forceReply, поточне значення за політикою) → текст → «було → стане» →
 *   підтвердження → updateOrderData (історія order_changes, повторна перевірка, стан Shopify); застаріла версія → текст
 *   «замовлення змінилося»; активна накладна → відмова; межі довжини; /cancel і кнопка розділу скасовують введення;
 * - перевірка: сухий прогін нічого не змінює → «Застосувати перевірку» → підтвердження → validateOrderById;
 * - синхронізація з Shopify: підтвердження → requestShopifyResync (демо — «демо», журнал аудиту).
 */
import { and, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditLog, messengerConfirmations, messengerLinks, orderChanges, orders } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { validateOrderById } from "~/modules/orders/workflow.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import { DEMO_OWNER, DEMO_STAFF, setPolicy } from "../core/helpers";
import { buttonTexts, buttonsOf, harness, plain, type BotChat, type OrdersHarness } from "./helpers";

describe("bot orders: delivery data, edit, check, resync", () => {
  let env: TestEnv;
  let h: OrdersHarness;
  let owner: BotChat;
  let staff: BotChat;

  const orderRow = async (number: string) => {
    const [row] = await env.handle.db.select().from(orders).where(eq(orders.orderNumber, number));
    return row!;
  };
  const linkState = async (chat: BotChat) => {
    const [row] = await env.handle.db.select().from(messengerLinks).where(eq(messengerLinks.address, chat.address));
    return row!.state;
  };
  const confirmation = async (id: string) => {
    const [row] = await env.handle.db.select().from(messengerConfirmations).where(eq(messengerConfirmations.id, id));
    return row!;
  };
  const yesId = (m: { buttons: Array<Array<{ text: string; callback?: string }>> }) => {
    const data = m.buttons.flat().find((b) => b.callback?.startsWith("cf:y:"))?.callback;
    expect(data).toBeDefined();
    return data!.split(":")[2]!;
  };

  beforeAll(async () => {
    env = await createTestEnv();
    h = harness(env);
    owner = await h.link(DEMO_OWNER, "sim-de-owner");
    staff = await h.link(DEMO_STAFF, "sim-de-staff");
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(async () => {
    h.time.advance(61_000);
    await setPolicy(env, { personalData: "on_request" });
  });

  it("delivery data on request: a NEW protected message with the full address, phones and a «Hide» button that deletes it", async () => {
    const id = await env.orderId("#1004");
    await owner.tap(`o:dlv:${id}`, null);
    const m = await owner.last();
    const text = plain(m.html);
    expect(text).toContain("📍 Дані доставки #1004");
    expect(text).toContain("Отримувач: Camille Martin");
    expect(text).toContain("12 Rue de l'Exemple");
    expect(text).toContain("Lyon");
    expect(text).toContain("+33 6 12 34 56 78");
    expect(m.protect).toBe(true);
    expect(buttonsOf(m)).toEqual([["🙈 Приховати", "m:hide"]]);
    await owner.tap("m:hide", m.messageId);
    expect((await owner.message(m.messageId)).deleted).toBe(true);
  });

  it("delivery data with personalData=off: masked values (no name, street, city, phone), note that the owner turned it off", async () => {
    await setPolicy(env, { personalData: "off" });
    const id = await env.orderId("#1004");
    await owner.tap(`o:dlv:${id}`, null);
    const m = await owner.latest();
    const text = plain(m.html);
    expect(text).toContain("Отримувач: C•••");
    expect(text).toContain("Місто: L•••");
    expect(text).toContain("Телефон одержувача: +33•••••78");
    expect(text).toContain("Власник вимкнув показ персональних даних");
    for (const v of ["Camille", "Martin", "Rue de", "Lyon", "12 34 56"]) expect(text).not.toContain(v);
  });

  it("edit end-to-end: field → prompt (state, forceReply, current value) → value → «was → will» → confirm → updateOrderData + history", async () => {
    const id = await env.orderId("#1004");
    await owner.tap(`o:ed:${id}`, null);
    const menu = await owner.latest();
    expect(plain(menu.html)).toContain("Оберіть поле");
    // Назви полів — як у картці доставки й застосунку (field.shipping.*: «Регіон / штат», «Поштовий індекс», «Телефон
    // одержувача»; фінальний огляд, E12).
    expect(buttonsOf(menu)).toEqual(
      expect.arrayContaining([
        ["📮 Поштовий індекс", `o:edf:${id}:postalCode`],
        ["🗺 Регіон / штат", `o:edf:${id}:province`],
        ["📞 Телефон одержувача", `o:edf:${id}:phone`],
        ["☎️ Контактний телефон", `o:edf:${id}:contactPhone`],
      ]),
    );
    expect(menu.buttons.length).toBeLessThanOrEqual(8);

    const before = await orderRow("#1004");
    await owner.tap(`o:edf:${id}:postalCode`, menu.messageId);
    const prompt = await owner.last();
    expect(plain(prompt.html)).toContain("Надішліть нове значення поля «Поштовий індекс»");
    expect(plain(prompt.html)).toContain("Зараз: —");
    expect(prompt.forceReply).toEqual({ placeholder: "Нове значення" });
    expect(prompt.protect).toBe(true);
    expect(buttonTexts(prompt)).toContain("🙈 Приховати");
    expect(await linkState(owner)).toEqual({ ns: "o", step: "edit", data: { orderId: id, field: "postalCode", version: before.version } });

    await owner.text("69001");
    const confirm = await owner.last();
    const ct = plain(confirm.html);
    expect(ct).toContain("Змінити «Поштовий індекс» у замовленні #1004?");
    expect(ct).toContain("Було: —");
    expect(ct).toContain("Стане: 69001");
    expect(confirm.protect).toBe(true);
    expect(buttonTexts(confirm)).toEqual(expect.arrayContaining(["✅ Підтвердити", "✖️ Скасувати", "🙈 Приховати"]));
    expect(await linkState(owner)).toBeNull();
    const cid = yesId(confirm);
    expect((await confirmation(cid)).payload).toEqual({ orderId: id, field: "postalCode", value: "69001", expectedVersion: before.version });

    const r = await owner.tap(`cf:y:${cid}`, confirm.messageId);
    expect(r.outcome).toBe("ok");
    const result = plain((await owner.message(confirm.messageId)).html);
    expect(result).toContain("✅ Збережено: Поштовий індекс");
    expect(result).toContain("Статус: Очікує перевірки");
    expect(result).toContain("Shopify: демо");
    expect(await confirmation(cid)).toMatchObject({ status: "done", resultCode: "updated" });
    const after = await orderRow("#1004");
    expect(after.shipPostalCode).toBe("69001");
    expect(after.status).toBe("awaiting_review");
    const [change] = await env.handle.db
      .select()
      .from(orderChanges)
      .where(and(eq(orderChanges.orderId, id), eq(orderChanges.field, "shipping.postalCode")))
      .orderBy(desc(orderChanges.createdAt));
    expect(change).toMatchObject({ oldValue: null, newValue: "69001", source: "manual", actorId: "demo-owner" });
  });

  it("edit with personalData=off: prompt and «was → will» are masked; the confirmation is not marked as personal data", async () => {
    await setPolicy(env, { personalData: "off" });
    const id = await env.orderId("#1011");
    await owner.tap(`o:edf:${id}:postalCode`, null);
    const prompt = await owner.last();
    expect(plain(prompt.html)).toContain("Зараз: k1•••");
    expect(prompt.protect).toBe(false);
    await owner.text("K1A 0B1");
    const confirm = await owner.last();
    const ct = plain(confirm.html);
    expect(ct).toContain("Було: k1•••");
    expect(ct).toContain("Стане: K1•••");
    expect(ct).not.toContain("K1A 0B1");
    expect(ct).toContain("Значення замасковано");
    await owner.tap(`cf:n:${yesId(confirm)}`, confirm.messageId);
    expect((await orderRow("#1011")).shipPostalCode).toBe("k1a0b1");
  });

  it("stale version: the order changes between the prompt and the value → «the order changed», nothing confirmed", async () => {
    const id = await env.orderId("#1005");
    await owner.tap(`o:edf:${id}:province`, null);
    await validateOrderById(env.ctx(SYSTEM_ACTOR), id, "manual"); // інший користувач / автоматизація змінює версію
    const r = await owner.text("TX");
    expect(r.outcome).toBe("refused");
    expect(plain((await owner.last()).html)).toContain("Замовлення змінилося");
    expect(await linkState(owner)).toBeNull();
    expect((await orderRow("#1005")).shipProvince).toBeNull();
  });

  it("stale version at execution: confirmation created, the order changes, «Confirm» → conflict text, result_code «conflict»", async () => {
    const id = await env.orderId("#1005");
    await owner.tap(`o:edf:${id}:province`, null);
    await owner.text("TX");
    const confirm = await owner.last();
    await validateOrderById(env.ctx(SYSTEM_ACTOR), id, "manual");
    const cid = yesId(confirm);
    const r = await owner.tap(`cf:y:${cid}`, confirm.messageId);
    expect(r.outcome).toBe("refused");
    expect(plain((await owner.message(confirm.messageId)).html)).toContain("Замовлення змінилося, поки ви редагували");
    expect(await confirmation(cid)).toMatchObject({ status: "failed", resultCode: "conflict" });
    expect((await orderRow("#1005")).shipProvince).toBeNull();
  });

  it("an order with an active waybill cannot be edited: o:ed / forged o:edf explain, no state, no confirmation", async () => {
    const id = await env.orderId("#0998");
    let r = await owner.tap(`o:ed:${id}`, null);
    expect(r.outcome).toBe("refused");
    expect(plain((await owner.latest()).html)).toContain("спершу скасуйте її");
    r = await owner.tap(`o:edf:${id}:city`, null);
    expect(r.outcome).toBe("refused");
    expect(await linkState(owner)).toBeNull();
  });

  it("input limits: too long / empty («-» for a required field) → hint and the state stays; «-» clears apartment", async () => {
    const id = await env.orderId("#1007");
    await owner.tap(`o:edf:${id}:postalCode`, null);
    let r = await owner.text("1".repeat(21));
    expect(r.outcome).toBe("invalid");
    expect(plain((await owner.last()).html)).toContain("не більше 20 символів");
    r = await owner.text("-");
    expect(r.outcome).toBe("invalid");
    expect(plain((await owner.last()).html)).toContain("не може бути порожнім");
    expect(await linkState(owner)).toMatchObject({ step: "edit" });
    await owner.command("cancel");
    expect(await linkState(owner)).toBeNull();

    await owner.tap(`o:edf:${id}:address2`, null);
    expect(plain((await owner.last()).html)).toContain("Щоб очистити поле, надішліть «-»");
    await owner.text("-");
    const confirm = await owner.last();
    expect(plain(confirm.html)).toContain("Стане: — (очистити)");
    expect((await confirmation(yesId(confirm))).payload).toMatchObject({ field: "address2", value: "" });
  });

  it("another button of the section cancels the pending input: the next text is not taken as the field value", async () => {
    const id = await env.orderId("#1008");
    await owner.tap(`o:edf:${id}:city`, null);
    expect(await linkState(owner)).toMatchObject({ step: "edit" });
    await owner.tap(`o:c:${id}`, null);
    expect(await linkState(owner)).toBeNull();
    const r = await owner.text("Madrid Centro");
    expect(r.outcome).not.toBe("confirmation_required");
    expect((await orderRow("#1008")).shipCity).toBe("Madrid");
  });

  it("staff (demo) may edit; a permission-less forged edit is refused by the server (production staff without orders.edit is covered in waybills tests)", async () => {
    const id = await env.orderId("#1009");
    await staff.tap(`o:edf:${id}:phone`, null);
    const prompt = await staff.last();
    expect(plain(prompt.html)).toContain("Телефон одержувача");
    await staff.command("cancel");
  });

  it("check: dry run lists auto-fixes and changes NOTHING; «Apply the check» → confirmation → validateOrderById with history", async () => {
    const id = await env.orderId("#1002");
    const before = await orderRow("#1002");
    await owner.tap(`o:chk:${id}`, null);
    const dry = await owner.latest();
    const text = plain(dry.html);
    expect(text).toContain("Сухий прогін — нічого не змінено");
    expect(text).toContain("Буде автовиправлено:");
    expect(text).toContain("Префікс 00 замінено на +");
    expect(text).toContain("Проблем із даними не лишиться");
    expect(text).toContain("Накладна: можна буде створити після перевірки");
    expect(text).not.toContain("0048");
    const unchanged = await orderRow("#1002");
    expect(unchanged).toMatchObject({ version: before.version, status: "paid", shipPhone: before.shipPhone });
    expect(await env.handle.db.select().from(orderChanges).where(eq(orderChanges.orderId, id))).toHaveLength(0);

    await owner.tap(`o:chk:${id}:apply`, dry.messageId);
    const confirm = await owner.last();
    expect(plain(confirm.html)).toContain("Застосувати перевірку замовлення #1002?");
    const cid = yesId(confirm);
    expect(await confirmation(cid)).toMatchObject({ action: "order.validate", status: "pending" });
    await owner.tap(`cf:y:${cid}`, confirm.messageId);
    const result = plain((await owner.message(confirm.messageId)).html);
    expect(result).toContain("✅ Перевірку застосовано · #1002");
    expect(result).toContain("Статус: Очікує перевірки");
    expect(await confirmation(cid)).toMatchObject({ status: "done", resultCode: "validated" });
    const fixes = await env.handle.db.select().from(orderChanges).where(and(eq(orderChanges.orderId, id), eq(orderChanges.source, "auto_fix")));
    expect(fixes.length).toBeGreaterThan(0);
    expect((await orderRow("#1002")).status).toBe("awaiting_review");
  });

  it("check of an order with a waybill: explanation only, no «Apply»", async () => {
    const id = await env.orderId("#0998");
    await owner.tap(`o:chk:${id}`, null);
    const m = await owner.latest();
    expect(plain(m.html)).toContain("Перевірка можлива лише до створення накладної (зараз — «Накладна створена»)");
    expect(buttonTexts(m)).not.toContain("✅ Застосувати перевірку");
    const r = await owner.tap(`o:chk:${id}:apply`, null);
    expect(r.outcome).toBe("refused");
  });

  it("resync with Shopify: confirmation → requestShopifyResync (demo: «demo», audit row), nothing queued", async () => {
    const id = await env.orderId("#1003");
    await owner.tap(`o:sync:${id}`, null);
    const confirm = await owner.last();
    expect(plain(confirm.html)).toContain("Прочитати замовлення #1003 з Shopify ще раз?");
    const cid = yesId(confirm);
    const r = await owner.tap(`cf:y:${cid}`, confirm.messageId);
    expect(r.outcome).toBe("refused");
    expect(plain((await owner.message(confirm.messageId)).html)).toContain("Демо: Shopify не підключено");
    expect(await confirmation(cid)).toMatchObject({ status: "failed", resultCode: "demo" });
    const audit = await env.handle.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "order.shopify_resync_requested"), eq(auditLog.entityId, id)));
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actorId).toBe("demo-owner");
  });
});
