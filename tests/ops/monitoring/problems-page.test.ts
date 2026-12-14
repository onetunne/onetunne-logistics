/**
 * Центр проблем (/demo/problems) з контролем доставки — справжні запити до демо-середовища (PGlite у пам'яті, окреме для
 * файлу); роль — cookie демо (власник / працівник):
 * - дані: пріоритет, рівень, причина зі значеннями, історія, лічильники пріоритетів, сортування за пріоритетом; фільтри
 *   пріоритету, перевізника, причини, джерела «Контроль» і категорій «Доставка» / «Система»;
 * - дії власника: «Вирішено» (з приміткою; повторно — «уже закрито»), «Приховати», «Коментар», «Перевірити зараз»; коди
 *   перевірки даних кнопкою «Вирішено» не закриваються;
 * - працівник: бачить і закриває проблеми доставки (orders.edit), але не помилки інтеграцій і не «Перевірити зараз»
 *   (settings.manage — лише власник; сервер).
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ActionResult } from "~/components/action-banner";
import { issueEvents, issues, jobs, orders, shipments } from "~/db/schema";
import { resetEnvCache } from "~/lib/env.server";
import { MONITORING_ISSUE_CODES } from "~/modules/monitoring/codes";
import { resetDemoDetectThrottle } from "~/modules/monitoring/demo.server";
import { problemCategory } from "~/modules/problems/categories";
import { demoRoleCookie } from "~/server/cookies.server";
import { getDemoRuntime } from "~/server/demo-runtime.server";

const saved = { DEMO_MODE: process.env.DEMO_MODE, DEMO_DATA_DIR: process.env.DEMO_DATA_DIR, DEMO_PASSWORD: process.env.DEMO_PASSWORD };
const BASE = "http://localhost/demo/problems";
const HOUR = 60 * 60 * 1000;

let page: typeof import("~/pages/problems");

async function db() {
  return (await getDemoRuntime()).handle.db;
}

async function cookie(role: "owner" | "staff"): Promise<HeadersInit> {
  return { Cookie: await demoRoleCookie.serialize(role) };
}

async function load(search = "", role: "owner" | "staff" = "owner") {
  return page.loader({ request: new Request(`${BASE}${search}`, { headers: await cookie(role) }), params: {}, context: {} } as never);
}

async function act(fields: Record<string, string>, role: "owner" | "staff" = "owner"): Promise<ActionResult> {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.append(k, v);
  return page.action({ request: new Request(BASE, { method: "POST", body, headers: await cookie(role) }), params: {}, context: {} } as never);
}

type Data = Awaited<ReturnType<typeof load>>;
const allIssues = (data: Data) => data.groups.flatMap((g) => g.issues);

/** Вигадані замовлення й проблеми цього файлу. */
const fx = { noWaybill: "", customsOrder: "", customs: "", picking: "", pickingOrder: "", postal: "" };

beforeAll(async () => {
  process.env.DEMO_MODE = "true";
  process.env.DEMO_DATA_DIR = "memory";
  delete process.env.DEMO_PASSWORD;
  resetEnvCache();
  page = await import("~/pages/problems");
  const d = await db();
  const now = Date.now();
  const order = async (number: string, status: (typeof orders.$inferInsert)["status"], country: string, placedAgoH: number) => {
    const [row] = await d
      .insert(orders)
      .values({
        source: "demo",
        orderNumber: number,
        status,
        currency: "EUR",
        subtotal: "10.00",
        total: "10.00",
        shipCountryCode: country,
        placedAt: new Date(now - placedAgoH * HOUR),
        // Відлік «без накладної» — від появи замовлення в застосунку (greatest(placed_at, created_at)).
        createdAt: new Date(now - placedAgoH * HOUR),
      })
      .returning({ id: orders.id });
    return row!.id;
  };
  // Оплачене без накладної 30 год — умову підтверджує сам детектор (прохід під час відкриття сторінки).
  fx.noWaybill = await order("#MON9001", "paid", "FR", 30);
  // На митниці 6 дн. у Nova Post (у демо перевізник без відстеження — детектор цю проблему не закриває).
  fx.customsOrder = await order("#MON9002", "customs", "US", 10 * 24);
  const [shipment] = await d
    .insert(shipments)
    .values({
      orderId: fx.customsOrder,
      carrierCode: "nova_post",
      mode: "test",
      status: "created",
      carrierReference: "OT-MON-9002",
      waybillNumber: "WBMON9002",
      trackingStatus: "customs",
      handedOverAt: new Date(now - 8 * 24 * HOUR),
      createdBy: "test-owner",
    })
    .returning({ id: shipments.id });
  const [customs] = await d
    .insert(issues)
    .values({
      orderId: fx.customsOrder,
      shipmentId: shipment!.id,
      code: "MONITOR_CUSTOMS_STUCK",
      severity: "warning",
      priority: 3,
      level: 3,
      params: { days: 9, threshold: 3 },
      fingerprint: `monitor:MONITOR_CUSTOMS_STUCK:${fx.customsOrder}`,
      lastSeenAt: new Date(now - HOUR),
    })
    .returning({ id: issues.id });
  fx.customs = customs!.id;
  // Повідомлення комплектації (пакет B) і проблема перевірки даних.
  fx.pickingOrder = await order("#MON9003", "awaiting_picking", "DE", 5);
  const [picking] = await d
    .insert(issues)
    .values({ orderId: fx.pickingOrder, code: "PICKING_ITEM_MISSING", severity: "warning", params: {}, fingerprint: `${fx.pickingOrder}:PICKING_ITEM_MISSING:1` })
    .returning({ id: issues.id });
  fx.picking = picking!.id;
  const [postal] = await d
    .insert(issues)
    .values({ orderId: fx.pickingOrder, code: "POSTAL_CODE_INVALID", severity: "error", field: "shipping.postalCode", params: {}, fingerprint: `${fx.pickingOrder}:POSTAL_CODE_INVALID:1` })
    .returning({ id: issues.id });
  fx.postal = postal!.id;
  // Збої Shopify (3 за останні 6 год) → помилка інтеграції.
  for (let i = 0; i < 3; i++) await d.insert(jobs).values({ type: "shopify.sync_order", status: "dead", attempts: 1, maxAttempts: 6, lastError: "Error: fictional", payload: {} });
  resetDemoDetectThrottle(d);
});

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetEnvCache();
});

