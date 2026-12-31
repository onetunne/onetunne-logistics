/**
 * «Запаковано» до накладної без ваги посилки: видима примітка «без ваги накладну не буде створено» — сторінка пакування, картка
 * «Пакування» замовлення й бот; лише там, де це правда (та сама відповідь, що у «лише справжні дані»). Коробка без власної ваги:
 * підказка «Товари: … без коробки. Зважте посилку.», а не розрахунок «товари + 0 г». Не заборона. Дані вигадані.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PICKING_INTENTS } from "~/components/picking-steps";
import type { ShellData } from "~/components/shell-types";
import { orders, packagingMaterials, productVariants } from "~/db/schema";
import { DICTIONARIES } from "~/i18n";
import { loadLineItems, loadOrderRow } from "~/modules/orders/repository.server";
import { applyMaterialStock } from "~/modules/packaging/materials.server";
import { loadActivePacking, parcelWeightNeeded, saveOrderParcel, savePackingParcel, type PackingRow } from "~/modules/packing/packing.server";
import { confirmPicked, pickingWeightNeeded, takePicking } from "~/modules/packing/picking.server";
import { loadPackingSummary } from "~/modules/packing/view.server";
import { getSettings } from "~/modules/settings/settings.server";
import { substituteDataProblems } from "~/modules/shipments/real-data";
import { dryRunShipmentRequest } from "~/modules/shipments/waybill.server";
import type { RequestContext } from "~/server/types";
import { OWNER, STAFF, createTestEnv, type TestEnv } from "../../helpers";
import { DEMO_STAFF, setPolicy } from "../../stage8/core/helpers";
import { harness, plain, type BotChat } from "../../stage8/orders/helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
// Лише контекст сторінки: решту модуля (хто діє за прив'язкою чату) бот використовує справжньою.
vi.mock("~/server/context.server", async (original) => ({
  ...(await original<typeof import("~/server/context.server")>()),
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

let env: TestEnv;
let page: typeof import("~/pages/packing-order");
let staff: BotChat;
/** Коробки: вага відома / невідома (як більшість коробок магазину). */
let known = "";
let unknown = "";

beforeAll(async () => {
  env = await createTestEnv();
  const db = env.handle.db;
  page = await import("~/pages/packing-order");
  known = (await db.select({ id: packagingMaterials.id }).from(packagingMaterials).where(eq(packagingMaterials.code, "box_m")))[0]!.id;
  const [box] = await db
    .insert(packagingMaterials)
    .values({ code: "box_no_tare", name: "Test box", kind: "box", innerLengthMm: 310, innerWidthMm: 210, innerHeightMm: 130, tareWeightGrams: null })
    .returning({ id: packagingMaterials.id });
  unknown = box!.id;
  // Коробка є на складі: попередження про нестачу матеріалу не заступає примітку про вагу.
  await applyMaterialStock(env.ctx(OWNER), { operation: "receive", operationId: randomUUID(), lines: [{ materialId: unknown, quantity: 10 }] });
  await setPolicy(env, { personalData: "on_request", allowStaff: true });
  staff = await harness(env).link(DEMO_STAFF, "sim-weigh-staff");
}, 180_000);
afterAll(() => env?.close());

const text = (locale: "uk" | "en", key: string, params: Record<string, string> = {}) =>
  Object.entries(params).reduce((s, [k, v]) => s.replace(`{${k}}`, v), DICTIONARIES[locale][key]!);
const decoded = (html: string) => html.replace(/<!-- -->/g, "").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

