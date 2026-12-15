/**
 * Етап 8 (S8-3A): відправник черги (docs/stage8-design.md §2 T6 / T128, §5.5, §10) — PGlite (і PostgreSQL з
 * TEST_DATABASE_URL), демо-режим, прив'язки симулятора (справжній потік ядра); транспорт — запис у пам'ять або
 * вигаданий транспорт, що кидає помилки з кодом / retry_after (качина типізація TelegramApiError). Справжній Telegram не
 * викликається. Перевіряється: події одного виду одному одержувачу — одне повідомлення; темп (≥ 50 мс між
 * повідомленнями, ≥ 1 с на чат) і бюджет проходу; 429 → перенесення на retry_after без витрати спроби; повтори з паузою
 * й failed після outboxMaxAttempts; відмова 4xx — failed одразу; немає транспорту; недійсний payload; тихі години;
 * журнал без тексту; подія прив'язки працівника — лише збережена мітка.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { messengerJournal, messengerLinks, messengerOutbox } from "~/db/schema";
import { MESSENGER_LIMITS, type OutboxKind } from "~/modules/messenger/constants";
import { classifySendError, outboxBackoffMs, OUTBOX_PACING, sendOutboxBatch } from "~/modules/messenger/notifications/sender.server";
import { kyivMoment } from "~/modules/messenger/notifications/time";
import type { MessengerTransport, OutAction } from "~/modules/messenger/types";
import { SIMULATOR_CAPS } from "~/modules/messenger/simulator/transport.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import { DEMO_OWNER, DEMO_STAFF, OWNER_IDS, linkChat, makeDeps } from "../core/helpers";
import { MIN_MS, RecordingTransport, nextDay, outbox, plus, resetNotify, send, optInNewOrders } from "./helpers";

const OWNER_CHAT = "sim-s-owner-1";
const STAFF_CHAT = "sim-s-staff-1";
const UUID = () => crypto.randomUUID();

/** Транспорт, що записує момент кожного повідомлення за керованим годинником і може кидати помилки. */
class ScriptedTransport implements MessengerTransport {
  readonly channel = "telegram" as const;
  readonly caps = SIMULATOR_CAPS;
  log: Array<{ address: string; at: number; actions: OutAction[] }> = [];
  failures: unknown[] = [];
  constructor(private readonly clock: () => number) {}
  async deliver(address: string, actions: readonly OutAction[]): Promise<Array<number | null>> {
    const failure = this.failures.shift();
    if (failure) throw failure;
    this.log.push({ address, at: this.clock(), actions: [...actions] });
    return actions.map(() => 1);
  }
}

const orderPayload = (n: number) => ({ orderId: UUID(), orderNumber: `#${n}`, country: "DE", items: 1, test: false });

