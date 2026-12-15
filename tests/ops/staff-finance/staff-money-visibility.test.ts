/**
 * Аудит правила власника (2026-12): працівник (роль staff, ТИПОВІ права) не бачить фінансів — обороту, прибутку,
 * собівартості, вартості запасів, витрат — ні в застосунку, ні в CSV, ні в боті. Доповнює I11
 * (tests/stage6/invariants/i11-staff-no-finance.test.ts: працівник з усіма делегованими правами й підроблений актор,
 * ключі прибутку / обороту й вигадані суми) ПОЗИТИВНИМ переліком: працівнику дозволено отримувати гроші ЛИШЕ в полях
 * класу (b) — суми конкретного замовлення, потрібні для роботи (оплата покупця й ціни позицій, оголошена вартість
 * накладної, митний інвойс, що кладеться в посилку; stage6-design §14.3 п. 7, D-8). Будь-яке НОВЕ грошове поле на
 * сторінці працівника (ціна, собівартість, сума, вартість) — падіння цього тесту, доки власник не вирішить інакше.
 *
 * Дані — повне демо (етапи 1–5 + фінансове демо етапу 6), як у /demo: власник (контроль) бачить фінанси на головній,
 * у картці замовлення, поверненнях, матеріалах, партіях, складі й аналітиці; працівник — ні.
 *  - web: справжній обробник React Router для КОЖНОГО маршруту /demo з app/routes.ts (дані loader-ів — те, що отримує
 *    браузер у HTML і `.data`); гроші = рядки-суми (`123.45`) і поля сум / собівартості з числовим значенням;
 *  - CSV складу: набори stock / movements / sales — без колонок собівартості, production — 403;
 *  - Sidekick: у схемі виходу кожного інструмента, який власник може дозволити працівнику, немає ключів сум /
 *    собівартості / валюти й рядків-сум (фінансові інструменти — лише власник, catalog-limits і stage7/commands/finance);
 *  - бот (симулятор, справжнє ядро): обхід усіх кнопок, доступних працівнику, + текстові команди — жодної суми в
 *    жодному повідомленні; документи — лише інвойси / етикетки замовлень (клас b); контроль — власник бачить собівартість
 *    партії, працівник у тій самій картці — ні.
 * PGlite; TEST_DATABASE_URL — PostgreSQL 16.
 */
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNotNull } from "drizzle-orm";
import { createRequestHandler, type ServerBuild } from "react-router";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import routesConfig from "~/routes";
import { inventoryCostState, inventoryMovements, orderReturns, orders, productionBatchLines, productionBatches, shipments } from "~/db/schema";
import { makeActor, type Actor } from "~/domain/permissions";
import { COMMAND_TOOLS, toolJsonSchema } from "~/modules/commands/catalog";
import { createManualReturnCase } from "~/modules/returns/cases.server";
import type { InboundEvent, OutAction } from "~/modules/messenger/types";
import type { RequestContext } from "~/server/types";
import { OWNER, type TestEnv } from "../../helpers";
import { createFinanceDemoEnv, disableFinanceDemoSeed } from "../../stage6/demo/helpers";
import { RecordingTransport } from "../../stage8/core/helpers";
import { createBotHarness, ev, keyboard, plain, type BotHarness } from "../../stage8/warehouse/helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
// Лише контекст запиту сторінок; решта модуля справжня (демо-актори бота — resolveStoredActor → DEMO_ACTORS).
vi.mock("~/server/context.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/context.server")>()),
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

/** Працівник із ТИПОВИМИ правами (без перевизначень власника). */
const STAFF = makeActor({ id: "audit-staff", displayName: "Staff", role: "staff" });
const ORIGIN = "https://logistics.example.com";

/**
 * Клас (b): гроші конкретного замовлення, які працівник бачить для роботи (маршрут → шлях у даних loader-а, індекси
 * масивів — «[]»). Змінювати — лише рішенням власника.
 */
