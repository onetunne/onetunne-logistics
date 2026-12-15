/**
 * Етап 8 (S8-3B): серверний рендер сторінок «Telegram» і симулятора (root → макет демо → сторінка) українською й
 * англійською, для власника й працівника: потрібні розділи є, розділів власника в працівника немає, жодного сирого ключа
 * i18n, жодного українського тексту в англійській версії сторінки, результат «Прив'язати мій Telegram» показує код,
 * команду «/start КОД» і строк; симулятор — повідомлення, кнопки, клавіатура, документ.
 * Фінальний огляд: демо з токеном без DEMO_PASSWORD — попередження й вимкнені кнопки керування ботом (A1), невідома адреса
 * за проксі (A1), точний текст «Відключити» (E2), попередження про звільнених працівників і повторне встановлення (A3), поле
 * часу без цифрової клавіатури (E15), тихі години (E21), без дубля в панелі коду (E17), власний рядок без «Вимкнути» й
 * інструкція BotFather лише власнику (E22), чесний текст про симулятор (E23).
 * Стабілізація (пакет M): чат, що заблокував бота, — позначка в переліку власника з поясненням і банер «сповіщення
 * призупинено» з причиною й тим, як відновити, у картці самого користувача (uk, en).
 * PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShellData } from "~/components/shell-types";
import { messengerChannelState, messengerLinkCodes, messengerLinks, messengerOutbox, messengerSimMessages, settings } from "~/db/schema";
import { DICTIONARIES, makeT } from "~/i18n";
import type { Locale } from "~/i18n/types";
import { resetEnvCache } from "~/lib/env.server";
import { markLinkBlocked } from "~/modules/messenger/links.server";
import { SimulatorTransport } from "~/modules/messenger/simulator/transport.server";
import type { RequestContext } from "~/server/types";
import { createTestEnv, type TestEnv } from "../../helpers";
import { RecordingTransport, linkChat, makeDeps } from "../core/helpers";
import { DEMO_OWNER, DEMO_STAFF, TOKEN, forbidRealFetch, requestContext } from "./helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/server/context.server")>();
  return {
    ...actual,
    getRequestContext: async () => {
      if (!m.ctx) throw new Error("test context is not set");
      return m.ctx;
    },
  };
});

const telegram = await import("~/pages/telegram");
const simulator = await import("~/pages/telegram-simulator");

let env: TestEnv;

beforeAll(async () => {
  forbidRealFetch();
  delete process.env.TELEGRAM_BOT_TOKEN;
  resetEnvCache();
  env = await createTestEnv({ seed: false });
}, 120_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  await env?.close();
});

function shell(role: "owner" | "staff"): ShellData {
  const actor = role === "owner" ? DEMO_OWNER : DEMO_STAFF;
  return {
    mode: "demo",
    basePath: "/demo",
    actor: { id: actor.id, displayName: actor.displayName, role, permissions: [...actor.permissions] },
    nav: [],
    automation: { mode: "semi", globalPause: false },
    openProblems: 0,
    demo: null,
  };
}

async function render(
  mod: typeof telegram | typeof simulator,
  path: string,
  opts: { role: "owner" | "staff"; locale: Locale; fields?: Record<string, string> },
): Promise<string> {
  m.ctx = requestContext(env, opts.role === "owner" ? DEMO_OWNER : DEMO_STAFF, { locale: opts.locale });
  const routes = [
    {
      id: "root",
      path: "/",
      loader: () => ({ locale: opts.locale }),
      Component: Outlet,
      children: [
        {
          id: "routes/demo-layout",
          path: "demo",
          loader: () => shell(opts.role),
          Component: Outlet,
          children: [{ id: "page", path, loader: mod.loader, action: mod.action, Component: mod.default }],
        },
      ],
    },
  ];
  const handler = createStaticHandler(routes as never);
  let body: FormData | undefined;
  if (opts.fields) {
    body = new FormData();
    for (const [k, v] of Object.entries(opts.fields)) body.set(k, v);
  }
  const context = await handler.query(new Request(`http://localhost/demo/${path}`, { method: opts.fields ? "POST" : "GET", body }));
  if (context instanceof Response) throw new Error(`unexpected response ${context.status}`);
  expect(context.errors).toBeNull();
  const router = createStaticRouter(handler.dataRoutes, context);
  return renderToString(h(StaticRouterProvider, { router, context }));
}

/** Видимий текст (без даних гідратації й атрибутів). */
function visible(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}

