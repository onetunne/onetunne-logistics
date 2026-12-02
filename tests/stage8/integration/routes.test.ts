/**
 * Етап 8 (інтеграція ведучого): наскрізні перевірки МІЖ пакетами — справжнє ядро (S8-1A), справжні екрани всіх розділів
 * (S8-2A замовлення й накладні, S8-2B склад / фінанси / текстові команди, S8-3A сповіщення), демо-база з вигаданими
 * даними (#1001…) і симулятор чату. Справжнього Telegram і мережі немає.
 *  1. Кожна команда меню бота (TELEGRAM_BOT_COMMANDS, S8-1B) має маршрут ядра й відповідає без помилки; працівник отримує
 *     «лише власнику» лише для фінансів.
 *  2. Кожен маршрут текстових команд (INTERPRETER_ROUTES) покрито фразою, і кожна фраза веде на робочий екран (без
 *     «не зрозумів» / «недоступно» / помилки); новий маршрут без фрази тут — тест падає.
 *  3. Приклади довідки (INTERPRETER_EXAMPLES uk / en) працюють; працівник не бачить у довідці фінансового прикладу.
 *  4. Кнопки сповіщень (маршрути S8-3A: o:c, o:new, o:prob, s:it, s:low, s:bat, f:o) відкривають екрани S8-2A / S8-2B.
 *  5. Масове створення накладних через бота на СВІЖИХ оплачених замовленнях (типовий ручний режим): «Створи всі накладні»
 *     → «🔍 Перевірити оплачені» → підтвердження → «насос» → знову «Створи всі накладні» → підтвердження → «насос» →
 *     накладні створено; підсумки action_result (S8-3A) обох операцій приходять у той самий чат із кнопкою стану w:bulk,
 *     яка відкривається (фінальний огляд, C1).
 *  6. Документи з персональними даними — лише на явний запит кнопкою: «📄 Документи» є на кожній картці (E5), документ
 *     надсилається з protect і кнопкою «🙈 Приховати», яка видаляє документ; «Надішли всі інвойси» — лише перегляд, файли
 *     — після «📤 Надіслати» (B1 / C2).
 */
import { and, desc, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bulkOperations, messengerConfirmations, messengerJournal, orders, productionBatches, shipments, stockItems } from "~/db/schema";
import { makeT } from "~/i18n";
import { COMMAND_ROUTES } from "~/modules/messenger/core.server";
import { INTERPRETER_EXAMPLES, INTERPRETER_ROUTES, parseCommand } from "~/modules/messenger/interpreter";
import { pumpMessenger } from "~/modules/messenger/pump.server";
import type { InboundResult } from "~/modules/messenger/types";
import { TELEGRAM_BOT_COMMANDS } from "~/modules/telegram/setup.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import { DEMO_OWNER, DEMO_STAFF } from "../core/helpers";
import { harness, plain, type BotChat, type OrdersHarness } from "../orders/helpers";

const T_UK = makeT("uk");
/** Відповіді «не зрозумів» / «розділ недоступний» / «застаріла кнопка» — ознака непрацюючого маршруту. */
const DEAD_ENDS = [T_UK("bot.core.notUnderstood"), T_UK("bot.core.unavailable"), T_UK("bot.core.stale")];
/** Результати, що означають «маршрут не працює» (відмова за правами чи даними — нормальна відповідь екрана). */
const BROKEN: ReadonlyArray<InboundResult["outcome"]> = ["error", "invalid"];

let env: TestEnv;
let h: OrdersHarness;
let owner: BotChat;
let staff: BotChat;

beforeAll(async () => {
  env = await createTestEnv();
  h = harness(env);
  owner = await h.link(DEMO_OWNER, "sim-int-owner");
  staff = await h.link(DEMO_STAFF, "sim-int-staff");
}, 300_000);
afterAll(async () => {
  await env?.close();
});

/** Подія в чаті з попереднім /cancel (покроковий стан попередньої фрази не перехоплює наступну). */
async function fresh(chat: BotChat, send: () => Promise<InboundResult>): Promise<{ r: InboundResult; text: string }> {
  await chat.command("cancel");
  const mark = await chat.mark();
  const r = await send();
  const out = await chat.since(mark);
  const text = out.map((m) => plain(m.html || m.caption || m.text || "")).join("\n");
  return { r, text };
}

