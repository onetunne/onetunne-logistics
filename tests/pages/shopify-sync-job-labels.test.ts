/**
 * «Синхронізація Shopify» → «Фонові завдання» (крок S4b, F2): назви завдань етапів 3–6 (склад, фінанси, курси) —
 * зрозумілою мовою uk/en, а не технічні `finance.sync_order`; невідомий тип — технічна назва як запасний варіант.
 * Повнота — за справжнім реєстром обробників робочого середовища (productionJobHandlers) і переліком ланцюжків: новий тип
 * завдання без перекладу ламає тест. Реєстр назв (modules/jobs/labels.ts) потрапляє в клієнтську збірку — лише з
 * клієнт-безпечних модулів (не *.server).
 * Стан фонової роботи: чи працює обробник, останній успіх і наступний запуск кожного завдання за розкладом, стан словами.
 * Робочий режим без Shopify (контекст запиту підмінено). Дані вигадані.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { appLeases, jobs, shopInstallations } from "~/db/schema";
import { DICTIONARIES } from "~/i18n";
import { formatDateTime } from "~/lib/format";
import { AUTOCONFIG_JOB } from "~/modules/autoconfig/jobs";
import { FINANCE_JOB } from "~/modules/finance/jobs";
import { INVENTORY_SYNC_JOB } from "~/modules/inventory-sync/jobs";
import { JOB_WORKER_LEASE } from "~/modules/jobs/lease.server";
import { JOB_SUPERSEDED_ERROR_PREFIX } from "~/modules/jobs/queue.server";
import { RECURRING_CHAINS } from "~/modules/jobs/recurring";
import { MONITORING_JOB } from "~/modules/monitoring/jobs";
import { JOB } from "~/modules/shopify-sync/jobs";
import { SHIPMENTS_JOB } from "~/modules/shipments/jobs";
import { productionJobHandlers, type ProductionRuntime } from "~/server/production-runtime.server";
import type { RequestContext } from "~/server/types";
import { OWNER, createTestEnv, type TestEnv } from "../helpers";
import { renderPage } from "../stage6/analytics/render";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

let env: TestEnv;
let page: typeof import("~/pages/shopify-sync");
beforeAll(async () => {
  env = await createTestEnv({ seed: false });
  page = await import("~/pages/shopify-sync");
  await env.handle.db.insert(shopInstallations).values({ shop: "ot-job-labels.myshopify.com", scopes: "write_orders" });
});
afterAll(async () => {
  await env.close();
});

/** Усі типи завдань робочого середовища й усі ланцюжки. Обробники лише створюються — нічого не запускається. */
function registeredJobTypes(): string[] {
  const runtime = { handle: env.handle, carriers: env.ctx(OWNER).carriers, shopify: env.ctx(OWNER).shopify } as unknown as ProductionRuntime;
  return [...new Set([...Object.keys(productionJobHandlers(runtime)), ...RECURRING_CHAINS.map((c) => c.type)])].sort();
}

/** Видима розмітка сторінки (без даних гідратації, де тип завдання — дані loader). */
async function visibleHtml(locale: "uk" | "en", now = new Date()): Promise<string> {
  m.ctx = { ...env.ctx(OWNER), mode: "production", basePath: "/app", locale, now: () => now } as RequestContext;
  const r = await renderPage(page as never, "http://localhost/app/shopify-sync", { actor: OWNER, locale, basePath: "/app", path: "shopify-sync" });
  expect(r.status).toBe(200);
  return r.html.replace(/<script[\s\S]*?<\/script>/g, " ");
}

