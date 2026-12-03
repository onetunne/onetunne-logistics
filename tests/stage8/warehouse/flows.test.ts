/**
 * Етап 8 (S8-2B): зміни складу з бота — ЛИШЕ через підтвердження (docs/stage8-design.md §5.4, §8.3), справжнє ядро
 * (демо, PGlite; PostgreSQL — з TEST_DATABASE_URL):
 *  - нова партія: товар → кількість → дата → підтвердження → createBatch; подвійне «Підтвердити» → одна партія; повторне
 *    виконання ТОГО САМОГО підтвердження (імітація повтору завдання) → «already_created», партія одна;
 *  - приймання на склад / з партії (позиція і «все, що лишилося») / матеріалів: до «Підтвердити» нічого не змінено;
 *    operationId команди = id підтвердження (ключ руху / ключ надходження); повторне виконання того самого
 *    підтвердження → «replay», рух один, залишок не змінено вдруге; журнал аудиту з via = telegram.
 */
import { and, count, eq, like, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLog, inventoryMovements, messengerConfirmations, productionBatchLines, productionBatches, productionReceipts } from "~/db/schema";
import { processInbound, runConfirmedAction } from "~/modules/messenger/core.server";
import { listMaterials } from "~/modules/packaging/materials.server";
import { getBatchDetail, listBatches } from "~/modules/production/queries.server";
import { getStockItemCard, listStock } from "~/modules/warehouse/stock.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import { envelope, lastJournal } from "../core/helpers";
import { buttons, confirmationIdOf, confirmationRowOf, createBotHarness, ev, joined, plain, press, type BotHarness } from "./helpers";

let env: TestEnv;
let bot: BotHarness;

beforeAll(async () => {
  env = await createTestEnv();
  bot = await createBotHarness(env, { chatPrefix: "7004" });
}, 180_000);
afterAll(async () => {
  await env?.close();
});

const db = () => env.handle.db;

async function batchCount(): Promise<number> {
  const [r] = await db().select({ n: count() }).from(productionBatches);
  return Number(r?.n ?? 0);
}

async function movementsWithKey(key: string): Promise<number> {
  const [r] = await db().select({ n: count() }).from(inventoryMovements).where(eq(inventoryMovements.idempotencyKey, key));
  return Number(r?.n ?? 0);
}

async function variant(sku: string) {
  const { rows } = await listStock(db(), {}, { limit: 100 });
  return rows.find((x) => x.sku === sku)!;
}

/** Повтор виконання ТОГО САМОГО підтвердження (як повторне завдання після збою): рядок знову «executing» → ядро. */
async function rerun(id: string): Promise<void> {
  await db().update(messengerConfirmations).set({ status: "executing", finishedAt: null }).where(eq(messengerConfirmations.id, id));
  await runConfirmedAction(bot.deps, id);
}

describe("new production batch (production.create)", () => {
  it("product → quantity → date → confirmation; nothing is created before «Підтвердити»", async () => {
    const before = await batchCount();
    const start = await bot.send(bot.ownerChat, ev.callback("s:nb", 1));
    expect(start.actions.some((a) => a.kind === "message" && a.forceReply)).toBe(true);
    const qty = await bot.send(bot.ownerChat, ev.text("тримач білий"));
    expect(plain(joined(qty.actions))).toContain("Тримач телефону Pro · Білий");
    const bad = await bot.send(bot.ownerChat, ev.text("багато"));
    expect(bad.outcome).toBe("invalid");
    const date = await bot.send(bot.ownerChat, ev.text("25"));
    expect(buttons(date.actions).map((b) => b.text)).toContain("Без дати");
    const confirm = await bot.send(bot.ownerChat, ev.text("31.12.2030"));
    expect(confirm.outcome).toBe("confirmation_required");
    const text = plain(joined(confirm.actions));
    expect(text).toContain("Створити виробничу партію?");
    expect(text).toContain("Кількість: 25");
    expect(text).toContain("31.12.2030");
    expect(await batchCount()).toBe(before);
    const id = confirmationIdOf(confirm.actions);
    expect(await confirmationRowOf(env, id)).toMatchObject({ action: "production.create", status: "pending" });
  });

  it("«Підтвердити» creates ONE batch; a double press and a re-run of the same confirmation create nothing more", async () => {
    const before = await batchCount();
    await bot.send(bot.ownerChat, ev.callback("s:nb", 1));
    await bot.send(bot.ownerChat, ev.text("OT-FK-X"));
    await bot.send(bot.ownerChat, ev.text("40"));
    const confirm = await bot.send(bot.ownerChat, ev.callback("s:nb:nd", 2));
    expect(confirm.outcome).toBe("confirmation_required");
    const id = confirmationIdOf(confirm.actions);

    const done = await bot.send(bot.ownerChat, ev.callback(`cf:y:${id}`, 3));
    expect(done.outcome).toBe("ok");
    expect(plain(joined(done.actions))).toMatch(/Партію створено[\s\S]*Номер: PB-\d{4}-\d{4}/);
    expect(await batchCount()).toBe(before + 1);
    const row = await confirmationRowOf(env, id);
    expect(row).toMatchObject({ status: "done", resultCode: "created" });
    const [batch] = await db().select().from(productionBatches).where(like(productionBatches.notes, `%${id}%`));
    expect(batch).toMatchObject({ status: "planned", plannedReadyDate: null, createdBy: "demo-owner" });
    const lines = await db().select().from(productionBatchLines).where(eq(productionBatchLines.batchId, batch!.id));
    expect(lines.map((l) => l.quantityOrdered)).toEqual([40]);
    expect(lines[0]!.unitCost).toBeNull();
    expect(await lastJournal(env)).toMatchObject({ action: "production.create", outcome: "ok", targetType: "production_batch", targetId: batch!.id });

    // Подвійне натискання: CAS підтвердження — нічого не повторюється.
    const again = await bot.send(bot.ownerChat, ev.callback(`cf:y:${id}`, 3));
    expect(joined(again.actions)).toContain("вже оброблено");
    expect(await batchCount()).toBe(before + 1);

    // Повтор того самого підтвердження (як повторне завдання): партія з цим id у нотатці вже є — нової не створено.
    await rerun(id);
    expect(await batchCount()).toBe(before + 1);
    expect((await confirmationRowOf(env, id)).resultCode).toBe("already_created");
  });
});