const RAW_KEY = /\b(telegramPage|bot|nav|common|error|role)\.[a-zA-Z_.]+[a-z]\b/;
const uk = (key: string) => DICTIONARIES.uk[key]!;
const en = (key: string) => DICTIONARIES.en[key]!;

describe("«Telegram» page render", () => {
  it("owner, Ukrainian: every section, the simulator link, no raw keys", async () => {
    const text = visible(await render(telegram, "telegram", { role: "owner", locale: "uk" }));
    for (const key of [
      "telegramPage.title",
      "telegramPage.demo.open",
      "telegramPage.bot.title",
      "telegramPage.bot.noTokenTitle",
      "telegramPage.my.title",
      "telegramPage.my.link",
      "telegramPage.policy.title",
      "telegramPage.policy.allowStaff",
      "telegramPage.links.title",
      "telegramPage.links.empty",
      "telegramPage.about.title",
    ]) {
      expect(text, key).toContain(uk(key));
    }
    expect(text).not.toMatch(RAW_KEY);
  });

  it("staff, Ukrainian: no policy and no list of linked accounts", async () => {
    const text = visible(await render(telegram, "telegram", { role: "staff", locale: "uk" }));
    expect(text).toContain(uk("telegramPage.my.title"));
    expect(text).not.toContain(uk("telegramPage.policy.title"));
    expect(text).not.toContain(uk("telegramPage.links.title"));
    expect(text).toContain(uk("telegramPage.bot.noTokenStaff"));
    expect(text).not.toMatch(RAW_KEY);
  });

  it("English: translated, no Ukrainian text, no raw keys", async () => {
    for (const role of ["owner", "staff"] as const) {
      const text = visible(await render(telegram, "telegram", { role, locale: "en" }));
      expect(text).toContain(en("telegramPage.my.link"));
      const cyr = text.match(/[А-Яа-яІіЇїЄєҐґ]{2,}/);
      expect(cyr?.[0] ?? null, role).toBeNull();
      expect(text).not.toMatch(RAW_KEY);
    }
  });

  it("after «Link my Telegram»: the code, «/start CODE», the expiry (Kyiv) and the demo hint", async () => {
    const html = await render(telegram, "telegram", { role: "owner", locale: "uk", fields: { intent: "createCode" } });
    const text = visible(html);
    const code = text.match(/\/start ([A-Za-z0-9_-]{22})/)?.[1];
    expect(code).toBeTruthy();
    expect(text).toContain(uk("telegramPage.code.title"));
    expect(text).toMatch(/Діє до \d{2}\.\d{2}\.\d{4}, \d{2}:\d{2} \(за Києвом\)/);
    expect(text).toContain(uk("telegramPage.code.noBotDemo"));
    expect(text).toContain(uk("telegramPage.code.once"));
    expect(text).not.toMatch(RAW_KEY);
  });
});

describe("simulator render", () => {
  it("empty chat (uk) and English: hints, the link button, the input; no raw keys", async () => {
    const ukText = visible(await render(simulator, "telegram/simulator", { role: "owner", locale: "uk" }));
    for (const key of ["telegramPage.sim.title", "telegramPage.sim.link", "telegramPage.sim.clear", "telegramPage.sim.empty", "telegramPage.sim.send", "telegramPage.sim.howTitle"]) {
      expect(ukText, key).toContain(uk(key));
    }
    expect(ukText).not.toMatch(RAW_KEY);
    const enText = visible(await render(simulator, "telegram/simulator", { role: "staff", locale: "en" }));
    expect(enText).toContain(en("telegramPage.sim.title"));
    expect(enText.match(/[А-Яа-яІіЇїЄєҐґ]{2,}/)?.[0] ?? null).toBeNull();
    expect(enText).not.toMatch(RAW_KEY);
  });

  it("messages, inline buttons, the reply keyboard and a document render as elements (bot HTML sanitized)", async () => {
    const t = new SimulatorTransport(env.handle.db);
    await t.deliver("sim-owner-1", [
      { kind: "message", html: "<b>Головне меню</b>\nОберіть розділ", replyKeyboard: { rows: [["⚙️ Налаштування", "❓ Допомога"]] } },
      { kind: "message", html: 'Мова: <i>українська</i> <a href="javascript:alert(1)">x</a>', buttons: [[{ text: "🇬🇧 English", callback: "cfg:lang:en" }]] },
      { kind: "document", file: { name: "label-1001.pdf", contentType: "application/pdf", bytes: new Uint8Array(1500) }, caption: "<b>Етикетка</b>", protect: true },
      { kind: "answer", callbackId: "c1", text: "Готово" },
    ]);
    const html = await render(simulator, "telegram/simulator", { role: "owner", locale: "uk" });
    expect(html).toContain("<b>Головне меню</b>");
    expect(html).toContain("<i>українська</i>");
    expect(html).not.toMatch(/javascript:|<script>alert/);
    expect(html).toMatch(/<button[^>]*name="data"[^>]*value="cfg:lang:en"/);
    expect(html).toMatch(/<button[^>]*name="text"[^>]*value="⚙️ Налаштування"/);
    const text = visible(html);
    expect(text).toContain("label-1001.pdf");
    expect(text).toContain(uk("telegramPage.sim.download"));
    expect(text).toContain(uk("telegramPage.sim.protected"));
    expect(text).toContain("💬 Готово");
    expect(text).not.toMatch(RAW_KEY);
  });
});

