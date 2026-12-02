/**
 * Етап 7 (фінальний огляд, знахідка «bulk» 2): «накладні для всіх оплачених» не заводять у глухий кут. Накладну
 * створюють лише для «Очікує перевірки», а масова перевірка переводить «Оплачено» в «Очікує перевірки» — тож фільтр
 * status=paid на сторінці накладних не має готових ні до, ні після перевірки. Посилання на створення накладних (зі
 * сторінки перевірки, з її прогресу, зі сторінки накладних із таким фільтром і — запит до ведучого — з ot_bulk_candidates)
 * будує waybillScopeFilter: той самий фільтр без статусів «до накладної» (типовий набір виду їх уже охоплює).
 * Семантика computeBulkCandidates для явного фільтра не змінюється. PGlite; дані вигадані (демо).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makeActor, type Actor } from "~/domain/permissions";
import { DICTIONARIES } from "~/i18n";
import { computeBulkCandidates, waybillScopeFilter, waybillStatusFilterNeverReady } from "~/modules/bulk-operations/candidates.server";
import { bulkFilterFromQuery } from "~/modules/commands/catalog";
import { bulkPagePath, loadBulkCandidates } from "~/modules/commands/queries/bulk-candidates.server";
import type { RequestContext } from "~/server/types";
import type { TestEnv } from "../../helpers";
import { renderPage } from "../../stage6/analytics/render";
import { DEMO_OWNER, openBulkEnv } from "./helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null, fetcherData: undefined as unknown }));
vi.mock("~/server/context.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/context.server")>()),
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));
// Дані, які на клієнті повернув би useFetcher (опитування прогресу на сторінці /bulk/:kind). Решта — справжня.
vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  return {
    ...actual,
    useFetcher: (...args: Parameters<typeof actual.useFetcher>) => {
      const real = actual.useFetcher(...args);
      return m.fetcherData === undefined ? real : { ...real, state: "idle", data: m.fetcherData };
    },
  };
});

const NO_WAYBILLS = makeActor({ id: "demo-staff", displayName: "No waybills", role: "staff", overrides: { revoke: ["waybills.create"] } });

let env: TestEnv;
let bulkPage: typeof import("~/pages/bulk-operation");
let statusPage: typeof import("~/pages/operation-status");
const BASE = "http://localhost/demo";
const uk = DICTIONARIES.uk;

function setCtx(actor: Actor = DEMO_OWNER) {
  m.ctx = { ...env.ctx(actor), mode: "demo", basePath: "/demo", locale: "uk" };
}

beforeAll(async () => {
  env = await openBulkEnv(); // свіжі демо-дані: усі замовлення «Оплачено» (ще не перевірені)
  bulkPage = await import("~/pages/bulk-operation");
  statusPage = await import("~/pages/operation-status");
}, 180_000);

afterAll(async () => {
  await env?.close();
});

beforeEach(() => {
  setCtx();
  m.fetcherData = undefined;
});

async function loadBulk(kind: string, query = "") {
  return bulkPage.loader({ request: new Request(`${BASE}/bulk/${kind}${query}`), params: { kind }, context: {} } as never);
}

async function render(page: typeof bulkPage | typeof statusPage, url: string, path: string) {
  const r = await renderPage(page as never, url, { actor: DEMO_OWNER, locale: "uk", basePath: "/demo", path });
  expect(r.status, url).toBe(200);
  return r.html.replace(/<script[\s\S]*?<\/script>/g, " ").replace(/&amp;/g, "&");
}

const params = (url: string) => new URLSearchParams(url.split("?")[1] ?? "");
const escape = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** <a href="…" …>text< — посилання з точною адресою (React Router додає data-discover). */
const linkRe = (href: string, text = "") => new RegExp(`href="${escape(href)}"[^>]*>${escape(text)}`);

describe("waybillScopeFilter (pure)", () => {
  it("drops only statuses the waybill default scope already covers; keeps the rest of the filter", () => {
    expect(waybillScopeFilter({ status: ["paid"] })).toEqual({});
    expect(waybillScopeFilter({ status: ["paid"], country: "DE", delay: "waiting_waybill" })).toEqual({ country: "DE", delay: "waiting_waybill" });
    expect(waybillScopeFilter({ status: ["awaiting_review", "needs_correction"] })).toEqual({});
    expect(waybillScopeFilter({ status: ["paid"], orderNumbers: ["#1001"] })).toEqual({ orderNumbers: ["#1001"] });
    const packed = { status: ["packed" as const] };
    expect(waybillScopeFilter(packed)).toBe(packed);
    const mixed = { status: ["paid" as const, "packed" as const] };
    expect(waybillScopeFilter(mixed)).toBe(mixed);
    const none = { country: "DE" };
    expect(waybillScopeFilter(none)).toBe(none);
    expect(waybillStatusFilterNeverReady({ status: ["paid"] })).toBe(true);
    expect(waybillStatusFilterNeverReady({ status: ["paid", "needs_correction"] })).toBe(true);
    expect(waybillStatusFilterNeverReady({ status: ["paid", "awaiting_review"] })).toBe(false);
    expect(waybillStatusFilterNeverReady({ status: ["packed"] })).toBe(false);
    expect(waybillStatusFilterNeverReady({})).toBe(false);
  });
});