/** Серверний рендер екрана пакування вказаною мовою. */
async function render(id: string, locale: "uk" | "en"): Promise<string> {
  m.ctx = { ...env.ctx(STAFF), mode: "demo", basePath: "/demo", locale };
  const shell: ShellData = {
    mode: "demo",
    basePath: "/demo",
    actor: { id: STAFF.id, displayName: STAFF.displayName, role: STAFF.role, permissions: [...STAFF.permissions] },
    nav: [],
    automation: { mode: "semi", globalPause: false },
    openProblems: 0,
    demo: null,
  };
  const child = { id: "page", path: "picking/:orderId", loader: page.loader, action: page.action, Component: page.default };
  const layout = { id: "routes/demo-layout", path: "demo", loader: () => shell, Component: Outlet, children: [child] };
  const handler = createStaticHandler([{ id: "root", path: "/", loader: () => ({ locale }), Component: Outlet, children: [layout] }] as never);
  const context = await handler.query(new Request(`http://localhost/demo/picking/${id}`));
  if (context instanceof Response) throw new Error(`unexpected response ${context.status}`);
  expect(context.errors).toBeNull();
  return decoded(renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context })));
}
async function post(id: string, fields: Record<string, string>) {
  m.ctx = { ...env.ctx(STAFF), mode: "demo", basePath: "/demo", locale: "uk" };
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.append(k, v);
  return (await page.action({ request: new Request(`http://localhost/demo/picking/${id}`, { method: "POST", body }), params: { orderId: id }, context: {} } as never)) as {
    ok: boolean;
    message?: string;
    tone?: string;
    extra?: string[];
  };
}
const load = async (id: string) =>
  (await page.loader({ request: new Request(`http://localhost/demo/picking/${id}`), params: { orderId: id }, context: {} } as never)) as Awaited<ReturnType<typeof page.loader>>;
/** Коробка й вага пакування (той, хто взяв). */
async function parcel(id: string, boxMaterialId: string | null, weightGrams: number | null) {
  const packing = (await loadActivePacking(env.handle.db, id))!;
  await savePackingParcel(env.ctx(STAFF), id, { expectedVersion: packing.version, boxMaterialId, weightGrams });
}

describe("when the parcel weight is needed", () => {
  it("is the same answer as the «real data only» guard gives for the waybill", async () => {
    const db = env.handle.db;
    const id = await env.orderId("#1002"); // одна позиція з вагою, без габаритів товару
    const [item] = await loadLineItems(db, id);
    const answers = async () => {
      const order = await loadOrderRow(db, id);
      const items = await loadLineItems(db, id);
      const request = await dryRunShipmentRequest(db, order, items, await getSettings(db), new Date());
      return [await parcelWeightNeeded(db, order, null, items), substituteDataProblems(request).includes("parcel_tare_unknown")];
    };
    const choose = async (boxMaterialId: string | null, weightGrams: number | null = null) =>
      saveOrderParcel(env.ctx(OWNER), id, { expectedVersion: (await loadOrderRow(db, id)).version, boxMaterialId, weightGrams });
    // Демо-замовлення обслуговує тестовий перевізник — вага коробки йому не потрібна.
    expect((await answers())[0]).toBe(false);
    await db.update(orders).set({ source: "shopify" }).where(eq(orders.id, id));
    // Коробку не вибрано, а за габаритами товару її не підібрати → типова упаковка: вага посилки потрібна.
    expect(await answers()).toEqual([true, true]);
    await choose(known);
    expect(await answers()).toEqual([false, false]);
    // Вага порожньої коробки не вказана: діє вага запакованого товару з Shopify.
    await choose(unknown);
    expect(await answers()).toEqual([false, false]);
    // Пакування вже почали — діють його коробка й вага (їх і передасть у накладну «Запаковано»).
    const withPacking = async (packing: Partial<PackingRow>) =>
      parcelWeightNeeded(db, await loadOrderRow(db, id), { parcelWeightGrams: null, parcelLengthMm: null, parcelWidthMm: null, parcelHeightMm: null, ...packing } as PackingRow, await loadLineItems(db, id));
    expect([await withPacking({ boxMaterialId: known }), await withPacking({ boxMaterialId: unknown })]).toEqual([false, false]);
    await choose(null); // коробку прибрали там само, де обрали, — пам'ять коробок (box-memory.ts) її теж не зберігає
    expect(await withPacking({ boxMaterialId: null })).toBe(true);
    expect(await withPacking({ boxMaterialId: unknown, parcelWeightGrams: 900 })).toBe(false);
    await choose(unknown, 900);
    expect(await answers()).toEqual([false, false]);
    await choose(null);
    // Габарити товару відомі → коробку точно підібрано автоматично, і її вага відома.
    await db.update(productVariants).set({ widthMm: 100, heightMm: 60, lengthMm: 150 }).where(eq(productVariants.id, item!.variantId!));
    expect(await answers()).toEqual([false, false]);
  });

  it("one line without a product weight: always until the parcel is weighed; two lines — weighing would not help", async () => {
    const db = env.handle.db;
    const one = await env.orderId("#1003");
    const two = await env.orderId("#1012");
    for (const id of [one, two]) {
      const [item] = await loadLineItems(db, id);
      await db.update(productVariants).set({ weightGrams: null }).where(eq(productVariants.id, item!.variantId!));
      const order = await loadOrderRow(db, id);
      await saveOrderParcel(env.ctx(OWNER), id, { expectedVersion: order.version, boxMaterialId: known });
    }
    expect(await loadLineItems(db, two)).toHaveLength(2);
    expect([await pickingWeightNeeded(db, one), await pickingWeightNeeded(db, two)]).toEqual([true, false]);
    const order = await loadOrderRow(db, one);
    await saveOrderParcel(env.ctx(OWNER), one, { expectedVersion: order.version, boxMaterialId: known, weightGrams: 480 });
    expect(await pickingWeightNeeded(db, one)).toBe(false);
  });
});

