/**
 * Перший запуск нової версії на СПРАВЖНЬОМУ PostgreSQL (лише з TEST_DATABASE_URL) з базою, де вже є багато оплачених
 * замовлень і старих проблем; два екземпляри (Render під час розгортання; другий пул з'єднань) виконують справжні
 * обробники messenger.notify / messenger.outbox / monitoring.detect. Робочий режим, адреси Telegram, бот «підключений»,
 * транспорт — запис у пам'ять (справжній Telegram не викликається). Дані вигадані.
 *
 * - нові джерела picking і monitoring: перший прохід лише ставить курсори — жодної картки комплектації чи зведення про
 *   старі замовлення й старі проблеми (адреса), і старі джерела з курсорами попередньої версії теж мовчать;
 * - детектор (обидва екземпляри одночасно) відкриває 60 «Немає накладної» для 60 старих оплачених замовлень без
 *   накладної → два проходи сповіщень (обидва екземпляри) → 60 рядків черги ЛИШЕ власнику, працівнику — нічого → власник
 *   отримує ОДНЕ зведення «🚨 Проблемні замовлення: 60» (10 рядків + «… та ще 50»; два відправники одночасно можуть
 *   розбити його на два повідомлення — сума 60, жодне замовлення двічі), далі тиша до «Повторювати через» (24 год) →
 *   одне повторне зведення;
 * - щоденний короткий звіт (і фінансовий) — рівно один на день на прив'язку власника при двох екземплярах і повторних
 *   проходах після «перезапуску»; пропущений через сон сервера — один «із запізненням».
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { issueEvents, issues, messengerChannelState, messengerCursors, messengerJournal, messengerLinks, messengerOutbox } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import type { JobRow } from "~/modules/jobs/queue.server";
import { NOTIFICATION_SOURCES } from "~/modules/messenger/constants";
import { createMessengerJobHandlers, MESSENGER_JOB } from "~/modules/messenger/jobs.server";
import { telegramChannelConnected } from "~/modules/messenger/notifications/enqueue.server";
import { runNotifyPass } from "~/modules/messenger/notifications/notify.server";
import { ALERT_MAX_LINES, ALERT_ORDER_BUTTONS } from "~/modules/messenger/notifications/render-monitoring";
import { sendOutboxBatch } from "~/modules/messenger/notifications/sender.server";
import { addDaysIso, kyivClock, kyivMoment } from "~/modules/messenger/notifications/time";
import type { MessengerTransport, OutAction } from "~/modules/messenger/types";
import { createMonitoringJobHandlers } from "~/modules/monitoring/jobs.server";
import { MONITORING_JOB } from "~/modules/monitoring/jobs";
import type { ServiceContext } from "~/server/types";
import { createTestEnv, type TestEnv } from "../../helpers";
import { OWNER_IDS, OWNER_SUB, RecordingTransport, addStaff, setPolicy } from "../../stage8/core/helpers";
import { insertIssue, insertOrder } from "../../stage8/notifications/helpers";
import { setMonitoring } from "../monitoring/helpers";
import { PG, openSecondInstance } from "./helpers";

const job = { payload: {} } as unknown as JobRow;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const OWNER_CHAT = "700930001";
const STAFF_CHAT = "700930002";
const STAFF_SUB = "9100000021";
const NO_DAILY = { daily_finance_report: false, daily_ops_report: false };
const OLD_ORDERS = 60;
/** Джерела попередньої версії (picking і monitoring — нові). */
const OLD_SOURCES = NOTIFICATION_SOURCES.filter((s) => s !== "picking" && s !== "monitoring");

const messages = (t: RecordingTransport, address: string) =>
  t.sent(address).filter((a): a is Extract<OutAction, { kind: "message" }> => a.kind === "message");
/** Кількість проблем у заголовку зведення («🚨 Проблемні замовлення: N» / «🚨 Проблемне замовлення»). */
const alertCount = (html: string): number => {
  const many = /🚨 Проблемні замовлення: (\d+)/.exec(html);
  if (many) return Number(many[1]);
  return html.includes("🚨 Проблемне замовлення") ? 1 : Number.NaN;
};

