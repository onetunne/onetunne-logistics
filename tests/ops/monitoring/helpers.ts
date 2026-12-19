/**
 * Помічники тестів контролю доставки й центру проблем. Дані вигадані (номери #M…, країни, коди перевізників), без
 * персональних даних; база — PGlite (createTestEnv; PostgreSQL — з TEST_DATABASE_URL). Годинник — явний момент кожного
 * проходу детектора (ctx.now), рядки — з явними часами.
 */
import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { issueEvents, issues, jobs, messengerOutbox, orders, shipments, shipmentTrackingEvents } from "~/db/schema";
import type { OrderStatus } from "~/domain/order-status";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { runMonitoringDetector, type DetectOptions } from "~/modules/monitoring/detector.server";
import { getSetting, updateSetting } from "~/modules/settings/settings.server";
import type { MonitoringSettings } from "~/modules/settings/schema";
import { OWNER, type TestEnv } from "../../helpers";

export const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;
export const at = (base: Date, ms: number) => new Date(base.getTime() + ms);

/** Перевізники «з відстеженням» для детектора в тестах (тестовий перевізник демо відстеження не має). */
export const TRACKING = ["test", "nova_post"] as const;

let seq = 0;
const uniq = () => `${process.pid % 1000}${Date.now() % 100000}${++seq}`;

export interface OrderOpts {
  placedAt: Date;
  status?: OrderStatus;
  country?: string | null;
  financialStatus?: string;
  fulfillmentStatus?: string | null;
}

export async function addOrder(env: TestEnv, o: OrderOpts): Promise<{ id: string; number: string }> {
  const number = `#M${uniq()}`;
  const [row] = await env.handle.db
    .insert(orders)
    .values({
      source: "demo",
      orderNumber: number,
      status: o.status ?? "paid",
      financialStatus: o.financialStatus ?? "paid",
      fulfillmentStatus: o.fulfillmentStatus ?? null,
      currency: "EUR",
      subtotal: "10.00",
      total: "10.00",
      shipCountryCode: o.country === undefined ? "DE" : o.country,
      placedAt: o.placedAt,
      createdAt: o.placedAt,
      updatedAt: o.placedAt,
    })
    .returning({ id: orders.id });
  return { id: row!.id, number };
}

export interface ShipmentOpts {
  createdAt: Date;
  carrier?: string;
  status?: "creating" | "created" | "unknown" | "failed" | "cancelled";
  handedOverAt?: Date | null;
  trackingStatus?: string | null;
  carrierStatusCode?: string | null;
  carrierStatusAt?: Date | null;
  deliveredAt?: Date | null;
  updatedAt?: Date;
}

export async function addShipment(env: TestEnv, orderId: string, s: ShipmentOpts): Promise<string> {
  const id = randomUUID();
  const compact = id.replace(/-/g, "").slice(0, 12).toUpperCase();
  await env.handle.db.insert(shipments).values({
    id,
    orderId,
    carrierCode: s.carrier ?? "test",
    mode: "test",
    status: s.status ?? "created",
    carrierReference: `OT-MON-${compact}`,
    waybillNumber: `WB${compact}`,
    trackingNumber: `TRK${compact}`,
    trackingStatus: s.trackingStatus ?? null,
    carrierStatusCode: s.carrierStatusCode ?? null,
    carrierStatusAt: s.carrierStatusAt ?? null,
    handedOverAt: s.handedOverAt ?? null,
    deliveredAt: s.deliveredAt ?? null,
    createdBy: "test-owner",
    createdAt: s.createdAt,
    updatedAt: s.updatedAt ?? s.createdAt,
  });
  return id;
}

/** Відправлення в дорозі: замовлення в статусі доставки + накладна, передана перевізнику. */
export async function addInTransit(
  env: TestEnv,
  o: { handedOverAt: Date; status?: OrderStatus; country?: string; carrier?: string; trackingStatus?: string | null; carrierStatusCode?: string | null; carrierStatusAt?: Date | null },
): Promise<{ orderId: string; number: string; shipmentId: string }> {
  const order = await addOrder(env, { placedAt: at(o.handedOverAt, -2 * DAY), status: o.status ?? "in_transit", country: o.country });
  const shipmentId = await addShipment(env, order.id, {
    createdAt: at(o.handedOverAt, -DAY),
    carrier: o.carrier,
    handedOverAt: o.handedOverAt,
    trackingStatus: o.trackingStatus === undefined ? "in_transit" : o.trackingStatus,
    carrierStatusCode: o.carrierStatusCode ?? null,
    carrierStatusAt: o.carrierStatusAt === undefined ? o.handedOverAt : o.carrierStatusAt,
  });
  return { orderId: order.id, number: order.number, shipmentId };
}

