/**
 * Етап 8 (S8-1A): паралельність ядра бота на СПРАВЖНЬОМУ PostgreSQL (TEST_DATABASE_URL; без нього — пропуск):
 * - два / вісім одночасних «Підтвердити» одного підтвердження → рівно одне виконання (CAS pending → executing за version);
 * - те саме для async-дії в демо (виконання одразу після відповіді) — одне виконання;
 * - один код прив'язки одночасно з двох чатів → одна прив'язка (FOR UPDATE + CAS used_at);
 * - коди двох користувачів одночасно в одному чаті → одна активна прив'язка (частковий унікальний індекс), інший —
 *   «чат зайнятий»;
 * - одночасні повідомлення в один чат симулятора → різні номери;
 * - вісім одночасних натискань того самого відкладеного важкого читання (робочий режим) → один рядок «executing» і одне
 *   завдання, решта — «Дія вже виконується» (A4: рекомендаційне блокування прив'язка|дія|SHA-256).
 * Власна тимчасова база (tests/helpers.ts). Дані вигадані.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { jobs, messengerConfirmations, messengerLinks } from "~/db/schema";
import { confirmationReply, startDeferredAction } from "~/modules/messenger/confirm.server";
import { processInbound, type CoreDeps } from "~/modules/messenger/core.server";
import { createLinkCode } from "~/modules/messenger/links.server";
import { esc } from "~/modules/messenger/render";
import { SimulatorTransport, appendSimMessage } from "~/modules/messenger/simulator/transport.server";
import type { ActionDefinition } from "~/modules/messenger/types";
import { createTestEnv, type TestEnv } from "../../helpers";
import {
  DEMO_OWNER,
  DEMO_STAFF,
  OWNER_IDS,
  RecordingTransport,
  SHOP_OWNER,
  buttonData,
  clock,
  confirmationRow,
  envelope,
  ev,
  linkChat,
  makeDeps,
  useAction,
  useScreen,
} from "./helpers";

const PG = Boolean(process.env.TEST_DATABASE_URL);
const executed: string[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nPayload = z.object({ n: z.number().int() }).strict();
const slow = (name: string, async: boolean): ActionDefinition<{ n: number }> => ({
  name,
  permissions: ["orders.edit"],
  async,
  parse: (p) => nPayload.parse(p),
  execute: async (req) => {
    await sleep(150); // ширше вікно гонки
    executed.push(`${name}:${req.payload.n}`);
    return { html: esc("done"), outcome: "ok", code: "done" };
  },
});

/** Важке читання без підтвердження (відкладене): рядок «executing» + завдання в робочому режимі. */
const DEFERRED: ActionDefinition<{ n: number }> = {
  name: "pg.doc",
  permissions: ["orders.view"],
  async: true,
  confirm: false,
  parse: (p) => nPayload.parse(p),
  execute: async (req) => {
    executed.push(`pg.doc:${req.payload.n}`);
    return { html: esc("done"), outcome: "ok", code: "sent" };
  },
};

