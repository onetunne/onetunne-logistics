/**
 * Дублікати повідомлень Telegram на СПРАВЖНЬОМУ PostgreSQL (лише з TEST_DATABASE_URL) в умовах Render: два екземпляри
 * (другий пул з'єднань) одночасно виконують справжні обробники messenger.notify і messenger.outbox; процес гине посеред
 * надсилання. Робочий режим, адреси Telegram, бот «підключений» (messenger_channel_state), транспорт — запис у пам'ять
 * (справжній Telegram не викликається).
 *
 * - два екземпляри одночасно: джерела → черга → відправник → кожна подія кожному чату РІВНО один раз;
 * - відправник загинув ПІСЛЯ того, як Telegram прийняв повідомлення, але ДО позначки «надіслано» (inflight_at лишився):
 *   протягом оренди (5 хв) ніхто не надсилає повторно; після оренди важливе повідомлення (action_result) — ОДИН повтор із
 *   позначкою «🔁 Повторно», інформаційне (нові замовлення) — без повтору (skipped «uncertain»);
 *   тайм-аут відповіді Telegram після прийняття — важливе повідомлення повторюється один раз через 30 с із тією самою
 *   позначкою, інформаційне — не повторюється;
 * - той самий update_id двічі (повтор вебхука Telegram, обидва екземпляри) → одна обробка, друга — «duplicate» без дій;
 *   подвійне натискання кнопки (різні update_id) → одне виконання;
 * - два працівники одночасно «✋ Взяти в роботу» (два екземпляри) → один виконавець, другий бачить «Уже в роботі».
 * Дані вигадані.
 */
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import type { DatabaseHandle } from "~/db/client.server";
import { auditLog, messengerChannelState, messengerJournal, messengerLinks, messengerOutbox, orderPacking } from "~/db/schema";
import { makeActor, SYSTEM_ACTOR } from "~/domain/permissions";
import type { JobRow } from "~/modules/jobs/queue.server";
import { confirmationReply } from "~/modules/messenger/confirm.server";
import { processInbound, type CoreDeps } from "~/modules/messenger/core.server";
import { createMessengerJobHandlers, MESSENGER_JOB } from "~/modules/messenger/jobs.server";
import { addressSha256 } from "~/modules/messenger/journal.server";
import { OUTBOX_PACING, sendOutboxBatch, type SenderDeps } from "~/modules/messenger/notifications/sender.server";
import { esc } from "~/modules/messenger/render";
import { makeT } from "~/i18n";
import { SIMULATOR_CAPS } from "~/modules/messenger/simulator/transport.server";
import type { ActionDefinition, MessengerTransport, OutAction } from "~/modules/messenger/types";
import type { ServiceContext } from "~/server/types";
import { createTestEnv, type TestEnv } from "../../helpers";
import { OWNER_IDS, OWNER_SUB, RecordingTransport, SHOP_OWNER, addStaff, clock, envelope, ev, linkChat, setPolicy, texts, useAction, useScreen } from "../../stage8/core/helpers";
import { insertIssue, insertOrder } from "../../stage8/notifications/helpers";
import { PG, openSecondInstance, sleep, waitFor } from "./helpers";

const job = { payload: {} } as unknown as JobRow;
const OWNER_CHAT = "700920001";
const STAFF_CHAT = "700920002";
const STAFF2_SUB = "9100000012";
const STAFF2_CHAT = "700920003";
const STAFF1_SUB = "9100000011";
const STAFF1 = makeActor({ id: `shopify:${STAFF1_SUB}`, displayName: "Fictional staff 9100000011", role: "staff" });
const STAFF2 = makeActor({ id: `shopify:${STAFF2_SUB}`, displayName: "Fictional staff 9100000012", role: "staff" });
const NO_DAILY = { daily_finance_report: false, daily_ops_report: false };

