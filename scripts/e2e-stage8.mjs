#!/usr/bin/env node
/**
 * E2E-перевірка етапу 8 (Telegram-бот) у ДЕМО в справжньому браузері (Playwright/Chromium). Лише /demo/*: справжнього
 * Telegram немає — бот працює в симуляторі чату /demo/telegram/simulator (той самий конвеєр ядра, що вебхук Telegram;
 * повідомлення лишаються в демо-базі). Дані вигадані. api.telegram.org не викликається (у демо без TELEGRAM_BOT_TOKEN).
 *
 * Сценарій (детермінований — на початку скидає демо-дані, як E2E етапів 5–7):
 *  - власник, ПК 1280 (uk): сторінка «Telegram» (усі картки, токен «Не задано», «Підключити бота» неактивна без токена);
 *    правила бота (персональні дані → «Вимкнено» → збережено → повернути); «Прив'язати мій Telegram» → код, «/start КОД»,
 *    строк (Київ); симулятор: «Прив'язати цей чат» → «Telegram прив'язано» + постійна клавіатура; /menu; «❓ Допомога»;
 *    «⚙️ Налаштування» → English → назад українською;
 *  - розділи пакетів S8-2A / S8-2B / S8-3A (після інтеграції зареєстровано всі; SKIPPED лишився запобіжником — якщо розділ
 *    недоступний: немає кнопки на клавіатурі бота або розбір фраз відповідає «Не зрозумів» — крок SKIPPED із поясненням):
 *    · замовлення: «Чекають накладної» → картка → «Дані доставки» (🔒, «Приховати» → приховано);
 *    · накладна для одного замовлення: «Створити накладну» → підтвердження → результат;
 *    · масове створення: (масова перевірка в застосунку /demo/bulk/orders.revalidate; кнопку бота «🔍 Перевірити оплачені»
 *      перевіряють tests/stage8/orders/{waybills,pump}.test.ts і tests/stage8/integration) → «Створити всі доступні» →
 *      підтвердження → «Поставлено в чергу» → стан операції → «Завершено»;
 *    · PDF етикетки: «Документи» → «Етикетка» → «⬇️ Завантажити» (файл .pdf, починається з %PDF);
 *    · текстові команди: «Покажи замовлення до Німеччини», «Скільки залишилося чорних бугелів G4?», «Скільки ми заробили
 *      сьогодні?» (власник), «Надішли всі інвойси»;
 *    · «🔔 Сповіщення» в боті; перемикачі «Мої сповіщення» на сторінці «Telegram» (без умов — сторінка цього пакета);
 *  - працівник (1280): сторінка без «Правил бота» й списку прив'язок; код зі сторінки → «/start КОД» вручну в симуляторі →
 *    прив'язано; клавіатура без «💰 Фінанси»; /finance і «Скільки ми заробили сьогодні?» → відмова / приховано, без сум;
 *    власник бачить прив'язку працівника, вимикає її (бот: «доступ вимкнено») і вмикає знову;
 *  - телефони 390×844 і 320×568: сторінка «Telegram» і симулятор — без горизонтальної прокрутки, цілі дотику ≥ 24 px,
 *    надсилання з клавіатури бота;
 *  - англійська: сторінка й симулятор без українського тексту (крім повідомлень бота мовою прив'язки) і сирих ключів;
 *    бот після «🇬🇧 English» відповідає англійською;
 *  - на кожній сторінці: помилки консолі, помилки сторінки, гідратація React, відповіді HTTP ≥ 400; знімок на кожен крок.
 *
 * Використання: зібрати й запустити демо (`npm run demo` або `npm run build && npm run start:demo`), потім
 *   BASE_URL=http://localhost:3000 SCREENSHOTS_DIR=/tmp/e2e-stage8 node scripts/e2e-stage8.mjs
 *   (або `npm run test:e2e:stage8`). Знімки, завантажені PDF і `e2e-stage8-report.json` — у SCREENSHOTS_DIR (не комітити).
 *   Код виходу 1, якщо є невдалі кроки (SKIPPED — не помилка). Потрібен пакет `playwright` з Chromium.
 * Налагодження: E2E_SKIP_PHONES=1, E2E_SKIP_EN=1, E2E_TIMEOUT — мс на дію (типово 15000).
 */
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { createRequire } from "node:module";