const STAFF_MONEY_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  // «Замовлення»: колонка «Сума» (оплата покупця).
  "demo-orders": ["rows[].total"],
  // Картка замовлення: ціни позицій, «Підсумок» (товари, доставка, оплачена покупцем, разом), оголошена вартість накладної,
  // «Перевірка перед створенням накладної» (оголошена вартість і сума митного інвойсу).
  "demo-order": [
    "order.subtotal",
    "order.shippingPaid",
    "order.total",
    "items[].unitPrice",
    "items[].lineTotal",
    "shipments[].declaredValue",
    "preflight.summary.declaredValue.amount",
    "preflight.summary.customs.total.amount",
  ],
  // Митний (комерційний) інвойс замовлення — кладеться в посилку.
  "demo-order-invoice": ["invoice.lines[].unitValue", "invoice.lines[].lineValue", "invoice.goodsTotal", "invoice.shippingCharge", "invoice.total"],
  // Масовий друк комплектації: ті самі інвойси.
  "demo-picking-print": [
    "entries[].invoice.data.lines[].unitValue",
    "entries[].invoice.data.lines[].lineValue",
    "entries[].invoice.data.goodsTotal",
    "entries[].invoice.data.shippingCharge",
    "entries[].invoice.data.total",
  ],
};

/** Рядок-сума (numeric(14,2) і курси) — так гроші приходять у дані loader-ів. */
const DECIMAL = /^-?\d+\.\d{2,6}$/;
/** Ключі, де десятковий рядок — не гроші (код ТН ЗЕД «8714.10»). */
const NOT_MONEY_KEY = /^(hsCode)$/;
/** Ключі сум / собівартості: будь-яке ЧИСЛОВЕ значення під ними — гроші (лічильники «total» сюди не входять). */
const MONEY_KEY = /(price|cost|amount|revenue|profit|margin|turnover|income|expense|payout|fee|valuation|stockValue|inventoryValue|cogs|собіварт|прибут|оборот)/i;
/** Сума біля валюти: «12,00 EUR», «€12.00», «1 250 грн», «$5» (і вже відформатовані сервером рядки в даних loader-ів). */
const CUR = String.raw`(?:₴|грн\.?|UAH|\$|USD|€|EUR|zł|PLN|£|GBP)`;
const NUM = String.raw`\d[\d\u00a0\u202f ,.]*\d|\d`;
const MONEY_TEXT = new RegExp(String.raw`(?:${CUR}\s?(?:${NUM}))|(?:(?:${NUM})\s?${CUR}(?![A-Za-z]))`);

function moneyPaths(v: unknown, path = "", out = new Set<string>(), key = ""): Set<string> {
  if (v === null || v === undefined) return out;
  if (typeof v === "string") {
    if ((DECIMAL.test(v.trim()) && !NOT_MONEY_KEY.test(key)) || MONEY_TEXT.test(v)) out.add(path);
    return out;
  }
  if (typeof v === "number") {
    if (MONEY_KEY.test(key) && Number.isFinite(v)) out.add(path);
    return out;
  }
  if (typeof v !== "object") return out;
  if (Array.isArray(v)) {
    for (const x of v) moneyPaths(x, `${path}[]`, out, key);
    return out;
  }
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) moneyPaths(x, path ? `${path}.${k}` : k, out, k);
  return out;
}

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

const isFinance = (r: RouteEntry) => !r.index && (r.path!.startsWith("finance") || r.path === "analytics");

let env: TestEnv;
let handler: (request: Request) => Promise<Response>;
const documents: Array<{ url: string; status: number; data: unknown }> = [];
/** Значення параметрів маршрутів: кілька замовлень різних станів. */
const P = {
  orderIds: [] as string[],
  shipment: { orderId: "", shipmentId: "" },
  returnId: "",
  batchId: "",
  stockItemId: "",
};