function expectWorking(label: string, r: InboundResult, text: string): void {
  expect(BROKEN, `${label}: outcome ${r.outcome}`).not.toContain(r.outcome);
  for (const dead of DEAD_ENDS) expect(text, `${label}: dead end`).not.toContain(dead);
}

describe("bot menu commands ↔ core routes", () => {
  it("every Telegram menu command (except /cancel) has a core route", () => {
    const missing = TELEGRAM_BOT_COMMANDS.filter((c) => c !== "cancel" && !Object.hasOwn(COMMAND_ROUTES, c));
    expect(missing).toEqual([]);
  });

  it("owner: every menu command opens a working screen", async () => {
    for (const command of TELEGRAM_BOT_COMMANDS) {
      if (command === "cancel") continue;
      const { r, text } = await fresh(owner, () => owner.command(command));
      expectWorking(`/${command}`, r, text);
      expect(r.outcome, `/${command}`).not.toBe("forbidden");
    }
  }, 300_000);

  it("staff: only the finance command is refused (owner only); the rest work", async () => {
    for (const command of TELEGRAM_BOT_COMMANDS) {
      if (command === "cancel") continue;
      const { r, text } = await fresh(staff, () => staff.command(command));
      if (command === "finance") {
        expect(r.outcome).toBe("forbidden");
        expect(text).toContain(T_UK("bot.core.ownerOnly"));
        continue;
      }
      expectWorking(`staff /${command}`, r, text);
    }
  }, 300_000);
});

/** Одна фраза на кожен маршрут розбору (ключ — «ns:verb»). */
const ROUTE_PHRASES: Readonly<Record<string, string>> = {
  "h:m": "допомога",
  "m:m": "меню",
  "f:m": "фінанси",
  "f:sum": "Скільки ми заробили сьогодні?",
  "f:o": "прибуток замовлення 1001",
  "f:top": "топ товарів",
  "f:ship": "витрати на доставку",
  "f:prod": "витрати на виробництво",
  "f:rep": "звіти",
  "f:exp": "експорт фінансів",
  "o:m": "замовлення",
  "o:num": "замовлення 1001",
  "o:ctry": "Покажи замовлення до Німеччини",
  "o:prob": "Покажи проблемні замовлення",
  "o:new": "нові замовлення",
  "o:wait": "оплачені",
  "w:m": "накладні",
  "w:all": "Створи всі накладні",
  "w:inv": "Надішли всі інвойси",
  "w:lbl": "надішли всі етикетки",
  "w:new": "створи накладну для 1001",
  "w:trk": "де посилка 1001",
  "w:doc": "інвойс 1001",
  "s:m": "залишки",
  "s:find": "Скільки залишилося чорних бугелів G4?",
  "s:q": "Скільки залишилось?",
  "s:low": "низькі залишки",
  "s:b": "партії",
  "s:nb": "нова партія",
  "s:mat": "матеріали",
  "s:rcv": "прийняти на склад",
};

describe("text commands ↔ screens", () => {
  it("every interpreter route has a phrase here, and each phrase parses to that route", () => {
    expect(Object.keys(ROUTE_PHRASES).sort()).toEqual([...INTERPRETER_ROUTES].sort());
    for (const [key, phrase] of Object.entries(ROUTE_PHRASES)) {
      const intent = parseCommand(phrase, "uk");
      expect(intent, phrase).not.toBeNull();
      expect(`${intent!.route.ns}:${intent!.route.verb}`, phrase).toBe(key);
    }
  });

  it("owner: every interpreter route opens a working screen (no error, no dead end)", async () => {
    for (const [key, phrase] of Object.entries(ROUTE_PHRASES)) {
      const { r, text } = await fresh(owner, () => owner.text(phrase));
      expectWorking(`${key} «${phrase}»`, r, text);
      expect(r.outcome, `${key} «${phrase}»`).not.toBe("forbidden");
    }
  }, 600_000);

  it("staff: finance phrases → owner only; the rest never fail", async () => {
    for (const [key, phrase] of Object.entries(ROUTE_PHRASES)) {
      const { r, text } = await fresh(staff, () => staff.text(phrase));
      if (key.startsWith("f:")) {
        expect(r.outcome, `${key} «${phrase}»`).toBe("forbidden");
        continue;
      }
      expectWorking(`staff ${key} «${phrase}»`, r, text);
    }
  }, 600_000);

  it("help examples (uk / en) work for the owner; staff help hides the finance example", async () => {
    for (const locale of ["uk", "en"] as const) {
      for (const phrase of INTERPRETER_EXAMPLES[locale]) {
        const { r, text } = await fresh(owner, () => owner.text(phrase));
        expectWorking(`example «${phrase}»`, r, text);
      }
    }
    const { text: ownerHelp } = await fresh(owner, () => owner.command("help"));
    const { text: staffHelp } = await fresh(staff, () => staff.command("help"));
    const financeExamples = INTERPRETER_EXAMPLES.uk.filter((e) => parseCommand(e, "uk")?.route.ns === "f");
    expect(financeExamples.length).toBeGreaterThan(0);
    for (const e of financeExamples) {
      expect(ownerHelp).toContain(e);
      expect(staffHelp).not.toContain(e);
    }
  }, 600_000);
});

