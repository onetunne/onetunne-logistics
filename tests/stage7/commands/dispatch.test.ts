/**
 * Етап 7 (S7-1): виконавець командного шару (docs/stage7-design.md §5.0, §9, §10):
 * - DATA_TOOL_NAMES = інструменти даних каталогу; інструменти дій і будь-які записувальні команди асистента/складу/фінансів
 *   недосяжні (unknown_tool) у каналі sidekick (і telegram);
 * - матриця дозволів: власник, працівник, вимкнений працівник, підроблений працівник із finance.view — для КОЖНОГО
 *   інструмента даних; фінанси — owner_only (403) для всіх, крім власника; requireFinance — першим;
 * - недійсний вхід — invalid_input, у тілі лише шляхи полів (без значень);
 * - рядок command_journal на кожен виклик (будь-який результат), без сирого входу.
 */
import fs from "node:fs";
import path from "node:path";
import { count } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { commandJournal } from "~/db/schema";
import { DATA_TOOLS, ACTION_TOOLS, COMMAND_TOOLS } from "~/modules/commands/catalog";
import { accessRefusal, DATA_TOOL_NAMES, executableTool, executeCommand, toolErrorBody, type DataToolName } from "~/modules/commands/dispatch.server";
import { READ_WAREHOUSE_COMMANDS } from "~/modules/commands/queries/warehouse.server";
import { ASSISTANT_TOOLS } from "~/modules/assistant/tools.server";
import { FINANCE_COMMANDS } from "~/modules/finance-reports/commands.server";
import { WAREHOUSE_COMMANDS } from "~/modules/warehouse/commands.server";
import type { Actor } from "~/domain/permissions";
import { createTestEnv, type TestEnv } from "../../helpers";
import { DEACTIVATED, FORGED, OWNER, SAMPLE_INPUTS, STAFF } from "./helpers";

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv();
}, 120_000);
afterAll(async () => {
  await env.close();
});

async function journalCount(): Promise<number> {
  const [r] = await env.handle.db.select({ c: count() }).from(commandJournal);
  return Number(r?.c ?? 0);
}

describe("catalog ↔ dispatcher", () => {
  it("DATA_TOOL_NAMES are exactly the catalog data tools (each has a handler)", () => {
    expect([...DATA_TOOL_NAMES].sort()).toEqual(DATA_TOOLS.map((t) => t.name).sort());
  });

  it("action (stage) tools and unknown names are never executable on the server", () => {
    for (const t of ACTION_TOOLS) {
      expect(executableTool("sidekick", t.name), t.name).toBeNull();
      expect(executableTool("telegram", t.name), t.name).toBeNull();
    }
    for (const t of DATA_TOOLS) expect(executableTool("sidekick", t.name)?.name).toBe(t.name);
    // Канал whatsapp не має жодного інструмента в каталозі (етап 10).
    for (const t of COMMAND_TOOLS) expect(executableTool("whatsapp", t.name)).toBeNull();
  });

  it("write commands of the assistant / warehouse / finance runners are unreachable on channel sidekick", async () => {
    const writes = [
      ...[...ASSISTANT_TOOLS.values()].filter((t) => t.risk !== "read").map((t) => t.name),
      ...[...WAREHOUSE_COMMANDS.values()].filter((c) => c.risk !== "read").map((c) => c.name),
      ...[...FINANCE_COMMANDS.values()].filter((c) => c.risk !== "read").map((c) => c.name),
    ];
    expect(writes).toEqual(expect.arrayContaining(["create_waybill", "cancel_waybill", "reissue_waybill", "update_order_address", "receive_stock", "receive_production"]));
    for (const name of writes) {
      const r = await executeCommand(env.ctx(OWNER), { channel: "sidekick", name, input: { orderNumber: "1001", confirmed: true } });
      expect(r.ok, name).toBe(false);
      if (!r.ok) expect(r.code, name).toBe("unknown_tool");
    }
    // Склад: командний шар викликає лише команди читання.
    for (const n of READ_WAREHOUSE_COMMANDS) expect(WAREHOUSE_COMMANDS.get(n)?.risk, n).toBe("read");
  });

  it("the command layer never passes `confirmed` to a runner and never imports write services", () => {
    const dir = path.resolve("app/modules/commands");
    const files = fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => /\.tsx?$/.test(f)).map((f) => path.join(dir, f));
    for (const file of files) {
      const src = fs.readFileSync(file, "utf8").replace(/^\s*(\*|\/\/).*$/gm, "");
      expect(src, file).not.toMatch(/confirmed\s*:/);
      for (const sym of ["createWaybill(", "cancelWaybill(", "reissueWaybill(", "updateOrderData(", "acceptSuggestion(", "validateOrderById(", "requestShopifyResync(", "refreshShipmentTracking(", "runAssistantTool("]) {
        expect(src.includes(sym), `${path.relative(".", file)} calls ${sym}`).toBe(false);
      }
    }
  });
});

