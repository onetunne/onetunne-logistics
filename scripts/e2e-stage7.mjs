#!/usr/bin/env node
/**
 * E2E-перевірка етапу 7 (масові операції: перевірка → одне підтвердження → черга → прогрес → підсумок) у ДЕМО в
 * справжньому браузері (Playwright/Chromium). Лише /demo/*: без Shopify, Sidekick, Nova Post і зовнішніх сервісів; дані
 * вигадані. Sidekick і App Bridge у демо відсутні — їх перевіряє власник на тестовому магазині (docs/stage7-testing.md).
 *
 * Сценарій (детермінований — на початку скидає демо-дані, як E2E етапів 5–6):
 *  - власник, ПК 1280 (uk):
 *    · /demo/bulk/waybills.create на свіжих даних: усі оплачені → 0 готових, причина «статус», підказка «спершу перевірка»;
 *    · /demo/bulk/waybills.create?status=paid: пояснення, що з цим фільтром статусу готових не буде, і посилання на той
 *      самий фільтр без статусу (фінальний огляд, «bulk» 2);
 *    · /demo/bulk/orders.revalidate: перевірка → УВЕСЬ список, що підтверджується, видно до підтвердження; «Не включати» →
 *      кнопка на N − 1, «Повернути» → знову N (фінальний огляд, «bulk» 4) → одна кнопка «Перевірити замовлення (N)» →
 *      прогрес на тій самій сторінці (демо-«насос» обробляє частинами) → «Завершено з пропусками»: проблемні замовлення
 *      ПРОПУЩЕНО (needs_manual), решта → «Очікує перевірки»; далі — кнопка «Створити накладні для перевірених»;
 *    · /demo/bulk/waybills.create: готові = перевірені, проблемні показано списком і пропущено → «Створити накладні (N)» →
 *      прогрес → «Завершено»; сторінка /demo/operations/:id — лічильники й кожен елемент (номер + результат), без
 *      персональних даних;
 *    · повторний запуск НЕ дублює: повторне підтвердження тієї самої перевірки відхилено («вже підтверджено»), той самий
 *      список замовлень → 0 готових (причина «вже є активна накладна»), у «Накладних» — рівно одна накладна на замовлення;
 *    · друк частинами /demo/bulk/documents.print (лист — сторінка друку 200, етикетки — PDF), намір `?intent=invoice_create`
 *      і справжня форма Shopify `?intent=<URL-encoded JSON { action, type, value, data }>` → лише інвойси / листи й
 *      етикетки; інші види (orders.resync, shipments.refresh_tracking) — 0 готових у демо з причиною;
 *    · після власного підтвердження банер «Зараз виконується інша операція цього виду» НЕ показується (ні під час, ні
 *      після), а після завершення лічильники перевірки оновлюються (loader перечитується);
 *    · кнопки «Масові дії» на «Замовленнях», «Проблемах», «Накладних», «Комплектації» → /demo/bulk/<вид> (фільтр сторінки
 *      переноситься, коли має точний відповідник); на 320 px група переноситься без виходу за екран;
 *    · невідомий вид → 404; /demo/sidekick/shipment/* немає (404); /api/sidekick/tools/* у демо: GET 405, чужий Origin 403,
 *      пісочниця Shopify без ключів → 503 (робочий режим не вмикається);
 *  - працівник (ПК 1280): чужа операція → 404; підтвердження чужої перевірки відхилено («інший користувач»), скасування
 *    чужої операції не діє; власна масова сторінка відкривається; `?operation=<id неперевіреної перевірки>` — звичайна
 *    сторінка з «Перевірити ще раз», без картки прогресу (фінальний огляд, «bulk» 3);
 *  - телефони 320×568 і 390×844 (власник і працівник): масові сторінки й прогрес — без горизонтальної прокрутки, цілі
 *    дотику ≥ 24 px; на 320 — увесь список перевірки й «Не включати»; на 390 — повний потік перевірки з підтвердженням;
 *  - англійська: без неперекладених українських рядків і сирих ключів i18n;
 *  - на кожній сторінці: помилки консолі, помилки сторінки, гідратація React, відповіді HTTP ≥ 400 (крім очікуваних),
 *    <title> і h1; знімок екрана на кожен крок.
 *
 * Використання: зібрати й запустити демо (`npm run demo` або `npm run build && npm run start:demo`), потім
 *   BASE_URL=http://localhost:3000 SCREENSHOTS_DIR=/tmp/e2e-stage7 node scripts/e2e-stage7.mjs
 *   (або `npm run test:e2e:stage7`). Знімки й `e2e-stage7-report.json` — у SCREENSHOTS_DIR (не комітити). Код виходу 1,
 *   якщо є невдалі кроки. Потрібен пакет `playwright` з Chromium (локальний або глобальний).
 * Налагодження: E2E_SKIP_PHONES=1 і E2E_SKIP_EN=1 пропускають телефони / англійську; E2E_TIMEOUT — мс на дію
 *   (типово 15000).
 */
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { createRequire } from "node:module";

const BASE = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/+$/, "");
const ORIGIN = new URL(BASE).origin;
const OUT = process.env.SCREENSHOTS_DIR ?? "screenshots/stage7";
const ACTION_TIMEOUT = Number(process.env.E2E_TIMEOUT ?? 15000);
/** Найдовше очікування завершення масової операції (демо-«насос»: ≤ 5 елементів на опитування раз на 2 с). */
const OPERATION_TIMEOUT = Math.max(120_000, ACTION_TIMEOUT * 8);
const SKIP_PHONES = Boolean(process.env.E2E_SKIP_PHONES);
const SKIP_EN = Boolean(process.env.E2E_SKIP_EN);
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
const FAKE_UUID = "0b5f1c9e-3d7a-4e21-9c4b-7f2a6d8e1a01";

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
/** @type {{name:string, viewport:string, role:string, status:"pass"|"fail", details:string, checks:number, screenshot?:string}[]} */
const results = [];
/** @type {{role:string, viewport:string, url:string, kind:string, text:string}[]} */
const pageIssues = [];
const tapFindings = [];
/** Зауваження, що не валять прохід (відомі дефекти інших пакетів, передані ведучому), — у звіті окремо. */
const observations = [];
const state = {};

