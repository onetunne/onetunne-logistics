/**
 * Сповіщення власнику про проблеми (problem_alert, джерело monitoring) — PGlite (PostgreSQL з TEST_DATABASE_URL), демо з
 * прив'язками симулятора (власник і працівник — справжній потік прив'язки ядра), чиста база без демо-даних:
 * - нова проблема → один рядок черги лише власнику; повторний прохід — без дубля; позначка «сповіщено» й подія історії;
 * - погіршення → одразу; без змін → повтор лише через «Повторювати через» (renotifyHours); вирішена / прихована → нічого;
 * - збій між чергою й позначкою → повторний прохід не дублює рядок (той самий ключ);
 * - два проходи одночасно (два екземпляри) → одна подія «сповіщено»; запізніла позначка з нижчим рівнем не відкочує
 *   notified_level (наступний прохід не надсилає «погіршилась» про вже відомий рівень);
 * - один прохід → ОДНЕ повідомлення-зведення від найвищого пріоритету з кнопками «Відкрити проблеми» й картками замовлень;
 *   без персональних даних (вигадані ПД замовлення, номери накладних, трек-номери);
 * - збій інтеграції (INTEGRATION_ERROR) — теж рядком зведення з кнопкою його картки (без system_error про той самий збій —
 *   owner-alerts-routing.test.ts); вимкнений контроль → лише факти відстеження й повідомлення комплектації;
 * - суворий payload (зайве поле / керівні символи — відхилено).
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { issueEvents, issues } from "~/db/schema";
import { enqueueEvents, loadRecipients, recipientsForKind } from "~/modules/messenger/notifications/enqueue.server";
import { OUTBOX_PAYLOADS, parsePayload } from "~/modules/messenger/notifications/payloads";
import { ALERT_BUTTONS_PER_ROW } from "~/modules/messenger/notifications/render-monitoring";
import { markMonitoringNotified, problemAlertDedupeKey, PROBLEM_ALERT_CODES } from "~/modules/messenger/notifications/source-monitoring.server";
import { scanSource } from "~/modules/messenger/notifications/sources.server";
import { dismissProblem, resolveProblem } from "~/modules/problems/actions.server";
import { createTestEnv, OWNER, type TestEnv } from "../../helpers";
import { DEMO_OWNER, DEMO_STAFF, OWNER_IDS, linkChat, makeDeps } from "../../stage8/core/helpers";
import { FICTIONAL_PII, RecordingTransport, insertOrder, outbox, pass, resetNotify, send, sentHtml } from "../../stage8/notifications/helpers";
import { DAY, HOUR, addInTransit, addJob, addOrder, at, clean, detect, integrationIssue, issueById, openIssue, resetMonitoring, setMonitoring } from "./helpers";

const OWNER_CHAT = "sim-mon-owner-1";
const STAFF_CHAT = "sim-mon-staff-1";
const MIN = 60 * 1000;
const ONLY = { sources: ["monitoring"] as const };

describe("owner problem alerts", () => {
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
    await resetMonitoring(env);
    await resetNotify(env);
    base += 30 * DAY;
    T0 = new Date(base);
    // Перший прохід лише ставить курсор джерела.
    const first = await pass(env, "demo", T0, ONLY);
    expect(first.enqueued.monitoring).toBeUndefined();
  });

  const owner = (now: Date) => ({ ...env.ctx(OWNER), now: () => now });
  const alertsOf = (linkId: string) => outbox(env, { linkId, kind: "problem_alert" });

  it("a new issue → one queued alert for the owner only; the next pass does not duplicate it; marked notified with a history event", async () => {
    const o = await addOrder(env, { placedAt: at(T0, -25 * HOUR), country: "PL" });
    await detect(env, T0);
    const issue = (await openIssue(env, o.id, "MONITOR_NO_WAYBILL"))!;

    const t1 = at(T0, MIN);
    expect((await pass(env, "demo", t1, ONLY)).enqueued.monitoring).toBe(1);
    const rows = await alertsOf(ownerLink);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toEqual({
      issueId: issue.id,
      code: "MONITOR_NO_WAYBILL",
      orderId: o.id,
      orderNumber: o.number,
      country: "PL",
      priority: 1,
      level: 1,
      change: "new",
      value: 25,
      threshold: 24,
      integration: null,
    });
    expect(rows[0]!.dedupeKey).toBe(problemAlertDedupeKey(issue.id, 1, "new", issue.updatedAt.getTime()));
    expect(await alertsOf(staffLink)).toEqual([]);

    expect(await issueById(env, issue.id)).toMatchObject({ notifiedLevel: 1 });
    expect((await issueById(env, issue.id)).notifiedAt?.toISOString()).toBe(t1.toISOString());
    const notified = await env.handle.db.select().from(issueEvents).where(eq(issueEvents.issueId, issue.id));
    expect(notified.filter((e) => e.type === "notified")).toEqual([
      expect.objectContaining({ actorId: "system", params: { level: 1, change: "new" } }),
    ]);

    expect((await pass(env, "demo", at(T0, 2 * MIN), ONLY)).enqueued.monitoring).toBe(0);
    expect(await alertsOf(ownerLink)).toHaveLength(1);
  });

  it("worse → at once; unchanged → repeated only after the interval; resolved or dismissed → nothing more", async () => {
    const o = await addOrder(env, { placedAt: at(T0, -25 * HOUR) });
    const other = await addOrder(env, { placedAt: at(T0, -26 * HOUR) });
    await detect(env, T0);
    await pass(env, "demo", at(T0, MIN), ONLY);
    expect(await alertsOf(ownerLink)).toHaveLength(2);
    const issue = (await openIssue(env, o.id, "MONITOR_NO_WAYBILL"))!;
    const otherIssue = (await openIssue(env, other.id, "MONITOR_NO_WAYBILL"))!;

    // Друга проблема вирішена власником; без погіршення про неї більше не повідомляється.
    await resolveProblem(owner(at(T0, 2 * MIN)), otherIssue.id, null);
    expect((await pass(env, "demo", at(T0, 3 * HOUR), ONLY)).enqueued.monitoring).toBe(0);

    // Обидві умови погіршились (вік 49 і 50 год → рівень 2): перша — «погіршилась», друга знову відкрита (рівень вищий,
    // ніж під час закриття) — теж «погіршилась» відносно останнього сповіщення.
    const t2 = at(T0, 24 * HOUR);
    const s = await detect(env, t2);
    expect(s).toMatchObject({ worsened: 1, reopened: 1 });
    expect((await pass(env, "demo", at(t2, MIN), ONLY)).enqueued.monitoring).toBe(2);
    const worse = (await alertsOf(ownerLink)).slice(-2).map((r) => r.payload);
    expect(worse).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ issueId: issue.id, change: "worse", level: 2, priority: 2, value: 49 }),
        expect.objectContaining({ issueId: otherIssue.id, change: "worse", level: 2, value: 50 }),
      ]),
    );
    expect((await pass(env, "demo", at(t2, 2 * MIN), ONLY)).enqueued.monitoring).toBe(0);
    await resolveProblem(owner(at(t2, 3 * MIN)), otherIssue.id, "передали кур'єру вручну");

    // Повтор — не раніше ніж через 24 год від останнього сповіщення (at(t2, MIN)).
    expect((await pass(env, "demo", at(t2, 24 * HOUR), ONLY)).enqueued.monitoring).toBe(0);
    expect((await pass(env, "demo", at(t2, 24 * HOUR + 2 * MIN), ONLY)).enqueued.monitoring).toBe(1);
    expect((await alertsOf(ownerLink)).at(-1)!.payload).toMatchObject({ issueId: issue.id, change: "repeat", level: 2 });
    expect((await pass(env, "demo", at(t2, 24 * HOUR + 3 * MIN), ONLY)).enqueued.monitoring).toBe(0);

    await dismissProblem(owner(at(t2, 25 * HOUR)), issue.id, null);
    expect((await pass(env, "demo", at(t2, 60 * HOUR), ONLY)).enqueued.monitoring).toBe(0);
    expect(await alertsOf(ownerLink)).toHaveLength(5);
    expect(await alertsOf(staffLink)).toEqual([]);
  });

  it("the interval comes from settings (renotifyHours)", async () => {
    await setMonitoring(env, { renotifyHours: 2 });
    await addOrder(env, { placedAt: at(T0, -25 * HOUR) });
    await detect(env, T0);
    await pass(env, "demo", at(T0, MIN), ONLY);
    expect((await pass(env, "demo", at(T0, 2 * HOUR), ONLY)).enqueued.monitoring).toBe(0);
    expect((await pass(env, "demo", at(T0, 2 * HOUR + MIN), ONLY)).enqueued.monitoring).toBe(1);
  });

  it("a crash between queueing and marking: the next pass gives the same key — no duplicate row", async () => {
    await addOrder(env, { placedAt: at(T0, -30 * HOUR) });
    await detect(env, T0);
    const t1 = at(T0, MIN);
    const recipients = recipientsForKind(
      "problem_alert",
      await loadRecipients(env.handle.db, { mode: "demo", ownerIds: OWNER_IDS, deliverable: () => true, now: t1 }),
    );
    const scan = await scanSource(env.handle.db, "monitoring", t1);
    expect(scan.events).toHaveLength(1);
    // «Збій» після постановки в чергу: без позначки «сповіщено» й без руху курсора.
    expect(await enqueueEvents(env.handle.db, scan.events, recipients, t1)).toBe(1);
    expect(await alertsOf(ownerLink)).toHaveLength(1);

    expect((await pass(env, "demo", at(T0, 2 * MIN), ONLY)).enqueued.monitoring).toBe(0);
    expect(await alertsOf(ownerLink)).toHaveLength(1);
    const [issue] = await env.handle.db.select().from(issues).where(eq(issues.code, "MONITOR_NO_WAYBILL"));
    expect(issue!.notifiedLevel).toBe(1);
  });

  it("two passes at once (two instances) mark the same alert once: one «notified» history event", async () => {
    const o = await addOrder(env, { placedAt: at(T0, -25 * HOUR) });
    await detect(env, T0);
    const t1 = at(T0, MIN);
    // Обидва проходи прочитали ту саму «нову» проблему (до позначки іншого) — той самий ключ черги.
    const scanA = await scanSource(env.handle.db, "monitoring", t1);
    const scanB = await scanSource(env.handle.db, "monitoring", at(t1, 1000));
    expect(scanA.events).toHaveLength(1);
    expect(scanB.events.map((e) => e.dedupeKey)).toEqual(scanA.events.map((e) => e.dedupeKey));
    expect(await markMonitoringNotified(env.handle.db, scanA.events, t1)).toBe(1);
    expect(await markMonitoringNotified(env.handle.db, scanB.events, at(t1, 1000))).toBe(0);
    const issue = (await openIssue(env, o.id, "MONITOR_NO_WAYBILL"))!;
    const events = await env.handle.db.select().from(issueEvents).where(eq(issueEvents.issueId, issue.id));
    expect(events.filter((e) => e.type === "notified")).toHaveLength(1);
  });

  it("a late mark of a parallel pass with an older level does not roll the level back: no second message about the same level", async () => {
    const o = await addOrder(env, { placedAt: at(T0, -25 * HOUR) });
    await detect(env, T0);
    const db = env.handle.db;
    const t1 = at(T0, MIN);
    const t2 = at(T0, 24 * HOUR + MIN);
    const recipients = recipientsForKind("problem_alert", await loadRecipients(db, { mode: "demo", ownerIds: OWNER_IDS, deliverable: () => true, now: t1 }));
    const shape = (events: Awaited<ReturnType<typeof scanSource>>["events"]) =>
      events.map((e) => ({ level: (e.payload as { level: number }).level, change: (e.payload as { change: string }).change }));
    // Прохід A прочитав «нову» рівня 1; детектор підняв рівень до 2; прохід B прочитав «нову» рівня 2; обидва — у черзі.
    const scanA = await scanSource(db, "monitoring", t1);
    await detect(env, at(T0, 24 * HOUR));
    const scanB = await scanSource(db, "monitoring", t2);
    expect(shape(scanA.events)).toEqual([{ level: 1, change: "new" }]);
    expect(shape(scanB.events)).toEqual([{ level: 2, change: "new" }]);
    expect(await enqueueEvents(db, scanA.events, recipients, t1)).toBe(1);
    expect(await enqueueEvents(db, scanB.events, recipients, t2)).toBe(1);
    // Позначки у зворотному порядку: B (рівень 2), потім запізніла A (рівень 1) — рівень не відкочується.
    expect(await markMonitoringNotified(db, scanB.events, t2)).toBe(1);
    expect(await markMonitoringNotified(db, scanA.events, at(t2, 1000))).toBe(0);
    expect((await openIssue(env, o.id, "MONITOR_NO_WAYBILL"))!.notifiedLevel).toBe(2);
    // Наступний прохід: про рівень 2 власник уже знає — без «погіршилась».
    expect((await pass(env, "demo", at(t2, 2 * MIN), ONLY)).enqueued.monitoring).toBe(0);
    expect(await alertsOf(ownerLink)).toHaveLength(2);
  });

  it("one pass → ONE grouped message ordered by priority, «Open problems», the integration card and order-card buttons, no personal data", async () => {
    const lost = await addInTransit(env, { handedOverAt: at(T0, -20 * DAY), carrier: "nova_post", trackingStatus: "lost", carrierStatusCode: "117", carrierStatusAt: at(T0, -1 * DAY) });
    const refused = await addInTransit(env, { handedOverAt: at(T0, -6 * DAY), carrier: "nova_post", carrierStatusCode: "103", carrierStatusAt: at(T0, -1 * HOUR) });
    const pii = await insertOrder(env, { createdAt: at(T0, -30 * HOUR) });
    const picking = await addOrder(env, { placedAt: at(T0, -2 * HOUR), status: "awaiting_picking" });
    await env.handle.db.insert(issues).values({
      orderId: picking.id,
      code: "PICKING_ITEM_MISSING",
      severity: "warning",
      params: { count: 1 },
      fingerprint: `${picking.id}:PICKING_ITEM_MISSING:x`,
      createdAt: at(T0, -MIN),
      updatedAt: at(T0, -MIN),
    });
    for (let i = 0; i < 3; i++) await addJob(env, { type: "shopify.sync_order", status: "dead", attempts: 1, at: at(T0, -HOUR) });
    const summary = await detect(env, T0);
    expect(summary.opened).toBe(4); // втрата, відмова, без накладної, інтеграція
    expect(PROBLEM_ALERT_CODES).toContain("INTEGRATION_ERROR");
    const integration = (await integrationIssue(env, "shopify"))!;

    const now = at(T0, MIN);
    expect((await pass(env, "demo", now, ONLY)).enqueued.monitoring).toBe(5);
    const payloads = (await alertsOf(ownerLink)).map((r) => r.payload as Record<string, unknown>);
    expect(payloads.map((p) => p.code).sort()).toEqual(["DELIVERY_REFUSED", "INTEGRATION_ERROR", "MONITOR_NO_WAYBILL", "PARCEL_LOST", "PICKING_ITEM_MISSING"]);
    expect(payloads.find((p) => p.code === "INTEGRATION_ERROR")).toMatchObject({ orderId: null, integration: "shopify", priority: 3, value: 3 });
    expect(payloads.find((p) => p.code === "PICKING_ITEM_MISSING")).toMatchObject({ priority: 2 });

    const transport = new RecordingTransport();
    await send(env, "demo", now, transport);
    const messages = transport.sent(OWNER_CHAT).filter((a) => a.kind === "message");
    expect(messages).toHaveLength(1);
    expect(transport.sent(STAFF_CHAT)).toEqual([]);
    const message = messages[0]!;
    if (message.kind !== "message") throw new Error("message");
    const lines = message.html.split("\n");
    const icons = lines.map((l) => l.slice(0, 2)).filter((l) => ["🔴", "🟠", "🟡", "⚪"].includes(l));
    expect(icons).toEqual(["🔴", "🔴", "🟠", "🟠", "🟡"]);
    expect(message.html).toContain(lost.number);
    expect(message.html).toContain(refused.number);
    expect(message.html).toContain(pii.number);

    const buttons = message.buttons ?? [];
    expect(buttons[0]).toEqual([{ text: expect.any(String), callback: "pr:l:all:0" }]);
    expect(buttons[1]).toEqual([{ text: "🔌 Shopify", callback: `pr:i:${integration.id}` }]);
    const orderButtons = buttons.slice(2).flat();
    expect(orderButtons.map((b) => b.callback).sort()).toEqual(
      [lost.orderId, refused.orderId, pii.id, picking.id].map((id) => `o:c:${id}`).sort(),
    );
    expect(buttons.length).toBeLessThanOrEqual(8);
    for (const row of buttons.slice(1)) expect(row.length).toBeLessThanOrEqual(ALERT_BUTTONS_PER_ROW);

    // Без персональних даних: вигадані ПД замовлення, номери накладних і трек-номери — ні в повідомленні, ні в черзі.
    const all = [...sentHtml(transport, OWNER_CHAT), JSON.stringify(payloads)].join("\n");
    for (const value of Object.values(FICTIONAL_PII)) expect(all).not.toContain(value);
    expect(all).not.toMatch(/\bWB[0-9A-F]{12}\b|\bTRK[0-9A-F]{12}\b/);
  });

  it("monitoring disabled → only tracking facts and picking alerts (here: picking)", async () => {
    const o = await addOrder(env, { placedAt: at(T0, -30 * HOUR) });
    await detect(env, T0);
    await setMonitoring(env, { enabled: false });
    const picking = await addOrder(env, { placedAt: at(T0, -2 * HOUR), status: "awaiting_picking" });
    await env.handle.db.insert(issues).values({
      orderId: picking.id,
      code: "PICKING_PROBLEM",
      severity: "warning",
      params: {},
      fingerprint: `${picking.id}:PICKING_PROBLEM:x`,
      createdAt: T0,
      updatedAt: T0,
    });
    expect(await openIssue(env, o.id, "MONITOR_NO_WAYBILL")).not.toBeNull();
    expect((await pass(env, "demo", at(T0, MIN), ONLY)).enqueued.monitoring).toBe(1);
    expect((await alertsOf(ownerLink))[0]!.payload).toMatchObject({ code: "PICKING_PROBLEM", orderId: picking.id, priority: 2, value: null });
  });

  it("strict payload: an extra field or a control character is rejected", () => {
    const valid = {
      issueId: "00000000-0000-4000-8000-000000000001",
      code: "MONITOR_CUSTOMS_STUCK",
      orderId: "00000000-0000-4000-8000-000000000002",
      orderNumber: "#1001",
      country: "DE",
      priority: 2,
      level: 2,
      change: "worse",
      value: 6,
      threshold: 3,
      integration: null,
    };
    expect(parsePayload("problem_alert", valid)).toEqual(valid);
    expect(OUTBOX_PAYLOADS.problem_alert.safeParse({ ...valid, email: "x@example.invalid" }).success).toBe(false);
    expect(OUTBOX_PAYLOADS.problem_alert.safeParse({ ...valid, city: "Fictional" }).success).toBe(false);
    expect(OUTBOX_PAYLOADS.problem_alert.safeParse({ ...valid, orderNumber: "#1\n+380671112233" }).success).toBe(false);
    expect(OUTBOX_PAYLOADS.problem_alert.safeParse({ ...valid, priority: 4 }).success).toBe(false);
    expect(OUTBOX_PAYLOADS.problem_alert.safeParse({ ...valid, change: "spam" }).success).toBe(false);
  });
});
