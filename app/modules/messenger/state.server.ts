/**
 * Етап 8 (S8-1A): стан покрокового введення (docs/stage8-design.md §7): «надішліть новий індекс», «кількість», «час
 * звіту». Зберігається в messenger_links.state + state_expires_at (строк MESSENGER_LIMITS.conversationStateTtlMs);
 * прострочений стан = його немає. /cancel очищає стан.
 *
 * Правила ядра (core.server.ts): команда або кнопка постійної клавіатури очищає стан; натискання кнопки ІНШОГО розділу
 * (інший простір імен, зокрема підтвердження "cf") — теж; текст без команди спершу отримує екран-власник стану
 * (Screen.onStateInput). Дані стану — лише id, номери, коди й уже введене користувачем значення (≤ 2000 символів).
 */
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { DbOrTx } from "~/db/client.server";
import { messengerLinks } from "~/db/schema";
import { MESSENGER_LIMITS } from "./constants";
import type { BotRequest, ConversationState } from "./types";

const stateSchema = z.object({
  ns: z.string().regex(/^[a-z]{1,4}$/),
  step: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
  data: z
    .record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/), z.union([z.string().max(2000), z.number(), z.boolean(), z.null()]))
    .refine((d) => Object.keys(d).length <= 20, "too many keys"),
});

/** Перевірка форми стану (збережений у базі / новий від екрана); недійсний → null. */
export function parseConversationState(value: unknown): ConversationState | null {
  const parsed = stateSchema.safeParse(value);
  return parsed.success ? (parsed.data as ConversationState) : null;
}

/** Стан із рядка прив'язки: немає / прострочений / недійсний → null. */
export function stateFromRow(row: { state: unknown; stateExpiresAt: Date | null }, now: Date): ConversationState | null {
  if (row.state === null || row.state === undefined || !row.stateExpiresAt) return null;
  if (row.stateExpiresAt.getTime() <= now.getTime()) return null;
  return parseConversationState(row.state);
}

export async function getConversationState(db: DbOrTx, linkId: string, now: Date): Promise<ConversationState | null> {
  const [row] = await db
    .select({ state: messengerLinks.state, stateExpiresAt: messengerLinks.stateExpiresAt })
    .from(messengerLinks)
    .where(and(eq(messengerLinks.id, linkId), eq(messengerLinks.status, "active")));
  return row ? stateFromRow(row, now) : null;
}

/** Зберігає стан (строк — now + conversationStateTtlMs). Недійсна форма — помилка програміста. Повертає строк. */
export async function setConversationState(db: DbOrTx, linkId: string, state: ConversationState, now: Date): Promise<Date> {
  const valid = parseConversationState(state);
  if (!valid) throw new Error("messenger: invalid conversation state");
  const expiresAt = new Date(now.getTime() + MESSENGER_LIMITS.conversationStateTtlMs);
  await db
    .update(messengerLinks)
    .set({ state: valid as unknown as Record<string, unknown>, stateExpiresAt: expiresAt, updatedAt: now })
    .where(and(eq(messengerLinks.id, linkId), eq(messengerLinks.status, "active")));
  return expiresAt;
}

/** Очищає стан. Повертає, чи був чинний (непрострочений) стан. */
export async function clearConversationState(db: DbOrTx, linkId: string, now: Date = new Date()): Promise<boolean> {
  // RETURNING віддає значення ПІСЛЯ оновлення — тому строк попереднього стану читається окремо.
  const [current] = await db
    .select({ expiresAt: messengerLinks.stateExpiresAt })
    .from(messengerLinks)
    .where(and(eq(messengerLinks.id, linkId), sql`${messengerLinks.state} is not null`));
  if (!current) return false;
  await db
    .update(messengerLinks)
    .set({ state: null, stateExpiresAt: null })
    .where(and(eq(messengerLinks.id, linkId), sql`${messengerLinks.state} is not null`));
  return current.expiresAt !== null && current.expiresAt.getTime() > now.getTime();
}

/** Для екранів: зберегти стан поточної прив'язки (і оновити req.link.state у межах запиту). */
export async function setStateFor(req: BotRequest, state: ConversationState): Promise<void> {
  await setConversationState(req.ctx.db, req.link.id, state, req.ctx.now());
  req.link.state = state;
}

/** Для екранів: очистити стан поточної прив'язки. */
export async function clearStateFor(req: BotRequest): Promise<boolean> {
  const had = await clearConversationState(req.ctx.db, req.link.id, req.ctx.now());
  req.link.state = null;
  return had;
}