describe("packing page", () => {
  it("box without its own weight: only the hint; no box at all: the note before and after «Packed»; the note goes away when the weight is saved", async () => {
    const db = env.handle.db;
    const id = await env.orderId("#1007");
    await db.update(orders).set({ source: "shopify" }).where(eq(orders.id, id));
    await takePicking(env.ctx(STAFF), id);
    await confirmPicked(env.ctx(STAFF), id); // наступна кнопка — «Запаковано»
    await parcel(id, unknown, null);
    const [item] = await loadLineItems(db, id);
    const grams = item!.variant!.weightGrams!;
    expect(grams).toBeGreaterThan(0);

    for (const locale of ["uk", "en"] as const) {
      const html = await render(id, locale);
      const unit = locale === "uk" ? "г" : "g";
      expect(html.includes(text(locale, "packing.parcel.goodsOnlyHint", { weight: `${grams} ${unit}` })), locale).toBe(true);
      expect(html.includes(text(locale, "packing.parcel.estimateHint", { weight: `${grams} ${unit}` })), locale).toBe(false);
      expect(html.includes('name="weightPrefill" value=""'), locale).toBe(true);
      expect(html.includes(text(locale, "packing.picking.pack.weightNeeded")), locale).toBe(false);
    }
    expect((await loadPackingSummary(db, id)).picking.pack).toMatchObject({ weightNeeded: false });
    await parcel(id, null, null);
    for (const locale of ["uk", "en"] as const) {
      const html = await render(id, locale);
      expect(html.includes(text(locale, "packing.picking.pack.weightNeeded")), locale).toBe(true);
      expect(html.includes(text(locale, "packing.parcel.weightNeeded")), locale).toBe(false); // ще не запаковано
    }
    expect((await loadPackingSummary(db, id)).picking.pack).toMatchObject({ weightNeeded: true });

    // Примітка, а не заборона: «Запаковано» проходить, результат нагадує про вагу.
    const { materialsKey } = await load(id);
    const packed = await post(id, { intent: PICKING_INTENTS.pack, materialsKey });
    expect(packed).toMatchObject({ ok: true, message: "packing.picking.result.packed", tone: "warning", extra: ["packing.picking.pack.weightNeeded"] });
    for (const locale of ["uk", "en"] as const) {
      expect((await render(id, locale)).includes(text(locale, "packing.parcel.weightNeeded")), locale).toBe(true);
    }

    // Вагу запакованої посилки дозаписали тією самою формою — примітки немає, накладна отримає цю вагу.
    const screen = await load(id);
    expect(await post(id, { intent: "parcel", version: String(screen.packing!.version), boxMaterialId: "", weightGrams: "415", lengthMm: "", widthMm: "", heightMm: "" })).toMatchObject({
      ok: true,
      message: "packing.parcel.saved",
    });
    expect(await loadOrderRow(db, id)).toMatchObject({ parcelWeightGrams: 415, parcelBoxMaterialId: null });
    expect((await load(id)).picking.weightNeeded).toBe(false);
    expect((await render(id, "uk")).includes(text("uk", "packing.parcel.weightNeeded"))).toBe(false);
  });

  it("known weights of the goods and of the box: the estimate as before, no note anywhere", async () => {
    const db = env.handle.db;
    const id = await env.orderId("#1006");
    await db.update(orders).set({ source: "shopify" }).where(eq(orders.id, id));
    await takePicking(env.ctx(STAFF), id);
    await confirmPicked(env.ctx(STAFF), id);
    await parcel(id, known, null);
    const screen = await load(id);
    expect(screen.picking.weightNeeded).toBe(false);
    const html = await render(id, "uk");
    const estimate = screen.parcel.goodsWeightGrams + 220; // вага демо-коробки M
    expect(html.includes(text("uk", "packing.parcel.estimateHint", { weight: `${estimate} г` }))).toBe(true);
    expect(html.includes(text("uk", "packing.picking.pack.title", { number: "#1006" }))).toBe(true); // підтвердження є, примітки немає
    expect(html.includes(text("uk", "packing.picking.pack.weightNeeded"))).toBe(false);
    expect(await post(id, { intent: PICKING_INTENTS.pack, materialsKey: screen.materialsKey })).toMatchObject({ ok: true, tone: "success", extra: [] });
  });

  it("the weight of one of two products is unknown: no estimate at all (it would count that product as 0 g)", async () => {
    const id = await env.orderId("#1012"); // перший товар без ваги — з попереднього блоку
    await takePicking(env.ctx(STAFF), id);
    const screen = await load(id);
    expect(screen.parcel).toMatchObject({ goodsWeightGrams: 0 });
    const html = await render(id, "uk");
    expect(html.includes('name="weightPrefill" value=""')).toBe(true);
    expect(html.includes(text("uk", "packing.parcel.weighHint"))).toBe(true);
  });
});

