/**
 * Бот: накладна, зроблена поза застосунком (shipments/external-waybills.server.ts). Через справжнє ядро й симулятор:
 * тверда причина без кнопки підтвердження, замаскований номер, дозволити другу накладну з Telegram не можна. Дані вигадані.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { messengerConfirmations, shipments } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { recordExternalWaybills } from "~/modules/finance/core/waybills.server";
import { validateOrderById } from "~/modules/orders/workflow.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import { DEMO_OWNER, setPolicy } from "../core/helpers";
import { buttonsOf, harness, plain, type BotChat, type SimOut } from "./helpers";

let env: TestEnv;
let owner: BotChat;
const FOUND = "20450000000077";
const LATER = "20450000000088";

const fromShopify = (orderId: string, number: string) =>
  env.handle.db.transaction((tx) => recordExternalWaybills(tx, SYSTEM_ACTOR, { orderId, source: "shopify_fulfillment", numbers: [{ number }] }));
const shipmentsOf = (orderId: string) => env.handle.db.select().from(shipments).where(eq(shipments.orderId, orderId));
const confirmButton = (m: SimOut) => buttonsOf(m).find(([, data]) => data.startsWith("cf:y:"))?.[1];
const expectRefusal = (m: SimOut, number: string) => {
  const text = plain(m.html);
  expect(text).toContain("вже є накладна, створена поза застосунком");
  expect(text).toContain(`••••${number.slice(-4)}`);
  expect(text).not.toContain(number);
};

beforeAll(async () => {
  env = await createTestEnv();
  const h = harness(env);
  owner = await h.link(DEMO_OWNER, "sim-external-owner");
  await setPolicy(env, { personalData: "on_request" });
}, 120_000);
afterAll(async () => {
  await env?.close();
});

describe("bot: a waybill made outside the app", () => {
  it("paid and validated orders → the reason with a masked number, no confirm button", async () => {
    const [paid, validated] = [await env.orderId("#1001"), await env.orderId("#1009")];
    await validateOrderById(env.ctx(SYSTEM_ACTOR), validated, "manual");
    for (const id of [paid, validated]) {
      await fromShopify(id, FOUND);
      await owner.tap(`w:new:${id}`, null);
      const m = await owner.latest();
      expectRefusal(m, FOUND);
      expect(confirmButton(m)).toBeUndefined();
      expect(await shipmentsOf(id)).toEqual([]);
    }
    expect(await env.handle.db.select().from(messengerConfirmations)).toEqual([]);
  });

  it("the number arrives after the confirmation screen → «Yes» does not create a waybill", async () => {
    const id = await env.orderId("#1012");
    await validateOrderById(env.ctx(SYSTEM_ACTOR), id, "manual");
    await owner.tap(`w:new:${id}`, null);
    const confirm = await owner.last();
    const yes = confirmButton(confirm);
    expect(yes, plain(confirm.html)).toBeDefined();
    await fromShopify(id, LATER);
    await owner.tap(yes!, confirm.messageId);
    expectRefusal(await owner.message(confirm.messageId), LATER);
    expect(await shipmentsOf(id)).toEqual([]);
  });

  it("«Create all»: such orders are listed with the reason and are not part of the operation", async () => {
    await owner.tap("w:all", null);
    const text = plain((await owner.latest()).html);
    expect(text).toContain("Уже є накладна, створена поза застосунком");
    expect(text).not.toContain(FOUND);
    expect(text).not.toContain(LATER);
  });
});
