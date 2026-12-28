/**
 * Етап 6, WP12b (крок S3): інваріант I11 (§20.2, §14.1–§14.2) на КОЖНІЙ сторінці застосунку через СПРАВЖНІЙ обробник
 * запитів React Router (документи з даними loader-ів, `.data`, дії) — маршрути беруться з app/routes.ts (нова сторінка
 * потрапляє в перевірку автоматично):
 *  - працівник із УСІМА делегованими правами (STAFF_FULL) і ПІДРОБЛЕНИЙ працівник із тими самими правами + finance.view +
 *    finance.manage (роль staff; обхід resolvePermissions — справжній підроблений актор, а не makeActor, який
 *    відкидає права лише власника): кожен `/finance/*` (зокрема ресурсні export / sample і динамічні partners/:id,
 *    shipping/invoices/:id) → 403 (документ, `.data`, POST) без жодної суми; `/analytics` → переадресація на аналітику складу;
 *  - на кожній іншій сторінці (головна, картка замовлення, повернення, склад, виробництво, матеріали, аналітика складу,
 *    експорт складу…) підроблений працівник отримує РІВНО ті самі дані loader-а, що й звичайний працівник (дозвіл
 *    finance.view без ролі власника нічого не відкриває: ні собівартості, ні вартості запасів, ні прапорців керування
 *    фінансами); у даних працівника немає жодної вигаданої суми фінансів (собівартість, упаковка, доставка, реклама) і
 *    ключі /(profit|прибут|cogs|собіварт|margin|rentab|рентаб|revenue|оборот|turnover)/i не мають значень;
 *  - контроль (щоб перевірка не була порожньою): власник бачить суми; сторінки собівартості етапу 5 у власника інші.
 * Дані: демо етапу 5 (seedDemoData) + замовлення з фактами (справжній WP4) + витрата (WP6) + випадок повернення (WP9).
 * PGlite; TEST_DATABASE_URL — PostgreSQL 16.
 */
import { randomUUID } from "node:crypto";
import { and, desc, eq, gt, isNotNull } from "drizzle-orm";
import { createRequestHandler, type ServerBuild } from "react-router";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import routesConfig from "~/routes";
import { carrierInvoices, financeEntries, inventoryCostState, inventoryMovements, productionBatches } from "~/db/schema";
import { DELEGABLE_PERMISSIONS, makeActor, type Actor } from "~/domain/permissions";
import { createExpense } from "~/modules/expenses/expenses.server";
import { getDefaultWarehouse } from "~/modules/inventory/warehouse.server";
import { createManualReturnCase } from "~/modules/returns/cases.server";
import type { RequestContext } from "~/server/types";
import * as G from "../reference/golden";
import type { RefOrderFacts } from "../reference/model";
import { createTestEnv, OWNER, type TestEnv } from "../../helpers";
import { GoldenOrder, insertRefRates, type GoldenEnv } from "../golden/helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

/** Працівник з усіма правами, які власник може надати (зокрема production.manage, settings.view). */
const STAFF_FULL = makeActor({ id: "i11-staff", displayName: "Staff", role: "staff", overrides: { grant: [...DELEGABLE_PERMISSIONS] } });
/** Підроблений актор: ті самі права + finance.view + finance.manage, роль staff (resolvePermissions обійдено). */
const FORGED: Actor = { ...STAFF_FULL, id: "i11-staff", permissions: new Set([...STAFF_FULL.permissions, "finance.view", "finance.manage"]) };
const NOW = new Date("2026-11-30T12:00:00Z");
const ORIGIN = "https://logistics.example.com";

/** Вигадані суми фінансів, яких працівник НІКОЛИ не має бачити (собівартість, упаковка, доставка, реклама). */
const SENTINELS = ["2846.17", "613.29", "1937.41", "7391.53"];
const forms = (a: string) => {
  const [i, f] = a.split(".");
  const spaced = i!.replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return [a, `${i},${f}`, `${spaced},${f}`, `${spaced.replace(/ /g, " ")},${f}`, `${spaced.replace(/ /g, " ")},${f}`, `${i!.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${f}`, `-${a}`, `${i}${f}`];
};
// Форма «лише цифри» (сума в копійках, напр. 61329) — лише як окреме число: інакше її знаходить випадковий UUID сторінки
// (шістнадцяткові символи), і тест хибно падає (так було в повному прогоні на PostgreSQL 2026-12-28: /warehouse/materials і
// /warehouse/kits, ідентифікатори матеріалів). Інші форми мають «.» або «,» і в UUID не трапляються.
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const containsForm = (body: string, f: string) => (/^\d+$/.test(f) ? new RegExp(`(?<![0-9A-Za-z])${escapeRe(f)}(?![0-9A-Za-z])`).test(body) : body.includes(f));
const leaked = (body: string) => SENTINELS.filter((s) => forms(s).some((f) => containsForm(body, f)));
const FINANCE_KEY = /(profit|прибут|cogs|собіварт|margin|rentab|рентаб|revenue|оборот|turnover)/i;

