/**
 * Етап 8 (S8-1A): конвеєр вхідних оновлень ядра бота (docs/stage8-design.md §3, §5, §6) — PGlite (і PostgreSQL з
 * TEST_DATABASE_URL): дедуплікація update_id, лише особисті чати, обмеження частоти, чати без прив'язки, маршрути
 * (команди, кнопки, текст, стан розмови), помилки → результати журналу, відповідь на кожне натискання першою дією,
 * журнал без тексту й адреси. Розділ «Замовлення» тут — вигаданий тестовий екран (справжній — пакет S8-2A).
 */
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { messengerJournal } from "~/db/schema";
import { ForbiddenError } from "~/domain/permissions";
import { DomainError, NotFoundError } from "~/lib/errors";
import { processInbound, type CoreDeps } from "~/modules/messenger/core.server";
import { MESSENGER_LIMITS } from "~/modules/messenger/constants";
import { getActiveLinkByAddress } from "~/modules/messenger/links.server";
import { unregisterScreen } from "~/modules/messenger/registry";
import { esc, messageReply, note } from "~/modules/messenger/render";
import { clearStateFor, getConversationState, setStateFor } from "~/modules/messenger/state.server";
import type { OutAction, Screen } from "~/modules/messenger/types";
import { createTestEnv, type TestEnv } from "../../helpers";
import {
  DEMO_OWNER,
  DEMO_STAFF,
  RecordingTransport,
  buttonData,
  clock,
  envelope,
  ev,
  joined,
  journalRows,
  lastJournal,
  linkChat,
  makeDeps,
  useScreen,
} from "./helpers";

const calls: string[] = [];
/** Вигаданий розділ «Замовлення» (простір "o") — лише для маршрутів ядра. */
const FAKE_ORDERS: Screen = {
  ns: "o",
  requiredAny: ["orders.view"],
  verbs: {
    m: async () => {
      calls.push("o.m");
      return messageReply(esc("orders section"), note("o.m"));
    },
    num: async (_req, args) => {
      calls.push(`o.num:${args.join(",")}`);
      return messageReply(esc(`order ${args[0]}`), note("o.num"));
    },
    find: async () => {
      calls.push("o.find");
      return messageReply(esc("send a number"), note("o.find"));
    },
    prob: async () => {
      calls.push("o.prob");
      return messageReply(esc("problems"), note("o.prob"));
    },
    ask: async (req) => {
      await setStateFor(req, { ns: "o", step: "postal", data: { order: "1001" } });
      return messageReply(esc("send the new postal code"), note("o.ask"));
    },
    forb: async () => {
      throw new ForbiddenError("orders.edit");
    },
    fin: async () => {
      throw new ForbiddenError("finance.view");
    },
    dom: async () => {
      throw new DomainError("error.conflict", 409);
    },
    nf: async () => {
      throw new NotFoundError("order");
    },
    boom: async () => {
      throw new Error("db failure for +380501234567 SECRET-MARKER-42");
    },
    both: async () => ({
      actions: [{ kind: "message", html: "card", buttons: [[{ text: "x", callback: "o:m" }]], replyKeyboard: { rows: [["📦 Замовлення"]] } }],
      journal: note("o.both"),
    }),
  },
  onStateInput: async (req, state, text) => {
    calls.push(`input:${state.step}:${text}`);
    await clearStateFor(req);
    return messageReply(esc("postal code received"), note("o.input"));
  },
};

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const firstIsAnswer = (actions: readonly OutAction[], callbackId: string) => {
  expect(actions[0]?.kind).toBe("answer");
  expect(actions[0]).toMatchObject({ callbackId });
  expect(actions.filter((a) => a.kind === "answer")).toHaveLength(1);
};

