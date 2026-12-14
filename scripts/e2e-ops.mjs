#!/usr/bin/env node
/**
 * E2E-перевірка робочих пріоритетів (комплектація в Telegram, центр проблем, сповіщення власнику) у ДЕМО в справжньому
 * браузері (Playwright/Chromium). Лише /demo/*: справжнього Telegram немає — бот працює в симуляторі чату
 * /demo/telegram/simulator (той самий конвеєр ядра, що вебхук Telegram; повідомлення лишаються в демо-базі). Дані вигадані.
 * Реальних накладних і повідомлень клієнтам немає (у демо лише тестовий перевізник і симулятор).
 *
 * Сценарій (детермінований — на початку скидає демо-дані, як E2E етапів 5–8):
 *  - власник (ПК 1280): прив'язує чат симулятора; клавіатура бота має «📦 Комплектація» і «🚨 Проблеми»;
 *  - працівник (iPhone 390×844): код зі сторінки «Telegram» → «/start КОД» у симуляторі; «📦 Комплектація» — першою,
 *    «🚨 Проблеми» є, «💰 Фінанси» немає;
 *  - власник імітує нове оплачене замовлення → працівник отримує картку «📦 Зібрати замовлення …» (товари з кількостями,
 *    коробка, без цін) → «✋ Взяти в роботу» → «✔️ Зібрано» → «📦 Запаковано» → «✅ Підтвердити» → «запаковано»;
 *    на сторінці замовлення власника — кроки комплектації з виконавцем «Demo Staff»;
 *  - друге замовлення → «❗ Немає товару» → товар → «Без коментаря» → проблема в центрі «Проблеми» і зведення
 *    «🚨 Проблемн…» в чаті власника → у боті власника «🚨 Проблеми» → картка → «✅ Вирішено» → підтвердження;
 *  - «Проблеми»: «Перевірити зараз» → «Перевірку виконано…»; вкладка «Вирішені» містить закриту проблему;
 *  - «Налаштування» → «Сповіщення»: поріг «На митниці довше ніж» 3 → 5 → збережено → після перезавантаження 5 → назад 3;
 *  - працівник: «Налаштування» → 403; телефони 390: «Проблеми», «Комплектація → До збору», симулятор — без
 *    горизонтальної прокрутки; англійська: «Проблеми» й «Комплектація» без сирих ключів;
 *  - на кожній сторінці: помилки консолі, помилки сторінки, гідратація React, відповіді HTTP ≥ 400; знімок на кожен крок.
 *
 * Використання: зібрати й запустити демо (`npm run demo` або `npm run build && npm run start:demo`), потім
 *   BASE_URL=http://localhost:3000 SCREENSHOTS_DIR=/tmp/e2e-ops node scripts/e2e-ops.mjs  (або `npm run test:e2e:ops`).
 *   Знімки й `e2e-ops-report.json` — у SCREENSHOTS_DIR (не комітити). Код виходу 1, якщо є невдалі кроки.
 *   Потрібен пакет `playwright` з Chromium. Налагодження: E2E_SKIP_EN=1, E2E_TIMEOUT — мс на дію (типово 15000).
 */
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { createRequire } from "node:module";

const BASE = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/+$/, "");
const ORIGIN = new URL(BASE).origin;
const OUT = process.env.SCREENSHOTS_DIR ?? "screenshots/ops";
const ACTION_TIMEOUT = Number(process.env.E2E_TIMEOUT ?? 15000);
/** Відповідь бота в симуляторі (дія + оновлення сторінки кожні 3 с). */
const BOT_TIMEOUT = Math.max(20_000, ACTION_TIMEOUT * 2);
/** Масова операція в демо: «насос» симулятора (кожні 3 с) і масової сторінки застосунку. */
const OPERATION_TIMEOUT = Math.max(150_000, ACTION_TIMEOUT * 10);
const SKIP_PHONES = Boolean(process.env.E2E_SKIP_PHONES);
const SKIP_EN = Boolean(process.env.E2E_SKIP_EN);
const SIM = "/demo/telegram/simulator";
const TG = "/demo/telegram";
const CODE_RE = /\/start ([A-Za-z0-9_-]{22})/;

async function loadPlaywright() {
  try {
    return await import("playwright");
  } catch {
    try {
      const globalRoot = execSync("npm root -g", { encoding: "utf8" }).trim();
      return createRequire(path.join(globalRoot, "noop.js"))("playwright");
    } catch {
      console.error("Playwright не встановлено. Встановіть: npm i -D playwright && npx playwright install chromium");
      process.exit(2);
    }
  }
}
const { chromium } = await loadPlaywright();
process.on("unhandledRejection", (e) => console.log(`    ! unhandled: ${String(e?.message ?? e).split("\n")[0]}`));
fs.mkdirSync(OUT, { recursive: true });
const started = Date.now();

// ---------------------------------------------------------------------------
// Результати
// ---------------------------------------------------------------------------
/** @type {{name:string, viewport:string, role:string, status:"pass"|"fail"|"skip", details:string, checks:number, screenshot?:string}[]} */
const results = [];
/** @type {{role:string, viewport:string, url:string, kind:string, text:string}[]} */
const pageIssues = [];
const state = {};

class Skip extends Error {}

let shotIndex = 0;
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 70);
async function shot(page, name) {
  const file = path.join(OUT, `${String(++shotIndex).padStart(3, "0")}-${slug(name)}.png`);
  await page.screenshot({ path: file, fullPage: true }).catch(() => {});
  return file;
}