describe("stock text command on the demo catalogue", () => {
  it("«Скільки залишилося чорних грипс?» finds the black grips (demo); the owner's G4 example answers «not found» without an error", async () => {
    const { r, text } = await fresh(owner, () => owner.text("Скільки залишилося чорних грипс?"));
    expectWorking("black grips", r, text);
    expect(text).toContain("OT-GR-BLK");
    expect(text).not.toContain("OT-GR-GRY");
    const g4 = await fresh(owner, () => owner.text("Скільки залишилося чорних бугелів G4?"));
    expectWorking("G4 example", g4.r, g4.text);
  }, 120_000);

  it("the English help example (SKU) finds the item on the Ukrainian demo catalogue (E10)", async () => {
    const example = INTERPRETER_EXAMPLES.en.find((e) => /OT-PH-BLK/.test(e));
    expect(example).toBeDefined();
    const { r, text } = await fresh(owner, () => owner.text(example!));
    expectWorking("English SKU example", r, text);
    expect(text).toContain("OT-PH-BLK");
  }, 120_000);
});

describe("notification buttons ↔ screens", () => {
  it("routes used by notifications open working screens for the owner", async () => {
    const orderId = await env.orderId("#1001");
    const [item] = await env.handle.db.select({ id: stockItems.id }).from(stockItems).limit(1);
    const [batch] = await env.handle.db.select({ id: productionBatches.id }).from(productionBatches).limit(1);
    const routes = [`o:c:${orderId}`, "o:new", "o:prob", "s:low", "f:o:#1001", "f:o:1001"];
    if (item) routes.push(`s:it:${item.id}`);
    if (batch) routes.push(`s:bat:${batch.id}`);
    expect(item, "demo stock item").toBeDefined();
    for (const data of routes) {
      const { r, text } = await fresh(owner, () => owner.tap(data, null));
      expectWorking(`button ${data}`, r, text);
    }
  }, 300_000);
});

/** Насос демо, доки операція не завершиться (годинник — понад інтервал проходу джерел сповіщень). */
async function pumpUntilFinished(operationId: string): Promise<string | undefined> {
  let status: string | undefined;
  for (let i = 0; i < 20; i++) {
    h.time.advance(6_000);
    await pumpMessenger(h.deps, { maxSteps: 50 });
    [{ status } = { status: undefined }] = await env.handle.db.select({ status: bulkOperations.status }).from(bulkOperations).where(eq(bulkOperations.id, operationId));
    if (status !== "queued" && status !== "running" && status !== "previewed") break;
  }
  return status;
}

/** Підсумок action_result (S8-3A) операції в чаті: заголовок виду й кнопка стану w:bulk:<id>. */
async function summaryOf(chat: BotChat, operationId: string, kindTitle: string) {
  const statusRoute = `w:bulk:${operationId}`;
  const title = T_UK("bot.notify.msg.action_result.title", { kind: kindTitle });
  return (await chat.outgoing()).filter((m) => m.kind === "message" && plain(m.html).includes(title) && m.buttons.flat().some((b) => b.callback === statusRoute));
}

