/**
 * Етап 8 (S8-2B): спільний стенд тестів складу, фінансів і розбору фраз — СПРАВЖНЄ ядро бота (processInbound) у режимі
 * демо з вигаданими чатами, прив'язаними справжнім потоком коду (tests/stage8/core/helpers.ts linkChat). Годинник
 * керований: кожне оновлення — +2,5 с (ліміт частоти ядра — 30 оновлень на хвилину з чату). Справжній Telegram не
 * викликається (транспорт — запис у пам'ять або симулятор у базі).
 */
import { and, desc, eq } from "drizzle-orm";
import { expect } from "vitest";
import { messengerConfirmations } from "~/db/schema";
import { processInbound, type CoreDeps } from "~/modules/messenger/core.server";
import type { InboundEvent, InboundResult, MessengerTransport, OutAction, OutButton } from "~/modules/messenger/types";
import type { TestEnv } from "../../helpers";
import { DEMO_OWNER, DEMO_STAFF, RecordingTransport, clock, envelope, ev, joined, linkChat, makeDeps } from "../core/helpers";

export { DEMO_OWNER, DEMO_STAFF, ev, joined };

export interface BotHarness {
  env: TestEnv;
  deps: CoreDeps;
  time: ReturnType<typeof clock>;
  ownerChat: string;
  staffChat: string;
  /** Оновлення від чату через ядро (час +2,5 с). */
  send(chat: string, event: InboundEvent): Promise<InboundResult>;
}

let chatSeq = 0;

/** Стенд: демо-база, ядро, прив'язані власник і працівник (демо-актори). */
export async function createBotHarness(env: TestEnv, opts: { transport?: MessengerTransport; chatPrefix?: string } = {}): Promise<BotHarness> {
  const time = clock();
  const deps = makeDeps(env, { mode: "demo", transport: opts.transport ?? new RecordingTransport(), now: time.now });
  const prefix = opts.chatPrefix ?? "7003";
  const ownerChat = opts.chatPrefix?.startsWith("sim-") ? `${prefix}owner-${++chatSeq}` : `${prefix}${String(++chatSeq).padStart(5, "0")}1`;
  const staffChat = opts.chatPrefix?.startsWith("sim-") ? `${prefix}staff-${chatSeq}` : `${prefix}${String(chatSeq).padStart(5, "0")}2`;
  await linkChat(deps, DEMO_OWNER, ownerChat);
  await linkChat(deps, DEMO_STAFF, staffChat);
  return {
    env,
    deps,
    time,
    ownerChat,
    staffChat,
    send: async (chat, event) => {
      time.advance(2_500);
      return processInbound(deps, envelope(chat, event, { at: time.now() }));
    },
  };
}

/** Кнопки першого повідомлення / редагування з кнопками. */
export function buttons(actions: readonly OutAction[]): OutButton[] {
  for (const a of actions) if ((a.kind === "message" || a.kind === "edit") && a.buttons && a.buttons.length > 0) return a.buttons.flat();
  return [];
}

/** Дані кнопки з текстом, що містить фрагмент. */
export function press(actions: readonly OutAction[], fragment: string | RegExp): string {
  const b = buttons(actions).find((x) => x.callback && (typeof fragment === "string" ? x.text.includes(fragment) : fragment.test(x.text)));
  expect(b?.callback, `button «${String(fragment)}» in ${JSON.stringify(buttons(actions).map((x) => x.text))}`).toBeTruthy();
  return b!.callback!;
}

/** id підтвердження з кнопки «Підтвердити». */
export function confirmationIdOf(actions: readonly OutAction[]): string {
  const data = press(actions, "Підтвердити");
  return data.split(":")[2]!;
}

export async function confirmationRowOf(env: TestEnv, id: string) {
  const [row] = await env.handle.db.select().from(messengerConfirmations).where(eq(messengerConfirmations.id, id));
  return row!;
}

/** Останнє підтвердження чату (за назвою дії). */
export async function lastConfirmation(env: TestEnv, action: string) {
  const [row] = await env.handle.db
    .select()
    .from(messengerConfirmations)
    .where(and(eq(messengerConfirmations.action, action)))
    .orderBy(desc(messengerConfirmations.createdAt))
    .limit(1);
  return row ?? null;
}

/** Повідомлення з постійною клавіатурою — підписи розділів. */
export function keyboard(actions: readonly OutAction[]): string[] {
  const m = actions.find((a) => a.kind === "message" && a.replyKeyboard && a.replyKeyboard !== "remove");
  return m && m.kind === "message" && m.replyKeyboard && m.replyKeyboard !== "remove" ? m.replyKeyboard.rows.flat() : [];
}

/** HTML → звичайний текст (для порівняння з текстами сервісів). */
export function plain(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}
