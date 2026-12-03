/**
 * Етап 8 (S8-2B): розділ «🏭 Склад» бота через СПРАВЖНЄ ядро (демо, PGlite; PostgreSQL — з TEST_DATABASE_URL):
 * видимість розділів за роллю, пошук залишків у демо-каталозі (текстом і з розбору фраз), картка позиції з тими самими
 * числами, що сервіс сторінки, резерви (лише номери замовлень), низькі залишки, матеріали без собівартості, партії й
 * картка партії (собівартість — лише власнику), відмови працівнику. Дані — вигадані демо.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listBatches, getBatchDetail } from "~/modules/production/queries.server";
import { getStockItemCard, listItemReservations, listStock } from "~/modules/warehouse/stock.server";
import { listMaterials } from "~/modules/packaging/materials.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import { journalRows, lastJournal } from "../core/helpers";
import { buttons, createBotHarness, ev, joined, keyboard, plain, press, type BotHarness } from "./helpers";

let env: TestEnv;
let bot: BotHarness;

beforeAll(async () => {
  env = await createTestEnv();
  bot = await createBotHarness(env);
}, 180_000);
afterAll(async () => {
  await env?.close();
});

async function variant(sku: string) {
  const { rows } = await listStock(env.handle.db, {}, { limit: 100 });
  const r = rows.find((x) => x.sku === sku);
  expect(r, sku).toBeTruthy();
  return r!;
}

describe("stock section: visibility and menu by role", () => {
  it("owner sees «🏭 Склад» and «💰 Фінанси»; staff sees the warehouse but not finance", async () => {
    const owner = await bot.send(bot.ownerChat, ev.command("menu"));
    expect(keyboard(owner.actions)).toEqual(expect.arrayContaining(["🏭 Склад", "💰 Фінанси"]));
    const staff = await bot.send(bot.staffChat, ev.command("menu"));
    expect(keyboard(staff.actions)).toContain("🏭 Склад");
    expect(keyboard(staff.actions)).not.toContain("💰 Фінанси");
  });

  it("the stock menu: owner gets «➕ Нова партія» and «📥 Прийняти»; staff (no production.manage) — only «📥 Прийняти»", async () => {
    const owner = await bot.send(bot.ownerChat, ev.text("🏭 Склад"));
    const ownerButtons = buttons(owner.actions).map((b) => b.text);
    expect(ownerButtons).toEqual(expect.arrayContaining(["📦 Залишки (пошук)", "📉 Низькі залишки", "🧴 Матеріали", "🏭 Партії", "➕ Нова партія", "📥 Прийняти"]));
    expect(joined(owner.actions)).toContain("Попередження");
    const staff = await bot.send(bot.staffChat, ev.command("stock"));
    const staffButtons = buttons(staff.actions).map((b) => b.text);
    expect(staffButtons).toContain("📥 Прийняти");
    expect(staffButtons).not.toContain("➕ Нова партія");
    expect((await lastJournal(env)).action).toBe("s.m");
  });

  it("staff forging «s:nb» (new batch) is refused and journaled forbidden; nothing is created", async () => {
    const before = (await listBatches(env.handle.db, {}, { today: "2026-01-01", limit: 200 })).total;
    const r = await bot.send(bot.staffChat, ev.callback("s:nb", 3));
    expect(r.outcome).toBe("forbidden");
    expect(joined(r.actions)).toContain("Немає прав");
    expect(await lastJournal(env)).toMatchObject({ action: "s.nb", outcome: "forbidden", actorRole: "staff" });
    expect((await listBatches(env.handle.db, {}, { today: "2026-01-01", limit: 200 })).total).toBe(before);
  });
});

describe("stock search (demo catalogue)", () => {
  it("text command «Скільки залишилося чорних тримачів?» → the only match → item card with the page service's numbers", async () => {
    const r = await bot.send(bot.ownerChat, ev.text("Скільки залишилося чорних тримачів?"));
    expect(r.outcome).toBe("ok");
    const row = await variant("OT-PH-BLK");
    const card = await getStockItemCard(env.handle.db, row.variantId);
    const html = joined(r.actions);
    expect(html).toContain("Тримач телефону Pro · Чорний");
    expect(plain(html)).toContain(`Доступно: ${card!.available} (на складі ${card!.onHand} − у резерві ${card!.reserved})`);
    expect(plain(html)).toContain(`Брак: ${card!.defective}`);
    expect(plain(html)).toContain(`Поріг низького залишку: ${card!.threshold} (типовий)`);
    expect(buttons(r.actions).map((b) => b.text)).toEqual(expect.arrayContaining(["📋 Резерви", "📥 Прийняти"]));
    expect(await lastJournal(env)).toMatchObject({ action: "s.it", outcome: "ok", targetType: "stock_item", kind: "text" });
  });

  it("«🔎 search» → state → several matches → buttons; a button opens the card; the state is cleared after the list", async () => {
    const ask = await bot.send(bot.ownerChat, ev.callback("s:q", 10));
    expect(ask.actions.some((a) => a.kind === "message" && a.forceReply)).toBe(true);
    const list = await bot.send(bot.ownerChat, ev.text("грипси"));
    expect(joined(list.actions)).toContain("знайдено 2 позиції");
    const labels = buttons(list.actions).map((b) => b.text);
    expect(labels.some((l) => l.includes("Чорні"))).toBe(true);
    expect(labels.some((l) => l.includes("Сірі"))).toBe(true);
    const card = await bot.send(bot.ownerChat, ev.callback(press(list.actions, "Сірі"), 11));
    expect(joined(card.actions)).toContain("Грипси силіконові · Сірі");
    // Стан пошуку очищено: номер замовлення знову — пошук замовлення (маршрут o:num, а не пошук складу).
    await bot.send(bot.ownerChat, ev.text("1001"));
    expect((await lastJournal(env)).action).toBe("o.num");
  });

  it("colour in any form, model code and SKU: «сірих грипсів», «Model X», «OT-FK-S», barcode", async () => {
    await bot.send(bot.ownerChat, ev.callback("s:q", 12));
    expect(joined((await bot.send(bot.ownerChat, ev.text("сірих грипсів"))).actions)).toContain("Грипси силіконові · Сірі");
    expect(joined((await bot.send(bot.ownerChat, ev.text("залишок крила Model X"))).actions)).toContain("Крило заднє · Model X");
    expect(joined((await bot.send(bot.ownerChat, ev.text("скільки залишилось OT-FK-S"))).actions)).toContain("Крило заднє · Model S");
    await bot.send(bot.ownerChat, ev.callback("s:q", 13));
    expect(joined((await bot.send(bot.ownerChat, ev.text("4820000000079"))).actions)).toContain("Сумка на кермо Mini · Чорна");
  });

  it("nothing found → hint; the search state stays so the next text is a new query", async () => {
    await bot.send(bot.ownerChat, ev.callback("s:q", 14));
    const none = await bot.send(bot.ownerChat, ev.text("неіснуючийтовар"));
    expect(joined(none.actions)).toContain("Нічого не знайдено");
    expect(none.outcome).toBe("not_found");
    const again = await bot.send(bot.ownerChat, ev.text("покришка"));
    expect(joined(again.actions)).toContain("Покришка 10x2.5");
  });
});

describe("reservations, low stock, materials", () => {
  it("reservations: order numbers, quantities and statuses only (no buyer data)", async () => {
    const row = await variant("OT-PH-BLK");
    const res = await listItemReservations(env.handle.db, row.stockItemId!);
    expect(res.total).toBeGreaterThan(0);
    const r = await bot.send(bot.ownerChat, ev.callback(`s:res:${row.variantId}`, 20));
    const text = plain(joined(r.actions));
    expect(text).toContain(`У резерві ${res.totalQty} шт.`);
    for (const x of res.rows) expect(text).toContain(`${x.orderNumber} — ${x.reservedQty} шт.`);
    expect(await lastJournal(env)).toMatchObject({ action: "s.res", outcome: "ok", targetType: "stock_item", targetId: row.stockItemId });
  });

  it("low stock: the same rows as listStock with the low-stock filters (staff can see it too)", async () => {
    const { rows, total } = await listStock(env.handle.db, { statuses: ["negative", "oversold", "out", "low"], tracking: ["opened"] }, { sort: "status", limit: 10 });
    expect(total).toBeGreaterThan(0);
    const r = await bot.send(bot.staffChat, ev.callback("s:low", 21));
    const text = plain(joined(r.actions));
    for (const x of rows) expect(text).toContain(`доступно ${x.available} (поріг ${x.threshold})`);
    expect(text).toContain("Крило заднє · Model S");
  });

  it("materials: names and stock WITHOUT unit costs — for staff and owner alike", async () => {
    const { rows } = await listMaterials(env.handle.db, { activity: "active" }, { includeCosts: true });
    const withCost = rows.filter((m) => m.unitCost !== null);
    expect(withCost.length).toBeGreaterThan(0);
    for (const chat of [bot.staffChat, bot.ownerChat]) {
      const r = await bot.send(chat, ev.callback("s:mat", 22));
      const text = plain(joined(r.actions));
      expect(text).toContain("Коробка S (box_s)");
      for (const m of withCost) {
        expect(text).not.toContain(m.unitCost!);
        expect(text).not.toContain(m.unitCost!.replace(".", ","));
      }
      expect(text).not.toMatch(/UAH|грн|₴/);
    }
  });
});

describe("production batches", () => {
  it("batches list (active first) and the batch card; cost only for the owner", async () => {
    const list = await bot.send(bot.staffChat, ev.callback("s:b", 30));
    expect(plain(joined(list.actions))).toMatch(/PB-\d{4}-0001 · У виробництві/);
    const all = await listBatches(env.handle.db, {}, { today: "2026-12-02", includeCosts: true, limit: 50 });
    const closed = all.rows.find((b) => b.status === "closed" && b.cost?.total);
    expect(closed).toBeTruthy();
    const staffCard = await bot.send(bot.staffChat, ev.callback(`s:bat:${closed!.id}`, 31));
    expect(plain(joined(staffCard.actions))).toContain(closed!.number);
    expect(plain(joined(staffCard.actions))).not.toContain("Собівартість");
    expect(plain(joined(staffCard.actions))).not.toMatch(/UAH|EUR/);
    const ownerCard = await bot.send(bot.ownerChat, ev.callback(`s:bat:${closed!.id}`, 32));
    const ownerText = plain(joined(ownerCard.actions));
    expect(ownerText).toContain("Собівартість (лише власнику)");
    const detail = await getBatchDetail(env.handle.db, closed!.id, { today: "2026-12-02", includeCosts: true });
    expect(detail!.costs!.summary.total).toBe(closed!.cost!.total);
    expect(ownerText).toMatch(/13\s?675,00/);
    expect(await lastJournal(env)).toMatchObject({ action: "s.bat", targetType: "production_batch", targetId: closed!.id });
  });

  it("an in-production batch card offers «📥 Прийняти з партії» to anyone with warehouse.receive", async () => {
    const list = await listBatches(env.handle.db, { statuses: ["in_production"] }, { today: "2026-12-02", limit: 5 });
    const card = await bot.send(bot.staffChat, ev.callback(`s:bat:${list.rows[0]!.id}`, 33));
    expect(buttons(card.actions).map((b) => b.text)).toContain("📥 Прийняти з партії");
    expect(plain(joined(card.actions))).toContain("У виробництві:");
  });
});

describe("text commands through the core", () => {
  it("«низькі залишки», «партії», «матеріали» open the same screens as the buttons (journal = route)", async () => {
    for (const [text, action] of [
      ["Покажи низькі залишки", "s.low"],
      ["партії", "s.b"],
      ["пакувальні матеріали", "s.mat"],
    ] as const) {
      const r = await bot.send(bot.ownerChat, ev.text(text));
      expect(r.outcome, text).toBe("ok");
      expect((await lastJournal(env)).action, text).toBe(action);
    }
  });

  it("an unknown phrase still gets the hint (interpreter returns null)", async () => {
    const r = await bot.send(bot.ownerChat, ev.text("розкажи анекдот"));
    expect(r.outcome).toBe("invalid");
    expect(joined(r.actions)).toContain("Не зрозумів");
    expect((await journalRows(env, 1))[0]!.action).toBe("text.unknown");
  });
});
