/**
 * Етап 6, WP10: періоди звітів (docs/stage6-design.md §13.1) — ЧИСТІ функції над датами Києва "YYYY-MM-DD".
 * Види: «День», «Тиждень» (ISO, пн–нд), «Місяць», «Рік», «Свій період». Період виду обчислюється з будь-якої дати
 * всередині нього (якір); «Свій період» — від/до з обмеженням довільного періоду аналітики (≤ 5 років, денні рядки знімка —
 * лише ≤ 366 днів, решта — підсумок з обмеженням `daily_rows_omitted`).
 *
 * Знімки за розкладом (робочий режим, `finance.snapshot_scheduled` щогодини): завершені періоди «учора», «минулий
 * ISO-тиждень», «минулий місяць» стають «готовими» о 06:00 за Києвом наступного дня / понеділка / 1-го числа (кілька годин
 * на пізні webhook-и й завдання); день — з невеликим наздоганянням (до SCHEDULED_DAY_CATCHUP днів після простою).
 */
import { REPORT_KINDS, type ReportKind } from "~/domain/finance";
import {
  addDays,
  addMonths,
  isAllowedCustomRange,
  isoWeekOf,
  isoWeekStart,
  monthEnd,
  monthStart,
  parseIsoDate,
  rangeLength,
  yearEnd,
  yearStart,
  type DateRange,
} from "~/lib/periods";
import { businessDate, businessDayStart } from "~/modules/warehouse/dates";

export { REPORT_KINDS };
export type { ReportKind };

/** Види звітів, для яких робочий режим зберігає знімки за розкладом (§13.1). */
export const SCHEDULED_REPORT_KINDS = ["day", "week", "month"] as const satisfies readonly ReportKind[];
export type ScheduledReportKind = (typeof SCHEDULED_REPORT_KINDS)[number];

/** Година Києва, з якої завершений період вважається готовим до знімка за розкладом. */
export const SCHEDULED_READY_HOUR = 6;
/** Скільки завершених днів (від учора назад) перевіряє ланцюжок — наздоганяння після короткого простою сервера. */
export const SCHEDULED_DAY_CATCHUP = 3;
/** Найбільший «Свій період» звіту (як довільний період аналітики: ≤ 5 років). */
export const REPORT_MAX_YEARS = 5;

export function isReportKind(value: unknown): value is ReportKind {
  return typeof value === "string" && (REPORT_KINDS as readonly string[]).includes(value);
}

export function isScheduledReportKind(value: unknown): value is ScheduledReportKind {
  return typeof value === "string" && (SCHEDULED_REPORT_KINDS as readonly string[]).includes(value);
}

/** Період виду за якорем (будь-яка дата всередині періоду). custom → RangeError (див. customReportPeriod). */
export function reportPeriodOf(kind: Exclude<ReportKind, "custom">, anchor: string): DateRange {
  const d = parseIsoDate(anchor);
  if (!d) throw new RangeError(`invalid anchor ${anchor}`);
  switch (kind) {
    case "day":
      return { from: d, to: d };
    case "week": {
      const from = isoWeekStart(d);
      return { from, to: addDays(from, 6) };
    }
    case "month":
      return { from: monthStart(d), to: monthEnd(d) };
    case "year":
      return { from: yearStart(d), to: yearEnd(d) };
  }
}

/** «Свій період»: коректні дати, from ≤ to, не раніше ніж за REPORT_MAX_YEARS років до `to`. Інакше null. */
export function customReportPeriod(from: string | null | undefined, to: string | null | undefined): DateRange | null {
  const f = parseIsoDate(from);
  const t = parseIsoDate(to);
  if (!f || !t || f > t) return null;
  const range = { from: f, to: t };
  return isAllowedCustomRange(range, "month") ? range : null;
}

/** Період звіту (вид + період). custom без коректного від/до → null. */
export function reportPeriodFor(kind: ReportKind, input: { anchor?: string | null; from?: string | null; to?: string | null }): DateRange | null {
  if (kind === "custom") return customReportPeriod(input.from, input.to);
  const anchor = parseIsoDate(input.anchor ?? input.from ?? null);
  return anchor ? reportPeriodOf(kind, anchor) : null;
}

/** Чи є період рівно періодом виду (знімок day/week/month/year — завжди повний календарний період). */
export function isCanonicalPeriod(kind: ReportKind, range: DateRange): boolean {
  if (kind === "custom") return customReportPeriod(range.from, range.to) !== null;
  const p = reportPeriodOf(kind, range.from);
  return p.from === range.from && p.to === range.to;
}

/** Попередній / наступний період того самого виду (для навігації «‹ ›»); custom — зсув на його довжину. */
export function shiftReportPeriod(kind: ReportKind, range: DateRange, direction: -1 | 1): DateRange {
  switch (kind) {
    case "day":
      return reportPeriodOf("day", addDays(range.from, direction));
    case "week":
      return reportPeriodOf("week", addDays(range.from, 7 * direction));
    case "month":
      return reportPeriodOf("month", addMonths(monthStart(range.from), direction));
    case "year":
      return reportPeriodOf("year", `${Number(range.from.slice(0, 4)) + direction}-01-01`);
    case "custom": {
      const len = rangeLength(range);
      return direction < 0 ? { from: addDays(range.from, -len), to: addDays(range.from, -1) } : { from: addDays(range.to, 1), to: addDays(range.to, len) };
    }
  }
}

/** Ключ знімка для журналу / підписів: «day:2026-11-27», «week:2026-W48», «month:2026-11», «year:2026», «custom:from..to». */
export function reportPeriodKey(kind: ReportKind, range: DateRange): string {
  switch (kind) {
    case "day":
      return `day:${range.from}`;
    case "week": {
      const w = isoWeekOf(range.from);
      return `week:${w.year}-W${String(w.week).padStart(2, "0")}`;
    }
    case "month":
      return `month:${range.from.slice(0, 7)}`;
    case "year":
      return `year:${range.from.slice(0, 4)}`;
    case "custom":
      return `custom:${range.from}..${range.to}`;
  }
}

/** Момент, з якого завершений період готовий до знімка за розкладом: (кінець + 1 день) 06:00 за Києвом. */
export function scheduledReadyAt(range: DateRange): Date {
  const next = addDays(range.to, 1);
  return new Date(businessDayStart(next).getTime() + SCHEDULED_READY_HOUR * 3600_000);
}

export interface DuePeriod {
  kind: ScheduledReportKind;
  from: string;
  to: string;
}

/**
 * Завершені періоди, готові до знімка за розкладом станом на `now` (§13.1): останні SCHEDULED_DAY_CATCHUP днів (від
 * учора), минулий ISO-тиждень, минулий місяць — кожен лише після 06:00 Києва наступного дня. Порядок: дні (новіші
 * першими), тиждень, місяць. Чи є вже знімок — вирішує викликач.
 */
export function duePeriods(now: Date): DuePeriod[] {
  const today = businessDate(now);
  const out: DuePeriod[] = [];
  const push = (kind: ScheduledReportKind, range: DateRange) => {
    if (now.getTime() >= scheduledReadyAt(range).getTime()) out.push({ kind, ...range });
  };
  for (let i = 1; i <= SCHEDULED_DAY_CATCHUP; i++) push("day", reportPeriodOf("day", addDays(today, -i)));
  push("week", reportPeriodOf("week", addDays(isoWeekStart(today), -7)));
  push("month", reportPeriodOf("month", addMonths(monthStart(today), -1)));
  return out;
}