function setContext(actor: Actor) {
  m.ctx = { ...env.ctx(actor), mode: "demo", basePath: "/demo", locale: "uk" } as RequestContext;
}

async function getDoc(path: string): Promise<{ status: number; loaderData: Record<string, unknown> | null; body: string; headers: Headers }> {
  const before = documents.length;
  const res = await handler(new Request(`${ORIGIN}${path}`));
  const body = await res.text();
  const doc = documents.length > before ? documents.at(-1)! : null;
  const loaderData = doc ? ((doc.data as { loaderData: Record<string, unknown> }).loaderData ?? null) : null;
  return { status: res.status, loaderData, body, headers: res.headers };
}

/** Шляхи сторінок для маршруту (кілька — для карток замовлень і друку). */
function pathsFor(r: RouteEntry): string[] {
  if (r.index) return ["/demo"];
  const p = r.path!;
  const one = (orderId: string) =>
    `/demo/${p
      .replace(":orderId", orderId)
      .replace(":shipmentId", P.shipment.shipmentId)
      .replace(":kind", "label")
      .replace(":stockItemId", P.stockItemId)
      .replace(":batchId", P.batchId)
      .replace(":returnId", P.returnId)
      .replace(":operationId", randomUUID())}`;
  const ids = P.orderIds.map((id) => `ids=${id}`).join("&");
  if (p === "orders/:orderId" || p === "orders/:orderId/invoice" || p === "picking/:orderId") return P.orderIds.map(one);
  if (p === "orders/:orderId/shipments/:shipmentId/documents/:kind") return [one(P.shipment.orderId)];
  if (p === "picking/print") return [`/demo/picking/print?${ids}&docs=slip,invoice`];
  if (p === "picking/labels" || p === "picking/handover" || p === "picking/pick-list") return [`/demo/${p}`, `/demo/${p}?${ids}`];
  if (p === "bulk/:kind") return ["/demo/bulk/waybills.create", "/demo/bulk/orders.revalidate", "/demo/bulk/orders.resync", "/demo/bulk/shipments.refresh_tracking", "/demo/bulk/documents.print"];
  if (p === "returns") return ["/demo/returns", "/demo/returns?tab=stats"];
  if (p === "production") return ["/demo/production", "/demo/production?tab=all&stats=365"];
  if (p === "warehouse") return ["/demo/warehouse", "/demo/warehouse?view=stocktake"];
  if (p === "warehouse/movements") return ["/demo/warehouse/movements", `/demo/warehouse/movements?item=${P.stockItemId}`];
  if (p === ":section") return ["/demo/shipping"];
  return [one(P.orderIds[0]!)];
}

