/**
 * Комплектація (пакет B): розділ бота «📦 Комплектація» (простір pk, screens/picking.server.ts) через СПРАВЖНЄ ядро й
 * симулятор (демо-база, вигадані замовлення #1001…, демо-власник і демо-працівник). Telegram не викликається.
 *
 * Перевіряється кожне дієслово: черга (pk:m / pk:q), картка (pk:c) зі станом і кнопками за станом, «Взяти» (pk:take — другий
 * виконавець бачить «Уже в роботі: ім'я, час», власник перехоплює), «Зібрано» (pk:pick), «Запаковано» (pk:pack →
 * підтвердження → packPicking), «Відмовитися» (pk:rel), «Немає товару» (pk:miss → позиція → коментар / «Без коментаря»),
 * «Інша проблема» (pk:prob → причина → коментар), коментар покупця (pk:note — лише on_request, захищено, «Приховати»);
 * відмова сервера без packing.perform; журнал без персональних даних.
 */
import { and, asc, eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { issueEvents, issues, messengerConfirmations, messengerJournal, messengerSimMessages, orderLineItems, orderPacking, orders, productVariants } from "~/db/schema";
import { processInbound } from "~/modules/messenger/core.server";
import { loadPickingCard } from "~/modules/packing/picking.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import { DEMO_OWNER, DEMO_STAFF, RecordingTransport, SHOP_STAFF, STAFF_SUB, addStaff, envelope, ev, joined, linkChat, makeDeps, setPolicy } from "../../stage8/core/helpers";
import { DEMO_PII, buttonsOf, expectNoPii, harness, plain, type BotChat, type OrdersHarness, type SimOut } from "../../stage8/orders/helpers";

let env: TestEnv;
let h: OrdersHarness;
let staff: BotChat;
let owner: BotChat;

beforeAll(async () => {
  env = await createTestEnv();
  await setPolicy(env, { personalData: "on_request", allowStaff: true });
  h = harness(env);
  staff = await h.link(DEMO_STAFF, "sim-pk-staff");
  owner = await h.link(DEMO_OWNER, "sim-pk-owner");
}, 180_000);
afterAll(async () => {
  await env?.close();
});

const callbacks = (m: Pick<SimOut, "buttons">) => buttonsOf(m).map(([, data]) => data);
const texts = (m: Pick<SimOut, "buttons">) => buttonsOf(m).map(([text]) => text);
async function lastAnswer(chat: BotChat): Promise<string> {
  return (await chat.last("answer")).text ?? "";
}
async function packingOf(orderId: string) {
  const [row] = await env.handle.db.select().from(orderPacking).where(eq(orderPacking.orderId, orderId));
  return row ?? null;
}
async function orderStatus(orderId: string) {
  const [row] = await env.handle.db.select({ status: orders.status }).from(orders).where(eq(orders.id, orderId));
  return row!.status;
}

describe("menu and queue", () => {
  it("the main menu has «📦 Комплектація» for staff; the label opens the queue «До збору» with a button per order (no customer data)", async () => {
    const r = await staff.command("menu");
    expect(r.outcome).toBe("ok");
    const menu = await staff.last("message");
    const keyboard = (menu.replyKeyboard as { rows?: Array<Array<{ text: string } | string>> } | null)?.rows?.flat().map((k) => (typeof k === "string" ? k : k.text)) ?? [];
    expect(keyboard[0]).toBe("📦 Комплектація");

    await staff.text("📦 Комплектація");
    const queue = await staff.latest();
    expect(plain(queue.html)).toContain("Комплектація");
    expect(plain(queue.html)).toMatch(/#0998 · AT · 1 шт\..*з накладною|#0998/);
    const cards = callbacks(queue).filter((d) => d.startsWith("pk:c:"));
    expect(cards.length).toBeGreaterThan(0);
    expect(cards.length).toBeLessThanOrEqual(10);
    expect(queue.buttons.length).toBeLessThanOrEqual(8);
    for (const row of queue.buttons) expect(row.length).toBeLessThanOrEqual(3);
    expectNoPii(queue.html, "queue");
    // Друга сторінка.
    if (callbacks(queue).includes("pk:q:1")) {
      await staff.tap("pk:q:1");
      expect(callbacks(await staff.latest()).some((d) => d.startsWith("pk:c:"))).toBe(true);
    }
  });
});

describe("card → take → picked → packed (with confirmation)", () => {
  let id = "";
  beforeAll(async () => {
    id = await env.orderId("#1001");
  });

  it("card: items (title, variant, SKU, quantity), kit, box, state «nobody took it yet» and «Take»; no photo button for demo images", async () => {
    await staff.tap(`pk:c:${id}`);
    const m = await staff.latest();
    const text = plain(m.html);
    expect(text).toContain("#1001");
    expect(text).toContain("1. Тримач телефону Pro — Чорний · OT-PH-BLK — × 1");
    expect(text).toContain("2. Грипси силіконові — Чорні · OT-GR-BLK — × 1");
    expect(text).toContain("Наклейка з логотипом");
    expect(text).toContain("Коробка: Коробка S");
    expect(text).toContain("Ще ніхто не взяв у роботу");
    expect(texts(m)).toContain("✋ Взяти в роботу");
    expect(texts(m)).toContain("💬 Коментар покупця");
    expect(texts(m)).not.toContain("📷 Фото товарів");
    expect(texts(m)).not.toContain("✔️ Зібрано");
    expectNoPii(m.html, "card");
    expect(text).not.toContain("DEMO · clean"); // текст коментаря — лише на явний запит
  });

  it("take: the worker becomes the holder (name + Kyiv time), work buttons appear; the owner sees «Already taken» and a take-over button", async () => {
    await staff.press("✋ Взяти в роботу");
    expect(await lastAnswer(staff)).toBe("✋ Взято в роботу");
    const m = await staff.latest();
    expect(plain(m.html)).toMatch(/🙋 Узято в роботу: Demo Staff, \d{2}\.\d{2}\.\d{4},? \d{2}:\d{2}/);
    expect(texts(m)).toEqual(expect.arrayContaining(["✔️ Зібрано", "📦 Запаковано", "❗ Немає товару", "⚠️ Інша проблема", "↩️ Відмовитися"]));
    expect(texts(m)).not.toContain("✋ Взяти в роботу");
    expect(await packingOf(id)).toMatchObject({ status: "in_progress", startedBy: DEMO_STAFF.id, startedByName: DEMO_STAFF.displayName });
    expect(await orderStatus(id)).toBe("paid");

    // Другий виконавець: «Уже в роботі: ім'я, час»; виконавець не змінився.
    await owner.tap(`pk:take:${id}`);
    expect(await lastAnswer(owner)).toMatch(/^Уже в роботі: Demo Staff, \d{2}\.\d{2}\.\d{4}/);
    const ownerCard = await owner.latest();
    expect(callbacks(ownerCard)).toContain(`pk:take:${id}:o`);
    expect(texts(ownerCard)).not.toContain("✔️ Зібрано");
    expect((await packingOf(id))!.startedBy).toBe(DEMO_STAFF.id);
  });

  it("picked: recorded with name and time; a repeat says «Already picked»", async () => {
    await staff.press("✔️ Зібрано");
    expect(await lastAnswer(staff)).toBe("✔️ Зібрано");
    expect(plain((await staff.latest()).html)).toContain("✔️ Зібрано: Demo Staff,");
    await staff.tap(`pk:pick:${id}`);
    expect(await lastAnswer(staff)).toMatch(/^Уже зібрано: Demo Staff, /);
    expect((await packingOf(id))!.pickedBy).toBe(DEMO_STAFF.id);
  });

  it("packed: a confirmation lists the box and the materials; confirming packs it (order status unchanged); the card shows «✅ Packed <name> <time>» without action buttons", async () => {
    await staff.press("📦 Запаковано");
    const confirm = await staff.latest();
    const text = plain(confirm.html);
    expect(text).toContain("📦 Запакувати замовлення #1001?");
    expect(text).toContain("Коробка S");
    expect(text).toContain("Буде списано зі складу (один раз):");
    expect(text).toContain("Накладної ще немає");
    const yes = callbacks(confirm).find((d) => d.startsWith("cf:y:"));
    expect(yes).toBeTruthy();
    expect(await packingOf(id)).toMatchObject({ status: "in_progress" }); // до підтвердження — нічого
    await staff.tap(yes!);
    const done = plain((await staff.latest()).html);
    expect(done).toContain("✅ Замовлення #1001 запаковано");
    expect(done).toMatch(/✅ Запаковано: Demo Staff, /);
    expect(done).toContain("Посилку збережено для накладної");
    const [conf] = await env.handle.db.select().from(messengerConfirmations).where(eq(messengerConfirmations.action, "picking.pack"));
    expect(conf).toMatchObject({ status: "done" });
    expect(await packingOf(id)).toMatchObject({ status: "packed", packedBy: DEMO_STAFF.id });
    expect(await orderStatus(id)).toBe("paid");

    await staff.tap(`pk:c:${id}`);
    const card = await staff.latest();
    expect(plain(card.html)).toMatch(/✅ Запаковано: Demo Staff, \d{2}\.\d{2}\.\d{4}/);
    expect(callbacks(card).filter((d) => /^pk:(take|pick|pack|rel|miss|prob):/.test(d))).toEqual([]);
    // Повторна спроба (стара кнопка) — «Уже запаковано», без нового підтвердження.
    await staff.tap(`pk:pack:${id}`);
    expect(await lastAnswer(staff)).toMatch(/^Уже запаковано: Demo Staff/);
    await owner.tap(`pk:take:${id}`);
    expect(await lastAnswer(owner)).toMatch(/^Уже запаковано: Demo Staff/);
    expect(await env.handle.db.select().from(messengerConfirmations).where(eq(messengerConfirmations.action, "picking.pack"))).toHaveLength(1);
  });
});

describe("item photos in the chat (simulator)", () => {
  it("«📷 Item photos» sends the https photos as one album (cdn.shopify.com → width=800) with captions, then the card again", async () => {
    const id = await env.orderId("#1012");
    const card = await loadPickingCard(env.handle.db, id);
    const variantIds = await env.handle.db.select({ id: orderLineItems.variantId }).from(orderLineItems).where(eq(orderLineItems.orderId, id));
    const saved = await env.handle.db.select({ id: productVariants.id, imageUrl: productVariants.imageUrl }).from(productVariants);
    try {
      for (const [i, v] of variantIds.entries()) {
        await env.handle.db.update(productVariants).set({ imageUrl: `https://cdn.shopify.com/s/files/1/0000/0001/files/fictional-${i}.jpg` }).where(eq(productVariants.id, v.id!));
      }
      await staff.tap(`pk:c:${id}`);
      const mark = await staff.mark();
      await staff.press("📷 Фото товарів");
      const out = await staff.since(mark);
      const photos = out.filter((m) => m.kind === "photo");
      expect(photos).toHaveLength(card.items.length);
      const raw = await env.handle.db.select().from(messengerSimMessages).where(eq(messengerSimMessages.address, "sim-pk-staff")).orderBy(asc(messengerSimMessages.id));
      const stored = raw
        .filter((r) => (r.payload as { kind?: string }).kind === "photo")
        .map((r) => r.payload as { url: string | null; caption: string | null; silent: boolean; album?: boolean });
      expect(stored.map((p) => new URL(p.url!).searchParams.get("width"))).toEqual(card.items.map(() => "800"));
      expect(stored[0]!.caption).toContain("OT-FK-X");
      expect(stored.every((p) => p.silent)).toBe(true);
      // 2–10 фото — один альбом (sendMediaGroup): у симуляторі кожне фото позначено album.
      expect(stored.map((p) => p.album ?? false)).toEqual(card.items.length > 1 ? card.items.map(() => true) : [false]);
      // Після фото — картка з кнопками (новим повідомленням).
      const after = out.filter((m) => m.kind === "message");
      expect(after.at(-1)!.html).toContain("#1012");
      expect(callbacks(after.at(-1)!)).toContain(`pk:take:${id}`);
    } finally {
      for (const v of saved) await env.handle.db.update(productVariants).set({ imageUrl: v.imageUrl }).where(eq(productVariants.id, v.id));
    }
  });
});

describe("release and take-over", () => {
  it("«Give up» returns the order to the queue; the owner takes over from a worker (the worker then cannot confirm)", async () => {
    const id = await env.orderId("#1009");
    await staff.tap(`pk:take:${id}`);
    await staff.press("↩️ Відмовитися");
    expect(await lastAnswer(staff)).toBe("↩️ Повернуто в чергу");
    expect(plain((await staff.latest()).html)).toContain("Ще ніхто не взяв у роботу");
    expect(await packingOf(id)).toMatchObject({ status: "queued", startedBy: null });

    await staff.tap(`pk:take:${id}`);
    await owner.tap(`pk:take:${id}:o`);
    expect(await lastAnswer(owner)).toBe("✋ Перехоплено в: Demo Staff");
    expect(plain((await owner.latest()).html)).toContain("🙋 Узято в роботу: Demo Owner");
    expect(await packingOf(id)).toMatchObject({ startedBy: DEMO_OWNER.id });
    await staff.tap(`pk:pick:${id}`);
    expect(plain((await staff.latest()).html) + (await lastAnswer(staff))).toContain("Demo Owner");
    expect((await packingOf(id))!.pickedAt).toBeNull();
  });
});

describe("missing item / other problem", () => {
  let id = "";
  beforeAll(async () => {
    id = await env.orderId("#1004");
    await staff.tap(`pk:take:${id}`);
  });

  it("«Item missing» → choose the item → a comment step (force reply) → the problem with the comment; the owner sees it under «Problems»", async () => {
    await staff.tap(`pk:c:${id}`);
    await staff.press("❗ Немає товару");
    const choose = await staff.latest();
    expect(plain(choose.html)).toContain("Якого товару немає?");
    const line = (await loadPickingCard(env.handle.db, id)).items[0]!;
    expect(buttonsOf(choose)).toEqual(
      expect.arrayContaining([
        ["1. Тримач телефону Pro — Білий", `pk:miss:${id}:${line.lineId.slice(0, 8)}`],
        ["Кілька товарів / інше", `pk:miss:${id}:any`],
      ]),
    );
    await staff.press("1. Тримач телефону Pro — Білий");
    const prompt = await staff.latest();
    expect(prompt.forceReply).not.toBeNull();
    expect(plain(prompt.html)).toContain("Немає: «Тримач телефону Pro — Білий».");
    expect(texts(prompt)).toEqual(["Без коментаря", "Скасувати"]);

    await staff.text("Немає на полиці A3");
    const done = plain((await staff.latest()).html);
    expect(done).toContain("Повідомлено: немає товару «Тримач телефону Pro — Білий»");
    expect(done).toContain("Коментар збережено в історії проблеми.");
    const [issue] = await env.handle.db.select().from(issues).where(eq(issues.fingerprint, `picking:missing:${id}:${line.lineId}`));
    expect(issue).toMatchObject({ code: "PICKING_ITEM_MISSING", priority: 2, status: "open" });
    const [event] = await env.handle.db.select().from(issueEvents).where(eq(issueEvents.issueId, issue!.id));
    expect(event).toMatchObject({ type: "opened", actorId: DEMO_STAFF.id, actorName: DEMO_STAFF.displayName, note: "Немає на полиці A3" });

    // Повтор без коментаря — до тієї самої проблеми.
    await staff.tap(`pk:miss:${id}:${line.lineId.slice(0, 8)}:n`);
    expect(plain((await staff.latest()).html)).toContain("Таку проблему вже відкрито");
    expect(await env.handle.db.select().from(issueEvents).where(eq(issueEvents.issueId, issue!.id))).toHaveLength(2);
  });

  it("«Several items / other» → «No comment» opens the «any» problem; «Cancel» drops the comment step (the next text is not a comment)", async () => {
    await staff.tap(`pk:miss:${id}`);
    await staff.press("Кілька товарів / інше");
    await staff.press("Без коментаря");
    expect(plain((await staff.latest()).html)).toContain("Повідомлено: бракує товарів.");
    const [any] = await env.handle.db.select().from(issues).where(eq(issues.fingerprint, `picking:missing:${id}:any`));
    expect(any).toMatchObject({ code: "PICKING_ITEM_MISSING", priority: 2 });

    const before = (await env.handle.db.select().from(issueEvents)).length;
    await staff.tap(`pk:miss:${id}:any`);
    await staff.press("Скасувати");
    await staff.text("1001");
    expect((await env.handle.db.select().from(issueEvents)).length).toBe(before);
  });

  it("«Other problem» → reason buttons → comment → PICKING_PROBLEM with the reason", async () => {
    await staff.tap(`pk:prob:${id}`);
    const reasons = await staff.latest();
    expect(texts(reasons)).toEqual(expect.arrayContaining(["Товар пошкоджено", "Не той товар", "Немає пакування", "Інше"]));
    await staff.press("Товар пошкоджено");
    expect(plain((await staff.latest()).html)).toContain("Причина: Товар пошкоджено.");
    await staff.text("Тріснула упаковка");
    expect(plain((await staff.latest()).html)).toContain("Повідомлено: Товар пошкоджено.");
    const [issue] = await env.handle.db.select().from(issues).where(eq(issues.fingerprint, `picking:problem:${id}:damaged`));
    expect(issue).toMatchObject({ code: "PICKING_PROBLEM", priority: 2 });
    const [event] = await env.handle.db.select().from(issueEvents).where(eq(issueEvents.issueId, issue!.id));
    expect(event).toMatchObject({ type: "opened", actorId: DEMO_STAFF.id, params: { reason: "damaged" }, note: "Тріснула упаковка" });
    // Застаріла / підроблена причина — «застаріло», нічого не створено.
    await staff.tap(`pk:prob:${id}:nope`);
    expect(await env.handle.db.select().from(issues).where(eq(issues.fingerprint, `picking:problem:${id}:nope`))).toHaveLength(0);
  });
});

describe("customer note (personal data — only on request)", () => {
  it("on_request: a separate protected message with «🙈 Hide»; off: refused with an explanation, no text", async () => {
    const id = await env.orderId("#1001");
    await staff.tap(`pk:note:${id}`);
    const m = await staff.latest();
    expect(plain(m.html)).toContain("💬 Коментар покупця — #1001");
    expect(plain(m.html)).toContain("DEMO · clean");
    expect(m.protect).toBe(true);
    expect(texts(m)).toContain("🙈 Приховати");

    await setPolicy(env, { personalData: "off" });
    try {
      const mark = await staff.mark();
      await staff.tap(`pk:note:${id}`);
      expect(await lastAnswer(staff)).toContain("власник вимкнув");
      expect((await staff.since(mark)).filter((x) => x.kind === "message" && x.html.includes("DEMO · clean"))).toHaveLength(0);
    } finally {
      await setPolicy(env, { personalData: "on_request" });
    }
  });
});

describe("journal and denial", () => {
  it("every pk action is journalled without personal data or texts", async () => {
    const rows = await env.handle.db.select().from(messengerJournal).where(like(messengerJournal.action, "pk.%"));
    const actions = new Set(rows.map((r) => r.action));
    for (const a of ["pk.c", "pk.take", "pk.pick", "pk.pack", "pk.rel", "pk.miss", "pk.prob", "pk.input", "pk.note"]) expect(actions.has(a), a).toBe(true);
    const json = JSON.stringify(rows);
    for (const value of [...DEMO_PII.filter((v) => v !== "@"), "DEMO · clean", "Немає на полиці", "Тріснула"]) expect(json).not.toContain(value);
    expect(rows.filter((r) => r.action === "pk.take").every((r) => r.targetType === "order")).toBe(true);
  });

  it("staff without packing.perform (production): no menu section; every pk verb is refused by the server; nothing changes", async () => {
    const transport = new RecordingTransport();
    const prod = makeDeps(env, { mode: "production", transport });
    await addStaff(env, STAFF_SUB, { revoke: ["packing.perform"] });
    const chat = "700440001";
    await linkChat(prod, SHOP_STAFF, chat);
    const id = await env.orderId("#1013");
    transport.reset();
    const menu = await processInbound(prod, envelope(chat, ev.command("menu")));
    expect(joined(menu.actions)).not.toContain("Комплектація");
    const keyboard = menu.actions.flatMap((a) => (a.kind === "message" && a.replyKeyboard && a.replyKeyboard !== "remove" ? a.replyKeyboard.rows.flat() : []));
    expect(keyboard).not.toContain("📦 Комплектація");
    for (const data of ["pk:m", "pk:q", `pk:c:${id}`, `pk:take:${id}`, `pk:pick:${id}`, `pk:pack:${id}`, `pk:rel:${id}`, `pk:miss:${id}`, `pk:miss:${id}:any:n`, `pk:prob:${id}:other:n`, `pk:note:${id}`]) {
      transport.reset();
      const r = await processInbound(prod, envelope(chat, ev.callback(data, 9)));
      expect(r.outcome, data).toBe("forbidden");
      expect(joined(transport.sent(chat)), data).toContain("Немає прав");
    }
    expect(await packingOf(id)).toBeNull();
    expect(await env.handle.db.select().from(issues).where(and(eq(issues.orderId, id), like(issues.code, "PICKING_%")))).toHaveLength(0);
    await addStaff(env, STAFF_SUB);
  });
});