describe("notification sender", () => {
  let env: TestEnv;
  let ownerLink = "";
  let staffLink = "";

  beforeAll(async () => {
    env = await createTestEnv();
    const deps = makeDeps(env, { mode: "demo", transport: new RecordingTransport() });
    ownerLink = await linkChat(deps, DEMO_OWNER, OWNER_CHAT);
    staffLink = await linkChat(deps, DEMO_STAFF, STAFF_CHAT);
    await optInNewOrders(env, staffLink);
  }, 180_000);
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(async () => {
    await resetNotify(env);
  });

  async function queue(linkId: string, kind: OutboxKind, payload: Record<string, unknown>, at: Date, extra: Partial<typeof messengerOutbox.$inferInsert> = {}) {
    const [row] = await env.handle.db
      .insert(messengerOutbox)
      .values({ channel: "telegram", linkId, kind, dedupeKey: `${kind}:${UUID()}`, payload, status: "pending", nextAttemptAt: at, createdAt: at, ...extra })
      .returning();
    return row!;
  }

  it("events of one kind for one recipient → ONE message listing them; each row is journalled (no text, target = outbox row)", async () => {
    const t0 = nextDay();
    const rows = [];
    for (let i = 0; i < 3; i++) rows.push(await queue(ownerLink, "new_order", orderPayload(5001 + i), plus(t0, i)));
    const transport = new RecordingTransport();
    const r = await send(env, "demo", plus(t0, MIN_MS), transport);
    expect(r).toMatchObject({ claimed: 3, sent: 3, messages: 1, failed: 0, skipped: 0, pending: 0 });
    const messages = transport.sent(OWNER_CHAT).filter((a) => a.kind === "message");
    expect(messages).toHaveLength(1);
    const html = (messages[0] as Extract<OutAction, { kind: "message" }>).html;
    expect(html).toContain("Нові замовлення: 3");
    for (const n of ["#5001", "#5002", "#5003"]) expect(html).toContain(n);
    const sent = await outbox(env);
    expect(sent.every((x) => x.status === "sent" && x.sentAt !== null && x.attempts === 1 && x.errorCode === null)).toBe(true);
    const journal = await env.handle.db.select().from(messengerJournal).where(eq(messengerJournal.kind, "notification"));
    expect(journal.map((j) => j.targetId).sort()).toEqual(rows.map((x) => x.id).sort());
    for (const j of journal) {
      expect(j).toMatchObject({ action: "notify.new_order", outcome: "ok", targetType: "outbox", linkId: ownerLink, actorId: DEMO_OWNER.id, actorRole: "owner" });
      expect(j.addressSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(j)).not.toContain("#5001");
    }
  });

  it("pacing for Telegram addresses: ≥ 50 ms between messages and ≥ 1 s between messages to one chat; the pass budget releases the rest", async () => {
    const t0 = nextDay();
    // Різні види — різні повідомлення одному чату (три види, типово ввімкнені власнику; затримки — ні: власнику —
    // зведення проблем problem_alert).
    for (const kind of ["new_order", "waybill_error", "parcel_returned"] as const) {
      const p =
        kind === "new_order"
          ? orderPayload(6001)
          : kind === "waybill_error"
            ? { orderId: UUID(), orderNumber: "#6002", country: "DE", shipmentId: UUID(), status: "failed", reason: "rejected" }
            : { orderId: UUID(), orderNumber: "#6003", country: null, source: "tracking" };
      await queue(ownerLink, kind, p, t0);
    }
    await queue(staffLink, "new_order", orderPayload(6004), t0);
    let clockMs = 0;
    const transport = new ScriptedTransport(() => clockMs);
    const r = await sendOutboxBatch({
      db: env.handle.db,
      mode: "demo",
      ownerIds: OWNER_IDS,
      now: () => plus(t0, MIN_MS),
      transportFor: () => transport,
      paced: () => true,
      clockMs: () => clockMs,
      sleep: async (ms) => {
        clockMs += ms;
      },
    });
    expect(r.messages).toBe(4);
    const times = transport.log.map((l) => l.at);
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(OUTBOX_PACING.minGapMs);
    const ownerTimes = transport.log.filter((l) => l.address === OWNER_CHAT).map((l) => l.at);
    expect(ownerTimes).toHaveLength(3);
    for (let i = 1; i < ownerTimes.length; i++) expect(ownerTimes[i]! - ownerTimes[i - 1]!).toBeGreaterThanOrEqual(OUTBOX_PACING.perChatGapMs);

    // Бюджет проходу: друге повідомлення в той самий чат уже не вміщається → рядок лишається pending на «зараз».
    await resetNotify(env);
    await queue(ownerLink, "new_order", orderPayload(6101), t0);
    const second = await queue(ownerLink, "refund", { orderId: UUID(), orderNumber: "#6102", country: "DE", refundId: UUID(), amount: "5.00", currency: "EUR" }, plus(t0, 1));
    clockMs = 0;
    const budget = await sendOutboxBatch({
      db: env.handle.db,
      mode: "demo",
      ownerIds: OWNER_IDS,
      now: () => plus(t0, MIN_MS),
      transportFor: () => transport,
      paced: () => true,
      clockMs: () => clockMs,
      sleep: async (ms) => {
        clockMs += ms;
      },
      passBudgetMs: 500,
    });
    expect(budget).toMatchObject({ sent: 1, deferred: 1, pending: 1 });
    const [left] = await env.handle.db.select().from(messengerOutbox).where(eq(messengerOutbox.id, second.id));
    expect(left).toMatchObject({ status: "pending", attempts: 0 });
    expect(left!.nextAttemptAt.getTime()).toBe(plus(t0, MIN_MS).getTime());
  });

  it("429 with retry_after → rescheduled by retry_after without spending an attempt; other rows of that chat wait, other chats go on", async () => {
    const t0 = nextDay();
    const now = plus(t0, MIN_MS);
    const a = await queue(ownerLink, "new_order", orderPayload(7001), t0);
    const b = await queue(ownerLink, "low_stock", { alertId: UUID(), stockItemId: UUID(), alertKind: "low_stock", label: "Fictional item", onHand: 3, reserved: 1, available: 2, threshold: 5 }, plus(t0, 1));
    const c = await queue(staffLink, "new_order", orderPayload(7002), plus(t0, 2));
    const transport = new ScriptedTransport(() => 0);
    transport.failures.push(Object.assign(new Error("Telegram sendMessage: api_429"), { code: "api_429", retryAfter: 37 }));
    const r = await send(env, "demo", now, transport, { transportFor: () => transport });
    expect(r).toMatchObject({ sent: 1, deferred: 2, failed: 0 });
    const rows = new Map((await outbox(env)).map((x) => [x.id, x]));
    for (const id of [a.id, b.id]) {
      expect(rows.get(id)).toMatchObject({ status: "pending", attempts: 0, errorCode: "rate_limited" });
      expect(rows.get(id)!.nextAttemptAt.getTime()).toBe(now.getTime() + 37_000);
    }
    expect(rows.get(c.id)).toMatchObject({ status: "sent" });
    // Ще не час — нічого; після retry_after — надіслано.
    expect((await send(env, "demo", plus(now, 30_000), transport, { transportFor: () => transport })).claimed).toBe(0);
    const later = await send(env, "demo", plus(now, 38_000), transport, { transportFor: () => transport });
    expect(later).toMatchObject({ sent: 2, messages: 2 });
  });

  it("errors before the request was sent → backoff 30 s · 2^(n−1); after outboxMaxAttempts → failed with the error code (journal «error»); 403 → failed at once, the chat is marked unavailable", async () => {
    const t0 = nextDay();
    const row = await queue(ownerLink, "new_order", orderPayload(8001), t0);
    const transport = new ScriptedTransport(() => 0);
    let now = plus(t0, MIN_MS);
    for (let attempt = 1; attempt <= MESSENGER_LIMITS.outboxMaxAttempts; attempt++) {
      // З'єднання не встановлено (ECONNREFUSED) — запит точно не надіслано: повтор безпечний.
      transport.failures.push(Object.assign(new Error("Telegram sendMessage: network"), { code: "network", description: "TypeError/ECONNREFUSED" }));
      const r = await send(env, "demo", now, transport, { transportFor: () => transport });
      expect(r.claimed).toBe(1);
      const [x] = await env.handle.db.select().from(messengerOutbox).where(eq(messengerOutbox.id, row.id));
      expect(x!.attempts).toBe(attempt);
      expect(x!.errorCode).toBe("network");
      if (attempt < MESSENGER_LIMITS.outboxMaxAttempts) {
        expect(x!.status).toBe("pending");
        expect(x!.nextAttemptAt.getTime()).toBe(now.getTime() + outboxBackoffMs(attempt));
        now = new Date(x!.nextAttemptAt.getTime());
      } else {
        expect(x!.status).toBe("failed");
      }
    }
    const journal = await env.handle.db.select().from(messengerJournal).where(and(eq(messengerJournal.kind, "notification"), eq(messengerJournal.targetId, row.id)));
    expect(journal.map((j) => j.outcome)).toEqual(["error"]);
    expect(outboxBackoffMs(1)).toBe(30_000);
    expect(outboxBackoffMs(3)).toBe(120_000);
    expect(outboxBackoffMs(20)).toBe(30 * 60 * 1000);

    const blocked = await queue(staffLink, "new_order", orderPayload(8002), t0);
    transport.failures.push(Object.assign(new Error("Telegram sendMessage: api_403"), { code: "api_403" }));
    await send(env, "demo", plus(t0, 2 * MIN_MS), transport, { transportFor: () => transport });
    const [y] = await env.handle.db.select().from(messengerOutbox).where(eq(messengerOutbox.id, blocked.id));
    expect(y).toMatchObject({ status: "failed", attempts: 1, errorCode: "chat_forbidden" });
    const [staffRow] = await env.handle.db.select().from(messengerLinks).where(eq(messengerLinks.id, staffLink));
    expect(staffRow).toMatchObject({ blockedCode: "chat_forbidden" });
    expect(staffRow!.blockedAt).not.toBeNull();
    expect(classifySendError({ code: "api_429", retryAfter: 3 })).toEqual({ code: "rate_limited", retryAfterMs: 3000, permanent: false, fate: "rate_limited" });
    expect(classifySendError({ code: "api_400" }).permanent).toBe(true);
    expect(classifySendError({ code: "http_502" })).toMatchObject({ permanent: false, fate: "uncertain" });
    expect(classifySendError(new Error("boom: +380671112233"))).toEqual({ code: "error", retryAfterMs: null, permanent: false, fate: "not_sent" });
  });

  it("no transport for the address → failed «transport_unavailable»; an invalid / extended payload → failed «invalid_payload» (the rest is sent)", async () => {
    const t0 = nextDay();
    const a = await queue(ownerLink, "new_order", orderPayload(9001), t0);
    await send(env, "demo", plus(t0, MIN_MS), new RecordingTransport(), { transportFor: () => null });
    expect((await outbox(env)).find((x) => x.id === a.id)).toMatchObject({ status: "failed", errorCode: "transport_unavailable" });

    const ok = await queue(staffLink, "new_order", orderPayload(9002), t0);
    // Зайве поле (напр. ім'я покупця) — сувора схема відхиляє, текст не будується.
    const bad = await queue(staffLink, "new_order", { ...orderPayload(9003), customerName: "Олена Вигаданко" }, t0);
    const transport = new RecordingTransport();
    await send(env, "demo", plus(t0, MIN_MS), transport);
    const rows = new Map((await outbox(env)).map((x) => [x.id, x]));
    expect(rows.get(bad.id)).toMatchObject({ status: "failed", errorCode: "invalid_payload" });
    expect(rows.get(ok.id)).toMatchObject({ status: "sent" });
    expect(JSON.stringify(transport.deliveries)).not.toContain("Олена");
  });

  it("quiet hours (22:00–08:00 Kyiv) → silent messages; day time → with sound", async () => {
    const t0 = nextDay();
    const day = new Date(t0).toISOString().slice(0, 10);
    for (const [time, silent] of [
      ["23:30", true],
      ["07:59", true],
      ["08:00", false],
      ["14:00", false],
    ] as const) {
      await resetNotify(env);
      const at = kyivMoment(day, time);
      await queue(ownerLink, "new_order", orderPayload(9100), at);
      const transport = new RecordingTransport();
      await send(env, "demo", at, transport);
      const m = transport.sent(OWNER_CHAT).find((x) => x.kind === "message") as Extract<OutAction, { kind: "message" }>;
      expect(Boolean(m.silent), time).toBe(silent);
    }
  });

  it("the «staff linked Telegram» event shows only the stored label (no chat id); a re-check at send time: staff never receive it", async () => {
    const t0 = nextDay();
    const [staffRow] = await env.handle.db.select().from(messengerLinks).where(eq(messengerLinks.id, staffLink));
    await queue(ownerLink, "link_event", { linkId: staffLink, role: "staff", event: "linked" }, t0);
    // Підроблений рядок для працівника (не повинен надійти).
    const forged = await queue(staffLink, "link_event", { linkId: ownerLink, role: "owner", event: "linked" }, t0);
    const transport = new RecordingTransport();
    await send(env, "demo", plus(t0, MIN_MS), transport);
    const html = transport.sent(OWNER_CHAT).flatMap((a) => (a.kind === "message" ? [a.html] : [])).join("\n");
    expect(html).toContain("Працівник прив'язав Telegram");
    expect(html).toContain(staffRow!.label!.replace(/&/g, "&amp;"));
    expect(html).not.toContain(STAFF_CHAT);
    expect(transport.sent(STAFF_CHAT)).toHaveLength(0);
    expect((await outbox(env)).find((x) => x.id === forged.id)).toMatchObject({ status: "skipped", errorCode: "forbidden" });
  });

  it("kinds with money — refund and the daily finance report — are sent with protect (no forwarding / saving); other kinds are not (review B3)", async () => {
    const t0 = nextDay();
    await queue(ownerLink, "refund", { orderId: UUID(), orderNumber: "#9301", country: "DE", refundId: UUID(), amount: "12.00", currency: "EUR" }, t0);
    await queue(ownerLink, "daily_finance_report", { date: "2026-12-01", day: "yesterday", time: "21:00", slotAt: t0.toISOString(), currency: "EUR", data: {} }, plus(t0, 1));
    await queue(ownerLink, "new_order", orderPayload(9302), plus(t0, 2));
    const transport = new RecordingTransport();
    const r = await send(env, "demo", plus(t0, MIN_MS), transport);
    expect(r).toMatchObject({ sent: 3, messages: 3 });
    const messages = transport.sent(OWNER_CHAT).filter((a): a is Extract<OutAction, { kind: "message" }> => a.kind === "message");
    const byText = (fragment: string) => messages.find((m) => m.html.includes(fragment));
    expect(byText("Повернення коштів")?.protect).toBe(true);
    expect(byText("Щоденний фінансовий звіт")?.protect).toBe(true);
    expect(byText("#9302")?.protect).toBeUndefined();
  });

  it("a burst of one groupable kind for one chat → ONE message per pass (the rest of that chat's rows is claimed too), not one per 25 rows (review D7); the per-pass cap holds", async () => {
    const t0 = nextDay();
    const N = 60;
    const lowStock = (i: number) => ({ alertId: UUID(), stockItemId: UUID(), alertKind: "low_stock", label: `Fictional item ${i}`, onHand: 3, reserved: 1, available: 2, threshold: 5 });
    for (let i = 0; i < N; i++) await queue(ownerLink, "low_stock", lowStock(i), plus(t0, i));
    await queue(staffLink, "new_order", orderPayload(9401), plus(t0, 1));
    const transport = new RecordingTransport();
    const r = await send(env, "demo", plus(t0, MIN_MS), transport);
    expect(r).toMatchObject({ claimed: N + 1, sent: N + 1, messages: 2, pending: 0 });
    const owner = transport.sent(OWNER_CHAT).filter((a): a is Extract<OutAction, { kind: "message" }> => a.kind === "message");
    expect(owner).toHaveLength(1);
    expect(owner[0]!.html).toContain(`Низькі залишки: ${N}`);
    expect(owner[0]!.html).toContain(`… та ще ${N - 10}`);
    // Журнал — як і раніше, по рядку на кожен рядок черги.
    const journal = await env.handle.db.select().from(messengerJournal).where(and(eq(messengerJournal.kind, "notification"), eq(messengerJournal.action, "notify.low_stock")));
    expect(journal).toHaveLength(N);

    await resetNotify(env);
    for (let i = 0; i < N; i++) await queue(ownerLink, "low_stock", lowStock(i), plus(t0, i));
    const capped = await send(env, "demo", plus(t0, MIN_MS), new RecordingTransport(), { groupExtraMax: 10 });
    expect(capped).toMatchObject({ claimed: MESSENGER_LIMITS.outboxBatch + 10, sent: MESSENGER_LIMITS.outboxBatch + 10, messages: 1, pending: N - MESSENGER_LIMITS.outboxBatch - 10 });
    // Рядки, відкладені 429 / повтором (next_attempt_at у майбутньому), добір не забирає раніше часу.
    await resetNotify(env);
    await queue(ownerLink, "low_stock", lowStock(1), t0);
    const held = await queue(ownerLink, "low_stock", lowStock(2), plus(t0, 1), { nextAttemptAt: plus(t0, 10 * MIN_MS), errorCode: "rate_limited" });
    const r3 = await send(env, "demo", plus(t0, MIN_MS), new RecordingTransport());
    expect(r3).toMatchObject({ claimed: 1, sent: 1 });
    expect((await outbox(env)).find((x) => x.id === held.id)).toMatchObject({ status: "pending" });
  });

  it("rows claimed by a pass are leased: a concurrent pass does not take them (no double send)", async () => {
    const t0 = nextDay();
    await queue(ownerLink, "new_order", orderPayload(9201), t0);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: MessengerTransport = {
      channel: "telegram",
      caps: SIMULATOR_CAPS,
      deliver: async (_a, actions) => {
        await gate;
        return actions.map(() => 1);
      },
    };
    const first = send(env, "demo", plus(t0, MIN_MS), slow, { transportFor: () => slow });
    // Поки перший прохід «надсилає», другий не бачить готових рядків.
    await new Promise((r) => setTimeout(r, 50));
    const second = await send(env, "demo", plus(t0, MIN_MS), new RecordingTransport());
    expect(second.claimed).toBe(0);
    release();
    expect((await first).sent).toBe(1);
  });
});
