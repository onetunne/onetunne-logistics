/**
 * Етап 8, фінальний огляд — B3: повідомлення розділу «💰 Фінанси» бота не пересилаються й не зберігаються клієнтом
 * Telegram (protect_content, T70). Захист ставиться лише під час НАДСИЛАННЯ — у редагування (editMessageText) його не
 * передати: тому вхід у розділ із команди (/finance), кнопки постійної клавіатури чи текстової фрази («Скільки ми заробили
 * сьогодні?») дає НОВЕ повідомлення з protect, а подальші натискання кнопок редагують це саме повідомлення. Що Telegram
 * лишає захист повідомлення після редагування — у документації прямо не сказано (НЕ перевірено на справжньому Telegram).
 * Сповіщення з сумами (повернення коштів, щоденний фінансовий звіт) — notifications/sender.server.ts (withAmounts).
 */
import { respond } from "../render";
import type { BotReply, BotRequest, JournalNote, OutButton } from "../types";

/** Нові повідомлення відповіді — з protect (редагування, відповіді на кнопку й документи — як є). */
export function protectNewMessages(reply: BotReply): BotReply {
  return { ...reply, actions: reply.actions.map((a) => (a.kind === "message" ? { ...a, protect: true } : a)) };
}

/** respond (render.ts) фінансових екранів: натискання — редагування того самого повідомлення; інакше — нове, з protect. */
export function financeRespond(
  req: Pick<BotRequest, "event" | "messageId" | "caps">,
  html: string,
  buttons: OutButton[][] | undefined,
  journal: JournalNote,
): BotReply {
  return protectNewMessages(respond(req, html, buttons, journal));
}
