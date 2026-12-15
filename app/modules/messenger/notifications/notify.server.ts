/**
 * Етап 8 (S8-3A): один прохід сповіщень (завдання messenger.notify кожні 2 хв; у демо — крок «насоса» симулятора):
 * одержувачі → кожне джерело (курсор + перекриття) → черга → результати масових операцій, підтверджених у боті →
 * щоденні звіти власника. Без одержувачів (бот вимкнено, немає прив'язок, немає транспорту, бот ВІДКЛЮЧЕНО на сторінці
 * «Telegram» — огляд E2) курсори лише переводяться на «зараз» — пізніше ввімкнений / підключений бот не надішле історію.
 * Збій одного джерела не зупиняє інші (курсор цього джерела не рухається — наступний прохід спробує ще раз).
 *
 * Критичні помилки (джерело system) — за правилом «один маршрут на збій інтеграції» (source-monitoring.server.ts,
 * routeSystemEvents): збій інтеграції, який власник отримує зведенням проблем (INTEGRATION_ERROR), не дублюється
 * повідомленням system_error. Затримки (джерело delays) під час збою опитування перевізника оцінюються станом на початок
 * збою (loadTrackingScope — те саме правило, що в детекторі контролю доставки); затримка, що настала під час збою й
 * лишилася після відновлення, надсилається один раз після відновлення (sources.server.ts, scanDelays). Повернення посилки
 * за відстеженням (parcel_returned) власник зі зведенням проблем отримує лише як PARCEL_RETURNED (routeReturnEvents).
 */
import { count, eq } from "drizzle-orm";
import { runtimeErrorLogFields } from "~/db/client.server";
import { messengerOutbox } from "~/db/schema";
import { logger } from "~/lib/logger.server";
import { loadTrackingScope } from "~/modules/monitoring/tracking-outage.server";
import { telegramBotToken } from "~/modules/telegram/setup.server";
import type { ServiceContext } from "~/server/types";
import { NOTIFICATION_SOURCES, type NotificationSource } from "../constants";
import { runDailyReports } from "./daily-report.server";
import { deliverableFor, enqueueEvents, loadRecipients, recipientsForKind, telegramDeliverable } from "./enqueue.server";
import { markMonitoringNotified, routeReturnEvents, routeSystemEvents } from "./source-monitoring.server";
import { advanceCursor, fastForwardCursors, scanBulkResults, scanSource, SOURCE_BOUNDARY_LIMIT, SOURCE_SCAN_LIMIT } from "./sources.server";
import { typeForSource } from "./types";

export interface NotifyPassOptions {
  /** Контекст середовища (база, режим, сервіси); актор не використовується (щоденний звіт — від імені власника). */
  ctx: ServiceContext;
  ownerIds: ReadonlySet<string>;
  now?: Date;
  /** Доставність адреси; типово — симулятор у демо, Telegram із транспортом (токеном) і підключеним ботом. */
  deliverable?: (address: string) => boolean;
  /** Чи є транспорт Telegram (завдання — deps.transport); типово — задано TELEGRAM_BOT_TOKEN. */
  telegramTransport?: boolean;
  /** Лише ці джерела (тести); типово — усі. */
  sources?: readonly NotificationSource[];
  /** Щоденні звіти (типово так). */
  dailyReports?: boolean;
  /** Перевізники з відстеженням (тести); типово — зареєстровані адаптери з відстеженням (loadTrackingScope). */
  trackingCarrierCodes?: readonly string[];
}

export interface NotifyPassResult {
  recipients: number;
  /** Нових рядків черги за джерелом / «bulk» (результати масових операцій) / «daily» (звіти). */
  enqueued: Partial<Record<NotificationSource | "bulk" | "daily", number>>;
  total: number;
  /** Рядків pending у черзі після проходу (потрібен відправник). */
  pending: number;
}

export async function runNotifyPass(opts: NotifyPassOptions): Promise<NotifyPassResult> {
  const db = opts.ctx.db;
  const now = opts.now ?? opts.ctx.now();
  // Telegram — лише з транспортом (токеном) І підключеним ботом (E2); без токена стан підключення не читається.
  const deliverable =
    opts.deliverable ?? deliverableFor(opts.ctx.mode, await telegramDeliverable(opts.ctx, opts.telegramTransport ?? telegramBotToken() !== null));
  const sources = opts.sources ?? NOTIFICATION_SOURCES;
  const recipients = await loadRecipients(db, { mode: opts.ctx.mode, ownerIds: opts.ownerIds, deliverable, now });
  const enqueued: NotifyPassResult["enqueued"] = {};

  for (const source of sources) {
    try {
      const forType = recipientsForKind(typeForSource(source), recipients);
      if (forType.length === 0) {
        // Нікому надсилати: курсор → «зараз» без читання таблиці (ні історії потім, ні зайвих запитів зараз).
        await fastForwardCursors(db, now, [source]);
        continue;
      }
      const tracking = source === "delays" ? await loadTrackingScope(opts.ctx, { carriers: opts.trackingCarrierCodes }) : undefined;
      const scan = await scanSource(db, source, now, SOURCE_SCAN_LIMIT, SOURCE_BOUNDARY_LIMIT, { tracking });
      if (scan.initialized) continue;
      if (source === "system") {
        // Один маршрут на збій інтеграції: подія, яку покриває зведення проблем, — лише тим, хто зведення не отримує.
        let n = 0;
        for (const group of await routeSystemEvents(db, scan.events, forType, recipientsForKind("problem_alert", recipients), now)) {
          if (group.events.length > 0 && group.recipients.length > 0) n += await enqueueEvents(db, group.events, group.recipients, now);
        }
        enqueued[source] = n;
      } else if (source === "returns") {
        // Повернення за відстеженням: власник зі зведенням отримує його як PARCEL_RETURNED (problem_alert), не двічі.
        let n = 0;
        for (const group of await routeReturnEvents(db, scan.events, forType, recipientsForKind("problem_alert", recipients))) {
          if (group.events.length > 0 && group.recipients.length > 0) n += await enqueueEvents(db, group.events, group.recipients, now);
        }
        enqueued[source] = n;
      } else {
        enqueued[source] = await enqueueEvents(db, scan.events, forType, now);
      }
      // Контроль: «сповіщено» — лише після постановки в чергу (збій між ними — ті самі ключі, без дублів).
      if (source === "monitoring") await markMonitoringNotified(db, scan.events, now);
      await advanceCursor(db, source, scan.nextCursor, now);
    } catch (e) {
      logger.warn("messenger.notify_source_failed", { source, ...runtimeErrorLogFields(e) });
    }
  }

  if (recipients.length > 0) {
    try {
      const bulk = await scanBulkResults(db, now);
      if (bulk.length > 0) enqueued.bulk = await enqueueEvents(db, bulk, recipients, now);
    } catch (e) {
      logger.warn("messenger.notify_bulk_failed", runtimeErrorLogFields(e));
    }
    if (opts.dailyReports !== false) {
      enqueued.daily = await runDailyReports({ ctx: opts.ctx, recipients, now });
    }
  }

  const [row] = await db.select({ n: count() }).from(messengerOutbox).where(eq(messengerOutbox.status, "pending"));
  const total = Object.values(enqueued).reduce((s, n) => s + (n ?? 0), 0);
  return { recipients: recipients.length, enqueued, total, pending: Number(row?.n ?? 0) };
}
