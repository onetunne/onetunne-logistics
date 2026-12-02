/**
 * Етап 8 (S8-1A): помилки екранів і дій бота → текст користувачу + результат журналу (docs/stage8-design.md §3, §5.5).
 *
 * ForbiddenError → «немає прав» (forbidden); NotFoundError → «не знайдено» (not_found); DomainError → переклад коду з
 * localizeParams (refused; невідомий код — загальна відмова); ZodError → «некоректні дані» (invalid); будь-що інше →
 * загальна помилка (error) + logger.error лише з типом і кодом помилки (без тексту повідомлення, адреси чату, SQL).
 */
import { ZodError } from "zod";
import { ForbiddenError } from "~/domain/permissions";
import { hasKey, type TFunction } from "~/i18n";
import { localizeParams } from "~/i18n/localize";
import type { Locale } from "~/i18n/types";
import { runtimeErrorLogFields } from "~/db/client.server";
import { DomainError, NotFoundError } from "~/lib/errors";
import { logger } from "~/lib/logger.server";
import type { MessengerOutcome } from "./constants";

/** Той самий шаблон, що CHECK result_code (messenger_confirmations, outbox). */
export const RESULT_CODE_RE = /^[a-z][A-Za-z0-9_.]{0,79}$/;

/**
 * Ядро не змогло записати вхідне оновлення в журнал (збій бази ДО рядка messenger_journal — D9 фінального огляду):
 * оновлення не оброблено й нічого не надіслано. Вебхук Telegram відповідає 503 — Telegram повторить доставку, а повтор
 * після запису відсіче дедуплікація update_id. Після рядка журналу ядро цієї помилки не кидає (вебхук — завжди 200).
 * Причина (cause) — лише для журналу логера (тип / код, без тексту).
 */
export class InboundNotRecordedError extends Error {
  constructor(cause: unknown) {
    super("messenger: the inbound update was not recorded");
    this.name = "InboundNotRecordedError";
    this.cause = cause;
  }
}

export interface ErrorDescription {
  /** Звичайний текст (екранує той, хто вставляє в HTML). */
  text: string;
  outcome: MessengerOutcome;
  /** Код для журналу / result_code підтвердження. */
  code: string;
}

export function describeError(e: unknown, t: TFunction, locale: Locale, where = "messenger.error"): ErrorDescription {
  if (e instanceof ForbiddenError) {
    // Фінанси (requireFinance: finance.view / finance.manage) — «лише власнику» (docs/stage8-design.md §8.5).
    const ownerOnly = e.permission === "finance.view" || e.permission === "finance.manage";
    return { text: t(ownerOnly ? "bot.core.ownerOnly" : "bot.core.forbidden"), outcome: "forbidden", code: ownerOnly ? "owner_only" : "forbidden" };
  }
  if (e instanceof NotFoundError) return { text: t("bot.core.notFound"), outcome: "not_found", code: "not_found" };
  if (e instanceof DomainError) {
    const text = hasKey(e.code) ? t(e.code, localizeParams(e.params, t, locale)) : t("bot.core.refused");
    return { text, outcome: "refused", code: RESULT_CODE_RE.test(e.code) ? e.code : "refused" };
  }
  if (e instanceof ZodError) return { text: t("bot.core.invalidInput"), outcome: "invalid", code: "invalid_input" };
  logger.error(where, runtimeErrorLogFields(e));
  return { text: t("bot.core.error"), outcome: "error", code: "error" };
}
