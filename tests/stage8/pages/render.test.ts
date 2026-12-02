/**
 * Етап 8 (S8-3B): серверний рендер сторінок «Telegram» і симулятора (root → макет демо → сторінка) українською й
 * англійською, для власника й працівника: потрібні розділи є, розділів власника в працівника немає, жодного сирого ключа
 * i18n, жодного українського тексту в англійській версії сторінки, результат «Прив'язати мій Telegram» показує код,
 * команду «/start КОД» і строк; симулятор — повідомлення, кнопки, клавіатура, документ.
 * PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ShellData } from "~/components/shell-types";
import { DICTIONARIES } from "~/i18n";
import type { Locale } from "~/i18n/types";
import { resetEnvCache } from "~/lib/env.server";
import { SimulatorTransport } from "~/modules/messenger/simulator/transport.server";
import type { RequestContext } from "~/server/types";
import { createTestEnv, type TestEnv } from "../../helpers";
import { DEMO_OWNER, DEMO_STAFF, forbidRealFetch, requestContext } from "./helpers";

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