describe.skipIf(!PG)("messenger core on PostgreSQL (concurrency)", () => {
  let env: TestEnv;
  let transport: RecordingTransport;
  let d: CoreDeps;
  let prod: CoreDeps;
  const time = clock();
  const CHAT = "700005001";
  const PROD_CHAT = "700005301";
  beforeEach(() => time.advance(61_000));

  beforeAll(async () => {
    env = await createTestEnv();
    transport = new RecordingTransport();
    d = makeDeps(env, { transport, now: time.now });
    prod = makeDeps(env, { mode: "production", transport, now: time.now, ownerIds: OWNER_IDS });
    useAction(slow("pg.sync", false));
    useAction(slow("pg.async", true));
    useAction(DEFERRED);
    useScreen({
      ns: "zp",
      requiredAny: [],
      verbs: {
        ask: async (req, args) => confirmationReply(req, { action: `pg.${args[0]}`, payload: { n: Number(args[1]) }, html: esc("Do it?") }),
        doc: async (req, args) => startDeferredAction(req, { action: "pg.doc", payload: { n: Number(args[0]) }, progressHtml: esc("Preparing…") }),
      },
    });
    await linkChat(d, DEMO_OWNER, CHAT);
    await linkChat(prod, SHOP_OWNER, PROD_CHAT);
  }, 180_000);
  afterAll(async () => {
    await env?.close();
  });

  async function preview(which: string, n: number): Promise<{ id: string; messageId: number }> {
    const r = await processInbound(d, envelope(CHAT, ev.callback(`zp:ask:${which}:${n}`, 1)));
    const id = buttonData(r.actions, (t) => t.includes("Підтвердити"))!.split(":")[2]!;
    return { id, messageId: (await confirmationRow(env, id)).messageId! };
  }

  it("two simultaneous «Confirm» presses → exactly one execution", async () => {
    executed.length = 0;
    const { id, messageId } = await preview("sync", 1);
    const results = await Promise.all([0, 1].map(() => processInbound(d, envelope(CHAT, ev.callback(`cf:y:${id}`, messageId)))));
    expect(results.map((r) => r.outcome).sort()).toEqual(["ignored", "ok"]);
    expect(executed).toEqual(["pg.sync:1"]);
    expect(await confirmationRow(env, id)).toMatchObject({ status: "done", version: 3 });
  }, 60_000);

  it("eight simultaneous presses (sync and async-in-demo) → one execution each", async () => {
    executed.length = 0;
    for (const which of ["sync", "async"]) {
      const { id, messageId } = await preview(which, 2);
      const results = await Promise.all(Array.from({ length: 8 }, () => processInbound(d, envelope(CHAT, ev.callback(`cf:y:${id}`, messageId)))));
      expect(results.filter((r) => r.outcome === "ok" || r.outcome === "confirmed")).toHaveLength(1);
      expect(await confirmationRow(env, id)).toMatchObject({ status: "done" });
    }
    expect(executed.sort()).toEqual(["pg.async:2", "pg.sync:2"]);
  }, 60_000);

  it("one code redeemed from two chats at once → one link; codes of two users in one chat at once → one active link", async () => {
    const { code } = await createLinkCode({ ...d.ctx, actor: DEMO_STAFF });
    const [a, b] = await Promise.all([
      processInbound(d, envelope("700005101", ev.start(code))),
      processInbound(d, envelope("700005102", ev.start(code))),
    ]);
    expect([a.outcome, b.outcome].sort()).toEqual(["invalid", "ok"]);
    expect(await env.handle.db.select().from(messengerLinks).where(eq(messengerLinks.actorId, "demo-staff"))).toHaveLength(1);

    // Звільнити користувачів: прив'язки власника й працівника — в інших чатах, потім обидва коди в один новий чат.
    const owner = await createLinkCode({ ...d.ctx, actor: DEMO_OWNER });
    const staff = await createLinkCode({ ...d.ctx, actor: DEMO_STAFF });
    const [x, y] = await Promise.all([
      processInbound(d, envelope("700005201", ev.start(owner.code))),
      processInbound(d, envelope("700005201", ev.start(staff.code))),
    ]);
    expect([x.outcome, y.outcome].sort()).toEqual(["ok", "refused"]);
    const active = await env.handle.db.select().from(messengerLinks).where(eq(messengerLinks.address, "700005201"));
    expect(active.filter((l) => l.status === "active")).toHaveLength(1);
  }, 60_000);

  it("eight simultaneous taps of the same deferred heavy read → ONE executing row and ONE job; the rest «already running» (A4)", async () => {
    executed.length = 0;
    const results = await Promise.all(Array.from({ length: 8 }, () => processInbound(prod, envelope(PROD_CHAT, ev.callback("zp:doc:5", 1)))));
    expect(results.filter((r) => r.outcome === "ok")).toHaveLength(1);
    expect(results.filter((r) => r.outcome === "ignored")).toHaveLength(7);
    const rows = await env.handle.db.select().from(messengerConfirmations).where(and(eq(messengerConfirmations.action, "pg.doc"), eq(messengerConfirmations.status, "executing")));
    expect(rows).toHaveLength(1);
    const queued = (await env.handle.db.select().from(jobs).where(eq(jobs.type, "messenger.action"))).filter((j) => (j.payload as { confirmationId?: string }).confirmationId === rows[0]!.id);
    expect(queued).toHaveLength(1);
    expect(await env.handle.db.select().from(jobs).where(eq(jobs.type, "messenger.action"))).toHaveLength(1);
    expect(executed).toHaveLength(0);
  }, 60_000);

  it("simultaneous messages to one simulator chat get distinct, increasing numbers", async () => {
    const t = new SimulatorTransport(env.handle.db);
    const ids = await Promise.all(Array.from({ length: 10 }, (_, i) => appendSimMessage(env.handle.db, "sim-pg-1", "out", { kind: "message", html: `m${i}` }, new Date())));
    expect(new Set(ids).size).toBe(10);
    expect([...ids].sort((p, q) => p - q)).toEqual(Array.from({ length: 10 }, (_, i) => i + 1));
    expect(await t.deliver("sim-pg-1", [{ kind: "message", html: "next" }])).toEqual([11]);
  }, 60_000);
});
