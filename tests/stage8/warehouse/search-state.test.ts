/**
 * Етап 8, фінальний огляд — C3 / E1 (частина складу) і B3 (фінансові екрани): СПРАВЖНЄ ядро, демо-каталог (PGlite;
 * PostgreSQL — з TEST_DATABASE_URL). Дані вигадані; Telegram не викликається.
 *
 *  - Текстова команда пошуку залишків, що нічого не знайшла («Скільки залишилося чорних бугелів G4?» — у демо-каталозі
 *    немає G4), НЕ ставить стан «пошук залишків»: наступні фрази власника працюють («Скільки ми заробили сьогодні?» —
 *    фінансовий підсумок, «Надішли всі інвойси», «Покажи проблемні замовлення»). Відповідь повторює СЛОВА
 *    користувача («чорних бугелів G4»), а не основи для збігу («бугел»), і пропонує кнопку явного пошуку.
 *  - Явний пошук кнопкою «📦 Залишки (пошук)» (s:q): нічого не знайдено → стан лишається, відповідь пояснює /cancel;
 *    /cancel його знімає.
 *  - Фінанси: нове повідомлення розділу (команда, фраза) — з protect; натискання кнопки — редагування того самого
 *    повідомлення.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { messengerLinks } from "~/db/schema";
import { getActiveLinkByAddress } from "~/modules/messenger/links.server";
import { stateFromRow } from "~/modules/messenger/state.server";
import type { OutAction } from "~/modules/messenger/types";
import { createTestEnv, type TestEnv } from "../../helpers";
import { journalRows } from "../core/helpers";
import { buttons, createBotHarness, ev, joined, plain, type BotHarness } from "./helpers";

let env: TestEnv;
let bot: BotHarness;

beforeAll(async () => {
  env = await createTestEnv();
  bot = await createBotHarness(env);
}, 180_000);
afterAll(async () => {
  await env?.close();
});

/** Рядок журналу вхідного оновлення (не фонової дії, що могла виконатися слідом у демо). */
async function inboundJournal() {
  const rows = await journalRows(env, 10);
  const row = rows.find((r) => r.kind === "text" || r.kind === "command" || r.kind === "callback");
  expect(row).toBeTruthy();
  return row!;
}

async function stateOf(chat: string) {
  const link = await getActiveLinkByAddress(env.handle.db, "telegram", chat);
  return stateFromRow(link!, bot.time.now());
}

const messages = (actions: readonly OutAction[]) => actions.filter((a): a is Extract<OutAction, { kind: "message" }> => a.kind === "message");