describe("messenger core: inbound pipeline", () => {
  let env: TestEnv;
  let transport: RecordingTransport;
  let d: CoreDeps;
  const OWNER_CHAT = "700000101";
  const STAFF_CHAT = "700000102";

  // Свій годинник: кожен тест — через хвилину після попереднього (справжнє обмеження частоти — 30 оновлень за хвилину).
  const time = clock();
  beforeEach(() => time.advance(61_000));

  beforeAll(async () => {
    env = await createTestEnv();
    transport = new RecordingTransport();
    d = makeDeps(env, { transport, now: time.now });
    useScreen(FAKE_ORDERS);
    // Розділи інших пакетів (S8-2A / S8-2B / S8-3) у цьому файлі прибрано — перевіряємо поведінку ядра без них.
    for (const ns of ["w", "s", "f", "n"]) unregisterScreen(ns);
    await linkChat(d, DEMO_OWNER, OWNER_CHAT);
    await linkChat(d, DEMO_STAFF, STAFF_CHAT);
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });

  it("dedupe: the same update twice → the second does nothing and sends nothing", async () => {
    transport.reset();
    const e = envelope(OWNER_CHAT, ev.text("#1001"), { updateId: 777_001 });
    const first = await processInbound(d, e);
    expect(first.outcome).toBe("ok");
    expect(calls.filter((c) => c === "o.num:1001")).toHaveLength(1);
    const sent = transport.sent().length;
    expect(sent).toBeGreaterThan(0);

    const second = await processInbound(d, e);
    expect(second).toEqual({ actions: [], outcome: "duplicate", journalKind: "text" });
    expect(transport.sent()).toHaveLength(sent);
    expect(calls.filter((c) => c === "o.num:1001")).toHaveLength(1);
    const rows = await env.handle.db.select().from(messengerJournal).where(eq(messengerJournal.updateId, 777_001));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: "ok", action: "o.num", kind: "text", channel: "telegram" });
  });

  it("only private chats: a group update is journaled as ignored and gets no reply (not even a button answer)", async () => {
    transport.reset();
    for (const chatType of ["group", "supergroup", "channel"] as const) {
      const r = await processInbound(d, envelope("-1001234567890", ev.callback("m:m"), { chatType }));
      expect(r).toMatchObject({ actions: [], outcome: "ignored" });
    }
    expect(transport.sent()).toHaveLength(0);
    expect(await lastJournal(env)).toMatchObject({ outcome: "ignored", kind: "callback", linkId: null, actorId: null });
  });

  it("rate limit: beyond inboundPerMinute rows a minute → rate_limited without processing, one notice a minute", async () => {
    const c = clock(new Date(time.now().getTime() + 3 * 60 * 60 * 1000));
    const dc = makeDeps(env, { transport, now: c.now });
    const chat = "700000150";
    // 30 оновлень за хвилину (вигадані рядки журналу цієї адреси).
    await env.handle.db.insert(messengerJournal).values(
      Array.from({ length: MESSENGER_LIMITS.inboundPerMinute }, () => ({
        at: new Date(c.now().getTime() - 20_000),
        channel: "telegram" as const,
        addressSha256: sha(`telegram:${chat}`),
        kind: "text" as const,
        outcome: "not_linked" as const,
      })),
    );
    transport.reset();
    const before = calls.length;
    const limited = await processInbound(dc, envelope(chat, ev.text("hello")));
    expect(limited.outcome).toBe("rate_limited");
    expect(joined(limited.actions)).toContain("Забагато повідомлень");
    expect(await lastJournal(env)).toMatchObject({ outcome: "rate_limited", action: "limit.notice" });

    const again = await processInbound(dc, envelope(chat, ev.callback("o:m")));
    expect(again).toMatchObject({ outcome: "rate_limited", actions: [] });
    expect(await lastJournal(env)).toMatchObject({ outcome: "rate_limited", action: "limit.silent" });
    expect(calls.length).toBe(before);

    // Через хвилину вікно звільняється — звичайна обробка (чат без прив'язки → «бот приватний»).
    c.advance(61_000);
    const later = await processInbound(dc, envelope(chat, ev.text("hello")));
    expect(later.outcome).toBe("not_linked");

    // Рядки фонових дій і сповіщень бота (kind job / notification) — не вхідні оновлення: користувача не обмежують.
    c.advance(61_000);
    await env.handle.db.insert(messengerJournal).values(
      Array.from({ length: MESSENGER_LIMITS.inboundPerMinute + 5 }, (_, i) => ({
        at: new Date(c.now().getTime() - 5_000),
        channel: "telegram" as const,
        addressSha256: sha(`telegram:${chat}`),
        kind: i % 2 === 0 ? ("notification" as const) : ("job" as const),
        outcome: "ok" as const,
      })),
    );
    expect((await processInbound(dc, envelope(chat, ev.text("hello")))).outcome).toBe("not_linked");
  });

  it("unlinked chat: /start, /help, /lang → how to link; anything else → «private bot»; a button → an answer first", async () => {
    const chat = "700000201";
    transport.reset();
    for (const e of [ev.start(), ev.command("help"), ev.command("lang")]) {
      const r = await processInbound(d, envelope(chat, e));
      expect(r.outcome).toBe("not_linked");
      expect(joined(r.actions)).toContain("Цей бот приватний");
      expect(joined(r.actions)).toContain("сторінка «Telegram»");
      expect((await lastJournal(env)).action).toBe("link.explain");
    }
    for (const e of [ev.text("покажи замовлення"), ev.command("orders"), ev.voice(), ev.unsupported()]) {
      const r = await processInbound(d, envelope(chat, e));
      expect(r.outcome).toBe("not_linked");
      expect(joined(r.actions)).toContain("Цей бот приватний");
      expect(joined(r.actions)).not.toContain("сторінка «Telegram»");
    }
    const cb = ev.callback("o:m", 5);
    const r = await processInbound(d, envelope(chat, cb));
    firstIsAnswer(r.actions, (cb as { callbackId: string }).callbackId);
    expect(r.actions).toHaveLength(1);
    expect(joined(r.actions)).toContain("Цей бот приватний");
    // Мова клієнта без прив'язки: en → англійською.
    const en = await processInbound(d, envelope("700000202", ev.start(), { sender: { externalId: "700000202", label: null, languageCode: "en" } }));
    expect(joined(en.actions)).toContain("This bot is private");
    expect(await lastJournal(env)).toMatchObject({ linkId: null, actorId: null, actorRole: null });
  });

  it("commands of a linked chat map to routes; /find <number> searches; unknown → hint; sections without a screen → unavailable", async () => {
    calls.length = 0;
    await processInbound(d, envelope(OWNER_CHAT, ev.command("orders")));
    await processInbound(d, envelope(OWNER_CHAT, ev.command("find")));
    await processInbound(d, envelope(OWNER_CHAT, ev.command("find", "#2002")));
    await processInbound(d, envelope(OWNER_CHAT, ev.command("problems")));
    expect(calls).toEqual(["o.m", "o.find", "o.num:2002", "o.prob"]);

    const unknown = await processInbound(d, envelope(OWNER_CHAT, ev.command("whatever")));
    expect(unknown.outcome).toBe("invalid");
    expect(joined(unknown.actions)).toContain("Невідома команда");

    // Розділи інших пакетів, яких у цьому тесті немає, — «поки недоступний», без збою.
    for (const [cmd, action] of [["production", "s.b"], ["finance", "f.m"], ["waybills", "w.m"], ["notifications", "n.m"]] as const) {
      const r = await processInbound(d, envelope(OWNER_CHAT, ev.command(cmd)));
      expect(r.outcome, cmd).toBe("not_found");
      expect(joined(r.actions)).toContain("поки недоступний");
      expect((await lastJournal(env)).action).toBe(action);
    }
    // /start, /menu → головне меню з постійною клавіатурою; /help → довідка; /settings і /lang → налаштування.
    const start = await processInbound(d, envelope(OWNER_CHAT, ev.start()));
    expect(start.actions[0]).toMatchObject({ kind: "message", replyKeyboard: expect.objectContaining({ rows: expect.any(Array) }) });
    expect(joined((await processInbound(d, envelope(OWNER_CHAT, ev.command("help")))).actions)).toContain("/menu");
    for (const cmd of ["settings", "lang"]) {
      expect(joined((await processInbound(d, envelope(OWNER_CHAT, ev.command(cmd)))).actions)).toContain("Налаштування");
    }
    // /logout → підтвердження (кнопки cf:y / cf:n), без змін до натискання.
    const logout = await processInbound(d, envelope(OWNER_CHAT, ev.command("logout")));
    expect(logout.outcome).toBe("confirmation_required");
    expect(buttonData(logout.actions, (t) => t.includes("Підтвердити"))).toMatch(/^cf:y:/);
  });

  it("text: keyboard label → section; state input → its screen; #number / number → order search; otherwise → hint + menu", async () => {
    calls.length = 0;
    await processInbound(d, envelope(OWNER_CHAT, ev.text("📦 Замовлення")));
    await processInbound(d, envelope(OWNER_CHAT, ev.text("📦 Orders"))); // стара клавіатура після зміни мови
    expect(calls).toEqual(["o.m", "o.m"]);

    await processInbound(d, envelope(OWNER_CHAT, ev.callback("o:ask")));
    const r = await processInbound(d, envelope(OWNER_CHAT, ev.text(" 10115 ")));
    expect(r.outcome).toBe("ok");
    expect(calls).toContain("input:postal:10115");
    expect(calls).not.toContain("o.num:10115");

    // Без стану той самий текст — пошук замовлення за номером.
    await processInbound(d, envelope(OWNER_CHAT, ev.text("10115")));
    expect(calls).toContain("o.num:10115");

    const unknown = await processInbound(d, envelope(OWNER_CHAT, ev.text("розкажи анекдот")));
    expect(unknown.outcome).toBe("invalid");
    expect(joined(unknown.actions)).toContain("Не зрозумів");
    expect(unknown.actions[0]).toMatchObject({ kind: "message", replyKeyboard: expect.objectContaining({ rows: expect.any(Array) }) });
    expect((await lastJournal(env)).action).toBe("text.unknown");
  });

  it("conversation state: /cancel clears it; a command, a keyboard label or another section's button also clears it", async () => {
    const link = (await getActiveLinkByAddress(env.handle.db, "telegram", OWNER_CHAT))!.id;
    const stateOf = () => getConversationState(env.handle.db, link, time.now());
    await processInbound(d, envelope(OWNER_CHAT, ev.callback("o:ask")));
    expect(await stateOf()).toMatchObject({ ns: "o", step: "postal" });
    const cancel = await processInbound(d, envelope(OWNER_CHAT, ev.command("cancel")));
    expect(joined(cancel.actions)).toContain("Скасовано");
    expect(await stateOf()).toBeNull();
    expect(joined((await processInbound(d, envelope(OWNER_CHAT, ev.command("cancel")))).actions)).toContain("Немає незавершеної дії");

    for (const leave of [ev.command("menu"), ev.text("⚙️ Налаштування"), ev.callback("h:m")]) {
      await processInbound(d, envelope(OWNER_CHAT, ev.callback("o:ask")));
      expect(await stateOf()).not.toBeNull();
      await processInbound(d, envelope(OWNER_CHAT, leave));
      expect(await stateOf(), JSON.stringify(leave)).toBeNull();
    }
    // Кнопка ТОГО САМОГО розділу стан не скасовує (багатокрокові сценарії).
    await processInbound(d, envelope(OWNER_CHAT, ev.callback("o:ask")));
    await processInbound(d, envelope(OWNER_CHAT, ev.callback("o:m")));
    expect(await stateOf()).not.toBeNull();
    await processInbound(d, envelope(OWNER_CHAT, ev.command("cancel")));
  });

  it("errors map to outcomes and texts; unexpected errors are logged without the message text", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      const cases = [
        ["o:forb", "forbidden", "Немає прав"],
        ["o:fin", "forbidden", "лише власнику"],
        ["o:dom", "refused", "Дані змінилися"],
        ["o:nf", "not_found", "Не знайдено"],
        ["o:boom", "error", "Сталася помилка"],
      ] as const;
      for (const [data, outcome, text] of cases) {
        const cb = ev.callback(data, 9);
        const r = await processInbound(d, envelope(OWNER_CHAT, cb));
        expect(r.outcome, data).toBe(outcome);
        firstIsAnswer(r.actions, (cb as { callbackId: string }).callbackId);
        expect(joined(r.actions)).toContain(text);
        expect(await lastJournal(env)).toMatchObject({ outcome, action: data.replace(":", ".") });
      }
      expect(lines.length).toBeGreaterThan(0);
      const log = lines.join("\n");
      expect(log).not.toContain("SECRET-MARKER");
      expect(log).not.toContain("380501234567");
      expect(log).not.toContain(OWNER_CHAT);
    } finally {
      spy.mockRestore();
    }
  });

  it("stale, forged or unknown buttons → «button is out of date» as the (only) answer; journal invalid", async () => {
    for (const data of ["garbage", "zz:m", "o:nosuchverb", "o:num:<x>", "cf:y:not-a-uuid"]) {
      const cb = ev.callback(data, 3);
      const r = await processInbound(d, envelope(OWNER_CHAT, cb));
      firstIsAnswer(r.actions, (cb as { callbackId: string }).callbackId);
      expect(joined(r.actions), data).toContain("Кнопка застаріла");
      expect(r.outcome, data).toBe("invalid");
    }
  });

  it("one reply markup per message: a screen reply with the persistent keyboard AND inline buttons is delivered as two messages", async () => {
    transport.reset();
    const r = await processInbound(d, envelope(OWNER_CHAT, ev.callback("o:both", 4)));
    expect(r.actions.map((a) => a.kind)).toEqual(["answer", "message", "message"]);
    expect(r.actions[1]).toEqual({ kind: "message", html: "⌨️ Меню — на клавіатурі внизу.", replyKeyboard: { rows: [["📦 Замовлення"]] } });
    expect(r.actions[2]).toEqual({ kind: "message", html: "card", buttons: [[{ text: "x", callback: "o:m" }]] });
    expect(transport.sent(OWNER_CHAT)).toEqual(r.actions);
  });

  it("voice → «voice commands are not connected»; other content → polite refusal (linked chat)", async () => {
    const voice = await processInbound(d, envelope(OWNER_CHAT, ev.voice()));
    expect(voice.outcome).toBe("refused");
    expect(joined(voice.actions)).toContain("Голосові команди ще не підключені");
    expect(await lastJournal(env)).toMatchObject({ kind: "voice", action: "voice" });
    const other = await processInbound(d, envelope(OWNER_CHAT, ev.unsupported()));
    expect(joined(other.actions)).toContain("лише текст і кнопки");
    expect(await lastJournal(env)).toMatchObject({ kind: "other", outcome: "refused" });
  });

  it("a transport failure does not break processing: the journal row is finished", async () => {
    transport.failNext = true;
    const r = await processInbound(d, envelope(STAFF_CHAT, ev.command("menu")));
    expect(r.outcome).toBe("ok");
    expect(await lastJournal(env)).toMatchObject({ outcome: "ok", action: "m.m", actorId: "demo-staff", actorRole: "staff" });
  });

  it("the journal holds no message text, no chat address, no names — only SHA-256 of the address, codes and uuids", async () => {
    const marker = "MARKER-вул. Шевченка 12, кв. 5";
    await processInbound(d, envelope(OWNER_CHAT, ev.text(marker)));
    await processInbound(d, envelope("700000299", ev.text(marker), { sender: { externalId: "700000299", label: "@very_fictional", languageCode: "uk" } }));
    const rows = await journalRows(env, 500);
    const dump = JSON.stringify(rows);
    for (const secret of ["MARKER", "Шевченка", OWNER_CHAT, STAFF_CHAT, "700000299", "very_fictional", "fictional_user"]) expect(dump, secret).not.toContain(secret);
    const own = rows.find((r) => r.addressSha256 === sha(`telegram:${OWNER_CHAT}`));
    expect(own).toBeTruthy();
    for (const r of rows) {
      expect(Object.keys(r).sort()).toEqual(
        ["action", "actorId", "actorRole", "addressSha256", "at", "channel", "durationMs", "id", "kind", "linkId", "outcome", "targetId", "targetType", "updateId"].sort(),
      );
      expect(r.action).toMatch(/^[a-z][a-z0-9_.]{0,63}$/);
    }
  });
});
