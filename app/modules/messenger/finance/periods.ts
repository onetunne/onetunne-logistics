/**
 * Етап 8 (S8-2B): періоди фінансових екранів бота (docs/stage8-design.md §8.5) — ЧИСТИЙ модуль (дати Києва
 * "YYYY-MM-DD"; «сьогодні» передає викликач — businessDate(ctx.now())).
 *
 * Ключ періоду — аргумент кнопки (f:sum:<ключ>) і результат розбору фраз (interpreter). Семантика — та сама, що в
 * шаблонів сторінок фінансів (lib/periods resolvePreset):
 *   today / yesterday — день; week — з понеділка цього тижня (ISO) до сьогодні; lastWeek — минулий ISO-тиждень;
 *   month — з 1-го числа до сьогодні («thisMonth»); lastMonth — минулий календарний місяць; year — з 1 січня до сьогодні
 *   («thisYear»); lastYear — минулий рік; d7 / d30 — останні 7 / 30 днів до сьогодні («last7» / «last30»).
 * Звіт (buildLiveReport) приймає лише «повний період виду» — тож неповні періоди (тиждень / місяць / рік до сьогодні,
 * 7 / 30 днів) ідуть як вид «custom» з тими самими датами; повні — як day / week / month / year.
 */
import type { ReportKind } from "~/domain/finance";
import { addDays, addMonths, isoWeekStart, monthEnd, monthStart, yearEnd, yearStart, type DateRange } from "~/lib/periods";

export const BOT_FINANCE_PERIODS = ["today", "yesterday", "week", "lastWeek", "month", "lastMonth", "year", "lastYear", "d7", "d30"] as const;
export type BotFinancePeriod = (typeof BOT_FINANCE_PERIODS)[number];

export function isBotFinancePeriod(value: unknown): value is BotFinancePeriod {
  return typeof value === "string" && (BOT_FINANCE_PERIODS as readonly string[]).includes(value);
}

/** Період звіту: вид (для buildLiveReport — повний період виду або custom) і дати. */
export function botReportPeriod(period: BotFinancePeriod, today: string): { kind: ReportKind; range: DateRange } {
  switch (period) {
    case "today":
      return { kind: "day", range: { from: today, to: today } };
    case "yesterday": {
      const y = addDays(today, -1);
      return { kind: "day", range: { from: y, to: y } };
    }
    case "week":
      return { kind: "custom", range: { from: isoWeekStart(today), to: today } };
    case "lastWeek": {
      const from = addDays(isoWeekStart(today), -7);
      return { kind: "week", range: { from, to: addDays(from, 6) } };
    }
    case "month":
      return { kind: "custom", range: { from: monthStart(today), to: today } };
    case "lastMonth": {
      const from = addMonths(monthStart(today), -1);
      return { kind: "month", range: { from, to: monthEnd(from) } };
    }
    case "year":
      return { kind: "custom", range: { from: yearStart(today), to: today } };
    case "lastYear": {
      const from = `${Number(today.slice(0, 4)) - 1}-01-01`;
      return { kind: "year", range: { from, to: yearEnd(from) } };
    }
    case "d7":
      return { kind: "custom", range: { from: addDays(today, -6), to: today } };
    case "d30":
      return { kind: "custom", range: { from: addDays(today, -29), to: today } };
  }
}

/** Період для фінансових команд (runFinanceCommand: шаблон або {from, to} ≤ 366 днів) — ті самі дати, що в звіті. */
export function botCommandPeriod(period: BotFinancePeriod, today: string): DateRange {
  return botReportPeriod(period, today).range;
}

/** Кнопки перемикання періоду на екранах «Сьогодні / … / Рік» (порядок показу). */
export const SUMMARY_PERIOD_BUTTONS: readonly BotFinancePeriod[] = ["today", "yesterday", "week", "month", "lastMonth", "year"];
/** Кнопки періоду для топу товарів і доставки. */
export const RANGE_PERIOD_BUTTONS: readonly BotFinancePeriod[] = ["week", "month", "lastMonth", "d30", "year"];