let env: TestEnv;
let handler: (request: Request) => Promise<Response>;
const documents: Array<{ url: string; status: number; data: unknown }> = [];
const params: Record<string, string> = {};

interface RouteEntry {
  id: string;
  file: string;
  path?: string;
  index?: boolean;
}

function demoRoutes(): RouteEntry[] {
  const demo = (routesConfig as unknown as Array<RouteEntry & { children?: RouteEntry[] }>).find((r) => r.path === "demo");
  return demo!.children!;
}

function setContext(actor: Actor) {
  m.ctx = { ...env.ctx(actor), mode: "demo", now: () => NOW, basePath: "/demo", locale: "uk" } as RequestContext;
}

const pathOf = (r: RouteEntry) => (r.index ? "/demo" : `/demo/${r.path!.replace(/:(\w+)/g, (_, k: string) => params[k] ?? `missing-${k}`)}`);
const isFinance = (r: RouteEntry) => !r.index && (r.path!.startsWith("finance") || r.path === "analytics");

async function getDoc(path: string): Promise<{ status: number; data: unknown; body: string; location: string | null }> {
  const before = documents.length;
  const res = await handler(new Request(`${ORIGIN}${path}`));
  const body = await res.text();
  const doc = documents.length > before ? documents.at(-1)! : null;
  return { status: res.status, data: doc?.data ?? null, body, location: res.headers.get("Location") };
}

/** Плоске подання JSON: шлях → значення-рядок. */
function flatten(v: unknown, path = "", out = new Map<string, string>()): Map<string, string> {
  if (v === null || typeof v !== "object") {
    out.set(path, JSON.stringify(v));
    return out;
  }
  if (Array.isArray(v)) {
    out.set(`${path}.#`, String(v.length));
    v.forEach((x, i) => flatten(x, `${path}[${i}]`, out));
    return out;
  }
  for (const [k, x] of Object.entries(v)) flatten(x, `${path}.${k}`, out);
  return out;
}

function financeKeysWithValues(v: unknown, path = ""): string[] {
  if (v === null || typeof v !== "object") return [];
  const out: string[] = [];
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (FINANCE_KEY.test(k) && x !== null && x !== false && x !== undefined && !(Array.isArray(x) && x.length === 0)) out.push(`${path}.${k}`);
    out.push(...financeKeysWithValues(x, `${path}.${k}`));
  }
  return out;
}