describe("bot", () => {
  const note = () => text("uk", "bot.picking.pack.weightNeeded");

  it("the confirmation and the result name the missing weight and where to enter it; a weighed parcel gets no note", async () => {
    const id = await env.orderId("#1011"); // та сама сумка, що в #1003: товар без ваги
    await staff.tap(`pk:take:${id}`);
    await staff.tap(`pk:pack:${id}`);
    const confirm = await staff.latest();
    expect(plain(confirm.html)).toContain(note());
    await staff.tap(confirm.buttons.flat().find((b) => b.callback?.startsWith("cf:y:"))!.callback!);
    const done = plain((await staff.latest()).html);
    expect(done).toContain("запаковано");
    expect(done).toContain(note());
    expect(await loadActivePacking(env.handle.db, id)).toMatchObject({ status: "packed", parcelWeightGrams: null });

    const weighed = await env.orderId("#1003"); // 480 г записано вище
    await staff.tap(`pk:take:${weighed}`);
    await staff.tap(`pk:pack:${weighed}`);
    const second = await staff.latest();
    expect(plain(second.html)).toContain("Запакувати замовлення #1003?");
    expect(plain(second.html)).not.toContain(note());
    await staff.tap(second.buttons.flat().find((b) => b.callback?.startsWith("cf:y:"))!.callback!);
    expect(plain((await staff.latest()).html)).not.toContain(note());
    expect(await loadOrderRow(env.handle.db, weighed)).toMatchObject({ parcelWeightGrams: 480 });
  });

  it("texts exist in both languages and name the page and the card where the weight is saved", () => {
    for (const locale of ["uk", "en"] as const) {
      for (const key of ["bot.picking.pack.weightNeeded", "packing.picking.pack.weightNeeded"]) {
        expect(DICTIONARIES[locale][key], `${locale} ${key}`).toContain(DICTIONARIES[locale]["packing.parcel.title"]);
      }
    }
  });
});

it("ordinary demo orders (weights known, test carrier) get no note", async () => {
  expect(await pickingWeightNeeded(env.handle.db, await env.orderId("#1005"))).toBe(false);
});