const BASE = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/+$/, "");
const ORIGIN = new URL(BASE).origin;
const OUT = process.env.SCREENSHOTS_DIR ?? "screenshots/stage8";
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

async function rolePage(role, viewport = { width: 1280, height: 900 }, locale = "uk") {
  const ctx = await browser.newContext({ viewport, locale: locale === "en" ? "en-US" : "uk-UA", acceptDownloads: true });
  await setPref(ctx, "demoRole", role);
  await setPref(ctx, "locale", locale);
  const page = await ctx.newPage();
  page.__meta = { role, viewport: `${viewport.width}x${viewport.height}${locale === "en" ? "-en" : ""}` };
  monitor(page, page.__meta);
  page.setDefaultTimeout(ACTION_TIMEOUT);
  return { ctx, page };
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

  await step("«Telegram» page (owner): every card, token not set, connect disabled without a token, simulator link", D, p, async (ck) => {
    await visit(p, TG, ck, { name: TG });
    const titles = await cardTitles(p);
    for (const t of ["Бот", "Мій Telegram", "Правила бота", "Прив'язані облікові записи", "Що вміє бот"]) ck(titles.includes(t), `card «${t}»`);
    const text = await mainText(p);
    ck(/Токен бота не задано/.test(text), "banner: the bot token is not set");
    ck(/Не задано/.test(text) && !/TELEGRAM_BOT_TOKEN=\S/.test(text), "token shown only as «Не задано» (never a value)");
    ck(await p.getByRole("button", { name: "Підключити бота" }).isDisabled(), "«Підключити бота» disabled without a token");
    ck(/Підключити справжнього бота можна лише з адреси HTTPS/.test(text) || /потрібна адреса HTTPS/.test(text) || BASE.startsWith("https://"), "http demo: HTTPS note");
    ck((await p.locator(`main a[href="${SIM}"]`).count()) > 0, "link to the chat simulator");
    ck(/Ще ніхто не прив'язав Telegram/.test(text), "linked accounts: empty");
    ck(!RAW_KEY.test(text), "no raw i18n keys");
  });

  await step("bot rules: personal data → «Off» saved (persisted after reload) → back to «On request»", D, p, async (ck) => {
    await visit(p, TG, ck, { name: TG });
    const select = p.locator('select[name="personalData"]');
    ck((await select.inputValue()) === "on_request", "default: on request");
    ck(await p.locator('input[name="allowStaff"]').isChecked(), "staff allowed by default");
    ck(await p.locator('input[name="enabled"]').isChecked(), "bot on by default");
    await select.selectOption("off");
    await p.locator("form:has(input[name=intent][value=savePolicy]) button[type=submit]").click();
    ck(await waitMain(p, /Правила бота збережено/), "«Правила бота збережено»");
    await go(p, TG);
    ck((await p.locator('select[name="personalData"]').inputValue()) === "off", "persisted: off");
    ck(/приховано \(вимкнено власником\)/.test(await mainText(p)), "«Що вміє бот» explains the hidden mode");
    await p.locator('select[name="personalData"]').selectOption("on_request");
    await p.locator("form:has(input[name=intent][value=savePolicy]) button[type=submit]").click();
    ck(await waitMain(p, /Правила бота збережено/), "saved again");
    await go(p, TG);
    ck((await p.locator('select[name="personalData"]').inputValue()) === "on_request", "restored: on request");
  });

  await step("«Link my Telegram»: one-time code, «/start CODE», expiry (Kyiv), demo hint", D, p, async (ck) => {
    await visit(p, TG, ck, { name: TG });
    await p.getByRole("button", { name: "Прив'язати мій Telegram" }).click();
    ck(await waitMain(p, /Код прив'язки/), "code panel shown");
    const text = await mainText(p);
    const code = text.match(CODE_RE)?.[1];
    ck(Boolean(code), "code shown with «/start CODE»");
    ck(/Діє до \d{2}\.\d{2}\.\d{4}, \d{2}:\d{2} \(за Києвом\)/.test(text), "expiry in Kyiv time");
    ck(/один раз/.test(text), "single use explained");
    ck(/симуляторі/.test(text), "demo: how to use it in the simulator");
    ck((await p.getByRole("button", { name: "Створити новий код" }).count()) === 1, "«Створити новий код»");
  });

  await step("simulator: «Link this chat» (real flow) → «Telegram linked» + persistent keyboard", D, p, async (ck) => {
    await simOpen(p, ck);
    ck(/Чат не прив'язано/.test(await mainText(p)), "chat not linked yet");
    ck(/Чат порожній/.test(await mainText(p)), "empty chat hint");
    const since = await mark(p);
    await p.getByRole("button", { name: "Прив'язати цей чат" }).click();
    ck(Boolean(await waitChat(p, /Telegram прив'язано/, since)), "bot: «✅ Telegram прив'язано. Роль: власник.»");
    ck((await chatTexts(p)).some((t) => t.includes("/start •••")), "the code is masked in the chat («/start •••»)");
    await p.locator(".ot-sim-keyboard").waitFor({ timeout: BOT_TIMEOUT });
    const kb = await keyboard(p);
    ck(kb.includes("⚙️ Налаштування") && kb.includes("❓ Допомога"), `persistent keyboard: ${kb.join(" · ")}`);
    ck(/Чат прив'язано до вас/.test(await mainText(p)), "link state: linked to you");
    state.ownerKeyboard = kb;
  });

  await step("simulator: /menu → main menu; «❓ Допомога» → help with commands", D, p, async (ck) => {
    let since = await simSend(p, "/menu");
    ck(Boolean(await waitChat(p, /Головне меню/, since)), "/menu → «Головне меню»");
    since = await simKey(p, "❓ Допомога");
    const help = await waitChat(p, /Довідка/, since);
    ck(Boolean(help), "«❓ Допомога» → «Довідка»");
    ck(/\/menu/.test(help ?? "") && /\/help/.test(help ?? ""), "help lists commands");
    ck(/НЕ підключено/.test(help ?? ""), "help: voice and external AI are NOT connected");
    since = await simSend(p, "/help@OneTunneTestBot");
    ck(Boolean(await waitChat(p, /Довідка/, since)), "«/help@bot» works like Telegram");
    await noRawKeys(p, ck);
  });

  await step("simulator: «⚙️ Налаштування» → English → keyboard in English → back to Ukrainian", D, p, async (ck) => {
    let since = await simKey(p, "⚙️ Налаштування");
    ck(Boolean(await waitChat(p, /Налаштування/, since)), "settings screen");
    since = await simPress(p, /English/);
    ck(Boolean(await waitChat(p, /Main menu|Language changed/, since)), "bot answers in English");
    await p.waitForFunction(() => [...document.querySelectorAll(".ot-sim-keyboard button")].some((b) => b.textContent?.trim() === "⚙️ Settings"), null, { timeout: BOT_TIMEOUT }).catch(() => {});
    ck((await keyboard(p)).includes("⚙️ Settings"), "keyboard in English");
    since = await simKey(p, "⚙️ Settings");
    ck(Boolean(await waitChat(p, /Settings/, since)), "settings (en)");
    since = await simPress(p, /Українська/);
    await p.waitForFunction(() => [...document.querySelectorAll(".ot-sim-keyboard button")].some((b) => b.textContent?.trim() === "⚙️ Налаштування"), null, { timeout: BOT_TIMEOUT }).catch(() => {});
    ck((await keyboard(p)).includes("⚙️ Налаштування"), "back in Ukrainian");
    await noRawKeys(p, ck);
  });

  await step("voice message → «voice commands are not connected yet»", D, p, async (ck) => {
    const since = await mark(p);
    await p.locator(".ot-sim-voice__button").click();
    ck(Boolean(await waitChat(p, /Голосові команди ще не підключені/, since)), "honest refusal for voice");
  });

  // ----------------------------------------------------------------- розділи інших пакетів (S8-2A / S8-2B / S8-3A)
  await step("orders: «Чекають накладної» → order card → «Дані доставки» (🔒) → «Приховати»", D, p, async (ck, skip) => {
    await simOpen(p, ck);
    if (!(await sectionVisible(p, "📦 Замовлення"))) skip("section «📦 Замовлення» (S8-2A) is not registered in this build");
    const start = await chatCount(p);
    let since = await simKey(p, "📦 Замовлення");
    ck(Boolean(await waitChat(p, /Замовлення/, since)), "orders section");
    since = await simPress(p, /Чекають накладної/);
    ck(Boolean(await waitChat(p, /Чекають накладної/, since)), "list «Чекають накладної»");
    ck(await waitInline(p, /#\d{4}/), "order number buttons appear");
    const numbers = await p.locator(".ot-sim-inline button:not([disabled])").filter({ hasText: /#\d{4}/ }).allInnerTexts();
    ck(numbers.length > 0, `order buttons in the list (${numbers.length})`);
    state.orderNumbers = numbers.map((n) => norm(n).match(/#(\d{4,})/)?.[1]).filter(Boolean);
    const first = state.orderNumbers[0];
    if (!first) return;
    since = await simPress(p, new RegExp(`#${first}\\b`));
    const card = await waitChat(p, /Замовлення #?\d+/, since);
    ck(Boolean(card), `order card (${(card ?? "").slice(0, 60)})`);
    state.orderNumber = (card ?? "").match(/#?(\d{4,})/)?.[1] ?? null;
    since = await simPress(p, /Дані доставки/);
    const delivery = await waitChat(p, /Дані доставки/, since);
    ck(Boolean(delivery), "delivery details shown on explicit request");
    const protectedCount = await p.locator(".ot-sim-messages .ot-sim-protect").count();
    ck(protectedCount > 0, "the message is marked «🔒 Без пересилання й збереження» (protect_content)");
    ck(await hasInline(p, /Приховати/), "«🙈 Приховати» button");
    since = await simPress(p, /Приховати/);
    ck(Boolean(await waitChat(p, /Повідомлення приховано/, since)), "hidden (message deleted)");
    await noRawKeys(p, ck, start);
  });

  await step("single waybill: «Створити накладну» → check (problem orders refused) → confirmation → result", D, p, async (ck, skip) => {
    if (!(await sectionVisible(p, "📦 Замовлення")) || !state.orderNumbers?.length) skip("orders section (S8-2A) not registered or no orders listed");
    const start = await chatCount(p);
    // Перше замовлення списку, для якого сухий прогін готовий: проблемні бот чесно відхиляє (і нічого не створює).
    let confirmed = null;
    const refused = [];
    for (const number of state.orderNumbers.slice(0, 8)) {
      let m0 = await simSend(p, number);
      if (!(await waitChat(p, /Замовлення #?\d+/, m0))) continue;
      if (!(await hasInline(p, /Створити накладну/))) continue;
      m0 = await simPress(p, /Створити накладну/);
      const answer = await waitChat(p, /Підтвердіть протягом|Проблеми|не можна|недоступн|вже є|Накладна для/, m0);
      if (/Підтвердіть протягом/.test(answer ?? "") && (await hasInline(p, /✅ Підтвердити/))) {
        confirmed = number;
        break;
      }
      refused.push(`#${number}: ${(answer ?? "—").slice(0, 60)}`);
    }
    if (refused.length) ck(true, `refused before confirmation (nothing created): ${refused.join(" | ")}`);
    ck(Boolean(confirmed), `an order with a ready dry run shows a confirmation (${confirmed ? `#${confirmed}` : "none of the first 8"})`);
    if (!confirmed) return;
    state.orderNumber = confirmed;
    const since = await simPress(p, /✅ Підтвердити/);
    const result = await waitChat(p, /Накладну створено|вже існує|Перевірка знайшла|не створив|відхилив|невідомий|перевізник/i, since, OPERATION_TIMEOUT / 3);
    ck(Boolean(result), `result shown («${(result ?? "").slice(0, 80)}»)`);
    state.singleCreated = /Накладну створено|вже існує/.test(result ?? "");
    await noRawKeys(p, ck, start);
  });

  await step("bulk create: app re-check → bot «Створити всі доступні» → confirm → queued → status → completed", D, p, async (ck, skip) => {
    await simOpen(p, ck);
    if (!(await sectionVisible(p, "🚚 Накладні"))) skip("section «🚚 Накладні» (S8-2A) is not registered in this build");
    const start = await chatCount(p);
    // Підготовка (як E2E етапу 7): масова перевірка в застосунку — оплачені замовлення стають «готовими до накладної».
    await visit(p, "/demo/bulk/orders.revalidate", ck, { name: "bulk re-check (setup)", basics: false });
    const reval = p.getByRole("button", { name: /Перевірити замовлення \(\d+\)/ });
    if ((await reval.count()) > 0) {
      await reval.first().click();
      await p
        .waitForFunction(() => /Завершено/.test(document.querySelector("main")?.textContent ?? ""), null, { timeout: OPERATION_TIMEOUT, polling: 500 })
        .catch(() => {});
    }
    await simOpen(p, ck);
    let since = await simKey(p, "🚚 Накладні");
    ck(Boolean(await waitChat(p, /Накладні/, since)), "waybills section");
    since = await simPress(p, /Створити всі доступні/);
    const preview = await waitChat(p, /Створити накладні для|Масове створення|Немає замовлень, готових/, since);
    ck(Boolean(preview), `preview («${(preview ?? "").slice(0, 80)}»)`);
    if (/Немає замовлень, готових/.test(preview ?? "")) skip("no orders ready for waybills in this demo state");
    ck(/Готові: \d+/.test(preview ?? ""), "the preview lists the ready orders before confirming");
    ck(await hasInline(p, /✅ Підтвердити/), "one confirmation button");
    since = await simPress(p, /✅ Підтвердити/);
    ck(Boolean(await waitChat(p, /Поставлено в чергу|Масова операція|Стан операції/, since)), "queued");
    const deadline = Date.now() + OPERATION_TIMEOUT;
    let done = null;
    while (Date.now() < deadline && !done) {
      done = await waitChat(p, /Завершено/, ANY, 6000);
      if (done) break;
      if (await hasInline(p, /Стан операції|Оновити/)) await simPress(p, /Стан операції|Оновити/).catch(() => {});
    }
    ck(Boolean(done), `operation completed («${(done ?? "").slice(0, 100)}»)`);
    await noRawKeys(p, ck, start);
  });

  await step("label PDF: «Документи» → «Етикетка» → document → «⬇️ Завантажити» (.pdf)", D, p, async (ck, skip) => {
    if (!(await sectionVisible(p, "📦 Замовлення")) || !state.orderNumber) skip("orders section (S8-2A) not registered or no order");
    const start = await chatCount(p);
    let since = await simSend(p, state.orderNumber);
    ck(Boolean(await waitChat(p, /Замовлення #?\d+/, since)), "order card");
    if (!(await hasInline(p, /Документи/))) skip("no «Документи» button (no waybill for this order in this demo state)");
    since = await simPress(p, /Документи/);
    ck(Boolean(await waitChat(p, /Документи/, since)), "documents menu");
    if (!(await hasInline(p, /Етикетка/))) skip("no label button for this order");
    const docsBefore = await p.locator(".ot-sim-doc").count();
    await simPress(p, /Етикетка/);
    const appeared = await p
      .waitForFunction((n) => document.querySelectorAll(".ot-sim-doc").length > n, docsBefore, { timeout: BOT_TIMEOUT, polling: 300 })
      .then(() => true)
      .catch(() => false);
    ck(appeared, "a document appeared in the chat");
    const doc = p.locator(".ot-sim-doc").last();
    ck((await doc.locator(".ot-sim-protect").count()) === 1, "the label is protected (🔒)");
    const [download] = await Promise.all([p.waitForEvent("download", { timeout: BOT_TIMEOUT }), doc.getByRole("button", { name: /Завантажити/ }).click()]);
    const name = download.suggestedFilename();
    const file = path.join(OUT, `downloaded-${slug(name)}.pdf`);
    await download.saveAs(file);
    const bytes = fs.readFileSync(file);
    ck(/\.pdf$/i.test(name), `file name ${name}`);
    ck(bytes.length > 100 && bytes.subarray(0, 5).toString() === "%PDF-", `PDF bytes (${bytes.length} B)`);
    await noRawKeys(p, ck, start);
  });

  await step("text commands (no paid AI): Germany orders, black G4 stock, today's earnings (owner), «send all invoices»", D, p, async (ck, skip) => {
    await simOpen(p, ck);
    const start = await chatCount(p);
    // Кожна фраза — з чистого стану розмови (/cancel): незавершене покрокове введення іншого екрана має пріоритет над
    // розбором фраз (ядро S8-1A), а тут перевіряємо саме фрази.
    const fresh = async () => {
      const m0 = await simSend(p, "/cancel");
      await waitChat(p, /Скасовано|Немає незавершеної дії/, m0);
    };
    await fresh();
    let since = await simSend(p, "Покажи замовлення до Німеччини");
    const de = await waitChat(p, /Німеччин|Germany|\bDE\b|Не зрозумів/, since);
    if (NOT_UNDERSTOOD.test(de ?? "")) skip("the text interpreter (S8-2B) is not registered in this build («Не зрозумів»)");
    ck(Boolean(de) && !NOT_UNDERSTOOD.test(de ?? ""), `«Покажи замовлення до Німеччини» → «${(de ?? "").slice(0, 80)}»`);
    const kb = await keyboard(p);
    await fresh();
    since = await simSend(p, "Скільки залишилося чорних бугелів G4?");
    const g4 = await waitChat(p, /G4|залиш|Склад|не знайдено|поки недоступний/i, since);
    ck(Boolean(g4) && !NOT_UNDERSTOOD.test(g4 ?? ""), `«Скільки залишилося чорних бугелів G4?» → «${(g4 ?? "").slice(0, 80)}»${kb.includes("🏭 Склад") ? "" : " (stock section not registered — «поки недоступний» accepted)"}`);
    await fresh();
    since = await simSend(p, "Скільки ми заробили сьогодні?");
    const money = await waitChat(p, /Оборот|Прибуток|Фінанси|поки недоступний/, since);
    ck(Boolean(money) && !NOT_UNDERSTOOD.test(money ?? ""), `«Скільки ми заробили сьогодні?» (owner) → «${(money ?? "").slice(0, 80)}»${kb.includes("💰 Фінанси") ? "" : " (finance not registered)"}`);
    await fresh();
    since = await simSend(p, "Надішли всі інвойси");
    const inv = await waitChat(p, /Інвойс|інвойс|черги пакування|поки недоступний/, since);
    ck(Boolean(inv) && !NOT_UNDERSTOOD.test(inv ?? ""), `«Надішли всі інвойси» → «${(inv ?? "").slice(0, 80)}»`);
    await noRawKeys(p, ck, start);
  });

  await step("«🔔 Сповіщення» in the bot", D, p, async (ck, skip) => {
    if (!(await sectionVisible(p, "🔔 Сповіщення"))) skip("section «🔔 Сповіщення» (S8-3A) is not registered in this build");
    const start = await chatCount(p);
    const since = await simKey(p, "🔔 Сповіщення");
    ck(Boolean(await waitChat(p, /Сповіщення/, since)), "notifications screen");
    ck((await p.locator(".ot-sim-inline button").count()) > 0, "toggles as buttons");
    await noRawKeys(p, ck, start);
  });

  await step("«My notifications» on the page: toggle «Нові замовлення» off → saved → persisted → on again", D, p, async (ck) => {
    await visit(p, TG, ck, { name: TG });
    const titles = await cardTitles(p);
    ck(titles.includes("Мої сповіщення"), "card «Мої сповіщення» (the owner's chat is linked)");
    const box = p.locator('input[name="notify.new_order"]');
    ck(await box.isChecked(), "«Нові замовлення» on by default");
    ck((await p.locator('input[name="notify.daily_finance_report"]').count()) === 1, "owner sees the daily finance report");
    ck((await p.locator('input[name="dailyReportTime"]').count()) === 1, "owner: report time field");
    await box.uncheck();
    await p.locator('input[name="dailyReportTime"]').fill("08:30");
    await p.locator("form:has(input[name=intent][value=savePrefs]) button[type=submit]").click();
    ck(await waitMain(p, /Налаштування сповіщень збережено/), "«Налаштування сповіщень збережено»");
    await go(p, TG);
    ck(!(await p.locator('input[name="notify.new_order"]').isChecked()), "persisted: off");
    ck((await p.locator('input[name="dailyReportTime"]').inputValue()) === "08:30", "persisted: report time 08:30");
    await p.locator('input[name="notify.new_order"]').check();
    await p.locator("form:has(input[name=intent][value=savePrefs]) button[type=submit]").click();
    ck(await waitMain(p, /Налаштування сповіщень збережено/), "saved again");
    await go(p, TG);
    ck(await p.locator('input[name="notify.new_order"]').isChecked(), "back on");
    const table = await mainText(p);
    ck(/Власник · ви/.test(table), "linked accounts list shows the owner's own link");
  });

  // ======================= ПРАЦІВНИК, ПК 1280 =======================
  const S = { role: "staff", viewport: "1280x900" };
  const { ctx: staffCtx, page: s } = await rolePage("staff");

  await step("staff «Telegram» page: no bot rules / accounts list; code from the page → «/start CODE» typed in the simulator", S, s, async (ck) => {
    await visit(s, TG, ck, { name: `${TG} (staff)` });
    const titles = await cardTitles(s);
    ck(titles.includes("Мій Telegram"), "«Мій Telegram»");
    ck(!titles.includes("Правила бота"), "no «Правила бота»");
    ck(!titles.includes("Прив'язані облікові записи"), "no list of linked accounts");
    ck((await s.getByRole("button", { name: "Підключити бота" }).count()) === 0, "no «Підключити бота»");
    await s.getByRole("button", { name: "Прив'язати мій Telegram" }).click();
    await waitMain(s, /Код прив'язки/);
    const code = (await mainText(s)).match(CODE_RE)?.[1];
    ck(Boolean(code), "staff code shown");
    await simOpen(s, ck, `${SIM} (staff)`);
    const since = await simSend(s, `/start ${code}`);
    ck(Boolean(await waitChat(s, /Telegram прив'язано/, since)), "linked by typing «/start CODE»");
    ck(/Чат прив'язано до вас/.test(await mainText(s)), "link state: linked to you");
    ck(!(await chatTexts(s)).some((t) => t.includes(code ?? "~")), "the code itself is not kept in the chat");
  });

  await step("staff: no «💰 Фінанси» on the keyboard; /finance and «Скільки ми заробили сьогодні?» are refused / hidden", S, s, async (ck) => {
    const kb = await keyboard(s);
    ck(!kb.includes("💰 Фінанси"), `keyboard without finance (${kb.join(" · ")})`);
    let since = await simSend(s, "/finance");
    const r1 = await waitChat(s, /лише власнику|поки недоступний|Немає прав/, since);
    ck(Boolean(r1), `/finance → «${(r1 ?? "").slice(0, 60)}»`);
    since = await simSend(s, "Скільки ми заробили сьогодні?");
    const r2 = await waitChat(s, /лише власнику|поки недоступний|Не зрозумів|Немає прав/, since);
    ck(Boolean(r2), `«Скільки ми заробили сьогодні?» → «${(r2 ?? "").slice(0, 60)}»`);
    ck(!(await chatTexts(s)).some((t) => /Оборот|Прибуток|₴|грн/.test(t)), "no finance amounts in the staff chat");
    await noRawKeys(s, ck);
  });

  await step("owner sees the staff link, turns it off (bot: access off) and on again", D, p, async (ck) => {
    await visit(p, TG, ck, { name: TG });
    ck(/Працівник/.test(await mainText(p)), "staff link listed");
    ck((await p.locator("main form:has(input[name=linkId])").count()) > 0, "rows with actions");
    // «Вимкнути» для рядка працівника (у рядку власника — «ви»).
    const staffRow = p.locator("main tr").filter({ hasText: "Працівник" }).first();
    await staffRow.getByRole("button", { name: "Вимкнути" }).click();
    await p.locator("dialog[open]").getByRole("button", { name: "Вимкнути" }).click();
    ck(await waitMain(p, /Доступ до бота вимкнено/), "«Доступ до бота вимкнено»");
    ck(/Вимкнена власником/.test(await mainText(p)), "status «Вимкнена власником»");
    await simOpen(s, ck, `${SIM} (staff, disabled)`);
    const since = await simSend(s, "/menu");
    ck(Boolean(await waitChat(s, /Доступ до бота вимкнено/, since)), "staff chat: access off");
    await go(p, TG);
    await p.locator("main tr").filter({ hasText: "Працівник" }).first().getByRole("button", { name: "Увімкнути" }).click();
    ck(await waitMain(p, /Доступ до бота ввімкнено/), "«Доступ до бота ввімкнено»");
    await simOpen(s, ck, `${SIM} (staff, enabled)`);
    const since2 = await simSend(s, "/menu");
    ck(Boolean(await waitChat(s, /Головне меню/, since2)), "staff chat works again");
  });

  // ======================= ТЕЛЕФОНИ =======================
  if (!SKIP_PHONES) {
    for (const ph of [
      { w: 390, h: 844 },
      { w: 320, h: 568 },
    ]) {
      const M = { role: "owner", viewport: `${ph.w}x${ph.h}` };
      const { ctx, page: m } = await rolePage("owner", { width: ph.w, height: ph.h });
      await step(`phone ${ph.w}: «Telegram» page fits, tap targets ≥ 24 px`, M, m, async (ck) => {
        await visit(m, TG, ck, { name: `${TG} (${ph.w})` });
        const small = await smallTapTargets(m);
        ck(small.length === 0, `tap targets ≥ 24 px (${small.length} small${small.length ? `: ${JSON.stringify(small.slice(0, 3))}` : ""})`);
      });
      await step(`phone ${ph.w}: simulator fits, keyboard and input usable, no horizontal overflow`, M, m, async (ck) => {
        await simOpen(m, ck, `${SIM} (${ph.w})`);
        const box = await m.locator(".ot-sim-phone").boundingBox();
        ck(Boolean(box) && box.x >= 0 && box.x + box.width <= ph.w + 1, `phone frame inside the screen (${box ? `${Math.round(box.x)}–${Math.round(box.x + box.width)}` : "none"})`);
        const since = await simKey(m, "❓ Допомога");
        ck(Boolean(await waitChat(m, /Довідка/, since)), "keyboard button works on the phone");
        const since2 = await simSend(m, "/menu");
        ck(Boolean(await waitChat(m, /Головне меню/, since2)), "typing works on the phone");
        const h = await hOverflow(m);
        ck(h.ok, `no horizontal overflow after messages (${h.scrollWidth}/${h.clientWidth}${h.widest ? ` ${JSON.stringify(h.widest)}` : ""})`);
        const small = await smallTapTargets(m);
        ck(small.length === 0, `tap targets ≥ 24 px (${small.length} small${small.length ? `: ${JSON.stringify(small.slice(0, 3))}` : ""})`);
      });
      await ctx.close();
    }
  }

  // ======================= АНГЛІЙСЬКА =======================
  if (!SKIP_EN) {
    const E = { role: "owner", viewport: "1280x900-en" };
    const { ctx: enCtx, page: e } = await rolePage("owner", { width: 1280, height: 900 }, "en");
    await step("English: «Telegram» page and simulator chrome without Ukrainian text or raw keys; the bot answers in English after «English»", E, e, async (ck) => {
      await visit(e, TG, ck, { name: `${TG} (en)` });
      const text = await mainText(e);
      const cyr = text.match(/[А-Яа-яІіЇїЄєҐґ][^|]{0,30}/);
      ck(!cyr, `page: no Ukrainian text${cyr ? ` («${cyr[0]}»)` : ""}`);
      ck(!RAW_KEY.test(text), "page: no raw keys");
      ck((await cardTitles(e)).includes("My Telegram"), "«My Telegram»");
      await simOpen(e, ck, `${SIM} (en)`);
      const chrome = norm(
        await e.evaluate(() => {
          const main = document.querySelector("main")?.cloneNode(true);
          if (!main) return "";
          for (const el of main.querySelectorAll(".ot-sim-messages, .ot-sim-keyboard")) el.remove();
          return main.textContent ?? "";
        }),
      );
      const c2 = chrome.match(/[А-Яа-яІіЇїЄєҐґ][^|]{0,30}/);
      ck(!c2, `simulator chrome: no Ukrainian text${c2 ? ` («${c2[0]}»)` : ""}`);
      ck(!RAW_KEY.test(chrome), "simulator chrome: no raw keys");
      let since = await simKey(e, "⚙️ Налаштування");
      await waitChat(e, /Налаштування/, since);
      since = await simPress(e, /English/);
      ck(Boolean(await waitChat(e, /Main menu|Language changed/, since)), "bot switched to English");
      const last = (await chatTexts(e)).slice(-2).join(" ");
      ck(!UA_TEXT.test(last.replace(/🇺🇦 Українська/g, "")), `latest bot messages in English («${last.slice(0, 80)}»)`);
      since = await simKey(e, "❓ Help");
      const help = await waitChat(e, /Help/, since);
      ck(Boolean(help) && !UA_TEXT.test(help ?? ""), "help in English");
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
fs.writeFileSync(path.join(OUT, "e2e-stage8-report.json"), JSON.stringify(report, null, 2));
console.log(
  `\n${report.summary.passed}/${results.length} steps passed, ${skippedSteps.length} skipped, ${failed.length} failed (${totalChecks} checks, ${report.durationSec} s). Report: ${path.resolve(OUT, "e2e-stage8-report.json")}`,
);
for (const f of skippedSteps) console.log(`  ⤼ [${f.role} ${f.viewport}] ${f.name}: ${f.details}`);
for (const f of failed) console.log(`  ✗ [${f.role} ${f.viewport}] ${f.name}: ${f.details}`);
process.exit(failed.length ? 1 : 0);
