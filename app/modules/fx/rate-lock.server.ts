/**
 * Етап 6, WP1: блокування «курс валюти на дату» (docs/stage6-design.md §20.3; клас FIOP, ключ `fx-rate:<CUR>:<дата>`).
 * Його беруть ДО читання курсів і ДО блокування місяця (FIPE):
 * - ручний курс (saveManualRate / voidManualRate) — одне блокування своєї валюти й дати;
 * - обмін валюти (createFxConversion) — блокування кожної валюти обміну, крім гривні, у порядку кодів.
 * Тож паралельні обмін і зміна курсу тієї самої дати впорядковані: або обмін читає вже збережений новий курс, або зміна
 * курсу чекає, поки обмін збережеться, і перераховує його (repriceConversions) / бачить його в conversionsNeedingRate.
 *
 * S5 (R1-00): ручний курс на дату МИНУЛОГО місяця (він може бути закритим) бере ще й блокування валюти
 * `fx-rate-closed:<CUR>` (той самий клас FIOP, ПІСЛЯ блокування дати й ДО FIPE). У закритому місяці курс можна лише
 * ДОДАТИ на дату, де курсу немає зовсім (ні на дату, ні запасного); дві такі дії однієї валюти на близькі дати інакше
 * могли б перевірити «курсу немає» паралельно, і друга змінила б запасний курс, який щойно дала перша.
 */
import type { Tx } from "~/db/client.server";
import { FX_QUOTE_CURRENCY } from "~/domain/finance";
import { lockFinanceOperation } from "~/modules/finance/core/locks.server";

export const rateLockKey = (currency: string, date: string): string => `fx-rate:${currency}:${date}`;

/** Блокування курсів валют на дату (без гривні; без повторів; у порядку кодів — без взаємоблокувань). */
export async function lockRateDates(tx: Tx, currencies: readonly string[], date: string): Promise<void> {
  for (const c of [...new Set(currencies)].filter((x) => x !== FX_QUOTE_CURRENCY).sort()) {
    await lockFinanceOperation(tx, rateLockKey(c, date));
  }
}

export const closedMonthRateLockKey = (currency: string): string => `fx-rate-closed:${currency}`;

/** Блокування додавання ручних курсів валюти на дати минулих (можливо, закритих) місяців (FIOP; після lockRateDates). */
export async function lockClosedMonthRates(tx: Tx, currency: string): Promise<void> {
  if (currency === FX_QUOTE_CURRENCY) return;
  await lockFinanceOperation(tx, closedMonthRateLockKey(currency));
}