describe("permission matrix (every data tool × owner / staff / deactivated / forged)", () => {
  const FINANCE = new Set(DATA_TOOLS.filter((t) => t.ownerOnly).map((t) => t.name));

  function expected(actor: Actor, name: DataToolName): "ok" | "forbidden" | "owner_only" {
    if (FINANCE.has(name)) return actor === OWNER ? "ok" : "owner_only";
    if (actor === DEACTIVATED) return "forbidden";
    return "ok";
  }

  for (const [label, actor] of [
    ["owner", OWNER],
    ["staff", STAFF],
    ["deactivated staff", DEACTIVATED],
    ["forged staff with finance.view", FORGED],
  ] as const) {
    it(`${label}`, async () => {
      for (const name of DATA_TOOL_NAMES) {
        const before = await journalCount();
        const r = await executeCommand(env.ctx(actor), { channel: "sidekick", name, input: SAMPLE_INPUTS[name] });
        const want = expected(actor, name);
        if (want === "ok") {
          expect(r.ok ? "ok" : r.code, `${label} ${name}`).toBe("ok");
        } else {
          expect(r.ok, `${label} ${name}`).toBe(false);
          if (!r.ok) {
            expect(r.code, `${label} ${name}`).toBe(want);
            expect(r.httpStatus, `${label} ${name}`).toBe(403);
          }
        }
        expect(await journalCount(), `journal row for ${label} ${name}`).toBe(before + 1);
      }
    }, 120_000);
  }

  it("finance: requireFinance comes first — a forged staff actor is refused before the input is even parsed", async () => {
    for (const name of FINANCE) {
      const r = await executeCommand(env.ctx(FORGED), { channel: "sidekick", name, input: { totally: "invalid" } });
      expect(r.ok ? "ok" : r.code, name).toBe("owner_only");
      expect(accessRefusal({ actor: FORGED }, { ownerOnly: true, permission: "finance.view" })).toBe("owner_only");
    }
  });

  it("staff without a tool permission is refused (forbidden); ot_help needs at least one permission", async () => {
    const noWarehouse: Actor = { ...STAFF, id: "staff-no-wh", permissions: new Set([...STAFF.permissions].filter((p) => p !== "warehouse.view")) };
    const r = await executeCommand(env.ctx(noWarehouse), { channel: "sidekick", name: "ot_stock", input: { mode: "summary" } });
    expect(r.ok ? "ok" : r.code).toBe("forbidden");
    const help = await executeCommand(env.ctx(DEACTIVATED), { channel: "sidekick", name: "ot_help", input: { query: "waybill" } });
    expect(help.ok ? "ok" : help.code).toBe("forbidden");
  });
});

describe("errors and journal", () => {
  it("invalid input → invalid_input with field paths only (never the submitted values)", async () => {
    const secret = "Zorinka-Secret-Value";
    const r = await executeCommand(env.ctx(OWNER), { channel: "sidekick", name: "ot_orders_find", input: { country: secret, extra: secret } });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("invalid_input");
    expect(r.httpStatus).toBe(400);
    const body = JSON.stringify(toolErrorBody(r.code, r.issuePaths));
    expect(body).not.toContain(secret);
    expect(body).toContain("country");
  });

  it("unknown tool and unknown order → unknown_tool / not_found; journal tool name is 'unknown' for raw names", async () => {
    const r1 = await executeCommand(env.ctx(OWNER), { channel: "sidekick", name: "drop table orders; --", input: {} });
    expect(r1.ok ? "ok" : r1.code).toBe("unknown_tool");
    expect(r1.httpStatus).toBe(404);
    const r2 = await executeCommand(env.ctx(OWNER), { channel: "sidekick", name: "ot_order_status", input: { orderNumber: "#424242" } });
    expect(r2.ok ? "ok" : r2.code).toBe("not_found");
    const rows = await env.handle.db.select().from(commandJournal);
    expect(rows.some((row) => row.tool === "unknown" && row.outcome === "unknown_tool")).toBe(true);
    expect(rows.some((row) => row.tool.includes("drop"))).toBe(false);
  });

  it("journal rows: actor id + role, outcome, duration, response chars, input SHA-256 — no raw input", async () => {
    const r = await executeCommand(env.ctx(STAFF), { channel: "sidekick", name: "ot_order_status", input: { orderNumber: "1004" } }, { startedAt: Date.now() - 5 });
    expect(r.ok).toBe(true);
    const rows = await env.handle.db.select().from(commandJournal);
    const last = rows.sort((a, b) => b.id - a.id)[0]!;
    expect(last).toMatchObject({ channel: "sidekick", tool: "ot_order_status", actorId: STAFF.id, actorRole: "staff", outcome: "ok" });
    expect(last.durationMs).toBeGreaterThanOrEqual(5);
    expect(last.responseChars).toBe(r.responseChars);
    expect(last.inputSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(last)).not.toContain("1004");
  });

  it("journal: opts.journal=false writes nothing (the route writes its own row)", async () => {
    const before = await journalCount();
    const r = await executeCommand(env.ctx(OWNER), { channel: "sidekick", name: "ot_help", input: { query: "waybill" } }, { journal: false });
    expect(r.ok).toBe(true);
    expect(r.journaled).toBe(false);
    expect(await journalCount()).toBe(before);
  });
});
