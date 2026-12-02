/**
 * Етап 8 (S8-3B): сторінка симулятора чату (/demo/telegram/simulator) — loader і дії через ТОЙ САМИЙ конвеєр ядра:
 * - лише демо: у /app маршруту немає (app/routes.ts), а запит не з /demo/ → 404 ще до автентифікації; контекст не демо → 404;
 * - чат поточної ролі (sim-owner-1 / sim-staff-1); «Прив'язати цей чат» — справжній потік (код → «/start <код>»), код у
 *   чаті не зберігається; меню (постійна клавіатура), «Допомога», «Налаштування» → мова en і назад;
 * - кнопки (callback ≤ 64 байти), текст (порожній / задовгий), голос (не підключено), очищення;
 * - документи: завантаження збережених байтів того самого чату з правильним типом; чужий / завеликий — відмова;
 * - «насос» демо крутиться в loader-і лише для запиту того самого origin;
 * - HTML бота з XSS-спробами не потрапляє в дані сторінки як розмітка.
 * PGlite; TEST_DATABASE_URL — PostgreSQL. Справжній Telegram не викликається (транспорт — таблиця симулятора).
 */
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import routesConfig from "~/routes";
import {
  messengerChannelState,
  messengerConfirmations,
  messengerJournal,
  messengerLinkCodes,
  messengerLinks,
  messengerOutbox,
  messengerSimMessages,
  settings,
  settingsHistory,
} from "~/db/schema";
import { resetEnvCache } from "~/lib/env.server";
import { registerPumpStep, unregisterPumpStep } from "~/modules/messenger/registry";
import { SimulatorTransport } from "~/modules/messenger/simulator/transport.server";
import { updateSetting } from "~/modules/settings/settings.server";
import type { RequestContext } from "~/server/types";
import { createTestEnv, OWNER, type TestEnv } from "../../helpers";
import { DEMO_OWNER, DEMO_STAFF, forbidRealFetch, formRequest, requestContext } from "./helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null, calls: 0 }));
vi.mock("~/server/context.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/server/context.server")>();
  return {
    ...actual,
    getRequestContext: async () => {
      m.calls++;
      if (!m.ctx) throw new Error("test context is not set");
      return m.ctx;
    },
  };
});

const page = await import("~/pages/telegram-simulator");

const URL_ = "http://localhost/demo/telegram/simulator";
let env: TestEnv;

function as(actor: typeof DEMO_OWNER, opts: { mode?: "demo" | "production"; locale?: "uk" | "en" } = {}): void {
  m.ctx = requestContext(env, actor, { mode: opts.mode ?? "demo", locale: opts.locale ?? "uk" });
}

async function load(url = URL_, headers: Record<string, string> = {}) {
  return page.loader({ request: new Request(url, { headers }), params: {}, context: {} } as never);
}

async function act(fields: Record<string, string>, url = URL_) {
  return page.action({ request: formRequest(url, fields), params: {}, context: {} } as never);
}

type View = Awaited<ReturnType<typeof load>>;
const outTexts = (v: View) =>
  v.messages.flatMap((x) => (x.dir === "out" && x.kind === "message" ? [JSON.stringify(x.nodes)] : x.dir === "out" && x.kind === "answer" ? [x.text] : []));
const lastOut = (v: View) => [...v.messages].reverse().find((x) => x.dir === "out" && x.kind === "message");
function buttonOf(v: View, label: RegExp): { data: string; messageId: number } | null {
  for (const x of [...v.messages].reverse()) {
    if (x.dir !== "out" || x.kind !== "message") continue;
    for (const row of x.buttons) for (const b of row) if (b.callback && label.test(b.text)) return { data: b.callback, messageId: x.messageId };
  }
  return null;
}

async function resetTables(): Promise<void> {
  const db = env.handle.db;
  await db.delete(messengerSimMessages);
  await db.delete(messengerOutbox);
  await db.delete(messengerLinkCodes);
  await db.delete(messengerJournal);
  await db.delete(messengerConfirmations);
  await db.delete(messengerLinks);
  await db.delete(messengerChannelState);
  await db.delete(settings).where(eq(settings.key, "telegram"));
  await db.delete(settingsHistory).where(eq(settingsHistory.key, "telegram"));
}

beforeAll(async () => {
  env = await createTestEnv({ seed: false });
}, 120_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  resetEnvCache();
  await env?.close();
});

