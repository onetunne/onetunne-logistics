/**
 * Етап 8 (S8-1A): прив'язка одноразовим кодом (docs/stage8-design.md §5.2, §5.3) — PGlite (і PostgreSQL з
 * TEST_DATABASE_URL): формат і SHA-256, строк 10 хв, одноразовість, новий код відкликає старий, 5 невдач за годину,
 * чат іншого користувача, заміна прив'язки з повідомленням старому чату, працівник при allowStaff = false, подія
 * link_event для власників, вимкнення / ввімкнення власником, список прив'язок, мова й налаштування сповіщень.
 * Чати й користувачі вигадані.
 */
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { auditLog, messengerChannelState, messengerLinkCodes, messengerLinks, messengerOutbox } from "~/db/schema";
import { ForbiddenError } from "~/domain/permissions";
import { ConflictError, DomainError, NotFoundError } from "~/lib/errors";
import { processInbound, type CoreDeps } from "~/modules/messenger/core.server";
import { MESSENGER_LIMITS } from "~/modules/messenger/constants";
import {
  createLinkCode,
  disableLink,
  enableLink,
  getActiveLinkByAddress,
  linkLabel,
  listLinks,
  localeFromLanguageCode,
  unlinkOwn,
  updateLinkLocale,
  updateLinkPrefs,
} from "~/modules/messenger/links.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import {
  DEMO_OWNER,
  DEMO_STAFF,
  RecordingTransport,
  SENDER,
  clock,
  envelope,
  ev,
  joined,
  lastJournal,
  linkChat,
  linkRow,
  makeDeps,
  setPolicy,
} from "./helpers";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const UNKNOWN_CODE = "AAAAAAAAAAAAAAAAAAAAAA";

