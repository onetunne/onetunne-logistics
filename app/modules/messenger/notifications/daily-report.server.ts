/**
 * Етап 8 (S8-3A): щоденний фінансовий звіт (лише власник; docs/stage8-design.md §8.5, §10).
 *
 * Для кожної прив'язки власника з увімкненим «Щоденним фінансовим звітом»: момент звіту (час прив'язки за Києвом —
 * сьогодні, коли настав; до нього — пропущений учорашній, якщо прив'язка вже отримувала звіти; прив'язка, створена
 * пізніше за момент, звіту за нього не отримує — dueDailySlot). Звіт — за дату моменту («за сьогодні») або за попередню
 * («за вчора»); якщо last_daily_report_on < цієї дати —
 * звіт будується ТИМИ САМИМИ сервісами власника (getFinanceSettings → валюта звітності; buildLiveReport: requireFinance
 * усередині) від імені власника (resolveStoredActor), стає рядком черги `daily:<прив'язка>:<дата>` (ON CONFLICT DO NOTHING),
 * а last_daily_report_on = ця дата (в одній транзакції). Текст — formatFinanceReportText під час надсилання (мовою
 * прив'язки); надісланий пізніше ніж через 3 год після моменту звіту — з позначкою «із запізненням» (безкоштовний Render
 * «засинає», §10: звіт за пропущений вечір приходить після пробудження).
 * Фінансові дані — лише через сервіси власника (НІКОЛИ внутрішні модулі фінансів F8 і finance-reports/jobs.server).
 *
 * Поруч — щоденний КОРОТКИЙ звіт (daily_ops_report: замовлення, накладні, доставка, проблеми; лише кількості): той самий
 * час і день звіту прив'язки (dueDailySlot), лише коли monitoring.dailyReport (налаштування власника) і тип увімкнено;
 * рядок черги `daily_ops:<прив'язка>:<дата>` (ON CONFLICT DO NOTHING); дата останнього надісланого — з ключів черги
 * (окремого стовпця прив'язки немає: last_daily_report_on — фінансового звіту).
 */