describe.skipIf(!PG)("Telegram messages on PostgreSQL: no duplicates with two instances and restarts", () => {
  let env: TestEnv;
  let second: DatabaseHandle;
  let ownerLink = "";
  let staffLink = "";

  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
    second = await openSecondInstance(env);
    await setPolicy(env, { allowStaff: true, personalData: "on_request" });
    await addStaff(env, STAFF1_SUB);
    await addStaff(env, STAFF2_SUB);
    await env.handle.db.insert(messengerChannelState).values({
      channel: "telegram",
      botUsername: "OneTunneTestBot",
      webhookUrl: "https://ot-test.example.invalid/telegram/webhook",
      connectedAt: new Date(),
      connectedBy: "test-owner",
    });
    const [o] = await env.handle.db
      .insert(messengerLinks)
      .values({ channel: "telegram", actorId: `shopify:${OWNER_SUB}`, actorRole: "owner", address: OWNER_CHAT, linkedAt: new Date("2020-01-01T00:00:00Z"), notificationPrefs: NO_DAILY })
      .returning();
    const [s] = await env.handle.db
      .insert(messengerLinks)
      .values({ channel: "telegram", actorId: STAFF1.id, actorRole: "staff", address: STAFF_CHAT, linkedAt: new Date("2020-01-01T00:00:00Z"), notificationPrefs: NO_DAILY })
      .returning();
    ownerLink = o!.id;
    staffLink = s!.id;
  }, 120_000);
  afterAll(async () => {
    await second?.close();
    await env?.close();
  });

  const prodCtx = (db: DatabaseHandle["db"]): ServiceContext => ({ ...env.ctx(SYSTEM_ACTOR), db, mode: "production" });
  const instance = (db: DatabaseHandle["db"], transport: MessengerTransport) =>
    createMessengerJobHandlers({ db, baseCtx: () => prodCtx(db), transport: () => transport, ownerIds: () => OWNER_IDS });
  const pendingRows = async () => (await env.handle.db.select().from(messengerOutbox).where(eq(messengerOutbox.status, "pending"))).length;

  it("two instances run messenger.notify and messenger.outbox at the same time → every event reaches each chat exactly once", async () => {
    const tA = new RecordingTransport();
    const tB = new RecordingTransport();
    const a = instance(env.handle.db, tA);
    const b = instance(second.db, tB);
    // Перший прохід після розгортання (обидва екземпляри): курсори → «зараз», історія не надсилається.
    await Promise.all([a[MESSENGER_JOB.notify]!.run(job), b[MESSENGER_JOB.notify]!.run(job)]);
    expect(await env.handle.db.select().from(messengerOutbox)).toHaveLength(0);

    const created: Array<{ id: string; number: string }> = [];
    for (let i = 0; i < 4; i++) {
      const o = await insertOrder(env, { createdAt: new Date() });
      await insertIssue(env, o.id, { code: "PHONE_INVALID", createdAt: new Date() });
      created.push(o);
    }
    for (let round = 0; round < 3; round++) {
      await Promise.all([a[MESSENGER_JOB.notify]!.run(job), b[MESSENGER_JOB.notify]!.run(job)]);
    }
    const rows = await env.handle.db.select().from(messengerOutbox);
    expect(rows.length).toBeGreaterThanOrEqual(created.length * 2);
    expect(new Set(rows.map((r) => `${r.linkId}|${r.dedupeKey}`)).size).toBe(rows.length);
    expect(rows.filter((r) => r.kind === "picking_card").map((r) => r.linkId)).toEqual(created.map(() => staffLink));

    for (let round = 0; round < 8 && (await pendingRows()) > 0; round++) {
      await Promise.all([a[MESSENGER_JOB.outbox]!.run(job), b[MESSENGER_JOB.outbox]!.run(job)]);
    }
    // «Надгробки» «Нового замовлення» працівника з картками (skipped «superseded», без надсилання й журналу) — по одному
    // на замовлення; решта рядків — надіслані.
    const everything = await env.handle.db.select().from(messengerOutbox);
    const tombstones = everything.filter((r) => r.status === "skipped" && r.errorCode === "superseded");
    expect(tombstones.map((r) => [r.kind, r.linkId]).sort()).toEqual(created.map(() => ["new_order", staffLink]));
    const after = everything.filter((r) => !tombstones.includes(r));
    expect(after.map((r) => r.status)).toEqual(after.map(() => "sent"));
    // Кожен рядок черги оброблено рівно один раз (один рядок журналу «ok» на рядок черги).
    const journal = await env.handle.db
      .select({ targetId: messengerJournal.targetId, outcome: messengerJournal.outcome })
      .from(messengerJournal)
      .where(and(eq(messengerJournal.kind, "notification"), inArray(messengerJournal.targetId, after.map((r) => r.id))));
    expect(journal).toHaveLength(after.length);
    expect(new Set(journal.map((j) => j.targetId)).size).toBe(after.length);
    expect(journal.every((j) => j.outcome === "ok")).toBe(true);
    // Картка комплектації — рівно одне повідомлення на замовлення в чаті працівника (від будь-якого екземпляра).
    const delivered = [...tA.deliveries, ...tB.deliveries];
    const staffMessages = delivered.filter((d) => d.address === STAFF_CHAT).flatMap((d) => d.actions);
    for (const o of created) {
      const cards = staffMessages.filter((m) => m.kind === "message" && (m.buttons ?? []).flat().some((btn) => btn.callback === `pk:take:${o.id}`));
      expect(cards, `picking cards for ${o.number}`).toHaveLength(1);
    }
    // Власник (повідомлення-переліки «нові замовлення», «проблеми адреси»): замовлення згадано рівно в стількох
    // повідомленнях, скільки рядків черги власника його стосуються — жодне не надіслано двічі (і при розбитті переліку
    // між двома відправниками).
    const ownerHtml = delivered.filter((d) => d.address === OWNER_CHAT).flatMap((d) => texts(d.actions));
    for (const o of created) {
      const re = new RegExp(`${o.number}(?!\\d)`); // номер «#T…» без спецсимволів RegExp
      const mentions = ownerHtml.filter((h) => re.test(h)).length;
      const ownerRowsOfOrder = after.filter((r) => r.linkId === ownerLink && JSON.stringify(r.payload).includes(o.id)).length;
      expect(ownerRowsOfOrder).toBeGreaterThanOrEqual(1);
      expect(mentions, `owner messages mentioning ${o.number}`).toBe(ownerRowsOfOrder);
    }
  }, 120_000);

  const RESENT = `${esc(makeT("uk")("bot.notify.msg.resent"))}\n\n`;

  it("the sender dies AFTER Telegram accepted the message but before «sent» is saved: nobody resends during the 5-min lease; then a critical message (action_result) is resent ONCE with «🔁 Повторно», an informational one (new orders) is not resent", async () => {
    await env.handle.db.delete(messengerOutbox);
    const t0 = new Date(Date.now() + 60 * 60 * 1000);
    const operationId = randomUUID();
    const orderId = randomUUID();
    await env.handle.db.insert(messengerOutbox).values([
      {
        channel: "telegram",
        linkId: ownerLink,
        kind: "action_result",
        dedupeKey: `bulk:${operationId}`,
        payload: { operationId, bulkKind: "waybills.create", status: "completed", total: 1, done: 1, alreadyExists: 0, skipped: 0, failed: 0 },
        status: "pending",
        nextAttemptAt: t0,
        createdAt: t0,
      },
      {
        channel: "telegram",
        linkId: ownerLink,
        kind: "new_order",
        dedupeKey: `new_order:${orderId}`,
        payload: { orderId, orderNumber: "#F-DIE-1", country: "DE", items: 1, test: false },
        status: "pending",
        nextAttemptAt: t0,
        createdAt: new Date(t0.getTime() + 1),
      },
    ]);
    const accepted: string[] = [];
    const record = (actions: readonly OutAction[]) => {
      for (const act of actions) if (act.kind === "message") accepted.push(act.html);
    };
    // Telegram прийняв повідомлення, процес зупинено до обробки відповіді (розгортання / перезапуск Render).
    const dying: MessengerTransport = {
      channel: "telegram",
      caps: SIMULATOR_CAPS,
      deliver: (_address, actions) => {
        record(actions);
        return new Promise<Array<number | null>>(() => {});
      },
    };
    const healthy: MessengerTransport = {
      channel: "telegram",
      caps: SIMULATOR_CAPS,
      deliver: async (_address, actions) => {
        record(actions);
        return actions.map(() => 1);
      },
    };
    let ms = 0;
    const deps = (db: DatabaseHandle["db"], now: Date, transport: MessengerTransport): SenderDeps => ({
      db,
      mode: "production",
      ownerIds: OWNER_IDS,
      now: () => now,
      transportFor: () => transport,
      clockMs: () => ms,
      sleep: async (d) => {
        ms += d;
      },
    });
    // Перший прохід: перше повідомлення пішло й «процес загинув» (друге — у тому самому проході, теж у оренді).
    void sendOutboxBatch(deps(env.handle.db, t0, dying));
    await waitFor(() => accepted.length === 1, 10_000, "Telegram accepted the message");
    const inFlight = (await env.handle.db.select().from(messengerOutbox)).filter((r) => r.inflightAt !== null);
    expect(inFlight.map((r) => r.kind)).toEqual(["action_result"]);

    // Новий екземпляр одразу (і через 4 хв 59 с): рядки орендовано — нічого не захоплено, повтору немає.
    for (const after of [1_000, OUTBOX_PACING.leaseMs - 1_000]) {
      const r = await sendOutboxBatch(deps(second.db, new Date(t0.getTime() + after), healthy));
      expect(r).toMatchObject({ claimed: 0, sent: 0 });
    }
    expect(accepted).toHaveLength(1);
    // Після оренди — ОДИН повтор важливого повідомлення з позначкою; «нові замовлення» (не в польоті) — уперше.
    const r = await sendOutboxBatch(deps(second.db, new Date(t0.getTime() + OUTBOX_PACING.leaseMs + 1_000), healthy));
    expect(r).toMatchObject({ claimed: 2, sent: 2 });
    expect(accepted).toHaveLength(3);
    expect(accepted.filter((h) => h === `${RESENT}${accepted[0]}`)).toHaveLength(1);
    expect(accepted.filter((h) => h.startsWith(RESENT))).toHaveLength(1);
    const r2 = await sendOutboxBatch(deps(second.db, new Date(t0.getTime() + 60 * 60 * 1000), healthy));
    expect(r2.claimed).toBe(0);
    expect(accepted).toHaveLength(3);
    const [row] = await env.handle.db.select().from(messengerOutbox).where(eq(messengerOutbox.dedupeKey, `bulk:${operationId}`));
    expect(row).toMatchObject({ status: "sent", attempts: 1, inflightAt: null });

    // Інформаційне повідомлення, що було «в польоті» під час падіння, після оренди не повторюється.
    await env.handle.db.delete(messengerOutbox);
    accepted.length = 0;
    const t1 = new Date(t0.getTime() + 2 * 60 * 60 * 1000);
    const orderId2 = randomUUID();
    await env.handle.db.insert(messengerOutbox).values({
      channel: "telegram",
      linkId: ownerLink,
      kind: "new_order",
      dedupeKey: `new_order:${orderId2}`,
      payload: { orderId: orderId2, orderNumber: "#F-DIE-2", country: "DE", items: 1, test: false },
      status: "pending",
      nextAttemptAt: t1,
      createdAt: t1,
    });
    void sendOutboxBatch(deps(env.handle.db, t1, dying));
    await waitFor(() => accepted.length === 1, 10_000, "Telegram accepted the informational message");
    const r3 = await sendOutboxBatch(deps(second.db, new Date(t1.getTime() + OUTBOX_PACING.leaseMs + 1_000), healthy));
    expect(r3).toMatchObject({ claimed: 1, sent: 0, skipped: 1 });
    expect(accepted).toHaveLength(1);
    const [info] = await env.handle.db.select().from(messengerOutbox).where(eq(messengerOutbox.dedupeKey, `new_order:${orderId2}`));
    expect(info).toMatchObject({ status: "skipped", errorCode: "uncertain", inflightAt: null });
  });

  it("Telegram times out AFTER accepting the message → a critical message is retried once in 30 s with «🔁 Повторно»; an informational one is not retried", async () => {
    await env.handle.db.delete(messengerOutbox);
    const t0 = new Date(Date.now() + 5 * 60 * 60 * 1000);
    const operationId = randomUUID();
    await env.handle.db.insert(messengerOutbox).values({
      channel: "telegram",
      linkId: ownerLink,
      kind: "action_result",
      dedupeKey: `bulk:${operationId}`,
      payload: { operationId, bulkKind: "waybills.create", status: "completed", total: 2, done: 2, alreadyExists: 0, skipped: 0, failed: 0 },
      status: "pending",
      nextAttemptAt: t0,
      createdAt: t0,
    });
    const accepted: string[] = [];
    let timeouts = 1;
    const flaky: MessengerTransport = {
      channel: "telegram",
      caps: SIMULATOR_CAPS,
      deliver: async (_address, actions) => {
        for (const act of actions) if (act.kind === "message") accepted.push(act.html);
        if (timeouts > 0) {
          timeouts -= 1;
          // Telegram прийняв, але відповідь не дійшла за requestTimeoutMs (10 с) — клієнт кидає тайм-аут.
          throw Object.assign(new Error("request timed out (test)"), { code: "timeout" });
        }
        return actions.map(() => 1);
      },
    };
    let ms = 0;
    const run = (now: Date) =>
      sendOutboxBatch({ db: second.db, mode: "production", ownerIds: OWNER_IDS, now: () => now, transportFor: () => flaky, clockMs: () => ms, sleep: async (d) => void (ms += d) });
    expect(await run(t0)).toMatchObject({ claimed: 1, sent: 0, deferred: 1 });
    expect(await run(new Date(t0.getTime() + 29_000))).toMatchObject({ claimed: 0 });
    expect(await run(new Date(t0.getTime() + 31_000))).toMatchObject({ claimed: 1, sent: 1 });
    expect(accepted).toEqual([accepted[0], `${RESENT}${accepted[0]}`]);
    const [row] = await env.handle.db.select().from(messengerOutbox).where(eq(messengerOutbox.dedupeKey, `bulk:${operationId}`));
    expect(row).toMatchObject({ status: "sent", attempts: 2 });

    // Інформаційне: тайм-аут після прийняття → skipped «uncertain», без повтору.
    const orderId = randomUUID();
    const t1 = new Date(t0.getTime() + 60 * 60 * 1000);
    await env.handle.db.insert(messengerOutbox).values({
      channel: "telegram",
      linkId: ownerLink,
      kind: "new_order",
      dedupeKey: `new_order:${orderId}`,
      payload: { orderId, orderNumber: "#F-TO-1", country: "DE", items: 1, test: false },
      status: "pending",
      nextAttemptAt: t1,
      createdAt: t1,
    });
    timeouts = 1;
    accepted.length = 0;
    expect(await run(t1)).toMatchObject({ claimed: 1, sent: 0, skipped: 1 });
    expect(await run(new Date(t1.getTime() + 10 * 60 * 1000))).toMatchObject({ claimed: 0 });
    expect(accepted).toHaveLength(1);
  });

  describe("inbound (webhook) on two instances", () => {
    const executed: number[] = [];
    const nPayload = z.object({ n: z.number().int() }).strict();
    const COUNT: ActionDefinition<{ n: number }> = {
      name: "dup.count",
      permissions: ["orders.view"],
      async: false,
      parse: (p) => nPayload.parse(p),
      execute: async (req) => {
        await sleep(100); // ширше вікно гонки
        executed.push(req.payload.n);
        return { html: esc("done"), outcome: "ok", code: "done" };
      },
    };
    const time = clock();
    let a: CoreDeps;
    let b: CoreDeps;
    const CHAT = "700920101";

    beforeAll(async () => {
      useAction(COUNT);
      useScreen({
        ns: "zd",
        requiredAny: [],
        verbs: { ask: async (req, args) => confirmationReply(req, { action: "dup.count", payload: { n: Number(args[0]) }, html: esc("Do it?") }) },
      });
      a = { ctx: { ...prodCtx(env.handle.db), now: time.now }, transport: new RecordingTransport(), ownerIds: OWNER_IDS };
      b = { ctx: { ...prodCtx(second.db), now: time.now }, transport: new RecordingTransport(), ownerIds: OWNER_IDS };
      await linkChat(a, SHOP_OWNER, CHAT, { externalId: "700920101", label: "@fictional_owner", languageCode: "uk" });
    });

    async function confirmationFor(n: number): Promise<{ data: string; messageId: number | null }> {
      time.advance(3_000);
      const r = await processInbound(a, envelope(CHAT, ev.callback(`zd:ask:${n}`, 1), { sender: { externalId: "700920101", label: "@fictional_owner", languageCode: "uk" } }));
      const msg = r.actions.find((x) => x.kind === "message");
      const data = msg && msg.kind === "message" ? (msg.buttons ?? []).flat().find((btn) => btn.callback?.startsWith("cf:y:"))?.callback : undefined;
      expect(data).toBeDefined();
      return { data: data!, messageId: null };
    }

    it("the same update_id delivered twice (Telegram retry hitting both instances) → processed once, the other «duplicate» with no actions", async () => {
      executed.length = 0;
      const { data } = await confirmationFor(1);
      time.advance(3_000);
      const update = envelope(CHAT, ev.callback(data, null), { updateId: 990_001, sender: { externalId: "700920101", label: "@fictional_owner", languageCode: "uk" } });
      const [ra, rb] = await Promise.all([processInbound(a, update), processInbound(b, update)]);
      expect([ra.outcome, rb.outcome].filter((o) => o === "duplicate")).toHaveLength(1);
      expect([ra, rb].find((r) => r.outcome === "duplicate")!.actions).toEqual([]);
      expect(executed).toEqual([1]);
      // Пізніший повтор того самого оновлення (напр. після тайм-ауту вебхука) — теж без дій.
      const again = await processInbound(b, update);
      expect(again).toMatchObject({ outcome: "duplicate", actions: [] });
      expect(executed).toEqual([1]);
      const rows = await env.handle.db.select().from(messengerJournal).where(eq(messengerJournal.updateId, 990_001));
      expect(rows).toHaveLength(1);
    });

    it("an update whose first handling died before it was recorded (stale, unfinished) reaches both instances at once → handled ONCE (CAS reclaim), the other answers «retry later»", async () => {
      executed.length = 0;
      const { data } = await confirmationFor(3);
      time.advance(3_000);
      const sender = { externalId: "700920101", label: "@fictional_owner", languageCode: "uk" };
      const update = envelope(CHAT, ev.callback(data, null), { updateId: 990_003, sender });
      // Перша спроба записала початок (beginJournal) і загинула 5 хв тому — Telegram повторює.
      await env.handle.db.insert(messengerJournal).values({
        channel: "telegram",
        updateId: 990_003,
        addressSha256: addressSha256("telegram", CHAT),
        kind: "callback",
        action: "none",
        outcome: "error",
        at: new Date(time.now().getTime() - 5 * 60_000),
      });
      const results = await Promise.all([processInbound(a, update), processInbound(b, update)]);
      expect(results.filter((r) => r.retryLater === true)).toHaveLength(1);
      expect(results.filter((r) => r.outcome === "ok")).toHaveLength(1);
      expect(executed).toEqual([3]);
      const [row] = await env.handle.db.select().from(messengerJournal).where(eq(messengerJournal.updateId, 990_003));
      expect(row!.finishedAt).not.toBeNull();
      expect(await processInbound(a, update)).toMatchObject({ outcome: "duplicate", actions: [] });
      expect(executed).toEqual([3]);
    });

    it("the button pressed twice quickly (two updates, two instances) → one execution", async () => {
      executed.length = 0;
      const { data } = await confirmationFor(2);
      time.advance(3_000);
      const sender = { externalId: "700920101", label: "@fictional_owner", languageCode: "uk" };
      const results = await Promise.all([processInbound(a, envelope(CHAT, ev.callback(data, null), { sender })), processInbound(b, envelope(CHAT, ev.callback(data, null), { sender }))]);
      expect(results.map((r) => r.outcome).sort()).toEqual(["ignored", "ok"]);
      expect(executed).toEqual([2]);
    });
  });

  it("two workers press «✋ Взяти в роботу» at the same moment (two instances) → one holder; the other sees «Уже в роботі»", async () => {
    const time = clock();
    const tA = new RecordingTransport();
    const tB = new RecordingTransport();
    const a: CoreDeps = { ctx: { ...prodCtx(env.handle.db), now: time.now }, transport: tA, ownerIds: OWNER_IDS };
    const b: CoreDeps = { ctx: { ...prodCtx(second.db), now: time.now }, transport: tB, ownerIds: OWNER_IDS };
    const s1 = { externalId: "700920201", label: "@fictional_picker_1", languageCode: "uk" };
    const s2 = { externalId: "700920202", label: "@fictional_picker_2", languageCode: "uk" };
    // Працівник 1 — чат STAFF_CHAT (прив'язка вище); працівник 2 — справжній потік прив'язки кодом.
    await linkChat(b, STAFF2, STAFF2_CHAT, s2);
    const order = await insertOrder(env, { createdAt: new Date(), items: 2 });
    time.advance(3_000);
    const [r1, r2] = await Promise.all([
      processInbound(a, envelope(STAFF_CHAT, ev.callback(`pk:take:${order.id}`, null), { sender: s1 })),
      processInbound(b, envelope(STAFF2_CHAT, ev.callback(`pk:take:${order.id}`, null), { sender: s2 })),
    ]);
    const toasts = [r1, r2].map((r) => r.actions.filter((x) => x.kind === "answer").map((x) => (x.kind === "answer" ? (x.text ?? "") : "")).join(" "));
    expect(toasts.filter((t) => t.includes("✋ Взято в роботу"))).toHaveLength(1);
    expect(toasts.filter((t) => t.includes("Уже в роботі:"))).toHaveLength(1);
    const packings = await env.handle.db.select().from(orderPacking).where(eq(orderPacking.orderId, order.id));
    expect(packings).toHaveLength(1);
    expect([STAFF1.id, STAFF2.id]).toContain(packings[0]!.startedBy);
    const started = await env.handle.db.select().from(auditLog).where(and(eq(auditLog.entityId, order.id), eq(auditLog.action, "packing.started")));
    expect(started).toHaveLength(1);
  });
});