describe("bulk waybills via the bot on fresh PAID orders: «Перевірити оплачені» → «Створи всі накладні» → summaries (S8-2A → S8-3A)", () => {
  it("nothing is ready → check paid via the bot → confirm → pump → create all → confirm → pump → waybills created; both summaries arrive with working status buttons", async () => {
    // Типовий ручний режим: нові замовлення лишаються «Оплачено» — накладну ще не створити (C1).
    const paid = (await env.handle.db.select({ id: orders.id }).from(orders).where(eq(orders.status, "paid"))).map((o) => o.id);
    expect(paid.length).toBeGreaterThan(0);
    const first = await fresh(owner, () => owner.text("Створи всі накладні"));
    expectWorking("create all (nothing ready)", first.r, first.text);
    expect(first.text).toContain(T_UK("bot.waybills.all.none"));
    const shipmentsBefore = (await env.handle.db.select({ id: shipments.id }).from(shipments)).length;

    // 1) «🔍 Перевірити оплачені» → перегляд перевірки → одне підтвердження → черга.
    const check = await owner.press("🔍 Перевірити оплачені");
    expect(check.outcome).toBe("confirmation_required");
    const checkConfirmed = await owner.press(T_UK("bot.confirm.yes"));
    expect(BROKEN).not.toContain(checkConfirmed.outcome);
    const [revalidate] = await env.handle.db
      .select({ id: bulkOperations.id, kind: bulkOperations.kind, confirmedAt: bulkOperations.confirmedAt })
      .from(bulkOperations)
      .where(and(eq(bulkOperations.actorId, DEMO_OWNER.id), eq(bulkOperations.kind, "orders.revalidate")))
      .orderBy(desc(bulkOperations.createdAt))
      .limit(1);
    expect(revalidate?.confirmedAt).not.toBeNull();
    const [revalidateJournal] = await env.handle.db
      .select({ action: messengerJournal.action, outcome: messengerJournal.outcome })
      .from(messengerJournal)
      .where(and(eq(messengerJournal.targetType, "bulk_operation"), eq(messengerJournal.targetId, revalidate!.id)))
      .limit(1);
    expect(revalidateJournal).toMatchObject({ action: "bulk.revalidate", outcome: "ok" });
    expect(["completed", "completed_with_errors"]).toContain(await pumpUntilFinished(revalidate!.id));
    const checked = await env.handle.db.select({ id: orders.id }).from(orders).where(and(inArray(orders.id, paid), eq(orders.status, "awaiting_review")));
    expect(checked.length).toBeGreaterThan(0);
    expect(await env.handle.db.select({ id: shipments.id }).from(shipments)).toHaveLength(shipmentsBefore); // перевірка накладних не створює

    // 2) «Створи всі накладні» → перевірені готові → одне підтвердження → черга → «насос» → накладні створено.
    const { r: preview, text: previewText } = await fresh(owner, () => owner.text("Створи всі накладні"));
    expect(preview.outcome, previewText).toBe("confirmation_required");
    expect(previewText).toContain(`${T_UK("bot.waybills.all.ready")}: ${checked.length}`);
    const confirmed = await owner.press(T_UK("bot.confirm.yes"));
    expect(BROKEN).not.toContain(confirmed.outcome);
    const [op] = await env.handle.db
      .select({ id: bulkOperations.id, confirmedAt: bulkOperations.confirmedAt })
      .from(bulkOperations)
      .where(and(eq(bulkOperations.actorId, DEMO_OWNER.id), eq(bulkOperations.kind, "waybills.create")))
      .orderBy(desc(bulkOperations.createdAt))
      .limit(1);
    expect(op?.confirmedAt).not.toBeNull();
    const [journal] = await env.handle.db
      .select({ action: messengerJournal.action, outcome: messengerJournal.outcome })
      .from(messengerJournal)
      .where(and(eq(messengerJournal.targetType, "bulk_operation"), eq(messengerJournal.targetId, op!.id)))
      .limit(1);
    expect(journal).toMatchObject({ action: "bulk.waybills", outcome: "ok" });
    expect(["completed", "completed_with_errors"]).toContain(await pumpUntilFinished(op!.id));
    const created = await env.handle.db
      .select({ id: shipments.id })
      .from(shipments)
      .where(and(inArray(shipments.orderId, checked.map((c) => c.id)), eq(shipments.status, "created")));
    expect(created).toHaveLength(checked.length);
    h.time.advance(6_000);
    await pumpMessenger(h.deps, { maxSteps: 50 });

    // 3) Підсумки обох операцій (S8-3A) — у той самий чат, кнопки стану відкриваються.
    for (const [operationId, kind] of [
      [revalidate!.id, "orders.revalidate"],
      [op!.id, "waybills.create"],
    ] as const) {
      const summary = await summaryOf(owner, operationId, T_UK(`bulkOp.title.${kind}`));
      expect(summary.length, `summary of ${kind}`).toBeGreaterThan(0);
      // Кнопка під підсумком редагує те саме повідомлення — читаємо останнє змінене.
      const r = await owner.tap(`w:bulk:${operationId}`, summary[summary.length - 1]!.messageId);
      const text = plain((await owner.latest()).html);
      expectWorking(`w:bulk ${kind}`, r, text);
      expect(text).toContain(T_UK(`bulkOp.title.${kind}`));
    }
  }, 600_000);
});

