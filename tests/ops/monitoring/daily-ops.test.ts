/**
 * Щоденний короткий звіт власнику (daily_ops_report) — PGlite (PostgreSQL з TEST_DATABASE_URL), чиста база, демо з
 * прив'язками симулятора:
 * - кількості дня за Києвом (нові оплачені, запаковані, доставлені, повернення) і стан на момент звіту (без накладної,
 *   не передано, у дорозі, на митниці, повертаються, повернулись і чекають приймання, доставку не підтверджено, відкриті
 *   проблеми за пріоритетами, помилки інтеграцій і поточні збої);
 * - той самий час, що й щоденний фінансовий звіт прив'язки; раз на день; лише власник; вимикається налаштуванням
 *   monitoring.dailyReport;
 * - суворий payload (лише кількості) і текст без сум.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLog, issues, messengerLinks, orderPacking, shipments } from "~/db/schema";
import { makeT } from "~/i18n";
import { buildDailyOpsReport } from "~/modules/monitoring/daily-ops.server";
import { OUTBOX_PAYLOADS } from "~/modules/messenger/notifications/payloads";
import { renderDailyOpsReport } from "~/modules/messenger/notifications/render-monitoring";
import { createTestEnv, type TestEnv } from "../../helpers";
import { DEMO_OWNER, DEMO_STAFF, linkChat, makeDeps } from "../../stage8/core/helpers";
import { RecordingTransport, outbox, pass, send, sentHtml } from "../../stage8/notifications/helpers";
import { HOUR, addOrder, addShipment, setMonitoring } from "./helpers";

const OWNER_CHAT = "sim-ops-owner-1";
const STAFF_CHAT = "sim-ops-staff-1";
/** 2026-11-18 за Києвом (UTC+2): 2026-11-17T22:00Z … 2026-11-18T22:00Z. */
const DAY = "2026-11-18";
const NOW = new Date("2026-11-18T12:00:00Z");

