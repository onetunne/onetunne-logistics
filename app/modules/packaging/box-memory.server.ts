/**
 * Збереження пам'яті коробок (box-memory.ts): службовий стан «state.box_memory» — без міграції бази. Запис — лише коли людина
 * обрала коробку для складу, якого не покриває правило власника; остання обрана коробка перемагає. Магазин у стані не
 * потрібен: id товарів унікальні для бази, після переходу на інший магазин старі записи просто не збігаються.
 */
import { sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "~/db/client.server";
import { requirePermission } from "~/domain/permissions";
import { writeAudit } from "~/modules/audit/audit.server";
import { effectiveLineQuantity } from "~/modules/inventory/quantities";
import { readAppState, writeAppState, type AppStateSlot } from "~/modules/settings/app-state.server";
import type { ServiceContext } from "~/server/types";
import { compositionKey, type BoxMemory } from "./box-memory";
import type { LineItems } from "./parcel.server";

const SLOT: AppStateSlot = { key: "state.box_memory", format: 1, shop: null };
/** Найстаріші записи понад межу забуваються. */
export const BOX_MEMORY_MAX_ENTRIES = 300;

export interface BoxMemoryEntry {
  key: string;
  boxId: string;
  /** Склад для людини: «1× WHEELIE BAR + 1× Steering Damper». */
  goods: string;
  orderNumber: string;
  at: string;
}

export async function listBoxMemory(db: DbOrTx): Promise<BoxMemoryEntry[]> {
  return (await readAppState<BoxMemoryEntry[]>(db, SLOT))?.data ?? [];
}

export async function loadBoxMemory(db: DbOrTx): Promise<BoxMemory> {
  return new Map((await listBoxMemory(db)).map((e) => [e.key, e.boxId]));
}

/** Читання й запис під одним блокуванням: дві людини одночасно не гублять вибір одна одної. */
async function change(tx: Tx, ctx: ServiceContext, next: (entries: BoxMemoryEntry[]) => BoxMemoryEntry[]): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${SLOT.key}))`);
  await writeAppState(tx, SLOT, next(await listBoxMemory(tx)).slice(0, BOX_MEMORY_MAX_ENTRIES), { now: ctx.now(), actorId: ctx.actor.id });
}

/** Запам'ятати коробку для складу замовлення; false — склад не впізнати. */
export async function rememberBox(tx: Tx, ctx: ServiceContext, order: { id: string; orderNumber: string }, items: LineItems, box: { id: string; code: string }): Promise<boolean> {
  const key = compositionKey(items);
  if (!key) return false;
  const units = new Map<string, number>();
  for (const i of items) {
    const n = effectiveLineQuantity(i);
    if (n > 0) units.set(i.variant!.productTitle, (units.get(i.variant!.productTitle) ?? 0) + n);
  }
  const goods = [...units].map(([title, n]) => `${n}× ${title}`).join(" + ");
  await change(tx, ctx, (all) => [{ key, boxId: box.id, goods, orderNumber: order.orderNumber, at: ctx.now().toISOString() }, ...all.filter((e) => e.key !== key)]);
  await writeAudit(tx, ctx.actor, "packaging.box_remembered", { type: "order", id: order.id }, { box: box.code });
  return true;
}

/** Людина прибрала коробку із замовлення, у якому її й запам'ятали, — вибір був помилковим: пам'ять його не зберігає. */
export async function withdrawBox(tx: Tx, ctx: ServiceContext, order: { id: string; orderNumber: string }, items: LineItems): Promise<void> {
  const key = compositionKey(items);
  const mine = (e: BoxMemoryEntry) => e.key === key && e.orderNumber === order.orderNumber;
  if (!key || !(await listBoxMemory(tx)).some(mine)) return;
  await change(tx, ctx, (all) => all.filter((e) => !mine(e)));
  await writeAudit(tx, ctx.actor, "packaging.box_forgotten", { type: "order", id: order.id }, {});
}

/** Забути коробку («Налаштування → Упаковка»): далі для цього складу знову обирає людина. */
export async function forgetBox(ctx: ServiceContext, key: string): Promise<boolean> {
  requirePermission(ctx.actor, "settings.manage");
  return ctx.db.transaction(async (tx) => {
    let found = false;
    await change(tx, ctx, (all) => {
      found = all.some((e) => e.key === key);
      return all.filter((e) => e.key !== key);
    });
    if (found) await writeAudit(tx, ctx.actor, "packaging.box_forgotten", { type: "settings", id: SLOT.key }, {});
    return found;
  });
}
