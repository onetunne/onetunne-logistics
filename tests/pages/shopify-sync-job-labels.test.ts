/**
 * «Синхронізація Shopify» → «Фонові завдання» (крок S4b, F2): назви завдань етапів 3–6 (склад, фінанси, курси) —
 * зрозумілою мовою uk/en, а не технічні `finance.sync_order`; невідомий тип — технічна назва як запасний варіант.
 * Повнота — за справжнім реєстром обробників (createSyncHandlers): новий тип завдання без перекладу ламає тест.
 * jobTypeKey — експорт сторінки (у клієнтській збірці): реєстри — лише з клієнт-безпечних модулів (не *.server).
 * Робочий режим без Shopify (контекст запиту підмінено). Дані вигадані.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { jobs, shopInstallations } from "~/db/schema";
import { DICTIONARIES } from "~/i18n";
import { FINANCE_JOB } from "~/modules/finance/jobs";
import { INVENTORY_SYNC_JOB } from "~/modules/inventory-sync/jobs";
import { createSyncHandlers } from "~/modules/shopify-sync/handlers.server";
import { JOB } from "~/modules/shopify-sync/jobs";
import { SHIPMENTS_JOB } from "~/modules/shipments/jobs";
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

/** Усі типи завдань, які обробляє фоновий обробник (етапи 2–6). Обробники лише створюються — нічого не запускається. */
function registeredJobTypes(): string[] {
  const handlers = createSyncHandlers({ db: env.handle.db, serviceContext: () => env.ctx(OWNER), admin: async () => ({}) as never });
  return Object.keys(handlers).sort();
}

describe("background job labels", () => {
  it("every registered job type (stages 2–6) has a uk and an en label; an unknown type → null (raw name shown)", () => {
    const types = registeredJobTypes();
    expect(types).toEqual(expect.arrayContaining([...Object.values(JOB), ...Object.values(INVENTORY_SYNC_JOB), ...Object.values(FINANCE_JOB)]));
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

  it("jobTypeKey is a page export (kept in the client bundle): its registries come from client-safe modules, not *.server", () => {
    // Інакше `react-router build` падає: «Server-only module referenced by client» (експорт сторінки → sync.server).
    const src = readFileSync(resolve(process.cwd(), "app/pages/shopify-sync.tsx"), "utf8");
    for (const name of ["JOB", "INVENTORY_SYNC_JOB", "FINANCE_JOB"]) {
      const from = [...src.matchAll(/import\s*\{([^}]*)\}\s*from\s*"([^"]+)"/g)].filter((mm) => mm[1]!.split(",").some((n) => n.trim() === name)).map((mm) => mm[2]!);
      expect(from, name).toHaveLength(1);
      expect(from[0], name).not.toMatch(/\.server$/);
    }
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
      m.ctx = { ...env.ctx(OWNER), mode: "production", basePath: "/app", locale } as RequestContext;
      const r = await renderPage(page as never, "http://localhost/app/shopify-sync", { actor: OWNER, locale, basePath: "/app", path: "shopify-sync" });
      expect(r.status).toBe(200);
      // Видима розмітка (без даних гідратації, де тип завдання — дані loader).
      const html = r.html.replace(/<script[\s\S]*?<\/script>/g, " ");
      const d = DICTIONARIES[locale];
      for (const key of ["finance.syncOrder", "finance.fxFetch", "inventory.push"]) expect(html, key).toContain(d[`shopify.jobs.type.${key}`]!);
      expect(html).toContain("custom.unknown_job");
      for (const raw of [FINANCE_JOB.syncOrder, FINANCE_JOB.fxFetch, INVENTORY_SYNC_JOB.push]) expect(html, raw).not.toContain(raw);
      expect(html).not.toContain("shopify.jobs.type.");
    });
  }
});
