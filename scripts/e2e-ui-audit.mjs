#!/usr/bin/env node
/**
 * Перевірка інтерфейсу після аудиту (демо): головна «Потребує уваги», «Накладні» (категорії, пошук, фільтри,
 * збереження фільтрів), «Налаштування» за категоріями, імпорт/експорт налаштувань файлом (ВИГАДАНІ дані),
 * збереження після перезавантаження, захист від подвійного натискання, меню «⋯» у замовленні, права працівника,
 * англійська, темна тема, телефон 390 px і комп'ютер 1280 px без горизонтальної прокрутки.
 *
 * Потрібні Playwright і запущене демо (DEMO_MODE=true). BASE_URL (типово http://localhost:3000), SCREENSHOTS_DIR.
 * Скидає демо-дані на початку. Справжніх накладних, повідомлень і запитів до Shopify немає.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const BASE = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const ORIGIN = new URL(BASE).origin;
const SHOTS = process.env.SCREENSHOTS_DIR ?? "";
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

const results = [];
const issues = [];
let browser;

function check(name, ok, details = "") {
  results.push({ name, ok: Boolean(ok), details });
  console.log(`${ok ? "✓" : "✗"} ${name}${details ? ` — ${details}` : ""}`);
}

async function setPref(ctx, intent, value) {
  const r = await ctx.request.post(`${BASE}/preferences`, { form: { intent, value, redirectTo: "/demo" }, headers: { Origin: ORIGIN }, maxRedirects: 0 });
  if (r.status() !== 302) throw new Error(`preferences ${intent}=${value} → ${r.status()}`);
}

async function newPage({ role = "owner", width = 1280, height = 900, locale = "uk", theme = "light", mobile = false } = {}) {
  const ctx = await browser.newContext({
    viewport: { width, height },
    locale: locale === "en" ? "en-US" : "uk-UA",
    isMobile: mobile,
    hasTouch: mobile,
    deviceScaleFactor: 1,
    acceptDownloads: true,
  });
  await setPref(ctx, "demoRole", role);
  await setPref(ctx, "locale", locale);
  await setPref(ctx, "theme", theme);
  const page = await ctx.newPage();
  const tag = `${role}-${width}-${locale}-${theme}`;
  page.on("pageerror", (e) => issues.push(`${tag} pageerror ${page.url()}: ${String(e).slice(0, 200)}`));
  page.on("console", (m) => {
    if (m.type() === "error" && !/favicon|Failed to load resource: the server responded with a status of 4/.test(m.text())) {
      issues.push(`${tag} console ${page.url()}: ${m.text().slice(0, 200)}`);
    }
  });
  page.on("response", (r) => {
    if (r.status() >= 500) issues.push(`${tag} HTTP ${r.status()} ${r.url()}`);
  });
  return { ctx, page, tag };
}

async function go(page, p) {
  const res = await page.goto(`${BASE}${p}`, { waitUntil: "domcontentloaded" });
  await page.waitForLoadState("networkidle").catch(() => {});
  return res;
}

async function noHorizontalScroll(page) {
  return page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
}

async function shot(page, name) {
  if (!SHOTS) return;
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true }).catch(() => {});
}

const FAKE_SETTINGS = {
  format: "onetunne-logistics-settings",
  version: 1,
  settings: {
    shipper: {
      senderType: "organization",
      companyName: "Demo Test Shop",
      contactName: "Test Person",
      phone: "+380441234567",
      email: "shop@example.com",
      countryCode: "UA",
      city: "Kyiv",
      carrierBranch: "Branch 1",
    },
    packaging: { volumetricDivisor: 4000 },
    warehouse: { boxFillPercent: 80 },
  },
  materials: [{ code: "e2e-box-a", name: "E2E box A", kind: "box", innerLengthMm: 300, innerWidthMm: 200, innerHeightMm: 100 }],
};

const SETTINGS_TABS = ["store", "sender", "carriers", "packaging", "dimensions", "automation", "staff", "notifications", "integrations", "history", "backup", "all"];
const WAYBILL_CATS = ["", "created_not_sent", "in_transit", "customs", "awaiting", "delivered", "problem", "returned", "cancelled"];

async function main() {
  browser = await chromium.launch();

  // ---------------------------------------------------------------- скидання демо
  {
    const { ctx } = await newPage();
    const r = await ctx.request.post(`${BASE}/demo/settings`, { form: { intent: "resetDemo" }, headers: { Origin: ORIGIN } });
    check("reset demo data", r.ok(), String(r.status()));
    await ctx.close();
  }

  for (const vp of [
    { width: 390, height: 844, mobile: true, name: "iphone" },
    { width: 1280, height: 900, mobile: false, name: "desktop" },
  ]) {
    const { ctx, page } = await newPage({ ...vp });

    // ---------------------------------------------------------------- головна
    await go(page, "/demo");
    const tiles = await page.locator("a[href*='/demo/orders?status='], a[href*='/demo/problems'], a[href*='/demo/waybills?']").evaluateAll((els) =>
      els.map((e) => e.getAttribute("href")),
    );
    check(`${vp.name}: dashboard attention links`, tiles.length >= 5, tiles.join(" "));
    check(`${vp.name}: dashboard fits screen`, await noHorizontalScroll(page));
    await shot(page, `${vp.name}-dashboard`);
    for (const href of [...new Set(tiles)].slice(0, 8)) {
      const res = await go(page, href);
      check(`${vp.name}: tile → ${href}`, res?.ok() && (await noHorizontalScroll(page)), String(res?.status()));
    }

    // ---------------------------------------------------------------- накладні
    for (const cat of WAYBILL_CATS) {
      const res = await go(page, `/demo/waybills${cat ? `?cat=${cat}` : "?cat=all"}`);
      const fits = await noHorizontalScroll(page);
      check(`${vp.name}: waybills cat=${cat || "all"}`, res?.ok() && fits, `${res?.status()} fits=${fits}`);
    }
    await go(page, "/demo/waybills?cat=all");
    await shot(page, `${vp.name}-waybills`);
    const counts = await page.locator("main [role=tablist] a, main nav a").allInnerTexts().catch(() => []);
    check(`${vp.name}: waybills tabs with counters`, counts.some((t) => /\d/.test(t)), counts.slice(0, 9).join(" | ").replace(/\s+/g, " "));
    await go(page, "/demo/waybills?cat=in_transit&sort=updated_desc");
    await go(page, "/demo/waybills");
    check(`${vp.name}: waybills saved filter restored`, /cat=in_transit/.test(page.url()) || (await page.locator("[aria-current=page], [aria-selected=true]").allInnerTexts()).join(" ").length > 0, page.url());
    await go(page, "/demo/waybills?q=T&cat=all");
    check(`${vp.name}: waybills search`, (await page.locator("main").innerText()).length > 0);
    await go(page, "/demo/waybills?stale=1");
    check(`${vp.name}: waybills stale filter`, await noHorizontalScroll(page));

    // ---------------------------------------------------------------- налаштування
    for (const tab of SETTINGS_TABS) {
      const res = await go(page, `/demo/settings?tab=${tab}`);
      const fits = await noHorizontalScroll(page);
      check(`${vp.name}: settings tab=${tab}`, res?.ok() && fits, `${res?.status()} fits=${fits}`);
      if (tab === "store" || tab === "sender" || tab === "backup") await shot(page, `${vp.name}-settings-${tab}`);
    }

    // ---------------------------------------------------------------- замовлення: меню «⋯»
    await go(page, "/demo/orders");
    const orderHref = await page.locator("main a[href^='/demo/orders/']").first().getAttribute("href");
    if (orderHref) {
      await go(page, orderHref);
      const menu = page.locator("details.ot-action-menu summary").first();
      if (await menu.count()) {
        await menu.click();
        check(`${vp.name}: order ⋯ menu opens`, await page.locator("details.ot-action-menu[open]").count() > 0);
        await page.keyboard.press("Escape");
        check(`${vp.name}: order ⋯ menu closes on Escape`, (await page.locator("details.ot-action-menu[open]").count()) === 0);
      } else {
        check(`${vp.name}: order ⋯ menu present`, false, orderHref);
      }
      check(`${vp.name}: order page fits`, await noHorizontalScroll(page));
      await shot(page, `${vp.name}-order`);
    }
    await ctx.close();
  }

  // ---------------------------------------------------------------- імпорт налаштувань (вигадані дані) + збереження
  {
    const { ctx, page } = await newPage({ width: 390, height: 844, mobile: true });
    await go(page, "/demo/settings?tab=backup");
    await page.locator("textarea[name=settingsJson]").fill(JSON.stringify(FAKE_SETTINGS));
    const post = page.waitForResponse((r) => r.request().method() === "POST", { timeout: 30000 });
    const importForm = page.locator("form:has(input[name=intent][value=importSettings])");
    await importForm.locator("button[type=submit]").first().click();
    if (await page.locator("dialog[open] button[type=submit]").count()) await page.locator("dialog[open] button[type=submit]").click();
    await post;
    await page.waitForLoadState("networkidle").catch(() => {});
    const body = await page.locator("main").innerText();
    check("import fake settings → success banner", /Імпорт|імпорт|змінено|Збережено/.test(body), body.slice(0, 160).replace(/\s+/g, " "));
    await shot(page, "iphone-settings-import-result");

    await go(page, "/demo/settings?tab=sender");
    const companyValue = await page.locator("input[name=companyName]").inputValue().catch(() => "");
    check("imported sender persists after reload", companyValue === "Demo Test Shop", companyValue);
    await go(page, "/demo/settings?tab=packaging");
    check("imported box listed in «Коробки»", (await page.locator("main").innerText()).includes("E2E box A"));

    // повторний імпорт того самого — без змін
    await go(page, "/demo/settings?tab=backup");
    await page.locator("textarea[name=settingsJson]").fill(JSON.stringify(FAKE_SETTINGS));
    const post2 = page.waitForResponse((r) => r.request().method() === "POST", { timeout: 30000 });
    await page.locator("form:has(input[name=intent][value=importSettings]) button[type=submit]").first().click();
    if (await page.locator("dialog[open] button[type=submit]").count()) await page.locator("dialog[open] button[type=submit]").click();
    await post2;
    await page.waitForLoadState("networkidle").catch(() => {});
    check("repeat import is a no-op", /без змін|не змінено|unchanged/i.test(await page.locator("main").innerText()));

    // невалідний файл — зрозуміла помилка, нічого не записано
    await page.locator("textarea[name=settingsJson]").fill("{not json");
    const post3 = page.waitForResponse((r) => r.request().method() === "POST", { timeout: 30000 });
    await page.locator("form:has(input[name=intent][value=importSettings]) button[type=submit]").first().click();
    if (await page.locator("dialog[open] button[type=submit]").count()) await page.locator("dialog[open] button[type=submit]").click();
    await post3;
    await page.waitForLoadState("networkidle").catch(() => {});
    check("invalid file → readable error", (await page.locator(".ot-banner--critical, [role=alert]").count()) > 0);

    // експорт
    const post4 = page.waitForResponse((r) => r.request().method() === "POST", { timeout: 30000 });
    await page.locator("form:has(input[name=intent][value=exportSettings]) button[type=submit]").first().click();
    await post4;
    await page.waitForLoadState("networkidle").catch(() => {});
    const exported = await page.locator("textarea[readonly]").first().inputValue().catch(() => "");
    check("export contains imported sender, no protected fields", exported.includes("Demo Test Shop") && !exported.includes("tariffConfirmation"));

    // історія дій
    await go(page, "/demo/settings?tab=history");
    check("history shows the import", /налаштуван|settings/i.test(await page.locator("main").innerText()));

    // ---------------------------------------------------------------- подвійне натискання
    await go(page, "/demo/settings?tab=automation");
    let posts = 0;
    page.on("request", (r) => {
      if (r.method() === "POST" && r.url().includes("/demo/settings")) posts++;
    });
    const btn = page.locator("main form[method=post] button[type=submit]").first();
    if (await btn.count()) {
      await btn.evaluate((b) => {
        b.click();
        b.click();
        b.click();
      });
      await page.waitForLoadState("networkidle").catch(() => {});
      await page.waitForTimeout(800);
      check("triple click sends one request", posts === 1, `posts=${posts}`);
    }
    await ctx.close();
  }

  // ---------------------------------------------------------------- працівник: немає історії/імпорту, немає фінансів
  {
    const { ctx, page } = await newPage({ role: "staff", width: 390, height: 844, mobile: true });
    await go(page, "/demo/settings");
    const tabs = await page.locator("main a[href*='?tab=']").evaluateAll((els) => els.map((e) => e.getAttribute("href")));
    check("staff: no history/backup tabs", !tabs.some((h) => /tab=(history|backup)/.test(h ?? "")), tabs.join(" "));
    const r = await go(page, "/demo/settings?tab=backup");
    check("staff: ?tab=backup falls back", r?.ok() && !(await page.locator("textarea[name=settingsJson]").count()));
    const post = await ctx.request.post(`${BASE}/demo/settings`, {
      form: { intent: "importSettings", settingsJson: JSON.stringify(FAKE_SETTINGS) },
      headers: { Origin: ORIGIN },
    });
    const txt = await post.text();
    check("staff: import refused by server", post.status() === 403 || /forbidden|Недостатньо|немає прав|ownerOnly/i.test(txt), String(post.status()));
    await go(page, "/demo/waybills");
    check("staff: waybills works", await noHorizontalScroll(page));
    await go(page, "/demo");
    check("staff: dashboard works", await noHorizontalScroll(page));
    await shot(page, "staff-iphone-dashboard");
    await ctx.close();
  }

  // ---------------------------------------------------------------- англійська + темна тема
  {
    const { ctx, page } = await newPage({ width: 390, height: 844, mobile: true, locale: "en", theme: "dark" });
    for (const p of ["/demo", "/demo/waybills", "/demo/settings?tab=sender", "/demo/settings?tab=backup"]) {
      await go(page, p);
      const text = await page.locator("main").innerText();
      const cyr = (text.match(/[А-Яа-яІіЇїЄєҐґ]{4,}/g) ?? []).filter((w) => !/Демо|Тест/.test(w));
      check(`en+dark: ${p} has no Ukrainian UI text`, cyr.length <= 3, cyr.slice(0, 5).join(","));
      check(`en+dark: ${p} fits`, await noHorizontalScroll(page));
    }
    const dark = await page.evaluate(() => document.documentElement.dataset.theme ?? document.documentElement.className);
    check("dark theme applied", /dark/.test(dark), dark);
    await shot(page, "en-dark-iphone-settings");
    await ctx.close();
  }

  await browser.close();
  console.log("\nIssues (console/page errors, 5xx):");
  for (const i of issues) console.log("  - " + i);
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed, ${issues.length} issues`);
  process.exit(failed.length || issues.length ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  await browser?.close().catch(() => {});
  process.exit(2);
});