/** Крок: fn(ck, skip). skip(причина) — крок SKIPPED (розділ недоступний — запобіжник), не помилка. */
async function step(name, meta, page, fn) {
  const checks = [];
  const ck = (cond, msg) => {
    checks.push({ ok: Boolean(cond), msg });
    console.log(`    ${cond ? "✓" : "✗"} ${msg}`);
    return Boolean(cond);
  };
  const skip = (reason) => {
    throw new Skip(reason);
  };
  console.log(`▶ ${name} [${meta.role} ${meta.viewport}]`);
  let error = null;
  let skipped = null;
  try {
    await fn(ck, skip);
  } catch (e) {
    if (e instanceof Skip) {
      skipped = e.message;
      console.log(`    ⤼ SKIPPED: ${skipped}`);
    } else {
      error = e;
      console.log(`    ✗ ERROR ${String(e?.message ?? e).split("\n")[0]}`);
    }
  }
  const failed = checks.filter((c) => !c.ok).map((c) => c.msg);
  const status = error || failed.length > 0 ? "fail" : skipped !== null ? "skip" : checks.length === 0 ? "fail" : "pass";
  const screenshot = page ? await shot(page, `${meta.role}-${meta.viewport}-${name}`) : undefined;
  const details = [
    `${checks.length - failed.length}/${checks.length} checks passed`,
    skipped !== null ? `SKIPPED: ${skipped}` : null,
    checks.length === 0 && !error && skipped === null ? "NO CHECKS RAN" : null,
    failed.length ? `FAILED: ${failed.join(" | ")}` : null,
    error ? `ERROR: ${String(error?.message ?? error).split("\n").slice(0, 3).join(" ")}` : null,
  ]
    .filter(Boolean)
    .join("; ");
  results.push({ name, viewport: meta.viewport, role: meta.role, status, details, checks: checks.length, screenshot });
  return status === "pass";
}

// ---------------------------------------------------------------------------
// Спостереження за сторінкою: консоль, помилки сторінки, гідратація, HTTP ≥ 400
// ---------------------------------------------------------------------------
const HYDRATION_RE = /Minified React error #(418|423|425)|Hydration failed|hydrat|did not match|server rendered HTML/i;

function monitor(page, meta) {
  page.__expect = null;
  const record = (url, kind, text) => pageIssues.push({ role: meta.role, viewport: meta.viewport, url, kind, text: String(text).slice(0, 400) });
  page.on("console", (m) => {
    if (m.type() !== "error" && !(m.type() === "warning" && HYDRATION_RE.test(m.text()))) return;
    const text = m.text();
    if (page.__expect && /Failed to load resource: the server responded with a status of (\d+)/.test(text)) {
      const code = Number(text.match(/status of (\d+)/)?.[1]);
      if (page.__expect.statuses.has(code)) return;
    }
    record(page.url(), HYDRATION_RE.test(text) ? "hydration" : "console", text);
  });
  page.on("pageerror", (e) => record(page.url(), HYDRATION_RE.test(String(e)) ? "hydration" : "pageerror", String(e?.stack ?? e)));
  page.on("requestfailed", (r) => {
    const f = r.failure()?.errorText ?? "";
    if (/ERR_ABORTED|NS_BINDING_ABORTED/.test(f)) return;
    record(r.url(), "requestfailed", `${r.method()} ${f}`);
  });
  page.on("response", (r) => {
    const s = r.status();
    if (s < 400) return;
    if (page.__expect?.statuses.has(s)) return;
    record(r.url(), "http", `${r.request().method()} ${s}`);
  });
}

// ---------------------------------------------------------------------------
// Допоміжні дії
// ---------------------------------------------------------------------------
const norm = (s) => String(s ?? "").replace(/[   ]/g, " ").replace(/\s+/g, " ").trim();

async function settle(page) {
  await page.waitForLoadState("networkidle", { timeout: ACTION_TIMEOUT }).catch(() => {});
}

async function go(page, p) {
  const res = await page.goto(p.startsWith("http") ? p : `${BASE}${p}`, { waitUntil: "domcontentloaded" });
  await settle(page);
  return res;
}

async function mainText(page) {
  return norm(await page.locator("main").first().innerText().catch(async () => page.locator("body").innerText()));
}

async function hOverflow(page) {
  return page.evaluate(() => {
    const de = document.documentElement;
    const ok = de.scrollWidth <= de.clientWidth + 1;
    let widest = null;
    if (!ok) {
      for (const el of document.querySelectorAll("body *")) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0 || getComputedStyle(el).position === "fixed") continue;
        let p = el.parentElement;
        let clipped = false;
        while (p && p !== document.body) {
          if (/(auto|scroll|hidden|clip)/.test(getComputedStyle(p).overflowX)) {
            clipped = true;
            break;
          }
          p = p.parentElement;
        }
        if (!clipped && r.right > de.clientWidth + 1 && (!widest || r.right > widest.right))
          widest = { right: Math.round(r.right), tag: el.tagName.toLowerCase(), cls: String(el.className).slice(0, 60), text: (el.textContent ?? "").trim().slice(0, 50) };
      }
    }
    return { ok, scrollWidth: de.scrollWidth, clientWidth: de.clientWidth, widest };
  });
}

async function pageBasics(page, ck, name) {
  const title = (await page.title()).trim();
  ck(title.length > 0, `${name}: <title> present («${title.slice(0, 60)}»)`);
  ck((await page.locator("h1").count()) >= 1, `${name}: has an h1`);
  const h = await hOverflow(page);
  ck(h.ok, `${name}: no horizontal page overflow (${h.scrollWidth}/${h.clientWidth}${h.widest ? ` widest: ${JSON.stringify(h.widest)}` : ""})`);
}

async function visit(page, p, ck, { name = p, status = 200, basics = true } = {}) {
  const res = await go(page, p);
  ck(res?.status() === status, `${name}: HTTP ${status} (${res?.status()})`);
  if (basics && status === 200) await pageBasics(page, ck, name);
  return res;
}