describe.skipIf(!process.env.TEST_DATABASE_URL)("PostgreSQL: simultaneous «Підтвердити» presses", () => {
  it("6 parallel presses on one production.create confirmation → exactly one batch (CAS pending → executing)", async () => {
    await bot.send(bot.ownerChat, ev.callback("s:nb", 1));
    await bot.send(bot.ownerChat, ev.text("OT-GR-GRY"));
    await bot.send(bot.ownerChat, ev.text("12"));
    const confirm = await bot.send(bot.ownerChat, ev.callback("s:nb:nd", 2));
    const id = confirmationIdOf(confirm.actions);
    const before = await batchCount();
    bot.time.advance(1_000);
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => processInbound(bot.deps, envelope(bot.ownerChat, ev.callback(`cf:y:${id}`, 90 + i), { at: bot.time.now() }))),
    );
    expect(results.filter((r) => r.outcome === "ok")).toHaveLength(1);
    expect(await batchCount()).toBe(before + 1);
    expect((await confirmationRowOf(env, id)).status).toBe("done");
  });
});

describe("receive into stock (warehouse.receive_stock)", () => {
  it("staff: item → quantity → reason → preview + confirmation; stock unchanged until confirmed; operationId = confirmation id", async () => {
    const row = await variant("OT-PH-BLK");
    const before = (await getStockItemCard(db(), row.variantId))!;
    const menu = await bot.send(bot.staffChat, ev.callback("s:rcv", 1));
    expect(buttons(menu.actions).map((b) => b.text)).toEqual(expect.arrayContaining(["📦 Товар на склад", "🏭 З виробничої партії", "🧴 Матеріали"]));
    await bot.send(bot.staffChat, ev.callback("s:rcv:st", 2));
    await bot.send(bot.staffChat, ev.text("OT-PH-BLK"));
    const reason = await bot.send(bot.staffChat, ev.text("5"));
    const confirm = await bot.send(bot.staffChat, ev.callback(press(reason.actions, "Закупівля"), 3));
    expect(confirm.outcome).toBe("confirmation_required");
    expect(plain(joined(confirm.actions))).toContain(`${before.available} → ${before.available + 5}`);
    expect((await getStockItemCard(db(), row.variantId))!.onHand).toBe(before.onHand);

    const id = confirmationIdOf(confirm.actions);
    const done = await bot.send(bot.staffChat, ev.callback(`cf:y:${id}`, 4));
    expect(done.outcome).toBe("ok");
    expect((await getStockItemCard(db(), row.variantId))!.onHand).toBe(before.onHand + 5);
    expect(await movementsWithKey(`manual:${id}`)).toBe(1);
    expect((await confirmationRowOf(env, id)).resultCode).toBe("received");
    const audits = await db()
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "warehouse.command_executed"), sql`${auditLog.details}->>'via' = 'telegram'`));
    expect(audits.length).toBeGreaterThan(0);

    // Повтор того самого підтвердження: команда впізнає operationId → «replay», рух один, залишок той самий.
    await rerun(id);
    expect(await movementsWithKey(`manual:${id}`)).toBe(1);
    expect((await getStockItemCard(db(), row.variantId))!.onHand).toBe(before.onHand + 5);
    expect((await confirmationRowOf(env, id)).resultCode).toBe("replay");
  });

  it("«Скасувати» changes nothing", async () => {
    const row = await variant("OT-GR-BLK");
    const before = (await getStockItemCard(db(), row.variantId))!.onHand;
    await bot.send(bot.staffChat, ev.callback(`s:rcv:st:${row.variantId}`, 5));
    const reason = await bot.send(bot.staffChat, ev.text("3 шт"));
    const confirm = await bot.send(bot.staffChat, ev.callback(press(reason.actions, "Знахідка"), 6));
    const id = confirmationIdOf(confirm.actions);
    const cancelled = await bot.send(bot.staffChat, ev.callback(`cf:n:${id}`, 7));
    expect(joined(cancelled.actions)).toContain("нічого не змінено");
    expect((await getStockItemCard(db(), row.variantId))!.onHand).toBe(before);
    expect(await movementsWithKey(`manual:${id}`)).toBe(0);
  });
});

