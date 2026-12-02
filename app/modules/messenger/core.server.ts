/**
 * Етап 8: ядро месенджер-бота — КОНТРАКТ S8-0 (реалізація — пакет S8-1A; docs/stage8-design.md §3, §5, §6).
 *
 * processInbound: дедуплікація оновлення → лише особистий чат → обмеження частоти → прив'язка → актор із ПОТОЧНИМИ
 * правами (resolveStoredActor) → політика власника → маршрут (команда / кнопка / стан / текст / голос) → BotReply →
 * доставка транспортом (deps.transport) → журнал. runConfirmedAction: виконання підтвердженої фонової дії
 * (завдання messenger.action; у демо — одразу). Сигнатури — контракт для транспорту Telegram (S8-1B) і симулятора.
 */
import type { ServiceContext } from "~/server/types";
import type { InboundEnvelope, InboundResult, MessengerTransport } from "./types";

export interface CoreDeps {
  /** Контекст середовища (база, перевізники, Shopify, час); актор замінюється на прив'язаного користувача. */
  ctx: ServiceContext;
  transport: MessengerTransport;
  /** OWNER_SHOPIFY_USER_IDS (робочий режим) — для resolveStoredActor. */
  ownerIds: ReadonlySet<string>;
}

export async function processInbound(_deps: CoreDeps, _env: InboundEnvelope): Promise<InboundResult> {
  throw new Error("messenger core: not implemented (S8-1A)");
}

export async function runConfirmedAction(_deps: CoreDeps, _confirmationId: string): Promise<void> {
  throw new Error("messenger core: not implemented (S8-1A)");
}