beforeAll(async () => {
  env = await createTestEnv({ seed: true });
  const warehouse = await getDefaultWarehouse(env.handle.db);
  const genv: GoldenEnv = { hd: env.handle, db: env.handle.db, warehouseId: warehouse.id, ctx: (actor = OWNER, now) => ({ ...env.ctx(actor), now: () => new Date(now ?? NOW) }), close: async () => {} };
  await insertRefRates(env.handle.db, G.G1_RATES);
  // Замовлення з фактами (справжній WP4): собівартість 2 846,17, упаковка 613,29, доставка за рахунком 1 937,41 грн.
  const ref: RefOrderFacts = {
    ...G.G1_ORDER,
    id: "ord-i11",
    valuations: [
      { id: "v-i11-a", kind: "consume", lineId: "li-g1-a", productId: "prod-a", quantity: 2, value: "2846.17", currency: "UAH", occurredAt: "2026-10-05T12:00:00Z" },
      { id: "v-i11-b", kind: "consume", lineId: "li-g1-b", productId: "prod-b", quantity: 1, value: "250.00", currency: "UAH", occurredAt: "2026-10-05T12:00:00Z" },
      { id: "v-i11-pk", kind: "material", quantity: 1, value: "613.29", currency: "UAH", occurredAt: "2026-10-05T09:00:00Z" },
    ],
    invoiceLines: [{ ...G.G1_ORDER.invoiceLines[0]!, id: "il-i11", amount: "1937.41", importedAt: "2026-10-20T09:00:00Z" }],
  };
  const o = await new GoldenOrder(genv, ref, { partnerCode: "I11CODE" }).create();
  for (const t of ["2026-10-05T12:00:00Z", "2026-10-20T10:00:00Z", "2026-11-06T10:00:00Z", NOW.toISOString()]) await o.advance(t);
  await createExpense({ ...env.ctx(OWNER), mode: "demo", now: () => NOW }, { operationId: randomUUID(), category: "advertising", amount: "7391.53", currency: "UAH", dateMode: "single", expenseDate: "2026-11-15", channel: "meta" });
  const ret = await createManualReturnCase({ ...env.ctx(OWNER), now: () => NOW }, { operationId: randomUUID(), orderRef: o.orderId, kind: "lost" });
  const [partner] = await env.handle.db.select({ id: financeEntries.partnerId }).from(financeEntries).where(isNotNull(financeEntries.partnerId)).limit(1);
  const [inv] = await env.handle.db.select({ id: carrierInvoices.id }).from(carrierInvoices).limit(1);
  const [batch] = await env.handle.db.select({ id: productionBatches.id }).from(productionBatches).orderBy(desc(productionBatches.createdAt)).limit(1);
  // Позиція складу з надходженням за собівартістю (власник бачить ціну одиниці в історії руху й вартість пулу).
  const [item] = await env.handle.db
    .select({ id: inventoryMovements.stockItemId })
    .from(inventoryMovements)
    .innerJoin(inventoryCostState, eq(inventoryCostState.stockItemId, inventoryMovements.stockItemId))
    .where(and(isNotNull(inventoryMovements.unitCost), gt(inventoryCostState.knownQty, 0)))
    .limit(1);
  Object.assign(params, { orderId: o.orderId, returnId: ret.caseId, partnerId: partner!.id!, invoiceId: inv!.id, batchId: batch!.id, stockItemId: item!.id, shipmentId: [...o.shipmentIds.values()][0]!, kind: "label", section: "planned-x" });

  const routes: Record<string, unknown> = {
    root: { id: "root", path: "", module: { default: () => null } },
    demo: { id: "demo", parentId: "root", path: "demo", module: { default: () => null } },
  };
  for (const r of demoRoutes()) {
    const mod = await import(/* @vite-ignore */ `~/${r.file.replace(/\.tsx$/, "")}.tsx`);
    routes[r.id] = { id: r.id, parentId: "demo", ...(r.index ? { index: true } : { path: r.path }), module: mod };
  }
  const build = {
    routes,
    entry: {
      module: {
        default: (request: Request, status: number, headers: Headers, context: { staticHandlerContext: { loaderData: unknown; actionData: unknown; errors: unknown } }) => {
          const s = context.staticHandlerContext;
          const data = { loaderData: s.loaderData, actionData: s.actionData, errors: s.errors };
          documents.push({ url: request.url, status, data });
          return new Response(JSON.stringify(data), { status, headers });
        },
        handleError: () => {},
      },
    },
    assets: { routes: {}, version: "test", entry: { module: "", imports: [] }, url: "" },
    basename: "/",
    publicPath: "/",
    assetsBuildDirectory: "",
    future: {},
    ssr: true,
    isSpaMode: false,
    prerender: [],
    routeDiscovery: { mode: "initial", manifestPath: "/__manifest" },
  } as unknown as ServerBuild;
  handler = createRequestHandler(build, "test");
}, 240_000);

afterAll(async () => env?.close());

describe("I11 — every finance route refuses staff and a forged staff actor (403, no amount)", () => {
  it("control: the owner is never refused on a finance page / resource (no 401 / 403 / 5xx; 501 only for a stub still being built) and the amounts are there", async () => {
    setContext(OWNER);
    const seen: string[] = [];
    for (const r of demoRoutes().filter(isFinance)) {
      const res = await getDoc(pathOf(r));
      // Не відмова в доступі й не помилка сервера (ресурсний маршрут без параметрів може відповісти 400; заглушка — 501).
      expect(res.status === 501 || (res.status < 500 && res.status !== 401 && res.status !== 403), `${r.id} ${pathOf(r)} → ${res.status}`).toBe(true);
      seen.push(...leaked(res.body));
    }
    // Картка замовлення власника (фінанси замовлення: собівартість і упаковка жовтня).
    seen.push(...leaked((await getDoc(`/demo/orders/${params.orderId}`)).body));
    expect([...new Set(seen)].sort()).toEqual([...SENTINELS].sort());
  });

  for (const actor of [STAFF_FULL, FORGED]) {
    const who = actor === FORGED ? "forged staff (finance.view + finance.manage, role staff)" : "staff with every delegable permission";
    it(`${who}: document, .data and POST of every /finance/* → 403; /analytics → warehouse analytics; nothing leaks`, async () => {
      setContext(actor);
      for (const r of demoRoutes().filter(isFinance)) {
        const p = pathOf(r);
        const doc = await getDoc(p);
        if (r.path === "analytics") {
          expect(doc.status, p).toBe(302);
          expect(doc.location, p).toBe("/demo/warehouse/analytics");
        } else expect(doc.status, p).toBe(403);
        expect(leaked(doc.body), p).toEqual([]);
        const data = await handler(new Request(`${ORIGIN}${p}.data?_routes=${r.id}`));
        const dataBody = await data.text();
        expect(leaked(dataBody), `${p}.data`).toEqual([]);
        if (r.path !== "analytics") expect([403, 404], `${p}.data`).toContain(data.status);
        const post = await handler(new Request(`${ORIGIN}${p}`, { method: "POST", body: new URLSearchParams({ intent: "save" }), headers: { Origin: ORIGIN } }));
        expect(leaked(await post.text()), `POST ${p}`).toEqual([]);
        if (r.path !== "analytics") expect([403, 404, 405], `POST ${p}`).toContain(post.status);
      }
    });
  }
});