async function setPref(context, intent, value) {
  const r = await context.request.post(`${BASE}/preferences`, {
    form: { intent, value, redirectTo: "/demo" },
    headers: { Origin: ORIGIN },
    maxRedirects: 0,
  });
  if (r.status() !== 302) throw new Error(`preferences ${intent}=${value} → ${r.status()}`);
}

/** Дрібні цілі дотику (< 24×24) серед керувальних елементів <main>. */
async function smallTapTargets(page) {
  return page.evaluate(() => {
    const small = [];
    for (const el of document.querySelectorAll("main button, main a.ot-button, main .ot-sim-key, main [role=button], main input:not([type=hidden]), main select, main summary")) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === "hidden" || cs.display === "none") continue;
      if ((el.type === "checkbox" || el.type === "radio") && el.closest("label")) continue;
      if (el.closest("dialog:not([open])")) continue;
      if (r.width < 24 || r.height < 24) small.push({ tag: el.tagName.toLowerCase(), name: (el.textContent || el.getAttribute("aria-label") || "").trim().slice(0, 30), w: Math.round(r.width), h: Math.round(r.height) });
    }
    return small;
  });
}

/** Заголовки карток <main>. */
async function cardTitles(page) {
  return page.locator("main section.ot-card .ot-card__title").allInnerTexts().then((a) => a.map(norm));
}

async function bannerText(page) {
  return norm((await page.locator("main .ot-banner").allInnerTexts().catch(() => [])).join(" | "));
}

/** Чекає текст re у <main> (після надсилання форми: відповідь дії й повторне завантаження даних). */
async function waitMain(page, re, timeout = BOT_TIMEOUT) {
  return page
    .waitForFunction(([src, flags]) => new RegExp(src, flags).test(document.querySelector("main")?.innerText ?? ""), [re.source, re.flags], { timeout, polling: 200 })
    .then(() => true)
    .catch(() => false);
}

// ---------------------------------------------------------------------------
// Симулятор чату
// ---------------------------------------------------------------------------
/** Кількість рядків чату (бульбашки й службові рядки). */
async function chatCount(page) {
  return page.locator(".ot-sim-messages > *").count();
}

/** Тексти рядків чату: повідомлення бота — лише бульбашка (без підписів кнопок під нею). */
async function chatTexts(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll(".ot-sim-messages > *")].map((r) => ((r.querySelector(".ot-sim-bubble") ?? r).textContent ?? "").replace(/\s+/g, " ").trim()),
  );
}

/**
 * Темп як у людини: ядро бота обмежує вхідні оновлення одного чату (MESSENGER_LIMITS.inboundPerMinute = 30 за хвилину,
 * далі «Забагато повідомлень» і мовчання) — E2E надсилає не більше 24 за 61 с у чат ролі (чат спільний для сторінок
 * однієї ролі: ПК, телефони, англійська).
 */
const SENT_BY_ROLE = new Map();
async function pace(page) {
  const role = page.__meta?.role ?? "owner";
  const list = SENT_BY_ROLE.get(role) ?? [];
  SENT_BY_ROLE.set(role, list);
  const now = Date.now();
  while (list.length > 0 && now - list[0] > 61_000) list.shift();
  if (list.length >= 24) {
    const wait = 61_000 - (now - list[0]) + 250;
    console.log(`    … pacing ${Math.round(wait / 1000)} s (inbound limit per chat)`);
    await page.waitForTimeout(wait);
    list.shift();
  }
  list.push(Date.now());
}

/** Позначка перед дією (і темп): кількість рядків і їхні тексти (бот часто РЕДАГУЄ повідомлення з кнопкою — T108). */
async function mark(page) {
  await pace(page);
  return { since: await chatCount(page), before: await chatTexts(page) };
}
const ANY = { since: 0, before: [] };

/**
 * Чекає рядок чату БОТА (не власне повідомлення користувача) з текстом re, якого не було до дії: новий (індекс ≥ since)
 * або відредагований (текст змінився). Повертає текст знайденого рядка або null.
 */
async function waitChat(page, re, m = ANY, timeout = BOT_TIMEOUT) {
  const handle = await page
    .waitForFunction(
      ([src, flags, since, before]) => {
        const rx = new RegExp(src, flags);
        const rows = [...document.querySelectorAll(".ot-sim-messages > *")];
        for (let i = rows.length - 1; i >= 0; i--) {
          if (rows[i].matches(".ot-sim-bubble--in")) continue;
          const t = ((rows[i].querySelector(".ot-sim-bubble") ?? rows[i]).textContent ?? "").replace(/\s+/g, " ").trim();
          if (rx.test(t) && (i >= since || !before.includes(t))) return t;
        }
        return null;
      },
      [re.source, re.flags, m.since, m.before],
      { timeout, polling: 300 },
    )
    .catch(() => null);
  return handle ? await handle.jsonValue() : null;
}

async function simOpen(page, ck, name = SIM) {
  await visit(page, SIM, ck, { name });
  await page.locator(".ot-sim-phone").waitFor({ timeout: ACTION_TIMEOUT });
}

/** Надсилає текст у поле введення; повертає позначку для waitChat. */
async function simSend(page, text) {
  const m = await mark(page);
  await page.locator("#ot-sim-text").fill(text);
  await page.locator(".ot-sim-send").click();
  return m;
}

/** Кнопки постійної клавіатури бота. */
async function keyboard(page) {
  return (await page.locator(".ot-sim-keyboard button").allInnerTexts()).map(norm);
}

