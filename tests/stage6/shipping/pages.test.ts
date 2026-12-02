/**
 * Етап 6, WP5: сторінки доставки (docs/stage6-design.md §14.2, §18.2, §18.5): «Доставка», майстер імпорту, документ
 * перевізника, ресурсний зразок. Працівник і підроблений актор — 403 на loader і action (без переадресації); порожня
 * база — «Немає даних» (без вигаданих нулів), uk/en без сирих ключів; майстер: 413 до розбору, старий .xls, перегляд
 * CSV; документ: «не знайдено» для невідомого, рядки й дії (зіставити, анулювати); зразок — лише демо (404 у робочому режимі),
 * 403 працівнику, вкладення CSV / XLSX з позначкою «вигаданий зразок». Дані вигадані.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { carrierInvoiceLines } from "~/db/schema";
import { makeActor, type Actor } from "~/domain/permissions";
import type { RequestContext } from "~/server/types";
import { OWNER, STAFF, type TestEnv } from "../../helpers";
import { renderPage } from "../../pages/insights-render";
import { G9_RATES } from "../reference/golden/rates";
import type { RefCarrierDocument } from "../reference/model";
import { createShipOrder, csvOfDocument, ctxAt, importDocument, insertRefRates, openImportEnv } from "../import/helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

let env: TestEnv;
let shipping: typeof import("~/pages/finance-shipping");
let wizard: typeof import("~/pages/finance-shipping-import");
let invoicePage: typeof import("~/pages/finance-shipping-invoice");
let sample: typeof import("~/pages/finance-shipping-sample");
// Справжній підроблений актор (S3, WP12b-1): роль staff + фінансові дозволи напряму — resolvePermissions
// відкидає owner-only grant, тому makeActor(...grant) дає звичайного працівника.
const FORGED = ((a: ReturnType<typeof makeActor>) => ({
  ...a,
  permissions: new Set([...a.permissions, "finance.view" as const, "finance.manage" as const]),
}))(
  makeActor({ id: "forged", displayName: "Forged", role: "staff", overrides: { grant: ["finance.view", "finance.manage"] } }),
);
const NOW = new Date("2026-11-11T09:00:00Z");
const B = "http://localhost/demo/finance/shipping";

function setContext(actor: Actor = OWNER, locale: "uk" | "en" = "uk", mode: "demo" | "production" = "demo") {
  m.ctx = { ...env.ctx(actor), mode, now: () => NOW, basePath: mode === "demo" ? "/demo" : "/app", locale };
}
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;| /g, " ")
    .replace(/\s+/g, " ");
const get = (mod: { loader: (a: never) => unknown }, url: string, params: Record<string, string> = {}) => mod.loader({ request: new Request(url), params, context: {} } as never) as Promise<unknown>;
const post = (mod: { action: (a: never) => unknown }, url: string, body: BodyInit, params: Record<string, string> = {}, headers: Record<string, string> = {}) =>
  mod.action({ request: new Request(url, { method: "POST", body, headers }), params, context: {} } as never) as Promise<unknown>;

let invoiceId = "";

beforeAll(async () => {
  env = await openImportEnv();
  shipping = await import("~/pages/finance-shipping");
  wizard = await import("~/pages/finance-shipping-import");
  invoicePage = await import("~/pages/finance-shipping-invoice");
  sample = await import("~/pages/finance-shipping-sample");
});
afterAll(async () => {
  await env.close();
});

describe("access (§14.2): staff and a forged staff actor", () => {
  it("get 403 on every loader and action (no redirect); the sample is 403 in demo", async () => {
    for (const actor of [STAFF, FORGED]) {
      setContext(actor);
      await expect(get(shipping, B)).rejects.toMatchObject({ status: 403 });
      await expect(post(shipping, B, new URLSearchParams())).rejects.toMatchObject({ status: 403 });
      await expect(get(wizard, `${B}/import`)).rejects.toMatchObject({ status: 403 });
      await expect(post(wizard, `${B}/import`, new FormData())).rejects.toMatchObject({ status: 403 });
      const id = "00000000-0000-4000-8000-000000000000";
      await expect(get(invoicePage, `${B}/invoices/${id}`, { invoiceId: id })).rejects.toMatchObject({ status: 403 });
      await expect(post(invoicePage, `${B}/invoices/${id}`, new URLSearchParams({ intent: "void", reason: "x" }), { invoiceId: id })).rejects.toMatchObject({ status: 403 });
      const r = (await get(sample, `${B}/sample?format=csv`)) as Response;
      expect(r.status).toBe(403);
      expect(r.headers.get("content-disposition")).toBeNull();
    }
  });

  it("the sample is 404 in production (before the access check), even for the owner", async () => {
    setContext(OWNER, "uk", "production");
    await expect(get(sample, "http://localhost/app/finance/shipping/sample?format=csv")).rejects.toMatchObject({ status: 404 });
  });
});

describe("empty finance database", () => {
  it("«Доставка» shows «Немає даних» states, no fabricated zero; uk and en without raw keys", async () => {
    setContext();
    const route = { path: "finance/shipping", loader: shipping.loader, action: shipping.action, Component: shipping.default };
    const html = text(await renderPage(route as never, "/demo/finance/shipping", OWNER));
    for (const s of ["Доставка", "Немає даних: за цей період немає визнаних замовлень з накладними.", "Немає даних: рахунків ще не імпортовано.", "Імпортувати рахунок", "Приклад CSV (демо)"]) expect(html, s).toContain(s);
    expect(html).not.toMatch(/financeShipping\.|finance\.(notice|tab)\./);
    expect(html).not.toMatch(/\b0,00\b/);
    const en = text(await renderPage(route as never, "/demo/finance/shipping", OWNER, "en"));
    expect(en).toContain("No data: no recognized orders with waybills in this period.");
    expect(en).not.toMatch(/financeShipping\./);
    expect(en).not.toMatch(/[А-Яа-яІіЇїЄєҐґ]/);
  });

  it("the import wizard renders step 1 with the 10 MB file field; uk and en", async () => {
    setContext();
    const route = { path: "finance/shipping/import", loader: wizard.loader, action: wizard.action, Component: wizard.default };
    const html = text(await renderPage(route as never, "/demo/finance/shipping/import", OWNER));
    for (const s of ["Імпорт рахунку перевізника", "1 Файл", "2 Колонки", "3 Перевірка", "4 Збереження", "до 10 МБ", "Тестовий перевізник (демо)", "не перевірявся на справжніх файлах"]) expect(html, s).toContain(s);
    expect(html).not.toMatch(/financeShipping\./);
    const en = text(await renderPage(route as never, "/demo/finance/shipping/import", OWNER, "en"));
    expect(en).toContain("Import a carrier invoice");
    expect(en).not.toMatch(/financeShipping\./);
    expect(en).not.toMatch(/[А-Яа-яІіЇїЄєҐґ]/);
  });
});

describe("import wizard action", () => {
  it("an over-limit body is refused with 413 before parsing", async () => {
    setContext();
    const r = (await post(wizard, `${B}/import`, "x", {}, { "content-length": String(20 * 1024 * 1024), "content-type": "multipart/form-data; boundary=x" })) as { init?: { status?: number }; data?: { refusal?: { code: string } } };
    expect(r.init?.status).toBe(413);
    expect(r.data?.refusal?.code).toBe("file_too_large");
  });

  it("an old .xls is refused with the localized legacy_xls refusal; a CSV is inspected (header row, suggested columns)", async () => {
    setContext();
    const xls = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
    const fd = new FormData();
    fd.set("intent", "inspect");
    fd.set("source", "file");
    fd.set("file", new Blob([xls]), "old.xls");
    fd.set("meta", JSON.stringify({ carrierCode: "nova_post" }));
    const r = (await post(wizard, `${B}/import`, fd)) as { ok: boolean; refusal?: { code: string } };
    expect(r).toMatchObject({ ok: false, refusal: { code: "legacy_xls" } });
    const csv = new FormData();
    csv.set("intent", "inspect");
    csv.set("source", "text");
    csv.set("csvText", "Вигадана назва звіту;;\nНомер ЕН;Сума;Валюта\n20450000000701;100,00;UAH\n");
    csv.set("meta", JSON.stringify({ carrierCode: "nova_post" }));
    const ok = (await post(wizard, `${B}/import`, csv)) as { ok: boolean; inspect?: { headerRow: number; profile: { columns: Record<string, number | null> } } };
    expect(ok.ok).toBe(true);
    expect(ok.inspect?.headerRow).toBe(2);
    expect(ok.inspect?.profile.columns).toMatchObject({ waybill: 0, amount: 1, currency: 2 });
  });
});

describe("carrier document page", () => {
  beforeAll(async () => {
    await insertRefRates(env.handle.db, G9_RATES);
    await createShipOrder(env.handle.db, { placedAt: "2026-10-05T07:00:00Z", handedOverAt: "2026-10-05T12:00:00Z", waybills: [{ number: "20450000000801", weightGrams: 1000, estimate: "520.00" }] });
    const d: RefCarrierDocument = {
      id: "PG-1",
      carrier: "nova_post",
      accountRef: "",
      invoiceNumber: "PG-1",
      kind: "invoice",
      sha256: "",
      invoiceDate: "2026-10-31",
      total: null,
      importedAt: NOW.toISOString(),
      rows: [
        { rowNumber: 2, number: "20450000000801", service: "Доставка", amount: "520.00", currency: "UAH", chargeDate: "2026-10-06" },
        { rowNumber: 3, number: "20450000000899", service: "Доставка", amount: "99.00", currency: "UAH", chargeDate: "2026-10-06" },
      ],
    };
    expect(csvOfDocument(d)).toContain("20450000000899");
    const { save } = await importDocument(ctxAt(env, NOW.toISOString(), "demo"), { doc: d });
    if (save.status !== "saved") throw new Error("not saved");
    invoiceId = save.invoiceId;
  });

  it("an unknown or malformed id → «Документ не знайдено» without data (no route error)", async () => {
    setContext();
    const id = "00000000-0000-4000-8000-000000000000";
    expect(await get(invoicePage, `${B}/invoices/${id}`, { invoiceId: id })).toMatchObject({ detail: null });
    expect(await get(invoicePage, `${B}/invoices/not-a-uuid`, { invoiceId: "not-a-uuid" })).toMatchObject({ detail: null });
    const route = { path: "finance/shipping/invoices/:invoiceId", loader: invoicePage.loader, action: invoicePage.action, Component: invoicePage.default };
    expect(text(await renderPage(route as never, `/demo/finance/shipping/invoices/${id}`, OWNER))).toContain("Документ не знайдено.");
  });

  it("renders lines, statuses and the document's discrepancies (uk/en)", async () => {
    setContext();
    const route = { path: "finance/shipping/invoices/:invoiceId", loader: invoicePage.loader, action: invoicePage.action, Component: invoicePage.default };
    const html = text(await renderPage(route as never, `/demo/finance/shipping/invoices/${invoiceId}`, OWNER));
    for (const s of ["Рахунок № PG-1", "Версія 1", "Діючий", "Проводить", "20450000000801", "Зіставлено", "Не знайдено", "Розбіжності документа", "Анулювати документ", "Замінити новою версією"]) expect(html, s).toContain(s);
    expect(html).not.toMatch(/financeShipping\.|finance\.(discrepancy|resolution|changeAction)\./);
    const en = text(await renderPage(route as never, `/demo/finance/shipping/invoices/${invoiceId}`, OWNER, "en"));
    expect(en).toContain("Invoice № PG-1");
    expect(en).not.toMatch(/financeShipping\./);
  });

  it("actions: a stale match is a localized conflict; match then void succeed", async () => {
    setContext();
    const [line] = (await env.handle.db.select().from(carrierInvoiceLines).where(eq(carrierInvoiceLines.invoiceId, invoiceId))).filter((l) => l.waybillNorm === "20450000000899");
    const url = `${B}/invoices/${invoiceId}`;
    const orderNumber = (await env.handle.db.query.orders.findFirst())!.orderNumber;
    const stale = await post(invoicePage, url, new URLSearchParams({ intent: "match", lineId: line!.id, order: orderNumber, matchVersion: String(line!.matchVersion + 5) }), { invoiceId });
    expect(stale).toMatchObject({ ok: false, error: "error.conflict" });
    const ok = await post(invoicePage, url, new URLSearchParams({ intent: "match", lineId: line!.id, order: orderNumber, matchVersion: String(line!.matchVersion) }), { invoiceId });
    expect(ok).toEqual({ ok: true, result: "matched" });
    const noReason = await post(invoicePage, url, new URLSearchParams({ intent: "void", reason: "" }), { invoiceId });
    expect(noReason).toMatchObject({ ok: false, error: "financeShipping.error.reasonRequired" });
    expect(await post(invoicePage, url, new URLSearchParams({ intent: "void", reason: "Помилковий імпорт" }), { invoiceId })).toEqual({ ok: true, result: "voided" });
    expect(await post(invoicePage, url, new URLSearchParams({ intent: "void", reason: "Ще раз" }), { invoiceId })).toEqual({ ok: true, result: "alreadyVoided" });
    expect(await post(invoicePage, url, new URLSearchParams({ intent: "discrepancy", discrepancyId: line!.id, action: "bogus" }), { invoiceId })).toMatchObject({ ok: false, error: "financeShipping.error.actionInvalid" });
  });
});

describe("demo sample (resource route)", () => {
  it("CSV: attachment, no-store, «fictional» first line, a storage line without number, an unknown number and «Разом»", async () => {
    setContext();
    const r = (await get(sample, `${B}/sample?format=csv`)) as Response;
    expect(r.status).toBe(200);
    expect(r.headers.get("content-disposition")).toMatch(/^attachment; filename="demo-carrier-invoice-2026-11-11\.csv"$/);
    expect(r.headers.get("cache-control")).toContain("no-store");
    const body = await r.text();
    const lines = body.trim().split("\r\n");
    expect(lines[0]).toMatch(/^Вигаданий зразок для демо/);
    expect(lines[2]).toBe("Номер ЕН;Дата послуги;Послуга;Вага, кг;Сума;Валюта");
    expect(body).toContain(";Зберігання;");
    expect(body).toContain("TEST0000000000;");
    expect(lines.at(-1)).toMatch(/^;;Разом;;\d+,\d{2};UAH$/);
  });

  it("XLSX: a real zip workbook (PK header) that the wizard can inspect", async () => {
    setContext();
    const r = (await get(sample, `${B}/sample?format=xlsx`)) as Response;
    expect(r.headers.get("content-type")).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    const bytes = new Uint8Array(await r.arrayBuffer());
    expect([bytes[0], bytes[1]]).toEqual([0x50, 0x4b]);
    const fd = new FormData();
    fd.set("intent", "inspect");
    fd.set("source", "file");
    fd.set("file", new Blob([bytes]), "sample.xlsx");
    fd.set("meta", JSON.stringify({ carrierCode: "test" }));
    const ins = (await post(wizard, `${B}/import`, fd)) as { ok: boolean; inspect?: { headerRow: number; fileKind: string } };
    expect(ins.ok).toBe(true);
    expect(ins.inspect).toMatchObject({ headerRow: 3, fileKind: "xlsx" });
  });
});
