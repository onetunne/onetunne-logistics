/**
 * «Завислі» накладні у стані «Створюється» (creating). Запис creating фіксується ДО запиту до перевізника
 * (waybill.server.ts); якщо процес загинув між записом і відповіддю (розгортання, перезапуск безкоштовного екземпляра,
 * збій), запис лишався creating, доки хтось не натисне «Перевірити у перевізника».
 *
 * Завдання shipments.reconcile_stuck (ланцюжок кожні 5 хв, лише лідер черги) бере записи creating, не змінені
 * STUCK_CREATING_MS (10 хв; живий запит створення обмежено CARRIER_TIMEOUT_MS = 15 с, клієнт Nova Post — теж 15 с), і
 * виконує ТУ САМУ звірку, що й кнопка (reconcileShipment):
 * - перевізник створює накладні (capabilities.createShipment) і вміє шукати за reference → пошук (лише читання):
 *   знайдено → «створено» звичайним ідемпотентним шляхом (markCreated, «відновлено»); не знайдено / пошук
 *   неавторитетний (Nova Post) / помилка → unknown → ручний розгляд (проблема CARRIER_RESULT_UNKNOWN, автоматизацію
 *   замовлення призупинено);
 * - створення вимкнено (NOVA_POST_SHIPMENTS_ENABLED не true), перевізник не налаштований (Nova Global) або не
 *   зареєстрований → БЕЗ жодного запиту до перевізника → unknown → ручний розгляд.
 * НІКОЛИ не створює накладну: перевізник звірки — обгортка lookupOnlyCarriers, у якої створення й скасування кидають
 * помилку, а пошук недоступний, коли створення вимкнено.
 */
import { and, asc, eq, lt } from "drizzle-orm";
import type { Db } from "~/db/client.server";
import { shipments } from "~/db/schema";
import { requirePermission, SYSTEM_ACTOR } from "~/domain/permissions";
import { CarrierError, type CarrierAdapter, type CarrierRegistry } from "~/integrations/carriers/types";
import { logger } from "~/lib/logger.server";
import { writeAudit } from "~/modules/audit/audit.server";
import { enqueueJob } from "~/modules/jobs/queue.server";
import type { JobHandlers } from "~/modules/jobs/worker.server";
import type { ServiceContext } from "~/server/types";
import { SHIPMENTS_JOB, STUCK_CREATING_BATCH, STUCK_CREATING_INTERVAL_MS, STUCK_CREATING_MS } from "./jobs";
import { reconcileShipment, type CreateWaybillResult } from "./waybill.server";

export {
  SHIPMENTS_JOB,
  STUCK_CREATING_BATCH,
  STUCK_CREATING_FIRST_DELAY_MS,
  STUCK_CREATING_INTERVAL_MS,
  STUCK_CREATING_MS,
} from "./jobs";

/** Як звірено: carrier — пошук у перевізника; creation_disabled / no_lookup / no_carrier — без запиту. */
export type StuckLookup = "carrier" | "creation_disabled" | "no_lookup" | "no_carrier";

export function stuckLookupMode(adapter: CarrierAdapter | undefined): StuckLookup {
  if (!adapter) return "no_carrier";
  if (adapter.capabilities.createShipment !== true) return "creation_disabled";
  return adapter.capabilities.findByReference ? "carrier" : "no_lookup";
}

/**
 * Перевізник лише для звірки: створення й скасування недоступні (кидають not_supported, до мережі не доходять); пошук
 * за reference — лише коли перевізник зараз створює накладні (інакше капабіліті findByReference = false → звірка одразу
 * переходить до ручного розгляду).
 */
function lookupOnlyAdapter(adapter: CarrierAdapter): CarrierAdapter {
  const lookup = stuckLookupMode(adapter) === "carrier";
  const refuse = (what: string) => async (): Promise<never> => {
    throw new CarrierError("not_supported", adapter.code, `${what} is not allowed while reconciling a stuck waybill`);
  };
  return {
    code: adapter.code,
    displayName: adapter.displayName,
    mode: adapter.mode,
    capabilities: { ...adapter.capabilities, createShipment: false, cancelShipment: false, updateShipment: false, findByReference: lookup },
    createShipment: refuse("createShipment"),
    cancelShipment: refuse("cancelShipment"),
    findShipmentByReference: lookup ? (reference, opts) => adapter.findShipmentByReference(reference, opts) : refuse("findShipmentByReference"),
  };
}

