#!/usr/bin/env node
/**
 * E2E-перевірка етапу 6 (фінанси й аналітика) у ДЕМО в справжньому браузері (Playwright/Chromium).
 * Лише /demo/*: без Shopify, НБУ, Nova Post і будь-яких зовнішніх сервісів; усі дані вигадані.
 *
 * Сценарій (детермінований — на початку скидає демо-дані тим самим способом, що й E2E етапу 5):
 *  - власник, ПК 1280 (uk): віджет «Головної»; панель «Фінанси» (плитки, «Потребує уваги», перемикачі періоду
 *    день/тиждень/місяць/довільний і валюти); P&L (таблиця, розгортання рядка до записів); аналітика (усі вкладки);
 *    «Фінанси → Замовлення» і блок «Фінанси замовлення» (Остаточно / Попередньо «≈ Прогноз» / Неповно / тестове —
 *    відсутнє ніколи не показано як 0); доставка + майстер імпорту (зразок власника CSV і XLSX: дубль, скасована
 *    накладна, 2,0451E+13, кредит-нота, зберігання без номера, незіставлена накладна → збереження → повторний імпорт
 *    того самого файлу відхилено); витрати (у M1, відмова для закритого M2, анулювання з причиною; прибуток змінюється
 *    рівно на суму витрати); місяці (M2 закрито з «Чистий прибуток», 5 остаточних + 1 ручний знімок; відкрити повторно
 *    з причиною й закрити знову → нові версії UAH v3, інші v2; M1 закрити не можна); курси (ручний курс із причиною);
 *    собівартість; партнери (список, деталь, виплата); повернення; звіти (вкладки, «Зберегти звіт» → «без змін» →
 *    витрата → «Змінено після формування»); експорт (КОЖЕН набір у кожному дозволеному форматі: attachment, no-store,
 *    XLSX відкривається, гроші — числа, текст — текст, без формул у CSV); налаштування (зміна з причиною → історія);
 *  - НЕЗАЛЕЖНИЙ ПЕРЕРАХУНОК: скрипт завантажує CSV записів журналу, замовлень і P&L за той самий період і валюту й сам
 *    (BigInt, соті, без float) перераховує конвертацію кожного запису за курсами з файлу, оборот, чисту виручку, кожен
 *    рядок P&L за стовпцями повноти, валовий прибуток, «Факт» і «≈ Прогноз» прибутку й покриття, і порівнює з
 *    плитками панелі, звіту й таблицею P&L (також після змін наприкінці проходу);
 *  - власник 1024×768 і 820×1180: панель, P&L, картка замовлення, аналітика — без горизонтальної прокрутки, розкладка;
 *  - телефони 320×568, 375×667, 390×844 (власник і працівник): ключові екрани, імпорт кроки 1–3, цілі дотику;
 *  - англійська: без неперекладених українських рядків і сирих ключів i18n (дані демо — у білому списку);
 *  - працівник: кожен /demo/finance* → 403 (документ і ресурси експорту), «Аналітика» → аналітика складу, на «Головній»
 *    немає фінансового віджета, на картці замовлення немає фінансів, сторінки етапу 5 без собівартості й цін, у тексті
 *    дозволених сторінок немає фінансових слів (крім явно дозволених підписів);
 *  - на кожній сторінці: помилки консолі, помилки сторінки, гідратація React, відповіді HTTP ≥ 400 (крім очікуваних
 *    403 працівника), горизонтальна прокрутка, <title> і h1; знімок екрана на кожен крок;
 *  - виправлення фінального огляду S5: «Порівняння» — база ≠ період, «Без порівняння» → порожній стан, шаблони й «Свій
 *    період» (R9-33); стислий P&L GP = NR + F, не плитка (R9-34); «Разом» рядка прибутку: закритий M2 — значення, відкритий
 *    — «Факт X / ≈ Y» (R9-36); «Структура витрат» без «0,00» для витрат лише з прогнозом (R9-37); майстер імпорту: тестовий
 *    перевізник і «Як у рядках файлу» типово, причина вимкненої «Перевірити», підписи підсумків і правила типу витрати
 *    (R9-42, R4-11, R4-08); рахунок «TEST… 500,00 + «Разом:» 500,00» проводить 500,00, не 1 000,00 (R4-08); курси: картка
 *    «Курси, потрібні записам відкритих місяців», у закритому місяці наявний курс не змінюється й не анулюється, курс на
 *    дату без курсу лише додається (R1-00); партнери — «Нараховано (з коригуваннями)» = нараховано + коригування (R5-19);
 *    стовпець state P&L CSV перераховано з повноти (R9-38); товари в експорті без дублів (R6-21); суми не розриваються
 *    посеред числа на «Фінанси → Замовлення» при 1280/1024/820 (R9-35, посимвольне сканування).
 *  - кроки S5c / S5d (частина `s5d`, у повному проході — серед кроків власника): «Разом» доставки P&L минулого місяця
 *    лише з прогнозом — 0,00 і маркер «немає факту» ([data-nofact], з N або без); вкладка «Порівняння» без
 *    `option value="none"`; суми налаштувань фінансів — кома (uk) / крапка (en); експорт `shipping` CSV — рядки «лише
 *    кредит» / «платить отримувач» не `state=actual` з від'ємною вартістю; посилання чек-листа «Місяці» (курси блокують)
 *    → картка «Курси, потрібні записам відкритих місяців» (`#needed-rates`).
 *
 * Використання: зібрати й запустити демо (`npm run demo` або `npm run build && npm run start:demo`), потім
 *   BASE_URL=http://localhost:3000 SCREENSHOTS_DIR=/tmp/e2e-stage6 node scripts/e2e-stage6.mjs
 *   (або `npm run test:e2e:stage6`). Знімки, завантажені файли й `e2e-stage6-report.json` — у SCREENSHOTS_DIR
 *   (не комітити). Код виходу 1, якщо є невдалі кроки. Потрібен пакет `playwright` з Chromium.
 * Налагодження: E2E_SKIP_PHONES=1 і E2E_SKIP_EN=1 пропускають телефони / англійську; E2E_TIMEOUT — мс на дію
 *   (типово 15000); E2E_ONLY=owner,widths,phones,en,staff,s5d — лише вибрані частини (скидання демо — завжди; `s5d` —
 *   лише кроки S5c / S5d, вони ж входять в `owner`).
 */
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { createRequire } from "node:module";
import { unzipSync, strFromU8 } from "fflate";

const BASE = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/+$/, "");
const ORIGIN = new URL(BASE).origin;
const OUT = process.env.SCREENSHOTS_DIR ?? "screenshots/stage6";
const DL = path.join(OUT, "downloads");
const ACTION_TIMEOUT = Number(process.env.E2E_TIMEOUT ?? 15000);
const ONLY = new Set((process.env.E2E_ONLY ?? "").split(",").map((s) => s.trim()).filter(Boolean));
const part = (name) => ONLY.size === 0 || ONLY.has(name);

// ---------------------------------------------------------------------------
// Playwright (локальний або глобальний, як у scripts/e2e-stage5.mjs)
// ---------------------------------------------------------------------------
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
fs.mkdirSync(DL, { recursive: true });
const started = Date.now();

// ---------------------------------------------------------------------------
// Результати
// ---------------------------------------------------------------------------
/** @type {{name:string, viewport:string, role:string, status:"pass"|"fail"|"skipped", details:string, checks:number, screenshot?:string}[]} */
const results = [];
/** @type {{role:string, viewport:string, url:string, kind:string, text:string}[]} */
const pageIssues = [];
const i18nFindings = [];
const tapFindings = [];
const recomputations = [];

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
  const passed = checks.filter((c) => c.ok).length;
  const details = [
    `${passed}/${checks.length} checks passed`,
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
  page.__expect = null; // { statuses:Set<number> } — очікувані коди (403 працівника, 400 відмов)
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
async function settle(page) {
  await page.waitForLoadState("networkidle", { timeout: ACTION_TIMEOUT }).catch(() => {});
}

async function go(page, p) {
  const res = await page.goto(p.startsWith("http") ? p : `${BASE}${p}`, { waitUntil: "domcontentloaded" });
  await settle(page);
  return res;
}

/** Горизонтальна прокрутка сторінки: document.scrollWidth > clientWidth (+ найширший елемент для діагностики). */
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

/** Базові перевірки кожної сторінки: <title>, h1, без горизонтальної прокрутки. */
async function pageBasics(page, ck, name) {
  const title = (await page.title()).trim();
  ck(title.length > 0, `${name}: <title> present («${title.slice(0, 60)}»)`);
  ck((await page.locator("h1").count()) >= 1, `${name}: has an h1`);
  const h = await hOverflow(page);
  ck(h.ok, `${name}: no horizontal page overflow (${h.scrollWidth}/${h.clientWidth}${h.widest ? ` widest: ${JSON.stringify(h.widest)}` : ""})`);
}

/**
 * Розриви рядка посеред числа / слова (S5, R9-35; посимвольне сканування рецензента P5b): у текстових вузлах <main> із
 * цифрами — символ, що перейшов на новий рядок, хоча перед ним не пробіл і не «·», «—», «–», «-». Повертає список місць.
 */
async function midWordBreaks(page) {
  return page.evaluate(() => {
    const out = [];
    const root = document.querySelector("main");
    if (!root) return out;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = n.textContent ?? "";
      if (!/\d/.test(t)) continue;
      let prevTop = null;
      for (let i = 0; i < t.length; i++) {
        const rg = document.createRange();
        rg.setStart(n, i);
        rg.setEnd(n, i + 1);
        const rc = rg.getClientRects()[0];
        if (!rc || rc.width === 0) continue;
        const top = Math.round(rc.top);
        if (prevTop !== null && top > prevTop + 4) {
          const a = t[i - 1] ?? "";
          const c = t[i];
          if (/\S/.test(a) && !/[\s  ·—–-]/.test(a) && /\S/.test(c)) out.push(`«${t.trim().slice(0, 50)}» @${i}`);
        }
        prevTop = top;
      }
    }
    return out;
  });
}

/** Таблиця вкладки «Порівняння»: показник → [період, порівняння, Δ, Δ %] (текст). */
async function compareRows(page) {
  return page.evaluate(() => {
    const out = {};
    for (const tr of document.querySelectorAll('[data-testid="analytics-tab-compare"] tr.ot-dt__row')) {
      const key = (tr.querySelector("th")?.textContent ?? "").replace(/\s+/g, " ").trim();
      out[key] = [...tr.querySelectorAll("td")].map((td) => (td.querySelector(".ot-dt__value")?.textContent ?? td.textContent ?? "").replace(/\s+/g, " ").trim());
    }
    return out;
  });
}

/** Підпис діапазонів вкладки «Порівняння» («Період A · порівняння B» / «Period A · comparison B») → {current, base} або null. */
async function compareCaption(page) {
  const t = norm(await page.locator('[data-testid="analytics-tab-compare"]').innerText().catch(() => ""));
  const m = t.match(/(?:Період|Period) (\S+) · (?:порівняння|comparison) (\S+)/);
  return m ? { current: m[1], base: m[2], text: m[0] } : null;
}

/** Перехід + код відповіді + базові перевірки. */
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

/** Натиснути кнопку POST-форми (з діалогом підтвердження або без) і дочекатися оновлення. */
async function submitPost(page, trigger, { confirm = false } = {}) {
  const post = page.waitForResponse((r) => r.request().method() === "POST", { timeout: ACTION_TIMEOUT }).catch(() => null);
  await trigger.click();
  if (confirm) await page.locator("dialog[open] button[type=submit]").click();
  const resp = await post;
  await settle(page);
  await page.waitForTimeout(200);
  return resp;
}

async function submitGet(page, trigger) {
  const before = page.url();
  await trigger.click();
  await page.waitForURL((u) => u.toString() !== before, { timeout: ACTION_TIMEOUT }).catch(() => {});
  await settle(page);
  await page.waitForTimeout(250);
}

const norm = (s) => String(s ?? "").replace(/[   ]/g, " ").replace(/\s+/g, " ").trim();
async function mainText(page) {
  return norm(await page.locator("main").first().innerText().catch(async () => page.locator("body").innerText()));
}
/** Банери сторінки без постійних демо-банерів («Демонстраційний режим», «Демо: усі фінансові дані вигадані»). */
async function bannerText(page) {
  const all = (await page.locator(".ot-banner").allInnerTexts()).map(norm);
  return all.filter((t) => !/^(Демонстраційний режим|Demo mode)|^Демо: усі фінансові дані вигадані|^Demo: all finance data|^Демо-курси вигадані/.test(t)).join(" || ");
}

/** Клієнтський перехід за посиланням: дочекатися нової адреси й елемента нової сторінки. */
async function clickNav(page, locator, urlRe, readySelector) {
  await locator.click();
  await page.waitForURL(urlRe, { timeout: ACTION_TIMEOUT }).catch(() => {});
  await settle(page);
  if (readySelector) await page.locator(readySelector).first().waitFor({ timeout: ACTION_TIMEOUT }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Гроші (BigInt, соті) — без float
// ---------------------------------------------------------------------------
/** "123.45" / "-0.5" / "62035,04" → соті (BigInt); порожньо → null. */
function cents(s) {
  const t = String(s ?? "").trim();
  if (t === "") return null;
  const m = t.replace(",", ".").match(/^(-?)(\d+)(?:\.(\d+))?$/);
  if (!m) throw new Error(`not a decimal: «${t}»`);
  const frac = (m[3] ?? "").padEnd(2, "0");
  if (frac.length > 2 && /[1-9]/.test(frac.slice(2))) throw new Error(`more than 2 decimals: «${t}»`);
  const v = BigInt(m[2]) * 100n + BigInt(frac.slice(0, 2));
  return m[1] ? -v : v;
}
/** Відформатована сума інтерфейсу («-17 121,75 грн», «≈ 31 910,14 грн», «-€350.53», «—») → соті або null. */
function moneyText(text) {
  const s = norm(text).replace(/−/g, "-");
  const m = s.match(/\d[\d ,.]*/);
  if (!m) return null;
  let n = m[0].trim().replace(/[ ,.]+$/, "");
  const neg = s.slice(0, m.index).includes("-");
  const dec = n.match(/[.,](\d{1,2})$/);
  let intPart = n;
  let frac = "00";
  if (dec) {
    intPart = n.slice(0, n.length - dec[0].length);
    frac = dec[1].padEnd(2, "0");
  }
  intPart = intPart.replace(/[ ,.]/g, "");
  if (!/^\d+$/.test(intPart)) return null;
  const v = BigInt(intPart) * 100n + BigInt(frac);
  return neg ? -v : v;
}
const fmt = (c) => {
  if (c === null || c === undefined) return "—";
  const neg = c < 0n;
  const a = neg ? -c : c;
  return `${neg ? "-" : ""}${a / 100n}.${String(a % 100n).padStart(2, "0")}`;
};
/** Десятковий рядок → дріб {n, d} (BigInt). */
function frac(s) {
  const t = String(s).trim();
  const m = t.match(/^(-?)(\d+)(?:\.(\d+))?$/);
  if (!m) throw new Error(`bad decimal «${t}»`);
  const f = m[3] ?? "";
  const n = BigInt(m[2] + f);
  return { n: m[1] ? -n : n, d: 10n ** BigInt(f.length) };
}
/** round(a × x / y), половина від нуля (як §5.5: одне округлення). */
function convertCents(a, rateX, rateY) {
  const x = frac(rateX);
  const y = frac(rateY);
  const num = a * x.n * y.d;
  const den = x.d * y.n;
  const abs = num < 0n ? -num : num;
  const q = (2n * abs + den) / (2n * den);
  return num < 0n ? -q : q;
}

// ---------------------------------------------------------------------------
// CSV / XLSX
// ---------------------------------------------------------------------------
function parseCsv(text, sep) {
  let s = text.replace(/^﻿/, "");
  const rows = [];
  let row = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          cell += '"';
          i++;
        } else q = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') q = true;
    else if (ch === sep) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}
function csvObjects(text, sep = ",") {
  const rows = parseCsv(text, sep);
  const head = rows[0] ?? [];
  return { head, rows: rows.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""]))), raw: rows };
}
/** Клітинки CSV, що починаються з = + - @ (і не є числом / не екрановані апострофом). */
function csvInjection(raw, sep) {
  const numRe = sep === ";" ? /^-?\d+(,\d+)?$/ : /^-?\d+(\.\d+)?$/;
  const bad = [];
  raw.slice(1).forEach((r, i) =>
    r.forEach((c) => {
      if (/^[=+\-@\t\r]/.test(c) && !numRe.test(c)) bad.push(`row ${i + 2}: «${c.slice(0, 40)}»`);
    }),
  );
  return bad;
}

