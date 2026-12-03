/**
 * Етап 8 (S8-2A): крок «насоса» демо orders.bulk_waybills (screens/orders-registry.server.ts, docs/stage8-design.md §11) —
 * обробляє лише масові операції, підтверджені ЧЕРЕЗ БОТА (рядок журналу bulk.waybills або bulk.revalidate з ціллю
 * bulk_operation), частинами ≤ DEMO_PUMP_MAX_ITEMS тим самим кодом, що фонове завдання (збережений актор із поточними
 * правами); операцію, підтверджену в застосунку, не чіпає; у робочому режимі нічого не робить. PGlite (PostgreSQL — з
 * TEST_DATABASE_URL).
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bulkOperationItems, bulkOperations, orders } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { cancelBulkOperation, confirmBulkOperation, previewBulkOperation } from "~/modules/bulk-operations/operations.server";
import { DEMO_PUMP_MAX_ITEMS } from "~/modules/commands/limits";
import { listPumpSteps } from "~/modules/messenger/registry";
import { registerBuiltinScreens } from "~/modules/messenger/screens/index.server";
import { pumpBotBulkOperations } from "~/modules/messenger/screens/orders-registry.server";
import { validateOrderById } from "~/modules/orders/workflow.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import { DEMO_OWNER } from "../core/helpers";
import { harness, plain, type OrdersHarness } from "./helpers";

describe("demo pump step for bot-confirmed bulk operations", () => {
  let env: TestEnv;
  let h: OrdersHarness;

  const items = async (operationId: string) => env.handle.db.select().from(bulkOperationItems).where(eq(bulkOperationItems.operationId, operationId));
  const status = async (operationId: string) => (await env.handle.db.select().from(bulkOperations).where(eq(bulkOperations.id, operationId)))[0]!.status;

  beforeAll(async () => {
    env = await createTestEnv();
    h = harness(env);
    const sys = env.ctx(SYSTEM_ACTOR);
    for (const n of ["#1001", "#1002", "#1003", "#1007", "#1009", "#1011", "#1012"]) await validateOrderById(sys, await env.orderId(n), "manual");
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });

  it("is registered once under the S8-2A registry", () => {
    registerBuiltinScreens();
    expect(listPumpSteps().filter((s) => s.name === "orders.bulk_waybills")).toHaveLength(1);
  });

  it("an operation confirmed in the app (not via the bot) is not touched", async () => {
    const ctx = { ...env.ctx(DEMO_OWNER), mode: "demo" as const };
    const preview = await previewBulkOperation(ctx, { kind: "waybills.create", filter: {} });
    const r = await confirmBulkOperation(ctx, { operationId: preview.operationId!, idsSha256: preview.idsSha256!, version: preview.version!, expectedKind: "waybills.create" });
    expect(r.ok).toBe(true);
    expect(await pumpBotBulkOperations(h.deps)).toBe(0);
    expect(await status(preview.operationId!)).toBe("queued");
    expect((await cancelBulkOperation(ctx, preview.operationId!)).ok).toBe(true);
  });

  it("a bot-confirmed operation is processed in bounded parts (≤ DEMO_PUMP_MAX_ITEMS per call) until completed; production → nothing", async () => {
    const chat = await h.link(DEMO_OWNER, "sim-pump-owner");
    await chat.tap("w:all", null);
    const confirm = await chat.last();
    const yes = confirm.buttons.flat().find((b) => b.callback?.startsWith("cf:y:"))!.callback!;
    await chat.tap(yes, confirm.messageId);
    expect(plain((await chat.message(confirm.messageId)).html)).toContain("Поставлено в чергу: 7 замовлень");
    const [op] = await env.handle.db.select().from(bulkOperations).where(eq(bulkOperations.status, "queued"));
    expect(op).toBeDefined();

    expect(await pumpBotBulkOperations({ ...h.deps, ctx: { ...h.deps.ctx, mode: "production" } })).toBe(0);
    expect(await status(op!.id)).toBe("queued");

    expect(await pumpBotBulkOperations(h.deps)).toBe(DEMO_PUMP_MAX_ITEMS);
    expect((await items(op!.id)).filter((i) => i.status === "pending")).toHaveLength(7 - DEMO_PUMP_MAX_ITEMS);
    expect(await status(op!.id)).toBe("running");
    expect(await pumpBotBulkOperations(h.deps)).toBe(2);
    expect(await status(op!.id)).toBe("completed");
    expect(await pumpBotBulkOperations(h.deps)).toBe(0);
  });

  it("a bot-confirmed bulk check of paid orders (bulk.revalidate) is processed by the same step (fresh paid orders → checked)", async () => {
    const chat = h.chat("sim-pump-owner");
    const paid = await env.handle.db.select({ id: orders.id }).from(orders).where(eq(orders.status, "paid"));
    expect(paid.length).toBeGreaterThan(0);
    await chat.tap("w:all:chk", null);
    const confirm = await chat.last();
    const yes = confirm.buttons.flat().find((b) => b.callback?.startsWith("cf:y:"))!.callback!;
    await chat.tap(yes, confirm.messageId);
    const [op] = await env.handle.db
      .select()
      .from(bulkOperations)
      .where(and(eq(bulkOperations.kind, "orders.revalidate"), eq(bulkOperations.status, "queued")));
    expect(op).toMatchObject({ itemCount: paid.length });
    let processed = 0;
    for (let i = 0; i < 10 && ["queued", "running"].includes(await status(op!.id)); i++) processed += await pumpBotBulkOperations(h.deps);
    expect(processed).toBe(paid.length);
    expect(["completed", "completed_with_errors"]).toContain(await status(op!.id));
    expect(await env.handle.db.select({ id: orders.id }).from(orders).where(eq(orders.status, "paid"))).toHaveLength(0);
  });
});
