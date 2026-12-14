/**
 * Етап 8, фінальний огляд B7 (варіант «а» ведучого) — через СПРАВЖНІ екрани бота (демо, PGlite; PostgreSQL — з
 * TEST_DATABASE_URL), стенд tests/stage8/warehouse/helpers.ts:
 * - нове значення поля доставки (order.update_field — персональні дані покупця): у завершеному стані (done; cancelled —
 *   кнопкою й /cancel; expired; failed) payload = {} і payload_sha256 = sha256("{}") — у тій самій інструкції, що перехід;
 * - дія без персональних даних (production.create): payload лишається — повтор того самого підтвердження (повтор
 *   завдання) отримує «already_created» (S8-2B); 24-годинне очищення прибирає й цей payload;
 * - класифікація: серед зареєстрованих дій персональні дані в payload має лише order.update_field.
 * Дані вигадані (демо-база).
 */
import { count, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { messengerConfirmations, orders, productionBatches } from "~/db/schema";
import { canonicalJson, sha256Hex } from "~/modules/commands/journal.server";
import { MESSENGER_LIMITS } from "~/modules/messenger/constants";
import { runConfirmedAction } from "~/modules/messenger/core.server";
import { CLEARED_PAYLOAD_SHA256, PERSONAL_DATA_PAYLOAD_ACTIONS, purgeMessenger } from "~/modules/messenger/journal.server";
import { listActions } from "~/modules/messenger/registry";
import { registerBuiltinScreens } from "~/modules/messenger/screens/index.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import { confirmationIdOf, confirmationRowOf, createBotHarness, ev, joined, plain, type BotHarness } from "../warehouse/helpers";

let env: TestEnv;
let bot: BotHarness;

beforeAll(async () => {
  env = await createTestEnv();
  bot = await createBotHarness(env, { chatPrefix: "7013" });
}, 180_000);
afterAll(async () => {
  await env?.close();
});

const CLEARED = { payload: {}, payloadSha256: CLEARED_PAYLOAD_SHA256 };

/** Перегляд зміни поля доставки → id підтвердження (payload поки з новим значенням). */
async function editPreview(field: string, value: string): Promise<string> {
  const orderId = await env.orderId("#1004");
  await bot.send(bot.ownerChat, ev.callback(`o:edf:${orderId}:${field}`, 1));
  const preview = await bot.send(bot.ownerChat, ev.text(value));
  expect(preview.outcome).toBe("confirmation_required");
  const id = confirmationIdOf(preview.actions);
  expect(await confirmationRowOf(env, id)).toMatchObject({ action: "order.update_field", status: "pending", payload: { orderId, field, value } });
  return id;
}

describe("B7: personal data in confirmation payloads is cleared at the final state; other payloads stay for a replay", () => {
  it("order.update_field done → payload {} and sha256(\"{}\") (the order itself is changed)", async () => {
    const id = await editPreview("postalCode", "69001");
    const done = await bot.send(bot.ownerChat, ev.callback(`cf:y:${id}`, 2));
    expect(done.outcome).toBe("ok");
    expect(await confirmationRowOf(env, id)).toMatchObject({ status: "done", ...CLEARED });
    const [order] = await env.handle.db.select({ postal: orders.shipPostalCode }).from(orders).where(eq(orders.orderNumber, "#1004"));
    expect(order?.postal).toBe("69001");
  });

  it("order.update_field cancelled with «✖️ Скасувати» or /cancel, expired, failed → payload {} and sha256(\"{}\")", async () => {
    const byButton = await editPreview("city", "Fictional City");
    await bot.send(bot.ownerChat, ev.callback(`cf:n:${byButton}`, 3));
    expect(await confirmationRowOf(env, byButton)).toMatchObject({ status: "cancelled", ...CLEARED });

    const byCommand = await editPreview("address2", "Apt 7");
    const cancel = await bot.send(bot.ownerChat, ev.command("cancel"));
    expect(joined(cancel.actions)).toContain("Скасовано — нічого не змінено.");
    expect(await confirmationRowOf(env, byCommand)).toMatchObject({ status: "cancelled", ...CLEARED });

    const late = await editPreview("phone", "+49 30 0000000");
    bot.time.advance(MESSENGER_LIMITS.confirmationTtlMs + 1_000);
    expect((await bot.send(bot.ownerChat, ev.callback(`cf:y:${late}`, 4))).outcome).toBe("expired");
    expect(await confirmationRowOf(env, late)).toMatchObject({ status: "expired", ...CLEARED });

    // Замовлення змінилося після перегляду → «Дані змінилися», підтвердження failed — теж без введеного значення.
    const stale = await editPreview("contactPhone", "+49 30 1111111");
    await env.handle.db.update(orders).set({ version: sql`${orders.version} + 1` }).where(eq(orders.orderNumber, "#1004"));
    const r = await bot.send(bot.ownerChat, ev.callback(`cf:y:${stale}`, 5));
    expect(r.outcome).not.toBe("ok");
    expect(await confirmationRowOf(env, stale)).toMatchObject({ status: "failed", ...CLEARED });
    expect(JSON.stringify(await env.handle.db.select().from(messengerConfirmations).where(eq(messengerConfirmations.action, "order.update_field")))).not.toMatch(
      /Fictional City|Apt 7|0000000|1111111|69001/,
    );
  });

  it("production.create (no personal data): the payload stays, a re-run of the SAME confirmation → «already_created»; the 24 h purge clears it", async () => {
    const batches = async () => Number((await env.handle.db.select({ n: count() }).from(productionBatches))[0]?.n ?? 0);
    const before = await batches();
    await bot.send(bot.ownerChat, ev.callback("s:nb", 6));
    await bot.send(bot.ownerChat, ev.text("тримач білий"));
    await bot.send(bot.ownerChat, ev.text("25"));
    const confirm = await bot.send(bot.ownerChat, ev.text("31.12.2030"));
    expect(plain(joined(confirm.actions))).toContain("Створити виробничу партію?");
    const id = confirmationIdOf(confirm.actions);
    const pending = await confirmationRowOf(env, id);
    expect((await bot.send(bot.ownerChat, ev.callback(`cf:y:${id}`, 7))).outcome).toBe("ok");
    expect(await batches()).toBe(before + 1);
    const done = await confirmationRowOf(env, id);
    expect(done).toMatchObject({ status: "done", resultCode: "created", payload: pending.payload, payloadSha256: sha256Hex(canonicalJson(pending.payload)) });
    expect(done.payloadSha256).not.toBe(CLEARED_PAYLOAD_SHA256);

    // Повтор завдання для того самого підтвердження (S8-2B): та сама партія, «already_created».
    await env.handle.db.update(messengerConfirmations).set({ status: "executing", finishedAt: null }).where(eq(messengerConfirmations.id, id));
    await runConfirmedAction(bot.deps, id);
    expect(await confirmationRowOf(env, id)).toMatchObject({ status: "done", resultCode: "already_created", payload: pending.payload });
    expect(await batches()).toBe(before + 1);

    // Щоденне очищення через 24 год після завершення — payload і хеш прибрано й тут.
    const finishedAt = (await confirmationRowOf(env, id)).finishedAt!;
    await purgeMessenger(env.handle.db, new Date(finishedAt.getTime() + (MESSENGER_LIMITS.confirmationPayloadRetentionHours + 1) * 60 * 60 * 1000));
    expect(await confirmationRowOf(env, id)).toMatchObject(CLEARED);
  });

  it("classification: of all registered bot actions only order.update_field carries personal data in its payload", () => {
    registerBuiltinScreens();
    // Payload решти дій — лише id, коди, переліки, кількості, дати (без даних покупця):
    const withoutPersonalData = [
      "bulk.revalidate", // operationId, idsSha256, version
      "bulk.waybills", // operationId, idsSha256, version
      "doc.bulk_invoices", // from
      "doc.bulk_labels", // from
      "doc.send", // orderId, kind
      "finance.export", // dataset, format, from, to
      "link.logout", // linkId
      "order.resync", // orderId
      "order.validate", // orderId
      "picking.pack", // orderId, materialsKey (відбиток плану матеріалів: id і кількості)
      "problem.resolve", // issueId
      "production.create", // variantId, quantity, plannedReadyDate, title (товару)
      "tracking.refresh", // shipmentId
      "warehouse.receive_material", // materialId, code, quantity
      "warehouse.receive_production", // batchId, batchNumber, lines (sku / barcode, кількості)
      "warehouse.receive_stock", // variantId, quantity, reason, sku / barcode
      "waybill.cancel", // shipmentId
      "waybill.create", // orderId
      "waybill.reissue", // shipmentId
    ];
    expect(PERSONAL_DATA_PAYLOAD_ACTIONS).toEqual(["order.update_field"]);
    // Нова дія → свідоме рішення: сюди (без персональних даних) або в PERSONAL_DATA_PAYLOAD_ACTIONS.
    expect(listActions().map((a) => a.name).sort()).toEqual([...withoutPersonalData, ...PERSONAL_DATA_PAYLOAD_ACTIONS].sort());
  });
});