export function lookupOnlyCarriers(registry: CarrierRegistry): CarrierRegistry {
  const wrapped = new Map(registry.list().map((a) => [a.code, lookupOnlyAdapter(a)] as const));
  return {
    get: (code) => wrapped.get(code),
    list: () => [...wrapped.values()],
    getDefault: () => {
      const d = registry.getDefault();
      return d ? wrapped.get(d.code) : undefined;
    },
  };
}

export interface StuckCreatingSummary {
  checked: number;
  /** Знайдено у перевізника → «створено» («відновлено»). */
  recovered: number;
  /** unknown → ручний розгляд. */
  manualReview: number;
  /** Перевізник авторитетно підтвердив: не створено / скасовано (лише такі перевізники; Nova Post — ні). */
  notCreated: number;
  /** Запис уже змінився (клік менеджера, інший процес) — нічого не робили. */
  settled: number;
  failed: number;
}

function tally(summary: StuckCreatingSummary, result: CreateWaybillResult) {
  if (result.kind === "recovered" || result.kind === "created") summary.recovered++;
  else if (result.kind === "unknown") summary.manualReview++;
  else if (result.kind === "not_created") summary.notCreated++;
  else summary.settled++;
}

/**
 * Один прохід: записи creating, не змінені olderThanMs (≥ STUCK_CREATING_MS), найстаріші першими, не більше limit.
 * Від імені актора контексту (фонове завдання — система; потрібен waybills.create, як і для кнопки).
 */
export async function reconcileStuckCreatingShipments(
  ctx: ServiceContext,
  opts: { olderThanMs?: number; limit?: number } = {},
): Promise<StuckCreatingSummary> {
  requirePermission(ctx.actor, "waybills.create");
  const now = ctx.now();
  const olderThanMs = Math.max(opts.olderThanMs ?? STUCK_CREATING_MS, STUCK_CREATING_MS);
  const cutoff = new Date(now.getTime() - olderThanMs);
  const rows = await ctx.db
    .select({ id: shipments.id, orderId: shipments.orderId, carrierCode: shipments.carrierCode, updatedAt: shipments.updatedAt })
    .from(shipments)
    .where(and(eq(shipments.status, "creating"), lt(shipments.updatedAt, cutoff)))
    .orderBy(asc(shipments.updatedAt))
    .limit(opts.limit ?? STUCK_CREATING_BATCH);
  const summary: StuckCreatingSummary = { checked: 0, recovered: 0, manualReview: 0, notCreated: 0, settled: 0, failed: 0 };
  if (rows.length === 0) return summary;
  const readOnly: ServiceContext = { ...ctx, carriers: lookupOnlyCarriers(ctx.carriers) };
  for (const row of rows) {
    summary.checked++;
    const lookup = stuckLookupMode(ctx.carriers.get(row.carrierCode));
    const ageMinutes = Math.floor((now.getTime() - row.updatedAt.getTime()) / 60_000);
    try {
      const result = await reconcileShipment(readOnly, row.id);
      tally(summary, result);
      await writeAudit(ctx.db, ctx.actor, "waybill.stuck_creating_checked", { type: "shipment", id: row.id }, {
        orderId: row.orderId,
        outcome: result.kind,
        lookup,
        ageMinutes,
      });
    } catch (e) {
      summary.failed++;
      logger.warn("waybill.stuck_creating_failed", { shipmentId: row.id, lookup, error: e });
    }
  }
  return summary;
}

/** Планує наступну перевірку (одне очікуване завдання завдяки dedupeKey). true — поставлено. */
export function scheduleStuckCreatingCheck(db: Db, opts: { now?: Date; delayMs?: number } = {}): Promise<boolean> {
  const now = opts.now ?? new Date();
  return enqueueJob(db, SHIPMENTS_JOB.reconcileStuck, {}, {
    dedupeKey: SHIPMENTS_JOB.reconcileStuck,
    runAt: new Date(now.getTime() + (opts.delayMs ?? STUCK_CREATING_INTERVAL_MS)),
    maxAttempts: 3,
  });
}

export interface ShipmentJobDeps {
  db: Db;
  serviceContext: () => ServiceContext;
}

/** Обробники фонових завдань накладних (підключаються в робочому середовищі — production-runtime.server.ts). */
export function createShipmentJobHandlers(deps: ShipmentJobDeps): JobHandlers {
  return {
    [SHIPMENTS_JOB.reconcileStuck]: {
      run: async () => {
        // Спершу наступний запуск — ланцюжок не обривається, якщо прохід упаде.
        await scheduleStuckCreatingCheck(deps.db);
        const summary = await reconcileStuckCreatingShipments({ ...deps.serviceContext(), actor: SYSTEM_ACTOR });
        if (summary.checked > 0) logger.info("waybill.stuck_creating", { ...summary });
      },
    },
  };
}