describe("daily ops report", () => {
  let env: TestEnv;
  let ownerLink = "";
  let staffLink = "";

  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
    const deps = makeDeps(env, { mode: "demo", transport: new RecordingTransport() });
    ownerLink = await linkChat(deps, DEMO_OWNER, OWNER_CHAT);
    staffLink = await linkChat(deps, DEMO_STAFF, STAFF_CHAT);
    // Звіт о 00:00 за Києвом; прив'язки «давні»; фінансовий звіт вимкнено (ця база без фінансових налаштувань).
    await env.handle.db
      .update(messengerLinks)
      .set({ dailyReportTime: "00:00", linkedAt: new Date("2000-01-01T00:00:00Z"), notificationPrefs: { daily_finance_report: false } });

    const db = env.handle.db;
    const paidToday = await addOrder(env, { placedAt: new Date("2026-11-18T08:00:00Z") });
    const queued = await addOrder(env, { placedAt: new Date("2026-11-18T09:00:00Z"), status: "waybill_created" });
    await addShipment(env, queued.id, { createdAt: new Date("2026-11-18T10:00:00Z") });
    await addOrder(env, { placedAt: new Date("2026-11-18T09:30:00Z"), status: "cancelled" });
    await addOrder(env, { placedAt: new Date("2026-11-17T21:30:00Z") }); // 23:30 за Києвом попереднього дня
    const packed = await addOrder(env, { placedAt: new Date("2026-11-16T09:00:00Z"), status: "packed" });
    await addShipment(env, packed.id, { createdAt: new Date("2026-11-17T09:00:00Z") });
    await db.insert(orderPacking).values({ orderId: packed.id, status: "packed", packedAt: new Date("2026-11-18T07:00:00Z"), packedBy: "test-staff", packedByName: "Fictional" });
    const inTransit = await addOrder(env, { placedAt: new Date("2026-11-10T09:00:00Z"), status: "in_transit" });
    const customs = await addOrder(env, { placedAt: new Date("2026-11-10T09:00:00Z"), status: "customs" });
    const delivered = await addOrder(env, { placedAt: new Date("2026-11-01T09:00:00Z"), status: "delivered" });
    const delivered2 = await addOrder(env, { placedAt: new Date("2026-11-01T09:00:00Z"), status: "delivered" });
    const returned = await addOrder(env, { placedAt: new Date("2026-11-01T09:00:00Z"), status: "returned" });
    const statusChange = (orderId: string, to: string, at: string) => ({
      actorType: "system" as const,
      actorId: "system",
      action: "order.status_changed",
      entityType: "order",
      entityId: orderId,
      details: { from: "in_transit", to, source: "tracking" },
      createdAt: new Date(at),
    });
    await db.insert(auditLog).values([
      statusChange(delivered.id, "delivered", "2026-11-18T06:00:00Z"),
      statusChange(delivered.id, "delivered", "2026-11-18T07:00:00Z"), // той самий день — одне замовлення
      statusChange(delivered2.id, "delivered", "2026-11-18T21:59:00Z"),
      statusChange(returned.id, "returned", "2026-11-18T11:00:00Z"),
      statusChange(inTransit.id, "delivered", "2026-11-17T21:59:00Z"), // попередній день за Києвом
    ]);
    const issue = (orderId: string | null, code: string, severity: "error" | "warning", priority = 1, status: "open" | "resolved" = "open") => ({
      orderId,
      code,
      severity,
      priority,
      status,
      params: {},
      fingerprint: `${orderId ?? "none"}:${code}:${Math.random()}`,
    });
    await db.insert(issues).values([
      issue(customs.id, "MONITOR_CUSTOMS_STUCK", "warning", 3),
      issue(paidToday.id, "POSTAL_CODE_INVALID", "error"),
      issue(paidToday.id, "EMAIL_INVALID", "warning"),
      issue(queued.id, "PICKING_ITEM_MISSING", "warning"),
      issue(null, "INTEGRATION_ERROR", "error", 3),
      issue(inTransit.id, "MONITOR_TRACKING_STALE", "warning", 2, "resolved"),
    ]);
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });

  it("counts of the Kyiv day and the current state; strict payload (counts only)", async () => {
    const p = await buildDailyOpsReport(env.handle.db, DAY, NOW);
    expect(p).toEqual({
      day: DAY,
      builtAt: NOW.toISOString(),
      newPaid: 2,
      noWaybill: 2,
      notHandedOver: 2,
      inTransit: 2,
      customs: 1,
      delivered: 2,
      returned: 1,
      packedToday: 1,
      returning: 0,
      returnedAwaiting: 0,
      deliveryUnconfirmed: 0,
      problems: { critical: 2, high: 1, normal: 1, low: 1 },
      integrationErrors: 1,
      outages: [],
    });
    expect(OUTBOX_PAYLOADS.daily_ops_report.safeParse(p).success).toBe(true);
    expect(OUTBOX_PAYLOADS.daily_ops_report.safeParse({ ...p, revenue: 100 }).success).toBe(false);
  });

  it("queued at the link's daily report time once per day, owner only; the text has counts and no money", async () => {
    const r = await pass(env, "demo", NOW, { sources: [], dailyReports: true });
    expect(r.enqueued.daily).toBe(1);
    const rows = await outbox(env, { kind: "daily_ops_report" });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ linkId: ownerLink, dedupeKey: `daily_ops:${ownerLink}:${DAY}` });
    expect(rows[0]!.payload).toMatchObject({ day: DAY, newPaid: 2, problems: { critical: 2 } });
    expect((await outbox(env, { linkId: staffLink })).length).toBe(0);
    expect((await pass(env, "demo", new Date(NOW.getTime() + HOUR), { sources: [], dailyReports: true })).enqueued.daily).toBe(0);

    const transport = new RecordingTransport();
    await send(env, "demo", NOW, transport);
    const [html] = sentHtml(transport, OWNER_CHAT);
    expect(html).toBeDefined();
    expect(html).toContain("18.11.2026");
    expect(html).not.toMatch(/€|EUR|UAH|₴|\$/);
    expect(transport.sent(STAFF_CHAT)).toEqual([]);

    const t = makeT("en");
    const rendered = renderDailyOpsReport(t, "en", rows[0]!.payload as never);
    expect(rendered.buttons).toEqual([[{ text: t("monitoring.alert.button.list"), callback: "pr:l:all:0" }]]);
  });

  it("monitoring.dailyReport off → no report; back on → the report of that day", async () => {
    const next = new Date("2026-11-19T12:00:00Z");
    await setMonitoring(env, { dailyReport: false });
    expect((await pass(env, "demo", next, { sources: [], dailyReports: true })).enqueued.daily ?? 0).toBe(0);
    await setMonitoring(env, { dailyReport: true });
    expect((await pass(env, "demo", new Date(next.getTime() + 60_000), { sources: [], dailyReports: true })).enqueued.daily).toBe(1);
    const keys = (await outbox(env, { kind: "daily_ops_report" })).map((r) => r.dedupeKey);
    expect(keys).toContain(`daily_ops:${ownerLink}:2026-11-19`);
    const link = (await env.handle.db.select().from(messengerLinks).where(eq(messengerLinks.id, ownerLink)))[0]!;
    // Дата фінансового звіту не змінюється коротким звітом.
    expect(link.lastDailyReportOn).toBeNull();
  });

  it("returns in progress, returned parcels awaiting acceptance, unconfirmed deliveries and the current outage (one line per integration)", async () => {
    const db = env.handle.db;
    const returning = await addOrder(env, { placedAt: new Date("2026-11-05T09:00:00Z"), status: "delivery_problem" });
    const returningShipment = await addShipment(env, returning.id, { createdAt: new Date("2026-11-06T09:00:00Z"), handedOverAt: new Date("2026-11-07T09:00:00Z"), trackingStatus: "returning" });
    await db.update(shipments).set({ returnDetectedAt: new Date("2026-11-15T09:00:00Z") }).where(eq(shipments.id, returningShipment));
    // Повернення вже доставлено відправнику / доставку не підтверджено — не «повертаються».
    const back = await addOrder(env, { placedAt: new Date("2026-11-05T09:00:00Z"), status: "returned" });
    const backShipment = await addShipment(env, back.id, { createdAt: new Date("2026-11-06T09:00:00Z"), handedOverAt: new Date("2026-11-07T09:00:00Z"), trackingStatus: "returned" });
    await db.update(shipments).set({ returnDetectedAt: new Date("2026-11-12T09:00:00Z"), returnedAt: new Date("2026-11-17T09:00:00Z") }).where(eq(shipments.id, backShipment));
    const unsure = await addOrder(env, { placedAt: new Date("2026-11-05T09:00:00Z"), status: "delivery_problem" });
    const unsureShipment = await addShipment(env, unsure.id, { createdAt: new Date("2026-11-06T09:00:00Z"), handedOverAt: new Date("2026-11-07T09:00:00Z"), trackingStatus: "delivered" });
    await db.update(shipments).set({ returnDetectedAt: new Date("2026-11-12T09:00:00Z"), deliveryUnconfirmedAt: new Date("2026-11-17T09:00:00Z") }).where(eq(shipments.id, unsureShipment));
    const since = new Date("2026-11-18T08:42:00Z");
    await db.insert(issues).values([
      { orderId: back.id, code: "PARCEL_RETURNED", severity: "warning", params: {}, fingerprint: `${back.id}:PARCEL_RETURNED:` },
      { orderId: unsure.id, code: "DELIVERY_UNCONFIRMED", severity: "warning", params: {}, fingerprint: `${unsure.id}:DELIVERY_UNCONFIRMED:` },
      { orderId: null, code: "INTEGRATION_ERROR", severity: "error", priority: 3, level: 1, params: { count: 4, threshold: 3 }, fingerprint: "monitor:INTEGRATION_ERROR:carrier", createdAt: since, updatedAt: since },
    ]);
    const p = await buildDailyOpsReport(db, DAY, NOW);
    expect(p).toMatchObject({ returning: 1, returnedAwaiting: 1, deliveryUnconfirmed: 1, integrationErrors: 2, outages: [{ integration: "carrier", since: since.toISOString() }] });
    expect(OUTBOX_PAYLOADS.daily_ops_report.safeParse(p).success).toBe(true);
    const html = renderDailyOpsReport(makeT("uk"), "uk", p).html;
    expect(html).toContain("Повертаються відправнику: 1");
    expect(html).toContain("Повернулись, чекають приймання на склад: 1");
    expect(html).toContain("Доставку не підтверджено: 1");
    expect(html).toContain("🔌 Збій: Перевізник (відстеження) — виявлено 18.11.2026, 10:42");
    expect(html).not.toMatch(/€|EUR|UAH|₴|\$/);
  });
});
