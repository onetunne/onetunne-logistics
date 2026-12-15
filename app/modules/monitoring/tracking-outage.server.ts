/**
 * Поточний збій опитування відстеження перевізника для ЕКРАНІВ і СПОВІЩЕНЬ (головна, плитки «Потребує уваги», «затримки»
 * бота й Sidekick, фільтр масових операцій, щоденні повідомлення працівникам) — те саме правило, що в детекторі контролю
 * доставки (monitoring/detector.server.ts, dataNowMs): умова тривалості накладної перевізника («статус не змінювався N днів»,
 * «не передано перевізнику N год», «на митниці N днів») оцінюється станом на ПОЧАТОК збою, а не «зараз». Відсутність нових
 * статусів через збій API — це помилка інтеграції (INTEGRATION_ERROR, carrier), а не «посилка без руху».
 *
 * Збій — рядки tracking.poll_failed після останнього tracking.poll_recovered (tracking/poll-health.server.ts,
 * trackingOutageStarts); перевізники — ті, що вміють відстеження (trackingCarrierCodesOf), і лише поки автоматичне
 * відстеження увімкнене (tracking.enabled) — як у детекторі. Без перевізників з відстеженням (демо) — жодного запиту.
 */
import { sql } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { auditLog } from "~/db/schema";
import { getSetting } from "~/modules/settings/settings.server";
import { TRACKING_POLL_ENTITY, TRACKING_POLL_FAILED, TRACKING_POLL_RECOVERED, trackingOutageStarts } from "~/modules/tracking/poll-health.server";
import type { ServiceContext } from "~/server/types";
import { trackingCarrierCodesOf } from "./detector.server";

/** Код перевізника → початок поточного збою опитування (мс епохи). Перевізника без збою в мапі немає. */
export type TrackingOutage = ReadonlyMap<string, number>;

export const NO_TRACKING_OUTAGE: TrackingOutage = new Map();

export interface TrackingOutageOptions {
  /**
   * Перевізники з відстеженням (тести; як trackingCarrierCodes детектора — без перевірки tracking.enabled); типово —
   * зареєстровані адаптери з capabilities.tracking, лише з увімкненим автоматичним відстеженням.
   */
  carriers?: readonly string[];
  /** Уже прочитане налаштування tracking.enabled (без повторного запиту). */
  trackingEnabled?: boolean;
}

/** Перевізники, чиї умови відстеження оцінюються (як у детекторі), і їхні поточні збої. */
export interface TrackingScope {
  /** Перевізники з відстеженням; порожньо — відстеження вимкнене або перевізників з відстеженням немає. */
  carriers: readonly string[];
  outage: TrackingOutage;
}

/** Перевізники з відстеженням і поточні збої; 0 запитів без перевізників з відстеженням, інакше 1–2. */
export async function loadTrackingScope(ctx: Pick<ServiceContext, "db" | "carriers">, opts: TrackingOutageOptions = {}): Promise<TrackingScope> {
  const carriers = opts.carriers ?? trackingCarrierCodesOf(ctx);
  if (carriers.length === 0) return { carriers: [], outage: NO_TRACKING_OUTAGE };
  const enabled = opts.trackingEnabled ?? (opts.carriers ? true : (await getSetting(ctx.db, "tracking")).enabled);
  if (!enabled) return { carriers: [], outage: NO_TRACKING_OUTAGE };
  return { carriers: [...carriers], outage: await trackingOutageStarts(ctx.db, carriers) };
}

/** Код перевізника → початок поточного збою (loadTrackingScope без переліку перевізників). */
export async function loadTrackingOutage(ctx: Pick<ServiceContext, "db" | "carriers">, opts: TrackingOutageOptions = {}): Promise<TrackingOutage> {
  return (await loadTrackingScope(ctx, opts)).outage;
}

/** «Зараз даних» перевізника: під час збою — початок збою (той самий розрахунок, що dataNowMs детектора). */
export function dataNowMsFor(outage: TrackingOutage, carrier: string | null | undefined, nowMs: number): number {
  const since = carrier ? outage.get(carrier) : undefined;
  return since === undefined ? nowMs : Math.min(nowMs, since);
}

/** Завершений збій перевізника: від першого невдалого опитування до опитування, що знову отримало дані. */
export interface TrackingRecovery {
  carrier: string;
  outageStartMs: number;
  recoveredMs: number;
}

const rowsOf = (r: unknown): Array<Record<string, unknown>> =>
  Array.isArray(r) ? (r as Array<Record<string, unknown>>) : ((r as { rows?: Array<Record<string, unknown>> }).rows ?? []);

/**
 * Відновлення опитування (tracking.poll_recovered) з моменту `since` і початок збою, який кожне з них завершило (перший
 * poll_failed після попереднього відновлення). Відновлення без збою (або часткове опитування в ту саму мить) — без
 * проміжку: outageStartMs ≥ recoveredMs, такий рядок не повертається.
 */
export async function trackingRecoveriesSince(db: DbOrTx, carriers: readonly string[], since: Date): Promise<TrackingRecovery[]> {
  if (carriers.length === 0) return [];
  const list = sql.join(
    carriers.map((c) => sql`${c}`),
    sql`, `,
  );
  const rows = rowsOf(
    await db.execute(sql`
      select x.carrier, (extract(epoch from x.recovered_at) * 1000)::float8 as recovered_ms,
        (extract(epoch from x.outage_start) * 1000)::float8 as outage_start_ms
      from (
        select r.entity_id as carrier, r.created_at as recovered_at,
          (select min(f.created_at) from ${auditLog} f
            where f.entity_type = ${TRACKING_POLL_ENTITY} and f.entity_id = r.entity_id and f.action = ${TRACKING_POLL_FAILED} and f.id < r.id
              and f.id > coalesce((select max(p.id) from ${auditLog} p where p.entity_type = ${TRACKING_POLL_ENTITY}
                and p.entity_id = r.entity_id and p.action = ${TRACKING_POLL_RECOVERED} and p.id < r.id), 0)) as outage_start
        from ${auditLog} r
        where r.entity_type = ${TRACKING_POLL_ENTITY} and r.action = ${TRACKING_POLL_RECOVERED} and r.entity_id in (${list})
          and r.created_at >= ${since.toISOString()}::timestamptz
      ) x
      where x.outage_start is not null and x.outage_start < x.recovered_at
      order by x.recovered_at, x.carrier`),
  );
  return rows.flatMap((r) => {
    const carrier = typeof r.carrier === "string" ? r.carrier : null;
    const outageStartMs = Number(r.outage_start_ms);
    const recoveredMs = Number(r.recovered_ms);
    return carrier && Number.isFinite(outageStartMs) && Number.isFinite(recoveredMs) ? [{ carrier, outageStartMs, recoveredMs }] : [];
  });
}