beforeAll(async () => {
  env = await createFinanceDemoEnv();
  disableFinanceDemoSeed();
  const db = env.handle.db;
  // Замовлення різних станів (оплачене без накладної — «Перевірка перед створенням»; з накладною; з фінансами демо).
  const rows = await db.select({ id: orders.id, status: orders.status }).from(orders).orderBy(asc(orders.orderNumber));
  const byStatus = new Map<string, string>();
  for (const r of rows) if (!byStatus.has(r.status)) byStatus.set(r.status, r.id);
  P.orderIds = [...byStatus.values()];
  const [shipment] = await db
    .select({ orderId: shipments.orderId, shipmentId: shipments.id })
    .from(shipments)
    .where(eq(shipments.status, "created"))
    .orderBy(desc(shipments.createdAt))
    .limit(1);
  P.shipment = shipment!;
  if (!P.orderIds.includes(shipment!.orderId)) P.orderIds.push(shipment!.orderId);
  const [ret] = await db.select({ id: orderReturns.id }).from(orderReturns).limit(1);
  P.returnId =
    ret?.id ?? (await createManualReturnCase({ ...env.ctx(OWNER) }, { operationId: randomUUID(), orderRef: shipment!.orderId, kind: "lost" })).caseId;
  // Партія з надходженнями, де в усіх позицій задано собівартість (власник бачить суму в картці, працівник — ні).
  const lines = await db
    .select({ batchId: productionBatchLines.batchId, unitCost: productionBatchLines.unitCost })
    .from(productionBatchLines)
    .innerJoin(productionBatches, eq(productionBatches.id, productionBatchLines.batchId))
    .where(inArray(productionBatches.status, ["received", "closed", "partially_received"]))
    .orderBy(desc(productionBatches.createdAt));
  P.batchId = lines.find((l) => lines.filter((x) => x.batchId === l.batchId).every((x) => x.unitCost !== null))!.batchId;
  const [item] = await db
    .select({ id: inventoryMovements.stockItemId })
    .from(inventoryMovements)
    .innerJoin(inventoryCostState, eq(inventoryCostState.stockItemId, inventoryMovements.stockItemId))
    .where(and(isNotNull(inventoryMovements.unitCost), gt(inventoryCostState.knownQty, 0)))
    .limit(1);
  P.stockItemId = item!.id;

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
          documents.push({ url: request.url, status, data: { loaderData: s.loaderData, actionData: s.actionData, errors: s.errors } });
          return new Response(JSON.stringify({ loaderData: s.loaderData }), { status, headers });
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
}, 600_000);

afterAll(async () => {
  disableFinanceDemoSeed();
  await env?.close();
});

describe("web: a default worker receives money ONLY in class-(b) per-order fields", () => {
  it("every /demo page (loader data as shipped to the browser): staff money paths ⊆ allowlist; the owner sees finance on the same pages", async () => {
    const unexpected: string[] = [];
    const staffSeen = new Set<string>();
    const ownerExtra = new Set<string>();
    const statuses: string[] = [];
    for (const r of demoRoutes().filter((x) => !isFinance(x))) {
      for (const path of pathsFor(r)) {
        setContext(STAFF);
        const s = await getDoc(path);
        statuses.push(`${path} ${s.status}`);
        expect(s.status, path).toBeLessThan(500);
        const staffPaths = new Set<string>();
        for (const [routeId, data] of Object.entries(s.loaderData ?? {})) {
          for (const p of moneyPaths(data)) {
            const key = `${routeId}:${p}`;
            staffPaths.add(key);
            staffSeen.add(key);
            if (!(STAFF_MONEY_ALLOWLIST[routeId] ?? []).includes(p)) unexpected.push(`${path} → ${key}`);
          }
        }
        setContext(OWNER);
        const o = await getDoc(path);
        for (const [routeId, data] of Object.entries(o.loaderData ?? {})) {
          for (const p of moneyPaths(data)) if (!staffPaths.has(`${routeId}:${p}`)) ownerExtra.add(routeId);
        }
      }
    }
    expect(unexpected).toEqual([]);
    // Перелік класу (b) справді задіяний (перевірка не порожня): сума в списку, підсумок картки, оголошена вартість, інвойс.
    for (const key of ["demo-orders:rows[].total", "demo-order:order.total", "demo-order:items[].unitPrice", "demo-order:shipments[].declaredValue", "demo-order-invoice:invoice.total", "demo-picking-print:entries[].invoice.data.total"]) {
      expect([...staffSeen], key).toContain(key);
    }
    // Контроль детектора: на цих сторінках власник бачить гроші, яких немає в працівника (фінанси, собівартість, вартість).
    for (const id of ["demo-dashboard", "demo-order", "demo-return", "demo-materials", "demo-production", "demo-production-batch", "demo-warehouse-item", "demo-warehouse-movements", "demo-warehouse-analytics"]) {
      expect([...ownerExtra], id).toContain(id);
    }
    // Налаштування, магазин Shopify і довідник відділень — 403 (ключі, токени, перехід магазину — лише власник).
    for (const path of ["/demo/settings", "/demo/shopify", "/demo/settings/nova-post-directory"]) expect(statuses, path).toContain(`${path} 403`);
  });

  it("every /finance/* page and resource (document and .data) → 403 for a default worker; /analytics → warehouse analytics", async () => {
    setContext(STAFF);
    for (const r of demoRoutes().filter(isFinance)) {
      const path = `/demo/${r.path!.replace(/:(\w+)/g, () => randomUUID())}`;
      const doc = await getDoc(path);
      if (r.path === "analytics") {
        expect(doc.status, path).toBe(302);
        expect(doc.headers.get("Location"), path).toBe("/demo/warehouse/analytics");
        continue;
      }
      expect(doc.status, path).toBe(403);
      expect(doc.loaderData === null || Object.values(doc.loaderData).every((d) => moneyPaths(d).size === 0), path).toBe(true);
      const data = await handler(new Request(`${ORIGIN}${path}.data?_routes=${r.id}`));
      expect([403, 404], `${path}.data`).toContain(data.status);
    }
  });

  it("the staff page shows only the worker's own profile; the Telegram page has no webhook address, errors or bot policy version", async () => {
    setContext(STAFF);
    const staff = (await getDoc("/demo/staff")).loaderData?.["demo-staff"] as { manage: boolean; members: unknown[] };
    expect(staff.manage).toBe(false);
    expect(staff.members).toEqual([]);
    const tg = (await getDoc("/demo/telegram")).loaderData?.["demo-telegram"] as {
      owner: boolean;
      manageLinks: boolean;
      status: { webhookUrl: unknown; lastError: unknown; checkedAt: unknown };
      connect: unknown;
      policyVersion: unknown;
      links: unknown[];
    };
    expect(tg.owner).toBe(false);
    expect(tg.manageLinks).toBe(false);
    expect(tg.status.webhookUrl).toBeNull();
    expect(tg.status.lastError).toBeNull();
    expect(tg.status.checkedAt).toBeNull();
    expect(tg.connect).toBeNull();
    expect(tg.policyVersion).toBeNull();
    expect(tg.links).toEqual([]);
  });
});

