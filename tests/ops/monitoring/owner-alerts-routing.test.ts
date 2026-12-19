/**
 * Сповіщення власника про проблеми доставки й збої інтеграцій (пакет A стабілізації перед запуском) — PGlite
 * (PostgreSQL з TEST_DATABASE_URL), демо з прив'язками симулятора (власник і працівник — справжній потік прив'язки ядра),
 * чиста база без демо-даних, усі дані вигадані:
 * - проблема доставки від перевізника (DELIVERY_PROBLEM, CARRIER_SHIPMENT_DELETED, DELIVERY_UNCONFIRMED, PARCEL_RETURNED)
 *   → зведення власнику в НАСТУПНИЙ прохід (не через 3 дні), за будь-якого пріоритету, і з вимкненим контролем; повтор —
 *   лише через renotifyHours; працівник — ніколи;
 * - збій опитування відстеження (рядки tracking.poll_failed) → INTEGRATION_ERROR детектора → одне зведення; більше
 *   збоїв → «погіршилось»; збій минув (детектор закрив автоматично) → ОДНЕ «знову працює»; без system_error про той самий
 *   збій (правило «один маршрут» — source-monitoring.server.ts);
 * - system_error лишається, коли зведення збою не покриває: контроль вимкнено, власник вимкнув зведення, поодинокий збій
 *   нижче порогу, людина закрила INTEGRATION_ERROR; поріг — перехід із system_error у зведення без дубля;
 * - тихі години (22:00–08:00 за Києвом) — без звуку; рендер зведень (uk / en) без персональних даних.
 */
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditLog, issueEvents, issues, messengerLinks } from "~/db/schema";
import { makeT } from "~/i18n";
import type { OutAction } from "~/modules/messenger/types";
import { renderDailyOpsReport, renderProblemAlerts } from "~/modules/messenger/notifications/render-monitoring";
import type { DailyOpsReportPayload, ProblemAlertPayload } from "~/modules/messenger/notifications/payloads";
import { IMMEDIATE_ALERT_CODES, PROBLEM_ALERT_CODES, problemAlertDedupeKey, scanMonitoring } from "~/modules/messenger/notifications/source-monitoring.server";
import { addDaysIso, kyivClock, kyivMoment } from "~/modules/messenger/notifications/time";
import { resolveProblem } from "~/modules/problems/actions.server";
import { TRACKING_POLL_ENTITY, TRACKING_POLL_FAILED, TRACKING_POLL_RECOVERED } from "~/modules/tracking/poll-health.server";
import { createTestEnv, OWNER, type TestEnv } from "../../helpers";
import { DEMO_OWNER, DEMO_STAFF, linkChat, makeDeps } from "../../stage8/core/helpers";
import { FICTIONAL_PII, RecordingTransport, insertOrder, outbox, pass, resetNotify, send, sentHtml } from "../../stage8/notifications/helpers";
import { DAY, HOUR, addInTransit, addJob, at, clean, detect, integrationIssue, resetMonitoring, setMonitoring } from "./helpers";

const OWNER_CHAT = "sim-alert-route-owner";
const STAFF_CHAT = "sim-alert-route-staff";
const MIN = 60 * 1000;
const SOURCES = { sources: ["system", "monitoring"] as const };

