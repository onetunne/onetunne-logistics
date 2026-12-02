/**
 * Етап 8 (S8-3A): паралельність на справжньому PostgreSQL (лише з TEST_DATABASE_URL; PGlite — одне з'єднання).
 * Кілька одночасних проходів сповіщень (два обробники черги / завдання й «насос») не дублюють рядків черги (ON CONFLICT
 * (link_id, dedupe_key) DO NOTHING; курсор — greatest); кілька одночасних відправників надсилають кожен рядок РІВНО один
 * раз (FOR UPDATE SKIP LOCKED + оренда). Дані вигадані.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { messengerLinks, messengerOutbox } from "~/db/schema";
import type { MessengerTransport, OutAction } from "~/modules/messenger/types";
import { SIMULATOR_CAPS } from "~/modules/messenger/simulator/transport.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import { MIN_MS, insertIssue, insertOrder, nextDay, outbox, pass, plus, send } from "./helpers";

describe.skipIf(!process.env.TEST_DATABASE_URL)("notifications on PostgreSQL: concurrency", () => {
  let env: TestEnv;
  let ownerLink = "";
  let staffLink = "";

  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
    const [a] = await env.handle.db.insert(messengerLinks).values({ channel: "telegram", actorId: "demo-owner", actorRole: "owner", address: "sim-pg-owner-1", linkedAt: new Date("2020-01-01T00:00:00Z") }).returning();
    const [b] = await env.handle.db.insert(messengerLinks).values({ channel: "telegram", actorId: "demo-staff", actorRole: "staff", address: "sim-pg-staff-1", linkedAt: new Date("2020-01-01T00:00:00Z") }).returning();
    ownerLink = a!.id;
    staffLink = b!.id;
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });

  it("concurrent scanner runs → no duplicate outbox rows (one per recipient per event)", async () => {
    const t0 = nextDay();
    await Promise.all([pass(env, "demo", t0), pass(env, "demo", t0), pass(env, "demo", t0)]);
    let events = 0;
    for (let round = 1; round <= 4; round++) {
      const at = plus(t0, round * MIN_MS);
      for (let i = 0; i < 8; i++) {
        const o = await insertOrder(env, { createdAt: at });
        await insertIssue(env, o.id, { code: "PHONE_INVALID", createdAt: at });
        events += 2;
      }
      await Promise.all(Array.from({ length: 4 }, () => pass(env, "demo", plus(at, 30_000))));
    }
    const rows = await outbox(env);
    expect(rows).toHaveLength(events * 2);
    expect(new Set(rows.map((r) => `${r.linkId}|${r.dedupeKey}`)).size).toBe(rows.length);
    expect(rows.filter((r) => r.linkId === ownerLink)).toHaveLength(events);
    expect(rows.filter((r) => r.linkId === staffLink)).toHaveLength(events);
  });

  it("concurrent senders → every row is sent exactly once", async () => {
    await env.handle.db.delete(messengerOutbox);
    const t0 = nextDay();
    const ids: string[] = [];
    for (let i = 0; i < 40; i++) {
      const operationId = crypto.randomUUID();
      ids.push(operationId);
      await env.handle.db.insert(messengerOutbox).values({
        channel: "telegram",
        linkId: i % 2 ? ownerLink : staffLink,
        kind: "action_result",
        dedupeKey: `bulk:${operationId}`,
        payload: { operationId, bulkKind: "waybills.create", status: "completed", total: 1, done: 1, alreadyExists: 0, skipped: 0, failed: 0 },
        status: "pending",
        nextAttemptAt: t0,
        createdAt: plus(t0, i),
      });
    }
    const delivered: string[] = [];
    const slow: MessengerTransport = {
      channel: "telegram",
      caps: SIMULATOR_CAPS,
      deliver: async (_address, actions: readonly OutAction[]) => {
        await new Promise((r) => setTimeout(r, 3));
        for (const a of actions) if (a.kind === "message") for (const b of (a.buttons ?? []).flat()) if (b.callback) delivered.push(b.callback.split(":")[2]!);
        return actions.map(() => 1);
      },
    };
    for (let round = 0; round < 4; round++) {
      await Promise.all(Array.from({ length: 4 }, () => send(env, "demo", plus(t0, MIN_MS), slow)));
    }
    expect(delivered.sort()).toEqual([...ids].sort());
    const statuses = await env.handle.db.select({ s: messengerOutbox.status }).from(messengerOutbox).where(eq(messengerOutbox.status, "sent"));
    expect(statuses).toHaveLength(40);
  });
});