let shotIndex = 0;
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 70);
async function shot(page, name) {
  const file = path.join(OUT, `${String(++shotIndex).padStart(3, "0")}-${slug(name)}.png`);
  await page.screenshot({ path: file, fullPage: true }).catch(() => {});
  return file;
}

async function step(name, meta, page, fn) {
  const checks = [];
  const ck = (cond, msg) => {
    checks.push({ ok: Boolean(cond), msg });
    console.log(`    ${cond ? "✓" : "✗"} ${msg}`);
    return Boolean(cond);
  };
  console.log(`▶ ${name} [${meta.role} ${meta.viewport}]`);
  let error = null;
  try {
    await fn(ck);
  } catch (e) {
    error = e;
    console.log(`    ✗ ERROR ${String(e?.message ?? e).split("\n")[0]}`);
  }
  const failed = checks.filter((c) => !c.ok).map((c) => c.msg);
  const status = error || failed.length > 0 || checks.length === 0 ? "fail" : "pass";
  const screenshot = page ? await shot(page, `${meta.role}-${meta.viewport}-${name}`) : undefined;
  const details = [
    `${checks.length - failed.length}/${checks.length} checks passed`,
    checks.length === 0 && !error ? "NO CHECKS RAN" : null,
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

async function expecting(page, statuses, fn) {
  page.__expect = { statuses: new Set(statuses) };
  try {
    return await fn();
  } finally {
    await page.waitForTimeout(300);
    page.__expect = null;
  }
}

// ---------------------------------------------------------------------------
// Допоміжні дії
// ---------------------------------------------------------------------------
const norm = (s) => String(s ?? "").replace(/[   ]/g, " ").replace(/\s+/g, " ").trim();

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

/** Пари «підпис → значення» всіх KeyValueList у картках, чий заголовок відповідає re. */
async function cardValues(page, titleRe) {
  return page.evaluate((src) => {
    const re = new RegExp(src, "i");
    const out = {};
    for (const card of document.querySelectorAll("main section.ot-card")) {
      const title = card.querySelector(".ot-card__title")?.textContent ?? "";
      if (!re.test(title)) continue;
      for (const row of card.querySelectorAll(".ot-kv__row")) {
        const k = row.querySelector(".ot-kv__label")?.textContent?.trim();
        const v = row.querySelector(".ot-kv__value")?.textContent?.trim();
        if (k) out[k] = v ?? "";
      }
    }
    return out;
  }, titleRe.source);
}
const num = (v) => (v === undefined || v === null || v === "" ? NaN : Number(String(v).replace(/[^\d-]/g, "")));

/** Значення прихованих полів форми підтвердження (operationId, idsSha256, version). */
async function confirmFormValues(page) {
  const form = page.locator("form:has(input[name=intent][value=confirm])").first();
  await form.waitFor({ timeout: ACTION_TIMEOUT * 2 });
  const val = (n) => form.locator(`input[name=${n}]`).getAttribute("value");
  return { operationId: await val("operationId"), idsSha256: await val("idsSha256"), version: await val("version") };
}

/** Документний POST (як браузерна форма) з Origin того самого сайту; повертає статус і HTML. */
async function postForm(context, p, form) {
  const r = await context.request.post(`${BASE}${p}`, { form, headers: { Origin: ORIGIN }, maxRedirects: 0 });
  return { status: r.status(), text: await r.text() };
}

const FINISHED_UK = /Завершено з пропусками|Завершено|Зупинено|Скасовано/;
/** Текст банера «зайнято» (bulkOp.busy) — початок рядка. */
const BUSY_UK = "Зараз виконується інша операція цього виду";
const FINISHED_EN = /Completed with skips|Completed|Stopped|Cancelled/;

/** Дочекатися кінцевого стану операції в картці прогресу на сторінці /bulk/:kind (опитування самої сторінки). */
async function waitInlineFinished(page, re = FINISHED_UK) {
  await page.waitForFunction(
    (src) => {
      const re = new RegExp(src);
      for (const card of document.querySelectorAll("main section.ot-card")) {
        const title = card.querySelector(".ot-card__title")?.textContent ?? "";
        if (!/Прогрес операції|Operation progress/.test(title)) continue;
        const badge = card.querySelector(".ot-badge")?.textContent ?? "";
        if (re.test(badge)) return true;
      }
      return false;
    },
    re.source,
    { timeout: OPERATION_TIMEOUT, polling: 500 },
  );
}

/** Кінцевий стан на сторінці /operations/:id (сторінка опитує себе, у демо кожне опитування обробляє частину). */
async function waitStatusPageFinished(page, re = FINISHED_UK) {
  await page.waitForFunction((src) => new RegExp(src).test(document.querySelector("main h1")?.parentElement?.parentElement?.textContent ?? document.querySelector("main")?.textContent ?? ""), re.source, {
    timeout: OPERATION_TIMEOUT,
    polling: 500,
  });
}

/** Номери замовлень (#NNNN) у першому стовпці таблиці або списку карток. */
async function orderNumbersInTable(page, cardTitleRe) {
  return page.evaluate((src) => {
    const re = new RegExp(src, "i");
    const out = [];
    for (const card of document.querySelectorAll("main section.ot-card")) {
      const title = card.querySelector(".ot-card__title")?.textContent ?? "";
      if (src && !re.test(title)) continue;
      for (const a of card.querySelectorAll("a[href*='/orders/']")) {
        const t = (a.textContent ?? "").trim();
        if (/^#?\d+$/.test(t)) out.push(t);
      }
    }
    return out;
  }, cardTitleRe ? cardTitleRe.source : "");
}

/** Номери замовлень у списку панелі підтвердження («Замовлення цього списку (N)», ReadyOrdersList). */
async function confirmListNumbers(page) {
  return page.evaluate(() => {
    const out = [];
    for (const card of document.querySelectorAll("main section.ot-card")) {
      if (!(card.querySelector("form input[name=intent][value=confirm]"))) continue;
      for (const a of card.querySelectorAll("details a[href*='/orders/']")) {
        const t = (a.textContent ?? "").trim();
        if (/^#?\d+$/.test(t)) out.push(t);
      }
    }
    return out;
  });
}

/** Кнопка підтвердження з точною кількістю («Перевірити замовлення (N)») з'явилася (нова перевірка після GET). */
async function waitConfirmCount(page, re, count) {
  return page
    .waitForFunction(
      ([src, n]) => [...document.querySelectorAll("main button")].some((b) => new RegExp(src).test(b.textContent ?? "") && (b.textContent ?? "").includes(`(${n})`)),
      [re.source, count],
      { timeout: ACTION_TIMEOUT * 2, polling: 250 },
    )
    .then(() => true)
    .catch(() => false);
}

/** Дрібні цілі дотику (< 24×24) серед керувальних елементів <main>. */
async function smallTapTargets(page) {
  return page.evaluate(() => {
    const small = [];
    for (const el of document.querySelectorAll("main button, main a.ot-button, main [role=button], main input:not([type=hidden]), main select, main summary")) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === "hidden" || cs.display === "none") continue;
      // Прапорець / перемикач у <label>: ціль дотику — уся мітка (те саме правило, що в E2E етапу 6).
      if ((el.type === "checkbox" || el.type === "radio") && el.closest("label")) continue;
      if (el.closest("dialog:not([open])")) continue;
      if (r.width < 24 || r.height < 24) small.push({ tag: el.tagName.toLowerCase(), name: (el.textContent || el.getAttribute("aria-label") || "").trim().slice(0, 30), w: Math.round(r.width), h: Math.round(r.height) });
    }
    return small;
  });
}

/** Посилання групи «Масові дії» (nav[aria-label]) у <main>, у порядку на сторінці. */
async function entryLinks(page, label = "Масові дії") {
  return page.locator(`main nav[aria-label="${label}"] a`).evaluateAll((els) => els.map((a) => a.getAttribute("href") ?? ""));
}

/** Група «Масові дії» на телефоні: усі кнопки в межах екрана, висота ≥ 24 px, група не ширша за екран. */
async function entryGroupFits(page, label = "Масові дії") {
  return page.evaluate((lbl) => {
    const nav = document.querySelector(`main nav[aria-label="${lbl}"]`);
    if (!nav) return { ok: false, reason: "no group" };
    const vw = document.documentElement.clientWidth;
    const bad = [];
    for (const a of nav.querySelectorAll("a")) {
      const r = a.getBoundingClientRect();
      if (r.left < -0.5 || r.right > vw + 0.5 || r.height < 24) bad.push({ text: (a.textContent ?? "").trim(), left: Math.round(r.left), right: Math.round(r.right), h: Math.round(r.height) });
    }
    return { ok: bad.length === 0 && nav.scrollWidth <= nav.clientWidth + 1, bad, vw, nav: nav.scrollWidth };
  }, label);
}

/** PII-перевірка тексту сторінок масових операцій: жодних email, телефонів, «вул.» тощо (дані демо вигадані). */
function piiFindings(text) {
  const out = [];
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(text)) out.push("email");
  if (/\+\d[\d\s()-]{8,}\d/.test(text)) out.push("phone");
  if (/\b(вул\.|street|str\.|Straße|ulica)\b/i.test(text)) out.push("street");
  return out;
}

// ---------------------------------------------------------------------------
// Браузер і ролі
// ---------------------------------------------------------------------------
const browser = await chromium.launch();

async function rolePage(role, viewport = { width: 1280, height: 900 }, locale = "uk", extra = {}) {
  const ctx = await browser.newContext({ viewport, locale: locale === "en" ? "en-US" : "uk-UA", acceptDownloads: true, ...extra });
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

  await step("reset demo data (fresh seed)", D, p, async (ck) => {
    const r = await ownerCtx.request.post(`${BASE}/demo/settings`, { form: { intent: "resetDemo" }, headers: { Origin: ORIGIN }, timeout: 180_000 });
    ck(r.ok(), `reset accepted (${r.status()})`);
    await visit(p, "/demo/bulk/waybills.create", ck, { name: "waybills.create after reset" });
  });

  await step("waybills.create on fresh data: paid orders are blocked (status), hint to re-check first, nothing to confirm", D, p, async (ck) => {
    await visit(p, "/demo/bulk/waybills.create", ck, { name: "/demo/bulk/waybills.create" });
    const v = await cardValues(p, /^Перевірка$/);
    state.initialMatched = num(v["Знайдено замовлень"]);
    ck(state.initialMatched > 0, `orders found: ${v["Знайдено замовлень"]}`);
    ck(num(v["Готові"]) === 0, `ready = 0 (${v["Готові"]})`);
    ck(num(v["Проблемні (буде пропущено)"]) === state.initialMatched, `all blocked (${v["Проблемні (буде пропущено)"]})`);
    const text = await mainText(p);
    ck(/Статус не підходить для цієї дії/.test(text), "reason «status» is listed");
    ck(/Спершу виконайте масову перевірку/.test(text), "hint: run the bulk re-check first");
    ck((await p.getByRole("button", { name: /Створити накладні \(/ }).count()) === 0, "no confirmation button");
    ck((await p.locator('a[href*="/demo/bulk/orders.revalidate"]').count()) > 0, "link to the bulk re-check");
    // «Для оплачених» (status=paid): готових не буде ні до, ні після перевірки — сторінка веде на той самий фільтр без статусу.
    await visit(p, "/demo/bulk/waybills.create?status=paid", ck, { name: "/demo/bulk/waybills.create?status=paid" });
    ck(/З цим фільтром статусу накладні не створити/.test(await mainText(p)), "status=paid: explains that this status filter never has ready orders");
    ck((await p.locator('main a[href="/demo/bulk/waybills.create"]').count()) > 0, "status=paid: link to all orders waiting for a waybill (no status)");
    ck((await p.locator('main a[href="/demo/bulk/orders.revalidate?status=paid"]').count()) > 0, "status=paid: re-check link keeps the status");
  });

  await step("orders.revalidate: check → one confirmation → background processing → result; problem orders skipped", D, p, async (ck) => {
    await visit(p, "/demo/bulk/orders.revalidate", ck, { name: "/demo/bulk/orders.revalidate" });
    const v = await cardValues(p, /^Перевірка$/);
    const ready = num(v["Готові"]);
    ck(ready === state.initialMatched, `ready = ${ready} (all ${state.initialMatched} paid orders can be re-checked)`);
    const button = p.getByRole("button", { name: /Перевірити замовлення \(\d+\)/ });
    await button.waitFor({ timeout: ACTION_TIMEOUT * 2 });
    ck((await button.innerText()).includes(`(${ready})`), `one button for exactly this list: «${norm(await button.innerText())}»`);
    // Увесь список, що підтверджується, видно до підтвердження (не лише 10 прикладів) — і будь-яке замовлення можна виключити.
    const listed = await confirmListNumbers(p);
    ck(listed.length === ready && new Set(listed).size === ready, `every order of the list is shown before confirming (${listed.length} of ${ready})`);
    const victim = listed[listed.length - 1];
    const excludeLink = p.locator(`main a[aria-label="Не включати ${victim} до цього списку"]`);
    ck((await excludeLink.count()) === 1, `«Не включати» for ${victim}`);
    await excludeLink.click();
    await p.waitForURL(/[?&]exclude=/, { timeout: ACTION_TIMEOUT });
    ck(await waitConfirmCount(p, /Перевірити замовлення/, ready - 1), `after «Не включати» the button binds ${ready - 1} orders`);
    ck(!(await confirmListNumbers(p)).includes(victim), `${victim} is not in the new list`);
    ck(/Виключено вручну/.test(await mainText(p)), "the filter summary lists the excluded order");
    await p.locator(`main a[aria-label="Повернути ${victim} до списку"]`).click();
    await p.waitForURL((u) => !u.search.includes("exclude="), { timeout: ACTION_TIMEOUT });
    ck(await waitConfirmCount(p, /Перевірити замовлення/, ready), `«Повернути» → the button binds all ${ready} again`);
    const form = await confirmFormValues(p);
    ck(UUID_RE.test(form.operationId ?? "") && /^[0-9a-f]{64}$/.test(form.idsSha256 ?? ""), "the check is bound to an operation id and a SHA-256 list fingerprint");
    ck(/Відбиток списку: [0-9a-f]{12}/.test(await mainText(p)), "fingerprint shown to the person");
    const pathBefore = new URL(p.url()).pathname;
    await button.click();
    await p.locator("section.ot-card:has(.ot-card__title:text-matches('Прогрес операції'))").waitFor({ timeout: ACTION_TIMEOUT });
    ck(new URL(p.url()).pathname === pathBefore, "progress shows on the same page (path unchanged — Sidekick intents stay open)");
    await waitInlineFinished(p);
    const progress = await cardValues(p, /Прогрес операції/);
    const done = num(progress["Виконано"]);
    const skipped = num(progress["Пропущено"]);
    const failed = num(progress["Помилки"]);
    const pending = num(progress["Очікують"]);
    ck(done + skipped === ready && failed === 0 && pending === 0, `done ${done} + skipped ${skipped} = ${ready}, failed ${failed}, pending ${pending}`);
    ck(done > 0, `some orders fixed and validated (${done})`);
    ck(skipped > 0, `problem orders skipped, not changed (${skipped})`);
    state.revalidateDone = done;
    state.revalidateSkipped = skipped;
    const next = p.locator("section.ot-card:has(.ot-card__title:text-matches('Прогрес операції')) a[href='/demo/bulk/waybills.create']");
    ck((await next.count()) === 1, "after the re-check the progress card offers «Створити накладні для перевірених»");
    const href = await p.locator("section.ot-card:has(.ot-card__title:text-matches('Прогрес операції')) a[href*='/demo/operations/']").first().getAttribute("href");
    state.revalidateOp = href?.match(UUID_RE)?.[0] ?? null;
    ck(Boolean(state.revalidateOp), `progress page link (${href})`);
  });

  await step("operation status page (re-check): counts, every item with order number and result code, no personal data", D, p, async (ck) => {
    await visit(p, `/demo/operations/${state.revalidateOp}`, ck, { name: "/demo/operations/:id (revalidate)" });
    const text = await mainText(p);
    ck(/Завершено з пропусками/.test(text), "status: completed with skips");
    const items = await orderNumbersInTable(p);
    ck(items.length === state.initialMatched, `${items.length} items listed (= ${state.initialMatched})`);
    ck(new Set(items).size === items.length, "each order listed once");
    ck(/Пропущено/.test(text), "skipped items marked");
    ck(piiFindings(text).length === 0, `no personal data (${piiFindings(text).join(",") || "none"})`);
    ck((await p.locator('a[href*="/demo/bulk/orders.revalidate"]').count()) > 0, "back link to the bulk page");
    ck((await p.locator('main a.ot-button[href="/demo/bulk/waybills.create"]').count()) === 1, "next step: «Створити накладні для перевірених»");
  });

  await step("waybills.create: re-checked orders ready, problem orders listed and skipped → confirm → progress → completed", D, p, async (ck) => {
    await visit(p, "/demo/bulk/waybills.create", ck, { name: "/demo/bulk/waybills.create (after re-check)" });
    const v = await cardValues(p, /^Перевірка$/);
    const ready = num(v["Готові"]);
    const blocked = num(v["Проблемні (буде пропущено)"]);
    ck(ready === state.revalidateDone, `ready = re-checked orders (${ready} = ${state.revalidateDone})`);
    ck(blocked === state.revalidateSkipped, `blocked = orders that still need a person (${blocked} = ${state.revalidateSkipped})`);
    state.blockedForWaybills = await orderNumbersInTable(p, /Проблемні замовлення/);
    ck(state.blockedForWaybills.length === blocked, `problem orders listed with reasons (${state.blockedForWaybills.length})`);
    const button = p.getByRole("button", { name: /Створити накладні \(\d+\)/ });
    await button.waitFor({ timeout: ACTION_TIMEOUT * 2 });
    ck((await button.innerText()).includes(`(${ready})`), `«${norm(await button.innerText())}»`);
    state.waybillForm = await confirmFormValues(p);
    const sample = (await mainText(p)).match(/Приклади готових: ([#\d, ]+)/)?.[1] ?? "";
    state.sampleReady = sample.split(",").map((s) => s.trim()).filter(Boolean);
    await button.click();
    await p.locator("section.ot-card:has(.ot-card__title:text-matches('Прогрес операції'))").waitFor({ timeout: ACTION_TIMEOUT });
    await settle(p);
    const busyDuring = await p.locator(".ot-banner", { hasText: BUSY_UK }).count();
    ck(busyDuring === 0, `no «another operation is running» banner for the person's own operation while it runs (${busyDuring})`);
    await waitInlineFinished(p);
    const progress = await cardValues(p, /Прогрес операції/);
    ck(num(progress["Виконано"]) === ready, `done = ${progress["Виконано"]} (= ${ready})`);
    ck(num(progress["Помилки"]) === 0 && num(progress["Пропущено"]) === 0 && num(progress["Вже були"]) === 0, `no failed/skipped/already (${progress["Помилки"]}/${progress["Пропущено"]}/${progress["Вже були"]})`);
    const href = await p.locator("section.ot-card:has(.ot-card__title:text-matches('Прогрес операції')) a[href*='/demo/operations/']").first().getAttribute("href");
    state.waybillOp = href?.match(UUID_RE)?.[0] ?? null;
    state.waybillCount = ready;
    // Кінцевий стан → loader перечитується: лічильники перевірки оновлені (усі готові тепер з активною накладною), банера
    // «зайнято» немає (раніше — застарілий банер власної завершеної операції, звіт S7-5).
    const refreshed = await p
      .waitForFunction(
        () => {
          for (const card of document.querySelectorAll("main section.ot-card")) {
            if ((card.querySelector(".ot-card__title")?.textContent ?? "").trim() !== "Перевірка") continue;
            for (const row of card.querySelectorAll(".ot-kv__row")) {
              if (row.querySelector(".ot-kv__label")?.textContent?.trim() === "Готові") return row.querySelector(".ot-kv__value")?.textContent?.trim() === "0";
            }
          }
          return false;
        },
        null,
        { timeout: ACTION_TIMEOUT * 2, polling: 250 },
      )
      .then(() => true)
      .catch(() => false);
    ck(refreshed, "after completion the check counts refresh (ready → 0: every order now has an active waybill)");
    const busyAfter = await p.locator(".ot-banner", { hasText: BUSY_UK }).count();
    ck(busyAfter === 0, `no stale «another operation is running» banner after the own operation finished (${busyAfter})`);
    ck(Boolean(state.waybillOp), "operation id");
  });

  await step("operation status page (waybills): completed, each order once, none of the problem orders", D, p, async (ck) => {
    await visit(p, `/demo/operations/${state.waybillOp}`, ck, { name: "/demo/operations/:id (waybills)" });
    const text = await mainText(p);
    ck(/Завершено/.test(text) && !/Завершено з пропусками/.test(text), "status: completed");
    const items = await orderNumbersInTable(p);
    state.createdOrders = items;
    ck(items.length === state.waybillCount && new Set(items).size === items.length, `${items.length} items, each once`);
    ck(items.every((n) => !state.blockedForWaybills.includes(n)), "problem orders are not in the operation");
    ck(state.sampleReady.every((n) => items.includes(n)), "the sample shown before confirmation is in the operation");
    ck(piiFindings(text).length === 0, "no personal data");
    // Кнопки скасування для завершеної операції немає.
    ck((await p.getByRole("button", { name: /Скасувати/ }).count()) === 0, "no cancel button after completion");
  });

  await step("no duplicates on re-run: the same confirmation is refused; the same orders → 0 ready; one waybill per order", D, p, async (ck) => {
    const again = await postForm(ownerCtx, "/demo/bulk/waybills.create", { intent: "confirm", ...state.waybillForm });
    ck(again.status === 200, `repeated confirmation answered (${again.status})`);
    ck(/bulkOp\.refusal\.not_previewed|вже підтверджено або скасовано/.test(again.text), "refused: already confirmed");
    const numbers = state.createdOrders.map((n) => n.replace(/^#/, "")).join(",");
    await visit(p, `/demo/bulk/waybills.create?orders=${numbers}`, ck, { name: "waybills.create for the same orders" });
    const v = await cardValues(p, /^Перевірка$/);
    ck(num(v["Готові"]) === 0, `ready = 0 (${v["Готові"]})`);
    ck(num(v["Проблемні (буде пропущено)"]) === state.createdOrders.length, `all ${state.createdOrders.length} blocked`);
    ck(/Вже є активна накладна|активна накладна/i.test(await mainText(p)), "reason: an active waybill already exists");
    ck((await p.getByRole("button", { name: /Створити накладні \(/ }).count()) === 0, "nothing to confirm");
    await visit(p, "/demo/waybills", ck, { name: "/demo/waybills" });
    const listed = norm(await p.locator("main").innerText());
    for (const n of state.createdOrders) {
      const count = (listed.match(new RegExp(`${n.replace("#", "#?")}(?!\\d)`, "g")) ?? []).length;
      ck(count === 1, `${n}: one waybill on «Накладні» (${count})`);
    }
  });

  await step("documents.print: numbered parts; print part opens; labels part is a PDF; intent invoice → invoices only", D, p, async (ck) => {
    await visit(p, "/demo/bulk/documents.print", ck, { name: "/demo/bulk/documents.print" });
    const text = await mainText(p);
    ck(/Частина 1: #\d+/.test(text), "numbered parts shown («Частина 1: #… – #…»)");
    const printLink = p.locator('main a[href*="/demo/picking/print?"]').first();
    ck((await printLink.count()) > 0, "print part link");
    const printHref = await printLink.getAttribute("href");
    const r = await ownerCtx.request.get(`${BASE}${printHref}`);
    ck(r.status() === 200, `print part page 200 (${printHref?.slice(0, 80)})`);
    const labelsButton = p.getByRole("button", { name: /Завантажити PDF|Download PDF/ }).first();
    if ((await labelsButton.count()) > 0) {
      const pdf = p.waitForResponse((resp) => resp.url().includes("/demo/picking/labels"), { timeout: ACTION_TIMEOUT });
      const popup = p.context().waitForEvent("page", { timeout: ACTION_TIMEOUT }).catch(() => null);
      await labelsButton.click();
      const resp = await pdf;
      ck(resp.status() === 200 && (resp.headers()["content-type"] ?? "").startsWith("application/pdf"), `labels part → PDF (${resp.status()} ${resp.headers()["content-type"]})`);
      const win = await popup;
      if (win) await win.close().catch(() => {});
    } else ck(false, "labels part button");
    await visit(p, "/demo/bulk/documents.print?intent=invoice_create", ck, { name: "documents.print ?intent=invoice_create" });
    ck(await p.locator("#doc-invoice").isChecked(), "invoice checked");
    ck(!(await p.locator("#doc-packing").isChecked()) && !(await p.locator("#doc-labels").isChecked()), "packing slips and labels not checked");
    // Справжня форма Shopify (build-app-actions.md «Read the incoming intent»): ?intent=<URL-encoded JSON>.
    const intentJson = (v) => `?intent=${encodeURIComponent(JSON.stringify(v))}`;
    await visit(p, `/demo/bulk/documents.print${intentJson({ action: "create", type: "application/invoice", value: null, data: {} })}`, ck, { name: "documents.print ?intent=<JSON invoice>" });
    ck(await p.locator("#doc-invoice").isChecked(), "JSON intent (invoice): invoice checked");
    ck(!(await p.locator("#doc-packing").isChecked()) && !(await p.locator("#doc-labels").isChecked()), "JSON intent (invoice): packing slips and labels not checked");
    await visit(p, `/demo/bulk/documents.print${intentJson({ action: "create", type: "application/packing-slip", data: { status: ["packed"] } })}`, ck, { name: "documents.print ?intent=<JSON packing slip>" });
    ck((await p.locator("#doc-packing").isChecked()) && (await p.locator("#doc-labels").isChecked()), "JSON intent (packing slip): packing slips and labels checked");
    ck(!(await p.locator("#doc-invoice").isChecked()), "JSON intent (packing slip): invoice not checked");
    ck(/Без додаткового фільтра/.test(await mainText(p)), "intent data does not become a filter (filter fields come only as separate query parameters)");
    await visit(p, `/demo/bulk/documents.print?intent=${encodeURIComponent("{broken")}`, ck, { name: "documents.print ?intent=<broken JSON>" });
    ck((await p.locator("#doc-packing").isChecked()) && (await p.locator("#doc-invoice").isChecked()) && (await p.locator("#doc-labels").isChecked()), "broken intent → ignored (all documents)");
  });

  await step("entry buttons «Масові дії» on Orders, Problems, Waybills and Picking lead to /demo/bulk/<kind>", D, p, async (ck) => {
    const expected = {
      "/demo/orders": ["/demo/bulk/waybills.create", "/demo/bulk/orders.revalidate", "/demo/bulk/orders.resync"],
      "/demo/problems": ["/demo/bulk/orders.revalidate"],
      "/demo/waybills": ["/demo/bulk/waybills.create", "/demo/bulk/shipments.refresh_tracking"],
      "/demo/picking": ["/demo/bulk/documents.print"],
    };
    for (const [url, links] of Object.entries(expected)) {
      await visit(p, url, ck, { name: url });
      ck((await entryLinks(p)).join(" ") === links.join(" "), `${url}: «Масові дії» → ${links.join(", ")} (${(await entryLinks(p)).join(", ")})`);
    }
    await visit(p, "/demo/orders?status=paid", ck, { name: "/demo/orders?status=paid" });
    ck((await entryLinks(p)).every((h) => h.endsWith("?status=paid")), `the status filter is carried (${(await entryLinks(p)).join(", ")})`);
    await visit(p, "/demo/orders?q=10", ck, { name: "/demo/orders?q=10" });
    ck((await entryLinks(p)).every((h) => !h.includes("?")), "a search (no exact bulk equivalent) is not carried");
    await visit(p, "/demo/orders", ck, { name: "/demo/orders (click)" });
    await p.locator(`main nav[aria-label="Масові дії"] a[href="/demo/bulk/orders.revalidate"]`).click();
    await p.waitForURL(/\/demo\/bulk\/orders\.revalidate/, { timeout: ACTION_TIMEOUT });
    await settle(p);
    ck(new URL(p.url()).pathname === "/demo/bulk/orders.revalidate", `click → ${new URL(p.url()).pathname}`);
    // Перехід на клієнті: URL змінюється раніше за рендер нової сторінки — чекаємо заголовок, а не читаємо одразу.
    const opened = await p
      .locator("main h1", { hasText: "Масова перевірка" })
      .waitFor({ timeout: ACTION_TIMEOUT })
      .then(() => true)
      .catch(() => false);
    ck(opened, "the bulk re-check page opened");
  });

  await step("other kinds in demo: re-read from Shopify and tracking refresh show reasons and nothing to confirm", D, p, async (ck) => {
    for (const [kind, reason] of [
      ["orders.resync", /демо|demo/i],
      ["shipments.refresh_tracking", /відстеж|tracking/i],
    ]) {
      await visit(p, `/demo/bulk/${kind}`, ck, { name: `/demo/bulk/${kind}` });
      const v = await cardValues(p, /^Перевірка$/);
      ck(num(v["Готові"]) === 0, `${kind}: ready 0 (${v["Готові"]})`);
      ck(reason.test(await mainText(p)), `${kind}: reason shown`);
      ck((await p.locator("form:has(input[name=intent][value=confirm])").count()) === 0, `${kind}: nothing to confirm`);
    }
  });

  await step("routes: unknown kind 404; no demo Sidekick shipment page; the Sidekick endpoint never answers data in demo", D, p, async (ck) => {
    await expecting(p, [404], async () => {
      await visit(p, "/demo/bulk/waybills.delete", ck, { name: "unknown bulk kind", status: 404 });
      await visit(p, `/demo/operations/${FAKE_UUID}`, ck, { name: "unknown operation", status: 404 });
    });
    // Сторінки наміру відправлення в демо немає (лише /app). Перевіряємо HTTP-запитом: рендер у браузері будь-якої
    // неіснуючої багатосегментної адреси /demo/… дає наявну до етапу 7 помилку гідратації кореневої ErrorBoundary
    // (React #418, див. звіт S7-5) — вона не стосується масових операцій.
    const shipmentPage = await ownerCtx.request.get(`${BASE}/demo/sidekick/shipment/${FAKE_UUID}`, { maxRedirects: 0 });
    ck(shipmentPage.status() === 404, `/demo/sidekick/shipment/:id → 404 (${shipmentPage.status()})`);
    const get = await ownerCtx.request.get(`${BASE}/api/sidekick/tools/ot_help`);
    ck(get.status() === 405 && get.headers()["allow"] === "POST, OPTIONS", `GET → 405 (${get.status()}, Allow: ${get.headers()["allow"]})`);
    const foreign = await ownerCtx.request.post(`${BASE}/api/sidekick/tools/ot_help`, { data: { query: "waybill" }, headers: { Origin: "https://evil.example" } });
    ck(foreign.status() === 403 && /origin_denied/.test(await foreign.text()) && !foreign.headers()["access-control-allow-origin"], `foreign Origin → 403 origin_denied without CORS (${foreign.status()})`);
    const sandbox = await ownerCtx.request.post(`${BASE}/api/sidekick/tools/ot_help`, { data: { query: "waybill" }, headers: { Origin: "https://extensions.shopifycdn.com" } });
    ck(sandbox.status() === 503 && /unavailable/.test(await sandbox.text()), `sandbox Origin without Shopify keys → 503 unavailable (${sandbox.status()})`);
  });

  // ======================= ПРАЦІВНИК =======================
  const S = { role: "staff", viewport: "1280x900" };
  const { ctx: staffCtx, page: s } = await rolePage("staff");

  await step("staff: another person's operation is not visible; own bulk page opens", S, s, async (ck) => {
    await expecting(s, [404], async () => {
      await visit(s, `/demo/operations/${state.waybillOp}`, ck, { name: "owner's operation", status: 404 });
    });
    await visit(s, `/demo/bulk/waybills.create?operation=${state.waybillOp}`, ck, { name: "bulk page with owner's ?operation=" });
    ck((await s.locator("section.ot-card:has(.ot-card__title:text-matches('Прогрес операції'))").count()) === 0, "owner's progress is not shown to staff");
    // Типовий працівник має дозволи масових дій (orders.bulk + waybills.create / orders.edit, packing.perform) — кнопки є.
    await visit(s, "/demo/orders", ck, { name: "staff /demo/orders" });
    ck((await entryLinks(s)).length === 3, `staff sees the bulk entry buttons on Orders (${(await entryLinks(s)).length})`);
  });

  await step("staff cannot confirm or cancel the owner's check (bound to the person who made it)", S, s, async (ck) => {
    // Власник робить нову перевірку (рядок «previewed»), але не підтверджує.
    await visit(p, "/demo/bulk/orders.revalidate", ck, { name: "owner: new check" });
    const form = await confirmFormValues(p);
    ck(UUID_RE.test(form.operationId ?? ""), "owner's check stored");
    const confirm = await postForm(staffCtx, "/demo/bulk/orders.revalidate", { intent: "confirm", ...form });
    ck(/bulkOp\.refusal\.other_actor|інший користувач/.test(confirm.text), `staff confirmation refused: another person (${confirm.status})`);
    const cancel = await postForm(staffCtx, `/demo/operations/${form.operationId}`, { intent: "cancel" });
    ck(cancel.status === 200 || cancel.status === 404, `staff cancel answered without effect (${cancel.status})`);
    await visit(p, `/demo/operations/${form.operationId}`, ck, { name: "owner: the check is still open" });
    ck(/Перевірено, чекає підтвердження/.test(await mainText(p)), "still «checked, awaiting confirmation»");
    // Посилання на неперевірену перевірку (?operation=<id перевірки>) — звичайна сторінка з підтвердженням, а не «прогрес» без дій.
    await visit(p, `/demo/bulk/orders.revalidate?operation=${form.operationId}`, ck, { name: "bulk page ?operation=<unconfirmed check>" });
    ck((await p.getByRole("button", { name: "Перевірити ще раз" }).count()) === 1, "?operation=<check>: «Перевірити ще раз» is there");
    ck((await p.locator("section.ot-card:has(.ot-card__title:text-matches('Прогрес операції'))").count()) === 0, "?operation=<check>: no progress card");
    // Власник скасовує свою перевірку (той самий актор).
    const own = await postForm(ownerCtx, `/demo/operations/${form.operationId}`, { intent: "cancel" });
    ck(own.status === 200, `owner cancels own check (${own.status})`);
    await visit(p, `/demo/operations/${form.operationId}`, ck, { name: "owner: cancelled" });
    ck(/Скасовано/.test(await mainText(p)), "status cancelled");
  });

  // ======================= ТЕЛЕФОНИ =======================
  if (!SKIP_PHONES) {
    for (const ph of [
      { w: 320, h: 568 },
      { w: 390, h: 844 },
    ]) {
      for (const role of ["owner", "staff"]) {
        const M = { role, viewport: `${ph.w}x${ph.h}` };
        const { ctx, page: m } = await rolePage(role, { width: ph.w, height: ph.h }, "uk", { isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
        const screens = [
          ["/demo/bulk/waybills.create", "waybills.create"],
          ["/demo/bulk/orders.revalidate", "orders.revalidate"],
          ["/demo/bulk/documents.print", "documents.print"],
          ...(role === "owner" ? [[`/demo/operations/${state.waybillOp}`, "operation status"]] : []),
        ];
        await step(`phone ${ph.w}: bulk pages and progress fit the screen, tap targets ≥ 24 px`, M, m, async (ck) => {
          for (const [url, name] of screens) {
            await visit(m, url, ck, { name });
            const small = await smallTapTargets(m);
            if (small.length) tapFindings.push({ role, viewport: M.viewport, screen: name, count: small.length, sample: small.slice(0, 6) });
            ck(small.length === 0, `${name}: tap targets ≥ 24 px (${small.length} small)`);
          }
          // Кнопки «Масові дії» на сторінках розділів: група переноситься, нічого не виходить за екран (лише ця група —
          // решта сторінок перевіряється E2E етапів 5–6).
          for (const url of ["/demo/orders", "/demo/problems", "/demo/waybills", "/demo/picking"]) {
            await go(m, url);
            const fit = await entryGroupFits(m);
            ck(fit.ok, `${url}: «Масові дії» wraps within ${ph.w} px, buttons ≥ 24 px tall (${JSON.stringify(fit.bad ?? fit.reason ?? [])})`);
          }
        });
        if (ph.w === 320 && role === "owner") {
          await step("phone 320: the whole list is shown before confirming, «Не включати» works, nothing overflows", M, m, async (ck) => {
            await visit(m, "/demo/bulk/orders.revalidate", ck, { name: "orders.revalidate (phone 320)" });
            const button = m.getByRole("button", { name: /Перевірити замовлення \((\d+)\)/ });
            await button.waitFor({ timeout: ACTION_TIMEOUT * 2 });
            const count = num((await button.innerText()).match(/\((\d+)\)/)?.[1]);
            const listed = await confirmListNumbers(m);
            ck(count > 0 && listed.length === count, `all ${count} orders of the list are shown (${listed.length})`);
            const link = m.locator(`main a[aria-label="Не включати ${listed[0]} до цього списку"]`);
            await link.scrollIntoViewIfNeeded();
            await link.tap();
            await m.waitForURL(/[?&]exclude=/, { timeout: ACTION_TIMEOUT });
            ck(await waitConfirmCount(m, /Перевірити замовлення/, count - 1), `after «Не включати» the button binds ${count - 1}`);
            const h = await hOverflow(m);
            ck(h.ok, `the list fits 320 px (${h.scrollWidth}/${h.clientWidth})`);
            const small = await smallTapTargets(m);
            ck(small.length === 0, `tap targets ≥ 24 px (${small.length} small)`);
          });
        }
        if (ph.w === 390 && role === "owner") {
          await step("phone 390: full re-check flow on the phone (check → confirm → progress → result)", M, m, async (ck) => {
            await visit(m, "/demo/bulk/orders.revalidate", ck, { name: "orders.revalidate (phone)" });
            const button = m.getByRole("button", { name: /Перевірити замовлення \(\d+\)/ });
            await button.waitFor({ timeout: ACTION_TIMEOUT * 2 });
            await button.scrollIntoViewIfNeeded();
            await button.tap();
            await waitInlineFinished(m);
            const progress = await cardValues(m, /Прогрес операції/);
            ck(num(progress["Очікують"]) === 0, `nothing pending (${progress["Очікують"]})`);
            ck(num(progress["Пропущено"]) === state.revalidateSkipped, `problem orders skipped again (${progress["Пропущено"]})`);
            const h = await hOverflow(m);
            ck(h.ok, `progress fits the screen (${h.scrollWidth}/${h.clientWidth})`);
          });
        }
        await ctx.close();
      }
    }
  }

  // ======================= АНГЛІЙСЬКА =======================
  if (!SKIP_EN) {
    const E = { role: "owner", viewport: "1280x900-en" };
    const { ctx: enCtx, page: e } = await rolePage("owner", { width: 1280, height: 900 }, "en");
    await step("English: bulk pages and progress without Ukrainian text or raw i18n keys", E, e, async (ck) => {
      for (const [url, name] of [
        ["/demo/bulk/waybills.create", "waybills.create"],
        ["/demo/bulk/orders.revalidate", "orders.revalidate"],
        ["/demo/bulk/documents.print", "documents.print"],
        [`/demo/operations/${state.waybillOp}`, "operation status"],
        [`/demo/operations/${state.revalidateOp}`, "operation status (skips)"],
      ]) {
        await visit(e, url, ck, { name });
        await e.waitForTimeout(500);
        const text = await mainText(e);
        const cyr = text.match(/[А-Яа-яІіЇїЄєҐґ][^|]{0,30}/);
        ck(!cyr, `${name}: no Ukrainian text${cyr ? ` («${cyr[0]}»)` : ""}`);
        const raw = text.match(/\b(bulkOp|common|error|status|packing|problems)\.[a-zA-Z_.]+/);
        ck(!raw, `${name}: no raw i18n keys${raw ? ` («${raw[0]}»)` : ""}`);
      }
      ck(FINISHED_EN.test(await mainText(e)), "status label in English");
      await visit(e, "/demo/orders", ck, { name: "orders (en)" });
      ck((await entryLinks(e, "Bulk actions")).length === 3, "«Bulk actions» group in English");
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
const totalChecks = results.reduce((a, r) => a + (r.checks ?? 0), 0);
const report = {
  base: BASE,
  finishedAt: new Date().toISOString(),
  durationSec: Math.round((Date.now() - started) / 1000),
  summary: { steps: results.length, passed: results.length - failed.length, failed: failed.length, checks: totalChecks },
  state: { initialMatched: state.initialMatched, revalidateDone: state.revalidateDone, revalidateSkipped: state.revalidateSkipped, waybillCount: state.waybillCount },
  results,
  pageIssues,
  tapFindings,
  observations,
};
fs.writeFileSync(path.join(OUT, "e2e-stage7-report.json"), JSON.stringify(report, null, 2));
console.log(`\n${results.length - failed.length}/${results.length} steps passed (${totalChecks} checks, ${report.durationSec} s). Report: ${path.resolve(OUT, "e2e-stage7-report.json")}`);
for (const f of failed) console.log(`  ✗ [${f.role} ${f.viewport}] ${f.name}: ${f.details}`);
for (const o of observations) console.log(`  ! observation (${o.step}): ${o.note}`);
process.exit(failed.length ? 1 : 0);
