/**
 * Етап 8 (S8-1A): актор бота ЗНОВУ визначається на кожне оновлення (docs/stage8-design.md §5.3) — робочий режим із
 * вигаданими користувачами Shopify (власник — OWNER_SHOPIFY_USER_IDS, працівник — рядок staff_members), PGlite (і
 * PostgreSQL з TEST_DATABASE_URL): вимкнений працівник, знятий дозвіл, фінанси лише власнику, видимість розділів
 * головного меню за роллю, політика власника (бот вимкнено), last_seen_at. Розділи інших пакетів — вигадані екрани.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { messengerLinks } from "~/db/schema";
import { processInbound, type CoreDeps } from "~/modules/messenger/core.server";
import { createLinkCode, getActiveLinkByAddress } from "~/modules/messenger/links.server";
import { esc, messageReply, note } from "~/modules/messenger/render";
import type { OutAction, Screen } from "~/modules/messenger/types";
import { createTestEnv, type TestEnv } from "../../helpers";
import {
  OWNER_IDS,
  RecordingTransport,
  SHOP_OWNER,
  SHOP_STAFF,
  STAFF_SUB,
  addStaff,
  clock,
  envelope,
  ev,
  joined,
  lastJournal,
  linkChat,
  linkRow,
  makeDeps,
  setPolicy,
  useScreen,
} from "./helpers";

const screen = (ns: string, requiredAny: Screen["requiredAny"], ownerOnly = false): Screen => ({
  ns,
  requiredAny,
  ...(ownerOnly ? { ownerOnly: true } : {}),
  verbs: { m: async () => messageReply(esc(`section ${ns}`), note(`${ns}.m`)) },
});

const keyboard = (actions: readonly OutAction[]): string[] => {
  const m = actions.find((a) => a.kind === "message" && a.replyKeyboard && a.replyKeyboard !== "remove");
  return m && m.kind === "message" && m.replyKeyboard && m.replyKeyboard !== "remove" ? m.replyKeyboard.rows.flat() : [];
};

const ALL_SECTIONS = ["📦 Комплектація", "📦 Замовлення", "🚚 Накладні", "🚨 Проблеми", "🏭 Склад", "💰 Фінанси", "🔔 Сповіщення", "⚙️ Налаштування", "❓ Допомога"];

describe("messenger core: actor re-resolution and menu visibility (production mode)", () => {
  let env: TestEnv;
  let transport: RecordingTransport;
  let d: CoreDeps;
  const time = clock();
  const OWNER_CHAT = "700002001";
  const STAFF_CHAT = "700002002";
  let ownerLink = "";
  let staffLink = "";
  beforeEach(() => time.advance(61_000));

  beforeAll(async () => {
    env = await createTestEnv();
    transport = new RecordingTransport();
    d = makeDeps(env, { mode: "production", transport, now: time.now, ownerIds: OWNER_IDS });
    useScreen(screen("o", ["orders.view"]));
    useScreen(screen("w", ["waybills.create", "waybills.manage"]));
    useScreen(screen("s", ["warehouse.view"]));
    useScreen(screen("f", ["finance.view"], true));
    useScreen(screen("n", []));
    await addStaff(env, STAFF_SUB);
    ownerLink = await linkChat(d, SHOP_OWNER, OWNER_CHAT);
    staffLink = await linkChat(d, SHOP_STAFF, STAFF_CHAT);
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });

  it("the main menu shows only the sections the CURRENT actor may open (finance — owner only)", async () => {
    const owner = await processInbound(d, envelope(OWNER_CHAT, ev.command("menu")));
    expect(keyboard(owner.actions)).toEqual(ALL_SECTIONS);
    const staff = await processInbound(d, envelope(STAFF_CHAT, ev.command("menu")));
    expect(keyboard(staff.actions)).toEqual(ALL_SECTIONS.filter((s) => s !== "💰 Фінанси"));
    // Знятий дозвіл складу — розділ зникає з меню одразу (наступне оновлення).
    await addStaff(env, STAFF_SUB, { revoke: ["warehouse.view"] });
    const limited = await processInbound(d, envelope(STAFF_CHAT, ev.command("menu")));
    expect(keyboard(limited.actions)).toEqual(ALL_SECTIONS.filter((s) => s !== "💰 Фінанси" && s !== "🏭 Склад"));
    // Довідка — так само лише доступні команди.
    expect(joined((await processInbound(d, envelope(STAFF_CHAT, ev.command("help")))).actions)).not.toContain("/finance");
    expect(joined((await processInbound(d, envelope(OWNER_CHAT, ev.command("help")))).actions)).toContain("/finance");
    await addStaff(env, STAFF_SUB);
  });

  it("finance is owner-only: staff get «owner only» for /finance, the keyboard label and a forged button", async () => {
    for (const e of [ev.command("finance"), ev.text("💰 Фінанси"), ev.callback("f:m", 4)]) {
      const r = await processInbound(d, envelope(STAFF_CHAT, e));
      expect(r.outcome, e.kind).toBe("forbidden");
      expect(joined(r.actions)).toContain("лише власнику");
    }
    expect((await processInbound(d, envelope(OWNER_CHAT, ev.command("finance")))).outcome).toBe("ok");
  });

  it("a revoked permission refuses the screen at once; restoring it serves again", async () => {
    await addStaff(env, STAFF_SUB, { revoke: ["orders.view"] });
    const r = await processInbound(d, envelope(STAFF_CHAT, ev.command("orders")));
    expect(r.outcome).toBe("forbidden");
    expect(joined(r.actions)).toContain("Немає прав");
    expect(await lastJournal(env)).toMatchObject({ action: "o.m", outcome: "forbidden", actorId: SHOP_STAFF.id, actorRole: "staff", linkId: staffLink });
    await addStaff(env, STAFF_SUB);
    expect((await processInbound(d, envelope(STAFF_CHAT, ev.command("orders")))).outcome).toBe("ok");
  });

  it("an inactive staff member (staff_members.active = false) is refused everything until reactivated", async () => {
    await addStaff(env, STAFF_SUB, { active: false });
    for (const e of [ev.command("menu"), ev.text("1001"), ev.callback("m:m", 2), ev.command("settings")]) {
      const r = await processInbound(d, envelope(STAFF_CHAT, e));
      expect(r.outcome).toBe("forbidden");
      expect(joined(r.actions)).toContain("Доступ до бота вимкнено");
      if (e.kind === "callback") expect(r.actions[0]?.kind).toBe("answer");
    }
    expect(await lastJournal(env)).toMatchObject({ linkId: staffLink, actorId: null, outcome: "forbidden" });
    await addStaff(env, STAFF_SUB, { active: true });
    expect((await processInbound(d, envelope(STAFF_CHAT, ev.command("menu")))).outcome).toBe("ok");
  });

  it("a link whose stored actor id no longer resolves in this mode is refused", async () => {
    await env.handle.db.insert(messengerLinks).values({ channel: "telegram", actorId: "demo-owner", actorRole: "owner", address: "700002099" });
    const r = await processInbound(d, envelope("700002099", ev.command("menu")));
    expect(r.outcome).toBe("forbidden");
    expect(joined(r.actions)).toContain("Доступ до бота вимкнено");
  });

  it("bot turned off by the owner (telegram.enabled = false): no processing; linked chats get the notice at most once an hour, others nothing", async () => {
    await setPolicy(env, { enabled: false });
    try {
      transport.reset();
      const first = await processInbound(d, envelope(OWNER_CHAT, ev.command("orders")));
      expect(first.outcome).toBe("refused");
      expect(joined(first.actions)).toBe("Бот вимкнено власником.");
      expect(await lastJournal(env)).toMatchObject({ action: "policy.notice", outcome: "refused", linkId: ownerLink, kind: "command" });
      // Протягом години — мовчки, розділ не викликається; натискання отримує лише ПОРОЖНЮ відповідь (D4: кнопка не «крутиться»).
      for (const e of [ev.text("1001"), ev.callback("o:m", 3), ev.command("menu")]) {
        const r = await processInbound(d, envelope(OWNER_CHAT, e));
        expect(r).toMatchObject({ outcome: "refused", actions: e.kind === "callback" ? [{ kind: "answer", callbackId: e.callbackId }] : [] });
        expect(await lastJournal(env)).toMatchObject({ action: "policy.silent", linkId: ownerLink });
      }
      expect(transport.sent(OWNER_CHAT).filter((a) => a.kind !== "answer")).toHaveLength(1);
      expect(transport.sent(OWNER_CHAT).filter((a) => a.kind === "answer")).toEqual([expect.objectContaining({ kind: "answer" })]);
      expect(transport.sent(OWNER_CHAT).find((a) => a.kind === "answer")).not.toHaveProperty("text");
      // Інший прив'язаний чат — своє сповіщення; дедуплікація працює як завжди.
      const upd = envelope(STAFF_CHAT, ev.command("menu"));
      expect(joined((await processInbound(d, upd)).actions)).toBe("Бот вимкнено власником.");
      expect((await processInbound(d, upd)).outcome).toBe("duplicate");
      // Сторонній чат — нічого; код прив'язки не використовується.
      const { code } = await createLinkCode({ ...d.ctx, actor: SHOP_OWNER });
      for (const e of [ev.start(), ev.start(code), ev.text("hello")]) {
        const r = await processInbound(d, envelope("700002050", e));
        expect(r).toMatchObject({ outcome: "ignored", actions: [] });
        expect(await lastJournal(env)).toMatchObject({ action: "policy.off", linkId: null });
      }
      expect(transport.sent("700002050")).toHaveLength(0);
      expect(await getActiveLinkByAddress(env.handle.db, "telegram", "700002050")).toBeNull();
      // Через годину — знову одне сповіщення.
      time.advance(60 * 60 * 1000 + 1_000);
      expect(joined((await processInbound(d, envelope(OWNER_CHAT, ev.text("1001")))).actions)).toBe("Бот вимкнено власником.");
    } finally {
      await setPolicy(env, { enabled: true });
    }
    expect((await processInbound(d, envelope(OWNER_CHAT, ev.command("orders")))).outcome).toBe("ok");
  });

  it("last_seen_at follows every served update", async () => {
    await processInbound(d, envelope(OWNER_CHAT, ev.command("menu")));
    expect((await linkRow(env, ownerLink)).lastSeenAt?.getTime()).toBe(time.now().getTime());
    const [row] = await env.handle.db.select({ v: messengerLinks.version }).from(messengerLinks).where(eq(messengerLinks.id, ownerLink));
    expect(row?.v).toBe(1); // остання активність не змінює версію налаштувань
  });
});