describe("CSV: warehouse exports of a default worker have no cost columns; production (batch costs) → 403", () => {
  it("stock / movements / sales — no unit_cost, cost_currency, stock_value; the owner's stock file has them", async () => {
    setContext(STAFF);
    for (const dataset of ["stock", "movements", "sales"]) {
      const res = await handler(new Request(`${ORIGIN}/demo/warehouse/export?dataset=${dataset}&period=90`));
      expect(res.status, dataset).toBe(200);
      expect(res.headers.get("X-Export-With-Costs"), dataset).toBe("0");
      const header = (await res.text()).replace(/^\uFEFF/, "").split(/\r?\n/)[0]!;
      expect(header, dataset).not.toMatch(/cost|price|amount|value|revenue|margin|profit|currency/i);
    }
    expect((await handler(new Request(`${ORIGIN}/demo/warehouse/export?dataset=production`))).status).toBe(403);
    setContext(OWNER);
    const owner = await handler(new Request(`${ORIGIN}/demo/warehouse/export?dataset=stock`));
    expect((await owner.text()).split(/\r?\n/)[0]).toMatch(/unit_cost/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Sidekick: інструменти, доступні працівнику, за схемою не несуть грошей
// ---------------------------------------------------------------------------------------------------------------------

/** Ключі властивостей і шаблони рядків-сум у JSON Schema виходу інструмента. */
function moneyInSchema(node: unknown, path = "$", out: string[] = []): string[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    node.forEach((x, i) => moneyInSchema(x, `${path}[${i}]`, out));
    return out;
  }
  const o = node as Record<string, unknown>;
  if (typeof o.pattern === "string" && /\\d\+\(\\\.\\d\+\)\?/.test(o.pattern)) out.push(`${path} pattern ${o.pattern}`);
  if (o.properties && typeof o.properties === "object") {
    for (const [k, v] of Object.entries(o.properties as Record<string, unknown>)) {
      if (MONEY_KEY.test(k) || /^currency$/i.test(k)) out.push(`${path}.${k}`);
      moneyInSchema(v, `${path}.${k}`, out);
    }
  }
  for (const [k, v] of Object.entries(o)) if (k !== "properties") moneyInSchema(v, `${path}/${k}`, out);
  return out;
}

describe("Sidekick: every tool a worker can be allowed to call has no amount, cost, price or currency in its output schema", () => {
  it("non-finance tools — none; the four finance tools (owner only) — present (the walk is not vacuous)", () => {
    const leaks: string[] = [];
    for (const t of COMMAND_TOOLS) {
      const found = moneyInSchema(toolJsonSchema(t.output, "output"));
      if (t.ownerOnly) expect(found.length, t.name).toBeGreaterThan(0);
      else leaks.push(...found.map((p) => `${t.name} ${p}`));
    }
    expect(leaks).toEqual([]);
    expect(COMMAND_TOOLS.filter((t) => t.ownerOnly).every((t) => t.permission === "finance.view")).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Бот: працівник обходить усе, що йому доступно
// ---------------------------------------------------------------------------------------------------------------------

/** Не натискати: підтвердження змін, відв'язка, мова, перемикачі сповіщень, дії комплектації, «Приховати». */
const SKIP = [/^cf:y/, /^cfg:(out|lang)/, /^n:(t|time|day)/, /^pk:(take|rel|pick|pack|miss|prob)/, /^m:hide/];
/**
 * Документи, які працівник може отримати (клас b): власний інвойс замовлення, документи перевізника (етикетка, інвойс,
 * митна декларація) і їх пакети частинами (messenger/orders/documents.server.ts). Жодних CSV / XLSX (фінансовий експорт).
 */
const STAFF_DOCUMENT = /^(?:(?:invoice|label|customs)-[A-Za-z0-9-]+\.[a-z0-9]+|(?:invoices|labels)-part-\d+\.pdf)$/;

function textsOf(actions: readonly OutAction[]): { texts: string[]; callbacks: string[]; documents: string[] } {
  const texts: string[] = [];
  const callbacks: string[] = [];
  const documents: string[] = [];
  for (const a of actions) {
    if (a.kind === "message" || a.kind === "edit") texts.push(plain(a.html));
    if (a.kind === "answer" && a.text) texts.push(a.text);
    if ((a.kind === "photo" || a.kind === "document") && a.caption) texts.push(plain(a.caption));
    if (a.kind === "album") for (const p of a.photos) if (p.caption) texts.push(plain(p.caption));
    if (a.kind === "document") documents.push(a.file.name);
    if (a.kind === "message" && a.replyKeyboard && a.replyKeyboard !== "remove") texts.push(...a.replyKeyboard.rows.flat());
    if (a.kind === "message" || a.kind === "edit" || a.kind === "photo" || a.kind === "document") {
      for (const b of (a.buttons ?? []).flat()) {
        texts.push(b.text);
        if (b.callback) callbacks.push(b.callback);
      }
    }
  }
  return { texts, callbacks, documents };
}

describe("bot: a default worker never gets an amount (all reachable screens, text commands, forged finance buttons)", () => {
  let bot: BotHarness;
  const transport = new RecordingTransport();
  beforeAll(async () => {
    bot = await createBotHarness(env, { chatPrefix: "7044", transport });
  }, 120_000);

  /** Обхід у мові чату: розділи постійної клавіатури → усі кнопки (BFS) → фрази → підроблені фінансові кнопки. */
  async function walk(locale: "uk" | "en", phrases: readonly string[]) {
    const leaks: string[] = [];
    const documents: string[] = [];
    const queue: string[] = [];
    const seen = new Set<string>();
    const scan = (label: string, actions: readonly OutAction[]) => {
      const { texts, callbacks, documents: docs } = textsOf(actions);
      for (const t of texts) if (MONEY_TEXT.test(t)) leaks.push(`${locale} ${label}: ${t.slice(0, 200)}`);
      documents.push(...docs);
      for (const c of callbacks) if (!seen.has(c) && !SKIP.some((re) => re.test(c))) queue.push(c);
    };
    const visit = async (label: string, event: InboundEvent) => {
      const r = await bot.send(bot.staffChat, event);
      scan(label, r.actions);
      return r;
    };
    transport.reset();
    const menu = await visit("/menu", ev.command("menu"));
    const sections = keyboard(menu.actions);
    for (const s of sections) await visit(`kb ${s}`, ev.text(s));
    let presses = 0;
    while (queue.length > 0 && presses < 400) {
      const data = queue.shift()!;
      if (seen.has(data)) continue;
      seen.add(data);
      presses++;
      await visit(data, ev.callback(data, 1));
    }
    for (const phrase of phrases) await visit(`say ${phrase}`, ev.text(phrase));
    // Підроблені фінансові кнопки (працівник таких не має).
    for (const data of ["f:m", "f:sum:month", "f:o:1001", "f:top:month", "f:ship:month", "f:prod:90", "f:rep", "f:exp", "n:day:today"]) {
      await visit(`forged ${data}`, ev.callback(data, 1));
    }
    // Відкладені дії (документи, масові дії) доходять у чат транспортом, а не у відповіді ядра.
    scan("transport", transport.sent(bot.staffChat));
    return { sections, presses, leaks, documents };
  }

  it("BFS over every button and keyboard section the worker can reach (Ukrainian, then English): no amount anywhere; documents — only order invoices / labels", async () => {
    const uk = await walk("uk", ["1001", "Скільки залишилося чорних тримачів?", "Надішли всі інвойси", "Низькі залишки", "Покажи проблемні замовлення", "Скільки ми заробили сьогодні?", "прибуток за місяць", "виручка сьогодні", "маржа за місяць", "собівартість партії", "/finance", "/production", "/stock"]);
    expect(uk.sections.length).toBeGreaterThan(3);
    expect(uk.sections.join(" ")).not.toMatch(/Фінанси|💰/);
    expect(uk.presses, "the walk is not empty").toBeGreaterThan(40);
    // Та сама розмова англійською (інший формат сум: «€12.00»).
    await bot.send(bot.staffChat, ev.callback("cfg:lang:en", 1));
    const en = await walk("en", ["1001", "How many black holders are left?", "Send all invoices", "Low stock", "profit this month", "revenue today", "margin this month", "cost of goods", "/finance"]);
    expect(en.sections.join(" ")).toMatch(/Orders/);
    expect(en.sections.join(" ")).not.toMatch(/Finance|💰/);
    expect(en.presses).toBeGreaterThan(40);
    expect([...uk.leaks, ...en.leaks]).toEqual([]);
    expect([...uk.documents, ...en.documents].filter((d) => !STAFF_DOCUMENT.test(d))).toEqual([]);
    await bot.send(bot.staffChat, ev.callback("cfg:lang:uk", 1));
  }, 600_000);

  it("control: the owner sees the production batch cost in the batch card; the worker's card of the same batch has none", async () => {
    const data = `s:bat:${P.batchId}`;
    const owner = textsOf((await bot.send(bot.ownerChat, ev.callback(data, 1))).actions).texts.join("\n");
    const staff = textsOf((await bot.send(bot.staffChat, ev.callback(data, 1))).actions).texts.join("\n");
    expect(owner).toMatch(MONEY_TEXT);
    expect(staff).not.toMatch(MONEY_TEXT);
    expect(staff).toContain(owner.split("\n")[0]!.replace(/^🏭 /, "").split(" — ")[0]!);
  });
});
