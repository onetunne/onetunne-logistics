/**
 * Етап 6, аудит S1 (§14.2, F8): сторінки WP5 «Доставка» через СПРАВЖНІЙ обробник запитів React Router (той самий шлях,
 * що й на сервері): документні запити (HTML + дані гідратації), запити даних `.data` (single fetch — навігація
 * клієнта, fetcher, дії), ресурсний зразок. Працівник і підроблений актор (дозволи фінансів без ролі owner):
 * - loader / action / `.data` — 403, без жодної суми документа в тілі відповіді й у даних гідратації;
 * - дія майстра імпорту з тілом понад ліміт — 403, а не 413 (доступ перевіряється ДО читання тіла);
 * - дія документа («Анулювати») — 403 і документ лишається діючим (без побічних наслідків);
 * - зразок — 403 у демо, 404 у робочому режимі (до перевірки доступу); POST до ресурсного маршруту — не 200.
 * Власник (контроль, щоб перевірка не була порожньою): ті самі запити — 200, і суми документа в даних є.
 * Дані вигадані; зовнішніх систем немає.
 */
import { eq } from "drizzle-orm";
import { createRequestHandler, type ServerBuild } from "react-router";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { carrierInvoices } from "~/db/schema";
import { makeActor, type Actor } from "~/domain/permissions";
import type { RequestContext } from "~/server/types";
import { OWNER, STAFF, type TestEnv } from "../../helpers";
import { G9_RATES } from "../reference/golden/rates";
import type { RefCarrierDocument } from "../reference/model";
import { createShipOrder, ctxAt, importDocument, insertRefRates, openImportEnv } from "../import/helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

// Справжній підроблений актор (S3, WP12b-1): роль staff + фінансові дозволи напряму — resolvePermissions
// відкидає owner-only grant, тому makeActor(...grant) дає звичайного працівника.
const FORGED = ((a: ReturnType<typeof makeActor>) => ({
  ...a,
  permissions: new Set([...a.permissions, "finance.view" as const, "finance.manage" as const]),
}))(
  makeActor({ id: "forged", displayName: "Forged", role: "staff", overrides: { grant: ["finance.view", "finance.manage"] } }),
);
const NOW = new Date("2026-11-11T09:00:00Z");
const ORIGIN = "https://logistics.example.com";
/** Вигадані суми документа — шукаємо їх у відповідях (рядки: 523.17 і 99.41, підсумок 622.58). */
const AMOUNTS = ["523.17", "99.41", "622.58"];
const PERIOD = "?period=custom&from=2026-10-01&to=2026-10-31&currency=UAH";

let env: TestEnv;
let handler: (request: Request) => Promise<Response>;
let invoiceId = "";
/** Дані гідратації документних запитів (loaderData / actionData / errors контексту сервера). */
const documents: Array<{ url: string; status: number; data: string }> = [];

function setContext(actor: Actor, mode: "demo" | "production" = "demo") {
  m.ctx = { ...env.ctx(actor), mode, now: () => NOW, basePath: mode === "demo" ? "/demo" : "/app", locale: "uk" };
}