describe("problems center with monitoring", () => {
  it("demo page load runs the detector: monitoring issues with priority, level, reason values and history; sorted by priority", async () => {
    const data = await load();
    // Вигадані замовлення цього файлу — пошуком за номером (демо-замовлень із проблемами більше за сторінку).
    const mine = await load("?q=MON900");
    const issuesNow = allIssues(mine);
    const noWaybill = mine.groups.find((g) => g.orderId === fx.noWaybill)?.issues.find((i) => i.code === "MONITOR_NO_WAYBILL");
    expect(noWaybill).toMatchObject({ priority: 1, level: 1, source: "monitoring", category: "delivery", closable: true, commentable: true, resolvable: true });
    expect(noWaybill!.params).toMatchObject({ threshold: 24 });
    expect(noWaybill!.lastSeenAt).not.toBeNull();
    expect(noWaybill!.history.map((e) => e.type)).toEqual(["opened"]);
    expect(noWaybill!.history[0]).toMatchObject({ system: true, actorName: null });
    const integration = allIssues(await load("?category=system")).find((i) => i.code === "INTEGRATION_ERROR");
    expect(integration).toMatchObject({ priority: 3, integration: "shopify", category: "system", closable: true });
    expect(issuesNow.find((i) => i.id === fx.picking)).toMatchObject({ priority: 2, category: "warehouse", resolvable: true });
    expect(issuesNow.find((i) => i.id === fx.postal)).toMatchObject({ priority: 1, resolvable: false, closable: false, commentable: true });

    expect(data.priorityCounts.priorities[3]).toBeGreaterThanOrEqual(2);
    expect(data.priorityCounts.integrationErrors).toBe(1);
    expect(data.monitoring).toEqual({ enabled: true, canRun: true });
    // Групи — від найвищого пріоритету.
    const priorities = data.groups.map((g) => g.priority);
    expect(priorities).toEqual([...priorities].sort((a, b) => b - a));
  });

  it("filters: priority, carrier, reason code, source «Monitoring», categories «Delivery» and «System»; an invalid value is ignored", async () => {
    const critical = await load("?priority=3");
    expect(critical.filters.priority).toBe(3);
    expect(critical.isFiltered).toBe(true);
    expect(allIssues(critical).length).toBeGreaterThan(0);
    expect(allIssues(critical).every((i) => i.priority === 3)).toBe(true);
    expect(allIssues(critical).some((i) => i.id === fx.customs)).toBe(true);
    // Посилання масових дій — без фільтра (пріоритету немає у фільтрі масових операцій).
    expect(critical.bulkLinks.every((l) => l.search === "")).toBe(true);

    const carrier = await load("?carrier=nova_post");
    expect(carrier.groups.map((g) => g.orderId)).toEqual([fx.customsOrder]);
    expect(carrier.carriers).toEqual([{ code: "nova_post", name: expect.any(String) }]);

    const code = await load("?code=MONITOR_CUSTOMS_STUCK");
    expect(allIssues(code).map((i) => i.code)).toEqual(["MONITOR_CUSTOMS_STUCK"]);
    expect(code.reasons.find((r) => r.code === "MONITOR_CUSTOMS_STUCK")?.title).toBeTruthy();

    const monitoring = await load("?source=monitoring");
    expect(allIssues(monitoring).length).toBeGreaterThan(0);
    expect(allIssues(monitoring).every((i) => MONITORING_ISSUE_CODES.includes(i.code as never))).toBe(true);

    const delivery = await load("?category=delivery");
    expect(allIssues(delivery).every((i) => problemCategory(i.code) === "delivery")).toBe(true);
    const system = await load("?category=system");
    expect(allIssues(system).map((i) => i.code)).toEqual(["INTEGRATION_ERROR"]);

    const invalid = await load("?priority=9&carrier=Nova%20Post&code=drop%20table");
    expect(invalid.filters).toMatchObject({ priority: null, carrier: null, code: null });
  });

  it("owner actions: resolve with a note (masked) → history; again → already closed; validation codes are not «resolved»; dismiss; comment", async () => {
    const [noWaybill] = await (await db())
      .select({ id: issues.id })
      .from(issues)
      .where(and(eq(issues.orderId, fx.noWaybill), eq(issues.code, "MONITOR_NO_WAYBILL"), eq(issues.status, "open")));
    expect(await act({ intent: "resolveIssue", issueId: noWaybill!.id, note: "Передали вручну, тел. +380671112233" })).toMatchObject({ ok: true, message: "problems.result.resolved" });
    expect(await act({ intent: "resolveIssue", issueId: noWaybill!.id })).toMatchObject({ ok: true, message: "problems.result.alreadyClosed", tone: "info" });
    const [row] = await (await db()).select().from(issues).where(eq(issues.id, noWaybill!.id));
    expect(row).toMatchObject({ status: "resolved", resolvedBy: "demo-owner", resolution: "resolved_manually" });
    const events = await (await db()).select().from(issueEvents).where(eq(issueEvents.issueId, noWaybill!.id));
    const resolved = events.find((e) => e.type === "resolved")!;
    expect(resolved.actorId).toBe("demo-owner");
    expect(resolved.note).toContain("Передали вручну");
    expect(resolved.note).not.toContain("380671112233");

    const closed = await load("?tab=resolved&code=MONITOR_NO_WAYBILL");
    const closedIssue = allIssues(closed).find((i) => i.id === noWaybill!.id);
    expect(closedIssue).toMatchObject({ resolution: "resolved_manually", closable: false });
    expect(closedIssue!.history.map((e) => e.type)).toEqual(["opened", "resolved"]);

    expect(await act({ intent: "resolveIssue", issueId: fx.postal })).toMatchObject({ ok: false, error: "problems.error.notResolvable" });
    expect(await act({ intent: "dismissIssue", issueId: fx.picking, note: "товар знайшли" })).toMatchObject({ ok: true, message: "result.issue.dismissed" });
    expect((await (await db()).select().from(issues).where(eq(issues.id, fx.picking)))[0]).toMatchObject({ status: "dismissed" });

    expect(await act({ intent: "commentIssue", issueId: fx.customs, note: "  " })).toMatchObject({ ok: false, error: "problems.error.noteRequired" });
    expect(await act({ intent: "commentIssue", issueId: fx.customs, note: "Подзвонили перевізнику" })).toMatchObject({ ok: true, message: "problems.result.commented" });
    const customs = allIssues(await load("?code=MONITOR_CUSTOMS_STUCK")).find((i) => i.id === fx.customs)!;
    expect(customs.history.at(-1)).toMatchObject({ type: "comment", note: "Подзвонили перевізнику", actorName: "Demo Owner", system: false });
  });

  it("owner «Check now» runs one detector pass; staff cannot (server)", async () => {
    const done = await act({ intent: "runDetector" });
    expect(done).toMatchObject({ ok: true, message: "problems.detect.done" });
    expect(done.params).toMatchObject({ opened: expect.any(Number), worsened: expect.any(Number), resolved: expect.any(Number) });
    expect(await act({ intent: "runDetector" }, "staff")).toMatchObject({ ok: false, error: "error.forbidden" });
  });

  it("staff: sees monitoring issues; may close delivery problems but not integration errors (view and server)", async () => {
    const data = await load("", "staff");
    expect(data.monitoring.canRun).toBe(false);
    const integration = allIssues(data).find((i) => i.code === "INTEGRATION_ERROR")!;
    expect(integration).toMatchObject({ closable: false, commentable: false });
    expect(await act({ intent: "resolveIssue", issueId: integration.id }, "staff")).toMatchObject({ ok: false, error: "error.forbidden" });
    expect(await act({ intent: "commentIssue", issueId: integration.id, note: "x" }, "staff")).toMatchObject({ ok: false, error: "error.forbidden" });
    const customs = allIssues(data).find((i) => i.id === fx.customs)!;
    expect(customs).toMatchObject({ closable: true });
    expect(await act({ intent: "resolveIssue", issueId: fx.customs, note: "доставлено" }, "staff")).toMatchObject({ ok: true, message: "problems.result.resolved" });
    const [row] = await (await db()).select().from(issues).where(eq(issues.id, fx.customs));
    expect(row).toMatchObject({ status: "resolved", resolvedBy: "demo-staff" });
  });
});
