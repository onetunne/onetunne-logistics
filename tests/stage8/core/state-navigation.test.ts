/**
 * Етап 8, фінальний огляд (C3 / E1): стан розмови не перехоплює фрази інших розділів — через СПРАВЖНІ екрани бота (демо,
 * PGlite; PostgreSQL — з TEST_DATABASE_URL), стенд tests/stage8/warehouse/helpers.ts:
 * - пошук залишків («🔎 Пошук», крок-запит): «Скільки ми заробили сьогодні?» → фінанси, «Покажи проблемні замовлення» →
 *   замовлення (стан скасовано); назва товару — пошуку; номер окремим повідомленням — теж пошуку (може бути артикулом);
 * - працівник у пошуку: фінансова фраза → «лише власнику», не пошук;
 * - кроки-значення лишаються своїм обробникам: редагування поля доставки (адреси зі словами інших розділів, індекс,
 *   телефони), кількість приймання й нової партії, номер у «Прибутку замовлення», час звіту «2130».
 * Дані вигадані (демо-база).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getActiveLinkByAddress } from "~/modules/messenger/links.server";
import { getConversationState } from "~/modules/messenger/state.server";
import { listStock } from "~/modules/warehouse/stock.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import { lastJournal } from "./helpers";
import { buttons, createBotHarness, ev, joined, plain, type BotHarness } from "../warehouse/helpers";

let env: TestEnv;
let bot: BotHarness;

beforeAll(async () => {
  env = await createTestEnv();
  bot = await createBotHarness(env, { chatPrefix: "7012" });
}, 180_000);
afterAll(async () => {
  await env?.close();
});

async function stateOf(chat: string) {
  const link = (await getActiveLinkByAddress(env.handle.db, "telegram", chat))!;
  return getConversationState(env.handle.db, link.id, bot.time.now());
}

describe("conversation state vs navigation (C3 / E1) — real screens", () => {
  it("stock search («🔎 Пошук»): a phrase of ANOTHER section opens that section and ends the search", async () => {
    await bot.send(bot.ownerChat, ev.callback("s:q", 1));
    expect(await stateOf(bot.ownerChat)).toMatchObject({ ns: "s", step: "find" });
    const money = await bot.send(bot.ownerChat, ev.text("Скільки ми заробили сьогодні?"));
    expect(money.outcome).toBe("ok");
    expect(await lastJournal(env)).toMatchObject({ kind: "text", action: "f.sum", outcome: "ok" });
    expect(plain(joined(money.actions))).not.toContain("Нічого не знайдено");
    expect(await stateOf(bot.ownerChat)).toBeNull();

    await bot.send(bot.ownerChat, ev.callback("s:q", 2));
    const problems = await bot.send(bot.ownerChat, ev.text("Покажи проблемні замовлення"));
    expect(await lastJournal(env)).toMatchObject({ kind: "text", action: "o.prob" });
    expect(plain(joined(problems.actions))).not.toContain("Нічого не знайдено");
    expect(await stateOf(bot.ownerChat)).toBeNull();

    await bot.send(bot.ownerChat, ev.callback("s:q", 3));
    await bot.send(bot.ownerChat, ev.text("Надішли всі інвойси"));
    expect((await lastJournal(env)).action).toMatch(/^w\./);
    expect(await stateOf(bot.ownerChat)).toBeNull();
  });

  it("stock search: the product query itself (and a bare number — it may be an SKU) still goes to the search", async () => {
    await bot.send(bot.ownerChat, ev.callback("s:q", 4));
    const found = await bot.send(bot.ownerChat, ev.text("тримач білий"));
    expect((await lastJournal(env)).action).toMatch(/^s\./);
    expect(plain(joined(found.actions))).toContain("Тримач телефону Pro");

    await bot.send(bot.ownerChat, ev.callback("s:q", 5));
    await bot.send(bot.ownerChat, ev.text("1001"));
    const j = await lastJournal(env);
    expect(j.action).toMatch(/^s\./);
    expect(j.action).not.toBe("o.num");
    await bot.send(bot.ownerChat, ev.command("cancel"));
  });

  it("staff in the stock search: a finance phrase → «owner only» (and the search ends), never a product search", async () => {
    await bot.send(bot.staffChat, ev.callback("s:q", 6));
    expect(await stateOf(bot.staffChat)).toMatchObject({ ns: "s", step: "find" });
    const r = await bot.send(bot.staffChat, ev.text("Скільки ми заробили сьогодні?"));
    expect(r.outcome).toBe("forbidden");
    expect(joined(r.actions)).toContain("Доступно лише власнику");
    expect(plain(joined(r.actions))).not.toContain("Нічого не знайдено");
    expect(await stateOf(bot.staffChat)).toBeNull();
  });

  it("editing a delivery field (a VALUE): addresses with other sections' words, postcodes and phones become the new value", async () => {
    const id = await env.orderId("#1004");
    const cases: Array<[string, string]> = [
      ["address1", "Фінансова 7"],
      ["address1", "Warehouse Street 1"],
      ["address2", "Склад 3"],
      ["city", "Звітна 2"],
      ["postalCode", "10115"],
      ["phone", "0671234567"],
      ["contactPhone", "+49 151 2345678"],
    ];
    for (const [field, value] of cases) {
      await bot.send(bot.ownerChat, ev.callback(`o:edf:${id}:${field}`, 9));
      expect(await stateOf(bot.ownerChat)).toMatchObject({ ns: "o", step: "edit", data: { field } });
      const r = await bot.send(bot.ownerChat, ev.text(value));
      expect(r.outcome, `${field} = ${value}`).toBe("confirmation_required");
      expect(plain(joined(r.actions)), `${field} = ${value}`).toContain(`Стане: ${value}`);
      expect(await lastJournal(env)).toMatchObject({ action: "o.input", outcome: "confirmation_required" });
      // /cancel скасовує й це підтвердження (E20) — наступне поле з чистого аркуша.
      const cancel = await bot.send(bot.ownerChat, ev.command("cancel"));
      expect(joined(cancel.actions)).toContain("Скасовано — нічого не змінено.");
    }
  });

  it("finance «order profit» (a number is the value): «1001» → that order's profit, not the order card; another section's phrase leaves", async () => {
    await bot.send(bot.ownerChat, ev.callback("f:ord", 20));
    expect(await stateOf(bot.ownerChat)).toMatchObject({ ns: "f", step: "ord" });
    const r = await bot.send(bot.ownerChat, ev.text("1001"));
    expect(await lastJournal(env)).toMatchObject({ action: "f.o" });
    expect(plain(joined(r.actions))).toContain("Прибуток замовлення");

    await bot.send(bot.ownerChat, ev.callback("f:ord", 21));
    await bot.send(bot.ownerChat, ev.text("Покажи проблемні замовлення"));
    expect(await lastJournal(env)).toMatchObject({ action: "o.prob" });
    expect(await stateOf(bot.ownerChat)).toBeNull();
  });

  it("quantities (receiving, new batch) and the report time «2130» stay with their steps", async () => {
    const { rows } = await listStock(env.handle.db, {}, { limit: 100 });
    const variant = rows.find((x) => x.sku === "OT-PH-BLK")!;
    await bot.send(bot.staffChat, ev.callback(`s:rcv:st:${variant.variantId}`, 30));
    expect(await stateOf(bot.staffChat)).toMatchObject({ ns: "s", step: "rcv_qty" });
    const reason = await bot.send(bot.staffChat, ev.text("150"));
    expect((await lastJournal(env)).action).not.toBe("o.num");
    expect(buttons(reason.actions).map((b) => b.text)).toEqual(expect.arrayContaining([expect.stringContaining("Закупівля")]));
    await bot.send(bot.staffChat, ev.command("cancel"));

    await bot.send(bot.ownerChat, ev.callback("s:nb", 31));
    await bot.send(bot.ownerChat, ev.text("тримач білий"));
    expect(await stateOf(bot.ownerChat)).toMatchObject({ ns: "s", step: "nb_qty" });
    const date = await bot.send(bot.ownerChat, ev.text("1000"));
    expect((await lastJournal(env)).action).not.toBe("o.num");
    expect(buttons(date.actions).map((b) => b.text)).toContain("Без дати");
    await bot.send(bot.ownerChat, ev.command("cancel"));

    await bot.send(bot.ownerChat, ev.callback("n:time:ask", 32));
    expect(await stateOf(bot.ownerChat)).toMatchObject({ ns: "n", step: "time" });
    const saved = await bot.send(bot.ownerChat, ev.text("2130"));
    expect(await lastJournal(env)).toMatchObject({ action: "n.input", outcome: "ok" });
    expect(joined(saved.actions)).toContain("21:30");
  });
});
