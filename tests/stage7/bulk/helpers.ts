/**
 * Етап 7 (S7-3): спільні допоміжні функції тестів масових операцій. Дані вигадані (демо-замовлення й вставлені тут
 * замовлення без імен/адрес покупців). PGlite за замовчуванням; справжній PostgreSQL — з TEST_DATABASE_URL.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { bulkOperationItems, bulkOperations, orders, shipments, staffMembers } from "~/db/schema";
import { makeActor, type Actor } from "~/domain/permissions";
import type { CarrierAdapter, CarrierRegistry } from "~/integrations/carriers/types";
import { validateOrderById } from "~/modules/orders/workflow.server";
import type { ServiceContext } from "~/server/types";
import { createTestEnv, type TestEnv } from "../../helpers";

export const DEMO_OWNER = makeActor({ id: "demo-owner", displayName: "Demo Owner", role: "owner" });
export const DEMO_STAFF = makeActor({ id: "demo-staff", displayName: "Demo Staff", role: "staff" });

/** Робочий режим із вигаданими користувачами Shopify: власник — за OWNER_IDS, працівник — рядок staff_members. */
export const OWNER_SUB = "9000000001";
export const STAFF_SUB = "9000000002";
export const OWNER_IDS: ReadonlySet<string> = new Set([OWNER_SUB]);
export const SHOP_OWNER = makeActor({ id: `shopify:${OWNER_SUB}`, displayName: "Owner", role: "owner" });
export const SHOP_STAFF = makeActor({ id: `shopify:${STAFF_SUB}`, displayName: "Staff", role: "staff" });

export async function openBulkEnv(): Promise<TestEnv> {
  return createTestEnv();
}

/** Контекст робочого режиму (тестовий перевізник лишається — лише для тестів; у справжньому робочому режимі його немає). */
export function productionCtx(env: TestEnv, actor: Actor, overrides: Partial<ServiceContext> = {}): ServiceContext {
  return { ...env.ctx(actor), mode: "production", ...overrides };
}

/** Перевірені (awaiting_review) демо-замовлення: перевірка даних усіх оплачених; повертає id готових до накладної. */
export async function validatePaidOrders(env: TestEnv, actor: Actor = DEMO_OWNER): Promise<string[]> {
  const rows = await env.handle.db.select({ id: orders.id }).from(orders).where(eq(orders.status, "paid"));
  for (const r of rows) await validateOrderById(env.ctx(actor), r.id, "manual");
  const ready = await env.handle.db.select({ id: orders.id }).from(orders).where(eq(orders.status, "awaiting_review"));
  return ready.map((r) => r.id);
}

/** Реєструє вигаданого працівника Shopify (активний, типові права). */
export async function addStaffMember(env: TestEnv, sub: string = STAFF_SUB): Promise<void> {
  await env.handle.db.insert(staffMembers).values({ shopifyUserId: sub, displayName: `Test staff ${sub}`, role: "staff" }).onConflictDoNothing();
}

/** Вставляє n вигаданих оплачених замовлень (без даних покупця) — для межі 500. */
export async function insertPaidOrders(env: TestEnv, n: number, prefix = "#T"): Promise<void> {
  const base = Date.UTC(2026, 10, 1);
  for (let i = 0; i < n; i += 200) {
    await env.handle.db.insert(orders).values(
      Array.from({ length: Math.min(200, n - i) }, (_, j) => ({
        source: "demo" as const,
        orderNumber: `${prefix}${String(i + j + 1).padStart(4, "0")}`,
        status: "paid" as const,
        currency: "EUR",
        subtotal: "10.00",
        total: "10.00",
        shipCountryCode: "DE",
        placedAt: new Date(base + (i + j) * 60_000),
      })),
    );
  }
}

export async function activeShipmentCount(env: TestEnv, orderIds?: readonly string[]): Promise<Map<string, number>> {
  const rows = await env.handle.db
    .select({ orderId: shipments.orderId, n: sql<number>`count(*)::int` })
    .from(shipments)
    .where(and(inArray(shipments.status, ["creating", "created", "unknown"]), orderIds ? inArray(shipments.orderId, [...orderIds]) : undefined))
    .groupBy(shipments.orderId);
  return new Map(rows.map((r) => [r.orderId, Number(r.n)]));
}

export async function itemRows(env: TestEnv, operationId: string) {
  return env.handle.db.select().from(bulkOperationItems).where(eq(bulkOperationItems.operationId, operationId)).orderBy(bulkOperationItems.seq);
}

export async function operationRow(env: TestEnv, operationId: string) {
  const [row] = await env.handle.db.select().from(bulkOperations).where(eq(bulkOperations.id, operationId));
  return row!;
}

/** Реєстр перевізників, де перевізник за замовчуванням не вміє створювати накладні (як Nova Post без дозволу власника). */
export function notConfiguredCarriers(base: CarrierRegistry): CarrierRegistry {
  const def = base.getDefault()!;
  const wrapped: CarrierAdapter = Object.assign(Object.create(Object.getPrototypeOf(def) as object) as CarrierAdapter, def, {
    capabilities: { ...def.capabilities, createShipment: false },
  });
  return { get: (code) => (code === def.code ? wrapped : base.get(code)), list: () => [wrapped], getDefault: () => wrapped };
}

/** Реєстр, у якому перевізник за замовчуванням перед створенням викликає hook (напр. скасування посеред обробки). */
export function hookedCarriers(base: CarrierRegistry, hook: (callIndex: number) => Promise<void>): CarrierRegistry {
  const def = base.getDefault()!;
  let calls = 0;
  const wrapped = new Proxy(def, {
    get(target, prop, receiver) {
      if (prop === "createShipment") {
        return async (...args: Parameters<CarrierAdapter["createShipment"]>) => {
          await hook(calls++);
          return target.createShipment(...args);
        };
      }
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { get: (code) => (code === def.code ? wrapped : base.get(code)), list: () => [wrapped], getDefault: () => wrapped };
}

export const FAR_DEADLINE = () => Date.now() + 120_000;