async function simKey(page, label) {
  const m = await mark(page);
  await page.locator(".ot-sim-keyboard button", { hasText: label }).first().click();
  return m;
}

/** Натискає ОСТАННЮ активну inline-кнопку з текстом re (під повідомленнями бота). */
async function simPress(page, re) {
  const button = page.locator(".ot-sim-inline button:not([disabled])").filter({ hasText: re }).last();
  await button.waitFor({ timeout: BOT_TIMEOUT });
  const m = await mark(page);
  await button.click();
  return m;
}

async function hasInline(page, re) {
  return (await page.locator(".ot-sim-inline button").filter({ hasText: re }).count()) > 0;
}

/** Чекає, доки з'явиться inline-кнопка з текстом re (наприклад, номери замовлень у списку). */
async function waitInline(page, re, timeout = BOT_TIMEOUT) {
  return page
    .waitForFunction(
      ([src, flags]) => [...document.querySelectorAll(".ot-sim-inline button:not([disabled])")].some((b) => new RegExp(src, flags).test(b.textContent ?? "")),
      [re.source, re.flags],
      { timeout, polling: 300 },
    )
    .then(() => true)
    .catch(() => false);
}

/** Чи зареєстровано розділ (кнопка на постійній клавіатурі бота). */
async function sectionVisible(page, label) {
  return (await keyboard(page)).some((k) => k === label);
}

/**
 * Сирі ключі i18n у чаті (рядки від fromIndex: повідомлення й кнопки під ними; клавіатура; підказка поля) — ознака
 * неперекладеного тексту бота.
 */
async function chatRawKeys(page, fromIndex = 0) {
  const texts = await page.evaluate(
    (from) => [
      ...[...document.querySelectorAll(".ot-sim-messages > *")].slice(from).flatMap((e) => [...e.querySelectorAll(".ot-sim-bubble, button, p")].map((x) => x.textContent ?? "")),
      ...[...document.querySelectorAll(".ot-sim-keyboard button")].map((e) => e.textContent ?? ""),
      document.querySelector("#ot-sim-text")?.getAttribute("placeholder") ?? "",
    ],
    fromIndex,
  );
  return [...new Set(texts.flatMap((t) => t.match(/\b(bot|telegramPage|common|error)\.[a-z][a-zA-Z_]*\.[a-zA-Z_]+(?:\.[a-zA-Z_]+)*/g) ?? []))];
}

/** Перевірка кроку: у повідомленнях, що з'явилися з початку кроку (fromIndex), немає сирих ключів. */
async function noRawKeys(page, ck, fromIndex = 0) {
  const raw = await chatRawKeys(page, fromIndex);
  ck(raw.length === 0, `no raw i18n keys in the chat${raw.length ? ` (${raw.slice(0, 5).join(", ")})` : ""}`);
}

const NOT_UNDERSTOOD = /Не зрозумів|didn't understand|did not understand/;
const UA_TEXT = /[А-Яа-яІіЇїЄєҐґ]{2,}/;
const RAW_KEY = /\b(telegramPage|bot|nav|common|error)\.[a-zA-Z_]+\.[a-zA-Z_.]+/;

// ---------------------------------------------------------------------------
// Браузер і ролі
// ---------------------------------------------------------------------------
const browser = await chromium.launch();

async function rolePage(role, viewport = { width: 1280, height: 900 }, locale = "uk", scale = 1) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: scale, locale: locale === "en" ? "en-US" : "uk-UA", acceptDownloads: true });
  await setPref(ctx, "demoRole", role);
  await setPref(ctx, "locale", locale);
  const page = await ctx.newPage();
  page.__meta = { role, viewport: `${viewport.width}x${viewport.height}${locale === "en" ? "-en" : ""}` };
  monitor(page, page.__meta);
  page.setDefaultTimeout(ACTION_TIMEOUT);
  return { ctx, page };
}


// ---------------------------------------------------------------------------
// Сценарій робочих пріоритетів
// ---------------------------------------------------------------------------
/** Картка комплектації працівнику приходить через «насос» симулятора (прохід джерел — щонайбільше раз на 5 с). */
const CARD_TIMEOUT = Math.max(60_000, ACTION_TIMEOUT * 4);
const PROBLEMS = "/demo/problems";
const PICKING_TAB = "/demo/picking?tab=pick";
const MONEY_RE = /₴|грн|UAH|EUR|€|\$|USD|PLN|zł/;
const PHONE = { width: 390, height: 844 };

