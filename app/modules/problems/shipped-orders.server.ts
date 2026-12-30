/**
 * Проблеми перевірки даних (адреса, телефон, митні дані товарів тощо — джерело «validation», problemSource) потрібні лише
 * для накладної застосунку. Відправлене замовлення (SHIPPED_STATUSES: «Відправлено поза застосунком», передано перевізнику
 * тощо) більше не редагується й не перевіряється, тож такі помилки нічим не закрити: вони висіли б у «Проблемах» назавжди.
 * Тут вони закриваються системою з resolution «order_shipped» і подією історії (аудит стабільності, грудень 2026).
 *
 * - closeDataIssuesOfShippedOrder — у транзакції переходу (confirmShippedOutsideApp);
 * - closeDataIssuesOfShippedOrders — щоденне commands.purge: замовлення, які стали відправленими іншим шляхом, і ті, що
 *   застрягли до цього виправлення.
 */
import { and, eq, inArray, or } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { issues, orders } from "~/db/schema";
import { SHIPPED_STATUSES } from "~/domain/order-status";
import { SYSTEM_ACTOR, type Actor } from "~/domain/permissions";
import { ISSUE_CODES } from "~/modules/validation/types";
import { problemSource } from "./categories";
import { addIssueEvents } from "./history.server";

/** resolution закритої так проблеми (переклад — problems.resolution.order_shipped). */
export const ORDER_SHIPPED_RESOLUTION = "order_shipped";

/** Коди перевірки даних (джерело validation). */
export const DATA_CHECK_ISSUE_CODES: readonly string[] = ISSUE_CODES.filter((c) => problemSource(c) === "validation");

async function closeWhere(tx: DbOrTx, orderFilter: ReturnType<typeof eq> | ReturnType<typeof inArray>, actor: Actor, now: Date): Promise<number> {
  const closed = await tx
    .update(issues)
    .set({ status: "resolved", resolvedAt: now, resolvedBy: actor.id, resolution: ORDER_SHIPPED_RESOLUTION, updatedAt: now })
    .where(and(eq(issues.status, "open"), inArray(issues.code, [...DATA_CHECK_ISSUE_CODES]), orderFilter))
    .returning({ id: issues.id, orderId: issues.orderId, level: issues.level });
  await addIssueEvents(
    tx,
    closed.map((c) => ({ issueId: c.id, orderId: c.orderId, type: "auto_resolved" as const, actor, params: { reason: ORDER_SHIPPED_RESOLUTION, level: c.level }, at: now })),
  );
  return closed.length;
}

/** Закриває відкриті проблеми перевірки даних одного відправленого замовлення. Кількість закритих. */
export function closeDataIssuesOfShippedOrder(tx: DbOrTx, orderId: string, actor: Actor, now: Date): Promise<number> {
  return closeWhere(tx, eq(issues.orderId, orderId), actor, now);
}

/** Те саме для всіх замовлень у відправлених статусах і тих, де відправляти нічого (nothingToShip) — щоденне очищення. */
export function closeDataIssuesOfShippedOrders(db: DbOrTx, now: Date = new Date()): Promise<number> {
  const shipped = db.select({ id: orders.id }).from(orders).where(or(inArray(orders.status, [...SHIPPED_STATUSES]), eq(orders.fulfillmentStatus, "fulfillment_not_required")));
  return closeWhere(db, inArray(issues.orderId, shipped), SYSTEM_ACTOR, now);
}
