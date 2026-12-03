/**
 * Етап 8 (S8-1A): демо-симулятор чату (docs/stage8-design.md §11): вхідна подія → рядок «in» у messenger_sim_messages →
 * ТОЙ САМИЙ конвеєр ядра (processInbound) з транспортом SimulatorTransport. Лише режим demo і адреси "sim-…".
 * Код прив'язки у вхідному рядку не зберігається («/start •••»): у базі коду — лише SHA-256.
 */
import { and, asc, eq, gt } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { messengerSimMessages } from "~/db/schema";
import { processInbound, type CoreDeps } from "../core.server";
import type { InboundEvent, InboundResult, InboundSender } from "../types";
import { appendSimMessage, isSimulatorAddress } from "./transport.server";

const MASKED = "•••";

/** Що показати в чаті симулятора для вхідної події (без кодів прив'язки). */
function inboundPayload(event: InboundEvent): Record<string, unknown> {
  switch (event.kind) {
    case "start":
      return { kind: "start", text: event.payload ? `/start ${MASKED}` : "/start" };
    case "command":
      return { kind: "command", text: event.command === "link" && event.args.trim() ? `/link ${MASKED}` : `/${event.command}${event.args ? ` ${event.args}` : ""}` };
    case "text":
      return { kind: "text", text: event.text };
    case "callback":
      return { kind: "callback", data: event.data, messageId: event.messageId };
    case "voice":
      return { kind: "voice", durationSec: event.durationSec };
    default:
      return { kind: "unsupported" };
  }
}

/**
 * Подія вигаданого чату "sim-…" → ядро (update_id немає → без дедуплікації; тип чату — особистий). deps.transport —
 * SimulatorTransport. Лише демо.
 */
export async function simulateInbound(deps: CoreDeps, address: string, sender: InboundSender, event: InboundEvent): Promise<InboundResult> {
  if (deps.ctx.mode !== "demo") throw new Error("messenger simulator: demo only");
  if (!isSimulatorAddress(address)) throw new Error("messenger simulator: not a simulator address");
  const now = deps.ctx.now();
  await appendSimMessage(deps.ctx.db, address, "in", inboundPayload(event), now);
  return processInbound(deps, {
    channel: deps.transport.channel,
    updateId: null,
    address,
    chatType: "private",
    sender,
    event,
    receivedAt: now,
  });
}

export type SimMessage = typeof messengerSimMessages.$inferSelect;

/** Повідомлення чату за порядком (після afterId — для дочитування; редагування змінюють наявні рядки — editedAt). */
export async function listSimMessages(db: DbOrTx, address: string, opts: { afterId?: number; limit?: number } = {}): Promise<SimMessage[]> {
  if (!isSimulatorAddress(address)) return [];
  const limit = Math.max(1, Math.min(opts.limit ?? 500, 2000));
  return db
    .select()
    .from(messengerSimMessages)
    .where(and(eq(messengerSimMessages.address, address), opts.afterId !== undefined ? gt(messengerSimMessages.id, opts.afterId) : undefined))
    .orderBy(asc(messengerSimMessages.id))
    .limit(limit);
}

/** Очищає чат симулятора (прив'язка лишається). Повертає кількість видалених повідомлень. */
export async function resetSimChat(db: DbOrTx, address: string): Promise<number> {
  if (!isSimulatorAddress(address)) return 0;
  const rows = await db.delete(messengerSimMessages).where(eq(messengerSimMessages.address, address)).returning({ id: messengerSimMessages.id });
  return rows.length;
}
