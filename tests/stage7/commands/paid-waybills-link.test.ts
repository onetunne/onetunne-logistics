/**
 * Етап 7, фінальний огляд (bulk, знахідка 2 — запит ведучому R2): «накладні для всіх оплачених» через Sidekick.
 * Ланцюжок за документацією: ot_bulk_candidates(waybills.create, status=paid) → посилання на масову перевірку →
 * підтвердження й обробка → знову посилання на накладні з тієї самої відповіді. Раніше посилання несло `status=paid`, а
 * масова перевірка переводить «Оплачено» в «Очікує перевірки» — сторінка накладних за тим посиланням мала 0 готових і до,
 * і після перевірки (глухий кут). Тепер посилання на накладні — без статусів типового набору виду (waybillScopeFilter):
 * числа відповіді лишаються за явним фільтром, а сторінка за посиланням показує перевірені замовлення готовими.
 * Те саме правило — посилання ot_orders_find (noWaybill: true). Дані — вигадані демо-замовлення.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { computeBulkCandidates } from "~/modules/bulk-operations/candidates.server";
import { confirmBulkOperation, previewBulkOperation, processBulkOperationChunk } from "~/modules/bulk-operations/operations.server";
import { bulkFilterFromQuery, type BulkFilter } from "~/modules/commands/catalog";
import { executeCommand } from "~/modules/commands/dispatch.server";
import type { TestEnv } from "../../helpers";
import { DEMO_OWNER, FAR_DEADLINE, openBulkEnv } from "../bulk/helpers";

let env: TestEnv;
beforeAll(async () => {
  env = await openBulkEnv();
}, 180_000);
afterAll(async () => {
  await env?.close();
});

type Candidates = { matched: number; ready: number; blocked: number; results: Array<{ url: string }> };
type Found = { total: number; results: Array<{ url: string }> };

async function run<T>(name: string, input: unknown): Promise<T> {
  const r = await executeCommand(env.ctx(DEMO_OWNER), { channel: "sidekick", name, input });
  if (!r.ok) throw new Error(`${name} → ${r.code}`);
  return r.output as T;
}

/** Фільтр сторінки з посилання `app://app/bulk/<вид>?…` (так його розбирає loader сторінки /bulk/:kind). */
function filterOfLink(url: string): BulkFilter {
  const parsed = bulkFilterFromQuery(new URL(url.replace("app://app", "http://x")).searchParams);
  if (!parsed.ok) throw new Error(`bad filter in ${url}`);
  return parsed.filter;
}

describe("«waybills for all paid orders» via Sidekick: the waybill link is not a dead end", () => {
  it("status=paid: numbers keep the explicit filter; waybill link without status; after revalidation the link has ready orders", async () => {
    const ctx = env.ctx(DEMO_OWNER);
    const first = await run<Candidates>("ot_bulk_candidates", { kind: "waybills.create", filter: { status: ["paid"] } });
    // Числа — за явним фільтром (жодне оплачене ще не перевірене).
    expect(first.matched).toBeGreaterThan(0);
    expect(first.ready).toBe(0);
    expect(first.blocked).toBe(first.matched);
    const urls = first.results.map((r) => r.url);
    expect(urls).toEqual(["app://app/bulk/waybills.create", "app://app/bulk/orders.revalidate?status=paid"]);

    // Людина відкриває посилання масової перевірки й підтверджує.
    const p = await previewBulkOperation(ctx, { kind: "orders.revalidate", filter: filterOfLink(urls[1]!) });
    expect(await confirmBulkOperation(ctx, { operationId: p.operationId!, idsSha256: p.idsSha256!, version: 1 })).toMatchObject({ ok: true });
    await processBulkOperationChunk(ctx, p.operationId!, { maxItems: 500, deadlineAt: FAR_DEADLINE() });

    // Повертається за посиланням на накладні з тієї самої відповіді: перевірені замовлення — готові.
    const after = await computeBulkCandidates(ctx, "waybills.create", filterOfLink(urls[0]!));
    const noStatus = await computeBulkCandidates(ctx, "waybills.create", {});
    expect(noStatus.ready.length).toBeGreaterThan(0);
    expect(after.ready.length).toBe(noStatus.ready.length);
  });

  it("other filter fields are kept; statuses outside the default scope stay; the revalidate link keeps the explicit filter", async () => {
    const de = await run<Candidates>("ot_bulk_candidates", { kind: "waybills.create", filter: { status: ["paid", "awaiting_review"], country: "DE" } });
    expect(de.results[0]!.url).toBe("app://app/bulk/waybills.create?country=DE");
    const packed = await run<Candidates>("ot_bulk_candidates", { kind: "waybills.create", filter: { status: ["packed"] } });
    expect(packed.results[0]!.url).toBe("app://app/bulk/waybills.create?status=packed");
    const reval = await run<Candidates>("ot_bulk_candidates", { kind: "orders.revalidate", filter: { status: ["paid"] } });
    expect(reval.results[0]!.url).toBe("app://app/bulk/orders.revalidate?status=paid");
  });

  it("ot_orders_find (noWaybill: true, status paid): the bulk waybill link has no status, other fields stay", async () => {
    const found = await run<Found>("ot_orders_find", { noWaybill: true, status: ["paid"], country: "DE" });
    expect(found.results.map((r) => r.url)).toContain("app://app/bulk/waybills.create?country=DE");
    expect(found.results.some((r) => r.url.includes("waybills.create?status="))).toBe(false);
  });
});