describe("messenger links: one-time codes", () => {
  let env: TestEnv;
  let transport: RecordingTransport;
  let d: CoreDeps;
  const time = clock();
  const ctxAs = (actor: typeof DEMO_OWNER) => ({ ...d.ctx, actor });
  // Через хвилину між тестами (обмеження частоти) і без «чужих» невдалих спроб у вікні години для нових чатів.
  beforeEach(() => time.advance(61_000));

  beforeAll(async () => {
    env = await createTestEnv();
    transport = new RecordingTransport();
    d = makeDeps(env, { transport, now: time.now });
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });

  it("a code is 22 base64url characters; only its SHA-256 is stored; a deep link appears once the bot name is known", async () => {
    const a = await createLinkCode(ctxAs(DEMO_OWNER));
    expect(a.code).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(a.deepLink).toBeNull();
    expect(a.expiresAt.getTime() - time.now().getTime()).toBe(MESSENGER_LIMITS.linkCodeTtlMs);
    const rows = await env.handle.db.select().from(messengerLinkCodes);
    expect(JSON.stringify(rows)).not.toContain(a.code);
    expect(rows.find((r) => r.codeSha256 === sha(a.code))).toMatchObject({ actorId: "demo-owner", actorRole: "owner", usedAt: null, revokedAt: null });

    await env.handle.db.insert(messengerChannelState).values({ channel: "telegram", botUsername: "onetunne_fictional_bot" });
    const b = await createLinkCode(ctxAs(DEMO_OWNER));
    expect(b.deepLink).toBe(`https://t.me/onetunne_fictional_bot?start=${b.code}`);
    await env.handle.db.delete(messengerChannelState);
    // Новий код відкликає попередній.
    const [old] = await env.handle.db.select().from(messengerLinkCodes).where(eq(messengerLinkCodes.codeSha256, sha(a.code)));
    expect(old?.revokedAt).not.toBeNull();
    const audit = await env.handle.db.select().from(auditLog).where(eq(auditLog.action, "telegram.link_code_created"));
    expect(audit.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(audit)).not.toContain(a.code);
  });

  it("TTL: a code older than 10 minutes is invalid; a code works once; a newer code revokes the older one", async () => {
    const expired = await createLinkCode(ctxAs(DEMO_OWNER));
    time.advance(MESSENGER_LIMITS.linkCodeTtlMs + 1_000);
    const r1 = await processInbound(d, envelope("700001001", ev.start(expired.code)));
    expect(r1.outcome).toBe("invalid");
    expect(joined(r1.actions)).toContain("Код недійсний");

    const fresh = await createLinkCode(ctxAs(DEMO_OWNER));
    expect((await processInbound(d, envelope("700001001", ev.start(fresh.code)))).outcome).toBe("ok");
    // Той самий код удруге (в іншому чаті) — недійсний.
    const r2 = await processInbound(d, envelope("700001002", ev.start(fresh.code)));
    expect(r2.outcome).toBe("invalid");
    expect(await getActiveLinkByAddress(env.handle.db, "telegram", "700001002")).toBeNull();

    const older = await createLinkCode(ctxAs(DEMO_STAFF));
    const newer = await createLinkCode(ctxAs(DEMO_STAFF));
    expect((await processInbound(d, envelope("700001003", ev.start(older.code)))).outcome).toBe("invalid");
    // /link <код> — те саме, що /start <код>.
    expect((await processInbound(d, envelope("700001003", ev.command("link", newer.code)))).outcome).toBe("ok");
    expect((await getActiveLinkByAddress(env.handle.db, "telegram", "700001003"))?.actorId).toBe("demo-staff");
  });

  it("after 5 failed attempts an hour from a chat, further attempts (even with a valid code) are ignored silently", async () => {
    const chat = "700001101";
    for (let i = 0; i < MESSENGER_LIMITS.linkFailuresPerHour; i++) {
      const r = await processInbound(d, envelope(chat, ev.start(i % 2 === 0 ? UNKNOWN_CODE : "not-a-code")));
      expect(r.outcome).toBe("invalid");
      expect(r.actions.length).toBeGreaterThan(0);
    }
    const valid = await createLinkCode(ctxAs(DEMO_OWNER));
    transport.reset();
    const ignored = await processInbound(d, envelope(chat, ev.start(valid.code)));
    expect(ignored).toMatchObject({ outcome: "ignored", actions: [] });
    expect(transport.sent(chat)).toHaveLength(0);
    expect(await lastJournal(env)).toMatchObject({ action: "link.redeem", outcome: "ignored" });
    const [code] = await env.handle.db.select().from(messengerLinkCodes).where(eq(messengerLinkCodes.codeSha256, sha(valid.code)));
    expect(code?.usedAt).toBeNull();
    // Через годину спроби знову приймаються.
    time.advance(60 * 60 * 1000 + 1_000);
    const again = await createLinkCode(ctxAs(DEMO_OWNER));
    expect((await processInbound(d, envelope(chat, ev.start(again.code)))).outcome).toBe("ok");
  });

  it("a chat actively linked to another user refuses a code (the existing link and the code stay)", async () => {
    const chat = "700001201";
    await linkChat(d, DEMO_OWNER, chat);
    const staffCode = await createLinkCode(ctxAs(DEMO_STAFF));
    const r = await processInbound(d, envelope(chat, ev.start(staffCode.code)));
    expect(r.outcome).toBe("refused");
    expect(joined(r.actions)).toContain("іншого користувача");
    expect((await getActiveLinkByAddress(env.handle.db, "telegram", chat))?.actorId).toBe("demo-owner");
    const [code] = await env.handle.db.select().from(messengerLinkCodes).where(eq(messengerLinkCodes.codeSha256, sha(staffCode.code)));
    expect(code).toMatchObject({ usedAt: null, revokedAt: null });
  });

  it("re-linking the same user in another chat replaces the link, tells the old chat and keeps notification settings", async () => {
    const oldChat = "700001301";
    const newChat = "700001302";
    const first = await linkChat(d, DEMO_OWNER, oldChat);
    expect((await linkRow(env, first)).label).toBe(SENDER.label);
    await updateLinkPrefs(env.handle.db, first, { enabled: { new_order: false }, dailyReportTime: "08:30" });
    transport.reset();
    const code = await createLinkCode(ctxAs(DEMO_OWNER));
    const r = await processInbound(d, envelope(newChat, ev.start(code.code), { sender: { ...SENDER, languageCode: "en", label: "  @another_fictional  " } }));
    expect(r.outcome).toBe("ok");
    expect(joined(r.actions)).toContain("Telegram is linked");
    const replaced = await linkRow(env, first);
    // B6: відв'язана (замінена) прив'язка не зберігає мітку (@username / ім'я).
    expect(replaced).toMatchObject({ status: "unlinked", label: null });
    expect(replaced.unlinkedAt).not.toBeNull();
    const current = (await getActiveLinkByAddress(env.handle.db, "telegram", newChat))!;
    expect(current).toMatchObject({ actorId: "demo-owner", locale: "en", label: "@another_fictional", dailyReportTime: "08:30", notificationPrefs: { new_order: false } });
    const toOld = transport.sent(oldChat);
    expect(toOld).toHaveLength(1);
    expect(toOld[0]).toMatchObject({ kind: "message", replyKeyboard: "remove" });
    expect(joined(toOld)).toContain("відв'язано");
    // Той самий користувач у тому самому чаті — «уже прив'язано», без нової прив'язки (код використано).
    const same = await createLinkCode(ctxAs(DEMO_OWNER));
    const again = await processInbound(d, envelope(newChat, ev.start(same.code)));
    expect(joined(again.actions)).toContain("already linked");
    expect((await getActiveLinkByAddress(env.handle.db, "telegram", newChat))?.id).toBe(current.id);
    const [used] = await env.handle.db.select().from(messengerLinkCodes).where(eq(messengerLinkCodes.codeSha256, sha(same.code)));
    expect(used?.linkId).toBe(current.id);
  });

  it("staff when telegram.allowStaff = false: no new code (ForbiddenError), an earlier code is refused, linked staff are refused", async () => {
    const staffChat = "700001401";
    await linkChat(d, DEMO_STAFF, staffChat);
    const early = await createLinkCode(ctxAs(DEMO_STAFF));
    await setPolicy(env, { allowStaff: false });
    try {
      await expect(createLinkCode(ctxAs(DEMO_STAFF))).rejects.toBeInstanceOf(ForbiddenError);
      const r = await processInbound(d, envelope("700001402", ev.start(early.code)));
      expect(r.outcome).toBe("forbidden");
      expect(joined(r.actions)).toContain("для працівників");
      const served = await processInbound(d, envelope(staffChat, ev.command("menu")));
      expect(served.outcome).toBe("forbidden");
      expect(joined(served.actions)).toContain("Власник вимкнув бота для працівників.");
      // Власник — як і раніше.
      await expect(createLinkCode(ctxAs(DEMO_OWNER))).resolves.toMatchObject({ code: expect.any(String) });
    } finally {
      await setPolicy(env, { allowStaff: true });
    }
  });

  it("a new STAFF link queues one link_event per active owner link (dedupe link:<id>); audit has no chat id or username", async () => {
    await env.handle.db.delete(messengerOutbox);
    const ownerChat = "700001501";
    const ownerLink = await linkChat(d, DEMO_OWNER, ownerChat);
    expect(await env.handle.db.select().from(messengerOutbox)).toHaveLength(0); // власник — без події
    const staffLink = await linkChat(d, DEMO_STAFF, "700001502", { externalId: "700001502", label: "@staff_fictional", languageCode: "uk" });
    const rows = await env.handle.db.select().from(messengerOutbox);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ linkId: ownerLink, kind: "link_event", dedupeKey: `link:${staffLink}`, status: "pending", payload: { linkId: staffLink, role: "staff" } });
    const audit = await env.handle.db.select().from(auditLog).where(and(eq(auditLog.action, "telegram.linked"), eq(auditLog.entityId, staffLink)));
    expect(audit).toHaveLength(1);
    expect(audit[0]!.details).toMatchObject({ linkId: staffLink, role: "staff", channel: "telegram" });
    const dump = JSON.stringify(await env.handle.db.select().from(auditLog));
    for (const secret of ["700001502", "700001501", "staff_fictional", "fictional_user"]) expect(dump, secret).not.toContain(secret);
  });

  it("disable / enable by the owner (staff.manage): refused chat, no new codes, the user cannot unlink it; staff cannot disable", async () => {
    const staffChat = "700001601";
    const staffLink = await linkChat(d, DEMO_STAFF, staffChat);
    await expect(disableLink(ctxAs(DEMO_STAFF), staffLink)).rejects.toBeInstanceOf(ForbiddenError);
    const view = await disableLink(ctxAs(DEMO_OWNER), staffLink);
    expect(view.status).toBe("disabled");
    expect(await linkRow(env, staffLink)).toMatchObject({ status: "disabled", disabledBy: "demo-owner" });

    const refused = await processInbound(d, envelope(staffChat, ev.command("menu")));
    expect(refused.outcome).toBe("forbidden");
    expect(joined(refused.actions)).toContain("Доступ до бота вимкнено");
    expect(await lastJournal(env)).toMatchObject({ linkId: staffLink, outcome: "forbidden" });
    const cb = await processInbound(d, envelope(staffChat, ev.callback("m:m")));
    expect(cb.actions[0]?.kind).toBe("answer");

    await expect(createLinkCode(ctxAs(DEMO_STAFF))).rejects.toMatchObject({ code: "bot.link.error.disabled" });
    await expect(unlinkOwn(ctxAs(DEMO_STAFF), staffLink)).rejects.toBeInstanceOf(NotFoundError);

    await enableLink(ctxAs(DEMO_OWNER), staffLink);
    expect((await processInbound(d, envelope(staffChat, ev.command("menu")))).outcome).toBe("ok");
    const audit = await env.handle.db.select({ action: auditLog.action }).from(auditLog).where(eq(auditLog.entityId, staffLink));
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(["telegram.linked", "telegram.disabled", "telegram.enabled"]));
    // Ввімкнення, коли чат уже зайняв інший користувач → конфлікт.
    await disableLink(ctxAs(DEMO_OWNER), staffLink);
    await linkChat(d, DEMO_OWNER, staffChat);
    await expect(enableLink(ctxAs(DEMO_OWNER), staffLink)).rejects.toBeInstanceOf(ConflictError);
    await env.handle.db.update(messengerLinks).set({ status: "unlinked", unlinkedAt: time.now(), disabledAt: null, disabledBy: null }).where(eq(messengerLinks.id, staffLink));
  });

  it("listLinks: the owner sees every link, staff only their own; no chat address is returned", async () => {
    await linkChat(d, DEMO_STAFF, "700001701");
    const ownerList = await listLinks(ctxAs(DEMO_OWNER));
    const staffList = await listLinks(ctxAs(DEMO_STAFF));
    expect(ownerList.some((l) => l.actorId === "demo-owner")).toBe(true);
    expect(ownerList.some((l) => l.actorId === "demo-staff")).toBe(true);
    expect(staffList.length).toBeGreaterThan(0);
    expect(staffList.every((l) => l.actorId === "demo-staff")).toBe(true);
    const dump = JSON.stringify([ownerList, staffList]);
    expect(dump).not.toContain("700001701");
    expect(dump).not.toContain('"address"');
    for (const l of ownerList) expect(["active", "disabled"]).toContain(l.status);
  });

  it("unlinkOwn, updateLinkLocale and updateLinkPrefs (validated, versioned, own link only)", async () => {
    const link = await linkChat(d, DEMO_OWNER, "700001801");
    const before = await linkRow(env, link);
    expect(before.label).toBe(SENDER.label);
    const v = before.version;
    await expect(updateLinkPrefs(env.handle.db, link, { enabled: { not_a_type: true } })).rejects.toBeInstanceOf(ZodError);
    await expect(updateLinkPrefs(env.handle.db, link, { dailyReportTime: "25:00" })).rejects.toBeInstanceOf(ZodError);
    await expect(updateLinkPrefs(env.handle.db, link, { extra: 1 })).rejects.toBeInstanceOf(ZodError);
    await expect(updateLinkPrefs(env.handle.db, link, { dailyReportDay: "yesterday" }, { expectedVersion: v + 5 })).rejects.toBeInstanceOf(ConflictError);
    await expect(updateLinkPrefs(env.handle.db, link, { dailyReportDay: "yesterday" }, { actorId: "demo-staff" })).rejects.toBeInstanceOf(NotFoundError);
    const updated = await updateLinkPrefs(env.handle.db, link, { enabled: { refund: false, low_stock: true }, dailyReportDay: "yesterday" }, { actorId: "demo-owner", expectedVersion: v });
    // Часткова зміна: інші типи й час звіту (перенесені з попередньої прив'язки цього користувача) — без змін.
    expect(updated.prefs).toEqual({
      enabled: { ...(before.notificationPrefs as Record<string, boolean>), refund: false, low_stock: true },
      dailyReportTime: before.dailyReportTime,
      dailyReportDay: "yesterday",
    });
    expect(updated.version).toBe(v + 1);

    expect((await updateLinkLocale(env.handle.db, link, "en"))?.locale).toBe("en");
    await expect(unlinkOwn(ctxAs(DEMO_STAFF), link)).rejects.toBeInstanceOf(NotFoundError);
    const gone = await unlinkOwn(ctxAs(DEMO_OWNER), link);
    expect(gone.status).toBe("unlinked");
    // B6: мітку відв'язаного чату стерто.
    expect(gone.label).toBeNull();
    expect((await linkRow(env, link)).label).toBeNull();
    expect(await updateLinkLocale(env.handle.db, link, "uk")).toBeNull();
    const audit = await env.handle.db.select().from(auditLog).where(and(eq(auditLog.action, "telegram.unlinked"), eq(auditLog.entityId, link)));
    expect(audit[0]?.details).toMatchObject({ via: "app", role: "owner" });
    // Відв'язаний чат — знову сторонній.
    expect((await processInbound(d, envelope("700001801", ev.command("menu")))).outcome).toBe("not_linked");
  });

  it("codes are only for app users with a link-able id; the language of a new link follows the client (uk / ru → uk)", async () => {
    await expect(createLinkCode({ ...d.ctx })).rejects.toMatchObject({ code: "bot.link.error.unsupportedActor" }); // SYSTEM_ACTOR
    await expect(createLinkCode(ctxAs({ ...DEMO_OWNER, id: "test-owner" }))).rejects.toBeInstanceOf(DomainError);
    expect(localeFromLanguageCode("uk")).toBe("uk");
    expect(localeFromLanguageCode("ru-RU")).toBe("uk");
    expect(localeFromLanguageCode("de")).toBe("en");
    expect(localeFromLanguageCode(null)).toBe("uk");
    expect(linkLabel("  ")).toBeNull();
    expect(linkLabel("x".repeat(80))).toHaveLength(64);
    expect(linkLabel("a\u0000b")).toBe("ab");
  });
});