/** Номер нового демо-замовлення: кнопка «Імітувати нове оплачене замовлення» на головній (дія демо, як webhook orders/paid). */
async function simulateOrder(page, ck) {
  await visit(page, "/demo", ck, { name: "/demo", basics: false });
  const button = page.getByRole("button", { name: "Імітувати нове оплачене замовлення" });
  ck((await button.count()) === 1, "«Імітувати нове оплачене замовлення» on the dashboard");
  await button.click();
  ck(await waitMain(page, /Надійшло нове демо-замовлення #\d+/), "«Надійшло нове демо-замовлення …»");
  const number = (await mainText(page)).match(/Надійшло нове демо-замовлення (#\d+)/)?.[1] ?? null;
  ck(Boolean(number), `order number from the banner (${number})`);
  return number;
}

/** Кнопки inline під ОСТАННІМ повідомленням бота з текстом re. */
async function buttonsUnder(page, re) {
  const row = page.locator(".ot-sim-messages > *").filter({ hasText: re }).last();
  return (await row.locator(".ot-sim-inline button:not([disabled])").allInnerTexts()).map(norm);
}

/** Натискає кнопку з текстом label під ОСТАННІМ повідомленням бота з текстом re. */
async function pressUnder(page, re, label) {
  const row = page.locator(".ot-sim-messages > *").filter({ hasText: re }).last();
  const button = row.locator(".ot-sim-inline button:not([disabled])").filter({ hasText: label }).first();
  await button.waitFor({ timeout: BOT_TIMEOUT });
  const m = await mark(page);
  await button.click();
  return m;
}

/** Відкриває сторінку замовлення за номером (пошук у списку «Замовлення»). */
async function openOrder(page, ck, number) {
  await visit(page, `/demo/orders?q=${encodeURIComponent(number)}`, ck, { name: `orders ?q=${number}`, basics: false });
  const link = page.locator(`main a[href*="/demo/orders/"]`).filter({ hasText: number }).first();
  ck((await link.count()) === 1, `order ${number} found in the orders list`);
  const href = await link.getAttribute("href");
  ck(/^\/demo\/orders\/[0-9a-f-]{36}$/.test(href ?? ""), `order link (${href})`);
  await visit(page, href, ck, { name: `order ${number}`, basics: false });
}

try {
  // ======================= ВЛАСНИК, ПК 1280 =======================
  const D = { role: "owner", viewport: "1280x900" };
  const { ctx: ownerCtx, page: p } = await rolePage("owner");

  await step("reset demo data (fresh seed, empty messenger tables)", D, p, async (ck) => {
    const r = await ownerCtx.request.post(`${BASE}/demo/settings`, { form: { intent: "resetDemo" }, headers: { Origin: ORIGIN }, timeout: 180_000 });
    ck(r.ok(), `reset accepted (${r.status()})`);
    await visit(p, TG, ck, { name: "telegram page after reset" });
  });

  await step("owner links the simulator chat; the keyboard has «📦 Комплектація» and «🚨 Проблеми»", D, p, async (ck) => {
    await simOpen(p, ck);
    const since = await mark(p);
    await p.getByRole("button", { name: "Прив'язати цей чат" }).click();
    ck(Boolean(await waitChat(p, /Telegram прив'язано/, since)), "bot: «Telegram прив'язано»");
    await p.locator(".ot-sim-keyboard").waitFor({ timeout: BOT_TIMEOUT });
    const kb = await keyboard(p);
    ck(kb.includes("📦 Комплектація"), `owner keyboard has «📦 Комплектація» (${kb.join(" · ")})`);
    ck(kb.includes("🚨 Проблеми"), "owner keyboard has «🚨 Проблеми»");
    ck(kb.includes("💰 Фінанси"), "owner keyboard has «💰 Фінанси»");
  });

  // ======================= ПРАЦІВНИК, iPhone 390 =======================
  const S = { role: "staff", viewport: "390x844" };
  const { ctx: staffCtx, page: s } = await rolePage("staff", PHONE, "uk", 2);

  await step("staff (iPhone): code from «Telegram» → «/start CODE» in the simulator; «📦 Комплектація» first, no finance", S, s, async (ck) => {
    await visit(s, TG, ck, { name: `${TG} (staff)` });
    await s.getByRole("button", { name: "Прив'язати мій Telegram" }).click();
    await waitMain(s, /Код прив'язки/);
    const code = (await mainText(s)).match(CODE_RE)?.[1];
    ck(Boolean(code), "staff code shown");
    await simOpen(s, ck, `${SIM} (staff)`);
    const since = await simSend(s, `/start ${code}`);
    ck(Boolean(await waitChat(s, /Telegram прив'язано/, since)), "linked by typing «/start CODE»");
    await s.locator(".ot-sim-keyboard").waitFor({ timeout: BOT_TIMEOUT });
    const kb = await keyboard(s);
    ck(kb[0] === "📦 Комплектація", `«📦 Комплектація» is the first button (${kb.join(" · ")})`);
    ck(kb.includes("🚨 Проблеми"), "staff keyboard has «🚨 Проблеми» (problems.view)");
    ck(!kb.includes("💰 Фінанси"), "no «💰 Фінанси» for staff");
    const h = await hOverflow(s);
    ck(h.ok, `simulator fits the phone (${h.scrollWidth}/${h.clientWidth})`);
  });

  await step("staff: «📦 Комплектація» → picking queue screen (no prices)", S, s, async (ck) => {
    const start = await chatCount(s);
    const since = await simKey(s, "📦 Комплектація");
    const screen = await waitChat(s, /До збору|Немає замовлень до збору/, since);
    ck(Boolean(screen), `picking screen («${(screen ?? "").slice(0, 70)}»)`);
    ck(!MONEY_RE.test(screen ?? ""), "no amounts on the picking screen");
    await noRawKeys(s, ck, start);
  });

  // ------------------------------------------------ замовлення 1: повний цикл комплектації
  await step("owner simulates a new paid order (demo action, no real Shopify)", D, p, async (ck) => {
    state.order1 = await simulateOrder(p, ck);
  });

  await step("staff receives the picking card: number, items with quantities, box, no prices; «✋ Взяти в роботу» / «📋 Відкрити»", S, s, async (ck) => {
    if (!state.order1) throw new Error("no order number from the previous step");
    await simOpen(s, ck, `${SIM} (staff, card)`);
    const title = new RegExp(`Зібрати замовлення ${state.order1}\\b`);
    const card = await waitChat(s, title, ANY, CARD_TIMEOUT);
    ck(Boolean(card), `card «📦 Зібрати замовлення ${state.order1}» arrived`);
    state.card1 = card ?? "";
    ck(/Товари — усього \d+ шт\.:/.test(state.card1), "items header with the total quantity");
    ck(/1\. .+ — × \d+/.test(state.card1), "each item on its own numbered line with «× N»");
    ck(/Коробка/.test(state.card1), "box line (recommended box or «не визначено»)");
    ck(!MONEY_RE.test(state.card1), "no prices or amounts in the card");
    const buttons = await buttonsUnder(s, title);
    ck(buttons.includes("✋ Взяти в роботу") && buttons.includes("📋 Відкрити"), `card buttons: ${buttons.join(" · ")}`);
    // Одне повідомлення на замовлення: картка комплектації типово замінює «🆕 Нове замовлення» (дубль — знахідка E2E).
    const dupRe = new RegExp(`Нове замовлення.*${state.order1}\\b`);
    const texts = await s.$$eval(".ot-sim-messages .ot-sim-bubble", (els) => els.map((e) => (e.textContent ?? "").replace(/\s+/g, " ").trim()));
    ck(!texts.some((t) => dupRe.test(t)), `no separate «🆕 Нове замовлення ${state.order1}» in the staff chat`);
    await noRawKeys(s, ck);
  });

  await step("staff: «✋ Взяти в роботу» → «Узято в роботу: Demo Staff» and the next actions", S, s, async (ck) => {
    const title = new RegExp(`Зібрати замовлення ${state.order1}\\b`);
    const since = await pressUnder(s, title, "✋ Взяти в роботу");
    const live = await waitChat(s, /Узято в роботу: Demo Staff/, since);
    ck(Boolean(live), "state «🙋 Узято в роботу: Demo Staff, …»");
    ck(/\d{2}:\d{2}/.test(live ?? ""), "time of the step is shown");
    const buttons = await buttonsUnder(s, /Узято в роботу: Demo Staff/);
    for (const b of ["✔️ Зібрано", "📦 Запаковано", "❗ Немає товару", "⚠️ Інша проблема", "↩️ Відмовитися"]) ck(buttons.includes(b), `button «${b}»`);
    ck(!MONEY_RE.test(live ?? ""), "no amounts in the live card");
  });

  await step("staff: «✔️ Зібрано» → «Зібрано: Demo Staff»", S, s, async (ck) => {
    const since = await pressUnder(s, /Узято в роботу: Demo Staff/, "✔️ Зібрано");
    ck(Boolean(await waitChat(s, /Зібрано: Demo Staff/, since)), "state «✔️ Зібрано: Demo Staff, …»");
  });

  await step("staff: «📦 Запаковано» → confirmation → «✅ Підтвердити» → «запаковано»", S, s, async (ck) => {
    let since = await pressUnder(s, /Зібрано: Demo Staff/, "📦 Запаковано");
    const confirm = await waitChat(s, new RegExp(`Запакувати замовлення ${state.order1}\\?`), since);
    ck(Boolean(confirm), `confirmation «📦 Запакувати замовлення ${state.order1}?»`);
    ck(!MONEY_RE.test(confirm ?? ""), "no amounts in the confirmation");
    since = await pressUnder(s, new RegExp(`Запакувати замовлення ${state.order1}\\?`), "✅ Підтвердити");
    const done = await waitChat(s, new RegExp(`Замовлення ${state.order1} запаковано|Уже запаковано`), since);
    ck(Boolean(done), `«✅ Замовлення ${state.order1} запаковано» (${(done ?? "").slice(0, 90)})`);
    await noRawKeys(s, ck);
  });

  await step("owner: the order page shows the picking steps done by «Demo Staff»", D, p, async (ck) => {
    await openOrder(p, ck, state.order1);
    const text = await mainText(p);
    ck(/Узято в роботу/.test(text) && /Зібрано/.test(text) && /Запаковано/.test(text), "steps «Узято в роботу», «Зібрано», «Запаковано»");
    ck((text.match(/Demo Staff/g) ?? []).length >= 2, "worker «Demo Staff» recorded on the steps");
    ck(!/ще ні.*ще ні.*ще ні/.test(text), "not all steps pending");
  });

  // ------------------------------------------------ замовлення 2: «Немає товару» → проблема → власник
  await step("owner simulates a second paid order", D, p, async (ck) => {
    state.order2 = await simulateOrder(p, ck);
  });

  await step("staff: card for the 2nd order → «✋ Взяти в роботу» → «❗ Немає товару» → item → «Без коментаря» → reported", S, s, async (ck) => {
    if (!state.order2) throw new Error("no order number from the previous step");
    await simOpen(s, ck, `${SIM} (staff, card 2)`);
    const title = new RegExp(`Зібрати замовлення ${state.order2}\\b`);
    ck(Boolean(await waitChat(s, title, ANY, CARD_TIMEOUT)), `card for ${state.order2} arrived`);
    let since = await pressUnder(s, title, "✋ Взяти в роботу");
    ck(Boolean(await waitChat(s, /Узято в роботу: Demo Staff/, since)), "taken");
    since = await pressUnder(s, /Узято в роботу: Demo Staff/, "❗ Немає товару");
    ck(Boolean(await waitChat(s, /Якого товару немає\?/, since)), "«Якого товару немає?»");
    const items = (await buttonsUnder(s, /Якого товару немає\?/)).filter((b) => !/Кілька товарів|Скасувати|⬅️|До замовлення/.test(b));
    ck(items.length > 0, `item buttons (${items.join(" · ")})`);
    state.missingItem = items[0];
    since = await pressUnder(s, /Якого товару немає\?/, items[0]);
    ck(Boolean(await waitChat(s, /Без коментаря|коротк/, since)), "comment prompt");
    since = await simPress(s, /Без коментаря/);
    const done = await waitChat(s, /Повідомлено: немає товару/, since);
    ck(Boolean(done), `«Повідомлено: немає товару …» (${(done ?? "").slice(0, 100)})`);
    ck(/розділі «Проблеми»/.test(done ?? ""), "tells the worker the owner sees it in «Проблеми»");
    // Пізня перевірка дубля: «🆕 Нове замовлення» так і не надійшло працівнику ні для першого, ні для другого замовлення.
    const texts = await s.$$eval(".ot-sim-messages .ot-sim-bubble", (els) => els.map((e) => (e.textContent ?? "").replace(/\s+/g, " ").trim()));
    for (const n of [state.order1, state.order2]) {
      const dupRe = new RegExp(`Нове замовлення.*${n}\\b`);
      ck(!texts.some((t) => dupRe.test(t)), `still no separate «🆕 Нове замовлення ${n}» for the worker`);
    }
    await noRawKeys(s, ck);
  });

  await step("owner chat: grouped alert «🚨 Проблемн…» mentions the 2nd order", D, p, async (ck) => {
    await simOpen(p, ck, `${SIM} (owner, alert)`);
    const alert = await waitChat(p, new RegExp(`🚨 Проблемн[^]*${state.order2}`), ANY, CARD_TIMEOUT);
    ck(Boolean(alert), `alert with ${state.order2} (${(alert ?? "").slice(0, 120)})`);
    ck(!MONEY_RE.test(alert ?? ""), "no amounts in the alert");
    await noRawKeys(p, ck);
  });

  await step("«Проблеми» page: the missing item problem with the order and the worker", D, p, async (ck) => {
    await visit(p, PROBLEMS, ck, { name: PROBLEMS });
    const text = await mainText(p);
    ck(new RegExp(state.order2).test(text), `order ${state.order2} listed`);
    ck(/Немає товару для комплектації/.test(text), "«Немає товару для комплектації»");
    ck(/Demo Staff/.test(text), "worker «Demo Staff» named");
    ck((await p.getByRole("button", { name: "Перевірити зараз" }).count()) === 1, "«Перевірити зараз» for the owner");
  });

  await step("owner bot: «🚨 Проблеми» → list → problem card → «✅ Вирішено» → confirm → resolved", D, p, async (ck) => {
    await simOpen(p, ck, `${SIM} (owner, problems)`);
    const start = await chatCount(p);
    let since = await simKey(p, "🚨 Проблеми");
    const summary = await waitChat(p, /Відкритих проблем: \d+/, since);
    ck(Boolean(summary), `summary («${(summary ?? "").slice(0, 80)}»)`);
    since = await simPress(p, /^Усі \(\d+\)$/);
    ck(Boolean(await waitChat(p, /Відкриті проблеми/, since)), "list «🚨 Відкриті проблеми»");
    ck(await waitInline(p, new RegExp(state.order2)), `button for ${state.order2} in the list`);
    // Кілька проблем одного замовлення — на кнопці коротка назва (інакше кнопки однакові).
    const labels = (await buttonsUnder(p, /Відкриті проблеми/)).filter((b) => b.includes(state.order2));
    ck(new Set(labels).size === labels.length, `list buttons of ${state.order2} differ (${labels.join(" | ")})`);
    since = await simPress(p, new RegExp(`${state.order2} · Немає товару|${state.order2}$`));
    const card = await waitChat(p, /Немає товару для комплектації/, since);
    ck(Boolean(card), "problem card «Немає товару для комплектації»");
    ck(/Історія/.test(card ?? ""), "card has the history");
    since = await simPress(p, /✅ Вирішено/);
    ck(Boolean(await waitChat(p, /Позначити проблему вирішеною\?/, since)), "confirmation «Позначити проблему вирішеною?»");
    since = await simPress(p, /✅ Підтвердити/);
    ck(Boolean(await waitChat(p, /Проблему позначено вирішеною/, since)), "«✅ Проблему позначено вирішеною.»");
    await noRawKeys(p, ck, start);
  });

  await step("«Проблеми»: «Перевірити зараз» → «Перевірку виконано…»; «Вирішені» has the closed problem", D, p, async (ck) => {
    await visit(p, PROBLEMS, ck, { name: PROBLEMS });
    await p.getByRole("button", { name: "Перевірити зараз" }).click();
    ck(await waitMain(p, /Перевірку виконано: нових — \d+, погіршилось — \d+, закрито — \d+/), "«Перевірку виконано: нових — …»");
    await visit(p, `${PROBLEMS}?tab=resolved`, ck, { name: `${PROBLEMS}?tab=resolved` });
    const text = await mainText(p);
    ck(new RegExp(state.order2).test(text), `resolved tab lists ${state.order2}`);
  });

  await step("settings → notifications: «На митниці довше ніж» 3 → 5 saved and kept after reload → back to 3", D, p, async (ck) => {
    await visit(p, "/demo/settings?tab=notifications", ck, { name: "settings notifications" });
    ck((await cardTitles(p)).includes("Контроль доставки і проблем"), "card «Контроль доставки і проблем»");
    const form = p.locator("form:has(input[name=intent][value=saveMonitoring])");
    const field = form.locator('input[name="customsDays"]');
    ck((await field.inputValue()) === "3", `default customs threshold 3 days (${await field.inputValue()})`);
    ck((await form.locator('input[name="noWaybillHours"]').inputValue()) === "24", "no waybill 24 h");
    ck((await form.locator('input[name="notHandedOverHours"]').inputValue()) === "48", "not handed over 48 h");
    ck((await form.locator('input[name="staleDays"]').inputValue()) === "3", "status unchanged 3 days");
    await field.fill("5");
    await form.locator("button[type=submit]").click();
    ck(await waitMain(p, /Налаштування збережено/), "«Налаштування збережено.»");
    await go(p, "/demo/settings?tab=notifications");
    const again = p.locator("form:has(input[name=intent][value=saveMonitoring])");
    ck((await again.locator('input[name="customsDays"]').inputValue()) === "5", "persisted: 5");
    await again.locator('input[name="customsDays"]').fill("3");
    await again.locator("button[type=submit]").click();
    ck(await waitMain(p, /Налаштування збережено/), "saved again");
    await go(p, "/demo/settings?tab=notifications");
    ck((await p.locator('form:has(input[name=intent][value=saveMonitoring]) input[name="customsDays"]').inputValue()) === "3", "restored: 3");
  });

  // ======================= ПРАЦІВНИК: права й телефон =======================
  await step("staff: «Налаштування» → 403; «Проблеми» opens without the detector button", S, s, async (ck) => {
    s.__expect = { statuses: new Set([403]) };
    const r = await go(s, "/demo/settings");
    ck(r?.status() === 403, `settings for staff: 403 (${r?.status()})`);
    s.__expect = null;
    await visit(s, PROBLEMS, ck, { name: `${PROBLEMS} (staff)` });
    ck((await s.getByRole("button", { name: "Перевірити зараз" }).count()) === 0, "no «Перевірити зараз» for staff");
  });

  await step("staff iPhone: «Комплектація → До збору» and «Проблеми» fit the screen, tap targets ≥ 24 px", S, s, async (ck) => {
    await visit(s, PICKING_TAB, ck, { name: `${PICKING_TAB} (390)` });
    let small = await smallTapTargets(s);
    ck(small.length === 0, `picking: tap targets ≥ 24 px (${small.length} small${small.length ? `: ${JSON.stringify(small.slice(0, 3))}` : ""})`);
    await visit(s, PROBLEMS, ck, { name: `${PROBLEMS} (390)` });
    small = await smallTapTargets(s);
    ck(small.length === 0, `problems: tap targets ≥ 24 px (${small.length} small${small.length ? `: ${JSON.stringify(small.slice(0, 3))}` : ""})`);
  });

  // ======================= ВЛАСНИК, iPhone 390 =======================
  const M = { role: "owner", viewport: "390x844" };
  const { ctx: phoneCtx, page: m } = await rolePage("owner", PHONE, "uk", 2);
  await step("owner iPhone: home, «Проблеми», «Комплектація», simulator — no horizontal scroll", M, m, async (ck) => {
    await visit(m, "/demo", ck, { name: "/demo (390)" });
    await visit(m, PROBLEMS, ck, { name: `${PROBLEMS} (390)` });
    await visit(m, PICKING_TAB, ck, { name: `${PICKING_TAB} (390)` });
    await simOpen(m, ck, `${SIM} (owner 390)`);
    const h = await hOverflow(m);
    ck(h.ok, `simulator: no horizontal overflow (${h.scrollWidth}/${h.clientWidth})`);
  });
  await phoneCtx.close();

  // ======================= АНГЛІЙСЬКА =======================
  if (!SKIP_EN) {
    const E = { role: "owner", viewport: "1280x900-en" };
    const { ctx: enCtx, page: e } = await rolePage("owner", { width: 1280, height: 900 }, "en");
    await step("English: «Problems», «Picking → To pick» and notification settings without raw keys", E, e, async (ck) => {
      for (const path of [PROBLEMS, PICKING_TAB, "/demo/settings?tab=notifications"]) {
        await visit(e, path, ck, { name: `${path} (en)` });
        const text = await mainText(e);
        ck(!RAW_KEY.test(text) && !/\b(problems|monitoring|packing|picking)\.[a-z][a-zA-Z]*\.[a-zA-Z.]+/.test(text), `${path}: no raw i18n keys`);
      }
      ck((await cardTitles(e)).includes("Delivery and problem control"), "settings card in English");
    });
    await enCtx.close();
  }

  await staffCtx.close();
  await ownerCtx.close();
} finally {
  await browser.close();
}
// ---------------------------------------------------------------------------
// Звіт
// ---------------------------------------------------------------------------
const hydration = pageIssues.filter((i) => i.kind === "hydration");
results.push({
  name: "no console errors / page errors / hydration warnings / HTTP ≥ 400 on any page",
  viewport: "all",
  role: "all",
  status: pageIssues.length === 0 ? "pass" : "fail",
  checks: 1,
  details: pageIssues.length === 0 ? "none" : `${pageIssues.length} issues (${hydration.length} hydration): ${pageIssues.slice(0, 8).map((i) => `[${i.role} ${i.viewport} ${i.kind}] ${i.url.replace(BASE, "")} ${i.text.slice(0, 140)}`).join(" | ")}`,
});

const failed = results.filter((r) => r.status === "fail");
const skippedSteps = results.filter((r) => r.status === "skip");
const totalChecks = results.reduce((a, r) => a + (r.checks ?? 0), 0);
const report = {
  base: BASE,
  finishedAt: new Date().toISOString(),
  durationSec: Math.round((Date.now() - started) / 1000),
  summary: { steps: results.length, passed: results.length - failed.length - skippedSteps.length, skipped: skippedSteps.length, failed: failed.length, checks: totalChecks },
  results,
  pageIssues,
};
fs.writeFileSync(path.join(OUT, "e2e-ops-report.json"), JSON.stringify(report, null, 2));
console.log(
  `\n${report.summary.passed}/${results.length} steps passed, ${skippedSteps.length} skipped, ${failed.length} failed (${totalChecks} checks, ${report.durationSec} s). Report: ${path.resolve(OUT, "e2e-ops-report.json")}`,
);
for (const f of skippedSteps) console.log(`  ⤼ [${f.role} ${f.viewport}] ${f.name}: ${f.details}`);
for (const f of failed) console.log(`  ✗ [${f.role} ${f.viewport}] ${f.name}: ${f.details}`);
process.exit(failed.length ? 1 : 0);
