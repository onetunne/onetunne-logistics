/**
 * Резервна копія: робота «на момент копії» після відновлення НЕ виконується вдруге.
 *
 * Копія відстає від загиблої бази: те, що на момент копії стояло в черзі, у старій базі могло виконатися вже ПІСЛЯ неї
 * (повідомлення надіслано, дію бота виконано, накладні масової операції створено, зміни замовлення передано в Shopify).
 * Відновлена база про це не знає, тож повтор дав би дубль — повідомлення, накладну чи перезапис новіших даних у Shopify
 * старішими. Тому в ТІЙ САМІЙ транзакції відновлення, ПІСЛЯ перевірки контрольних сум (таблиці вже дорівнюють копії):
 *  - черга повідомлень: pending → skipped (`backup.restored`), без запиту до каналу;
 *  - курсори джерел сповіщень → «зараз»: без потоку повідомлень про події між копією й відновленням (зокрема карток
 *    комплектації для замовлень, які повна синхронізація завантажить повторно) — ці події видно в застосунку;
 *  - підтвердження бота: pending → expired, executing → failed (`backup.restored`) — дію людина повторить сама;
 *  - масові операції: queued / running → cancelled (елементи, що лишилися, не обробляються);
 *  - завдання з наслідками ПОЗА застосунком, які підтвердила людина або які несуть дані на момент копії
 *    (RESTORE_STALE_JOB_TYPES: дія бота, частина масової операції, передача змін замовлення в Shopify):
 *    queued / running → failed (`backup.restored`). Решта завдань (синхронізація з Shopify — лише читання,
 *    відстеження, звірки, фінансові перерахунки, передача трек-номера — звірка за трек-номером) виконуються як звичайно.
 * Залишки в Shopify (inventory.push) тут не скасовуються: рухи, що чекають передачі, лишаються в обліку з ключами
 * ідемпотентності `ot-mv-<рух>`; рекомендація власнику — інструкція відновлення (передачу залишків вимкнено типово).
 * Без персональних даних: лише кількості (журнал backup.restored).
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Tx } from "~/db/client.server";
import { bulkOperations, jobs, messengerConfirmations, messengerCursors, messengerOutbox } from "~/db/schema";
import { BULK_ACTIVE_STATUSES } from "~/modules/commands/types";
import { MESSENGER_JOB } from "~/modules/messenger/jobs";
import { JOB } from "~/modules/shopify-sync/jobs";

/** Код результату / помилки для роботи, скасованої відновленням (формат result-кодів схеми). */
export const RESTORE_STALE_CODE = "backup.restored";

/** Завдання, які після відновлення не виконуються (наслідки поза застосунком із даними на момент копії). */
export const RESTORE_STALE_JOB_TYPES: readonly string[] = Object.freeze([MESSENGER_JOB.action, JOB.bulkOperation, JOB.pushOrder]);

export interface StaleWorkSettled {
  /** Повідомлень черги, які не буде надіслано. */
  outbox: number;
  /** Курсорів джерел сповіщень, переведених на «зараз». */
  cursors: number;
  /** Підтверджень бота, закритих без виконання. */
  confirmations: number;
  /** Масових операцій, скасованих. */
  bulkOperations: number;
  /** Завдань, скасованих. */
  jobs: number;
}

/** Закриває роботу «на момент копії» (виклик — лише всередині транзакції відновлення, після перевірки). */
export async function settleStaleWorkAfterRestore(tx: Tx, now: Date): Promise<StaleWorkSettled> {
  const outbox = await tx
    .update(messengerOutbox)
    .set({ status: "skipped", errorCode: RESTORE_STALE_CODE, inflightAt: null })
    .where(eq(messengerOutbox.status, "pending"))
    .returning({ id: messengerOutbox.id });
  const cursors = await tx.update(messengerCursors).set({ cursorAt: now, updatedAt: now }).returning({ source: messengerCursors.source });
  const expired = await tx
    .update(messengerConfirmations)
    .set({ status: "expired", resultCode: RESTORE_STALE_CODE, finishedAt: now, version: sql`${messengerConfirmations.version} + 1` })
    .where(eq(messengerConfirmations.status, "pending"))
    .returning({ id: messengerConfirmations.id });
  const failed = await tx
    .update(messengerConfirmations)
    .set({ status: "failed", resultCode: RESTORE_STALE_CODE, finishedAt: now, version: sql`${messengerConfirmations.version} + 1` })
    .where(eq(messengerConfirmations.status, "executing"))
    .returning({ id: messengerConfirmations.id });
  const bulk = await tx
    .update(bulkOperations)
    .set({ status: "cancelled", finishedAt: now, version: sql`${bulkOperations.version} + 1` })
    .where(inArray(bulkOperations.status, [...BULK_ACTIVE_STATUSES]))
    .returning({ id: bulkOperations.id });
  const cancelledJobs = await tx
    .update(jobs)
    .set({ status: "failed", lastError: RESTORE_STALE_CODE, lockedAt: null, lockedBy: null, updatedAt: now })
    .where(and(inArray(jobs.status, ["queued", "running"]), inArray(jobs.type, [...RESTORE_STALE_JOB_TYPES])))
    .returning({ id: jobs.id });
  return {
    outbox: outbox.length,
    cursors: cursors.length,
    confirmations: expired.length + failed.length,
    bulkOperations: bulk.length,
    jobs: cancelledJobs.length,
  };
}