beforeAll(async () => {
  env = await openImportEnv();
  await insertRefRates(env.handle.db, G9_RATES);
  await createShipOrder(env.handle.db, { placedAt: "2026-10-05T07:00:00Z", handedOverAt: "2026-10-05T12:00:00Z", waybills: [{ number: "20450000000801", weightGrams: 1000, estimate: "520.00" }] });
  const doc: RefCarrierDocument = {
    id: "S1-DATA",
    carrier: "nova_post",
    accountRef: "",
    invoiceNumber: "S1-DATA",
    kind: "invoice",
    sha256: "",
    invoiceDate: "2026-10-31",
    total: null,
    importedAt: NOW.toISOString(),
    rows: [
      { rowNumber: 2, number: "20450000000801", service: "Доставка", amount: "523.17", currency: "UAH", chargeDate: "2026-10-06" },
      { rowNumber: 3, number: "20450000000899", service: "Доставка", amount: "99.41", currency: "UAH", chargeDate: "2026-10-06" },
    ],
  };
  const { save } = await importDocument(ctxAt(env, NOW.toISOString(), "demo"), { doc });
  if (save.status !== "saved") throw new Error(`import not saved: ${save.status}`);
  invoiceId = save.invoiceId;

  const module = async (name: string) => import(`~/pages/${name}.tsx`);
  const build = {
    routes: {
      root: { id: "root", path: "", module: { default: () => null } },
      demo: { id: "demo", parentId: "root", path: "demo", module: { default: () => null } },
      "demo-finance-shipping": { id: "demo-finance-shipping", parentId: "demo", path: "finance/shipping", module: await module("finance-shipping") },
      "demo-finance-shipping-import": { id: "demo-finance-shipping-import", parentId: "demo", path: "finance/shipping/import", module: await module("finance-shipping-import") },
      "demo-finance-shipping-invoice": { id: "demo-finance-shipping-invoice", parentId: "demo", path: "finance/shipping/invoices/:invoiceId", module: await module("finance-shipping-invoice") },
      "demo-finance-shipping-sample": { id: "demo-finance-shipping-sample", parentId: "demo", path: "finance/shipping/sample", module: await module("finance-shipping-sample") },
    },
    entry: {
      module: {
        // Документний запит: усе, що потрапило б у HTML і дані гідратації (ServerRouter серіалізує саме це).
        default: (request: Request, status: number, headers: Headers, context: { staticHandlerContext: { loaderData: unknown; actionData: unknown; errors: unknown } }) => {
          const s = context.staticHandlerContext;
          const data = JSON.stringify({ loaderData: s.loaderData, actionData: s.actionData, errors: s.errors });
          documents.push({ url: request.url, status, data });
          return new Response(data, { status, headers });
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
});
afterAll(async () => {
  await env.close();
});

const get = (path: string) => handler(new Request(`${ORIGIN}${path}`));
const post = (path: string, body: BodyInit, headers: Record<string, string> = {}) => handler(new Request(`${ORIGIN}${path}`, { method: "POST", body, headers: { Origin: ORIGIN, ...headers } }));
const noAmounts = (body: string) => AMOUNTS.filter((a) => body.includes(a) || body.includes(a.replace(".", ",")));

describe("WP5 routes through React Router's request handler", () => {
  it("control: the owner gets 200 with the document amounts (documents, .data and the invoice page)", async () => {
    setContext(OWNER);
    const page = await get(`/demo/finance/shipping${PERIOD}`);
    expect(page.status).toBe(200);
    const data = await get(`/demo/finance/shipping.data${PERIOD}`);
    expect(data.status).toBe(200);
    const inv = await get(`/demo/finance/shipping/invoices/${invoiceId}.data`);
    expect(inv.status).toBe(200);
    const invBody = await inv.text();
    for (const a of ["523.17", "99.41"]) expect(invBody, a).toContain(a);
    expect((await get(`/demo/finance/shipping/invoices/${invoiceId}`)).status).toBe(200);
    expect(documents.at(-1)!.data).toContain("523.17");
    const sample = await get("/demo/finance/shipping/sample?format=csv");
    expect(sample.status).toBe(200);
    expect(sample.headers.get("content-disposition")).toMatch(/^attachment;/);
  });

  for (const actor of [STAFF, FORGED]) {
    it(`${actor.id}: every document, .data loader and .data action → 403 with no amount anywhere (body, hydration data)`, async () => {
      setContext(actor);
      const before = documents.length;
      const gets = [
        `/demo/finance/shipping${PERIOD}`,
        `/demo/finance/shipping.data${PERIOD}`,
        `/demo/finance/shipping.data?_routes=demo-finance-shipping`,
        "/demo/finance/shipping/import",
        "/demo/finance/shipping/import.data",
        `/demo/finance/shipping/invoices/${invoiceId}`,
        `/demo/finance/shipping/invoices/${invoiceId}.data`,
        `/demo/finance/shipping/invoices/${invoiceId}.data?_routes=demo-finance-shipping-invoice`,
      ];
      for (const path of gets) {
        const r = await get(path);
        expect(r.status, path).toBe(403);
        expect(noAmounts(await r.text()), path).toEqual([]);
      }
      // Дані гідратації документних запитів працівника — без сум і без даних сторінки.
      const docs = documents.slice(before);
      expect(docs.length).toBeGreaterThanOrEqual(3);
      for (const d of docs) {
        expect(d.status, d.url).toBe(403);
        expect(noAmounts(d.data), d.url).toEqual([]);
        expect(d.data, d.url).not.toMatch(/"(?:page|invoices|detail|stats|lines)"\s*:/);
      }
      // Дії (.data і документні POST): 403 до будь-якої обробки; документ лишається діючим.
      for (const path of [`/demo/finance/shipping/invoices/${invoiceId}.data`, `/demo/finance/shipping/invoices/${invoiceId}`]) {
        const r = await post(path, new URLSearchParams({ intent: "void", reason: "Спроба працівника" }));
        expect(r.status, path).toBe(403);
        expect(noAmounts(await r.text()), path).toEqual([]);
      }
      const [doc] = await env.handle.db.select({ status: carrierInvoices.status }).from(carrierInvoices).where(eq(carrierInvoices.id, invoiceId));
      expect(doc!.status).toBe("active");
      for (const path of ["/demo/finance/shipping.data", "/demo/finance/shipping/import.data"]) {
        const fd = new FormData();
        fd.set("intent", "inspect");
        fd.set("source", "text");
        fd.set("csvText", "Номер ЕН;Сума;Валюта\n20450000000801;1,00;UAH\n");
        expect((await post(path, fd)).status, path).toBe(403);
      }
      // Тіло понад ліміт: 403 (доступ перевірено до читання тіла), а не 413 «файл завеликий».
      const big = await post("/demo/finance/shipping/import.data", "x", { "content-type": "multipart/form-data; boundary=x", "content-length": String(20 * 1024 * 1024) });
      expect(big.status).toBe(403);
    });
  }

  it("the sample resource route: 403 for staff in demo (no attachment, no amount), 404 in production for staff and owner (before the access check), POST is not served", async () => {
    setContext(STAFF);
    const r = await get("/demo/finance/shipping/sample?format=csv");
    expect(r.status).toBe(403);
    expect(r.headers.get("content-disposition")).toBeNull();
    expect(noAmounts(await r.text())).toEqual([]);
    for (const actor of [STAFF, OWNER]) {
      setContext(actor, "production");
      const p = await get("/demo/finance/shipping/sample?format=xlsx");
      expect(p.status, actor.id).toBe(404);
      expect(p.headers.get("content-disposition"), actor.id).toBeNull();
    }
    setContext(OWNER);
    const posted = await post("/demo/finance/shipping/sample?format=csv", new URLSearchParams({ x: "1" }));
    expect(posted.status).toBeGreaterThanOrEqual(400);
    expect(posted.headers.get("content-disposition")).toBeNull();
  });
});
