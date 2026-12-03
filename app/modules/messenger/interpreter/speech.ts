/**
 * Етап 8 (S8-2B): 🔌 ПІДГОТОВЛЕНО, НЕ ПІДКЛЮЧЕНО — розпізнавання мовлення для голосових команд (docs/stage8-design.md §9).
 *
 * Бот зараз відповідає на голосове повідомлення «голосові команди ще не підключені — напишіть текстом» (ядро,
 * bot.core.voice): файл голосового НЕ завантажується з Telegram і нікуди не надсилається. Майбутня реалізація
 * (локальна модель або платний сервіс — лише з окремого дозволу власника) перетворить голос на текст, а далі — той
 * самий розбір фраз (parseCommand) і ті самі права та підтвердження. Голос — персональні дані: зберігати аудіо не можна,
 * у журнал — лише тривалість і результат.
 */
import type { Locale } from "~/i18n/types";

/** Найдовше голосове повідомлення, яке майбутній розпізнавач прийматиме (секунд). */
export const SPEECH_MAX_SECONDS = 60;

export interface SpeechInput {
  /** Аудіо (Telegram voice — OGG/Opus). У базі й журналах не зберігається. */
  bytes: Uint8Array;
  mimeType: string;
  durationSec: number;
  /** Мова прив'язки — підказка розпізнавачу. */
  languageHint: Locale | null;
}

export type SpeechResult =
  | { ok: true; text: string; locale: Locale | null }
  | { ok: false; reason: "not_configured" | "too_long" | "unsupported" | "failed" };

/** Розпізнавач мовлення. */
export interface SpeechToText {
  readonly id: string;
  transcribe(input: SpeechInput): Promise<SpeechResult>;
}

/** Типовий (і єдиний зараз) розпізнавач: нічого не надсилає й завжди відповідає «не підключено». */
export class NullSpeechToText implements SpeechToText {
  readonly id = "none";

  async transcribe(input: SpeechInput): Promise<SpeechResult> {
    if (input.durationSec > SPEECH_MAX_SECONDS) return { ok: false, reason: "too_long" };
    return { ok: false, reason: "not_configured" };
  }
}
