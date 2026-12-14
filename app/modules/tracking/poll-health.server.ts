/**
 * Стан опитування перевізника (відстеження): збої й відновлення — рядки audit_log (сутність carrier, id — код
 * перевізника; у details лише кількості й вид помилки CarrierError.kind — без номерів, персональних даних і тексту
 * помилок). Пишуться лише опитування зі збоєм і перше вдале після збою — не щогодини.
 *
 * - tracking.poll_failed — опитування (фонове завдання або ручне оновлення), у якому хоч одна частина номерів не
 *   отримала відповіді перевізника (мережа, тайм-аут, 5xx, авторизація). Рахується в INTEGRATION_ERROR (carrier).
 * - tracking.poll_recovered — опитування після збою, у якому хоч одна частина номерів отримала відповідь (дані знову
 *   надходять; часткове опитування пише обидва рядки).
 *
 * Поточний збій перевізника — рядки poll_failed після останнього poll_recovered (trackingOutageStarts): детектор
 * контролю доставки оцінює умови тривалості для накладних цього перевізника станом на ПЕРШИЙ такий збій — відсутність
 * нових даних через збій API не стає «посилкою без змін статусу» / «застряглою на митниці» (monitoring/detector.server.ts).
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { auditLog } from "~/db/schema";
import type { Actor } from "~/domain/permissions";
import { writeAudit } from "~/modules/audit/audit.server";

export const TRACKING_POLL_FAILED = "tracking.poll_failed";
export const TRACKING_POLL_RECOVERED = "tracking.poll_recovered";
/** Тип сутності рядків журналу (той самий, що nova_post.connection_check). */
export const TRACKING_POLL_ENTITY = "carrier";

/** Підсумок одного опитування одного перевізника. */
export interface TrackingPollOutcome {
  /** Частин номерів (викликів getTracking), які опитування почало. */
  chunks: number;
  failedChunks: number;
  /** Відправлень у невдалих частинах. */
  failedShipments: number;
  /** Види помилок невдалих частин (CarrierError.kind; інша помилка — "error"). */
  errorKinds: string[];
}

/** Записує збій / відновлення опитування перевізника (нічого — для звичайного вдалого опитування й опитування без частин). */
export async function recordTrackingPollOutcome(db: DbOrTx, actor: Actor, carrier: string, outcome: TrackingPollOutcome, at: Date): Promise<void> {
  if (outcome.chunks <= 0) return;
  const entity = { type: TRACKING_POLL_ENTITY, id: carrier };
  if (outcome.failedChunks > 0) {
    await writeAudit(
      db,
      actor,
      TRACKING_POLL_FAILED,
      entity,
      { chunks: outcome.chunks, failedChunks: outcome.failedChunks, shipments: outcome.failedShipments, kinds: [...new Set(outcome.errorKinds)].sort() },
      { at },
    );
    // Частину номерів перевізник повернув — дані надходять: поточного збою (для детектора) немає.
    if (outcome.failedChunks < outcome.chunks) await writeAudit(db, actor, TRACKING_POLL_RECOVERED, entity, { partial: true }, { at });
    return;
  }
  const [last] = await db
    .select({ action: auditLog.action })
    .from(auditLog)
    .where(and(eq(auditLog.entityType, TRACKING_POLL_ENTITY), eq(auditLog.entityId, carrier), inArray(auditLog.action, [TRACKING_POLL_FAILED, TRACKING_POLL_RECOVERED])))
    .orderBy(desc(auditLog.id))
    .limit(1);
  if (last?.action === TRACKING_POLL_FAILED) await writeAudit(db, actor, TRACKING_POLL_RECOVERED, entity, {}, { at });
}

/**
 * Перевізники з поточним збоєм опитування → час ПЕРШОГО невдалого опитування після останнього відновлення (мс).
 * Перевізника без збою в результаті немає. Порядок рядків — id (послідовність вставки).
 */
export async function trackingOutageStarts(db: DbOrTx, carriers: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (carriers.length === 0) return out;
  const rows = await db
    .select({
      carrier: auditLog.entityId,
      sinceMs: sql<number>`(extract(epoch from min(${auditLog.createdAt})) * 1000)::float8`.mapWith(Number),
    })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.entityType, TRACKING_POLL_ENTITY),
        eq(auditLog.action, TRACKING_POLL_FAILED),
        inArray(auditLog.entityId, [...carriers]),
        sql`${auditLog.id} > coalesce((select max(r.id) from ${auditLog} r where r.entity_type = ${TRACKING_POLL_ENTITY}
          and r.entity_id = ${auditLog.entityId} and r.action = ${TRACKING_POLL_RECOVERED}), 0)`,
      ),
    )
    .groupBy(auditLog.entityId);
  for (const r of rows) if (r.carrier && Number.isFinite(r.sinceMs)) out.set(r.carrier, r.sinceMs);
  return out;
}
