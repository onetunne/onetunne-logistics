/**
 * Етап 8 (S8-3A): «насос» демо для сповіщень (docs/stage8-design.md §11) — від початку до кінця через СПРАВЖНЄ ядро й
 * SimulatorTransport (повідомлення в messenger_sim_messages), PGlite (і PostgreSQL з TEST_DATABASE_URL). Перевіряється:
 * перший прохід лише ставить курсори; імітоване замовлення демо → сповіщення в чаті симулятора власника й працівника
 * (одне на кожного); прив'язка працівника → подія власнику; насос обмежений (≤ maxSteps), без роботи — 0; прохід джерел
 * не частіше ніж раз на 5 с; у робочому режимі — нічого.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { messengerCursors, messengerJournal, messengerOutbox, orders } from "~/db/schema";
import { insertSimulatedOrder } from "~/db/seed/seed.server";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import type { CoreDeps } from "~/modules/messenger/core.server";
import { PUMP_SCAN_MIN_INTERVAL_MS } from "~/modules/messenger/notifications/pump.server";
import { pumpMessenger } from "~/modules/messenger/pump.server";
import { listPumpSteps } from "~/modules/messenger/registry";
import { listSimMessages } from "~/modules/messenger/simulator/chat.server";
import { SimulatorTransport } from "~/modules/messenger/simulator/transport.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import { DEMO_OWNER, DEMO_STAFF, OWNER_IDS, SENDER, clock, linkChat } from "../core/helpers";
import { optInNewOrders } from "./helpers";

const OWNER_CHAT = "sim-pump-owner-1";
const STAFF_CHAT = "sim-pump-staff-1";

const htmlOf = (rows: Array<{ payload: Record<string, unknown> }>) => rows.map((r) => String(r.payload.html ?? "")).join("\n");

describe("demo pump: notifications end-to-end through the simulator", () => {
  let env: TestEnv;
  let deps: CoreDeps;
  const time = clock();

  beforeAll(async () => {
    env = await createTestEnv();
    deps = { ctx: { ...env.ctx(SYSTEM_ACTOR), now: time.now }, transport: new SimulatorTransport(env.handle.db, { now: time.now }), ownerIds: OWNER_IDS };
    await linkChat(deps, DEMO_OWNER, OWNER_CHAT);
  }, 180_000);
  afterAll(async () => {
    await env?.close();
  });

  it("the first pump only sets the cursors; a simulated paid order → one notification in each linked simulator chat", async () => {
    const first = await pumpMessenger(deps, { maxSteps: 10 });
    expect(first.steps).toBeGreaterThanOrEqual(1);
    expect((await env.handle.db.select().from(messengerCursors)).length).toBeGreaterThan(0);
    expect(htmlOf(await listSimMessages(env.handle.db, OWNER_CHAT))).not.toContain("Нове замовлення");

    time.advance(61_000);
    await optInNewOrders(env, await linkChat(deps, DEMO_STAFF, STAFF_CHAT, { ...SENDER, label: "@fictional_staff" }));
    time.advance(61_000);
    const orderId = await insertSimulatedOrder({ ...env.ctx(DEMO_OWNER), now: time.now });
    const [{ orderNumber }] = (await env.handle.db.select({ orderNumber: orders.orderNumber }).from(orders).where(eq(orders.id, orderId))) as [{ orderNumber: string }];
    time.advance(PUMP_SCAN_MIN_INTERVAL_MS);
    const r = await pumpMessenger(deps, { maxSteps: 10 });
    expect(r.done).toBeGreaterThan(0);
    expect(r.steps).toBeLessThanOrEqual(10);

    const owner = htmlOf(await listSimMessages(env.handle.db, OWNER_CHAT));
    const staff = htmlOf(await listSimMessages(env.handle.db, STAFF_CHAT));
    expect(owner).toContain("Нове замовлення");
    expect(owner).toContain(orderNumber);
    expect(owner).toContain("Працівник прив'язав Telegram");
    expect(owner).toContain("@fictional_staff");
    expect(staff).toContain(orderNumber);
    expect(staff).not.toContain("Працівник прив'язав Telegram");
    expect((owner.match(new RegExp(orderNumber, "g")) ?? []).length).toBe(1);

    const rows = await env.handle.db.select().from(messengerOutbox).where(eq(messengerOutbox.kind, "new_order"));
    expect(rows.map((x) => x.status)).toEqual(["sent", "sent"]);
    const journal = await env.handle.db.select().from(messengerJournal).where(eq(messengerJournal.kind, "notification"));
    expect(journal.filter((j) => j.action === "notify.new_order" && j.outcome === "ok")).toHaveLength(2);

    // Без нової роботи насос зупиняється одразу; прохід джерел — не частіше ніж раз на 5 с.
    const idle = await pumpMessenger(deps, { maxSteps: 10 });
    expect(idle.done).toBe(0);
    // Один круг зареєстрованих кроків (масові операції, детектор контролю, сповіщення…) — і зупинка.
    expect(idle.steps).toBeLessThanOrEqual(listPumpSteps().length);
    const again = await pumpMessenger(deps, { maxSteps: 10 });
    expect(again.done).toBe(0);
    expect(htmlOf(await listSimMessages(env.handle.db, OWNER_CHAT))).toBe(owner);
  });

  it("production mode: the pump does nothing (there the jobs messenger.notify / messenger.outbox run)", async () => {
    const r = await pumpMessenger({ ...deps, ctx: { ...deps.ctx, mode: "production" } }, { maxSteps: 10 });
    expect(r).toEqual({ steps: 0, done: 0 });
  });
});
