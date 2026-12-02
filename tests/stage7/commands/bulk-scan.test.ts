/**
 * Етап 7 (інтеграційний раунд I-B): `ot_bulk_candidates.scanTruncated` — ознака, що фільтр охопив більше за
 * BULK_SCAN_LIMIT замовлень і перегляд computeBulkCandidates розглянув лише перші (Sidekick просить звузити фільтр).
 * 5 000+ замовлень у тестовій базі засівати дорого, тож перегляд підмінено (vi.mock) — перевіряється проєкція командного
 * шару: ознака передається як є, лічильники не змінюються, вихід проходить сувору схему каталогу й межу розміру.
 * Опис інструмента й інструкція розширення називають саме BULK_SCAN_LIMIT (інакше Sidekick пояснить неправильно).
 */
import fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { BulkCandidates } from "~/modules/bulk-operations/candidates.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import { OWNER } from "./helpers";

const m = vi.hoisted(() => ({ scanTruncated: false }));
vi.mock("~/modules/bulk-operations/candidates.server", async (importOriginal) => {
  const orig = await importOriginal<typeof import("~/modules/bulk-operations/candidates.server")>();
  return {
    ...orig,
    computeBulkCandidates: async (_ctx: unknown, kind: BulkCandidates["kind"]): Promise<BulkCandidates> => ({
      kind,
      matched: orig.BULK_SCAN_LIMIT,
      excluded: 0,
      ready: [{ orderId: "00000000-0000-4000-8000-000000000001", orderNumber: "#1001", status: "awaiting_review", shipmentId: null }],
      blocked: [{ orderId: "00000000-0000-4000-8000-000000000002", orderNumber: "#1002", status: "paid", shipmentId: null, code: "blocked.status" }],
      scanTruncated: m.scanTruncated,
      forecast: null,
    }),
  };
});

const { executeCommand } = await import("~/modules/commands/dispatch.server");
const { commandToolByName } = await import("~/modules/commands/catalog");
const { BULK_SCAN_LIMIT } = await import("~/modules/bulk-operations/candidates.server");

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv({ seed: false });
});
afterAll(async () => {
  await env.close();
});

describe("ot_bulk_candidates.scanTruncated", () => {
  for (const flag of [true, false]) {
    it(`passes the preview's scanTruncated (${flag}) through unchanged, counts untouched`, async () => {
      m.scanTruncated = flag;
      const r = await executeCommand(env.ctx(OWNER), { channel: "sidekick", name: "ot_bulk_candidates", input: { kind: "waybills.create", filter: { country: "DE" } } });
      expect(r.ok ? "ok" : r.code).toBe("ok");
      const out = (r.ok ? r.output : null) as { scanTruncated: boolean; matched: number; ready: number; blocked: number; results: Array<{ url: string }> };
      expect(out.scanTruncated).toBe(flag);
      expect([out.matched, out.ready, out.blocked]).toEqual([BULK_SCAN_LIMIT, 1, 1]);
      expect(out.results[0]).toEqual({ url: "app://app/bulk/waybills.create?country=DE" });
    });
  }

  it("the tool description and the data-extension instructions name the real BULK_SCAN_LIMIT", () => {
    expect(commandToolByName("ot_bulk_candidates")!.description).toContain(`only the first ${BULK_SCAN_LIMIT} matching orders were checked`);
    const instructions = fs.readFileSync("extensions/ot-sidekick-data/instructions.md", "utf8");
    expect(instructions).toContain(`more than ${BULK_SCAN_LIMIT} orders matched and only the first ${BULK_SCAN_LIMIT} were checked`);
  });
});
