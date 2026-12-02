/**
 * Етап 8 (S8-3A): час бізнесу (Europe/Kyiv) для сповіщень — чисті функції: місцеві дата й час моменту, момент місцевого
 * часу дати (з урахуванням переходу на літній / зимовий час), тихі години (22:00–08:00) і доба події для ключа
 * ідемпотентності затримок.
 */
import { BUSINESS_TIME_ZONE } from "~/lib/format";
import { REPORT_TIME_RE } from "../constants";
import { QUIET_HOURS } from "./types";

const PARTS = new Intl.DateTimeFormat("en-US", {
  timeZone: BUSINESS_TIME_ZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

interface KyivParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function parts(instant: number): KyivParts {
  const p = PARTS.formatToParts(new Date(instant));
  const get = (type: Intl.DateTimeFormatPartTypes) => Number(p.find((x) => x.type === type)?.value ?? 0);
  // Деякі рушії повертають «24» для опівночі навіть з h23.
  const hour = get("hour") === 24 ? 0 : get("hour");
  return { year: get("year"), month: get("month"), day: get("day"), hour, minute: get("minute"), second: get("second") };
}

const pad = (n: number) => String(n).padStart(2, "0");

export interface KyivClock {
  /** Дата "YYYY-MM-DD" за Києвом. */
  date: string;
  /** Час "HH:MM" за Києвом. */
  time: string;
  hour: number;
  minute: number;
}

/** Місцеві (Київ) дата й час моменту. */
export function kyivClock(at: Date): KyivClock {
  const p = parts(at.getTime());
  return { date: `${p.year}-${pad(p.month)}-${pad(p.day)}`, time: `${pad(p.hour)}:${pad(p.minute)}`, hour: p.hour, minute: p.minute };
}

/** Дата "YYYY-MM-DD" ± n днів (календарна арифметика в UTC над опівночами). */
export function addDaysIso(date: string, n: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d) + n * 86_400_000).toISOString().slice(0, 10);
}

/** Зсув Києва (мс) у момент instant: місцевий час − UTC. */
function offsetAt(instant: number): number {
  const p = parts(instant);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/**
 * Момент місцевого часу "HH:MM" дати "YYYY-MM-DD" за Києвом (той самий спосіб, що businessDayStart у
 * warehouse/dates.ts; у дні переходу на літній / зимовий час неіснуючий чи подвійний час зсувається на годину).
 */
export function kyivMoment(date: string, time: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !REPORT_TIME_RE.test(time)) throw new RangeError("invalid Kyiv date or time");
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const [hh, mm] = time.split(":").map(Number) as [number, number];
  const naive = Date.UTC(y, m - 1, d, hh, mm);
  let ts = naive - offsetAt(naive);
  const corrected = naive - offsetAt(ts);
  if (corrected !== ts) ts = corrected;
  return new Date(ts);
}

/** Тихі години (22:00–08:00 за Києвом): сповіщення надсилаються без звуку (disable_notification). */
export function isQuietHours(at: Date): boolean {
  const { hour } = kyivClock(at);
  return hour >= QUIET_HOURS.from || hour < QUIET_HOURS.to;
}

/** Нормалізація введеного часу: «7:30», «07.30», «0730» → "07:30"; інакше null. */
export function parseReportTime(text: string): string | null {
  const v = text.trim();
  const m = /^(\d{1,2})[:.](\d{2})$/.exec(v) ?? /^(\d{2})(\d{2})$/.exec(v);
  if (!m) return null;
  const time = `${pad(Number(m[1]))}:${m[2]}`;
  return REPORT_TIME_RE.test(time) ? time : null;
}