describe("owner alerts: delivery problems and integration outages, one route per incident", () => {
  let env: TestEnv;
  let ownerLink = "";
  let staffLink = "";
  /** Кожен тест — свій відрізок часу (після моменту прив'язки). */
  let base = Date.now() + HOUR;
  let T0 = new Date(base);

  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
    const deps = makeDeps(env, { mode: "demo", transport: new RecordingTransport() });
    ownerLink = await linkChat(deps, DEMO_OWNER, OWNER_CHAT);
    staffLink = await linkChat(deps, DEMO_STAFF, STAFF_CHAT);
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(async () => {
    await clean(env);
    await env.handle.db.delete(auditLog).where(eq(auditLog.entityType, TRACKING_POLL_ENTITY));
    await env.handle.db.update(messengerLinks).set({ notificationPrefs: {} });
    await resetMonitoring(env);
    await resetNotify(env);
    base += 30 * DAY;
    T0 = new Date(base);
    // Перший прохід лише ставить курсори джерел.
    expect((await pass(env, "demo", T0, SOURCES)).total).toBe(0);
  });

  const owner = (now: Date) => ({ ...env.ctx(OWNER), now: () => now });
  const ownerRows = (kind: string) => outbox(env, { linkId: ownerLink, kind });
  const pollFailed = (carrier: string, when: Date) =>
    env.handle.db.insert(auditLog).values({
      actorType: "system",
      actorId: "system",
      action: TRACKING_POLL_FAILED,
      entityType: TRACKING_POLL_ENTITY,
      entityId: carrier,
      details: { chunks: 1, failedChunks: 1, shipments: 3, kinds: ["network"] },
      createdAt: when,
    });
  const pollRecovered = (carrier: string, when: Date) =>
    env.handle.db.insert(auditLog).values({
      actorType: "system",
      actorId: "system",
      action: TRACKING_POLL_RECOVERED,
      entityType: TRACKING_POLL_ENTITY,
      entityId: carrier,
      details: {},
      createdAt: when,
    });
  /** Проблема від сервісу відстеження / повернень (не детектор): серйозність, а не пріоритет; рівень 0. */
  const trackingIssue = async (orderId: string, shipmentId: string | null, code: string, severity: "error" | "warning", when: Date) => {
    const [row] = await env.handle.db
      .insert(issues)
      .values({
        orderId,
        shipmentId,
        code,
        severity,
        params: { carrier: "Nova Post", code: "102", status: "Відмова одержувача" },
        fingerprint: `${orderId}:${code}:`,
        createdAt: when,
        updatedAt: when,
      })
      .returning({ id: issues.id, updatedAt: issues.updatedAt });
    return row!;
  };
  const messagesTo = (transport: RecordingTransport, chat: string) =>
    transport.sent(chat).filter((a): a is Extract<OutAction, { kind: "message" }> => a.kind === "message");

  it("DELIVERY_PROBLEM → one alert in the NEXT pass (not after days), owner only; no duplicate; repeated only after renotifyHours", async () => {
    const parcel = await addInTransit(env, { handedOverAt: at(T0, -2 * DAY), carrier: "nova_post", trackingStatus: "failed_attempt", carrierStatusAt: at(T0, -HOUR) });
    const issue = await trackingIssue(parcel.orderId, parcel.shipmentId, "DELIVERY_PROBLEM", "warning", at(T0, MIN));

    const t1 = at(T0, 2 * MIN);
    expect((await pass(env, "demo", t1, SOURCES)).enqueued.monitoring).toBe(1);
    const rows = await ownerRows("problem_alert");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toEqual({
      issueId: issue.id,
      code: "DELIVERY_PROBLEM",
      orderId: parcel.orderId,
      orderNumber: parcel.number,
      country: "DE",
      priority: 2,
      level: 0,
      change: "new",
      value: null,
      threshold: null,
      integration: null,
    });
    expect(rows[0]!.dedupeKey).toBe(problemAlertDedupeKey(issue.id, 0, "new", issue.updatedAt.getTime()));
    expect(await outbox(env, { linkId: staffLink })).toEqual([]);

    // Наступні проходи — без дубля; повтор — через 24 год від сповіщення.
    expect((await pass(env, "demo", at(t1, MIN), SOURCES)).enqueued.monitoring).toBe(0);
    expect((await pass(env, "demo", at(t1, 24 * HOUR - MIN), SOURCES)).enqueued.monitoring).toBe(0);
    expect((await pass(env, "demo", at(t1, 24 * HOUR + MIN), SOURCES)).enqueued.monitoring).toBe(1);
    expect((await ownerRows("problem_alert")).at(-1)!.payload).toMatchObject({ issueId: issue.id, change: "repeat", level: 0 });
    expect((await pass(env, "demo", at(t1, 24 * HOUR + 2 * MIN), SOURCES)).enqueued.monitoring).toBe(0);
    expect(await outbox(env, { linkId: staffLink })).toEqual([]);

    const transport = new RecordingTransport();
    await send(env, "demo", at(t1, 24 * HOUR + 3 * MIN), transport);
    expect(messagesTo(transport, OWNER_CHAT)).toHaveLength(1);
    expect(transport.sent(STAFF_CHAT)).toEqual([]);
  });

  it("delivery facts from tracking and returns are alerted at any priority and with monitoring off; a low-priority detector code is not", async () => {
    await setMonitoring(env, { enabled: false });
    const a = await addInTransit(env, { handedOverAt: at(T0, -3 * DAY), carrier: "nova_post" });
    const b = await addInTransit(env, { handedOverAt: at(T0, -3 * DAY), carrier: "nova_post" });
    const c = await addInTransit(env, { handedOverAt: at(T0, -3 * DAY), carrier: "nova_post" });
    const d = await addInTransit(env, { handedOverAt: at(T0, -3 * DAY), carrier: "nova_post" });
    const e = await addInTransit(env, { handedOverAt: at(T0, -3 * DAY), carrier: "nova_post" });
    await trackingIssue(a.orderId, a.shipmentId, "DELIVERY_PROBLEM", "warning", at(T0, MIN));
    await trackingIssue(b.orderId, b.shipmentId, "CARRIER_SHIPMENT_DELETED", "error", at(T0, MIN));
    // Обидва коди — у HIGH_PRIORITY_CODES (пріоритет «Високий» незалежно від серйозності); мінімальний пріоритет
    // зведення для фактів відстеження й так не діє.
    await trackingIssue(c.orderId, c.shipmentId, "DELIVERY_UNCONFIRMED", "warning", at(T0, MIN));
    await trackingIssue(d.orderId, d.shipmentId, "PARCEL_RETURNED", "warning", at(T0, MIN));
    // Код детектора з пріоритетом «Низький» (і з вимкненим контролем) — лише в центрі проблем.
    await env.handle.db.insert(issues).values({
      orderId: e.orderId,
      code: "MONITOR_DELIVERY_OVERDUE",
      severity: "warning",
      priority: 0,
      level: 1,
      params: { days: 9, threshold: 8 },
      fingerprint: `monitor:MONITOR_DELIVERY_OVERDUE:${e.shipmentId}`,
      createdAt: at(T0, MIN),
      updatedAt: at(T0, MIN),
    });

    expect((await pass(env, "demo", at(T0, 2 * MIN), SOURCES)).enqueued.monitoring).toBe(4);
    const payloads = (await ownerRows("problem_alert")).map((r) => r.payload as ProblemAlertPayload);
    expect(payloads.map((p) => [p.code, p.priority]).sort()).toEqual([
      ["CARRIER_SHIPMENT_DELETED", 2],
      ["DELIVERY_PROBLEM", 2],
      ["DELIVERY_UNCONFIRMED", 2],
      ["PARCEL_RETURNED", 2],
    ]);
    for (const code of ["DELIVERY_PROBLEM", "CARRIER_SHIPMENT_DELETED", "DELIVERY_UNCONFIRMED", "PARCEL_RETURNED", "DELIVERY_REFUSED", "PARCEL_RETURNING", "PARCEL_LOST", "INTEGRATION_ERROR"]) {
      expect(IMMEDIATE_ALERT_CODES, code).toContain(code);
      expect(PROBLEM_ALERT_CODES, code).toContain(code);
    }
    expect(await outbox(env, { linkId: staffLink })).toEqual([]);
  });

  it("an order cancelled after packing → the owner is alerted at once (any priority, monitoring off); staff are not", async () => {
    // Аудит Telegram перед запуском: раніше лише в центрі проблем — запакована посилка скасованого замовлення могла поїхати.
    await setMonitoring(env, { enabled: false });
    const order = await insertOrder(env, { createdAt: at(T0, -DAY), status: "cancelled" });
    const [issue] = await env.handle.db
      .insert(issues)
      .values({
        orderId: order.id,
        code: "ORDER_CANCELLED_AFTER_PACKING",
        severity: "warning",
        params: { packingId: "00000000-0000-4000-8000-000000000001", previousStatus: "packed", materialsConsumed: 1 },
        fingerprint: `${order.id}:ORDER_CANCELLED_AFTER_PACKING:`,
        createdAt: at(T0, MIN),
        updatedAt: at(T0, MIN),
      })
      .returning();
    expect((await pass(env, "demo", at(T0, 2 * MIN), SOURCES)).enqueued.monitoring).toBe(1);
    const rows = await ownerRows("problem_alert");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({ issueId: issue!.id, code: "ORDER_CANCELLED_AFTER_PACKING", orderId: order.id, change: "new" });
    expect(await outbox(env, { linkId: staffLink })).toEqual([]);
    // Без дубля в наступному проході.
    expect((await pass(env, "demo", at(T0, 3 * MIN), SOURCES)).enqueued.monitoring).toBe(0);

    const transport = new RecordingTransport();
    await send(env, "demo", at(T0, 4 * MIN), transport);
    const [msg] = messagesTo(transport, OWNER_CHAT);
    expect(msg!.html).toContain("Скасовано після пакування");
    expect(msg!.html).toContain(order.number);
    for (const v of Object.values(FICTIONAL_PII)) if (typeof v === "string" && v.length > 3) expect(msg!.html).not.toContain(v);
  });

  it("parcel returned by tracking: the owner with alerts gets it ONCE (PARCEL_RETURNED alert, no parcel_returned); staff get parcel_returned; a manual «returned» without the problem reaches both", async () => {
    const RET = { sources: ["returns", "monitoring"] as const };
    // Перший прохід із джерелом «returns» лише ставить його курсор.
    await pass(env, "demo", at(T0, MIN), RET);
    const statusChanged = (orderId: string, when: Date) =>
      env.handle.db.insert(auditLog).values({
        actorType: "system",
        actorId: "system",
        action: "order.status_changed",
        entityType: "order",
        entityId: orderId,
        details: { from: "delivery_problem", to: "returned", source: "tracking" },
        createdAt: when,
      });
    // a — повернення за відстеженням: перехід і PARCEL_RETURNED в одній транзакції (той самий момент).
    const a = await addInTransit(env, { handedOverAt: at(T0, -5 * DAY), status: "returned", carrier: "nova_post", trackingStatus: "returned" });
    await statusChanged(a.orderId, at(T0, 2 * MIN));
    await trackingIssue(a.orderId, a.shipmentId, "PARCEL_RETURNED", "warning", at(T0, 2 * MIN));
    // b — «Повернено» вручну, без проблеми PARCEL_RETURNED.
    const b = await addInTransit(env, { handedOverAt: at(T0, -5 * DAY), status: "returned", carrier: "nova_post" });
    await statusChanged(b.orderId, at(T0, 2 * MIN));

    await pass(env, "demo", at(T0, 3 * MIN), RET);
    const ownerReturned = (await ownerRows("parcel_returned")).map((r) => (r.payload as { orderId: string }).orderId);
    const staffReturned = (await outbox(env, { linkId: staffLink, kind: "parcel_returned" })).map((r) => (r.payload as { orderId: string }).orderId);
    expect(ownerReturned).toEqual([b.orderId]);
    expect(staffReturned.sort()).toEqual([a.orderId, b.orderId].sort());
    expect((await ownerRows("problem_alert")).map((r) => (r.payload as ProblemAlertPayload).orderId)).toEqual([a.orderId]);

    // Проблему закрили (товар прийнято), а перекриття вікна курсора перечитує ту саму подію — власнику все одно не надсилається.
    const [issue] = await env.handle.db.select({ id: issues.id }).from(issues).where(and(eq(issues.orderId, a.orderId), eq(issues.code, "PARCEL_RETURNED")));
    await resolveProblem(owner(at(T0, 4 * MIN)), issue!.id);
    await pass(env, "demo", at(T0, 5 * MIN), RET);
    expect((await ownerRows("parcel_returned")).map((r) => (r.payload as { orderId: string }).orderId)).toEqual([b.orderId]);

    // Власник вимкнув зведення проблем — тоді parcel_returned отримує й він (подія — поза перекриттям вікна курсора).
    await pass(env, "demo", at(T0, 2 * HOUR), RET);
    await env.handle.db.update(messengerLinks).set({ notificationPrefs: { problem_alert: false } }).where(eq(messengerLinks.id, ownerLink));
    const c = await addInTransit(env, { handedOverAt: at(T0, -5 * DAY), status: "returned", carrier: "nova_post", trackingStatus: "returned" });
    await statusChanged(c.orderId, at(T0, 2 * HOUR + MIN));
    await trackingIssue(c.orderId, c.shipmentId, "PARCEL_RETURNED", "warning", at(T0, 2 * HOUR + MIN));
    await pass(env, "demo", at(T0, 2 * HOUR + 2 * MIN), RET);
    expect((await ownerRows("parcel_returned")).map((r) => (r.payload as { orderId: string }).orderId).sort()).toEqual([b.orderId, c.orderId].sort());
  });

  it("tracking outage: poll failures → detector INTEGRATION_ERROR → one alert; more failures → «worse»; outage over → ONE «working again»; never a system_error for the same incident", async () => {
    // Збій опитування Nova Post + завдання відстеження, що остаточно не вдалося (той самий збій).
    for (const m of [1, 2, 3]) await pollFailed("nova_post", at(T0, m * MIN));
    await addJob(env, { type: "tracking.poll", status: "dead", attempts: 1, at: at(T0, 3 * MIN) });
    expect((await detect(env, at(T0, 4 * MIN))).opened).toBe(1);
    const issue = (await integrationIssue(env, "carrier"))!;
    expect(issue).toMatchObject({ code: "INTEGRATION_ERROR", level: 1, priority: 3 });

    const t1 = at(T0, 5 * MIN);
    const r1 = await pass(env, "demo", t1, SOURCES);
    expect(r1.enqueued).toMatchObject({ system: 0, monitoring: 1 });
    expect((await ownerRows("problem_alert")).map((r) => r.payload)).toEqual([
      {
        issueId: issue.id,
        code: "INTEGRATION_ERROR",
        orderId: null,
        orderNumber: null,
        country: null,
        priority: 3,
        level: 1,
        change: "new",
        value: 4,
        threshold: 3,
        integration: "carrier",
      },
    ]);
    expect(await outbox(env, { kind: "system_error" })).toEqual([]);
    const transport = new RecordingTransport();
    await send(env, "demo", t1, transport);
    const [first] = messagesTo(transport, OWNER_CHAT);
    expect(first!.html.split("\n").slice(0, 2)).toEqual(["<b>🚨 Збій інтеграції</b>", "🔴 Помилка інтеграції: Перевізник (відстеження): збоїв — 4 за 6 год (поріг 3)"]);
    expect(first!.buttons).toEqual([
      [{ text: "🚨 Відкрити проблеми", callback: "pr:l:all:0" }],
      [{ text: "🔌 Перевізник (відстеження)", callback: `pr:i:${issue.id}` }],
    ]);
    expect((await pass(env, "demo", at(t1, MIN), SOURCES)).total).toBe(0);

    // Збій триває: ще три невдалі опитування (7 ≥ 2 × поріг) → рівень 2 → «погіршилось» одразу.
    for (const m of [7, 8, 9]) await pollFailed("nova_post", at(T0, m * MIN));
    expect((await detect(env, at(T0, 10 * MIN))).worsened).toBe(1);
    const t2 = at(T0, 11 * MIN);
    expect((await pass(env, "demo", t2, SOURCES)).enqueued.monitoring).toBe(1);
    expect((await ownerRows("problem_alert")).at(-1)!.payload).toMatchObject({ issueId: issue.id, change: "worse", level: 2, value: 7 });
    await send(env, "demo", t2, transport);
    expect(messagesTo(transport, OWNER_CHAT).at(-1)!.html).toContain("· погіршилось");

    // Опитування знову отримує дані; детектор закриває збій, коли у вікні (6 год) не лишилося збоїв.
    await pollRecovered("nova_post", at(T0, 12 * MIN));
    expect((await detect(env, at(T0, 3 * HOUR))).resolved).toBe(0);
    expect((await pass(env, "demo", at(T0, 3 * HOUR + MIN), SOURCES)).total).toBe(0);
    const t3 = at(T0, 6 * HOUR + 10 * MIN);
    expect((await detect(env, t3)).resolved).toBe(1);
    const t4 = at(t3, MIN);
    // До позначки «сповіщено» (збій між чергою й позначкою) будь-який повторний прохід дає ТОЙ САМИЙ ключ «знову працює».
    const scanKeys = async (now: Date) => (await scanMonitoring(env.handle.db, { from: T0, now, limit: 100 })).events.map((e) => e.dedupeKey);
    expect(await scanKeys(t4)).toEqual([problemAlertDedupeKey(issue.id, 2, "resolved", t3.getTime())]);
    expect(await scanKeys(at(t4, 5 * MIN))).toEqual(await scanKeys(t4));
    expect((await pass(env, "demo", t4, SOURCES)).enqueued.monitoring).toBe(1);
    const resolved = (await ownerRows("problem_alert")).at(-1)!;
    expect(resolved.payload).toEqual({
      issueId: issue.id,
      code: "INTEGRATION_ERROR",
      orderId: null,
      orderNumber: null,
      country: null,
      priority: 3,
      level: 2,
      change: "resolved",
      value: null,
      threshold: null,
      integration: "carrier",
    });
    expect(resolved.dedupeKey).toBe(problemAlertDedupeKey(issue.id, 2, "resolved", t3.getTime()));
    await send(env, "demo", t4, transport);
    expect(messagesTo(transport, OWNER_CHAT).at(-1)!.html).toBe("<b>✅ Збій інтеграції минув</b>\n✅ Перевізник (відстеження) — знову працює: збоїв немає 6 год");
    expect(messagesTo(transport, OWNER_CHAT).at(-1)!.buttons).toEqual([[{ text: "🚨 Відкрити проблеми", callback: "pr:l:all:0" }]]);

    // Один раз: наступні проходи (і через добу) — нічого; позначка — notified_level 0 і подія історії «notified».
    expect((await pass(env, "demo", at(t4, MIN), SOURCES)).total).toBe(0);
    expect((await pass(env, "demo", at(t4, 30 * HOUR), SOURCES)).total).toBe(0);
    const [row] = await env.handle.db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row).toMatchObject({ status: "resolved", resolution: "auto_resolved", notifiedLevel: 0 });
    const notified = await env.handle.db
      .select()
      .from(issueEvents)
      .where(and(eq(issueEvents.issueId, issue.id), eq(issueEvents.type, "notified")))
      .orderBy(asc(issueEvents.createdAt));
    expect(notified.map((e) => e.params)).toEqual([
      { level: 1, change: "new" },
      { level: 2, change: "worse" },
      { level: 2, change: "resolved" },
    ]);

    // Один збій — три повідомлення власнику (нова, погіршилась, знову працює), жодного system_error; працівнику — нічого.
    expect(messagesTo(transport, OWNER_CHAT)).toHaveLength(3);
    expect(await outbox(env, { kind: "system_error" })).toEqual([]);
    expect(await outbox(env, { linkId: staffLink })).toEqual([]);
    expect(transport.sent(STAFF_CHAT)).toEqual([]);
  });

  it("no «working again» without an earlier alert, and none when a person closed the outage (later failures → system_error again)", async () => {
    // Збій відкрито й закрито автоматично без жодного проходу сповіщень між ними — власник про нього не чув.
    for (const m of [1, 2, 3]) await pollFailed("nova_post", at(T0, m * MIN));
    await detect(env, at(T0, 4 * MIN));
    expect((await detect(env, at(T0, 7 * HOUR))).resolved).toBe(1);
    expect((await pass(env, "demo", at(T0, 7 * HOUR + MIN), SOURCES)).total).toBe(0);

    // Новий збій Shopify: власник отримав зведення, потім сам закрив проблему.
    const t1 = at(T0, 8 * HOUR);
    for (const m of [1, 2, 3]) await addJob(env, { type: "shopify.sync_order", status: "dead", attempts: 1, at: at(t1, m * MIN) });
    expect((await detect(env, at(t1, 4 * MIN))).opened).toBe(1);
    expect((await pass(env, "demo", at(t1, 5 * MIN), SOURCES)).enqueued).toMatchObject({ system: 0, monitoring: 1 });
    const shopify = (await integrationIssue(env, "shopify"))!;
    await resolveProblem(owner(at(t1, 6 * MIN)), shopify.id, "перепідключили магазин");
    expect((await pass(env, "demo", at(t1, 7 * MIN), SOURCES)).total).toBe(0);
    // Збої тривають, але закриту людиною проблему детектор без погіршення не відкриє — тому system_error, як раніше.
    const late = await addJob(env, { type: "shopify.sync_order", status: "dead", attempts: 1, at: at(t1, 8 * MIN) });
    await detect(env, at(t1, 9 * MIN));
    expect((await pass(env, "demo", at(t1, 10 * MIN), SOURCES)).enqueued).toMatchObject({ system: 1, monitoring: 0 });
    expect((await ownerRows("system_error")).map((r) => r.dedupeKey)).toEqual([`job:${late}`]);
    expect((await ownerRows("problem_alert")).map((r) => (r.payload as ProblemAlertPayload).change)).toEqual(["new"]);
  });

  it("not covered by an alert → system_error as before: monitoring off, a single failure below the threshold, problem alerts turned off", async () => {
    // Поодинокий збій нижче порогу INTEGRATION_ERROR.
    const single = await addJob(env, { type: "shopify.sync_order", status: "dead", attempts: 1, at: at(T0, MIN) });
    expect((await pass(env, "demo", at(T0, 2 * MIN), SOURCES)).enqueued).toMatchObject({ system: 1, monitoring: 0 });
    expect((await ownerRows("system_error")).map((r) => r.dedupeKey)).toEqual([`job:${single}`]);

    // Контроль вимкнено: детектор не відкриє INTEGRATION_ERROR — кожен збій інтеграції — system_error.
    await setMonitoring(env, { enabled: false });
    for (const m of [3, 4]) await pollFailed("nova_post", at(T0, m * MIN));
    const tracking = await addJob(env, { type: "tracking.poll", status: "dead", attempts: 1, at: at(T0, 5 * MIN) });
    await detect(env, at(T0, 6 * MIN));
    expect((await pass(env, "demo", at(T0, 7 * MIN), SOURCES)).enqueued).toMatchObject({ system: 1, monitoring: 0 });
    expect((await ownerRows("system_error")).map((r) => r.dedupeKey)).toEqual([`job:${single}`, `job:${tracking}`]);

    // Контроль увімкнено, але власник вимкнув зведення проблем: збій (відкрита INTEGRATION_ERROR) — system_error.
    await setMonitoring(env, { enabled: true });
    await env.handle.db.update(messengerLinks).set({ notificationPrefs: { problem_alert: false } }).where(eq(messengerLinks.id, ownerLink));
    const more = await addJob(env, { type: "tracking.poll", status: "dead", attempts: 1, at: at(T0, 8 * MIN) });
    expect((await detect(env, at(T0, 9 * MIN))).opened).toBe(1);
    expect((await pass(env, "demo", at(T0, 10 * MIN), SOURCES)).enqueued).toMatchObject({ system: 1 });
    expect((await ownerRows("system_error")).map((r) => r.dedupeKey)).toEqual([`job:${single}`, `job:${tracking}`, `job:${more}`]);
    expect(await ownerRows("problem_alert")).toEqual([]);
    // Завдання не інтеграції (фінанси) — завжди system_error.
    const finance = await addJob(env, { type: "finance.sync_order", status: "dead", attempts: 6, at: at(T0, 11 * MIN) });
    await env.handle.db.update(messengerLinks).set({ notificationPrefs: {} }).where(eq(messengerLinks.id, ownerLink));
    expect((await pass(env, "demo", at(T0, 12 * MIN), SOURCES)).enqueued.system).toBe(1);
    expect((await ownerRows("system_error")).at(-1)!.dedupeKey).toBe(`job:${finance}`);
    expect(await outbox(env, { linkId: staffLink })).toEqual([]);
  });

  it("the threshold hands over from system_error to the alert without a duplicate: two single failures → two system_errors; the third → only the alert", async () => {
    const a = await addJob(env, { type: "shopify.sync_order", status: "dead", attempts: 1, at: at(T0, MIN) });
    await pass(env, "demo", at(T0, 2 * MIN), SOURCES);
    const b = await addJob(env, { type: "shopify.sync_order", status: "dead", attempts: 1, at: at(T0, 3 * MIN) });
    await pass(env, "demo", at(T0, 4 * MIN), SOURCES);
    expect((await ownerRows("system_error")).map((r) => r.dedupeKey)).toEqual([`job:${a}`, `job:${b}`]);
    // Третій збій — поріг: детектор відкриє INTEGRATION_ERROR наступним проходом, тож system_error про нього вже немає.
    await addJob(env, { type: "shopify.sync_order", status: "dead", attempts: 1, at: at(T0, 5 * MIN) });
    expect((await pass(env, "demo", at(T0, 6 * MIN), SOURCES)).total).toBe(0);
    expect((await detect(env, at(T0, 7 * MIN))).opened).toBe(1);
    expect((await pass(env, "demo", at(T0, 8 * MIN), SOURCES)).enqueued).toMatchObject({ system: 0, monitoring: 1 });
    expect((await ownerRows("problem_alert")).map((r) => r.payload)).toEqual([expect.objectContaining({ code: "INTEGRATION_ERROR", integration: "shopify", change: "new", value: 3 })]);
    expect(await ownerRows("system_error")).toHaveLength(2);
  });

  it("quiet hours (22:00–08:00 Kyiv): the alert is delivered without sound", async () => {
    const night = kyivMoment(addDaysIso(kyivClock(at(T0, DAY)).date, 0), "23:30");
    const parcel = await addInTransit(env, { handedOverAt: at(night, -2 * DAY), carrier: "nova_post", trackingStatus: "exception" });
    await trackingIssue(parcel.orderId, parcel.shipmentId, "DELIVERY_PROBLEM", "warning", at(night, -MIN));
    expect((await pass(env, "demo", night, SOURCES)).enqueued.monitoring).toBe(1);
    const transport = new RecordingTransport();
    await send(env, "demo", night, transport);
    const [m] = messagesTo(transport, OWNER_CHAT);
    expect(m!.silent).toBe(true);
    expect(m!.html).toContain(parcel.number);
  });

  it("the outage alert and its recovery carry no personal data", async () => {
    const o = await insertOrder(env, { createdAt: at(T0, -DAY) });
    await trackingIssue(o.id, null, "DELIVERY_PROBLEM", "warning", at(T0, MIN));
    for (const m of [1, 2, 3]) await pollFailed("nova_post", at(T0, m * MIN));
    await detect(env, at(T0, 4 * MIN));
    await pass(env, "demo", at(T0, 5 * MIN), SOURCES);
    await detect(env, at(T0, 7 * HOUR));
    await pass(env, "demo", at(T0, 7 * HOUR + MIN), SOURCES);
    const transport = new RecordingTransport();
    await send(env, "demo", at(T0, 7 * HOUR + 2 * MIN), transport);
    const all = [...sentHtml(transport, OWNER_CHAT), JSON.stringify((await outbox(env)).map((r) => r.payload))].join("\n");
    expect(all).toContain(o.number);
    expect(all).toContain("✅");
    for (const value of Object.values(FICTIONAL_PII)) expect(all).not.toContain(value);
  });
});