// ---------------------------------------------------------------- фінальний огляд (A1, A3, E2, E15, E17, E21–E23)

/** Атрибути кнопок UI-кіту з точним підписом (у порядку появи; спершу тригер діалогу, потім кнопка підтвердження). */
function buttonsLabelled(html: string, label: string): string[] {
  const out: string[] = [];
  const re = /<button([^>]*)>(?:<span class="ot-button__spinner"[^>]*><\/span>)?<span class="ot-button__label">([^<]*)<\/span><\/button>/g;
  for (const match of html.matchAll(re)) if (visible(match[2] ?? "").trim() === label) out.push(match[1] ?? "");
  return out;
}
/** Чи вимкнено ПЕРШУ кнопку з підписом (кнопки немає — помилка тесту, а не «не вимкнено»). */
function isDisabled(attrs: string | undefined): boolean {
  if (attrs === undefined) throw new Error("button not found");
  return /\sdisabled=""/.test(attrs);
}
const count = (text: string, part: string) => text.split(part).length - 1;

describe("final review fixes on the «Telegram» page", () => {
  const ENV_KEYS = ["TELEGRAM_BOT_TOKEN", "RENDER_EXTERNAL_URL", "TRUST_PROXY", "DEMO_PASSWORD", "SESSION_SECRET"] as const;
  function setEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string>>): void {
    for (const key of ENV_KEYS) {
      const value = values[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetEnvCache();
  }
  const RENDER_URL = "https://ot-demo-fictional.onrender.com";
  const WITH_PASSWORD = { DEMO_PASSWORD: "fictional-demo-password", SESSION_SECRET: "s".repeat(40) };

  async function connectedBot(): Promise<void> {
    await env.handle.db
      .insert(messengerChannelState)
      .values({ channel: "telegram", botUsername: "OneTunneTestBot", webhookUrl: `${RENDER_URL}/telegram/webhook`, connectedAt: new Date("2026-11-30T10:00:00Z") });
  }

  beforeEach(async () => {
    const db = env.handle.db;
    await db.delete(messengerSimMessages);
    await db.delete(messengerOutbox);
    await db.delete(messengerLinkCodes);
    await db.delete(messengerLinks);
    await db.delete(messengerChannelState);
    await db.delete(settings).where(eq(settings.key, "telegram"));
    setEnv({});
  });

  afterAll(() => setEnv({}));

  it("A1 (b): demo with a real bot token but no DEMO_PASSWORD — a warning, and «Підключити ще раз» / «Перевірити зараз» / «Відключити» are disabled (uk, en)", async () => {
    setEnv({ TELEGRAM_BOT_TOKEN: TOKEN, RENDER_EXTERNAL_URL: RENDER_URL, TRUST_PROXY: "1" });
    await connectedBot();
    const html = await render(telegram, "telegram", { role: "owner", locale: "uk" });
    const text = visible(html);
    for (const key of ["telegramPage.bot.demoPasswordTitle", "telegramPage.bot.demoPasswordRequired", "telegramPage.bot.demoPasswordSimulator"]) expect(text, key).toContain(uk(key));
    expect(text).not.toContain(visible(uk("telegramPage.bot.connectHelp")).split("{url}")[0]!.trim());
    expect(isDisabled(buttonsLabelled(html, uk("telegramPage.bot.reconnect"))[0]), "reconnect").toBe(true);
    expect(isDisabled(buttonsLabelled(html, uk("telegramPage.bot.check"))[0]), "check").toBe(true);
    expect(isDisabled(buttonsLabelled(html, uk("telegramPage.bot.disconnect"))[0]), "disconnect trigger").toBe(true);
    // Симулятор лишається доступним.
    expect(html).toContain('href="/demo/telegram/simulator"');

    const enHtml = await render(telegram, "telegram", { role: "owner", locale: "en" });
    const enText = visible(enHtml);
    expect(enText).toContain(en("telegramPage.bot.demoPasswordRequired"));
    expect(enText.match(/[А-Яа-яІіЇїЄєҐґ]{2,}/)?.[0] ?? null).toBeNull();
    expect(isDisabled(buttonsLabelled(enHtml, en("telegramPage.bot.reconnect"))[0])).toBe(true);
  });

  it("A1 + E2: with DEMO_PASSWORD the buttons work; the «Відключити» dialog says exactly what stops and how to pause instead", async () => {
    setEnv({ TELEGRAM_BOT_TOKEN: TOKEN, RENDER_EXTERNAL_URL: RENDER_URL, TRUST_PROXY: "1", ...WITH_PASSWORD });
    await connectedBot();
    const html = await render(telegram, "telegram", { role: "owner", locale: "uk" });
    const text = visible(html);
    expect(text).not.toContain(uk("telegramPage.bot.demoPasswordRequired"));
    expect(text).toContain(visible(uk("telegramPage.bot.connectHelp").replace("{url}", `${RENDER_URL}/telegram/webhook`)));
    expect(isDisabled(buttonsLabelled(html, uk("telegramPage.bot.reconnect"))[0])).toBe(false);
    expect(isDisabled(buttonsLabelled(html, uk("telegramPage.bot.check"))[0])).toBe(false);
    expect(isDisabled(buttonsLabelled(html, uk("telegramPage.bot.disconnect"))[0])).toBe(false);
    expect(text).toContain(
      "Telegram перестане передавати застосунку повідомлення — бот не відповідатиме й не надсилатиме сповіщень, доки ви знову не підключите. Прив'язки збережуться.",
    );
    expect(text).toContain(visible(uk("telegramPage.bot.disconnectPauseHint")));
    expect(text).toContain(`«${uk("telegramPage.policy.enabled")}»`);
    expect(text).not.toContain("сповіщення не надходитимуть");
  });

  it("A1 (a): demo behind a proxy without RENDER_EXTERNAL_URL — the page explains why there is no webhook address", async () => {
    setEnv({ TELEGRAM_BOT_TOKEN: TOKEN, TRUST_PROXY: "1", ...WITH_PASSWORD });
    const html = await render(telegram, "telegram", { role: "owner", locale: "uk" });
    expect(visible(html)).toContain(visible(uk("telegramPage.bot.publicUrlUnknownDemo")));
    expect(isDisabled(buttonsLabelled(html, uk("telegramPage.bot.connect"))[0])).toBe(true);
  });

  it("A3 + E22: the owner sees the offboarding warning, the reinstall hint and the BotFather guide; the own row has no «Вимкнути»; staff see none of it", async () => {
    const deps = makeDeps(env, { mode: "demo", transport: new RecordingTransport() });
    await linkChat(deps, DEMO_OWNER, "800000061");
    await linkChat(deps, DEMO_STAFF, "800000062");
    const html = await render(telegram, "telegram", { role: "owner", locale: "uk" });
    const text = visible(html);
    const warning = uk("telegramPage.links.offboardingWarning");
    expect(warning).toContain(`«${uk("staff.active")}»`);
    expect(warning).toContain(`«${uk("nav.staff")}»`);
    expect(text).toContain(visible(warning));
    expect(text).toContain(uk("telegramPage.policy.reinstallHint"));
    expect(text).toContain(uk("telegramPage.about.guideTitle"));
    // Два рядки (власник «ви» + працівник), але «Вимкнути» — лише в рядку працівника (тригер діалогу + підтвердження).
    expect(text).toMatch(/Власник · ви/);
    expect(count(text, uk("telegramPage.links.disableTitle"))).toBe(1);
    expect(buttonsLabelled(html, uk("telegramPage.links.disable")).filter((a) => a.includes('aria-haspopup="dialog"'))).toHaveLength(1);

    const staff = visible(await render(telegram, "telegram", { role: "staff", locale: "uk" }));
    for (const key of ["telegramPage.links.offboardingWarning", "telegramPage.policy.reinstallHint", "telegramPage.about.guideTitle", "telegramPage.about.guide1"]) {
      expect(staff, key).not.toContain(visible(uk(key)));
    }
    expect(staff).toContain(uk("telegramPage.about.title"));
  });

  it("E15 + E21: the report-time field has no numeric keypad (no «:» on iPhone); quiet hours 22:00–08:00 (Kyiv) are explained (uk, en)", async () => {
    const deps = makeDeps(env, { mode: "demo", transport: new RecordingTransport() });
    await linkChat(deps, DEMO_OWNER, "800000071");
    const html = await render(telegram, "telegram", { role: "owner", locale: "uk" });
    const input = html.match(/<input[^>]*name="dailyReportTime"[^>]*>/)?.[0] ?? "";
    expect(input).toContain('value="21:00"');
    expect(input).not.toMatch(/inputmode=/i);
    expect(input).toContain('pattern="([01][0-9]|2[0-3]):[0-5][0-9]"');
    const text = visible(html);
    expect(text).toContain("Тихі години: з 22:00 до 08:00 за Києвом усі сповіщення приходять без звуку. Вони не затримуються — лише без сигналу.");
    const enText = visible(await render(telegram, "telegram", { role: "owner", locale: "en" }));
    expect(enText).toContain("Quiet hours: from 22:00 to 08:00 Kyiv time all notifications arrive silently.");
  });

  it("E17 + E23: the demo code panel names «Прив'язати цей чат» once; the demo banner does not claim the simulator works «так само, як бот у Telegram»", async () => {
    const html = await render(telegram, "telegram", { role: "owner", locale: "uk", fields: { intent: "createCode" } });
    const text = visible(html);
    expect(text).toContain(uk("telegramPage.code.noBotDemo"));
    expect(text).not.toContain(uk("telegramPage.code.demoSimulator"));
    expect(count(text, "«Прив'язати цей чат»")).toBe(1);
    expect(html).toContain('href="/demo/telegram/simulator"');
    expect(text).toContain(uk("telegramPage.demo.body"));
    expect(text).toContain("на справжньому Telegram ще не перевірено");
    expect(text).not.toContain("так само, як бот у Telegram");
  });

  it("blocked chat (the bot was blocked in Telegram): the owner's list marks the row and explains it; the user's own card says notifications are paused, why and how to resume (uk, en)", async () => {
    const deps = makeDeps(env, { mode: "demo", transport: new RecordingTransport() });
    await linkChat(deps, DEMO_OWNER, "800000081");
    const staffLink = await linkChat(deps, DEMO_STAFF, "800000082");
    const paused = (locale: Locale) => {
      const t = makeT(locale);
      return visible(t("telegramPage.my.chatBlocked", { reason: t("telegramPage.my.chatBlockedReason.bot_blocked") }));
    };
    // Нічого не заблоковано — ні позначки, ні пояснення, ні банера.
    const clean = visible(await render(telegram, "telegram", { role: "owner", locale: "uk" }));
    expect(clean).not.toContain(uk("telegramPage.links.statusBlocked"));
    expect(clean).not.toContain(visible(uk("telegramPage.links.blockedHint")));
    expect(visible(await render(telegram, "telegram", { role: "staff", locale: "uk" }))).not.toContain(paused("uk"));

    expect(await markLinkBlocked(env.handle.db, staffLink, "bot_blocked", new Date())).toBe(true);
    for (const [locale, d] of [
      ["uk", uk],
      ["en", en],
    ] as const) {
      const owner = visible(await render(telegram, "telegram", { role: "owner", locale }));
      expect(owner, locale).toContain(d("telegramPage.links.statusBlocked"));
      expect(owner, locale).toContain(visible(d("telegramPage.links.blockedHint")));
      expect(owner, locale).not.toContain(paused(locale)); // власний чат власника доступний
      expect(owner, locale).not.toMatch(RAW_KEY);
      const staff = visible(await render(telegram, "telegram", { role: "staff", locale }));
      expect(staff, locale).toContain(paused(locale));
      expect(staff, locale).not.toContain(d("telegramPage.links.statusBlocked")); // переліку прив'язок у працівника немає
      expect(staff, locale).not.toMatch(RAW_KEY);
    }
  });
});