describe("C3 / E1: a stock text command that finds nothing does not trap the chat", () => {
  it("owner's sequence on the demo: G4 → not found (own words, no state) → «Скільки ми заробили сьогодні?» → finance summary (protected) → invoices → problem orders", async () => {
    const g4 = await bot.send(bot.ownerChat, ev.text("Скільки залишилося чорних бугелів G4?"));
    expect(g4.outcome).toBe("not_found");
    const g4Text = plain(joined(g4.actions));
    expect(g4Text).toContain("Нічого не знайдено за запитом «чорних бугелів G4»");
    expect(g4Text).not.toMatch(/бугел(?![іь])/);
    expect(g4Text).not.toContain("/cancel");
    expect(buttons(g4.actions).map((b) => b.callback)).toContain("s:q");
    expect(messages(g4.actions).some((m) => m.forceReply)).toBe(false);
    expect(await stateOf(bot.ownerChat)).toBeNull();
    expect(await inboundJournal()).toMatchObject({ action: "s.find", outcome: "not_found", kind: "text" });

    const money = await bot.send(bot.ownerChat, ev.text("Скільки ми заробили сьогодні?"));
    expect(money.outcome).toBe("ok");
    expect(await inboundJournal()).toMatchObject({ action: "f.sum", outcome: "ok", kind: "text" });
    const summary = messages(money.actions);
    expect(summary).toHaveLength(1);
    expect(plain(summary[0]!.html)).toContain("💰 Сьогодні");
    expect(plain(summary[0]!.html)).not.toContain("Нічого не знайдено");
    // B3: фінансові дані — нове повідомлення з protect (заборона пересилання й збереження).
    expect(summary[0]!.protect).toBe(true);

    const invoices = await bot.send(bot.ownerChat, ev.text("Надішли всі інвойси"));
    const invJournal = await inboundJournal();
    expect(invJournal.action).toMatch(/^w\./);
    expect(["invalid", "error", "forbidden"]).not.toContain(invoices.outcome);
    expect(plain(joined(invoices.actions))).not.toMatch(/Нічого не знайдено за запитом|Пошук залишків/);

    const problems = await bot.send(bot.ownerChat, ev.text("Покажи проблемні замовлення"));
    expect(problems.outcome).toBe("ok");
    expect(await inboundJournal()).toMatchObject({ action: "o.prob", outcome: "ok" });
    expect(plain(joined(problems.actions))).toContain("Проблемні замовлення");
    expect(await stateOf(bot.ownerChat)).toBeNull();
  });

  it("the explicit «📦 Залишки (пошук)» flow (s:q) keeps the search state when nothing is found: the reply echoes the query and says how to cancel; /cancel ends it", async () => {
    await bot.send(bot.ownerChat, ev.callback("s:q", 40));
    const none = await bot.send(bot.ownerChat, ev.text("неіснуючийтовар синій"));
    expect(none.outcome).toBe("not_found");
    const text = plain(joined(none.actions));
    expect(text).toContain("Нічого не знайдено за запитом «неіснуючийтовар синій»");
    expect(text).toContain("/cancel, щоб скасувати пошук");
    expect(messages(none.actions).some((m) => m.forceReply)).toBe(true);
    expect(await stateOf(bot.ownerChat)).toMatchObject({ ns: "s", step: "find" });

    // Знайдено кілька — рядок «за запитом» теж словами користувача.
    const list = await bot.send(bot.ownerChat, ev.text("грипси"));
    expect(plain(joined(list.actions))).toContain("За запитом «грипси» знайдено 2 позиції");

    await bot.send(bot.ownerChat, ev.callback("s:q", 41));
    await bot.send(bot.ownerChat, ev.text("неіснуючийтовар"));
    expect(await stateOf(bot.ownerChat)).toMatchObject({ ns: "s", step: "find" });
    const cancelled = await bot.send(bot.ownerChat, ev.command("cancel"));
    expect(joined(cancelled.actions)).toContain("Скасовано");
    expect(await stateOf(bot.ownerChat)).toBeNull();
  });

  it("English chat: the not-found reply of a text command echoes the user's own words in “ ” quotes (no stems, no « »)", async () => {
    const link = await getActiveLinkByAddress(env.handle.db, "telegram", bot.staffChat);
    await env.handle.db.update(messengerLinks).set({ locale: "en" }).where(eq(messengerLinks.id, link!.id));
    try {
      const none = await bot.send(bot.staffChat, ev.text("How many black holders are left?"));
      expect(none.outcome).toBe("not_found");
      const text = plain(joined(none.actions));
      expect(text).toContain("Nothing found for “black holders”");
      expect(text).not.toMatch(/[«»]/);
      expect(await stateOf(bot.staffChat)).toBeNull();
    } finally {
      await env.handle.db.update(messengerLinks).set({ locale: "uk" }).where(eq(messengerLinks.id, link!.id));
    }
  });
});

describe("B3: finance section messages are protected", () => {
  it("/finance and a text phrase open the section in a NEW protected message; buttons then edit that same message", async () => {
    const home = await bot.send(bot.ownerChat, ev.command("finance"));
    expect(home.outcome).toBe("ok");
    const homeMsg = messages(home.actions);
    expect(homeMsg).toHaveLength(1);
    expect(homeMsg[0]!.protect).toBe(true);

    const week = await bot.send(bot.ownerChat, ev.callback("f:sum:week", 77));
    const edit = week.actions.find((a) => a.kind === "edit");
    expect(edit && edit.kind === "edit" ? edit.messageId : null).toBe(77);
    expect(messages(week.actions)).toHaveLength(0);

    const ask = await bot.send(bot.ownerChat, ev.callback("f:ord", 78));
    const askMsg = messages(ask.actions);
    expect(askMsg.every((m) => m.protect === true)).toBe(true);
    const order = await bot.send(bot.ownerChat, ev.text("1001"));
    const orderMsg = messages(order.actions);
    expect(orderMsg.length).toBeGreaterThan(0);
    expect(orderMsg.every((m) => m.protect === true)).toBe(true);
  });
});