describe("problem alert and daily report rendering (uk / en)", () => {
  const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const integration = (n: number, which: "shopify" | "carrier" | "telegram", change: ProblemAlertPayload["change"], level = 1): ProblemAlertPayload => ({
    issueId: ID(n),
    code: "INTEGRATION_ERROR",
    orderId: null,
    orderNumber: null,
    country: null,
    priority: 3,
    level,
    change,
    value: change === "resolved" ? null : 5,
    threshold: change === "resolved" ? null : 3,
    integration: which,
  });
  const delivery: ProblemAlertPayload = {
    issueId: ID(9),
    code: "DELIVERY_PROBLEM",
    orderId: ID(19),
    orderNumber: "#1042",
    country: "PL",
    priority: 2,
    level: 0,
    change: "new",
    value: null,
    threshold: null,
    integration: null,
  };

  it("an integration outage alone (uk / en)", () => {
    const uk = renderProblemAlerts(makeT("uk"), "uk", [integration(1, "carrier", "new")]);
    expect(uk.html).toBe(
      [
        "<b>🚨 Збій інтеграції</b>",
        "🔴 Помилка інтеграції: Перевізник (відстеження): збоїв — 5 за 6 год (поріг 3)",
        "<i>Повторне нагадування — лише якщо стане гірше або через заданий інтервал. Пороги: «Налаштування» → «Сповіщення».</i>",
      ].join("\n"),
    );
    expect(uk.buttons).toEqual([[{ text: "🚨 Відкрити проблеми", callback: "pr:l:all:0" }], [{ text: "🔌 Перевізник (відстеження)", callback: `pr:i:${ID(1)}` }]]);
    const en = renderProblemAlerts(makeT("en"), "en", [integration(1, "carrier", "worse", 2), integration(2, "shopify", "new")]);
    expect(en.html).toBe(
      [
        "<b>🚨 Integration outages: 2</b>",
        "🔴 Integration error: Carrier (tracking): 5 failures in 6 h (threshold 3) · got worse",
        "🔴 Integration error: Shopify: 5 failures in 6 h (threshold 3)",
        "<i>You are reminded again only if it gets worse or after the set interval. Thresholds: “Settings” → “Notifications”.</i>",
      ].join("\n"),
    );
  });

  it("a recovery alone, and a mixed batch: orders first, «working again» last; a recovery overrides other rows of the same outage", () => {
    expect(renderProblemAlerts(makeT("en"), "en", [integration(1, "telegram", "resolved")]).html).toBe(
      "<b>✅ Integration outage is over</b>\n✅ Telegram (notifications) — working again: no failures for 6 h",
    );
    const mixed = renderProblemAlerts(makeT("uk"), "uk", [integration(1, "carrier", "new"), delivery, integration(1, "carrier", "resolved"), integration(2, "shopify", "repeat")]);
    expect(mixed.html).toBe(
      [
        "<b>🚨 Проблеми: 2</b>",
        "🔴 Помилка інтеграції: Shopify: збоїв — 5 за 6 год (поріг 3) · досі не вирішено",
        "🟠 #1042 · Польща (PL) — Проблема з доставкою",
        "✅ Перевізник (відстеження) — знову працює: збоїв немає 6 год",
        "<i>Повторне нагадування — лише якщо стане гірше або через заданий інтервал. Пороги: «Налаштування» → «Сповіщення».</i>",
      ].join("\n"),
    );
    expect(mixed.buttons).toEqual([
      [{ text: "🚨 Відкрити проблеми", callback: "pr:l:all:0" }],
      [{ text: "🔌 Shopify", callback: `pr:i:${ID(2)}` }],
      [{ text: "📦 #1042", callback: `o:c:${ID(19)}` }],
    ]);
    // Лише замовлення — заголовок як раніше.
    expect(renderProblemAlerts(makeT("en"), "en", [delivery]).html.split("\n")[0]).toBe("<b>🚨 Problem order</b>");
  });

  it("daily report: returns, unconfirmed deliveries and current outages (uk / en); an older payload without them renders as before", () => {
    const p: DailyOpsReportPayload = {
      day: "2026-12-14",
      builtAt: "2026-12-14T19:00:00.000Z",
      newPaid: 3,
      noWaybill: 1,
      notHandedOver: 2,
      inTransit: 4,
      customs: 1,
      delivered: 2,
      returned: 0,
      packedToday: 3,
      returning: 2,
      returnedAwaiting: 1,
      deliveryUnconfirmed: 1,
      problems: { critical: 1, high: 2, normal: 0, low: 0 },
      integrationErrors: 1,
      outages: [{ integration: "carrier", since: "2026-12-14T08:42:00.000Z" }],
    };
    const uk = renderDailyOpsReport(makeT("uk"), "uk", p).html.split("\n");
    expect(uk.slice(10)).toEqual([
      "На митниці: 1",
      "Повертаються відправнику: 2",
      "Повернулись, чекають приймання на склад: 1",
      "Доставку не підтверджено: 1",
      "Відкриті проблеми: 🔴 1 · 🟠 2 · 🟡 0 · ⚪ 0",
      "Помилки інтеграцій: 1",
      "🔌 Збій: Перевізник (відстеження) — виявлено 14.12.2026, 10:42",
    ]);
    const en = renderDailyOpsReport(makeT("en"), "en", p).html.split("\n");
    expect(en.slice(11, 14)).toEqual(["Returning to sender: 2", "Returned, awaiting acceptance to stock: 1", "Delivery not confirmed: 1"]);
    expect(en.at(-1)).toBe("🔌 Outage: Carrier (tracking) — detected 14/12/2026, 10:42");
    const older: DailyOpsReportPayload = { ...p };
    delete older.returning;
    delete older.returnedAwaiting;
    delete older.deliveryUnconfirmed;
    delete older.outages;
    const legacy = renderDailyOpsReport(makeT("uk"), "uk", older).html;
    expect(legacy).not.toContain("Повертаються");
    expect(legacy).not.toContain("🔌");
    expect(legacy.split("\n").at(-1)).toBe("Помилки інтеграцій: 1");
  });
});