describe("documents with personal data", () => {
  it("«📄 Документи» on a card WITHOUT a waybill → own invoice → protected document with a hide button that deletes it", async () => {
    // #1004 — без індексу: після масової перевірки «Потребує виправлення», накладної немає й не буде.
    const orderId = await env.orderId("#1004");
    const [{ status } = { status: null }] = await env.handle.db.select({ status: orders.status }).from(orders).where(eq(orders.id, orderId));
    expect(status).not.toBe("waybill_created");
    const card = await fresh(owner, () => owner.text("1004"));
    expectWorking("card", card.r, card.text);
    // Натискання редагує картку (те саме повідомлення) — меню документів читаємо як останнє змінене.
    const menu = await owner.press("📄 Документи");
    const menuText = plain((await owner.latest()).html);
    expectWorking("documents menu", menu, menuText);
    expect(menuText).toContain("📄 Документи #1004");
    const mark = await owner.mark();
    await owner.press("🧾 Інвойс (PDF застосунку)");
    h.time.advance(6_000);
    await pumpMessenger(h.deps, { maxSteps: 10 });
    const doc = (await owner.since(mark)).find((m) => m.kind === "document");
    expect(doc, "own invoice document").toBeDefined();
    expect(doc!.protect).toBe(true);
    const hide = doc!.buttons.flat().find((b) => b.callback === "m:hide");
    expect(hide, "hide button under the document").toBeDefined();
    await owner.tap("m:hide", doc!.messageId);
    expect((await owner.message(doc!.messageId)).deleted).toBe(true);
  }, 300_000);

  it("«Надішли всі інвойси» → preview only (no file, no background action); «📤 Надіслати» → protected part(s) with a hide button", async () => {
    const confirmations = async () => (await env.handle.db.select().from(messengerConfirmations)).length;
    const before = await confirmations();
    const mark = await owner.mark();
    const { r, text } = await fresh(owner, () => owner.text("Надішли всі інвойси"));
    expectWorking("queue invoices preview", r, text);
    expect(text).toContain(T_UK("bot.docs.bulk.invoicesTitle"));
    expect((await owner.since(mark)).filter((m) => m.kind === "document")).toHaveLength(0);
    expect(await confirmations()).toBe(before);
    for (const phrase of ["що таке інвойс?", "the invoice is wrong", "етикетка порвалась"]) {
      const bare = await fresh(owner, () => owner.text(phrase));
      expect(bare.text, phrase).toContain(T_UK("bot.core.notUnderstood"));
    }
    expect((await owner.since(mark)).filter((m) => m.kind === "document")).toHaveLength(0);
    // Після масового створення черга пакування не порожня — файли лише після кнопки.
    await owner.text("Надішли всі інвойси");
    await owner.press("📤 Надіслати");
    h.time.advance(6_000);
    await pumpMessenger(h.deps, { maxSteps: 10 });
    const docs = (await owner.since(mark)).filter((m) => m.kind === "document");
    expect(docs.length).toBeGreaterThan(0);
    for (const d of docs) {
      expect(d.protect).toBe(true);
      expect(d.buttons.flat().some((b) => b.callback === "m:hide")).toBe(true);
    }
  }, 300_000);
});