beforeEach(async () => {
  forbidRealFetch();
  delete process.env.TELEGRAM_BOT_TOKEN;
  resetEnvCache();
  await resetTables();
  m.calls = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("demo only", () => {
  it("the route exists under /demo only (app/routes.ts)", () => {
    const tree = routesConfig as unknown as Array<{ path?: string; children?: Array<{ path?: string; id?: string }> }>;
    const demo = tree.find((r) => r.path === "demo")!.children!;
    const app = tree.find((r) => r.path === "app")!.children!;
    expect(demo.find((r) => r.path === "telegram/simulator")?.id).toBe("demo-telegram-simulator");
    expect(app.some((r) => r.path === "telegram/simulator")).toBe(false);
    expect(demo.some((r) => r.path === "telegram")).toBe(true);
    expect(app.some((r) => r.path === "telegram")).toBe(true);
  });

  it("an /app request → 404 before authentication (getRequestContext is not even called); a non-demo context → 404", async () => {
    as(DEMO_OWNER);
    for (const url of ["https://shop.example.com/app/telegram/simulator", "https://shop.example.com/telegram/simulator"]) {
      const l = await load(url).catch((e: unknown) => e);
      expect(l).toBeInstanceOf(Response);
      expect((l as Response).status).toBe(404);
      const a = await act({ intent: "send", text: "hi" }, url).catch((e: unknown) => e);
      expect((a as Response).status).toBe(404);
    }
    expect(m.calls).toBe(0);
    as(DEMO_OWNER, { mode: "production" });
    const l = await load().catch((e: unknown) => e);
    expect((l as Response).status).toBe(404);
    const a = await act({ intent: "link" }).catch((e: unknown) => e);
    expect((a as Response).status).toBe(404);
  });
});

describe("chat flow through the core", () => {
  it("each demo role has its own chat; an empty chat is not linked", async () => {
    as(DEMO_OWNER);
    expect(await load()).toMatchObject({ role: "owner", address: "sim-owner-1", link: "none", messages: [], keyboard: null, policy: { enabled: true, allowStaff: true } });
    as(DEMO_STAFF);
    expect(await load()).toMatchObject({ role: "staff", address: "sim-staff-1", link: "none" });
  });

  it("«Link this chat» is the real flow: code → /start (masked in the chat) → linked, menu keyboard; help; settings → English and back", async () => {
    as(DEMO_OWNER);
    expect(await act({ intent: "link" })).toEqual({ ok: true, intent: "link" });
    let v = await load();
    expect(v.link).toBe("self");
    expect(v.messages[0]).toMatchObject({ dir: "in", kind: "text", text: "/start •••" });
    expect(outTexts(v).join(" ")).toContain("Telegram прив'язано");
    expect(v.keyboard?.rows.flat()).toEqual(expect.arrayContaining(["⚙️ Налаштування", "❓ Допомога"]));
    // Код у базі — лише SHA-256; у чаті й у даних сторінки його немає.
    const [code] = await env.handle.db.select().from(messengerLinkCodes);
    expect(code?.usedAt).not.toBeNull();
    const sim = await env.handle.db.select().from(messengerSimMessages);
    expect(JSON.stringify(sim)).not.toMatch(/\/start [A-Za-z0-9_-]{22}/);

    expect(await act({ intent: "send", text: "❓ Допомога" })).toEqual({ ok: true, intent: "send" });
    v = await load();
    expect(JSON.stringify(lastOut(v))).toContain("Довідка");
    // Текст поля розбирається ТИМ САМИМ правилом, що вебхук Telegram: «/HELP@бот» → команда help; «/довідка» (кирилиця) —
    // звичайний текст (T56, T104).
    await act({ intent: "clear" });
    expect((await act({ intent: "send", text: "/HELP@OneTunneTestBot" })).ok).toBe(true);
    v = await load();
    expect(v.messages[0]).toMatchObject({ dir: "in", kind: "text", text: "/help" });
    expect(JSON.stringify(lastOut(v))).toContain("Довідка");
    expect((await act({ intent: "send", text: "/довідка" })).ok).toBe(true);
    v = await load();
    // Записано як звичайний текст (не команда «/довідка»): відповідь залежить від розбору фраз (S8-2B), не від симулятора.
    expect(v.messages.some((x) => x.dir === "in" && x.kind === "text" && x.text === "/довідка")).toBe(true);

    expect((await act({ intent: "send", text: "⚙️ Налаштування" })).ok).toBe(true);
    v = await load();
    const en = buttonOf(v, /English/);
    expect(en).not.toBeNull();
    expect(await act({ intent: "press", data: en!.data, messageId: String(en!.messageId) })).toEqual({ ok: true, intent: "press" });
    v = await load();
    expect(v.keyboard?.rows.flat()).toEqual(expect.arrayContaining(["⚙️ Settings", "❓ Help"]));
    expect(v.messages.some((x) => x.dir === "in" && x.kind === "callback" && x.label === "🇬🇧 English")).toBe(true);

    expect((await act({ intent: "send", text: "⚙️ Settings" })).ok).toBe(true);
    v = await load();
    const uk = buttonOf(v, /Українська/);
    expect((await act({ intent: "press", data: uk!.data, messageId: String(uk!.messageId) })).ok).toBe(true);
    v = await load();
    expect(v.keyboard?.rows.flat()).toEqual(expect.arrayContaining(["⚙️ Налаштування", "❓ Допомога"]));
  });

  it("an unlinked chat gets «this bot is private»; /start CODE typed by hand links it too", async () => {
    as(DEMO_STAFF);
    expect((await act({ intent: "send", text: "1001" })).ok).toBe(true);
    let v = await load();
    expect(outTexts(v).join(" ")).toContain("приватний");
    // Код, створений «у застосунку», надісланий вручну (/start КОД) — той самий шлях, що посилання t.me.
    const { createLinkCode } = await import("~/modules/messenger/links.server");
    const { code } = await createLinkCode({ ...env.ctx(DEMO_STAFF) });
    expect((await act({ intent: "send", text: `/start ${code}` })).ok).toBe(true);
    v = await load();
    expect(v.link).toBe("self");
    expect(JSON.stringify(await env.handle.db.select().from(messengerSimMessages))).not.toContain(code);
  });

  it("voice → «not connected»; empty, too long and invalid buttons are refused without reaching the core", async () => {
    as(DEMO_OWNER);
    await act({ intent: "link" });
    expect((await act({ intent: "voice" })).ok).toBe(true);
    let v = await load();
    expect(v.messages.some((x) => x.dir === "in" && x.kind === "voice" && x.seconds === 3)).toBe(true);
    expect(JSON.stringify(lastOut(v))).toContain("Голосові команди ще не підключені");
    const before = v.messages.length;
    expect(await act({ intent: "send", text: "   " })).toMatchObject({ ok: false, error: "telegramPage.sim.error.empty" });
    expect(await act({ intent: "send", text: "x".repeat(4097) })).toMatchObject({ ok: false, error: "telegramPage.sim.error.tooLong", params: { max: 4096 } });
    for (const data of ["", "x".repeat(65), "мова:uk", "a b"]) {
      expect(await act({ intent: "press", data, messageId: "1" }), data).toMatchObject({ ok: false, error: "telegramPage.sim.error.badButton" });
    }
    expect(await act({ intent: "press", data: "m:m", messageId: "0" })).toMatchObject({ ok: false, error: "telegramPage.sim.error.badButton" });
    expect(await act({ intent: "explode" })).toEqual({ ok: false, intent: "", error: "error.generic" });
    v = await load();
    expect(v.messages.length).toBe(before);
  });

  it("«Clear chat» removes the messages but keeps the link", async () => {
    as(DEMO_OWNER);
    await act({ intent: "link" });
    expect((await load()).messages.length).toBeGreaterThan(0);
    expect(await act({ intent: "clear" })).toEqual({ ok: true, intent: "clear" });
    const v = await load();
    expect(v.messages).toEqual([]);
    expect(v.link).toBe("self");
  });

  it("policy: staff turned off → «Link this chat» explains it; the bot turned off → explains it (nothing is linked)", async () => {
    expect((await updateSetting(env.handle.db, OWNER, "telegram", { enabled: true, personalData: "on_request", allowStaff: false })).ok).toBe(true);
    as(DEMO_STAFF);
    expect(await act({ intent: "link" })).toMatchObject({ ok: false, error: "telegramPage.my.blocked.staff_not_allowed" });
    expect((await load()).policy).toEqual({ enabled: true, allowStaff: false });
    expect((await updateSetting(env.handle.db, OWNER, "telegram", { enabled: false, personalData: "on_request", allowStaff: true }, 1)).ok).toBe(true);
    as(DEMO_OWNER);
    expect(await act({ intent: "link" })).toMatchObject({ ok: false, error: "telegramPage.sim.error.botDisabled" });
    expect(await env.handle.db.select().from(messengerLinks)).toEqual([]);
  });
});

describe("documents", () => {
  it("download returns the stored bytes of THIS chat with the right type; too large / other chat / deleted → refused", async () => {
    const t = new SimulatorTransport(env.handle.db);
    const pdf = new TextEncoder().encode("%PDF-1.7 fictional label");
    await t.deliver("sim-owner-1", [
      { kind: "document", file: { name: "label-1001.pdf", contentType: "application/pdf", bytes: pdf }, caption: "<b>Етикетка #1001</b>", protect: true },
      { kind: "document", file: { name: "huge.pdf", contentType: "application/pdf", bytes: new Uint8Array(2 * 1024 * 1024 + 1) } },
    ]);
    await t.deliver("sim-staff-1", [{ kind: "document", file: { name: "staff.csv", contentType: "text/csv", bytes: new TextEncoder().encode("a,b") } }]);
    as(DEMO_OWNER);
    const v = await load();
    const docs = v.messages.filter((x) => x.dir === "out" && x.kind === "document");
    expect(docs).toHaveLength(2);
    expect(docs[0]).toMatchObject({ name: "label-1001.pdf", contentType: "application/pdf", protect: true, downloadable: true });
    expect(docs[1]).toMatchObject({ name: "huge.pdf", downloadable: false });
    expect(JSON.stringify(v)).not.toContain(Buffer.from(pdf).toString("base64"));

    const r = await act({ intent: "download", id: String(docs[0]!.id) });
    expect(r).toMatchObject({ ok: true, intent: "download", file: { name: "label-1001.pdf", contentType: "application/pdf" } });
    expect(Buffer.from(r.ok ? r.file!.data : "", "base64").toString()).toBe("%PDF-1.7 fictional label");
    expect(await act({ intent: "download", id: String(docs[1]!.id) })).toMatchObject({ ok: false, error: "telegramPage.sim.error.noFile" });
    const [staffDoc] = await env.handle.db.select().from(messengerSimMessages).where(eq(messengerSimMessages.address, "sim-staff-1"));
    expect(await act({ intent: "download", id: String(staffDoc!.id) })).toMatchObject({ ok: false, error: "telegramPage.sim.error.noFile" });
    expect(await act({ intent: "download", id: "abc" })).toMatchObject({ ok: false, error: "telegramPage.sim.error.noFile" });
    await t.deliver("sim-owner-1", [{ kind: "delete", messageId: docs[0]!.messageId }]);
    expect(await act({ intent: "download", id: String(docs[0]!.id) })).toMatchObject({ ok: false, error: "telegramPage.sim.error.noFile" });
  });
});

describe("demo pump and untrusted HTML", () => {
  it("the loader pumps background work only for a same-origin request", async () => {
    let runs = 0;
    registerPumpStep("test.sim-page", async () => {
      runs++;
      return 0;
    }, { replace: true });
    try {
      as(DEMO_OWNER);
      await load();
      expect(runs).toBe(1);
      await load(URL_, { Origin: "https://evil.example.com" });
      expect(runs).toBe(1);
      await load(URL_, { Origin: "http://localhost" });
      expect(runs).toBe(2);
    } finally {
      unregisterPumpStep("test.sim-page");
    }
  });

  it("bot HTML with XSS attempts reaches the page only as a safe tree (no tags, no handlers, no javascript: links)", async () => {
    const t = new SimulatorTransport(env.handle.db);
    await t.deliver("sim-owner-1", [
      {
        kind: "message",
        html: '<b>ok</b><script>alert(1)</script><img src=x onerror=alert(2)><a href="javascript:alert(3)">x</a><a href="https://example.com">y</a>',
        buttons: [[{ text: "<b>btn</b>", url: "javascript:alert(4)" } as never]],
      },
    ]);
    as(DEMO_OWNER);
    const v = await load();
    const json = JSON.stringify(v);
    expect(json).not.toMatch(/<script|onerror|javascript:/i);
    const msg = lastOut(v);
    expect(msg && msg.kind === "message" ? msg.buttons : null).toEqual([[{ text: "<b>btn</b>", callback: null, url: null }]]);
  });
});