export async function addTrackingEvent(env: TestEnv, shipmentId: string, e: { status: string; at: Date; code?: string }): Promise<void> {
  await env.handle.db.insert(shipmentTrackingEvents).values({ shipmentId, status: e.status, code: e.code ?? "", occurredAt: e.at, description: "fictional" });
}

export async function addJob(env: TestEnv, j: { type: string; at: Date; status?: "dead" | "queued" | "succeeded" | "failed"; attempts?: number; lastError?: string | null }): Promise<string> {
  const status = j.status ?? "dead";
  const [row] = await env.handle.db
    .insert(jobs)
    .values({
      type: j.type,
      status,
      attempts: j.attempts ?? 1,
      maxAttempts: 6,
      lastError: j.lastError === undefined ? (status === "succeeded" ? null : "Error: fictional failure") : j.lastError,
      payload: {},
      runAt: j.at,
      createdAt: j.at,
      updatedAt: j.at,
    })
    .returning({ id: jobs.id });
  return row!.id;
}

/** Прохід детектора в момент now (від імені системи; перевізники з відстеженням — TRACKING). */
export function detect(env: TestEnv, now: Date, opts: DetectOptions = {}) {
  return runMonitoringDetector({ ...env.ctx(SYSTEM_ACTOR), now: () => now }, { trackingCarrierCodes: TRACKING, ...opts });
}

export async function setMonitoring(env: TestEnv, patch: Partial<MonitoringSettings>): Promise<void> {
  const current = await getSetting(env.handle.db, "monitoring");
  const r = await updateSetting(env.handle.db, OWNER, "monitoring", { ...current, ...patch });
  if (!r.ok) throw new Error(`monitoring settings: ${JSON.stringify(r.fieldErrors)}`);
}

export async function resetMonitoring(env: TestEnv): Promise<void> {
  const r = await updateSetting(env.handle.db, OWNER, "monitoring", {});
  if (!r.ok) throw new Error("monitoring settings reset");
}

/** Проблеми контролю замовлення (усі стани; старші — першими). */
export async function issuesOf(env: TestEnv, orderId: string, code?: string) {
  return env.handle.db
    .select()
    .from(issues)
    .where(and(eq(issues.orderId, orderId), code ? eq(issues.code, code) : undefined))
    .orderBy(asc(issues.createdAt), asc(issues.id));
}

export async function openIssue(env: TestEnv, orderId: string, code: string) {
  const [row] = await env.handle.db
    .select()
    .from(issues)
    .where(and(eq(issues.orderId, orderId), eq(issues.code, code), eq(issues.status, "open")));
  return row ?? null;
}

export async function issueById(env: TestEnv, id: string) {
  const [row] = await env.handle.db.select().from(issues).where(eq(issues.id, id));
  return row!;
}

/** Події історії проблеми (за часом). */
export async function eventsOf(env: TestEnv, issueId: string) {
  return env.handle.db.select().from(issueEvents).where(eq(issueEvents.issueId, issueId)).orderBy(asc(issueEvents.createdAt), asc(issueEvents.id));
}

export async function integrationIssue(env: TestEnv, integration: string) {
  const [row] = await env.handle.db
    .select()
    .from(issues)
    .where(and(eq(issues.fingerprint, `monitor:INTEGRATION_ERROR:${integration}`), eq(issues.status, "open")));
  return row ?? null;
}

/** Порожні таблиці подій контролю (кожен тест — з чистого стану; налаштування й прив'язки лишаються). */
export async function clean(env: TestEnv): Promise<void> {
  const db = env.handle.db;
  await db.delete(issues);
  await db.delete(orders);
  await db.delete(jobs);
  await db.delete(messengerOutbox);
}