describe("background job labels", () => {
  it("every job type registered in production has a uk and an en label; an unknown type → null (raw name shown)", () => {
    const types = registeredJobTypes();
    expect(types).toEqual(
      expect.arrayContaining([
        ...Object.values(JOB),
        ...Object.values(INVENTORY_SYNC_JOB),
        ...Object.values(FINANCE_JOB),
        ...Object.values(MONITORING_JOB),
        ...Object.values(SHIPMENTS_JOB),
      ]),
    );
    const missing: string[] = [];
    for (const type of types) {
      const key = page.jobTypeKey(type);
      if (!key) {
        missing.push(`${type}: no key`);
        continue;
      }
      for (const locale of ["uk", "en"] as const) {
        const label = DICTIONARIES[locale][`shopify.jobs.type.${key}`];
        if (!label) missing.push(`${type}: ${locale}`);
        else if (label.includes(type)) missing.push(`${type}: ${locale} label is the raw type`);
      }
      expect(DICTIONARIES.uk[`shopify.jobs.type.${key}`]).not.toBe(DICTIONARIES.en[`shopify.jobs.type.${key}`]);
    }
    expect(missing).toEqual([]);
    // Ключі різних реєстрів не перетинаються (shopify.sync_order ≠ finance.sync_order).
    expect(page.jobTypeKey(JOB.syncOrder)).toBe("syncOrder");
    expect(page.jobTypeKey(FINANCE_JOB.syncOrder)).toBe("finance.syncOrder");
    expect(page.jobTypeKey(INVENTORY_SYNC_JOB.push)).toBe("inventory.push");
    expect(page.jobTypeKey("custom.unknown_job")).toBeNull();
  });

  it("the stuck «creating» check (production runtime handler) has its own uk/en label", () => {
    expect(page.jobTypeKey(SHIPMENTS_JOB.reconcileStuck)).toBe("shipments.reconcileStuck");
    for (const locale of ["uk", "en"] as const) {
      const label = DICTIONARIES[locale]["shopify.jobs.type.shipments.reconcileStuck"];
      expect(label).toBeTruthy();
      expect(label).not.toContain(SHIPMENTS_JOB.reconcileStuck);
    }
  });

  it("the automatic settings job has its uk/en label", () => {
    expect(page.jobTypeKey(AUTOCONFIG_JOB.run)).toBe("settings.run");
    expect(DICTIONARIES.uk["shopify.jobs.type.settings.run"]).toBe("Автоматичне заповнення налаштувань");
    expect(DICTIONARIES.en["shopify.jobs.type.settings.run"]).toBe("Automatic settings");
  });

  it("jobTypeKey is a page export (kept in the client bundle): its registries come from client-safe modules, not *.server", () => {
    // Інакше `react-router build` падає: «Server-only module referenced by client» (експорт сторінки → sync.server).
    for (const file of ["app/modules/jobs/labels.ts", "app/modules/jobs/recurring.ts"]) {
      const src = readFileSync(resolve(process.cwd(), file), "utf8");
      const from = [...src.matchAll(/^import\s[^"]*"([^"]+)"/gm)].map((mm) => mm[1]!);
      expect(from.length, file).toBeGreaterThanOrEqual(6);
      for (const path of from) expect(path, file).not.toMatch(/\.server$/);
    }
    expect(readFileSync(resolve(process.cwd(), "app/pages/shopify-sync.tsx"), "utf8")).toContain('import { jobTypeKey } from "~/modules/jobs/labels";');
  });

  for (const locale of ["uk", "en"] as const) {
    it(`${locale}: failed finance, FX and stock jobs are shown by name; an unknown type keeps its raw name`, async () => {
      await env.handle.db.delete(jobs);
      await env.handle.db.insert(jobs).values([
        { type: FINANCE_JOB.syncOrder, status: "dead", attempts: 6, lastError: "ACCESS_DENIED" },
        { type: FINANCE_JOB.fxFetch, status: "dead", attempts: 4, lastError: "timeout" },
        { type: INVENTORY_SYNC_JOB.push, status: "dead", attempts: 6, lastError: "boom" },
        { type: "custom.unknown_job", status: "dead", attempts: 1, lastError: "boom" },
      ]);
      const html = await visibleHtml(locale);
      const d = DICTIONARIES[locale];
      for (const key of ["finance.syncOrder", "finance.fxFetch", "inventory.push"]) expect(html, key).toContain(d[`shopify.jobs.type.${key}`]!);
      expect(html).toContain("custom.unknown_job");
      for (const raw of [FINANCE_JOB.syncOrder, FINANCE_JOB.fxFetch, INVENTORY_SYNC_JOB.push]) expect(html, raw).not.toContain(raw);
      expect(html).not.toContain("shopify.jobs.type.");
    });
  }
});

describe("the state of background work on the page", () => {
  const NOW = new Date("2026-12-28T12:00:00.000Z");
  const MIN = 60_000;
  const ago = (ms: number) => new Date(NOW.getTime() - ms);
  const later = (ms: number) => new Date(NOW.getTime() + ms);
  const text = (html: string) =>
    html
      .replace(/<!-- -->/g, "")
      .replace(/<[^>]+>/g, "|")
      .replace(/&#x27;/g, "'")
      .replace(/(\|\s*)+/g, "|");

  beforeEach(async () => {
    await env.handle.db.delete(jobs);
    await env.handle.db.delete(appLeases);
  });

  /** Усі ланцюжки чекають наступного запуску після успіху година тому. */
  async function healthyChains(except: readonly string[] = []) {
    await env.handle.db.insert(jobs).values(
      RECURRING_CHAINS.filter((c) => !except.includes(c.type)).flatMap((c) => [
        { type: c.type, status: "succeeded" as const, updatedAt: ago(60 * MIN) },
        { type: c.type, status: "queued" as const, runAt: later(30 * MIN) },
      ]),
    );
  }
  const lease = (renewedAt: Date, expiresAt: Date) =>
    env.handle.db.insert(appLeases).values({ name: JOB_WORKER_LEASE, holder: "wl-secret-holder", renewedAt, expiresAt });

  for (const locale of ["uk", "en"] as const) {
    it(`${locale}: working — one line, every scheduled job by name with the last success and the next run (Kyiv time)`, async () => {
      await lease(ago(5_000), later(25_000));
      await healthyChains();
      const html = await visibleHtml(locale, NOW);
      const d = DICTIONARIES[locale];
      const seen = text(html);
      expect(seen).toContain(`|${d["shopify.jobs.worker.running"]}|${d["shopify.jobs.worker.runningHelp"]!.replace("{seconds}", "5")}|`);
      expect(seen).toContain(d["shopify.jobs.schedule"]!.replace("{count}", String(RECURRING_CHAINS.length)));
      expect(seen).not.toContain(d["shopify.jobs.troubled"]!.split("{")[0]!);
      for (const { type } of RECURRING_CHAINS) {
        expect(seen, type).toContain(d[`shopify.jobs.type.${page.jobTypeKey(type)}`]!);
        expect(seen, type).not.toContain(type);
      }
      // 11:00 UTC = 13:00 у Києві (взимку), 12:30 UTC = 14:30.
      expect(formatDateTime(ago(60 * MIN), locale)).toContain("13:00");
      expect(seen).toContain(formatDateTime(ago(60 * MIN), locale));
      expect(seen).toContain(formatDateTime(later(30 * MIN), locale));
      // Вимкнене й порожнє — словами, без тривоги; дат у вимкненого немає.
      const row = (type: string) => seen.split(d[`shopify.jobs.type.${page.jobTypeKey(type)}`]!)[1]!.split(d["shopify.jobs.col.name"]!)[0]!;
      const dash = `|${d["shopify.jobs.state.off"]}|${d["shopify.jobs.col.lastOk"]}|—|${d["shopify.jobs.col.next"]}|—|`;
      expect(row(FINANCE_JOB.fxFetchScheduled)).toContain(dash);
      expect(row(INVENTORY_SYNC_JOB.push)).toContain(dash);
      expect(row(JOB.trackingPoll)).toContain(d["shopify.jobs.note.idle"]);
      expect(row(JOB.trackingPoll)).toContain(d["shopify.jobs.state.idle"]);
      expect(html).not.toMatch(/shopify\.jobs\.|wl-secret-holder/);
    });
  }

  it("a failed, a late and a lost job stand first with a plain explanation; the reason of the failure is shown", async () => {
    await lease(ago(5_000), later(25_000));
    const broken = [JOB.commandsPurge, MONITORING_JOB.detect, JOB.scheduledCatalogSync];
    await healthyChains(broken);
    await env.handle.db.insert(jobs).values([
      { type: JOB.commandsPurge, status: "failed", lastError: `${JOB_SUPERSEDED_ERROR_PREFIX}Connection terminated`, updatedAt: ago(MIN) },
      { type: JOB.commandsPurge, status: "queued", runAt: later(MIN) },
      { type: MONITORING_JOB.detect, status: "queued", runAt: ago(20 * MIN) },
    ]);
    const seen = text(await visibleHtml("uk", NOW));
    const d = DICTIONARIES.uk;
    expect(seen).toContain(`|${d["shopify.jobs.troubled"]!.replace("{count}", "3")}|`);
    expect(seen).toContain(`|${d["shopify.jobs.scheduleRest"]!.replace("{count}", String(RECURRING_CHAINS.length - 3))}|`);
    const position = (type: string) => seen.indexOf(d[`shopify.jobs.type.${page.jobTypeKey(type)}`]!);
    const healthy = RECURRING_CHAINS.filter((c) => !broken.includes(c.type as never)).map((c) => position(c.type));
    for (const type of broken) expect(position(type), type).toBeLessThan(Math.min(...healthy));
    expect(seen).toContain(`Остання невдала спроба: ${formatDateTime(ago(MIN), "uk")}. Причина: Connection terminated`);
    expect(seen).not.toContain(JOB_SUPERSEDED_ERROR_PREFIX.trim());
    for (const state of ["failing", "late", "missing"]) expect(seen, state).toContain(`|${d[`shopify.jobs.state.${state}`]}|`);
    for (const state of ["late", "missing"]) expect(seen, state).toContain(d[`shopify.jobs.note.${state}`]);
  });

  it("stopped and never started: one plain line with the last sign of life instead of a list of late jobs", async () => {
    await lease(ago(3 * 60 * MIN), ago(3 * 60 * MIN - 30_000));
    await env.handle.db.insert(jobs).values(RECURRING_CHAINS.map((c) => ({ type: c.type, status: "queued" as const, runAt: ago(2 * 60 * MIN) })));
    const d = DICTIONARIES.uk;
    const stopped = text(await visibleHtml("uk", NOW));
    expect(stopped).toContain(`|Зупинено|Останній знак життя: ${formatDateTime(ago(3 * 60 * MIN), "uk")}.`);
    // Причина одна — обробник; окремі завдання — у згорнутому переліку.
    expect(stopped).not.toContain(d["shopify.jobs.troubled"]!.split("{")[0]!);
    expect(stopped).toContain(`|${d["shopify.jobs.schedule"]!.replace("{count}", String(RECURRING_CHAINS.length))}|`);
    expect(stopped).toContain(`|${d["shopify.jobs.state.late"]}|`);
    await env.handle.db.delete(appLeases);
    expect(text(await visibleHtml("uk", NOW))).toContain(`|Ще не запускалося|${d["shopify.jobs.worker.neverHelp"]}|`);
  });
});
