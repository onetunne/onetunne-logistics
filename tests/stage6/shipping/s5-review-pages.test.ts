/**
 * Етап 6, крок S5 (пакет P2): майстер імпорту (docs/stage6-design.md §18.5) після огляду.
 * - R9-42: у демо перевізник за замовчуванням — тестовий (зразок «Приклад CSV (демо)» містить лише його TEST-номери),
 *   у робочому — Нова пошта; «Сума за рахунком» типово «Як у рядках файлу» (R4-11);
 * - R4-08: рішення власника щодо підозрілих рядків підсумків доходять від форми до сервісу (поле `totalDecisions`).
 * Дані вигадані.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RequestContext } from "~/server/types";
import { OWNER, type TestEnv } from "../../helpers";
import { renderPage } from "../../pages/insights-render";
import { openImportEnv } from "../import/helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

let env: TestEnv;
let wizard: typeof import("~/pages/finance-shipping-import");
const NOW = new Date("2026-11-11T09:00:00Z");
const B = "http://localhost/demo/finance/shipping";
function setContext(mode: "demo" | "production" = "demo", locale: "uk" | "en" = "uk") {
  m.ctx = { ...env.ctx(OWNER), mode, now: () => NOW, basePath: mode === "demo" ? "/demo" : "/app", locale };
}
const get = (url: string) => wizard.loader({ request: new Request(url), params: {}, context: {} } as never) as Promise<{ defaultCarrier: string; carriers: string[] }>;
const post = (body: FormData) => wizard.action({ request: new Request(`${B}/import`, { method: "POST", body }), params: {}, context: {} } as never) as Promise<unknown>;

beforeAll(async () => {
  env = await openImportEnv();
  wizard = await import("~/pages/finance-shipping-import");
});
afterAll(async () => {
  await env.close();
});

describe("R9-42: the demo wizard defaults to the sample's carrier", () => {
  it("loader: demo → test carrier (still offering Nova Post); production → Nova Post", async () => {
    setContext("demo");
    expect(await get(`${B}/import`)).toMatchObject({ defaultCarrier: "test", carriers: ["nova_post", "test"] });
    setContext("production");
    expect(await get("http://localhost/app/finance/shipping/import")).toMatchObject({ defaultCarrier: "nova_post", carriers: ["nova_post"] });
  });

  it("step 1 renders the test carrier selected and the control currency «Як у рядках файлу» selected (uk/en)", async () => {
    setContext("demo");
    const route = { path: "finance/shipping/import", loader: wizard.loader, action: wizard.action, Component: wizard.default };
    const html = await renderPage(route as never, "/demo/finance/shipping/import", OWNER);
    expect(html).toMatch(/<option value="test" selected="">Тестовий перевізник \(демо\)<\/option>/);
    expect(html).toMatch(/<option value="" selected="">Як у рядках файлу<\/option>/);
    const en = await renderPage(route as never, "/demo/finance/shipping/import", OWNER, "en");
    expect(en).toMatch(/<option value="" selected="">Same as the file lines<\/option>/);
  });
});

describe("R4-08: the owner's decision on a suspected total reaches the service", () => {
  const csv = "Номер ЕН;Послуга;Сума;Валюта\n20450000009801;Доставка;500,00;UAH\n;;500,00;UAH\n";
  const form = (decisions: Record<string, string> | null) => {
    const fd = new FormData();
    fd.set("intent", "check");
    fd.set("source", "text");
    fd.set("csvText", csv);
    fd.set("meta", JSON.stringify({ carrierCode: "nova_post", documentKind: "invoice", invoiceNumber: "S5-P1" }));
    fd.set("mapping", JSON.stringify({ sheetIndex: 0, headerRow: 1, profile: { columns: { waybill: 0, service: 1, amount: 2, currency: 3 }, decimalSeparator: "," } }));
    if (decisions) fd.set("totalDecisions", JSON.stringify(decisions));
    return fd;
  };

  it("without a decision the check lists the row (save blocked); with «total» it becomes a total row", async () => {
    setContext("demo");
    const r1 = (await post(form(null))) as { ok: boolean; check?: { summary: { suspectedTotals: number; totalRows: number }; suspectedTotals: Array<{ ref: string; decision: string | null }> } };
    expect(r1.ok).toBe(true);
    expect(r1.check?.summary).toMatchObject({ suspectedTotals: 1, totalRows: 0 });
    expect(r1.check?.suspectedTotals).toMatchObject([{ ref: "CSV:3", decision: null }]);
    const r2 = (await post(form({ "CSV:3": "total" }))) as typeof r1;
    expect(r2.check?.summary).toMatchObject({ suspectedTotals: 0, totalRows: 1 });
    expect(r2.check?.suspectedTotals).toMatchObject([{ ref: "CSV:3", decision: "total" }]);
  });
});