const XML_ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unxml = (s) => s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_, e) => (e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : XML_ENT[e]));
const colIndex = (ref) => {
  const letters = ref.match(/^[A-Z]+/)[0];
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
};
/** XLSX → { sheets: [{name, rows: [[{t:"n"|"s"|"b"|"e", v}]]}], formulas } (лише для перевірки, не загальний розбір). */
function readXlsx(buf) {
  const bytes = new Uint8Array(buf);
  const magic = bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
  if (!magic) return { magic, sheets: [], formulas: 0 };
  const files = unzipSync(bytes);
  const text = (name) => (files[name] ? strFromU8(files[name]) : null);
  const shared = [];
  const sst = text("xl/sharedStrings.xml");
  if (sst) for (const si of sst.matchAll(/<si>([\s\S]*?)<\/si>/g)) shared.push(unxml([...si[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join("")));
  const wb = text("xl/workbook.xml") ?? "";
  const names = [...wb.matchAll(/<sheet [^>]*name="([^"]*)"/g)].map((m) => unxml(m[1]));
  const sheets = [];
  let formulas = 0;
  for (let i = 1; files[`xl/worksheets/sheet${i}.xml`]; i++) {
    const xml = text(`xl/worksheets/sheet${i}.xml`);
    formulas += (xml.match(/<f[ >]/g) ?? []).length;
    const rows = [];
    for (const rm of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
      const row = [];
      for (const cm of rm[1].matchAll(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = cm[1];
        const ref = attrs.match(/r="([A-Z]+\d+)"/)?.[1];
        const t = attrs.match(/ t="([^"]+)"/)?.[1] ?? "n";
        const inner = cm[2] ?? "";
        const v = inner.match(/<v>([\s\S]*?)<\/v>/)?.[1];
        let value = null;
        let type = t;
        if (t === "s") value = shared[Number(v)] ?? null;
        else if (t === "inlineStr") {
          value = unxml([...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(""));
          type = "s";
        } else if (t === "str") {
          value = v === undefined ? null : unxml(v);
          type = "s";
        } else value = v === undefined ? null : unxml(v);
        if (ref) row[colIndex(ref)] = { t: type, v: value };
      }
      rows.push(row);
    }
    sheets.push({ name: names[i - 1] ?? `sheet${i}`, rows });
  }
  return { magic, sheets, formulas };
}
const MONEY_HEAD = /(^|_)(amount|actual|forecast|total|period_costs|net_revenue|cogs|packaging|shipping|duties|fees|partner|profit|current|base|delta|balance|accrued|payable|paid|expected|value|cost|revenue|turnover)$|_orders$|^bucket_\d/;
const NOT_MONEY_HEAD = /^(is_|includes_|affects_|covers_|separate_|has_)|currency|_kind$|state|date|_on$|_id$|source|version|pct|_count$|^orders$|_orders_count/;
const TEXT_HEAD = /(^|_)name$|description|note/;
/** XLSX: гроші — числа, текст — текст; повертає список порушень. */
function xlsxTypeIssues(sheet) {
  const head = (sheet.rows[0] ?? []).map((c) => (c?.v ?? "").toString());
  const issues = [];
  sheet.rows.slice(1).forEach((r, i) =>
    head.forEach((h, j) => {
      const c = r[j];
      if (!c || c.v === null || c.v === "") return;
      if (MONEY_HEAD.test(h) && !NOT_MONEY_HEAD.test(h) && c.t !== "n") issues.push(`${sheet.name}!${h}${i + 2}: money as ${c.t} «${c.v}»`);
      if (TEXT_HEAD.test(h) && c.t !== "s") issues.push(`${sheet.name}!${h}${i + 2}: text as ${c.t} «${c.v}»`);
    }),
  );
  return issues;
}

// ---------------------------------------------------------------------------
// Дати (Київ)
// ---------------------------------------------------------------------------
const kyiv = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const TODAY = kyiv();
const addDays = (iso, n) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const monthStart = (iso) => `${iso.slice(0, 7)}-01`;
const addMonths = (iso, n) => {
  const [y, m] = iso.slice(0, 7).split("-").map(Number);
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}-01`;
};
const monthEnd = (iso) => addDays(addMonths(iso, 1), -1);
const M0 = monthStart(TODAY);
const M1 = addMonths(M0, -1);
const M2 = addMonths(M0, -2);
const M1_END = monthEnd(M1);
const M2_END = monthEnd(M2);
const mm = (iso) => `${iso.slice(5, 7)}.${iso.slice(0, 4)}`; // «10.2026»
const W_FROM = addDays(TODAY, -364); // усі демо-замовлення (історія ≤ ~120 днів)
const M1_MID = addDays(M1, 14);
const uniq = (s) => `${s}-${Date.now().toString(36)}`;

// ---------------------------------------------------------------------------
// Завантаження (запит із cookie контексту)
// ---------------------------------------------------------------------------
async function fetchExport(ctx, q) {
  const sp = new URLSearchParams(q);
  const r = await ctx.request.get(`${BASE}/demo/finance/export?${sp}`, { maxRedirects: 0 });
  const body = await r.body();
  const file = path.join(DL, `${q.dataset}-${q.format}-${q.from}-${q.to}-${q.currency ?? "rc"}${q.sep ? `-${q.sep}` : ""}.${q.format}`);
  fs.writeFileSync(file, body);
  return { status: r.status(), headers: r.headers(), body, text: q.format === "csv" ? body.toString("utf8") : null, file };
}

// ---------------------------------------------------------------------------
// Незалежний перерахунок P&L із файлів (записи + замовлення + P&L)
// ---------------------------------------------------------------------------
const PNL_LINES = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O", "P", "Q"];
const COLS = ["final", "preliminary", "incomplete", "period"];
const CSV_COL = { final: "final_orders", preliminary: "preliminary_orders", incomplete: "incomplete_orders", period: "period_costs" };
const SETTLED = new Set(["actual", "zero_confirmed", "not_applicable"]);

/**
 * Перераховує з CSV: записи періоду P (сума кожного рядка P&L за стовпцями повноти; стовпець — стан замовлення запису з
 * CSV замовлень), «≈ Прогноз» (прибуток попереднього замовлення з CSV − сума його записів за весь час), валовий
 * прибуток (замовлення з фактичними виручкою й собівартістю + коригування партій без замовлення), покриття.
 * Конвертацію КОЖНОГО запису перевіряє окремо за курсами з файлу.
 */
async function recompute(ctx, { from, to, currency }) {
  const out = { problems: [] };
  const [eP, eW, oW, pnl] = await Promise.all([
    fetchExport(ctx, { dataset: "entries", format: "csv", from, to, currency, sep: "comma" }),
    fetchExport(ctx, { dataset: "entries", format: "csv", from: W_FROM, to: TODAY, currency, sep: "comma" }),
    fetchExport(ctx, { dataset: "orders", format: "csv", from: W_FROM, to: TODAY, currency, sep: "comma" }),
    fetchExport(ctx, { dataset: "pnl", format: "csv", from, to, currency, sep: "comma", granularity: "month" }),
  ]);
  for (const f of [eP, eW, oW, pnl]) if (f.status !== 200) out.problems.push(`${path.basename(f.file)} HTTP ${f.status}`);
  const entries = csvObjects(eP.text ?? "").rows;
  const entriesW = csvObjects(eW.text ?? "").rows;
  const orders = csvObjects(oW.text ?? "").rows;
  const pnlRows = Object.fromEntries(csvObjects(pnl.text ?? "").rows.map((r) => [r.line, r]));
  out.files = { entries: eP.file, entriesWide: eW.file, orders: oW.file, pnl: pnl.file };
  out.counts = { entries: entries.length, entriesWide: entriesW.length, orders: orders.length };

  // 1) Конвертація кожного запису — незалежно, за курсами з файлу (half away from zero).
  let convChecked = 0;
  const convBad = [];
  for (const e of entriesW) {
    if (e.state !== "converted") {
      if (e.converted_amount !== "") convBad.push(`${e.entry_id}: state ${e.state} but converted «${e.converted_amount}»`);
      continue;
    }
    const a = cents(e.amount);
    const expected = e.currency === currency ? a : convertCents(a, e.rate_x, e.rate_reporting);
    if (cents(e.converted_amount) !== expected) convBad.push(`${e.entry_id} ${e.amount} ${e.currency}@${e.rate_x}/${e.rate_reporting} → ${e.converted_amount} (expected ${fmt(expected)})`);
    convChecked++;
  }
  out.conversion = { checked: convChecked, bad: convBad.slice(0, 5), badCount: convBad.length };
  // Записи P ⊆ записи W (той самий журнал).
  const wIds = new Map(entriesW.map((e) => [e.entry_id, e]));
  out.subsetBad = entries.filter((e) => wIds.get(e.entry_id)?.converted_amount !== e.converted_amount).length;

  // 2) Стовпець запису — стан його замовлення (визнане + final/preliminary/incomplete), інакше «Витрати періоду».
  const ord = new Map(orders.map((o) => [o.order_number, o]));
  const colOf = (e) => {
    if (!e.order_number) return "period";
    const o = ord.get(e.order_number);
    if (!o) {
      out.problems.push(`order ${e.order_number} of entry ${e.entry_id} missing in orders CSV`);
      return "period";
    }
    return o.order_state === "recognized" && ["final", "preliminary", "incomplete"].includes(o.profit_state) ? o.profit_state : "period";
  };
  const facts = Object.fromEntries(COLS.map((c) => [c, {}]));
  const addF = (c, k, v) => (facts[c][k] = (facts[c][k] ?? 0n) + v);
  const cov = { orders: new Set(), final: new Set(), preliminary: new Set(), incomplete: new Set(), gp: new Set() };
  let gpValue = 0n;
  let unconverted = 0;
  for (const e of entries) {
    if (e.state !== "converted") {
      unconverted++;
      continue;
    }
    const v = cents(e.converted_amount);
    const c = colOf(e);
    addF(c, e.pnl_line, v);
    if (e.category === "cogs_adjustment" && !e.order_number) addF(c, "batch_cost_adjustments", v);
    if (e.category === "return_handling") addF(c, "return_handling", v);
    if (c !== "period") {
      if (e.affects_profit === "true") {
        cov.orders.add(e.order_number);
        cov[c].add(e.order_number);
      }
      const o = ord.get(e.order_number);
      const gpOk = o && SETTLED.has(o.state_revenue) && (o.state_cogs === "" || SETTLED.has(o.state_cogs));
      if (gpOk) {
        cov.gp.add(e.order_number);
        if (["revenue", "contra_revenue", "cogs"].includes(e.kind)) gpValue += v;
      }
    }
  }
  const v = (c, k) => facts[c][k] ?? 0n;
  const sumLines = (c, lines) => lines.reduce((a, l) => a + v(c, l), 0n);
  const tot = (c) => ({ T: sumLines(c, ["A", "B", "C"]), NR: sumLines(c, ["A", "B", "C", "D", "E"]), GP: sumLines(c, ["A", "B", "C", "D", "E", "F"]), PR: sumLines(c, PNL_LINES) });
  const T = Object.fromEntries(COLS.map((c) => [c, tot(c)]));
  const all = (k) => COLS.reduce((a, c) => a + T[c][k], 0n);

  // 3) «≈ Прогноз»: прибуток попереднього замовлення (CSV) − сума всіх його записів (CSV W), лише визнані в P.
  const sumByOrder = new Map();
  for (const e of entriesW) {
    if (!e.order_number || e.affects_profit !== "true" || e.state !== "converted") continue;
    sumByOrder.set(e.order_number, (sumByOrder.get(e.order_number) ?? 0n) + cents(e.converted_amount));
  }
  let forecastTotal = 0n;
  let finalMismatch = [];
  for (const o of orders) {
    const inP = o.recognized_on >= from && o.recognized_on <= to;
    if (o.order_state === "recognized" && o.profit_state === "final" && o.profit !== "") {
      if (cents(o.profit) !== (sumByOrder.get(o.order_number) ?? 0n)) finalMismatch.push(`${o.order_number}: profit ${o.profit} ≠ Σ entries ${fmt(sumByOrder.get(o.order_number) ?? 0n)}`);
    }
    if (!inP || o.order_state !== "recognized" || o.profit_state !== "preliminary") continue;
    if (o.profit === "") {
      out.problems.push(`preliminary ${o.order_number} has no profit in orders CSV (${o.profit_kind})`);
      continue;
    }
    forecastTotal += cents(o.profit) - (sumByOrder.get(o.order_number) ?? 0n);
  }
  out.finalOrderMismatch = finalMismatch;

  const factValue = T.final.PR + T.period.PR;
  const forecastValue = factValue + T.preliminary.PR + forecastTotal;
  const nOrders = cov.orders.size;
  const r = {
    turnover: all("T"),
    netRevenue: all("NR"),
    refunds: COLS.reduce((a, c) => a + v(c, "D"), 0n),
    grossRow: all("GP"),
    grossTile: gpValue + COLS.reduce((a, c) => a + v(c, "batch_cost_adjustments"), 0n),
    profitFact: nOrders > 0 && cov.final.size === 0 ? null : factValue,
    profitForecast: nOrders > 0 && cov.final.size + cov.preliminary.size === 0 ? null : forecastValue,
    forecastTotal,
    coverage: { orders: nOrders, final: cov.final.size, preliminary: cov.preliminary.size, incomplete: cov.incomplete.size, gp: cov.gp.size },
    unconverted,
  };
  out.result = r;

  // 4) Порівняння з CSV P&L: кожен рядок за стовпцями + підсумки.
  const lineMismatch = [];
  const cmp = (line, col, expected) => {
    const row = pnlRows[line];
    if (!row) return lineMismatch.push(`${line}: row missing`);
    const got = row[col] === "" ? null : cents(row[col]);
    if (got !== expected) lineMismatch.push(`${line}.${col}: file ${fmt(got)} ≠ recomputed ${fmt(expected)}`);
  };
  const memo = Object.keys(pnlRows).filter((k) => k.startsWith("memo_"));
  for (const line of [...PNL_LINES, ...memo, "batch_cost_adjustments", "return_handling"]) {
    for (const c of COLS) cmp(line, CSV_COL[c], v(c, line));
    cmp(line, "total", COLS.reduce((a, c) => a + v(c, line), 0n));
  }
  for (const [line, key] of [["T", "T"], ["NR", "NR"], ["GP", "GP"]]) {
    for (const c of COLS) cmp(line, CSV_COL[c], T[c][key]);
    cmp(line, "total", all(key));
  }
  cmp("PR", "final_orders", T.final.PR);
  cmp("PR", "preliminary_orders", T.preliminary.PR + forecastTotal);
  cmp("PR", "period_costs", T.period.PR);
  cmp("PR", "incomplete_orders", null); // «—»: не входить у прибуток
  cmp("PR", "total", null);
  cmp("PR", "actual", r.profitFact);
  cmp("PR", "forecast", r.profitForecast);
  cmp("profit_from_orders", "total", T.final.PR + T.preliminary.PR + T.incomplete.PR);
  cmp("period_items", "total", T.period.PR);
  const fcFile = PNL_LINES.reduce((a, l) => a + (pnlRows[l]?.forecast ? cents(pnlRows[l].forecast) : 0n), 0n);
  if (fcFile !== forecastTotal) lineMismatch.push(`Σ forecast column ${fmt(fcFile)} ≠ recomputed ${fmt(forecastTotal)}`);
  // Відсутнє ніколи не 0.00: прибуток «—» лишається порожнім.
  out.lineMismatch = lineMismatch;
  out.pnlRows = pnlRows;
  out.facts = facts;
  out.T = T;
  return out;
}

/** Значення плитки: факт і прогноз (соті) + текст покриття. */
async function tile(page, id) {
  const root = page.locator(`[data-kpi="${id}"]`).first();
  if ((await root.count()) === 0) return null;
  const value = norm(await root.locator(".ot-kpi__value").first().innerText().catch(() => ""));
  const fc = root.locator(".ot-kpi__value--forecast");
  const forecast = (await fc.count()) ? norm(await fc.first().innerText()) : null;
  const coverage = norm(await root.locator(".ot-kpi__coverage, p.ot-text--caption").first().innerText().catch(() => ""));
  const marker = await root.evaluate((el) => (el.closest(".ot-kpi")?.className.match(/ot-kpi--([a-z_]+)/) ?? [])[1] ?? null);
  return { value, forecast, coverage, marker, cents: moneyText(value), forecastCents: forecast === null ? undefined : moneyText(forecast) };
}

/** Назва плитки (заголовок картки). */
async function tileTitle(page, id) {
  return norm(await page.locator(`[data-kpi="${id}"]`).first().evaluate((el) => el.closest(".ot-kpi")?.querySelector(".ot-card__title")?.textContent ?? "").catch(() => ""));
}

/** Таблиця P&L сторінки: рядок → [остаточні, попередні, неповні, період, разом] (текст). */
async function pnlTableCells(page) {
  return page.evaluate(() => {
    const t = document.querySelector('[data-testid="pnl-table"]');
    if (!t) return null;
    const out = {};
    for (const tr of t.querySelectorAll("tbody tr[data-line]")) {
      out[tr.getAttribute("data-line")] = [...tr.children].slice(1).map((td) => (td.textContent ?? "").replace(/\s+/g, " ").trim());
    }
    return out;
  });
}

function compareRecomputeWithPage(ck, label, rc, tiles) {
  const r = rc.result;
  if (tiles.turnover) ck(tiles.turnover.cents === r.turnover, `${label}: «Оборот» tile ${fmt(tiles.turnover.cents)} = recomputed ${fmt(r.turnover)}`);
  if (tiles.refunds) ck(tiles.refunds.cents === r.refunds, `${label}: «Повернення коштів» tile ${fmt(tiles.refunds.cents)} = recomputed D ${fmt(r.refunds)}`);
  if (tiles.gross) ck(tiles.gross.cents === r.grossTile, `${label}: «Валовий прибуток» tile ${fmt(tiles.gross.cents)} = recomputed ${fmt(r.grossTile)} (orders with actual revenue + COGS, plus batch adjustments)`);
  if (tiles.netRevenue) ck(tiles.netRevenue.cents === r.netRevenue, `${label}: «Чиста виручка» tile ${fmt(tiles.netRevenue.cents)} = recomputed ${fmt(r.netRevenue)}`);
  if (tiles.profit) {
    ck(tiles.profit.cents === r.profitFact, `${label}: profit «Факт» ${tiles.profit.value} = recomputed ${fmt(r.profitFact)}`);
    if (tiles.profit.forecastCents !== undefined) ck(tiles.profit.forecastCents === r.profitForecast, `${label}: profit «≈ Прогноз» ${tiles.profit.forecast} = recomputed ${fmt(r.profitForecast)}`);
    if (r.profitFact === null) ck(/—/.test(tiles.profit.value), `${label}: profit fact unknown shown as «—», not 0 (${tiles.profit.value})`);
  }
}

// ---------------------------------------------------------------------------
// Сценарій
// ---------------------------------------------------------------------------
const browser = await chromium.launch();
const state = {}; // ідентифікатори, знайдені під час проходу
const orderHref = (n) => state.orders?.[n] ?? null;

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

/** Посилання на картку замовлення за номером (пошук «Фінанси → Замовлення»). */
async function findOrder(page, number) {
  if (state.orders?.[number]) return state.orders[number];
  await go(page, `/demo/finance/orders?period=custom&from=${W_FROM}&to=${TODAY}&q=${encodeURIComponent(number)}`);
  const href = await page.locator(`main a[href*="/demo/orders/"]`).first().getAttribute("href").catch(() => null);
  state.orders = { ...(state.orders ?? {}), [number]: href };
  return href;
}

/** Текст блоку «Фінанси замовлення» (розгорнутого). */
async function financeCardText(page) {
  const card = page.locator(".ot-order-finance").first();
  if ((await card.count()) === 0) return null;
  if (!(await card.evaluate((d) => d.open ?? true))) await card.locator("summary").first().click();
  return norm(await card.innerText());
}

/** Створити витрату через форму сторінки «Витрати». */
async function createExpense(page, { category = "advertising", amount, date, description, dateMode = "single", currencyOther = "" }) {
  await go(page, `/demo/finance/expenses?month=${monthStart(date)}`);
  const form = page.locator("form:has(input[name=intent][value=create])").first();
  if (!(await form.locator("select[name=category]").isVisible().catch(() => false))) {
    await page.getByText(/Відкрити форму|Open the form/).first().click().catch(() => {});
  }
  await form.locator("select[name=category]").selectOption(category);
  await form.locator("input[name=amount]").fill(amount);
  await form.locator("select[name=currency]").selectOption("UAH").catch(() => {});
  // Інша валюта (код ISO) — має перевагу над списком (сервер: currencyOther || currency).
  if (currencyOther) await form.locator("input[name=currencyOther]").fill(currencyOther);
  await form.locator("select[name=dateMode]").selectOption(dateMode).catch(() => {});
  await form.locator("input[name=expenseDate]").fill(date);
  await form.locator("textarea[name=description], input[name=description]").first().fill(description);
  return submitPost(page, form.locator("button[type=submit]").last());
}

async function dashboardProfit(page, from, to) {
  await go(page, `/demo/finance?period=custom&from=${from}&to=${to}&currency=UAH&compare=none`);
  return tile(page, "profit");
}

try {
  // ======================= ВЛАСНИК, ПК 1280 =======================
  const D = { role: "owner", viewport: "1280x900" };
  const { ctx: ownerCtx, page: p } = await rolePage("owner");

  await step("reset demo data (fresh finance seed: closed M2, sample, snapshots)", D, p, async (ck) => {
    const r = await ownerCtx.request.post(`${BASE}/demo/settings`, { form: { intent: "resetDemo" }, headers: { Origin: ORIGIN }, timeout: 180_000 });
    ck(r.ok(), `reset accepted (${r.status()})`);
    const res = await go(p, "/demo/finance");
    ck(res?.status() === 200, `finance page 200 after reset (${res?.status()})`);
    ck((await p.locator(".ot-banner", { hasText: "Демо: усі фінансові дані вигадані." }).count()) === 1, "exactly one demo banner on the finance page");
  });

  if (part("owner")) {
    await step("home: finance widget (turnover, profit fact / ≈ forecast, link to finance)", D, p, async (ck) => {
      await visit(p, "/demo", ck, { name: "home" });
      const w = p.locator('[data-testid="home-finance"]');
      ck(await w.isVisible(), "widget home-finance visible");
      const t = await tile(p, "home-turnover");
      const pr = await tile(p, "home-profit");
      ck(t && t.cents !== null, `home-turnover has an amount (${t?.value})`);
      ck(pr && (pr.cents !== null || /—/.test(pr.value)), `home-profit fact shown (${pr?.value})`);
      ck(pr && pr.forecast !== null, `home-profit has «≈ Прогноз» row (${pr?.forecast})`);
      ck((await w.locator('a[href="/demo/finance"]').count()) > 0, "widget links to /demo/finance");
    });

    await step("finance dashboard: KPI tiles, secondary tiles, P&L, attention, markers", D, p, async (ck) => {
      await visit(p, "/demo/finance", ck, { name: "finance" });
      for (const id of ["dashboard-kpis", "dashboard-kpis-secondary", "dashboard-pnl", "dashboard-attention"]) ck(await p.locator(`[data-testid="${id}"]`).first().isVisible(), `${id} visible`);
      for (const id of ["turnover", "refunds", "gross", "profit"]) {
        const t = await tile(p, id);
        ck(t && t.marker, `tile ${id} has a state marker (${t?.marker})`);
      }
      for (const id of ["order-margin", "average-check", "average-profit", "paid-not-shipped"]) ck((await p.locator(`[data-kpi="${id}"]`).count()) === 1, `secondary tile ${id}`);
      ck((await p.locator('[data-testid="dashboard-attention"] li').count()) > 0, "«Потребує уваги» lists items");
      const tops = await p.locator('[data-testid="dashboard-kpis"] .ot-kpi').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
      ck(tops.length === 4 && tops.every((t) => t === tops[0]), `desktop 1280: the 4 main tiles in one row (tops ${tops.join(",")})`);
      const title = await tileTitle(p, "profit");
      ck(title === "Прибуток після врахованих витрат", `open month: profit tile is «Прибуток після врахованих витрат», not «Чистий прибуток» («${title}»)`);
      // S5, R9-37: «Структура витрат» — витрата з фактом 0,00, коли є лише ≈ прогноз або «Немає даних» (доставка без рахунку
      // перевізника в M1 — до імпорту рахунку нижче), — «—» з поясненням і значком, НІКОЛИ «0,00 грн 0,0 %».
      await go(p, "/demo/finance?period=lastMonth&currency=UAH&compare=none");
      const bd = await p.locator(".ot-breakdown__row").evaluateAll((els) => els.map((e) => ({ key: e.getAttribute("data-key"), value: e.getAttribute("data-value"), text: (e.textContent ?? "").replace(/\s+/g, " ").trim() })));
      const zero = bd.filter((r) => r.value === "0.00" || /(^|\s)0,00 грн/.test(r.text));
      ck(bd.length > 3 && zero.length === 0, `breakdown ${mm(M1)}: no cost row shows a 0,00 fact (${bd.length} rows${zero.length ? `; zero: ${zero.map((r) => r.text).join(" | ")}` : ""})`);
      const noFact = bd.filter((r) => r.value === "");
      const badNoFact = noFact.filter((r) => !(/ — немає факту \(/.test(r.text) && /Немає даних/.test(r.text) && !/\d,\d{2}/.test(r.text)));
      ck(badNoFact.length === 0, `breakdown: every «—» row says «немає факту (N …)» with the «Немає даних» badge and no amount (${badNoFact.map((r) => r.text).join(" | ") || `${noFact.length} ok`})`);
      const ship = bd.find((r) => r.key === "shipping");
      const shipFc = bd.find((r) => r.key === "shipping-forecast");
      const nShip = Number(ship?.text.match(/немає факту \((\d+) замовл\S* без рахунку перевізника\)/)?.[1] ?? NaN);
      const nFc = Number(shipFc?.text.match(/прогноз для (\d+) замовл\S*, не у факті/)?.[1] ?? NaN);
      ck(ship?.value === "" && nShip >= 1, `shipping ${mm(M1)} without carrier invoices: «${ship?.text}» (data-value «${ship?.value}»)`);
      ck(shipFc && cents(shipFc.value) > 0n && nFc >= 1 && nFc <= nShip && /≈ \d[\d ]*,\d{2} грн/.test(shipFc.text), `separate «≈ Доставка (прогноз для N замовлень, не у факті)» row: «${shipFc?.text}»`);
      state.m1ShippingForecast = shipFc ? cents(shipFc.value) : null;
    });

    await step("finance dashboard: period switch (day / week / month / custom) and currency switch", D, p, async (ck) => {
      await go(p, "/demo/finance");
      const form = p.locator("form:has(select[name=period])").first();
      for (const [preset, label] of [["today", "day"], ["last7", "7 days"], ["thisMonth", "month"], ["lastMonth", "last month"]]) {
        await form.locator("select[name=period]").selectOption(preset);
        await submitGet(p, form.locator("button[type=submit]").first());
        ck(new URL(p.url()).searchParams.get("period") === preset, `period ${label}: URL period=${preset} (${new URL(p.url()).search})`);
        ck(await p.locator('[data-testid="dashboard-kpis"]').isVisible(), `period ${label}: tiles rendered`);
      }
      ck((await mainText(p)).includes(`01–${M1_END.slice(8, 10)}.${M1.slice(5, 7)}.${M1.slice(0, 4)}`), `last month label 01–${M1_END.slice(8)}.${mm(M1)}`);
      // Відрізок «Тиждень» для місяця.
      await form.locator("select[name=granularity]").selectOption("week").catch(() => {});
      await submitGet(p, form.locator("button[type=submit]").first());
      ck(new URL(p.url()).searchParams.get("granularity") === "week", `granularity week applied (${new URL(p.url()).search})`);
      // Довільний період.
      await form.locator("select[name=period]").selectOption("custom");
      await form.locator("input[name=from]").fill(M2);
      await form.locator("input[name=to]").fill(M2_END);
      await submitGet(p, form.locator("button[type=submit]").first());
      const sp = new URL(p.url()).searchParams;
      ck(sp.get("period") === "custom" && sp.get("from") === M2 && sp.get("to") === M2_END, `custom period applied (${new URL(p.url()).search})`);
      const txt = await mainText(p);
      ck((await tileTitle(p, "profit")) === "Чистий прибуток", `closed month M2: profit tile «Чистий прибуток» («${await tileTitle(p, "profit")}»)`);
      ck(/Закриті місяці показано з остаточних знімків/.test(txt), "M2 read from final snapshots");
      // Валюта показу.
      const turnoverUah = await tile(p, "turnover");
      const profitM2 = await tile(p, "profit");
      state.m2Dashboard = { turnover: turnoverUah?.cents ?? null, profit: profitM2?.cents ?? null };
      await p.locator('main a[href*="currency=EUR"]').first().click();
      await p.waitForURL(/currency=EUR/, { timeout: ACTION_TIMEOUT }).catch(() => {});
      await settle(p);
      const turnoverEur = await tile(p, "turnover");
      ck(/currency=EUR/.test(p.url()), "currency switch → ?currency=EUR");
      ck(turnoverEur && /EUR|€/.test(turnoverEur.value) && turnoverEur.cents !== turnoverUah?.cents, `turnover shown in EUR (${turnoverEur?.value} vs ${turnoverUah?.value})`);
      await pageBasics(p, ck, "finance (EUR, M2)");
      // S5, R9-36: P&L закритого M2 — «Разом» рядка «Чистий прибуток» = саме значення (не «—»), те саме, що плитка панелі.
      await go(p, `/demo/finance/pnl?period=custom&from=${M2}&to=${M2_END}&currency=UAH&compare=none`);
      const prRow = p.locator('[data-testid="pnl-table"] tr[data-line="PR"]');
      const prLabel = norm(await prRow.locator("th, td").first().innerText().catch(() => ""));
      const prTotalM2 = norm(await prRow.locator('td[data-col="total"]').innerText().catch(() => ""));
      ck(/Чистий прибуток/.test(prLabel), `closed M2 P&L: profit row «${prLabel}»`);
      ck(!/^—|Факт/.test(prTotalM2) && profitM2?.cents !== null && moneyText(prTotalM2) === profitM2?.cents, `closed M2: «Чистий прибуток» «Разом» «${prTotalM2}» = dashboard tile ${profitM2?.value}`);
    });

    // --------- Незалежний перерахунок (до змін сценарію) ---------
    await step(`independent recomputation from downloaded CSV: M1 ${mm(M1)} UAH vs tiles, P&L table, report`, D, p, async (ck) => {
      const rc = await recompute(ownerCtx, { from: M1, to: M1_END, currency: "UAH" });
      recomputations.push({ when: "before changes", from: M1, to: M1_END, currency: "UAH", result: Object.fromEntries(Object.entries(rc.result).map(([k, v]) => [k, typeof v === "bigint" ? fmt(v) : v])), problems: rc.problems });
      ck(rc.problems.length === 0, `files downloaded and consistent (${rc.problems.slice(0, 3).join(" | ") || "ok"})`);
      ck(rc.counts.entries > 50 && rc.counts.orders > 10, `non-trivial data: ${rc.counts.entries} entries in M1, ${rc.counts.orders} orders`);
      ck(rc.conversion.badCount === 0 && rc.conversion.checked > 100, `every entry's conversion recomputed from file rates (${rc.conversion.checked} checked, ${rc.conversion.badCount} wrong: ${rc.conversion.bad.join(" | ")})`);
      ck(rc.subsetBad === 0, "entries of M1 equal the same entries in the wide file");
      ck(rc.finalOrderMismatch.length === 0, `final orders: profit in orders CSV = Σ of their entries (${rc.finalOrderMismatch.slice(0, 3).join(" | ") || "ok"})`);
      ck(rc.lineMismatch.length === 0, `every P&L line × column of the P&L CSV equals the recomputation (${rc.lineMismatch.slice(0, 6).join(" | ") || "all equal"})`);
      ck(rc.result.unconverted === 0, `no unconverted entries in M1 (${rc.result.unconverted})`);
      // Панель за той самий період.
      await go(p, `/demo/finance?period=custom&from=${M1}&to=${M1_END}&currency=UAH&compare=none`);
      const tiles = { turnover: await tile(p, "turnover"), refunds: await tile(p, "refunds"), gross: await tile(p, "gross"), profit: await tile(p, "profit") };
      compareRecomputeWithPage(ck, "dashboard", rc, tiles);
      const c = rc.result.coverage;
      const covText = tiles.profit?.coverage ?? "";
      const covM = covText.match(/(\d+)\D+?(\d+)\D+?(\d+)/);
      ck(covM && Number(covM[1]) === c.final && Number(covM[2]) === c.final + c.preliminary && Number(covM[3]) === c.orders, `profit coverage «${covText}» = ${c.final} (fact) / ${c.final + c.preliminary} (forecast) of ${c.orders}`);
      const gCov = (tiles.gross?.coverage ?? "").match(/(\d+)\D+(\d+)/);
      ck(gCov && Number(gCov[1]) === c.gp && Number(gCov[2]) === c.orders, `gross coverage «${tiles.gross?.coverage}» = ${c.gp} of ${c.orders}`);
      // S5, R9-34: стислий P&L панелі — рядок звіту GP = NR + F (усі стовпці), не показник плитки «за N з M».
      const pnlLi = async (line) => moneyText(norm(await p.locator(`[data-testid="dashboard-pnl"] li[data-line="${line}"] .ot-fa-pnl-list__value`).first().textContent().catch(() => "")));
      const [liNR, liF, liGP] = [await pnlLi("NR"), await pnlLi("F"), await pnlLi("GP")];
      ck(liGP === rc.result.grossRow && liNR === rc.result.netRevenue && liGP === liNR + liF, `compact P&L «Валовий прибуток» ${fmt(liGP)} = recomputed GP ${fmt(rc.result.grossRow)} = NR ${fmt(liNR)} + F ${fmt(liF)}`);
      ck(rc.result.grossRow !== rc.result.grossTile && tiles.gross?.cents === rc.result.grossTile, `compact P&L GP differs from the tile (${fmt(rc.result.grossTile)} «за ${c.gp} з ${c.orders}») — two bases, two places`);
      // S5, R9-37: «≈ Доставка» панелі = прогноз рядка G у P&L CSV (той самий період).
      const gFc = rc.pnlRows.G?.forecast ? cents(rc.pnlRows.G.forecast) : null;
      ck(state.m1ShippingForecast !== undefined && gFc !== null && state.m1ShippingForecast === -gFc, `breakdown «≈ Доставка» ${fmt(state.m1ShippingForecast)} = −(P&L CSV line G forecast ${fmt(gFc)})`);
      // S5, R9-38: стовпець state P&L CSV — з повноти (прогноз ≠ 0 або суми замовлень, коли є попередні / неповні → partial).
      const nonFinal = c.preliminary + c.incomplete > 0;
      const stateBad = PNL_LINES.filter((l) => {
        const row = rc.pnlRows[l];
        if (!row) return true;
        const nz = (x) => x !== "" && cents(x) !== 0n;
        const expected = nz(row.forecast) || (nonFinal && [row.final_orders, row.preliminary_orders, row.incomplete_orders].some(nz)) ? "partial" : "actual";
        return row.state !== expected;
      }).map((l) => `${l}:${rc.pnlRows[l]?.state}`);
      const withFc = PNL_LINES.filter((l) => rc.pnlRows[l]?.forecast && cents(rc.pnlRows[l].forecast) !== 0n);
      ck(stateBad.length === 0 && withFc.length > 0 && withFc.every((l) => rc.pnlRows[l].state === "partial"), `P&L CSV «state» recomputed from completeness for lines A–Q; lines with ≈ forecast (${withFc.join(",")}) are «partial», never «actual» (${stateBad.join(" ") || "all equal"})`);
      ck(rc.pnlRows.PR?.state === (nonFinal ? "partial" : "actual"), `P&L CSV PR state «${rc.pnlRows.PR?.state}»`);
      // S5, R9-33/R9-34: вкладка «Порівняння» за той самий період — база «Попередній період» ≠ період; оборот, чиста виручка й
      // валовий прибуток (рядок P&L GP) = перерахунок; Δ = період − база.
      await go(p, `/demo/analytics?tab=compare&period=custom&from=${M1}&to=${M1_END}&currency=UAH`);
      ck((await p.locator('select[name="compare"]').inputValue().catch(() => null)) === "previous", "compare tab: «Порівняти з» select defaults to «Попередній період»");
      const cap = await compareCaption(p);
      ck(cap && cap.current !== cap.base, `compare tab: base ≠ period («${cap?.text}»)`);
      const cr = await compareRows(p);
      const cmpBad = [];
      for (const [label, expected] of [
        ["Оборот", rc.result.turnover],
        ["Чиста виручка", rc.result.netRevenue],
        ["Валовий прибуток", rc.result.grossRow],
        ["Прибуток (факт)", rc.result.profitFact],
        ["Прибуток (≈ прогноз)", rc.result.profitForecast],
      ]) {
        const row = cr[label];
        if (!row) {
          cmpBad.push(`${label}: no row`);
          continue;
        }
        const [a, b, d] = row.slice(0, 3).map(moneyText);
        if (a !== expected) cmpBad.push(`${label} period «${row[0]}» ≠ ${fmt(expected)}`);
        if (a === null || b === null || d === null || d !== a - b) cmpBad.push(`${label}: Δ «${row[2]}» ≠ «${row[0]}» − «${row[1]}»`);
      }
      // «Собівартість продажів» поруч: GP = NR + F і в цій таблиці.
      const [nrV, cgV, gpV] = ["Чиста виручка", "Собівартість продажів", "Валовий прибуток"].map((k) => moneyText(cr[k]?.[0]));
      if (nrV === null || cgV === null || gpV === null || gpV !== nrV + cgV) cmpBad.push(`GP «${cr["Валовий прибуток"]?.[0]}» ≠ NR «${cr["Чиста виручка"]?.[0]}» + «Собівартість продажів» «${cr["Собівартість продажів"]?.[0]}»`);
      ck(Object.keys(cr).length >= 8 && cmpBad.length === 0, `compare table (${Object.keys(cr).length} rows) = recomputation, Δ = period − base (${cmpBad.join(" | ") || "ok"})`);
      await go(p, `/demo/analytics?tab=compare&period=custom&from=${M1}&to=${M1_END}&compare=none&currency=UAH`);
      ck(await p.locator('[data-testid="analytics-compare-no-base"]').isVisible(), "compare=none → «Немає періоду порівняння» (never a period compared with itself)");
      ck((await p.locator('[data-testid="analytics-tab-compare"] table').count()) === 0 && (await compareCaption(p)) === null, "compare=none: no table, no «· порівняння» caption");
      // Таблиця P&L сторінки.
      await go(p, `/demo/finance/pnl?period=custom&from=${M1}&to=${M1_END}&currency=UAH&compare=none`);
      const cells = await pnlTableCells(p);
      ck(cells !== null, "P&L table present");
      const mism = [];
      for (const line of [...PNL_LINES, "T", "NR", "GP"]) {
        const row = cells?.[line];
        if (!row) {
          mism.push(`${line}: no row`);
          continue;
        }
        const exp = line === "T" || line === "NR" || line === "GP" ? COLS.map((cc) => rc.T[cc][line]) : COLS.map((cc) => rc.facts[cc][line] ?? 0n);
        const total = exp.reduce((a, b) => a + b, 0n);
        const fcLine = rc.pnlRows[line]?.forecast ? cents(rc.pnlRows[line].forecast) : 0n;
        exp.forEach((e, i) => {
          const txt = row[i];
          const expected = i === 1 && txt.startsWith("≈") ? e + fcLine : e;
          if (moneyText(txt) !== expected) mism.push(`${line}[${COLS[i]}] page «${txt}» ≠ ${fmt(expected)}`);
        });
        if (moneyText(row[4]) !== total) mism.push(`${line}[total] page «${row[4]}» ≠ ${fmt(total)}`);
      }
      const pr = cells?.PR ?? [];
      if (moneyText(pr[0]) !== rc.T.final.PR) mism.push(`PR[final] «${pr[0]}»`);
      if (moneyText(pr[1]) !== rc.T.preliminary.PR + rc.result.forecastTotal) mism.push(`PR[preliminary] «${pr[1]}»`);
      if (!/^—/.test(pr[2] ?? "")) mism.push(`PR[incomplete] «${pr[2]}» (expected —)`);
      if (moneyText(pr[3]) !== rc.T.period.PR) mism.push(`PR[period] «${pr[3]}»`);
      ck(mism.length === 0, `P&L page table = recomputation for every line and column (${mism.slice(0, 6).join(" | ") || "all equal"})`);
      // S5, R9-36: «Разом» рядка прибутку відкритого місяця — «Факт X / ≈ Y», ніколи голе «—».
      const prTotal = norm(pr[4] ?? "");
      const prNums = [...prTotal.matchAll(/-?\d[\d ]*,\d{2}/g)].map((m) => moneyText(m[0]));
      ck(/^Факт -?\d/.test(prTotal) && /\/ ≈ /.test(prTotal) && prNums[0] === rc.result.profitFact && prNums[1] === rc.result.profitForecast, `open month: PR «Разом» «${prTotal}» = «Факт ${fmt(rc.result.profitFact)} / ≈ ${fmt(rc.result.profitForecast)}»`);
      const summary = norm(await p.locator('[data-testid="pnl-profit-summary"]').innerText().catch(() => ""));
      const nums = [...summary.matchAll(/-?\d[\d ]*,\d{2}/g)].map((m) => moneyText(m[0]));
      ck(nums[0] === rc.result.profitFact && nums[1] === rc.result.profitForecast, `P&L summary «${summary.slice(0, 120)}» = fact ${fmt(rc.result.profitFact)} / ≈ ${fmt(rc.result.profitForecast)}`);
      // Звіт місяця (вкладка «Звіт»).
      await go(p, `/demo/finance/reports?kind=month&date=${M1_MID}&currency=UAH`);
      const rt = { turnover: await tile(p, "report-turnover"), netRevenue: await tile(p, "report-net-revenue"), profit: await tile(p, "report-profit") };
      compareRecomputeWithPage(ck, "report", rc, rt);
      state.rcBefore = rc.result;
    });

    await step(`independent recomputation in EUR: M1 ${mm(M1)} (per-entry conversion from file rates)`, D, p, async (ck) => {
      const rc = await recompute(ownerCtx, { from: M1, to: M1_END, currency: "EUR" });
      recomputations.push({ when: "before changes", from: M1, to: M1_END, currency: "EUR", result: Object.fromEntries(Object.entries(rc.result).map(([k, v]) => [k, typeof v === "bigint" ? fmt(v) : v])), problems: rc.problems });
      ck(rc.conversion.badCount === 0 && rc.conversion.checked > 100, `EUR conversion recomputed (${rc.conversion.checked} checked, ${rc.conversion.badCount} wrong: ${rc.conversion.bad.join(" | ")})`);
      ck(rc.lineMismatch.length === 0, `EUR P&L CSV = recomputation (${rc.lineMismatch.slice(0, 6).join(" | ") || "all equal"})`);
      ck(rc.finalOrderMismatch.length === 0, `EUR final orders profit = Σ entries (${rc.finalOrderMismatch.slice(0, 3).join(" | ") || "ok"})`);
      await go(p, `/demo/finance?period=custom&from=${M1}&to=${M1_END}&currency=EUR&compare=none`);
      compareRecomputeWithPage(ck, "dashboard EUR", rc, { turnover: await tile(p, "turnover"), refunds: await tile(p, "refunds"), gross: await tile(p, "gross"), profit: await tile(p, "profit") });
    });

    await step("P&L page: table on desktop, expand a line to journal entries", D, p, async (ck) => {
      await visit(p, `/demo/finance/pnl?period=custom&from=${M1}&to=${M1_END}`, ck, { name: "pnl" });
      ck(await p.locator('[data-testid="pnl-table"]').isVisible(), "pnl-table visible on desktop");
      ck(!(await p.locator('[data-testid="pnl-list"]').isVisible()), "pnl-list hidden on desktop");
      const link = p.locator('[data-testid="pnl-table"] tr[data-line="M"] a').first();
      ck((await link.count()) === 1, "line «Реклама» (M) is a link");
      await clickNav(p, link, /line=M/, "section#entries tbody tr");
      const sec = p.locator("section#entries");
      ck(await sec.isVisible(), "section#entries shows the line's entries");
      const rows = await sec.locator("tbody tr").count();
      const entries = csvObjects(fs.readFileSync(path.join(DL, `entries-csv-${M1}-${M1_END}-UAH-comma.csv`), "utf8")).rows.filter((e) => e.pnl_line === "M");
      ck(rows === Math.min(entries.length, 200) && rows > 0, `entries of line M: ${rows} rows = ${entries.length} in the entries CSV`);
      await pageBasics(p, ck, "pnl line M");
    });

  }

  // S5c / S5d (запит K3 3): маркер «немає факту» P&L, варіанти «Порівняти з» вкладки «Порівняння», кома в сумах
  // налаштувань. Тут — до імпорту рахунків нижче: доставка M1 лише з прогнозом (див. крок панелі «Структура витрат»).
  if (part("owner") || part("s5d")) {
    await step("S5d: P&L forecast-only shipping «Разом» 0,00 + «немає факту»; compare tab without «Без порівняння»; settings amounts uk 0,00 / en 0.00", D, p, async (ck) => {
      await visit(p, "/demo/finance/pnl?period=lastMonth&currency=UAH", ck, { name: "pnl lastMonth" });
      const g = p.locator('[data-testid="pnl-table"] tr[data-line="G"] td[data-col="total"]');
      const gText = norm(await g.innerText().catch(() => ""));
      const marker = g.locator("[data-nofact]");
      const mText = norm(await marker.innerText().catch(() => ""));
      ck(moneyText(gText) === 0n && (await marker.count()) === 1, `P&L ${mm(M1)}: forecast-only shipping (G) «Разом» 0,00 with one [data-nofact] marker («${gText}»)`);
      // Без лічильників повноти — «немає факту (лише прогноз або немає даних)»; з ними (S5d, L1) — «… (N замовлень без
      // рахунку перевізника)»: приймаємо обидва.
      ck(/Немає даних/.test(mText) && /немає факту \((лише прогноз або немає даних|\d+ замовл\S* без рахунку перевізника)\)/.test(mText), `G marker: «Немає даних» + «немає факту (…)», with or without N («${mText}»)`);
      // Маркер — лише біля «Разом» 0,00 (рядок із фактом ≠ 0 його не має).
      const marked = await p.locator('[data-testid="pnl-table"] tr[data-line]').evaluateAll((trs) =>
        trs.filter((tr) => tr.querySelector('td[data-col="total"] [data-nofact]')).map((tr) => ({ line: tr.getAttribute("data-line"), total: (tr.querySelector('td[data-col="total"]')?.textContent ?? "").replace(/\s+/g, " ").trim() })),
      );
      const wrong = marked.filter((r) => moneyText(r.total) !== 0n);
      ck(marked.length >= 1 && wrong.length === 0, `every marked line has «Разом» 0,00 (${marked.map((r) => r.line).join(", ")}${wrong.length ? `; wrong: ${wrong.map((r) => `${r.line} «${r.total}»`).join(" | ")}` : ""})`);
      // Вкладка «Порівняння»: «Порівняти з» без «Без порівняння» (S5c, K3 1).
      await visit(p, "/demo/analytics?tab=compare&period=last30", ck, { name: "analytics compare" });
      const opts = await p.locator('select[name="compare"] option').evaluateAll((os) => os.map((o) => o.value));
      ck(opts.length >= 2 && !opts.includes("none") && opts.includes("previous") && opts.includes("lastYear"), `compare tab: «Порівняти з» = ${opts.join(", ")} (no option value="none")`);
      // Суми налаштувань — десятковий роздільник мови (S5c, K3 2): uk — кома, en — крапка.
      const amounts = async (pg) =>
        pg.locator('[data-testid="finance-settings-form"] input[name="shippingVariance.minAmount"], [data-testid="finance-settings-form"] input[name="shippingVariance.lossMinAmount"], [data-testid="finance-settings-form"] input[name^="byCountry."][name$=".amount"]').evaluateAll((els) => els.map((e) => e.value));
      await visit(p, "/demo/finance/settings", ck, { name: "finance settings (uk)" });
      const uk = await amounts(p);
      ck(uk.length >= 2 && uk.some((v) => /^\d+,\d{2}$/.test(v)) && uk.every((v) => v === "" || /^\d+(,\d+)?$/.test(v)), `settings uk: amounts with a decimal comma (${uk.join(" | ")})`);
      const { ctx: enCtx, page: e } = await rolePage("owner", { width: 1280, height: 900 }, "en");
      try {
        await visit(e, "/demo/finance/settings", ck, { name: "finance settings (en)" });
        const en = await amounts(e);
        ck(en.length === uk.length && en.some((v) => /^\d+\.\d{2}$/.test(v)) && en.every((v) => v === "" || /^\d+(\.\d+)?$/.test(v)), `settings en: the same amounts with a decimal dot (${en.join(" | ")})`);
      } finally {
        await enCtx.close();
      }
    });
  }

  if (part("owner")) {
    await step("analytics: every tab renders (owner)", D, p, async (ck) => {
      for (const tab of ["profit", "products", "countries", "sales", "returns", "delivery", "forecast", "compare"]) {
        await visit(p, `/demo/analytics?tab=${tab}&period=lastMonth`, ck, { name: `analytics ${tab}` });
        ck(await p.locator(`[data-testid="analytics-tab-${tab}"]`).isVisible(), `analytics-tab-${tab} visible`);
      }
      // S5, R9-33: шаблон має власні діапазони (панелі періоду немає); «Свій період» повертає панель із «Порівняти з».
      await go(p, "/demo/analytics?tab=compare&template=monthVsPrevious&currency=UAH");
      const tcap = await compareCaption(p);
      ck(tcap && tcap.current !== tcap.base && (await p.locator("select[name=period]").count()) === 0, `template «Цей місяць vs минулий»: own ranges («${tcap?.text}»), no period bar`);
      await clickNav(p, p.locator('[data-testid="analytics-tab-compare"] a', { hasText: "Свій період" }).first(), /compare=previous/, 'select[name="compare"]');
      const ccap = await compareCaption(p);
      ck((await p.locator('select[name="compare"]').count()) === 1 && ccap && ccap.current !== ccap.base, `«Свій період» → period bar with «Порівняти з», base ≠ period («${ccap?.text}»)`);
      await go(p, "/demo/analytics?tab=profit");
      const tabLink = p.locator('main a[href*="tab=products"]').first();
      if (await tabLink.count()) {
        await clickNav(p, tabLink, /tab=products/, '[data-testid="analytics-tab-products"]');
        ck(await p.locator('[data-testid="analytics-tab-products"]').isVisible(), "tab navigation by click works");
      } else ck(false, "tab links present");
    });

    await step("finance orders list + order finance card states (actual / ≈ forecast / incomplete / test) — missing never 0", D, p, async (ck) => {
      await visit(p, `/demo/finance/orders?period=custom&from=${W_FROM}&to=${TODAY}`, ck, { name: "finance orders" });
      // S5, R9-35: суми не розриваються посеред числа (посимвольне сканування; широка таблиця прокручується в картці).
      const br = await midWordBreaks(p);
      ck(br.length === 0, `1280: no number broken across lines on /demo/finance/orders (${br.slice(0, 3).join(" | ") || "0 breaks"})`);
      const orders = csvObjects(fs.readFileSync(path.join(DL, `orders-csv-${W_FROM}-${TODAY}-UAH-comma.csv`), "utf8")).rows;
      // Список: клітинки «Немає даних» не показують 0,00.
      const zeroMissing = await p.evaluate(() => [...document.querySelectorAll("main table tbody td")].filter((td) => /Немає даних/.test(td.textContent ?? "") && /(^|\s)0,00\s/.test(td.textContent ?? "")).map((td) => td.textContent.trim().slice(0, 60)));
      ck(zeroMissing.length === 0, `no «Немає даних» cell shows 0,00 (${zeroMissing.slice(0, 3).join(" | ")})`);
      const pick = (f) => orders.find(f);
      const cases = [
        ["final", pick((o) => o.order_state === "recognized" && o.profit_state === "final" && o.profit_kind === "fact")],
        ["preliminary", pick((o) => o.order_state === "recognized" && o.profit_state === "preliminary" && o.profit_kind === "forecast")],
        ["incomplete", pick((o) => o.order_state === "recognized" && o.profit_state === "incomplete")],
        ["test", pick((o) => o.order_state === "excluded")],
        ["no-waybill", pick((o) => o.order_state === "recognized" && o.profit_state === "preliminary" && o.state_shipping_cost === "missing")],
      ];
      for (const [kind, o] of cases) {
        ck(Boolean(o), `demo has a ${kind} order (${o?.order_number ?? "none"})`);
        if (!o) continue;
        const href = await findOrder(p, o.order_number);
        await visit(p, href, ck, { name: `order ${o.order_number} (${kind})` });
        const txt = (await financeCardText(p)) ?? "";
        ck(txt.length > 0, `${o.order_number}: «Фінанси замовлення» block present`);
        const profitCents = o.profit === "" ? null : cents(o.profit);
        if (kind === "final") {
          ck(txt.includes("Остаточно") && !/≈ Прогноз:/.test(txt), `${o.order_number}: «Остаточно», no «≈ Прогноз»`);
          const m = txt.match(/Факт: (-?[\d ]+,\d{2})/);
          ck(m && moneyText(m[1]) === profitCents, `${o.order_number}: card profit ${m?.[1]} = orders CSV ${o.profit}`);
        } else if (kind === "preliminary" || kind === "no-waybill") {
          const m = txt.match(/≈ Прогноз: (-?[\d ]+,\d{2})/);
          ck(txt.includes("Попередньо") && m && moneyText(m[1]) === profitCents, `${o.order_number}: «Попередньо», «≈ Прогноз: ${m?.[1]}» = orders CSV ${o.profit}`);
          if (kind === "no-waybill") ck(/Немає накладної/.test(txt) && /Немає даних/.test(txt), `${o.order_number}: shipping «Немає даних» · «Немає накладної»`);
        } else if (kind === "incomplete") {
          ck(txt.includes("Неповно") && /Неможливо розрахувати: немає даних/.test(txt), `${o.order_number}: «Неповно» → «Неможливо розрахувати: немає даних …»`);
        } else if (kind === "test") {
          ck(/Тестове замовлення: не входить у фінанси/.test(txt), `${o.order_number}: test order «не входить у фінанси»`);
        }
        // Відсутній складник ніколи не 0,00: рядки з «Немає даних» без «0,00 грн».
        const rows = await p.evaluate(() =>
          [...document.querySelectorAll(".ot-order-finance dl > div, .ot-order-finance .ot-kv__item, .ot-order-finance li")]
            .map((el) => (el.textContent ?? "").replace(/\s+/g, " ").trim())
            .filter((t) => /Немає даних/.test(t) && /(^|[^\d])0,00 грн/.test(t) && !/Повернено 0,00/.test(t)),
        );
        ck(rows.length === 0, `${o.order_number}: no missing component shown as 0,00 (${rows.slice(0, 2).join(" | ")})`);
      }
      state.cardOrder = cases.find(([k]) => k === "preliminary")?.[1]?.order_number ?? null;
    });

    await step("orders CSV: a missing amount is never 0.00 (component states), profit only for fact / forecast", D, null, async (ck) => {
      const orders = csvObjects(fs.readFileSync(path.join(DL, `orders-csv-${W_FROM}-${TODAY}-UAH-comma.csv`), "utf8")).rows;
      const comp = { cogs: "state_cogs", packaging: "state_packaging", shipping: "state_shipping_cost", duties: "state_duties_paid", fees: "state_fees", partner: "state_partner" };
      const bad = [];
      for (const o of orders) {
        for (const [colName, st] of Object.entries(comp)) if (o[colName] === "0.00" && !(o.order_state === "recognized" && ["actual", "zero_confirmed"].includes(o[st]))) bad.push(`${o.order_number}.${colName}=0.00 state ${o[st]}`);
        if (o.net_revenue === "0.00" && !["actual", "partial"].includes(o.state_revenue)) bad.push(`${o.order_number}.net_revenue=0.00 state ${o.state_revenue}`);
        if (o.profit !== "" && !["fact", "forecast"].includes(o.profit_kind)) bad.push(`${o.order_number}.profit with kind ${o.profit_kind}`);
        if (["incomplete"].includes(o.profit_state) && o.profit !== "") bad.push(`${o.order_number}: incomplete order has profit ${o.profit}`);
      }
      ck(orders.length > 20, `orders CSV has ${orders.length} orders`);
      ck(bad.length === 0, `no 0.00 for unknown amounts (${bad.slice(0, 5).join(" | ") || "ok"})`);
    });

    // --------- Доставка й імпорт ---------
    // S5, R4-08: рядок «Разом:» (підпис із двокрапкою) — підсумок, а не витрата без номера: рахунок на 500,00 проводить 500,00,
    // не 1 000,00. Накладна — найстаріша тестова без факту зі зразка власника (до завантаження зразка нижче, тож зразок її вже
    // не містить і сценарій імпорту зразка не змінюється).
    await step("import: a «Разом:» row is a total, not a cost — 500,00 invoice posts 500,00 (not 1 000,00)", D, p, async (ck) => {
      const sample = parseCsv((await (await ownerCtx.request.get(`${BASE}/demo/finance/shipping/sample?format=csv`)).body()).toString("utf8"), ";");
      const head = sample.findIndex((r) => r[0] === "Номер ЕН");
      const seen = new Set();
      const created = [];
      for (const r of sample.slice(head + 1)) {
        if (!/^TEST\d+$/.test(r[0] ?? "") || seen.has(r[0])) break; // далі — дубль першого рядка, кредит-нота, скасована…
        seen.add(r[0]);
        if (r[2] === "Доставка" && r[0] !== "TEST0000000000" && r[5] === "UAH") created.push(r[0]);
      }
      const wb = created.at(-1);
      ck(head >= 0 && Boolean(wb), `a test waybill without a carrier fact from the sample (${wb}; ${created.length} candidates)`);
      if (!wb) return;
      const file = path.join(DL, "e2e-total-row.csv");
      fs.writeFileSync(file, `Номер ЕН;Послуга;Сума;Валюта\r\n${wb};Доставка;500,00;UAH\r\n;Разом:;500,00;UAH\r\n`);
      const number = uniq("E2E-TOTAL");
      const txt = await importToCheck(p, file, number);
      ck(/Зіставлено 1 · Не знайдено 0 · Без номера 0 \(0\)/.test(txt), `step 3: «Зіставлено 1 · Не знайдено 0 · Без номера 0 (0)» (${(txt.match(/Зіставлено \d+[^.]*?Дублікати \d+/) ?? [""])[0]})`);
      ck(/Підсумки за валютами 500,00 грн/.test(txt) && /Рядки «Разом» у файлі: 500,00 грн/.test(txt), `step 3: totals 500,00 грн, «Разом:» recognised as the file total («${(txt.match(/Підсумки за валютами[^А-ЯҐЄІЇ]*/) ?? [""])[0].trim()}»)`);
      ck(!/Схоже на рядок підсумку/.test(txt), "step 3: «Разом:» is not even a suspect (exact label after trimming the colon)");
      const save = p.getByRole("button", { name: /^Зберегти рахунок$/ }).first();
      ck(!(await save.isDisabled()), "save enabled");
      await submitPost(p, save, { confirm: (await save.getAttribute("aria-haspopup")) === "dialog" });
      await p.getByText(/Збережено документ/).first().waitFor({ timeout: 30_000 }).catch(() => {});
      ck(/Збережено документ № /.test(await mainText(p)), "saved");
      // Проведене — з файлів експорту (документ, накладна, замовлення).
      const q = { from: W_FROM, to: TODAY, currency: "UAH", sep: "comma" };
      const lines = csvObjects((await fetchExport(ownerCtx, { dataset: "invoice_lines", format: "csv", ...q })).text ?? "").rows.filter((r) => r.invoice_number === number);
      const charges = lines.filter((r) => ["charge", "credit"].includes(r.line_kind));
      const posted = charges.reduce((a, r) => a + cents(r.amount), 0n);
      const totalRow = lines.find((r) => r.service_name === "Разом:");
      ck(lines.length === 2 && charges.length === 1 && posted === 50000n && charges[0].waybill_number === wb && charges[0].match_status === "matched", `invoice_lines: one matched charge ${wb}, Σ posted ${fmt(posted)} = 500.00, not 1 000.00 (${lines.map((r) => `${r.line_kind}/${r.match_status} ${r.amount}`).join(", ")})`);
      ck(totalRow?.line_kind === "total", `«Разом:» stored as line_kind total (${totalRow?.line_kind})`);
      const ship = csvObjects((await fetchExport(ownerCtx, { dataset: "shipping", format: "csv", ...q })).text ?? "").rows.find((r) => r.waybill_number === wb);
      ck(ship && cents(ship.actual_cost) === 50000n && ship.invoice_lines === "1", `shipping export ${wb}: actual 500.00 from 1 invoice line (${ship?.actual_cost}, ${ship?.invoice_lines})`);
      const order = ship?.order_number ? csvObjects((await fetchExport(ownerCtx, { dataset: "orders", format: "csv", ...q })).text ?? "").rows.find((o) => o.order_number === ship.order_number) : null;
      ck(order && cents(order.shipping) === -50000n && order.state_shipping_cost === "actual", `order ${ship?.order_number}: shipping cost ${order?.shipping} (${order?.state_shipping_cost}) = −500.00, not −1 000.00`);
    });

    await step("shipping page + owner sample downloads (CSV, XLSX) with headers", D, p, async (ck) => {
      await visit(p, "/demo/finance/shipping", ck, { name: "shipping" });
      for (const id of ["ship-average", "ship-per-order", "ship-fva", "ship-paid"]) ck((await p.locator(`[data-kpi="${id}"]`).count()) === 1, `tile ${id}`);
      for (const [fmtName, re] of [["csv", /Приклад CSV/], ["xlsx", /Приклад XLSX/]]) {
        const dl = p.waitForEvent("download", { timeout: ACTION_TIMEOUT });
        await p.getByRole("link", { name: re }).first().click();
        const d = await dl;
        const file = path.join(DL, `sample-${fmtName}-${d.suggestedFilename()}`);
        await d.saveAs(file);
        state[`sample_${fmtName}`] = file;
        ck(d.suggestedFilename().endsWith(`.${fmtName}`), `sample ${fmtName} downloaded via the link (${d.suggestedFilename()})`);
        const r = await ownerCtx.request.get(`${BASE}/demo/finance/shipping/sample?format=${fmtName}`);
        const h = r.headers();
        ck(r.status() === 200 && /attachment/.test(h["content-disposition"] ?? "") && /no-store/.test(h["cache-control"] ?? ""), `sample ${fmtName}: 200, attachment, no-store (${h["content-disposition"]}; ${h["cache-control"]})`);
      }
      const csv = fs.readFileSync(state.sample_csv, "utf8");
      ck(/2,0451E\+13/.test(csv) && /Кредит-нота/.test(csv) && /;Зберігання;/.test(csv) && /TEST0000000000;/.test(csv) && /;;Разом;/.test(csv), "sample CSV has 2,0451E+13, credit note, storage without number, unmatched waybill, «Разом»");
      const xl = readXlsx(fs.readFileSync(state.sample_xlsx));
      ck(xl.magic && xl.sheets.length >= 1, "sample XLSX opens (zip + sheet XML)");
      const cell = xl.sheets[0]?.rows.flat().find((c) => c?.v === "2,0451E+13");
      ck(cell && cell.t === "s", "sample XLSX keeps 2,0451E+13 as text");
    });

    /** Майстер імпорту до кроку 3 (без збереження); повертає текст кроку 3. `hooks.step1/step2` — перевірки на кроках 1–2. */
    async function importToCheck(page, file, number, hooks = {}) {
      await go(page, "/demo/finance/shipping/import");
      if (hooks.step1) await hooks.step1();
      await page.locator("select[name=carrierCode]").selectOption("test").catch(() => {});
      await page.locator("select[name=documentKind]").selectOption("invoice");
      await page.locator("input[name=invoiceNumber]").fill(number);
      await page.locator("input[name=invoiceDate]").fill(TODAY).catch(() => {});
      await page.locator('input[type=file][name=file]').setInputFiles(file);
      await page.getByRole("button", { name: /^(Далі|Next)$/ }).click();
      // Крок 2 або відмова (банер помилки на кроці 1, напр. «Цей файл уже імпортовано»).
      await page.getByRole("button", { name: /^(Перевірити|Check)$/ }).or(page.locator(".ot-banner--critical")).first().waitFor({ timeout: 30_000 });
      if (await page.locator(".ot-banner--critical").count()) return mainText(page);
      if (hooks.step2) await hooks.step2();
      // Крок 2: колонки запропоновано за заголовками; десятковий роздільник — обов'язковий вибір власника.
      await page.locator("select[name=decimal]").selectOption(",");
      await page.getByRole("button", { name: /^(Перевірити|Check)$/ }).click();
      await page.getByText(/Перші рядки зі статусами|First lines with statuses/).or(page.locator(".ot-banner--critical")).first().waitFor({ timeout: 30_000 }).catch(() => {});
      await settle(page);
      return mainText(page);
    }
    // Види рядків зразка §19 п. 9 на кроці 3: стан рядка в таблиці «Перші рядки зі статусами» + лічильники підсумку.
    const SAMPLE_KINDS = [
      ["duplicate in file", /Дубль у файлі/],
      ["cancelled waybill", /Накладну скасовано/],
      ["Excel-corrupted number 2,0451E+13", /2,0451E\+13 Пошкоджений номер/],
      ["credit note (negative «Кредит» row)", /Кредит -\d[\d ]*,\d{2} грн/],
      ["storage without number", /— Без номера — Зберігання 35,00 грн/],
      ["unmatched waybill", /TEST0000000000 Не знайдено/],
    ];
    const importCounts = (txt) => {
      const out = {};
      for (const m of txt.matchAll(/(Зіставлено|Не знайдено|Без номера|Помилки|Дублікати) (\d+)/g)) if (!(m[1] in out)) out[m[1]] = Number(m[2]);
      return out;
    };
    const checkCounts = (ck, txt) => {
      const c = importCounts(txt);
      ck(c["Зіставлено"] >= 1 && c["Не знайдено"] >= 1 && c["Без номера"] >= 1 && c["Помилки"] >= 1 && c["Дублікати"] >= 1, `step-3 counters: matched, unmatched, without number, errors, duplicates ≥ 1 (${JSON.stringify(c)})`);
    };

    await step("import wizard (XLSX sample): steps 1–3, preview shows every discrepancy kind", D, p, async (ck) => {
      const txt = await importToCheck(p, state.sample_xlsx, uniq("E2E-XLSX"), {
        // S5, R9-42 / R4-11: у демо типово тестовий перевізник; валюта суми за рахунком — «Як у рядках файлу».
        step1: async () => {
          ck((await p.locator("select[name=carrierCode]").inputValue()) === "test", `step 1: carrier defaults to the test carrier in demo («${await p.locator("select[name=carrierCode]").inputValue()}»)`);
          const cc = p.locator("select[name=controlCurrency]");
          const ccLabel = norm(await cc.evaluate((s) => s.selectedOptions[0]?.textContent ?? ""));
          ck((await cc.inputValue()) === "" && ccLabel === "Як у рядках файлу", `step 1: control-total currency defaults to «Як у рядках файлу» («${ccLabel}»)`);
        },
        // S5, R9-42 / R4-08: чому «Перевірити» вимкнена; підписи підсумків і правила типу витрати (§7.3) на кроці 2.
        step2: async () => {
          const checkBtn = p.getByRole("button", { name: /^Перевірити$/ });
          ck((await p.locator("select[name=decimal]").inputValue()) === "" && (await checkBtn.isDisabled()), "step 2: no decimal separator chosen → «Перевірити» disabled");
          ck(/«Перевірити» стане доступною, коли буде обрано: десятковий роздільник\./.test(await mainText(p)), "step 2: the reason is shown («… коли буде обрано: десятковий роздільник.»)");
          const labels = await p.locator("input[name=totalLabels]").inputValue().catch(() => "");
          ck(/(^|, )Разом(,|$)/.test(labels) && /До сплати/.test(labels) && /Всього/.test(labels), `step 2: «Підписи рядків підсумків» field («${labels.slice(0, 80)}…»)`);
          const summary = p.locator("summary", { hasText: /Правила типу витрати \(\d+\)/ }).first();
          const n = Number(norm(await summary.innerText().catch(() => "")).match(/\((\d+)\)/)?.[1] ?? NaN);
          await summary.click().catch(() => {});
          const ruleTypes = await p.locator('select[name^="rule-"][name$="-type"]').count();
          ck(n >= 1 && ruleTypes === n, `step 2: «Правила типу витрати (${n})» disclosure opens ${ruleTypes} editable rules`);
          await p.locator("select[name=decimal]").selectOption(",");
          ck(!(await checkBtn.isDisabled()) && !/стане доступною, коли буде обрано/.test(await mainText(p)), "step 2: decimal chosen → «Перевірити» enabled, the reason disappears");
        },
      });
      ck(/3 Перевірка/.test(txt) && /Зберегти рахунок/.test(txt), "step 3 «Перевірка» reached");
      for (const [label, re] of SAMPLE_KINDS) ck(re.test(txt), `preview shows ${label}`);
      checkCounts(ck, txt);
      await pageBasics(p, ck, "import step 3 (xlsx)");
    });

    await step("import wizard (CSV sample): preview → save → re-import of the same file refused", D, p, async (ck) => {
      const number = uniq("E2E-CSV");
      const txt = await importToCheck(p, state.sample_csv, number);
      for (const [label, re] of SAMPLE_KINDS) ck(re.test(txt), `preview shows ${label}`);
      checkCounts(ck, txt);
      const save = p.getByRole("button", { name: /^Зберегти рахунок$/ }).first();
      const confirm = (await save.getAttribute("aria-haspopup")) === "dialog";
      await submitPost(p, save, { confirm });
      await p.getByText(/Збережено документ/).first().waitFor({ timeout: 30_000 }).catch(() => {});
      const saved = await mainText(p);
      ck(/Збережено документ № /.test(saved), `saved («${(saved.match(/Збережено документ[^.]*\./) ?? [""])[0]}»)`);
      const open = p.getByRole("link", { name: /Відкрити документ|Відкрити рахунок/ }).first();
      state.invoiceHref = (await open.getAttribute("href").catch(() => null)) ?? null;
      ck(Boolean(state.invoiceHref), `invoice link (${state.invoiceHref})`);
      // Повторний імпорт того самого файлу.
      const again = await importToCheck(p, state.sample_csv, uniq("E2E-CSV-again")).catch((e) => String(e));
      const refusal = `${again} ${await bannerText(p)}`;
      ck(/Цей файл уже імпортовано/.test(refusal), `same file refused: «Цей файл уже імпортовано …» (${(refusal.match(/Цей файл[^.]*\./) ?? [refusal.slice(0, 120)])[0]})`);
      if (state.invoiceHref) {
        await visit(p, state.invoiceHref, ck, { name: "invoice page" });
        ck((await mainText(p)).includes(number), `invoice page shows № ${number}`);
      }
    });

  }

  // S5d (запит K3 3 / S5c K2): набір експорту `shipping` — накладна «лише кредит» не є фактичною з від'ємною вартістю, а
  // «платить отримувач» (платник Recipient або позначка власника) — без прогнозу магазину. Після імпорту зразка власника
  // (кредит-нота) у повному проході; окремо (`E2E_ONLY=s5d`) — на свіжому демо. Перевірка — для рядків, які є в демо.
  if (part("owner") || part("s5d")) {
    await step("S5d: export shipping CSV — credit-only / «платить отримувач» rows are never state=actual with a negative cost", D, null, async (ck) => {
      const f = await fetchExport(ownerCtx, { dataset: "shipping", format: "csv", from: W_FROM, to: TODAY, currency: "UAH", sep: "comma" });
      ck(f.status === 200, `shipping CSV: 200 (${f.status} ${f.headers["x-export-error"] ?? ""})`);
      const { head, rows } = csvObjects(f.text ?? "", ",");
      ck(["state", "actual_cost", "credit_only_amount", "forecast_excluded_reason", "forecast_converted", "delta_actual_minus_forecast"].every((c) => head.includes(c)), "shipping CSV: state, actual_cost, credit_only_amount, forecast_excluded_reason columns");
      const STATES = ["actual", "credit_only", "not_applicable", "forecast", "missing", "no_rate"];
      const odd = rows.filter((r) => !STATES.includes(r.state));
      ck(rows.length > 0 && odd.length === 0, `${rows.length} waybills, every state ∈ ${STATES.join("/")} (${odd.map((r) => r.state).join(", ") || "ok"})`);
      const negActual = rows.filter((r) => r.state === "actual" && (cents(r.actual_cost) ?? 0n) < 0n);
      ck(negActual.length === 0, `no state=actual row with a negative actual_cost (${negActual.map((r) => `${r.waybill_number} ${r.actual_cost}`).join(" | ") || "none"})`);
      const credit = rows.filter((r) => r.state === "credit_only");
      const badCredit = credit.filter((r) => r.actual_cost !== "" || !((cents(r.credit_only_amount) ?? 0n) < 0n));
      ck(badCredit.length === 0, `credit-only rows: empty actual_cost, negative credit_only_amount (${credit.length} rows${badCredit.length ? `; bad: ${badCredit.map((r) => `${r.waybill_number} ${r.actual_cost}/${r.credit_only_amount}`).join(" | ")}` : ""})`);
      ck(rows.every((r) => r.state === "credit_only" || r.credit_only_amount === ""), "credit_only_amount only on credit-only rows");
      const recipient = rows.filter((r) => r.forecast_excluded_reason !== "");
      const badRecipient = recipient.filter((r) => !["not_applicable", "actual", "credit_only", "no_rate"].includes(r.state) || r.forecast_converted !== "" || r.delta_actual_minus_forecast !== "" || (r.state === "not_applicable" && r.actual_cost !== ""));
      ck(badRecipient.length === 0, `«платить отримувач» rows: no shop forecast or delta; without a fact — not_applicable (${recipient.length} rows: ${[...new Set(recipient.map((r) => `${r.forecast_excluded_reason}/${r.state}`))].join(", ") || "none in the demo"}${badRecipient.length ? `; bad: ${badRecipient.map((r) => r.waybill_number).join(", ")}` : ""})`);
    });
  }

  if (part("owner")) {
    // --------- Витрати ---------
    await step(`expenses: create in M1 (${mm(M1)}) → profit falls by exactly its amount; M2 date refused (closed); void with reason`, D, p, async (ck) => {
      await visit(p, "/demo/finance/expenses", ck, { name: "expenses" });
      const before = await dashboardProfit(p, M1, M1_END);
      ck(before && before.cents !== null, `M1 profit fact before: ${before?.value}`);
      const desc = uniq("E2E advertising (demo)");
      await createExpense(p, { amount: "1234,56", date: M1_MID, description: desc });
      const b = await bannerText(p);
      ck(/Збережено\. Проведено записів: \d+/.test(b) && !/Помилка/.test(b), `expense created («${b.slice(0, 120)}»)`);
      const after = await dashboardProfit(p, M1, M1_END);
      ck(after && before && after.cents === before.cents - 123456n, `profit fact ${before?.value} → ${after?.value}: exactly −1 234,56`);
      ck(after && before && after.forecastCents === before.forecastCents - 123456n, `≈ forecast ${before?.forecast} → ${after?.forecast}: exactly −1 234,56`);
      // M2 закрито → відмова.
      await createExpense(p, { amount: "10,00", date: addDays(M2, 9), description: uniq("E2E closed month (demo)") });
      const refused = await bannerText(p);
      ck(/Місяць [^.|]*\d{4} закрито/.test(refused) && /відкрийте місяць повторно/.test(refused), `M2-dated expense refused: «${refused.slice(0, 120)}»`);
      // Анулювання з причиною.
      await go(p, `/demo/finance/expenses?month=${M1}`);
      const link = p.locator("main a", { hasText: desc }).first();
      let href = (await link.getAttribute("href").catch(() => null)) ?? null;
      if (!href) {
        const row = p.locator("main tr", { hasText: desc }).first();
        href = await row.locator("a").first().getAttribute("href").catch(() => null);
      }
      ck(Boolean(href), `expense listed in ${mm(M1)} (${href})`);
      if (href) {
        await go(p, href);
        const voidForm = p.locator("form:has(input[name=intent][value=void])").first();
        await voidForm.locator("input[name=reason], textarea[name=reason]").first().fill("E2E: entered by mistake (demo)");
        await submitPost(p, voidForm.locator('button[aria-haspopup="dialog"], button[type=submit]').first(), { confirm: (await voidForm.locator('button[aria-haspopup="dialog"]').count()) > 0 });
        const vb = await bannerText(p);
        ck(/Анульовано\. Сторновано записів: \d+/.test(vb), `voided («${vb.slice(0, 120)}»)`);
        const restored = await dashboardProfit(p, M1, M1_END);
        ck(restored && before && restored.cents === before.cents, `profit back to ${before?.value} after void (${restored?.value})`);
      }
    });

    // --------- Місяці ---------
    await step(`periods: M2 ${mm(M2)} closed with «Чистий прибуток», 5 final + 1 manual snapshot`, D, p, async (ck) => {
      await visit(p, `/demo/finance/periods?month=${M2}`, ck, { name: "periods M2" });
      const txt = await mainText(p);
      ck(/Закрито/.test(txt) && /Чистий прибуток/.test(txt), "M2: «Закрито» + «Чистий прибуток»");
      const final = (txt.match(/Остаточний/g) ?? []).length;
      const closeSrc = (txt.match(/Закриття місяця/g) ?? []).length;
      const manual = (txt.match(/Вручну/g) ?? []).length;
      ck(final >= 5 && closeSrc >= 5 && manual >= 1, `snapshots: «Остаточний» ×${final}, «Закриття місяця» ×${closeSrc}, «Вручну» ×${manual}`);
    });

    await step(`periods: M1 ${mm(M1)} cannot be closed (checklist blocks, server refuses too)`, D, p, async (ck) => {
      await visit(p, `/demo/finance/periods?month=${M1}`, ck, { name: "periods M1" });
      const btn = p.locator("form:has(input[name=intent][value=close]) button[aria-haspopup=dialog]").first();
      ck(await btn.isDisabled(), "«Закрити місяць» is disabled");
      ck(/Блокує|блокувальн/.test(await mainText(p)), "blocking items listed");
      // Сервер теж має відмовити: надіслати форму без кнопки (requestSubmit), як підроблений запит.
      const post = p.waitForResponse((r) => r.request().method() === "POST", { timeout: ACTION_TIMEOUT }).catch(() => null);
      await p.locator("form:has(input[name=intent][value=close])").first().evaluate((f) => f.requestSubmit());
      const resp = await post;
      await settle(p);
      ck(resp !== null, `close POST sent despite the disabled button (${resp?.status()})`);
      // Відмова сервера — банер дії (критичний), не попередження форми, що було на сторінці й до надсилання. Банер з'являється
      // після повторного завантаження даних сторінки (клієнтська навігація не скидає стан «networkidle» Playwright) — чекаємо.
      await p.locator(".ot-banner--critical").first().waitFor({ timeout: ACTION_TIMEOUT }).catch(() => {});
      const err = norm((await p.locator(".ot-banner--critical").allInnerTexts()).join(" || "));
      ck(err.length > 0 && !/Закрито .*Чистий прибуток/.test(await bannerText(p)), `server refused closing M1 («${err.slice(0, 160) || `no critical banner; banners: ${(await bannerText(p)).slice(0, 160)}`}»)`);
      ck(/Відкрито/.test(await mainText(p)), "M1 still open");
      // Панель «Потребує уваги» не суперечить сторінці місяця (не «можна закрити» для заблокованого M1).
      await go(p, "/demo/finance");
      const att = norm(await p.locator('[data-testid="dashboard-attention"]').innerText().catch(() => ""));
      ck(!att.includes(`${mm(M1)} можна закрити`), `dashboard attention does not offer to close ${mm(M1)} («${att.slice(0, 160)}»)`);
    });

    await step(`periods: reopen M2 with a reason → close again → new final versions (UAH v3, others v2)`, D, p, async (ck) => {
      await go(p, `/demo/finance/periods?month=${M2}`);
      const reopen = p.locator("form:has(input[name=intent][value=reopen])").first();
      await reopen.locator("input[name=reason]").fill("E2E: late supplier invoice (demo)");
      await submitPost(p, reopen.locator("button[aria-haspopup=dialog]").first(), { confirm: true });
      const rb = await bannerText(p);
      ck(new RegExp(`Місяць ${mm(M2).replace(".", "\\.")} відкрито повторно`).test(rb), `M2 reopened («${rb.slice(0, 100)}»)`);
      const close = p.locator("form:has(input[name=intent][value=close]) button[aria-haspopup=dialog]").first();
      ck(!(await close.isDisabled()), "«Закрити місяць» enabled for M2");
      await submitPost(p, close, { confirm: true });
      const b = await bannerText(p);
      ck(new RegExp(`Місяць ${mm(M2).replace(".", "\\.")} закрито з усіма підтвердженнями`).test(b) && /Чистий прибуток/.test(b) && /Збережено знімків: 5/.test(b), `M2 closed again with 5 snapshots («${b.slice(0, 140)}»)`);
      await go(p, `/demo/finance/reports?tab=snapshots&kind=month`);
      const rows = (await p.locator('[data-testid="snapshots-list"] tbody tr, [data-testid="snapshots-list"] li').allInnerTexts()).map(norm).filter((t) => t.includes(mm(M2)));
      const ver = (cur) => rows.filter((r) => r.includes(cur) && /Остаточний/.test(r) && /Закриття місяця/.test(r)).map((r) => Number(r.match(new RegExp(`${cur}\\s+(\\d+)`))?.[1]));
      ck(ver("UAH").includes(3), `UAH final v3 exists (${ver("UAH").join(",")})`);
      for (const cur of ["EUR", "USD", "GBP", "PLN"]) ck(ver(cur).includes(2), `${cur} final v2 exists (${ver(cur).join(",")})`);
    });

    // --------- Курси, собівартість, партнери, повернення ---------
    await step("rates: page + manual rate with a reason", D, p, async (ck) => {
      await visit(p, "/demo/finance/rates", ck, { name: "rates" });
      const form = p.locator("form:has(input[name=intent][value=saveRate])").first();
      ck((await form.count()) === 1, "manual rate form present");
      await form.locator("input[name=rate]").fill("49,5");
      await form.locator("textarea[name=reason], input[name=reason]").first().fill("E2E: bank confirmation (demo)");
      await submitPost(p, form.locator("button[type=submit]").first());
      const b = await bannerText(p);
      ck(/Збережено курс EUR на /.test(b), `manual rate saved («${b.slice(0, 140)}»)`);
      ck(/зачеплено \d+ запис/.test(b), "result names the number of affected entries");
      ck(/Курс вручну/.test(await mainText(p)), "table shows a «Курс вручну» rate");
    });

    await step(`rates: currency exchange in M1 → «Курсові різниці» (P) changes by exactly received − sold × rate of the day`, D, p, async (ck) => {
      const day = addDays(M1, 19);
      const pnlP = async () => {
        const f = await fetchExport(ownerCtx, { dataset: "pnl", format: "csv", from: M1, to: M1_END, currency: "UAH", sep: "comma", granularity: "month" });
        const row = csvObjects(f.text).rows.find((r) => r.line === "P");
        return row ? cents(row.total) : null;
      };
      const before = await pnlP();
      const rates = csvObjects((await fetchExport(ownerCtx, { dataset: "fx_rates", format: "csv", from: day, to: day, currency: "UAH", sep: "comma" })).text).rows;
      const eur = rates.find((r) => r.currency === "EUR" && r.effective_date === day && r.is_current === "true");
      ck(Boolean(eur), `EUR rate of ${day} in the fx_rates export (${eur?.rate_per_unit} ${eur?.source})`);
      await go(p, "/demo/finance/rates");
      const form = p.locator("form:has(input[name=intent][value=conversion])").first();
      await form.locator("input[name=occurredOn]").fill(day);
      await form.locator("input[name=soldAmount]").fill("200,00");
      await form.locator("select[name=soldCurrency]").selectOption("EUR");
      await form.locator("input[name=boughtAmount]").fill("9500,00");
      await form.locator("select[name=boughtCurrency]").selectOption("UAH");
      await form.locator("input[name=note]").fill("E2E exchange (demo)").catch(() => {});
      await submitPost(p, form.locator("button[type=submit]").first());
      const b = await bannerText(p);
      ck(/Обмін збережено\. Очікувано/.test(b), `exchange saved («${b.slice(0, 160)}»)`);
      if (!eur) return;
      const expectedDiff = 950000n - convertCents(20000n, eur.rate_per_unit, "1");
      const after = await pnlP();
      ck(before !== null && after !== null && after - before === expectedDiff, `line P ${fmt(before)} → ${fmt(after)}: Δ ${fmt(after !== null && before !== null ? after - before : null)} = 9 500,00 − 200,00 × ${eur.rate_per_unit} = ${fmt(expectedDiff)}`);
      ck(b.replace(/\s/g, "").includes(fmt(expectedDiff).replace("-", "").replace(".", ",")), `result shows the difference ${fmt(expectedDiff)}`);
    });

    // S5, R1-00: ручний курс на дату закритого місяця — наявний не змінюється (кнопки анулювання немає, збереження —
    // відмова з поясненням); на дату без жодного курсу — лише додати, з причиною; знімки закритого місяця ті самі.
    // «Курси, потрібні записам відкритих місяців»: записи в валюті без курсу (витрата в CHF сьогодні) → «Ввести вручну».
  }

  // S5d (S5c K2 / I1 4): чек-лист «Місяці» — пункт «Курси …» блокує (записи без курсу) → посилання веде на картку
  // «Курси, потрібні записам відкритих місяців» (`/finance/rates#needed-rates`). Свіже демо записів без курсу не має:
  // крок додає витрату в CHF (демо-курсів CHF немає) у поточному місяці; у повному проході наступний крок курсів вводить
  // курс CHF на сьогодні, і ця витрата теж перераховується.
  if (part("owner") || part("s5d")) {
    await step(`S5d: periods ${mm(M0)} — blocked «Курси» checklist item links to «Курси, потрібні…» (#needed-rates)`, D, p, async (ck) => {
      await go(p, `/demo/finance/periods?month=${M0}`);
      let link = p.locator('a[data-checklist-link="rates"]');
      if ((await link.count()) === 0) {
        await createExpense(p, { amount: "5,00", date: TODAY, description: uniq("E2E S5d CHF expense (demo)"), currencyOther: "CHF" });
        const eb = await bannerText(p);
        ck(/Збережено\. Проведено записів: \d+/.test(eb), `expense in CHF (no rate) saved («${eb.slice(0, 100)}»)`);
        await go(p, `/demo/finance/periods?month=${M0}`);
        link = p.locator('a[data-checklist-link="rates"]');
      }
      ck((await link.count()) === 1, `periods ${mm(M0)}: the blocked «Курси» item has one link to the needed rates`);
      const href = (await link.getAttribute("href").catch(() => null)) ?? "";
      ck(href === "/demo/finance/rates#needed-rates", `link → ${href}`);
      await link.click();
      await p.waitForURL(/\/demo\/finance\/rates#needed-rates$/, { timeout: ACTION_TIMEOUT }).catch(() => {});
      await settle(p);
      const card = p.locator("#needed-rates");
      ck(p.url().endsWith("/demo/finance/rates#needed-rates") && (await card.count()) === 1, `landed on ${p.url().replace(BASE, "")} with one #needed-rates element`);
      const info = await card.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { section: el.matches("section.ot-card"), title: (el.querySelector(".ot-card__title")?.textContent ?? "").trim(), inView: r.top < window.innerHeight && r.bottom > 0, rows: el.querySelectorAll("tr.ot-dt__row").length };
      }).catch(() => null);
      ck(info?.section && info.title === "Курси, потрібні записам відкритих місяців" && info.rows >= 1, `#needed-rates is the card «${info?.title}» with ${info?.rows} rows`);
      ck(info?.inView, "the card is scrolled into view");
      const todayUk = `${TODAY.slice(8, 10)}.${TODAY.slice(5, 7)}.${TODAY.slice(0, 4)}`;
      ck(/CHF/.test(norm(await card.innerText())) && norm(await card.innerText()).includes(todayUk), `the card lists CHF ${todayUk}`);
      await pageBasics(p, ck, "rates #needed-rates");
    });
  }

  if (part("owner")) {
    await step(`rates: closed month ${mm(M2)} (existing rate locked, missing rate added with a reason) + «Курси, потрібні записам відкритих місяців»`, D, p, async (ck) => {
      const day = addDays(M2, 9);
      const m2Tiles = async () => {
        await go(p, `/demo/finance?period=custom&from=${M2}&to=${M2_END}&currency=UAH&compare=none`);
        return { turnover: (await tile(p, "turnover"))?.cents ?? null, profit: (await tile(p, "profit"))?.cents ?? null };
      };
      const m2Before = await m2Tiles();
      const saveRate = async (rate, reason) => {
        const form = p.locator("form:has(input[name=intent][value=saveRate])").first();
        await form.locator("input[name=rate]").fill(rate);
        await form.locator("textarea[name=reason], input[name=reason]").first().fill(reason);
        await submitPost(p, form.locator("button[type=submit]").first());
        return bannerText(p);
      };
      const voidForms = () => p.locator("form:has(input[name=intent][value=voidRate])").count();
      // (a) EUR — демо-курс на дату вже діє.
      await go(p, `/demo/finance/rates?rateCurrency=EUR&rateDate=${day}`);
      const ba = norm((await p.locator("#manual-rate .ot-banner").allInnerTexts()).join(" | "));
      ck(/^Місяць .+ закрито/.test(ba) && /На цю дату вже діє курс/.test(ba), `EUR ${day}: closed-month banner «rate exists, cannot be changed» («${ba.slice(0, 120)}»)`);
      ck((await voidForms()) === 0, "closed month: no «Анулювати» form");
      ck((await p.locator("#manual-rate").locator("textarea[name=reason], input[name=reason]").first().getAttribute("required")) !== null, "closed month: the reason field is required");
      const refused = await saveRate("50", "E2E: closed month (demo)");
      ck(/закрито, а на .+ уже діє курс EUR/.test(refused), `replacing the EUR rate of a closed month refused («${(refused.match(/Місяць [^|]*уже діє курс EUR[^|]*/) ?? [refused.slice(0, 160)])[0]}»)`);
      // (b) CHF — на дату немає жодного курсу: лише додати (причина обов'язкова); анулювати після додавання — теж ні.
      await go(p, `/demo/finance/rates?rateCurrency=CHF&rateDate=${day}`);
      const bb = norm((await p.locator("#manual-rate .ot-banner").allInnerTexts()).join(" | "));
      ck(/На цю дату курсу немає\. Його можна додати/.test(bb), `CHF ${day}: closed-month banner «no rate — may be added» («${bb.slice(0, 120)}»)`);
      const added = await saveRate("45,5", "E2E: bank rate for a closed-month date (demo)");
      ck(/Збережено курс CHF на /.test(added) && /зачеплено 0 записів/.test(added), `CHF rate added to the closed month, no entry affected («${(added.match(/Збережено курс CHF[^|]*/) ?? [added.slice(0, 160)])[0]}»)`);
      ck(/Поточний ручний курс: 45,5/.test(await mainText(p)) && (await voidForms()) === 0, "the added closed-month rate shows as current and still has no «Анулювати»");
      const m2After = await m2Tiles();
      ck(m2Before.turnover !== null && m2After.turnover === m2Before.turnover && m2After.profit === m2Before.profit, `closed ${mm(M2)} unchanged (turnover ${fmt(m2After.turnover)}, profit ${fmt(m2After.profit)})`);
      // (c) Записи без курсу у відкритому місяці → картка «Курси, потрібні…» → «Ввести вручну» → рядок зникає.
      await createExpense(p, { amount: "10,00", date: TODAY, description: uniq("E2E CHF expense (demo)"), currencyOther: "CHF" });
      const eb = await bannerText(p);
      ck(/Збережено\. Проведено записів: \d+/.test(eb), `expense in CHF (no rate yet) saved («${eb.slice(0, 100)}»)`);
      const neededRows = async () => {
        await go(p, "/demo/finance/rates");
        const card = p.locator("section.ot-card", { has: p.locator(".ot-card__title", { hasText: "Курси, потрібні записам відкритих місяців" }) });
        if ((await card.count()) === 0) return null;
        return card.locator("tr.ot-dt__row").evaluateAll((trs) =>
          trs.map((tr) => ({
            date: (tr.querySelector("th")?.textContent ?? "").replace(/\s+/g, " ").trim(),
            cells: [...tr.querySelectorAll("td")].map((td) => (td.querySelector(".ot-dt__value")?.textContent ?? "").trim()),
            href: tr.querySelector("a")?.getAttribute("href") ?? null,
          })),
        );
      };
      const todayUk = `${TODAY.slice(8, 10)}.${TODAY.slice(5, 7)}.${TODAY.slice(0, 4)}`;
      const rows = await neededRows();
      const chf = rows?.find((r) => r.date.startsWith(todayUk) && r.cells[0] === "CHF");
      ck(rows !== null && chf && Number(chf.cells[1]) >= 1 && /rateCurrency=CHF/.test(chf.href ?? "") && (chf.href ?? "").includes(`rateDate=${TODAY}`), `«Курси, потрібні записам відкритих місяців» lists CHF ${todayUk} (${chf ? `${chf.cells[1]} entries, «${chf.cells[2]}» → ${chf.href}` : JSON.stringify(rows?.slice(0, 3))})`);
      if (chf) {
        await clickNav(p, p.locator(`section.ot-card a[href*="rateCurrency=CHF"][href*="rateDate=${TODAY}"]`, { hasText: "Ввести вручну" }).first(), /rateCurrency=CHF/, "#manual-rate");
        const saveForm = p.locator("#manual-rate form:has(input[name=intent][value=saveRate])").first();
        const [fCur, fDate] = [await saveForm.locator("input[name=currency]").inputValue().catch(() => ""), await saveForm.locator("input[name=effectiveDate]").inputValue().catch(() => "")];
        ck(fCur === "CHF" && fDate === TODAY, `«Ввести вручну» opens «Курс вручну» for CHF on that date (${fCur} ${fDate})`);
        const saved = await saveRate("45,6", "E2E: rate for an expense in CHF (demo)");
        const n = Number(saved.match(/Збережено курс CHF на [^:]*: зачеплено (\d+)/)?.[1] ?? NaN);
        ck(n >= 1, `CHF ${todayUk} rate saved, ${n} entries converted («${(saved.match(/Збережено курс CHF[^|]*/) ?? [saved.slice(0, 160)])[0]}»)`);
        const after = await neededRows();
        ck(!(after ?? []).some((r) => r.date.startsWith(todayUk) && r.cells[0] === "CHF"), `CHF ${todayUk} no longer listed (${after === null ? "card gone" : `${after.length} rows left`})`);
      }
    });

    await step("costs page (owner sees unit costs)", D, p, async (ck) => {
      await visit(p, "/demo/finance/costs", ck, { name: "costs" });
      ck(/грн/.test(await mainText(p)), "amounts shown to the owner");
    });

    await step("partners: list, detail, payout (with confirmation); a partner named «=…» for the export-safety check", D, p, async (ck) => {
      await visit(p, "/demo/finance/partners", ck, { name: "partners" });
      state.formulaName = uniq("=E2E+1 (demo)");
      const create = p.locator("form:has(input[name=intent][value=createPartner])").first();
      await create.locator("input[name=displayName]").fill(state.formulaName);
      await submitPost(p, create.locator("button[type=submit]").first());
      const cb = await bannerText(p);
      ck(/Партнера додано/.test(cb), `partner «${state.formulaName}» created («${cb.slice(0, 100)}»)`);
      await go(p, "/demo/finance/partners");
      ck((await mainText(p)).includes(state.formulaName), "new partner listed with its literal name");
      // S5, R5-19: колонка списку — чиста винагорода «Нараховано (з коригуваннями)»; за коригувань — «у т.ч. нараховано A ·
      // коригування K», і число колонки = A + K (а не валове нарахування).
      const netCells = await p.evaluate(() =>
        [...document.querySelectorAll("main tr.ot-dt__row td")]
          .filter((td) => (td.querySelector(".ot-dt__label")?.textContent ?? "").trim() === "Нараховано (з коригуваннями)")
          .map((td) => (td.querySelector(".ot-dt__value")?.textContent ?? "").replace(/\s+/g, " ").trim()),
      );
      const withAdj = netCells.filter((t) => /у т\.ч\. нараховано .* · коригування /.test(t));
      const netBad = withAdj.filter((t) => {
        const [net, accrued, adj] = [...t.matchAll(/-?\d[\d ]*,\d{2}/g)].map((m) => moneyText(m[0]));
        return net === undefined || accrued === undefined || adj === undefined || net !== accrued + adj;
      });
      ck(netCells.length >= 3 && withAdj.length >= 1 && netBad.length === 0, `«Нараховано (з коригуваннями)»: ${netCells.length} rows, ${withAdj.length} with adjustments, net = accrued + adjustments (${(netBad.length ? netBad : withAdj).slice(0, 2).join(" | ")})`);
      const link = p.locator("main a", { hasText: "Блогер-демо Б" }).first();
      state.partnerHref = await link.getAttribute("href").catch(() => null);
      ck(Boolean(state.partnerHref), `partner link (${state.partnerHref})`);
      await visit(p, state.partnerHref, ck, { name: "partner detail" });
      const form = p.locator("form:has(input[name=intent][value=createPayout])").first();
      await form.locator("input[name=amount]").fill("10,00");
      await form.locator("select[name=currency]").selectOption("EUR").catch(() => {});
      await submitPost(p, form.locator("button[aria-haspopup=dialog]").first(), { confirm: true });
      const b = await bannerText(p);
      ck(/Виплату 10,00 EUR збережено/.test(b), `payout recorded («${b.slice(0, 140)}»)`);
      ck(/10,00 EUR/.test(await mainText(p)), "payout history shows 10,00 EUR");
    });

    await step("returns: list and a case detail (owner sees amounts)", D, p, async (ck) => {
      await visit(p, "/demo/returns", ck, { name: "returns" });
      const link = p.locator('main table a[href*="/demo/returns/"]').first();
      state.returnHref = await link.getAttribute("href").catch(() => null);
      ck(Boolean(state.returnHref), `case link (${state.returnHref})`);
      await visit(p, state.returnHref, ck, { name: "return detail" });
      await visit(p, "/demo/returns?tab=stats", ck, { name: "returns stats" });
    });

    // --------- Звіти ---------
    await step("reports: tabs report | snapshots | export | history", D, p, async (ck) => {
      for (const tab of ["report", "snapshots", "export", "history"]) await visit(p, `/demo/finance/reports?tab=${tab}`, ck, { name: `reports ${tab}` });
      await go(p, "/demo/finance/reports?tab=report");
      for (const id of ["report-period", "report-save", "report-view", "report-kpis"]) ck((await p.locator(`[data-testid="${id}"]`).count()) > 0, `${id} present`);
      await go(p, "/demo/finance/reports?tab=history");
      ck((await p.locator('[data-testid="history-list"]').count()) > 0, "history-list present");
    });

    await step(`reports: save a manual snapshot of M1 → «без змін» → new expense → «Змінено після формування»`, D, p, async (ck) => {
      await go(p, `/demo/finance/reports?kind=month&date=${M1_MID}&currency=UAH`);
      ck((await p.locator('[data-testid="report-period"]').getAttribute("data-from")) === M1, "report period is M1");
      await submitPost(p, p.locator('[data-testid="report-save"]').first());
      const link = p.locator('[data-testid="report-saved-link"]').first();
      const href = await link.getAttribute("href").catch(() => null);
      ck(Boolean(href), `saved snapshot link (${href})`);
      if (!href) return;
      await visit(p, href, ck, { name: "snapshot view" });
      ck((await p.locator('[data-testid="snapshot-compare"]').getAttribute("data-status")) === "unchanged", `fresh snapshot compares «unchanged» (${await p.locator('[data-testid="snapshot-compare"]').getAttribute("data-status")})`);
      await createExpense(p, { amount: "77,00", date: M1_MID, description: uniq("E2E after snapshot (demo)") });
      await go(p, href);
      const cmp = p.locator('[data-testid="snapshot-compare"]');
      ck((await cmp.getAttribute("data-status")) === "changed", `after the expense: «changed» (${await cmp.getAttribute("data-status")})`);
      const t = norm(await cmp.innerText());
      ck(/Змінено після формування/.test(t), `«Змінено після формування» shown («${t.slice(0, 160)}»)`);
      ck(/-77,00|−77,00/.test(t), "Δ profit −77,00 explained");
    });

    // --------- Експорт ---------
    await step("export: EVERY dataset in every allowed format — attachment, no-store, files open/parse, money numbers, no CSV formulas", D, null, async (ck) => {
      const datasets = ["pnl", "accounting", "entries", "orders", "comparison", "shipping", "invoice_lines", "expenses", "partners", "partner_performance", "returns", "inventory_valuation", "products", "countries", "sales_dynamics", "logistics", "automation", "forecast", "fx_rates"];
      let files = 0;
      const pnlCsv = {};
      for (const ds of datasets) {
        for (const format of ds === "accounting" ? ["xlsx"] : ["csv", "xlsx"]) {
          const sep = format === "csv" ? "semicolon" : undefined;
          const f = await fetchExport(ownerCtx, { dataset: ds, format, from: M1, to: M1_END, currency: "UAH", ...(sep ? { sep } : {}) });
          const h = f.headers;
          const name = `${ds}.${format}`;
          ck(f.status === 200, `${name}: 200 (${f.status} ${h["x-export-error"] ?? ""})`);
          ck(new RegExp(`^attachment; filename="finance-${ds.replace(/_/g, "[-_]")}-${M1}-${M1_END}\\.${format}"$`).test(h["content-disposition"] ?? ""), `${name}: Content-Disposition attachment (${h["content-disposition"]})`);
          ck(/no-store/.test(h["cache-control"] ?? ""), `${name}: Cache-Control no-store (${h["cache-control"]})`);
          ck(h["x-export-truncated"] === "0", `${name}: not truncated`);
          if (format === "csv") {
            ck(/^text\/csv/.test(h["content-type"] ?? ""), `${name}: text/csv`);
            const parsed = csvObjects(f.text, ";");
            ck(parsed.head.length > 1, `${name}: header parsed (${parsed.head.length} columns, ${parsed.rows.length} rows)`);
            const inj = csvInjection(parsed.raw, ";");
            ck(inj.length === 0, `${name}: no unescaped = + - @ cells (${inj.slice(0, 3).join(" | ")})`);
            const zeroNoRate = parsed.rows.filter((r) => r.state === "no_rate" && Object.entries(r).some(([k, v]) => /amount|converted/.test(k) && k !== "amount" && v === "0,00"));
            ck(zeroNoRate.length === 0, `${name}: «no_rate» rows never carry 0,00`);
            if (ds === "pnl") Object.assign(pnlCsv, Object.fromEntries(parsed.rows.map((r) => [r.line, r])));
            if (ds === "partners" && state.formulaName) ck(parsed.rows.some((r) => r.partner_name === `'${state.formulaName}`), `partners.csv: «${state.formulaName}» exported as escaped text «'=…»`);
          } else {
            ck(/spreadsheetml/.test(h["content-type"] ?? ""), `${name}: XLSX content type`);
            const x = readXlsx(f.body);
            ck(x.magic && x.sheets.length >= 1 && x.sheets.every((s) => s.rows.length >= 1), `${name}: opens (zip + ${x.sheets.length} sheet(s): ${x.sheets.map((s) => `${s.name}:${s.rows.length}`).join(", ")})`);
            ck(x.formulas === 0, `${name}: no formulas`);
            const issues = x.sheets.flatMap(xlsxTypeIssues);
            ck(issues.length === 0, `${name}: money cells are numbers, text cells are text (${issues.slice(0, 3).join(" | ")})`);
            if (ds === "pnl") {
              const s = x.sheets[0];
              const head = s.rows[0].map((c) => c?.v);
              const iLine = head.indexOf("line");
              const iTotal = head.indexOf("total");
              const diff = s.rows.slice(1).filter((r) => {
                const line = r[iLine]?.v;
                const csvV = pnlCsv[line]?.total ?? "";
                const xv = r[iTotal]?.v ?? "";
                return (csvV === "" ? null : cents(csvV)) !== (xv === "" || xv === null ? null : cents(Number(xv).toFixed(2)));
              });
              ck(diff.length === 0, `pnl.xlsx totals = pnl.csv totals (${diff.length} differ)`);
            }
            if (ds === "partners" && state.formulaName) {
              const cell = x.sheets[0].rows.flat().find((c) => c?.v === state.formulaName);
              ck(cell && cell.t === "s", `partners.xlsx: «${state.formulaName}» is a text cell, not a formula (${cell?.t})`);
            }
            if (ds === "accounting") ck(x.sheets.length >= 3, `accounting.xlsx has several sheets (${x.sheets.map((s) => s.name).join(", ")})`);
          }
          files++;
        }
      }
      ck(files === 37, `all ${files} files checked (19 datasets; accounting — XLSX only)`);
      // S5, R6-21: кожен варіант товару — один рядок (неповні товари не дублюються), і за M1, і за широкий період.
      for (const [from, to] of [[M1, M1_END], [W_FROM, TODAY]]) {
        const rows = csvObjects((await fetchExport(ownerCtx, { dataset: "products", format: "csv", from, to, currency: "UAH", sep: "comma" })).text ?? "").rows;
        const keys = rows.map((r) => r.variant_key);
        const dup = keys.filter((k, i) => keys.indexOf(k) !== i);
        ck(rows.length > 3 && dup.length === 0, `products.csv ${from}…${to}: ${rows.length} variants, each exactly once (${rows.filter((r) => r.state !== "actual").length} not «actual»; duplicates: ${dup.join(",") || "none"})`);
      }
      const bad = await ownerCtx.request.get(`${BASE}/demo/finance/export?dataset=accounting&format=csv&from=${M1}&to=${M1_END}`);
      ck(bad.status() === 400, `accounting CSV refused (400: ${bad.headers()["x-export-error"]})`);
    });

    await step("export tab: every button downloads a file (browser download)", D, p, async (ck) => {
      await go(p, `/demo/finance/reports?tab=export`);
      const buttons = await p.locator('[data-testid^="export-"][data-testid$="-csv"], [data-testid^="export-"][data-testid$="-xlsx"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")));
      ck(buttons.length === 37, `${buttons.length} export buttons (expected 37)`);
      let ok = 0;
      const idle = () => p.waitForFunction(() => ![...document.querySelectorAll('[data-testid^="export-"]')].some((b) => b.disabled), null, { timeout: 60_000 }).catch(() => {});
      for (const id of buttons) {
        let d = null;
        for (let attempt = 0; attempt < 2 && !d; attempt++) {
          await idle();
          const dl = p.waitForEvent("download", { timeout: 30_000 }).catch(() => null);
          await p.locator(`[data-testid="${id}"]`).click();
          d = await dl;
          if (!d) console.log(`    · ${id}: no download on attempt ${attempt + 1} (${(await bannerText(p)).slice(0, 120)})`);
        }
        const fmtName = id.endsWith("-xlsx") ? "xlsx" : "csv";
        if (d && d.suggestedFilename().endsWith(`.${fmtName}`) && d.suggestedFilename().startsWith("finance-")) ok++;
        else ck(false, `${id}: download (${d?.suggestedFilename() ?? "none"})`);
        if (d) await d.saveAs(path.join(DL, `ui-${d.suggestedFilename()}`)).catch(() => {});
      }
      ck(ok === buttons.length, `${ok}/${buttons.length} buttons downloaded a finance-*.csv|xlsx file`);
    });

    await step("finance settings: save a change with a reason → history row", D, p, async (ck) => {
      await visit(p, "/demo/finance/settings", ck, { name: "finance settings" });
      const form = p.locator('[data-testid="finance-settings-form"]');
      const field = form.locator('input[name="shippingVariance.percent"]');
      const before = await field.inputValue();
      const next = before === "16" ? "17" : "16";
      await field.fill(next);
      await form.locator("input[name=reason], textarea[name=reason]").first().fill("E2E: tighter threshold (demo)");
      await submitPost(p, p.locator('[data-testid="finance-settings-save"]'));
      const b = await bannerText(p);
      ck(/Налаштування збережено/.test(b), `settings saved («${b.slice(0, 120)}»)`);
      ck((await form.locator('input[name="shippingVariance.percent"]').inputValue()) === next, `threshold now ${next}%`);
      const hist = norm(await p.locator('[data-testid="finance-settings-history"]').innerText());
      ck(hist.includes("E2E: tighter threshold (demo)"), "history row with the reason");
    });

    await step(`independent recomputation AFTER the scenario's changes (M1 ${mm(M1)} UAH)`, D, p, async (ck) => {
      const rc = await recompute(ownerCtx, { from: M1, to: M1_END, currency: "UAH" });
      recomputations.push({ when: "after changes", from: M1, to: M1_END, currency: "UAH", result: Object.fromEntries(Object.entries(rc.result).map(([k, v]) => [k, typeof v === "bigint" ? fmt(v) : v])), problems: rc.problems });
      ck(rc.conversion.badCount === 0, `conversion of every entry (${rc.conversion.checked}; ${rc.conversion.bad.join(" | ")})`);
      ck(rc.lineMismatch.length === 0, `P&L CSV = recomputation (${rc.lineMismatch.slice(0, 6).join(" | ") || "all equal"})`);
      await go(p, `/demo/finance?period=custom&from=${M1}&to=${M1_END}&currency=UAH&compare=none`);
      compareRecomputeWithPage(ck, "dashboard (after)", rc, { turnover: await tile(p, "turnover"), refunds: await tile(p, "refunds"), gross: await tile(p, "gross"), profit: await tile(p, "profit") });
      // Після імпорту рахунку (факт доставки замовлень M1) і витрати 77,00 числа змінилися — і далі збігаються з файлами.
      ck(state.rcBefore && rc.result.profitFact !== state.rcBefore.profitFact, `M1 profit fact changed by the scenario (${fmt(state.rcBefore?.profitFact)} → ${fmt(rc.result.profitFact)}) and still equals the recomputation`);
    });
  }

  // ======================= ВЛАСНИК: 1024×768 і 820×1180 =======================
  if (part("widths")) {
    for (const vp of [{ width: 1024, height: 768 }, { width: 820, height: 1180 }]) {
      const V = { role: "owner", viewport: `${vp.width}x${vp.height}` };
      const { ctx, page: w } = await rolePage("owner", vp);
      await step("dashboard, P&L, order card, analytics — no overflow, §18.3 layout", V, w, async (ck) => {
        await visit(w, `/demo/finance?period=lastMonth`, ck, { name: "finance" });
        const tops = await w.locator('[data-testid="dashboard-kpis"] .ot-kpi').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
        const perRow = tops.filter((t) => t === tops[0]).length;
        if (vp.width < 1024) ck(perRow <= 2, `tablet ${vp.width}: main tiles ≤ 2 per row (${perRow})`);
        else ck(perRow >= 2, `${vp.width}: main tiles ≥ 2 per row (${perRow})`);
        await visit(w, `/demo/finance/pnl?period=lastMonth`, ck, { name: "pnl" });
        ck(await w.locator('[data-testid="pnl-table"], [data-testid="pnl-list"]').first().isVisible(), "P&L visible");
        const href = state.cardOrder ? await findOrder(w, state.cardOrder) : null;
        if (href) {
          await visit(w, href, ck, { name: "order card" });
          ck((await financeCardText(w)) !== null, "finance card present");
        }
        for (const tab of ["profit", "products", "countries", "sales", "returns", "delivery", "forecast", "compare"]) await visit(w, `/demo/analytics?tab=${tab}`, ck, { name: `analytics ${tab}` });
        await visit(w, `/demo/finance/orders?period=custom&from=${W_FROM}&to=${TODAY}`, ck, { name: "finance orders" });
        const br = await midWordBreaks(w);
        ck(br.length === 0, `${vp.width}: no number broken across lines on /demo/finance/orders (${br.slice(0, 3).join(" | ") || "0 breaks"})`);
        await visit(w, "/demo/finance/reports", ck, { name: "reports" });
      });
      await ctx.close();
    }
  }

  // ======================= ТЕЛЕФОНИ =======================
  if (part("phones") && !process.env.E2E_SKIP_PHONES) {
    const phones = [
      { w: 320, h: 568 },
      { w: 375, h: 667 },
      { w: 390, h: 844 },
    ];
    for (const role of ["owner", "staff"]) {
      for (const ph of phones) {
        const M = { role, viewport: `${ph.w}x${ph.h}` };
        const { ctx, page: m } = await rolePage(role, { width: ph.w, height: ph.h }, "uk", { isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
        const cardHref = state.cardOrder ? state.orders?.[state.cardOrder] : null;
        const screens =
          role === "owner"
            ? [
                ["home", "/demo"],
                ["finance", "/demo/finance?period=lastMonth"],
                ["pnl", "/demo/finance/pnl?period=lastMonth"],
                ...["profit", "products", "countries", "sales", "returns", "delivery", "forecast", "compare"].map((t) => [`analytics-${t}`, `/demo/analytics?tab=${t}`]),
                ["finance-orders", "/demo/finance/orders"],
                ...(cardHref ? [["order-card", cardHref]] : []),
                ["shipping", "/demo/finance/shipping"],
                ["import", "/demo/finance/shipping/import"],
                ["expenses", "/demo/finance/expenses"],
                ["partners", "/demo/finance/partners"],
                ...(state.partnerHref ? [["partner", state.partnerHref]] : []),
                ["costs", "/demo/finance/costs"],
                ["rates", "/demo/finance/rates"],
                ["reports", "/demo/finance/reports"],
                ["reports-export", "/demo/finance/reports?tab=export"],
                ["periods", `/demo/finance/periods?month=${M2}`],
                ["settings", "/demo/finance/settings"],
                ["returns", "/demo/returns"],
                ...(state.returnHref ? [["return", state.returnHref]] : []),
              ]
            : [
                ["home", "/demo"],
                ["warehouse", "/demo/warehouse"],
                ["warehouse-analytics", "/demo/warehouse/analytics"],
                ...(cardHref ? [["order", cardHref]] : []),
                ["returns", "/demo/returns"],
                ...(state.returnHref ? [["return", state.returnHref]] : []),
                ["production", "/demo/production?tab=all"],
                ["materials", "/demo/warehouse/materials"],
              ];
        await step("phone: finance / analytics / warehouse screens fit, tap targets", M, null, async (ck) => {
          for (const [name, url] of screens) {
            await visit(m, url, ck, { name });
            const small = await m.evaluate(() => {
              const out = [];
              for (const el of document.querySelectorAll("main button, main a.ot-button, main [role=button], main input:not([type=hidden]), main select, main summary")) {
                const r = el.getBoundingClientRect();
                if (r.width === 0 || r.height === 0) continue;
                const cs = getComputedStyle(el);
                if (cs.visibility === "hidden" || cs.display === "none") continue;
                if ((el.type === "checkbox" || el.type === "radio") && el.closest("label")) continue;
                if (el.closest("dialog:not([open])")) continue;
                if (r.width < 24 || r.height < 24) out.push({ tag: el.tagName.toLowerCase(), name: (el.getAttribute("aria-label") || el.textContent || el.getAttribute("name") || "").trim().slice(0, 40), w: Math.round(r.width), h: Math.round(r.height) });
              }
              return out;
            });
            if (small.length) tapFindings.push({ role, viewport: M.viewport, screen: name, count: small.length, sample: small.slice(0, 6) });
            if (name === "pnl") {
              ck(await m.locator('[data-testid="pnl-list"]').isVisible(), "pnl: list view on the phone");
              ck(!(await m.locator('[data-testid="pnl-table"]').isVisible()), "pnl: table hidden on the phone");
            }
            if (name === "finance") {
              const widths = await m.evaluate(() => {
                const box = document.querySelector('[data-testid="dashboard-kpis"]')?.getBoundingClientRect();
                const w = (id) => document.querySelector(`[data-kpi="${id}"]`)?.closest(".ot-kpi")?.getBoundingClientRect().width ?? 0;
                return { box: box?.width ?? 0, turnover: w("turnover"), profit: w("profit") };
              });
              ck(widths.turnover >= widths.box - 2 && widths.profit >= widths.box - 2, `finance: turnover and profit tiles full width (${Math.round(widths.turnover)}/${Math.round(widths.profit)} of ${Math.round(widths.box)})`);
            }
            await m.screenshot({ path: path.join(OUT, `m-${role}-${ph.w}-${slug(name)}.png`), fullPage: true }).catch(() => {});
          }
          if (role === "staff") {
            const r = await expecting(m, [403], () => go(m, "/demo/finance"));
            ck(r?.status() === 403, `staff phone: /demo/finance → 403 (${r?.status()})`);
          }
        });
        if (role === "owner" && ph.w === 375) {
          await step("phone: import wizard steps 1–3 (CSV sample, no save)", M, m, async (ck) => {
            await go(m, "/demo/finance/shipping/import");
            await m.locator("select[name=carrierCode]").selectOption("test").catch(() => {});
            await m.locator("input[name=invoiceNumber]").fill(uniq("E2E-PHONE"));
            const file = path.join(DL, "phone-sample.csv");
            const r = await ctx.request.get(`${BASE}/demo/finance/shipping/sample?format=csv`);
            fs.writeFileSync(file, await r.body());
            await m.locator("input[type=file][name=file]").setInputFiles(file);
            await m.getByRole("button", { name: /^Далі$/ }).click();
            await m.getByRole("button", { name: /^Перевірити$/ }).waitFor({ timeout: 30_000 });
            ck(true, "step 2 reached");
            await m.locator("select[name=decimal]").selectOption(",");
            await m.getByRole("button", { name: /^Перевірити$/ }).click();
            await m.getByText(/Перші рядки зі статусами/).first().waitFor({ timeout: 30_000 });
            ck(/Зберегти рахунок/.test(await mainText(m)), "step 3 reached on the phone");
            const h = await hOverflow(m);
            ck(h.ok, `step 3: no horizontal overflow (${h.scrollWidth}/${h.clientWidth}${h.widest ? ` ${JSON.stringify(h.widest)}` : ""})`);
          });
          await step("phone: expense form is one column and submits", M, m, async (ck) => {
            await go(m, "/demo/finance/expenses");
            const cform = m.locator("form:has(input[name=intent][value=create])").first();
            if (!(await cform.locator("select[name=category]").isVisible().catch(() => false))) await m.getByText(/Відкрити форму/).first().click().catch(() => {});
            const lefts = await cform.locator("input:not([type=hidden]), select, textarea").evaluateAll((els) =>
              els.filter((e) => e.getBoundingClientRect().width > 0).map((e) => Math.round(e.getBoundingClientRect().left)),
            );
            ck(lefts.length > 3 && Math.max(...lefts) - Math.min(...lefts) <= 2, `expense form fields in one column (left edges ${[...new Set(lefts)].join(",")} px, ±2)`);
            await createExpense(m, { amount: "5,00", date: TODAY, description: uniq("E2E phone (demo)") });
            const b = await bannerText(m);
            ck(/Збережено\. Проведено записів: \d+/.test(b) && !/Помилка/.test(b), `expense submitted on the phone («${b.slice(0, 100)}»)`);
            const h = await hOverflow(m);
            ck(h.ok, "expenses: no horizontal overflow after submit");
          });
        }
        await ctx.close();
      }
    }
  }

  // ======================= АНГЛІЙСЬКА =======================
  if (part("en") && !process.env.E2E_SKIP_EN) {
    const E = { role: "owner", viewport: "1280x900-en" };
    const { ctx: enCtx, page: e } = await rolePage("owner", { width: 1280, height: 900 }, "en");
    // Дані демо (назви товарів, партнерів, витрат, шлюзів, рахунків, відправника) — українською за задумом.
    const DATA = [
      "Тримач телефону Pro", "Крило заднє", "Грипси силіконові", "Сумка на кермо Mini", "Комплект світла LED", "Покришка 10x2.5",
      "Чорний", "Білий", "Чорні", "Сірі", "Сірий", "Чорна", "Стандарт",
      "Демо-партнер А", "Блогер-демо Б", "Shopify Payments (демо)", "PayPal (демо)", "Банківський переказ (демо)",
      "Shopify — комісія за сторонній шлюз (демо)", "(демо) Реклама Meta", "(демо) Реклама Google", "Єдиний податок (демо)",
      "(демо) Пакувальні матеріали — загальна сума за місяць", "(демо) Сумка Mini — пробна партія в EUR", "(демо) витрати місяця внесено",
      "DEMO-НП-", "Специфікація", "Мито й податки (DDP)", "Доставка", "Зберігання", "Кредит-нота: коригування вартості доставки",
      "Демо-формат (вигаданий, не формат Нової пошти)", "ONE TUNNE (демо)", "Склад Київ (демо)",
      // Дані етапу 5: колекції Shopify, демо-партії виробництва.
      "Крила та захист", "Аксесуари на кермо", "Шини та колеса", "Світло та безпека",
      "Тримачі білі та крила Model S", "Крила Model X і покришки", "Грипси й тримачі чорні",
    ].sort((a, b) => b.length - a.length);
    // Будь-який текст із позначкою «(демо)» — збережені вигадані дані (описи, причини, події перевізника), не інтерфейс.
    const DEMO_DATA_MARK = "(демо)";
    // S5: англійські тексти нових станів (R9-36 «Разом» прибутку, R9-33 порівняння, R5-19 колонка партнерів, R4-11 валюта).
    const prTotalCell = async () => norm(await e.locator('[data-testid="pnl-table"] tr[data-line="PR"] td[data-col="total"]').innerText().catch(() => ""));
    const EN_EXTRA = {
      pnl: async (ck) => {
        const t = await prTotalCell();
        ck(/^Actual \S.*\d.* \/ ≈ .*\d/.test(t), `pnl (open month): PR «Total» «${t}» = «Actual X / ≈ Y»`);
      },
      "pnl-m2": async (ck) => {
        const t = await prTotalCell();
        ck(t !== "" && !/^—|Actual/.test(t) && moneyText(t) !== null, `pnl (closed month): «Net profit» «Total» is the value «${t}»`);
      },
      "analytics-compare": async (ck) => {
        const c = await compareCaption(e);
        ck(c && c.current !== c.base, `compare: «${c?.text}» (base ≠ period)`);
      },
      "analytics-compare-none": async (ck) => {
        ck(/No comparison period/.test(norm(await e.locator('[data-testid="analytics-compare-no-base"]').innerText().catch(() => ""))), "compare=none: «No comparison period»");
      },
      partners: async (ck) => ck((await e.locator("main thead th", { hasText: "Accrued (net of adjustments)" }).count()) === 1, "partners: column «Accrued (net of adjustments)»"),
      import: async (ck) => {
        const label = norm(await e.locator("select[name=controlCurrency]").evaluate((s) => s.selectedOptions[0]?.textContent ?? "").catch(() => ""));
        ck(label === "Same as the file lines" && (await e.locator("select[name=carrierCode]").inputValue()) === "test", `import step 1: «${label}», test carrier preselected`);
      },
    };
    await step("English locale: finance pages have no untranslated Ukrainian / raw keys", E, null, async (ck) => {
      const screens = [
        ["home", "/demo"],
        ["finance", "/demo/finance?period=lastMonth"],
        ["finance-m2", `/demo/finance?period=custom&from=${M2}&to=${M2_END}`],
        ["pnl", "/demo/finance/pnl?period=lastMonth"],
        ["pnl-m2", `/demo/finance/pnl?period=custom&from=${M2}&to=${M2_END}`],
        ...["profit", "products", "countries", "sales", "returns", "delivery", "forecast", "compare"].map((t) => [`analytics-${t}`, `/demo/analytics?tab=${t}&period=lastMonth`]),
        ["analytics-compare-none", "/demo/analytics?tab=compare&period=lastMonth&compare=none"],
        ["finance-orders", "/demo/finance/orders"],
        ...(state.cardOrder && state.orders?.[state.cardOrder] ? [["order-card", state.orders[state.cardOrder]]] : []),
        ["shipping", "/demo/finance/shipping"],
        ["import", "/demo/finance/shipping/import"],
        ...(state.invoiceHref ? [["invoice", state.invoiceHref]] : []),
        ["expenses", `/demo/finance/expenses?month=${M1}`],
        ["partners", "/demo/finance/partners"],
        ...(state.partnerHref ? [["partner", state.partnerHref]] : []),
        ["costs", "/demo/finance/costs"],
        ["rates", "/demo/finance/rates"],
        ["reports", "/demo/finance/reports"],
        ["reports-snapshots", "/demo/finance/reports?tab=snapshots"],
        ["reports-export", "/demo/finance/reports?tab=export"],
        ["reports-history", "/demo/finance/reports?tab=history"],
        ["periods", `/demo/finance/periods?month=${M2}`],
        ["periods-m1", `/demo/finance/periods?month=${M1}`],
        ["settings", "/demo/finance/settings"],
        ["returns", "/demo/returns"],
        ...(state.returnHref ? [["return", state.returnHref]] : []),
      ];
      for (const [name, url] of screens) {
        await visit(e, url, ck, { name });
        const found = await e.evaluate(({ DATA, MARK }) => {
          const out = [];
          const root = document.querySelector("main") ?? document.body;
          const strip = (s) => {
            if (s.includes(MARK)) return "";
            let r = s;
            for (const d of DATA) r = r.split(d).join("");
            return r;
          };
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            const t = (n.textContent ?? "").trim();
            if (!t || n.parentElement?.closest("script, style, pre")) continue;
            if (/[А-Яа-яІіЇїЄєҐґ]/.test(strip(t))) out.push({ kind: "cyrillic", text: t.slice(0, 120) });
            if (/^[a-z][a-zA-Z0-9]*(\.[a-zA-Z0-9_]+){2,}$/.test(t)) out.push({ kind: "raw-key", text: t });
          }
          for (const el of root.querySelectorAll("[placeholder], [aria-label], [title]"))
            for (const a of ["placeholder", "aria-label", "title"]) {
              const v = el.getAttribute(a);
              if (v && /[А-Яа-яІіЇїЄєҐґ]/.test(strip(v))) out.push({ kind: `attr:${a}`, text: v.slice(0, 120) });
            }
          return out;
        }, { DATA, MARK: DEMO_DATA_MARK });
        const u = [...new Map(found.map((f) => [`${f.kind}|${f.text}`, f])).values()];
        if (u.length) i18nFindings.push({ screen: name, url, items: u.slice(0, 25), total: u.length });
        ck(u.length === 0, `${name}: ${u.length === 0 ? "translated" : `${u.length} suspicious: ${u.slice(0, 4).map((x) => `[${x.kind}] ${x.text}`).join(" ; ")}`}`);
        if (EN_EXTRA[name]) await EN_EXTRA[name](ck);
        await e.screenshot({ path: path.join(OUT, `en-${slug(name)}.png`), fullPage: true }).catch(() => {});
      }
    });
    await enCtx.close();
  }

  // ======================= ПРАЦІВНИК, ПК 1280 =======================
  if (part("staff")) {
    const S = { role: "staff", viewport: "1280x900" };
    const { ctx: staffCtx, page: s } = await rolePage("owner");
    s.__meta.role = "staff"; // роль перемикає елемент оболонки (як в E2E етапу 5)

    await step("switch role to staff via the shell control", S, s, async (ck) => {
      await go(s, "/demo/warehouse");
      await submitPost(s, s.getByRole("button", { name: /^Працівник$/ }).first());
      await go(s, "/demo/warehouse");
      ck((await s.locator("button[value=staff][aria-pressed=true]").count()) > 0, "staff role active");
    });

    await step("staff: every /demo/finance* route → 403 (documents, POST actions, export and sample resources)", S, s, async (ck) => {
      const docs = [
        "/demo/finance", "/demo/finance/pnl", "/demo/finance/orders", "/demo/finance/shipping", "/demo/finance/shipping/import",
        "/demo/finance/expenses", "/demo/finance/partners", "/demo/finance/costs", "/demo/finance/rates", "/demo/finance/reports",
        "/demo/finance/reports?tab=export", "/demo/finance/periods", "/demo/finance/settings",
        ...(state.invoiceHref ? [state.invoiceHref] : ["/demo/finance/shipping/invoices/00000000-0000-0000-0000-000000000000"]),
        ...(state.partnerHref ? [state.partnerHref] : ["/demo/finance/partners/00000000-0000-0000-0000-000000000000"]),
      ];
      await expecting(s, [403], async () => {
        for (const d of docs) {
          const r = await go(s, d);
          ck(r?.status() === 403, `${d} → 403 (${r?.status()})`);
          ck(!/грн|UAH|EUR/.test(await mainText(s)), `${d}: no amounts in the 403 page`);
        }
      });
      for (const res of [
        `/demo/finance/export?dataset=pnl&format=csv&from=${M1}&to=${M1_END}`,
        `/demo/finance/export?dataset=entries&format=xlsx&from=${M1}&to=${M1_END}`,
        `/demo/finance/export?dataset=accounting&format=xlsx`,
        `/demo/finance/shipping/sample?format=csv`,
        `/demo/finance/shipping/sample?format=xlsx`,
        `/demo/finance/pnl.data`,
      ]) {
        const r = await staffCtx.request.get(`${BASE}${res}`, { maxRedirects: 0 });
        const body = (await r.body()).toString("utf8");
        // 403: без файлу й без фінансових даних (у .data-відповіді лишаються лише дані оболонки: меню, роль).
        const leak = body.match(/грн|line_name|entry_id|order_number|"turnover"|"profitFact"|"netRevenue"|\d+[.,]\d{2};/);
        ck(r.status() === 403 && !/attachment/.test(r.headers()["content-disposition"] ?? "") && !leak, `${res} → 403, no file, no finance data (${r.status()}${leak ? ` leak: ${leak[0]}` : ""})`);
      }
      for (const [route, form] of [
        ["/demo/finance/expenses", { intent: "create", category: "advertising", amount: "1,00", currency: "UAH", dateMode: "single", expenseDate: TODAY, operationId: "00000000-0000-4000-8000-000000000001" }],
        ["/demo/finance/periods", { intent: "reopen", month: M2, reason: "x", expectedVersion: "1" }],
        ["/demo/finance/settings", { intent: "save", reason: "x" }],
        ["/demo/finance/reports", { intent: "save", kind: "month", from: M1, to: M1_END, currency: "UAH" }],
      ]) {
        const r = await staffCtx.request.post(`${BASE}${route}`, { form, headers: { Origin: ORIGIN }, maxRedirects: 0 });
        ck(r.status() === 403, `POST ${route} (${form.intent}) → 403 (${r.status()})`);
      }
    });

    await step("staff: «Аналітика» → warehouse analytics; no «Фінанси» in the menu; home without finance widget", S, s, async (ck) => {
      const r = await go(s, "/demo/analytics");
      ck(/\/demo\/warehouse\/analytics/.test(s.url()), `/demo/analytics redirects to warehouse analytics (${s.url().replace(BASE, "")}, ${r?.status()})`);
      await pageBasics(s, ck, "warehouse analytics");
      await visit(s, "/demo", ck, { name: "home" });
      ck((await s.locator('[data-testid="home-finance"]').count()) === 0, "no home-finance widget");
      ck((await s.locator('[data-kpi="home-turnover"], [data-kpi="home-profit"]').count()) === 0, "no turnover/profit tiles");
      ck((await s.locator('nav a[href="/demo/finance"]').count()) === 0, "no «Фінанси» link");
      ck((await s.locator('nav a[href="/demo/analytics"]').count()) === 0, "no business analytics link");
    });

    await step("staff: order card without the finance block; returns without amounts", S, s, async (ck) => {
      const href = state.cardOrder ? state.orders?.[state.cardOrder] : null;
      ck(Boolean(href), `order to open (${href})`);
      if (href) {
        await visit(s, href, ck, { name: "order detail" });
        ck((await s.locator(".ot-order-finance").count()) === 0, "no «Фінанси замовлення» block");
        ck(!/Фінанси замовлення|Прибуток|≈ Прогноз/.test(await mainText(s)), "no profit / forecast text on the order");
      }
      await visit(s, "/demo/returns", ck, { name: "returns" });
      if (state.returnHref) {
        await visit(s, state.returnHref, ck, { name: "return detail" });
        ck(!/\d,\d{2} (грн|EUR|USD|GBP|PLN)/.test(await mainText(s)), "return case without amounts");
      }
    });

    await step("staff: stage-5 cost pages (materials, production, batch, item, movements) show no costs or prices", S, s, async (ck) => {
      await go(s, "/demo/production?tab=all");
      const batch = await s.locator('main a[href*="/demo/production/"]').first().getAttribute("href").catch(() => null);
      await go(s, "/demo/warehouse");
      const item = await s.locator('main a[href*="/warehouse/items/"]').first().getAttribute("href").catch(() => null);
      const pages = [
        ["materials", "/demo/warehouse/materials"],
        ["production", "/demo/production?tab=all"],
        ...(batch ? [["production batch", batch]] : []),
        ...(item ? [["warehouse item", item]] : []),
        ["movements", "/demo/warehouse/movements"],
      ];
      ck(Boolean(batch) && Boolean(item), `batch (${batch}) and item (${item}) pages found`);
      for (const [name, url] of pages) {
        await visit(s, url, ck, { name });
        const t = await mainText(s);
        const hit = t.match(/.{0,40}(собіварт|₴|\bUAH\b|грн|ціна за|unit cost|cost per).{0,40}/i);
        ck(!hit, `${name}: no cost / price amounts (${hit?.[0] ?? "clean"})`);
      }
    });

    await step("staff: page text and HTML of allowed pages contain no finance words (whitelisted labels only)", S, s, async (ck) => {
      const WHITELIST = ["Колонки собівартості доступні лише власнику."];
      const FIN = /(^|[^а-яіїєґa-z])(прибут\p{L}*|оборот\p{L}*|собіварт\p{L}*|рентаб\p{L}*|марж\p{L}*|profit\w*|turnover|margin\w*|cogs)/iu;
      const href = state.cardOrder ? state.orders?.[state.cardOrder] : null;
      const pages = ["/demo", "/demo/orders", ...(href ? [href] : []), "/demo/warehouse", "/demo/warehouse/analytics", "/demo/warehouse/materials", "/demo/production?tab=all", "/demo/warehouse/movements", "/demo/picking", "/demo/returns", ...(state.returnHref ? [state.returnHref] : []), "/demo/problems"];
      for (const url of pages) {
        await visit(s, url, ck, { name: url, basics: false });
        let text = await mainText(s);
        let html = await s.content();
        for (const w of WHITELIST) {
          text = text.split(w).join("");
          html = html.split(w).join("");
        }
        const tHit = text.match(FIN);
        ck(!tHit, `${url}: visible text without finance words (${tHit ? text.slice(Math.max(0, tHit.index - 30), tHit.index + 40) : "clean"})`);
        // Без розмітки оформлення (атрибути style, <style>, підключення скриптів і стилів) — шукаємо лише в даних і тексті.
        const plain = html
          .replace(/<script[^>]*src=[^>]*><\/script>/g, "")
          .replace(/<link[^>]*>/g, "")
          .replace(/<style[\s\S]*?<\/style>/g, "")
          .replace(/ style="[^"]*"/g, "");
        const hHit = plain.match(FIN);
        ck(!hHit, `${url}: HTML (incl. loader data) without finance words (${hHit ? plain.slice(Math.max(0, hHit.index - 40), hHit.index + 40).replace(/\s+/g, " ") : "clean"})`);
      }
    });
    await staffCtx.close();
  }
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
if (part("phones") && !process.env.E2E_SKIP_PHONES)
  results.push({
    name: "tap targets ≥ 24×24 px on phones",
    viewport: "phones",
    role: "all",
    status: tapFindings.length === 0 ? "pass" : "fail",
    checks: 1,
    details: tapFindings.length === 0 ? "none" : tapFindings.slice(0, 8).map((f) => `${f.role} ${f.viewport} ${f.screen}: ${f.count} (${f.sample.map((x) => `${x.tag}«${x.name}» ${x.w}×${x.h}`).join(", ")})`).join(" | "),
  });

const failed = results.filter((r) => r.status === "fail");
const totalChecks = results.reduce((a, r) => a + (r.checks ?? 0), 0);
const report = {
  base: BASE,
  finishedAt: new Date().toISOString(),
  durationSec: Math.round((Date.now() - started) / 1000),
  months: { M2, M1, M0 },
  summary: { steps: results.length, passed: results.length - failed.length, failed: failed.length, checks: totalChecks },
  results,
  recomputations,
  pageIssues,
  i18nFindings,
  tapFindings,
};
fs.writeFileSync(path.join(OUT, "e2e-stage6-report.json"), JSON.stringify(report, null, 2));
console.log(`\n${results.length - failed.length}/${results.length} steps passed (${totalChecks} checks, ${report.durationSec} s). Report: ${path.resolve(OUT, "e2e-stage6-report.json")}`);
for (const f of failed) console.log(`  ✗ [${f.role} ${f.viewport}] ${f.name}: ${f.details}`);
process.exit(failed.length ? 1 : 0);