describe("receive from a production batch (warehouse.receive_production)", () => {
  it("one line: good + defective → confirmation → receipt keyed by the confirmation id; re-run → replay", async () => {
    const { rows } = await listBatches(db(), { statuses: ["in_production"] }, { today: "2026-12-02", limit: 5 });
    const batch = rows[0]!;
    const list = await bot.send(bot.staffChat, ev.callback("s:rcv:b", 10));
    const options = await bot.send(bot.staffChat, ev.callback(press(list.actions, batch.number), 11));
    expect(buttons(options.actions).map((b) => b.text).some((t) => t.startsWith("✅ Усе, що лишилося"))).toBe(true);
    const lineButton = buttons(options.actions).find((b) => b.callback?.startsWith(`s:rcv:bl:${batch.id}:`))!;
    await bot.send(bot.staffChat, ev.callback(lineButton.callback!, 12));
    await bot.send(bot.staffChat, ev.text("10"));
    const confirm = await bot.send(bot.staffChat, ev.text("2"));
    expect(confirm.outcome).toBe("confirmation_required");
    expect(plain(joined(confirm.actions))).toContain("не скасовується");
    const id = confirmationIdOf(confirm.actions);
    expect(await db().select().from(productionReceipts).where(eq(productionReceipts.idempotencyKey, id))).toHaveLength(0);

    await bot.send(bot.staffChat, ev.callback(`cf:y:${id}`, 13));
    const receipts = await db().select().from(productionReceipts).where(eq(productionReceipts.idempotencyKey, id));
    expect(receipts).toHaveLength(1);
    const detail = (await getBatchDetail(db(), batch.id, { today: "2026-12-02" }))!;
    expect(detail.totals.received).toBe(batch.totals.received + 10);
    expect(detail.totals.defective).toBe(batch.totals.defective + 2);
    expect(await lastJournal(env)).toMatchObject({ action: "warehouse.receive_production", outcome: "ok", targetType: "production_batch", targetId: batch.id });

    await rerun(id);
    expect(await db().select().from(productionReceipts).where(eq(productionReceipts.idempotencyKey, id))).toHaveLength(1);
    expect((await getBatchDetail(db(), batch.id, { today: "2026-12-02" }))!.totals.received).toBe(batch.totals.received + 10);
    expect((await confirmationRowOf(env, id)).resultCode).toBe("replay");
  });

  it("«everything left» receives the remainder; afterwards the batch has nothing left to receive", async () => {
    const { rows } = await listBatches(db(), { statuses: ["in_production", "partially_received"] }, { today: "2026-12-02", limit: 5 });
    const batch = rows[0]!;
    const confirm = await bot.send(bot.ownerChat, ev.callback(`s:rcv:br:${batch.id}`, 14));
    expect(confirm.outcome).toBe("confirmation_required");
    const id = confirmationIdOf(confirm.actions);
    await bot.send(bot.ownerChat, ev.callback(`cf:y:${id}`, 15));
    const detail = (await getBatchDetail(db(), batch.id, { today: "2026-12-02" }))!;
    expect(detail.totals.remaining).toBe(0);
    expect(detail.batch.status).toBe("received");
    const options = await bot.send(bot.ownerChat, ev.callback(`s:rcv:b:${batch.id}`, 16));
    expect(plain(joined(options.actions))).toContain("не лишилося");
  });
});

describe("receive packaging materials (warehouse.receive_material)", () => {
  it("material → quantity → confirmation → movement manual:<confirmation>:<material>; re-run → replay", async () => {
    const { rows } = await listMaterials(db(), { activity: "active" }, { includeCosts: false });
    const box = rows.find((m) => m.code === "box_s")!;
    const list = await bot.send(bot.staffChat, ev.callback("s:rcv:m", 20));
    await bot.send(bot.staffChat, ev.callback(press(list.actions, "Коробка S"), 21));
    const confirm = await bot.send(bot.staffChat, ev.text("100"));
    expect(confirm.outcome).toBe("confirmation_required");
    expect(plain(joined(confirm.actions))).toContain(`${box.onHand} → ${box.onHand + 100}`);
    const id = confirmationIdOf(confirm.actions);
    await bot.send(bot.staffChat, ev.callback(`cf:y:${id}`, 22));
    const key = `manual:${id}:${box.id}`;
    expect(await movementsWithKey(key)).toBe(1);
    const after = (await listMaterials(db(), { ids: [box.id], activity: "all" }, { includeCosts: false })).rows[0]!;
    expect(after.onHand).toBe(box.onHand + 100);
    await rerun(id);
    expect(await movementsWithKey(key)).toBe(1);
    expect((await listMaterials(db(), { ids: [box.id], activity: "all" }, { includeCosts: false })).rows[0]!.onHand).toBe(box.onHand + 100);
  });
});
