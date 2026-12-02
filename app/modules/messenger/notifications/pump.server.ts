/**
 * Етап 8 (S8-3A): крок «насоса» демо для сповіщень (docs/stage8-design.md §11; pump.server.ts S8-1A): у демо немає
 * обробника черги, тож на запитах симулятора крок робить ОДИН прохід сповіщень (не частіше ніж раз на
 * PUMP_SCAN_MIN_INTERVAL_MS — швидкі повторні запити сторінки не читають таблиці щоразу) і ОДИН прохід відправника
 * (≤ MESSENGER_LIMITS.outboxBatch рядків; симулятор — без пауз темпу). Повертає кількість змінених рядків черги
 * (0 — роботи немає; насос повторює крок, доки є робота, у своїх межах). У робочому режимі — нічого (там завдання).
 * Справжні чати Telegram у демо (токен на демо-сервісі) — лише поки бот підключений (огляд E2; симулятор — завжди).
 */
import { createTelegramClient } from "~/integrations/telegram/client.server";
import { telegramBotToken } from "~/modules/telegram/setup.server";
import { TelegramTransport } from "~/modules/telegram/transport.server";
import type { PumpDeps } from "../registry";
import { isSimulatorAddress, SimulatorTransport } from "../simulator/transport.server";
import type { MessengerTransport } from "../types";
import { telegramChannelConnected } from "./enqueue.server";
import { runNotifyPass } from "./notify.server";
import { sendOutboxBatch } from "./sender.server";
import { lastScanAt } from "./sources.server";

export const NOTIFY_PUMP_STEP_NAME = "notify.pump";
/** Не частіше одного проходу джерел за цей час (сторінка симулятора може оновлюватися часто). */
export const PUMP_SCAN_MIN_INTERVAL_MS = 5_000;

/** Транспорт демо: «sim-…» — симулятор (транспорт насоса, якщо це він); інше — Telegram, лише з токеном. */
export function demoTransportFor(deps: PumpDeps): (address: string) => MessengerTransport | null {
  let simulator: MessengerTransport | null = null;
  let telegram: MessengerTransport | null | undefined;
  return (address) => {
    if (isSimulatorAddress(address)) {
      simulator ??= deps.transport instanceof SimulatorTransport ? deps.transport : new SimulatorTransport(deps.ctx.db, { now: deps.ctx.now });
      return simulator;
    }
    if (telegram === undefined) {
      const token = telegramBotToken();
      telegram = deps.transport instanceof TelegramTransport ? deps.transport : token ? new TelegramTransport(createTelegramClient(token)) : null;
    }
    return telegram;
  };
}

export async function notifyPumpStep(deps: PumpDeps): Promise<number> {
  if (deps.ctx.mode !== "demo") return 0;
  const db = deps.ctx.db;
  const now = deps.ctx.now();
  const last = await lastScanAt(db);
  let enqueued = 0;
  if (!last || now.getTime() - last.getTime() >= PUMP_SCAN_MIN_INTERVAL_MS) {
    enqueued = (await runNotifyPass({ ctx: deps.ctx, ownerIds: deps.ownerIds, now })).total;
  }
  let telegramConnected: Promise<boolean> | null = null;
  const sent = await sendOutboxBatch({
    db,
    mode: deps.ctx.mode,
    ownerIds: deps.ownerIds,
    now: deps.ctx.now,
    connected: (address) => isSimulatorAddress(address) || (telegramConnected ??= telegramChannelConnected(deps.ctx)),
    transportFor: demoTransportFor(deps),
  });
  return enqueued + sent.sent + sent.failed + sent.skipped;
}