describe("I11 — stage-5 cost surfaces with a forged staff actor (cross-package fix: canFinance instead of can(finance.view))", () => {
  it("warehouse CSV: the production dataset (batch costs) → 403 for forged staff as for staff; the stock dataset has no cost columns", async () => {
    for (const actor of [STAFF_FULL, FORGED]) {
      setContext(actor);
      const prod = await handler(new Request(`${ORIGIN}/demo/warehouse/export?dataset=production`));
      expect(prod.status, actor.id).toBe(403);
      const stock = await handler(new Request(`${ORIGIN}/demo/warehouse/export?dataset=stock`));
      expect(stock.status).toBe(200);
      expect(stock.headers.get("X-Export-With-Costs") ?? stock.headers.get("x-export-with-costs") ?? "0").toBe("0");
    }
    setContext(OWNER);
    expect((await handler(new Request(`${ORIGIN}/demo/warehouse/export?dataset=production`))).status).toBe(200);
  });
});

describe("I11 — every other page: a forged staff actor sees EXACTLY what staff sees (finance.view without the owner role opens nothing)", () => {
  it("loader data of each non-finance route: forged = staff (volatile paths excluded), no sentinel, no finance key with a value", async () => {
    const problems: string[] = [];
    const ownerDiffers: string[] = [];
    for (const r of demoRoutes().filter((x) => !isFinance(x) && x.path !== ":section")) {
      const p = pathOf(r);
      setContext(STAFF_FULL);
      const s1 = await getDoc(p);
      const s2 = await getDoc(p);
      setContext(FORGED);
      const f = await getDoc(p);
      setContext(OWNER);
      const o = await getDoc(p);
      expect(f.status, `${p} forged status`).toBe(s1.status);
      if (s1.data === null) {
        // Ресурсний маршрут (файл): тіло підробленого = тіло працівника.
        if (f.body !== s1.body && s1.body === s2.body) problems.push(`${p}: resource body differs for forged staff`);
        continue;
      }
      const a = flatten(s1.data);
      const b = flatten(s2.data);
      const c = flatten(f.data);
      const volatile = new Set([...a.keys(), ...b.keys()].filter((k) => a.get(k) !== b.get(k)));
      for (const k of new Set([...a.keys(), ...c.keys()])) {
        if (volatile.has(k)) continue;
        if (a.get(k) !== c.get(k)) problems.push(`${p} ${k}: staff ${a.get(k)} / forged ${c.get(k)}`);
      }
      for (const body of [s1.body, f.body]) for (const s of leaked(body)) problems.push(`${p}: sentinel ${s}`);
      for (const k of financeKeysWithValues(s1.data)) problems.push(`${p}: finance key with a value ${k}`);
      const od = flatten(o.data);
      if ([...od.keys()].some((k) => !volatile.has(k) && od.get(k) !== a.get(k))) ownerDiffers.push(r.id);
    }
    expect(problems).toEqual([]);
    // Контроль: сторінки, де власник бачить собівартість / фінанси, справді відрізняються від сторінок працівника.
    for (const id of ["demo-dashboard", "demo-order", "demo-materials", "demo-production", "demo-production-batch", "demo-warehouse-item", "demo-warehouse-movements", "demo-warehouse-analytics"]) {
      expect(ownerDiffers, id).toContain(id);
    }
  });
});