describe("«create waybills for all paid orders»: the suggested re-check leads on to waybill creation", () => {
  it("waybills page with status=paid: 0 ready, re-check hint AND a link to the same filter without the status", async () => {
    const data = await loadBulk("waybills.create", "?status=paid&country=DE");
    expect(data.dryRun!.ready).toBe(0);
    expect(data.waybillsPath).toBe("bulk/waybills.create?country=DE");
    expect((await loadBulk("waybills.create", "?status=paid")).waybillsPath).toBe("bulk/waybills.create");
    // Фільтр, що може дати готові, — без підказки.
    expect((await loadBulk("waybills.create", "?status=paid,awaiting_review")).waybillsPath).toBeNull();
    expect((await loadBulk("waybills.create")).waybillsPath).toBeNull();
    const html = await render(bulkPage, `${BASE}/bulk/waybills.create?status=paid`, "bulk/:kind");
    expect(html).toContain(uk["bulkOp.hint.statusNeverReady"]!);
    expect(html).toMatch(linkRe("/demo/bulk/waybills.create", `${uk["bulkOp.hint.allAwaitingWaybill"]!}<`));
    expect(html).toContain(`href="/demo/bulk/orders.revalidate?status=paid"`);
  });

  it("re-check via the suggested link, then the offered waybill link has ready orders (= the default scope)", async () => {
    // Sidekick: ot_bulk_candidates(waybills.create, status=paid) → 0 готових, усі «не перевірені», посилання на перевірку.
    const first = await loadBulkCandidates(env.ctx(DEMO_OWNER), { kind: "waybills.create", filter: { status: ["paid"] } } as never);
    expect(first.ready).toBe(0);
    const revalidateUrl = first.results.map((r) => ("url" in r ? r.url : "")).find((u) => u.includes("orders.revalidate"))!;
    expect(revalidateUrl).toContain("status=paid");
    const rq = bulkFilterFromQuery(params(revalidateUrl));
    if (!rq.ok) throw new Error("bad filter");
    const revalidatePage = await loadBulk("orders.revalidate", `?${params(revalidateUrl).toString()}`);
    expect(revalidatePage.waybillsPath).toBe("bulk/waybills.create");
    expect(await render(bulkPage, `${BASE}/bulk/orders.revalidate?status=paid`, "bulk/:kind")).toMatch(linkRe("/demo/bulk/waybills.create", `${uk["bulkOp.hint.nextWaybills"]!}<`));

    // Людина підтверджує перевірку на сторінці (дія сторінки) і обробка завершується (демо-«насос» сторінки прогресу).
    const post = (fields: Record<string, string>) =>
      bulkPage.action({
        request: new Request(`${BASE}/bulk/orders.revalidate`, { method: "POST", body: new URLSearchParams(fields) }),
        params: { kind: "orders.revalidate" },
        context: {},
      } as never);
    const p = await post({ intent: "preview", filter: "status=paid", exclude: "" });
    if (!p.ok || p.intent !== "preview" || !p.preview.operationId) throw new Error("no preview");
    const id = p.preview.operationId;
    expect(await post({ intent: "confirm", operationId: id, idsSha256: p.preview.idsSha256!, version: "1" })).toMatchObject({ ok: true, intent: "confirm" });
    let progress: Awaited<ReturnType<typeof statusPage.loader>> | null = null;
    for (let i = 0; i < 30; i++) {
      progress = await statusPage.loader({ request: new Request(`${BASE}/operations/${id}`), params: { operationId: id }, context: {} } as never);
      if (!progress.detail.live) break;
    }
    expect(progress!.detail.operation.status).toMatch(/^completed/);

    // Посилання «Створити накладні» (сторінка прогресу, прогрес на сторінці перевірки, підсумок перевірки) — без status.
    expect(progress!.waybillsQuery).toBe("");
    expect(await render(statusPage, `${BASE}/operations/${id}`, "operations/:operationId")).toMatch(
      linkRe("/demo/bulk/waybills.create", `<span class="ot-button__label">${uk["bulkOp.hint.nextWaybills"]!}<`),
    );
    m.fetcherData = progress;
    const inline = await render(bulkPage, `${BASE}/bulk/orders.revalidate?status=paid&operation=${id}`, "bulk/:kind");
    m.fetcherData = undefined;
    expect(inline).toContain(uk["bulkOp.progress.title"]!);
    expect(inline).toMatch(linkRe("/demo/bulk/waybills.create", `<span class="ot-button__label">${uk["bulkOp.hint.nextWaybills"]!}<`));

    // За посиланням — готові є (ті самі, що в типовому наборі), а з status=paid — 0 (явний фільтр не змінювався).
    const followed = await loadBulk("waybills.create");
    const noStatus = await computeBulkCandidates(env.ctx(DEMO_OWNER), "waybills.create", {});
    expect(noStatus.ready.length).toBeGreaterThan(0);
    expect(followed.dryRun!.ready).toBe(noStatus.ready.length);
    expect((await computeBulkCandidates(env.ctx(DEMO_OWNER), "waybills.create", { status: ["paid"] })).ready).toHaveLength(0);
    // Запит до ведучого (bulk-candidates.server.ts): посилання ot_bulk_candidates на накладні — з waybillScopeFilter.
    expect(bulkPagePath("waybills.create", waybillScopeFilter({ status: ["paid"] }), null)).toBe("/bulk/waybills.create");
  });

  it("no waybill link for a person without the waybill permissions (the page would answer 403)", async () => {
    setCtx(NO_WAYBILLS);
    expect((await loadBulk("orders.revalidate", "?status=paid")).waybillsPath).toBeNull();
  });
});