describe.skipIf(!PG)("first run after deploy on a database with old paid orders and problems (PostgreSQL, two instances)", () => {
  let env: TestEnv;
  let second: DatabaseHandle;
  let ownerLink = "";
  let staffLink = "";
  const oldOrders: Array<{ id: string; number: string }> = [];

  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
    second = await openSecondInstance(env);
    await setPolicy(env, { allowStaff: true, personalData: "on_request" });
    await addStaff(env, STAFF_SUB);
    await env.handle.db.insert(messengerChannelState).values({
      channel: "telegram",
      botUsername: "OneTunneTestBot",
      webhookUrl: "https://ot-test.example.invalid/telegram/webhook",
      connectedAt: new Date("2020-01-01T00:00:00Z"),
      connectedBy: "test-owner",
    });
    const linkedAt = new Date("2020-01-01T00:00:00Z");
    const [o] = await env.handle.db
      .insert(messengerLinks)
      .values({ channel: "telegram", actorId: `shopify:${OWNER_SUB}`, actorRole: "owner", address: OWNER_CHAT, linkedAt, notificationPrefs: NO_DAILY })
      .returning();
    const [s] = await env.handle.db
      .insert(messengerLinks)
      .values({ channel: "telegram", actorId: `shopify:${STAFF_SUB}`, actorRole: "staff", address: STAFF_CHAT, linkedAt, notificationPrefs: NO_DAILY })
      .returning();
    ownerLink = o!.id;
    staffLink = s!.id;

    // Стара база: 60 оплачених замовлень п'ятиденної давнини без накладної; кожне третє — «Потребує виправлення» зі старою
    // відкритою проблемою адреси; курсори джерел попередньої версії — момент її останнього проходу.
    const fiveDaysAgo = new Date(Date.now() - 5 * DAY);
    for (let i = 0; i < OLD_ORDERS; i++) {
      const withProblem = i % 3 === 0;
      const order = await insertOrder(env, { createdAt: fiveDaysAgo, status: withProblem ? "needs_correction" : "paid" });
      if (withProblem) await insertIssue(env, order.id, { code: "PHONE_INVALID", createdAt: fiveDaysAgo });
      oldOrders.push(order);
    }
    const lastOldPass = new Date(Date.now() - 2 * 60 * 1000);
    await env.handle.db.insert(messengerCursors).values(OLD_SOURCES.map((source) => ({ source, cursorAt: lastOldPass, updatedAt: lastOldPass })));
  }, 180_000);
  afterAll(async () => {
    await second?.close();
    await env?.close();
  });

  const prodCtx = (db: DatabaseHandle["db"]): ServiceContext => ({ ...env.ctx(SYSTEM_ACTOR), db, mode: "production" });
  const bot = (db: DatabaseHandle["db"], transport: MessengerTransport) =>
    createMessengerJobHandlers({ db, baseCtx: () => prodCtx(db), transport: () => transport, ownerIds: () => OWNER_IDS });
  const detector = (db: DatabaseHandle["db"]) => createMonitoringJobHandlers({ db, serviceContext: () => prodCtx(db) });
  const allRows = () => env.handle.db.select().from(messengerOutbox);
  const pending = async () => (await env.handle.db.select().from(messengerOutbox).where(eq(messengerOutbox.status, "pending"))).length;

  const tA = new RecordingTransport();
  const tB = new RecordingTransport();
  const notifyBoth = async () => {
    await Promise.all([bot(env.handle.db, tA)[MESSENGER_JOB.notify]!.run(job), bot(second.db, tB)[MESSENGER_JOB.notify]!.run(job)]);
  };
  const outboxBoth = async () => {
    for (let round = 0; round < 10 && (await pending()) > 0; round++) {
      await Promise.all([bot(env.handle.db, tA)[MESSENGER_JOB.outbox]!.run(job), bot(second.db, tB)[MESSENGER_JOB.outbox]!.run(job)]);
    }
    expect(await pending()).toBe(0);
  };
  const alertMessages = () => [...messages(tA, OWNER_CHAT), ...messages(tB, OWNER_CHAT)].filter((m) => m.html.includes("🚨"));

  it("first notify passes of the new version (both instances, twice): cursors only — no picking cards, no alerts, no history", async () => {
    await notifyBoth();
    await notifyBoth();
    expect(await allRows()).toEqual([]);
    const cursors = await env.handle.db.select().from(messengerCursors);
    expect(cursors.map((c) => c.source).sort()).toEqual([...NOTIFICATION_SOURCES].sort());
    expect(tA.deliveries).toEqual([]);
    expect(tB.deliveries).toEqual([]);
  });

  it("detector on both instances → 60 «no waybill» problems; notify ×2 on both → 60 rows for the owner only; senders on both → one grouped message (two at most), each problem once", async () => {
    await Promise.all([detector(env.handle.db)[MONITORING_JOB.detect]!.run(job), detector(second.db)[MONITORING_JOB.detect]!.run(job)]);
    await detector(second.db)[MONITORING_JOB.detect]!.run(job); // наступний прохід — без нових проблем
    const opened = await env.handle.db.select().from(issues).where(and(eq(issues.code, "MONITOR_NO_WAYBILL"), eq(issues.status, "open")));
    expect(opened).toHaveLength(OLD_ORDERS);
    expect(new Set(opened.map((i) => i.orderId))).toEqual(new Set(oldOrders.map((o) => o.id)));
    // 5 діб при порозі 24 год → рівень 3 (максимум), пріоритет «Критичний».
    expect(new Set(opened.map((i) => `${i.level}/${i.priority}`))).toEqual(new Set(["3/3"]));

    await notifyBoth();
    await notifyBoth();
    const rows = await allRows();
    expect(rows.filter((r) => r.kind === "problem_alert" && r.linkId === ownerLink)).toHaveLength(OLD_ORDERS);
    expect(rows.filter((r) => r.linkId === staffLink)).toEqual([]);
    expect(rows.filter((r) => r.kind !== "problem_alert")).toEqual([]);
    expect(new Set(rows.map((r) => (r.payload as { issueId: string }).issueId)).size).toBe(OLD_ORDERS);
    const marked = await env.handle.db.select().from(issues).where(inArray(issues.id, opened.map((i) => i.id)));
    expect(marked.every((i) => i.notifiedAt !== null && i.notifiedLevel === 3)).toBe(true);
    // Обидва паралельні проходи прочитали ті самі проблеми, але подію історії «сповіщено» має кожна рівно одну.
    const notifiedEvents = await env.handle.db
      .select({ issueId: issueEvents.issueId, n: sql<number>`count(*)::int` })
      .from(issueEvents)
      .where(and(eq(issueEvents.type, "notified"), inArray(issueEvents.issueId, opened.map((i) => i.id))))
      .groupBy(issueEvents.issueId);
    expect(notifiedEvents).toHaveLength(OLD_ORDERS);
    expect(new Set(notifiedEvents.map((e) => e.n))).toEqual(new Set([1]));

    await outboxBoth();
    const sent = await allRows();
    expect(sent.every((r) => r.status === "sent")).toBe(true);
    const journal = await env.handle.db
      .select({ targetId: messengerJournal.targetId })
      .from(messengerJournal)
      .where(and(eq(messengerJournal.kind, "notification"), inArray(messengerJournal.targetId, sent.map((r) => r.id))));
    expect(journal).toHaveLength(sent.length);

    const alerts = alertMessages();
    expect(alerts.length).toBeGreaterThanOrEqual(1);
    expect(alerts.length).toBeLessThanOrEqual(2);
    expect(alerts.map((m) => alertCount(m.html)).reduce((a, b) => a + b, 0)).toBe(OLD_ORDERS);
    expect([...messages(tA, OWNER_CHAT), ...messages(tB, OWNER_CHAT)]).toHaveLength(alerts.length);
    expect([...tA.sent(STAFF_CHAT), ...tB.sent(STAFF_CHAT)]).toEqual([]);
  });

  it("later passes send nothing; after «repeat every 24 h» one grouped repeat (one sender) — 10 lines, «… та ще 50», 6 order buttons", async () => {
    await notifyBoth();
    await notifyBoth();
    expect(await pending()).toBe(0);
    const before = (await allRows()).length;

    await env.handle.db
      .update(issues)
      .set({ notifiedAt: sql`${issues.notifiedAt} - interval '25 hours'` })
      .where(eq(issues.code, "MONITOR_NO_WAYBILL"));
    await notifyBoth();
    await notifyBoth();
    const repeats = (await allRows()).filter((r) => r.status === "pending");
    expect(repeats).toHaveLength(OLD_ORDERS);
    expect(repeats.every((r) => r.linkId === ownerLink && /^monitor:[0-9a-f-]+:3:r:\d+$/.test(r.dedupeKey))).toBe(true);
    expect((await allRows()).length).toBe(before + OLD_ORDERS);

    const single = new RecordingTransport();
    await bot(env.handle.db, single)[MESSENGER_JOB.outbox]!.run(job);
    expect(await pending()).toBe(0);
    const [msg, ...rest] = messages(single, OWNER_CHAT);
    expect(rest).toEqual([]);
    expect(alertCount(msg!.html)).toBe(OLD_ORDERS);
    expect(msg!.html).toContain(`… та ще ${OLD_ORDERS - ALERT_MAX_LINES}`);
    expect(msg!.html.split("\n").filter((l) => l.startsWith("🔴"))).toHaveLength(ALERT_MAX_LINES);
    expect(msg!.buttons?.[0]?.map((b) => b.callback)).toEqual(["pr:l:all:0"]);
    expect((msg!.buttons ?? []).slice(1).flat()).toHaveLength(ALERT_ORDER_BUTTONS);

    await notifyBoth();
    expect(await pending()).toBe(0);
  });

  it("daily ops report (and daily finance report): exactly once a day per owner link with two instances and restarts; a missed one comes once, late", async () => {
    await env.handle.db
      .update(messengerLinks)
      .set({ notificationPrefs: {}, dailyReportTime: "09:00", dailyReportDay: "today" })
      .where(eq(messengerLinks.id, ownerLink));
    await setMonitoring(env, { dailyReport: true });
    const D = kyivClock(new Date(Date.now() - 20 * DAY)).date;
    const at = (date: string, time: string, plusMs = 0) => new Date(kyivMoment(date, time).getTime() + plusMs);
    const passOn = (db: DatabaseHandle["db"], now: Date) =>
      runNotifyPass({ ctx: { ...prodCtx(db), now: () => now }, ownerIds: OWNER_IDS, now, telegramTransport: true, sources: [], dailyReports: true });
    /** Обидва екземпляри одночасно, кілька разів поспіль (перезапуски між проходами нічого не змінюють: стан — у базі). */
    const passes = async (now: Date) => {
      for (let i = 0; i < 3; i++) await Promise.all([passOn(env.handle.db, now), passOn(second.db, new Date(now.getTime() + 1000))]);
    };
    const reports = async () =>
      (await allRows())
        .filter((r) => r.kind === "daily_ops_report" || r.kind === "daily_finance_report")
        .map((r) => `${r.linkId === ownerLink ? "owner" : r.linkId}|${r.dedupeKey.replace(`:${ownerLink}:`, ":")}`)
        .sort();
    const sendOn = (db: DatabaseHandle["db"], now: Date, transport: RecordingTransport) => {
      let t = 0;
      return sendOutboxBatch({
        db,
        mode: "production",
        ownerIds: OWNER_IDS,
        now: () => now,
        connected: () => telegramChannelConnected(prodCtx(db)),
        transportFor: () => transport,
        clockMs: () => t,
        sleep: async (ms) => {
          t += ms;
        },
      });
    };

    await passes(at(D, "08:59"));
    expect(await reports()).toEqual([]); // ще не час, звітів раніше не було — учорашнього немає

    await passes(at(D, "09:00", 30_000));
    expect(await reports()).toEqual([`owner|daily:${D}`, `owner|daily_ops:${D}`]);
    const s1 = new RecordingTransport();
    const s2 = new RecordingTransport();
    await Promise.all([sendOn(env.handle.db, at(D, "09:01"), s1), sendOn(second.db, at(D, "09:01"), s2)]);
    const ops = [...messages(s1, OWNER_CHAT), ...messages(s2, OWNER_CHAT)].filter((m) => m.html.includes("🗓️"));
    expect(ops).toHaveLength(1);
    expect([...s1.sent(STAFF_CHAT), ...s2.sent(STAFF_CHAT)]).toEqual([]);

    await passes(at(D, "23:30"));
    await passes(at(addDaysIso(D, 1), "08:00")); // до часу звіту наступного дня: учорашній уже надіслано
    expect(await reports()).toEqual([`owner|daily:${D}`, `owner|daily_ops:${D}`]);

    const D1 = addDaysIso(D, 1);
    await passes(at(D1, "09:05"));
    expect(await reports()).toEqual([`owner|daily:${D}`, `owner|daily:${D1}`, `owner|daily_ops:${D}`, `owner|daily_ops:${D1}`].sort());

    // Сервер «спав» увесь день D+2 (Render Free): наступного ранку — пропущений звіт за D+2 один раз, у свій час — за D+3.
    const D2 = addDaysIso(D, 2);
    const D3 = addDaysIso(D, 3);
    await passes(at(D3, "07:00"));
    await passes(at(D3, "08:30"));
    await passes(at(D3, "09:10"));
    const all = await reports();
    expect(all.filter((k) => k.startsWith("owner|daily_ops:"))).toEqual([D, D1, D2, D3].map((d) => `owner|daily_ops:${d}`));
    expect(all.filter((k) => k.startsWith("owner|daily:"))).toEqual([D, D1, D2, D3].map((d) => `owner|daily:${d}`));
    expect(all.every((k) => k.startsWith("owner|"))).toBe(true);
  });
});
