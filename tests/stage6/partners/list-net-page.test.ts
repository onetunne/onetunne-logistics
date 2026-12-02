/**
 * Етап 6, S5 (R5-19): список партнерів не показує скасовану винагороду як нараховану. Колонка — «Нараховано (з
 * коригуваннями)» (чиста сума: нарахування + коригування / скасування), а коли коригування ≠ 0 — рядок «у т.ч. нараховано …
 * · коригування …» (як у картці партнера). uk і en.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RequestContext } from "~/server/types";
import { createTestEnv, OWNER, type TestEnv } from "../../helpers";
import { renderPage } from "../../pages/insights-render";
import { addSale, g1Order, makePartner, recognize, sync } from "./helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

let env: TestEnv;
let list: typeof import("~/pages/finance-partners");
const now = new Date("2026-11-28T10:00:00Z");
const setContext = (locale: "uk" | "en" = "uk") => {
  m.ctx = { ...env.ctx(OWNER), now: () => now, basePath: "/demo", locale };
};
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;| | /g, " ")
    .replace(/\s+/g, " ");
const listRoute = () => ({ path: "finance/partners", loader: list.loader, action: list.action, Component: list.default });
const recognized = (on: string) => ({ finance: { state: "recognized" as const, recognizedOn: on, recognizedAt: new Date(`${on}T10:00:00Z`), newlyRecognized: true } });

beforeAll(async () => {
  env = await createTestEnv({ seed: false });
  list = await import("~/pages/finance-partners");
});
afterAll(async () => {
  await env.close();
});

describe("R5-19 — partner list column shows net commission", () => {
  it("accrual 11,70 then a full refund → the list shows 0,00 with «incl. accrued 11,70 · adjustments −11,70», not «Accrued 11,70»", async () => {
    await makePartner(env, { name: "Демо-скасований", codes: [{ source: "discount_code", code: "NETCOL" }] });
    const o = await g1Order(env, "NETCOL");
    await recognize(env, o, "2026-10-05");
    await sync(env, o, recognized("2026-10-05"));
    await addSale(env.handle.db, o, { kind: "return", lineType: "PRODUCT", total: "-117.00", happenedAt: "2026-11-15T09:00:00Z" });
    await addSale(env.handle.db, o, { kind: "refund", lineType: "SHIPPING", total: "-12.00", happenedAt: "2026-11-15T09:00:00Z" });
    await sync(env, o, { now: new Date("2026-11-15T12:00:00Z") });

    setContext("uk");
    const uk = text(await renderPage(listRoute() as never, "/demo/finance/partners", OWNER));
    expect(uk).toContain("Нараховано (з коригуваннями)");
    const row = uk.slice(uk.indexOf("Демо-скасований"), uk.indexOf("Очікується", uk.indexOf("Демо-скасований")));
    // Чиста сума 0,00 і розбивка; первинні 11,70 — лише в розбивці (раніше: «Нараховано 11,70 EUR»).
    expect(row).toContain("Нараховано (з коригуваннями) 0,00 EUR у т.ч. нараховано 11,70 EUR · коригування -11,70 EUR");
    expect(row).not.toMatch(/Нараховано (\(з коригуваннями\) )?11,70/);

    setContext("en");
    const en = text(await renderPage(listRoute() as never, "/demo/finance/partners", OWNER, "en"));
    expect(en).toContain("Accrued (net of adjustments)");
    expect(en).toContain("Accrued (net of adjustments) €0.00 incl. accrued €11.70 · adjustments -€11.70");
    expect(en).not.toMatch(/partners\.[a-z]/);
  });

  it("no adjustments → only the net amount, without a breakdown line", async () => {
    await makePartner(env, { name: "Демо-без-коригувань", codes: [{ source: "discount_code", code: "NETPLAIN" }] });
    const o = await g1Order(env, "NETPLAIN");
    await recognize(env, o, "2026-10-05");
    await sync(env, o, recognized("2026-10-05"));
    setContext("uk");
    const uk = text(await renderPage(listRoute() as never, "/demo/finance/partners", OWNER));
    const row = uk.slice(uk.indexOf("Демо-без-коригувань"), uk.indexOf("Очікується", uk.indexOf("Демо-без-коригувань")));
    expect(row).toContain("Нараховано (з коригуваннями) 11,70 EUR");
    expect(row).not.toContain("у т.ч. нараховано");
  });
});