import { and, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { runtimeErrorLogFields, type DbOrTx } from "~/db/client.server";
import { messengerLinks, messengerOutbox } from "~/db/schema";
import { logger } from "~/lib/logger.server";
import { getFinanceSettings } from "~/modules/finance/core/settings.server";
import { buildLiveReport } from "~/modules/finance-reports/snapshots.server";
import { buildDailyOpsReport } from "~/modules/monitoring/daily-ops.server";
import { getSetting } from "~/modules/settings/settings.server";
import type { ServiceContext } from "~/server/types";
import type { DailyReportDay } from "../constants";
import type { Recipient } from "./enqueue.server";
import type { DailyOpsReportPayload, DailyReportPayload } from "./payloads";
import { addDaysIso, kyivClock, kyivMoment } from "./time";
import { typeEnabledFor } from "./types";

export interface DailySlot {
  /** Момент звіту (дата моменту + час звіту за Києвом). */
  slotAt: Date;
  /** Дата моменту за Києвом. */
  slotDate: string;
  /** За яку дату звіт: дата моменту («сьогодні») або попередня («вчора»). */
  reportDate: string;
}

/**
 * Момент звіту, за який звіт може бути належним зараз:
 *  - сьогоднішній (дата за Києвом + час звіту), якщо він уже настав;
 *  - до нього — учорашній, але ЛИШЕ коли прив'язка вже отримувала звіти (lastDailyReportOn ≠ null): сервер «спав» у час
 *    звіту (Render Free) — пропущений звіт надходить після пробудження з позначкою «із запізненням»; щойно ввімкнений звіт
 *    не надсилає вчорашнього до свого першого часу;
 *  - прив'язка, створена пізніше за момент, звіту за нього не отримує (null).
 */
export function dueDailySlot(now: Date, time: string, day: DailyReportDay, linkedAt: Date, lastDailyReportOn: string | null = null): DailySlot | null {
  const today = kyivClock(now).date;
  const todayAt = kyivMoment(today, time);
  let slotDate: string;
  let slotAt: Date;
  if (now.getTime() >= todayAt.getTime()) {
    slotDate = today;
    slotAt = todayAt;
  } else if (lastDailyReportOn !== null) {
    slotDate = addDaysIso(today, -1);
    slotAt = kyivMoment(slotDate, time);
  } else {
    return null;
  }
  if (slotAt.getTime() < linkedAt.getTime()) return null;
  return { slotAt, slotDate, reportDate: day === "today" ? slotDate : addDaysIso(slotDate, -1) };
}

/** Чи надсилати звіт за дату (ще не надсилали за цю або пізнішу дату). */
export function dailyReportDue(lastDailyReportOn: string | null, reportDate: string): boolean {
  return lastDailyReportOn === null || lastDailyReportOn < reportDate;
}

export interface DailyReportsOptions {
  /** Контекст середовища (актор замінюється власником прив'язки). */
  ctx: ServiceContext;
  recipients: readonly Recipient[];
  now: Date;
}

/** Дані звіту за дату від імені власника: валюта звітності налаштувань фінансів + живий звіт дня. */
export async function buildDailyReportData(ctx: ServiceContext, date: string): Promise<{ currency: string; data: Record<string, unknown> }> {
  const { value: settings } = await getFinanceSettings(ctx);
  const report = await buildLiveReport(ctx, { kind: "day", period: { from: date, to: date }, currency: settings.reportingCurrency });
  return { currency: report.currency, data: report.data as unknown as Record<string, unknown> };
}

/** Ставить у чергу щоденні звіти, час яких настав. Повертає кількість нових рядків черги. */
export async function runDailyReports(opts: DailyReportsOptions): Promise<number> {
  const db = opts.ctx.db;
  const cache = new Map<string, { currency: string; data: Record<string, unknown> }>();
  let queued = 0;
  for (const r of opts.recipients) {
    if (!typeEnabledFor(r.prefs, r.actor, "daily_finance_report")) continue;
    const slot = dueDailySlot(opts.now, r.prefs.dailyReportTime, r.prefs.dailyReportDay, r.linkedAt, r.lastDailyReportOn);
    if (!slot || !dailyReportDue(r.lastDailyReportOn, slot.reportDate)) continue;
    try {
      // Дані однакові для всіх власників (ті самі сервіси й права) — один розрахунок на дату за прохід.
      let built = cache.get(slot.reportDate);
      if (!built) {
        built = await buildDailyReportData({ ...opts.ctx, actor: r.actor }, slot.reportDate);
        cache.set(slot.reportDate, built);
      }
      const payload: DailyReportPayload = {
        date: slot.reportDate,
        day: r.prefs.dailyReportDay,
        time: r.prefs.dailyReportTime,
        slotAt: slot.slotAt.toISOString(),
        currency: built.currency,
        data: built.data,
      };
      queued += await queueDailyReport(db, r, payload, opts.now);
    } catch (e) {
      // Наступний прохід (≈ 2 хв) спробує ще раз; у журналі — лише тип і код помилки.
      logger.warn("messenger.daily_report_failed", runtimeErrorLogFields(e));
    }
  }
  return queued + (await runDailyOpsReports(opts));
}

/** Дата останнього короткого звіту кожної прив'язки — з ключів черги daily_ops:<прив'язка>:<дата> (один запит). */
async function lastOpsReportDates(db: DbOrTx, linkIds: readonly string[]): Promise<Map<string, string>> {
  const rows = await db
    .select({ linkId: messengerOutbox.linkId, key: sql<string>`max(${messengerOutbox.dedupeKey})` })
    .from(messengerOutbox)
    .where(and(eq(messengerOutbox.kind, "daily_ops_report"), inArray(messengerOutbox.linkId, [...linkIds])))
    .groupBy(messengerOutbox.linkId);
  const out = new Map<string, string>();
  for (const r of rows) {
    const date = /:(\d{4}-\d{2}-\d{2})$/.exec(r.key ?? "")?.[1];
    if (r.linkId && date) out.set(r.linkId, date);
  }
  return out;
}

/** Щоденні короткі звіти, час яких настав (monitoring.dailyReport). Повертає кількість нових рядків черги. */
export async function runDailyOpsReports(opts: DailyReportsOptions): Promise<number> {
  const db = opts.ctx.db;
  const targets = opts.recipients.filter((r) => typeEnabledFor(r.prefs, r.actor, "daily_ops_report"));
  if (targets.length === 0) return 0;
  let queued = 0;
  try {
    if (!(await getSetting(db, "monitoring")).dailyReport) return 0;
    const last = await lastOpsReportDates(db, targets.map((r) => r.linkId));
    const cache = new Map<string, DailyOpsReportPayload>();
    for (const r of targets) {
      const lastOn = last.get(r.linkId) ?? null;
      const slot = dueDailySlot(opts.now, r.prefs.dailyReportTime, r.prefs.dailyReportDay, r.linkedAt, lastOn);
      if (!slot || !dailyReportDue(lastOn, slot.reportDate)) continue;
      let payload = cache.get(slot.reportDate);
      if (!payload) {
        payload = await buildDailyOpsReport(db, slot.reportDate, opts.now);
        cache.set(slot.reportDate, payload);
      }
      const rows = await db
        .insert(messengerOutbox)
        .values({
          channel: r.channel,
          linkId: r.linkId,
          kind: "daily_ops_report",
          dedupeKey: `daily_ops:${r.linkId}:${slot.reportDate}`,
          payload: payload as unknown as Record<string, unknown>,
          status: "pending",
          attempts: 0,
          nextAttemptAt: opts.now,
          createdAt: opts.now,
        })
        .onConflictDoNothing({ target: [messengerOutbox.linkId, messengerOutbox.dedupeKey] })
        .returning({ id: messengerOutbox.id });
      queued += rows.length;
    }
  } catch (e) {
    // Наступний прохід (≈ 2 хв) спробує ще раз; у журналі — лише тип і код помилки.
    logger.warn("messenger.daily_ops_report_failed", runtimeErrorLogFields(e));
  }
  return queued;
}

/** Рядок черги daily:<прив'язка>:<дата> і last_daily_report_on = дата (одна транзакція; повтор нічого не дублює). */
async function queueDailyReport(db: DbOrTx, r: Recipient, payload: DailyReportPayload, now: Date): Promise<number> {
  return transaction(db, async (tx) => {
    const rows = await tx
      .insert(messengerOutbox)
      .values({
        channel: r.channel,
        linkId: r.linkId,
        kind: "daily_finance_report",
        dedupeKey: `daily:${r.linkId}:${payload.date}`,
        payload: payload as unknown as Record<string, unknown>,
        status: "pending",
        attempts: 0,
        nextAttemptAt: now,
        createdAt: now,
      })
      .onConflictDoNothing({ target: [messengerOutbox.linkId, messengerOutbox.dedupeKey] })
      .returning({ id: messengerOutbox.id });
    // Без зміни version: це не налаштування користувача (CAS сторінки й бота не ламається).
    await tx
      .update(messengerLinks)
      .set({ lastDailyReportOn: payload.date })
      .where(
        and(
          eq(messengerLinks.id, r.linkId),
          or(isNull(messengerLinks.lastDailyReportOn), lt(messengerLinks.lastDailyReportOn, payload.date)),
        ),
      );
    return rows.length;
  });
}

function transaction<T>(db: DbOrTx, fn: (tx: DbOrTx) => Promise<T>): Promise<T> {
  return (db as { transaction: (cb: (tx: DbOrTx) => Promise<T>) => Promise<T> }).transaction(fn);
}
